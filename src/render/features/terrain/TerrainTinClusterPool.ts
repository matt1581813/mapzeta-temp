import type { Ellipsoid, Rectangle } from '@cesium/core';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { TerrainMeshData } from '../../../shared/terrain/TerrainMeshData.js';
import { splitDoubleHighLow } from '../../../shared/terrain/TerrainSurfaceModifiers.js';
import { FreeSpanAllocator, SlotFreelist } from '../virtualGeometry/unified/FreeSpanAllocator.js';
import {
  clusterizeTerrainTin,
  computeTileEnuBasis,
  TERRAIN_TIN_CLUSTER_FLAG_HAS_NORMALS,
  TERRAIN_TIN_CLUSTER_FLAG_SKIRT,
  TERRAIN_TIN_CLUSTER_META_BYTES,
  TERRAIN_TIN_CLUSTER_META_WORDS,
  TERRAIN_TIN_TILE_ANCHOR_BYTES,
  TERRAIN_TIN_TILE_ANCHOR_WORDS,
  TERRAIN_TIN_VERTEX_BYTES,
} from '../../../shared/terrain/clusterizeTerrainTin.js';

const BUFFER_USAGE_STORAGE = 0x0080;
const BUFFER_USAGE_COPY_DST = 0x0008;

export interface TerrainTinClusterPoolOptions {
  /** Max resident TIN tile anchors (default 512). */
  readonly maxTiles?: number;
  /** Max resident 128-triangle Meshlets across all tiles (default 16384 -> 1 MiB). */
  readonly maxClusters?: number;
  /** Max resident TIN vertices across all tiles (default 524288 -> 16 MiB @ 32 B/v). */
  readonly maxVertices?: number;
  /** Max resident TIN triangle indices across all tiles (default 1572864 -> 6 MiB @ 4 B/i). */
  readonly maxIndices?: number;
}

export interface ResidentTinTileEntry {
  readonly key: string;
  readonly tileSlot: number;
  readonly level: number;
  readonly clusterOffset: number;
  readonly clusterCount: number;
  readonly vertexOffset: number;
  readonly vertexCount: number;
  readonly indexOffset: number;
  readonly indexCount: number;
  readonly triangleCount: number;
  lastUsedFrame: number;
}

/**
 * Pooled GPU storage banks for Route B (Online Native Irregular TIN Meshlet Nanite).
 * Stores 100% original Quantized-Mesh TIN vertices, indices, 128-tri Meshlets, and 48-bit High/Low tile anchors
 * inside fixed-budget GPU buffers managed by `SlotFreelist` + `FreeSpanAllocator` with LRU eviction.
 */
export class TerrainTinClusterPool {
  readonly maxTiles: number;
  readonly maxClusters: number;
  readonly maxVertices: number;
  readonly maxIndices: number;
  readonly tileAnchorBuffer: GPUBuffer;
  readonly clusterMetaBuffer: GPUBuffer;
  readonly vertexBankBuffer: GPUBuffer;
  readonly indexBankBuffer: GPUBuffer;
  readonly gpuBytes: number;

  private readonly _backend: WebGPUBackend;
  private readonly _ellipsoid: Ellipsoid;
  private readonly _tileSlots: SlotFreelist;
  private readonly _clusterAlloc: FreeSpanAllocator;
  private readonly _vertexAlloc: FreeSpanAllocator;
  private readonly _indexAlloc: FreeSpanAllocator;
  private readonly _byKey = new Map<string, ResidentTinTileEntry>();
  private readonly _anchorRaw = new ArrayBuffer(TERRAIN_TIN_TILE_ANCHOR_BYTES);
  private readonly _anchorF32 = new Float32Array(this._anchorRaw);
  private readonly _anchorU32 = new Uint32Array(this._anchorRaw);
  private _clusterMetaRaw = new ArrayBuffer(0);
  private _frameCounter = 0;
  private _destroyed = false;

  constructor(backend: WebGPUBackend, ellipsoid: Ellipsoid, options: TerrainTinClusterPoolOptions = {}) {
    const maxTiles = options.maxTiles ?? 512;
    const maxClusters = options.maxClusters ?? 16384;
    const maxVertices = options.maxVertices ?? 524288;
    const maxIndices = options.maxIndices ?? 1572864;
    if (maxTiles < 4 || maxClusters < 16 || maxVertices < 256 || maxIndices < 768) {
      throw new RangeError('TerrainTinClusterPool capacities are below safe minimums.');
    }
    this._backend = backend;
    this._ellipsoid = ellipsoid;
    this.maxTiles = maxTiles;
    this.maxClusters = maxClusters;
    this.maxVertices = maxVertices;
    this.maxIndices = maxIndices;

    this._tileSlots = new SlotFreelist(maxTiles);
    this._clusterAlloc = new FreeSpanAllocator(maxClusters);
    this._vertexAlloc = new FreeSpanAllocator(maxVertices);
    this._indexAlloc = new FreeSpanAllocator(maxIndices);

    const anchorBytes = maxTiles * TERRAIN_TIN_TILE_ANCHOR_BYTES;
    const clusterBytes = maxClusters * TERRAIN_TIN_CLUSTER_META_BYTES;
    const vertexBytes = maxVertices * TERRAIN_TIN_VERTEX_BYTES;
    const indexBytes = maxIndices * 4;

    const created: GPUBuffer[] = [];
    const alloc = (size: number, label: string): GPUBuffer => {
      const buf = backend.createBufferResource({
        size,
        usage: BUFFER_USAGE_STORAGE | BUFFER_USAGE_COPY_DST,
        label,
      });
      created.push(buf);
      return buf;
    };
    try {
      this.tileAnchorBuffer = alloc(anchorBytes, 'terrainTin.tileAnchors');
      this.clusterMetaBuffer = alloc(clusterBytes, 'terrainTin.clusterMeta');
      this.vertexBankBuffer = alloc(vertexBytes, 'terrainTin.vertexBank');
      this.indexBankBuffer = alloc(indexBytes, 'terrainTin.indexBank');
    } catch (error) {
      for (const buf of created) {
        backend.releaseBufferResource(buf);
      }
      throw error;
    }
    this.gpuBytes = anchorBytes + clusterBytes + vertexBytes + indexBytes;
  }

  get residentTileCount(): number {
    return this._byKey.size;
  }

  get residentClusterCount(): number {
    return this._clusterAlloc.usedWords;
  }

  get residentVertexCount(): number {
    return this._vertexAlloc.usedWords;
  }

  get residentIndexCount(): number {
    return this._indexAlloc.usedWords;
  }

  /** Advance internal frame clock for LRU replacement tracking. */
  beginFrame(): void {
    this._frameCounter++;
  }

  /** Look up a resident TIN tile's GPU cluster span (updating LRU timestamp), or `undefined`. */
  getTile(key: string): ResidentTinTileEntry | undefined {
    const entry = this._byKey.get(key);
    if (entry !== undefined) {
      entry.lastUsedFrame = this._frameCounter;
    }
    return entry;
  }

  /**
   * Spatial-sort and pack one irregular Quantized-Mesh TIN tile into 128-tri Meshlets
   * and upload vertices, indices, cluster metadata, and 48-bit anchor into the GPU banks.
   * Returns the resident entry, or `undefined` if the tile exceeds total bank capacity.
   */
  ingestTile(
    key: string,
    level: number,
    mesh: TerrainMeshData,
    rectangle?: Readonly<Rectangle>,
    skirtHeight = 0
  ): ResidentTinTileEntry | undefined {
    if (this._destroyed) {
      return undefined;
    }
    if (this._byKey.has(key)) {
      this.retireTile(key);
    }

    const packed = clusterizeTerrainTin(mesh, this._ellipsoid, skirtHeight);
    const clusterCount = packed.clusters.length;
    if (
      clusterCount === 0 ||
      clusterCount > this.maxClusters ||
      packed.vertexCount > this.maxVertices ||
      packed.indexCount > this.maxIndices
    ) {
      return undefined;
    }

    // Reserve all 4 spans atomically with LRU eviction if any bank is tight.
    const reserved = this._reserveSpans(clusterCount, packed.vertexCount, packed.indexCount);
    if (reserved === undefined) {
      return undefined;
    }
    const { tileSlot, clusterOffset, vertexOffset, indexOffset } = reserved;

    // 1. Upload 128B tile anchor (48-bit High/Low + tile ENU basis + skirt/curvature + High/Low rectRad).
    const cx = mesh.center[0];
    const cy = mesh.center[1];
    const cz = mesh.center[2];
    const hx = Math.fround(cx);
    const hy = Math.fround(cy);
    const hz = Math.fround(cz);
    const enu = computeTileEnuBasis(mesh.center, this._ellipsoid);
    const [westHigh, westLow] = rectangle !== undefined ? splitDoubleHighLow(rectangle.west) : [0, 0];
    const [southHigh, southLow] = rectangle !== undefined ? splitDoubleHighLow(rectangle.south) : [0, 0];
    const spanLon = rectangle !== undefined ? Math.max(0, rectangle.east - rectangle.west) : 0;
    const spanLat = rectangle !== undefined ? Math.max(0, rectangle.north - rectangle.south) : 0;
    // Conservative sin(halfAngularSpan) for lateral ENU expansion when geodeticUp diverges from tile center upRef.
    const sinHalfAngle = Math.min(1, Math.sin(0.5 * Math.hypot(spanLon, spanLat)));

    this._anchorF32[0] = hx;
    this._anchorF32[1] = hy;
    this._anchorF32[2] = hz;
    this._anchorF32[3] = mesh.minimumHeight;
    this._anchorF32[4] = cx - hx;
    this._anchorF32[5] = cy - hy;
    this._anchorF32[6] = cz - hz;
    this._anchorF32[7] = mesh.maximumHeight;
    this._anchorU32[8] = level >>> 0;
    this._anchorU32[9] = clusterOffset >>> 0;
    this._anchorU32[10] = clusterCount >>> 0;
    this._anchorU32[11] = mesh.surfaceVertexCount >>> 0;
    this._anchorF32[12] = enu.up[0];
    this._anchorF32[13] = enu.up[1];
    this._anchorF32[14] = enu.up[2];
    this._anchorF32[15] = skirtHeight;
    this._anchorF32[16] = enu.east[0];
    this._anchorF32[17] = enu.east[1];
    this._anchorF32[18] = enu.east[2];
    this._anchorF32[19] = sinHalfAngle;
    this._anchorF32[20] = enu.north[0];
    this._anchorF32[21] = enu.north[1];
    this._anchorF32[22] = enu.north[2];
    this._anchorF32[23] = 0;
    this._anchorF32[24] = westHigh;
    this._anchorF32[25] = westLow;
    this._anchorF32[26] = southHigh;
    this._anchorF32[27] = southLow;
    this._anchorF32[28] = spanLon;
    this._anchorF32[29] = spanLat;
    this._anchorF32[30] = 0;
    this._anchorF32[31] = 0;

    // 2. Pack cluster metadata records (96 B each: sphere, normal cone, span, meta, tight ENU min/max).
    const metaBytes = clusterCount * TERRAIN_TIN_CLUSTER_META_BYTES;
    if (this._clusterMetaRaw.byteLength < metaBytes) {
      this._clusterMetaRaw = new ArrayBuffer(metaBytes);
    }
    const metaF32 = new Float32Array(this._clusterMetaRaw, 0, clusterCount * TERRAIN_TIN_CLUSTER_META_WORDS);
    const metaU32 = new Uint32Array(this._clusterMetaRaw, 0, clusterCount * TERRAIN_TIN_CLUSTER_META_WORDS);

    for (let i = 0; i < clusterCount; i++) {
      const c = packed.clusters[i]!;
      const w = i * TERRAIN_TIN_CLUSTER_META_WORDS;
      metaF32[w] = c.boundCenterRel[0];
      metaF32[w + 1] = c.boundCenterRel[1];
      metaF32[w + 2] = c.boundCenterRel[2];
      metaF32[w + 3] = c.boundRadius;
      metaF32[w + 4] = c.coneAxis[0];
      metaF32[w + 5] = c.coneAxis[1];
      metaF32[w + 6] = c.coneAxis[2];
      metaF32[w + 7] = c.coneCutoff;
      metaU32[w + 8] = tileSlot >>> 0;
      metaU32[w + 9] = vertexOffset >>> 0;
      metaU32[w + 10] = (indexOffset + c.localIndexOffset) >>> 0;
      metaU32[w + 11] =
        (c.triangleCount & 0xff) |
        (c.isSkirt ? TERRAIN_TIN_CLUSTER_FLAG_SKIRT : 0) |
        (c.hasNormals ? TERRAIN_TIN_CLUSTER_FLAG_HAS_NORMALS : 0);
      metaU32[w + 12] = (clusterOffset + i) >>> 0;
      metaU32[w + 13] = level >>> 0;
      metaF32[w + 14] = c.maxEdgeWorld;
      metaU32[w + 15] = 0;
      metaF32[w + 16] = c.enuMin[0];
      metaF32[w + 17] = c.enuMin[1];
      metaF32[w + 18] = c.enuMin[2];
      metaF32[w + 19] = 0;
      metaF32[w + 20] = c.enuMax[0];
      metaF32[w + 21] = c.enuMax[1];
      metaF32[w + 22] = c.enuMax[2];
      metaF32[w + 23] = 0;
    }

    const q = this._backend.device.queue;
    q.writeBuffer(
      this.tileAnchorBuffer,
      tileSlot * TERRAIN_TIN_TILE_ANCHOR_BYTES,
      this._anchorRaw,
      0,
      TERRAIN_TIN_TILE_ANCHOR_BYTES
    );
    q.writeBuffer(
      this.clusterMetaBuffer,
      clusterOffset * TERRAIN_TIN_CLUSTER_META_BYTES,
      this._clusterMetaRaw,
      0,
      metaBytes
    );
    q.writeBuffer(
      this.vertexBankBuffer,
      vertexOffset * TERRAIN_TIN_VERTEX_BYTES,
      packed.vertexData.buffer,
      packed.vertexData.byteOffset,
      packed.vertexData.byteLength
    );
    q.writeBuffer(
      this.indexBankBuffer,
      indexOffset * 4,
      packed.indexData.buffer,
      packed.indexData.byteOffset,
      packed.indexData.byteLength
    );

    const entry: ResidentTinTileEntry = {
      key,
      tileSlot,
      level,
      clusterOffset,
      clusterCount,
      vertexOffset,
      vertexCount: packed.vertexCount,
      indexOffset,
      indexCount: packed.indexCount,
      triangleCount: packed.triangleCount,
      lastUsedFrame: this._frameCounter,
    };
    this._byKey.set(key, entry);
    return entry;
  }

  /** Retire one tile and coalesce its freed GPU spans immediately. */
  retireTile(key: string): void {
    const entry = this._byKey.get(key);
    if (entry === undefined) {
      return;
    }
    this._byKey.delete(key);
    this._tileSlots.free(entry.tileSlot);
    this._clusterAlloc.free(entry.clusterOffset, entry.clusterCount);
    this._vertexAlloc.free(entry.vertexOffset, entry.vertexCount);
    this._indexAlloc.free(entry.indexOffset, entry.indexCount);
  }

  /** Clear all resident tiles while retaining pooled GPU buffers. */
  clear(): void {
    for (const key of Array.from(this._byKey.keys())) {
      this.retireTile(key);
    }
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this.clear();
    this._backend.releaseBufferResource(this.tileAnchorBuffer);
    this._backend.releaseBufferResource(this.clusterMetaBuffer);
    this._backend.releaseBufferResource(this.vertexBankBuffer);
    this._backend.releaseBufferResource(this.indexBankBuffer);
  }

  private _reserveSpans(
    clusterCount: number,
    vertexCount: number,
    indexCount: number
  ): { tileSlot: number; clusterOffset: number; vertexOffset: number; indexOffset: number } | undefined {
    for (let attempt = 0; attempt <= this._byKey.size + 1; attempt++) {
      const tileSlot = this._tileSlots.allocateLowest();
      const clusterOffset = tileSlot >= 0 ? this._clusterAlloc.allocate(clusterCount) : -1;
      const vertexOffset = clusterOffset >= 0 ? this._vertexAlloc.allocate(vertexCount) : -1;
      const indexOffset = vertexOffset >= 0 ? this._indexAlloc.allocate(indexCount) : -1;

      if (tileSlot >= 0 && clusterOffset >= 0 && vertexOffset >= 0 && indexOffset >= 0) {
        return { tileSlot, clusterOffset, vertexOffset, indexOffset };
      }

      // Roll back partial allocations before evicting oldest LRU tile.
      if (indexOffset >= 0) {
        this._indexAlloc.free(indexOffset, indexCount);
      }
      if (vertexOffset >= 0) {
        this._vertexAlloc.free(vertexOffset, vertexCount);
      }
      if (clusterOffset >= 0) {
        this._clusterAlloc.free(clusterOffset, clusterCount);
      }
      if (tileSlot >= 0) {
        this._tileSlots.free(tileSlot);
      }

      if (!this._evictOldest()) {
        return undefined;
      }
    }
    return undefined;
  }

  private _evictOldest(): boolean {
    let victim: ResidentTinTileEntry | undefined;
    for (const entry of this._byKey.values()) {
      if (victim === undefined || entry.lastUsedFrame < victim.lastUsedFrame) {
        victim = entry;
      }
    }
    if (victim === undefined) {
      return false;
    }
    this.retireTile(victim.key);
    return true;
  }
}
