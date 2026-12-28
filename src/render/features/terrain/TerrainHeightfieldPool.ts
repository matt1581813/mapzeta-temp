import type { Ellipsoid, Rectangle } from '@cesium/core';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { TerrainHeightGridData } from '../../../shared/heightfield/HeightfieldContract.js';
import {
  TERRAIN_NANITE_TILE_META_BYTES,
  TERRAIN_NANITE_TILE_META_FLOATS,
  computeTileBicubicPatch,
  computeTileMinMaxGrid4x4,
  packTerrainNaniteTileMeta,
} from '../../../shared/terrain/TerrainNaniteContract.js';

const BUFFER_USAGE_STORAGE = 0x0080;
const BUFFER_USAGE_COPY_DST = 0x0008;
const TEXTURE_USAGE_TEXTURE_BINDING = 0x04;
const TEXTURE_USAGE_COPY_DST = 0x02;

export interface TerrainHeightfieldPoolOptions {
  /** Maximum resident tiles in the GPU r32float 2D array atlas (default 256). */
  readonly maxSlots?: number;
  /** Layer width/height in texels, including 1-texel halo on each side (default 67 for <=65 grids). */
  readonly atlasTextureSize?: number;
}

interface ResidentSlot {
  readonly key: string;
  readonly slot: number;
  readonly level: number;
  lastUsedFrame: number;
}

/**
 * Resident GPU heightfield atlas (`r32float` `texture_2d_array`) + per-slot `TerrainTileMeta`
 * storage buffer powering GPU-driven Terrain Nanite.
 * Accepts `TerrainHeightGridData` uniformly from both Terrain-RGB and Quantized-Mesh 1.0 tiles.
 */
export class TerrainHeightfieldPool {
  readonly maxSlots: number;
  readonly atlasTextureSize: number;
  readonly atlasTexture: GPUTexture;
  readonly atlasView: GPUTextureView;
  readonly tileMetaBuffer: GPUBuffer;
  readonly gpuBytes: number;

  private readonly _backend: WebGPUBackend;
  private readonly _ellipsoid: Ellipsoid;
  private readonly _freeSlots: number[] = [];
  private readonly _byKey = new Map<string, ResidentSlot>();
  private readonly _bySlot: (ResidentSlot | undefined)[];
  private readonly _metaScratch = new Float32Array(TERRAIN_NANITE_TILE_META_FLOATS);
  private _uploadScratch = new Float32Array(0);
  private _frameCounter = 0;
  private _destroyed = false;

  constructor(
    backend: WebGPUBackend,
    ellipsoid: Ellipsoid,
    options: TerrainHeightfieldPoolOptions = {}
  ) {
    const maxSlots = options.maxSlots ?? 256;
    const atlasTextureSize = options.atlasTextureSize ?? 67;
    if (!Number.isInteger(maxSlots) || maxSlots < 4 || maxSlots > 1024) {
      throw new RangeError('TerrainHeightfieldPool maxSlots must be in 4..1024.');
    }
    if (!Number.isInteger(atlasTextureSize) || atlasTextureSize < 19 || atlasTextureSize > 515) {
      throw new RangeError('TerrainHeightfieldPool atlasTextureSize must be in 19..515.');
    }
    this._backend = backend;
    this._ellipsoid = ellipsoid;
    this.maxSlots = maxSlots;
    this.atlasTextureSize = atlasTextureSize;
    this._bySlot = new Array<ResidentSlot | undefined>(maxSlots);
    for (let i = maxSlots - 1; i >= 0; i--) {
      this._freeSlots.push(i);
    }

    this.atlasTexture = backend.createTextureResource({
      size: [atlasTextureSize, atlasTextureSize, maxSlots],
      format: 'r32float',
      usage: TEXTURE_USAGE_TEXTURE_BINDING | TEXTURE_USAGE_COPY_DST,
      label: 'terrain nanite height atlas',
    });
    try {
      this.atlasView = backend.createTextureView(this.atlasTexture, {
        dimension: '2d-array',
        baseArrayLayer: 0,
        arrayLayerCount: maxSlots,
      });
      this.tileMetaBuffer = backend.createBufferResource({
        size: maxSlots * TERRAIN_NANITE_TILE_META_BYTES,
        usage: BUFFER_USAGE_STORAGE | BUFFER_USAGE_COPY_DST,
        label: 'terrain nanite tile meta',
      });
    } catch (error) {
      backend.releaseTextureResource(this.atlasTexture);
      throw error;
    }
    this.gpuBytes =
      atlasTextureSize * atlasTextureSize * maxSlots * 4 + maxSlots * TERRAIN_NANITE_TILE_META_BYTES;
  }

  get residentCount(): number {
    return this._byKey.size;
  }

  /** Advance internal frame clock for LRU replacement tracking. */
  beginFrame(): void {
    this._frameCounter++;
  }

  /** Return the resident GPU slot index for `key` (updating LRU timestamp), or `-1` if absent. */
  getSlot(key: string): number {
    const entry = this._byKey.get(key);
    if (entry === undefined) {
      return -1;
    }
    entry.lastUsedFrame = this._frameCounter;
    return entry.slot;
  }

  /**
   * Upload one tile's `TerrainHeightGridData` and precomputed 4x4 bicubic + 4x4 min-max metadata
   * into a pooled GPU atlas slot. Downsamples cleanly if an incoming grid exceeds `atlasTextureSize`.
   */
  ingestTile(
    key: string,
    level: number,
    rectangle: Rectangle,
    geometricError: number,
    grid: TerrainHeightGridData
  ): number {
    if (this._destroyed) {
      return -1;
    }
    let entry = this._byKey.get(key);
    let slot: number;
    if (entry !== undefined) {
      slot = entry.slot;
      entry.lastUsedFrame = this._frameCounter;
    } else {
      slot = this._allocateSlot();
      entry = { key, slot, level, lastUsedFrame: this._frameCounter };
      this._byKey.set(key, entry);
      this._bySlot[slot] = entry;
    }

    const srcStride = grid.width + grid.halo * 2;
    let uploadWidth = grid.width;
    let uploadHalo = grid.halo;
    let uploadStride = srcStride;
    let uploadData: Float32Array<ArrayBufferLike>;

    if (srcStride <= this.atlasTextureSize) {
      uploadData = _sanitizeRelativeHeights(grid.relativeHeights, this._ensureScratch(srcStride * srcStride));
    } else {
      // Fit oversized grids (e.g. 257x257 into a 67x67 pool) via exact strided subsampling preserving boundary alignment.
      const maxInterior = this.atlasTextureSize - 2;
      uploadWidth = maxInterior;
      uploadHalo = 1;
      uploadStride = uploadWidth + 2;
      uploadData = this._ensureScratch(uploadStride * uploadStride);
      _downsampleGridWithHalo(grid, uploadWidth, uploadData);
    }

    this._backend.device.queue.writeTexture(
      { texture: this.atlasTexture, origin: [0, 0, slot] },
      uploadData as unknown as GPUAllowSharedBufferSource,
      { bytesPerRow: uploadStride * 4, rowsPerImage: uploadStride },
      [uploadStride, uploadStride, 1]
    );

    // Derive culling min/max blocks and tile elevation span from the exact sanitized/uploaded GPU texels
    // so NoData->0 sanitization or strided downsampling can never cause height bounds to under-cover GPU vertices.
    const refH = grid.referenceHeight;
    let uploadMinH = Infinity;
    let uploadMaxH = -Infinity;
    for (let r = 0; r < uploadWidth; r++) {
      const rowOff = (r + uploadHalo) * uploadStride + uploadHalo;
      for (let c = 0; c < uploadWidth; c++) {
        const absH = refH + uploadData[rowOff + c]!;
        if (absH < uploadMinH) {
          uploadMinH = absH;
        }
        if (absH > uploadMaxH) {
          uploadMaxH = absH;
        }
      }
    }
    const effectiveMinH = Number.isFinite(uploadMinH) ? Math.min(uploadMinH, grid.minimumHeight) : grid.minimumHeight;
    const effectiveMaxH = Number.isFinite(uploadMaxH) ? Math.max(uploadMaxH, grid.maximumHeight) : grid.maximumHeight;

    const patch = computeTileBicubicPatch(rectangle, this._ellipsoid);
    const minMax4x4 = computeTileMinMaxGrid4x4({
      ...grid,
      width: uploadWidth,
      height: uploadWidth,
      halo: uploadHalo,
      minimumHeight: effectiveMinH,
      maximumHeight: effectiveMaxH,
      relativeHeights: uploadData as Float32Array<ArrayBuffer>,
    });
    packTerrainNaniteTileMeta(this._metaScratch, 0, {
      patch,
      minMax4x4,
      referenceHeight: refH,
      minimumHeight: effectiveMinH,
      maximumHeight: effectiveMaxH,
      geometricError,
      atlasLayer: slot,
      gridSize: uploadWidth,
      halo: uploadHalo,
      tileLevel: level,
      rectangle,
    });
    this._backend.device.queue.writeBuffer(
      this.tileMetaBuffer,
      slot * TERRAIN_NANITE_TILE_META_BYTES,
      this._metaScratch.buffer,
      this._metaScratch.byteOffset,
      TERRAIN_NANITE_TILE_META_BYTES
    );
    return slot;
  }

  /** Free one retired tile's GPU atlas slot for immediate reuse. */
  retireTile(key: string): void {
    const entry = this._byKey.get(key);
    if (entry === undefined) {
      return;
    }
    this._byKey.delete(key);
    this._bySlot[entry.slot] = undefined;
    this._freeSlots.push(entry.slot);
  }

  /** Clear all resident slot mappings (retaining GPU pool storage for reuse after cache invalidation). */
  clear(): void {
    this._byKey.clear();
    this._freeSlots.length = 0;
    for (let i = this.maxSlots - 1; i >= 0; i--) {
      this._bySlot[i] = undefined;
      this._freeSlots.push(i);
    }
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._byKey.clear();
    this._freeSlots.length = 0;
    this._bySlot.fill(undefined);
    this._backend.releaseBufferResource(this.tileMetaBuffer);
    this._backend.releaseTextureResource(this.atlasTexture);
  }

  private _allocateSlot(): number {
    if (this._freeSlots.length > 0) {
      return this._freeSlots.pop()!;
    }
    // Evict least-recently-used slot.
    let victim: ResidentSlot | undefined;
    for (let i = 0; i < this._bySlot.length; i++) {
      const candidate = this._bySlot[i];
      if (candidate !== undefined && (victim === undefined || candidate.lastUsedFrame < victim.lastUsedFrame)) {
        victim = candidate;
      }
    }
    if (victim === undefined) {
      return 0;
    }
    this._byKey.delete(victim.key);
    this._bySlot[victim.slot] = undefined;
    return victim.slot;
  }

  private _ensureScratch(length: number): Float32Array {
    if (this._uploadScratch.length < length) {
      this._uploadScratch = new Float32Array(length);
    }
    return this._uploadScratch.subarray(0, length);
  }
}

/** Replace NaN/NoData values with 0 relative elevation so GPU height displacement never emits NaN vertices. */
function _sanitizeRelativeHeights(src: Float32Array, dst: Float32Array): Float32Array {
  for (let i = 0; i < src.length; i++) {
    const v = src[i]!;
    dst[i] = Number.isFinite(v) ? v : 0;
  }
  return dst;
}

function _downsampleGridWithHalo(grid: TerrainHeightGridData, targetSize: number, dst: Float32Array): void {
  const srcStride = grid.width + grid.halo * 2;
  const dstStride = targetSize + 2;
  const src = grid.relativeHeights;
  const scale = (grid.width - 1) / (targetSize - 1);
  for (let dr = 0; dr < dstStride; dr++) {
    const sr = Math.max(0, Math.min(srcStride - 1, Math.round((dr - 1) * scale + grid.halo)));
    for (let dc = 0; dc < dstStride; dc++) {
      const sc = Math.max(0, Math.min(srcStride - 1, Math.round((dc - 1) * scale + grid.halo)));
      const v = src[sr * srcStride + sc]!;
      dst[dr * dstStride + dc] = Number.isFinite(v) ? v : 0;
    }
  }
}
