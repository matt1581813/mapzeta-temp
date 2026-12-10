import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { decodeWeatherVolume } from '../../../src/resource/loaders/WeatherVolume.js';
import { WeatherVolumeLoader } from '../../../src/render/features/weather/WeatherVolumeLoader.js';
import {
  weatherVolumeMetadata,
  weatherVolumeByteLength,
  weatherVolumeHeaderBytes,
  weatherVolumeStyles,
} from '../../../src/shared/weather/WeatherVolume.js';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EnvironmentConfiguration,
  environmentRequest,
  withEnvironmentWeather,
  readEnvironmentSnapshot,
} from '../../../src/shared/environment/EnvironmentConfiguration.js';
import {
  readWeatherConfiguration,
  readWeatherZones,
  disabledWeather,
  disabledWeatherSnapshot,
  validateWeatherPipeline,
} from '../../../src/shared/weather/WeatherConfiguration.js';
import { weatherPresets, resolveWeatherMaterial } from '../../../src/shared/weather/WeatherPresets.js';
import { weatherPipelineConfig } from '../../../src/shared/weather/WeatherPipelineConfig.js';
import {
  advectWeatherZone,
  evaluateWeatherAt,
  greatCircleDistance,
  packWeatherZones,
  prepareWeatherZones,
  weatherFalloff,
  WEATHER_EARTH_RADIUS,
} from '../../../src/shared/weather/WeatherZoneMath.js';
import {
  readSceneMessage,
  readSceneReply,
  SCENE_PROTOCOL_VERSION,
} from '../../../src/shared/protocol/SceneProtocol.js';
import { WeatherSystem } from '../../../src/render/features/weather/WeatherSystem.js';
import { WeatherCacheSchedule } from '../../../src/render/features/weather/WeatherLightingCachePass.js';
const zone = {
  id: 'front',
  longitudeDegrees: 179.96,
  latitudeDegrees: 0,
  innerRadiusMetres: 3000,
  outerRadiusMetres: 9000,
  preset: 'storm' as const,
};
const air = { enabled: true };
test('all eight immutable calibrated weather presets resolve to distinct physical parameters and legal shells', () => {
  assert.deepEqual(Object.keys(weatherPresets), [
    'clear',
    'cumulus-sea',
    'cumulus-congestus',
    'stratocumulus-banks',
    'overcast',
    'rain',
    'storm',
    'cyclone',
  ]);
  assert.deepEqual(
    Object.values(weatherPresets).map((p) => p.cloudTopAltitudeMetres),
    [2600, 2880, 4800, 2450, 3300, 3900, 9900, 15000]
  );
  assert.deepEqual(
    Object.values(weatherPresets)
      .slice(1, 7)
      .map((p) => p.styleIndex),
    [0, 1, 2, 3, 4, 5]
  );
  for (const p of Object.values(weatherPresets)) {
    assert.ok(Object.isFrozen(p) && Object.isFrozen(p.spectrum));
    assert.ok(p.cloudBaseAltitudeMetres < p.cloudTopAltitudeMetres);
  }
  assert.equal(weatherPresets.clear.cloudCoverage, 0);
  assert.equal(weatherPresets.storm.albedo, 0.976);
});
test('weather configuration detaches nested state and rejects accessors, sparse arrays, nonfinite and invalid domains', () => {
  const velocity = [4, 5];
  const config = readWeatherConfiguration({
    enabled: true,
    zones: [{ ...zone, driftVelocityEnu: velocity, overrides: { wind: { directionDegrees: 359.9 } } }],
  });
  velocity[0] = 42;
  assert.equal(config.zones[0]!.driftVelocityEnu![0], 4);
  assert.ok(Object.isFrozen(config.zones[0]!.overrides!.wind));
  let invoked = 0;
  for (const input of [
    null,
    { wind: null },
    { pressure: 0 },
    { preset: 'snow' },
    { wind: { directionDegrees: 360 } },
    { cloudCoverage: NaN },
    { quality: 'auto' },
    { cloudTopAltitudeMetres: 900, cloudBaseAltitudeMetres: 1000 },
    { precipitationRateMmHr: 121 },
    { zones: [zone, zone] },
    { zones: new Array(1) },
    { zones: Array.from({ length: 9 }, (_, i) => ({ ...zone, id: String(i) })) },
    { zones: [{ ...zone, outerRadiusMetres: 3000 }] },
    { lightning: { activity: Infinity } },
    {
      get enabled() {
        invoked++;
        return true;
      },
    },
    { assetBaseUrl: 'blob:invalid' },
  ]) {
    assert.throws(() => readWeatherConfiguration(input), TypeError);
  }
  assert.equal(invoked, 0);
});
test('weather controls shape at the external boundary and normalized requests survive both clone boundaries', () => {
  for (const clouds of [{ layers: [] }, { coverage: 0.3 }]) {
    assert.throws(
      () => EnvironmentConfiguration.normalize({ atmosphere: air, weather: { enabled: true }, clouds }),
      /controls clouds.layers and clouds.coverage/
    );
    const manual = EnvironmentConfiguration.normalize({ atmosphere: air, clouds });
    assert.throws(
      () => withEnvironmentWeather(manual, readWeatherConfiguration({ enabled: true })),
      /controls/
    );
  }
  assert.throws(() => EnvironmentConfiguration.normalize({ weather: { enabled: true } }), /atmosphere/);
  const env = EnvironmentConfiguration.normalize({
    atmosphere: air,
    weather: { enabled: true, preset: 'rain' },
    clouds: { globalMap: { url: 'clouds.jpg' }, cyclones: [] },
  });
  assert.throws(() => validateWeatherPipeline(env, false), /HDR/);
  assert.equal(env.clouds.globalMap.url, 'clouds.jpg');
  assert.deepEqual(EnvironmentConfiguration.normalize(structuredClone(environmentRequest(env))), env);
  assert.deepEqual(
    readEnvironmentSnapshot({ requested: structuredClone(env), revision: 1, status: 'preparing' }).requested,
    env
  );
});
test('disabled weather preserves legacy layers, coverage, cloud assets and atmosphere including their admission rules', () => {
  const base = {
    atmosphere: air,
    clouds: { enabled: true, coverage: 0.39, layers: [{ channel: 'r', altitude: 950, height: 1350 }] },
  };
  const prior = EnvironmentConfiguration.normalize(base);
  const disabled = EnvironmentConfiguration.normalize(
    { ...base, weather: { enabled: false, preset: 'storm', zones: [zone] } },
    prior
  );
  assert.strictEqual(disabled.clouds, prior.clouds);
  assert.deepEqual(disabled.atmosphere, prior.atmosphere);
  assert.doesNotThrow(() => validateWeatherPipeline(disabled, false));
  assert.equal(disabledWeather.enabled, false);
});
test('great-circle blending crosses the antimeridian, has smooth endpoints and drifts on the sphere', () => {
  const m = resolveWeatherMaterial(weatherPresets.clear, {});
  const zones = prepareWeatherZones([{ ...zone, driftVelocityEnu: [20, 0] }], m, 0);
  const out = new Float64Array(2);
  const tau = (Math.PI * WEATHER_EARTH_RADIUS) / 180;
  assert.ok(Math.abs(greatCircleDistance(179.5, 0, -179.5, 0) - tau) < 1e-6);
  advectWeatherZone(zones[0]!.options, tau / 20, out);
  assert.ok(Math.abs(out[0]! + 179.04) < 1e-9);
  assert.deepEqual([weatherFalloff(1, 3, 9), weatherFalloff(6, 3, 9), weatherFalloff(10, 3, 9)], [1, 0.5, 0]);
  const center = evaluateWeatherAt(-179.04, 0, 10, m, zones, tau / 20);
  assert.equal(center.precipitationRateMmHr, weatherPresets.storm.precipitationRateMmHr);
  assert.equal(center.windSpeedMetresPerSecond, 21);
  assert.equal(evaluateWeatherAt(-179.04, 0, 11500, m, zones, tau / 20).windSpeedMetresPerSecond, 33.6);
  assert.equal(evaluateWeatherAt(0, 0, 0, m, zones, 0).cloudCoverage, 0);
  const table = new Float32Array(128);
  packWeatherZones(zones, tau / 20, table);
  assert.equal(table.byteLength, 512);
  assert.ok(Math.abs((Math.atan2(table[1]!, table[0]!) * 180) / Math.PI + 179.04) < 1e-6);
  assert.equal(table[6], 9900);
});
test('v31 command and state publications round-trip through structured clone and reject malformed RPC payloads', () => {
  assert.equal(SCENE_PROTOCOL_VERSION, 32);
  const envelope = { version: SCENE_PROTOCOL_VERSION, requestId: 1 };
  const commands = [
    {
      type: 'configureWeather',
      configuration: { enabled: true, assetBaseUrl: 'https://example.org/clouds/' },
    },
    { type: 'setWeatherPreset', preset: 'storm', overrides: { visibilityMetres: 5000 } },
    {
      type: 'transitionWeather',
      target: { preset: 'rain' },
      options: { durationSeconds: 4, easing: 'linear' },
    },
    { type: 'setWeatherZones', zones: [zone] },
    { type: 'upsertWeatherZone', zone },
    { type: 'removeWeatherZone', id: 'front' },
    { type: 'setWeatherQuality', quality: 'reference' },
    { type: 'queryWeatherAt', longitudeDegrees: 0, latitudeDegrees: 45 },
    {
      type: 'triggerLightning',
      request: { kind: 'ic', longitudeDegrees: 40, latitudeDegrees: 45, strokes: 2 },
    },
  ];
  for (const op of commands) {
    const decoded = readSceneMessage({ ...envelope, ...op });
    assert.deepEqual(readSceneMessage(structuredClone(decoded)), decoded);
  }
  for (const op of [
    { type: 'setWeatherPreset', preset: 'snow' },
    { type: 'queryWeatherAt', longitudeDegrees: 190, latitudeDegrees: 0 },
    { type: 'transitionWeather', target: { preset: 'clear' }, options: { durationSeconds: -1 } },
    {
      type: 'triggerLightning',
      request: { kind: 'cg', latitudeDegrees: 0, longitudeDegrees: 0, strokes: 1.5 },
    },
  ]) {
    assert.throws(() => readSceneMessage({ ...envelope, ...op }), TypeError);
  }
  assert.throws(() => readSceneMessage({ ...envelope, version: 29, type: 'inspect' }));
  const published = { type: 'weatherState', weather: disabledWeatherSnapshot };
  assert.deepEqual(readSceneReply(structuredClone(published)), published);
  assert.throws(() =>
    readSceneReply({ ...published, weather: { ...published.weather, transitionProgress: 1.1 } })
  );
});
test('reference and realtime use different physical pipelines and preserve full precision distance and statistics contracts', () => {
  const a = weatherPipelineConfig('realtime');
  const b = weatherPipelineConfig('reference');
  assert.equal(a.densityContextDims.reduce((n, v) => n * v, 1) * 8, 4 * 1024 ** 2);
  assert.equal(a.lightingCacheSliceFrames, 8);
  assert.equal(a.lightingDirtySunAngleDeg, 0.25);
  assert.equal(a.maxOccupiedSteps, 14);
  assert.equal(a.microShadowStepMetres, 40);
  assert.equal(a.earlyStopT, 0.015);
  assert.equal(a.cloudBufferFormat, 'rgba16float');
  assert.equal(b.solarLightingMode, 'per-step-neural');
  assert.deepEqual(b.densityContextDims, [384, 384, 128]);
  assert.equal(b.lightingCacheDims, undefined);
});
test('Scene clock interpolates, interrupts a transition at actual current values and preserves zone epochs across edits', () => {
  const system = new WeatherSystem();
  system.advance(400);
  system.configure(readWeatherConfiguration({ enabled: true, preset: 'clear' }));
  const change = system.requested({
    type: 'transitionWeather',
    target: { preset: 'overcast' },
    options: { durationSeconds: 10 },
  });
  system.configure(change, { durationSeconds: 10, easing: 'linear' });
  system.advance(405);
  assert.equal(system.transitionProgress, 0.5);
  assert.equal(system.queryAt(0, 0, 0).cloudCoverage, 0.485);
  system.configure(system.requested({ type: 'setWeatherQuality', quality: 'reference' }), undefined, true);
  system.advance(410);
  assert.equal(system.transitionProgress, 1);
  assert.equal(system.queryAt(0, 0, 0).cloudCoverage, 0.97);
  system.configure(
    system.requested({ type: 'upsertWeatherZone', zone: { ...zone, driftVelocityEnu: [10, 0] } })
  );
  system.advance(415);
  const epoch = system.zones[0]!.originSeconds;
  system.configure(
    system.requested({
      type: 'setWeatherZones',
      zones: readWeatherZones([{ ...zone, driftVelocityEnu: [10, 0], outerRadiusMetres: 12000 }]),
    })
  );
  assert.equal(system.zones[0]!.originSeconds, epoch);
  const a = system.snapshot('ready', undefined, 0, 0, 0, 1, 20);
  assert.equal(system.snapshot('ready', undefined, 0, 0, 0, 1, 30), a);
});
test('submitted four-slice batches converge in eight frames, rejected work retries and continuous dirtiness never starves upper slices', () => {
  const schedule = new WeatherCacheSchedule(32, 4);
  schedule.encoded(true, true);
  schedule.settle(false);
  assert.equal(schedule.firstSlice, 0);
  assert.equal(schedule.densityDirty, true);
  for (let i = 0; i < 8; i++) {
    assert.equal(schedule.firstSlice, 4 * i);
    schedule.encoded(schedule.densityDirty, true);
    schedule.settle(true);
  }
  for (let i = 0; i < 64; i++) {
    assert.equal(schedule.densityDirty, false);
    assert.equal(schedule.slicesRemaining, 0);
    schedule.encoded(false, false);
    schedule.settle(true);
  }
  for (let i = 0; i < 8; i++) {
    schedule.invalidate(false);
    assert.equal(schedule.firstSlice, 4 * i);
    schedule.encoded(false, true);
    schedule.settle(true);
  }
  schedule.invalidate(true);
  assert.equal(schedule.densityDirty, true);
});

test('an interrupted timed transition retains both visible weights until the retiring volume reaches zero', () => {
  const weather = new WeatherSystem();
  const linear = { durationSeconds: 10, easing: 'linear' } as const;
  const change = (preset: 'rain' | 'storm' | 'cumulus-sea') =>
    weather.configure(readWeatherConfiguration({ enabled: true, preset }), linear);
  weather.configure(readWeatherConfiguration({ enabled: true, preset: 'cumulus-sea' }));
  weather.advance(0);
  change('rain');
  weather.advance(4);
  assert.equal(weather.atlasWeight, 0.4);
  change('cumulus-sea');
  assert.equal(weather.fromStyle, 4);
  assert.equal(weather.toStyle, 0);
  assert.equal(weather.atlasWeight, 0.6);
  weather.advance(5);
  assert.ok(Math.abs(weather.atlasWeight - 0.64) < 1e-9);
  assert.ok(weather.needsVolumeHandoff(5));
  weather.configure(readWeatherConfiguration({ enabled: true, preset: 'storm' }), linear, false, true);
  let publications = 0;
  weather.advance(25);
  assert.ok(Math.abs(weather.atlasWeight - 0.64) < 1e-9);
  weather.activateVolumes(() => {
    publications++;
  });
  weather.advance(27);
  assert.equal(weather.toStyle, 0);
  assert.ok(weather.atlasWeight > 0.64);
  assert.equal(publications, 0);
  weather.advance(28);
  assert.equal(publications, 1);
  assert.equal(weather.fromStyle, 0);
  assert.equal(weather.toStyle, 5);
  assert.ok(weather.atlasWeight > 0 && weather.atlasWeight < 0.1);
  weather.advance(35);
  assert.equal(weather.atlasWeight, 1);
  assert.equal(publications, 1);
});

const weatherAssets = 'src/render/features/volume/clouds/assets/weather/';
async function volumeFile(style: number): Promise<ArrayBuffer> {
  const bytes = await readFile(weatherAssets + weatherVolumeStyles[style] + '.mzwv');
  return Uint8Array.from(bytes).buffer;
}

test('MZWV admits the six shipped RGBA volumes with exact physical boundaries', async () => {
  for (const [id, style] of weatherVolumeStyles.entries()) {
    const volume = await decodeWeatherVolume(await volumeFile(id));
    const meta = weatherVolumeMetadata(volume);
    const preset = weatherPresets[style];
    assert.equal(meta.style, id);
    assert.equal(meta.floor, preset.cloudBaseAltitudeMetres);
    assert.equal(meta.ceiling, preset.cloudTopAltitudeMetres);
    assert.equal(meta.sdfMin, 0);
    assert.ok(meta.sdfMax > 0);
    assert.equal(volume.byteLength, weatherVolumeHeaderBytes + 12 * 1024 ** 2);
  }
});

test('MZWV rejects foreign headers, nonfinite metadata, damaged gzip and incorrect expanded lengths', async () => {
  const input = await volumeFile(0);
  await assert.rejects(decodeWeatherVolume(input.slice(0, 63)), /Truncated/);
  for (const offset of [0, 4, 6, 8, 10, 12, 14, 44, 48]) {
    const bad = input.slice(0);
    new DataView(bad).setUint16(offset, 65535, true);
    await assert.rejects(decodeWeatherVolume(bad), TypeError);
  }
  const bad = input.slice(0);
  new DataView(bad).setFloat32(20, NaN, true);
  await assert.rejects(decodeWeatherVolume(bad), /metadata/);
  await assert.rejects(decodeWeatherVolume(input.slice(0, -4)));
  for (const size of [2, weatherVolumeByteLength + 1]) {
    const payload = gzipSync(new Uint8Array(size));
    const file = new Uint8Array(weatherVolumeHeaderBytes + payload.length);
    file.set(new Uint8Array(input, 0, weatherVolumeHeaderBytes));
    file.set(payload, weatherVolumeHeaderBytes);
    await assert.rejects(decodeWeatherVolume(file.buffer), RangeError);
  }
});

test('switching styles reuses both 12 MiB textures and an obsolete decode cannot evict a visible slot', async () => {
  const usage = Object.getOwnPropertyDescriptor(globalThis, 'GPUTextureUsage');
  Object.defineProperty(globalThis, 'GPUTextureUsage', {
    configurable: true,
    value: { COPY_DST: 2, TEXTURE_BINDING: 4 },
  });
  const textures = new Set<object>();
  const writes: object[] = [];
  const backend = {
    device: {
      queue: {
        writeTexture({ texture }: { texture: object }) {
          writes.push(texture);
        },
      },
    },
    createTextureResource(desc: { size: number[] }) {
      textures.add(desc);
      return desc;
    },
    createTextureView(texture: object) {
      return { texture };
    },
    releaseTextureResource(texture: object) {
      assert.ok(textures.delete(texture));
    },
  } as unknown as WebGPUBackend;
  let unblock!: () => void;
  const pending = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const resources = {
    fetch({ url }: { url: string }) {
      const id = weatherVolumeStyles.findIndex((s) => url.endsWith(s + '.mzwv'));
      const promise =
        id < 0
          ? Promise.resolve(new ArrayBuffer(64 ** 3 * 4))
          : (id === 5 ? pending : Promise.resolve()).then(() => volumeFile(id)).then(decodeWeatherVolume);
      return { promise };
    },
  } as unknown as ResourceClient;
  const loader = new WeatherVolumeLoader(backend, resources);
  const base = 'https://example.org/clouds/';
  try {
    await loader.select(base, 0, 3);
    const identities = loader.slots.map((slot) => slot.texture);
    assert.deepEqual(
      loader.slots.map((slot) => slot.meta?.style),
      [0, 3]
    );
    assert.equal(textures.size, 3);
    const stale = loader.select(base, 5, 3)!;
    await loader.select(base, 4, 3);
    const acceptedWrites = writes.length;
    unblock();
    await assert.rejects(stale, { name: 'AbortError' });
    assert.equal(writes.length, acceptedWrites);
    assert.deepEqual(
      loader.slots.map((slot) => slot.meta?.style),
      [4, 3]
    );
    assert.deepEqual(
      loader.slots.map((slot) => slot.texture),
      identities
    );
    assert.equal(loader.select(base, 3, 4), undefined);
    await loader.select(base, 1, 3, true);
    assert.equal(writes.length, acceptedWrites);
    assert.deepEqual(
      loader.slots.map((s) => s.meta?.style),
      [4, 3]
    );
    loader.publish();
    assert.equal(writes.length, acceptedWrites + 1);
    assert.deepEqual(
      loader.slots.map((s) => s.meta?.style),
      [1, 3]
    );
  } finally {
    unblock();
    loader.destroy();
    if (usage) {
      Object.defineProperty(globalThis, 'GPUTextureUsage', usage);
    } else {
      Reflect.deleteProperty(globalThis, 'GPUTextureUsage');
    }
  }
  assert.equal(textures.size, 0);
});

test('changing wind steers the cloud field from its current position', () => {
  const system = new WeatherSystem();
  system.configure(
    readWeatherConfiguration({ enabled: true, wind: { directionDegrees: 90, speedMetresPerSecond: 5 } })
  );
  system.advance(100);
  system.advance(101);
  assert.equal(system.eastDisplacementMetres, 5);
  system.configure(
    readWeatherConfiguration({ enabled: true, wind: { directionDegrees: 0, speedMetresPerSecond: 12 } })
  );
  system.advance(101);
  assert.equal(system.eastDisplacementMetres, 5);
  system.advance(103);
  assert.equal(system.eastDisplacementMetres, 5);
  assert.equal(system.northDisplacementMetres, 24);
});

test('a transition half-slice retries after discard and completes before the full-slice sweep resumes', () => {
  const schedule = new WeatherCacheSchedule(32, 4);
  schedule.encoded(true, false);
  schedule.settle(true);
  assert.equal(schedule.nextSlices(true), 0.5);
  schedule.encoded(false, true, schedule.nextSlices(true));
  schedule.settle(true);
  schedule.invalidate(true);
  assert.equal(schedule.firstSlice, 0.5);
  schedule.encoded(true, false);
  schedule.settle(true);
  const tail = schedule.nextSlices(false);
  assert.equal(tail, 0.5);
  schedule.encoded(false, true, tail);
  schedule.settle(false);
  assert.equal(schedule.firstSlice, 0.5);
  let remaining = schedule.depth;
  while (remaining > 0) {
    const slices = schedule.nextSlices(false);
    assert.ok(slices > 0 && slices <= remaining && schedule.firstSlice + slices <= schedule.depth);
    schedule.encoded(false, true, slices);
    schedule.settle(true);
    remaining -= slices;
  }
  assert.equal(schedule.firstSlice, 0.5);
  assert.equal(schedule.slicesRemaining, 0);
});

test('land wetting and drying follow elapsed scene time and honor a direct override', () => {
  const system = new WeatherSystem();
  system.advance(100);
  system.configure(readWeatherConfiguration({ enabled: true, preset: 'rain' }));
  assert.equal(system.surfaceWetness, 0);
  system.advance(160);
  const wet = system.surfaceWetness;
  assert.ok(wet > 0.4 && wet < 0.9);
  system.configure(readWeatherConfiguration({ enabled: true, preset: 'clear' }));
  system.advance(220);
  assert.ok(system.surfaceWetness < wet && system.surfaceWetness > wet * 0.9);
  system.configure(readWeatherConfiguration({ enabled: true, preset: 'rain', surfaceWetness: 0.25 }));
  system.advance(1000);
  assert.equal(system.surfaceWetness, 0.25);
  assert.equal(system.queryAt(0, 0, 0).surfaceWetness, 0.25);
});

test('transition time starts on resource publication after asynchronous decoding', () => {
  const system = new WeatherSystem();
  system.advance(4);
  system.configure(readWeatherConfiguration({ enabled: true, preset: 'cumulus-sea' }));
  system.configure(
    readWeatherConfiguration({ enabled: true, preset: 'rain' }),
    { durationSeconds: 10, easing: 'linear' },
    false,
    true
  );
  system.advance(25);
  assert.equal(system.transitionProgress, 0);
  assert.equal(system.material.styleIndex, 0);
  system.activateVolumes();
  system.advance(30);
  assert.equal(system.blendWeight, 0.5);
  system.advance(35);
  assert.equal(system.transitionProgress, 1);
  assert.equal(system.material.precipitationRateMmHr, 18);
});
