/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { SceneColorTarget } from '../../../src/render/gpu/SceneColorTarget.js';
import { PostProcessPipeline } from '../../../src/render/features/postProcess/PostProcessPipeline.js';
import type { SceneColorSnapshot } from '../../../src/render/gpu/SceneColorTarget.js';
import { PostProcessStageContract } from '../../../src/render/features/postProcess/PostProcessStageContract.js';
import type { PostProcessResource } from '../../../src/render/features/postProcess/PostProcessTypes.js';
import type { SceneFrameEffect } from '../../../src/render/pipeline/contracts/SceneFrameEffect.js';
import { NativeColorStage } from './NativeColorStage.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
/**
 * @private A real logical color descriptor; no graph/aliasing behavior is reproduced in this fixture.
 */
function _color(
  id: string,
  domain: PostProcessResource['descriptor']['domain'],
  lifetime: NonNullable<PostProcessResource['lifetime']>,
  width: number,
  height: number,
  resolution: PostProcessResource['descriptor']['resolution'] = 'output'
): PostProcessResource {
  return {
    id,
    resourceType: 'texture',
    lifetime,
    descriptor: { domain, resolution, width, height, format: 'rgba16float' },
  };
}
/**
 * @private Read actual native resource/factory state explicitly, never per frame.
 */
function _state(backend: WebGPUBackend) {
  return {
    textures: backend.textureCount,
    buffers: backend.bufferCount,
    registry: backend.resources.resourceCount,
  };
}
/**
 * @private Prepare real stages after plan scratch allocation, then publish the test effect only after all native consumers succeed.
 */
async function _prepare(
  backend: WebGPUBackend,
  pipeline: PostProcessPipeline,
  source: SceneColorSnapshot,
  width: number,
  height: number
) {
  const src = _color('source', 'scene-linear', 'imported', width, height, 'internal');
  const a = _color('a', 'scene-linear', 'transient', width, height);
  const b = _color('b', 'scene-linear', 'transient', width, height);
  const c = _color('c', 'scene-linear', 'transient', width, height);
  const out = _color('out', 'srgb-encoded', 'presentation', width, height);
  const pairs = [
    [src, a],
    [a, b],
    [b, c],
    [c, out],
  ] as const;
  const stages = pairs.map(
    ([input, output], index) =>
      new NativeColorStage(
        backend,
        new PostProcessStageContract({
          name: 'copy' + index,
          phase: index === 0 ? 'temporal' : index === 3 ? 'display-output' : 'hdr-after-temporal',
          history: index === 0,
          colorInput: input.id,
          colorOutput: output.id,
          inputDomain: input.descriptor.domain,
          outputDomain: output.descriptor.domain,
          inputResolution: input.descriptor.resolution,
          outputResolution: output.descriptor.resolution,
        })
      )
  );
  const plan = pipeline.preparePlan({ resources: [src, a, b, c, out], stages });
  try {
    await stages[0]!.prepare(source, 'rgba16float', plan.targets.get('a')!.view);
    await stages[1]!.prepare(plan.targets.get('a')!, 'rgba16float', plan.targets.get('b')!.view);
    await stages[2]!.prepare(plan.targets.get('b')!, 'rgba16float', plan.targets.get('c')!.view);
    await stages[3]!.prepare(plan.targets.get('c')!, backend.format);
    return { plan, stages };
  } catch (error) {
    for (const stage of stages) {
      stage.destroy();
    }
    pipeline.releasePlan(plan);
    throw error;
  }
}
/**
 * @private Native readback is encoded in the same Scene submit; only the actual map request waits for completion.
 */
function _pixel(bytes: ArrayBuffer, width: number, height: number) {
  const data = new DataView(bytes);
  const base = Math.floor(height / 2) * 256 + Math.floor(width / 2) * 8;
  const result: number[] = [];
  for (let channel = 0; channel < 4; channel++) {
    const word = data.getUint16(base + channel * 2, true);
    const sign = word & 32768 ? -1 : 1;
    const exponent = (word >> 10) & 31;
    const fraction = word & 1023;
    result.push(
      exponent === 0
        ? (sign * 2 ** -14 * fraction) / 1024
        : exponent === 31
          ? fraction
            ? NaN
            : sign * Infinity
          : sign * 2 ** (exponent - 15) * (1 + fraction / 1024)
    );
  }
  return result;
}
/**
 * @private Exercise production plan/targets/executor inside the original Backend draw/transaction with true Worker rAF and canvas presentation.
 */
async function _run(canvas: OffscreenCanvas) {
  const backend = await WebGPUBackend.create(
    canvas,
    { width: 16, height: 8, pixelRatio: 1, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const pipeline = new PostProcessPipeline(backend);
  const source = new SceneColorTarget(backend);
  const errors: string[] = [];
  const counts = { textures: 0, views: 0, groups: 0, buffers: 0, writes: 0, submits: 0, passes: 0 };
  const nativeTexture = device.createTexture.bind(device);
  const nativeView = backend.createTextureView.bind(backend);
  const nativeGroup = device.createBindGroup.bind(device);
  const nativeBuffer = device.createBuffer.bind(device);
  const nativeWrite = device.queue.writeBuffer.bind(device.queue);
  const nativeSubmit = device.queue.submit.bind(device.queue);
  const nativeEncoder = device.createCommandEncoder.bind(device);
  device.createTexture = (descriptor) => {
    counts.textures++;
    return nativeTexture(descriptor);
  };
  backend.createTextureView = (texture, descriptor) => {
    counts.views++;
    return nativeView(texture, descriptor);
  };
  device.createBindGroup = (descriptor) => {
    counts.groups++;
    return nativeGroup(descriptor);
  };
  device.createBuffer = (descriptor) => {
    counts.buffers++;
    return nativeBuffer(descriptor);
  };
  device.queue.writeBuffer = (...args: Parameters<GPUQueue['writeBuffer']>) => {
    counts.writes++;
    nativeWrite(...args);
  };
  device.queue.submit = (commands) => {
    counts.submits++;
    nativeSubmit(commands);
  };
  device.createCommandEncoder = (descriptor) => {
    const command = nativeEncoder(descriptor);
    const begin = command.beginRenderPass.bind(command);
    command.beginRenderPass = (descriptor) => {
      counts.passes++;
      return begin(descriptor);
    };
    return command;
  };
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  device.pushErrorScope('validation');
  let scopeOpen = true;
  let active: Awaited<ReturnType<typeof _prepare>> | undefined;
  let readback: GPUBuffer | undefined;
  let copy = false;
  let start = 0;
  const readSize = { width: 16, height: 8 };
  const effect: SceneFrameEffect = {
    get surface() {
      return source.snapshot;
    },
    surfaceClear: { r: 0.25, g: 0.5, b: 0.75, a: 1 },
    /** Original Backend opens the real transaction before providing its borrowed inputs. */
    beginFrame(encoder, inputs) {
      start = backend.frameSubmissionSerial;
      pipeline.beginFrame(active!.plan, encoder, inputs.depth?.view);
    },
    /** Encode actual copy stages and optional readback without adding a second submit. */
    encode(encoder, _inputs, presentation) {
      const current = active!;
      current.stages[3]!.output = presentation;
      try {
        pipeline.encode();
        if (copy) {
          encoder.copyTextureToBuffer(
            { texture: current.plan.targets.get('c')!.texture },
            { buffer: readback!, bytesPerRow: 256 },
            [readSize.width, readSize.height]
          );
        }
      } finally {
        current.stages[3]!.output = undefined;
      }
    },
    /** Native serial proves acceptance even if a later observer throws. */
    endFrame() {
      pipeline.endFrame(backend.frameSubmissionSerial > start);
    },
  };
  try {
    source.publish(source.prepare(readSize));
    active = await _prepare(backend, pipeline, source.snapshot!, 16, 8);
    backend.setFrameEffect(effect);
    const alias = {
      textures: active.plan.targets.textureCount,
      bytes: active.plan.targets.byteLength,
      aIsC: active.plan.targets.get('a') === active.plan.targets.get('c'),
      aIsB: active.plan.targets.get('a') === active.plan.targets.get('b'),
    };
    readback = backend.createBufferResource({
      size: 256 * 8,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    copy = true;
    await new Promise(requestAnimationFrame);
    backend.draw();
    copy = false;
    await readback.mapAsync(GPUMapMode.READ);
    const pixel = _pixel(readback.getMappedRange(), 16, 8);
    readback.unmap();
    backend.releaseBufferResource(readback);
    readback = undefined;
    const stableBefore = { ...counts };
    const serial = backend.frameSubmissionSerial;
    const frame = active.stages[0]!.lastFrame!;
    for (let index = 0; index < 24; index++) {
      await new Promise(requestAnimationFrame);
      backend.draw();
    }
    const stableAfter = { ...counts };
    const stableSerial = backend.frameSubmissionSerial - serial;
    const frameReused = active.stages.every((stage) => stage.lastFrame === frame);
    const borrowedCleared = frame?.targets === undefined && frame.depth === undefined;
    const faults = [];
    for (const kind of ['stage', 'beforeSubmit', 'afterSubmit']) {
      const previous = backend.frameSubmissionSerial;
      const submit = device.queue.submit;
      const end = backend.endNativeFrame.bind(backend);
      if (kind === 'stage') {
        active.stages[1]!.fail = true;
      }
      if (kind === 'beforeSubmit') {
        device.queue.submit = () => {
          throw new Error('Intentional postprocess queue rejection');
        };
      }
      if (kind === 'afterSubmit') {
        backend.endNativeFrame = () => {
          end();
          throw new Error('Intentional postprocess post-submit observer');
        };
      }
      let failure;
      try {
        backend.draw();
      } catch (error) {
        failure = String(error);
      } finally {
        active.stages[1]!.fail = false;
        device.queue.submit = submit;
        backend.endNativeFrame = end;
      }
      const accepted = backend.frameSubmissionSerial - previous;
      const settled = active.stages[0]!.settlements.at(-1);
      const released = active.stages.every((stage) => stage.viewReleased) && frame?.targets === undefined;
      backend.draw();
      faults.push({
        kind,
        failure,
        accepted,
        settled,
        released,
        recovered: backend.frameSubmissionSerial === previous + accepted + 1,
      });
    }
    // A second native target allocation fails after one parent is created; the existing complete plan remains displayed.
    const beforePartial = _state(backend);
    const create = backend.createTextureResource.bind(backend);
    let allocation = 0;
    let partial;
    backend.createTextureResource = (descriptor) => {
      if (++allocation === 2) {
        throw new Error('Intentional postprocess scratch allocation failure');
      }
      return create(descriptor);
    };
    try {
      await _prepare(backend, pipeline, source.snapshot!, 8, 8);
    } catch (error) {
      partial = String(error);
    } finally {
      backend.createTextureResource = create;
    }
    const afterPartial = _state(backend);
    backend.draw();
    const previous = active;
    const nextSource = source.prepare({ width: 8, height: 8 });
    const next = await _prepare(backend, pipeline, nextSource, 8, 8);
    for (const stage of previous.stages) {
      stage.destroy();
    }
    pipeline.releasePlan(previous.plan);
    source.publish(nextSource);
    active = next;
    backend.applyResize(8, 8);
    backend.draw();
    const resized = {
      textures: active.plan.targets.textureCount,
      bytes: active.plan.targets.byteLength,
      width: active.plan.targets.get('a')!.width,
      serial: backend.frameSubmissionSerial,
    };
    backend.setFrameEffect(undefined);
    for (const stage of active.stages) {
      stage.destroy();
    }
    pipeline.releasePlan(active.plan);
    active = undefined;
    source.destroy();
    const final = _state(backend);
    const offBefore = { ...counts };
    const offSerial = backend.frameSubmissionSerial;
    for (let index = 0; index < 4; index++) {
      await new Promise(requestAnimationFrame);
      backend.draw();
    }
    const off = {
      submissions: backend.frameSubmissionSerial - offSerial,
      passes: counts.passes - offBefore.passes,
      textures: counts.textures - offBefore.textures,
      groups: counts.groups - offBefore.groups,
    };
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
      alias,
      pixel,
      stableBefore,
      stableAfter,
      stableSerial,
      frameReused,
      borrowedCleared,
      faults,
      partial,
      beforePartial,
      afterPartial,
      resized,
      final,
      off,
      errors,
      planBuildCount: pipeline.planBuildCount,
    };
  } finally {
    backend.setFrameEffect(undefined);
    if (backend.frameActive) {
      backend.abortFrame();
    }
    if (active !== undefined) {
      pipeline.endFrame(false);
      for (const stage of active.stages) {
        stage.destroy();
      }
      pipeline.releasePlan(active.plan);
    }
    pipeline.destroy();
    source.destroy();
    if (readback !== undefined) {
      backend.releaseBufferResource(readback);
    }
    if (scopeOpen) {
      await device.popErrorScope();
    }
    backend.destroy();
  }
}
/** Actual result/failure from the real transferred canvas; no success placeholder or simulated pixels. */
scope.onmessage = (event) => {
  void _run(event.data.canvas as OffscreenCanvas).then(
    (result) => scope.postMessage({ type: 'result', result }),
    (error) =>
      scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) })
  );
};
