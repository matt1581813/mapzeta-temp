import type { Ellipsoid, Rectangle } from '@cesium/core';

/** Internal admitted geographic address. Rectangle belongs to this tile identity. */
export interface TerrainTileRegion {
  readonly x: number;
  readonly y: number;
  readonly level: number;
  readonly rectangle: Rectangle;
}

/** Original edge order: west S→N, south E→W, east N→S, north W→E. */
export interface TerrainMeshEdges {
  readonly west: Uint16Array<ArrayBuffer>;
  readonly south: Uint16Array<ArrayBuffer>;
  readonly east: Uint16Array<ArrayBuffer>;
  readonly north: Uint16Array<ArrayBuffer>;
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
  readonly indices: Uint16Array<ArrayBuffer>;
  readonly surfaceVertexCount: number;
  /** Surface range excludes lowered skirts, as in the original terrain mesh. */
  readonly minimumHeight: number;
  readonly maximumHeight: number;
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
