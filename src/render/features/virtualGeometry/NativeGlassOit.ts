import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { SceneDepthSnapshot } from '../../pipeline/contracts/SceneDepth.js';
import type { IndexedDraw } from '../../gpu/IndexedDraw.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import highLow from '../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import nativeGlassOitInsertCode from '../../gpu/shaderLibrary/nativeGlassOitInsert.wgsl';
import indexedVertex from '../model/shaders/staticModelVertex.wgsl';
import collectSource from './shaders/nativeGlassCollect.wgsl';
import resolveSource from './shaders/nativeGlassResolve.wgsl';
import { TemporalSurfaceShaders } from '../temporalReconstruction/TemporalSurfaceShaders.js';
import type { TemporalHistory } from '../temporalReconstruction/TemporalHistory.js';

type Pipelines = PipelineHandle<GPURenderPipeline>[];
const OIT_HEAD_TILE_W = 8;
const OIT_HEAD_TILE_H = 4;
const OIT_COUNTERS_BYTES = 4;
const OIT_INITIAL_LAYER_BUDGET = 2;
const OIT_MAX_LAYER_BUDGET = 6;
const OIT_WATERMARK_POLL_INTERVAL = 8;
const OIT_OVERFLOW_DIAG_INTERVAL = 32;
const OIT_SHRINK_POLL_STREAK = 8;
const MAX_OIT_NODES = 16_777_216;
const MAX_STORAGE_BINDING_BYTES = 128 * 1024 * 1024;

interface Screen {
  depth: SceneDepthSnapshot;
  buffers: GPUBuffer[];
  counters: GPUBuffer;
  initCounters: GPUBuffer;
  readback: GPUBuffer;
  readbackEncoded: boolean;
  readbackBusy: boolean;
  nodes: number;
  maxNodes: number;
  heads: GPUBuffer;
  collect: GPUBindGroup;
  resolve: GPUBindGroup;
  color: GPURenderPassColorAttachment;
  pass: GPURenderPassDescriptor;
  resolvePass: GPURenderPassDescriptor;
  coveragePass: GPURenderPassDescriptor | undefined;
  motionView: GPUTextureView | undefined;
}

/** Per-pixel OIT fragment list with 8x4 cache-line-aligned heads, dual-bank linear AoS nodes, and self-clearing fullscreen resolve. */
export class NativeGlassOit {
  private readonly _modules: ShaderModuleHandle[] = [];
  private readonly _pipelines: Pipelines = [];
  private _collectLayout!: GPUBindGroupLayout;
  private _resolveLayout!: GPUBindGroupLayout;
  private _screen: Screen | undefined;
  private _variant = 0;
  private _needsFullClear = true;
  private _layerBudget = OIT_INITIAL_LAYER_BUDGET;
  private _pendingResize = false;
  private _watermarkTick = 0;
  private _lowWaterStreak = 0;
  private _overflowFrames = 0;
  private _lastUsedNodes = 0;
  private _destroyed = false;

  private constructor(private readonly _backend: WebGPUBackend) {}

  get collectLayout(): GPUBindGroupLayout {
    return this._collectLayout;
  }

  get collectBindGroup(): GPUBindGroup | undefined {
    return this._screen?.collect;
  }

  get nodeCapacity(): number {
    return this._screen?.nodes ?? 0;
  }

  /** Number of sampled frames where glass fragments exceeded current dual-bank OIT node capacity. */
  get overflowFrames(): number {
    return this._overflowFrames;
  }

  /** Most recently sampled OIT fragment node count from async high-water readback. */
  get lastUsedNodes(): number {
    return this._lastUsedNodes;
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
      ...[0, 1, 2, 3].map((binding) => ({ binding, visibility: f, buffer: { type: 'storage' as const } })),
      { binding: 4, visibility: f, texture: { sampleType: 'depth' } },
    ]);
    const resolve = await group([
      { binding: 0, visibility: f, buffer: { type: 'storage' as const } },
      { binding: 1, visibility: f, buffer: { type: 'read-only-storage' as const } },
      { binding: 2, visibility: f, buffer: { type: 'read-only-storage' as const } },
      { binding: 3, visibility: f, buffer: { type: 'uniform' as const, minBindingSize: 16 } },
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
    const indexed = await b.pipelineLayouts.getOrCreate([instance, view, empty, collect]);
    const composite = await b.pipelineLayouts.getOrCreate([resolve, empty, empty, empty]);
    const acquire = async (id: string, stage: 'vertex' | 'fragment', entryPoints: string[], code: string) => {
      const handle = await b.shaderCompiler.acquireModule({
        source: await createShaderSource({ id, stage, entryPoints, code }),
      });
      this._modules.push(handle);
      return handle;
    };
    const iv = await acquire('glassOit.indexed', 'vertex', ['main'], highLow + indexedVertex);
    const fc = await acquire(
      'glassOit.collect',
      'fragment',
      ['collectIndexed'],
      `${nativeGlassOitInsertCode}\n${collectSource}`
    );
    const fv = await acquire('glassOit.fullscreenTri', 'vertex', ['fullscreenTri'], resolveSource);
    const fr = await acquire('glassOit.resolve', 'fragment', ['resolveGlass'], resolveSource);
    const coverage = await acquire(
      'glassOit.resolveTemporal',
      'fragment',
      ['resolveGlass'],
      TemporalSurfaceShaders.translucentFragment(resolveSource, 'nearestDepth')
    );
    const dynamicCoverage = await acquire(
      'glassOit.resolveTemporalDynamic',
      'fragment',
      ['resolveGlass'],
      TemporalSurfaceShaders.translucentFragment(resolveSource)
    );
    for (const format of [b.format, 'rgba16float'] as const) {
      for (const primitive of [
        { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
        { topology: 'triangle-list', frontFace: 'cw', cullMode: 'back' },
        { topology: 'triangle-list', cullMode: 'none' },
      ] as const) {
        this._pipelines.push(
          await b.pipelineCompiler.acquireRender({
            layout: indexed,
            vertex: {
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
              entryPoint: 'collectIndexed',
              targets: [{ format, writeMask: 0 }],
            },
            primitive,
          })
        );
      }
      const blend = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' };
      const color = { format, blend: { color: blend, alpha: blend } };
      for (const fragment of [fr, coverage, dynamicCoverage]) {
        this._pipelines.push(
          await b.pipelineCompiler.acquireRender({
            layout: composite,
            vertex: { module: fv, entryPoint: 'fullscreenTri' },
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
    if (this._screen?.depth !== depth || this._pendingResize) {
      this._pendingResize = false;
      this._resize(depth, view);
    }
    const screen = this._screen!;
    if (this._needsFullClear) {
      encoder.clearBuffer(screen.heads);
    }
    this._needsFullClear = true;
    encoder.copyBufferToBuffer(screen.initCounters, 0, screen.counters, 0, OIT_COUNTERS_BYTES);
    this._variant = format === 'rgba16float' ? 6 : 0;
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
  resolve(
    encoder: GPUCommandEncoder,
    history: TemporalHistory | undefined,
    dynamicMotion = false
  ): void {
    const screen = this._screen!;
    const motionView = history?.motion.view;
    if (screen.motionView !== motionView) {
      screen.motionView = motionView;
      screen.coveragePass = motionView && {
        label: 'MZTT transparent color and temporal coverage',
        colorAttachments: [screen.color, { view: motionView, loadOp: 'load', storeOp: 'store' }],
      };
    }
    // Use fixed-world static-glass depth encoding when geometry is static; switch to dynamic translucent coverage
    // when per-feature explode/transforms move glass in world space so TAA never ghosts moving glass under a still camera.
    const pass = encoder.beginRenderPass(history ? screen.coveragePass! : screen.resolvePass);
    const resolveOffset = history ? (dynamicMotion ? 5 : 4) : 3;
    pass.setPipeline(this._pipelines[this._variant + resolveOffset]!.pipeline!);
    pass.setBindGroup(0, screen.resolve);
    pass.draw(3);
    pass.end();
    this._needsFullClear = false;
    const canGrow = screen.nodes < screen.maxNodes && this._layerBudget < OIT_MAX_LAYER_BUDGET;
    const canShrink = this._layerBudget > OIT_INITIAL_LAYER_BUDGET;
    const pollInterval = canGrow || canShrink ? OIT_WATERMARK_POLL_INTERVAL : OIT_OVERFLOW_DIAG_INTERVAL;
    if (!screen.readbackBusy && !screen.readbackEncoded && ++this._watermarkTick >= pollInterval) {
      encoder.copyBufferToBuffer(screen.counters, 0, screen.readback, 0, 4);
      screen.readbackEncoded = true;
      this._watermarkTick = 0;
    }
    if (history) {
      history.currentHasTranslucency = true;
    }
  }

  /** Kick off or discard the encoded OIT high-water readback once frame submission settles. */
  settle(submitted: boolean): void {
    const screen = this._screen;
    if (screen === undefined || !screen.readbackEncoded) {
      return;
    }
    screen.readbackEncoded = false;
    if (!submitted || this._destroyed) {
      return;
    }
    screen.readbackBusy = true;
    screen.readback.mapAsync(1, 0, 4).then(
      () => {
        try {
          if (this._destroyed || this._screen !== screen) {
            return;
          }
          const usedNodes = new Uint32Array(screen.readback.getMappedRange(0, 4))[0]!;
          this._lastUsedNodes = usedNodes;
          if (usedNodes > screen.nodes) {
            this._overflowFrames++;
          }
          if (
            usedNodes >= Math.floor(screen.nodes * 0.75) &&
            screen.nodes < screen.maxNodes &&
            this._layerBudget < OIT_MAX_LAYER_BUDGET
          ) {
            this._lowWaterStreak = 0;
            this._layerBudget = Math.min(
              OIT_MAX_LAYER_BUDGET,
              usedNodes >= screen.nodes ? this._layerBudget * 2 : this._layerBudget + 1
            );
            this._pendingResize = true;
          } else if (
            this._layerBudget > OIT_INITIAL_LAYER_BUDGET &&
            usedNodes <= Math.floor(screen.nodes * 0.25)
          ) {
            if (++this._lowWaterStreak >= OIT_SHRINK_POLL_STREAK) {
              this._lowWaterStreak = 0;
              this._layerBudget = Math.max(OIT_INITIAL_LAYER_BUDGET, this._layerBudget - 1);
              this._pendingResize = true;
            }
          } else {
            this._lowWaterStreak = 0;
          }
        } finally {
          if (!this._destroyed && this._screen === screen) {
            screen.readback.unmap();
          }
          screen.readbackBusy = false;
        }
      },
      () => {
        screen.readbackBusy = false;
      }
    );
  }

  private _resize(depth: SceneDepthSnapshot, view: GPURenderPassColorAttachment['view']): void {
    if (this._screen !== undefined && (this._screen.depth.width !== depth.width || this._screen.depth.height !== depth.height)) {
      this._layerBudget = OIT_INITIAL_LAYER_BUDGET;
    }
    this.releaseScreen();
    const b = this._backend;
    const width = depth.width;
    const height = depth.height;
    const tilesX8 = Math.max(1, Math.ceil(width / OIT_HEAD_TILE_W));
    const tilesY4 = Math.max(1, Math.ceil(height / OIT_HEAD_TILE_H));
    const headWords = tilesX8 * tilesY4 * (OIT_HEAD_TILE_W * OIT_HEAD_TILE_H);
    const pixels = Math.max(1, width * height);
    const maxBindingBytes = Math.min(
      b.device.limits.maxBufferSize,
      b.device.limits.maxStorageBufferBindingSize,
      MAX_STORAGE_BINDING_BYTES
    );
    const headsBytes = headWords * 4;
    if (headsBytes > maxBindingBytes) {
      throw new RangeError(
        `NativeGlassOit heads buffer (${headsBytes} B for ${width}x${height}) exceeds max storage binding limit (${maxBindingBytes} B).`
      );
    }
    const bankCapByDevice = Math.max(1, Math.floor(maxBindingBytes / 16));
    const maxNodes = Math.min(MAX_OIT_NODES, bankCapByDevice * 2);
    const nodes = Math.max(2, Math.min(maxNodes, Math.ceil(pixels * this._layerBudget)));
    const bank0Nodes = Math.min(nodes, bankCapByDevice);
    const bank1Nodes = nodes > bank0Nodes ? Math.max(2, nodes - bank0Nodes) : 1;
    const totalCap = bank0Nodes + (bank1Nodes > 1 ? bank1Nodes : 0);
    const buffers: GPUBuffer[] = [];
    try {
      const heads = b.createBufferResource({
        label: 'Scene glass OIT heads',
        size: headsBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      buffers.push(heads);
      const nodes0 = b.createBufferResource({
        label: 'Scene glass OIT nodes0',
        size: bank0Nodes * 16,
        usage: GPUBufferUsage.STORAGE,
      });
      buffers.push(nodes0);
      const nodes1 = b.createBufferResource({
        label: 'Scene glass OIT nodes1',
        size: bank1Nodes * 16,
        usage: GPUBufferUsage.STORAGE,
      });
      buffers.push(nodes1);
      const counters = b.createBufferResource({
        label: 'Scene glass OIT counters',
        size: OIT_COUNTERS_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
      });
      buffers.push(counters);
      const initCounters = b.createBufferResource({
        label: 'Scene glass OIT init counters',
        size: OIT_COUNTERS_BYTES,
        usage: GPUBufferUsage.COPY_SRC,
        mappedAtCreation: true,
      });
      buffers.push(initCounters);
      new Uint32Array(initCounters.getMappedRange()).set([0]);
      initCounters.unmap();
      const readback = b.createBufferResource({
        label: 'Scene glass OIT watermark readback',
        size: 16,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      buffers.push(readback);
      const oitParams = b.createBufferResource({
        label: 'Scene glass OIT params',
        size: 16,
        usage: GPUBufferUsage.UNIFORM,
        mappedAtCreation: true,
      });
      buffers.push(oitParams);
      new Uint32Array(oitParams.getMappedRange()).set([width, height, tilesX8, tilesY4]);
      oitParams.unmap();

      const collect = b.device.createBindGroup({
        layout: this._collectLayout,
        entries: [
          { binding: 0, resource: { buffer: heads } },
          { binding: 1, resource: { buffer: nodes0 } },
          { binding: 2, resource: { buffer: nodes1 } },
          { binding: 3, resource: { buffer: counters } },
          { binding: 4, resource: depth.view },
        ],
      });
      const resolve = b.device.createBindGroup({
        layout: this._resolveLayout,
        entries: [
          { binding: 0, resource: { buffer: heads } },
          { binding: 1, resource: { buffer: nodes0 } },
          { binding: 2, resource: { buffer: nodes1 } },
          { binding: 3, resource: { buffer: oitParams } },
        ],
      });
      const color: GPURenderPassColorAttachment = { view, loadOp: 'load', storeOp: 'store' };
      this._screen = {
        depth,
        buffers,
        counters,
        initCounters,
        readback,
        readbackEncoded: false,
        readbackBusy: false,
        nodes: totalCap,
        maxNodes,
        heads,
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
      this._watermarkTick = 0;
      this._lowWaterStreak = 0;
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
      this._pendingResize = false;
      this._watermarkTick = 0;
      this._lowWaterStreak = 0;
    }
  }
  destroy(): void {
    this._destroyed = true;
    this.releaseScreen();
    for (const p of this._pipelines) {
      this._backend.pipelineCompiler.release(p);
    }
    for (const m of this._modules) {
      this._backend.shaderCompiler.release(m);
    }
  }
}
