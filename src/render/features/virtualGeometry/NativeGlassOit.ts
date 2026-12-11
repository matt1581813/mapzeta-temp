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
const OIT_TILE_SHIFT = 4;
const OIT_TILE_SIZE = 1 << OIT_TILE_SHIFT;
const MAX_OIT_NODES = 4_000_000;

interface Screen {
  bundles: WeakMap<NativeGpuClusterRaster, { banks: number; bundles: GPURenderBundle[] }>[];
  depth: SceneDepthSnapshot;
  buffers: GPUBuffer[];
  counters: GPUBuffer;
  initCounters: GPUBuffer;
  heads: GPUBuffer;
  tileSeen: GPUBuffer;
  collect: GPUBindGroup;
  resolve: GPUBindGroup;
  color: GPURenderPassColorAttachment;
  pass: GPURenderPassDescriptor;
  resolvePass: GPURenderPassDescriptor;
  coveragePass: GPURenderPassDescriptor | undefined;
  motionView: GPUTextureView | undefined;
}

/** One sparse-tile fragment list for visible tiles with Early-Z rejection and self-clearing resolve. */
export class NativeGlassOit {
  private readonly _modules: ShaderModuleHandle[] = [];
  private readonly _pipelines: Pipelines = [];
  private _collectLayout!: GPUBindGroupLayout;
  private _resolveLayout!: GPUBindGroupLayout;
  private _screen: Screen | undefined;
  private _variant = 0;
  private _needsFullClear = true;

  private constructor(private readonly _backend: WebGPUBackend) {}

  get collectLayout(): GPUBindGroupLayout {
    return this._collectLayout;
  }

  get collectBindGroup(): GPUBindGroup | undefined {
    return this._screen?.collect;
  }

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
      ...[0, 1, 2, 3, 4].map((binding) => ({ binding, visibility: f, buffer: { type: 'storage' as const } })),
      { binding: 5, visibility: f, texture: { sampleType: 'depth' } },
    ]);
    const resolve = await group([
      { binding: 0, visibility: f, buffer: { type: 'storage' as const } },
      { binding: 1, visibility: f, buffer: { type: 'read-only-storage' as const } },
      { binding: 2, visibility: f, buffer: { type: 'storage' as const } },
      { binding: 3, visibility: v, buffer: { type: 'read-only-storage' as const } },
      { binding: 4, visibility: v | f, buffer: { type: 'uniform' as const, minBindingSize: 16 } },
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
    const fv = await acquire('glassOit.tileQuad', 'vertex', ['tileQuad'], resolveSource);
    const fr = await acquire('glassOit.resolve', 'fragment', ['resolveGlass'], resolveSource);
    const coverage = await acquire(
      'glassOit.resolveTemporal',
      'fragment',
      ['resolveGlass'],
      TemporalSurfaceShaders.translucentFragment(resolveSource, 'nearestDepth')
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
            vertex: { module: fv, entryPoint: 'tileQuad' },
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
    if (this._needsFullClear) {
      encoder.clearBuffer(screen.heads);
      encoder.clearBuffer(screen.tileSeen);
    }
    this._needsFullClear = true;
    encoder.copyBufferToBuffer(screen.initCounters, 0, screen.counters, 0, 20);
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
    // The sorted sparse-tile OIT list supplies the nearest contributing fixed-world glass surface.
    const pass = encoder.beginRenderPass(history ? screen.coveragePass! : screen.resolvePass);
    pass.setPipeline(this._pipelines[this._variant + (history ? 7 : 6)]!.pipeline!);
    pass.setBindGroup(0, screen.resolve);
    pass.drawIndirect(screen.counters, 4);
    pass.end();
    this._needsFullClear = false;
    if (history) {
      history.currentHasTranslucency = true;
    }
  }
  private _resize(depth: SceneDepthSnapshot, view: GPURenderPassColorAttachment['view']): void {
    this.releaseScreen();
    const b = this._backend;
    const width = depth.width;
    const height = depth.height;
    const tilesX = Math.ceil(width / OIT_TILE_SIZE);
    const tilesY = Math.ceil(height / OIT_TILE_SIZE);
    const tileCount = Math.max(1, tilesX * tilesY);
    const pixels = Math.max(1, width * height);
    const nodes = Math.min(
      MAX_OIT_NODES,
      pixels * 2,
      Math.floor(Math.min(b.device.limits.maxBufferSize, b.device.limits.maxStorageBufferBindingSize) / 16)
    );
    const buffers: GPUBuffer[] = [];
    try {
      const heads = b.createBufferResource({
        label: 'Scene glass OIT heads',
        size: pixels * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      buffers.push(heads);
      const nodeBuffer = b.createBufferResource({
        label: 'Scene glass OIT nodes',
        size: nodes * 16,
        usage: GPUBufferUsage.STORAGE,
      });
      buffers.push(nodeBuffer);
      const counters = b.createBufferResource({
        label: 'Scene glass OIT counters',
        size: 20,
        usage:
          GPUBufferUsage.STORAGE |
          GPUBufferUsage.INDIRECT |
          GPUBufferUsage.COPY_DST |
          GPUBufferUsage.COPY_SRC,
      });
      buffers.push(counters);
      const initCounters = b.createBufferResource({
        label: 'Scene glass OIT init counters',
        size: 20,
        usage: GPUBufferUsage.COPY_SRC,
        mappedAtCreation: true,
      });
      buffers.push(initCounters);
      new Uint32Array(initCounters.getMappedRange()).set([0, 6, 0, 0, 0]);
      initCounters.unmap();
      const tileSeen = b.createBufferResource({
        label: 'Scene glass OIT tileSeen',
        size: tileCount * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      buffers.push(tileSeen);
      const activeTiles = b.createBufferResource({
        label: 'Scene glass OIT activeTiles',
        size: tileCount * 4,
        usage: GPUBufferUsage.STORAGE,
      });
      buffers.push(activeTiles);
      const oitParams = b.createBufferResource({
        label: 'Scene glass OIT params',
        size: 16,
        usage: GPUBufferUsage.UNIFORM,
        mappedAtCreation: true,
      });
      buffers.push(oitParams);
      new Uint32Array(oitParams.getMappedRange()).set([width, height, tilesX, tilesY]);
      oitParams.unmap();

      const collect = b.device.createBindGroup({
        layout: this._collectLayout,
        entries: [
          { binding: 0, resource: { buffer: heads } },
          { binding: 1, resource: { buffer: nodeBuffer } },
          { binding: 2, resource: { buffer: counters } },
          { binding: 3, resource: { buffer: tileSeen } },
          { binding: 4, resource: { buffer: activeTiles } },
          { binding: 5, resource: depth.view },
        ],
      });
      const resolve = b.device.createBindGroup({
        layout: this._resolveLayout,
        entries: [
          { binding: 0, resource: { buffer: heads } },
          { binding: 1, resource: { buffer: nodeBuffer } },
          { binding: 2, resource: { buffer: tileSeen } },
          { binding: 3, resource: { buffer: activeTiles } },
          { binding: 4, resource: { buffer: oitParams } },
        ],
      });
      const color: GPURenderPassColorAttachment = { view, loadOp: 'load', storeOp: 'store' };
      this._screen = {
        depth,
        bundles: [new WeakMap(), new WeakMap()],
        buffers,
        counters,
        initCounters,
        heads,
        tileSeen,
        collect,
        resolve,
        color,
        coveragePass: undefined,
        motionView: undefined,
        pass: {
          label: 'MZTT transparent clusters',
          colorAttachments: [color],
        },
        resolvePass: {
          label: 'MZTT transparent resolve',
          colorAttachments: [color],
        },
      };
      this._needsFullClear = true;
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
      this._needsFullClear = true;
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
