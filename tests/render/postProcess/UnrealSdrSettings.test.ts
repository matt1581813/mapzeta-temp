import assert from 'node:assert/strict';
import { it } from 'node:test';
import { readFileSync } from 'node:fs';
import { HdrConfiguration } from '../../../src/shared/postProcess/HdrConfiguration.js';
import {
  UnrealSdrSettings,
  getUnrealManualExposure,
} from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrSettings.js';
import { referenceConfiguration } from '../../fixtures/unrealSdr/referenceConfiguration.js';
import type { OriginalUnrealOptions } from '../../fixtures/unrealSdr/referenceConfiguration.js';
const reference = JSON.parse(readFileSync('tests/fixtures/unrealSdr/fixtures.json', 'utf8')) as {
  settings: Record<string, number[]>[];
  config: { settings: OriginalUnrealOptions[] };
};

it('UE SDR: original seven native-HLSL settings retain all27vec4 fields and exact values', () => {
  const settings = new UnrealSdrSettings();
  assert.equal(reference.settings.length, 7);
  for (let index = 0; index < 7; index++) {
    settings.update(referenceConfiguration(reference.config.settings[index]!));
    const values = settings.snapshot.parameters;
    assert.equal(Object.keys(values).length, 27);
    assert.deepEqual(values, reference.settings[index]);
    assert.equal(Object.isFrozen(values), true);
    for (const value of Object.values(values)) {
      assert.equal(Object.isFrozen(value), true);
    }
  }
});
it('UE SDR: original manual camera exposure retains lens attenuation and compensation equations', () => {
  const camera = HdrConfiguration.normalize({
    unreal: { exposure: { physicalCamera: true, fStop: 4, shutterSpeed: 1024, iso: 100, compensation: 0 } },
  }).unreal.exposure;
  const manual = getUnrealManualExposure(camera);
  assert.equal(manual, 2 ** -14);
  assert.ok(
    Math.abs(getUnrealManualExposure({ ...camera, lensAttenuation: 0.65 }) / (2 ** -14 / 1.2) - 1) < 1e-12
  );
  assert.equal(getUnrealManualExposure({ ...camera, compensation: 1 }), manual * 2);
  assert.equal(getUnrealManualExposure({ ...camera, physicalCamera: false }), 1);
  const defaults = HdrConfiguration.normalize({}).unreal.exposure;
  assert.equal(defaults.physicalCamera, false);
  assert.equal(getUnrealManualExposure(defaults), 1);
});
it('UE SDR: exposure-only and unused Cesium edits preserve the real LUT parameter identity', () => {
  const configuration = new HdrConfiguration();
  const settings = new UnrealSdrSettings();
  settings.update(configuration.getSnapshot().unreal);
  const first = settings.snapshot;
  assert.equal(settings.update(configuration.getSnapshot().unreal), false);
  assert.equal(settings.snapshot, first);
  configuration.update({ unreal: { exposure: { compensation: 2 } } });
  assert.equal(settings.update(configuration.getSnapshot().unreal), true);
  const exposed = settings.snapshot;
  assert.equal(exposed.parameters, first.parameters);
  assert.equal(exposed.globalExposure, first.globalExposure * 4);
  assert.equal(exposed.usesPhysicalCamera, false);
  const seen: Array<readonly [number, boolean | undefined]> = [];
  configuration.update({ unreal: { exposure: { physicalCamera: true } } });
  assert.equal(
    settings.update(configuration.getSnapshot().unreal, (value, phys) => seen.push([value, phys])),
    true
  );
  assert.equal(settings.snapshot.usesPhysicalCamera, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]![1], true);
  const physicalExposed = settings.snapshot;
  configuration.update({ cesium: { gamma: 1 } });
  assert.equal(settings.update(configuration.getSnapshot().unreal), false);
  assert.equal(settings.snapshot, physicalExposed);
  configuration.update({ unreal: { film: { toe: 0.6 } } });
  settings.update(configuration.getSnapshot().unreal);
  assert.notEqual(settings.snapshot.parameters, first.parameters);
  assert.equal(settings.snapshot.globalExposure, physicalExposed.globalExposure);
});
it('UE SDR: all five real LUT-affecting groups replace derived parameters only at configuration changes', () => {
  const configuration = new HdrConfiguration();
  const settings = new UnrealSdrSettings();
  settings.update(configuration.getSnapshot().unreal);
  for (const patch of [
    { whiteBalance: { temperature: 3200 } },
    { film: { slope: 0.7 } },
    { colorGrading: { global: { gain: [1.1, 0.9, 1, 1] } } },
    { gamut: { blueCorrection: 0 } },
    { output: { displayGamma: 2.4 } },
  ]) {
    const previous = settings.snapshot;
    configuration.update({ unreal: patch });
    settings.update(configuration.getSnapshot().unreal);
    assert.notEqual(settings.snapshot.parameters, previous.parameters);
    assert.equal(settings.snapshot.globalExposure, previous.globalExposure);
  }
});
it('UE SDR: unrepresentable derived GPU exposure fails atomically at the configuration boundary', () => {
  const settings = new UnrealSdrSettings();
  settings.update(HdrConfiguration.normalize({}).unreal);
  const before = settings.snapshot;
  const next = HdrConfiguration.normalize({
    unreal: {
      exposure: { fStop: 1e-6, shutterSpeed: 1e-6, iso: 3e38, lensAttenuation: 3e38, compensation: 100 },
    },
  });
  assert.throws(() => settings.update(next.unreal), /exposure.*finite f32/i);
  assert.equal(settings.snapshot, before);
});
