/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { SceneColorTarget } from '../../../src/render/gpu/SceneColorTarget.js';
import { UnrealSdrSettings } from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrSettings.js';
import { UnrealSdrLutPass } from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrLutPass.js';
import { UnrealSdrOutputPass } from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrOutputPass.js';
import { UnrealSdrDisplayConsumer } from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrDisplayConsumer.js';
import { createBlueNoiseTexture } from '../../../src/render/features/postProcess/dither/BlueNoiseDither.js';
import { HdrConfiguration } from '../../../src/shared/postProcess/HdrConfiguration.js';
import type { SceneFrameEffect } from '../../../src/render/pipeline/contracts/SceneFrameEffect.js';
import { originalNumerics, originalLookup } from './originalNumerics.js';
import type { UnrealReference } from './originalNumerics.js';
const scope = self as unknown as DedicatedWorkerGlobalScope;

/** Read an actual mapped copy and release the mapping before later writes/copies.
 * @param buffer Native readback buffer after its preceding real queue submission.
 * @param count Byte count in the requested pixel rows.
 * @returns Actual byte array; no source image is synthesized.
 * @private
 */
async function _read(buffer: GPUBuffer, count: number): Promise<number[]> {
  await buffer.mapAsync(GPUMapMode.READ);
  try {
    return Array.from(new Uint8Array(buffer.getMappedRange(), 0, count));
  } finally {
    buffer.unmap();
  }
}
/** Snapshot explicit actual owner counts at low-frequency test boundaries.
 * @param backend Sole native owner.
 * @returns Its current texture/buffer/registry counts.
 * @private
 */
function _state(backend: WebGPUBackend) {
  return {
    textures: backend.textureCount,
    buffers: backend.bufferCount,
    registry: backend.resources.resourceCount,
  };
}

/** Original all-node RGB10A2 readback and54native output cases, preserving one-code/one-byte thresholds.
 * @param backend Sole native Scene frame owner.
 * @param reference Frozen independent native HLSL expectations.
 * @returns Actual maximum errors, case counts and owned-resource cleanup observations.
 * @throws Original numerical threshold or native ownership/submit failure.
 * @private
 */
async function _originalDisplay(backend: WebGPUBackend, reference: UnrealReference) {
  const before = _state(backend);
  const input = new SceneColorTarget(backend);
  const output = new SceneColorTarget(backend);
  const settings = new UnrealSdrSettings();
  const lut = new UnrealSdrLutPass(backend);
  const dither = createBlueNoiseTexture(backend);
  let display: UnrealSdrOutputPass | undefined;
  let readback: GPUBuffer | undefined;
  try {
    input.publish(input.prepare({ width: 4, height: 4, format: 'rgba32float' }));
    output.publish(
      output.prepare({ width: 4, height: 4, format: backend.format as 'bgra8unorm' | 'rgba8unorm' })
    );
    await lut.prepare();
    display = new UnrealSdrOutputPass(
      backend,
      input.snapshot!,
      lut.snapshot!,
      backend.createTextureView(dither)
    );
    await display.prepare();
    readback = backend.createBufferResource({
      size: 1024 * 32 * 4,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const command = backend.beginFrame();
    lut.encode(command, settings.snapshot.parameters);
    command.copyTextureToBuffer(
      { texture: lut.snapshot!.texture },
      { buffer: readback, bytesPerRow: 4096 },
      [1024, 32]
    );
    backend.endFrame();
    await readback.mapAsync(GPUMapMode.READ);
    let maxLutCodeError = 0;
    try {
      const words = new Uint32Array(readback.getMappedRange());
      for (let b = 0; b < 32; b++) {
        for (let g = 0; g < 32; g++) {
          for (let r = 0; r < 32; r++) {
            const word = words[g * 1024 + b * 32 + r]!;
            const index = (b * 1024 + g * 32 + r) * 4;
            for (let channel = 0; channel < 3; channel++) {
              const expected = Math.round(Math.min(1, Math.max(0, reference.lut[index + channel]!)) * 1023);
              const delta = Math.abs(((word >>> (channel * 10)) & 1023) - expected);
              maxLutCodeError = Math.max(maxLutCodeError, delta);
              if (delta > 1) {
                throw new Error(
                  'Original UE LUT code mismatch ' + JSON.stringify({ r, g, b, channel, delta })
                );
              }
            }
            if (word >>> 30) {
              throw new Error('Original UE LUT alpha must remain zero');
            }
          }
        }
      }
    } finally {
      readback.unmap();
    }
    let count = 0;
    let maxByteError = 0;
    const examples = [];
    for (const multiplier of [0.5, 1, 2]) {
      for (const alpha of [0, 0.25, 1]) {
        for (const color of [
          [0, 0, 0],
          [0.001, 0.02, 0.1],
          [0.18, 0.18, 0.18],
          [1, 0.2, 0.01],
          [0, 0, 16],
          [256, 8, 1],
        ]) {
          const serial = backend.frameSubmissionSerial;
          const encoder = backend.beginFrame();
          const pass = encoder.beginRenderPass({
            colorAttachments: [
              {
                view: input.snapshot!.view,
                loadOp: 'clear',
                storeOp: 'store',
                clearValue: { r: color[0]! * alpha, g: color[1]! * alpha, b: color[2]! * alpha, a: alpha },
              },
            ],
          });
          pass.end();
          display.encode(encoder, output.snapshot!.view, multiplier, 0);
          encoder.copyTextureToBuffer(
            { texture: output.snapshot!.texture },
            { buffer: readback, bytesPerRow: 256 },
            [1, 1]
          );
          backend.endFrame();
          if (backend.frameSubmissionSerial !== serial + 1) {
            throw new Error('UE output added a submission');
          }
          const actual = await _read(readback, 4);
          const expected = originalLookup(
            color.map((value) => value * multiplier),
            reference
          ).map((value) => Math.round(Math.min(1, Math.max(0, value)) * alpha * 255));
          if (backend.format === 'bgra8unorm') {
            expected.reverse();
          }
          expected.push(Math.round(alpha * 255));
          for (let channel = 0; channel < 4; channel++) {
            const delta = Math.abs(actual[channel]! - expected[channel]!);
            maxByteError = Math.max(maxByteError, delta);
            if (delta > 1) {
              throw new Error(
                'Original UE display mismatch ' +
                  JSON.stringify({ multiplier, alpha, color, expected, actual })
              );
            }
          }
          if (alpha === 0.25 && color[0] === 1) {
            examples.push({ multiplier, alpha, color, actual, expected });
          }
          count++;
        }
      }
    }
    return { count, maxByteError, maxLutCodeError, lutNodes: 32768, alphaZero: true, examples, before };
  } finally {
    if (backend.frameActive) {
      backend.abortFrame();
    }
    display?.destroy();
    backend.releaseTextureResource(dither);
    lut.destroy();
    lut.destroy();
    input.destroy();
    output.destroy();
    if (readback !== undefined) {
      backend.releaseBufferResource(readback);
    }
  }
}

/** Exercise actual current-frame LUT publication, A/B/A uniform addresses, stable real frames and failed GPU submissions.
 * @param backend Real transferred-canvas Backend; native factory wrappers only observe actual GPU calls.
 * @param counts Mutable observation counters for native creation/upload/pass/submit operations.
 * @param reference Independent native HLSL lattice for checking actual exposure-only output pixels.
 * @returns Accepted/discarded pixels and actual stable-frame statistics.
 * @throws Native frame/resource or pixel restoration failure.
 * @private
 */
async function _transactions(
  backend: WebGPUBackend,
  counts: {
    textures: number;
    views: number;
    groups: number;
    buffers: number;
    writes: number;
    submits: number;
    lutPasses: number;
    outputPasses: number;
  },
  reference: UnrealReference
) {
  const configuration = HdrConfiguration.normalize({
    unreal: { exposure: { physicalCamera: false, compensation: 0 } },
  });
  const settings = new UnrealSdrSettings(configuration.unreal);
  const a = settings.snapshot;
  settings.update(
    HdrConfiguration.normalize({ unreal: { exposure: { compensation: 1 } } }, configuration).unreal
  );
  const exposed = settings.snapshot;
  const input = new SceneColorTarget(backend);
  const output = new SceneColorTarget(backend);
  const otherA = new SceneColorTarget(backend);
  const otherB = new SceneColorTarget(backend);
  const b = new UnrealSdrSettings(
    HdrConfiguration.normalize({
      unreal: {
        exposure: { physicalCamera: false, compensation: 0 },
        whiteBalance: { temperature: 3200, tint: 0.15 },
      },
    }).unreal
  ).snapshot;
  let consumer: UnrealSdrDisplayConsumer | undefined;
  let readback: GPUBuffer | undefined;
  let frameStart = 0;
  let capture = false;
  const clear = { r: 0.18, g: 0.4, b: 1, a: 1 };
  try {
    input.publish(input.prepare({ width: 4, height: 4, format: 'rgba32float' }));
    for (const target of [output, otherA, otherB]) {
      target.publish(
        target.prepare({ width: 4, height: 4, format: backend.format as 'bgra8unorm' | 'rgba8unorm' })
      );
    }
    readback = backend.createBufferResource({
      size: 768,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    consumer = new UnrealSdrDisplayConsumer(backend, input.snapshot!, a);
    const first = consumer.prepare();
    const sharedPromise = first === consumer.prepare();
    await first;
    const serial = backend.frameSubmissionSerial;
    const encoder = backend.beginFrame();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        { view: input.snapshot!.view, loadOp: 'clear', storeOp: 'store', clearValue: clear },
      ],
    });
    pass.end();
    const destinations = [output.snapshot!, otherB.snapshot!, otherA.snapshot!];
    const values = [a, b, a];
    const beforeAba = { ...counts };
    for (let index = 0; index < 3; index++) {
      consumer.configure(values[index]!);
      consumer.encode(encoder, destinations[index]!.view);
      encoder.copyTextureToBuffer(
        { texture: destinations[index]!.texture },
        { buffer: readback, bytesPerRow: 256, offset: index * 256 },
        [1, 1]
      );
    }
    backend.endFrame();
    consumer.endFrame(true);
    const bytes = await _read(readback, 516);
    const aba = {
      pixels: [bytes.slice(0, 4), bytes.slice(256, 260), bytes.slice(512, 516)],
      serialDelta: backend.frameSubmissionSerial - serial,
      lutEncodes: counts.lutPasses - beforeAba.lutPasses,
    };
    otherA.destroy();
    otherB.destroy();
    const effect: SceneFrameEffect = {
      get surface() {
        return input.snapshot;
      },
      surfaceClear: clear,
      /** Retain the original serial so an after-submit observer error still commits actual GPU work. */
      beginFrame() {
        frameStart = backend.frameSubmissionSerial;
      },
      /** Encode current output with the original Scene encoder and optional actual numerical readback. */
      encode(command, _inputs, presentation) {
        consumer!.encode(command, presentation);
        if (capture) {
          consumer!.encode(command, output.snapshot!.view);
          command.copyTextureToBuffer(
            { texture: output.snapshot!.texture },
            { buffer: readback!, bytesPerRow: 256 },
            [1, 1]
          );
        }
      },
      /** Only the actual Backend serial determines LUT publication; discarded encoding does not alter committed content. */
      endFrame() {
        consumer!.endFrame(backend.frameSubmissionSerial !== frameStart);
      },
    };
    backend.setFrameEffect(effect);
    backend.draw();
    const stableBefore = { ...counts };
    const stableSerial = backend.frameSubmissionSerial;
    for (let index = 0; index < 24; index++) {
      await new Promise(requestAnimationFrame);
      backend.draw();
    }
    const stableAfter = { ...counts };
    const stableFrames = backend.frameSubmissionSerial - stableSerial;
    const faults = [];
    const exposureBefore = { ...counts };
    const exposureSerial = backend.frameSubmissionSerial;
    consumer.configure(exposed);
    capture = true;
    backend.draw();
    capture = false;
    const exposurePixel = await _read(readback, 4);
    const expectedExposure = originalLookup([clear.r * 2, clear.g * 2, clear.b * 2], reference).map((value) =>
      Math.round(Math.min(1, Math.max(0, value)) * 255)
    );
    if (backend.format === 'bgra8unorm') {
      expectedExposure.reverse();
    }
    expectedExposure.push(255);
    const exposureOnly = {
      sameParameters: exposed.parameters === a.parameters,
      lutEncodes: counts.lutPasses - exposureBefore.lutPasses,
      serialDelta: backend.frameSubmissionSerial - exposureSerial,
      pixel: exposurePixel,
      expected: expectedExposure,
      before: exposureBefore,
      after: { ...counts },
    };
    consumer.configure(a);
    backend.draw();
    for (const fault of ['lutStage', 'outputStage', 'beforeSubmit', 'afterSubmit']) {
      consumer.configure(b);
      const before = backend.frameSubmissionSerial;
      const nativeEncoder = backend.device.createCommandEncoder;
      const nativeSubmit = backend.device.queue.submit;
      const nativeEnd = backend.endNativeFrame.bind(backend);
      if (fault === 'lutStage' || fault === 'outputStage') {
        backend.device.createCommandEncoder = (descriptor) => {
          const command = nativeEncoder.call(backend.device, descriptor);
          const begin = command.beginRenderPass.bind(command);
          command.beginRenderPass = (descriptor) => {
            if (
              descriptor.label ===
              (fault === 'lutStage' ? 'Internal UE SDR CombineLUTs' : 'Internal UE SDR LUT display')
            ) {
              throw new Error('Intentional UE ' + fault + ' failure');
            }
            return begin(descriptor);
          };
          return command;
        };
      }
      if (fault === 'beforeSubmit') {
        backend.device.queue.submit = () => {
          throw new Error('Intentional UE submit rejection');
        };
      }
      if (fault === 'afterSubmit') {
        backend.endNativeFrame = () => {
          nativeEnd();
          throw new Error('Intentional UE after-submit observer');
        };
      }
      let failure;
      try {
        backend.draw();
      } catch (error) {
        failure = String(error);
      } finally {
        backend.device.createCommandEncoder = nativeEncoder;
        backend.device.queue.submit = nativeSubmit;
        backend.endNativeFrame = nativeEnd;
      }
      const accepted = backend.frameSubmissionSerial - before;
      consumer.configure(a);
      capture = true;
      backend.draw();
      capture = false;
      const pixel = await _read(readback, 4);
      faults.push({
        fault,
        failure,
        accepted,
        pixel,
        recovered: backend.frameSubmissionSerial === before + accepted + 1,
      });
    }
    return { sharedPromise, aba, stableBefore, stableAfter, stableFrames, exposureOnly, faults };
  } finally {
    backend.setFrameEffect(undefined);
    if (backend.frameActive) {
      backend.abortFrame();
    }
    consumer?.destroy();
    input.destroy();
    output.destroy();
    otherA.destroy();
    otherB.destroy();
    if (readback !== undefined) {
      backend.releaseBufferResource(readback);
    }
  }
}

/** Verify partial LUT allocation failure and a genuinely created native display group returned after cancellation.
 * @param backend Real native owner with current input texture.
 * @returns Actual before/after registry counts and error results.
 * @throws Unexpected resource/cleanup error.
 * @private
 */
async function _lifetime(backend: WebGPUBackend) {
  const input = new SceneColorTarget(backend);
  input.publish(input.prepare({ width: 4, height: 4, format: 'rgba32float' }));
  const before = _state(backend);
  const nativeView = backend.createTextureView.bind(backend);
  backend.createTextureView = () => {
    backend.createTextureView = nativeView;
    throw new Error('Intentional UE LUT view failure');
  };
  let partialError;
  const partial = new UnrealSdrLutPass(backend);
  try {
    await partial.prepare();
  } catch (error) {
    partialError = String(error);
  } finally {
    partial.destroy();
    backend.createTextureView = nativeView;
  }
  const afterPartial = _state(backend);
  const nativeGroup = backend.createBindGroup.bind(backend);
  let release!: () => void;
  let notify!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    notify = resolve;
  });
  // Codex,2026-11-07: the output material now borrows source, LUT and blue noise.
  backend.createBindGroup = async (descriptor) => {
    const value = await nativeGroup(descriptor);
    if (Array.from(descriptor.entries).length === 3) {
      notify();
      await gate;
    }
    return value;
  };
  const consumer = new UnrealSdrDisplayConsumer(backend, input.snapshot!, new UnrealSdrSettings().snapshot);
  const work = consumer.prepare().then(
    () => ({ ok: true, error: undefined }),
    (error) => ({ ok: false, error: String(error) })
  );
  // A native failure before the intended held material must report that failure,
  // rather than leave this fixture waiting for an event that can no longer occur.
  await Promise.race([
    started,
    work.then((result) => {
      throw new Error('UE display never reached its material hold: ' + JSON.stringify(result));
    }),
  ]);
  const held = _state(backend);
  consumer.destroy();
  release();
  const cancelled = await work;
  backend.createBindGroup = nativeGroup;
  consumer.destroy();
  const after = _state(backend);
  input.destroy();
  return { before, partialError, afterPartial, held, cancelled, after };
}

/** Run actual numerical/native ownership acceptance on a real transferred canvas.
 * @param canvas OffscreenCanvas transferred from the fixture page.
 * @returns Preserved native results, actual adapter identity and resource/error observations.
 * @throws Real native/case/owner failure, never converted to a successful default.
 * @private
 */
async function _run(canvas: OffscreenCanvas) {
  const backend = await WebGPUBackend.create(
    canvas,
    { width: 4, height: 4, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const errors: string[] = [];
  const counts = {
    textures: 0,
    views: 0,
    groups: 0,
    buffers: 0,
    writes: 0,
    submits: 0,
    lutPasses: 0,
    outputPasses: 0,
  };
  let scopeOpen = true;
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  device.pushErrorScope('validation');
  const texture = device.createTexture.bind(device);
  const view = backend.createTextureView.bind(backend);
  const group = device.createBindGroup.bind(device);
  const buffer = device.createBuffer.bind(device);
  const write = device.queue.writeBuffer.bind(device.queue);
  const submit = device.queue.submit.bind(device.queue);
  const encoder = device.createCommandEncoder.bind(device);
  device.createTexture = (descriptor) => {
    counts.textures++;
    return texture(descriptor);
  };
  backend.createTextureView = (parent, descriptor) => {
    counts.views++;
    return view(parent, descriptor);
  };
  device.createBindGroup = (descriptor) => {
    counts.groups++;
    return group(descriptor);
  };
  device.createBuffer = (descriptor) => {
    counts.buffers++;
    return buffer(descriptor);
  };
  device.queue.writeBuffer = (...args: Parameters<GPUQueue['writeBuffer']>) => {
    counts.writes++;
    write(...args);
  };
  device.queue.submit = (commands) => {
    counts.submits++;
    submit(commands);
  };
  device.createCommandEncoder = (descriptor) => {
    const value = encoder(descriptor);
    const begin = value.beginRenderPass.bind(value);
    value.beginRenderPass = (descriptor) => {
      if (descriptor.label === 'Internal UE SDR CombineLUTs') {
        counts.lutPasses++;
      }
      if (descriptor.label === 'Internal UE SDR LUT display') {
        counts.outputPasses++;
      }
      return begin(descriptor);
    };
    return value;
  };
  try {
    const reference = (await (await fetch('/testAssets/unrealSdr/fixtures.json')).json()) as UnrealReference;
    scope.postMessage({ type: 'progress', stage: 'numerical-start' });
    const numerical = await originalNumerics(backend, reference);
    const afterNumerical = _state(backend);
    scope.postMessage({
      type: 'progress',
      stage: 'numerical-complete',
      numerical,
      resources: afterNumerical,
    });
    const display = await _originalDisplay(backend, reference);
    const afterDisplay = _state(backend);
    scope.postMessage({ type: 'progress', stage: 'display-complete', display, resources: afterDisplay });
    const transactions = await _transactions(backend, counts, reference);
    const afterTransactions = _state(backend);
    scope.postMessage({
      type: 'progress',
      stage: 'transactions-complete',
      transactions,
      resources: afterTransactions,
    });
    const lifetime = await _lifetime(backend);
    const final = _state(backend);
    scope.postMessage({ type: 'progress', stage: 'lifetime-complete', lifetime, resources: final });
    const validation = await device.popErrorScope();
    scopeOpen = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    // Native GPUAdapterInfo is not structured-cloneable. Publish its plain
    // identity fields, as the existing real-GPU acceptance gates do.
    const info = backend.adapterInfo;
    return {
      adapter: {
        vendor: info.vendor,
        architecture: info.architecture,
        device: info.device,
        description: info.description,
      },
      numerical,
      afterNumerical,
      display,
      afterDisplay,
      transactions,
      afterTransactions,
      lifetime,
      final,
      errors,
    };
  } finally {
    if (backend.frameActive) {
      backend.abortFrame();
    }
    if (scopeOpen) {
      await device.popErrorScope();
    }
    backend.destroy();
  }
}
/** Deliver the actual result or concrete failure from the one transferred canvas; no render-loop replacement is installed. */
scope.onmessage = (event) => {
  void _run(event.data.canvas as OffscreenCanvas)
    .then((result) => scope.postMessage({ type: 'result', result }))
    .catch((error) =>
      scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) })
    );
};
