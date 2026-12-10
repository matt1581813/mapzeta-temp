import { CloudTemporalResolve } from '../../../../src/render/features/temporalReconstruction/clouds/CloudTemporalResolve.ts';
import { TemporalSurface } from '../temporal/TemporalSurface.mjs';

export const alphaFragmentCases = Object.freeze([
  { name: 'alpha-initial-current', currentAlpha: .5, historyAlpha: .5, expectedRGB: 1, expectedAlpha: .5 },
  { name: 'alpha-stable-history', currentAlpha: .5, historyAlpha: .5, expectedRGB: 1.5, expectedAlpha: .5 },
  { name: 'alpha-changing-opacity-keeps-valid-rgb', currentAlpha: .2, historyAlpha: .8, expectedRGB: 1.5, expectedAlpha: .2 },
  { name: 'alpha-current-outlier-valid-history', pattern: 1, historyAlpha: 1, expectedRGB: 1, expectedAlpha: .7396504722 },
  { name: 'alpha-current-outlier-incomplete-history', pattern: 1, historyAlpha: 1, complete: 0, expectedRGB: 1, expectedAlpha: 1 },
  { name: 'alpha-current-outlier-front-mismatch', pattern: 1, historyAlpha: 1, historyFront: 2000, expectedRGB: 1, expectedAlpha: 1 },
  { name: 'alpha-partial-taps-excluded', pattern: 2, historyAlpha: .8, expectedRGB: 1, expectedAlpha: .2 },
  { name: 'alpha-empty-cloud-no-old-radiance', pattern: 3, historyAlpha: .8, expectedRGB: 0, expectedAlpha: 0, expectedFront: -1 },
  { name: 'alpha-content-reset-current', currentAlpha: .2, historyAlpha: .8, invalidate: true, expectedRGB: 1, expectedAlpha: .2 },
  { name: 'alpha-history-recovers-after-reset', currentAlpha: .5, historyAlpha: .5, expectedRGB: 1.5, expectedAlpha: .5 },
]);

const seed = `struct Seed {signal:vec4f,shape:vec4f}
@group(0) @binding(0) var<uniform> seed:Seed;
@vertex fn vertex(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[i],0,1);}
struct Signal {@location(0) color:vec4f,@location(1) front:f32,@location(2) guide:f32}
@fragment fn fragment(@builtin(position) p:vec4f)->Signal {
 if(seed.signal.x>.5){return Signal(vec4f(vec3f(seed.signal.y),seed.shape.x),seed.signal.z,seed.signal.w);}
 let pixel=vec2u(p.xy);let odd=((pixel.x+pixel.y)&1u)==1u;let value=select(1.0,3.0,odd);
 if(seed.shape.y==1.0){if(all(pixel==vec2u(1))){return Signal(vec4f(1),1000.0,-1.0);}return Signal(vec4f(0),-1.0,-1.0);}
 if(seed.shape.y==2.0){return Signal(vec4f(vec3f(value),select(.2,.8,odd)),1000.0,select(-1.0,100.0,odd));}
 if(seed.shape.y==3.0){return Signal(vec4f(0),-1.0,-1.0);}
 return Signal(vec4f(vec3f(value),seed.shape.x),1000.0,-1.0);
}`;

/** Seed external signals, then execute the actual production history/Alpha fragment. */
export class AlphaFragmentControls {
  static async create(backend, scene) {
    const owner = new AlphaFragmentControls(backend, scene);
    try { await owner.prepare(); return owner; }
    catch (error) { owner.destroy(); throw error; }
  }
  constructor(backend, scene) { Object.assign(this, { backend, scene }); this.buffers = []; }
  async prepare() {
    const b = this.backend;
    this.surface = await TemporalSurface.create(b, 16, 16);
    this.temporal = await CloudTemporalResolve.create(b, this.scene, this.surface);
    const module = b.createShaderModule({ label: 'External Alpha current/history seed', code: seed });
    const group = await b.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', minBindingSize: 32 } }] });
    const layout = await b.createPipelineLayout({ bindGroupLayouts: [group] });
    this.pipelines = [];
    for (const format of ['r32float', 'r8unorm']) this.pipelines.push(await b.createRenderPipelineAsync({ layout, vertex: { module, entryPoint: 'vertex' }, fragment: { module, entryPoint: 'fragment', targets: [{ format: 'rgba32float' }, { format: 'r32float' }, { format }] }, primitive: { topology: 'triangle-list' } }));
    this.groups = [];
    for (let index = 0; index < 2; index++) {
      const buffer = b.createBufferResource({ label: 'Alpha seed ' + index, size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }); this.buffers.push(buffer);
      this.groups.push(await b.createBindGroup({ layout: group, entries: [{ binding: 0, resource: { buffer } }] }));
    }
    this.reader = b.device.createBuffer({ label: 'Production Alpha fragment finite controls', size: 20480, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  }
  encode(encoder, view, light, control) {
    const b = this.backend, t = this.temporal, h = t.history;
    if (control.invalidate) t.invalidate('alpha-content-generation');
    this.scene.beginFrame(view, light); t.beginFrame(view); h.assertCanEncode(); this.surface.encode(encoder);
    b.device.queue.writeBuffer(this.buffers[0], 0, new Float32Array([0, 1, 1000, -1, control.currentAlpha ?? .5, control.pattern ?? 0, 0, 0]));
    b.device.queue.writeBuffer(this.buffers[1], 0, new Float32Array([1, 1.5, control.historyFront ?? 1000, control.complete ?? 1, control.historyAlpha, 0, 0, 0]));
    const prior = h.frames[h.readIndex], current = h.current;
    for (const [index, outputs] of [[current.color.view, current.front.view, current.truncatedLimit.view], [prior.color.view, prior.front.view, prior.complete.view]].entries()) {
      const pass = encoder.beginRenderPass({ label: 'Alpha external seed ' + index, colorAttachments: outputs.map(view => ({ view, loadOp: 'clear', storeOp: 'store' })) });
      try { pass.setPipeline(this.pipelines[index]); pass.setBindGroup(0, this.groups[index]); pass.draw(3); }
      finally { pass.end(); }
    }
    t.parameters.update(this.scene.coordinates, this.scene.currentParameters);
    const offset = t.parameters.values.extentPhase;
    this.pending = { ...control, inputHistoryComplete: control.complete ?? 1, inputHistoryFront: control.historyFront ?? 1000, historyWasValid: h.valid, targetPixel: [4 + (offset[2] + 1) % 4, 4 + offset[3]] };
    t._roles[h.readIndex].encode(encoder, t.output); h.markEncoded();
    for (const [index, target] of [t.output.color, t.output.front, t.output.complete, this.surface.coverage, this.surface.depth].entries()) encoder.copyTextureToBuffer({ texture: target.texture, aspect: index === 4 ? 'depth-only' : 'all' }, { buffer: this.reader, offset: index * 4096, bytesPerRow: 256 }, [16, 16]);
  }
  settle() { this.scene.endFrame(); this.temporal.settle(); }
  async read() {
    await this.reader.mapAsync(GPUMapMode.READ);
    try {
      const mapped = this.reader.getMappedRange(), result = { ...this.pending }, [x, y] = result.targetPixel;
      result.color = Array.from(new Float32Array(mapped, y * 256 + x * 16, 4));
      result.front = new Float32Array(mapped, 4096 + y * 256 + x * 4, 1)[0];
      result.complete = new Uint8Array(mapped, 8192 + y * 256 + x, 1)[0] / 255;
      result.coverage = new Float32Array(mapped, 12288 + y * 256 + x * 16 + 12, 1)[0];
      result.depth = new Float32Array(mapped, 16384 + y * 256 + x * 4, 1)[0];
      const expected = [result.expectedRGB, result.expectedRGB, result.expectedRGB, result.expectedAlpha];
      for (let channel = 0; channel < 4; channel++) if (!Number.isFinite(result.color[channel]) || Math.abs(result.color[channel] - expected[channel]) > 1e-5 + 1e-4 * Math.abs(expected[channel])) throw new Error('Production Alpha fragment failed: ' + result.name + ' channel ' + channel + ' actual ' + result.color[channel] + ' expected ' + expected[channel]);
      if (result.front !== (result.expectedFront ?? 1000) || result.complete !== 1 || result.coverage <= 0 || result.depth <= 0 || result.depth > 1) throw new Error('Production Alpha fragment front/provenance/raster failed: ' + result.name);
      return result;
    } finally { this.reader.unmap(); }
  }
  destroy() {
    this.temporal?.destroy(); this.surface?.destroy(); this.reader?.destroy();
    if (!this.backend.destroyed) for (const buffer of this.buffers) this.backend.releaseBufferResource(buffer);
    this.buffers.length = 0; this.groups = undefined; this.pipelines = undefined;
  }
}
