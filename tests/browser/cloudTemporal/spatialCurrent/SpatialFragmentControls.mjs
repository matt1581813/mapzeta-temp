import { CloudTemporalResolve } from '../../../../src/render/features/temporalReconstruction/clouds/CloudTemporalResolve.ts';
import { TemporalSurface } from '../temporal/TemporalSurface.mjs';

const seedCode = `struct Seed {history:vec4f,options:vec4f}
@group(0) @binding(0) var<storage,read> signals:array<vec4f>;
@group(0) @binding(1) var<uniform> seed:Seed;
@vertex fn vertex(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[i],0,1);}
struct Signal {@location(0) color:vec4f,@location(1) front:f32,@location(2) guide:f32}
@fragment fn fragment(@builtin(position) p:vec4f)->Signal {
 if(seed.options.x>.5){return Signal(vec4f(vec3f(seed.history.x),seed.history.y),seed.history.z,seed.history.w);}
 let pixel=vec2u(p.xy);let i=(pixel.y*u32(seed.options.y)+pixel.x)*2u;
 return Signal(signals[i],signals[i+1u].x,signals[i+1u].y);
}`;

/** Fixed external signal payloads exercise the real production spatial fragment; no selection algorithm is reproduced. */
export class SpatialFragmentControls {
  static async create(backend, scene, width, height) {
    const owner = new SpatialFragmentControls(backend, scene, width, height);
    try { await owner.prepare(); return owner; }
    catch (error) { owner.destroy(); throw error; }
  }
  constructor(backend, scene, width, height) {
    Object.assign(this, { backend, scene, width, height });
    this.lowWidth = Math.ceil(width / 4); this.lowHeight = Math.ceil(height / 4);
    this.data = new Float32Array(this.lowWidth * this.lowHeight * 8); this.buffers = [];
  }
  async prepare() {
    const b = this.backend;
    this.surface = await TemporalSurface.create(b, this.width, this.height);
    this.temporal = await CloudTemporalResolve.create(b, this.scene, this.surface);
    const module = b.createShaderModule({ label: 'External spatial signal payloads', code: seedCode });
    const group = await b.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage', minBindingSize: 32 } }, { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', minBindingSize: 32 } }] });
    const layout = await b.createPipelineLayout({ bindGroupLayouts: [group] });
    this.pipelines = [];
    for (const format of ['r32float', 'r8unorm']) this.pipelines.push(await b.createRenderPipelineAsync({ layout, vertex: { module, entryPoint: 'vertex' }, fragment: { module, entryPoint: 'fragment', targets: [{ format: 'rgba32float' }, { format: 'r32float' }, { format }] }, primitive: { topology: 'triangle-list' } }));
    this.payload = b.createBufferResource({ label: 'Spatial fixed low-ray payload', size: this.data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }); this.buffers.push(this.payload);
    this.groups = []; this.uniforms = [];
    for (let index = 0; index < 2; index++) {
      const buffer = b.createBufferResource({ label: 'Spatial seed mode ' + index, size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }); this.buffers.push(buffer); this.uniforms.push(buffer);
      this.groups.push(await b.createBindGroup({ layout: group, entries: [{ binding: 0, resource: { buffer: this.payload } }, { binding: 1, resource: { buffer } }] }));
    }
    let bytes = 0;
    this.planes = [['color', 4, 4], ['front', 1, 4], ['complete', 1, 1], ['coverage', 4, 4], ['depth', 1, 4]].map(([name, channels, elementBytes]) => { const stride = Math.ceil(this.width * channels * elementBytes / 256) * 256, offset = bytes; bytes += stride * this.height; return { name, channels, elementBytes, stride, offset }; });
    this.reader = b.device.createBuffer({ label: 'Production spatial fragment controls', size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  }
  encode(encoder, view, light, control) {
    const b = this.backend, t = this.temporal, h = t.history;
    if (control.phase !== undefined && h.phase !== control.phase) throw new Error('Frozen spatial case phase mismatch');
    if (control.reset) t.invalidate('spatial-control-reset');
    this.scene.beginFrame(view, light); t.beginFrame(view); h.assertCanEncode(); this.surface.encode(encoder);
    const [value, front, limit] = control.base;
    for (let index = 0; index < this.lowWidth * this.lowHeight; index++) this.data.set([value, value, value, value, front, limit, 0, 0], index * 8);
    for (const [x, y, color, tapFront, tapLimit] of control.taps) this.data.set([color, color, color, color, tapFront, tapLimit, 0, 0], (y * this.lowWidth + x) * 8);
    b.device.queue.writeBuffer(this.payload, 0, this.data);
    for (let index = 0; index < 2; index++) b.device.queue.writeBuffer(this.uniforms[index], 0, new Float32Array([control.historyColor ?? .25, control.historyAlpha ?? .25, control.historyFront ?? 2000, control.historyComplete ?? 1, index, this.lowWidth, 0, 0]));
    const prior = h.frames[h.readIndex], current = h.current;
    const targets = [[current.color.view, current.front.view, current.truncatedLimit.view], [prior.color.view, prior.front.view, prior.complete.view]];
    for (let index = 0; index < 2; index++) {
      if (index === 1 && control.seedHistory === false) continue;
      const pass = encoder.beginRenderPass({ label: 'Spatial external seed ' + index, colorAttachments: targets[index].map(view => ({ view, loadOp: 'clear', storeOp: 'store' })) });
      try { pass.setPipeline(this.pipelines[index]); pass.setBindGroup(0, this.groups[index]); pass.draw(3); } finally { pass.end(); }
    }
    t.parameters.update(this.scene.coordinates, this.scene.currentParameters);
    const phase = t.parameters.values.extentPhase, ox = phase[2], oy = phase[3];
    let pixel = control.pixel ?? (control.target === 'y' ? [4 + ox, 4 + (oy + 1) % 4] : [4 + (ox + 1) % 4, 4 + oy]);
    if (control.target === 'fresh') pixel = this.width < 4 ? [Math.min(ox, this.width - 1), Math.min(oy, this.height - 1)] : [4 + ox, 4 + oy];
    this.pending = { ...control, phase: h.phase, pixel, width: this.width, height: this.height, historyWasValid: h.valid, inputHistory: control.seedHistory === false ? 'previous accepted output' : { color: control.historyColor ?? .25, alpha: control.historyAlpha ?? .25, front: control.historyFront ?? 2000, complete: control.historyComplete ?? 1 } };
    t._roles[h.readIndex].encode(encoder, t.output); h.markEncoded();
    const sources = [t.output.color, t.output.front, t.output.complete, this.surface.coverage, this.surface.depth];
    for (const [index, plane] of this.planes.entries()) encoder.copyTextureToBuffer({ texture: sources[index].texture, aspect: plane.name === 'depth' ? 'depth-only' : 'all' }, { buffer: this.reader, offset: plane.offset, bytesPerRow: plane.stride }, [this.width, this.height]);
  }
  settle() { this.scene.endFrame(); this.temporal.settle(); }
  async read() {
    await this.reader.mapAsync(GPUMapMode.READ);
    try {
      const mapped = this.reader.getMappedRange(), result = { ...this.pending }, [x, y] = result.pixel;
      for (const plane of this.planes) { const offset = plane.offset + y * plane.stride + x * plane.channels * plane.elementBytes; const values = plane.elementBytes === 1 ? new Uint8Array(mapped, offset, plane.channels) : new Float32Array(mapped, offset, plane.channels); result['output' + plane.name] = Array.from(values); }
      for (const value of result.outputcolor) if (!Number.isFinite(value) || Math.abs(value - result.color) > 1e-5 + 1e-4 * Math.abs(result.color)) throw new Error('Spatial production color failed: ' + result.name + ' actual ' + result.outputcolor);
      if (result.outputfront[0] !== result.front || result.outputcomplete[0] !== (result.complete ?? 1) * 255 || result.outputcoverage[3] <= 0 || result.outputdepth[0] <= 0) throw new Error('Spatial production guide/provenance/raster failed: ' + result.name);
      return result;
    } finally { this.reader.unmap(); }
  }
  destroy() { this.temporal?.destroy(); this.surface?.destroy(); this.reader?.destroy(); if (!this.backend.destroyed) for (const buffer of this.buffers) this.backend.releaseBufferResource(buffer); this.buffers.length = 0; this.groups = undefined; this.pipelines = undefined; }
}
