import {
  makeBasis,
  makeClipTriangle,
  type ClipTriangle,
  type CutSegment,
  type Vec3,
} from './SlicerMath.js';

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
      continue;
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

/**
 * Stitch directed cut segments on a cut plane into CCW INTERIOR cap triangles oriented along +planeN,
 * respecting multi-ring outer shells, interior holes, and nested islands without filling hollow cavities.
 */
export function buildCapTriangles(
  segs: readonly CutSegment[],
  planeN: Vec3,
  scaleRef: number
): ClipTriangle[] {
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
          break;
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

  const hull = convexHull2D(allPts);
  if (hull.length >= 3) {
    triangulateLoop2D(hull, planeN, caps);
  }
  return caps;
}
