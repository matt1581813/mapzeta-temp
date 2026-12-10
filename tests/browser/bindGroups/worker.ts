/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { createShaderSource } from '../../../src/render/gpu/shaders/ShaderSource.js';
interface TestScope {
  onmessage: (() => void) | null;
  postMessage(value: unknown): void;
  close(): void;
}
const scope = self as unknown as TestScope;

/** Real product binding cache feeds dynamic uniform/storage/texture/sampler data to one native compute pass. */
async function run(): Promise<unknown> {
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(8, 8),
    { width: 8, height: 8, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const errors: string[] = [];
  /** Preserve all unexpected native errors independently of expected scoped binding failures. */
  device.addEventListener('uncapturederror', (event) => {
    errors.push(event.error.message);
  });
  const nativeCreate = backend.createBindGroup;
  let creates = 0;
  /** Observe only the actual native binding factory; no product normalization/identity logic is replaced. */
  backend.createBindGroup = function (descriptor) {
    creates++;
    return nativeCreate.call(this, descriptor);
  };
  device.pushErrorScope('validation');
  let scopeActive = true;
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
        {
          binding: 0,
          visibility: 4,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 },
        },
        { binding: 1, visibility: 4, buffer: { type: 'storage', minBindingSize: 32 } },
        { binding: 2, visibility: 4, texture: { sampleType: 'float' } },
        { binding: 3, visibility: 4, sampler: { type: 'filtering' } },
      ],
    });
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const layout = await backend.pipelineLayouts.getOrCreate([groupLayout, empty, empty, empty]);
    const source = await createShaderSource({
      id: 'bindings.compute',
      stage: 'compute',
      entryPoints: ['main'],
      code: `@group(0) @binding(0) var<uniform> input:vec4u;
@group(0) @binding(1) var<storage,read_write> output:array<vec4u,2>;
@group(0) @binding(2) var image:texture_2d<f32>;
@group(0) @binding(3) var imageSampler:sampler;
@compute @workgroup_size(1) fn main(){output[input.w]=input+vec4u(round(textureSampleLevel(image,imageSampler,vec2f(0.5),0.0)*255.0));}`,
    });
    const module = await backend.shaderCompiler.acquireModule({ source });
    const pipeline = await backend.pipelineCompiler.acquireCompute({
      layout,
      compute: { module, entryPoint: 'main' },
    });
    const pages = backend.createUniformPageSet({
      blockSize: 16,
      pageSlots: 2,
      label: 'binding dynamic page',
    });
    const a = pages.allocate();
    const b = pages.allocate();
    const output = backend.createBufferResource({
      size: 32,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const texture = backend.createTextureResource({
      size: [1, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    });
    device.queue.writeTexture({ texture }, new Uint8Array([1, 2, 3, 4]), { bytesPerRow: 4 }, [1, 1]);
    const view = backend.createTextureView(texture);
    const sampler = backend.createSamplerResource({ magFilter: 'nearest', minFilter: 'nearest' });
    const bufferRef = backend.resources.get(a.buffer)!;
    const outputRef = backend.resources.get(output)!;
    const viewRef = backend.resources.get(view)!;
    const samplerRef = backend.resources.get(sampler)!;
    const bindings = [
      { binding: 0, resource: bufferRef, staticSize: 16, dynamicOffset: a.offset },
      { binding: 1, resource: outputRef, staticSize: 32 },
      { binding: 2, resource: viewRef },
      { binding: 3, resource: samplerRef },
    ];
    const [first, second] = await Promise.all([
      backend.bindGroups.getOrCreate({ layout: groupLayout, bindings, label: 'first' }),
      backend.bindGroups.getOrCreate({
        layout: groupLayout,
        bindings: [{ ...bindings[0]!, dynamicOffset: b.offset }, ...bindings.slice(1)].reverse(),
        label: 'second',
      }),
    ]);
    const shared = first === second && creates === 1;
    const nativeGroup = first.bindGroup!;
    const secondView = backend.createTextureView(texture);
    const changed = await backend.bindGroups.getOrCreate({
      layout: groupLayout,
      bindings: bindings.map((entry) =>
        entry.binding === 2 ? { binding: 2, resource: backend.resources.get(secondView)! } : entry
      ),
    });
    const differentViewChangedKey = changed.key !== first.key && creates === 2;
    const badTexture = backend.createTextureResource({
      size: [1, 1],
      format: 'rgba8uint',
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    const badView = backend.createTextureView(badTexture);
    const badBindings = bindings.map((entry) =>
      entry.binding === 2 ? { binding: 2, resource: backend.resources.get(badView)! } : entry
    );
    const beforeBad = creates;
    let failureCode: string | undefined;
    let negativeRejected = false;
    try {
      await backend.bindGroups.getOrCreate({ layout: groupLayout, bindings: badBindings });
    } catch (error) {
      failureCode = (error as { code: string }).code;
    }
    try {
      await backend.bindGroups.getOrCreate({ layout: groupLayout, bindings: badBindings });
    } catch {
      negativeRejected = true;
    }
    const failedNativeCreates = creates - beforeBad;
    readback = device.createBuffer({ size: 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = backend.beginFrame();
    pages.write(a, new Uint8Array(new Uint32Array([17, 31, 59, 0]).buffer));
    pages.write(b, new Uint8Array(new Uint32Array([2, 3, 5, 1]).buffer));
    pages.markUsed(a);
    pages.markUsed(b);
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline.pipeline!);
    pass.setBindGroup(0, nativeGroup, [a.offset]);
    pass.dispatchWorkgroups(1);
    pass.setBindGroup(0, nativeGroup, [b.offset]);
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, 32);
    backend.releaseTextureResource(texture);
    backend.releaseSamplerResource(sampler);
    backend.releaseBufferResource(output);
    backend.releaseUniformPageSet(pages);
    const invalidatedBeforeSubmit = first.bindGroup === undefined && changed.bindGroup === undefined;
    backend.endFrame();
    await readback.mapAsync(GPUMapMode.READ);
    const values = Array.from(new Uint32Array(readback.getMappedRange()));
    readback.unmap();
    backend.bindGroups.release(first);
    backend.bindGroups.release(second);
    backend.bindGroups.release(changed);
    backend.releaseTextureResource(badTexture);
    const cacheAfterRetirement = backend.bindGroups.getStats();
    backend.pipelineCompiler.release(pipeline);
    backend.shaderCompiler.release(module);
    const nativeError = await device.popErrorScope();
    scopeActive = false;
    if (nativeError !== null) {
      errors.push(nativeError.message);
    }
    return {
      adapter,
      shared,
      differentViewChangedKey,
      failureCode,
      negativeRejected,
      failedNativeCreates,
      invalidatedBeforeSubmit,
      values,
      cacheAfterRetirement,
      remaining: {
        buffers: backend.bufferCount,
        resources: backend.resources.resourceCount,
        textures: backend.textureCount,
      },
      errors,
    };
  } finally {
    backend.createBindGroup = nativeCreate;
    if (backend.frameActive) {
      backend.abortFrame();
    }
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
/** Report actual GPU output/ownership or a concrete failure. */
scope.onmessage = async (): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await run() });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.message : String(error) });
  } finally {
    scope.close();
  }
};
