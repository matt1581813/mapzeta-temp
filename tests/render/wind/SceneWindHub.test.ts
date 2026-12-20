import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  packSceneWindFrameUniform,
  SceneWindHub,
  type SceneWindGpuBackend,
} from '../../../src/render/features/wind/SceneWindHub.js';
import {
  buildBypassCloudConfiguration,
  isBridgeableMzwxCloudConfiguration,
  UnifiedCloudWeatherBridge,
  type BridgeableCloudConfiguration,
  type UnifiedCloudBridgeResourceClient,
  type UnifiedCloudBridgeTarget,
} from '../../../src/render/features/wind/UnifiedCloudWeatherBridge.js';
import { GLOBAL_WEATHER_STATE_SCHEMA_V2 } from '../../../src/shared/volume/GlobalWeatherStateManifest.js';
import {
  WEATHER_EXCHANGE_VERSION,
  type WeatherExchangeHeader,
  type WeatherStateRaster,
} from '../../../src/shared/volume/WeatherExchangeFormat.js';
import {
  SCENE_WIND_FLAG_DEGRADED,
  SCENE_WIND_UNIFORM_BYTES,
} from '../../../src/shared/wind/WindFieldProtocol.js';
import type { WeatherExchangeEndpoint } from '../../../src/shared/wind/WeatherExchangeProtocol.js';
import type { ResourceOperation } from '../../../src/render/resources/ResourceClient.js';

const savedGlobals: Record<string, PropertyDescriptor | undefined> = {};

function installWebGpuEnumStubs(): void {
  const stubs: Record<string, unknown> = {
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUBufferUsage: { COPY_DST: 8, UNIFORM: 64, STORAGE: 128 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8 },
  };
  for (const [key, value] of Object.entries(stubs)) {
    savedGlobals[key] = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
}

function restoreWebGpuEnumStubs(): void {
  for (const [key, desc] of Object.entries(savedGlobals)) {
    if (desc === undefined) {
      Reflect.deleteProperty(globalThis, key);
    } else {
      Object.defineProperty(globalThis, key, desc);
    }
  }
}

interface MockGpuCounters {
  buffersLive: number;
  texturesLive: number;
  samplersLive: number;
  layoutCreates: number;
  bindGroupCreates: number;
  writeBufferCalls: number;
  lastWrittenUniform: ArrayBuffer | undefined;
}

function createMockGpuBackend(): {
  readonly backend: SceneWindGpuBackend;
  readonly counters: MockGpuCounters;
} {
  const counters: MockGpuCounters = {
    buffersLive: 0,
    texturesLive: 0,
    samplersLive: 0,
    layoutCreates: 0,
    bindGroupCreates: 0,
    writeBufferCalls: 0,
    lastWrittenUniform: undefined,
  };
  const liveBuffers = new Set<unknown>();
  const liveTextures = new Set<unknown>();
  const liveSamplers = new Set<unknown>();

  const device = {
    createBindGroupLayout(desc: GPUBindGroupLayoutDescriptor) {
      counters.layoutCreates += 1;
      return { kind: 'layout', desc } as unknown as GPUBindGroupLayout;
    },
    createBindGroup(desc: GPUBindGroupDescriptor) {
      counters.bindGroupCreates += 1;
      return { kind: 'bindGroup', desc } as unknown as GPUBindGroup;
    },
    queue: {
      writeBuffer(_buf: GPUBuffer, _offset: number, data: ArrayBuffer | ArrayBufferView) {
        counters.writeBufferCalls += 1;
        if (data instanceof ArrayBuffer) {
          counters.lastWrittenUniform = data.slice(0);
        } else {
          const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
          copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
          counters.lastWrittenUniform = copy.buffer;
        }
      },
      writeTexture() {
        // recorded implicitly via texture creation
      },
    },
  } as unknown as GPUDevice;

  const backend: SceneWindGpuBackend = {
    device,
    createBufferResource(desc) {
      const buf = { kind: 'buffer', desc } as unknown as GPUBuffer;
      liveBuffers.add(buf);
      counters.buffersLive = liveBuffers.size;
      return buf;
    },
    releaseBufferResource(buf) {
      assert.equal(liveBuffers.delete(buf), true, 'Buffer double-free or foreign release');
      counters.buffersLive = liveBuffers.size;
    },
    createTextureResource(desc) {
      const tex = { kind: 'texture', desc } as unknown as GPUTexture;
      liveTextures.add(tex);
      counters.texturesLive = liveTextures.size;
      return tex;
    },
    createTextureView(tex, desc) {
      return { kind: 'view', tex, desc } as unknown as GPUTextureView;
    },
    releaseTextureResource(tex) {
      assert.equal(liveTextures.delete(tex), true, 'Texture double-free or foreign release');
      counters.texturesLive = liveTextures.size;
    },
    createSamplerResource(desc) {
      const sampler = { kind: 'sampler', desc } as unknown as GPUSampler;
      liveSamplers.add(sampler);
      counters.samplersLive = liveSamplers.size;
      return sampler;
    },
    releaseSamplerResource(sampler) {
      assert.equal(liveSamplers.delete(sampler), true, 'Sampler double-free or foreign release');
      counters.samplersLive = liveSamplers.size;
    },
  };

  return { backend, counters };
}

function makeRaster(width: number, height: number, windUByte: number, windVByte: number): WeatherStateRaster {
  const data = new Uint8Array(new ArrayBuffer(width * height * 4));
  for (let i = 0; i < width * height; i++) {
    data[i * 4 + 0] = 180;
    data[i * 4 + 1] = 120;
    data[i * 4 + 2] = windUByte;
    data[i * 4 + 3] = windVByte;
  }
  return { width, height, data };
}

function makeDecodedEndpoint(
  url: string,
  windUByte: number,
  windVByte: number,
  region?: { id: string; boundsDeg: readonly [number, number, number, number]; featherDeg: number }
): WeatherExchangeEndpoint {
  const header: WeatherExchangeHeader = {
    version: WEATHER_EXCHANGE_VERSION,
    flags: 1,
    hasLayer1: true,
    isDelta: false,
    usesPredictor: false,
    usesDeflateRaw: false,
    predictor: 0,
    channelCount: 8,
    width: 4,
    height: 2,
    quantBits: [6, 6, 6, 5, 6, 6, 6, 6],
    constValues: [0, 0, 0, 0, 0, 0, 0, 0],
    payloadBytes: 64,
  };
  return Object.freeze({
    kind: 'decoded',
    url,
    datasetId: 'test-nwp',
    regionId: region?.id,
    boundsDeg: region?.boundsDeg,
    featherDeg: region?.featherDeg,
    header,
    layer0: makeRaster(4, 2, 128, 128),
    layer1: makeRaster(4, 2, windUByte, windVByte),
    windAbsMaxMps: 60,
    quantizationStepMps: 1.905,
    effectiveCalmThresholdMps: 1.664,
    decodeDurationMs: 2.0,
  });
}

beforeEach(installWebGpuEnumStubs);
afterEach(restoreWebGpuEnumStubs);

describe('SceneWindHub runtime & FrameTransaction semantics', () => {
  it('allocates zero GPU resources on construction, stays 0-dispatch when Off, and rolls back cleanly on settle(false)', () => {
    const { backend, counters } = createMockGpuBackend();
    const hub = new SceneWindHub(backend);

    // Zero GPU allocation on construction
    assert.equal(counters.buffersLive, 0);
    assert.equal(counters.texturesLive, 0);
    assert.equal(counters.samplersLive, 0);

    // Off tier guarantees 0 compute dispatches and valid-clear zero query
    hub.beginFrame(1.0);
    assert.equal(hub.lastFrameComputeDispatches, 0);
    hub.settle(true);
    const offSample = hub.queryWindAt([6_378_137, 0, 0]);
    assert.equal(offSample.speedMps, 0);
    assert.equal(offSample.provenance.validity, 'valid-clear');

    // Configure analytical-b wind, then test settle(false) rollback
    hub.configure({
      enabled: true,
      qualityTier: 'analytical-b',
      anchorEcef: [6_378_137, 0, 0],
      customWind: { enabled: true, speedMps: 20, headingDegrees: 90, gustAmplitudeMps: 3 },
    });
    const beforeSnap = hub.getSnapshot();
    const genBefore = beforeSnap.activeGeneration;

    hub.beginFrame(10.0);
    hub.settle(false); // Frame submit aborted!
    const rolledBackSnap = hub.getSnapshot();
    assert.equal(rolledBackSnap.activeGeneration, genBefore);
    assert.equal(rolledBackSnap.displayTimeSeconds, beforeSnap.displayTimeSeconds);

    // Next frame succeeds -> generation & reference wind commit atomically
    hub.beginFrame(11.0);
    const binding1 = hub.writeConsumerUniform('FeatureTransformS3', 'compute', {
      originEcef: [6_378_137 + 123.5, -45.25, 18.0],
    });
    hub.settle(true);
    const committedSnap = hub.getSnapshot();
    assert.equal(committedSnap.activeGeneration, genBefore + 1);
    assert.equal(committedSnap.displayTimeSeconds, 11.0);
    assert.ok(committedSnap.referenceWindSpeedMps > 19 && committedSnap.referenceWindSpeedMps < 21);

    // Verify 256B UBO layout & Float64 sourceOriginDelta accuracy
    assert.ok(counters.lastWrittenUniform !== undefined);
    assert.equal(counters.lastWrittenUniform.byteLength, SCENE_WIND_UNIFORM_BYTES);
    const f32 = new Float32Array(counters.lastWrittenUniform);
    const u32 = new Uint32Array(counters.lastWrittenUniform);
    assert.ok(Math.abs(f32[0]! + f32[4]! - 6_378_137) < 1e-3, 'anchorHigh + anchorLow must reconstruct ECEF');
    assert.ok(Math.abs(f32[36]! - 123.5) < 1e-4, 'sourceOriginDelta.x must preserve Float64 offset');
    assert.ok(Math.abs(f32[37]! - -45.25) < 1e-4);
    assert.equal(u32[34], genBefore + 1, 'windMeta.z must match activeGeneration');

    // Stable frame reuses cached GPUBindGroup (0 extra bindGroup creations)
    const bgCreatesAfterFirst = counters.bindGroupCreates;
    hub.beginFrame(12.0);
    const binding2 = hub.writeConsumerUniform('FeatureTransformS3', 'compute', {
      originEcef: [6_378_137 + 123.5, -45.25, 18.0],
    });
    hub.settle(true);
    assert.equal(binding2.bindGroup, binding1.bindGroup);
    assert.equal(counters.bindGroupCreates, bgCreatesAfterFirst);

    // Requesting CFD tier without attached M3 solver reports honest degradation flag
    hub.configure({ qualityTier: 'cfd-a1-96' });
    hub.beginFrame(13.0);
    hub.writeConsumerUniform('FeatureTransformS3', 'compute');
    hub.settle(true);
    const degradedSnap = hub.getSnapshot();
    assert.ok(degradedSnap.degradedReason !== undefined);
    const u32Degraded = new Uint32Array(counters.lastWrittenUniform!);
    assert.ok((u32Degraded[32]! & SCENE_WIND_FLAG_DEGRADED) !== 0);

    // Read-only macroWindView accessor returns persistent 1x1x1 dummy view in Phase 1
    assert.ok(hub.macroWindView !== undefined);

    // Destroy releases every GPU buffer, texture, and sampler cleanly (0 leaks)
    hub.destroy();
    assert.equal(counters.buffersLive, 0);
    assert.equal(counters.texturesLive, 0);
    assert.equal(counters.samplersLive, 0);
  });

  it('packs SceneWindFrame uniform cleanly as a pure helper', () => {
    const hub = new SceneWindHub();
    hub.configure({ enabled: true, qualityTier: 'analytical-b', anchorEcef: [6_378_137, 1000, -500] });
    const raw = new ArrayBuffer(SCENE_WIND_UNIFORM_BYTES);
    const f32 = new Float32Array(raw);
    const u32 = new Uint32Array(raw);
    packSceneWindFrameUniform(
      {
        anchorEcef: hub.configuration.anchorEcef,
        basis: hub.basis,
        config: hub.configuration,
        cellSizeM: 8,
        localAirDensityKgM3: 1.225,
        t0Seconds: 10,
        t1Seconds: 12,
        displayTimeSeconds: 11,
        flags: 3,
        sourceMask: 5,
        activeGeneration: 7,
        topologyGeneration: 2,
        parentWind0Ecef: [1, 2, 3],
        parentWind1Ecef: [4, 5, 6],
      },
      f32,
      u32,
      [0, 0, 0],
      [0, 0, 0]
    );
    assert.equal(f32[31], 0.5); // temporal interpolation alpha
    assert.equal(u32[32], 3);
    assert.equal(u32[33], 5);
    assert.equal(u32[34], 7);
    assert.equal(u32[35], 2);
  });
});

describe('UnifiedCloudWeatherBridge zero-edit cloud/wind coordination', () => {
  const makeBridgeConfig = (input: {
    readonly enabled?: boolean;
    readonly unified?: { readonly enabled?: boolean; readonly globalCloudEnabled?: boolean };
    readonly globalMap?: {
      readonly enabled?: boolean;
      readonly url?: string;
      readonly manifestUrl?: string;
      readonly frameIndex?: number;
    };
  }): BridgeableCloudConfiguration =>
    Object.freeze({
      enabled: input.enabled ?? false,
      ...(input.unified === undefined ? {} : { unified: Object.freeze({ ...input.unified }) }),
      globalMap: Object.freeze({
        enabled: input.globalMap?.enabled ?? false,
        url: input.globalMap?.url,
        manifestUrl: input.globalMap?.manifestUrl,
        frameIndex: input.globalMap?.frameIndex ?? 0,
      }),
    });

  it('builds bypass config with globalMap.enabled=false while preserving unified.globalCloudEnabled=true', () => {
    const cloudCfg = makeBridgeConfig({
      enabled: true,
      unified: { enabled: true, globalCloudEnabled: true },
      globalMap: { enabled: true, url: 'https://wx.test/gfs_global_t00.mzwx' },
    });

    assert.equal(isBridgeableMzwxCloudConfiguration(cloudCfg), true);
    assert.equal(buildBypassCloudConfiguration(cloudCfg, false), cloudCfg);

    const bypassed = buildBypassCloudConfiguration(cloudCfg, true);
    assert.notEqual(bypassed, cloudCfg);
    assert.equal(bypassed.globalMap.enabled, false);
    assert.equal(bypassed.unified?.globalCloudEnabled, true);
    assert.equal(bypassed.globalMap.url, cloudCfg.globalMap.url);
  });

  it('decodes manifest global+region MZWX once in Resource Worker and feeds cloud in strict registerGlobalCloudMap -> setGlobalWeatherRegion order', async () => {
    const callOrder: string[] = [];
    const decodeRequests: string[] = [];

    const target: UnifiedCloudBridgeTarget = {
      registerGlobalCloudMap() {
        callOrder.push('registerGlobalCloudMap');
      },
      setGlobalWeatherRegion(region) {
        callOrder.push(
          region === undefined
            ? 'setGlobalWeatherRegion:clear'
            : `setGlobalWeatherRegion:${region.boundsDeg.join(',')}`
        );
      },
      setGlobalSynopticCyclone(cfg) {
        callOrder.push(cfg === undefined ? 'setGlobalSynopticCyclone:clear' : 'setGlobalSynopticCyclone:set');
      },
    };

    const manifestJson = {
      schema: GLOBAL_WEATHER_STATE_SCHEMA_V2,
      sourceKind: 'real-nwp',
      sourceLabel: 'GFS+HRRR',
      seed: null,
      width: 4,
      height: 2,
      layer1Scale: {
        precipMaxMmHr: 40,
        precipEncoding: 'log1p',
        lwpMaxKgM2: 2.5,
        lwpEncoding: 'sqrt',
        windAbsMaxMps: 60,
        windEncoding: 'linear',
      },
      frames: [
        {
          timeIso: '2026-12-17T00:00:00Z',
          package: 'gfs_t00.mzwx',
          regions: [
            {
              id: 'hrrr-conus',
              boundsDeg: [-130, 22, -65, 52],
              featherDeg: 4,
              priority: 10,
              width: 4,
              height: 2,
              package: 'hrrr_t00.mzwx',
            },
          ],
        },
      ],
    };

    let nextId = 1;
    const resources: UnifiedCloudBridgeResourceClient = {
      fetch() {
        return {
          id: nextId++,
          promise: Promise.resolve(manifestJson),
          cancel() {},
          setPriority() {},
        };
      },
      decodeWeatherExchange(req) {
        decodeRequests.push(req.url ?? '');
        const isRegion = req.regionId !== undefined;
        const endpoint = isRegion
          ? makeDecodedEndpoint(req.url!, 200, 128, {
              id: req.regionId!,
              boundsDeg: req.boundsDeg!,
              featherDeg: req.featherDeg ?? 4,
            })
          : makeDecodedEndpoint(req.url!, 160, 128);
        return {
          id: nextId++,
          promise: Promise.resolve(endpoint),
          cancel() {},
          setPriority() {},
        };
      },
    };

    const hub = new SceneWindHub();
    hub.configure({
      enabled: true,
      qualityTier: 'analytical-b',
      bridgeCloudWeather: true,
      cyclones: [{ longitudeDeg: 130, latitudeDeg: 20, maximumWindMps: 65, enabled: true }],
    });
    const bridge = new UnifiedCloudWeatherBridge(resources, hub);

    const cloudCfg = makeBridgeConfig({
      enabled: true,
      unified: { enabled: true, globalCloudEnabled: true },
      globalMap: { enabled: true, manifestUrl: 'https://wx.test/manifest.json', frameIndex: 0 },
    });

    await bridge.sync(target, cloudCfg, { longitudeDeg: -100, latitudeDeg: 38, altitudeMetres: 5000 });

    // Strict ordering invariant: registerGlobalCloudMap MUST precede setGlobalWeatherRegion
    const regIdx = callOrder.indexOf('registerGlobalCloudMap');
    const rgnIdx = callOrder.findIndex((c) => c.startsWith('setGlobalWeatherRegion:-130,22,-65,52'));
    assert.ok(regIdx >= 0, 'registerGlobalCloudMap must be called');
    assert.ok(
      rgnIdx > regIdx,
      `setGlobalWeatherRegion must follow registerGlobalCloudMap, got: ${callOrder.join(' -> ')}`
    );

    // Exactly 1 global decode + 1 regional decode (no duplicate download)
    assert.equal(decodeRequests.length, 2);
    assert.equal(bridge.syncState.enabled, true);
    assert.equal(bridge.syncState.cloudActiveGeneration, 1);
    assert.equal(bridge.syncState.windActiveGeneration, 2);
    assert.equal(bridge.syncState.synchronized, true);

    // SceneWindHub now serves real-nwp regional wind directly!
    hub.beginFrame(1.0);
    hub.settle(true);
    const snap = hub.getSnapshot();
    assert.equal(snap.cloudBridge.cloudActiveGeneration, 1);
    assert.equal(snap.cloudBridge.windActiveGeneration, 2);
    assert.equal(snap.provenance.sourceKind, 'real-nwp');

    // Stale async cancellation guard: cancelPending prevents out-of-order writes
    let resolveLate!: (value: WeatherExchangeEndpoint) => void;
    const lateResources: UnifiedCloudBridgeResourceClient = {
      fetch: resources.fetch,
      decodeWeatherExchange() {
        const promise = new Promise<WeatherExchangeEndpoint>((res) => {
          resolveLate = res;
        });
        return {
          id: nextId++,
          promise,
          cancel() {},
          setPriority() {},
        } as ResourceOperation<WeatherExchangeEndpoint>;
      },
    };
    const lateBridge = new UnifiedCloudWeatherBridge(lateResources, hub);
    const directCfg = makeBridgeConfig({
      enabled: true,
      unified: { enabled: true, globalCloudEnabled: true },
      globalMap: { enabled: true, url: 'https://wx.test/late.mzwx' },
    });
    const pending = lateBridge.sync(target, directCfg);
    const callsBeforeCancel = callOrder.length;
    lateBridge.cancelPending();
    resolveLate(makeDecodedEndpoint('https://wx.test/late.mzwx', 150, 128));
    await pending;
    assert.equal(
      callOrder.length,
      callsBeforeCancel,
      'Cancelled stale bridge decode must never mutate cloud renderer'
    );

    bridge.destroy();
    lateBridge.destroy();
    hub.destroy();
  });
});
