import { Cartesian3, IntersectionTests, Ray } from '@cesium/core';
import type { TerrainMeshData } from './TerrainMeshData.js';

// Queries are synchronous in one Worker. Scratch never escapes or retains a mesh beyond this call.
const localRay = new Ray();
const a = new Cartesian3();
const b = new Cartesian3();
const c = new Cartesian3();

/**
 * Original TerrainPicker leaf semantics for the admitted XYZ/UV RTC mesh (Cesium, Apache-2.0).
 * @internal
 * @param ray Prepared world-space ray; its direction need not be normalized to compare parameters in this query.
 * @param mesh Actual published CPU geometry, with its real topology including skirts.
 * @param cullBackFaces Whether back-facing triangles are ignored, as in native globe picking.
 * @returns Closest nonnegative ray parameter, or undefined on a miss. No per-query geometry or triangle array is created.
 */
export function intersectTerrainMesh(
  ray: Ray,
  mesh: TerrainMeshData,
  cullBackFaces: boolean
): number | undefined {
  const center = mesh.center;
  const vertices = mesh.vertices;
  const indices = mesh.indices;
  Cartesian3.fromElements(
    ray.origin.x - center[0],
    ray.origin.y - center[1],
    ray.origin.z - center[2],
    localRay.origin
  );
  Cartesian3.clone(ray.direction, localRay.direction);
  let closest = Number.POSITIVE_INFINITY;
  for (let i = 0; i < indices.length; i += 3) {
    const ia = indices[i]! * 5;
    const ib = indices[i + 1]! * 5;
    const ic = indices[i + 2]! * 5;
    Cartesian3.fromElements(vertices[ia]!, vertices[ia + 1]!, vertices[ia + 2]!, a);
    Cartesian3.fromElements(vertices[ib]!, vertices[ib + 1]!, vertices[ib + 2]!, b);
    Cartesian3.fromElements(vertices[ic]!, vertices[ic + 1]!, vertices[ic + 2]!, c);
    const t = IntersectionTests.rayTriangleParametric(localRay, a, b, c, cullBackFaces);
    if (t !== undefined && t >= 0 && t < closest) {
      closest = t;
    }
  }
  return closest === Number.POSITIVE_INFINITY ? undefined : closest;
}
