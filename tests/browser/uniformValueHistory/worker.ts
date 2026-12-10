/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { UniformValueHistory } from '../../../src/render/gpu/UniformValueHistory.js';
import type { UniformPageSlot } from '../../../src/render/gpu/UniformPageSet.js';

interface TestScope {
  onmessage: (() => void) | null;
  postMessage(value: unknown): void;
  close(): void;
}
const scope = self as unknown as TestScope;

/** Read actual ordered submissions, including A/B/A addresses that must remain distinct until settlement. */
async function run(): Promise<unknown> {
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(4, 4),
    { width: 4, height: 4, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const errors: string[] = [];
  /** Keep native validation failures in the retained result. */
  device.addEventListener('uncapturederror', (event) => {
    errors.push(event.error.message);
  });
  device.pushErrorScope('validation');
  let errorScopeActive = true;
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
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: 'storage', hasDynamicOffset: true, minBindingSize: 16 },
        },
      ],
    });
    const module = device.createShaderModule({
      code: `
@group(0) @binding(0) var<uniform> value: vec4u;
@group(1) @binding(0) var<storage, read_write> result: vec4u;
@compute @workgroup_size(1) fn main() { result = value; }`,
    });
    const pipeline = await device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout, outputLayout] }),
      compute: { module, entryPoint: 'main' },
    });
    const outputStride =
      Math.ceil(16 / device.limits.minStorageBufferOffsetAlignment) *
      device.limits.minStorageBufferOffsetAlignment;
    output = device.createBuffer({
      size: outputStride * 3,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    readback = device.createBuffer({
      size: outputStride * 9,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const outputGroup = device.createBindGroup({
      layout: outputLayout,
      entries: [{ binding: 0, resource: { buffer: output, size: 16 } }],
    });
    const pages = backend.createUniformPageSet({
      layout,
      blockSize: 16,
      label: 'hardware.history',
      pageSlots: 2,
    });
    const history = new UniformValueHistory(pages);
    const proof = { active: true, owner: backend };
    const words = new Uint32Array(4);
    const bytes = new Uint8Array(words.buffer);
    const offset = new Uint32Array(1);
    const uploads: { calls: number; bytes: number }[] = [];
    const slots: UniformPageSlot[] = [];
    let stableAddresses = true;
    let outsideFrameRejected = false;
    let beforeSettle: { buffers: number; snapshots: number } | undefined;
    const sequences = [
      [1, 2, 1],
      [2, 1, 2],
      [7, 8, 7],
    ];
    for (let round = 0; round < sequences.length; round++) {
      if (round === 2) {
        // Prepare and abandon one real encoder; its pending bytes must be uploaded in the next transaction.
        backend.beginUniformFrame();
        frameActive = true;
        words[0] = 7;
        const abandoned = history.acquire(bytes);
        history.reuse(proof);
        const discarded = device.createCommandEncoder();
        const pass = discarded.beginComputePass();
        pass.setPipeline(pipeline);
        offset[0] = abandoned.offset;
        pass.setBindGroup(0, abandoned.bindGroup!, offset);
        offset[0] = 0;
        pass.setBindGroup(1, outputGroup, offset);
        pass.dispatchWorkgroups(1);
        pass.end();
        discarded.finish();
        backend.endUniformFrame(false);
        frameActive = false;
        try {
          history.reuse(proof);
        } catch (error) {
          outsideFrameRejected = error instanceof Error && /active frame/.test(error.message);
        }
      }
      backend.beginUniformFrame();
      frameActive = true;
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      for (let index = 0; index < 3; index++) {
        words[0] = sequences[round]![index]!;
        const slot = history.acquire(bytes);
        history.reuse(proof);
        if (round === 0) {
          slots.push(slot);
        }
        if (round === 1) {
          stableAddresses &&= slot === slots[index === 1 ? 0 : 1];
        }
        offset[0] = slot.offset;
        pass.setBindGroup(0, slot.bindGroup!, offset);
        offset[0] = index * outputStride;
        pass.setBindGroup(1, outputGroup, offset);
        pass.dispatchWorkgroups(1);
      }
      pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, round * outputStride * 3, outputStride * 3);
      if (round === 2) {
        const count = history.snapshotCount;
        history.destroy();
        beforeSettle = { buffers: backend.uniformBufferCount, snapshots: count };
      }
      const uploaded = backend.flushUniformPages();
      uploads.push({ calls: uploaded.calls, bytes: uploaded.bytes });
      device.queue.submit([encoder.finish()]);
      backend.endUniformFrame(true);
      frameActive = false;
      // No queue-idle wait between submissions. The final map is the only data completion boundary.
    }
    const afterSettle = {
      buffers: backend.uniformBufferCount,
      snapshots: history.snapshotCount,
      pages: pages.pageCount,
    };
    backend.releaseUniformPageSet(pages);
    await readback.mapAsync(GPUMapMode.READ);
    const actual = new Uint32Array(readback.getMappedRange());
    const values: number[] = [];
    let paddingMismatches = 0;
    for (let i = 0; i < 9; i++) {
      const base = (i * outputStride) / 4;
      values.push(actual[base]!);
      for (let j = 1; j < 4; j++) {
        if (actual[base + j] !== 0) {
          paddingMismatches++;
        }
      }
    }
    readback.unmap();
    // A reported device fault is an owner transition even within a previously certified range.
    const invalidating = backend.createUniformPageSet({
      layout,
      blockSize: 16,
      label: 'hardware.invalidate',
      pageSlots: 2,
    });
    const invalidHistory = new UniformValueHistory(invalidating);
    backend.beginUniformFrame();
    frameActive = true;
    invalidHistory.acquire(bytes);
    invalidHistory.reuse(proof);
    backend.invalidateDevice();
    let deviceInvalidationRejected = false;
    try {
      invalidHistory.reuse(proof);
    } catch (error) {
      deviceInvalidationRejected = error instanceof Error && /stale/.test(error.message);
    }
    backend.endUniformFrame(false);
    frameActive = false;
    backend.releaseUniformPageSet(invalidating);
    const validation = await device.popErrorScope();
    errorScopeActive = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    return {
      adapter,
      values,
      uploads,
      stableAddresses,
      sameFrameAddressReuse: slots[0] === slots[2] && slots[0] !== slots[1],
      outsideFrameRejected,
      deviceInvalidationRejected,
      beforeSettle,
      afterSettle,
      owners: backend.uniformPageSetCount,
      paddingMismatches,
      errors,
    };
  } finally {
    if (frameActive) {
      backend.endUniformFrame(false);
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

/** Report only the actual completed GPU result or failure. */
scope.onmessage = async (): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await run() });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.message : String(error) });
  } finally {
    scope.close();
  }
};
