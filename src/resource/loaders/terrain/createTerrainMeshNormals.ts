import { Cartesian3 } from '@cesium/core';
import type { Ellipsoid } from '@cesium/core';
import type { TerrainMeshData } from '../../../shared/terrain/TerrainMeshData.js';

/** Compute smooth ECEF normals for a temporary fill, excluding skirts from surface accumulation.
 * @param mesh Prepared XYZ/UV, triangles and surface count.
 * @param ellipsoid Actual geometry ellipsoid, used for unreferenced/degenerate fan vertices.
 * @returns Owned normal stream; actual neighboring publications supply final edge continuity.
 */
export function createTerrainMeshNormals(
  mesh: TerrainMeshData,
  ellipsoid: Ellipsoid
): Float32Array<ArrayBuffer> {
  const count = mesh.vertices.length / 5;
  const sums = new Float64Array(count * 3);
  const normal = new Cartesian3();
  const point = new Cartesian3();
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const a = mesh.indices[i]!;
    const b = mesh.indices[i + 1]!;
    const c = mesh.indices[i + 2]!;
    if (a >= mesh.surfaceVertexCount || b >= mesh.surfaceVertexCount || c >= mesh.surfaceVertexCount) {
      continue;
    }
    const x = mesh.vertices[b * 5]! - mesh.vertices[a * 5]!;
    const y = mesh.vertices[b * 5 + 1]! - mesh.vertices[a * 5 + 1]!;
    const z = mesh.vertices[b * 5 + 2]! - mesh.vertices[a * 5 + 2]!;
    const u = mesh.vertices[c * 5]! - mesh.vertices[a * 5]!;
    const v = mesh.vertices[c * 5 + 1]! - mesh.vertices[a * 5 + 1]!;
    const w = mesh.vertices[c * 5 + 2]! - mesh.vertices[a * 5 + 2]!;
    const nx = y * w - z * v;
    const ny = z * u - x * w;
    const nz = x * v - y * u;
    for (const index of [a, b, c]) {
      sums[index * 3] = sums[index * 3]! + nx;
      sums[index * 3 + 1] = sums[index * 3 + 1]! + ny;
      sums[index * 3 + 2] = sums[index * 3 + 2]! + nz;
    }
  }
  const result = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    normal.x = sums[i * 3]!;
    normal.y = sums[i * 3 + 1]!;
    normal.z = sums[i * 3 + 2]!;
    if (Cartesian3.magnitudeSquared(normal) === 0) {
      point.x = mesh.vertices[i * 5]! + mesh.center[0];
      point.y = mesh.vertices[i * 5 + 1]! + mesh.center[1];
      point.z = mesh.vertices[i * 5 + 2]! + mesh.center[2];
      ellipsoid.geodeticSurfaceNormal(point, normal);
    } else {
      Cartesian3.normalize(normal, normal);
    }
    result[i * 3] = normal.x;
    result[i * 3 + 1] = normal.y;
    result[i * 3 + 2] = normal.z;
  }
  return result;
}
