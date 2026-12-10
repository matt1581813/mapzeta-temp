/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';

interface TestScope {
  onmessage: (() => void) | null;
  postMessage(value: unknown): void;
  close(): void;
}
const scope = self as unknown as TestScope;

/** Verify actual sparse-span bytes,clean middle-slot preservation and discard/retry on the same queue.
 * @private
 * @param backend Existing native device/page owner;no independent submit scheduler is created.
 * @param layout Actual dynamic uniform layout shared with the original3073-slot gate.
 * @param outputGroup Original storage target binding.
 * @param pipeline Original independent uniform-to-storage compute consumer.
 * @param output Original GPU result buffer.
 * @param readback Original MAP_READ target,with room for three three-value snapshots.
 * @returns Native values and physical upload counts after three submissions and one discarded preparation.
 * @throws Actual native/mapping/lifetime error after releasing this page owner.
 */
async function _verifySparseSpan(
  backend: WebGPUBackend,
  layout: GPUBindGroupLayout,
  outputGroup: GPUBindGroup,
  pipeline: GPUComputePipeline,
  output: GPUBuffer,
  readback: GPUBuffer
) {
  const device = backend.device;
  const pages = backend.createUniformPageSet({
    layout,
    blockSize: 16,
    label: 'hardware.sparse.span',
    pageSlots: 3,
    ...{ uploadMode: 'span' as const },
  });
  const slots = [pages.allocate(), pages.allocate(), pages.allocate()];
  const values = new Uint32Array(4);
  const bytes = new Uint8Array(values.buffer);
  const offset = new Uint32Array(1);
  const uploads: { calls: number; bytes: number }[] = [];
  let activeFrame = false;
  let discardUpload: { calls: number; bytes: number } | undefined;
  try {
    for (let frame = 0; frame < 3; frame++) {
      backend.beginUniformFrame();
      activeFrame = true;
      for (let index = 0; index < 3; index++) {
        if (frame === 0 || index !== 1) {
          values[0] = index;
          values[1] = (index + 1) * 10 + frame;
          pages.write(slots[index]!, bytes);
        }
      }
      if (frame === 2) {
        const uploaded = backend.flushUniformPages();
        discardUpload = { calls: uploaded.calls, bytes: uploaded.bytes };
        backend.endUniformFrame(false);
        activeFrame = false;
        backend.beginUniformFrame();
        activeFrame = true;
      }
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(1, outputGroup);
      for (const slot of slots) {
        pages.markUsed(slot);
        offset[0] = slot.offset;
        pass.setBindGroup(0, slot.bindGroup!, offset);
        pass.dispatchWorkgroups(1);
      }
      pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, frame * 12, 12);
      const uploaded = backend.flushUniformPages();
      uploads.push({ calls: uploaded.calls, bytes: uploaded.bytes });
      device.queue.submit([encoder.finish()]);
      backend.endUniformFrame(true);
      activeFrame = false;
    }
    await readback.mapAsync(GPUMapMode.READ);
    const actual = Array.from(new Uint32Array(readback.getMappedRange(), 0, 9));
    readback.unmap();
    return { values: actual, uploads, discardUpload };
  } finally {
    if (activeFrame) {
      backend.endUniformFrame(false);
    }
    for (const slot of slots) {
      pages.release(slot);
    }
    backend.releaseUniformPageSet(pages);
  }
}

/** Original 3073-slot/four-page, three ordered-submission hardware gate, using the actual production Backend. */
async function run(): Promise<unknown> {
  const prototype = OffscreenCanvas.prototype as unknown as {
    getContext(this: OffscreenCanvas, kind: string, options?: unknown): unknown;
  };
  const originalContext = prototype.getContext;
  let webglAttempts = 0;
  /** Audit the actual Worker canvas realm and reject any implicit WebGL fallback. */
  prototype.getContext = function (kind: string, options?: unknown): unknown {
    if (kind === 'webgl' || kind === 'webgl2' || kind === 'experimental-webgl') {
      webglAttempts++;
      throw new Error('WebGL is forbidden in the uniform hardware gate');
    }
    return originalContext.call(this, kind, options);
  };
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(4, 4),
    { width: 4, height: 4, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const errors: string[] = [];
  /** Preserve actual uncaptured native GPU errors. */
  device.addEventListener('uncapturederror', (event) => {
    errors.push(event.error.message);
  });
  device.pushErrorScope('validation');
  let scopeActive = true;
  let frameActive = false;
  let output: GPUBuffer | undefined;
  let readback: GPUBuffer | undefined;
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
@group(1) @binding(0) var<storage, read_write> output: array<u32>;
@compute @workgroup_size(1) fn main() { output[value.x] = value.y; }`,
    });
    const pipeline = await device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout, outputLayout] }),
      compute: { module, entryPoint: 'main' },
    });
    const pages = backend.createUniformPageSet({
      layout,
      blockSize: 16,
      label: 'hardware.retained',
      pageSlots: 1024,
    });
    const count = 3073;
    output = device.createBuffer({
      size: count * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    readback = device.createBuffer({
      size: count * 12,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const outputGroup = device.createBindGroup({
      layout: outputLayout,
      entries: [{ binding: 0, resource: { buffer: output } }],
    });
    const slots = Array.from({ length: count }, () => pages.allocate());
    const bindings = slots.map((slot) => slot.bindGroup);
    const values = new Uint32Array(4);
    const bytes = new Uint8Array(values.buffer);
    const dynamicOffset = new Uint32Array(1);
    const uploads: { calls: number; bytes: number }[] = [];
    let stableBindings = true;
    let changedValueErrors = 0;
    for (let frame = 0; frame < 3; frame++) {
      backend.beginUniformFrame();
      frameActive = true;
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(1, outputGroup);
      for (let index = 0; index < count; index++) {
        values[0] = index;
        values[1] = (frame === 0 ? 1 : 2) * 10000 + index;
        const slot = slots[index]!;
        if (pages.write(slot, bytes) !== (frame !== 2)) {
          changedValueErrors++;
        }
        pages.markUsed(slot);
        stableBindings &&= slot.bindGroup === bindings[index];
        dynamicOffset[0] = slot.offset;
        pass.setBindGroup(0, slot.bindGroup!, dynamicOffset);
        pass.dispatchWorkgroups(1);
      }
      pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, frame * count * 4, count * 4);
      const uploaded = backend.flushUniformPages();
      uploads.push({ calls: uploaded.calls, bytes: uploaded.bytes });
      device.queue.submit([encoder.finish()]);
      backend.endUniformFrame(true);
      frameActive = false;
      // Preserve original queue ordering: no queue-idle wait between any of the submissions.
    }
    const peakPages = pages.pageCount;
    const peakBuffers = backend.uniformBufferCount;
    await readback.mapAsync(GPUMapMode.READ);
    const actual = new Uint32Array(readback.getMappedRange());
    let mismatches = 0;
    for (let frame = 0; frame < 3; frame++) {
      for (let index = 0; index < count; index++) {
        if (actual[frame * count + index] !== (frame === 0 ? 1 : 2) * 10000 + index) {
          mismatches++;
        }
      }
    }
    readback.unmap();
    for (const slot of slots) {
      pages.release(slot);
    }
    const remainingPages = pages.pageCount;
    backend.releaseUniformPageSet(pages);
    const remainingBuffers = backend.uniformBufferCount;
    const remainingOwners = backend.uniformPageSetCount;
    // Additional lifecycle case after preserving the complete original three-submission gate.
    const retiring = backend.createUniformPageSet({
      layout,
      blockSize: 16,
      label: 'hardware.retire',
      pageSlots: 2,
    });
    const retiringSlot = retiring.allocate();
    backend.beginUniformFrame();
    frameActive = true;
    values[0] = 0;
    values[1] = 77;
    retiring.write(retiringSlot, bytes);
    retiring.markUsed(retiringSlot);
    const finalEncoder = device.createCommandEncoder();
    const finalPass = finalEncoder.beginComputePass();
    finalPass.setPipeline(pipeline);
    finalPass.setBindGroup(1, outputGroup);
    dynamicOffset[0] = retiringSlot.offset;
    finalPass.setBindGroup(0, retiringSlot.bindGroup!, dynamicOffset);
    finalPass.dispatchWorkgroups(1);
    finalPass.end();
    finalEncoder.copyBufferToBuffer(output, 0, readback, 0, 4);
    backend.releaseUniformPageSet(retiring);
    const beforeSettle = { buffers: backend.uniformBufferCount, owners: backend.uniformPageSetCount };
    backend.flushUniformPages();
    device.queue.submit([finalEncoder.finish()]);
    backend.endUniformFrame(true);
    frameActive = false;
    const afterSettle = { buffers: backend.uniformBufferCount, owners: backend.uniformPageSetCount };
    await readback.mapAsync(GPUMapMode.READ);
    const retiredValue = new Uint32Array(readback.getMappedRange())[0];
    readback.unmap();
    const retirement = { beforeSettle, afterSettle, value: retiredValue };
    const span = await _verifySparseSpan(backend, layout, outputGroup, pipeline, output, readback);
    const spanRemaining = { buffers: backend.uniformBufferCount, owners: backend.uniformPageSetCount };
    const validation = await device.popErrorScope();
    scopeActive = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    return {
      adapter,
      count,
      peakPages,
      peakBuffers,
      uploads,
      stableBindings,
      changedValueErrors,
      mismatches,
      remainingPages,
      remainingBuffers,
      remainingOwners,
      retirement,
      span,
      spanRemaining,
      webglAttempts,
      errors,
    };
  } finally {
    if (frameActive) {
      backend.endUniformFrame(false);
    }
    readback?.destroy();
    output?.destroy();
    if (scopeActive) {
      const validation = await device.popErrorScope();
      if (validation !== null) {
        errors.push(validation.message);
      }
    }
    backend.destroy();
    prototype.getContext = originalContext;
  }
}

/** Send actual completion or failure; no readiness placeholder can satisfy this hardware gate. */
scope.onmessage = async (): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await run() });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.message : String(error) });
  } finally {
    scope.close();
  }
};
