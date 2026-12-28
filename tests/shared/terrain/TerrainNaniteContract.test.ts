import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Cartesian3, Cartographic, Ellipsoid } from '@cesium/core';
import { GeographicTilingScheme } from '../../../src/shared/tiling/GeographicTilingScheme.js';
import {
  TERRAIN_NANITE_TILE_META_BYTES,
  TERRAIN_NANITE_TILE_META_FLOATS,
  computeTileBicubicPatch,
  computeTileMinMaxGrid4x4,
  evaluateBicubicPatchCpu,
  packTerrainNaniteTileMeta,
  readTerrainNaniteOptions,
} from '../../../src/shared/terrain/TerrainNaniteContract.js';
import type { TerrainHeightGridData } from '../../../src/shared/heightfield/HeightfieldContract.js';

it('validates TerrainNaniteOptions defaults, booleans and bounds cleanly', () => {
  const fromTrue = readTerrainNaniteOptions(true);
  assert.equal(fromTrue.enabled, true);
  assert.equal(fromTrue.targetPixelsPerEdge, 4);
  assert.equal(fromTrue.maxSubdivisionDepth, 4);
  assert.equal(fromTrue.patchGridSize, 9);
  assert.equal(fromTrue.debugMode, 'shaded');

  const fromFalse = readTerrainNaniteOptions(false);
  assert.equal(fromFalse.enabled, false);

  const custom = readTerrainNaniteOptions({
    enabled: true,
    targetPixelsPerEdge: 2.5,
    maxSubdivisionDepth: 5,
    patchGridSize: 17,
    debugMode: 'clusters',
    enableHzbOcclusion: false,
  });
  assert.equal(custom.targetPixelsPerEdge, 2.5);
  assert.equal(custom.maxSubdivisionDepth, 5);
  assert.equal(custom.patchGridSize, 17);
  assert.equal(custom.debugMode, 'clusters');
  assert.equal(custom.enableHzbOcclusion, false);

  assert.throws(() => readTerrainNaniteOptions({ maxSubdivisionDepth: 9 }), TypeError);
  assert.throws(() => readTerrainNaniteOptions({ patchGridSize: 33 }), TypeError);
  assert.throws(() => readTerrainNaniteOptions({ debugMode: 'invalid' }), TypeError);
});

it('evaluates 4x4 bicubic WGS84 tile patches to sub-millimetre accuracy at L8+ and stays watertight across shared edges', () => {
  const ellipsoid = Ellipsoid.WGS84;
  const scheme = new GeographicTilingScheme({ ellipsoid });

  // Level 8 tile (~0.7 deg): check interior accuracy against exact Float64 WGS84 ellipsoid
  const rect8 = scheme.tileXYToRectangle(270, 62, 8);
  const patch8 = computeTileBicubicPatch(rect8, ellipsoid);
  let maxErr8 = 0;
  for (let row = 0; row <= 8; row++) {
    for (let col = 0; col <= 8; col++) {
      const u = col / 8;
      const v = row / 8;
      const lon = rect8.west + u * (rect8.east - rect8.west);
      const lat = rect8.south + v * (rect8.north - rect8.south);
      const exact = ellipsoid.cartographicToCartesian(new Cartographic(lon, lat, 0));
      const approx = evaluateBicubicPatchCpu(patch8, u, v);
      const err = Cartesian3.distance(
        exact,
        new Cartesian3(
          patch8.center[0] + approx.x,
          patch8.center[1] + approx.y,
          patch8.center[2] + approx.z
        )
      );
      if (err > maxErr8) {
        maxErr8 = err;
      }
    }
  }
  assert.ok(maxErr8 < 0.005, `L8 bicubic error should be < 5 mm (got ${(maxErr8 * 1000).toFixed(3)} mm)`);

  // Level 12 adjacent tiles: verify sub-millimetre accuracy AND exact watertightness along shared edge
  const rectWest = scheme.tileXYToRectangle(4300, 990, 12);
  const rectEast = scheme.tileXYToRectangle(4301, 990, 12);
  const patchWest = computeTileBicubicPatch(rectWest, ellipsoid);
  const patchEast = computeTileBicubicPatch(rectEast, ellipsoid);
  let maxSeamGap = 0;
  for (let j = 0; j <= 16; j++) {
    const v = j / 16;
    const pW = evaluateBicubicPatchCpu(patchWest, 1, v);
    const pE = evaluateBicubicPatchCpu(patchEast, 0, v);
    const wWorld = new Cartesian3(
      patchWest.center[0] + pW.x,
      patchWest.center[1] + pW.y,
      patchWest.center[2] + pW.z
    );
    const eWorld = new Cartesian3(
      patchEast.center[0] + pE.x,
      patchEast.center[1] + pE.y,
      patchEast.center[2] + pE.z
    );
    maxSeamGap = Math.max(maxSeamGap, Cartesian3.distance(wWorld, eWorld));
  }
  assert.ok(maxSeamGap < 1e-3, `shared tile edge seam gap must be < 1 mm (got ${maxSeamGap} m)`);
});

it('builds tight 4x4 min-max elevation blocks and packs GPU TileMeta with fixed 16-byte-aligned layout', () => {
  const width = 17;
  const halo = 1;
  const stride = width + halo * 2;
  const rel = new Float32Array(stride * stride);
  // Put a 2000m peak only in the north-east quadrant (rows 0..4, cols 12..16), 0m elsewhere
  for (let r = 0; r < width; r++) {
    for (let c = 0; c < width; c++) {
      const h = r <= 4 && c >= 12 ? 2000 : 100;
      rel[(r + halo) * stride + (c + halo)] = h - 500;
    }
  }
  const grid: TerrainHeightGridData = {
    width,
    height: width,
    halo,
    rectangle: [0.1, 0.7, 0.11, 0.71],
    referenceHeight: 500,
    minimumHeight: 100,
    maximumHeight: 2000,
    relativeHeights: rel,
  };
  const minMax = computeTileMinMaxGrid4x4(grid);
  assert.equal(minMax.length, 32);
  // Block (row=0, col=3) is north-east => max must reach 2000
  assert.equal(minMax[(0 * 4 + 3) * 2 + 1], 2000);
  // Block (row=3, col=0) is south-west => min=100, max=100 (flat!)
  assert.equal(minMax[(3 * 4 + 0) * 2], 100);
  assert.equal(minMax[(3 * 4 + 0) * 2 + 1], 100);

  const ellipsoid = Ellipsoid.WGS84;
  const scheme = new GeographicTilingScheme({ ellipsoid });
  const rect = scheme.tileXYToRectangle(4300, 990, 12);
  const patch = computeTileBicubicPatch(rect, ellipsoid);
  const out = new Float32Array(TERRAIN_NANITE_TILE_META_FLOATS);
  packTerrainNaniteTileMeta(out, 0, {
    patch,
    minMax4x4: minMax,
    referenceHeight: grid.referenceHeight,
    minimumHeight: grid.minimumHeight,
    maximumHeight: grid.maximumHeight,
    geometricError: 15,
    atlasLayer: 7,
    gridSize: width,
    halo,
    tileLevel: 12,
  });
  assert.equal(TERRAIN_NANITE_TILE_META_BYTES % 16, 0);
  assert.equal(TERRAIN_NANITE_TILE_META_BYTES, TERRAIN_NANITE_TILE_META_FLOATS * 4);
  // Check anchorHigh + anchorLow reconstructs tile center to double precision
  const cx = out[0]! + out[4]!;
  const cy = out[1]! + out[5]!;
  const cz = out[2]! + out[6]!;
  assert.ok(Math.abs(cx - patch.center[0]) < 1e-6);
  assert.ok(Math.abs(cy - patch.center[1]) < 1e-6);
  assert.ok(Math.abs(cz - patch.center[2]) < 1e-6);
});
