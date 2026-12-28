import type { TerrainIndexArray, TerrainMeshEdges } from './TerrainMeshData.js';
import type { TerrainGridSize } from '../tiling/createTerrainGridIndices.js';

/**
 * Prepare the original four regular-grid boundary index lists (Cesium TerrainProvider, Apache-2.0).
 * @internal
 * @param size Original 16 ellipsoid/9 curvature fill, or 17/33/65/129/257 regular DEM vertices per edge.
 * @returns Owned west S→N, south E→W, east N→S and north W→E uint16/uint32 lists. A surface may share these immutable lists across its tiles.
 */
export function createTerrainGridEdges(size: TerrainGridSize = 16): TerrainMeshEdges {
  const useUint32 = size * size + 4 * size > 65535;
  const west: TerrainIndexArray = useUint32 ? new Uint32Array(size) : new Uint16Array(size);
  const south: TerrainIndexArray = useUint32 ? new Uint32Array(size) : new Uint16Array(size);
  const east: TerrainIndexArray = useUint32 ? new Uint32Array(size) : new Uint16Array(size);
  const north: TerrainIndexArray = useUint32 ? new Uint32Array(size) : new Uint16Array(size);
  for (let i = 0; i < size; i++) {
    west[i] = (size - 1 - i) * size;
    south[i] = size * size - 1 - i;
    east[i] = (i + 1) * size - 1;
    north[i] = i;
  }
  return { west, south, east, north };
}
