import test from 'node:test';
import assert from 'node:assert/strict';
import { EnvironmentConfiguration } from '../../src/shared/environment/EnvironmentConfiguration.ts';
import { readCloudConfiguration, validateCloudPipeline } from '../../src/shared/volume/Clouds.ts';
import { captureCloudParameters } from '../../src/render/features/volume/clouds/CloudParameters.ts';
import { SCENE_PROTOCOL_VERSION } from '../../src/shared/protocol/SceneProtocol.ts';

test('cloud capture is closed, immutable, disabled by default and retains unchanged dependencies', () => {
  const owner = new EnvironmentConfiguration();
  assert.equal(owner.getSnapshot().clouds.enabled, false);
  assert.equal(SCENE_PROTOCOL_VERSION, 33);
  const assets = { weather: 'w.png', turbulence: 't.png', shape: 's.bin', detail: 'd.bin', stbn: 'n.bin' },
    layers = [{ channel: 'r', altitude: 750, height: 500, densityProfile: { linearTerm: 0.7 } }];
  owner.update({ atmosphere: { enabled: true }, clouds: { enabled: true, assets, layers } });
  const first = owner.getSnapshot().clouds;
  layers[0].altitude = 0;
  assets.weather = 'changed';
  assert.equal(first.layers[0].altitude, 750);
  assert.equal(first.assets.weather, 'w.png');
  assert.ok(Object.isFrozen(first.layers[0].densityProfile));
  owner.update({ ...owner.getSnapshot(), naturalLighting: { exposureEV100: 14 } });
  assert.equal(owner.getSnapshot().clouds, first);
  owner.update({ ...owner.getSnapshot(), clouds: { ...first, coverage: 0.6 } });
  const changed = owner.getSnapshot().clouds;
  assert.equal(changed.layers, first.layers);
  assert.equal(changed.assets, first.assets);
  assert.notEqual(changed, first);
  const packed = captureCloudParameters({ ...changed, bottomRadius: 6360000 });
  assert.ok(packed.packed.every(Number.isFinite));
  assert.equal(packed.packed[63], 0.6);
});
test('cloud receiving boundary rejects null, executable fields, invalid URLs and reachable GPU arithmetic overflow', () => {
  let getters = 0;
  const getter = {
    get coverage() {
      getters++;
      return 0.3;
    },
  };
  for (const value of [
    null,
    { enabled: null },
    { coverage: null },
    { coverage: NaN },
    { coverage: -1 },
    { future: true },
    { assets: { weather: 'w' } },
    { assets: { weather: 'http://[', turbulence: 'x', shape: 'x', detail: 'x', stbn: 'x' } },
    { layers: [{ future: 0 }] },
    { layers: [{ altitude: 3e38, height: 3e38 }] },
    { layers: [{ height: 1, densityProfile: { expTerm: 0, exponent: 1000 } }] },
    { layers: [{ height: 1, densityProfile: { linearTerm: 3e38, constantTerm: 3e38 } }] },
    { layers: new Array(1) },
    getter,
  ])
    assert.throws(() => readCloudConfiguration(value), TypeError);
  assert.equal(getters, 0);
  const owner = new EnvironmentConfiguration(),
    old = owner.getSnapshot();
  assert.throws(() => owner.update({ clouds: { enabled: true } }), /atmosphere/);
  assert.equal(owner.getSnapshot(), old);
});
test('unsupported cloud HDR/AA/volume combinations reject before configuration publication', () => {
  const owner = new EnvironmentConfiguration(),
    initial = owner.getSnapshot(),
    input = { atmosphere: { enabled: true }, clouds: { enabled: true } };
  for (const [hdr, aa] of [
    [false, 'off'],
    [false, 'taa'],
    [true, 'fxaa'],
  ]) {
    assert.throws(() => owner.update(input, (_, next) => validateCloudPipeline(next, hdr, aa)));
    assert.equal(owner.getSnapshot(), initial);
    assert.equal(owner.revision, 0);
  }
  const captured = EnvironmentConfiguration.normalize(input);
  validateCloudPipeline(captured, true, 'off');
  validateCloudPipeline(captured, true, 'taa');
  assert.throws(() => validateCloudPipeline({ ...captured, volumes: [{}] }, true, 'off'), /homogeneous/);
  assert.throws(() => validateCloudPipeline({ ...captured, volumes: [{}] }, true, 'taa'), /homogeneous/);
  validateCloudPipeline(EnvironmentConfiguration.normalize({}), false, 'taa');
});

test('regional sea defaults and options are detached, frozen and identity-retained', () => {
  const defaults = readCloudConfiguration().regionalSea;
  assert.deepEqual(defaults, {
    enabled: true,
    globalMapCoupling: 1,
    densityScale: 1,
    baseAltitudeMetres: 650,
    topAltitudeMetres: 2250,
    cirrusEnabled: true,
    microShadowEnabled: true,
    sdfSkipEnabled: true,
    url: undefined,
  });
  assert.ok(Object.isFrozen(defaults));
  assert.equal(readCloudConfiguration({ regionalSea: {} }).regionalSea, defaults);
  const input = {
    enabled: false,
    globalMapCoupling: 0,
    densityScale: 4,
    baseAltitudeMetres: 3000,
    topAltitudeMetres: 3400,
    cirrusEnabled: false,
    microShadowEnabled: false,
    sdfSkipEnabled: false,
    url: 'clouds/custom.mzcs',
  };
  const captured = readCloudConfiguration({ regionalSea: input });
  assert.deepEqual(captured.regionalSea, input);
  input.topAltitudeMetres = 6000;
  assert.equal(captured.regionalSea.topAltitudeMetres, 3400);
  assert.ok(Object.isFrozen(captured.regionalSea));
  assert.equal(readCloudConfiguration(structuredClone(captured), captured), captured);
  const legacyMap = readCloudConfiguration({ ...captured, globalMap: { enabled: false } }, captured);
  assert.equal(legacyMap.regionalSea, captured.regionalSea);
});

test('regional sea rejects unknown fields, accessors, unsupported URLs and invalid dimensions', () => {
  let reads = 0;
  const accessor = {
    get enabled() {
      reads++;
      return true;
    },
  };
  for (const regionalSea of [
    null,
    { future: true },
    accessor,
    { enabled: 1 },
    { cirrusEnabled: 'yes' },
    { microShadowEnabled: null },
    { sdfSkipEnabled: 0 },
    { globalMapCoupling: 1.1 },
    { densityScale: Number.NaN },
    { densityScale: 4.1 },
    { baseAltitudeMetres: 99 },
    { baseAltitudeMetres: 3001 },
    { topAltitudeMetres: 6001 },
    { topAltitudeMetres: 799 },
    { baseAltitudeMetres: 1000, topAltitudeMetres: 1399 },
    { url: ' ' },
    { url: 'http://[' },
    { url: 'file:///regional.mzcs' },
    { url: 'javascript:alert(0)' },
  ]) {
    assert.throws(() => readCloudConfiguration({ regionalSea }), TypeError);
  }
  assert.equal(reads, 0);
  for (const url of [
    'https://example.test/cloud.mzcs',
    'http://example.test/cloud.mzcs',
    'blob:https://example.test/id',
    'data:application/octet-stream;base64,TVpDUw==',
  ]) {
    assert.equal(readCloudConfiguration({ regionalSea: { url } }).regionalSea.url, url);
  }
});
