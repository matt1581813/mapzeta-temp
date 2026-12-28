import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  MAPBOX_TERRAIN_RGB_ENCODING,
  TERRARIUM_TERRAIN_RGB_ENCODING,
  MILLIMETER_TERRAIN_RGB_ENCODING,
  readTerrainHeightEncoding,
  getTerrainHeightEncodingRange,
  getTerrainHeightEncodingKey,
  decodeRgb24Height,
  decodeRgba32Height,
  encodeRgb24Height,
  encodeRgba32Height,
} from '../../../src/shared/terrain/TerrainHeightEncoding.js';

it('validates Mapbox, Terrarium (3.9 mm) and custom 1 mm RGB24 presets and exact ranges', () => {
  assert.deepEqual(getTerrainHeightEncodingRange(MAPBOX_TERRAIN_RGB_ENCODING), [-10000, 1667721.5]);

  const terrariumRange = getTerrainHeightEncodingRange(TERRARIUM_TERRAIN_RGB_ENCODING);
  assert.equal(terrariumRange[0], -32768);
  assert.ok(Math.abs(terrariumRange[1] - (32768 - 1 / 256)) < 1e-12);

  // Terrarium (R*256 + G + B/256) - 32768 is mathematically identical to base=-32768, interval=1/256.
  for (const [r, g, b] of [
    [128, 0, 0],
    [131, 144, 128],
    [162, 144, 221],
  ] as const) {
    const reference = r * 256 + g + b / 256 - 32768;
    assert.equal(decodeRgb24Height(r, g, b, TERRARIUM_TERRAIN_RGB_ENCODING), reference);
  }

  const mmRange = getTerrainHeightEncodingRange(MILLIMETER_TERRAIN_RGB_ENCODING);
  assert.equal(mmRange[0], -500);
  assert.ok(Math.abs(mmRange[1] - 16277.215) < 1e-9);
});

it('preserves sub-millimetre precision at Mount Everest (8848.862 m) with 1 mm RGB24 encoding', () => {
  const everest = 8848.862;
  const [r, g, b] = encodeRgb24Height(everest, MILLIMETER_TERRAIN_RGB_ENCODING);
  const decoded = decodeRgb24Height(r, g, b, MILLIMETER_TERRAIN_RGB_ENCODING);
  assert.ok(Math.abs(decoded - everest) < 0.001, `expected <1mm error, got ${Math.abs(decoded - everest)}`);
  assert.ok(Math.abs(decoded - everest) < 1e-9);
});

it('supports rgba32 sub-millimetre round-trips, explicit noDataCode and float32 descriptors', () => {
  const rgba32 = readTerrainHeightEncoding({
    kind: 'rgba32',
    base: -12000,
    interval: 0.0001,
    noDataCode: 0,
  });
  assert.equal(rgba32.kind, 'rgba32');
  assert.equal(Object.isFrozen(rgba32), true);
  assert.ok(Number.isNaN(decodeRgba32Height(0, 0, 0, 0, rgba32)));

  const target = 8848.8623;
  const [r, g, b, a] = encodeRgba32Height(target, rgba32);
  const decoded = decodeRgba32Height(r, g, b, a, rgba32);
  assert.ok(Math.abs(decoded - target) < 0.0001);

  const float32 = readTerrainHeightEncoding({ kind: 'float32', noDataValue: -9999 });
  assert.deepEqual(float32, { kind: 'float32', scale: 1, offset: 0, noDataValue: -9999 });

  assert.notEqual(
    getTerrainHeightEncodingKey(MAPBOX_TERRAIN_RGB_ENCODING),
    getTerrainHeightEncodingKey(TERRARIUM_TERRAIN_RGB_ENCODING)
  );
});

it('rejects string shorthands, getters, invalid intervals and unknown encoding fields', () => {
  let getterCalls = 0;
  const withGetter = {
    kind: 'rgb24',
    base: -10000,
    get interval() {
      getterCalls++;
      return 0.1;
    },
  };
  for (const invalid of [
    'terrarium',
    'mapbox',
    null,
    { kind: 'unknown' },
    { kind: 'rgb24', base: NaN, interval: 0.1 },
    { kind: 'rgb24', base: -10000, interval: 0 },
    { kind: 'rgb24', base: -10000, interval: -0.1 },
    { kind: 'rgb24', base: -10000, interval: 0.1, extra: 1 },
    { kind: 'rgba32', base: -1000, interval: 0.001, noDataCode: -1 },
    { kind: 'rgba32', base: -1000, interval: 0.001, noDataCode: 0x1_0000_0000 },
    { kind: 'float32', scale: 0 },
    withGetter,
  ]) {
    assert.throws(() => readTerrainHeightEncoding(invalid), TypeError);
  }
  assert.equal(getterCalls, 0);
});
