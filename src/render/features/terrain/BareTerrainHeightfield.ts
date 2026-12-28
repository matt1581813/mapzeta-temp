import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';
import {
  DEFAULT_GLOBAL_HEIGHTFIELD_HEIGHT,
  DEFAULT_GLOBAL_HEIGHTFIELD_WIDTH,
  HEIGHTFIELD_META_VALID,
  HEIGHTFIELD_NODATA_SENTINEL,
  HEIGHTFIELD_NODATA_THRESHOLD,
} from '../../../shared/heightfield/HeightfieldContract.js';
import type {
  BareTerrainHeightfieldStatistics,
  GlobalHeightfieldDescriptor,
  TerrainHeightGridData,
} from '../../../shared/heightfield/HeightfieldContract.js';
import {
  evaluateTerrainModifiersCpu,
  splitDoubleHighLow,
  type PreparedTerrainSurfaceModifiers,
} from '../../../shared/terrain/TerrainSurfaceModifiers.js';
import type { TerrainModificationMap } from './TerrainModificationMap.js';
import { TERRAIN_MODIFIER_UNIFORM_BYTES } from './TerrainModificationMap.js';
import modifiersCommonCode from './shaders/terrainModifiersCommon.wgsl';
import bareTerrainBlitCode from './shaders/bareTerrainBlit.wgsl';

const UNIFORM_STRIDE = 256;
const UNIFORM_BINDING_SIZE = 96;
const MAX_BLITS_PER_BATCH = 16;
/** Fixed 1 MiB staging storage buffer: holds 3× 259² tiles or 58× 67² tiles per batch with zero reallocations. */
const GRID_STAGING_FLOATS = 262144;
const GRID_STAGING_BYTES = GRID_STAGING_FLOATS * 4;
const MAX_LEVEL_DEPTH_DIVISOR = 64;
// Standard WebGPU bitmask constants (avoid relying on browser globals during Node unit tests).
const SHADER_STAGE_VERTEX = 0x1;
const SHADER_STAGE_FRAGMENT = 0x2;
const BUFFER_USAGE_COPY_DST = 0x0008;
const BUFFER_USAGE_UNIFORM = 0x0040;
const BUFFER_USAGE_STORAGE = 0x0080;
const TEXTURE_USAGE_COPY_SRC = 0x01;
const TEXTURE_USAGE_TEXTURE_BINDING = 0x04;
const TEXTURE_USAGE_RENDER_ATTACHMENT = 0x10;

/** Options for creating a Layer A bare-terrain heightfield owner. */
export interface BareTerrainHeightfieldOptions {
  readonly globalWidth?: number;
  readonly globalHeight?: number;
  /** Optional shared bidirectional TerrainModificationMap applied non-destructively during tile blits. */
  readonly modificationMap?: TerrainModificationMap;
}

/** Zero-copy GPU views and metadata exposed to fluid simulation, label anchoring and Layer B composition. */
export interface BareTerrainHeightfieldGpuBindings {
  readonly descriptor: GlobalHeightfieldDescriptor;
  readonly heightTexture: GPUTexture;
  readonly heightView: GPUTextureView;
  readonly metaTexture: GPUTexture;
  readonly metaView: GPUTextureView;
  readonly revision: number;
}

interface ResidentTileEntry {
  readonly key: string;
  readonly level: number;
  readonly grid: TerrainHeightGridData;
  readonly metaFlags: number;
}

interface PendingBlitEntry {
  readonly key: string;
  readonly level: number;
  readonly grid: TerrainHeightGridData;
  readonly metaFlags: number;
}

/**
 * Layer A real-time bare-terrain GPU heightfield (pure terrain only; zero dependency on model/).
 * Maintains a camera-independent global fixed lon/lat base map (r32float height + r8uint meta)
 * updated incrementally as DEM tiles publish, with zero GPU work on steady frames.
 */
export class BareTerrainHeightfield {
  readonly descriptor: GlobalHeightfieldDescriptor;
  private readonly _backend: WebGPUBackend;
  private readonly _resident = new Map<string, ResidentTileEntry>();
  private readonly _pending = new Map<string, PendingBlitEntry>();
  private readonly _uniformStage = new ArrayBuffer(MAX_BLITS_PER_BATCH * UNIFORM_STRIDE);
  private readonly _uniformF32 = new Float32Array(this._uniformStage);
  private readonly _uniformU32 = new Uint32Array(this._uniformStage);
  private readonly _gridStage = new Float32Array(GRID_STAGING_FLOATS);
  private _heightTexture: GPUTexture | undefined;
  private _heightView: GPUTextureView | undefined;
  private _metaTexture: GPUTexture | undefined;
  private _metaView: GPUTextureView | undefined;
  private _levelDepthTexture: GPUTexture | undefined;
  private _levelDepthView: GPUTextureView | undefined;
  private _uniformBuffer: GPUBuffer | undefined;
  private _gridBuffer: GPUBuffer | undefined;
  private _groupLayout: BindGroupLayoutRecord | undefined;
  private _bindGroup: GPUBindGroup | undefined;
  private _modMap: TerrainModificationMap | undefined;
  private _boundModGen = -1;
  private _fallbackModUniform: GPUBuffer | undefined;
  private _fallbackModOpTex: GPUTexture | undefined;
  private _fallbackModOpView: GPUTextureView | undefined;
  private _fallbackModCtrlTex: GPUTexture | undefined;
  private _fallbackModCtrlView: GPUTextureView | undefined;
  private _vertexModule: ShaderModuleHandle | undefined;
  private _fragmentModule: ShaderModuleHandle | undefined;
  private _pipeline: PipelineHandle<GPURenderPipeline> | undefined;
  private _globalCleared = false;
  private _blittedTileCount = 0;
  private _revision = 0;
  private _gpuBytes = 0;
  private _destroyed = false;

  private constructor(backend: WebGPUBackend, options?: BareTerrainHeightfieldOptions) {
    this._backend = backend;
    this._modMap = options?.modificationMap;
    const width = options?.globalWidth ?? DEFAULT_GLOBAL_HEIGHTFIELD_WIDTH;
    const height = options?.globalHeight ?? DEFAULT_GLOBAL_HEIGHTFIELD_HEIGHT;
    if (!Number.isInteger(width) || width < 16 || width > 8192 || !Number.isInteger(height) || height < 8 || height > 4096) {
      throw new RangeError('BareTerrainHeightfield global dimensions must be integers within 16..8192 x 8..4096.');
    }
    this.descriptor = Object.freeze({
      width,
      height,
      westRad: -Math.PI,
      southRad: -Math.PI * 0.5,
      eastRad: Math.PI,
      northRad: Math.PI * 0.5,
    });
  }

  /**
   * Prepare persistent global base-map textures, staging buffers and blit pipeline on the sole Scene device.
   * @param backend Existing Scene WebGPU backend.
   * @param options Optional global base-map resolution (defaults to 2048x1024).
   * @returns Ready Layer A bare-terrain heightfield owner.
   * @throws Native shader/pipeline/allocation errors after releasing partial ownership.
   */
  static async create(
    backend: WebGPUBackend,
    options?: BareTerrainHeightfieldOptions
  ): Promise<BareTerrainHeightfield> {
    const owner = new BareTerrainHeightfield(backend, options);
    try {
      await owner._initializeGpu();
      return owner;
    } catch (error) {
      owner.destroy();
      throw error;
    }
  }

  /**
   * Register a newly published bare-terrain tile height grid and queue it for incremental GPU blit.
   * @param key Stable tile address key (e.g. `${level}/${x}/${y}`).
   * @param level Quadtree level used for hardware depth priority (finer overwrites coarser).
   * @param grid Extracted tile height grid with Float64 referenceHeight and halo.
   * @param metaFlags Layer A meta flags (default HEIGHTFIELD_META_VALID).
   */
  ingestTile(
    key: string,
    level: number,
    grid: TerrainHeightGridData,
    metaFlags: number = HEIGHTFIELD_META_VALID
  ): void {
    if (this._destroyed) {
      return;
    }
    if (grid.relativeHeights.length > GRID_STAGING_FLOATS) {
      return;
    }
    this._resident.set(key, { key, level, grid, metaFlags });
    this._pending.set(key, { key, level, grid, metaFlags });
  }

  /**
   * Retire a tile from the resident CPU index when evicted by Globe LRU.
   * Already-blitted global GPU base-map texels remain intact so global fluid/labels keep continuous coverage.
   * @param key Tile address key previously passed to ingestTile.
   */
  retireTile(key: string): void {
    this._resident.delete(key);
    this._pending.delete(key);
  }

  /**
   * Attach or replace the shared bidirectional TerrainModificationMap and trigger a clean re-blit
   * of all resident tiles so Layer A reflects edits and undos without depth-lock staleness.
   */
  setModificationMap(modMap: TerrainModificationMap | undefined): void {
    if (this._destroyed) {
      return;
    }
    this._modMap = modMap;
    this._boundModGen = -1;
    this.invalidateForModificationChange();
  }

  /**
   * Clear Layer A depth/height targets and re-enqueue all resident raw DEM tiles so modified
   * elevations and cutout sentinels overwrite stale texels cleanly (and undos restore raw DEM).
   */
  invalidateForModificationChange(): void {
    if (this._destroyed) {
      return;
    }
    this._globalCleared = false;
    for (const entry of this._resident.values()) {
      this._pending.set(entry.key, entry);
    }
  }

  /** True when initial clear or tile blit work is queued for GPU submission. */
  hasPendingUpdates(): boolean {
    return !this._destroyed && (!this._globalCleared || this._pending.size > 0);
  }

  /**
   * Encode queued incremental tile blits into an active command encoder.
   * Returns 0 and encodes nothing on steady frames with no pending tiles.
   * @param encoder Active Scene command encoder.
   * @returns Number of tiles blitted in this call.
   */
  encodePendingUpdates(encoder: GPUCommandEncoder): number {
    if (this._destroyed || this._pipeline?.pipeline === undefined) {
      return 0;
    }
    this._ensureBindGroup();
    if (this._bindGroup === undefined) {
      return 0;
    }
    if (this._globalCleared && this._pending.size === 0) {
      return 0;
    }

    const batch: PendingBlitEntry[] = [];
    let floatCursor = 0;
    for (const [key, entry] of this._pending) {
      const sampleCount = entry.grid.relativeHeights.length;
      if (batch.length >= MAX_BLITS_PER_BATCH) {
        break;
      }
      if (floatCursor + sampleCount > GRID_STAGING_FLOATS) {
        if (batch.length === 0) {
          this._pending.delete(key);
          continue;
        }
        break;
      }
      this._pending.delete(key);
      batch.push(entry);

      // Pack uniform block at dynamic offset slot.
      const baseF32 = (batch.length - 1) * (UNIFORM_STRIDE / 4);
      const rect = entry.grid.rectangle;
      this._uniformF32[baseF32 + 0] = rect[0];
      this._uniformF32[baseF32 + 1] = rect[1];
      this._uniformF32[baseF32 + 2] = rect[2];
      this._uniformF32[baseF32 + 3] = rect[3];

      this._uniformU32[baseF32 + 4] = entry.grid.width;
      this._uniformU32[baseF32 + 5] = entry.grid.height;
      this._uniformU32[baseF32 + 6] = entry.grid.halo;
      this._uniformU32[baseF32 + 7] = floatCursor;

      const levelDepth = Math.min(1, Math.max(0.01, (entry.level + 1) / MAX_LEVEL_DEPTH_DIVISOR));
      this._uniformF32[baseF32 + 8] = entry.grid.referenceHeight;
      this._uniformF32[baseF32 + 9] = levelDepth;
      this._uniformF32[baseF32 + 10] = HEIGHTFIELD_NODATA_THRESHOLD;
      this._uniformF32[baseF32 + 11] = this._modMap !== undefined ? 1 : 0;

      this._uniformU32[baseF32 + 12] = entry.metaFlags & 0xff;
      this._uniformU32[baseF32 + 13] = 0;
      this._uniformU32[baseF32 + 14] = 0;
      this._uniformU32[baseF32 + 15] = 0;

      const [westHigh, westLow] = splitDoubleHighLow(rect[0]);
      const [southHigh, southLow] = splitDoubleHighLow(rect[1]);
      this._uniformF32[baseF32 + 16] = westHigh;
      this._uniformF32[baseF32 + 17] = westLow;
      this._uniformF32[baseF32 + 18] = southHigh;
      this._uniformF32[baseF32 + 19] = southLow;
      this._uniformF32[baseF32 + 20] = Math.max(0, rect[2] - rect[0]);
      this._uniformF32[baseF32 + 21] = Math.max(0, rect[3] - rect[1]);
      this._uniformF32[baseF32 + 22] = 0;
      this._uniformF32[baseF32 + 23] = 0;

      // Pack relative heights with portable finite sentinel for NaN/NoData.
      const src = entry.grid.relativeHeights;
      for (let i = 0; i < sampleCount; i++) {
        const value = src[i]!;
        this._gridStage[floatCursor + i] = Number.isFinite(value) ? value : HEIGHTFIELD_NODATA_SENTINEL;
      }
      floatCursor += sampleCount;
    }

    if (batch.length > 0) {
      this._backend.device.queue.writeBuffer(
        this._uniformBuffer!,
        0,
        this._uniformStage,
        0,
        batch.length * UNIFORM_STRIDE
      );
      this._backend.device.queue.writeBuffer(
        this._gridBuffer!,
        0,
        this._gridStage.buffer,
        0,
        floatCursor * 4
      );
    }

    const loadOp: GPULoadOp = this._globalCleared ? 'load' : 'clear';
    const pass = encoder.beginRenderPass({
      label: 'bareTerrainHeightfield.blit',
      colorAttachments: [
        {
          view: this._heightView!,
          loadOp,
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
        },
        {
          view: this._metaView!,
          loadOp,
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
        },
      ],
      depthStencilAttachment: {
        view: this._levelDepthView!,
        depthLoadOp: loadOp,
        depthStoreOp: 'store',
        depthClearValue: 0,
      },
    });
    if (batch.length > 0) {
      pass.setPipeline(this._pipeline.pipeline);
      for (let i = 0; i < batch.length; i++) {
        pass.setBindGroup(0, this._bindGroup, [i * UNIFORM_STRIDE]);
        pass.draw(6, 1, 0, 0);
      }
    }
    pass.end();

    this._globalCleared = true;
    if (batch.length > 0) {
      this._blittedTileCount += batch.length;
      this._revision++;
    }
    return batch.length;
  }

  /**
   * Flush queued incremental tile blits if and only if updates are pending.
   * Performs zero work and allocates zero encoders/buffers on steady frames.
   * @returns Number of tiles blitted.
   */
  flushPendingUpdates(): number {
    if (!this.hasPendingUpdates()) {
      return 0;
    }
    const encoder = this._backend.device.createCommandEncoder({
      label: 'bareTerrainHeightfield.flush',
    });
    const count = this.encodePendingUpdates(encoder);
    this._backend.device.queue.submit([encoder.finish()]);
    return count;
  }

  /**
   * High-precision Float64 bare-terrain elevation sample from the deepest resident tile height grid.
   * @param longitudeRad Longitude in radians [-PI, PI].
   * @param latitudeRad Latitude in radians [-PI/2, PI/2].
   * @returns Exact interpolated bare-terrain height in metres, or undefined if no resident tile covers the point.
   */
  sampleResidentHeight(
    longitudeRad: number,
    latitudeRad: number,
    modifiers?: PreparedTerrainSurfaceModifiers
  ): number | undefined {
    let best: ResidentTileEntry | undefined;
    for (const entry of this._resident.values()) {
      const rect = entry.grid.rectangle;
      if (
        longitudeRad < rect[0] ||
        longitudeRad > rect[2] ||
        latitudeRad < rect[1] ||
        latitudeRad > rect[3]
      ) {
        continue;
      }
      if (best === undefined || entry.level > best.level) {
        best = entry;
      }
    }
    if (best === undefined) {
      return undefined;
    }
    const rawH = _sampleGridHeight(best.grid, longitudeRad, latitudeRad);
    if (rawH === undefined || modifiers === undefined) {
      return rawH;
    }
    const evalRes = evaluateTerrainModifiersCpu(longitudeRad, latitudeRad, rawH, modifiers);
    return evalRes.clipped ? undefined : evalRes.modifiedHeight;
  }

  /** Expose zero-copy Layer A global base-map textures for fluid simulation, label anchoring and Layer B. */
  getGpuBindings(): BareTerrainHeightfieldGpuBindings {
    if (this._destroyed || this._heightTexture === undefined || this._metaTexture === undefined) {
      throw new Error('BareTerrainHeightfield GPU resources are not active.');
    }
    return {
      descriptor: this.descriptor,
      heightTexture: this._heightTexture,
      heightView: this._heightView!,
      metaTexture: this._metaTexture,
      metaView: this._metaView!,
      revision: this._revision,
    };
  }

  /** Cold diagnostics snapshot; never called in hot loops. */
  get statistics(): BareTerrainHeightfieldStatistics {
    return {
      globalWidth: this.descriptor.width,
      globalHeight: this.descriptor.height,
      residentTileCount: this._resident.size,
      blittedTileCount: this._blittedTileCount,
      pendingBlitCount: this._pending.size,
      revision: this._revision,
      gpuBytes: this._gpuBytes,
    };
  }

  /** Release all GPU textures, buffers, modules and pipeline handles cleanly. */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._resident.clear();
    this._pending.clear();
    this._bindGroup = undefined;
    if (this._pipeline !== undefined) {
      this._backend.pipelineCompiler.release(this._pipeline);
      this._pipeline = undefined;
    }
    if (this._vertexModule !== undefined) {
      this._backend.shaderCompiler.release(this._vertexModule);
      this._vertexModule = undefined;
    }
    if (this._fragmentModule !== undefined) {
      this._backend.shaderCompiler.release(this._fragmentModule);
      this._fragmentModule = undefined;
    }
    if (this._uniformBuffer !== undefined) {
      this._backend.releaseBufferResource(this._uniformBuffer);
      this._uniformBuffer = undefined;
    }
    if (this._gridBuffer !== undefined) {
      this._backend.releaseBufferResource(this._gridBuffer);
      this._gridBuffer = undefined;
    }
    if (this._heightTexture !== undefined) {
      this._backend.releaseTextureResource(this._heightTexture);
      this._heightTexture = undefined;
      this._heightView = undefined;
    }
    if (this._metaTexture !== undefined) {
      this._backend.releaseTextureResource(this._metaTexture);
      this._metaTexture = undefined;
      this._metaView = undefined;
    }
    if (this._levelDepthTexture !== undefined) {
      this._backend.releaseTextureResource(this._levelDepthTexture);
      this._levelDepthTexture = undefined;
      this._levelDepthView = undefined;
    }
    if (this._fallbackModUniform !== undefined) {
      this._backend.releaseBufferResource(this._fallbackModUniform);
      this._fallbackModUniform = undefined;
    }
    if (this._fallbackModOpTex !== undefined) {
      this._backend.releaseTextureResource(this._fallbackModOpTex);
      this._fallbackModOpTex = undefined;
      this._fallbackModOpView = undefined;
    }
    if (this._fallbackModCtrlTex !== undefined) {
      this._backend.releaseTextureResource(this._fallbackModCtrlTex);
      this._fallbackModCtrlTex = undefined;
      this._fallbackModCtrlView = undefined;
    }
    this._modMap = undefined;
    this._gpuBytes = 0;
  }

  /**
   * @private Allocate persistent global height/meta/depth targets and compile the blit render pipeline once.
   */
  private async _initializeGpu(): Promise<void> {
    const backend = this._backend;
    const { width, height } = this.descriptor;

    const combinedBlitCode = modifiersCommonCode + bareTerrainBlitCode;
    const vertexSource = await createShaderSource({
      id: 'bareTerrainHeightfield.blit.vertex',
      stage: 'vertex',
      entryPoints: ['vsMain'],
      code: combinedBlitCode,
    });
    const vertexModule = await backend.shaderCompiler.acquireModule({ source: vertexSource });
    if (this._destroyed) {
      backend.shaderCompiler.release(vertexModule);
      throw new Error('BareTerrainHeightfield was destroyed during shader preparation.');
    }
    this._vertexModule = vertexModule;

    const fragmentSource = await createShaderSource({
      id: 'bareTerrainHeightfield.blit.fragment',
      stage: 'fragment',
      entryPoints: ['fsMain'],
      code: combinedBlitCode,
    });
    const fragmentModule = await backend.shaderCompiler.acquireModule({ source: fragmentSource });
    if (this._destroyed) {
      backend.shaderCompiler.release(fragmentModule);
      throw new Error('BareTerrainHeightfield was destroyed during shader preparation.');
    }
    this._fragmentModule = fragmentModule;

    const groupLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: SHADER_STAGE_VERTEX | SHADER_STAGE_FRAGMENT,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: UNIFORM_BINDING_SIZE },
        },
        {
          binding: 1,
          visibility: SHADER_STAGE_FRAGMENT,
          buffer: { type: 'read-only-storage' },
        },
        {
          binding: 2,
          visibility: SHADER_STAGE_FRAGMENT,
          buffer: { type: 'uniform' },
        },
        {
          binding: 3,
          visibility: SHADER_STAGE_FRAGMENT,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' },
        },
        {
          binding: 4,
          visibility: SHADER_STAGE_FRAGMENT,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' },
        },
      ],
    });
    this._groupLayout = groupLayout;
    const emptyLayout = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const pipelineLayout = await backend.pipelineLayouts.getOrCreate([
      groupLayout,
      emptyLayout,
      emptyLayout,
      emptyLayout,
    ]);
    const pipeline = await backend.pipelineCompiler.acquireRender({
      layout: pipelineLayout,
      vertex: { module: vertexModule, entryPoint: 'vsMain', buffers: [] },
      fragment: {
        module: fragmentModule,
        entryPoint: 'fsMain',
        targets: [{ format: 'r32float' }, { format: 'r8uint' }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: 'depth16unorm', depthWriteEnabled: true, depthCompare: 'greater-equal' },
    });
    if (this._destroyed) {
      backend.pipelineCompiler.release(pipeline);
      throw new Error('BareTerrainHeightfield was destroyed during pipeline preparation.');
    }
    this._pipeline = pipeline;

    this._heightTexture = backend.createTextureResource({
      label: 'bareTerrainHeightfield.globalHeight',
      size: { width, height, depthOrArrayLayers: 1 },
      format: 'r32float',
      usage: TEXTURE_USAGE_TEXTURE_BINDING | TEXTURE_USAGE_RENDER_ATTACHMENT | TEXTURE_USAGE_COPY_SRC,
    });
    this._heightView = backend.createTextureView(this._heightTexture);

    this._metaTexture = backend.createTextureResource({
      label: 'bareTerrainHeightfield.globalMeta',
      size: { width, height, depthOrArrayLayers: 1 },
      format: 'r8uint',
      usage: TEXTURE_USAGE_TEXTURE_BINDING | TEXTURE_USAGE_RENDER_ATTACHMENT | TEXTURE_USAGE_COPY_SRC,
    });
    this._metaView = backend.createTextureView(this._metaTexture);

    this._levelDepthTexture = backend.createTextureResource({
      label: 'bareTerrainHeightfield.levelDepth',
      size: { width, height, depthOrArrayLayers: 1 },
      format: 'depth16unorm',
      usage: TEXTURE_USAGE_RENDER_ATTACHMENT,
    });
    this._levelDepthView = backend.createTextureView(this._levelDepthTexture);

    const uniformBytes = MAX_BLITS_PER_BATCH * UNIFORM_STRIDE;
    this._uniformBuffer = backend.createBufferResource({
      label: 'bareTerrainHeightfield.uniforms',
      size: uniformBytes,
      usage: BUFFER_USAGE_UNIFORM | BUFFER_USAGE_COPY_DST,
    });
    this._gridBuffer = backend.createBufferResource({
      label: 'bareTerrainHeightfield.tileGridStaging',
      size: GRID_STAGING_BYTES,
      usage: BUFFER_USAGE_STORAGE | BUFFER_USAGE_COPY_DST,
    });
    if (this._modMap === undefined) {
      this._fallbackModUniform = backend.createBufferResource({
        label: 'bareTerrainHeightfield.fallbackModUniform',
        size: TERRAIN_MODIFIER_UNIFORM_BYTES,
        usage: BUFFER_USAGE_UNIFORM | BUFFER_USAGE_COPY_DST,
      });
      this._fallbackModOpTex = backend.createTextureResource({
        label: 'bareTerrainHeightfield.fallbackModOp',
        size: { width: 1, height: 1, depthOrArrayLayers: 1 },
        format: 'rgba32float',
        usage: TEXTURE_USAGE_TEXTURE_BINDING | 0x02,
      });
      this._fallbackModOpView = backend.createTextureView(this._fallbackModOpTex, {
        dimension: '2d-array',
        baseArrayLayer: 0,
        arrayLayerCount: 1,
      });
      this._fallbackModCtrlTex = backend.createTextureResource({
        label: 'bareTerrainHeightfield.fallbackModCtrl',
        size: { width: 1, height: 1, depthOrArrayLayers: 1 },
        format: 'rgba16float',
        usage: TEXTURE_USAGE_TEXTURE_BINDING | 0x02,
      });
      this._fallbackModCtrlView = backend.createTextureView(this._fallbackModCtrlTex, {
        dimension: '2d-array',
        baseArrayLayer: 0,
        arrayLayerCount: 1,
      });
    }
    this._ensureBindGroup();
    // r32float (4B) + r8uint (1B) + depth16unorm (2B) + uniform + staging buffer
    this._gpuBytes = width * height * 7 + uniformBytes + GRID_STAGING_BYTES;
  }

  private _ensureBindGroup(): void {
    if (this._groupLayout === undefined || this._uniformBuffer === undefined || this._gridBuffer === undefined) {
      return;
    }
    const gen = this._modMap?.resourceGeneration ?? 0;
    if (this._bindGroup !== undefined && this._boundModGen === gen) {
      return;
    }
    this._boundModGen = gen;
    const modBuf = this._modMap?.uniformBuffer ?? this._fallbackModUniform!;
    const opView = this._modMap?.operatorArrayView ?? this._fallbackModOpView!;
    const ctrlView = this._modMap?.controlArrayView ?? this._fallbackModCtrlView!;
    this._bindGroup = this._backend.device.createBindGroup({
      label: 'bareTerrainHeightfield.blitGroup',
      layout: this._groupLayout.layout,
      entries: [
        { binding: 0, resource: { buffer: this._uniformBuffer, offset: 0, size: UNIFORM_BINDING_SIZE } },
        { binding: 1, resource: { buffer: this._gridBuffer } },
        { binding: 2, resource: { buffer: modBuf } },
        { binding: 3, resource: opView },
        { binding: 4, resource: ctrlView },
      ],
    });
  }
}

/**
 * @private Exact Float64 bilinear sample of a tile height grid relative to its double-precision referenceHeight.
 */
function _sampleGridHeight(
  grid: TerrainHeightGridData,
  longitudeRad: number,
  latitudeRad: number
): number | undefined {
  const [west, south, east, north] = grid.rectangle;
  const u = Math.max(0, Math.min(1, (longitudeRad - west) / (east - west)));
  const v = Math.max(0, Math.min(1, (north - latitudeRad) / (north - south)));
  const stride = grid.width + grid.halo * 2;
  const maxX = stride - 1;
  const maxY = grid.height + grid.halo * 2 - 1;
  const fx = u * (grid.width - 1) + grid.halo;
  const fy = v * (grid.height - 1) + grid.halo;
  const x0 = Math.min(Math.floor(fx), maxX);
  const y0 = Math.min(Math.floor(fy), maxY);
  const x1 = Math.min(x0 + 1, maxX);
  const y1 = Math.min(y0 + 1, maxY);
  const tx = fx - x0;
  const ty = fy - y0;

  const samples = grid.relativeHeights;
  const s00 = samples[y0 * stride + x0]!;
  const s10 = samples[y0 * stride + x1]!;
  const s01 = samples[y1 * stride + x0]!;
  const s11 = samples[y1 * stride + x1]!;

  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;
  let sum = 0;
  let weight = 0;
  if (Number.isFinite(s00)) {
    sum += s00 * w00;
    weight += w00;
  }
  if (Number.isFinite(s10)) {
    sum += s10 * w10;
    weight += w10;
  }
  if (Number.isFinite(s01)) {
    sum += s01 * w01;
    weight += w01;
  }
  if (Number.isFinite(s11)) {
    sum += s11 * w11;
    weight += w11;
  }
  if (weight < 0.5) {
    return undefined;
  }
  return grid.referenceHeight + sum / weight;
}
