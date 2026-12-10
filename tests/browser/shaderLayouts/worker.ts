/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { originalResourceLayouts } from '../../fixtures/shaderContract/resourceLayouts.js';

interface TestScope {
  onmessage: (() => void) | null;
  postMessage(value: unknown): void;
  close(): void;
}
const scope = self as unknown as TestScope;

/** Consume cached layouts on the actual GPU and reject real native validation failures before publishing them. */
async function run(): Promise<unknown> {
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(8, 8),
    { width: 8, height: 8, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const errors: string[] = [];
  /** Retain only unexpected uncaptured GPU errors; deliberate validation errors belong to the factory scopes. */
  device.addEventListener('uncapturederror', (event) => {
    errors.push(event.error.message);
  });
  device.pushErrorScope('validation');
  let errorScopeActive = true;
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
    const descriptor: GPUBindGroupLayoutDescriptor = {
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 },
        },
      ],
    };
    const [uniform, duplicate] = await Promise.all([
      backend.bindGroupLayouts.getOrCreate(descriptor),
      backend.bindGroupLayouts.getOrCreate(descriptor),
    ]);
    const storage = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage', minBindingSize: 16 } },
      ],
    });
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const groups = [uniform!, storage, empty, empty];
    const [layout, repeatedLayout] = await Promise.all([
      backend.pipelineLayouts.getOrCreate(groups, 'hardware.first'),
      backend.pipelineLayouts.getOrCreate(groups, 'hardware.second'),
    ]);
    const before = {
      groups: backend.bindGroupLayouts.getStats().createCount,
      pipelines: backend.pipelineLayouts.getStats().createCount,
    };
    const module = device.createShaderModule({
      code: `
@group(0) @binding(0) var<uniform> value: vec4u;
@group(1) @binding(0) var<storage, read_write> output: vec4u;
@compute @workgroup_size(1) fn main() { output = value; }`,
    });
    const pipeline = await device.createComputePipelineAsync({
      layout: layout!.layout,
      compute: { module, entryPoint: 'main' },
    });
    output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    readback = device.createBuffer({ size: 48, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const outputGroup = device.createBindGroup({
      layout: storage.layout,
      entries: [{ binding: 0, resource: { buffer: output } }],
    });
    const pages = backend.createUniformPageSet({
      layout: uniform!.layout,
      blockSize: 16,
      label: 'layouts.hardware',
    });
    const slot = pages.allocate();
    const words = new Uint32Array([17, 31, 59, 127]);
    const bytes = new Uint8Array(words.buffer);
    const writeAndUse = pages.prepareWriteAndUse(slot, bytes);
    for (let frame = 0; frame < 3; frame++) {
      const encoder = backend.beginFrame();
      writeAndUse();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, slot.bindGroup!, [slot.offset]);
      pass.setBindGroup(1, outputGroup);
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, frame * 16, 16);
      backend.endFrame();
    }
    const after = {
      groups: backend.bindGroupLayouts.getStats().createCount,
      pipelines: backend.pipelineLayouts.getStats().createCount,
    };
    pages.release(slot);
    backend.releaseUniformPageSet(pages);
    await readback.mapAsync(GPUMapMode.READ);
    const values = Array.from(new Uint32Array(readback.getMappedRange()));
    readback.unmap();

    const groupCount = backend.bindGroupLayouts.getStats().createCount;
    const invalidGroup: GPUBindGroupLayoutDescriptor = {
      entries: [
        { binding: 0, visibility: 4, sampler: {} },
        { binding: 0, visibility: 4, sampler: {} },
      ],
    };
    const groupFailures: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await backend.bindGroupLayouts.getOrCreate(invalidGroup);
      } catch (error) {
        groupFailures.push(error instanceof Error ? error.message : String(error));
      }
    }
    const groupFailureCreates = backend.bindGroupLayouts.getStats().createCount - groupCount;
    // Each group is valid, but repeating it four times exceeds the actual granted dynamic-uniform pipeline limit.
    const perGroup = Math.floor(device.limits.maxDynamicUniformBuffersPerPipelineLayout / 4) + 1;
    const tooManyDynamic = await backend.bindGroupLayouts.getOrCreate({
      entries: Array.from({ length: perGroup }, (_, binding) => ({
        binding,
        visibility: 4,
        buffer: { type: 'uniform' as const, hasDynamicOffset: true, minBindingSize: 16 },
      })),
    });
    const pipelineCount = backend.pipelineLayouts.getStats().createCount;
    const pipelineFailures: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await backend.pipelineLayouts.getOrCreate([
          tooManyDynamic,
          tooManyDynamic,
          tooManyDynamic,
          tooManyDynamic,
        ]);
      } catch (error) {
        pipelineFailures.push(error instanceof Error ? error.message : String(error));
      }
    }
    const pipelineFailureCreates = backend.pipelineLayouts.getStats().createCount - pipelineCount;
    // Original descriptor adapters must reach actual checked native factories:defaults and entry order
    // are equivalent here,while malformed native descriptors above remain scoped failures.
    const defaultTexture = await backend.bindGroupLayouts.getOrCreate({
      entries: [{ binding: 0, visibility: 2, texture: {} }],
    });
    const explicitTexture = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: 2,
          texture: { sampleType: 'float', viewDimension: '2d', multisampled: false },
        },
      ],
    });
    const resourceEntries: GPUBindGroupLayoutEntry[] = [
      {
        binding: 3,
        visibility: 3,
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 80 },
      },
      {
        binding: 1,
        visibility: 2,
        texture: { sampleType: 'float', viewDimension: '2d', multisampled: false },
      },
      { binding: 2, visibility: 2, sampler: { type: 'filtering' } },
    ];
    const resources = await backend.bindGroupLayouts.getOrCreate({ entries: resourceEntries });
    const reversed = await backend.bindGroupLayouts.getOrCreate({
      entries: resourceEntries.slice().reverse(),
    });
    const descriptorAdaptation = {
      sameTexture: defaultTexture === explicitTexture,
      sameResourceOrder: resources === reversed,
      bindings: resources.descriptor.entries.map((entry) => entry.binding),
      minimum: resources.descriptor.entries[2]!.buffer!.minBindingSize,
      dynamic: resources.descriptor.entries[2]!.buffer!.hasDynamicOffset,
      frozen: Object.isFrozen(resources.descriptor) && Object.isFrozen(resources.descriptor.entries),
      empty: empty.descriptor.entries.length,
    };
    const resourceCapture = [];
    // Every original resource kind reaches the real checked device factory;metadata stays plain CPU data.
    for (const fixture of originalResourceLayouts) {
      const record = await backend.bindGroupLayouts.getOrCreate({ entries: [fixture.entry] });
      const entry = record.descriptor.entries[0]!;
      resourceCapture.push({
        index: fixture.index,
        name: fixture.name,
        descriptor: record.descriptor,
        frozen:
          Object.isFrozen(record.descriptor) &&
          Object.isFrozen(record.descriptor.entries) &&
          Object.isFrozen(entry) &&
          Object.isFrozen(entry.buffer ?? entry.texture ?? entry.storageTexture ?? entry.sampler),
      });
    }
    backend.invalidateDevice();
    let staleRejected = false;
    try {
      await backend.bindGroupLayouts.getOrCreate(descriptor);
    } catch (error) {
      staleRejected = error instanceof Error && /stale/.test(error.message);
    }
    const validation = await device.popErrorScope();
    errorScopeActive = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    return {
      adapter,
      values,
      before,
      after,
      sameGroup: uniform === duplicate,
      samePipeline: layout === repeatedLayout,
      groupFailureCreates,
      groupFailures,
      pipelineFailureCreates,
      pipelineFailures,
      descriptorAdaptation,
      resourceCapture,
      staleRejected,
      remainingBuffers: backend.uniformBufferCount,
      remainingOwners: backend.uniformPageSetCount,
      remainingReadyLayouts: backend.bindGroupLayouts.readyCount + backend.pipelineLayouts.readyCount,
      errors,
    };
  } finally {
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

/** Report actual native preparation/readback or a concrete failure. */
scope.onmessage = async (): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await run() });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.message : String(error) });
  } finally {
    scope.close();
  }
};
