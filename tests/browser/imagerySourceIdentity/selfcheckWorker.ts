import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { ImageryTextureArrayPool } from '../../../src/render/globe/imagery/ImageryTextureArrayPool.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import { PublicationQueue } from '../../../src/render/resources/PublicationQueue.js';
import { Scene } from '../../../src/render/scene/Scene.js';
import { ComputeSubmissionProbe } from '../shared/ComputeSubmissionProbe.js';
import {
  GpuTextureFingerprint,
  type FingerprintRequest,
  type FingerprintResult,
} from './GpuTextureFingerprint.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
let continuation: (() => void) | undefined;
/**
 * @private Check real native evidence without replacing the probe's implementation.
 */
function _check(value: unknown, message: string): asserts value {
  if (!value) {
    throw new Error(message);
  }
}
/**
 * @private Compare actual GPU bytes to independent input fixtures.
 */
function _same(actual: Uint8Array, expected: Uint8Array, label: string): void {
  _check(actual.length === expected.length, label + ' byte length');
  for (let i = 0; i < actual.length; i++) {
    _check(actual[i] === expected[i], label + ' byte ' + i + ': ' + actual[i] + ' != ' + expected[i]);
  }
}
/**
 * @private Wait at a screenshot milestone while the original native Scene continues rendering.
 */
function _phase(name: string): Promise<void> {
  return new Promise((resolve) => {
    continuation = resolve;
    scope.postMessage({ type: 'phase', name });
  });
}

/** Validate actual sampled texels/array mips and UBO bytes through the same real Scene encoder,including rejected submission recovery.
 * @param canvas Transferred native presentation surface.
 * @returns Exact-byte,original-frame and actual resource-retirement evidence.
 * @throws Actual GPU or assertion error;no precision/time fallback is accepted.
 */
async function _run(canvas: OffscreenCanvas) {
  const errors: string[] = [];
  const expectedErrors: string[] = [];
  const scene = new Scene([0.06, 0.12, 0.18, 1], {}, {}, 256, 192);
  const backend = await WebGPUBackend.create(
    canvas,
    { width: 256, height: 192, clearColor: [0.06, 0.12, 0.18, 1] },
    scene.backgroundColor
  );
  const pool = new ImageryTextureArrayPool({ backend });
  let fingerprint: GpuTextureFingerprint | undefined;
  let observer: ComputeSubmissionProbe | undefined;
  const tasks = new FrameTasksRuntime(scene, {
    /** No main task drives the renderer. */ sendMainFrameSignal() {},
  });
  const publications = new PublicationQueue();
  const pipeline = new FramePipeline(backend, scene, tasks, publications);
  const scheduler = new FrameScheduler(
    pipeline,
    {
      /** Preserve the one explicit rejection while surfacing every unexpected native failure. */ reportFrameError(
        error
      ) {
        if (String(error).includes('intentional compute contract submit rejection')) {
          expectedErrors.push(String(error));
        } else {
          errors.push(String(error));
        }
      },
    },
    scope,
    240
  );
  const source = backend.createTextureResource({
    size: [8, 8],
    mipLevelCount: 4,
    format: 'rgba8unorm',
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING,
  });
  const dummy = backend.createTextureResource({
    size: [8, 8],
    mipLevelCount: 4,
    format: 'rgba8unorm',
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING,
  });
  const material = backend.createBufferResource({
    size: 12320,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const alignment = backend.device.limits.minUniformBufferOffsetAlignment;
  const spatial = backend.createBufferResource({
    size: alignment + 144,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const mipPixels: Uint8Array[] = [];
  const materialA = new Uint32Array(3080);
  const materialB = new Uint32Array(3080);
  const spatialWords = new Uint32Array(36);
  for (let mip = 0; mip < 4; mip++) {
    const width = 8 >> mip;
    const rgba = new Uint8Array(width * width * 4);
    for (let y = 0; y < width; y++) {
      for (let x = 0; x < width; x++) {
        rgba.set(
          [
            (x * 17 + y * 11 + mip * 31) % 256,
            (x * 7 + y * 41 + mip * 13) % 256,
            (x * 29 + y * 3 + mip * 19) % 256,
            (x * 5 + y * 23 + mip * 37) % 256,
          ],
          (y * width + x) * 4
        );
      }
    }
    mipPixels.push(rgba);
    backend.device.queue.writeTexture({ texture: source, mipLevel: mip }, rgba, { bytesPerRow: width * 4 }, [
      width,
      width,
    ]);
    backend.device.queue.writeTexture(
      { texture: dummy, mipLevel: mip },
      new Uint8Array(rgba.length).fill(239),
      { bytesPerRow: width * 4 },
      [width, width]
    );
  }
  for (let i = 0; i < materialA.length; i++) {
    materialA[i] = (0x3f800000 + i * 7919) >>> 0;
    materialB[i] = (0x41000000 + i * 3571) >>> 0;
  }
  materialA[2] = 0x7fc12345;
  materialA[3] = 0x80000000;
  materialB[2] = 0x7fc54321;
  materialB[3] = 0x80000000;
  for (let i = 0; i < spatialWords.length; i++) {
    spatialWords[i] = (0x40000000 + i * 8191) >>> 0;
  }
  backend.device.queue.writeBuffer(material, 0, materialA);
  backend.device.queue.writeBuffer(spatial, alignment, spatialWords);
  const dummyReceipt = pool.registerSource({
    texture: dummy,
    sampler: { minFilter: 'nearest', magFilter: 'nearest' },
  });
  const receipt = pool.registerSource({
    texture: source,
    sampler: { minFilter: 'nearest', magFilter: 'nearest' },
  });
  await pool.ensureResident([dummyReceipt, receipt]);
  const residency = pool.getResidency(receipt)!;
  _check(residency.layer !== 0, 'Array-layer test must use a nonzero native layer');
  _check(
    (residency.bank.texture.usage & GPUTextureUsage.COPY_SRC) === 0,
    'Probe must not require new array COPY_SRC usage'
  );
  const queue = backend.device.queue;
  const nativeDone = queue.onSubmittedWorkDone;
  let completionCalls = 0;
  /** Any queue completion wait after ordinary initialization is a real probe failure. */
  queue.onSubmittedWorkDone = function () {
    completionCalls++;
    return nativeDone.call(this);
  };
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const requests: FingerprintRequest[] = [
    { kind: 'texture', key: 'source', texture: source, dimension: '2d', layer: 0 },
    {
      kind: 'texture',
      key: 'array',
      texture: residency.bank.texture,
      dimension: '2d-array',
      layer: residency.layer,
    },
    { kind: 'uniform', key: 'spatial', buffer: spatial, offset: alignment, byteLength: 144 },
    { kind: 'uniform', key: 'material', buffer: material, offset: 0, byteLength: 12320 },
  ];
  /** Check all copied bytes;the CPU array is only the independently written fixture,never a substitute probe output. */
  function verify(result: FingerprintResult[], expectedMaterial: Uint32Array): void {
    _check(result.length === 10, 'Expected8mip+2UBO records');
    for (const item of result) {
      if (item.kind === 'texture') {
        _same(item.data, mipPixels[item.mip!]!, item.key + ' mip' + item.mip);
      } else {
        _same(
          item.data,
          new Uint8Array((item.key === 'material' ? expectedMaterial : spatialWords).buffer),
          item.key
        );
      }
    }
  }
  try {
    fingerprint = await GpuTextureFingerprint.create(backend, {
      maximumBatchBytes: 65536,
      maximumDispatches: 32,
    });
    backend.setFrameInspection(fingerprint);
    observer = new ComputeSubmissionProbe(backend);
    scheduler.configure(true, 240);
    scope.postMessage({ type: 'stage', name: 'nativeCapture' });
    const first = await fingerprint.capture(requests);
    verify(first, materialA);
    const firstObservation = structuredClone(observer.snapshot);
    observer.stop();
    observer = undefined;
    await _phase('first');
    const changed = Uint32Array.from(materialB);
    backend.device.queue.writeBuffer(material, 0, changed);
    changed.fill(0);
    const serialBeforeReject = backend.frameSubmissionSerial;
    const mapsBeforeReject = fingerprint.statistics.mapCount;
    observer = new ComputeSubmissionProbe(backend, true);
    let rejection: string | undefined;
    try {
      await fingerprint.capture(requests);
    } catch (error) {
      rejection = String(error);
    }
    _check(rejection?.includes('not accepted'), 'Rejected native frame returned data');
    _check(backend.frameSubmissionSerial === serialBeforeReject, 'Rejected frame advanced native serial');
    _check(fingerprint.statistics.mapCount === mapsBeforeReject, 'Rejected encoder mapped old data');
    const rejectionObservation = structuredClone(observer.snapshot);
    observer.stop();
    observer = undefined;
    observer = new ComputeSubmissionProbe(backend);
    const retry = fingerprint.capture(requests);
    scheduler.configure(true, 240);
    const recovered = await retry;
    verify(recovered, materialB);
    const recoveryObservation = structuredClone(observer.snapshot);
    observer.stop();
    observer = undefined;
    await _phase('recovered');
    const statistics = fingerprint.statistics;
    backend.clearFrameInspection(fingerprint);
    fingerprint.destroy();
    fingerprint = undefined;
    await _phase('restored');
    scheduler.destroy();
    tasks.destroy();
    publications.destroy();
    queue.onSubmittedWorkDone = nativeDone;
    pool.releaseSource(receipt);
    pool.releaseSource(dummyReceipt);
    pool.destroy();
    backend.releaseTextureResource(source);
    backend.releaseTextureResource(dummy);
    backend.releaseBufferResource(material);
    backend.releaseBufferResource(spatial);
    _check(completionCalls === 0, 'Probe introduced queue completion waits');
    _check(errors.length === 0, errors.join('\n'));
    _check(expectedErrors.length === 1, 'Explicit rejection count');
    const resources = {
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      registry: backend.resources.resourceCount,
    };
    _check(
      Object.values(resources).every((value) => value === 0),
      'Resources did not retire'
    );
    return {
      status: 'passed',
      arrayLayer: residency.layer,
      arrayUsage: residency.bank.texture.usage,
      spatialOffset: alignment,
      byteRecords: first.map((record) => ({
        key: record.key,
        kind: record.kind,
        mip: record.mip,
        bytes: record.data.length,
      })),
      firstObservation,
      rejectionObservation,
      recoveryObservation,
      rejection,
      statistics,
      completionCalls,
      frames: scene.frameNumber,
      submits: backend.frameSubmissionSerial,
      resources,
      errors,
      expectedErrors,
    };
  } finally {
    observer?.stop();
    if (fingerprint !== undefined) {
      backend.clearFrameInspection(fingerprint);
      fingerprint.destroy();
    }
    queue.onSubmittedWorkDone = nativeDone;
    scheduler.destroy();
    tasks.destroy();
    publications.destroy();
    pool.destroy();
    backend.destroy();
  }
}

/** Only explicit startup/phase commands control this finite fixture;native rAF remains the frame driver. */
scope.onmessage = (event) => {
  if (event.data.type === 'continue') {
    const done = continuation;
    continuation = undefined;
    done?.();
    return;
  }
  if (event.data.canvas !== undefined) {
    void _run(event.data.canvas).then(
      (report) => {
        scope.postMessage({ type: 'result', report });
        scope.close();
      },
      (error) => {
        scope.postMessage({
          type: 'result',
          report: { status: 'failed', failure: error instanceof Error ? error.stack : String(error) },
        });
        scope.close();
      }
    );
  }
};
