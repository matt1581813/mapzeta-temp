import assert from 'node:assert/strict';
import test from 'node:test';
import { parseViewerOptions } from '../../src/main/parseViewerOptions.js';

/** Physical drawing dimensions must retain the requested scale instead of silently reducing resolution. */
test('applies CSS dimensions and device scale once', () => {
  const value = parseViewerOptions({}, 640, 360, 2);
  assert.deepEqual(
    [value.cssWidth, value.cssHeight, value.surface.width, value.surface.height],
    [640, 360, 1280, 720]
  );
  assert.equal(value.surface.pixelRatio, 2, 'the actual Worker descriptor must retain the LOD scale');
});

/** Explicit dimensions and scale override browser geometry. */
test('preserves explicit dimensions', () => {
  const value = parseViewerOptions({ width: 321, height: 181, pixelRatio: 1 }, 640, 360, 2);
  assert.deepEqual([value.surface.width, value.surface.height], [321, 181]);
});

/** Caller mutation is not a second configuration update. */
test('does not retain mutable caller clear-color storage', () => {
  const color: [number, number, number, number] = [0.2, 0.3, 0.4, 1];
  const value = parseViewerOptions({ clearColor: color }, 10, 10, 1);
  color[0] = 0.9;
  assert.equal(value.surface.clearColor[0], 0.2);
});

/** Invalid external sizes must not reach canvas/GPU initialization. */
test('rejects invalid dimensions and scale', () => {
  assert.throws(() => parseViewerOptions({ width: 0 }, 10, 10, 1), RangeError);
  assert.throws(() => parseViewerOptions({ height: NaN }, 10, 10, 1), RangeError);
  assert.throws(() => parseViewerOptions({ pixelRatio: Infinity }, 10, 10, 1), RangeError);
  assert.throws(() => parseViewerOptions({ width: 0.001, pixelRatio: 0.001 }, 10, 10, 1), RangeError);
});

/** JavaScript callers can supply invalid tuple shapes despite TypeScript declarations. */
test('rejects invalid color values and tuple length', () => {
  assert.throws(() => parseViewerOptions({ clearColor: [0, 0, NaN, 1] }, 10, 10, 1), RangeError);
  const invalid = { clearColor: [0, 0, 0, 1, 1] } as unknown as Parameters<typeof parseViewerOptions>[0];
  assert.throws(() => parseViewerOptions(invalid, 10, 10, 1), TypeError);
});
