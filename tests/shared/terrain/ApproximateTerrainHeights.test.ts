import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Cartographic, Ellipsoid, Rectangle } from '@cesium/core';
import { GeographicTilingScheme } from '../../../src/shared/tiling/GeographicTilingScheme.js';
import {
  getApproximateTerrainHeights,
  getApproximateTerrainHeightsForTile,
  computeTileInitialHeightBounds,
} from '../../../src/shared/terrain/ApproximateTerrainHeights.js';

const scheme = new GeographicTilingScheme();

it('returns realistic approximate elevation bounds for Everest, Alps, Beijing and open ocean', () => {
  const check = (lonDeg: number, latDeg: number) => {
    const xy = scheme.positionToTileXY(Cartographic.fromDegrees(lonDeg, latDeg), 10)!;
    return getApproximateTerrainHeightsForTile(10, xy.x, xy.y);
  };

  const everest = check(86.925, 27.9881);
  assert.ok(everest.maximumHeight >= 8500 && everest.maximumHeight <= 9000, JSON.stringify(everest));

  const alps = check(11.39085, 47.27574);
  assert.ok(alps.maximumHeight >= 3000 && alps.maximumHeight <= 4500, JSON.stringify(alps));

  const beijing = check(116.4606, 39.9125);
  assert.ok(beijing.maximumHeight >= 500 && beijing.maximumHeight <= 3000, JSON.stringify(beijing));

  // Open Pacific Ocean cell (160°W, 0° covers low Pacific atolls; still well below continental ranges).
  const pacific = check(-160, 0);
  assert.ok(pacific.maximumHeight <= 200, JSON.stringify(pacific));
});

it('tightens initial TileBoundingRegion height bounds vs global [-11000, 9500] slab without clipping Everest', () => {
  const globalBounds = [-180, -85.0511, 180, 85.0511] as const;
  const globalRange = [-11000, 9500] as const;

  const beijingXY = scheme.positionToTileXY(Cartographic.fromDegrees(116.4606, 39.9125), 10)!;
  const beijingRect = scheme.tileXYToRectangle(beijingXY.x, beijingXY.y, 10);
  const beijingBounds = computeTileInitialHeightBounds(
    10,
    beijingXY.x,
    beijingXY.y,
    beijingRect,
    Ellipsoid.WGS84,
    globalBounds,
    globalRange
  );
  assert.ok(beijingBounds.maximumHeight < 3000, `Beijing upper bound tightened: ${beijingBounds.maximumHeight}`);

  const pacificXY = scheme.positionToTileXY(Cartographic.fromDegrees(-160, 0), 10)!;
  const pacificRect = scheme.tileXYToRectangle(pacificXY.x, pacificXY.y, 10);
  const pacificBounds = computeTileInitialHeightBounds(
    10,
    pacificXY.x,
    pacificXY.y,
    pacificRect,
    Ellipsoid.WGS84,
    globalBounds,
    globalRange
  );
  assert.ok(pacificBounds.maximumHeight <= 500, `Ocean upper bound tightened: ${pacificBounds.maximumHeight}`);

  const everestXY = scheme.positionToTileXY(Cartographic.fromDegrees(86.925, 27.9881), 10)!;
  const everestRect = scheme.tileXYToRectangle(everestXY.x, everestXY.y, 10);
  const everestBounds = computeTileInitialHeightBounds(
    10,
    everestXY.x,
    everestXY.y,
    everestRect,
    Ellipsoid.WGS84,
    globalBounds,
    globalRange
  );
  assert.ok(everestBounds.maximumHeight >= 8849, `Everest peak never clipped: ${everestBounds.maximumHeight}`);

  // Rectangle outside bounded source (e.g. MapLibre Alps [11, 47, 12, 48]) collapses to flat ellipsoid top.
  const outBounds = computeTileInitialHeightBounds(
    10,
    pacificXY.x,
    pacificXY.y,
    pacificRect,
    Ellipsoid.WGS84,
    [11, 47, 12, 48],
    [-10000, 9000]
  );
  assert.equal(outBounds.maximumHeight, 0);
});

it('accounts for ellipsoid chord sag on large geographic rectangles', () => {
  const rect = Rectangle.fromDegrees(0, 0, 90, 45);
  const h = getApproximateTerrainHeights(rect, Ellipsoid.WGS84);
  assert.ok(h.minimumHeight < -10000, `large rectangle includes curvature sag: ${h.minimumHeight}`);
  assert.ok(h.maximumHeight >= 4000);
});
