import type { Cartesian3 } from '@cesium/core';

/** Project a packed world-space sphere using UE's GetProjectedEdgeScales into the reader's min/max pair. */
export function projectNativeEdgeScales(
  bounds: Float64Array,
  offset: number,
  position: Readonly<Cartesian3>,
  direction: Readonly<Cartesian3>,
  near: number,
  orthographic: boolean,
  output: Float64Array
): void {
  if (orthographic) {
    output[0] = 1;
    output[1] = 1;
    return;
  }
  const x = bounds[offset]! - position.x;
  const y = bounds[offset + 1]! - position.y;
  const z = bounds[offset + 2]! - position.z;
  const radius = bounds[offset + 3]!;
  const forward = x * direction.x + y * direction.y + z * direction.z;
  // Same final visibility condition as UE; exit before unused behind-near tangent square roots.
  if (forward + radius <= near) {
    output[0] = 0;
    output[1] = 0;
    return;
  }
  const distanceSquared = x * x + y * y + z * z;
  const sideSquared = distanceSquared - forward * forward;
  const side = Math.sqrt(Math.max(0, sideSquared));
  const tangentSquared = distanceSquared - radius * radius;
  const tangent = Math.sqrt(Math.max(0, tangentSquared));
  const h = near - forward;
  let bottom = (radius * side + tangent * forward) / distanceSquared;
  let top = (-radius * side + tangent * forward) / distanceSquared;
  if (tangentSquared < 0 || bottom * tangent < near) {
    const bx = Math.max(side - Math.sqrt(radius * radius - h * h), 0);
    bottom = near / Math.sqrt(bx * bx + near * near);
  }
  if (tangentSquared < 0 || top * tangent < near) {
    const tx = side + Math.sqrt(radius * radius - h * h);
    top = near / Math.sqrt(tx * tx + near * near);
  }
  output[0] = Math.max(forward - radius, near) * top;
  output[1] =
    Math.max(forward + radius, near) * (radius * radius - sideSquared >= Math.max(h, 0) ** 2 ? 1 : bottom);
}
