/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { SceneColorTarget } from '../../../src/render/gpu/SceneColorTarget.js';
import { HdrDisplayConsumer } from '../../../src/render/features/postProcess/hdr/HdrDisplayConsumer.js';
import { CesiumHdrSettings } from '../../../src/render/features/postProcess/hdr/CesiumHdrSettings.js';
import type { CesiumHdrSettingsSnapshot } from '../../../src/render/features/postProcess/hdr/CesiumHdrSettings.js';
import { HdrConfiguration } from '../../../src/shared/postProcess/HdrConfiguration.js';
import { Tonemapper } from '../../../src/shared/postProcess/Tonemapper.js';
import type { SceneFrameEffect } from '../../../src/render/pipeline/contracts/SceneFrameEffect.js';
import { originalCases } from './originalNumerics.js';
import { OriginalDisplayReference } from './OriginalDisplayReference.js';
import type { HdrDisplayAtmosphere } from '../../../src/render/features/postProcess/hdr/HdrDisplayConsumer.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
/**
 * @private Explicit registry observation, outside production encoding.
 */
function _state(backend: WebGPUBackend) {
  return {
    textures: backend.textureCount,
    buffers: backend.bufferCount,
    registry: backend.resources.resourceCount,
  };
}
/**
 * @private Preserve original byte tolerance and actual UNORM channel order.
 */
function _compare(actual: readonly number[], rgba: readonly number[], format: GPUTextureFormat): number {
  const expected = format === 'bgra8unorm' ? [rgba[2]!, rgba[1]!, rgba[0]!, rgba[3]!] : rgba;
  let maximum = 0;
  for (let index = 0; index < 4; index++) {
    const error = Math.abs(actual[index]! - expected[index]!);
    if (!Number.isFinite(error) || error > 1) {
      throw new Error('Original Cesium HDR byte mismatch: ' + JSON.stringify({ actual, expected, error }));
    }
    maximum = Math.max(maximum, error);
  }
  return maximum;
}
/**
 * @private Actual readback waits only for its mapping, never for ordinary frame scheduling.
 */
async function _read(buffer: GPUBuffer, length: number): Promise<number[]> {
  await buffer.mapAsync(GPUMapMode.READ);
  try {
    return Array.from(new Uint8Array(buffer.getMappedRange(), 0, length));
  } finally {
    buffer.unmap();
  }
}
/**
 * @private Derive one native setting through the real normalized configuration owner.
 */
function _settings(operator: number, exposure: number, gamma: number): CesiumHdrSettingsSnapshot {
  const owner = new HdrConfiguration({
    enabled: true,
    cesium: { tonemapper: Object.values(Tonemapper)[operator], exposure, gamma, white: [4, 8, 16] },
  });
  const settings = new CesiumHdrSettings();
  settings.update(owner.getSnapshot());
  return settings.getSnapshot();
}
/**
 * @private Compare the actual compatibility branch against the unchanged original vertex-buffer shader in the same Scene submit.
 */
async function _compatibility(
  backend: WebGPUBackend,
  display: HdrDisplayConsumer,
  input: SceneColorTarget,
  output: SceneColorTarget,
  readback: GPUBuffer
) {
  const reference = new OriginalDisplayReference(backend, input.snapshot!);
  const target = new SceneColorTarget(backend);
  const rows = [];
  const cases: {
    readonly color: readonly number[];
    readonly alpha: number;
    readonly atmosphere: HdrDisplayAtmosphere | undefined;
  }[] = [
    { color: [0, 0, 0], alpha: 0, atmosphere: undefined },
    {
      color: [16, 2, 0.0625],
      alpha: 0.25,
      atmosphere: { colorBalance: [1, 0.9, 1.1, 1.2], displayOptions: [1.1, 0, 0, 0] },
    },
    {
      color: [0.125, 0.5, 4],
      alpha: 1,
      atmosphere: { colorBalance: [0.8, 1, 1.1, 0.7], displayOptions: [0.9, 0, 0, 0] },
    },
    { color: [1, 1, 1], alpha: 1, atmosphere: undefined },
  ];
  try {
    target.publish(
      target.prepare({ width: 1, height: 1, format: backend.format as 'rgba8unorm' | 'bgra8unorm' })
    );
    await reference.prepare();
    for (const test of cases) {
      reference.configure(test.atmosphere);
      const serial = backend.frameSubmissionSerial;
      const command = backend.beginFrame();
      const pass = command.beginRenderPass({
        colorAttachments: [
          {
            view: input.snapshot!.view,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: {
              r: test.color[0]! * test.alpha,
              g: test.color[1]! * test.alpha,
              b: test.color[2]! * test.alpha,
              a: test.alpha,
            },
          },
        ],
      });
      pass.end();
      display.encode(command, output.snapshot!.view, test.atmosphere);
      reference.encode(command, target.snapshot!.view);
      command.copyTextureToBuffer(
        { texture: output.snapshot!.texture },
        { buffer: readback, bytesPerRow: 256 },
        [1, 1]
      );
      command.copyTextureToBuffer(
        { texture: target.snapshot!.texture },
        { buffer: readback, bytesPerRow: 256, offset: 256 },
        [1, 1]
      );
      backend.endFrame();
      const bytes = await _read(readback, 260);
      const actual = bytes.slice(0, 4);
      const original = bytes.slice(256, 260);
      const equal = actual.every((value, index) => value === original[index]);
      if (!equal) {
        throw new Error(
          'Original compatibility display changed: ' + JSON.stringify({ test, actual, original })
        );
      }
      rows.push({ actual, original, equal, serialDelta: backend.frameSubmissionSerial - serial });
    }
    return rows;
  } finally {
    if (backend.frameActive) {
      backend.abortFrame();
    }
    reference.destroy();
    target.destroy();
  }
}
/**
 * @private Real native partial uniform failure and late already-created material after owner retirement.
 */
async function _lifetime(backend: WebGPUBackend, input: SceneColorTarget) {
  const before = _state(backend);
  const partial = new HdrDisplayConsumer(backend, input.snapshot!);
  const create = backend.createUniformBindGroup.bind(backend);
  let partialError;
  backend.createUniformBindGroup = () => {
    throw new Error('Intentional HDR uniform binding failure');
  };
  try {
    await partial.prepare();
  } catch (error) {
    partialError = String(error);
  } finally {
    backend.createUniformBindGroup = create;
    partial.destroy();
  }
  const afterPartial = _state(backend);
  const lateInput = new SceneColorTarget(backend);
  lateInput.publish(lateInput.prepare({ width: 1, height: 1, format: 'rgba32float' }));
  const lateBefore = _state(backend);
  const controller = new AbortController();
  const late = new HdrDisplayConsumer(backend, lateInput.snapshot!, controller.signal);
  const native = backend.createBindGroup.bind(backend);
  let release!: () => void;
  let arrived!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const arrival = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  backend.createBindGroup = async (descriptor) => {
    const group = await native(descriptor);
    if (Array.from(descriptor.entries).length === 1) {
      arrived();
      await gate;
    }
    return group;
  };
  const pending = late.prepare().then(
    () => ({ ok: true, error: '' }),
    (error) => ({ ok: false, error: String(error) })
  );
  let result;
  try {
    await arrival;
    controller.abort();
    late.destroy();
    release();
    result = await pending;
  } finally {
    backend.createBindGroup = native;
    release();
    late.destroy();
  }
  const lateAfter = _state(backend);
  lateInput.destroy();
  return { before, partialError, afterPartial, lateBefore, lateAfter, result, after: _state(backend) };
}
/**
 * @private Run unchanged540numerical cases and true Backend frames, retaining all observed native results.
 */
async function _run(canvas: OffscreenCanvas) {
  const backend = await WebGPUBackend.create(
    canvas,
    { width: 1, height: 1, pixelRatio: 1, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const input = new SceneColorTarget(backend);
  const output = new SceneColorTarget(backend);
  const otherB = new SceneColorTarget(backend);
  const otherA = new SceneColorTarget(backend);
  const errors: string[] = [];
  const counts = { textures: 0, views: 0, groups: 0, buffers: 0, writes: 0, submits: 0, hdrPasses: 0 };
  const texture = device.createTexture.bind(device);
  const view = backend.createTextureView.bind(backend);
  const group = device.createBindGroup.bind(device);
  const buffer = device.createBuffer.bind(device);
  const write = device.queue.writeBuffer.bind(device.queue);
  const submit = device.queue.submit.bind(device.queue);
  const encoder = device.createCommandEncoder.bind(device);
  const descriptors = new Set<GPURenderPassDescriptor>();
  let collectOffsets = false;
  const offsets: number[] = [];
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
    const command = encoder(descriptor);
    const begin = command.beginRenderPass.bind(command);
    command.beginRenderPass = (descriptor) => {
      const pass = begin(descriptor);
      if (descriptor.label === 'Cesium HDR display transform and output encoding') {
        counts.hdrPasses++;
        descriptors.add(descriptor);
        const bind = pass.setBindGroup.bind(pass);
        pass.setBindGroup = (
          index,
          binding,
          dynamic?: Iterable<number> | Uint32Array,
          start?: number,
          length?: number
        ) => {
          if (collectOffsets && index === 1) {
            offsets.push(Array.from(dynamic!)[0]!);
          }
          if (start === undefined) {
            bind(index, binding, dynamic);
          } else {
            bind(index, binding, dynamic as Uint32Array, start, length!);
          }
        };
      }
      return pass;
    };
    return command;
  };
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  device.pushErrorScope('validation');
  let scopeOpen = true;
  let display: HdrDisplayConsumer | undefined;
  let readback: GPUBuffer | undefined;
  const clear = { r: 0, g: 0, b: 0, a: 1 };
  let current: CesiumHdrSettingsSnapshot | undefined;
  let captureRecovery = false;
  try {
    input.publish(input.prepare({ width: 1, height: 1, format: 'rgba32float' }));
    output.publish(
      output.prepare({ width: 1, height: 1, format: backend.format as 'rgba8unorm' | 'bgra8unorm' })
    );
    display = new HdrDisplayConsumer(backend, input.snapshot!);
    const first = display.prepare();
    const sharedPromise = first === display.prepare();
    await first;
    const unprepared = new HdrDisplayConsumer(backend, input.snapshot!);
    let unpreparedError;
    const unpreparedEncoder = backend.beginFrame();
    try {
      unprepared.encode(unpreparedEncoder, output.snapshot!.view);
    } catch (error) {
      unpreparedError = String(error);
    } finally {
      backend.abortFrame();
      unprepared.destroy();
    }
    readback = backend.createBufferResource({
      size: 768,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const clearPass: GPURenderPassDescriptor = {
      colorAttachments: [
        { view: input.snapshot!.view, loadOp: 'clear', storeOp: 'store', clearValue: clear },
      ],
    };
    let count = 0;
    let maxByteError = 0;
    const examples = [];
    for (const test of originalCases) {
      current = _settings(test.operator, test.exposure, test.gamma);
      clear.r = test.color[0] * test.alpha;
      clear.g = test.color[1] * test.alpha;
      clear.b = test.color[2] * test.alpha;
      clear.a = test.alpha;
      const serial = backend.frameSubmissionSerial;
      const command = backend.beginFrame();
      try {
        const pass = command.beginRenderPass(clearPass);
        pass.end();
        display.encode(command, output.snapshot!.view, undefined, current);
        command.copyTextureToBuffer(
          { texture: output.snapshot!.texture },
          { buffer: readback, bytesPerRow: 256 },
          [1, 1]
        );
        backend.endFrame();
      } catch (error) {
        if (backend.frameActive) {
          backend.abortFrame();
        }
        throw error;
      }
      if (backend.frameSubmissionSerial !== serial + 1) {
        throw new Error('Native HDR display added a submission');
      }
      const actual = await _read(readback, 4);
      maxByteError = Math.max(maxByteError, _compare(actual, test.expected, backend.format));
      if (test.exposure === 2 && test.gamma === 2.2 && test.alpha === 0.25 && test.color[0] === 16) {
        examples.push({
          operator: test.operator,
          actual,
          expected:
            backend.format === 'bgra8unorm'
              ? [test.expected[2], test.expected[1], test.expected[0], test.expected[3]]
              : test.expected,
        });
      }
      count++;
    }
    // The original single owner may encode A/B/A before one submit: none of those UBO addresses may be overwritten.
    otherB.publish(
      otherB.prepare({ width: 1, height: 1, format: backend.format as 'rgba8unorm' | 'bgra8unorm' })
    );
    otherA.publish(
      otherA.prepare({ width: 1, height: 1, format: backend.format as 'rgba8unorm' | 'bgra8unorm' })
    );
    clear.r = 16;
    clear.g = 2;
    clear.b = 0.0625;
    clear.a = 1;
    const a = _settings(0, 0.5, 2.2);
    const b = _settings(0, 2, 2.2);
    const destinations = [output.snapshot!, otherB.snapshot!, otherA.snapshot!];
    const values = [a, b, a];
    const serial = backend.frameSubmissionSerial;
    const command = backend.beginFrame();
    collectOffsets = true;
    try {
      const pass = command.beginRenderPass(clearPass);
      pass.end();
      for (let index = 0; index < 3; index++) {
        display.encode(command, destinations[index]!.view, undefined, values[index]);
        command.copyTextureToBuffer(
          { texture: destinations[index]!.texture },
          { buffer: readback, bytesPerRow: 256, offset: index * 256 },
          [1, 1]
        );
      }
      backend.endFrame();
    } finally {
      collectOffsets = false;
    }
    const packed = await _read(readback, 516);
    const aba = [packed.slice(0, 4), packed.slice(256, 260), packed.slice(512, 516)];
    for (let index = 0; index < 3; index++) {
      const expected = originalCases.find(
        (test) =>
          test.operator === 0 &&
          test.exposure === (index === 1 ? 2 : 0.5) &&
          test.gamma === 2.2 &&
          test.alpha === 1 &&
          test.color[0] === 16
      )!.expected;
      _compare(aba[index]!, expected, backend.format);
    }
    const sameFrame = {
      pixels: aba,
      distinctOffsets: new Set(offsets).size,
      offsets,
      serialDelta: backend.frameSubmissionSerial - serial,
      descriptorCount: descriptors.size,
    };
    otherB.destroy();
    otherA.destroy();
    const compatibility = await _compatibility(backend, display, input, output, readback);
    backend.releaseBufferResource(readback);
    readback = undefined;
    current = a;
    const effect: SceneFrameEffect = {
      get surface() {
        return input.snapshot;
      },
      surfaceClear: clear,
      /** Original Backend owns the encoder and surface clear; this display has no before-surface producer. */
      beginFrame() {},
      /** One real canvas transform using the unchanged same Scene encoder. */
      encode(command, _inputs, presentation) {
        display!.encode(command, presentation, undefined, current);
        if (captureRecovery) {
          display!.encode(command, output.snapshot!.view, undefined, current);
          command.copyTextureToBuffer(
            { texture: output.snapshot!.texture },
            { buffer: readback!, bytesPerRow: 256 },
            [1, 1]
          );
        }
      },
      /** No temporal history is owned by the display consumer. */
      endFrame() {},
    };
    backend.setFrameEffect(effect);
    backend.draw();
    const stableBefore = { ...counts };
    const beforeSerial = backend.frameSubmissionSerial;
    for (let index = 0; index < 24; index++) {
      await new Promise(requestAnimationFrame);
      backend.draw();
    }
    const stableAfter = { ...counts };
    const stableSerial = backend.frameSubmissionSerial - beforeSerial;
    readback = backend.createBufferResource({
      size: 256,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const faults = [];
    for (const fault of ['stage', 'beforeSubmit', 'afterSubmit']) {
      current = b;
      const serial = backend.frameSubmissionSerial;
      const nativeSubmit = device.queue.submit;
      const nativeEnd = backend.endNativeFrame.bind(backend);
      const nativeEncoder = device.createCommandEncoder;
      if (fault === 'stage') {
        device.createCommandEncoder = (descriptor) => {
          const command = nativeEncoder.call(device, descriptor);
          const begin = command.beginRenderPass.bind(command);
          command.beginRenderPass = (descriptor) => {
            if (descriptor.label === 'Cesium HDR display transform and output encoding') {
              throw new Error('Intentional HDR native pass failure');
            }
            return begin(descriptor);
          };
          return command;
        };
      }
      if (fault === 'beforeSubmit') {
        device.queue.submit = () => {
          throw new Error('Intentional HDR submit rejection');
        };
      }
      if (fault === 'afterSubmit') {
        backend.endNativeFrame = () => {
          nativeEnd();
          throw new Error('Intentional HDR after-submit observer');
        };
      }
      let failure;
      try {
        backend.draw();
      } catch (error) {
        failure = String(error);
      } finally {
        device.createCommandEncoder = nativeEncoder;
        device.queue.submit = nativeSubmit;
        backend.endNativeFrame = nativeEnd;
      }
      const accepted = backend.frameSubmissionSerial - serial;
      const borrowed =
        (display as unknown as { readonly _attachment: { readonly view: GPUTextureView | undefined } })
          ._attachment.view === undefined;
      current = a;
      captureRecovery = true;
      backend.draw();
      captureRecovery = false;
      const recoveredPixel = await _read(readback, 4);
      faults.push({
        fault,
        failure,
        accepted,
        borrowed,
        recoveredPixel,
        recovered: backend.frameSubmissionSerial === serial + accepted + 1,
      });
    }
    backend.releaseBufferResource(readback);
    readback = undefined;
    backend.setFrameEffect(undefined);
    const lifetime = await _lifetime(backend, input);
    display.destroy();
    let destroyedError;
    const rejected = backend.beginFrame();
    try {
      display.encode(rejected, output.snapshot!.view);
    } catch (error) {
      destroyedError = String(error);
    } finally {
      backend.abortFrame();
    }
    input.destroy();
    output.destroy();
    const final = _state(backend);
    const validation = await device.popErrorScope();
    scopeOpen = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    return {
      adapter: {
        vendor: backend.adapterInfo.vendor,
        architecture: backend.adapterInfo.architecture,
        device: backend.adapterInfo.device,
        description: backend.adapterInfo.description,
      },
      format: backend.format,
      sharedPromise,
      unpreparedError,
      compatibility,
      numerical: { count, maxByteError, toleranceBytes: 1, examples },
      sameFrame,
      stableBefore,
      stableAfter,
      stableSerial,
      faults,
      lifetime,
      destroyedError,
      final,
      errors,
    };
  } finally {
    backend.setFrameEffect(undefined);
    if (backend.frameActive) {
      backend.abortFrame();
    }
    display?.destroy();
    otherB.destroy();
    otherA.destroy();
    input.destroy();
    output.destroy();
    if (readback !== undefined) {
      backend.releaseBufferResource(readback);
    }
    if (scopeOpen) {
      await device.popErrorScope();
    }
    backend.destroy();
  }
}
/** Deliver only actual native evidence or its concrete failure. */
scope.onmessage = (event) => {
  void _run(event.data.canvas as OffscreenCanvas).then(
    (result) => scope.postMessage({ type: 'result', result }),
    (error) =>
      scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) })
  );
};
