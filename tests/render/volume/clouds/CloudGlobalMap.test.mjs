import assert from 'node:assert/strict';
import test from 'node:test';
import { Cartesian3 } from '@cesium/core';
import { defaultCloudLayers, readCloudConfiguration } from '../../../../src/shared/volume/Clouds.ts';
import {
  captureCloudGlobalMapParameters,
  CLOUD_GLOBAL_MAP_UNIFORM_BYTES,
} from '../../../../src/render/features/volume/clouds/CloudGlobalMapParameters.ts';
import { captureCloudParameters } from '../../../../src/render/features/volume/clouds/CloudParameters.ts';
import { CloudEnvironment } from '../../../../src/render/features/volume/clouds/CloudEnvironment.ts';
import { CloudTextureSet } from '../../../../src/render/features/volume/clouds/CloudTextureSet.ts';

const localAssets = Object.freeze({
  weather: '/w.png',
  turbulence: '/t.png',
  shape: '/s.bin',
  detail: '/d.bin',
  stbn: '/n.bin',
});
const radii = new Cartesian3(6378137, 6378137, 6356752.314245);

test('global map capture is closed, immutable and preserves identity through worker clones', () => {
  const defaults = readCloudConfiguration(undefined);
  assert.deepEqual(defaults.globalMap, {
    enabled: true,
    url: undefined,
    channel: 'luminance',
    longitudeOffsetDegrees: 0,
    threshold: 0,
    contrast: 1,
    polarFadeStartDegrees: 90,
    polarFadeStrength: 0,
    detailBreakup: 1,
    densityScale: 1,
    crownProfile: 'original',
    localWeatherCoverage: false,
    reliefShadowStrength: 1,
    surfaceShadowStrength: 0.65,
  });
  const options = { channel: 'r', url: '/infrared.jpg', longitudeOffsetDegrees: 45 };
  const first = readCloudConfiguration({ enabled: true, globalMap: options });
  options.channel = 'g';
  assert.equal(first.globalMap.channel, 'r');
  assert.ok(Object.isFrozen(first.globalMap));
  assert.equal(readCloudConfiguration(structuredClone(first)).layers, defaultCloudLayers);
  assert.equal(readCloudConfiguration(structuredClone(first), first), first);
  const coverage = readCloudConfiguration({ ...first, coverage: 0.8 }, first);
  assert.equal(coverage.globalMap, first.globalMap);
  const rotation = readCloudConfiguration(
    { ...first, globalMap: { ...first.globalMap, longitudeOffsetDegrees: -45 } },
    first
  );
  assert.notEqual(rotation.globalMap, first.globalMap);
  assert.equal(rotation.layers, first.layers);
});

test('global map rejects executable data, invalid channels, URLs and nonfinite or out-of-range controls', () => {
  let getterCalls = 0;
  const bad = [
    null,
    [],
    { enabled: 'true' },
    { channel: 'a' },
    { shading: 0 },
    { url: '  ' },
    { url: null },
    { url: 'https://[' },
    { url: 'javascript:alert(1)' },
    { url: 'file:///tmp/map.png' },
    {
      get threshold() {
        getterCalls++;
        return 0;
      },
    },
    { longitudeOffsetDegrees: -361 },
    { longitudeOffsetDegrees: Infinity },
    { threshold: 1 },
    { threshold: -1e-10 },
    { contrast: 0.19 },
    { contrast: 4.01 },
    { contrast: NaN },
    { polarFadeStartDegrees: 49 },
    { polarFadeStartDegrees: 91 },
    { polarFadeStrength: 1.1 },
    { detailBreakup: -1 },
    { densityScale: -0.01 },
    { densityScale: 4.01 },
    { densityScale: NaN },
    { crownProfile: 'unknown' },
    { localWeatherCoverage: 'true' },
    { reliefShadowStrength: 2.1 },
    { surfaceShadowStrength: 1.1 },
  ];
  for (const globalMap of bad) {
    assert.throws(() => readCloudConfiguration({ globalMap }), TypeError);
  }
  assert.equal(getterCalls, 0);
  for (const url of [
    'https://example.net/clouds.jpg?time=1',
    'maps/live.png',
    'blob:https://example.net/id',
    'data:image/png;base64,AA==',
  ]) {
    assert.equal(readCloudConfiguration({ globalMap: { url } }).globalMap.url, url);
  }
});

test('global map uniform has a dedicated layout with fixed channel order and layer bounds', () => {
  const density = captureCloudParameters({ coverage: 0.5 });
  const controls = {
    longitudeOffsetDegrees: 45,
    threshold: 0.25,
    contrast: 2,
    polarFadeStartDegrees: 60,
    polarFadeStrength: 0.75,
    detailBreakup: 0.5,
    reliefShadowStrength: 1.5,
    surfaceShadowStrength: 0.5,
  };
  for (const [index, channel] of ['luminance', 'alpha', 'r', 'g', 'b', 'rgba'].entries()) {
    const { globalMap } = readCloudConfiguration({ globalMap: { ...controls, channel } });
    const bytes = captureCloudGlobalMapParameters(globalMap, true, 4096, density);
    assert.equal(bytes.byteLength, CLOUD_GLOBAL_MAP_UNIFORM_BYTES);
    assert.deepEqual(Array.from(bytes.slice(0, 12)), [
      1,
      index,
      0.125,
      0.25,
      2,
      Math.fround(Math.sin(Math.PI / 3)),
      0.75,
      0.5,
      1.5,
      0.5,
      channel === 'rgba' ? 1 : 2,
      100000,
    ]);
    assert.ok(bytes[16] < bytes[17] && bytes[17] < bytes[18] && bytes[18] < bytes[19]);
    assert.equal(bytes[20], 0.5);
    assert.equal(bytes[22], bytes[12]);
    assert.equal(bytes[23], channel === 'rgba' ? bytes[19] : 2950);
    assert.equal(captureCloudGlobalMapParameters(globalMap, true, 0, density)[0], 0);
  }
  assert.equal(density.packed.length, 96);
});

test('crown profiles survive worker capture and change only the parcel stretch and upper shear', () => {
  const density = captureCloudParameters({ coverage: 0.5 });
  const original = readCloudConfiguration({ globalMap: {} });
  const pack = (config) => captureCloudGlobalMapParameters(config.globalMap, true, 4096, density);
  const reference = pack(original);
  assert.deepEqual([...reference.slice(24, 28)], [1, 1, 0, 1]);
  const stretches = new Set();
  for (const crownProfile of ['lowDeck', 'localLift', 'rolling', 'isolatedPeaks']) {
    const cloud = readCloudConfiguration({ globalMap: { crownProfile } }, original);
    assert.equal(cloud.globalMap.crownProfile, crownProfile);
    assert.equal(readCloudConfiguration(structuredClone(cloud), cloud), cloud);
    const row = pack(cloud);
    assert.deepEqual(row.slice(0, 24), reference.slice(0, 24));
    assert.equal(row[28], reference[28]);
    assert.equal(row[29], crownProfile === 'localLift' ? Math.fround(0.70) : 0);
    assert.deepEqual(row.slice(30), reference.slice(30));
    assert.ok(row[24] > 0 && row[25] > row[24] && row[27] > row[26]);
    stretches.add(row[25]);
  }
  assert.equal(stretches.size, 4);
});

test('local weather coverage survives worker capture and only selects the resolved field', () => {
  const density = captureCloudParameters();
  const previous = readCloudConfiguration({ globalMap: { crownProfile: 'localLift' } });
  const trial = readCloudConfiguration(
    { ...previous, globalMap: { ...previous.globalMap, localWeatherCoverage: true } },
    previous
  );
  assert.equal(readCloudConfiguration(structuredClone(trial), trial), trial);
  const before = captureCloudGlobalMapParameters(previous.globalMap, true, 4096, density);
  const after = captureCloudGlobalMapParameters(trial.globalMap, true, 4096, density);
  assert.equal(before[30], 0);
  before[30] = 1;
  assert.deepEqual(after, before);
});

test('parcel density travels through worker capture independently of coverage, geometry and crown', () => {
  const density = captureCloudParameters();
  const baseline = readCloudConfiguration({ globalMap: { crownProfile: 'rolling' } });
  const pack = cloud => captureCloudGlobalMapParameters(cloud.globalMap, true, 4096, density);
  const reference = pack(baseline);
  assert.equal(reference[28], 1);
  for (const densityScale of [0, 0.25, 2, 4]) {
    const cloud = readCloudConfiguration({ globalMap: { crownProfile: 'rolling', densityScale } }, baseline);
    assert.equal(readCloudConfiguration(structuredClone(cloud), cloud), cloud);
    assert.equal(cloud.coverage, baseline.coverage);
    const values = pack(cloud);
    assert.deepEqual(values.slice(0, 28), reference.slice(0, 28));
    assert.equal(values[28], densityScale);
  }
});

test('parcel shell follows ordinary global clouds across switches to authored cloud modes', () => {
  const cloud = readCloudConfiguration({ globalMap: { channel: 'luminance' } });
  const density = captureCloudParameters({ coverage: 0.5 });
  const capture = (map, defaults, storms, sea, seaAsset, ordinary) =>
    captureCloudGlobalMapParameters(map, defaults, 4096, density, storms, sea, seaAsset, ordinary);
  const parcel = capture(cloud.globalMap, true, [], { enabled: false }, true, true);
  assert.deepEqual([parcel[10], parcel[22], parcel[23]], [2, 750, 2950]);
  for (const values of [
    capture(cloud.globalMap, true, [], { enabled: true }, true, true),
    capture(cloud.globalMap, true, [], undefined, false, false),
    capture(cloud.globalMap, false, [], undefined, false, true),
    capture({ ...cloud.globalMap, enabled: false }, true, [], undefined, false, true),
  ]) assert.notEqual(values[10], 2);
});

test('blob-worker load reuses the existing weather bitmap and loads an explicit global image third', async (context) => {
  const requests = [];
  const closed = [];
  const binLengths = [128 ** 3, 32 ** 3, 128 * 128 * 64];
  const image = (options) => {
    requests.push(options);
    return {
      promise: Promise.resolve({
        width: options.flipY ? 8 : 16,
        height: 8,
        close: () => closed.push(options.url),
      }),
      cancel() {},
    };
  };
  const fetch = (options) => {
    requests.push(options);
    const size = binLengths[[localAssets.shape, localAssets.detail, localAssets.stbn].indexOf(options.url)];
    return { promise: Promise.resolve(new ArrayBuffer(size)), cancel() {} };
  };
  const backend = { device: { limits: { maxTextureDimension2D: 4096 } } };
  const upload = context.mock.method(CloudTextureSet, 'create', async (_backend, payload) => payload);
  const owner = new CloudEnvironment(backend, { image, fetch }, radii, undefined, () => {});
  const signal = new AbortController().signal;
  const configuration = readCloudConfiguration({ enabled: true, assets: localAssets });
  owner.admit(configuration);
  const fallback = await owner._load(configuration.assets, configuration.globalMap.url, signal);
  assert.equal(fallback.globalMap, undefined);
  assert.deepEqual(
    requests.map(({ url }) => url),
    Object.values(localAssets)
  );
  assert.deepEqual(closed, [localAssets.weather, localAssets.turbulence]);

  requests.length = 0;
  closed.length = 0;
  const custom = await owner._load(configuration.assets, '/satellite.jpg', signal);
  assert.equal(custom.globalMap.width, 16);
  assert.deepEqual(
    requests.slice(0, 3).map(({ url, flipY }) => [url, flipY]),
    [
      [localAssets.weather, true],
      [localAssets.turbulence, true],
      ['/satellite.jpg', false],
    ]
  );
  assert.deepEqual(closed, [localAssets.weather, localAssets.turbulence, '/satellite.jpg']);
  assert.equal(upload.mock.callCount(), 2);
  owner.destroy();
});
