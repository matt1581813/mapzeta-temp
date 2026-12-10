import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Cartesian2, Cartographic, GeographicProjection, Rectangle } from '@cesium/core';
import { GeographicTilingScheme } from '../../src/shared/tiling/GeographicTilingScheme.js';

// Behavioral expectations ported from the preserved original GeographicTilingSchemeSpec.
it('returns the whole geographic rectangle for one root', () => {
  const scheme = new GeographicTilingScheme({ numberOfLevelZeroTilesX: 1, numberOfLevelZeroTilesY: 1 });
  assert.deepEqual(scheme.tileXYToRectangle(0, 0, 0), scheme.rectangle);
});
it('reuses the supplied tile rectangle', () => {
  const scheme = new GeographicTilingScheme({ numberOfLevelZeroTilesX: 1 });
  const result = new Rectangle();
  assert.equal(scheme.tileXYToRectangle(0, 0, 0, result), result);
  assert.deepEqual(result, scheme.rectangle);
});
it('numbers geographic tiles from northwest and retains shared edges', () => {
  const scheme = new GeographicTilingScheme({ numberOfLevelZeroTilesX: 2, numberOfLevelZeroTilesY: 2 });
  const nw = scheme.tileXYToRectangle(0, 0, 1);
  const ne = scheme.tileXYToRectangle(1, 0, 1);
  const sw = scheme.tileXYToRectangle(0, 1, 1);
  const se = scheme.tileXYToRectangle(1, 1, 1);
  assert.equal(nw.east, ne.west);
  assert.equal(sw.east, se.west);
  assert.equal(nw.south, sw.north);
  assert.equal(ne.south, se.north);
  assert.ok(nw.north > sw.north);
  assert.ok(ne.east > nw.east);
});
it('uses the original GeographicProjection', () =>
  assert.ok(new GeographicTilingScheme().projection instanceof GeographicProjection));
it('converts radians into native degrees and reuses results', () => {
  const scheme = new GeographicTilingScheme();
  const input = new Rectangle(0.1, 0.2, 0.3, 0.4);
  const result = new Rectangle();
  assert.equal(scheme.rectangleToNativeRectangle(input, result), result);
  for (const name of ['west', 'south', 'east', 'north'] as const) {
    assert.ok(Math.abs(result[name] - (input[name] * 180) / Math.PI) < 1e-13);
  }
  assert.deepEqual(scheme.tileXYToNativeRectangle(0, 0, 0), new Rectangle(-180, -90, 0, 90));
});
it('returns undefined for positions outside a regional scheme', () => {
  const scheme = new GeographicTilingScheme({ rectangle: new Rectangle(0.1, 0.2, 0.3, 0.4) });
  for (const p of [
    new Cartographic(0.05, 0.3),
    new Cartographic(0.2, 0.1),
    new Cartographic(0.4, 0.3),
    new Cartographic(0.2, 0.5),
  ]) {
    assert.equal(scheme.positionToTileXY(p, 0), undefined);
  }
});
it('locates root and northeast child positions', () => {
  const scheme = new GeographicTilingScheme();
  assert.deepEqual(scheme.positionToTileXY(new Cartographic(-Math.PI / 2, 0), 0), new Cartesian2(0, 0));
  assert.deepEqual(
    scheme.positionToTileXY(new Cartographic((3 * Math.PI) / 4, Math.PI / 2), 1),
    new Cartesian2(3, 0)
  );
});
it('chooses southeast at shared boundaries and clamps the southeast outer corner', () => {
  const scheme = new GeographicTilingScheme();
  assert.deepEqual(scheme.positionToTileXY(new Cartographic(0, 0), 1), new Cartesian2(2, 1));
  assert.deepEqual(scheme.positionToTileXY(new Cartographic(Math.PI, -Math.PI / 2), 0), new Cartesian2(1, 0));
});
it('reuses the supplied tile-coordinate result', () => {
  const scheme = new GeographicTilingScheme();
  const result = new Cartesian2();
  assert.equal(scheme.positionToTileXY(new Cartographic((3 * Math.PI) / 4, Math.PI / 2), 1, result), result);
  assert.deepEqual(result, new Cartesian2(3, 0));
});
it('keeps a private regional rectangle after configuration capture', () => {
  const rectangle = new Rectangle(0.1, 0.2, 0.3, 0.4);
  const scheme = new GeographicTilingScheme({ rectangle });
  rectangle.east = 1;
  assert.equal(scheme.rectangle.east, 0.3);
});
