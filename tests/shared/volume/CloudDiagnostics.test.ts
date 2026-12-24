import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readCloudGpuDiagnostics } from '../../../src/shared/volume/CloudDiagnostics.js';

describe('CloudDiagnostics', () => {
  it('validates complete GPU timing and counter snapshots', () => {
    const parsed = readCloudGpuDiagnostics({
      timestampsSupported: true,
      adapterVendor: 'nvidia',
      adapterArchitecture: 'lovelace',
      adapterDescription: '',
      internalWidth: 1280,
      internalHeight: 720,
      outputWidth: 2560,
      outputHeight: 1440,
      cloudsEnabled: true,
      aaMode: 'taa',
      hdrPipeline: 'cesium',
      hasHorizon: true,
      latest: {
        frameSerial: 12,
        fieldMs: 6.1,
        marchMs: 52.3,
        resolveMs: 0.12,
        highShellMs: 0.24,
        compositeMs: 0,
        displayMs: 0.41,
        cloudPassesMs: 58.76,
      },
      samples: [
        {
          frameSerial: 12,
          fieldMs: 6.1,
          marchMs: 52.3,
          resolveMs: 0.12,
          highShellMs: 0.24,
          compositeMs: 0,
          displayMs: 0.41,
          cloudPassesMs: 58.76,
        },
      ],
      counters: {
        frameSerial: 12,
        width: 1280,
        height: 720,
        totalPixels: 921600,
        shellHitPixels: 640000,
        partialClippedPixels: 12000,
        nonZeroCloudPixels: 510000,
        earlyExitPixels: 490000,
        budgetExhaustedPixels: 0,
        maxSteps: 412,
        densityCalls: 120000000,
        radianceCalls: 42000000,
        nonZeroDensitySamples: 55000000,
        emptySkipMetres: 18500000,
        remainingTransSum: 140000.5,
        queue0Tiles: 0,
        queue1Tiles: 0,
        queue2Tiles: 3600,
      },
    });
    assert.ok(Math.abs((parsed.latest?.highShellMs ?? 0) - 0.24) < 1e-6);
    assert.ok(Math.abs((parsed.latest?.cloudPassesMs ?? 0) - 58.76) < 1e-6);
    assert.equal(parsed.counters?.densityCalls, 120000000);
  });

  it('rejects negative timings or malformed records', () => {
    assert.throws(
      () =>
        readCloudGpuDiagnostics({
          timestampsSupported: true,
          adapterVendor: '',
          adapterArchitecture: '',
          adapterDescription: '',
          internalWidth: 1280,
          internalHeight: 720,
          outputWidth: 1280,
          outputHeight: 720,
          cloudsEnabled: true,
          aaMode: 'taa',
          hdrPipeline: 'cesium',
          hasHorizon: false,
          latest: {
            frameSerial: 1,
            fieldMs: -1,
            marchMs: 0,
            resolveMs: 0,
            compositeMs: 0,
            displayMs: 0,
            cloudPassesMs: 0,
          },
          samples: [],
        }),
      TypeError
    );
  });
});
