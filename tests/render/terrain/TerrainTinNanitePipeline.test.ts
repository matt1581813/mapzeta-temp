import assert from 'node:assert/strict';
import test from 'node:test';
import { Cartesian3, Cartesian4, CullingVolume, Ellipsoid, Matrix4 } from '@cesium/core';
import {
  packTerrainTinUniforms,
  TERRAIN_TIN_UNIFORM_BYTES,
} from '../../../src/render/features/terrain/TerrainTinNanitePipeline.js';
import { TERRAIN_NANITE_DEBUG_MODE_IDS } from '../../../src/shared/terrain/TerrainNaniteContract.js';

test('packTerrainTinUniforms packs eye-relative frustum planes, scaled camera, HZB reprojection and counts in 352 bytes', () => {
  const buf = new ArrayBuffer(TERRAIN_TIN_UNIFORM_BYTES);
  const f32 = new Float32Array(buf);
  const u32 = new Uint32Array(buf);
  const cam = new Cartesian3(6378137 + 8000, 0, 0);
  const plane0 = new Cartesian4(-1, 0, 0, 6378137 + 8350);
  const cv = new CullingVolume([plane0, plane0, plane0, plane0, plane0, plane0]);

  packTerrainTinUniforms(f32, u32, {
    relativeViewProjection: Matrix4.IDENTITY,
    cameraHigh: [Math.fround(cam.x), 0, 0],
    cameraLow: [cam.x - Math.fround(cam.x), 0, 0],
    cameraPositionWC: cam,
    baseColor: [0.4, 0.5, 0.4, 1],
    cullingVolume: cv,
    ellipsoid: Ellipsoid.WGS84,
    candidateCount: 412,
    debugMode: 'triangles',
    orthographic: false,
    hzbEnabled: true,
    hasImagery: true,
    prevCameraHigh: [Math.fround(cam.x - 10), 0, 0],
    prevCameraLow: [0.25, 0, 0],
  });

  // d_rte = (R + 8350) + (-1)*(R + 8000) = 350 m
  assert.ok(Math.abs(f32[31]! - 350) < 1e-3);
  assert.ok(f32[55]! > 0.002);
  assert.equal(u32[60], 412);
  assert.equal(u32[61], TERRAIN_NANITE_DEBUG_MODE_IDS.triangles);
  assert.equal(u32[62], 1);
  assert.equal(f32[64], 1);
  assert.equal(f32[84], 0.25);
  assert.equal(f32[87], 1);
});
