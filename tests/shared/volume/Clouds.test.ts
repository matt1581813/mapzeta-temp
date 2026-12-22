import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cloudPresets,
  defaultCloudConfiguration,
  readCloudConfiguration,
  resolveCloudQualityProfile,
  validateCloudPipeline,
} from '../../../src/shared/volume/Clouds.js';
import { EnvironmentConfiguration } from '../../../src/shared/environment/EnvironmentConfiguration.js';

test('readCloudConfiguration defaults to disabled cloud baseline', () => {
  const cfg = readCloudConfiguration(undefined);
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.preset, undefined);
  assert.equal(cfg.quality, 'high');
  assert.equal(cfg.coverage, defaultCloudConfiguration.coverage);
  assert.equal(cfg.goldenRimStrength, 1.0);
  assert.equal(cfg.goldenRimWidth, 1.0);
  assert.ok(Object.isFrozen(cfg));
  assert.ok(Object.isFrozen(cfg.groundAlbedo));
});

test('readCloudConfiguration applies preset base then explicit overrides cleanly', () => {
  const cfg = readCloudConfiguration({
    enabled: true,
    preset: 'congestus',
    goldenRimStrength: 1.5,
    goldenRimWidth: 1.25,
    coverage: 0.72,
  });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.preset, 'congestus');
  assert.equal(cfg.layerDepthMetres, cloudPresets.congestus.layerDepthMetres);
  assert.equal(cfg.convectionIntensity, cloudPresets.congestus.convectionIntensity);
  assert.equal(cfg.coverage, 0.72);
  assert.equal(cfg.goldenRimStrength, 1.5);
  assert.equal(cfg.goldenRimWidth, 1.25);
});

test('readCloudConfiguration rejects getters, unknown fields, and out-of-range inputs', () => {
  const withGetter = {};
  Object.defineProperty(withGetter, 'coverage', {
    enumerable: true,
    get() {
      return 0.5;
    },
  });
  assert.throws(() => readCloudConfiguration(withGetter), TypeError);
  assert.throws(() => readCloudConfiguration({ unknownField: 1 }), TypeError);
  assert.throws(() => readCloudConfiguration({ preset: 'unknownPreset' }), TypeError);
  assert.throws(() => readCloudConfiguration({ quality: 'ultra' }), TypeError);
  assert.throws(() => readCloudConfiguration({ enabled: 'yes' }), TypeError);
  assert.throws(() => readCloudConfiguration({ goldenRimStrength: -0.1 }), TypeError);
  assert.throws(() => readCloudConfiguration({ goldenRimWidth: 2.5 }), TypeError);
  assert.throws(() => readCloudConfiguration({ groundAlbedo: [1, 2] }), TypeError);
  assert.throws(() => readCloudConfiguration({ groundAlbedo: [-0.1, 0.2, 0.3] }), TypeError);
});

test('EnvironmentConfiguration normalizes clouds and toggles effectEnabled', () => {
  const env = new EnvironmentConfiguration();
  assert.equal(env.getSnapshot().clouds.enabled, false);
  env.updateCaptured(
    EnvironmentConfiguration.normalize({
      atmosphere: { enabled: true },
      clouds: { enabled: true, preset: 'fair', goldenRimStrength: 0.8 },
    })
  );
  const snap = env.getSnapshot();
  assert.equal(snap.clouds.enabled, true);
  assert.equal(snap.clouds.preset, 'fair');
  assert.equal(snap.clouds.goldenRimStrength, 0.8);
  assert.equal(env.effectEnabled, true);
});

test('validateCloudPipeline enforces atmosphere, HDR, AA mode, and volume exclusion', () => {
  const disabledEnv = EnvironmentConfiguration.normalize({});
  assert.doesNotThrow(() => validateCloudPipeline(disabledEnv, false, 'off'));

  const enabledEnv = EnvironmentConfiguration.normalize({
    atmosphere: { enabled: true },
    clouds: { enabled: true },
  });
  assert.doesNotThrow(() => validateCloudPipeline(enabledEnv, true, 'off'));
  assert.doesNotThrow(() => validateCloudPipeline(enabledEnv, true, 'taa'));

  assert.throws(() => validateCloudPipeline(enabledEnv, false, 'off'), /HDR/);
  assert.throws(() => validateCloudPipeline(enabledEnv, true, 'tsr'), /AA off or independent/);

  assert.throws(
    () =>
      validateCloudPipeline(
        {
          clouds: readCloudConfiguration({ enabled: true }),
          atmosphere: { enabled: false },
          volumes: [],
        },
        true,
        'off'
      ),
    /atmosphere/
  );
  assert.throws(
    () =>
      EnvironmentConfiguration.normalize({
        atmosphere: { enabled: false },
        clouds: { enabled: true },
      }),
    /atmosphere/
  );

  assert.throws(
    () =>
      validateCloudPipeline(
        {
          clouds: readCloudConfiguration({ enabled: true }),
          atmosphere: { enabled: true },
          volumes: [{}],
        },
        true,
        'off'
      ),
    /homogeneous volumes/
  );
});

test('resolveCloudQualityProfile resolves decoupled even internal bounds and field topologies', () => {
  const ref1440 = resolveCloudQualityProfile('reference', 2560, 1440);
  assert.equal(ref1440.internalWidth, 2560);
  assert.equal(ref1440.internalHeight, 1440);
  assert.equal(ref1440.decoupledResolution, false);
  assert.equal(ref1440.colorFormat, 'rgba32float');
  assert.equal(ref1440.useDynamicStorageScale, false);
  assert.equal(ref1440.fieldGridSize, 256);
  assert.equal(ref1440.fieldTimeSliced, false);

  const high1440 = resolveCloudQualityProfile('high', 2560, 1440);
  assert.equal(high1440.internalWidth, 960);
  assert.equal(high1440.internalHeight, 540);
  assert.equal(high1440.decoupledResolution, true);
  assert.equal(high1440.colorFormat, 'rgba16float');
  assert.equal(high1440.completeFormat, 'rgba8unorm');
  assert.equal(high1440.useDynamicStorageScale, true);
  assert.equal(high1440.fieldGridSize, 128);
  assert.equal(high1440.fieldNearSlices, 20);
  assert.equal(high1440.fieldFarSlices, 16);
  assert.equal(high1440.fieldLightingChunks, 4);
  assert.equal(high1440.fieldTimeSliced, true);

  const med1440 = resolveCloudQualityProfile('medium', 2560, 1440);
  assert.equal(med1440.internalWidth, 832);
  assert.equal(med1440.internalHeight, 468);
  assert.equal(med1440.decoupledResolution, true);
  assert.equal(med1440.fieldGridSize, 128);

  const low1440 = resolveCloudQualityProfile('low', 2560, 1440);
  assert.equal(low1440.internalWidth, 640);
  assert.equal(low1440.internalHeight, 360);
  assert.equal(low1440.decoupledResolution, true);
  assert.equal(low1440.fieldGridSize, 96);

  const high720 = resolveCloudQualityProfile('high', 1280, 720);
  assert.equal(high720.internalWidth, 960);
  assert.equal(high720.internalHeight, 540);
  assert.equal(high720.decoupledResolution, true);

  const highNative = resolveCloudQualityProfile('high', 960, 540);
  assert.equal(highNative.internalWidth, 960);
  assert.equal(highNative.internalHeight, 540);
  assert.equal(highNative.decoupledResolution, false);

  const low720 = resolveCloudQualityProfile('low', 1280, 720);
  assert.equal(low720.internalWidth, 640);
  assert.equal(low720.internalHeight, 360);
  assert.equal(low720.decoupledResolution, true);
  assert.equal(low720.fieldGridSize, 96);

  // Never upscales smaller output extents
  const lowSmall = resolveCloudQualityProfile('low', 480, 270);
  assert.equal(lowSmall.internalWidth, 480);
  assert.equal(lowSmall.internalHeight, 270);
  assert.equal(lowSmall.decoupledResolution, false);
});
