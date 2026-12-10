/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { SceneColorTarget } from '../../../src/render/gpu/SceneColorTarget.js';
import { HdrCompositeConsumer } from '../../../src/render/features/postProcess/hdr/HdrCompositeConsumer.js';
import { HdrDisplayConsumer } from '../../../src/render/features/postProcess/hdr/HdrDisplayConsumer.js';
import { PostProcessPipeline } from '../../../src/render/features/postProcess/PostProcessPipeline.js';
import { PostProcessStageContract } from '../../../src/render/features/postProcess/PostProcessStageContract.js';
import type { PostProcessResource } from '../../../src/render/features/postProcess/PostProcessTypes.js';
import type { SceneFrameEffect } from '../../../src/render/pipeline/contracts/SceneFrameEffect.js';
import { HdrConfiguration } from '../../../src/shared/postProcess/HdrConfiguration.js';
import { CesiumHdrSettings } from '../../../src/render/features/postProcess/hdr/CesiumHdrSettings.js';
import { OriginalCompositeReference } from './OriginalCompositeReference.js';
import { originalCases } from './originalNumerics.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
/**
 * @private Observe explicit native ownership outside ordinary encoding.
 */
function _state(b: WebGPUBackend) {
  return { textures: b.textureCount, buffers: b.bufferCount, registry: b.resources.resourceCount };
}
/**
 * @private Read actual FP32 output bytes after their original Scene submission.
 */
async function _read(buffer: GPUBuffer, length = 16): Promise<Uint8Array> {
  await buffer.mapAsync(GPUMapMode.READ);
  try {
    return new Uint8Array(buffer.getMappedRange(), 0, length).slice();
  } finally {
    buffer.unmap();
  }
}
/**
 * @private Original1e-6float assertions; all values come from GPU memory.
 */
function _compare(actual: readonly number[], expected: readonly number[]): void {
  for (let i = 0; i < 4; i++) {
    if (!Number.isFinite(actual[i]) || Math.abs(actual[i]! - expected[i]!) > 1e-6) {
      throw new Error('Original common-HDR output changed: ' + JSON.stringify({ actual, expected }));
    }
  }
}
/**
 * @private Validate nonzero body energy, coverage and independent storage scales against the untouched original shader.
 */
async function _reference(
  b: WebGPUBackend,
  source: SceneColorTarget,
  output: SceneColorTarget,
  readback: GPUBuffer
) {
  const sun = new SceneColorTarget(b);
  const moon = new SceneColorTarget(b);
  const target = new SceneColorTarget(b);
  let product: HdrCompositeConsumer | undefined;
  let reference: OriginalCompositeReference | undefined;
  const before = _state(b);
  const rows = [];
  try {
    for (const owner of [sun, moon]) {
      owner.publish(owner.prepare({ width: 1, height: 1 }));
    }
    target.publish(target.prepare({ width: 1, height: 1, format: 'rgba32float' }));
    const base = {
      exposureEV100: originalCases[0].exposureEV100,
      sourceScale: 4,
      sunScale: 2,
      moonScale: 0.5,
    };
    product = new HdrCompositeConsumer(
      b,
      source.snapshot!,
      { ...base, nativeHdr: true },
      { sun: sun.snapshot!, moon: moon.snapshot! }
    );
    reference = new OriginalCompositeReference(b, [
      source.snapshot!.view,
      sun.snapshot!.view,
      moon.snapshot!.view,
    ]);
    await product.prepare();
    await reference.prepare();
    for (const nativeHdr of [false, true]) {
      for (const unlit of [false, true]) {
        product.configurePhotometry({ ...base, nativeHdr, unlit });
        reference.configure([0.125, 0.25, 1, unlit ? (nativeHdr ? 3 : 1) : nativeHdr ? 5 : 0]);
        const serial = b.frameSubmissionSerial;
        const encoder = b.beginFrame();
        const pass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: source.snapshot!.view,
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: [0.25, 0.125, 0.0625, 0.5],
            },
            {
              view: sun.snapshot!.view,
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: [1, 0.5, 0.25, 0.25],
            },
            {
              view: moon.snapshot!.view,
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: [0.125, 0.0625, 0.03125, 0.5],
            },
          ],
        });
        pass.end();
        product.encode(encoder, output.snapshot!.view);
        reference.encode(encoder, target.snapshot!.view);
        encoder.copyTextureToBuffer(
          { texture: output.snapshot!.texture },
          { buffer: readback, bytesPerRow: 256 },
          [1, 1]
        );
        encoder.copyTextureToBuffer(
          { texture: target.snapshot!.texture },
          { buffer: readback, bytesPerRow: 256, offset: 256 },
          [1, 1]
        );
        b.endFrame();
        const bytes = await _read(readback, 272);
        const actual = Array.from(new Float32Array(bytes.slice(0, 16).buffer));
        const original = Array.from(new Float32Array(bytes.slice(256, 272).buffer));
        const equal = bytes.slice(0, 16).every((value, index) => value === bytes[index + 256]);
        if (!equal) {
          throw new Error(
            'Independent original HDR composition mismatch: ' +
              JSON.stringify({ nativeHdr, unlit, actual, original })
          );
        }
        rows.push({
          nativeHdr,
          unlit,
          actual,
          original,
          equal,
          serialDelta: b.frameSubmissionSerial - serial,
        });
      }
    }
  } finally {
    if (b.frameActive) {
      b.abortFrame();
    }
    product?.destroy();
    reference?.destroy();
    sun.destroy();
    moon.destroy();
    target.destroy();
  }
  return { before, after: _state(b), rows };
}
/**
 * @private Actual native common-HDR producer followed by the real display consumer on the original Backend/FrameTransaction.
 */
async function _run(canvas: OffscreenCanvas) {
  const b = await WebGPUBackend.create(
    canvas,
    { width: 1, height: 1, pixelRatio: 1, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const d = b.device;
  const source = new SceneColorTarget(b);
  const empty = new SceneColorTarget(b);
  const output = new SceneColorTarget(b);
  const pipeline = new PostProcessPipeline(b);
  const errors: string[] = [];
  const counts = {
    textures: 0,
    views: 0,
    groups: 0,
    buffers: 0,
    writes: 0,
    submits: 0,
    composite: 0,
    display: 0,
  };
  const texture = d.createTexture.bind(d);
  const view = b.createTextureView.bind(b);
  const group = d.createBindGroup.bind(d);
  const buffer = d.createBuffer.bind(d);
  const write = d.queue.writeBuffer.bind(d.queue);
  const submit = d.queue.submit.bind(d.queue);
  const encoder = d.createCommandEncoder.bind(d);
  d.createTexture = (descriptor) => {
    counts.textures++;
    return texture(descriptor);
  };
  b.createTextureView = (parent, descriptor) => {
    counts.views++;
    return view(parent, descriptor);
  };
  d.createBindGroup = (descriptor) => {
    counts.groups++;
    return group(descriptor);
  };
  d.createBuffer = (descriptor) => {
    counts.buffers++;
    return buffer(descriptor);
  };
  d.queue.writeBuffer = (...args: Parameters<GPUQueue['writeBuffer']>) => {
    counts.writes++;
    write(...args);
  };
  d.queue.submit = (commands) => {
    counts.submits++;
    submit(commands);
  };
  d.createCommandEncoder = (descriptor) => {
    const command = encoder(descriptor);
    const begin = command.beginRenderPass.bind(command);
    command.beginRenderPass = (descriptor) => {
      if (descriptor.label === 'Cesium HDR scene composition') {
        counts.composite++;
      }
      if (descriptor.label === 'Cesium HDR display transform and output encoding') {
        counts.display++;
      }
      return begin(descriptor);
    };
    return command;
  };
  d.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  d.pushErrorScope('validation');
  let scopeOpen = true;
  let plain: HdrCompositeConsumer | undefined;
  let celestial: HdrCompositeConsumer | undefined;
  let display: HdrDisplayConsumer | undefined;
  let readback: GPUBuffer | undefined;
  try {
    source.publish(source.prepare({ width: 1, height: 1 }));
    empty.publish(empty.prepare({ width: 1, height: 1 }));
    output.publish(output.prepare({ width: 1, height: 1, format: 'rgba32float' }));
    const photometry = { exposureEV100: originalCases[0].exposureEV100, sourceScale: 1, nativeHdr: true };
    plain = new HdrCompositeConsumer(b, source.snapshot!, photometry);
    celestial = new HdrCompositeConsumer(b, source.snapshot!, photometry, {
      sun: empty.snapshot!,
      moon: empty.snapshot!,
    });
    await plain.prepare();
    await celestial.prepare();
    readback = b.createBufferResource({
      size: 512,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const rows = [];
    for (const test of originalCases) {
      const consumer = test.hasCelestial ? celestial : plain;
      consumer.configurePhotometry({ ...photometry, unlit: test.unlit });
      const serial = b.frameSubmissionSerial;
      const command = b.beginFrame();
      const pass = command.beginRenderPass({
        colorAttachments: [
          {
            view: source.snapshot!.view,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: [0.25, 0.125, 0.0625, 0.5],
          },
          { view: empty.snapshot!.view, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
        ],
      });
      pass.end();
      consumer.encode(command, output.snapshot!.view);
      command.copyTextureToBuffer(
        { texture: output.snapshot!.texture },
        { buffer: readback, bytesPerRow: 256 },
        [1, 1]
      );
      b.endFrame();
      const bytes = await _read(readback);
      const actual = Array.from(new Float32Array(bytes.buffer));
      _compare(actual, test.expected);
      rows.push({ ...test, actual, serialDelta: b.frameSubmissionSerial - serial });
    }
    const independent = await _reference(b, source, output, readback);
    plain.destroy();
    plain = undefined;
    output.destroy();
    celestial.configurePhotometry(photometry);
    let presentation: GPURenderPassColorAttachment['view'] | undefined;
    let start = 0;
    let capture = false;
    const resources: PostProcessResource[] = [
      {
        id: 'source',
        resourceType: 'texture',
        lifetime: 'imported',
        descriptor: {
          domain: 'environment-layers',
          resolution: 'internal',
          width: 1,
          height: 1,
          format: 'rgba16float',
        },
      },
      {
        id: 'bodies',
        resourceType: 'texture',
        lifetime: 'imported',
        descriptor: {
          domain: 'environment-layers',
          resolution: 'internal',
          width: 1,
          height: 1,
          format: 'rgba16float',
        },
      },
      {
        id: 'hdr',
        resourceType: 'texture',
        lifetime: 'transient',
        descriptor: {
          domain: 'scene-linear',
          resolution: 'internal',
          width: 1,
          height: 1,
          format: 'rgba32float',
        },
      },
      {
        id: 'out',
        resourceType: 'texture',
        lifetime: 'presentation',
        descriptor: {
          domain: 'display-encoded',
          resolution: 'output',
          width: 1,
          height: 1,
          format: b.format as 'rgba8unorm' | 'bgra8unorm',
        },
      },
    ];
    const hdrStage = {
      contract: new PostProcessStageContract({
        name: 'common HDR',
        phase: 'scene-composite',
        colorInput: 'source',
        colorOutput: 'hdr',
        inputDomain: 'environment-layers',
        outputDomain: 'scene-linear',
        inputResolution: 'internal',
        outputResolution: 'internal',
        reads: ['source', 'bodies'],
      }),
      /** Actual common-HDR product commands, using this plan's already prepared output. */
      encode(command: GPUCommandEncoder) {
        celestial!.encode(command, hdr.view);
      },
    };
    const displayStage = {
      contract: new PostProcessStageContract({
        name: 'native Cesium display',
        phase: 'display-output',
        colorInput: 'hdr',
        colorOutput: 'out',
        inputDomain: 'scene-linear',
        outputDomain: 'display-encoded',
        inputResolution: 'internal',
        outputResolution: 'output',
      }),
      /** Actual native display on the same Scene encoder and current canvas lease. */
      encode(command: GPUCommandEncoder) {
        display!.encode(command, presentation!, undefined, settings.getSnapshot());
      },
    };
    const plan = pipeline.preparePlan({ resources, stages: [hdrStage, displayStage] });
    const hdr = plan.targets.get('hdr')!;
    const settings = new CesiumHdrSettings();
    settings.update(HdrConfiguration.normalize({ enabled: true }));
    display = new HdrDisplayConsumer(b, hdr);
    await display.prepare();
    const effect: SceneFrameEffect = {
      get surface() {
        return source.snapshot;
      },
      surfaceClear: { r: 0.25, g: 0.125, b: 0.0625, a: 0.5 },
      /** Borrow the original transaction and same frame depth after native acceptance has been reset. */
      beginFrame(command, inputs) {
        start = b.frameSubmissionSerial;
        pipeline.beginFrame(plan, command, inputs.depth?.view);
      },
      /** Real composed HDR then display, and optional test readback with no second submit. */
      encode(command, _inputs, current) {
        presentation = current;
        try {
          pipeline.encode();
          if (capture) {
            command.copyTextureToBuffer(
              { texture: hdr.texture },
              { buffer: readback!, bytesPerRow: 256 },
              [1, 1]
            );
          }
        } finally {
          presentation = undefined;
        }
      },
      /** Notify the real pipeline from native serial, including an observer exception after acceptance. */
      endFrame() {
        pipeline.endFrame(b.frameSubmissionSerial > start);
      },
    };
    b.setFrameEffect(effect);
    b.draw();
    const stableBefore = { ...counts };
    const serial = b.frameSubmissionSerial;
    for (let i = 0; i < 24; i++) {
      await new Promise(requestAnimationFrame);
      b.draw();
    }
    const stableAfter = { ...counts };
    const stableSerial = b.frameSubmissionSerial - serial;
    const faults = [];
    for (const fault of ['stage', 'beforeSubmit', 'afterSubmit']) {
      celestial.configurePhotometry({ ...photometry, exposureEV100: photometry.exposureEV100 - 1 });
      const serial = b.frameSubmissionSerial;
      const nativeEncoder = d.createCommandEncoder;
      const nativeSubmit = d.queue.submit;
      const nativeEnd = b.endNativeFrame.bind(b);
      if (fault === 'stage') {
        d.createCommandEncoder = (descriptor) => {
          const command = nativeEncoder.call(d, descriptor);
          const begin = command.beginRenderPass.bind(command);
          command.beginRenderPass = (descriptor) => {
            if (descriptor.label === 'Cesium HDR scene composition') {
              throw new Error('Intentional common-HDR stage failure');
            }
            return begin(descriptor);
          };
          return command;
        };
      }
      if (fault === 'beforeSubmit') {
        d.queue.submit = () => {
          throw new Error('Intentional common-HDR submit rejection');
        };
      }
      if (fault === 'afterSubmit') {
        b.endNativeFrame = () => {
          nativeEnd();
          throw new Error('Intentional common-HDR post-submit observer');
        };
      }
      let failure;
      try {
        b.draw();
      } catch (error) {
        failure = String(error);
      } finally {
        d.createCommandEncoder = nativeEncoder;
        d.queue.submit = nativeSubmit;
        b.endNativeFrame = nativeEnd;
      }
      const accepted = b.frameSubmissionSerial - serial;
      celestial.configurePhotometry(photometry);
      capture = true;
      b.draw();
      capture = false;
      const pixel = Array.from(new Float32Array((await _read(readback)).buffer));
      _compare(pixel, [0.125, 0.0625, 0.03125, 0.5]);
      faults.push({
        fault,
        failure,
        accepted,
        pixel,
        recovered: b.frameSubmissionSerial === serial + accepted + 1,
      });
    }
    let invalid;
    try {
      celestial.configurePhotometry({ ...photometry, sourceScale: 0 });
    } catch (error) {
      invalid = String(error);
    }
    capture = true;
    b.draw();
    capture = false;
    const afterInvalid = Array.from(new Float32Array((await _read(readback)).buffer));
    _compare(afterInvalid, [0.125, 0.0625, 0.03125, 0.5]);
    const scratch = {
      textures: plan.targets.textureCount,
      bytes: plan.targets.byteLength,
      planBuildCount: pipeline.planBuildCount,
    };
    b.setFrameEffect(undefined);
    display.destroy();
    display = undefined;
    celestial.destroy();
    celestial = undefined;
    pipeline.releasePlan(plan);
    pipeline.destroy();
    source.destroy();
    empty.destroy();
    b.releaseBufferResource(readback);
    readback = undefined;
    const final = _state(b);
    const validation = await d.popErrorScope();
    scopeOpen = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    return {
      adapter: {
        vendor: b.adapterInfo.vendor,
        architecture: b.adapterInfo.architecture,
        device: b.adapterInfo.device,
        description: b.adapterInfo.description,
      },
      rows,
      independent,
      scratch,
      stableBefore,
      stableAfter,
      stableSerial,
      faults,
      invalid,
      afterInvalid,
      final,
      errors,
    };
  } finally {
    b.setFrameEffect(undefined);
    if (b.frameActive) {
      b.abortFrame();
    }
    pipeline.endFrame(false);
    display?.destroy();
    plain?.destroy();
    celestial?.destroy();
    pipeline.destroy();
    source.destroy();
    empty.destroy();
    output.destroy();
    if (readback !== undefined) {
      b.releaseBufferResource(readback);
    }
    if (scopeOpen) {
      await d.popErrorScope();
    }
    b.destroy();
  }
}
/** Return only actual native execution or its concrete failure. */
scope.onmessage = (event) => {
  void _run(event.data.canvas as OffscreenCanvas).then(
    (result) => scope.postMessage({ type: 'result', result }),
    (error) =>
      scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) })
  );
};
