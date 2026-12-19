import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LOCAL_CLOUD_NOISE_SIZE,
  LOCAL_CLOUD_WEATHER_SIZE,
  buildLocalWeatherCoverageMap,
  localCloudNoiseMipDims,
} from '../../../../src/render/features/volume/localClouds/LocalCloudNoise.js';
import {
  defaultLocalCloudSettings,
  localCloudPresets,
  normalizeLocalCloudSettings,
} from '../../../../src/render/features/volume/localClouds/LocalCloudSettings.js';

test('AllWeatherJS 512^2 coverage map produces periodic non-trivial coverage, slopes, and rain columns', () => {
  const bytes = buildLocalWeatherCoverageMap();
  assert.equal(bytes.byteLength, LOCAL_CLOUD_WEATHER_SIZE * LOCAL_CLOUD_WEATHER_SIZE * 4);
  let minR = 255;
  let maxR = 0;
  let minA = 255;
  let maxA = 0;
  for (let i = 0; i < bytes.length; i += 4) {
    const r = bytes[i]!;
    const a = bytes[i + 3]!;
    if (r < minR) minR = r;
    if (r > maxR) maxR = r;
    if (a < minA) minA = a;
    if (a > maxA) maxA = a;
  }
  assert.ok(maxR - minR > 120, `expected wide R range, got [${minR}, ${maxR}]`);
  assert.ok(maxA - minA > 90, `expected wide blurred rain-column A range, got [${minA}, ${maxA}]`);
});

test('AllWeatherJS 96^3 mip chain matches exact integer halving down to 1^3', () => {
  assert.deepEqual(localCloudNoiseMipDims(LOCAL_CLOUD_NOISE_SIZE), [96, 48, 24, 12, 6, 3, 1]);
});

test('LocalCloudSettings normalizes presets and clamps out-of-range fields cleanly', () => {
  const normalized = normalizeLocalCloudSettings(
    { ...localCloudPresets.congestus, coverage: 2.5, marchSteps: 999 },
    defaultLocalCloudSettings
  );
  assert.equal(normalized.coverage, 1.0);
  assert.equal(normalized.marchSteps, 128);
  assert.equal(normalized.layerDepthMetres, 1850);
});
