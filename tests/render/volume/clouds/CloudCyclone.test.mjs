import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Cartesian3 } from '@cesium/core';
import { readCloudConfiguration } from '../../../../src/shared/volume/Clouds.ts';
import {
  CLOUD_CYCLONE_UNIFORM_BYTES,
  decodeCloudCycloneVolume,
  expandCloudShellForCyclones,
  packCloudCycloneParameters,
} from '../../../../src/render/features/volume/clouds/CloudCycloneVolume.ts';
import { CloudEnvironment } from '../../../../src/render/features/volume/clouds/CloudEnvironment.ts';
import { CloudTextureSet } from '../../../../src/render/features/volume/clouds/CloudTextureSet.ts';

const coast = { longitudeDegrees: -55, latitudeDegrees: 22 };
const bundled = 'src/render/features/volume/clouds/assets/cyclone_cat5_384.mzcv';
const baseline =
  '.ai/subagents_tasks/2026-11-24/horizon-regional-cloud-stage1/phase-b-assets/cyclone_cat5_256.mzcv';
const origin = 'http://localhost/assets/clouds/';

test('cyclone and motion controls default, freeze and retain identity when cloned', () => {
  const defaults = readCloudConfiguration(undefined);
  assert.deepEqual(defaults.cyclones, []);
  assert.deepEqual(defaults.motion, {
    enabled: false,
    speed: 1,
    globalDriftDegreesPerSecond: 0.008,
    detailAdvectionSpeed: 1,
    cycloneSpinDegreesPerSecond: 0.8,
    timeOffsetSeconds: 0,
  });
  const north = { ...coast };
  const first = readCloudConfiguration({
    enabled: true,
    cyclones: [north, { ...coast, latitudeDegrees: -18 }],
    motion: { enabled: true, speed: 0 },
  });
  north.longitudeDegrees = 1;
  assert.deepEqual(first.cyclones[0], {
    ...coast,
    radiusMetres: 600_000,
    baseAltitudeMetres: 600,
    topAltitudeMetres: 15_000,
    rotationDegrees: 0,
    spinDegreesPerSecond: undefined,
    densityScale: 1,
    eyeClearStrength: 0.95,
    hemisphere: 'north',
    url: undefined,
  });
  assert.equal(first.cyclones[1].hemisphere, 'south');
  for (const value of [first, first.cyclones, ...first.cyclones, first.motion]) {
    assert.ok(Object.isFrozen(value));
  }
  assert.equal(readCloudConfiguration(structuredClone(first), first), first);
  const next = readCloudConfiguration(
    { ...first, motion: { ...first.motion, timeOffsetSeconds: -1000000 } },
    first
  );
  assert.equal(next.cyclones, first.cyclones);
  assert.equal(next.motion.timeOffsetSeconds, -1000000);
});

test('cyclone and motion receiving boundaries reject out-of-range, conflicting and executable data', () => {
  let getterCalls = 0;
  const executable = {
    get radiusMetres() {
      getterCalls++;
      return 600_000;
    },
  };
  const getterArray = Object.defineProperty([], 0, { get: () => getterCalls++ });
  for (const cyclones of [null, {}, getterArray, new Array(1), Array(5).fill(coast)]) {
    assert.throws(() => readCloudConfiguration({ cyclones }), TypeError);
  }
  for (const patch of [
    executable,
    { unknown: 0 },
    { longitudeDegrees: -181 },
    { latitudeDegrees: Infinity },
    { latitudeDegrees: -86 },
    { radiusMetres: 49000 },
    { baseAltitudeMetres: 99 },
    { baseAltitudeMetres: 2900, topAltitudeMetres: 3000 },
    { topAltitudeMetres: 22001 },
    { rotationDegrees: 361 },
    { spinDegreesPerSecond: -61 },
    { densityScale: 4.01 },
    { eyeClearStrength: -0.01 },
    { hemisphere: 'east' },
    { url: 'file:///storm.mzcv' },
  ]) {
    const entry = Object.defineProperties({ ...coast }, Object.getOwnPropertyDescriptors(patch));
    assert.throws(() => readCloudConfiguration({ cyclones: [entry] }), TypeError);
  }
  assert.throws(
    () => readCloudConfiguration({ cyclones: ['a.mzcv', 'b.mzcv'].map((url) => ({ ...coast, url })) }),
    /share a single volume URL/
  );
  for (const motion of [
    null,
    [],
    { enabled: 1 },
    { speed: -1 },
    { speed: 101 },
    { globalDriftDegreesPerSecond: -10.01 },
    { detailAdvectionSpeed: 51 },
    { timeOffsetSeconds: NaN },
    { cycloneSpinDegreesPerSecond: 61 },
    { unknown: true },
    {
      get speed() {
        getterCalls++;
        return 1;
      },
    },
  ]) {
    assert.throws(() => readCloudConfiguration({ motion }), TypeError);
  }
  assert.equal(getterCalls, 0);
});

test('both production MZCV volumes decode losslessly with the declared shape and SDF range', async () => {
  for (const [path, width, height, depth, compressed] of [
    [bundled, 384, 384, 48, 5_365_394],
    [baseline, 256, 256, 40, 2_118_688],
  ]) {
    const bytes = await readFile(path);
    assert.equal(bytes.length, compressed);
    const buffer = Uint8Array.from(bytes).buffer;
    const volume = await decodeCloudCycloneVolume(buffer);
    assert.deepEqual([volume.width, volume.height, volume.depth], [width, height, depth]);
    assert.equal(volume.data.length, width * height * depth * 4);
    assert.equal(volume.sdfMinNorm, Math.fround(-0.1));
    assert.equal(volume.sdfMaxNorm, Math.fround(0.45));
    assert.ok(volume.data.some((value, i) => i % 4 === 0 && value > 0));
    assert.ok(volume.data.some((value, i) => i % 4 === 0 && value === 0));
    await assert.rejects(decodeCloudCycloneVolume(buffer.slice(0, 50)), /truncated/);
    await assert.rejects(decodeCloudCycloneVolume(buffer.slice(0, -1)), /payload length/);
    const header = new DataView(buffer);
    header.setUint32(4, 2, true);
    await assert.rejects(decodeCloudCycloneVolume(buffer), /version/);
    header.setUint8(0, 0);
    await assert.rejects(decodeCloudCycloneVolume(buffer), /magic/);
  }
});

test('pack drives eastward motion and opposite hemisphere spin on orthonormal tangents', () => {
  const { cyclones, motion } = readCloudConfiguration({
    cyclones: [
      { longitudeDegrees: 0, latitudeDegrees: 0 },
      { longitudeDegrees: 0, latitudeDegrees: 0, hemisphere: 'south' },
    ],
    motion: {
      enabled: true,
      speed: 2,
      globalDriftDegreesPerSecond: 0.12,
      cycloneSpinDegreesPerSecond: 3,
    },
  });
  const radius = 6_360_000;
  const packed = new Float32Array(CLOUD_CYCLONE_UNIFORM_BYTES / 4);
  assert.equal(packCloudCycloneParameters(cyclones, motion, 0, radius, -0.1, 0.45, true, packed), packed);
  assert.equal(packed.byteLength, 288);
  assert.deepEqual([...packed.slice(0, 8)], [2, Math.fround(-0.1), Math.fround(0.45), 1, 0, 0, 0, 0]);
  assert.deepEqual([...packed.slice(12, 15)].map(Math.abs), [0, 1, 0]);
  assert.equal(packed[19], 1);
  assert.equal(packed[35], -1);
  assert.deepEqual([...packed.slice(20, 23)], [600, 15000, 1]);
  packCloudCycloneParameters(cyclones, motion, 5, radius, -0.1, 0.45, true, packed);
  assert.equal(packed[4], Math.fround(1.2 / 360));
  assert.equal(packed[5], Math.fround(0.012));
  assert.equal(packed[6], Math.fround(0.005));
  assert.equal(packed[7], 180);
  assert.ok(Math.abs(packed[14] - 0.5) < 1e-7);
  assert.ok(Math.abs(packed[30] + 0.5) < 1e-7);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  for (const offset of [8, 24]) {
    const axes = [0, 4, 8].map((i) => packed.subarray(offset + i, offset + i + 3));
    for (const [i, axis] of axes.entries()) {
      assert.ok(Math.abs(dot(axis, axis) - 1) < 1e-7);
      for (const other of axes.slice(i + 1)) {
        assert.ok(Math.abs(dot(axis, other)) < 1e-7);
      }
    }
  }
  const defaults = readCloudConfiguration(undefined);
  assert.equal(packCloudCycloneParameters([], defaults.motion, 5, radius, 0, 0, false, packed), packed);
  assert.ok(packed.every((value) => value === 0));
  const shell = Object.freeze({ minimumHeight: 750, maximumHeight: 11_200 });
  assert.equal(expandCloudShellForCyclones(shell, []), shell);
  assert.deepEqual(expandCloudShellForCyclones(shell, cyclones), {
    minimumHeight: 600,
    maximumHeight: 15_000,
  });
});

test('material fetch is lazy and uniform edits reuse the decoded volume', async (context) => {
  const bytes = Uint8Array.from(await readFile(bundled)).buffer;
  const requests = [];
  const volumeUrl = new URL('cyclone_cat5_384.mzcv', origin).href;
  const resources = {
    image() {
      return { promise: Promise.resolve({ width: 16, height: 8, close() {} }), cancel() {} };
    },
    fetch({ url }) {
      requests.push(url);
      const file = url.split('/').at(-1);
      const length = { 'shape.bin': 128 ** 3, 'shape_detail.bin': 32 ** 3, 'stbn.bin': 128 * 128 * 64 };
      return {
        promise: Promise.resolve(url === volumeUrl ? bytes : new ArrayBuffer(length[file])),
        cancel() {},
      };
    },
  };
  const backend = { device: { limits: { maxTextureDimension2D: 4096 } } };
  const owner = new CloudEnvironment(backend, resources, Cartesian3.ONE, origin, () => {});
  const upload = context.mock.method(CloudTextureSet, 'create', async (_backend, payload) => payload);
  const signal = new AbortController().signal;
  const empty = readCloudConfiguration({ enabled: true });
  const loaded = await owner._load(empty.assets, empty.globalMap.url, signal, owner.resolveCycloneUrl(empty));
  assert.equal(loaded.cycloneVolume, undefined);
  assert.equal(requests.length, 3);
  assert.ok(!requests.some((url) => url.endsWith('.mzcv')));
  const first = readCloudConfiguration({ enabled: true, cyclones: [coast] });
  const cycloneUrl = owner.resolveCycloneUrl(first);
  assert.equal(cycloneUrl, volumeUrl);
  const active = await owner._load(first.assets, first.globalMap.url, signal, cycloneUrl);
  assert.equal(active.cycloneVolume.width, 384);
  assert.deepEqual(
    requests.filter((url) => url.endsWith('.mzcv')),
    [volumeUrl]
  );
  const generation = {
    planetOnly: false,
    material: { assets: first.assets, globalMapUrl: first.globalMap.url, cycloneUrl },
  };
  const edited = readCloudConfiguration(
    {
      ...first,
      cyclones: [
        { ...coast, longitudeDegrees: -60, rotationDegrees: 80, densityScale: 2, hemisphere: 'south' },
      ],
      motion: { enabled: true },
    },
    first
  );
  assert.ok(owner.matchesMaterial(generation, edited));
  assert.ok(!owner.matchesMaterial(generation, empty));
  const smaller = readCloudConfiguration({
    ...first,
    cyclones: [{ ...coast, url: '/testAssets/cyclone/cyclone_cat5_256.mzcv' }],
  });
  assert.ok(!owner.matchesMaterial(generation, smaller));
  assert.equal(upload.mock.callCount(), 2);
  owner.destroy();
});
