import { FRACTURE_MAX_PIECES } from '../../../../shared/protocol/FeatureFractureProtocol.js';
import {
  clipMeshByPlanes,
  finalizePieceBuilder,
  splitMeshByPlane,
  thickenThinSheet,
} from './MeshPlaneClipper.js';
import {
  cross3,
  makeBasis,
  MAX_OUTPUT_TRIANGLES_PER_FRACTURE,
  MAX_VORONOI_TRIANGLES,
  MIN_GLASS_THICKNESS,
  normalize3,
  type ClipTriangle,
  type CutPlane,
  type PieceBuilder,
  type Vec3,
} from './SlicerMath.js';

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
    const tilt1 = (rng() - 0.5) * 1.05;
    const tilt2 = isThin ? (rng() - 0.5) * 0.22 : (rng() - 0.5) * 0.72;
    nx = primary.x + secondary.x * tilt1 + tertiary.x * tilt2;
    ny = primary.y + secondary.y * tilt1 + tertiary.y * tilt2;
    nz = primary.z + secondary.z * tilt1 + tertiary.z * tilt2;
    if (plateNormal !== undefined) {
      const dotP = nx * plateNormal.x + ny * plateNormal.y + nz * plateNormal.z;
      nx -= plateNormal.x * dotP * 0.85;
      ny -= plateNormal.y * dotP * 0.85;
      nz -= plateNormal.z * dotP * 0.85;
    }
  }
  const n = normalize3(nx, ny, nz);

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
export function buildRadialGlassPieces(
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
      const frac = Math.pow((r + 1) / ringsCount, 1.55);
      ringRadii.push(maxR * frac * (0.86 + rng() * 0.26));
    }
  }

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
export function buildVoronoiSolidPieces(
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

  const workingTris =
    minDim < MIN_GLASS_THICKNESS * 0.65 && sourceTris.length <= 2000
      ? thickenThinSheet(sourceTris, plateNormal, Math.max(MIN_GLASS_THICKNESS, scaleRef * 0.008))
      : sourceTris;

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

  const inset = Math.min(minDim * 0.12, scaleRef * 0.015);
  const sampleSurface = createSurfaceSampler(workingTris, inset, rng);
  const seeds: Vec3[] = [];
  const coreCount = Math.max(1, Math.min(targetPieces - 1, Math.round(targetPieces * 0.42)));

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
export function buildWoodSplinterPieces(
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
export function buildClusterSplitPieces(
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
