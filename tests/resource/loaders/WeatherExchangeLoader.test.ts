import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterEach, describe, it, mock } from 'node:test';
import { WeatherExchangeLoader } from '../../../src/resource/loaders/wind/WeatherExchangeLoader.js';
import { ResourceWorkerRuntime } from '../../../src/resource/ResourceWorkerRuntime.js';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import {
  decodeWeatherExchangePackage,
  encodeWeatherExchangePackage,
} from '../../../src/shared/volume/WeatherExchangeFormat.js';

const fixtures: Array<{ runtime: ResourceWorkerRuntime; client: ResourceClient; closePorts: () => void }> =
  [];

afterEach(() => {
  for (const f of fixtures) {
    f.client.destroy();
    f.runtime.destroy();
    f.closePorts();
  }
  fixtures.length = 0;
  mock.restoreAll();
});

async function buildSyntheticKeyframeAndDelta(): Promise<{
  readonly keyBytes: Uint8Array<ArrayBuffer>;
  readonly deltaBytes: Uint8Array<ArrayBuffer>;
  readonly width: number;
  readonly height: number;
}> {
  const width = 16;
  const height = 8;
  const px = width * height;
  const l0A = new Uint8Array(px * 4);
  const l1A = new Uint8Array(px * 4);
  const l0B = new Uint8Array(px * 4);
  const l1B = new Uint8Array(px * 4);

  for (let i = 0; i < px; i++) {
    l0A[i * 4 + 0] = (i * 3) & 0xff;
    l0A[i * 4 + 1] = 80;
    l0A[i * 4 + 2] = 40;
    l0A[i * 4 + 3] = 20;
    l1A[i * 4 + 0] = 10;
    l1A[i * 4 + 1] = 30;
    l1A[i * 4 + 2] = 152 + (i % 17); // spatially varying eastward wind -> exercises 6-bit quantization
    l1A[i * 4 + 3] = 120 + (i % 13); // spatially varying meridional wind

    l0B[i * 4 + 0] = (i * 3 + 12) & 0xff;
    l0B[i * 4 + 1] = 92;
    l0B[i * 4 + 2] = 40;
    l0B[i * 4 + 3] = 20;
    l1B[i * 4 + 0] = 16;
    l1B[i * 4 + 1] = 36;
    l1B[i * 4 + 2] = 180 + (i % 17); // stronger eastward wind delta
    l1B[i * 4 + 3] = 140 + (i % 13); // northward shift delta
  }

  const keyBytes = await encodeWeatherExchangePackage({
    width,
    height,
    layer0: l0A,
    layer1: l1A,
    quantBits: [6, 6, 6, 5, 6, 6, 6, 6],
  });
  const decodedKey = await decodeWeatherExchangePackage(keyBytes);
  const deltaBytes = await encodeWeatherExchangePackage({
    width,
    height,
    layer0: l0B,
    layer1: l1B,
    quantBits: [6, 6, 6, 5, 6, 6, 6, 6],
    deltaBase: decodedKey,
  });
  return { keyBytes, deltaBytes, width, height };
}

describe('WeatherExchangeLoader & ResourceWorkerRuntime MZWX transport', () => {
  it('decodes I-frame + P-frame deltas with bounded LRU cache and clearCache support', async () => {
    const { keyBytes, deltaBytes } = await buildSyntheticKeyframeAndDelta();
    const fetchCounts = new Map<string, number>();

    const loader = new WeatherExchangeLoader({
      maxCachedKeyframes: 2,
      fetchBytes: async (url) => {
        fetchCounts.set(url, (fetchCounts.get(url) ?? 0) + 1);
        const src = url.includes('delta') ? deltaBytes : keyBytes;
        const copy = new Uint8Array(src.byteLength);
        copy.set(src);
        return copy.buffer;
      },
    });

    const controller = new AbortController();
    const keyEndpoint = await loader.execute(
      { action: 'decode', url: 'https://wx.test/k0.mzwx', datasetId: 'synthetic' },
      controller.signal
    );
    assert.equal(keyEndpoint.kind, 'decoded');
    assert.equal(keyEndpoint.header?.hasLayer1, true);
    assert.equal(keyEndpoint.quantizationStepMps, 1.905);
    assert.equal(loader.cachedKeyframeCount, 1);
    assert.equal(loader.hasCachedKeyframe('https://wx.test/k0.mzwx'), true);

    // P-frame must hit the cached I-frame without re-fetching k0.mzwx
    const deltaEndpoint = await loader.execute(
      {
        action: 'decode',
        url: 'https://wx.test/delta1.mzwx',
        deltaBaseUrl: 'https://wx.test/k0.mzwx',
        datasetId: 'synthetic',
      },
      controller.signal
    );
    assert.equal(deltaEndpoint.kind, 'decoded');
    assert.equal(fetchCounts.get('https://wx.test/k0.mzwx'), 1);
    assert.ok(deltaEndpoint.layer1 !== undefined);
    // Reconstructed windU should reflect delta increase (> key windU)
    assert.ok(deltaEndpoint.layer1.data[2]! > keyEndpoint.layer1!.data[2]!);

    // LRU cap eviction check (limit = 2)
    await loader.execute({ action: 'decode', url: 'https://wx.test/k1.mzwx' }, controller.signal);
    await loader.execute({ action: 'decode', url: 'https://wx.test/k2.mzwx' }, controller.signal);
    assert.equal(loader.cachedKeyframeCount, 2);
    assert.equal(loader.hasCachedKeyframe('https://wx.test/k0.mzwx'), false);

    // clearCache resets LRU cleanly
    const cleared = await loader.execute({ action: 'clearCache' }, controller.signal);
    assert.equal(cleared.kind, 'cleared');
    assert.equal(loader.cachedKeyframeCount, 0);
  });

  it('transfers RGBA8 rasters zero-copy across ResourceWorkerRuntime <-> ResourceClient without detaching cached I-frame planes', async () => {
    const { keyBytes, deltaBytes } = await buildSyntheticKeyframeAndDelta();
    let fetchCounter = 0;

    mock.method(globalThis, 'fetch', async (input: unknown) => {
      fetchCounter += 1;
      const url = String(input);
      const payload = url.includes('delta') ? deltaBytes : keyBytes;
      const copy = new Uint8Array(payload.byteLength);
      copy.set(payload);
      return new Response(copy.buffer, { status: 200 });
    });

    const channel = new MessageChannel();
    const runtime = new ResourceWorkerRuntime({
      close() {},
      reportError(err) {
        throw err;
      },
    });
    runtime.initialize({
      type: 'initialize',
      version: RESOURCE_PROTOCOL_VERSION,
      port: channel.port2,
      maximumInFlight: 8,
    });
    const client = await ResourceClient.connect(channel.port1);
    fixtures.push({
      runtime,
      client,
      closePorts: () => {
        channel.port1.close();
        channel.port2.close();
      },
    });

    // Step 1: Decode I-frame over MessagePort (transfers layer0 & layer1 ArrayBuffers out of Resource Worker)
    const keyRes = await client.decodeWeatherExchange({
      action: 'decode',
      url: 'https://wx.test/keyframe0.mzwx',
      datasetId: 'live-port-test',
    }).promise;
    assert.equal(keyRes.kind, 'decoded');
    assert.equal(keyRes.layer0?.width, 16);
    assert.equal(keyRes.layer1?.data.byteLength, 16 * 8 * 4);
    assert.equal(fetchCounter, 1);

    // Step 2: Decode P-frame over the SAME port -> proves cached quantizedPlanes were NOT detached by Step 1 transfer!
    const deltaRes = await client.decodeWeatherExchange({
      action: 'decode',
      url: 'https://wx.test/delta0.mzwx',
      deltaBaseUrl: 'https://wx.test/keyframe0.mzwx',
      datasetId: 'live-port-test',
    }).promise;
    assert.equal(deltaRes.kind, 'decoded');
    assert.equal(fetchCounter, 2, 'Keyframe must be served from Resource Worker LRU cache');
    assert.ok(deltaRes.layer1!.data[2]! > keyRes.layer1!.data[2]!);

    // Step 3: Clear cache via control command
    const clearRes = await client.decodeWeatherExchange({ action: 'clearCache' }).promise;
    assert.equal(clearRes.kind, 'cleared');
  });

  it('decodes real GFS global MZWX asset in Resource Worker when available locally', async (t) => {
    const samplePath = resolve('.tmp/.assets/unifiedCloudLab/real_gfs_hrrr/gfs_global_t00.mzwx');
    if (!existsSync(samplePath)) {
      t.skip('Local real GFS MZWX asset not present');
      return;
    }
    const diskBuf = await readFile(samplePath);
    const loader = new WeatherExchangeLoader({
      fetchBytes: async () =>
        diskBuf.buffer.slice(diskBuf.byteOffset, diskBuf.byteOffset + diskBuf.byteLength),
    });
    const result = await loader.execute(
      {
        action: 'decode',
        url: 'https://local.test/gfs_global_t00.mzwx',
        datasetId: 'real-gfs-025',
      },
      new AbortController().signal
    );
    assert.equal(result.kind, 'decoded');
    assert.equal(result.header?.width, 1440);
    assert.equal(result.header?.height, 720);
    assert.equal(result.header?.hasLayer1, true);
    assert.equal(result.header?.quantBits[6], 6);
    assert.equal(result.header?.quantBits[7], 6);
    assert.equal(result.quantizationStepMps, 1.905);
    assert.ok(result.effectiveCalmThresholdMps > 1.5);
    assert.equal(result.layer1?.data.byteLength, 1440 * 720 * 4);
  });
});
