import {
  FRACTURE_MAX_PIECES,
  FRACTURE_MIN_PIECES,
  type FracturePackagePayload,
  type NormalizedFeatureFractureOptions,
  type ResolvedFracturePattern,
} from '../../../shared/protocol/FeatureFractureProtocol.js';
import {
  getDestructionMaterialPreset,
  resolveDestructionMaterial,
} from '../../../shared/destruction/DestructionMaterialPresets.js';

/**
 * Resolve the effective target shard count for a mesh from either scale-adaptive percentage
 * `fractureDensity` ([0.05, 1.0]) or legacy absolute `pieceCount`, honoring material preset limits
 * (e.g. ductile metal tears into fewer large segments instead of pulverizing into gravel).
 */
export function resolveTargetPieceCount(
  options: Pick<NormalizedFeatureFractureOptions, 'pattern' | 'pieceCount' | 'fractureDensity' | 'resolvedMaterial'> & {
    readonly material?: NormalizedFeatureFractureOptions['material'] | undefined;
  },
  maxDim: number,
  translucent: boolean
): number {
  const inlineMat = options.resolvedMaterial;
  let maxPiecesCap: number;
  let pieceCountMultiplier: number;
  let isThinPlate: boolean;
  if (inlineMat !== undefined) {
    maxPiecesCap = inlineMat.maxPiecesCap;
    pieceCountMultiplier = inlineMat.pieceCountMultiplier;
    isThinPlate = inlineMat.fractureType === 'radial' || inlineMat.fractureType === 'sheet';
  } else {
    const mat = resolveDestructionMaterial(options.material, translucent);
    const preset = getDestructionMaterialPreset(mat);
    maxPiecesCap = preset.maxPiecesCap;
    pieceCountMultiplier = preset.pieceCountMultiplier;
    isThinPlate = translucent;
  }
  const maxCap = Math.min(FRACTURE_MAX_PIECES, maxPiecesCap);
  if (options.fractureDensity !== undefined) {
    const clampedDim = Math.max(0.2, maxDim);
    const sizeFactor =
      clampedDim <= 1.2
        ? 0.55
        : clampedDim <= 4.0
          ? 0.55 + ((clampedDim - 1.2) / 2.8) * 0.45
          : Math.min(2.6, 1.0 + 0.52 * Math.log2(clampedDim / 4.0));
    const baseCap = isThinPlate ? 52 : 44;
    const capForSize = Math.min(
      maxCap,
      Math.max(4, Math.round(baseCap * sizeFactor * pieceCountMultiplier))
    );
    const minForSize = Math.min(capForSize, Math.max(FRACTURE_MIN_PIECES + 1, Math.round(capForSize * 0.16)));
    const t = Math.max(0, Math.min(1, (options.fractureDensity - 0.05) / 0.95));
    return Math.min(
      maxCap,
      Math.max(FRACTURE_MIN_PIECES, Math.round(minForSize + (capForSize - minForSize) * t))
    );
  }
  const sizePieceMul =
    options.pattern === 'auto' && maxDim > 5.0 ? Math.min(2.25, 1 + 0.45 * Math.log2(maxDim / 4.0)) : 1.0;
  const matScaled =
    inlineMat !== undefined || (options.material !== undefined && options.material !== 'auto')
      ? Math.round(options.pieceCount * pieceCountMultiplier)
      : options.pieceCount;
  return Math.min(
    maxCap,
    Math.max(FRACTURE_MIN_PIECES, Math.max(matScaled, Math.round(matScaled * sizePieceMul)))
  );
}

const EPS = 1e-6;
const PLANE_EPS = 1e-5;
const AREA_EPS = 1e-9;
const MAX_VORONOI_TRIANGLES = 1200;
const MAX_BSP_TRIANGLES = 14000;
const MAX_OUTPUT_TRIANGLES_PER_FRACTURE = 42000;
const MIN_GLASS_THICKNESS = 0.024;

interface Vec3 {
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

interface PieceBuilder {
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
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normalize3(x: number, y: number, z: number): Vec3 {
  const len = Math.hypot(x, y, z);
  if (len <= 1e-12) {
    return { x: 0, y: 0, z: 1 };
  }
  const inv = 1 / len;
  return { x: x * inv, y: y * inv, z: z * inv };
}

function cross3(ax: number, ay: number, az: number, bx: number, by: number, bz: number): Vec3 {
  return {
    x: ay * bz - az * by,
    y: az * bx - ax * bz,
    z: ax * by - ay * bx,
  };
}

function makeBasis(n: Vec3): { readonly u: Vec3; readonly v: Vec3; readonly n: Vec3 } {
  const unitN = normalize3(n.x, n.y, n.z);
  const ref = Math.abs(unitN.z) < 0.9 ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 };
  const uRaw = cross3(ref.x, ref.y, ref.z, unitN.x, unitN.y, unitN.z);
  const u = normalize3(uRaw.x, uRaw.y, uRaw.z);
  const vRaw = cross3(unitN.x, unitN.y, unitN.z, u.x, u.y, u.z);
  const v = normalize3(vRaw.x, vRaw.y, vRaw.z);
  return { u, v, n: unitN };
}

function makeClipTriangle(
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
  if (len2 <= AREA_EPS * AREA_EPS) {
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

/**
 * Thicken an ultra-thin single-sheet mesh (e.g., 2-triangle curtain-wall glass) into a closed slab
 * so subsequent 3D half-space cuts generate genuine solid shards with beveled glass fracture edges.
 */
function thickenThinSheet(tris: readonly ClipTriangle[], normal: Vec3, thickness: number): ClipTriangle[] {
  const half = thickness * 0.5;
  const out: ClipTriangle[] = [];
  const edgeMap = new Map<
    string,
    { ax: number; ay: number; az: number; bx: number; by: number; bz: number; count: number }
  >();
  const qKey = (x: number, y: number, z: number) =>
    `${Math.round(x * 1e4)},${Math.round(y * 1e4)},${Math.round(z * 1e4)}`;
  const addEdge = (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => {
    const ka = qKey(ax, ay, az);
    const kb = qKey(bx, by, bz);
    const rev = `${kb}|${ka}`;
    const existingRev = edgeMap.get(rev);
    if (existingRev !== undefined) {
      existingRev.count++;
      return;
    }
    const fwd = `${ka}|${kb}`;
    const existingFwd = edgeMap.get(fwd);
    if (existingFwd !== undefined) {
      existingFwd.count++;
      return;
    }
    edgeMap.set(fwd, { ax, ay, az, bx, by, bz, count: 1 });
  };

  for (const t of tris) {
    // Orient front face consistently along normal so front/back offsets never invert.
    const dotN = t.nx * normal.x + t.ny * normal.y + t.nz * normal.z;
    const ax = t.ax;
    const ay = t.ay;
    const az = t.az;
    const bx = dotN >= 0 ? t.bx : t.cx;
    const by = dotN >= 0 ? t.by : t.cy;
    const bz = dotN >= 0 ? t.bz : t.cz;
    const cx = dotN >= 0 ? t.cx : t.bx;
    const cy = dotN >= 0 ? t.cy : t.by;
    const cz = dotN >= 0 ? t.cz : t.bz;
    const front = makeClipTriangle(
      ax + normal.x * half,
      ay + normal.y * half,
      az + normal.z * half,
      bx + normal.x * half,
      by + normal.y * half,
      bz + normal.z * half,
      cx + normal.x * half,
      cy + normal.y * half,
      cz + normal.z * half,
      0
    );
    const back = makeClipTriangle(
      ax - normal.x * half,
      ay - normal.y * half,
      az - normal.z * half,
      cx - normal.x * half,
      cy - normal.y * half,
      cz - normal.z * half,
      bx - normal.x * half,
      by - normal.y * half,
      bz - normal.z * half,
      0
    );
    if (front !== undefined) {
      out.push(front);
    }
    if (back !== undefined) {
      out.push(back);
    }
    addEdge(ax, ay, az, bx, by, bz);
    addEdge(bx, by, bz, cx, cy, cz);
    addEdge(cx, cy, cz, ax, ay, az);
  }

  for (const e of edgeMap.values()) {
    if (e.count !== 1) {
      continue;
    }
    const p0x = e.ax + normal.x * half;
    const p0y = e.ay + normal.y * half;
    const p0z = e.az + normal.z * half;
    const p1x = e.bx + normal.x * half;
    const p1y = e.by + normal.y * half;
    const p1z = e.bz + normal.z * half;
    const p2x = e.bx - normal.x * half;
    const p2y = e.by - normal.y * half;
    const p2z = e.bz - normal.z * half;
    const p3x = e.ax - normal.x * half;
    const p3y = e.ay - normal.y * half;
    const p3z = e.az - normal.z * half;
    const t0 = makeClipTriangle(p0x, p0y, p0z, p2x, p2y, p2z, p1x, p1y, p1z, 0);
    const t1 = makeClipTriangle(p0x, p0y, p0z, p3x, p3y, p3z, p2x, p2y, p2z, 0);
    if (t0 !== undefined) {
      out.push(t0);
    }
    if (t1 !== undefined) {
      out.push(t1);
    }
  }
  return out;
}

interface Pt2D {
  readonly u: number;
  readonly v: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

function signedArea2D(loop: readonly Pt2D[]): number {
  let a = 0;
  for (let i = 0; i < loop.length; i++) {
    const p = loop[i]!;
    const q = loop[(i + 1) % loop.length]!;
    a += p.u * q.v - q.u * p.v;
  }
  return a * 0.5;
}

/** Strict point-in-triangle check ignoring vertices coincident with triangle corners (required for hole-bridge seams). */
function pointInTri2D(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number
): boolean {
  const epsSq = 1e-12;
  if (
    (px - ax) * (px - ax) + (py - ay) * (py - ay) <= epsSq ||
    (px - bx) * (px - bx) + (py - by) * (py - by) <= epsSq ||
    (px - cx) * (px - cx) + (py - cy) * (py - cy) <= epsSq
  ) {
    return false;
  }
  const c1 = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
  const c2 = (cx - bx) * (py - by) - (cy - by) * (px - bx);
  const c3 = (ax - cx) * (py - cy) - (ay - cy) * (px - cx);
  return c1 >= -1e-9 && c2 >= -1e-9 && c3 >= -1e-9;
}

/** Standard odd-even ray cast test in 2D (u, v) to classify polygon nesting (outer shells vs holes vs nested islands). */
function pointInPolygon2D(u: number, v: number, poly: readonly Pt2D[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const pi = poly[i]!;
    const pj = poly[j]!;
    const crosses = pi.v > v !== pj.v > v;
    if (crosses) {
      const xIntersect = pj.u + ((v - pj.v) * (pi.u - pj.u)) / (pi.v - pj.v);
      if (u < xIntersect) {
        inside = !inside;
      }
    }
  }
  return inside;
}

/** Clean consecutive duplicate and strictly collinear redundant vertices along a closed 2D ring. */
function cleanRing2D(loopInput: readonly Pt2D[], wantCcw: boolean): Pt2D[] {
  if (loopInput.length < 3) {
    return [];
  }
  const area = signedArea2D(loopInput);
  if (Math.abs(area) <= 1e-9) {
    return [];
  }
  const oriented = (wantCcw ? area < 0 : area > 0) ? [...loopInput].reverse() : [...loopInput];
  const dedup: Pt2D[] = [];
  for (let i = 0; i < oriented.length; i++) {
    const prev = dedup[dedup.length - 1];
    const curr = oriented[i]!;
    if (prev === undefined || Math.hypot(curr.u - prev.u, curr.v - prev.v) > 1e-6) {
      dedup.push(curr);
    }
  }
  if (
    dedup.length > 2 &&
    Math.hypot(dedup[0]!.u - dedup[dedup.length - 1]!.u, dedup[0]!.v - dedup[dedup.length - 1]!.v) <= 1e-6
  ) {
    dedup.pop();
  }
  if (dedup.length < 3) {
    return [];
  }
  // Drop strictly collinear interior points along straight edges to keep ear-clipping well conditioned.
  const out: Pt2D[] = [];
  const n = dedup.length;
  for (let i = 0; i < n; i++) {
    const prev = dedup[(i + n - 1) % n]!;
    const curr = dedup[i]!;
    const next = dedup[(i + 1) % n]!;
    const dx1 = curr.u - prev.u;
    const dy1 = curr.v - prev.v;
    const dx2 = next.u - curr.u;
    const dy2 = next.v - curr.v;
    const cross = dx1 * dy2 - dy1 * dx2;
    const dot = dx1 * dx2 + dy1 * dy2;
    const l1 = Math.hypot(dx1, dy1);
    const l2 = Math.hypot(dx2, dy2);
    if (l1 > 1e-7 && l2 > 1e-7 && Math.abs(cross) <= 1e-9 * l1 * l2 && dot > 0) {
      continue;
    }
    out.push(curr);
  }
  return out.length >= 3 ? out : dedup;
}

/** Test whether target lies inside the interior angular sector at CCW polygon vertex curr. */
function isPointInSector2D(prev: Pt2D, curr: Pt2D, next: Pt2D, target: Pt2D): boolean {
  const turn = (curr.u - prev.u) * (next.v - prev.v) - (curr.v - prev.v) * (next.u - prev.u);
  const c1 = (curr.u - prev.u) * (target.v - prev.v) - (curr.v - prev.v) * (target.u - prev.u);
  const c2 = (next.u - curr.u) * (target.v - curr.v) - (next.v - curr.v) * (target.u - curr.u);
  if (turn >= 0) {
    return c1 >= -1e-9 && c2 >= -1e-9;
  }
  return !(c1 < -1e-9 && c2 < -1e-9);
}

/** Pick the polygon index matching target vertex coordinates whose local interior sector faces M. */
function selectSectorMatchingCopy(outer: readonly Pt2D[], candidateIdx: number, m: Pt2D): number {
  const n = outer.length;
  const ref = outer[candidateIdx]!;
  if (isPointInSector2D(outer[(candidateIdx + n - 1) % n]!, ref, outer[(candidateIdx + 1) % n]!, m)) {
    return candidateIdx;
  }
  for (let i = 0; i < n; i++) {
    if (i === candidateIdx) {
      continue;
    }
    const p = outer[i]!;
    const du = p.u - ref.u;
    const dv = p.v - ref.v;
    if (du * du + dv * dv <= 1e-12) {
      if (isPointInSector2D(outer[(i + n - 1) % n]!, p, outer[(i + 1) % n]!, m)) {
        return i;
      }
    }
  }
  return candidateIdx;
}

/**
 * Find the guaranteed-visible vertex index on a CCW outer polygon to bridge from a CW hole's rightmost vertex M
 * (David Eberly's horizontal +U ray / reflex-vertex visibility test).
 */
function findBridgeVertexIndex(outer: readonly Pt2D[], m: Pt2D): number {
  const n = outer.length;
  let bestT = Infinity;
  let bestEdgeA = -1;
  let bestEdgeB = -1;
  let exactVert = -1;

  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const a = outer[i]!;
    const b = outer[j]!;
    // Check if the horizontal ray y = m.v, x >= m.u hits vertex a directly.
    if (Math.abs(a.v - m.v) <= 1e-8 && a.u >= m.u - 1e-8) {
      const t = Math.max(0, a.u - m.u);
      if (t < bestT) {
        bestT = t;
        exactVert = i;
        bestEdgeA = i;
        bestEdgeB = j;
      }
      continue;
    }
    // Check strict intersection with edge (a, b) where the interior of the CCW polygon lies to the left (+u hits upward edges).
    if ((a.v <= m.v && b.v > m.v) || (b.v <= m.v && a.v > m.v)) {
      const denom = b.v - a.v;
      if (Math.abs(denom) <= 1e-12) {
        continue;
      }
      const frac = (m.v - a.v) / denom;
      const hitU = a.u + frac * (b.u - a.u);
      if (hitU >= m.u - 1e-8) {
        const t = Math.max(0, hitU - m.u);
        if (t < bestT) {
          bestT = t;
          exactVert = -1;
          bestEdgeA = i;
          bestEdgeB = j;
        }
      }
    }
  }

  if (exactVert >= 0) {
    return selectSectorMatchingCopy(outer, exactVert, m);
  }
  if (bestEdgeA < 0) {
    // Geometric fallback: pick closest outer vertex.
    let nearest = 0;
    let nearestD2 = Infinity;
    for (let i = 0; i < n; i++) {
      const du = outer[i]!.u - m.u;
      const dv = outer[i]!.v - m.v;
      const d2 = du * du + dv * dv;
      if (d2 < nearestD2) {
        nearestD2 = d2;
        nearest = i;
      }
    }
    return selectSectorMatchingCopy(outer, nearest, m);
  }

  const hitI: Pt2D = { u: m.u + bestT, v: m.v, x: 0, y: 0, z: 0 };
  const va = outer[bestEdgeA]!;
  const vb = outer[bestEdgeB]!;
  let candidateIdx = va.u >= vb.u ? bestEdgeA : bestEdgeB;
  const p = outer[candidateIdx]!;

  // Check if any reflex vertex of outer lies inside triangle (M, I, P); if so, choose the one minimizing angle with +U.
  const triArea2 = (hitI.u - m.u) * (p.v - m.v) - (hitI.v - m.v) * (p.u - m.u);
  const ta = m;
  const tb = triArea2 >= 0 ? hitI : p;
  const tc = triArea2 >= 0 ? p : hitI;

  let bestTan = Infinity;
  let bestDist2 = Infinity;
  for (let i = 0; i < n; i++) {
    if (i === candidateIdx) {
      continue;
    }
    const r = outer[i]!;
    if (r.u < m.u - 1e-8) {
      continue;
    }
    const prev = outer[(i + n - 1) % n]!;
    const next = outer[(i + 1) % n]!;
    const cross = (r.u - prev.u) * (next.v - prev.v) - (r.v - prev.v) * (next.u - prev.u);
    if (cross >= 1e-9) {
      continue; // convex vertex cannot block visibility inside (M, I, P)
    }
    if (pointInTri2D(r.u, r.v, ta.u, ta.v, tb.u, tb.v, tc.u, tc.v)) {
      const du = Math.max(1e-9, r.u - m.u);
      const dv = Math.abs(r.v - m.v);
      const tan = dv / du;
      const d2 = du * du + dv * dv;
      if (tan < bestTan - 1e-9 || (Math.abs(tan - bestTan) <= 1e-9 && d2 < bestDist2)) {
        bestTan = tan;
        bestDist2 = d2;
        candidateIdx = i;
      }
    }
  }
  return selectSectorMatchingCopy(outer, candidateIdx, m);
}

/** Merge a list of CW hole rings into a single CCW outer polygon via non-crossing bridge edges. */
function mergeHolesIntoOuter2D(
  outerInput: readonly Pt2D[],
  holesInput: readonly (readonly Pt2D[])[]
): Pt2D[] {
  let poly = [...outerInput];
  if (holesInput.length === 0) {
    return poly;
  }
  // Find each hole's rightmost vertex and merge holes from rightmost to leftmost so earlier bridges never occlude later holes.
  const rankedHoles = holesInput.map((hole) => {
    let rmIdx = 0;
    for (let i = 1; i < hole.length; i++) {
      const c = hole[i]!;
      const b = hole[rmIdx]!;
      if (c.u > b.u + 1e-9 || (Math.abs(c.u - b.u) <= 1e-9 && c.v > b.v)) {
        rmIdx = i;
      }
    }
    return { hole, rmIdx, maxU: hole[rmIdx]!.u };
  });
  rankedHoles.sort((a, b) => b.maxU - a.maxU);

  for (const { hole, rmIdx } of rankedHoles) {
    const m = hole[rmIdx]!;
    const bridgeIdx = findBridgeVertexIndex(poly, m);
    const merged: Pt2D[] = [];
    for (let i = 0; i <= bridgeIdx; i++) {
      merged.push(poly[i]!);
    }
    for (let k = 0; k < hole.length; k++) {
      merged.push(hole[(rmIdx + k) % hole.length]!);
    }
    merged.push(m);
    merged.push(poly[bridgeIdx]!);
    for (let i = bridgeIdx + 1; i < poly.length; i++) {
      merged.push(poly[i]!);
    }
    poly = merged;
  }
  return poly;
}

/** Triangulate a simple (possibly bridge-merged) CCW 2D polygon via ear clipping. */
function triangulateLoop2D(loopInput: readonly Pt2D[], planeNormal: Vec3, out: ClipTriangle[]): void {
  if (loopInput.length < 3) {
    return;
  }
  const loop = signedArea2D(loopInput) < 0 ? [...loopInput].reverse() : [...loopInput];
  // Remove only consecutive near-duplicate vertices (preserve non-adjacent bridge vertices).
  const clean: Pt2D[] = [];
  for (let i = 0; i < loop.length; i++) {
    const prev = clean[clean.length - 1];
    const curr = loop[i]!;
    if (prev === undefined || Math.hypot(curr.u - prev.u, curr.v - prev.v) > 1e-6) {
      clean.push(curr);
    }
  }
  if (
    clean.length > 2 &&
    Math.hypot(clean[0]!.u - clean[clean.length - 1]!.u, clean[0]!.v - clean[clean.length - 1]!.v) <= 1e-6
  ) {
    clean.pop();
  }
  if (clean.length < 3) {
    return;
  }
  const idx = clean.map((_, i) => i);
  let guard = clean.length * clean.length + 16;
  while (idx.length > 3 && guard-- > 0) {
    let clipped = false;
    const m = idx.length;
    for (let i = 0; i < m; i++) {
      const a = clean[idx[(i + m - 1) % m]!]!;
      const b = clean[idx[i]!]!;
      const c = clean[idx[(i + 1) % m]!]!;
      const cross = (b.u - a.u) * (c.v - a.v) - (b.v - a.v) * (c.u - a.u);
      if (cross <= 1e-9) {
        continue;
      }
      let containsOther = false;
      for (let j = 0; j < m; j++) {
        if (j === i || j === (i + m - 1) % m || j === (i + 1) % m) {
          continue;
        }
        const p = clean[idx[j]!]!;
        if (pointInTri2D(p.u, p.v, a.u, a.v, b.u, b.v, c.u, c.v)) {
          containsOther = true;
          break;
        }
      }
      if (containsOther) {
        continue;
      }
      const tri = makeClipTriangle(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z, 1, planeNormal);
      if (tri !== undefined) {
        out.push(tri);
      }
      idx.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) {
      // Relax strictly-positive cross threshold once to remove zero-area collinear bridge slivers.
      let pruned = false;
      for (let i = 0; i < m; i++) {
        const a = clean[idx[(i + m - 1) % m]!]!;
        const b = clean[idx[i]!]!;
        const c = clean[idx[(i + 1) % m]!]!;
        const cross = (b.u - a.u) * (c.v - a.v) - (b.v - a.v) * (c.u - a.u);
        if (Math.abs(cross) <= 1e-9) {
          idx.splice(i, 1);
          pruned = true;
          break;
        }
      }
      if (!pruned) {
        break;
      }
    }
  }
  if (idx.length === 3) {
    const a = clean[idx[0]!]!;
    const b = clean[idx[1]!]!;
    const c = clean[idx[2]!]!;
    const tri = makeClipTriangle(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z, 1, planeNormal);
    if (tri !== undefined) {
      out.push(tri);
    }
  } else {
    // Only emit positive-orientation fan triangles on malformed self-intersecting fallback loops.
    for (let i = 1; i + 1 < idx.length; i++) {
      const a = clean[idx[0]!]!;
      const b = clean[idx[i]!]!;
      const c = clean[idx[i + 1]!]!;
      if ((b.u - a.u) * (c.v - a.v) - (b.v - a.v) * (c.u - a.u) <= 1e-9) {
        continue;
      }
      const tri = makeClipTriangle(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z, 1, planeNormal);
      if (tri !== undefined) {
        out.push(tri);
      }
    }
  }
}

/** Monotone-chain 2D convex hull fallback for open/non-manifold BIM shells whose cut segments do not form closed rings. */
function convexHull2D(points: readonly Pt2D[]): Pt2D[] {
  if (points.length < 3) {
    return [];
  }
  const sorted = [...points].sort((a, b) => (a.u !== b.u ? a.u - b.u : a.v - b.v));
  const cross = (o: Pt2D, a: Pt2D, b: Pt2D) => (a.u - o.u) * (b.v - o.v) - (a.v - o.v) * (b.u - o.u);
  const lower: Pt2D[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 1e-9) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: Pt2D[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 1e-9) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

interface CutSegment {
  readonly x0: number;
  readonly y0: number;
  readonly z0: number;
  readonly x1: number;
  readonly y1: number;
  readonly z1: number;
}

/**
 * Stitch directed cut segments on a cut plane into CCW INTERIOR cap triangles oriented along +planeN,
 * respecting multi-ring outer shells, interior holes, and nested islands without filling hollow cavities.
 */
function buildCapTriangles(segs: readonly CutSegment[], planeN: Vec3, scaleRef: number): ClipTriangle[] {
  if (segs.length < 3) {
    return [];
  }
  const caps: ClipTriangle[] = [];
  const basis = makeBasis(planeN);
  const to2D = (x: number, y: number, z: number): Pt2D => ({
    u: x * basis.u.x + y * basis.u.y + z * basis.u.z,
    v: x * basis.v.x + y * basis.v.y + z * basis.v.z,
    x,
    y,
    z,
  });
  // Cap welding tolerance at 0.5 mm even on 60m+ slabs so thin glazing or adjacent BIM faces never weld erroneously.
  const snapEps = Math.min(5e-4, Math.max(1e-5, scaleRef * 2e-5));
  const invSnap = 1 / snapEps;
  const snapKey = (p: Pt2D) => `${Math.round(p.u * invSnap)},${Math.round(p.v * invSnap)}`;

  const nextByKey = new Map<string, { readonly end: Pt2D; readonly endKey: string; used: boolean }[]>();
  const allPts: Pt2D[] = [];
  for (const s of segs) {
    const a = to2D(s.x0, s.y0, s.z0);
    const b = to2D(s.x1, s.y1, s.z1);
    allPts.push(a, b);
    const ka = snapKey(a);
    const kb = snapKey(b);
    if (ka === kb) {
      continue;
    }
    let list = nextByKey.get(ka);
    if (list === undefined) {
      list = [];
      nextByKey.set(ka, list);
    }
    list.push({ end: b, endKey: kb, used: false });
  }

  const rawLoops: { readonly loop: Pt2D[]; readonly absArea: number }[] = [];
  for (const [startKey, edges] of nextByKey) {
    for (const firstEdge of edges) {
      if (firstEdge.used) {
        continue;
      }
      firstEdge.used = true;
      const loop: Pt2D[] = [firstEdge.end];
      let currKey = firstEdge.endKey;
      let guard = segs.length + 4;
      let closed = false;
      while (guard-- > 0) {
        if (currKey === startKey) {
          closed = true;
          break;
        }
        const outgoing = nextByKey.get(currKey);
        if (outgoing === undefined) {
          break;
        }
        const next = outgoing.find((item) => !item.used);
        if (next === undefined) {
          break;
        }
        next.used = true;
        loop.push(next.end);
        currKey = next.endKey;
      }
      if (closed && loop.length >= 3) {
        const area = Math.abs(signedArea2D(loop));
        if (area > 1e-8) {
          rawLoops.push({ loop, absArea: area });
        }
      }
    }
  }

  if (rawLoops.length > 0) {
    // Sort largest area first so every containing parent ring always precedes its nested holes/islands.
    rawLoops.sort((a, b) => b.absArea - a.absArea);
    const nLoops = rawLoops.length;
    const parent = new Int32Array(nLoops).fill(-1);
    const depth = new Int32Array(nLoops);
    for (let i = 0; i < nLoops; i++) {
      const sample = rawLoops[i]!.loop[0]!;
      let bestParent = -1;
      for (let j = i - 1; j >= 0; j--) {
        if (pointInPolygon2D(sample.u, sample.v, rawLoops[j]!.loop)) {
          bestParent = j;
          break; // Because sorted descending by area, the last j < i containing sample is the tightest parent.
        }
      }
      parent[i] = bestParent;
      depth[i] = bestParent >= 0 ? depth[bestParent]! + 1 : 0;
    }

    const holesByOuter = new Map<number, Pt2D[][]>();
    for (let i = 0; i < nLoops; i++) {
      if ((depth[i]! & 1) === 1) {
        const p = parent[i]!;
        if (p >= 0) {
          const cwHole = cleanRing2D(rawLoops[i]!.loop, false);
          if (cwHole.length >= 3) {
            let list = holesByOuter.get(p);
            if (list === undefined) {
              list = [];
              holesByOuter.set(p, list);
            }
            list.push(cwHole);
          }
        }
      }
    }

    for (let i = 0; i < nLoops; i++) {
      if ((depth[i]! & 1) === 0) {
        const ccwOuter = cleanRing2D(rawLoops[i]!.loop, true);
        if (ccwOuter.length < 3) {
          continue;
        }
        const holes = holesByOuter.get(i);
        const merged =
          holes !== undefined && holes.length > 0 ? mergeHolesIntoOuter2D(ccwOuter, holes) : ccwOuter;
        triangulateLoop2D(merged, planeN, caps);
      }
    }
    return caps;
  }

  // Fallback cap for single-sided open BIM shells where cut segments cannot form any closed ring.
  const hull = convexHull2D(allPts);
  if (hull.length >= 3) {
    triangulateLoop2D(hull, planeN, caps);
  }
  return caps;
}

/**
 * Clip a triangle soup against half-space dot(p, plane.n) <= plane.d and cap the cut cross-section
 * with properly oriented INTERIOR (surfaceKind = 1) triangles.
 */
function clipMeshByPlane(tris: readonly ClipTriangle[], plane: CutPlane, scaleRef: number): ClipTriangle[] {
  const eps = Math.max(PLANE_EPS, scaleRef * 1e-5);
  const out: ClipTriangle[] = [];
  const segs: CutSegment[] = [];

  for (let i = 0; i < tris.length; i++) {
    const t = tris[i]!;
    const da = t.ax * plane.nx + t.ay * plane.ny + t.az * plane.nz - plane.d;
    const db = t.bx * plane.nx + t.by * plane.ny + t.bz * plane.nz - plane.d;
    const dc = t.cx * plane.nx + t.cy * plane.ny + t.cz * plane.nz - plane.d;
    const inA = da <= eps;
    const inB = db <= eps;
    const inC = dc <= eps;
    if (inA && inB && inC) {
      out.push(t);
      continue;
    }
    if (!inA && !inB && !inC) {
      continue;
    }

    const verts: readonly [number, number, number, number][] = [
      [t.ax, t.ay, t.az, da],
      [t.bx, t.by, t.bz, db],
      [t.cx, t.cy, t.cz, dc],
    ];
    const poly: [number, number, number][] = [];
    let exitPt: [number, number, number] | undefined;
    let enterPt: [number, number, number] | undefined;

    for (let e = 0; e < 3; e++) {
      const curr = verts[e]!;
      const next = verts[(e + 1) % 3]!;
      const cIn = curr[3] <= eps;
      const nIn = next[3] <= eps;
      if (cIn) {
        poly.push([curr[0], curr[1], curr[2]]);
      }
      if (cIn !== nIn) {
        const denom = curr[3] - next[3];
        const frac = Math.abs(denom) > 1e-12 ? Math.max(0, Math.min(1, curr[3] / denom)) : 0.5;
        const pt: [number, number, number] = [
          curr[0] + (next[0] - curr[0]) * frac,
          curr[1] + (next[1] - curr[1]) * frac,
          curr[2] + (next[2] - curr[2]) * frac,
        ];
        poly.push(pt);
        if (cIn && !nIn) {
          exitPt = pt;
        } else {
          enterPt = pt;
        }
      }
    }

    const triNorm: Vec3 = { x: t.nx, y: t.ny, z: t.nz };
    if (poly.length >= 3) {
      const p0 = poly[0]!;
      const p1 = poly[1]!;
      const p2 = poly[2]!;
      const t0 = makeClipTriangle(
        p0[0],
        p0[1],
        p0[2],
        p1[0],
        p1[1],
        p1[2],
        p2[0],
        p2[1],
        p2[2],
        t.surfaceKind,
        triNorm
      );
      if (t0 !== undefined) {
        out.push(t0);
      }
    }
    if (poly.length === 4) {
      const p0 = poly[0]!;
      const p2 = poly[2]!;
      const p3 = poly[3]!;
      const t1 = makeClipTriangle(
        p0[0],
        p0[1],
        p0[2],
        p2[0],
        p2[1],
        p2[2],
        p3[0],
        p3[1],
        p3[2],
        t.surfaceKind,
        triNorm
      );
      if (t1 !== undefined) {
        out.push(t1);
      }
    }

    if (exitPt !== undefined && enterPt !== undefined) {
      const dx = enterPt[0] - exitPt[0];
      const dy = enterPt[1] - exitPt[1];
      const dz = enterPt[2] - exitPt[2];
      if (dx * dx + dy * dy + dz * dz > 1e-12) {
        // Reversing (enter -> exit) yields CCW orientation when viewed from +plane.n.
        segs.push({
          x0: enterPt[0],
          y0: enterPt[1],
          z0: enterPt[2],
          x1: exitPt[0],
          y1: exitPt[1],
          z1: exitPt[2],
        });
      }
    }
  }

  if (segs.length >= 3 && out.length > 0) {
    const caps = buildCapTriangles(segs, { x: plane.nx, y: plane.ny, z: plane.nz }, scaleRef);
    for (let i = 0; i < caps.length; i++) {
      out.push(caps[i]!);
    }
  }

  return out;
}

/**
 * Single-pass exact planar split producing BOTH negative (dot <= d) and positive (dot >= d)
 * child meshes with opposite-facing watertight, hole-preserving INTERIOR cross-section caps.
 */
export function splitMeshByPlane(
  tris: readonly ClipTriangle[],
  plane: CutPlane,
  scaleRef: number
): { readonly neg: ClipTriangle[]; readonly pos: ClipTriangle[] } {
  const eps = Math.max(PLANE_EPS, scaleRef * 1e-5);
  const neg: ClipTriangle[] = [];
  const pos: ClipTriangle[] = [];
  const segs: CutSegment[] = [];

  for (let i = 0; i < tris.length; i++) {
    const t = tris[i]!;
    const da = t.ax * plane.nx + t.ay * plane.ny + t.az * plane.nz - plane.d;
    const db = t.bx * plane.nx + t.by * plane.ny + t.bz * plane.nz - plane.d;
    const dc = t.cx * plane.nx + t.cy * plane.ny + t.cz * plane.nz - plane.d;
    const negA = da <= eps;
    const negB = db <= eps;
    const negC = dc <= eps;
    if (negA && negB && negC) {
      neg.push(t);
      continue;
    }
    const posA = da >= -eps;
    const posB = db >= -eps;
    const posC = dc >= -eps;
    if (posA && posB && posC) {
      pos.push(t);
      continue;
    }

    const verts: readonly [number, number, number, number][] = [
      [t.ax, t.ay, t.az, da],
      [t.bx, t.by, t.bz, db],
      [t.cx, t.cy, t.cz, dc],
    ];
    const negPoly: [number, number, number][] = [];
    const posPoly: [number, number, number][] = [];
    let exitPt: [number, number, number] | undefined;
    let enterPt: [number, number, number] | undefined;

    for (let e = 0; e < 3; e++) {
      const curr = verts[e]!;
      const next = verts[(e + 1) % 3]!;
      const cNeg = curr[3] <= eps;
      const nNeg = next[3] <= eps;
      if (cNeg) {
        negPoly.push([curr[0], curr[1], curr[2]]);
      } else {
        posPoly.push([curr[0], curr[1], curr[2]]);
      }
      if (cNeg !== nNeg) {
        const denom = curr[3] - next[3];
        const frac = Math.abs(denom) > 1e-12 ? Math.max(0, Math.min(1, curr[3] / denom)) : 0.5;
        const pt: [number, number, number] = [
          curr[0] + (next[0] - curr[0]) * frac,
          curr[1] + (next[1] - curr[1]) * frac,
          curr[2] + (next[2] - curr[2]) * frac,
        ];
        negPoly.push(pt);
        posPoly.push(pt);
        if (cNeg && !nNeg) {
          exitPt = pt;
        } else {
          enterPt = pt;
        }
      }
    }

    const triNorm: Vec3 = { x: t.nx, y: t.ny, z: t.nz };
    const emitPoly = (poly: readonly [number, number, number][], dest: ClipTriangle[]) => {
      if (poly.length >= 3) {
        const p0 = poly[0]!;
        const p1 = poly[1]!;
        const p2 = poly[2]!;
        const t0 = makeClipTriangle(
          p0[0],
          p0[1],
          p0[2],
          p1[0],
          p1[1],
          p1[2],
          p2[0],
          p2[1],
          p2[2],
          t.surfaceKind,
          triNorm
        );
        if (t0 !== undefined) {
          dest.push(t0);
        }
      }
      if (poly.length === 4) {
        const p0 = poly[0]!;
        const p2 = poly[2]!;
        const p3 = poly[3]!;
        const t1 = makeClipTriangle(
          p0[0],
          p0[1],
          p0[2],
          p2[0],
          p2[1],
          p2[2],
          p3[0],
          p3[1],
          p3[2],
          t.surfaceKind,
          triNorm
        );
        if (t1 !== undefined) {
          dest.push(t1);
        }
      }
    };
    emitPoly(negPoly, neg);
    emitPoly(posPoly, pos);

    if (exitPt !== undefined && enterPt !== undefined) {
      const dx = enterPt[0] - exitPt[0];
      const dy = enterPt[1] - exitPt[1];
      const dz = enterPt[2] - exitPt[2];
      if (dx * dx + dy * dy + dz * dz > 1e-12) {
        segs.push({
          x0: enterPt[0],
          y0: enterPt[1],
          z0: enterPt[2],
          x1: exitPt[0],
          y1: exitPt[1],
          z1: exitPt[2],
        });
      }
    }
  }

  if (segs.length >= 3 && neg.length > 0 && pos.length > 0) {
    const planeN: Vec3 = { x: plane.nx, y: plane.ny, z: plane.nz };
    const negCaps = buildCapTriangles(segs, planeN, scaleRef);
    for (let i = 0; i < negCaps.length; i++) {
      const c = negCaps[i]!;
      neg.push(c);
      pos.push({
        ax: c.ax,
        ay: c.ay,
        az: c.az,
        bx: c.cx,
        by: c.cy,
        bz: c.cz,
        cx: c.bx,
        cy: c.by,
        cz: c.bz,
        nx: -c.nx,
        ny: -c.ny,
        nz: -c.nz,
        surfaceKind: 1,
      });
    }
  }

  return { neg, pos };
}

function clipMeshByPlanes(
  sourceTris: readonly ClipTriangle[],
  planes: readonly CutPlane[],
  scaleRef: number
): ClipTriangle[] {
  let current = sourceTris as ClipTriangle[];
  for (let p = 0; p < planes.length && current.length > 0; p++) {
    const plane = planes[p]!;
    // Fast AABB classification avoids rebuilding triangle arrays when the whole piece sits strictly inside/outside.
    let maxDist = -Infinity;
    let minDist = Infinity;
    for (let i = 0; i < current.length; i++) {
      const t = current[i]!;
      const d0 = t.ax * plane.nx + t.ay * plane.ny + t.az * plane.nz - plane.d;
      const d1 = t.bx * plane.nx + t.by * plane.ny + t.bz * plane.nz - plane.d;
      const d2 = t.cx * plane.nx + t.cy * plane.ny + t.cz * plane.nz - plane.d;
      if (d0 > maxDist) {
        maxDist = d0;
      }
      if (d1 > maxDist) {
        maxDist = d1;
      }
      if (d2 > maxDist) {
        maxDist = d2;
      }
      if (d0 < minDist) {
        minDist = d0;
      }
      if (d1 < minDist) {
        minDist = d1;
      }
      if (d2 < minDist) {
        minDist = d2;
      }
    }
    if (maxDist <= PLANE_EPS) {
      continue;
    }
    if (minDist > PLANE_EPS) {
      return [];
    }
    current = clipMeshByPlane(current, plane, scaleRef);
  }
  return current;
}

function finalizePieceBuilder(tris: ClipTriangle[]): PieceBuilder | undefined {
  if (tris.length === 0) {
    return undefined;
  }
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let sumArea = 0;
  let cx = 0;
  let cy = 0;
  let cz = 0;
  for (const t of tris) {
    if (t.ax < minX) {
      minX = t.ax;
    }
    if (t.ay < minY) {
      minY = t.ay;
    }
    if (t.az < minZ) {
      minZ = t.az;
    }
    if (t.ax > maxX) {
      maxX = t.ax;
    }
    if (t.ay > maxY) {
      maxY = t.ay;
    }
    if (t.az > maxZ) {
      maxZ = t.az;
    }
    if (t.bx < minX) {
      minX = t.bx;
    }
    if (t.by < minY) {
      minY = t.by;
    }
    if (t.bz < minZ) {
      minZ = t.bz;
    }
    if (t.bx > maxX) {
      maxX = t.bx;
    }
    if (t.by > maxY) {
      maxY = t.by;
    }
    if (t.bz > maxZ) {
      maxZ = t.bz;
    }
    if (t.cx < minX) {
      minX = t.cx;
    }
    if (t.cy < minY) {
      minY = t.cy;
    }
    if (t.cz < minZ) {
      minZ = t.cz;
    }
    if (t.cx > maxX) {
      maxX = t.cx;
    }
    if (t.cy > maxY) {
      maxY = t.cy;
    }
    if (t.cz > maxZ) {
      maxZ = t.cz;
    }

    const cr = cross3(t.bx - t.ax, t.by - t.ay, t.bz - t.az, t.cx - t.ax, t.cy - t.ay, t.cz - t.az);
    const area = 0.5 * Math.hypot(cr.x, cr.y, cr.z);
    if (area > 1e-10) {
      sumArea += area;
      cx += ((t.ax + t.bx + t.cx) / 3) * area;
      cy += ((t.ay + t.by + t.cy) / 3) * area;
      cz += ((t.az + t.bz + t.cz) / 3) * area;
    }
  }
  if (sumArea <= 1e-9 || !Number.isFinite(minX)) {
    return undefined;
  }
  cx /= sumArea;
  cy /= sumArea;
  cz /= sumArea;
  const volEst = Math.max(1e-4, (maxX - minX) * (maxY - minY) * (maxZ - minZ) * 0.55);
  return { tris, cx, cy, cz, minX, minY, minZ, maxX, maxY, maxZ, surfaceArea: sumArea, volumeEst: volEst };
}

/** Area-weighted surface sampler ensuring 100% of Voronoi/cluster seeds land on real mesh geometry. */
function createSurfaceSampler(
  sourceTris: readonly ClipTriangle[],
  inset: number,
  rng: () => number
): () => Vec3 {
  const cdf = new Float64Array(sourceTris.length);
  let totalArea = 0;
  for (let i = 0; i < sourceTris.length; i++) {
    const t = sourceTris[i]!;
    const cr = cross3(t.bx - t.ax, t.by - t.ay, t.bz - t.az, t.cx - t.ax, t.cy - t.ay, t.cz - t.az);
    const area = 0.5 * Math.hypot(cr.x, cr.y, cr.z);
    totalArea += Math.max(area, 1e-10);
    cdf[i] = totalArea;
  }
  return () => {
    const target = rng() * totalArea;
    let lo = 0;
    let hi = sourceTris.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (cdf[mid]! < target) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    const t = sourceTris[lo]!;
    let u = rng();
    let v = rng();
    if (u + v > 1) {
      u = 1 - u;
      v = 1 - v;
    }
    const w = 1 - u - v;
    return {
      x: t.ax * w + t.bx * u + t.cx * v - t.nx * inset,
      y: t.ay * w + t.by * u + t.cy * v - t.ny * inset,
      z: t.az * w + t.bz * u + t.cz * v - t.nz * inset,
    };
  };
}

/** Pick an irregular jagged cleavage plane across a piece's dominant span (never slicing thin slabs in half along thickness). */
function pickSplitPlaneForPiece(
  piece: PieceBuilder,
  impact: Vec3,
  rng: () => number,
  forceAxisOnly: boolean,
  plateNormal?: Vec3
): CutPlane {
  const sx = Math.max(1e-4, piece.maxX - piece.minX);
  const sy = Math.max(1e-4, piece.maxY - piece.minY);
  const sz = Math.max(1e-4, piece.maxZ - piece.minZ);
  const axes: { readonly vec: Vec3; readonly len: number }[] = [
    { vec: { x: 1, y: 0, z: 0 }, len: sx },
    { vec: { x: 0, y: 1, z: 0 }, len: sy },
    { vec: { x: 0, y: 0, z: 1 }, len: sz },
  ].sort((a, b) => b.len - a.len);

  const a0 = axes[0]!;
  const a1 = axes[1]!;
  const a2 = axes[2]!;
  let nx: number;
  let ny: number;
  let nz: number;

  if (forceAxisOnly) {
    nx = a0.vec.x;
    ny = a0.vec.y;
    nz = a0.vec.z;
  } else {
    const swapAxes = a1.len > a0.len * 0.62 && rng() < 0.35;
    const primary = swapAxes ? a1.vec : a0.vec;
    const secondary = swapAxes ? a0.vec : a1.vec;
    const tertiary = a2.vec;
    const isThin = a2.len < a0.len * 0.24;
    const tilt1 = (rng() - 0.5) * 1.05; // up to ~±28° jagged shear
    const tilt2 = isThin ? (rng() - 0.5) * 0.22 : (rng() - 0.5) * 0.72;
    nx = primary.x + secondary.x * tilt1 + tertiary.x * tilt2;
    ny = primary.y + secondary.y * tilt1 + tertiary.y * tilt2;
    nz = primary.z + secondary.z * tilt1 + tertiary.z * tilt2;
    // Keep plate cuts largely perpendicular to plate surface so glass/slabs shatter cleanly through thickness.
    if (plateNormal !== undefined) {
      const dotP = nx * plateNormal.x + ny * plateNormal.y + nz * plateNormal.z;
      nx -= plateNormal.x * dotP * 0.85;
      ny -= plateNormal.y * dotP * 0.85;
      nz -= plateNormal.z * dotP * 0.85;
    }
  }
  const n = normalize3(nx, ny, nz);

  // Pull cut point gently toward impact when the piece contains or borders the impact zone.
  let px = piece.cx;
  let py = piece.cy;
  let pz = piece.cz;
  if (!forceAxisOnly) {
    const margin = Math.max(a0.len * 0.15, 0.1);
    const nearImpact =
      impact.x >= piece.minX - margin &&
      impact.x <= piece.maxX + margin &&
      impact.y >= piece.minY - margin &&
      impact.y <= piece.maxY + margin &&
      impact.z >= piece.minZ - margin &&
      impact.z <= piece.maxZ + margin;
    if (nearImpact) {
      const pull = 0.28 + rng() * 0.18;
      px = px + (impact.x - px) * pull;
      py = py + (impact.y - py) * pull;
      pz = pz + (impact.z - pz) * pull;
    }
    const projSpan = Math.abs(n.x) * sx + Math.abs(n.y) * sy + Math.abs(n.z) * sz;
    const jitter = (rng() - 0.5) * projSpan * 0.26;
    px += n.x * jitter;
    py += n.y * jitter;
    pz += n.z * jitter;
  }

  return { nx: n.x, ny: n.y, nz: n.z, d: px * n.x + py * n.y + pz * n.z };
}

/**
 * Fast O(T * log K) recursive oblique planar BSP shatter & oversized-chunk refiner.
 * Splits the largest / closest-to-impact chunks first with watertight INTERIOR caps so
 * large architectural slabs, walls, and columns never leave giant unshattered chunks behind.
 */
function splitPiecesByBsp(
  initialPieces: PieceBuilder[],
  impact: Vec3,
  scaleRef: number,
  targetPieces: number,
  maxAllowedPieces: number,
  rng: () => number,
  plateNormal?: Vec3
): PieceBuilder[] {
  const pieces: PieceBuilder[] = [...initialPieces];
  let totalTris = 0;
  let totalArea = 0;
  for (const p of pieces) {
    totalTris += p.tris.length;
    totalArea += p.surfaceArea;
  }
  if (pieces.length === 0 || totalArea <= 1e-9) {
    return pieces;
  }

  const hardCap = Math.min(FRACTURE_MAX_PIECES, Math.max(targetPieces, maxAllowedPieces));
  const impactRadiusRef = Math.max(scaleRef * 0.32, 0.25);
  let maxIterations = Math.max(16, hardCap * 4);

  while (pieces.length < hardCap && totalTris < MAX_OUTPUT_TRIANGLES_PER_FRACTURE && maxIterations-- > 0) {
    const avgArea = totalArea / pieces.length;
    const reachedTarget = pieces.length >= targetPieces;

    // Pick highest-priority chunk: giant chunks always surface, and chunks near impact shatter finest.
    let bestIdx = -1;
    let bestScore = -1;
    let largestArea = 0;
    for (let i = 0; i < pieces.length; i++) {
      const p = pieces[i]!;
      if (p.unsplittable === true || p.tris.length === 0) {
        continue;
      }
      if (p.surfaceArea > largestArea) {
        largestArea = p.surfaceArea;
      }
      const dist = Math.hypot(p.cx - impact.x, p.cy - impact.y, p.cz - impact.z);
      const proximity = 1 / (1 + dist / impactRadiusRef);
      const span = Math.max(p.maxX - p.minX, p.maxY - p.minY, p.maxZ - p.minZ);
      // Once target count is reached, only keep chasing genuine oversized outlier chunks.
      if (reachedTarget && p.surfaceArea < avgArea * 2.1 && span < scaleRef * 0.34) {
        continue;
      }
      const score = p.surfaceArea * (0.65 + 1.35 * proximity) * (1 + span / Math.max(scaleRef, 0.1));
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }

    if (bestIdx < 0) {
      break;
    }
    const target = pieces[bestIdx]!;
    const pieceScale = Math.max(
      1e-3,
      Math.hypot(target.maxX - target.minX, target.maxY - target.minY, target.maxZ - target.minZ)
    );
    let plane = pickSplitPlaneForPiece(target, impact, rng, false, plateNormal);
    let split = splitMeshByPlane(target.tris, plane, pieceScale);
    let left = finalizePieceBuilder(split.neg);
    let right = finalizePieceBuilder(split.pos);

    if (left === undefined || right === undefined) {
      // Retry cleanly through centroid along the longest axis without jitter.
      plane = pickSplitPlaneForPiece(target, impact, rng, true, plateNormal);
      split = splitMeshByPlane(target.tris, plane, pieceScale);
      left = finalizePieceBuilder(split.neg);
      right = finalizePieceBuilder(split.pos);
    }

    if (left === undefined || right === undefined) {
      target.unsplittable = true;
      continue;
    }

    totalTris += left.tris.length + right.tris.length - target.tris.length;
    totalArea += left.surfaceArea + right.surfaceArea - target.surfaceArea;
    pieces[bestIdx] = left;
    pieces.push(right);
  }

  return pieces;
}

/** Generate multi-ring staggered spider-web convex glass shards with fine impact crumbs and outlier splitting. */
function buildRadialGlassPieces(
  sourceTris: readonly ClipTriangle[],
  plateNormal: Vec3,
  impact: Vec3,
  minBound: Vec3,
  maxBound: Vec3,
  targetPieces: number,
  rng: () => number
): PieceBuilder[] {
  const basis = makeBasis(plateNormal);
  const scaleRef = Math.hypot(maxBound.x - minBound.x, maxBound.y - minBound.y, maxBound.z - minBound.z);

  // Compute plate extent along U, V and thickness along N.
  let nMin = Infinity;
  let nMax = -Infinity;
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (const t of sourceTris) {
    const pts: readonly [number, number, number][] = [
      [t.ax, t.ay, t.az],
      [t.bx, t.by, t.bz],
      [t.cx, t.cy, t.cz],
    ];
    for (const [x, y, z] of pts) {
      const u = x * basis.u.x + y * basis.u.y + z * basis.u.z;
      const v = x * basis.v.x + y * basis.v.y + z * basis.v.z;
      const n = x * basis.n.x + y * basis.n.y + z * basis.n.z;
      if (u < uMin) {
        uMin = u;
      }
      if (u > uMax) {
        uMax = u;
      }
      if (v < vMin) {
        vMin = v;
      }
      if (v > vMax) {
        vMax = v;
      }
      if (n < nMin) {
        nMin = n;
      }
      if (n > nMax) {
        nMax = n;
      }
    }
  }
  const thickness = nMax - nMin;
  const workingTris =
    thickness < MIN_GLASS_THICKNESS * 0.65 && sourceTris.length <= 2000
      ? thickenThinSheet(sourceTris, basis.n, Math.max(MIN_GLASS_THICKNESS, scaleRef * 0.006))
      : sourceTris;

  const u0 = Math.max(
    uMin + (uMax - uMin) * 0.08,
    Math.min(uMax - (uMax - uMin) * 0.08, impact.x * basis.u.x + impact.y * basis.u.y + impact.z * basis.u.z)
  );
  const v0 = Math.max(
    vMin + (vMax - vMin) * 0.08,
    Math.min(vMax - (vMax - vMin) * 0.08, impact.x * basis.v.x + impact.y * basis.v.y + impact.z * basis.v.z)
  );
  const maxR = Math.max(
    Math.hypot(uMin - u0, vMin - v0),
    Math.hypot(uMax - u0, vMin - v0),
    Math.hypot(uMin - u0, vMax - v0),
    Math.hypot(uMax - u0, vMax - v0),
    0.05
  );

  // Use tighter multi-ring spider-web stratification for shattered tempered/curtain glass feel.
  const ringsCount =
    targetPieces <= 8 ? 1 : targetPieces <= 18 ? 2 : targetPieces <= 36 ? 3 : targetPieces <= 64 ? 4 : 5;
  const spokesCount = Math.max(5, Math.min(20, Math.round(targetPieces / ringsCount)));
  const baseAngle = rng() * Math.PI * 2;
  const step = (Math.PI * 2) / spokesCount;

  const ringRadii: number[] = [];
  for (let r = 0; r < ringsCount; r++) {
    if (r === ringsCount - 1) {
      ringRadii.push(maxR * 1.5);
    } else {
      // Exponential inner clustering creates dense fine glass crumbs right around the hit point.
      const frac = Math.pow((r + 1) / ringsCount, 1.55);
      ringRadii.push(maxR * frac * (0.86 + rng() * 0.26));
    }
  }

  // Helper converting a 2D line half-plane (p -> q keeping left side) in (U, V) into a 3D vertical CutPlane.
  const makePlane2D = (pu: number, pv: number, qu: number, qv: number): CutPlane | undefined => {
    const du = qu - pu;
    const dv = qv - pv;
    const len = Math.hypot(du, dv);
    if (len <= 1e-9) {
      return undefined;
    }
    const nu = dv / len;
    const nv = -du / len;
    const nx = basis.u.x * nu + basis.v.x * nv;
    const ny = basis.u.y * nu + basis.v.y * nv;
    const nz = basis.u.z * nu + basis.v.z * nv;
    const nNorm = normalize3(nx, ny, nz);
    const px = basis.u.x * pu + basis.v.x * pv;
    const py = basis.u.y * pu + basis.v.y * pv;
    const pz = basis.u.z * pu + basis.v.z * pv;
    return {
      nx: nNorm.x,
      ny: nNorm.y,
      nz: nNorm.z,
      d: px * nNorm.x + py * nNorm.y + pz * nNorm.z,
    };
  };

  const pieces: PieceBuilder[] = [];
  for (let r = 0; r < ringsCount; r++) {
    // Stagger radial crack angles between consecutive rings to eliminate uniform "pizza slice" seams.
    const ringShift = baseAngle + r * step * 0.43;
    const angles: number[] = [];
    for (let s = 0; s < spokesCount; s++) {
      angles.push(ringShift + s * step + (rng() - 0.5) * step * 0.42);
    }
    const rIn = r === 0 ? 0 : ringRadii[r - 1]!;
    const rOut = ringRadii[r]!;
    for (let s = 0; s < spokesCount; s++) {
      const a0 = angles[s]!;
      const a1 = s + 1 < spokesCount ? angles[s + 1]! : angles[0]! + Math.PI * 2;
      const c0 = Math.cos(a0);
      const s0 = Math.sin(a0);
      const c1 = Math.cos(a1);
      const s1 = Math.sin(a1);
      const planes: CutPlane[] = [];
      const pSpoke0 = makePlane2D(u0, v0, u0 + c0, v0 + s0);
      const pSpoke1 = makePlane2D(u0 + c1, v0 + s1, u0, v0);
      if (pSpoke0 !== undefined) {
        planes.push(pSpoke0);
      }
      if (pSpoke1 !== undefined) {
        planes.push(pSpoke1);
      }
      if (rIn > 1e-5) {
        const pIn = makePlane2D(u0 + c1 * rIn, v0 + s1 * rIn, u0 + c0 * rIn, v0 + s0 * rIn);
        if (pIn !== undefined) {
          planes.push(pIn);
        }
      }
      if (r < ringsCount - 1) {
        const pOut = makePlane2D(u0 + c0 * rOut, v0 + s0 * rOut, u0 + c1 * rOut, v0 + s1 * rOut);
        if (pOut !== undefined) {
          planes.push(pOut);
        }
      }
      const clipped = clipMeshByPlanes(workingTris, planes, scaleRef);
      const built = finalizePieceBuilder(clipped);
      if (built !== undefined) {
        pieces.push(built);
      }
    }
  }

  // Refine any giant corner/perimeter glass slabs left behind on large curtain walls.
  return splitPiecesByBsp(
    pieces,
    impact,
    scaleRef,
    targetPieces,
    Math.min(FRACTURE_MAX_PIECES, Math.ceil(targetPieces * 1.2)),
    rng,
    basis.n
  );
}

/**
 * Generate impact-focused solid pieces with watertight INTERIOR cross-section caps.
 * Uses area-weighted true-surface Farthest-Point Voronoi for moderate meshes (zero air-wasted seeds)
 * and O(T * log K) oblique planar BSP splitting for large/high-poly structural blocks, followed by
 * oversized-chunk refinement so no giant chunks survive intact.
 */
function buildVoronoiSolidPieces(
  sourceTris: readonly ClipTriangle[],
  plateNormal: Vec3,
  impact: Vec3,
  minBound: Vec3,
  maxBound: Vec3,
  targetPieces: number,
  rng: () => number
): PieceBuilder[] {
  const dx = Math.max(maxBound.x - minBound.x, 1e-3);
  const dy = Math.max(maxBound.y - minBound.y, 1e-3);
  const dz = Math.max(maxBound.z - minBound.z, 1e-3);
  const scaleRef = Math.hypot(dx, dy, dz);
  const minDim = Math.min(dx, dy, dz);

  // Thicken ultra-thin single-sided opaque panels into real concrete/metal slabs before solid cutting.
  const workingTris =
    minDim < MIN_GLASS_THICKNESS * 0.65 && sourceTris.length <= 2000
      ? thickenThinSheet(sourceTris, plateNormal, Math.max(MIN_GLASS_THICKNESS, scaleRef * 0.008))
      : sourceTris;

  // High-poly or high-piece-count solid blocks use O(T * log K) oblique BSP splitting:
  // 5-15x faster than all-pairs Voronoi while cutting giant triangles cleanly with full watertight caps.
  if (workingTris.length > MAX_VORONOI_TRIANGLES || targetPieces > 36) {
    const root = finalizePieceBuilder([...workingTris]);
    if (root === undefined) {
      return [];
    }
    return splitPiecesByBsp(
      [root],
      impact,
      scaleRef,
      targetPieces,
      Math.min(FRACTURE_MAX_PIECES, Math.ceil(targetPieces * 1.15)),
      rng
    );
  }

  // Sample seeds directly on real mesh triangles (area-weighted) so hollow/L/ring BIM parts never waste seeds in air.
  const inset = Math.min(minDim * 0.12, scaleRef * 0.015);
  const sampleSurface = createSurfaceSampler(workingTris, inset, rng);
  const seeds: Vec3[] = [];
  const coreCount = Math.max(1, Math.min(targetPieces - 1, Math.round(targetPieces * 0.42)));

  // 1) Impact-focused core seeds: pick closest surface points from candidate draws around the impact zone.
  const poolSize = Math.min(240, Math.max(48, targetPieces * 6));
  const candidates: { readonly pt: Vec3; readonly dist2: number }[] = [];
  for (let c = 0; c < poolSize; c++) {
    const pt = sampleSurface();
    const ex = pt.x - impact.x;
    const ey = pt.y - impact.y;
    const ez = pt.z - impact.z;
    candidates.push({ pt, dist2: ex * ex + ey * ey + ez * ez });
  }
  candidates.sort((a, b) => a.dist2 - b.dist2);

  const minCoreSep2 = Math.pow(scaleRef * 0.025, 2);
  for (let c = 0; c < candidates.length && seeds.length < coreCount; c++) {
    const cand = candidates[c]!.pt;
    let tooClose = false;
    for (let s = 0; s < seeds.length; s++) {
      const sd = seeds[s]!;
      const d2 = (cand.x - sd.x) ** 2 + (cand.y - sd.y) ** 2 + (cand.z - sd.z) ** 2;
      if (d2 < minCoreSep2) {
        tooClose = true;
        break;
      }
    }
    if (!tooClose) {
      seeds.push(cand);
    }
  }

  // 2) Farthest-point surface sampling for remaining seeds guarantees thorough coverage across the entire member.
  while (seeds.length < targetPieces) {
    let bestPt = sampleSurface();
    let bestMinD2 = -1;
    const tries = 8;
    for (let t = 0; t < tries; t++) {
      const pt = t === 0 ? bestPt : sampleSurface();
      let minD2 = Infinity;
      for (let s = 0; s < seeds.length; s++) {
        const sd = seeds[s]!;
        const d2 = (pt.x - sd.x) ** 2 + (pt.y - sd.y) ** 2 + (pt.z - sd.z) ** 2;
        if (d2 < minD2) {
          minD2 = d2;
        }
      }
      if (minD2 > bestMinD2) {
        bestMinD2 = minD2;
        bestPt = pt;
      }
    }
    seeds.push(bestPt);
  }

  const pieces: PieceBuilder[] = [];
  for (let i = 0; i < seeds.length; i++) {
    const si = seeds[i]!;
    const neighborPlanes: { readonly dist2: number; readonly plane: CutPlane }[] = [];
    for (let j = 0; j < seeds.length; j++) {
      if (i === j) {
        continue;
      }
      const sj = seeds[j]!;
      const vx = sj.x - si.x;
      const vy = sj.y - si.y;
      const vz = sj.z - si.z;
      const dist2 = vx * vx + vy * vy + vz * vz;
      if (dist2 <= 1e-10) {
        continue;
      }
      const invLen = 1 / Math.sqrt(dist2);
      const nx = vx * invLen;
      const ny = vy * invLen;
      const nz = vz * invLen;
      const mx = 0.5 * (si.x + sj.x);
      const my = 0.5 * (si.y + sj.y);
      const mz = 0.5 * (si.z + sj.z);
      neighborPlanes.push({
        dist2,
        plane: { nx, ny, nz, d: mx * nx + my * ny + mz * nz },
      });
    }
    // Nearest neighbor bisectors first cull distant triangles early.
    neighborPlanes.sort((a, b) => a.dist2 - b.dist2);
    const clipped = clipMeshByPlanes(
      workingTris,
      neighborPlanes.map((item) => item.plane),
      scaleRef
    );
    const built = finalizePieceBuilder(clipped);
    if (built !== undefined) {
      pieces.push(built);
    }
  }

  // Follow up with oblique BSP splitting on any surviving oversized chunks or deficit pieces.
  return splitPiecesByBsp(
    pieces,
    impact,
    scaleRef,
    targetPieces,
    Math.min(FRACTURE_MAX_PIECES, Math.ceil(targetPieces * 1.15)),
    rng
  );
}

/**
 * Anisotropic grain-aligned timber splinter slicer: splits the mesh predominantly along its
 * longest structural axis into jagged long wooden slats/splinters with occasional oblique cross-breaks.
 */
function buildWoodSplinterPieces(
  sourceTris: readonly ClipTriangle[],
  impact: Vec3,
  minBound: Vec3,
  maxBound: Vec3,
  targetPieces: number,
  rng: () => number
): PieceBuilder[] {
  const dx = Math.max(maxBound.x - minBound.x, 1e-3);
  const dy = Math.max(maxBound.y - minBound.y, 1e-3);
  const dz = Math.max(maxBound.z - minBound.z, 1e-3);
  const scaleRef = Math.hypot(dx, dy, dz);

  // Pick longest dimension as the wood grain axis and the remaining two as cross-grain axes.
  const axes: [number, number, number][] = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  const dims = [dx, dy, dz];
  const order = [0, 1, 2].sort((a, b) => dims[b]! - dims[a]!);
  const grainAxis = axes[order[0]!]!;
  const wideCross = axes[order[1]!]!;
  const thinCross = axes[order[2]!]!;

  const root = finalizePieceBuilder(sourceTris.slice());
  if (root === undefined) {
    return [];
  }
  const pieces: PieceBuilder[] = [root];
  const maxIter = Math.max(targetPieces * 3, 24);

  for (let iter = 0; iter < maxIter && pieces.length < targetPieces; iter++) {
    // Pick the piece with the largest cross-grain width (or overall volume) to cleave next.
    let bestIdx = -1;
    let bestScore = -1;
    for (let i = 0; i < pieces.length; i++) {
      const p = pieces[i]!;
      if (p.unsplittable || p.tris.length < 4) {
        continue;
      }
      const dist = Math.hypot(p.cx - impact.x, p.cy - impact.y, p.cz - impact.z);
      const score = p.volumeEst / (0.35 + dist / Math.max(scaleRef, 1e-3));
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) {
      break;
    }

    const target = pieces[bestIdx]!;
    // 78% longitudinal grain-splitting cuts (plane normal perpendicular to grain), 22% jagged cross-grain snaps.
    const isCrossBreak = rng() < 0.22;
    let nx: number;
    let ny: number;
    let nz: number;
    if (isCrossBreak) {
      const tiltA = (rng() - 0.5) * 0.65;
      const tiltB = (rng() - 0.5) * 0.45;
      nx = grainAxis[0] + wideCross[0] * tiltA + thinCross[0] * tiltB;
      ny = grainAxis[1] + wideCross[1] * tiltA + thinCross[1] * tiltB;
      nz = grainAxis[2] + wideCross[2] * tiltA + thinCross[2] * tiltB;
    } else {
      const useThin = rng() < 0.25 && dims[order[2]!]! > dims[order[1]!]! * 0.35;
      const primary = useThin ? thinCross : wideCross;
      const secondary = useThin ? wideCross : thinCross;
      const tiltGrain = (rng() - 0.5) * 0.16;
      const tiltSec = (rng() - 0.5) * 0.28;
      nx = primary[0] + grainAxis[0] * tiltGrain + secondary[0] * tiltSec;
      ny = primary[1] + grainAxis[1] * tiltGrain + secondary[1] * tiltSec;
      nz = primary[2] + grainAxis[2] * tiltGrain + secondary[2] * tiltSec;
    }
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;

    const span = Math.max(
      1e-3,
      Math.abs(nx) * (target.maxX - target.minX) +
        Math.abs(ny) * (target.maxY - target.minY) +
        Math.abs(nz) * (target.maxZ - target.minZ)
    );
    const jitter = (rng() - 0.5) * 0.34 * span;
    const d = target.cx * nx + target.cy * ny + target.cz * nz + jitter;
    const { pos, neg } = splitMeshByPlane(target.tris, { nx, ny, nz, d }, scaleRef);
    const pA = finalizePieceBuilder(pos);
    const pB = finalizePieceBuilder(neg);
    if (pA !== undefined && pB !== undefined) {
      pieces[bestIdx] = pA;
      pieces.push(pB);
    } else {
      target.unsplittable = true;
    }
  }
  return pieces;
}

/** Fast O(T * K) surface-sampled spatial Voronoi triangle clustering fallback for extreme high-poly meshes. */
function buildClusterSplitPieces(
  sourceTris: readonly ClipTriangle[],
  impact: Vec3,
  minBound: Vec3,
  maxBound: Vec3,
  targetPieces: number,
  rng: () => number
): PieceBuilder[] {
  const dx = Math.max(maxBound.x - minBound.x, 1e-3);
  const dy = Math.max(maxBound.y - minBound.y, 1e-3);
  const dz = Math.max(maxBound.z - minBound.z, 1e-3);
  const scaleRef = Math.hypot(dx, dy, dz);
  const sampleSurface = createSurfaceSampler(sourceTris, 0, rng);

  // Sample seeds on actual mesh surface (farthest-point + impact core) so hollow meshes yield 0 empty buckets.
  const seeds: { x: number; y: number; z: number }[] = [];
  const coreCount = Math.max(1, Math.min(targetPieces - 1, Math.round(targetPieces * 0.35)));
  const poolSize = Math.min(200, Math.max(40, targetPieces * 4));
  const cands: { readonly pt: Vec3; readonly dist2: number }[] = [];
  for (let i = 0; i < poolSize; i++) {
    const pt = sampleSurface();
    cands.push({
      pt,
      dist2: (pt.x - impact.x) ** 2 + (pt.y - impact.y) ** 2 + (pt.z - impact.z) ** 2,
    });
  }
  cands.sort((a, b) => a.dist2 - b.dist2);
  for (let i = 0; i < cands.length && seeds.length < coreCount; i++) {
    const p = cands[i]!.pt;
    seeds.push({ x: p.x, y: p.y, z: p.z });
  }
  while (seeds.length < targetPieces) {
    let bestPt = sampleSurface();
    let bestMinD2 = -1;
    for (let t = 0; t < 6; t++) {
      const pt = t === 0 ? bestPt : sampleSurface();
      let minD2 = Infinity;
      for (let s = 0; s < seeds.length; s++) {
        const sd = seeds[s]!;
        const d2 = (pt.x - sd.x) ** 2 + (pt.y - sd.y) ** 2 + (pt.z - sd.z) ** 2;
        if (d2 < minD2) {
          minD2 = d2;
        }
      }
      if (minD2 > bestMinD2) {
        bestMinD2 = minD2;
        bestPt = pt;
      }
    }
    seeds.push({ x: bestPt.x, y: bestPt.y, z: bestPt.z });
  }

  // Precompute triangle centroids once and run 2 Lloyd relaxation passes for balanced chunking.
  const triCount = sourceTris.length;
  const triCx = new Float32Array(triCount);
  const triCy = new Float32Array(triCount);
  const triCz = new Float32Array(triCount);
  for (let i = 0; i < triCount; i++) {
    const t = sourceTris[i]!;
    triCx[i] = (t.ax + t.bx + t.cx) / 3;
    triCy[i] = (t.ay + t.by + t.cy) / 3;
    triCz[i] = (t.az + t.bz + t.cz) / 3;
  }

  const assign = new Uint16Array(triCount);
  const sumX = new Float64Array(seeds.length);
  const sumY = new Float64Array(seeds.length);
  const sumZ = new Float64Array(seeds.length);
  const counts = new Uint32Array(seeds.length);
  const passes = scaleRef > 0 ? 2 : 1;
  for (let pass = 0; pass < passes; pass++) {
    sumX.fill(0);
    sumY.fill(0);
    sumZ.fill(0);
    counts.fill(0);
    for (let i = 0; i < triCount; i++) {
      const cx = triCx[i]!;
      const cy = triCy[i]!;
      const cz = triCz[i]!;
      let best = 0;
      let bestD2 = Infinity;
      for (let s = 0; s < seeds.length; s++) {
        const sd = seeds[s]!;
        const ex = cx - sd.x;
        const ey = cy - sd.y;
        const ez = cz - sd.z;
        const d2 = ex * ex + ey * ey + ez * ez;
        if (d2 < bestD2) {
          bestD2 = d2;
          best = s;
        }
      }
      assign[i] = best;
      sumX[best] = sumX[best]! + cx;
      sumY[best] = sumY[best]! + cy;
      sumZ[best] = sumZ[best]! + cz;
      counts[best] = counts[best]! + 1;
    }
    if (pass + 1 < passes) {
      for (let s = 0; s < seeds.length; s++) {
        const c = counts[s]!;
        if (c > 0) {
          seeds[s]!.x = sumX[s]! / c;
          seeds[s]!.y = sumY[s]! / c;
          seeds[s]!.z = sumZ[s]! / c;
        }
      }
    }
  }

  const buckets: ClipTriangle[][] = Array.from({ length: seeds.length }, () => []);
  for (let i = 0; i < triCount; i++) {
    buckets[assign[i]!]!.push(sourceTris[i]!);
  }
  const pieces: PieceBuilder[] = [];
  for (const bucket of buckets) {
    const built = finalizePieceBuilder(bucket);
    if (built !== undefined) {
      pieces.push(built);
    }
  }
  return pieces;
}

export interface FractureMeshInput {
  readonly positions: Float32Array;
  readonly indices: Uint32Array;
  readonly translucent: boolean;
  readonly rayOriginLocal?: readonly [number, number, number] | undefined;
  readonly rayDirLocal?: readonly [number, number, number] | undefined;
  readonly impactLocal?: readonly [number, number, number] | undefined;
  readonly impactNormalLocal?: readonly [number, number, number] | undefined;
  readonly options: NormalizedFeatureFractureOptions;
  readonly extractMs?: number | undefined;
}

/**
 * Real-time Resource Worker primitive fracturer producing zero-copy FracturePackagePayload.
 * Supports staggered multi-ring spider-web glass slicing with beveled edges, surface-sampled 3D Voronoi &
 * O(T log K) oblique BSP solid slicing with watertight interior caps, oversized-chunk refinement, and
 * scale-aware fracture dynamics.
 */
export function fractureTriangleMesh(input: FractureMeshInput): FracturePackagePayload {
  const t0 = performance.now();
  const { positions, indices, translucent, options } = input;
  const sourceTris: ClipTriangle[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let areaNormX = 0;
  let areaNormY = 0;
  let areaNormZ = 0;

  for (let i = 0; i + 2 < indices.length; i += 3) {
    const ia = indices[i]! * 3;
    const ib = indices[i + 1]! * 3;
    const ic = indices[i + 2]! * 3;
    if (ia + 2 >= positions.length || ib + 2 >= positions.length || ic + 2 >= positions.length) {
      continue;
    }
    const ax = positions[ia]!;
    const ay = positions[ia + 1]!;
    const az = positions[ia + 2]!;
    const bx = positions[ib]!;
    const by = positions[ib + 1]!;
    const bz = positions[ib + 2]!;
    const cx = positions[ic]!;
    const cy = positions[ic + 1]!;
    const cz = positions[ic + 2]!;
    const tri = makeClipTriangle(ax, ay, az, bx, by, bz, cx, cy, cz, 0);
    if (tri === undefined) {
      continue;
    }
    sourceTris.push(tri);
    if (ax < minX) {
      minX = ax;
    }
    if (ay < minY) {
      minY = ay;
    }
    if (az < minZ) {
      minZ = az;
    }
    if (ax > maxX) {
      maxX = ax;
    }
    if (ay > maxY) {
      maxY = ay;
    }
    if (az > maxZ) {
      maxZ = az;
    }
    if (bx < minX) {
      minX = bx;
    }
    if (by < minY) {
      minY = by;
    }
    if (bz < minZ) {
      minZ = bz;
    }
    if (bx > maxX) {
      maxX = bx;
    }
    if (by > maxY) {
      maxY = by;
    }
    if (bz > maxZ) {
      maxZ = bz;
    }
    if (cx < minX) {
      minX = cx;
    }
    if (cy < minY) {
      minY = cy;
    }
    if (cz < minZ) {
      minZ = cz;
    }
    if (cx > maxX) {
      maxX = cx;
    }
    if (cy > maxY) {
      maxY = cy;
    }
    if (cz > maxZ) {
      maxZ = cz;
    }
    const cr = cross3(bx - ax, by - ay, bz - az, cx - ax, cy - ay, cz - az);
    const area = 0.5 * Math.hypot(cr.x, cr.y, cr.z);
    // Align hemisphere before accumulating dominant plate normal so opposite faces reinforce rather than cancel.
    const refSign =
      areaNormX === 0 && areaNormY === 0 && areaNormZ === 0
        ? 1
        : tri.nx * areaNormX + tri.ny * areaNormY + tri.nz * areaNormZ >= 0
          ? 1
          : -1;
    areaNormX += tri.nx * area * refSign;
    areaNormY += tri.ny * area * refSign;
    areaNormZ += tri.nz * area * refSign;
  }

  if (sourceTris.length === 0) {
    return {
      pattern: translucent ? 'radialGlass' : 'voronoiSolid',
      pieceCount: 0,
      sourceTriangleCount: 0,
      extractMs: input.extractMs ?? 0,
      fractureMs: performance.now() - t0,
      impactLocal: [0, 0, 0],
      impactNormalLocal: [0, 0, 1],
      positions: new Float32Array(new ArrayBuffer(0)),
      normals: new Float32Array(new ArrayBuffer(0)),
      vertexMeta: new Uint32Array(new ArrayBuffer(0)),
      indices: new Uint32Array(new ArrayBuffer(0)),
      pieceCentroids: new Float32Array(new ArrayBuffer(0)),
      pieceExtents: new Float32Array(new ArrayBuffer(0)),
      pieceVelocities: new Float32Array(new ArrayBuffer(0)),
      pieceAngularVelocities: new Float32Array(new ArrayBuffer(0)),
    };
  }

  const centerX = 0.5 * (minX + maxX);
  const centerY = 0.5 * (minY + maxY);
  const centerZ = 0.5 * (minZ + maxZ);
  const dx = maxX - minX;
  const dy = maxY - minY;
  const dz = maxZ - minZ;
  const maxDim = Math.max(dx, dy, dz, EPS);

  // Pick dominant plate normal: area-weighted face normal if coherent, otherwise thinnest AABB axis.
  let plateNormal: Vec3;
  if (Math.hypot(areaNormX, areaNormY, areaNormZ) > 1e-6) {
    plateNormal = normalize3(areaNormX, areaNormY, areaNormZ);
  } else if (dx <= dy && dx <= dz) {
    plateNormal = { x: 1, y: 0, z: 0 };
  } else if (dy <= dx && dy <= dz) {
    plateNormal = { x: 0, y: 1, z: 0 };
  } else {
    plateNormal = { x: 0, y: 0, z: 1 };
  }

  // Determine exact impact point & outward hit normal via local ray intersection when available.
  let impact: Vec3 = { x: centerX, y: centerY, z: centerZ };
  let impactNormal: Vec3 = plateNormal;
  if (input.impactLocal !== undefined) {
    impact = { x: input.impactLocal[0], y: input.impactLocal[1], z: input.impactLocal[2] };
    if (input.impactNormalLocal !== undefined) {
      impactNormal = normalize3(
        input.impactNormalLocal[0],
        input.impactNormalLocal[1],
        input.impactNormalLocal[2]
      );
    }
  } else if (input.rayOriginLocal !== undefined && input.rayDirLocal !== undefined) {
    const hit = intersectRayMesh(positions, indices, input.rayOriginLocal, input.rayDirLocal);
    if (hit !== undefined) {
      impact = { x: hit.point[0], y: hit.point[1], z: hit.point[2] };
      impactNormal = { x: hit.normal[0], y: hit.normal[1], z: hit.normal[2] };
    } else {
      const dir = normalize3(input.rayDirLocal[0], input.rayDirLocal[1], input.rayDirLocal[2]);
      impactNormal = { x: -dir.x, y: -dir.y, z: -dir.z };
    }
  }

  const inlineMat = options.resolvedMaterial;
  const resolvedMaterial =
    inlineMat?.id ?? resolveDestructionMaterial(options.material, translucent);
  const materialPreset = inlineMat === undefined ? getDestructionMaterialPreset(resolvedMaterial) : undefined;
  const defaultPattern = inlineMat?.defaultPattern ?? materialPreset!.defaultPattern;
  const densityTons = inlineMat?.densityTons ?? materialPreset!.density;
  const isThinPlatePhys =
    inlineMat !== undefined
      ? inlineMat.fractureType === 'radial' || inlineMat.fractureType === 'sheet'
      : translucent;
  const shatterBurstMul =
    inlineMat !== undefined ? Math.max(0.45, Math.min(1.85, inlineMat.shatterBurstScale)) : 1.0;

  // Resolve final fracture pattern from explicit override or material preset default.
  let resolvedPattern: ResolvedFracturePattern;
  if (sourceTris.length > MAX_BSP_TRIANGLES && options.pattern !== 'radialGlass') {
    resolvedPattern = 'clusterSplit';
  } else if (options.pattern === 'auto') {
    if (sourceTris.length > MAX_BSP_TRIANGLES) {
      resolvedPattern = 'clusterSplit';
    } else {
      resolvedPattern = defaultPattern;
    }
  } else {
    resolvedPattern = options.pattern;
  }

  const effectiveTargetPieces = resolveTargetPieceCount(options, maxDim, translucent);

  const seedHash =
    options.seed ??
    (Math.imul(Math.round(impact.x * 1000) ^ 0x9e3779b1, 0x85ebca6b) ^
      Math.imul(Math.round(impact.y * 1000) ^ 0xc2b2ae35, 0x27d4eb2f) ^
      Math.imul(Math.round(impact.z * 1000) ^ 0x165667b1, 0x9e3779b9) ^
      sourceTris.length) >>>
      0;
  const rng = mulberry32(seedHash || 1);

  const minBound: Vec3 = { x: minX, y: minY, z: minZ };
  const maxBound: Vec3 = { x: maxX, y: maxY, z: maxZ };
  let pieces: PieceBuilder[];
  if (resolvedPattern === 'radialGlass') {
    pieces = buildRadialGlassPieces(
      sourceTris,
      plateNormal,
      impact,
      minBound,
      maxBound,
      effectiveTargetPieces,
      rng
    );
  } else if (resolvedPattern === 'voronoiSolid') {
    pieces = buildVoronoiSolidPieces(
      sourceTris,
      plateNormal,
      impact,
      minBound,
      maxBound,
      effectiveTargetPieces,
      rng
    );
  } else if (resolvedPattern === 'woodSplinter') {
    pieces = buildWoodSplinterPieces(sourceTris, impact, minBound, maxBound, effectiveTargetPieces, rng);
  } else {
    pieces = buildClusterSplitPieces(sourceTris, impact, minBound, maxBound, effectiveTargetPieces, rng);
  }

  // Safety guarantee: never silently return 0 pieces if a non-degenerate input mesh produced empty clips.
  if (pieces.length === 0) {
    pieces = buildClusterSplitPieces(
      sourceTris,
      impact,
      minBound,
      maxBound,
      Math.min(effectiveTargetPieces, Math.max(2, sourceTris.length)),
      rng
    );
    resolvedPattern = 'clusterSplit';
  }

  let totalVerts = 0;
  let totalIndices = 0;
  let sumPieceRadius = 0;
  let totalVolumeEst = 0;
  const pieceRadii = new Float32Array(pieces.length);
  for (let pIdx = 0; pIdx < pieces.length; pIdx++) {
    const p = pieces[pIdx]!;
    totalVerts += p.tris.length * 3;
    totalIndices += p.tris.length * 3;
    totalVolumeEst += Math.max(0.0001, p.volumeEst);
    const rad = Math.hypot(
      Math.max(0.01, 0.5 * (p.maxX - p.minX)),
      Math.max(0.01, 0.5 * (p.maxY - p.minY)),
      Math.max(0.01, 0.5 * (p.maxZ - p.minZ))
    );
    pieceRadii[pIdx] = rad;
    sumPieceRadius += rad;
  }
  const avgPieceRadius = Math.max(0.05, sumPieceRadius / Math.max(1, pieces.length));
  const parentMassTons = inlineMat?.parentMassTons;

  const outPositions = new Float32Array(new ArrayBuffer(totalVerts * 3 * 4));
  const outNormals = new Float32Array(new ArrayBuffer(totalVerts * 3 * 4));
  const outVertexMeta = new Uint32Array(new ArrayBuffer(totalVerts * 4));
  const outIndices = new Uint32Array(new ArrayBuffer(totalIndices * 4));
  const outCentroids = new Float32Array(new ArrayBuffer(pieces.length * 3 * 4));
  const outExtents = new Float32Array(new ArrayBuffer(pieces.length * 4 * 4));
  const outVelocities = new Float32Array(new ArrayBuffer(pieces.length * 4 * 4));
  const outAngVels = new Float32Array(new ArrayBuffer(pieces.length * 3 * 4));

  const maxRadius = Math.max(0.1, Math.hypot(dx, dy, dz) * 0.55);
  // Cap physical launch speed cleanly relative to requested impulse so large architectural elements
  // and small edge crumbs never multiply into supersonic sky-high trajectories.
  const maxLaunchSpeed = Math.min(34, Math.max(6, options.impulse * 1.3));
  let vCursor = 0;
  let iCursor = 0;

  for (let pIdx = 0; pIdx < pieces.length; pIdx++) {
    const p = pieces[pIdx]!;
    const hx = Math.max(0.01, 0.5 * (p.maxX - p.minX));
    const hy = Math.max(0.01, 0.5 * (p.maxY - p.minY));
    const hz = Math.max(0.01, 0.5 * (p.maxZ - p.minZ));
    const rad = pieceRadii[pIdx]!;
    outExtents[pIdx * 4] = hx;
    outExtents[pIdx * 4 + 1] = hy;
    outExtents[pIdx * 4 + 2] = hz;
    outExtents[pIdx * 4 + 3] = rad;

    // Physically bounded spall velocity: smaller impact crumbs move moderately faster than heavy
    // perimeter slabs, dominated by outward surface normal rather than uncontrolled vertical launch.
    const rx = p.cx - impact.x;
    const ry = p.cy - impact.y;
    const rz = p.cz - impact.z;
    const dist = Math.hypot(rx, ry, rz);
    const radialDir = dist > 1e-4 ? { x: rx / dist, y: ry / dist, z: rz / dist } : { x: 0, y: 0, z: 0 };
    const falloff = 1 / (1 + (dist / maxRadius) * 0.95);
    const massBoost = Math.max(0.75, Math.min(1.35, Math.pow(avgPieceRadius / Math.max(rad, 0.01), 0.35)));
    const burst =
      options.impulse * shatterBurstMul * massBoost * (0.45 + 0.55 * falloff) * (0.82 + rng() * 0.36);
    const spallWeight = isThinPlatePhys ? 0.78 : 0.62;
    let vx = (radialDir.x * 0.62 + impactNormal.x * spallWeight + (rng() - 0.5) * 0.24) * burst;
    let vy = (radialDir.y * 0.62 + impactNormal.y * spallWeight + (rng() - 0.5) * 0.24) * burst;
    let vz = (radialDir.z * 0.62 + impactNormal.z * spallWeight + (rng() - 0.5) * 0.24) * burst;
    const speed = Math.hypot(vx, vy, vz);
    if (speed > maxLaunchSpeed && speed > 1e-5) {
      const clampScale = maxLaunchSpeed / speed;
      vx *= clampScale;
      vy *= clampScale;
      vz *= clampScale;
    }
    // Conserve parent mass proportionally by child volume during secondary fracture instead of inflating mass.
    const rawMass =
      parentMassTons !== undefined && totalVolumeEst > 1e-6
        ? parentMassTons * (Math.max(0.0001, p.volumeEst) / totalVolumeEst)
        : p.volumeEst * densityTons;
    const mass = Math.max(0.05, rawMass);
    outVelocities[pIdx * 4] = vx;
    outVelocities[pIdx * 4 + 1] = vy;
    outVelocities[pIdx * 4 + 2] = vz;
    outVelocities[pIdx * 4 + 3] = mass;

    // Immediate subtle seam pre-separation opens visible fracture lines on frame 0 and gives
    // radial glass wedges clean initial clearance so newborn rigid-body boxes do not self-brake.
    const crackGap =
      options.impulse > 0 ? (isThinPlatePhys ? Math.min(0.11, rad * 0.08) : Math.min(0.06, rad * 0.045)) : 0;
    outCentroids[pIdx * 3] = p.cx + radialDir.x * crackGap;
    outCentroids[pIdx * 3 + 1] = p.cy + radialDir.y * crackGap;
    outCentroids[pIdx * 3 + 2] = p.cz + radialDir.z * crackGap;

    // Combine eccentric blast torque (radial x impactNormal) with energetic random 3D tumbling.
    const torque = cross3(
      radialDir.x,
      radialDir.y,
      radialDir.z,
      impactNormal.x,
      impactNormal.y,
      impactNormal.z
    );
    const spinScale =
      options.angularImpulse * (isThinPlatePhys ? 1.55 : 1.15) * massBoost * (0.65 + 0.85 * falloff);
    outAngVels[pIdx * 3] = (torque.x * 0.9 + (rng() - 0.5) * 2.0) * spinScale;
    outAngVels[pIdx * 3 + 1] = (torque.y * 0.9 + (rng() - 0.5) * 2.0) * spinScale;
    outAngVels[pIdx * 3 + 2] = (torque.z * 0.9 + (rng() - 0.5) * 2.0) * spinScale;

    for (const tri of p.tris) {
      const meta = (pIdx & 0xffff) | ((tri.surfaceKind & 1) << 16);
      const pts: readonly [number, number, number][] = [
        [tri.ax - p.cx, tri.ay - p.cy, tri.az - p.cz],
        [tri.bx - p.cx, tri.by - p.cy, tri.bz - p.cz],
        [tri.cx - p.cx, tri.cy - p.cy, tri.cz - p.cz],
      ];
      for (let k = 0; k < 3; k++) {
        const pt = pts[k]!;
        const vOff = vCursor * 3;
        outPositions[vOff] = pt[0];
        outPositions[vOff + 1] = pt[1];
        outPositions[vOff + 2] = pt[2];
        outNormals[vOff] = tri.nx;
        outNormals[vOff + 1] = tri.ny;
        outNormals[vOff + 2] = tri.nz;
        outVertexMeta[vCursor] = meta;
        outIndices[iCursor++] = vCursor;
        vCursor++;
      }
    }
  }

  return {
    pattern: resolvedPattern,
    pieceCount: pieces.length,
    sourceTriangleCount: sourceTris.length,
    extractMs: input.extractMs ?? 0,
    fractureMs: performance.now() - t0,
    impactLocal: [impact.x, impact.y, impact.z],
    impactNormalLocal: [impactNormal.x, impactNormal.y, impactNormal.z],
    positions: outPositions,
    normals: outNormals,
    vertexMeta: outVertexMeta,
    indices: outIndices,
    pieceCentroids: outCentroids,
    pieceExtents: outExtents,
    pieceVelocities: outVelocities,
    pieceAngularVelocities: outAngVels,
  };
}
