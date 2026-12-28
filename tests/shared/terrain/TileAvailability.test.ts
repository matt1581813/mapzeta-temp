import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Rectangle } from '@cesium/core';
import { GeographicTilingScheme } from '../../../src/shared/tiling/GeographicTilingScheme.js';
import { TileAvailability } from '../../../src/shared/terrain/TileAvailability.js';

it('tracks XYZ and TMS tile availability ranges, child masks and maximum position levels accurately', () => {
  const scheme = new GeographicTilingScheme();
  const availability = new TileAvailability(scheme, 16);

  // Level 0 roots in TMS: x in [0..1], y=0
  availability.addAvailableTmsTileRange(0, 0, 0, 1, 0);
  assert.equal(availability.isTileAvailable(0, 0, 0), true);
  assert.equal(availability.isTileAvailable(0, 1, 0), true);
  assert.equal(availability.isTileAvailable(0, 2, 0), false);

  // Level 1 TMS: north-east quadrant has x in [2..3], tmsY=1 -> xyzY=0 (since ny=2, xyzY = 2 - 1 - 1 = 0)
  availability.addAvailableTmsTileRange(1, 2, 1, 3, 1);
  assert.equal(availability.isTileAvailable(1, 2, 0), true);
  assert.equal(availability.isTileAvailable(1, 3, 0), true);
  assert.equal(availability.isTileAvailable(1, 2, 1), false);
  assert.equal(availability.isTileAvailable(1, 3, 1), false);

  // Child mask for root (0, 1, 0): NW=(2,0)=bit2(4), NE=(3,0)=bit3(8), SW=(2,1)=0, SE=(3,1)=0 => 12
  assert.equal(availability.computeChildMaskForTile(0, 1, 0), 0b1100);
  assert.equal(availability.computeChildMaskForTile(0, 0, 0), 0);

  // Ingest multi-level metadata ranges from level 10 (e.g. Swisstopo Matterhorn subtree)
  availability.addAvailableRangesFromMetadata(
    11,
    [
      [{ startX: 2136, startY: 1546, endX: 2137, endY: 1547 }],
      [{ startX: 4272, startY: 3092, endX: 4275, endY: 3095 }],
    ],
    true
  );
  // Level 11 has ny=2048; tmsY 1546..1547 -> xyzY (2047-1547)..(2047-1546) = 500..501
  assert.equal(availability.isTileAvailable(11, 2136, 500), true);
  assert.equal(availability.isTileAvailable(11, 2137, 501), true);
  assert.equal(availability.isTileAvailable(11, 2135, 500), false);
  // Level 12 has ny=4096; tmsY 3092..3095 -> xyzY 1000..1003
  assert.equal(availability.isTileAvailable(12, 4272, 1000), true);
  assert.equal(availability.isTileAvailable(12, 4275, 1003), true);

  // Zermatt (7.75°E, 45.98°N) falls inside level-12 range x=[4272..4275], tmsY=[3092..3095]
  const lonRad = (7.75 * Math.PI) / 180;
  const latRad = (45.98 * Math.PI) / 180;
  assert.equal(availability.computeMaximumLevelAtPosition(lonRad, latRad), 12);

  // Southern hemisphere (10°E, -45°S) has only root level 0
  assert.equal(availability.computeMaximumLevelAtPosition((10 * Math.PI) / 180, (-45 * Math.PI) / 180), 0);
});

it('deduplicates repeated ranges and computes best available level over a rectangle', () => {
  const scheme = new GeographicTilingScheme();
  const availability = new TileAvailability(scheme, 6);
  availability.addAvailableTileRange(0, 0, 0, 1, 0);
  availability.addAvailableTileRange(1, 0, 0, 3, 1);
  // Duplicate insert should not inflate range count
  availability.addAvailableTileRange(1, 0, 0, 3, 1);
  availability.addAvailableTileRange(2, 4, 0, 5, 1);

  assert.equal(availability.getRangeCount(1), 1);
  // Whole eastern northern quadrant is covered up to level 2 on [0..90E, 0..90N]? No, level 2 x=4..5 is [0..90E], y=0..1 is [0..90N]
  const rect = Rectangle.fromDegrees(10, 10, 40, 40);
  assert.equal(availability.computeBestAvailableLevelOverRectangle(rect), 2);
  // Rectangle crossing into western hemisphere drops back to level 1 (which covers globally)
  const crossRect = Rectangle.fromDegrees(-10, 10, 40, 40);
  assert.equal(availability.computeBestAvailableLevelOverRectangle(crossRect), 1);
});
