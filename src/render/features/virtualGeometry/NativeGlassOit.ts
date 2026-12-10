import type { NativeGpuClusterRaster } from './NativeGpuClusterRaster.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { SceneDepthSnapshot } from '../../pipeline/contracts/SceneDepth.js';
import type { IndexedDraw } from '../../gpu/IndexedDraw.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import highLow from '../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import indexedVertex from '../model/shaders/staticModelVertex.wgsl';
import clusterVertex from './shaders/nativeClusterRaster.wgsl';
import collectSource from './shaders/nativeGlassCollect.wgsl';
import resolveSource from './shaders/nativeGlassResolve.wgsl';
import { TemporalSurfaceShaders } from '../temporalReconstruction/TemporalSurfaceShaders.js';
import type { TemporalHistory } from '../temporalReconstruction/TemporalHistory.js';

type Pipelines = PipelineHandle<GPURenderPipeline>[];
interface Screen {
  bundles: WeakMap<NativeGpuClusterRaster, { banks: number; bundles: GPURenderBundle[] }>[];
  depth: SceneDepthSnapshot;
  buffers: GPUBuffer[];
  collect: GPUBindGroup;
  resolve: GPUBindGroup;
  color: GPURenderPassColorAttachment;
  pass: GPURenderPassDescriptor;
  coveragePass: GPURenderPassDescriptor | undefined;
  motionView: GPUTextureView | undefined;
}

/** One fragment list for the visible tiles. Geometry selection remains in the Nanite owners. */
export class NativeGlassOit {
  private readonly _modules: ShaderModuleHandle[] = [];
  private readonly _pipelines: Pipelines = [];
  private _collectLayout!: GPUBindGroupLayout;
  private _resolveLayout!: GPUBindGroupLayout;
  private _screen: Screen | undefined;
  private _variant = 0;

  private constructor(private readonly _backend: WebGPUBackend) {}

  static async create(backend: WebGPUBackend): Promise<NativeGlassOit> {
    const stage = new NativeGlassOit(backend);
    try {
      await stage._prepare();
      return stage;
    } catch (error) {
      stage.destroy();
      throw error;
    }
  }

  private async _prepare(): Promise<void> {
    const b = this._backend;
    const v = GPUShaderStage.VERTEX;
    const f = GPUShaderStage.FRAGMENT;
    const group = (entries: GPUBindGroupLayoutEntry[]) => b.bindGroupLayouts.getOrCreate({ entries });
    const empty = await group([]);
    const collect = await group([
      ...[0, 1, 2].map((binding) => ({ binding, visibility: f, buffer: { type: 'storage' as const } })),
      { binding: 3, visibility: f, texture: { sampleType: 'depth' } },
    ]);
    const resolve = await group([
      ...[0, 1].map((binding) => ({
        binding,
        visibility: f,
        buffer: { type: 'read-only-storage' as const },
      })),
      { binding: 2, visibility: f, texture: { sampleType: 'depth' } },
    ]);
    this._collectLayout = collect.layout;
    this._resolveLayout = resolve.layout;
    const instance = await group([
      {
        binding: 0,
        visibility: v | f,
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 48 },
      },
      { binding: 1, visibility: v, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 64 } },
    ]);
    const view = await group([
      { binding: 0, visibility: v, buffer: { type: 'uniform', minBindingSize: 96 } },
    ]);
    const bank = await group(
      Array.from({ length: 7 }, (_, binding) => ({
        binding,
        visibility: v,
        buffer: { type: 'read-only-storage' },
      }))
    );
    const frame = await group([
      { binding: 0, visibility: v | f, buffer: { type: 'uniform', minBindingSize: 112 } },
    ]);
    const indexed = await b.pipelineLayouts.getOrCreate([instance, view, empty, collect]);
    const cluster = await b.pipelineLayouts.getOrCreate([bank, view, frame, collect]);
    const composite = await b.pipelineLayouts.getOrCreate([resolve, empty, empty, empty]);
    const acquire = async (id: string, stage: 'vertex' | 'fragment', entryPoints: string[], code: string) => {
      const handle = await b.shaderCompiler.acquireModule({
        source: await createShaderSource({ id, stage, entryPoints, code }),
      });
      this._modules.push(handle);
      return handle;
    };
    const iv = await acquire('glassOit.indexed', 'vertex', ['main'], highLow + indexedVertex);
    const cv = await acquire('glassOit.cluster', 'vertex', ['drawCluster'], highLow + clusterVertex);
    const fc = await acquire(
      'glassOit.collect',
      'fragment',
      ['collectIndexed', 'collectCluster'],
      collectSource
    );
    const fv = await acquire('glassOit.fullscreen', 'vertex', ['fullscreen'], resolveSource);
    const fr = await acquire('glassOit.resolve', 'fragment', ['resolveGlass'], resolveSource);
    const coverage = await acquire(
      'glassOit.resolveTemporal',
      'fragment',
      ['resolveGlass'],
      TemporalSurfaceShaders.translucentFragment(resolveSource, 'depths[0]')
    );
    for (const format of [b.format, 'rgba16float'] as const) {
      for (const isCluster of [false, true]) {
        for (const primitive of [
          { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
          { topology: 'triangle-list', frontFace: 'cw', cullMode: 'back' },
          { topology: 'triangle-list', cullMode: 'none' },
        ] as const) {
          this._pipelines.push(
            await b.pipelineCompiler.acquireRender({
              layout: isCluster ? cluster : indexed,
              vertex: isCluster
                ? { module: cv, entryPoint: 'drawCluster' }
                : {
                    module: iv,
                    entryPoint: 'main',
                    buffers: [
                      {
                        arrayStride: 12,
                        attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
                      },
                    ],
                  },
              fragment: {
                module: fc,
                entryPoint: isCluster ? 'collectCluster' : 'collectIndexed',
                targets: [{ format, writeMask: 0 }],
              },
              primitive,
            })
          );
        }
      }
      const blend = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' };
      const color = { format, blend: { color: blend, alpha: blend } };
      for (const fragment of [fr, coverage]) {
        this._pipelines.push(
          await b.pipelineCompiler.acquireRender({
            layout: composite,
            vertex: { module: fv, entryPoint: 'fullscreen' },
            fragment: {
              module: fragment,
              entryPoint: 'resolveGlass',
              targets: fragment === fr ? [color] : [color, { format: 'rg16float' }],
            },
            primitive: { topology: 'triangle-list' },
          })
        );
      }
    }
  }

  begin(
    encoder: GPUCommandEncoder,
    view: GPURenderPassColorAttachment['view'],
    format: GPUTextureFormat,
    depth: SceneDepthSnapshot
  ): GPURenderPassEncoder {
    if (this._screen?.depth !== depth) {
      this._resize(depth, view);
    }
    const screen = this._screen!;
    encoder.clearBuffer(screen.buffers[0]!);
    encoder.clearBuffer(screen.buffers[2]!);
    this._variant = format === 'rgba16float' ? 8 : 0;
    screen.color.view = view;
    return encoder.beginRenderPass(screen.pass);
  }
  drawIndexed(pass: GPURenderPassEncoder, draw: IndexedDraw): void {
    pass.setPipeline(this._pipelines[this._variant + draw.glassWinding!]!.pipeline!);
    draw.bindings.setBindGroups(pass);
    pass.setBindGroup(3, this._screen!.collect);
    pass.setVertexBuffer(0, draw.positions);
    pass.setIndexBuffer(draw.indices, draw.indexFormat);
    if (draw.indirect) {
      pass.drawIndexedIndirect(draw.indirect.buffer, draw.indirect.offset);
    } else {
      pass.drawIndexed(draw.indexCount, 1, draw.firstIndex ?? 0);
    }
  }
  drawClusters(pass: GPURenderPassEncoder, raster: NativeGpuClusterRaster): void {
    const hdr = this._variant !== 0;
    const screen = this._screen!;
    const cache = screen.bundles[Number(hdr)]!;
    const bankGroups = raster.glassBankGroups;
    let recorded = cache.get(raster);
    if (!recorded || recorded.banks !== bankGroups) {
      const encoder = this._backend.device.createRenderBundleEncoder({
        label: 'native glass cluster indirect',
        colorFormats: [hdr ? 'rgba16float' : this._backend.format],
      });
      raster.recordGlass(encoder, this);
      recorded = { banks: bankGroups, bundles: [encoder.finish()] };
      cache.set(raster, recorded);
    }
    pass.executeBundles(recorded.bundles);
  }

  bindClusters(pass: GPURenderBundleEncoder, mode: number): void {
    pass.setPipeline(this._pipelines[this._variant + 3 + mode]!.pipeline!);
    pass.setBindGroup(3, this._screen!.collect);
  }
  resolve(encoder: GPUCommandEncoder, history: TemporalHistory | undefined): void {
    const screen = this._screen!;
    const motionView = history?.motion.view;
    if (screen.motionView !== motionView) {
      screen.motionView = motionView;
      screen.coveragePass = motionView && {
        label: 'MZTT transparent color and temporal coverage',
        colorAttachments: [screen.color, { view: motionView, loadOp: 'load', storeOp: 'store' }],
      };
    }
    // The sorted OIT list supplies the nearest contributing fixed-world glass surface.
    const pass = encoder.beginRenderPass(history ? screen.coveragePass! : screen.pass);
    pass.setPipeline(this._pipelines[this._variant + (history ? 7 : 6)]!.pipeline!);
    pass.setBindGroup(0, screen.resolve);
    pass.draw(3);
    pass.end();
    if (history) {
      history.currentHasTranslucency = true;
    }
  }
  private _resize(depth: SceneDepthSnapshot, view: GPURenderPassColorAttachment['view']): void {
    this.releaseScreen();
    const b = this._backend;
    const pixels = depth.width * depth.height;
    const nodes = Math.min(
      8_000_000,
      pixels * 4,
      Math.floor(Math.min(b.device.limits.maxBufferSize, b.device.limits.maxStorageBufferBindingSize) / 16)
    );
    const buffers: GPUBuffer[] = [];
    try {
      for (const [name, size, usage] of [
        ['heads', pixels * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST],
        ['nodes', nodes * 16, GPUBufferUsage.STORAGE],
        ['allocation count', 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC],
      ] as const) {
        buffers.push(b.createBufferResource({ label: 'Scene glass OIT ' + name, size, usage }));
      }
      const entries = buffers.map((buffer, binding) => ({ binding, resource: { buffer } }));
      const collect = b.device.createBindGroup({
        layout: this._collectLayout,
        entries: [...entries, { binding: 3, resource: depth.view }],
      });
      const resolve = b.device.createBindGroup({
        layout: this._resolveLayout,
        entries: [entries[0]!, entries[1]!, { binding: 2, resource: depth.view }],
      });
      const color: GPURenderPassColorAttachment = { view, loadOp: 'load', storeOp: 'store' };
      this._screen = {
        depth,
        bundles: [new WeakMap(), new WeakMap()],
        buffers,
        collect,
        resolve,
        color,
        coveragePass: undefined,
        motionView: undefined,
        pass: { label: 'MZTT transparent clusters', colorAttachments: [color] },
      };
    } catch (error) {
      for (const buffer of buffers) {
        b.releaseBufferResource(buffer);
      }
      throw error;
    }
  }
  releaseScreen(): void {
    if (this._screen) {
      for (const b of this._screen.buffers) {
        this._backend.releaseBufferResource(b);
      }
      this._screen = undefined;
    }
  }
  destroy(): void {
    this.releaseScreen();
    for (const p of this._pipelines) {
      this._backend.pipelineCompiler.release(p);
    }
    for (const m of this._modules) {
      this._backend.shaderCompiler.release(m);
    }
  }
}
