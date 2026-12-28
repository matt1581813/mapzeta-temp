import type { Ellipsoid } from '@cesium/core';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineLayoutRecord } from '../../gpu/shaders/PipelineLayoutCache.js';
import {
  TERRAIN_MOD_BOUNDS_RESOLUTION,
  TERRAIN_MOD_MAX_PAGES,
  TERRAIN_MOD_MAX_REGIONS,
  TERRAIN_MOD_MAX_VERTICES,
  applyVerticalExaggeration,
  splitDoubleHighLow,
} from '../../../shared/terrain/TerrainSurfaceModifiers.js';
import type {
  PreparedTerrainSurfaceModifiers,
  TerrainModificationPagePlan,
} from '../../../shared/terrain/TerrainSurfaceModifiers.js';
import bakeShaderCode from './shaders/terrainModBake.wgsl';
import boundsMip0Code from './shaders/terrainModBoundsMip0.wgsl';
import boundsReduceCode from './shaders/terrainModBoundsReduce.wgsl';

const HEADER_WORDS = 28; // 7 * vec4 = 112 B
const PAGE_DESC_WORDS = 20; // 5 * vec4 = 80 B
const CLIP_REGION_WORDS = 12; // 3 * vec4 = 48 B
const CLIP_VERT_WORDS = TERRAIN_MOD_MAX_VERTICES * 2; // 1024 * vec4 = 16384 B
export const TERRAIN_MODIFIER_UNIFORM_WORDS =
  HEADER_WORDS +
  TERRAIN_MOD_MAX_PAGES * PAGE_DESC_WORDS +
  TERRAIN_MOD_MAX_REGIONS * CLIP_REGION_WORDS +
  CLIP_VERT_WORDS;
export const TERRAIN_MODIFIER_UNIFORM_BYTES = TERRAIN_MODIFIER_UNIFORM_WORDS * 4; // 20,208 B (< 64 KiB Core limit)
const HEADER_BYTES = HEADER_WORDS * 4;

const UNIFORM_STRIDE = 256;
const BOUNDS_MIPS = 8; // 128 -> 64 -> 32 -> 16 -> 8 -> 4 -> 2 -> 1
const BAKE_REGION_WORDS = 16; // 4 * vec4 = 64 B
const BAKE_STAMP_WORDS = 16; // 4 * vec4 = 64 B

// Core WebGPU bitmasks (safe in Node unit tests without browser globals).
const STAGE_COMPUTE = 0x4;
const BUF_COPY_DST = 0x0008;
const BUF_UNIFORM = 0x0040;
const BUF_STORAGE = 0x0080;
const TEX_COPY_DST = 0x02;
const TEX_BINDING = 0x04;
const TEX_STORAGE = 0x08;

/** Zero-copy GPU views & geographic metadata exposed to fluid simulation, labels, and brush/stamp writers. */
export interface TerrainModificationMapGpuBindings {
  readonly uniformBuffer: GPUBuffer;
  readonly operatorArrayView: GPUTextureView;
  readonly controlArrayView: GPUTextureView;
  readonly boundsArrayView: GPUTextureView;
  readonly pages: readonly TerrainModificationPagePlan[];
  readonly editRevision: number;
  readonly resourceGeneration: number;
}

/**
 * Pack `TerrainModifierUniforms` (`20,208 B`) strictly matching `terrainModifiersCommon.wgsl`.
 * Exported as a pure function for deterministic Node unit verification.
 */
export function packTerrainModifierUniforms(
  outF32: Float32Array,
  outU32: Uint32Array,
  prepared: PreparedTerrainSurfaceModifiers,
  cameraAltRaw = 0
): void {
  outU32.fill(0);

  const exag = prepared.verticalExaggeration;
  const relH = prepared.verticalExaggerationRelativeHeight;
  const uw = prepared.underwater;
  const seaEff = applyVerticalExaggeration(uw.seaLevel, exag, relH);
  const camAltEff = cameraAltRaw;
  const camUnderwater = uw.enabled && camAltEff < seaEff;

  // Header [0..27]
  outF32[0] = exag;
  outF32[1] = relH;
  outF32[2] = uw.seaLevel;
  outF32[3] = seaEff;

  const pageCount = Math.min(prepared.pages.length, TERRAIN_MOD_MAX_PAGES);
  const clipCount = Math.min(prepared.clipRegions.length, TERRAIN_MOD_MAX_REGIONS);
  let uwFlags = 0;
  if (uw.enabled) {
    uwFlags |= 1;
  }
  if (uw.bathymetricRamp) {
    uwFlags |= 2;
  }
  if (uw.fogEnabled) {
    uwFlags |= 4;
  }
  if (camUnderwater) {
    uwFlags |= 8;
  }

  outU32[4] = pageCount >>> 0;
  outU32[5] = clipCount >>> 0;
  outU32[6] = prepared.inverseClip ? 1 : 0;
  outU32[7] = uwFlags >>> 0;

  outF32[8] = uw.shallowColor[0];
  outF32[9] = uw.shallowColor[1];
  outF32[10] = uw.shallowColor[2];
  outF32[11] = uw.maxDepth;

  outF32[12] = uw.deepColor[0];
  outF32[13] = uw.deepColor[1];
  outF32[14] = uw.deepColor[2];
  outF32[15] = uw.contourInterval;

  outF32[16] = uw.absorptionRgb[0];
  outF32[17] = uw.absorptionRgb[1];
  outF32[18] = uw.absorptionRgb[2];
  outF32[19] = uw.fogDensity;

  outF32[20] = uw.fogColor[0];
  outF32[21] = uw.fogColor[1];
  outF32[22] = uw.fogColor[2];
  outF32[23] = camAltEff;

  outF32[24] = prepared.globalMaxDownwardDelta;
  outF32[25] = prepared.globalMaxUpwardDelta;
  outF32[26] = Number.isFinite(prepared.globalMinTargetHeight) ? prepared.globalMinTargetHeight : 1e20;
  outF32[27] = Number.isFinite(prepared.globalMaxTargetHeight) ? prepared.globalMaxTargetHeight : -1e20;

  // Pages [28 .. 28 + 8*20)
  for (let p = 0; p < pageCount; p++) {
    const pg = prepared.pages[p]!;
    const base = HEADER_WORDS + p * PAGE_DESC_WORDS;
    outF32[base + 0] = pg.westHigh;
    outF32[base + 1] = pg.westLow;
    outF32[base + 2] = pg.southHigh;
    outF32[base + 3] = pg.southLow;

    outF32[base + 4] = pg.spanLon;
    outF32[base + 5] = pg.spanLat;
    outF32[base + 6] = 1 / Math.max(1e-12, pg.spanLon);
    outF32[base + 7] = 1 / Math.max(1e-12, pg.spanLat);

    outF32[base + 8] = pg.maxDownwardDelta;
    outF32[base + 9] = pg.maxUpwardDelta;
    outF32[base + 10] = pg.resolution;
    outF32[base + 11] = TERRAIN_MOD_BOUNDS_RESOLUTION;

    // Pick last height-editing region with non-zero fillColor alpha as page tint.
    let fr = 0;
    let fg = 0;
    let fb = 0;
    let fa = 0;
    for (let r = pg.regions.length - 1; r >= 0; r--) {
      const reg = pg.regions[r]!;
      if (reg.kind !== 'clip' && reg.fillColor[3] > 0) {
        fr = reg.fillColor[0];
        fg = reg.fillColor[1];
        fb = reg.fillColor[2];
        fa = reg.fillColor[3];
        break;
      }
    }
    outF32[base + 12] = fr;
    outF32[base + 13] = fg;
    outF32[base + 14] = fb;
    outF32[base + 15] = fa;

    outU32[base + 16] = pg.hasHeightEdit ? 1 : 0;
    outU32[base + 17] = pg.hasClip ? 1 : 0;
    outU32[base + 18] = pg.pageIndex >>> 0;
    outU32[base + 19] = BOUNDS_MIPS;
  }

  // Exact analytic clip regions [188 .. 188 + 64*12) and packed vertices [956 .. 5052)
  const clipBase = HEADER_WORDS + TERRAIN_MOD_MAX_PAGES * PAGE_DESC_WORDS;
  const vertBase = clipBase + TERRAIN_MOD_MAX_REGIONS * CLIP_REGION_WORDS;
  let vertCursor = 0;

  for (let c = 0; c < clipCount; c++) {
    const reg = prepared.clipRegions[c]!;
    const vCount = Math.min(reg.vertexCount, TERRAIN_MOD_MAX_VERTICES - vertCursor);
    const base = clipBase + c * CLIP_REGION_WORDS;
    outF32[base + 0] = reg.centerLonHigh;
    outF32[base + 1] = reg.centerLonLow;
    outF32[base + 2] = reg.centerLatHigh;
    outF32[base + 3] = reg.centerLatLow;

    outF32[base + 4] = 0.5 * (reg.eastRad - reg.westRad);
    outF32[base + 5] = 0.5 * (reg.northRad - reg.southRad);
    outF32[base + 6] = reg.metersPerRadLon;
    outF32[base + 7] = reg.metersPerRadLat;

    outU32[base + 8] = vertCursor >>> 0;
    outU32[base + 9] = vCount >>> 0;
    outU32[base + 10] = 0;
    outU32[base + 11] = 0;

    for (let vi = 0; vi < vCount; vi++) {
      const dst = vertBase + (vertCursor + vi) * 2;
      outF32[dst] = reg.localVertices[vi * 2]!;
      outF32[dst + 1] = reg.localVertices[vi * 2 + 1]!;
    }
    vertCursor += vCount;
  }
}

/**
 * Multi-scale ROI bidirectional terrain modification map & GPU bounds pyramid.
 * - Lazy `< 4 KiB` `1x1x1` dummy arrays when no modifications are active.
 * - On edit changes: bakes up to 8 tight ROI pages (`rgba32float` closed-form affine+cut operator +
 *   `rgba16float` smooth weight & narrow-band clip SDF) and reduces a `128x128` conservative
 *   Min/Max/AnyEdit/AllClip pyramid inside the existing frame `GPUCommandEncoder`.
 * - Steady frames perform zero compute work and zero buffer copies.
 */
export class TerrainModificationMap {
  private readonly _backend: WebGPUBackend;
  private readonly _ellipsoid: Ellipsoid;
  private readonly _uniformRaw = new ArrayBuffer(TERRAIN_MODIFIER_UNIFORM_BYTES);
  private readonly _uniformF32 = new Float32Array(this._uniformRaw);
  private readonly _uniformU32 = new Uint32Array(this._uniformRaw);
  private readonly _bakeUniformRaw = new ArrayBuffer(TERRAIN_MOD_MAX_PAGES * UNIFORM_STRIDE);
  private readonly _bakeUniformF32 = new Float32Array(this._bakeUniformRaw);
  private readonly _bakeUniformU32 = new Uint32Array(this._bakeUniformRaw);
  private readonly _reduceUniformRaw = new ArrayBuffer(BOUNDS_MIPS * UNIFORM_STRIDE);
  private readonly _reduceUniformU32 = new Uint32Array(this._reduceUniformRaw);

  private _uniformBuffer!: GPUBuffer;
  private _bakeUniformBuffer!: GPUBuffer;
  private _reduceUniformBuffer!: GPUBuffer;
  private _bakeRegionsBuffer!: GPUBuffer;
  private _bakeVertsBuffer!: GPUBuffer;
  private _bakeStampsBuffer!: GPUBuffer;
  private _bakeStampDataBuffer!: GPUBuffer;
  private _bakeStampDataCapacity = 64;

  private _dummyOperatorTex!: GPUTexture;
  private _dummyOperatorView!: GPUTextureView;
  private _dummyControlTex!: GPUTexture;
  private _dummyControlView!: GPUTextureView;
  private _dummyBoundsTex!: GPUTexture;
  private _dummyBoundsView!: GPUTextureView;

  private _activeOperatorTex: GPUTexture | undefined;
  private _activeOperatorView: GPUTextureView | undefined;
  private _activeControlTex: GPUTexture | undefined;
  private _activeControlView: GPUTextureView | undefined;
  private _activeBoundsTex: GPUTexture | undefined;
  private _activeBoundsView: GPUTextureView | undefined;
  private _activePageCount = 0;
  private _activeResolution = 0;

  private _bakeLayout!: BindGroupLayoutRecord;
  private _mip0Layout!: BindGroupLayoutRecord;
  private _reduceLayout!: BindGroupLayoutRecord;
  private _bakePipeline!: PipelineHandle<GPUComputePipeline>;
  private _mip0Pipeline!: PipelineHandle<GPUComputePipeline>;
  private _reducePipeline!: PipelineHandle<GPUComputePipeline>;
  private readonly _modules: ShaderModuleHandle[] = [];

  private readonly _retiredTextures: GPUTexture[] = [];
  private readonly _retiredBuffers: GPUBuffer[] = [];

  private _prepared: PreparedTerrainSurfaceModifiers | undefined;
  private _bakeDirty = false;
  private _editRevision = 0;
  private _resourceGeneration = 1;
  private _lastCameraAlt = Number.NaN;
  private _lastCameraUnderwater = false;
  private _destroyed = false;

  private constructor(backend: WebGPUBackend, ellipsoid: Ellipsoid) {
    this._backend = backend;
    this._ellipsoid = ellipsoid;
  }

  static async create(backend: WebGPUBackend, ellipsoid: Ellipsoid): Promise<TerrainModificationMap> {
    const map = new TerrainModificationMap(backend, ellipsoid);
    try {
      await map._initialize();
      return map;
    } catch (error) {
      map.destroy();
      throw error;
    }
  }

  get uniformBuffer(): GPUBuffer {
    return this._uniformBuffer;
  }

  get operatorArrayView(): GPUTextureView {
    return this._activeOperatorView ?? this._dummyOperatorView;
  }

  get controlArrayView(): GPUTextureView {
    return this._activeControlView ?? this._dummyControlView;
  }

  get boundsArrayView(): GPUTextureView {
    return this._activeBoundsView ?? this._dummyBoundsView;
  }

  get editRevision(): number {
    return this._editRevision;
  }

  get resourceGeneration(): number {
    return this._resourceGeneration;
  }

  getBindings(): TerrainModificationMapGpuBindings {
    return {
      uniformBuffer: this._uniformBuffer,
      operatorArrayView: this.operatorArrayView,
      controlArrayView: this.controlArrayView,
      boundsArrayView: this.boundsArrayView,
      pages: this._prepared?.pages ?? [],
      editRevision: this._editRevision,
      resourceGeneration: this._resourceGeneration,
    };
  }

  /**
   * Apply a newly prepared modifier stack. Triggers GPU page baking only if page geometry/edits exist;
   * scalar exaggeration or underwater toggles update only the uniform buffer (zero compute cost).
   */
  applyModifiers(
    prepared: PreparedTerrainSurfaceModifiers,
    editsChanged: boolean,
    cameraAltEffective = 0
  ): void {
    if (this._destroyed) {
      return;
    }
    this._prepared = prepared;
    this._lastCameraAlt = cameraAltEffective;
    const seaEff = applyVerticalExaggeration(
      prepared.underwater.seaLevel,
      prepared.verticalExaggeration,
      prepared.verticalExaggerationRelativeHeight
    );
    this._lastCameraUnderwater = prepared.underwater.enabled && cameraAltEffective < seaEff;
    packTerrainModifierUniforms(this._uniformF32, this._uniformU32, prepared, cameraAltEffective);
    this._backend.device.queue.writeBuffer(this._uniformBuffer, 0, this._uniformRaw);

    if (editsChanged) {
      this._editRevision++;
      const pageCount = Math.min(prepared.pages.length, TERRAIN_MOD_MAX_PAGES);
      if (pageCount === 0) {
        this._retireActiveTextures();
        this._bakeDirty = false;
      } else {
        this._ensureActiveTextures(pageCount, prepared.pageResolution);
        this._uploadBakeInputs(prepared);
        this._bakeDirty = true;
      }
    }
  }

  /**
   * Lightweight per-frame camera altitude update for underwater volumetric dive fog.
   * Performs zero GPU writes when underwater mode is disabled or altitude is unchanged.
   */
  updateCameraAltitude(cameraAltEffective: number): void {
    if (this._destroyed || this._prepared === undefined || !this._prepared.underwater.enabled) {
      return;
    }
    const seaEff = this._uniformF32[3]!;
    const isUnderwater = cameraAltEffective < seaEff;
    if (
      Math.abs(cameraAltEffective - this._lastCameraAlt) < 0.05 &&
      isUnderwater === this._lastCameraUnderwater
    ) {
      return;
    }
    this._lastCameraAlt = cameraAltEffective;
    this._lastCameraUnderwater = isUnderwater;
    let uwFlags = this._uniformU32[7]! & ~8;
    if (isUnderwater) {
      uwFlags |= 8;
    }
    this._uniformU32[7] = uwFlags >>> 0;
    this._uniformF32[23] = cameraAltEffective;
    this._backend.device.queue.writeBuffer(this._uniformBuffer, 0, this._uniformRaw, 0, HEADER_BYTES);
  }

  /**
   * Encode dirty ROI page baking and 128x128 conservative Min/Max/AnyEdit/AllClip pyramid reduction
   * inside the existing frame `GPUCommandEncoder`. Zero work on steady frames.
   */
  encodeUpdates(encoder: GPUCommandEncoder): void {
    if (
      this._destroyed ||
      !this._bakeDirty ||
      this._prepared === undefined ||
      this._activeOperatorTex === undefined ||
      this._activeControlTex === undefined ||
      this._activeBoundsTex === undefined
    ) {
      return;
    }
    const pageCount = Math.min(this._prepared.pages.length, this._activePageCount);
    if (pageCount === 0) {
      this._bakeDirty = false;
      return;
    }

    const res = this._activeResolution;
    const b = this._backend;
    const pass = encoder.beginComputePass({ label: 'terrainMod.bakeAndReduce' });

    // 1. Bake all active ROI pages (mip-0 operator + control maps).
    pass.setPipeline(this._bakePipeline.pipeline!);
    const bakeWg = Math.ceil(res / 8);
    for (let p = 0; p < pageCount; p++) {
      const opLayerView = b.createTextureView(this._activeOperatorTex, {
        dimension: '2d',
        baseArrayLayer: p,
        arrayLayerCount: 1,
        baseMipLevel: 0,
        mipLevelCount: 1,
      });
      const ctrlLayerView = b.createTextureView(this._activeControlTex, {
        dimension: '2d',
        baseArrayLayer: p,
        arrayLayerCount: 1,
        baseMipLevel: 0,
        mipLevelCount: 1,
      });
      const bg = b.device.createBindGroup({
        layout: this._bakeLayout.layout,
        entries: [
          { binding: 0, resource: { buffer: this._bakeUniformBuffer, offset: p * UNIFORM_STRIDE, size: 64 } },
          { binding: 1, resource: { buffer: this._bakeRegionsBuffer } },
          { binding: 2, resource: { buffer: this._bakeVertsBuffer } },
          { binding: 3, resource: { buffer: this._bakeStampsBuffer } },
          { binding: 4, resource: { buffer: this._bakeStampDataBuffer } },
          { binding: 5, resource: opLayerView },
          { binding: 6, resource: ctrlLayerView },
        ],
      });
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(bakeWg, bakeWg, 1);
    }

    // 2. Build mip-0 of 128x128 conservative Min/Max/AnyEdit/AllClip pyramid.
    pass.setPipeline(this._mip0Pipeline.pipeline!);
    const mip0Wg = Math.ceil(TERRAIN_MOD_BOUNDS_RESOLUTION / 8);
    for (let p = 0; p < pageCount; p++) {
      const opReadView = b.createTextureView(this._activeOperatorTex, {
        dimension: '2d',
        baseArrayLayer: p,
        arrayLayerCount: 1,
        baseMipLevel: 0,
        mipLevelCount: 1,
      });
      const ctrlReadView = b.createTextureView(this._activeControlTex, {
        dimension: '2d',
        baseArrayLayer: p,
        arrayLayerCount: 1,
        baseMipLevel: 0,
        mipLevelCount: 1,
      });
      const dstMip0View = b.createTextureView(this._activeBoundsTex, {
        dimension: '2d',
        baseArrayLayer: p,
        arrayLayerCount: 1,
        baseMipLevel: 0,
        mipLevelCount: 1,
      });
      const bg = b.device.createBindGroup({
        layout: this._mip0Layout.layout,
        entries: [
          { binding: 0, resource: { buffer: this._reduceUniformBuffer, offset: 0, size: 16 } },
          { binding: 1, resource: opReadView },
          { binding: 2, resource: ctrlReadView },
          { binding: 3, resource: dstMip0View },
        ],
      });
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(mip0Wg, mip0Wg, 1);
    }

    // 3. Cascade reduction mip 0 -> 1 -> ... -> 7 (128 -> 64 -> ... -> 1).
    pass.setPipeline(this._reducePipeline.pipeline!);
    for (let mip = 1; mip < BOUNDS_MIPS; mip++) {
      const dstRes = Math.max(1, TERRAIN_MOD_BOUNDS_RESOLUTION >> mip);
      const wg = Math.ceil(dstRes / 8);
      for (let p = 0; p < pageCount; p++) {
        const srcView = b.createTextureView(this._activeBoundsTex, {
          dimension: '2d',
          baseArrayLayer: p,
          arrayLayerCount: 1,
          baseMipLevel: mip - 1,
          mipLevelCount: 1,
        });
        const dstView = b.createTextureView(this._activeBoundsTex, {
          dimension: '2d',
          baseArrayLayer: p,
          arrayLayerCount: 1,
          baseMipLevel: mip,
          mipLevelCount: 1,
        });
        const bg = b.device.createBindGroup({
          layout: this._reduceLayout.layout,
          entries: [
            {
              binding: 0,
              resource: { buffer: this._reduceUniformBuffer, offset: mip * UNIFORM_STRIDE, size: 16 },
            },
            { binding: 1, resource: srcView },
            { binding: 2, resource: dstView },
          ],
        });
        pass.setBindGroup(0, bg);
        pass.dispatchWorkgroups(wg, wg, 1);
      }
    }

    pass.end();
    this._bakeDirty = false;
  }

  /** Transactional settlement: drain deferred texture/buffer retirements only after GPU submission succeeds. */
  settle(submitted: boolean): void {
    if (!submitted || this._destroyed) {
      return;
    }
    while (this._retiredTextures.length > 0) {
      this._backend.releaseTextureResource(this._retiredTextures.pop()!);
    }
    while (this._retiredBuffers.length > 0) {
      this._backend.releaseBufferResource(this._retiredBuffers.pop()!);
    }
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    const b = this._backend;
    if (this._bakePipeline !== undefined) {
      b.pipelineCompiler.release(this._bakePipeline);
    }
    if (this._mip0Pipeline !== undefined) {
      b.pipelineCompiler.release(this._mip0Pipeline);
    }
    if (this._reducePipeline !== undefined) {
      b.pipelineCompiler.release(this._reducePipeline);
    }
    for (const mod of this._modules) {
      b.shaderCompiler.release(mod);
    }
    this._modules.length = 0;

    for (const tex of [
      this._dummyOperatorTex,
      this._dummyControlTex,
      this._dummyBoundsTex,
      this._activeOperatorTex,
      this._activeControlTex,
      this._activeBoundsTex,
      ...this._retiredTextures,
    ]) {
      if (tex !== undefined) {
        b.releaseTextureResource(tex);
      }
    }
    this._retiredTextures.length = 0;
    this._activeOperatorTex = undefined;
    this._activeControlTex = undefined;
    this._activeBoundsTex = undefined;
    this._activeOperatorView = undefined;
    this._activeControlView = undefined;
    this._activeBoundsView = undefined;

    for (const buf of [
      this._uniformBuffer,
      this._bakeUniformBuffer,
      this._reduceUniformBuffer,
      this._bakeRegionsBuffer,
      this._bakeVertsBuffer,
      this._bakeStampsBuffer,
      this._bakeStampDataBuffer,
      ...this._retiredBuffers,
    ]) {
      if (buf !== undefined) {
        b.releaseBufferResource(buf);
      }
    }
    this._retiredBuffers.length = 0;
  }

  private async _initialize(): Promise<void> {
    const b = this._backend;
    this._uniformBuffer = b.createBufferResource({
      size: TERRAIN_MODIFIER_UNIFORM_BYTES,
      usage: BUF_UNIFORM | BUF_COPY_DST,
      label: 'terrainMod.uniforms',
    });
    // Write default identity header (exag=1, relH=0, 0 pages, 0 clips, underwater off).
    this._uniformF32[0] = 1;
    this._uniformF32[11] = 4000;
    b.device.queue.writeBuffer(this._uniformBuffer, 0, this._uniformRaw);

    this._bakeUniformBuffer = b.createBufferResource({
      size: TERRAIN_MOD_MAX_PAGES * UNIFORM_STRIDE,
      usage: BUF_UNIFORM | BUF_COPY_DST,
      label: 'terrainMod.bakePageUniforms',
    });
    this._reduceUniformBuffer = b.createBufferResource({
      size: BOUNDS_MIPS * UNIFORM_STRIDE,
      usage: BUF_UNIFORM | BUF_COPY_DST,
      label: 'terrainMod.reduceUniforms',
    });
    this._bakeRegionsBuffer = b.createBufferResource({
      size: Math.max(64, TERRAIN_MOD_MAX_REGIONS * BAKE_REGION_WORDS * 4),
      usage: BUF_STORAGE | BUF_COPY_DST,
      label: 'terrainMod.bakeRegions',
    });
    this._bakeVertsBuffer = b.createBufferResource({
      size: Math.max(64, TERRAIN_MOD_MAX_VERTICES * 8),
      usage: BUF_STORAGE | BUF_COPY_DST,
      label: 'terrainMod.bakeVerts',
    });
    this._bakeStampsBuffer = b.createBufferResource({
      size: Math.max(64, 16 * BAKE_STAMP_WORDS * 4),
      usage: BUF_STORAGE | BUF_COPY_DST,
      label: 'terrainMod.bakeStamps',
    });
    this._bakeStampDataBuffer = b.createBufferResource({
      size: this._bakeStampDataCapacity * 8,
      usage: BUF_STORAGE | BUF_COPY_DST,
      label: 'terrainMod.bakeStampData',
    });

    // 1x1x1 identity dummy arrays (< 4 KiB total).
    this._dummyOperatorTex = b.createTextureResource({
      size: [1, 1, 1],
      format: 'rgba32float',
      usage: TEX_BINDING | TEX_COPY_DST,
      label: 'terrainMod.dummyOperator',
    });
    b.device.queue.writeTexture(
      { texture: this._dummyOperatorTex },
      new Float32Array([1, 0, 1e9, 0]),
      { bytesPerRow: 16, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: 1 }
    );
    this._dummyOperatorView = b.createTextureView(this._dummyOperatorTex, {
      dimension: '2d-array',
      baseArrayLayer: 0,
      arrayLayerCount: 1,
    });

    this._dummyControlTex = b.createTextureResource({
      size: [1, 1, 1],
      format: 'rgba16float',
      usage: TEX_BINDING | TEX_COPY_DST,
      label: 'terrainMod.dummyControl',
    });
    // Float16 bit patterns: 0.0 -> 0x0000, 4.0 -> 0x4400.
    b.device.queue.writeTexture(
      { texture: this._dummyControlTex },
      new Uint16Array([0x0000, 0x4400, 0x0000, 0x0000]),
      { bytesPerRow: 8, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: 1 }
    );
    this._dummyControlView = b.createTextureView(this._dummyControlTex, {
      dimension: '2d-array',
      baseArrayLayer: 0,
      arrayLayerCount: 1,
    });

    this._dummyBoundsTex = b.createTextureResource({
      size: [1, 1, 1],
      format: 'rgba32float',
      usage: TEX_BINDING | TEX_COPY_DST,
      label: 'terrainMod.dummyBounds',
    });
    b.device.queue.writeTexture(
      { texture: this._dummyBoundsTex },
      new Float32Array([1e20, -1e20, 0, 0]),
      { bytesPerRow: 16, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: 1 }
    );
    this._dummyBoundsView = b.createTextureView(this._dummyBoundsTex, {
      dimension: '2d-array',
      baseArrayLayer: 0,
      arrayLayerCount: 1,
    });

    // Compile GPU compute pipelines for ROI page baking and bounds pyramid reduction.
    const emptyLayout = await b.bindGroupLayouts.getOrCreate({ entries: [] }, 'terrainMod.empty');
    this._bakeLayout = await b.bindGroupLayouts.getOrCreate(
      {
        entries: [
          { binding: 0, visibility: STAGE_COMPUTE, buffer: { type: 'uniform' } },
          { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 4, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
          {
            binding: 5,
            visibility: STAGE_COMPUTE,
            storageTexture: { access: 'write-only', format: 'rgba32float' },
          },
          {
            binding: 6,
            visibility: STAGE_COMPUTE,
            storageTexture: { access: 'write-only', format: 'rgba16float' },
          },
        ],
      },
      'terrainMod.bakeLayout'
    );
    this._mip0Layout = await b.bindGroupLayouts.getOrCreate(
      {
        entries: [
          { binding: 0, visibility: STAGE_COMPUTE, buffer: { type: 'uniform' } },
          {
            binding: 1,
            visibility: STAGE_COMPUTE,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
          {
            binding: 2,
            visibility: STAGE_COMPUTE,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
          {
            binding: 3,
            visibility: STAGE_COMPUTE,
            storageTexture: { access: 'write-only', format: 'rgba32float' },
          },
        ],
      },
      'terrainMod.mip0Layout'
    );
    this._reduceLayout = await b.bindGroupLayouts.getOrCreate(
      {
        entries: [
          { binding: 0, visibility: STAGE_COMPUTE, buffer: { type: 'uniform' } },
          {
            binding: 1,
            visibility: STAGE_COMPUTE,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
          },
          {
            binding: 2,
            visibility: STAGE_COMPUTE,
            storageTexture: { access: 'write-only', format: 'rgba32float' },
          },
        ],
      },
      'terrainMod.reduceLayout'
    );

    const bakeMod = await this._acquireComputeModule('terrainMod.bake', 'bakeMain', bakeShaderCode);
    const mip0Mod = await this._acquireComputeModule('terrainMod.mip0', 'buildMip0', boundsMip0Code);
    const reduceMod = await this._acquireComputeModule('terrainMod.reduce', 'reduceMip', boundsReduceCode);

    const bakePipeLayout: PipelineLayoutRecord = await b.pipelineLayouts.getOrCreate([
      this._bakeLayout,
      emptyLayout,
      emptyLayout,
      emptyLayout,
    ]);
    const mip0PipeLayout: PipelineLayoutRecord = await b.pipelineLayouts.getOrCreate([
      this._mip0Layout,
      emptyLayout,
      emptyLayout,
      emptyLayout,
    ]);
    const reducePipeLayout: PipelineLayoutRecord = await b.pipelineLayouts.getOrCreate([
      this._reduceLayout,
      emptyLayout,
      emptyLayout,
      emptyLayout,
    ]);

    this._bakePipeline = await b.pipelineCompiler.acquireCompute({
      layout: bakePipeLayout,
      compute: { module: bakeMod, entryPoint: 'bakeMain' },
    });
    this._mip0Pipeline = await b.pipelineCompiler.acquireCompute({
      layout: mip0PipeLayout,
      compute: { module: mip0Mod, entryPoint: 'buildMip0' },
    });
    this._reducePipeline = await b.pipelineCompiler.acquireCompute({
      layout: reducePipeLayout,
      compute: { module: reduceMod, entryPoint: 'reduceMip' },
    });
  }

  private async _acquireComputeModule(
    id: string,
    entryPoint: string,
    code: string
  ): Promise<ShaderModuleHandle> {
    const source = await createShaderSource({ id, stage: 'compute', entryPoints: [entryPoint], code });
    const mod = await this._backend.shaderCompiler.acquireModule({ source });
    if (this._destroyed) {
      this._backend.shaderCompiler.release(mod);
      throw new Error('TerrainModificationMap destroyed during shader compilation.');
    }
    this._modules.push(mod);
    return mod;
  }

  private _retireActiveTextures(): void {
    if (this._activeOperatorTex !== undefined) {
      this._retiredTextures.push(this._activeOperatorTex);
      this._activeOperatorTex = undefined;
      this._activeOperatorView = undefined;
    }
    if (this._activeControlTex !== undefined) {
      this._retiredTextures.push(this._activeControlTex);
      this._activeControlTex = undefined;
      this._activeControlView = undefined;
    }
    if (this._activeBoundsTex !== undefined) {
      this._retiredTextures.push(this._activeBoundsTex);
      this._activeBoundsTex = undefined;
      this._activeBoundsView = undefined;
    }
    if (this._activePageCount !== 0) {
      this._activePageCount = 0;
      this._activeResolution = 0;
      this._resourceGeneration++;
    }
  }

  private _ensureActiveTextures(pageCount: number, resolution: 256 | 512): void {
    if (
      this._activeOperatorTex !== undefined &&
      this._activePageCount >= pageCount &&
      this._activeResolution === resolution
    ) {
      return;
    }
    this._retireActiveTextures();
    const b = this._backend;
    this._activeOperatorTex = b.createTextureResource({
      size: [resolution, resolution, pageCount],
      format: 'rgba32float',
      usage: TEX_BINDING | TEX_STORAGE,
      label: 'terrainMod.operatorArray',
    });
    this._activeOperatorView = b.createTextureView(this._activeOperatorTex, {
      dimension: '2d-array',
      baseArrayLayer: 0,
      arrayLayerCount: pageCount,
    });
    this._activeControlTex = b.createTextureResource({
      size: [resolution, resolution, pageCount],
      format: 'rgba16float',
      usage: TEX_BINDING | TEX_STORAGE,
      label: 'terrainMod.controlArray',
    });
    this._activeControlView = b.createTextureView(this._activeControlTex, {
      dimension: '2d-array',
      baseArrayLayer: 0,
      arrayLayerCount: pageCount,
    });
    this._activeBoundsTex = b.createTextureResource({
      size: [TERRAIN_MOD_BOUNDS_RESOLUTION, TERRAIN_MOD_BOUNDS_RESOLUTION, pageCount],
      mipLevelCount: BOUNDS_MIPS,
      format: 'rgba32float',
      usage: TEX_BINDING | TEX_STORAGE,
      label: 'terrainMod.boundsArray',
    });
    this._activeBoundsView = b.createTextureView(this._activeBoundsTex, {
      dimension: '2d-array',
      baseArrayLayer: 0,
      arrayLayerCount: pageCount,
      baseMipLevel: 0,
      mipLevelCount: BOUNDS_MIPS,
    });
    this._activePageCount = pageCount;
    this._activeResolution = resolution;
    this._resourceGeneration++;

    // Upload mip-reduction uniform descriptors (stride 256 B).
    const ratio = Math.max(1, Math.floor(resolution / TERRAIN_MOD_BOUNDS_RESOLUTION));
    this._reduceUniformU32.fill(0);
    this._reduceUniformU32[0] = resolution;
    this._reduceUniformU32[1] = TERRAIN_MOD_BOUNDS_RESOLUTION;
    this._reduceUniformU32[2] = ratio;
    for (let mip = 1; mip < BOUNDS_MIPS; mip++) {
      const base = mip * (UNIFORM_STRIDE / 4);
      this._reduceUniformU32[base + 0] = Math.max(1, TERRAIN_MOD_BOUNDS_RESOLUTION >> (mip - 1));
      this._reduceUniformU32[base + 1] = Math.max(1, TERRAIN_MOD_BOUNDS_RESOLUTION >> mip);
    }
    b.device.queue.writeBuffer(this._reduceUniformBuffer, 0, this._reduceUniformRaw);
  }

  private _uploadBakeInputs(prepared: PreparedTerrainSurfaceModifiers): void {
    const pages = prepared.pages;
    const pageCount = Math.min(pages.length, TERRAIN_MOD_MAX_PAGES);
    const maxRadius = this._ellipsoid.maximumRadius;

    let totalRegions = 0;
    let totalVerts = 0;
    let totalStamps = 0;
    let totalStampTexels = 0;
    for (let p = 0; p < pageCount; p++) {
      const pg = pages[p]!;
      totalRegions += pg.regions.length;
      for (const r of pg.regions) {
        totalVerts += r.vertexCount;
      }
      totalStamps += pg.stamps.length;
      for (const s of pg.stamps) {
        totalStampTexels += s.width * s.height;
      }
    }

    const regBuf = new ArrayBuffer(Math.max(1, totalRegions) * BAKE_REGION_WORDS * 4);
    const regF32 = new Float32Array(regBuf);
    const regU32 = new Uint32Array(regBuf);
    const vertsF32 = new Float32Array(Math.max(1, totalVerts) * 2);
    const stampBuf = new ArrayBuffer(Math.max(1, totalStamps) * BAKE_STAMP_WORDS * 4);
    const stampF32 = new Float32Array(stampBuf);
    const stampU32 = new Uint32Array(stampBuf);
    const stampDataF32 = new Float32Array(Math.max(1, totalStampTexels) * 2);

    this._bakeUniformU32.fill(0);
    let rCursor = 0;
    let vCursor = 0;
    let sCursor = 0;
    let sdCursor = 0;

    for (let p = 0; p < pageCount; p++) {
      const pg = pages[p]!;
      const uBase = p * (UNIFORM_STRIDE / 4);
      const midLat = 0.5 * (pg.southRad + pg.northRad);
      const cosLat = Math.max(0.05, Math.cos(midLat));
      const invRes = 1 / Math.max(1, pg.resolution - 1);

      this._bakeUniformF32[uBase + 0] = pg.westHigh;
      this._bakeUniformF32[uBase + 1] = pg.westLow;
      this._bakeUniformF32[uBase + 2] = pg.southHigh;
      this._bakeUniformF32[uBase + 3] = pg.southLow;

      this._bakeUniformF32[uBase + 4] = pg.spanLon;
      this._bakeUniformF32[uBase + 5] = pg.spanLat;
      this._bakeUniformF32[uBase + 6] = pg.spanLon * maxRadius * cosLat * invRes;
      this._bakeUniformF32[uBase + 7] = pg.spanLat * maxRadius * invRes;

      const rStart = rCursor;
      const sStart = sCursor;

      // Sort page's regions & stamps by Edit Stack order for exact merge-order evaluation on GPU.
      const sortedRegions = [...pg.regions].sort((a, b) => a.order - b.order);
      for (const r of sortedRegions) {
        const rb = rCursor * BAKE_REGION_WORDS;
        regF32[rb + 0] = r.centerLonHigh;
        regF32[rb + 1] = r.centerLonLow;
        regF32[rb + 2] = r.centerLatHigh;
        regF32[rb + 3] = r.centerLatLow;

        regF32[rb + 4] = 0.5 * (r.eastRad - r.westRad);
        regF32[rb + 5] = 0.5 * (r.northRad - r.southRad);
        regF32[rb + 6] = r.metersPerRadLon;
        regF32[rb + 7] = r.metersPerRadLat;

        regF32[rb + 8] = r.targetHeight;
        regF32[rb + 9] = r.depth;
        regF32[rb + 10] = r.blendDistance;
        regF32[rb + 11] = r.fillColor[3];

        const kindCode = r.kind === 'clip' ? 0 : r.kind === 'flatten' ? 1 : r.mode === 'relative' ? 3 : 2;
        regU32[rb + 12] = vCursor >>> 0;
        regU32[rb + 13] = r.vertexCount >>> 0;
        regU32[rb + 14] = kindCode >>> 0;
        regU32[rb + 15] = Math.max(0, Math.round(r.order + 1000000)) >>> 0;

        vertsF32.set(r.localVertices, vCursor * 2);
        vCursor += r.vertexCount;
        rCursor++;
      }

      const sortedStamps = [...pg.stamps].sort((a, b) => a.order - b.order);
      for (const s of sortedStamps) {
        const sb = sCursor * BAKE_STAMP_WORDS;
        const [wH, wL] = splitDoubleHighLow(s.westRad);
        const [sH, sL] = splitDoubleHighLow(s.southRad);
        const spanLon = Math.max(1e-12, s.eastRad - s.westRad);
        const spanLat = Math.max(1e-12, s.northRad - s.southRad);

        stampF32[sb + 0] = wH;
        stampF32[sb + 1] = wL;
        stampF32[sb + 2] = sH;
        stampF32[sb + 3] = sL;

        stampF32[sb + 4] = spanLon;
        stampF32[sb + 5] = spanLat;
        stampF32[sb + 6] = 1 / spanLon;
        stampF32[sb + 7] = 1 / spanLat;

        const modeCode = s.mode === 'replace' ? 0 : s.mode === 'add' ? 1 : 2;
        stampU32[sb + 8] = sdCursor >>> 0;
        stampU32[sb + 9] = s.width >>> 0;
        stampU32[sb + 10] = s.height >>> 0;
        stampU32[sb + 11] = modeCode >>> 0;
        stampU32[sb + 12] = Math.max(0, Math.round(s.order + 1000000)) >>> 0;

        const n = s.width * s.height;
        for (let i = 0; i < n; i++) {
          stampDataF32[(sdCursor + i) * 2] = s.values[i]!;
          stampDataF32[(sdCursor + i) * 2 + 1] = s.weights[i]!;
        }
        sdCursor += n;
        sCursor++;
      }

      this._bakeUniformU32[uBase + 8] = rStart >>> 0;
      this._bakeUniformU32[uBase + 9] = (rCursor - rStart) >>> 0;
      this._bakeUniformU32[uBase + 10] = sStart >>> 0;
      this._bakeUniformU32[uBase + 11] = (sCursor - sStart) >>> 0;
      this._bakeUniformU32[uBase + 12] = pg.resolution >>> 0;
      this._bakeUniformU32[uBase + 13] = TERRAIN_MOD_BOUNDS_RESOLUTION >>> 0;
    }

    if (totalStampTexels > this._bakeStampDataCapacity) {
      this._retiredBuffers.push(this._bakeStampDataBuffer);
      this._bakeStampDataCapacity = Math.max(totalStampTexels, this._bakeStampDataCapacity * 2);
      this._bakeStampDataBuffer = this._backend.createBufferResource({
        size: this._bakeStampDataCapacity * 8,
        usage: BUF_STORAGE | BUF_COPY_DST,
        label: 'terrainMod.bakeStampData',
      });
    }

    const q = this._backend.device.queue;
    q.writeBuffer(this._bakeUniformBuffer, 0, this._bakeUniformRaw);
    if (totalRegions > 0) {
      q.writeBuffer(this._bakeRegionsBuffer, 0, regBuf);
    }
    if (totalVerts > 0) {
      q.writeBuffer(this._bakeVertsBuffer, 0, vertsF32);
    }
    if (totalStamps > 0) {
      q.writeBuffer(this._bakeStampsBuffer, 0, stampBuf);
    }
    if (totalStampTexels > 0) {
      q.writeBuffer(this._bakeStampDataBuffer, 0, stampDataF32);
    }
  }
}
