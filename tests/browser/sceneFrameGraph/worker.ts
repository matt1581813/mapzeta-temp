/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { SceneColorTarget } from '../../../src/render/gpu/SceneColorTarget.js';
import type { SceneColorFormat, SceneColorSnapshot } from '../../../src/render/gpu/SceneColorTarget.js';
import { FrameGraph } from '../../../src/render/pipeline/frameGraph/FrameGraph.js';
import { FrameGraphExecutor } from '../../../src/render/pipeline/frameGraph/FrameGraphExecutor.js';
import { runModelUploadContract } from './modelUploadContract.js';
import { runSurfaceContentContract } from './surfaceContentContract.js';
import {
  runExternalImageWarmupContract,
  runExternalImageWarmupLossContract,
} from './externalImageWarmupContract.js';
import { runPassStateContract } from './passStateContract.js';

interface TestScope {
  onmessage: (() => void) | null;
  postMessage(value: unknown): void;
  close(): void;
}
const scope = self as unknown as TestScope;
/** Decode the native IEEE-754 half representation only for actual GPU readback evidence. */
function _half(word: number): number {
  const sign = word & 32768 ? -1 : 1;
  const exponent = (word >> 10) & 31;
  const fraction = word & 1023;
  return exponent === 0
    ? sign * 2 ** -14 * (fraction / 1024)
    : exponent === 31
      ? fraction
        ? NaN
        : sign * Infinity
      : sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}
/** Encode a real target clear followed by readback through prepared graph callbacks on the same caller-owned encoder.
 * @param backend Actual Scene GPU owner.
 * @param snapshot Actual current target.
 * @param retire Actual owner, only when testing active-frame destruction.
 * @returns Actual decoded center pixel, lifecycle facts and graph order; no pixel result is synthesized.
 */
async function _read(backend: WebGPUBackend, snapshot: SceneColorSnapshot, retire?: SceneColorTarget) {
  const device = backend.device;
  const float = snapshot.format.includes('float');
  const expected = float ? [1.5, -0.25, 4, 0.5] : [0.2, 0.4, 0.6, 0.8];
  const stride = 256;
  const buffer = backend.createBufferResource({
    size: stride * snapshot.height,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  const graph = new FrameGraph();
  const color = graph.addResource({ id: 'color', resourceType: 'texture', lifetime: 'persistent' });
  const output = graph.addResource({ id: 'readback', resourceType: 'buffer', lifetime: 'imported' });
  const clear = graph.addPass({
    name: 'real-color-clear',
    attachments: { colors: [{ resource: color, loadOp: 'clear', storeOp: 'store' }] },
  });
  const copy = graph.addPass({
    name: 'real-readback',
    type: 'readback',
    reads: [color],
    writes: [output],
    requiresSubmissionCommit: true,
  });
  const order: string[] = [];
  const descriptor: GPURenderPassDescriptor = {
    colorAttachments: [
      {
        view: snapshot.view,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: expected[0]!, g: expected[1]!, b: expected[2]!, a: expected[3]! },
      },
    ],
  };
  const executor = new FrameGraphExecutor<void>(graph.compile(), [
    {
      pass: copy,
      encode(encoder) {
        order.push('copy');
        encoder.copyTextureToBuffer({ texture: snapshot.texture }, { buffer, bytesPerRow: stride }, [
          snapshot.width,
          snapshot.height,
        ]);
      },
    },
    {
      pass: clear,
      encode(encoder) {
        order.push('clear');
        const pass = encoder.beginRenderPass(descriptor);
        pass.end();
      },
    },
  ]);
  let beforeSettle = 0;
  try {
    const encoder = backend.beginFrame();
    try {
      executor.encode(encoder, undefined);
      retire?.destroy();
      beforeSettle = backend.textureCount;
    } catch (error) {
      backend.abortFrame();
      throw error;
    }
    backend.endFrame();
    await buffer.mapAsync(GPUMapMode.READ);
    try {
      const bytes = new DataView(buffer.getMappedRange());
      const texelBytes = snapshot.byteLength / (snapshot.width * snapshot.height);
      const base = Math.floor(snapshot.height / 2) * stride + Math.floor(snapshot.width / 2) * texelBytes;
      const pixel: number[] = [];
      for (let component = 0; component < 4; component++) {
        pixel.push(
          snapshot.format === 'rgba32float'
            ? bytes.getFloat32(base + component * 4, true)
            : snapshot.format === 'rgba16float'
              ? _half(bytes.getUint16(base + component * 2, true))
              : bytes.getUint8(
                  base + (snapshot.format === 'bgra8unorm' && component < 3 ? 2 - component : component)
                ) / 255
        );
      }
      return {
        format: snapshot.format,
        byteLength: snapshot.byteLength,
        pixel,
        order,
        beforeSettle,
        afterSettle: backend.textureCount,
        submission: backend.frameSubmissionSerial,
      };
    } finally {
      buffer.unmap();
    }
  } finally {
    backend.releaseBufferResource(buffer);
  }
}

/** Run real native target/executor/default Scene-frame checks; fixture faults occur only at native preparation or a local encoding boundary.
 * @returns Actual GPU pixels, accepted submission serials, one-pass stable-frame counters and complete retirement evidence.
 * @throws Native/API/fixture assertion failure; the test host preserves it with build identities.
 */
async function _run() {
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(16, 8),
    { width: 16, height: 8, pixelRatio: 1, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const target = new SceneColorTarget(backend);
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  device.pushErrorScope('validation');
  let scopeOpen = true;
  try {
    const info = backend.adapterInfo;
    const adapter = {
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
    };
    const current = target.prepare({ width: 2, height: 3 });
    target.publish(current);
    let stable = true;
    for (let iteration = 0; iteration < 300; iteration++) {
      stable &&=
        target.prepare({ width: 2, height: 3 }) === current && target.snapshot?.view === current.view;
    }
    const originalView = backend.createTextureView;
    let failedViewPreserved = false;
    backend.createTextureView = () => {
      throw new Error('intentional target view failure');
    };
    try {
      target.prepare({ width: 4, height: 3 });
    } catch (error) {
      failedViewPreserved =
        error instanceof Error &&
        /intentional/.test(error.message) &&
        target.snapshot === current &&
        target.prepared === undefined &&
        backend.textureCount === 1;
    } finally {
      backend.createTextureView = originalView;
    }
    const candidate = target.prepare({ width: 4, height: 3 });
    const atomicResize = target.snapshot === current && backend.textureCount === 2;
    target.publish(candidate);
    const afterResize = backend.textureCount;
    const rounds = [];
    for (const format of ['rgba16float', 'rgba32float', 'rgba8unorm', 'bgra8unorm'] as const) {
      const snapshot = target.prepare({ width: 2, height: 3, format });
      target.publish(snapshot);
      rounds.push(await _read(backend, snapshot));
    }
    // A real encoded pass fails before submit. The original transaction discards, then the same device successfully renders again.
    const serialBeforeFailure = backend.frameSubmissionSerial;
    const failGraph = new FrameGraph();
    const failPass = failGraph.addPass({ name: 'actual-pass-then-fault' });
    const failed = new FrameGraphExecutor<void>(failGraph.compile(), [
      {
        pass: failPass,
        encode(encoder) {
          const pass = encoder.beginRenderPass(target.snapshot!.renderPass);
          pass.end();
          throw new Error('intentional encoding failure');
        },
      },
    ]);
    let discarded = false;
    const encoder = backend.beginFrame();
    try {
      failed.encode(encoder, undefined);
    } catch (error) {
      backend.abortFrame();
      discarded =
        error instanceof Error &&
        /intentional encoding/.test(error.message) &&
        !backend.frameActive &&
        backend.frameSubmissionSerial === serialBeforeFailure;
    }
    const recovery = await _read(backend, target.snapshot!);
    let nativePasses = 0;
    const descriptors = new Set<GPURenderPassDescriptor>();
    const nativePassLabels: string[] = [];
    const originalBegin = backend.beginFrame;
    /** Observe actual native pass identity/label;the original Backend still owns all recording and submission. */
    backend.beginFrame = function (this: WebGPUBackend) {
      const command = originalBegin.call(this);
      const begin = command.beginRenderPass;
      /** Read GPUObjectBase.label from the actual native result,not a synthetic descriptor copy. */
      command.beginRenderPass = function (this: GPUCommandEncoder, descriptor: GPURenderPassDescriptor) {
        nativePasses++;
        descriptors.add(descriptor);
        const pass = begin.call(this, descriptor);
        nativePassLabels.push(pass.label);
        return pass;
      };
      return command;
    };
    const beforeDefault = backend.frameSubmissionSerial;
    try {
      for (let frame = 0; frame < 4; frame++) {
        await new Promise<number>((resolve) => requestAnimationFrame(resolve));
        backend.draw();
      }
    } finally {
      backend.beginFrame = originalBegin;
    }
    const defaultFrames = {
      submissions: backend.frameSubmissionSerial - beforeDefault,
      nativePasses,
      descriptors: descriptors.size,
      liveTextures: backend.textureCount,
    };
    const retirement = await _read(backend, target.snapshot!, target);
    const validation = await device.popErrorScope();
    scopeOpen = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    return {
      adapter,
      stable,
      failedViewPreserved,
      atomicResize,
      afterResize,
      rounds,
      discarded,
      recovery,
      defaultFrames,
      nativePassLabels,
      retirement,
      remaining: {
        buffers: backend.bufferCount,
        textures: backend.textureCount,
        registry: backend.resources.resourceCount,
        framesActive: backend.frameActive,
      },
      errors,
    };
  } finally {
    if (backend.frameActive) {
      backend.abortFrame();
    }
    target.destroy();
    if (scopeOpen) {
      await device.popErrorScope();
    }
    backend.destroy();
  }
}
/** Deliver actual hardware completion or its concrete failure; no success placeholder is sent. */
scope.onmessage = () => {
  void _run()
    .then(async (result) =>
      scope.postMessage({
        type: 'result',
        result: {
          ...result,
          modelUpload: await runModelUploadContract(),
          surfaceContent: await runSurfaceContentContract(),
          externalImageWarmup: await runExternalImageWarmupContract(),
          externalImageWarmupLoss: await runExternalImageWarmupLossContract(),
          passState: await runPassStateContract(),
        },
      })
    )
    .catch((error) =>
      scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) })
    );
};
