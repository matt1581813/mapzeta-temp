export const SLICER_EPS = 1e-6;
export const SLICER_PLANE_EPS = 1e-5;
export const SLICER_AREA_EPS = 1e-9;
export const MAX_VORONOI_TRIANGLES = 1200;
export const MAX_BSP_TRIANGLES = 14000;
export const MAX_OUTPUT_TRIANGLES_PER_FRACTURE = 42000;
export const MIN_GLASS_THICKNESS = 0.024;

export interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface ClipTriangle {
  readonly ax: number;
  readonly ay: number;
  readonly az: number;
  readonly bx: number;
  readonly by: number;
  readonly bz: number;
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly surfaceKind: 0 | 1;
}

export interface CutPlane {
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly d: number;
}

export interface CutSegment {
  readonly x0: number;
  readonly y0: number;
  readonly z0: number;
  readonly x1: number;
  readonly y1: number;
  readonly z1: number;
}

export interface PieceBuilder {
  readonly tris: ClipTriangle[];
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
  readonly surfaceArea: number;
  readonly volumeEst: number;
  unsplittable?: boolean | undefined;
}

/** Deterministic fast PRNG (Mulberry32) so tests and reproducible seeds yield identical fractures. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function normalize3(x: number, y: number, z: number): Vec3 {
  const len = Math.hypot(x, y, z);
  if (len <= 1e-12) {
    return { x: 0, y: 0, z: 1 };
  }
  const inv = 1 / len;
  return { x: x * inv, y: y * inv, z: z * inv };
}

export function cross3(ax: number, ay: number, az: number, bx: number, by: number, bz: number): Vec3 {
  return {
    x: ay * bz - az * by,
    y: az * bx - ax * bz,
    z: ax * by - ay * bx,
  };
}

export function makeBasis(n: Vec3): { readonly u: Vec3; readonly v: Vec3; readonly n: Vec3 } {
  const unitN = normalize3(n.x, n.y, n.z);
  const ref = Math.abs(unitN.z) < 0.9 ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 };
  const uRaw = cross3(ref.x, ref.y, ref.z, unitN.x, unitN.y, unitN.z);
  const u = normalize3(uRaw.x, uRaw.y, uRaw.z);
  const vRaw = cross3(unitN.x, unitN.y, unitN.z, u.x, u.y, u.z);
  const v = normalize3(vRaw.x, vRaw.y, vRaw.z);
  return { u, v, n: unitN };
}

export function makeClipTriangle(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
  surfaceKind: 0 | 1,
  overrideNormal?: Vec3
): ClipTriangle | undefined {
  const e1x = bx - ax;
  const e1y = by - ay;
  const e1z = bz - az;
  const e2x = cx - ax;
  const e2y = cy - ay;
  const e2z = cz - az;
  const cr = cross3(e1x, e1y, e1z, e2x, e2y, e2z);
  const len2 = cr.x * cr.x + cr.y * cr.y + cr.z * cr.z;
  if (len2 <= SLICER_AREA_EPS * SLICER_AREA_EPS) {
    return undefined;
  }
  const normal = overrideNormal ?? normalize3(cr.x, cr.y, cr.z);
  return {
    ax,
    ay,
    az,
    bx,
    by,
    bz,
    cx,
    cy,
    cz,
    nx: normal.x,
    ny: normal.y,
    nz: normal.z,
    surfaceKind,
  };
}

/** Float64 double-sided Möller–Trumbore ray intersection against local mesh triangles. */
export function intersectRayMesh(
  positions: Float32Array,
  indices: Uint32Array,
  rayOrigin: readonly [number, number, number],
  rayDir: readonly [number, number, number]
):
  | {
      readonly point: readonly [number, number, number];
      readonly normal: readonly [number, number, number];
      readonly distance: number;
      readonly triangleIndex: number;
    }
  | undefined {
  const dir = normalize3(rayDir[0], rayDir[1], rayDir[2]);
  const ox = rayOrigin[0];
  const oy = rayOrigin[1];
  const oz = rayOrigin[2];
  let bestT = Infinity;
  let bestTri = -1;
  let bestNx = 0;
  let bestNy = 0;
  let bestNz = 1;
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const ia = indices[i]! * 3;
    const ib = indices[i + 1]! * 3;
    const ic = indices[i + 2]! * 3;
    const ax = positions[ia]!;
    const ay = positions[ia + 1]!;
    const az = positions[ia + 2]!;
    const e1x = positions[ib]! - ax;
    const e1y = positions[ib + 1]! - ay;
    const e1z = positions[ib + 2]! - az;
    const e2x = positions[ic]! - ax;
    const e2y = positions[ic + 1]! - ay;
    const e2z = positions[ic + 2]! - az;
    const px = dir.y * e2z - dir.z * e2y;
    const py = dir.z * e2x - dir.x * e2z;
    const pz = dir.x * e2y - dir.y * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (Math.abs(det) < 1e-11) {
      continue;
    }
    const invDet = 1 / det;
    const tx = ox - ax;
    const ty = oy - ay;
    const tz = oz - az;
    const u = (tx * px + ty * py + tz * pz) * invDet;
    if (u < -1e-5 || u > 1 + 1e-5) {
      continue;
    }
    const qx = ty * e1z - tz * e1y;
    const qy = tz * e1x - tx * e1z;
    const qz = tx * e1y - ty * e1x;
    const v = (dir.x * qx + dir.y * qy + dir.z * qz) * invDet;
    if (v < -1e-5 || u + v > 1 + 1e-5) {
      continue;
    }
    const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
    if (t > 1e-5 && t < bestT) {
      bestT = t;
      bestTri = i / 3;
      const cr = cross3(e1x, e1y, e1z, e2x, e2y, e2z);
      const n = normalize3(cr.x, cr.y, cr.z);
      const dotD = n.x * dir.x + n.y * dir.y + n.z * dir.z;
      const sign = dotD > 0 ? -1 : 1;
      bestNx = n.x * sign;
      bestNy = n.y * sign;
      bestNz = n.z * sign;
    }
  }
  if (bestTri < 0 || !Number.isFinite(bestT)) {
    return undefined;
  }
  return {
    point: [ox + dir.x * bestT, oy + dir.y * bestT, oz + dir.z * bestT],
    normal: [bestNx, bestNy, bestNz],
    distance: bestT,
    triangleIndex: bestTri,
  };
}
