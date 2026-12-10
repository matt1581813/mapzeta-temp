import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Cartesian2, Cartographic, Ellipsoid, Rectangle } from '@cesium/core';
import { GeographicTilingScheme } from '../../../src/shared/tiling/GeographicTilingScheme.js';
import { WebMercatorTilingScheme } from '../../../src/shared/tiling/WebMercatorTilingScheme.js';
import {
  createTilingScheme,
  readTilingSchemeDescriptor,
} from '../../../src/shared/tiling/TilingSchemeDescriptor.js';
import { readImageryLayerConfiguration } from '../../../src/shared/protocol/ImageryProtocol.js';

/** Custom geographic roots, region and ellipsoid must survive the actual structured-clone boundary. */
it('reconstructs the full geographic entity without losing source settings', () => {
  const original = new GeographicTilingScheme({
    ellipsoid: new Ellipsoid(4000000, 4000000, 3900000),
    numberOfLevelZeroTilesX: 4,
    numberOfLevelZeroTilesY: 2,
    rectangle: new Rectangle(-1, -0.7, 1, 0.8),
  });
  const descriptor = readTilingSchemeDescriptor(structuredClone(original.configuration));
  const restored = createTilingScheme(descriptor);
  assert.ok(restored instanceof GeographicTilingScheme);
  assert.deepEqual(restored.configuration, original.configuration);
  assert.equal(restored.getNumberOfXTilesAtLevel(3), 32);
  assert.deepEqual(restored.tileXYToRectangle(2, 1, 1), original.tileXYToRectangle(2, 1, 1));
  assert.deepEqual(
    restored.positionToTileXY(new Cartographic(0.2, 0.3), 3),
    original.positionToTileXY(new Cartographic(0.2, 0.3), 3)
  );
});

/** Mercator stores exact native corners rather than reconstructing them from rounded angular extents. */
it('preserves exact custom Mercator native bounds and nondefault root dimensions', () => {
  const original = new WebMercatorTilingScheme({
    ellipsoid: new Ellipsoid(6000000, 6000000, 5900000),
    numberOfLevelZeroTilesX: 3,
    numberOfLevelZeroTilesY: 2,
    rectangleSouthwestInMeters: new Cartesian2(-9876543.125, -7654321.875),
    rectangleNortheastInMeters: new Cartesian2(8765432.625, 6543210.375),
  });
  const restored = createTilingScheme(readTilingSchemeDescriptor(structuredClone(original.configuration)));
  assert.ok(restored instanceof WebMercatorTilingScheme);
  assert.deepEqual(restored.configuration, original.configuration);
  assert.equal(restored.getNumberOfYTilesAtLevel(3), 16);
  assert.deepEqual(restored.tileXYToNativeRectangle(4, 3, 2), original.tileXYToNativeRectangle(4, 3, 2));
  assert.deepEqual(restored.tileXYToRectangle(4, 3, 2), original.tileXYToRectangle(4, 3, 2));
});

/** A wrapped geographic domain retains its original east<west representation. */
it('preserves geographic regions crossing the date line', () => {
  const original = new GeographicTilingScheme({ rectangle: new Rectangle(2, -0.5, -2, 0.5) });
  const restored = createTilingScheme(readTilingSchemeDescriptor(structuredClone(original.configuration)));
  assert.deepEqual(restored.configuration, original.configuration);
  assert.deepEqual(restored.tileXYToRectangle(0, 0, 2), original.tileXYToRectangle(0, 0, 2));
});

/** Newly received descriptors are checked before the mathematical source is created. */
it('rejects malformed wire scheme dimensions, coordinates and projection-specific fields', () => {
  const descriptor = new GeographicTilingScheme().configuration;
  for (const invalid of [
    { ...descriptor, kind: 'unknown' },
    { ...descriptor, numberOfLevelZeroTilesX: 0 },
    { ...descriptor, rectangle: [0, 1, 2, -1] },
    { ...descriptor, radii: [0, 1, 1] },
    { ...descriptor, rectangleSouthwestInMeters: [0, 0] },
  ]) {
    assert.throws(() => readTilingSchemeDescriptor(invalid), TypeError);
  }
});

/** Supplying only half of a native extent used to silently discard it. */
it('rejects an incomplete Mercator corner pair at construction', () => {
  assert.throws(
    () => new WebMercatorTilingScheme({ rectangleSouthwestInMeters: new Cartesian2(0, 0) }),
    /both/
  );
});

/** The real imagery wire reader carries the descriptor and rejects competing ellipsoid ownership. */
it('accepts structured tiling identities in imagery commands without cloning class instances', () => {
  const descriptor = new WebMercatorTilingScheme().configuration;
  const source = { type: 'url-template', url: '/{z}/{x}/{y}.png', tilingScheme: descriptor };
  const wire = readImageryLayerConfiguration({ source });
  assert.deepEqual(wire.source.tilingScheme, descriptor);
  assert.notEqual(wire.source.tilingScheme, descriptor);
  assert.throws(
    () => readImageryLayerConfiguration({ source: { ...source, ellipsoid: [6378137, 6378137, 6378137] } }),
    /owns its ellipsoid/
  );
});
