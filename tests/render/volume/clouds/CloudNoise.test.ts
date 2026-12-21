import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLOUD_BLUE_NOISE_SIZE as LOCAL_CLOUD_BLUE_NOISE_SIZE,
  CLOUD_DETAIL_SIZE as LOCAL_CLOUD_DETAIL_SIZE,
  CLOUD_NOISE_SIZE as LOCAL_CLOUD_NOISE_SIZE,
  CLOUD_WEATHER_SIZE as LOCAL_CLOUD_WEATHER_SIZE,
  buildCloudBlueNoise64 as buildLocalBlueNoise64,
  buildCloudWeatherMap as buildLocalWeatherCoverageMap,
  cloudNoiseMipDims as localCloudNoiseMipDims,
} from '../../../../src/shared/volume/CloudNoise.js';
import {
  defaultCloudParameters as defaultLocalCloudSettings,
  cloudPresets as localCloudPresets,
  normalizeCloudParameters as normalizeLocalCloudSettings,
} from '../../../../src/shared/volume/Clouds.js';

test('4-channel 512^2 synoptic weather map produces rich R coverage, G morph type, B LCL shift, and A moisture', () => {
  const bytes = buildLocalWeatherCoverageMap();
  assert.equal(bytes.byteLength, LOCAL_CLOUD_WEATHER_SIZE * LOCAL_CLOUD_WEATHER_SIZE * 4);
  const mins = [255, 255, 255, 255];
  const maxs = [0, 0, 0, 0];
  for (let i = 0; i < bytes.length; i += 4) {
    for (let c = 0; c < 4; c++) {
      const v = bytes[i + c]!;
      if (v < mins[c]!) mins[c] = v;
      if (v > maxs[c]!) maxs[c] = v;
    }
  }
  assert.ok(maxs[0]! - mins[0]! > 120, `expected wide R coverage range, got [${mins[0]}, ${maxs[0]}]`);
  assert.ok(maxs[1]! - mins[1]! > 160, `expected wide G cloud-type range, got [${mins[1]}, ${maxs[1]}]`);
  assert.ok(maxs[2]! - mins[2]! > 80, `expected non-trivial B LCL range, got [${mins[2]}, ${maxs[2]}]`);
  assert.ok(maxs[3]! - mins[3]! > 90, `expected wide blurred moisture A range, got [${mins[3]}, ${maxs[3]}]`);
});

test('64x64 toroidal Void-and-Cluster Blue Noise has uniform [0..255] histogram across all 4 channels', () => {
  const bn = buildLocalBlueNoise64();
  assert.equal(bn.byteLength, LOCAL_CLOUD_BLUE_NOISE_SIZE * LOCAL_CLOUD_BLUE_NOISE_SIZE * 4);
  const sum = [0, 0, 0, 0];
  const bins = Array.from({ length: 4 }, () => new Uint16Array(256));
  const total = LOCAL_CLOUD_BLUE_NOISE_SIZE * LOCAL_CLOUD_BLUE_NOISE_SIZE;
  for (let i = 0; i < bn.length; i += 4) {
    for (let c = 0; c < 4; c++) {
      const value = bn[i + c]!;
      sum[c]! += value;
      bins[c]![value]! += 1;
    }
  }
  for (let c = 0; c < 4; c++) {
    for (let value = 0; value < 256; value++) {
      assert.equal(bins[c]![value], 16, 'channel ' + c + ', value ' + value);
    }
    const mean = sum[c]! / total;
    assert.ok(mean > 125 && mean < 130, `expected channel ${c} mean ~127.5, got ${mean}`);
  }
});

test('128^3 macro and 64^3 detail mip chains match exact power-of-2 halving down to 1^3', () => {
  assert.deepEqual(localCloudNoiseMipDims(LOCAL_CLOUD_NOISE_SIZE), [128, 64, 32, 16, 8, 4, 2, 1]);
  assert.deepEqual(localCloudNoiseMipDims(LOCAL_CLOUD_DETAIL_SIZE), [64, 32, 16, 8, 4, 2, 1]);
});

test('LocalCloudSettings normalizes presets and clamps out-of-range fields cleanly', () => {
  const normalized = normalizeLocalCloudSettings(
    { ...localCloudPresets.congestus, coverage: 2.5, marchSteps: 999 },
    defaultLocalCloudSettings
  );
  assert.equal(normalized.coverage, 1.0);
  assert.equal(normalized.marchSteps, 128);
  assert.equal(normalized.layerDepthMetres, localCloudPresets.congestus.layerDepthMetres);
});

test('Weather organization remains independent of coverage and wraps its bearing', () => {
  const front = normalizeLocalCloudSettings(localCloudPresets.weatherFront);
  const towers = normalizeLocalCloudSettings({ ...localCloudPresets.congestus, coverage: front.coverage });
  assert.equal(front.frontStrength, 1);
  assert.equal(towers.frontStrength, 0);
  assert.equal(towers.convectionIntensity, 1);
  assert.equal(localCloudPresets.overcast.frontStrength, 0);
  const changed = normalizeLocalCloudSettings(
    { coverage: 0.9, frontAngleDeg: -25, convectionIntensity: 2, stratiformBias: -1 },
    front
  );
  assert.equal(changed.frontStrength, 1);
  assert.equal(changed.frontAngleDeg, 335);
  assert.equal(changed.convectionIntensity, 1);
  assert.equal(changed.stratiformBias, 0);
  assert.equal(normalizeLocalCloudSettings({ frontStrength: NaN }, front).frontStrength, 1);
});

test('Preset weather seeds are distinct and inherited independently of organization', () => {
  const presets = Object.values(localCloudPresets);
  const seeds = new Set<number>();
  for (const preset of presets) {
    const base = normalizeLocalCloudSettings(preset);
    const seed = base.weatherSeed;
    assert.ok(seed !== undefined && Number.isInteger(seed) && seed >= 0 && seed <= 65535);
    assert.equal(seed, preset.weatherSeed);
    seeds.add(seed);
    const changed = normalizeLocalCloudSettings(
      { frontStrength: 0.67, frontAngleDeg: -47, convectionIntensity: 0.41, stratiformBias: 0.71 },
      base
    );
    assert.equal(changed.weatherSeed, seed);
    assert.deepEqual(normalizeLocalCloudSettings({ weatherSeed: 27 }, base), { ...base, weatherSeed: 27 });
  }
  assert.equal(seeds.size, presets.length);
});

test('A weather seed rounds and clamps independently, retaining a valid base for nonfinite input', () => {
  const base = normalizeLocalCloudSettings({ weatherSeed: 197.6 });
  assert.equal(base.weatherSeed, 198);
  assert.equal(normalizeLocalCloudSettings({ weatherSeed: NaN }, base).weatherSeed, 198);
  assert.equal(normalizeLocalCloudSettings({ weatherSeed: Infinity }, base).weatherSeed, 198);
  assert.equal(normalizeLocalCloudSettings({ weatherSeed: -1 }, base).weatherSeed, 0);
  assert.equal(normalizeLocalCloudSettings({ weatherSeed: 65536 }).weatherSeed, 65535);
  assert.equal(normalizeLocalCloudSettings({ coverage: 0.7 }).weatherSeed, defaultLocalCloudSettings.weatherSeed);
});

test('Golden rim strength and width clamp independently in [0, 2] and inherit cleanly', () => {
  assert.equal(defaultLocalCloudSettings.goldenRimStrength, 1.0);
  assert.equal(defaultLocalCloudSettings.goldenRimWidth, 1.0);
  const custom = normalizeLocalCloudSettings({ goldenRimStrength: 1.4, goldenRimWidth: 0.6 });
  assert.equal(custom.goldenRimStrength, 1.4);
  assert.equal(custom.goldenRimWidth, 0.6);
  const inherited = normalizeLocalCloudSettings({ coverage: 0.5 }, custom);
  assert.equal(inherited.goldenRimStrength, 1.4);
  assert.equal(inherited.goldenRimWidth, 0.6);
  const clamped = normalizeLocalCloudSettings({ goldenRimStrength: -0.5, goldenRimWidth: 9.0 });
  assert.equal(clamped.goldenRimStrength, 0.0);
  assert.equal(clamped.goldenRimWidth, 2.0);
  const nonFinite = normalizeLocalCloudSettings({ goldenRimStrength: NaN, goldenRimWidth: Infinity }, custom);
  assert.equal(nonFinite.goldenRimStrength, 1.4);
  assert.equal(nonFinite.goldenRimWidth, 0.6);
});
