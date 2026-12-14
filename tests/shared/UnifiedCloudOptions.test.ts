import test from 'node:test';
import assert from 'node:assert/strict';
import { readCloudConfiguration, validateCloudPipeline } from '../../src/shared/volume/Clouds.js';
import { EnvironmentConfiguration } from '../../src/shared/environment/EnvironmentConfiguration.js';

test('clouds.unified defaults to undefined, normalizes and freezes valid input, and preserves identity', () => {
  const baseline = readCloudConfiguration(undefined);
  assert.equal(baseline.unified, undefined);

  const albedo: [number, number, number] = [0.22, 0.28, 0.34];
  const first = readCloudConfiguration({
    enabled: true,
    unified: {
      quality: 'high',
      coverage: 0.62,
      globalCloudEnabled: true,
      globalClimateDrive: true,
      detailCrispness: 0.82,
      groundAlbedo: albedo,
    },
  });
  assert.ok(first.unified !== undefined);
  assert.equal(first.unified.quality, 'high');
  assert.equal(first.unified.coverage, 0.62);
  assert.equal(first.unified.globalCloudEnabled, true);
  assert.equal(first.unified.globalClimateDrive, true);
  assert.equal(first.unified.detailCrispness, 0.82);
  assert.deepEqual(first.unified.groundAlbedo, [0.22, 0.28, 0.34]);
  const crispDefault = readCloudConfiguration({ enabled: true, unified: {} });
  assert.equal(crispDefault.unified?.detailCrispness, 0.5);
  const crispClamped = readCloudConfiguration({
    enabled: true,
    unified: { detailCrispness: 2.5 },
  });
  assert.equal(crispClamped.unified?.detailCrispness, 1.0);
  const crispFloor = readCloudConfiguration({
    enabled: true,
    unified: { detailCrispness: -0.4 },
  });
  assert.equal(crispFloor.unified?.detailCrispness, 0.0);
  assert.ok(Object.isFrozen(first.unified));
  assert.ok(Object.isFrozen(first.unified.groundAlbedo));

  // Mutating caller array must not affect captured immutable config.
  albedo[0] = 0.99;
  assert.equal(first.unified.groundAlbedo[0], 0.22);

  // Structurally equal re-capture retains the exact reference.
  const repeated = readCloudConfiguration(structuredClone(first), first);
  assert.equal(repeated, first);
  assert.equal(repeated.unified, first.unified);

  // Unrelated cloud edits preserve the unified reference identity.
  const otherChanged = readCloudConfiguration({ ...first, coverage: 0.75 }, first);
  assert.equal(otherChanged.unified, first.unified);
  assert.notEqual(otherChanged, first);

  // Removing unified switches cleanly back to legacy cloud pipeline mode.
  const cleared = readCloudConfiguration({ enabled: true }, first);
  assert.equal(cleared.unified, undefined);

  // Pipeline validation matches standard HDR + atmosphere contract.
  const env = EnvironmentConfiguration.normalize({
    atmosphere: { enabled: true },
    clouds: { enabled: true, unified: { quality: 'high' } },
  });
  validateCloudPipeline(env, true, 'off');
  validateCloudPipeline(env, true, 'taa');
  assert.throws(() => validateCloudPipeline(env, false, 'off'), /HDR/);
});

test('clouds.unified rejects null, arrays, unknown fields, getters, and invalid groundAlbedo', () => {
  let getterHits = 0;
  const withGetter = {
    get coverage(): number {
      getterHits += 1;
      return 0.5;
    },
  };
  const sparseAlbedo: unknown[] = new Array(3);
  for (const bad of [
    null,
    [],
    'high',
    42,
    { unknownField: 1 },
    withGetter,
    { groundAlbedo: 'rgb' },
    { groundAlbedo: [0.1, 0.2] },
    { groundAlbedo: [0.1, Number.NaN, 0.3] },
    { groundAlbedo: [0.1, Number.POSITIVE_INFINITY, 0.3] },
    { groundAlbedo: sparseAlbedo },
  ]) {
    assert.throws(() => readCloudConfiguration({ unified: bad }), TypeError);
  }
  assert.equal(getterHits, 0);
});

test('clouds.globalMap.layer1Url defaults to undefined, retains identity, and rejects invalid protocols', () => {
  assert.equal(readCloudConfiguration(undefined).globalMap.layer1Url, undefined);
  const first = readCloudConfiguration({
    globalMap: { url: 'state/l0.png', layer1Url: 'state/l1.png' },
  });
  assert.equal(first.globalMap.layer1Url, 'state/l1.png');
  assert.equal(readCloudConfiguration(structuredClone(first), first), first);
  for (const bad of ['', '   ', 'javascript:alert(1)', 'file:///c:/x.png', 123, null]) {
    assert.throws(() => readCloudConfiguration({ globalMap: { layer1Url: bad } }), TypeError);
    assert.throws(() => readCloudConfiguration({ globalMap: { manifestUrl: bad } }), TypeError);
  }
  const withManifest = readCloudConfiguration({
    globalMap: { manifestUrl: 'state/gfs.manifest.json', frameIndex: 2 },
  });
  assert.equal(withManifest.globalMap.manifestUrl, 'state/gfs.manifest.json');
  assert.equal(withManifest.globalMap.frameIndex, 2);
  assert.equal(readCloudConfiguration(undefined).globalMap.frameIndex, 0);
  for (const badIdx of [-1, 1.5, Number.NaN, '0', null]) {
    assert.throws(() => readCloudConfiguration({ globalMap: { frameIndex: badIdx as number } }), TypeError);
  }
});

test('clouds.highCloudManifestUrl defaults to undefined, retains identity, and rejects invalid protocols', () => {
  assert.equal(readCloudConfiguration(undefined).highCloudManifestUrl, undefined);
  const first = readCloudConfiguration({ highCloudManifestUrl: 'state/ue59_high360_manifest.json' });
  assert.equal(first.highCloudManifestUrl, 'state/ue59_high360_manifest.json');
  assert.equal(readCloudConfiguration(structuredClone(first), first), first);
  for (const bad of ['', '   ', 'javascript:alert(1)', 'file:///c:/m.json', 42, null]) {
    assert.throws(() => readCloudConfiguration({ highCloudManifestUrl: bad as string }), TypeError);
  }
});
