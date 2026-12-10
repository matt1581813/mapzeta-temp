import { CloudViewPass as FrozenView } from 'cloud-quality-frozen-view';
import { cloudRadianceCode } from '../../../../src/render/features/volume/clouds/CloudShaderSource.ts';
import intersections from '../../../../src/render/features/volume/clouds/shaders/cloudRayIntersections.wgsl';
import geometry from '../../../../src/render/features/volume/clouds/shaders/cloudSceneGeometry.wgsl';
import depth from '../../../../src/render/gpu/shaderLibrary/sceneDepthReconstruction.wgsl';
import viewCode from '../../../../src/render/features/volume/clouds/shaders/cloudView.wgsl';
import bayer from '../../../../src/render/features/volume/clouds/shaders/cloudBayerView.wgsl';
import repair from '../../../../src/render/features/volume/clouds/shaders/cloudTemporalRepair.wgsl';
import { SCENE_COLOR_SCALE } from '../../../../src/shared/color/SceneColorEncoding.ts';

const compose = `@group(0) @binding(0) var cloud:texture_2d<f32>;
@group(0) @binding(1) var background:texture_2d<f32>;
@vertex fn vertex(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[i],0,1);}
@fragment fn fragment(@builtin(position) p:vec4f)->@location(0) vec4f {let c=textureLoad(cloud,vec2i(p.xy),0);let b=textureLoad(background,vec2i(p.xy),0);return vec4f(c.rgb+b.rgb*(1-c.a),c.a+b.a*(1-c.a));}`;
const rayProbe = `@fragment fn cloudQualityRay(@builtin(position) p:vec4f)->@location(0) vec4f {
 let ray=cloudSceneRay(p.xy);return vec4f(ray.truncatedLimit,ray.interval.y,ray.entry.x+ray.entry.y,ray.length);
}`;

/** Binary capture of three real signals and GPU composition; no full-image number[] conversion. */
export class QualityCapture {
  static async create(backend, scene, surface, candidate, baseline, stbn) {
    const owner = new QualityCapture(backend, scene, surface, candidate, baseline, stbn);
    try { await owner.prepare(); return owner; }
    catch (error) { owner.destroy(); throw error; }
  }
  constructor(backend, scene, surface, candidate, baseline, stbn) {
    Object.assign(this, { backend, scene, surface, candidate, baseline, stbn });
    this.parents = [];
  }
  target(label, format) {
    const b = this.backend, { width, height } = this.surface;
    const texture = b.createTextureResource({ label, size: [width, height], format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    this.parents.push(texture);
    return { texture, view: b.createTextureView(texture), width, height, format };
  }
  async prepare() {
    const b = this.backend, s = this.surface;
    this.fullColor = this.target('Frozen same-slice full layer', 'rgba32float');
    this.fullFront = this.target('Frozen same-slice full front', 'r32float');
    this.rays = this.target('Actual production cloudSceneRay classification', 'rgba32float');
    this.composed = ['candidate', 'baseline', 'full'].map(name => this.target(name + ' GPU composition', 'rgba32float'));
    this.oracleSTBN = b.createTextureResource({ label: 'Test-owned oracle selected slice0', size: [128, 128, 1], dimension: '3d', format: 'r8unorm', usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
    this.parents.push(this.oracleSTBN);
    const real = this.scene._resources;
    const resources = { ...real, textures: { ...real.textures, views: [...real.textures.views.slice(0, 4), b.createTextureView(this.oracleSTBN, { dimension: '3d' })] } };
    this.full = await FrozenView.create(resources, { ...s, output: 'layer' }, this.scene.preparedShadowResources.view, () => b.frameActive);
    this.full.setPreparedColorScale(SCENE_COLOR_SCALE);
    const module = b.createShaderModule({ label: 'Actual three-variant integrated radiance composition', code: compose });
    this.compositePipeline = await b.createRenderPipelineAsync({ layout: 'auto', vertex: { module, entryPoint: 'vertex' }, fragment: { module, entryPoint: 'fragment', targets: [{ format: 'rgba32float' }] }, primitive: { topology: 'triangle-list' } });
    this.compositeGroups = [];
    for (const owner of [this.candidate, this.baseline]) {
      const groups = [];
      for (const frame of owner.history.frames) groups.push(await b.createBindGroup({ layout: this.compositePipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: frame.color.view }, { binding: 1, resource: s.source.view }] }));
      this.compositeGroups.push(groups);
    }
    this.fullGroup = await b.createBindGroup({ layout: this.compositePipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: this.fullColor.view }, { binding: 1, resource: s.source.view }] });
    // Calls the exact production ray function against the actual repair token's bindings.
    const rayModule = b.createShaderModule({ label: 'Production sceneRay classification probe', code: [cloudRadianceCode, intersections, geometry, depth, viewCode, bayer, repair, rayProbe].join('\n') });
    const native = this.candidate._repair._pipeline.pipeline;
    const layout = await b.createPipelineLayout({ bindGroupLayouts: [0, 1, 2, 3].map(index => native.getBindGroupLayout(index)) });
    this.rayPipeline = await b.createRenderPipelineAsync({ layout, vertex: { module: rayModule, entryPoint: 'cloudVertexMain' }, fragment: { module: rayModule, entryPoint: 'cloudQualityRay', targets: [{ format: 'rgba32float' }] }, primitive: { topology: 'triangle-list' } });
    const c = this.candidate.output, old = this.baseline.output;
    this.planes = [
      ['candidateColor', c.color, 4], ['candidateFront', c.front, 1], ['candidateComplete', c.complete, 1, 1],
      ['baselineColor', old.color, 4], ['baselineFront', old.front, 1], ['baselineComplete', old.complete, 1, 1],
      ['fullColor', this.fullColor, 4], ['fullFront', this.fullFront, 1], ['rays', this.rays, 4],
      ['background', s.source, 4], ['coverage', s.coverage, 4], ['depth', s.depth, 1],
      ...this.composed.map((target, index) => [['candidateComposed', 'baselineComposed', 'fullComposed'][index], target, 4]),
    ].map(([name, target, channels, bytes = 4]) => ({ name, target, channels, bytes, stride: Math.ceil(s.width * channels * bytes / 256) * 256 }));
    let byteLength = 0;
    for (const plane of this.planes) { plane.offset = byteLength; byteLength += plane.stride * s.height; }
    this.byteLength = byteLength;
    this.reader = b.device.createBuffer({ label: 'One binary quality frame', size: byteLength, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  }
  prepareSlice() {
    const phase = this.candidate.history.phase;
    if (phase !== this.baseline.history.phase) throw new Error('Baseline/candidate accepted phases diverged');
    const offset = phase * 128 * 128;
    this.backend.device.queue.writeTexture({ texture: this.oracleSTBN }, this.stbn.subarray(offset, offset + 128 * 128), { bytesPerRow: 128, rowsPerImage: 128 }, [128, 128, 1]);
  }
  encode(encoder, view) {
    this.full.encode(encoder, this.fullColor.view, view, this.fullFront.view);
    const token = this.candidate._repair;
    const pass = encoder.beginRenderPass({ label: 'Capture production sceneRay', colorAttachments: [{ view: this.rays.view, loadOp: 'clear', storeOp: 'store' }] });
    try {
      pass.setPipeline(this.rayPipeline); pass.setBindGroup(0, token._empty); pass.setBindGroup(1, this.scene._resources.normalNumbers.bindGroup);
      pass.setBindGroup(2, token._groups[0].bindGroup); pass.setBindGroup(3, token._groups[1].bindGroup); pass.draw(3);
    } finally { pass.end(); }
    for (let index = 0; index < 3; index++) {
      const composition = encoder.beginRenderPass({ label: 'Quality GPU composition ' + index, colorAttachments: [{ view: this.composed[index].view, loadOp: 'clear', storeOp: 'store' }] });
      try {
        composition.setPipeline(this.compositePipeline);
        composition.setBindGroup(0, index < 2 ? this.compositeGroups[index][[this.candidate, this.baseline][index].history.writeIndex] : this.fullGroup);
        composition.draw(3);
      } finally { composition.end(); }
    }
    for (const [index, owner] of [this.candidate, this.baseline].entries()) {
      this.planes[index * 3].target = owner.output.color;
      this.planes[index * 3 + 1].target = owner.output.front;
      this.planes[index * 3 + 2].target = owner.output.complete;
    }
    for (const plane of this.planes) encoder.copyTextureToBuffer({ texture: plane.target.texture, aspect: plane.name === 'depth' ? 'depth-only' : 'all' }, { buffer: this.reader, offset: plane.offset, bytesPerRow: plane.stride }, [this.surface.width, this.surface.height]);
  }
  async read() {
    await this.reader.mapAsync(GPUMapMode.READ);
    try {
      return { data: this.reader.getMappedRange().slice(0), layout: { width: this.surface.width, height: this.surface.height, byteLength: this.byteLength, planes: this.planes.map(({ name, channels, bytes, stride, offset }) => ({ name, channels, bytes, stride, offset })) } };
    } finally { this.reader.unmap(); }
  }
  destroy() {
    this.full?.destroy(); this.reader?.destroy();
    if (!this.backend.destroyed) for (const texture of this.parents) this.backend.releaseTextureResource(texture);
    this.parents.length = 0; this.compositeGroups = undefined; this.fullGroup = undefined;
  }
}
