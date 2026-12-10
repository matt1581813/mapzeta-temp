/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { UniformValueHistory } from '../../../src/render/gpu/UniformValueHistory.js';
import { GBufferManager } from '../../../src/render/gpu/GBufferManager.js';
import type { UniformPageSlot } from '../../../src/render/gpu/UniformPageSet.js';

interface TestScope {
  onmessage: (() => void) | null;
  postMessage(value: unknown): void;
  close(): void;
}
const scope = self as unknown as TestScope;

/** Encode the original uniform-to-storage readback into the Backend-owned frame, without a second submit. */
function _encode(
  encoder: GPUCommandEncoder,
  pipeline: GPUComputePipeline,
  slot: UniformPageSlot,
  outputGroup: GPUBindGroup,
  output: GPUBuffer,
  readback: GPUBuffer,
  readOffset: number
): void {
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, slot.bindGroup!, [slot.offset]);
  pass.setBindGroup(1, outputGroup);
  pass.dispatchWorkgroups(1);
  pass.end();
  encoder.copyBufferToBuffer(output, 0, readback, readOffset, 16);
}

/** Preserve original accepted-submit/retained-byte/abort gates, with additional real native-boundary failures. */
async function run(): Promise<unknown> {
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(8, 8),
    { width: 8, height: 8, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const errors: string[] = [];
  /** Retain native GPU errors independently of the JS boundary failure probes. */
  device.addEventListener('uncapturederror', (event) => {
    errors.push(event.error.message);
  });
  device.pushErrorScope('validation');
  let errorScopeActive = true;
  let output: GPUBuffer | undefined;
  let readback: GPUBuffer | undefined;
  const originalWrite = device.queue.writeBuffer;
  const originalEnd = backend.endNativeFrame;
  const uploaded: { calls: number; bytes: number }[] = [];
  const originalFlush = backend.flushUniformPages;
  /** Observe actual native upload counts, copying only in the test host fixture. */
  backend.flushUniformPages = function () {
    const result = originalFlush.call(this);
    uploaded.push({ calls: result.calls, bytes: result.bytes });
    return result;
  };
  try {
    const info = backend.adapterInfo;
    const adapter = {
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
    };
    const layout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 },
        },
      ],
    });
    const outputLayout = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }],
    });
    const module = device.createShaderModule({
      code: `
@group(0) @binding(0) var<uniform> value: vec4u;
@group(1) @binding(0) var<storage, read_write> output: vec4u;
@compute @workgroup_size(1) fn main() { output = value; }`,
    });
    const pipeline = await device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout, outputLayout] }),
      compute: { module, entryPoint: 'main' },
    });
    output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    readback = device.createBuffer({ size: 64, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const outputGroup = device.createBindGroup({
      layout: outputLayout,
      entries: [{ binding: 0, resource: { buffer: output } }],
    });

    const pages = backend.createUniformPageSet({ layout, blockSize: 16, label: 'frame.original' });
    const slot = pages.allocate();
    let encoder = backend.beginFrame();
    pages.write(slot, new Uint8Array(new Uint32Array([17, 31, 59, 127]).buffer));
    pages.markUsed(slot);
    _encode(encoder, pipeline, slot, outputGroup, output, readback, 0);
    backend.releaseUniformPageSet(pages);
    const originalBeforeSettle = { buffers: backend.uniformBufferCount, owners: backend.uniformPageSetCount };
    backend.endFrame();
    const firstSerial = backend.frameSubmissionSerial;
    const originalAfterSettle = { buffers: backend.uniformBufferCount, owners: backend.uniformPageSetCount };

    backend.beginFrame();
    const cancelled = backend.createUniformPageSet({ layout, blockSize: 16, label: 'frame.cancelled' });
    cancelled.write(cancelled.allocate(), new Uint8Array(16));
    backend.releaseUniformPageSet(cancelled);
    backend.abortFrame();
    const cancellation = {
      serial: backend.frameSubmissionSerial,
      buffers: backend.uniformBufferCount,
      owners: backend.uniformPageSetCount,
      active: backend.frameActive,
    };

    const retained = backend.createUniformPageSet({
      layout,
      blockSize: 16,
      label: 'frame.recovery',
      pageSlots: 2,
    });
    const history = new UniformValueHistory(retained);
    const values = new Uint32Array([22, 0, 0, 0]);
    const bytes = new Uint8Array(values.buffer);
    const target = new GBufferManager(backend);
    target.publish(target.prepare({ width: 4, height: 4 }));
    encoder = backend.beginFrame();
    const pass = encoder.beginRenderPass(target.snapshot!.renderPass);
    pass.end();
    _encode(encoder, pipeline, history.acquire(bytes), outputGroup, output, readback, 16);
    target.destroy();
    const beforeFailedSubmit = backend.textureCount;
    /** Inject a synchronous failure at the physical queue upload boundary, before any actual native submit. */
    device.queue.writeBuffer = function (): never {
      throw new Error('intentional native upload failure');
    };
    let uploadRejected = false;
    try {
      backend.endFrame();
    } catch (error) {
      uploadRejected = error instanceof Error && /intentional native upload/.test(error.message);
    }
    device.queue.writeBuffer = originalWrite;
    const failedUpload = {
      rejected: uploadRejected,
      serial: backend.frameSubmissionSerial,
      active: backend.frameActive,
      textures: backend.textureCount,
      beforeSubmit: beforeFailedSubmit,
    };

    encoder = backend.beginFrame();
    _encode(encoder, pipeline, history.reuse(), outputGroup, output, readback, 16);
    backend.endFrame();
    const retrySerial = backend.frameSubmissionSerial;

    /** Preserve the real native acceptance before throwing a diagnostic at its return boundary. */
    backend.endNativeFrame = function (): void {
      originalEnd.call(this);
      throw new Error('intentional post-submit diagnostic');
    };
    encoder = backend.beginFrame();
    values[0] = 33;
    _encode(encoder, pipeline, history.acquire(bytes), outputGroup, output, readback, 32);
    let diagnosticRejected = false;
    try {
      backend.endFrame();
    } catch (error) {
      diagnosticRejected = error instanceof Error && /intentional post-submit/.test(error.message);
    }
    backend.endNativeFrame = originalEnd;
    const diagnostic = {
      rejected: diagnosticRejected,
      serial: backend.frameSubmissionSerial,
      active: backend.frameActive,
    };
    encoder = backend.beginFrame();
    _encode(encoder, pipeline, history.reuse(), outputGroup, output, readback, 48);
    backend.endFrame();
    history.destroy();
    backend.releaseUniformPageSet(retained);
    await readback.mapAsync(GPUMapMode.READ);
    const actual = Array.from(new Uint32Array(readback.getMappedRange()));
    readback.unmap();
    const validation = await device.popErrorScope();
    errorScopeActive = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    return {
      adapter,
      actual,
      uploaded,
      originalBeforeSettle,
      originalAfterSettle,
      firstSerial,
      cancellation,
      failedUpload,
      retrySerial,
      diagnostic,
      finalSerial: backend.frameSubmissionSerial,
      active: backend.frameActive,
      remainingBuffers: backend.uniformBufferCount,
      remainingOwners: backend.uniformPageSetCount,
      remainingTextures: backend.textureCount,
      errors,
    };
  } finally {
    device.queue.writeBuffer = originalWrite;
    backend.endNativeFrame = originalEnd;
    if (backend.frameActive) {
      backend.abortFrame();
    }
    readback?.destroy();
    output?.destroy();
    if (errorScopeActive) {
      const error = await device.popErrorScope();
      if (error !== null) {
        errors.push(error.message);
      }
    }
    backend.destroy();
  }
}

/** Send only completed native readback or a concrete failure. */
scope.onmessage = async (): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await run() });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.message : String(error) });
  } finally {
    scope.close();
  }
};
