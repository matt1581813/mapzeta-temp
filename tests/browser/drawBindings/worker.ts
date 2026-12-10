/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { DrawBindingCompiler } from '../../../src/render/gpu/shaders/DrawBindingCompiler.js';
import { UniformPacker } from '../../../src/render/gpu/uniforms/UniformPacker.js';
import { createShaderSource } from '../../../src/render/gpu/shaders/ShaderSource.js';

interface TestScope {
  onmessage: (() => void) | null;
  postMessage(value: unknown): void;
  close(): void;
}
const scope = self as unknown as TestScope;

/**
 * @returns Actual GPU readback using two prepared drawable addresses and the existing frame transaction.
 */
async function run(): Promise<unknown> {
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(8, 8),
    { width: 8, height: 8, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const errors: string[] = [];
  /** Preserve unexpected device validation independently of scoped preparation. */
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  device.pushErrorScope('validation');
  let scopeActive = true;
  let readback: GPUBuffer | undefined;
  let compiler: DrawBindingCompiler | undefined;
  try {
    const info = backend.adapterInfo;
    const adapter = {
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
    };
    const packer = new UniformPacker({ members: [{ name: 'u_value', type: 'f32' }] });
    const pages = backend.createUniformPageSet({ blockSize: 16, pageSlots: 2, label: 'prepared draws' });
    const firstSlot = pages.allocate();
    const secondSlot = pages.allocate();
    const group0 = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: 4,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 },
        },
      ],
    });
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const group3 = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: 4,
          buffer: { type: 'storage', hasDynamicOffset: true, minBindingSize: 16 },
        },
      ],
    });
    const pipelineLayout = await backend.pipelineLayouts.getOrCreate([group0, empty, empty, group3]);
    compiler = await DrawBindingCompiler.create(backend, {
      groups: [
        { layout: group0, bindings: [{ binding: 0, name: 'block', packer }] },
        { layout: empty, bindings: [] },
        { layout: empty, bindings: [] },
        { layout: group3, bindings: [{ binding: 0, name: 'result' }] },
      ],
    });
    const alignment = device.limits.minStorageBufferOffsetAlignment;
    const outputSize = alignment + 16;
    const output = backend.createBufferResource({
      size: outputSize,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const resource = backend.resources.get(output)!;
    const valuesA = { u_value: 3.5 };
    const valuesB = { u_value: 4.5 };
    const first = await compiler.prepare({
      uniforms: { block: { pages, slot: firstSlot, values: valuesA } },
      resources: { result: { resource, staticSize: 16, dynamicOffset: 0 } },
    });
    const second = await compiler.prepare({
      uniforms: { block: { pages, slot: secondSlot, values: valuesB } },
      resources: { result: { resource, staticSize: 16, dynamicOffset: alignment } },
    });
    const stableCommands = first.bindGroups;
    const reusedUniformGroup = first.records[0] === second.records[0];
    const reusedStorageGroup = first.records[3] === second.records[3];
    const uniformOffsets = [first.bindGroups[0]!.dynamicOffsets[0], second.bindGroups[0]!.dynamicOffsets[0]];
    const source = await createShaderSource({
      id: 'prepared draw uniforms',
      stage: 'compute',
      entryPoints: ['main'],
      code: `struct Input { value:f32 }
@group(0) @binding(0) var<uniform> input:Input;
@group(3) @binding(0) var<storage,read_write> result:vec4f;
@compute @workgroup_size(1) fn main(){result=vec4f(input.value,input.value*2.0,input.value+1.0,1.0);}`,
    });
    const module = await backend.shaderCompiler.acquireModule({ source });
    const pipeline = await backend.pipelineCompiler.acquireCompute({
      layout: pipelineLayout,
      compute: { module, entryPoint: 'main' },
    });
    const before = backend.bindGroups.getStats();
    readback = device.createBuffer({
      size: outputSize,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const results: number[][] = [];
    for (let frame = 0; frame < 2; frame++) {
      if (frame === 1) {
        valuesA.u_value = 5.5;
        valuesB.u_value = 6.5;
      }
      const encoder = backend.beginFrame();
      first.writeUniforms();
      second.writeUniforms();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline.pipeline!);
      first.setBindGroups(pass);
      pass.dispatchWorkgroups(1);
      second.setBindGroups(pass);
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, 0, outputSize);
      // Existing encoded commands borrow native objects; logical consumers and slots may retire before submit.
      if (frame === 1) {
        compiler.release(first);
        compiler.release(second);
        pages.release(firstSlot);
        pages.release(secondSlot);
      }
      backend.endFrame();
      await readback.mapAsync(GPUMapMode.READ);
      const mapped = readback.getMappedRange();
      results.push([...new Float32Array(mapped, 0, 4), ...new Float32Array(mapped, alignment, 4)]);
      readback.unmap();
    }
    const after = backend.bindGroups.getStats();
    const stableCommandStorage = stableCommands === first.bindGroups;
    compiler.destroy();
    backend.releaseUniformPageSet(pages);
    backend.releaseBufferResource(output);
    backend.pipelineCompiler.release(pipeline);
    backend.shaderCompiler.release(module);
    backend.bindGroups.clear();
    const validation = await device.popErrorScope();
    scopeActive = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    return {
      adapter,
      uniformOffsets,
      uniformAlignment: device.limits.minUniformBufferOffsetAlignment,
      reusedUniformGroup,
      reusedStorageGroup,
      stableCommandStorage,
      preparedCreates: before.createCount,
      frameCreates: after.createCount - before.createCount,
      results,
      submissions: backend.frameSubmissionSerial,
      remaining: {
        buffers: backend.bufferCount,
        resources: backend.resources.resourceCount,
        bindings: backend.bindGroups.getStats().size,
      },
      errors,
    };
  } finally {
    if (backend.frameActive) {
      backend.abortFrame();
    }
    compiler?.destroy();
    readback?.destroy();
    if (scopeActive) {
      const error = await device.popErrorScope();
      if (error !== null) {
        errors.push(error.message);
      }
    }
    backend.destroy();
  }
}

/** Send actual execution evidence, including native failures, to the host runner. */
scope.onmessage = async (): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await run() });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.message : String(error) });
  } finally {
    scope.close();
  }
};
