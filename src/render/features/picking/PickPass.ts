import type { ScenePickResult } from '../../../shared/data/ScenePick.js';
import type { IndexedDraw } from '../../gpu/IndexedDraw.js';
import type { SceneDepthSnapshot } from '../../pipeline/contracts/SceneDepth.js';
import highLow from '../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import modelVertex from '../model/shaders/staticModelVertex.wgsl';
import modelPick from './shaders/modelPick.wgsl';

export interface PickRequest {
  u: number;
  v: number;
  draw: (pick: PickDraws) => void;
  resolve: (hit: ScenePickResult | undefined) => void;
  reject: (e: unknown) => void;
}
export type ResolvePick = (
  placement: number,
  index: number,
  vertex: number
) => ScenePickResult | Promise<ScenePickResult>;
/** Click-only integer raster. Copying the scene depth preserves terrain and other opaque occluders.
 * A private depth attachment lets visible glass compete for the nearest hit without changing scene depth. */
export class PickPass {
  private readonly pipelines = new Map<string, GPURenderPipeline>();
  private readonly modules = new Map<string, GPUShaderModule>();
  readonly rangeLayout: GPUBindGroupLayout;
  readonly tokenLayout: GPUBindGroupLayout;
  readonly visPickDepthLayout: GPUBindGroupLayout;
  constructor(readonly device: GPUDevice) {
    this.rangeLayout = device.createBindGroupLayout({
      entries: [0, 1].map((binding) => ({
        binding,
        visibility: GPUShaderStage.VERTEX,
        buffer: { type: 'read-only-storage' },
      })),
    });
    this.tokenLayout = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } }],
    });
    this.visPickDepthLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
      ],
    });
  }
  pipeline(kind: 'model' | 'range', mode: number, source: GPURenderPipeline): GPURenderPipeline {
    const range = kind === 'range';
    const key = kind + mode;
    let pipeline = this.pipelines.get(key);
    if (!pipeline) {
      let module = this.modules.get(kind);
      if (!module) {
        module = this.device.createShaderModule({
          label: 'scene pick',
          code: highLow + modelVertex + modelPick,
        });
        this.modules.set(kind, module);
      }
      const layouts = [source.getBindGroupLayout(0), source.getBindGroupLayout(1)];
      if (range) {
        layouts.push(this.rangeLayout);
      }
      pipeline = this.device.createRenderPipeline({
        label: key + ' pick',
        layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
        vertex: {
          module,
          entryPoint: range ? 'pickRange' : 'pickModel',
          buffers: range
            ? []
            : [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }],
        },
        fragment: { module, entryPoint: 'pickFragment', targets: [{ format: 'rgba32uint' }] },
        primitive: { frontFace: mode === 1 ? 'cw' : 'ccw', cullMode: mode === 2 ? 'none' : 'back' },
        depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater-equal' },
      });
      this.pipelines.set(key, pipeline);
    }
    return pipeline;
  }
  encode(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    jobs: readonly PickRequest[],
    paused: boolean,
    mznDepthView?: GPUTextureView
  ): (submitted: boolean) => Promise<void> {
    const size = { width: depth.width, height: depth.height };
    const pixels = jobs.map(({ u, v }) => ({
      x: Math.floor(u * size.width),
      y: Math.floor(v * size.height),
    }));
    const xs = pixels.map((p) => p.x);
    const ys = pixels.map((p) => p.y);
    const left = Math.min(...xs);
    const top = Math.min(...ys);
    const color = this.device.createTexture({
      label: 'pick identity',
      size,
      format: 'rgba32uint',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const z = this.device.createTexture({
      label: 'pick occluders',
      size,
      format: 'depth32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST,
    });
    const out = this.device.createBuffer({
      label: 'pick pixels',
      size: jobs.length * 16,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const transient: GPUBuffer[] = [];
    const resolvers: ResolvePick[] = [];
    let mapped = false;
    const release = () => {
      color.destroy();
      z.destroy();
      for (const b of transient) {
        b.destroy();
      }
      if (mapped) {
        out.unmap();
      }
      out.destroy();
    };
    try {
      encoder.copyTextureToTexture(
        { texture: depth.texture, aspect: 'depth-only' },
        { texture: z, aspect: 'depth-only' },
        size
      );
      const pass = encoder.beginRenderPass({
        label: 'scene.pick',
        colorAttachments: [
          { view: color.createView(), clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' },
        ],
        depthStencilAttachment: { view: z.createView(), depthLoadOp: 'load', depthStoreOp: 'discard' },
      });
      pass.setScissorRect(left, top, Math.max(...xs) - left + 1, Math.max(...ys) - top + 1);
      const visPickDepthGroup = this.device.createBindGroup({
        label: 'pick vis depth guard',
        layout: this.visPickDepthLayout,
        entries: [
          { binding: 0, resource: mznDepthView ?? depth.view },
          { binding: 1, resource: depth.view },
        ],
      });
      jobs[0]!.draw(new PickDraws(this, pass, paused, resolvers, transient, visPickDepthGroup));
      pass.end();
      for (const [i, origin] of pixels.entries()) {
        encoder.copyTextureToBuffer({ texture: color, origin }, { buffer: out, offset: 16 * i }, [1, 1]);
      }
    } catch (error) {
      release();
      throw error;
    }
    return async (submitted) => {
      if (!submitted) {
        release();
        throw new Error('Pick frame was discarded.');
      }
      let words: Uint32Array;
      try {
        await out.mapAsync(GPUMapMode.READ);
        mapped = true;
        words = new Uint32Array(out.getMappedRange()).slice();
      } finally {
        release();
      }
      for (const [i, job] of jobs.entries()) {
        const at = i * 4;
        const token = words[at]!;
        if (!token) {
          job.resolve(undefined);
        } else {
          try {
            void Promise.resolve(resolvers[token - 1]!(words[at + 1]!, words[at + 2]!, words[at + 3]!)).then(
              job.resolve,
              job.reject
            );
          } catch (error) {
            job.reject(error);
          }
        }
      }
    };
  }
}
export class PickDraws {
  constructor(
    readonly owner: PickPass,
    readonly pass: GPURenderPassEncoder,
    readonly paused: boolean,
    private readonly resolvers: ResolvePick[],
    private readonly transient: GPUBuffer[],
    readonly visPickDepthGroup: GPUBindGroup
  ) {}
  model(draw: IndexedDraw, mode: number, resolve: ResolvePick): void {
    const token = this.resolvers.push(resolve);
    this.pass.setPipeline(this.owner.pipeline('model', mode, draw.pipeline));
    for (const cmd of draw.bindings.bindGroups.slice(0, 2)) {
      this.pass.setBindGroup(cmd.index, cmd.record.bindGroup!, cmd.dynamicOffsets);
    }
    this.pass.setVertexBuffer(0, draw.positions);
    this.pass.setIndexBuffer(draw.indices, draw.indexFormat);
    this.pass.drawIndexed(draw.indexCount, 1, draw.firstIndex ?? 0, 0, token);
  }
  range(draw: IndexedDraw, mode: number, resolve: ResolvePick): void {
    const token = this.resolvers.push(resolve);
    this.pass.setPipeline(this.owner.pipeline('range', mode, draw.pipeline));
    for (const cmd of draw.bindings.bindGroups.slice(0, 2)) {
      this.pass.setBindGroup(cmd.index, cmd.record.bindGroup!, cmd.dynamicOffsets);
    }
    this.pass.setBindGroup(
      2,
      this.owner.device.createBindGroup({
        layout: this.owner.rangeLayout,
        entries: [
          { binding: 0, resource: { buffer: draw.positions } },
          { binding: 1, resource: { buffer: draw.indices } },
        ],
      })
    );
    this.pass.draw(draw.indexCount, 1, draw.firstIndex ?? 0, token);
  }
  clusterToken(resolve: ResolvePick): void {
    const token = this.resolvers.push(resolve);
    const b = this.owner.device.createBuffer({
      size: 4,
      usage: GPUBufferUsage.UNIFORM,
      mappedAtCreation: true,
    });
    new Uint32Array(b.getMappedRange())[0] = token;
    b.unmap();
    this.transient.push(b);
    this.pass.setBindGroup(
      3,
      this.owner.device.createBindGroup({
        layout: this.owner.tokenLayout,
        entries: [{ binding: 0, resource: { buffer: b } }],
      })
    );
  }
}
