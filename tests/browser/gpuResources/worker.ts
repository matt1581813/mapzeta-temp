/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { createShaderSource } from '../../../src/render/gpu/shaders/ShaderSource.js';
interface TestScope {
  onmessage: (() => void) | null;
  postMessage(value: unknown): void;
  close(): void;
}
const scope = self as unknown as TestScope;

/** Use registered native objects in a real GPU consumer, then retire them through the actual Backend transaction. */
async function run(): Promise<unknown> {
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(8, 8),
    { width: 8, height: 8, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const errors: string[] = [];
  /** Preserve unexpected WebGPU errors independently of the validation scope. */
  device.addEventListener('uncapturederror', (event) => {
    errors.push(event.error.message);
  });
  device.pushErrorScope('validation');
  let scopeActive = true;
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
    const groupLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: 4, buffer: { type: 'uniform', minBindingSize: 16 } },
        { binding: 1, visibility: 4, buffer: { type: 'storage', minBindingSize: 16 } },
      ],
    });
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const layout = await backend.pipelineLayouts.getOrCreate([groupLayout, empty, empty, empty]);
    const source = await createShaderSource({
      id: 'resources.compute',
      stage: 'compute',
      entryPoints: ['main'],
      code: '@group(0) @binding(0) var<uniform> input:vec4u; @group(0) @binding(1) var<storage,read_write> output:vec4u; @compute @workgroup_size(1) fn main(){output=input;}',
    });
    const module = await backend.shaderCompiler.acquireModule({ source });
    const pipeline = await backend.pipelineCompiler.acquireCompute({
      layout,
      compute: { module, entryPoint: 'main' },
    });
    const pages = backend.createUniformPageSet({ blockSize: 16, pageSlots: 1, label: 'registered uniform' });
    const slot = pages.allocate();
    const reference = backend.resources.get(slot.buffer)!;
    const stable =
      reference === backend.resources.get(slot.buffer) &&
      backend.resources.resolve(reference) === reference &&
      reference.byteLength >= 16;
    const texture = backend.createTextureResource({
      size: [1, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    const firstView = backend.createTextureView(texture);
    const secondView = backend.createTextureView(texture);
    const first = backend.resources.get(firstView)!;
    const second = backend.resources.get(secondView)!;
    const sampler = backend.createSamplerResource({ magFilter: 'nearest', minFilter: 'nearest' });
    const samplerReference = backend.resources.get(sampler)!;
    const distinctViews = first.id !== second.id;
    output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const group = device.createBindGroup({
      layout: groupLayout.layout,
      entries: [
        { binding: 0, resource: { buffer: reference.resource as GPUBuffer, size: 16 } },
        { binding: 1, resource: { buffer: output } },
      ],
    });
    const encoder = backend.beginFrame();
    pages.write(slot, new Uint8Array(new Uint32Array([17, 31, 59, 127]).buffer));
    pages.markUsed(slot);
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline.pipeline!);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
    backend.releaseUniformPageSet(pages);
    const bufferKeptUntilSubmit = reference.live;
    backend.releaseTextureResource(texture);
    backend.releaseSamplerResource(sampler);
    const logicalRetirement = !first.live && !second.live && !samplerReference.live;
    backend.endFrame();
    const bufferRetiredAfterSubmit = !reference.live && reference.resource === undefined;
    let staleRejected = false;
    try {
      backend.resources.resolve(first);
    } catch {
      staleRejected = true;
    }
    await readback.mapAsync(GPUMapMode.READ);
    const values = Array.from(new Uint32Array(readback.getMappedRange()));
    readback.unmap();
    backend.pipelineCompiler.release(pipeline);
    backend.shaderCompiler.release(module);
    const nativeError = await device.popErrorScope();
    scopeActive = false;
    if (nativeError !== null) {
      errors.push(nativeError.message);
    }
    const cleanupBuffer = backend.createUniformBuffer(16, 'loss cleanup');
    const cleanupTexture = backend.createTextureResource({
      size: [1, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    const cleanupView = backend.createTextureView(cleanupTexture);
    const cleanupSampler = backend.createSamplerResource();
    const oldReferences = [
      backend.resources.get(cleanupBuffer)!,
      backend.resources.get(cleanupView)!,
      backend.resources.get(cleanupSampler)!,
    ];
    backend.invalidateDevice();
    const revokedAtDeviceLoss = oldReferences.every((item) => !item.live && item.resource === undefined);
    backend.releaseUniformBuffer(cleanupBuffer);
    backend.releaseTextureResource(cleanupTexture);
    backend.releaseSamplerResource(cleanupSampler);
    const remaining = {
      resources: backend.resources.resourceCount,
      textures: backend.resources.textureCount,
      buffers: backend.uniformBufferCount,
    };
    return {
      adapter,
      stable,
      distinctViews,
      bufferKeptUntilSubmit,
      logicalRetirement,
      bufferRetiredAfterSubmit,
      staleRejected,
      revokedAtDeviceLoss,
      values,
      remaining,
      errors,
    };
  } finally {
    if (backend.frameActive) {
      backend.abortFrame();
    }
    readback?.destroy();
    output?.destroy();
    if (scopeActive) {
      const error = await device.popErrorScope();
      if (error !== null) {
        errors.push(error.message);
      }
    }
    backend.destroy();
  }
}
/** Return actual native evidence, never an empty fallback success. */
scope.onmessage = async (): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await run() });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.message : String(error) });
  } finally {
    scope.close();
  }
};
