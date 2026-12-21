import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cloudPresets,
  defaultCloudConfiguration,
  readCloudConfiguration,
  validateCloudPipeline,
} from '../../../src/shared/volume/Clouds.js';
import { EnvironmentConfiguration } from '../../../src/shared/environment/EnvironmentConfiguration.js';

test('readCloudConfiguration defaults to disabled cloud baseline', () => {
  const cfg = readCloudConfiguration(undefined);
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.preset, undefined);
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
