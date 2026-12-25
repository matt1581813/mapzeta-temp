import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_LOCAL_FOG_VOLUMES,
  defaultVolumetricTyndallConfiguration,
  defaultVolumetricFogConfiguration,
  readVolumetricFogConfiguration,
  resolveVolumetricFroxelProfile,
  validateVolumetricFogPipeline,
} from '../../../src/shared/volume/VolumetricFog.js';
import { EnvironmentConfiguration } from '../../../src/shared/environment/EnvironmentConfiguration.js';

test('readVolumetricFogConfiguration defaults cleanly to disabled high baseline', () => {
  const cfg = readVolumetricFogConfiguration(undefined);
  assert.equal(cfg, defaultVolumetricFogConfiguration);
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.quality, 'high');
  assert.equal(cfg.tyndallStrength, 1.0);
  assert.equal(cfg.tyndall, defaultVolumetricTyndallConfiguration);
  assert.equal(cfg.tyndall.contrast, 1.0);
  assert.equal(cfg.tyndall.softness, 1.0);
  assert.equal(cfg.tyndall.spread, 0.32);
  assert.equal(cfg.tyndall.tint, undefined);
  assert.equal(cfg.tyndall.heightScaleMetres, 2400);
  assert.equal(cfg.tyndall.rangeMetres, 36000);
  assert.equal(cfg.tyndall.midCloudOcclusion, 0.42);
  assert.equal(cfg.localVolumes.length, 0);
});

test('readVolumetricFogConfiguration normalizes grouped tyndall options, legacy alias, and local volumes', () => {
  const cfg = readVolumetricFogConfiguration({
    enabled: true,
    quality: 'ultra',
    tyndallStrength: 1.6,
    tyndall: {
      strength: 1.85,
      contrast: 1.4,
      softness: 0.65,
      spread: 0.55,
      tint: [1.0, 0.92, 0.78],
      heightScaleMetres: 1800,
      rangeMetres: 42000,
      midCloudOcclusion: 0.25,
    },
    fogDensity: 0.00012,
    heightFalloffMetres: 900,
    baseAltitudeMetres: 150,
    anisotropy: 0.82,
    albedo: [0.98, 0.94, 0.88],
    ambientFill: 0.85,
    maxDistanceMetres: 48000,
    screenSpaceOcclusion: 0.7,
    localVolumes: [
      {
        centerWC: [6378500, 1200, -400],
        halfExtentsMetres: [1800, 1200, 260],
        density: 0.0025,
        albedo: [0.9, 0.93, 1.0],
        falloff: 0.6,
        softness: 0.85,
      },
    ],
  });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.quality, 'ultra');
  // Grouped `tyndall.strength` takes precedence over legacy top-level `tyndallStrength` and keeps alias synced.
  assert.equal(cfg.tyndallStrength, 1.85);
  assert.equal(cfg.tyndall.strength, 1.85);
  assert.equal(cfg.tyndall.contrast, 1.4);
  assert.equal(cfg.tyndall.softness, 0.65);
  assert.equal(cfg.tyndall.spread, 0.55);
  assert.deepEqual(cfg.tyndall.tint, [1.0, 0.92, 0.78]);
  assert.equal(cfg.tyndall.heightScaleMetres, 1800);
  assert.equal(cfg.tyndall.rangeMetres, 42000);
  assert.equal(cfg.tyndall.midCloudOcclusion, 0.25);
  assert.equal(cfg.localVolumes.length, 1);
  assert.equal(cfg.localVolumes[0]!.show, true);
  assert.equal(cfg.localVolumes[0]!.softness, 0.85);
  assert.deepEqual(cfg.localVolumes[0]!.halfExtentsMetres, [1800, 1200, 260]);

  // Legacy top-level `tyndallStrength` alone syncs into `cfg.tyndall.strength`.
  const legacyOnly = readVolumetricFogConfiguration({ enabled: true, tyndallStrength: 2.1 });
  assert.equal(legacyOnly.tyndallStrength, 2.1);
  assert.equal(legacyOnly.tyndall.strength, 2.1);
  assert.equal(legacyOnly.tyndall.contrast, 1.0);
});

test('readVolumetricFogConfiguration rejects getters, unknown fields, and out-of-range inputs', () => {
  assert.throws(() => readVolumetricFogConfiguration({ unknownField: 1 }), TypeError);
  assert.throws(
    () =>
      readVolumetricFogConfiguration({
        get enabled() {
          return true;
        },
      }),
    TypeError
  );
  assert.throws(() => readVolumetricFogConfiguration({ tyndallStrength: -0.1 }), TypeError);
  assert.throws(() => readVolumetricFogConfiguration({ tyndall: { unknownOpt: 1 } as never }), TypeError);
  assert.throws(() => readVolumetricFogConfiguration({ tyndall: { contrast: 2.5 } }), TypeError);
  assert.throws(() => readVolumetricFogConfiguration({ tyndall: { softness: 0.1 } }), TypeError);
  assert.throws(() => readVolumetricFogConfiguration({ tyndall: { spread: 1.2 } }), TypeError);
  assert.throws(() => readVolumetricFogConfiguration({ tyndall: { tint: [1.2, 0.9, 0.8] } }), TypeError);
  assert.throws(() => readVolumetricFogConfiguration({ tyndall: { heightScaleMetres: 100 } }), TypeError);
  assert.throws(() => readVolumetricFogConfiguration({ tyndall: { rangeMetres: 500 } }), TypeError);
  assert.throws(() => readVolumetricFogConfiguration({ tyndall: { midCloudOcclusion: -0.2 } }), TypeError);
  assert.throws(() => readVolumetricFogConfiguration({ anisotropy: 0.99 }), TypeError);
  assert.throws(
    () =>
      readVolumetricFogConfiguration({
        enabled: true,
        localVolumes: [{ centerWC: [6378137, 0, 0], halfExtentsMetres: [500, 500, 100], density: 0.001, softness: 1.5 }],
      }),
    TypeError
  );
  assert.throws(() => readVolumetricFogConfiguration({ quality: 'extreme' }), TypeError);
  const tooMany = Array.from({ length: MAX_LOCAL_FOG_VOLUMES + 1 }, () => ({
    centerWC: [6378137, 0, 0],
    halfExtentsMetres: [500, 500, 100],
    density: 0.001,
  }));
  assert.throws(() => readVolumetricFogConfiguration({ enabled: true, localVolumes: tooMany }), TypeError);
});

test('validateVolumetricFogPipeline and EnvironmentConfiguration enforce atmosphere and HDR', () => {
  const active = readVolumetricFogConfiguration({ enabled: true });
  assert.throws(() => validateVolumetricFogPipeline({ volumetricFog: active, atmosphere: { enabled: false } }, true), TypeError);
  assert.throws(() => validateVolumetricFogPipeline({ volumetricFog: active, atmosphere: { enabled: true } }, false), TypeError);
  validateVolumetricFogPipeline({ volumetricFog: active, atmosphere: { enabled: true } }, true);

  const env = EnvironmentConfiguration.normalize({
    atmosphere: { enabled: true },
    volumetricFog: { enabled: true, tyndallStrength: 1.25 },
  });
  assert.equal(env.volumetricFog.enabled, true);
  assert.equal(env.volumetricFog.tyndallStrength, 1.25);
});

test('resolveVolumetricFroxelProfile scales grid and shadow topology across all 4 tiers', () => {
  const low = resolveVolumetricFroxelProfile('low');
  const med = resolveVolumetricFroxelProfile('medium');
  const high = resolveVolumetricFroxelProfile('high');
  const ultra = resolveVolumetricFroxelProfile('ultra');
  assert.ok(low.width < med.width && med.width < high.width && high.width < ultra.width);
  assert.ok(low.depth < med.depth && med.depth < high.depth && high.depth === ultra.depth);
  assert.equal(high.width, 160);
  assert.equal(high.height, 90);
  assert.equal(high.depth, 64);
  assert.equal(high.shadowMapSize, 384);
  assert.ok(high.farShadowSpanMetres > high.shadowSpanMetres);
});
