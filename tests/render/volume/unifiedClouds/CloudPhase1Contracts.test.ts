import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  CLOUD_PHASE1_SLOT_BUDGET,
  COMPOSITE_MAT_BINDINGS,
  LIGHT_GRID_MAT_BINDINGS,
  MARCH_MAT_BINDINGS,
  PREPASS_MAT_BINDINGS,
  TEACHER_MAT_BINDINGS,
} from '../../../../src/render/features/volume/unifiedClouds/core/CloudPipelineLibrary.js';
import {
  computeRollingPercentile,
  isTimestampDeltaUnquantizedNs,
} from '../../../../src/render/features/volume/unifiedClouds/core/CloudTimestampProfiler.js';
import { WeatherSourceLoader } from '../../../../src/render/features/volume/unifiedClouds/UnifiedCloudSceneOwner.js';
import type { ResourceClient, ResourceOperation } from '../../../../src/render/resources/ResourceClient.js';
import type {
  WeatherExchangeDecodeRequest,
  WeatherExchangeEndpoint,
} from '../../../../src/shared/wind/WeatherExchangeProtocol.js';
import type { WeatherStateRaster } from '../../../../src/shared/volume/WeatherExchangeFormat.js';

const STORAGE_BUFFER_BINDINGS = new Set([5]);

function countSampledTextures(bindings: ReadonlySet<number>): number {
  let count = 0;
  for (const binding of bindings) {
    if (!STORAGE_BUFFER_BINDINGS.has(binding)) {
      count += 1;
    }
  }
  return count;
}

test('CloudPipelineLibrary Phase 1 pass layouts strictly enforce sampled-texture slot budgets', () => {
  assert.equal(countSampledTextures(MARCH_MAT_BINDINGS), CLOUD_PHASE1_SLOT_BUDGET.march.group1Textures);
  assert.equal(
    countSampledTextures(LIGHT_GRID_MAT_BINDINGS),
    CLOUD_PHASE1_SLOT_BUDGET.lightGrid.group1Textures
  );
  assert.equal(countSampledTextures(TEACHER_MAT_BINDINGS), CLOUD_PHASE1_SLOT_BUDGET.teacher.group1Textures);
  assert.equal(
    countSampledTextures(COMPOSITE_MAT_BINDINGS),
    CLOUD_PHASE1_SLOT_BUDGET.composite.group1Textures
  );
  assert.equal(
    countSampledTextures(PREPASS_MAT_BINDINGS),
    CLOUD_PHASE1_SLOT_BUDGET.sceneCompositePrepass.group1Textures
  );

  // Hard Phase 1 slot ceilings aligned with docs/sceneWindCloudAlignment.md (ucLightGridTex removed -> march <= 10).
  assert.equal(CLOUD_PHASE1_SLOT_BUDGET.march.group2Textures, 0);
  assert.ok(CLOUD_PHASE1_SLOT_BUDGET.march.totalSampledTextures <= 10);
  assert.ok(CLOUD_PHASE1_SLOT_BUDGET.lightGrid.totalSampledTextures <= 9);
  assert.ok(CLOUD_PHASE1_SLOT_BUDGET.composite.totalSampledTextures <= 12);
  assert.ok(CLOUD_PHASE1_SLOT_BUDGET.sceneCompositePrepass.totalSampledTextures <= 13);

  // Unused bindings must stay stripped from hot passes.
  assert.equal(MARCH_MAT_BINDINGS.has(10), false, 'ucMarch must not bind unused ucSkyViewTex');
  assert.equal(LIGHT_GRID_MAT_BINDINGS.has(5), false, 'ucLightGrid must not bind unused ucStbnBuf');
  assert.equal(LIGHT_GRID_MAT_BINDINGS.has(10), false, 'ucLightGrid must not bind unused ucSkyViewTex');
  assert.equal(LIGHT_GRID_MAT_BINDINGS.has(11), false, 'ucLightGrid must not bind unused ucAerialTex');

  // Legacy split bindings must be absent from all Phase 1 sets.
  for (const legacyBinding of [1, 9, 14]) {
    assert.equal(MARCH_MAT_BINDINGS.has(legacyBinding), false);
    assert.equal(LIGHT_GRID_MAT_BINDINGS.has(legacyBinding), false);
    assert.equal(TEACHER_MAT_BINDINGS.has(legacyBinding), false);
    assert.equal(COMPOSITE_MAT_BINDINGS.has(legacyBinding), false);
    assert.equal(PREPASS_MAT_BINDINGS.has(legacyBinding), false);
  }
});

test('unifiedCloudAtmoLut.wgsl replaces legacy split bindings with packed arrays and storage STBN', () => {
  const wgslPath = resolve(
    process.cwd(),
    'src/render/features/volume/unifiedClouds/shaders/unifiedCloudAtmoLut.wgsl'
  );
  const src = readFileSync(wgslPath, 'utf8');
  for (const required of [
    'ucLocalWeatherArray: texture_2d_array<f32>',
    'var<storage, read> ucStbnBuf: array<u32>',
    'ucAtmoSmallLutArray: texture_2d_array<f32>',
    'ucShellCloudArray: texture_2d_array<f32>',
  ]) {
    assert.ok(src.includes(required), `Expected WGSL declaration "${required}"`);
  }
  for (const forbidden of [
    'ucWeatherTex',
    'ucTurbulenceTex',
    'ucMultiScatterTex',
    'ucSkyIrradianceTex',
    'ucHighCloudTex',
    'ucHighCloudAltTex',
    'ucStbnTex',
  ]) {
    assert.equal(src.includes(forbidden), false, `Legacy binding "${forbidden}" must be removed`);
  }
});

test('STBN storage buffer u32 byte unpacking is bit-identical to r8unorm 3D texture fetch', () => {
  const bytes = new Uint8Array(128 * 128 * 64);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = (i * 131 + 17) & 255;
  }
  const words = new Uint32Array(bytes.buffer);
  const probes: readonly [number, number, number][] = [
    [0, 0, 0],
    [1, 0, 0],
    [2, 0, 0],
    [3, 0, 0],
    [127, 127, 63],
    [255, -1, 129],
    [47, 83, 19],
    [-13, -77, -5],
  ];
  for (const [px, py, pz] of probes) {
    const x = px & 127;
    const y = py & 127;
    const z = pz & 63;
    const byteIdx = ((z << 14) | (y << 7) | x) >>> 0;
    const word = words[byteIdx >>> 2]!;
    const shift = (byteIdx & 3) << 3;
    const unpacked = ((word >>> shift) & 255) / 255.0;
    const reference = bytes[z * 128 * 128 + y * 128 + x]! / 255.0;
    assert.equal(unpacked, reference);
  }
});

test('UnifiedCloudSceneOwner delegates MZWX decoding strictly to ResourceClient.decodeWeatherExchange', async () => {
  const ownerPath = resolve(
    process.cwd(),
    'src/render/features/volume/unifiedClouds/UnifiedCloudSceneOwner.ts'
  );
  const ownerSrc = readFileSync(ownerPath, 'utf8');
  assert.equal(
    ownerSrc.includes('decodeWeatherExchangePackage'),
    false,
    'Scene Worker must never import or invoke decodeWeatherExchangePackage directly'
  );

  const layer0: WeatherStateRaster = {
    width: 4,
    height: 2,
    data: new Uint8Array(4 * 2 * 4).fill(180) as Uint8Array<ArrayBuffer>,
  };
  const layer1: WeatherStateRaster = {
    width: 4,
    height: 2,
    data: new Uint8Array(4 * 2 * 4).fill(128) as Uint8Array<ArrayBuffer>,
  };

  const calls: { options: WeatherExchangeDecodeRequest; signal: AbortSignal | undefined }[] = [];
  let cancelledCount = 0;
  const mockResources = {
    decodeWeatherExchange(
      options: WeatherExchangeDecodeRequest,
      signal?: AbortSignal
    ): ResourceOperation<WeatherExchangeEndpoint> {
      calls.push({ options, signal });
      const endpoint: WeatherExchangeEndpoint =
        options.url === 'https://example.invalid/bad.mzwx'
          ? {
              kind: 'cleared',
              windAbsMaxMps: 60,
              quantizationStepMps: 0,
              effectiveCalmThresholdMps: 0,
              decodeDurationMs: 0,
            }
          : {
              kind: 'decoded',
              url: options.url,
              layer0,
              layer1,
              windAbsMaxMps: 60,
              quantizationStepMps: 1.905,
              effectiveCalmThresholdMps: 1.664,
              decodeDurationMs: 0.4,
            };
      return {
        id: calls.length,
        promise: Promise.resolve(endpoint),
        cancel() {
          cancelledCount += 1;
        },
        setPriority() {
          // no-op
        },
      };
    },
    fetch() {
      throw new Error('WeatherSourceLoader must not fetch raw .mzwx bytes in Scene Worker');
    },
  } as unknown as ResourceClient;

  const loader = new WeatherSourceLoader(mockResources);
  const controller = new AbortController();
  const ops: ResourceOperation<unknown>[] = [];

  const result = await loader.loadPair(
    {
      packageUrl: 'https://example.invalid/frame01.mzwx',
      deltaBaseUrl: 'https://example.invalid/frame00.mzwx',
    },
    controller.signal,
    ops
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.options, {
    action: 'decode',
    url: 'https://example.invalid/frame01.mzwx',
    deltaBaseUrl: 'https://example.invalid/frame00.mzwx',
  });
  assert.equal(calls[0]!.signal, controller.signal);
  assert.equal(ops.length, 1);
  assert.equal(result.layer0, layer0);
  assert.equal(result.layer1, layer1);
  assert.equal(result.bitmaps.length, 0);

  // Clearing the loader must NOT evict Resource Worker's shared MZWX cache used by SceneWindHub.
  loader.clear();
  assert.equal(calls.length, 1);
  assert.equal(cancelledCount, 0);

  await assert.rejects(
    loader.loadPair({ layer0Url: 'https://example.invalid/bad.mzwx' }, controller.signal, ops),
    TypeError
  );
});

test('CloudTimestampProfiler detects 100 us quantization lifting and computes zero-alloc percentiles', () => {
  assert.equal(isTimestampDeltaUnquantizedNs(0), false);
  assert.equal(isTimestampDeltaUnquantizedNs(100_000), false);
  assert.equal(isTimestampDeltaUnquantizedNs(500_000), false);
  assert.equal(isTimestampDeltaUnquantizedNs(1_024), true);
  assert.equal(isTimestampDeltaUnquantizedNs(243_520), true);

  const ring = new Float64Array(16);
  const scratch = new Float64Array(16);
  const samples = [1.0, 5.0, 2.0, 4.0, 3.0, 6.0, 7.0, 8.0, 9.0, 10.0];
  for (let i = 0; i < samples.length; i++) {
    ring[i] = samples[i]!;
  }
  assert.equal(computeRollingPercentile(ring, 0, scratch, 0.5), 0);
  assert.ok(Math.abs(computeRollingPercentile(ring, samples.length, scratch, 0.5) - 5.5) < 1e-12);
  assert.ok(Math.abs(computeRollingPercentile(ring, samples.length, scratch, 0.95) - 9.55) < 1e-12);
  assert.ok(Math.abs(computeRollingPercentile(ring, samples.length, scratch, 0.99) - 9.91) < 1e-12);
  // Original ring must stay unmodified after sorting in scratch.
  assert.equal(ring[1], 5.0);
});
