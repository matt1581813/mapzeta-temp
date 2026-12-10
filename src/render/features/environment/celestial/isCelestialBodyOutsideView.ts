// Original conservative celestial clipping, Apache-2.0; numeric expressions retained.
import type { SolarViewValues } from './SolarViewState.js';
import type { LunarViewValues } from './LunarViewState.js';
const FLOAT32_EPSILON = 2 ** -23;

/** Proves a sphere is wholly outside one inward ray-cone plane.
 * @param {number} nx Plane normal X.
 * @param {number} ny Plane normal Y.
 * @param {number} nz Plane normal Z.
 * @param {number} x Sphere center X.
 * @param {number} y Sphere center Y.
 * @param {number} z Sphere center Z.
 * @param {number} radius Conservative sphere radius in the same coordinates.
 * @returns {boolean} Strict separation; contact and uncertain arithmetic remain visible.
 * @private
 */
function _outsidePlane(
  nx: number,
  ny: number,
  nz: number,
  x: number,
  y: number,
  z: number,
  radius: number
): boolean {
  return nx * x + ny * y + nz * z < -radius * Math.hypot(nx, ny, nz);
}

/** Tests the four planes of the shader's F + ndc.x*R + ndc.y*U ray cone.
 * Values are rounded exactly as the uniform packer writes them. The near-plane
 * distance bounds the minimum unnormalized ray length. Expanding the sphere by
 * a float32 arithmetic envelope keeps grazing rays and ill-conditioned views
 * on the original draw path; this is geometry tolerance, not parameter validation.
 * No camera, collection, vector or descriptor is constructed here.
 * @param {number} x Sphere center X.
 * @param {number} y Sphere center Y.
 * @param {number} z Sphere center Z.
 * @param {number} radius Sphere radius.
 * @param {number[]} right Captured shader rayRight/moonRight vec4.
 * @param {number[]} up Captured shader rayUp/moonUp vec4.
 * @param {number[]} forward Captured shader rayForward/moonForward vec4.
 * @returns {boolean} Entire sphere outside the view; false never proves a pixel is visible.
 * @private
 */
function _outsideRayCone(
  x: number,
  y: number,
  z: number,
  radius: number,
  right: readonly number[],
  up: readonly number[],
  forward: readonly number[]
): boolean {
  const rx = Math.fround(right[0]!);
  const ry = Math.fround(right[1]!);
  const rz = Math.fround(right[2]!);
  const ux = Math.fround(up[0]!);
  const uy = Math.fround(up[1]!);
  const uz = Math.fround(up[2]!);
  const fx = Math.fround(forward[0]!);
  const fy = Math.fround(forward[1]!);
  const fz = Math.fround(forward[2]!);
  const nx = ry * uz - rz * uy;
  const ny = rz * ux - rx * uz;
  const nz = rx * uy - ry * ux;
  const minimumRayLength = Math.abs(fx * nx + fy * ny + fz * nz) / Math.hypot(nx, ny, nz);
  const magnitude = Math.hypot(rx, ry, rz) + Math.hypot(ux, uy, uz) + Math.hypot(fx, fy, fz);
  // Covers shader ray construction/normalization plus dot/cross operations.
  // When the basis is poorly conditioned the bound grows instead of culling.
  const roundingRadius =
    64 * FLOAT32_EPSILON * (1 + magnitude / minimumRayLength) * (Math.hypot(x, y, z) + radius);
  const expanded = radius + roundingRadius;
  return (
    _outsidePlane(
      (fy - ry) * uz - (fz - rz) * uy,
      (fz - rz) * ux - (fx - rx) * uz,
      (fx - rx) * uy - (fy - ry) * ux,
      x,
      y,
      z,
      expanded
    ) ||
    _outsidePlane(
      uy * (fz + rz) - uz * (fy + ry),
      uz * (fx + rx) - ux * (fz + rz),
      ux * (fy + ry) - uy * (fx + rx),
      x,
      y,
      z,
      expanded
    ) ||
    _outsidePlane(
      ry * (fz - uz) - rz * (fy - uy),
      rz * (fx - ux) - rx * (fz - uz),
      rx * (fy - uy) - ry * (fx - ux),
      x,
      y,
      z,
      expanded
    ) ||
    _outsidePlane(
      (fy + uy) * rz - (fz + uz) * ry,
      (fz + uz) * rx - (fx + ux) * rz,
      (fx + ux) * ry - (fy + uy) * rx,
      x,
      y,
      z,
      expanded
    )
  );
}

/** Proves no shader ray can intersect the complete solar disk, including its rim.
 * The float32 direction need not be exactly unit length. Convert the shader's
 * dot threshold into a conservative angular-cap sphere instead of testing only
 * the disk center. Ground illumination and atmosphere glow are not considered.
 * @param {{values:{directionCosRadius:number[],rayRight:number[],rayUp:number[],rayForward:number[]}}} snapshot Original captured solar uniform values.
 * @returns {boolean} Safe to replace this body's color draw with transparent-black content.
 * @throws {never} Inputs belong to the admitted solar view contract.
 */
export function isSolarDiskOutsideView(snapshot: {
  readonly values: Pick<SolarViewValues, 'directionCosRadius' | 'rayRight' | 'rayUp' | 'rayForward'>;
}): boolean {
  const values = snapshot.values;
  const disk = values.directionCosRadius;
  const x = Math.fround(disk[0]!);
  const y = Math.fround(disk[1]!);
  const z = Math.fround(disk[2]!);
  const length = Math.hypot(x, y, z);
  const cosine = Math.max(0, Math.fround(disk[3]!) - 8 * FLOAT32_EPSILON * length);
  const radius = Math.sqrt(Math.max(0, length * length - cosine * cosine));
  return _outsideRayCone(x, y, z, radius, values.rayRight, values.rayUp, values.rayForward);
}

/** Proves the original lunar ellipsoid misses every view ray.
 * In the shader's scaled lunar coordinates it is a unit sphere; using that same
 * basis preserves arbitrary public lunar radii/orientation and the opaque dark side.
 * @param {{moonOrigin:number[],moonRight:number[],moonUp:number[],moonForward:number[]}} values Original lunar uniform values.
 * @returns {boolean} Safe to replace the complete lunar color draw with zero content.
 * @throws {never} Inputs belong to the admitted lunar view contract.
 */
export function isLunarDiskOutsideView(
  values: Pick<LunarViewValues, 'moonOrigin' | 'moonRight' | 'moonUp' | 'moonForward'>
): boolean {
  const origin = values.moonOrigin;
  return _outsideRayCone(
    -Math.fround(origin[0]!),
    -Math.fround(origin[1]!),
    -Math.fround(origin[2]!),
    1,
    values.moonRight,
    values.moonUp,
    values.moonForward
  );
}
