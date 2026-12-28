import assert from 'node:assert/strict';
import test from 'node:test';
import { Cartesian3, Cartesian4, CullingVolume, Ellipsoid, Matrix4 } from '@cesium/core';
import {
  buildTerrainNaniteUnitPatchGeometry,
  packTerrainNaniteUniforms,
  TERRAIN_NANITE_UNIFORM_BYTES,
  terrainNaniteDebugModeToId,
} from '../../../src/render/features/terrain/TerrainNanitePipeline.js';

test('buildTerrainNaniteUnitPatchGeometry produces exact 9x9 and 17x17 surface + skirt + wireframe geometry', () => {
  const patch9 = buildTerrainNaniteUnitPatchGeometry(9);
  assert.equal(patch9.vertices.length, (81 + 36) * 4);
  assert.equal(patch9.surfaceTriangles, 128);
  assert.equal(patch9.skirtTriangles, 64);
  assert.equal(patch9.surfaceIndexCount, 128 * 3);
  assert.equal(patch9.totalIndexCount, 192 * 3);
  // Corner checks: vertex 0 = NW (0, 1, 0), vertex 8 = NE (1, 1, 0), vertex 72 = SW (0, 0, 0), vertex 80 = SE (1, 0, 0).
  assert.deepEqual(Array.from(patch9.vertices.slice(0, 3)), [0, 1, 0]);
  assert.deepEqual(Array.from(patch9.vertices.slice(8 * 4, 8 * 4 + 3)), [1, 1, 0]);
  assert.deepEqual(Array.from(patch9.vertices.slice(72 * 4, 72 * 4 + 3)), [0, 0, 0]);
  assert.deepEqual(Array.from(patch9.vertices.slice(80 * 4, 80 * 4 + 3)), [1, 0, 0]);
  // Skirt vertices carry isSkirtFlag === 1.
  assert.equal(patch9.vertices[81 * 4 + 2], 1);
  // Deduplicated wireframe line-list for 8x8 surface grid: 8*9 horizontal + 9*8 vertical + 64 diagonals = 208 unique edges = 416 indices.
  assert.equal(patch9.wireframeIndices.length, 416);

  const patch17 = buildTerrainNaniteUnitPatchGeometry(17);
  assert.equal(patch17.vertices.length, (289 + 68) * 4);
  assert.equal(patch17.surfaceTriangles, 512);
  assert.equal(patch17.skirtTriangles, 128);
  assert.equal(patch17.totalIndexCount, 640 * 3);
  assert.ok(patch17.wireframeIndices.length > 0 && patch17.wireframeIndices.length % 2 === 0);
});

test('packTerrainNaniteUniforms encodes eye-relative frustum planes, scaled camera, HZB reprojection and counters in 384 bytes', () => {
  const buf = new ArrayBuffer(TERRAIN_NANITE_UNIFORM_BYTES);
  const f32 = new Float32Array(buf);
  const u32 = new Uint32Array(buf);
  const cam = new Cartesian3(6378137 + 10000, 0, 0);
  const plane0 = new Cartesian4(-1, 0, 0, 6378137 + 10500);
  const cv = new CullingVolume([plane0, plane0, plane0, plane0, plane0, plane0]);

  packTerrainNaniteUniforms(f32, u32, {
    relativeViewProjection: Matrix4.IDENTITY,
    cameraHigh: [Math.fround(cam.x), 0, 0],
    cameraLow: [cam.x - Math.fround(cam.x), 0, 0],
    cameraPositionWC: cam,
    baseColor: [0.5, 0.6, 0.7, 1.0],
    cullingVolume: cv,
    ellipsoid: Ellipsoid.WGS84,
    errorScalePx: 950,
    targetTriangleEdgePixels: 4.0,
    patchSegments: 8,
    maxSubdivisionDepth: 4,
    seedCount: 14,
    debugMode: 'lod',
    surfaceIndexCount: 576,
    wireframeIndexCount: 416,
    orthographic: false,
    hzbEnabled: true,
    hasImagery: true,
    passPhase: 1,
    prevCameraLow: [0.5, 0, 0],
  });

  // Eye-relative plane distance: d_rte = d + n·cam = (R+10500) + (-1)*(R+10000) = 500 m.
  assert.ok(Math.abs(f32[28]! - -1) < 1e-6);
  assert.ok(Math.abs(f32[31]! - 500) < 1e-3);
  // Scaled camera magnitude^2 - 1 > 0 above ellipsoid surface.
  assert.ok(f32[55]! > 0.002);
  // LOD params and u32 counters.
  assert.equal(f32[60], 950);
  assert.equal(f32[61], 4.0);
  assert.equal(f32[62], 8);
  assert.equal(f32[63], 4);
  assert.equal(u32[64], 14);
  assert.equal(u32[65], terrainNaniteDebugModeToId('lod'));
  assert.equal(u32[66], 576);
  assert.equal(u32[67], 416);
  // HZB reprojection, passPhase & hasImagery flags.
  assert.equal(f32[68], 1);
  assert.equal(f32[88], 0.5);
  assert.equal(u32[92], 1);
  assert.equal(u32[93], 1);
  assert.equal(u32[95], 1);
});
