import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Ellipsoid, Math as CesiumMath, Rectangle } from '@cesium/core';
import {
  applyVerticalExaggeration,
  computeEffectiveTileHeightBounds,
  evaluateTerrainModifiersCpu,
  exaggerateHeightRange,
  geoToModificationPageUv,
  modificationPageUvToGeo,
  prepareTerrainSurfaceModifiers,
  readTerrainModificationsOptions,
  readTerrainUnderwaterOptions,
  rectangleIntersectsHeightModification,
  splitDoubleHighLow,
  wrapDeltaLonRad,
} from '../../../src/shared/terrain/TerrainSurfaceModifiers.js';

const wgs84 = Ellipsoid.WGS84;

function squareDeg(lon: number, lat: number, halfDeg: number): readonly (readonly [number, number])[] {
  return [
    [lon - halfDeg, lat - halfDeg],
    [lon + halfDeg, lat - halfDeg],
    [lon + halfDeg, lat + halfDeg],
    [lon - halfDeg, lat + halfDeg],
  ];
}

it('vertical exaggeration scales around relativeHeight for peaks and deep trenches', () => {
  assert.equal(applyVerticalExaggeration(1500, 1, 0), 1500);
  assert.equal(applyVerticalExaggeration(1500, 3, 500), 3500);
  assert.equal(applyVerticalExaggeration(-10900, 4, 0), -43600);
  assert.deepEqual(exaggerateHeightRange(-5000, 3000, 2, 1000), [-11000, 5000]);
  assert.deepEqual(exaggerateHeightRange(-5000, 3000, 0.2, 0), [-1000, 600]);
});

it('High/Low geographic splitting preserves sub-millimetre accuracy at 120 deg E and across dateline', () => {
  const lonA = CesiumMath.toRadians(120.123456789);
  const lonB = CesiumMath.toRadians(120.123456890);
  const [aH, aL] = splitDoubleHighLow(lonA);
  const [bH, bL] = splitDoubleHighLow(lonB);
  const diffHL = (bH - aH) + (bL - aL);
  const diffExact = lonB - lonA;
  assert.ok(Math.abs(diffHL - diffExact) * wgs84.maximumRadius < 0.001, 'sub-mm precision preserved');
  assert.ok(Math.abs(wrapDeltaLonRad(CesiumMath.toRadians(359)) - CesiumMath.toRadians(-1)) < 1e-12);
});

it('multi-scale ROI page planner separates >4x scale edits and distant sites while preserving Edit Stack order', () => {
  const mods = readTerrainModificationsOptions({
    regions: [
      {
        id: 'coarse-corridor',
        kind: 'flatten',
        order: 1,
        positionsDegrees: squareDeg(-112.1, 36.1, 0.2), // ~40 km corridor
        targetHeight: 1200,
        blendDistance: 300,
      },
      {
        id: 'fine-pit',
        kind: 'excavate',
        mode: 'relative',
        order: 2,
        positionsDegrees: squareDeg(-112.1, 36.1, 0.002), // ~400 m pit (< 1/100 scale)
        depth: 80,
        blendDistance: 30,
      },
      {
        id: 'distant-clip',
        kind: 'clip',
        order: 3,
        positionsDegrees: squareDeg(116.4, 39.9, 0.003), // Beijing
      },
    ],
  });
  const prepared = prepareTerrainSurfaceModifiers({
    ellipsoid: wgs84,
    verticalExaggeration: 2.0,
    verticalExaggerationRelativeHeight: 0,
    modifications: mods,
  });
  assert.equal(prepared.pages.length, 3);
  assert.equal(prepared.pages[0]!.order, 1);
  assert.equal(prepared.pages[1]!.order, 2);
  assert.equal(prepared.pages[2]!.order, 3);
  assert.equal(prepared.pages[0]!.hasHeightEdit, true);
  assert.equal(prepared.pages[2]!.hasClip, true);

  // Bidirectional UV <-> Geo round-trip on page 1.
  const p1 = prepared.pages[1]!;
  const lon = CesiumMath.toRadians(-112.1);
  const lat = CesiumMath.toRadians(36.1);
  const [u, v] = geoToModificationPageUv(lon, lat, p1);
  assert.ok(u > 0.45 && u < 0.55 && v > 0.45 && v < 0.55);
  const [lon2, lat2] = modificationPageUvToGeo(u, v, p1);
  assert.ok(Math.abs(lon2 - lon) < 1e-12 && Math.abs(lat2 - lat) < 1e-12);

  // Cross-LOD evaluation: coarse flatten (1200) -> fine relative excavate (-80) -> 1120 -> 2x exag -> 2240.
  const centerRes = evaluateTerrainModifiersCpu(lon, lat, 1500, prepared);
  assert.equal(centerRes.clipped, false);
  assert.ok(Math.abs(centerRes.modifiedHeight - 1120) < 1e-5);
  assert.ok(Math.abs(centerRes.effectiveHeight - 2240) < 1e-5);

  // Reverse edit order: excavate first (order 1), then coarse flatten on top (order 2) -> flatten wins!
  const reversed = prepareTerrainSurfaceModifiers({
    ellipsoid: wgs84,
    verticalExaggeration: 1,
    verticalExaggerationRelativeHeight: 0,
    modifications: readTerrainModificationsOptions({
      regions: [
        {
          id: 'early-pit',
          kind: 'excavate',
          mode: 'relative',
          order: 1,
          positionsDegrees: squareDeg(-112.1, 36.1, 0.002),
          depth: 80,
        },
        {
          id: 'later-flatten',
          kind: 'flatten',
          order: 2,
          positionsDegrees: squareDeg(-112.1, 36.1, 0.2),
          targetHeight: 1200,
        },
      ],
    }),
  });
  const revRes = evaluateTerrainModifiersCpu(lon, lat, 1500, reversed);
  assert.ok(Math.abs(revRes.modifiedHeight - 1200) < 1e-5);
});

it('evaluates cut-only excavate, inverseClip, raster heightStamp, and conservative tile bounds', () => {
  const stampVals = new Float32Array([50, 50, 50, 50]);
  const mods = readTerrainModificationsOptions({
    inverseClip: true,
    regions: [
      {
        id: 'island',
        kind: 'clip',
        order: 0,
        positionsDegrees: squareDeg(10.0, 45.0, 0.05),
      },
      {
        id: 'cut-only',
        kind: 'excavate',
        mode: 'absolute',
        order: 1,
        positionsDegrees: squareDeg(10.0, 45.0, 0.01),
        targetHeight: 900,
      },
    ],
    heightStamps: [
      {
        id: 'add-mound',
        order: 2,
        editLevel: 14,
        mode: 'add',
        rectangleDegrees: [9.995, 44.995, 10.005, 45.005],
        width: 2,
        height: 2,
        values: stampVals,
      },
    ],
  });
  const prepared = prepareTerrainSurfaceModifiers({
    ellipsoid: wgs84,
    verticalExaggeration: 1,
    verticalExaggerationRelativeHeight: 0,
    modifications: mods,
    underwater: readTerrainUnderwaterOptions({ enabled: true, seaLevel: 0, bathymetricRamp: true, contourInterval: 250 }),
  });

  const insideHigh = evaluateTerrainModifiersCpu(CesiumMath.toRadians(10.0), CesiumMath.toRadians(45.0), 1200, prepared);
  assert.equal(insideHigh.clipped, false);
  // 1200 cut to 900, then +50 stamp -> 950.
  assert.ok(Math.abs(insideHigh.modifiedHeight - 950) < 1e-5);

  const insideLow = evaluateTerrainModifiersCpu(CesiumMath.toRadians(10.0), CesiumMath.toRadians(45.0), 700, prepared);
  // Cut-only never fills valleys below 900 -> stays 700, then +50 stamp -> 750.
  assert.ok(Math.abs(insideLow.modifiedHeight - 750) < 1e-5);

  const outside = evaluateTerrainModifiersCpu(CesiumMath.toRadians(11.0), CesiumMath.toRadians(45.0), 1000, prepared);
  assert.equal(outside.clipped, true);

  const overlappingRect = Rectangle.fromDegrees(9.9, 44.9, 10.1, 45.1);
  assert.equal(rectangleIntersectsHeightModification(overlappingRect, prepared), true);
  const [bMin, bMax] = computeEffectiveTileHeightBounds(overlappingRect, 1000, 1200, prepared);
  assert.ok(bMin <= 900 && bMax >= 1250);
});

it('rejects malformed modification and underwater inputs', () => {
  assert.throws(() => readTerrainModificationsOptions({ regions: [{ id: '', kind: 'clip', positionsDegrees: squareDeg(0, 0, 1) }] }));
  assert.throws(() => readTerrainModificationsOptions({ regions: [{ id: 'a', kind: 'flatten', positionsDegrees: squareDeg(0, 0, 1) }] }));
  assert.throws(() => readTerrainModificationsOptions({ regions: [{ id: 'a', kind: 'excavate', mode: 'relative', depth: -10, positionsDegrees: squareDeg(0, 0, 1) }] }));
  assert.throws(() => readTerrainUnderwaterOptions({ maxDepth: 0 }));
});
