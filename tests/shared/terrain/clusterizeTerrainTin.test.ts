import assert from 'node:assert/strict';
import test from 'node:test';
import { Cartesian3, Ellipsoid } from '@cesium/core';
import {
  clusterizeTerrainTin,
  morton2D8,
  TERRAIN_TIN_MAX_SKIRT_TRIS_PER_CLUSTER,
  TERRAIN_TIN_MAX_TRIS_PER_CLUSTER,
  TERRAIN_TIN_VERTEX_FLOATS,
} from '../../../src/shared/terrain/clusterizeTerrainTin.js';
import type { TerrainMeshData } from '../../../src/shared/terrain/TerrainMeshData.js';

function createSyntheticIrregularTin(gridN: number, withNormals: boolean): TerrainMeshData {
  const centerCart = Cartesian3.fromDegrees(86.925, 27.988, 6000);
  const surfVerts = gridN * gridN;
  const skirtVerts = 2; // 1 simple skirt quad (2 tris)
  const totalVerts = surfVerts + skirtVerts;
  const vertices = new Float32Array(totalVerts * 5);
  const heights = new Float32Array(totalVerts);
  const normals = withNormals ? new Float32Array(totalVerts * 3) : undefined;
  const up = Ellipsoid.WGS84.geodeticSurfaceNormal(centerCart, new Cartesian3());
  const east = Cartesian3.normalize(Cartesian3.cross(Cartesian3.UNIT_Z, up, new Cartesian3()), new Cartesian3());
  const north = Cartesian3.normalize(Cartesian3.cross(up, east, new Cartesian3()), new Cartesian3());

  for (let row = 0; row < gridN; row++) {
    for (let col = 0; col < gridN; col++) {
      const idx = row * gridN + col;
      const u = col / (gridN - 1);
      const v = 1 - row / (gridN - 1);
      // Irregular sharp mountain ridge elevation
      const h = Math.abs(u - 0.5) < 0.1 ? 1200 : 100 * Math.sin(u * Math.PI) * Math.sin(v * Math.PI);
      const ex = (u - 0.5) * 4000;
      const ny = (v - 0.5) * 4000;
      vertices[idx * 5] = east.x * ex + north.x * ny + up.x * h;
      vertices[idx * 5 + 1] = east.y * ex + north.y * ny + up.y * h;
      vertices[idx * 5 + 2] = east.z * ex + north.z * ny + up.z * h;
      vertices[idx * 5 + 3] = u;
      vertices[idx * 5 + 4] = v;
      heights[idx] = h;
      if (normals !== undefined) {
        normals[idx * 3] = up.x;
        normals[idx * 3 + 1] = up.y;
        normals[idx * 3 + 2] = up.z;
      }
    }
  }
  // 2 skirt vertices dropped 200m below corners 0 and 1
  for (let s = 0; s < 2; s++) {
    const dst = surfVerts + s;
    vertices[dst * 5] = vertices[s * 5]! - up.x * 200;
    vertices[dst * 5 + 1] = vertices[s * 5 + 1]! - up.y * 200;
    vertices[dst * 5 + 2] = vertices[s * 5 + 2]! - up.z * 200;
    vertices[dst * 5 + 3] = vertices[s * 5 + 3]!;
    vertices[dst * 5 + 4] = vertices[s * 5 + 4]!;
    if (normals !== undefined) {
      normals[dst * 3] = up.x;
      normals[dst * 3 + 1] = up.y;
      normals[dst * 3 + 2] = up.z;
    }
  }

  const surfTris = (gridN - 1) * (gridN - 1) * 2;
  const indices = new Uint16Array((surfTris + 2) * 3);
  let k = 0;
  for (let r = 0; r < gridN - 1; r++) {
    for (let c = 0; c < gridN - 1; c++) {
      const tl = r * gridN + c;
      const bl = tl + gridN;
      indices[k++] = tl;
      indices[k++] = bl;
      indices[k++] = tl + 1;
      indices[k++] = tl + 1;
      indices[k++] = bl;
      indices[k++] = bl + 1;
    }
  }
  // 2 skirt triangles referencing surfVerts and surfVerts + 1
  indices[k++] = 0;
  indices[k++] = 1;
  indices[k++] = surfVerts;
  indices[k++] = surfVerts;
  indices[k++] = 1;
  indices[k++] = surfVerts + 1;

  const empty = new Uint16Array(0);
  return {
    center: [centerCart.x, centerCart.y, centerCart.z],
    vertices,
    heights,
    ...(normals === undefined ? {} : { normals }),
    webMercatorT: undefined,
    edges: { west: empty, south: empty, east: empty, north: empty },
    indices,
    surfaceVertexCount: surfVerts,
    minimumHeight: 0,
    maximumHeight: 1200,
  };
}

test('morton2D8 interleaves 8-bit coordinates cleanly', () => {
  assert.equal(morton2D8(0, 0), 0);
  assert.equal(morton2D8(1, 0), 1);
  assert.equal(morton2D8(0, 1), 2);
  assert.equal(morton2D8(1, 1), 3);
  assert.equal(morton2D8(255, 255), 0xffff);
});

test('clusterizeTerrainTin partitions irregular TIN into <=128-tri spatial clusters with tight spheres and normal cones', () => {
  const mesh = createSyntheticIrregularTin(20, true); // 19*19*2 = 722 surface tris + 2 skirt tris
  const out = clusterizeTerrainTin(mesh, Ellipsoid.WGS84);

  assert.equal(out.vertexCount, 20 * 20 + 2);
  assert.equal(out.vertexData.length, out.vertexCount * TERRAIN_TIN_VERTEX_FLOATS);
  assert.equal(out.triangleCount, 724);
  assert.equal(out.surfaceClusterCount, Math.ceil(722 / TERRAIN_TIN_MAX_TRIS_PER_CLUSTER)); // 6
  assert.equal(out.skirtClusterCount, 1);
  assert.equal(out.clusters.length, 7);
  assert.equal(out.hasNormals, true);

  let sumTris = 0;
  for (const c of out.clusters) {
    assert.ok(c.triangleCount >= 1 && c.triangleCount <= TERRAIN_TIN_MAX_TRIS_PER_CLUSTER);
    assert.ok(c.boundRadius > 0 && Number.isFinite(c.boundRadius));
    assert.ok(c.enuMin[0] < c.enuMax[0] && c.enuMin[1] < c.enuMax[1] && c.enuMin[2] < c.enuMax[2]);
    if (c.isSkirt) {
      assert.equal(c.coneCutoff, 1);
    } else {
      assert.ok(c.coneCutoff >= 0 && c.coneCutoff <= 1);
      const axisLen = Math.hypot(c.coneAxis[0], c.coneAxis[1], c.coneAxis[2]);
      assert.ok(Math.abs(axisLen - 1) < 1e-4);
    }
    sumTris += c.triangleCount;
  }
  assert.equal(sumTris, 724);
});

test('clusterizeTerrainTin synthesizes valid unit geodetic normals when normalMode is none', () => {
  const mesh = createSyntheticIrregularTin(9, false);
  const out = clusterizeTerrainTin(mesh, Ellipsoid.WGS84);
  assert.equal(out.hasNormals, false);
  for (let v = 0; v < out.vertexCount; v++) {
    const base = v * TERRAIN_TIN_VERTEX_FLOATS;
    const len = Math.hypot(out.vertexData[base + 4]!, out.vertexData[base + 5]!, out.vertexData[base + 6]!);
    assert.ok(Math.abs(len - 1) < 1e-4);
  }
});

test('clusterizeTerrainTin spatially splits multi-edge skirts into compact <=32-tri clusters', () => {
  const gridN = 20;
  const base = createSyntheticIrregularTin(gridN, true);
  // Build a tile with 40 skirt quads (80 skirt tris) split cleanly across west (u=0) and east (u=1) edges.
  const surfVerts = base.surfaceVertexCount;
  const edgeSkirtQuads = 20;
  const skirtVerts = (edgeSkirtQuads + 1) * 2;
  const totalVerts = surfVerts + skirtVerts;
  const vertices = new Float32Array(totalVerts * 5);
  vertices.set(base.vertices.subarray(0, surfVerts * 5), 0);
  const heights = new Float32Array(totalVerts);
  heights.set(base.heights.subarray(0, surfVerts), 0);
  const up = Ellipsoid.WGS84.geodeticSurfaceNormal(
    new Cartesian3(base.center[0], base.center[1], base.center[2]),
    new Cartesian3()
  );
  // West edge vertices (col=0) and east edge vertices (col=gridN-1)
  const skirtTris: number[] = [];
  let sv = surfVerts;
  for (const col of [0, gridN - 1]) {
    const startSv = sv;
    for (let r = 0; r < gridN; r++) {
      const src = r * gridN + col;
      vertices[sv * 5] = vertices[src * 5]! - up.x * 100;
      vertices[sv * 5 + 1] = vertices[src * 5 + 1]! - up.y * 100;
      vertices[sv * 5 + 2] = vertices[src * 5 + 2]! - up.z * 100;
      vertices[sv * 5 + 3] = vertices[src * 5 + 3]!;
      vertices[sv * 5 + 4] = vertices[src * 5 + 4]!;
      sv++;
    }
    for (let r = 0; r < gridN - 1; r++) {
      const a = r * gridN + col;
      const b = (r + 1) * gridN + col;
      const sa = startSv + r;
      const sb = startSv + r + 1;
      skirtTris.push(a, b, sa, sa, b, sb);
    }
  }
  const surfIdxCount = (gridN - 1) * (gridN - 1) * 2 * 3;
  const indices = new Uint16Array(surfIdxCount + skirtTris.length);
  indices.set(base.indices.subarray(0, surfIdxCount), 0);
  indices.set(skirtTris, surfIdxCount);

  const out = clusterizeTerrainTin(
    { ...base, vertices, heights, normals: undefined, indices, surfaceVertexCount: surfVerts },
    Ellipsoid.WGS84
  );
  const skirts = out.clusters.filter((c) => c.isSkirt);
  assert.ok(skirts.length >= Math.ceil((skirtTris.length / 3) / TERRAIN_TIN_MAX_SKIRT_TRIS_PER_CLUSTER));
  for (const sc of skirts) {
    assert.ok(sc.triangleCount <= TERRAIN_TIN_MAX_SKIRT_TRIS_PER_CLUSTER);
    // Each skirt cluster stays on one side of the 4000m tile rather than spanning the full 4000m east-west width.
    assert.ok(sc.enuMax[0] - sc.enuMin[0] < 1000, `Expected compact skirt cluster E span, got ${sc.enuMax[0] - sc.enuMin[0]}`);
  }
});
