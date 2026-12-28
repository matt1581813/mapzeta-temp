import type { Ellipsoid } from '@cesium/core';
import type { TerrainMeshData } from './TerrainMeshData.js';

/** Fixed maximum triangles per GPU TIN Meshlet (matches UE5 Nanite 128-tri cluster unit). */
export const TERRAIN_TIN_MAX_TRIS_PER_CLUSTER = 128;
/** Maximum triangles per skirt cluster so each skirt segment keeps a tight local ENU OBB. */
export const TERRAIN_TIN_MAX_SKIRT_TRIS_PER_CLUSTER = 32;
/** Fixed GPU vertex stride: 3 x vec4<f32> = [posRel.xyz, u, normal.xyz, v, geodeticUp.xyz, surfaceRawHeight] = 48 bytes. */
export const TERRAIN_TIN_VERTEX_FLOATS = 12;
export const TERRAIN_TIN_VERTEX_BYTES = TERRAIN_TIN_VERTEX_FLOATS * 4;
/** Fixed GPU cluster metadata stride: 6 x vec4 = 96 bytes (24 u32/f32 words). */
export const TERRAIN_TIN_CLUSTER_META_WORDS = 24;
export const TERRAIN_TIN_CLUSTER_META_BYTES = TERRAIN_TIN_CLUSTER_META_WORDS * 4;
/** Fixed GPU tile anchor stride: 8 x vec4 = 128 bytes (anchorHigh/Low, tileInfo, ENU+skirt+sinHalf, rectHL, rectSpan). */
export const TERRAIN_TIN_TILE_ANCHOR_WORDS = 32;
export const TERRAIN_TIN_TILE_ANCHOR_BYTES = TERRAIN_TIN_TILE_ANCHOR_WORDS * 4;

export const TERRAIN_TIN_CLUSTER_FLAG_SKIRT = 1 << 8;
export const TERRAIN_TIN_CLUSTER_FLAG_HAS_NORMALS = 1 << 9;

export interface TileEnuBasis {
  readonly east: readonly [number, number, number];
  readonly north: readonly [number, number, number];
  readonly up: readonly [number, number, number];
}

/** Compute an orthonormal local East-North-Up basis at an ECEF tile center on the ellipsoid. */
export function computeTileEnuBasis(
  center: readonly [number, number, number],
  ellipsoid: Ellipsoid
): TileEnuBasis {
  const invSq = ellipsoid.oneOverRadiiSquared;
  const ux0 = center[0] * invSq.x;
  const uy0 = center[1] * invSq.y;
  const uz0 = center[2] * invSq.z;
  const uLen = Math.hypot(ux0, uy0, uz0);
  const ux = uLen > 1e-12 ? ux0 / uLen : 0;
  const uy = uLen > 1e-12 ? uy0 / uLen : 0;
  const uz = uLen > 1e-12 ? uz0 / uLen : 1;

  // East = normalize(cross(Z_axis, Up)) = normalize(-uy, ux, 0); pole fallback = (1, 0, 0).
  const eLen = Math.hypot(-uy, ux);
  const ex = eLen > 1e-9 ? -uy / eLen : 1;
  const ey = eLen > 1e-9 ? ux / eLen : 0;
  const ez = 0;

  // North = cross(Up, East)
  const nx = uy * ez - uz * ey;
  const ny = uz * ex - ux * ez;
  const nz = ux * ey - uy * ex;
  return {
    east: [ex, ey, ez],
    north: [nx, ny, nz],
    up: [ux, uy, uz],
  };
}

export interface TerrainTinClusterDesc {
  readonly boundCenterRel: readonly [number, number, number];
  readonly boundRadius: number;
  readonly enuMin: readonly [number, number, number];
  readonly enuMax: readonly [number, number, number];
  readonly coneAxis: readonly [number, number, number];
  /** `sin(halfAngle)` in `[0, 1)`; values `>= 0.99` disable backface cone culling (e.g. skirts / wide ridges). */
  readonly coneCutoff: number;
  /** Offset into `indexData` (in indices = `triOffset * 3`). */
  readonly localIndexOffset: number;
  /** Triangle count in `1..128`. */
  readonly triangleCount: number;
  readonly isSkirt: boolean;
  readonly hasNormals: boolean;
  readonly maxEdgeWorld: number;
}

export interface ClusterizedTerrainTin {
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly triangleCount: number;
  readonly surfaceClusterCount: number;
  readonly skirtClusterCount: number;
  readonly hasNormals: boolean;
  /** Interleaved GPU vertices: `vertexCount * 12` floats `[posX, posY, posZ, u, normX, normY, normZ, v, upX, upY, upZ, surfaceRawH]`. */
  readonly vertexData: Float32Array;
  /** Reordered contiguous triangle indices (`indexCount = triangleCount * 3`) referencing local `0..vertexCount-1`. */
  readonly indexData: Uint32Array;
  readonly clusters: readonly TerrainTinClusterDesc[];
}

/** Interleave 8-bit x,y coordinates into a 16-bit 2D Morton Z-order key for tight spatial clustering. */
export function morton2D8(x: number, y: number): number {
  let a = x & 0xff;
  let b = y & 0xff;
  a = (a | (a << 4)) & 0x0f0f;
  a = (a | (a << 2)) & 0x3333;
  a = (a | (a << 1)) & 0x5555;
  b = (b | (b << 4)) & 0x0f0f;
  b = (b | (b << 2)) & 0x3333;
  b = (b | (b << 1)) & 0x5555;
  return (a | (b << 1)) >>> 0;
}

/**
 * Partition an irregular Quantized-Mesh TIN (`TerrainMeshData`) into spatially coherent 128-triangle
 * GPU Meshlets with exact bounding spheres and conservative normal cones for GPU backface culling.
 * Preserves 100% of original irregular TIN vertices, sharp ridge edges, and oct/computed vertex normals.
 */
export function clusterizeTerrainTin(
  mesh: TerrainMeshData,
  ellipsoid: Ellipsoid,
  skirtHeight = 0
): ClusterizedTerrainTin {
  const srcVerts = mesh.vertices;
  const vertexCount = Math.floor(srcVerts.length / 5);
  const srcIndices = mesh.indices;
  const totalTriangles = Math.floor(srcIndices.length / 3);
  const hasNormals = mesh.normals !== undefined && mesh.normals.length >= vertexCount * 3;
  const srcNormals = mesh.normals;
  const srcHeights = mesh.heights;
  const surfaceLimit = mesh.surfaceVertexCount;

  // Build interleaved 48 B/vertex GPU array [posRel.xyz, u, normalWC.xyz, v, geodeticUp.xyz, surfaceRawHeight].
  // Skirt vertices store their border surface raw height so GPU vertex displacement obeys:
  // h_final = exaggerate(modify(h_surface)) - isSkirt * skirtHeight * max(1, E).
  const vertexData = new Float32Array(vertexCount * TERRAIN_TIN_VERTEX_FLOATS);
  const cx = mesh.center[0];
  const cy = mesh.center[1];
  const cz = mesh.center[2];
  const invSq = ellipsoid.oneOverRadiiSquared;

  for (let v = 0; v < vertexCount; v++) {
    const s = v * 5;
    const d = v * TERRAIN_TIN_VERTEX_FLOATS;
    const px = srcVerts[s]!;
    const py = srcVerts[s + 1]!;
    const pz = srcVerts[s + 2]!;
    const wx = cx + px;
    const wy = cy + py;
    const wz = cz + pz;
    const ux0 = wx * invSq.x;
    const uy0 = wy * invSq.y;
    const uz0 = wz * invSq.z;
    const uLen = Math.hypot(ux0, uy0, uz0);
    const upX = uLen > 1e-12 ? ux0 / uLen : 0;
    const upY = uLen > 1e-12 ? uy0 / uLen : 0;
    const upZ = uLen > 1e-12 ? uz0 / uLen : 1;

    vertexData[d] = px;
    vertexData[d + 1] = py;
    vertexData[d + 2] = pz;
    vertexData[d + 3] = srcVerts[s + 3]!;
    if (hasNormals) {
      const ns = v * 3;
      vertexData[d + 4] = srcNormals![ns]!;
      vertexData[d + 5] = srcNormals![ns + 1]!;
      vertexData[d + 6] = srcNormals![ns + 2]!;
    } else {
      vertexData[d + 4] = upX;
      vertexData[d + 5] = upY;
      vertexData[d + 6] = upZ;
    }
    vertexData[d + 7] = srcVerts[s + 4]!;
    vertexData[d + 8] = upX;
    vertexData[d + 9] = upY;
    vertexData[d + 10] = upZ;
    const rawH = srcHeights[v] ?? 0;
    vertexData[d + 11] = v >= surfaceLimit ? rawH + skirtHeight : rawH;
  }

  // Separate surface triangles from skirt triangles (any triangle referencing a skirt vertex >= surfaceVertexCount).
  const surfaceTris: number[] = [];
  const skirtTris: number[] = [];
  for (let t = 0; t < totalTriangles; t++) {
    const i0 = srcIndices[t * 3]!;
    const i1 = srcIndices[t * 3 + 1]!;
    const i2 = srcIndices[t * 3 + 2]!;
    // Skip degenerate triangles with repeated indices.
    if (i0 === i1 || i1 === i2 || i2 === i0) {
      continue;
    }
    if (i0 >= surfaceLimit || i1 >= surfaceLimit || i2 >= surfaceLimit) {
      skirtTris.push(t);
    } else {
      surfaceTris.push(t);
    }
  }

  // Sort surface triangles by 16-bit 2D Morton code of centroid UV for tight spatial clustering (~0.2 ms).
  const sortByMorton = (triList: readonly number[]): Uint32Array => {
    const count = triList.length;
    const keys = new Uint32Array(count);
    const order = new Uint32Array(count);
    for (let k = 0; k < count; k++) {
      const t = triList[k]!;
      const i0 = srcIndices[t * 3]!;
      const i1 = srcIndices[t * 3 + 1]!;
      const i2 = srcIndices[t * 3 + 2]!;
      const u = (srcVerts[i0 * 5 + 3]! + srcVerts[i1 * 5 + 3]! + srcVerts[i2 * 5 + 3]!) * (1 / 3);
      const v = (srcVerts[i0 * 5 + 4]! + srcVerts[i1 * 5 + 4]! + srcVerts[i2 * 5 + 4]!) * (1 / 3);
      const qx = Math.max(0, Math.min(255, Math.round(u * 255)));
      const qy = Math.max(0, Math.min(255, Math.round(v * 255)));
      keys[k] = (morton2D8(qx, qy) << 16) | (k & 0xffff);
      order[k] = k;
    }
    order.sort((a, b) => (keys[a]! >>> 16) - (keys[b]! >>> 16));
    return order;
  };
  const surfCount = surfaceTris.length;
  const surfOrder = sortByMorton(surfaceTris);

  // Partition skirt triangles by tile edge (west/east/south/north) and sort along each edge's 1D axis
  // so no skirt cluster ever spans across opposite borders of the tile.
  const skirtWest: number[] = [];
  const skirtEast: number[] = [];
  const skirtSouth: number[] = [];
  const skirtNorth: number[] = [];
  const skirtOther: number[] = [];
  for (let k = 0; k < skirtTris.length; k++) {
    const t = skirtTris[k]!;
    const i0 = srcIndices[t * 3]!;
    const i1 = srcIndices[t * 3 + 1]!;
    const i2 = srcIndices[t * 3 + 2]!;
    const u0 = srcVerts[i0 * 5 + 3]!;
    const u1 = srcVerts[i1 * 5 + 3]!;
    const u2 = srcVerts[i2 * 5 + 3]!;
    const v0 = srcVerts[i0 * 5 + 4]!;
    const v1 = srcVerts[i1 * 5 + 4]!;
    const v2 = srcVerts[i2 * 5 + 4]!;
    // Classify by minimum max-vertex deviation from each tile border so corner skirts land on their true edge.
    const dWest = Math.max(u0, u1, u2);
    const dEast = Math.max(1 - u0, 1 - u1, 1 - u2);
    const dSouth = Math.max(v0, v1, v2);
    const dNorth = Math.max(1 - v0, 1 - v1, 1 - v2);
    const best = Math.min(dWest, dEast, dSouth, dNorth);
    if (best > 0.02) {
      skirtOther.push(t);
    } else if (best === dWest) {
      skirtWest.push(t);
    } else if (best === dEast) {
      skirtEast.push(t);
    } else if (best === dSouth) {
      skirtSouth.push(t);
    } else {
      skirtNorth.push(t);
    }
  }
  const sortByAxis = (triList: number[], axisOffset: 3 | 4): void => {
    triList.sort((a, b) => {
      const ca =
        srcVerts[srcIndices[a * 3]! * 5 + axisOffset]! +
        srcVerts[srcIndices[a * 3 + 1]! * 5 + axisOffset]! +
        srcVerts[srcIndices[a * 3 + 2]! * 5 + axisOffset]!;
      const cb =
        srcVerts[srcIndices[b * 3]! * 5 + axisOffset]! +
        srcVerts[srcIndices[b * 3 + 1]! * 5 + axisOffset]! +
        srcVerts[srcIndices[b * 3 + 2]! * 5 + axisOffset]!;
      return ca - cb;
    });
  };
  sortByAxis(skirtWest, 4);
  sortByAxis(skirtEast, 4);
  sortByAxis(skirtSouth, 3);
  sortByAxis(skirtNorth, 3);
  const skirtOtherOrder = sortByMorton(skirtOther);

  const validTriCount = surfCount + skirtTris.length;
  const indexData = new Uint32Array(validTriCount * 3);
  const clusters: TerrainTinClusterDesc[] = [];
  let indexCursor = 0;
  const enu = computeTileEnuBasis(mesh.center, ellipsoid);
  const ex = enu.east[0];
  const ey = enu.east[1];
  const ez = enu.east[2];
  const nx = enu.north[0];
  const ny = enu.north[1];
  const nz = enu.north[2];
  const ux = enu.up[0];
  const uy = enu.up[1];
  const uz = enu.up[2];

  const emitGroup = (
    triSource: (idx: number) => number,
    count: number,
    isSkirt: boolean,
    maxTrisPerCluster: number
  ): number => {
    let emitted = 0;
    for (let start = 0; start < count; start += maxTrisPerCluster) {
      const triCount = Math.min(maxTrisPerCluster, count - start);
      const localIndexOffset = indexCursor;

      // Pass 1: copy indices, compute AABB midpoint, tight ENU OBB, sum of unit face normals & max edge length.
      let minX = Infinity;
      let minY = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let maxZ = -Infinity;
      let minE = Infinity;
      let minN = Infinity;
      let minU = Infinity;
      let maxE = -Infinity;
      let maxN = -Infinity;
      let maxU = -Infinity;
      let sumNx = 0;
      let sumNy = 0;
      let sumNz = 0;
      let validNormalCount = 0;
      let maxEdgeSq = 0;

      for (let t = 0; t < triCount; t++) {
        const srcTri = triSource(start + t);
        const i0 = srcIndices[srcTri * 3]!;
        const i1 = srcIndices[srcTri * 3 + 1]!;
        const i2 = srcIndices[srcTri * 3 + 2]!;
        indexData[indexCursor++] = i0;
        indexData[indexCursor++] = i1;
        indexData[indexCursor++] = i2;

        const p0x = srcVerts[i0 * 5]!;
        const p0y = srcVerts[i0 * 5 + 1]!;
        const p0z = srcVerts[i0 * 5 + 2]!;
        const p1x = srcVerts[i1 * 5]!;
        const p1y = srcVerts[i1 * 5 + 1]!;
        const p1z = srcVerts[i1 * 5 + 2]!;
        const p2x = srcVerts[i2 * 5]!;
        const p2y = srcVerts[i2 * 5 + 1]!;
        const p2z = srcVerts[i2 * 5 + 2]!;

        if (p0x < minX) {
          minX = p0x;
        }
        if (p0y < minY) {
          minY = p0y;
        }
        if (p0z < minZ) {
          minZ = p0z;
        }
        if (p0x > maxX) {
          maxX = p0x;
        }
        if (p0y > maxY) {
          maxY = p0y;
        }
        if (p0z > maxZ) {
          maxZ = p0z;
        }

        if (p1x < minX) {
          minX = p1x;
        }
        if (p1y < minY) {
          minY = p1y;
        }
        if (p1z < minZ) {
          minZ = p1z;
        }
        if (p1x > maxX) {
          maxX = p1x;
        }
        if (p1y > maxY) {
          maxY = p1y;
        }
        if (p1z > maxZ) {
          maxZ = p1z;
        }

        if (p2x < minX) {
          minX = p2x;
        }
        if (p2y < minY) {
          minY = p2y;
        }
        if (p2z < minZ) {
          minZ = p2z;
        }
        if (p2x > maxX) {
          maxX = p2x;
        }
        if (p2y > maxY) {
          maxY = p2y;
        }
        if (p2z > maxZ) {
          maxZ = p2z;
        }

        const e1x = p1x - p0x;
        const e1y = p1y - p0y;
        const e1z = p1z - p0z;
        const e2x = p2x - p0x;
        const e2y = p2y - p0y;
        const e2z = p2z - p0z;
        const e3x = p2x - p1x;
        const e3y = p2y - p1y;
        const e3z = p2z - p1z;
        const d1 = e1x * e1x + e1y * e1y + e1z * e1z;
        const d2 = e2x * e2x + e2y * e2y + e2z * e2z;
        const d3 = e3x * e3x + e3y * e3y + e3z * e3z;
        if (d1 > maxEdgeSq) {
          maxEdgeSq = d1;
        }
        if (d2 > maxEdgeSq) {
          maxEdgeSq = d2;
        }
        if (d3 > maxEdgeSq) {
          maxEdgeSq = d3;
        }

        if (!isSkirt) {
          const fnx = e1y * e2z - e1z * e2y;
          const fny = e1z * e2x - e1x * e2z;
          const fnz = e1x * e2y - e1y * e2x;
          const fnLen = Math.hypot(fnx, fny, fnz);
          if (fnLen > 1e-9) {
            sumNx += fnx / fnLen;
            sumNy += fny / fnLen;
            sumNz += fnz / fnLen;
            validNormalCount++;
          }
        }
      }

      const bCx = 0.5 * (minX + maxX);
      const bCy = 0.5 * (minY + maxY);
      const bCz = 0.5 * (minZ + maxZ);

      // Pass 2: exact tight radius around AABB center, tight local ENU OBB bounds, and normal cone.
      let maxRadSq = 0;
      const axisLen = Math.hypot(sumNx, sumNy, sumNz);
      const hasCone = !isSkirt && validNormalCount > 0 && axisLen > 1e-6;
      const ax = hasCone ? sumNx / axisLen : 0;
      const ay = hasCone ? sumNy / axisLen : 0;
      const az = hasCone ? sumNz / axisLen : 1;
      let minDot = 1;

      for (let t = 0; t < triCount; t++) {
        const base = localIndexOffset + t * 3;
        const i0 = indexData[base]!;
        const i1 = indexData[base + 1]!;
        const i2 = indexData[base + 2]!;
        for (const vi of [i0, i1, i2]) {
          const px = srcVerts[vi * 5]!;
          const py = srcVerts[vi * 5 + 1]!;
          const pz = srcVerts[vi * 5 + 2]!;
          const dx = px - bCx;
          const dy = py - bCy;
          const dz = pz - bCz;
          const rSq = dx * dx + dy * dy + dz * dz;
          if (rSq > maxRadSq) {
            maxRadSq = rSq;
          }
          const pe = px * ex + py * ey + pz * ez;
          const pn = px * nx + py * ny + pz * nz;
          const pu = px * ux + py * uy + pz * uz;
          if (pe < minE) {
            minE = pe;
          }
          if (pn < minN) {
            minN = pn;
          }
          if (pu < minU) {
            minU = pu;
          }
          if (pe > maxE) {
            maxE = pe;
          }
          if (pn > maxN) {
            maxN = pn;
          }
          if (pu > maxU) {
            maxU = pu;
          }
        }
        if (hasCone) {
          const p0x = srcVerts[i0 * 5]!;
          const p0y = srcVerts[i0 * 5 + 1]!;
          const p0z = srcVerts[i0 * 5 + 2]!;
          const e1x = srcVerts[i1 * 5]! - p0x;
          const e1y = srcVerts[i1 * 5 + 1]! - p0y;
          const e1z = srcVerts[i1 * 5 + 2]! - p0z;
          const e2x = srcVerts[i2 * 5]! - p0x;
          const e2y = srcVerts[i2 * 5 + 1]! - p0y;
          const e2z = srcVerts[i2 * 5 + 2]! - p0z;
          const fnx = e1y * e2z - e1z * e2y;
          const fny = e1z * e2x - e1x * e2z;
          const fnz = e1x * e2y - e1y * e2x;
          const fnLen = Math.hypot(fnx, fny, fnz);
          if (fnLen > 1e-9) {
            const dot = (fnx * ax + fny * ay + fnz * az) / fnLen;
            if (dot < minDot) {
              minDot = dot;
            }
          }
        }
      }

      // Conservative normal-cone cutoff = sin(halfAngle) + small angular guard; >= 0.99 disables backface culling.
      const coneCutoff =
        hasCone && minDot > 0.1 ? Math.min(1, Math.sqrt(Math.max(0, 1 - minDot * minDot)) + 0.02) : 1;

      const enuPad = 0.25;
      clusters.push({
        boundCenterRel: [bCx, bCy, bCz],
        boundRadius: Math.sqrt(maxRadSq) + 0.5,
        enuMin: [minE - enuPad, minN - enuPad, minU - enuPad],
        enuMax: [maxE + enuPad, maxN + enuPad, maxU + enuPad],
        coneAxis: [ax, ay, az],
        coneCutoff,
        localIndexOffset,
        triangleCount: triCount,
        isSkirt,
        hasNormals,
        maxEdgeWorld: Math.sqrt(maxEdgeSq),
      });
      emitted++;
    }
    return emitted;
  };

  const surfaceClusterCount = emitGroup(
    (k) => surfaceTris[surfOrder[k]!]!,
    surfCount,
    false,
    TERRAIN_TIN_MAX_TRIS_PER_CLUSTER
  );
  const skirtClusterCount =
    emitGroup((k) => skirtWest[k]!, skirtWest.length, true, TERRAIN_TIN_MAX_SKIRT_TRIS_PER_CLUSTER) +
    emitGroup((k) => skirtEast[k]!, skirtEast.length, true, TERRAIN_TIN_MAX_SKIRT_TRIS_PER_CLUSTER) +
    emitGroup((k) => skirtSouth[k]!, skirtSouth.length, true, TERRAIN_TIN_MAX_SKIRT_TRIS_PER_CLUSTER) +
    emitGroup((k) => skirtNorth[k]!, skirtNorth.length, true, TERRAIN_TIN_MAX_SKIRT_TRIS_PER_CLUSTER) +
    emitGroup(
      (k) => skirtOther[skirtOtherOrder[k]!]!,
      skirtOther.length,
      true,
      TERRAIN_TIN_MAX_SKIRT_TRIS_PER_CLUSTER
    );

  return {
    vertexCount,
    indexCount: indexCursor,
    triangleCount: validTriCount,
    surfaceClusterCount,
    skirtClusterCount,
    hasNormals,
    vertexData,
    indexData,
    clusters,
  };
}
