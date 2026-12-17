import { buildCapTriangles } from './PolygonHoleCapper.js';
import {
  cross3,
  makeClipTriangle,
  SLICER_PLANE_EPS,
  type ClipTriangle,
  type CutPlane,
  type CutSegment,
  type PieceBuilder,
  type Vec3,
} from './SlicerMath.js';

/**
 * Thicken an ultra-thin single-sheet mesh (e.g., 2-triangle curtain-wall glass) into a closed slab
 * so subsequent 3D half-space cuts generate genuine solid shards with beveled glass fracture edges.
 */
export function thickenThinSheet(
  tris: readonly ClipTriangle[],
  normal: Vec3,
  thickness: number
): ClipTriangle[] {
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

/**
 * Clip a triangle soup against half-space dot(p, plane.n) <= plane.d and cap the cut cross-section
 * with properly oriented INTERIOR (surfaceKind = 1) triangles.
 */
export function clipMeshByPlane(
  tris: readonly ClipTriangle[],
  plane: CutPlane,
  scaleRef: number
): ClipTriangle[] {
  const eps = Math.max(SLICER_PLANE_EPS, scaleRef * 1e-5);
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
  const eps = Math.max(SLICER_PLANE_EPS, scaleRef * 1e-5);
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

export function clipMeshByPlanes(
  sourceTris: readonly ClipTriangle[],
  planes: readonly CutPlane[],
  scaleRef: number
): ClipTriangle[] {
  let current = sourceTris as ClipTriangle[];
  for (let p = 0; p < planes.length && current.length > 0; p++) {
    const plane = planes[p]!;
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
    if (maxDist <= SLICER_PLANE_EPS) {
      continue;
    }
    if (minDist > SLICER_PLANE_EPS) {
      return [];
    }
    current = clipMeshByPlane(current, plane, scaleRef);
  }
  return current;
}

export function finalizePieceBuilder(tris: ClipTriangle[]): PieceBuilder | undefined {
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
