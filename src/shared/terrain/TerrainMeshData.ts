import type { Ellipsoid, Rectangle } from '@cesium/core';
import type { TerrainHeightGridData } from '../heightfield/HeightfieldContract.js';

/**
 * Terrain vertex normal generation strategy:
 * - `'auto'`: use source-embedded normals when available (e.g. Quantized-Mesh `octvertexnormals`), else compute smooth ECEF normals.
 * - `'computed'`: ignore source-embedded normals and always compute ECEF vertex normals from terrain geometry.
 * - `'none'`: omit terrain vertex normals completely (zero normal CPU/IPC/VRAM cost; physical lighting uses analytic ellipsoid normal).
 */
export type TerrainNormalMode = 'auto' | 'computed' | 'none';

/** Validate a terrain normal mode string at API/wire boundaries. */
export function readTerrainNormalMode(value: unknown): TerrainNormalMode {
  if (value !== 'auto' && value !== 'computed' && value !== 'none') {
    throw new TypeError("Terrain normalMode must be 'auto', 'computed' or 'none'.");
  }
  return value;
}

/** Owned terrain triangle/edge index buffer; Uint32 is used when vertex count exceeds 65,535 (e.g. gridSize=257). */
export type TerrainIndexArray = Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>;

/** Internal admitted geographic address. Rectangle belongs to this tile identity. */
export interface TerrainTileRegion {
  readonly x: number;
  readonly y: number;
  readonly level: number;
  readonly rectangle: Rectangle;
}

/** Original edge order: west S→N, south E→W, east N→S, north W→E. */
export interface TerrainMeshEdges {
  readonly west: TerrainIndexArray;
  readonly south: TerrainIndexArray;
  readonly east: TerrainIndexArray;
  readonly north: TerrainIndexArray;
}

/** CPU geometry retained by the tile owner; XYZ are float32 ECEF offsets, UV geographic. */
export interface TerrainMeshSource {
  readonly center: readonly [number, number, number];
  readonly vertices: Float32Array<ArrayBuffer>;
  readonly heights: Float32Array<ArrayBuffer>;
  /** Optional real ECEF vertex normals, retained with the geometry; absent in original unlit fill fixtures. */
  readonly normals?: Float32Array<ArrayBuffer>;
  readonly webMercatorT: Float32Array<ArrayBuffer> | undefined;
  readonly edges: TerrainMeshEdges;
}
/** Complete CPU result adds triangles and surface metadata to the boundary-source geometry. */
export interface TerrainMeshData extends TerrainMeshSource {
  readonly indices: TerrainIndexArray;
  readonly surfaceVertexCount: number;
  /** Surface range excludes lowered skirts, as in the original terrain mesh. */
  readonly minimumHeight: number;
  readonly maximumHeight: number;
  /** Optional double-precision tile reference elevation in metres for sub-millimetre relative heights. */
  readonly referenceHeight?: number;
  /** Optional bare-terrain numeric height grid with halo for Layer A heightfield and Terrain Nanite. */
  readonly heightGrid?: TerrainHeightGridData;
}

/** One prepared neighbor; dirty means its fill is awaiting regeneration. Real terrain is never dirty. */
export interface TerrainFillSource {
  readonly tile: TerrainTileRegion;
  readonly mesh: TerrainMeshSource;
  readonly dirty: boolean;
}

/** Ordered neighbor geometry captured by its owner at preparation, not a per-frame view snapshot. */
export interface TerrainFillInput {
  readonly generateNormals?: boolean;
  readonly tile: TerrainTileRegion;
  readonly ellipsoid: Ellipsoid;
  readonly maximumGeometricError: number;
  readonly minimumHeight: number;
  readonly maximumHeight: number;
  readonly west: readonly TerrainFillSource[];
  readonly south: readonly TerrainFillSource[];
  readonly east: readonly TerrainFillSource[];
  readonly north: readonly TerrainFillSource[];
  readonly southwest: TerrainFillSource | undefined;
  readonly southeast: TerrainFillSource | undefined;
  readonly northwest: TerrainFillSource | undefined;
  readonly northeast: TerrainFillSource | undefined;
}
