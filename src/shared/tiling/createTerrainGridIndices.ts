import type { TerrainIndexArray } from '../terrain/TerrainMeshData.js';

export type TerrainGridSize = 9 | 16 | 17 | 33 | 65 | 129 | 257;

/**
 * Build the original regular terrain surface and four ordered skirt strips.
 * Adapted from Cesium TerrainProvider.addRegularGridIndices/addSkirtIndices (Apache-2.0).
 * Modification information: Codex, 2026-10-28; admit the original 9×9 curvature fill alongside the unchanged default 16×16.
 * Modification information: 2026-12-26; admit 257×257 high-density regular DEM using uint32 indices (>65,535 vertices).
 * @param size Vertices per edge: original 16 ellipsoid/9 fill, or 17/33/65/129/257 regular DEM.
 * @returns Owned surface/skirt uint16 (size <= 129) or uint32 (size = 257) triangles.
 */
export function createTerrainGridIndices(size?: 9 | 16 | 17 | 33 | 65 | 129): Uint16Array<ArrayBuffer>;
export function createTerrainGridIndices(size: 257): Uint32Array<ArrayBuffer>;
export function createTerrainGridIndices(size: TerrainGridSize): TerrainIndexArray;
export function createTerrainGridIndices(size: TerrainGridSize = 16): TerrainIndexArray {
  const last = size - 1;
  const gridCount = size * size;
  const totalVertices = gridCount + 4 * size;
  const length = last * last * 6 + last * 24;
  const indices: TerrainIndexArray =
    totalVertices > 65535 ? new Uint32Array(length) : new Uint16Array(length);
  let offset = 0;
  for (let row = 0; row < last; row++) {
    for (let col = 0; col < last; col++) {
      const upper = row * size + col;
      const lower = upper + size;
      indices[offset++] = upper;
      indices[offset++] = lower;
      indices[offset++] = upper + 1;
      indices[offset++] = upper + 1;
      indices[offset++] = lower;
      indices[offset++] = lower + 1;
    }
  }
  // Native edge order is west south→north, south east→west, east north→south, north west→east.
  for (let edge = 0; edge < 4; edge++) {
    for (let i = 0; i < last; i++) {
      const a =
        edge === 0 ? (last - i) * size : edge === 1 ? gridCount - 1 - i : edge === 2 ? (i + 1) * size - 1 : i;
      const b = edge === 0 ? a - size : edge === 1 ? a - 1 : edge === 2 ? a + size : a + 1;
      const skirt = gridCount + edge * size + i;
      indices[offset++] = a;
      indices[offset++] = b;
      indices[offset++] = skirt;
      indices[offset++] = skirt;
      indices[offset++] = b;
      indices[offset++] = skirt + 1;
    }
  }
  return indices;
}
