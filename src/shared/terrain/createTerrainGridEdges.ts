import type { TerrainMeshEdges } from './TerrainMeshData.js';

/**
 * Prepare the original four regular-grid boundary index lists (Cesium TerrainProvider, Apache-2.0).
 * @internal
 * @param size Original16 ellipsoid/9 curvature fill, or17/33/65/129 regular DEM vertices per edge.
 * @returns Owned west S→N, south E→W, east N→S and north W→E uint16 lists. A surface may share these immutable lists across its tiles.
 */
export function createTerrainGridEdges(size: 9 | 16 | 17 | 33 | 65 | 129 = 16): TerrainMeshEdges {
  const west = new Uint16Array(size);
  const south = new Uint16Array(size);
  const east = new Uint16Array(size);
  const north = new Uint16Array(size);
  for (let i = 0; i < size; i++) {
    west[i] = (size - 1 - i) * size;
    south[i] = size * size - 1 - i;
    east[i] = (i + 1) * size - 1;
    north[i] = i;
  }
  return { west, south, east, north };
}
