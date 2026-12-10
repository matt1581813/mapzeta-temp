/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { createShaderSource } from '../../../src/render/gpu/shaders/ShaderSource.js';
interface TestScope {
  onmessage: (() => void) | null;
  postMessage(value: unknown): void;
  close(): void;
}
const scope = self as unknown as TestScope;

/**
 * @private Control native result delivery after the real GPU factory completes;no product work is mocked.
 * @returns Explicit test-only completion signal and its Promise.
 */
function _deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Exercise actual product source/compiler/layout/pipeline caches; there is no fixture native compile callback.
 * Modification: Codex,2026-10-31 — retain original pixels/compute/cache assertions and add actual native warmup cancellation/late-release ownership.
 */
async function run(): Promise<unknown> {
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(8, 8),
    { width: 8, height: 8, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const errors: string[] = [];
  let renderCreates = 0;
  let computeCreates = 0;
  /** Preserve every unexpected WebGPU failure, separately from expected async pipeline rejection. */
  device.addEventListener('uncapturederror', (event) => {
    errors.push(event.error.message);
  });
  const renderCreate = backend.createRenderPipelineAsync;
  const computeCreate = backend.createComputePipelineAsync;
  /** Observe only the real native render factory call count. */
  backend.createRenderPipelineAsync = function (descriptor) {
    renderCreates++;
    return renderCreate.call(this, descriptor);
  };
  /** Observe only the real native compute factory call count. */
  backend.createComputePipelineAsync = function (descriptor) {
    computeCreates++;
    return computeCreate.call(this, descriptor);
  };
  let output: GPUBuffer | undefined;
  let valuesRead: GPUBuffer | undefined;
  let colorRead: GPUBuffer | undefined;
  let color: GPUTexture | undefined;
  device.pushErrorScope('validation');
  let scopeActive = true;
  try {
    const info = backend.adapterInfo;
    const adapter = {
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
    };
    const vertexSource = await createShaderSource({
      id: 'pipelines.vertex',
      stage: 'vertex',
      entryPoints: ['main'],
      code: '@vertex fn main(@builtin(vertex_index) index:u32)->@builtin(position) vec4f { var p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3)); return vec4f(p[index],0.5,1); }',
    });
    const fragmentSource = await createShaderSource({
      id: 'pipelines.fragment',
      stage: 'fragment',
      entryPoints: ['main'],
      code: '@fragment fn main()->@location(0) vec4f { return vec4f(0.2,0.4,0.6,1); }',
    });
    const computeSource = await createShaderSource({
      id: 'pipelines.compute',
      stage: 'compute',
      entryPoints: ['main'],
      code: '@group(0) @binding(0) var<storage,read_write> output:vec4u; @compute @workgroup_size(1) fn main() { output=vec4u(17,31,59,127); }',
    });
    const [vertex, fragment, compute] = await Promise.all([
      backend.shaderCompiler.acquireModule({ source: vertexSource }),
      backend.shaderCompiler.acquireModule({ source: fragmentSource }),
      backend.shaderCompiler.acquireModule({ source: computeSource }),
    ]);
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const storage = await backend.bindGroupLayouts.getOrCreate({
      entries: [{ binding: 0, visibility: 4, buffer: { type: 'storage', minBindingSize: 16 } }],
    });
    const renderLayout = await backend.pipelineLayouts.getOrCreate([empty, empty, empty, empty]);
    const computeLayout = await backend.pipelineLayouts.getOrCreate([storage, empty, empty, empty]);
    const renderOptions = {
      layout: renderLayout,
      vertex: { module: vertex, entryPoint: 'main' },
      fragment: { module: fragment, entryPoint: 'main', targets: [{ format: 'rgba8unorm' }] },
    };
    const computeOptions = { layout: computeLayout, compute: { module: compute, entryPoint: 'main' } };
    const warmupQueue = backend.pipelineCompiler.warmup;
    const renderTicket = warmupQueue.schedule({ ...renderOptions, label: 'a' });
    const [renderA, renderB, computeA, computeB] = await Promise.all([
      renderTicket.promise,
      backend.pipelineCompiler.acquireRender({ ...renderOptions, label: 'b' }),
      backend.pipelineCompiler.acquireCompute(computeOptions),
      backend.pipelineCompiler.acquireCompute(computeOptions),
    ]);
    const sharing = {
      render: renderA === renderB && renderCreates === 1,
      compute: computeA === computeB && computeCreates === 1,
    };
    backend.pipelineCompiler.release(renderB);
    backend.pipelineCompiler.release(computeB);
    output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    valuesRead = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    colorRead = device.createBuffer({
      size: 256 * 8,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    color = backend.createTextureResource({
      size: [8, 8],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const group = device.createBindGroup({
      layout: storage.layout,
      entries: [{ binding: 0, resource: { buffer: output } }],
    });
    const encoder = backend.beginFrame();
    const computePass = encoder.beginComputePass();
    computePass.setPipeline(computeA.pipeline!);
    computePass.setBindGroup(0, group);
    computePass.dispatchWorkgroups(1);
    computePass.end();
    const renderPass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: backend.createTextureView(color),
          clearValue: [0, 0, 0, 1],
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    renderPass.setPipeline(renderA.pipeline!);
    renderPass.draw(3);
    renderPass.end();
    encoder.copyBufferToBuffer(output, 0, valuesRead, 0, 16);
    encoder.copyTextureToBuffer({ texture: color }, { buffer: colorRead, bytesPerRow: 256 }, [8, 8]);
    backend.endFrame();
    const beforeBad = computeCreates;
    let failureCode: string | undefined;
    let negativeRejected = false;
    try {
      await backend.pipelineCompiler.acquireCompute({
        ...computeOptions,
        compute: { module: compute, entryPoint: 'missing' },
      });
    } catch (error) {
      failureCode = (error as { code: string }).code;
    }
    try {
      await backend.pipelineCompiler.acquireCompute({
        ...computeOptions,
        compute: { module: compute, entryPoint: 'missing' },
      });
    } catch {
      negativeRejected = true;
    }
    const badCreates = computeCreates - beforeBad;
    await Promise.all([valuesRead.mapAsync(GPUMapMode.READ), colorRead.mapAsync(GPUMapMode.READ)]);
    const values = Array.from(new Uint32Array(valuesRead.getMappedRange()));
    const bytes = new Uint8Array(colorRead.getMappedRange());
    const pixel = Array.from(bytes.slice(4 * 4 + 4 * 256, 4 * 4 + 4 * 256 + 4));
    valuesRead.unmap();
    colorRead.unmap();
    const nativeError = await device.popErrorScope();
    scopeActive = false;
    if (nativeError !== null) {
      errors.push(nativeError.message);
    }
    const nativeCompleted = _deferred();
    const deliver = _deferred();
    const observedRender = backend.createRenderPipelineAsync;
    const beforeWarmupCreates = renderCreates;
    const beforeWarmupRelease = backend.pipelineCompiler.renderCache.getStatistics().release;
    const beforeModuleRefs = vertex.refCount;
    /** Hold only delivery of a genuinely compiled native result so cancellation and queued ownership are deterministic. */
    backend.createRenderPipelineAsync = async function (descriptor) {
      const result = await observedRender.call(this, descriptor);
      nativeCompleted.resolve();
      await deliver.promise;
      return result;
    };
    const cancelled = warmupQueue.schedule({ ...renderOptions, primitive: { cullMode: 'back' } });
    await nativeCompleted.promise;
    const queued = warmupQueue.schedule({ ...renderOptions, primitive: { cullMode: 'front' } });
    /** Preserve the public rejection reason without replacing the actual Compiler or its native promise. */
    const rejectedRunning = cancelled.promise.then(
      () => 'unexpected success',
      (error) => (error as Error).name
    );
    const rejectedQueued = queued.promise.then(
      () => 'unexpected success',
      (error) => (error as Error).name
    );
    warmupQueue.destroy();
    const afterDestroy = warmupQueue.getStatistics();
    const moduleRefsAfterDestroy = vertex.refCount;
    const rejected = await Promise.all([rejectedRunning, rejectedQueued]);
    deliver.resolve();
    // A host-test turn allows the already completed native Promise chain to settle;it never drives Scene frames.
    await new Promise<void>((done) => {
      setTimeout(done, 0);
    });
    const warmup = {
      rejected,
      afterDestroy,
      afterSettlement: warmupQueue.getStatistics(),
      nativeCreates: renderCreates - beforeWarmupCreates,
      lateReleases: backend.pipelineCompiler.renderCache.getStatistics().release - beforeWarmupRelease,
      moduleRefs: {
        before: beforeModuleRefs,
        afterDestroy: moduleRefsAfterDestroy,
        afterSettlement: vertex.refCount,
      },
      destroyed: warmupQueue.isDestroyed(),
    };
    backend.invalidateDevice();
    const retired =
      renderA.state === 'stale' &&
      computeA.state === 'stale' &&
      renderA.pipeline === undefined &&
      computeA.pipeline === undefined;
    backend.pipelineCompiler.release(renderA);
    backend.pipelineCompiler.release(computeA);
    for (const module of [vertex, fragment, compute]) {
      backend.shaderCompiler.release(module);
    }
    return {
      adapter,
      sharing,
      values,
      pixel,
      failureCode,
      badCreates,
      negativeRejected,
      retired,
      warmup,
      remaining: {
        render: backend.pipelineCompiler.renderCache.size,
        compute: backend.pipelineCompiler.computeCache.size,
        modules: backend.shaderModules.size,
      },
      errors,
    };
  } finally {
    backend.createRenderPipelineAsync = renderCreate;
    backend.createComputePipelineAsync = computeCreate;
    if (backend.frameActive) {
      backend.abortFrame();
    }
    colorRead?.destroy();
    valuesRead?.destroy();
    output?.destroy();
    if (color !== undefined) {
      backend.releaseTextureResource(color);
    }
    if (scopeActive) {
      const error = await device.popErrorScope();
      if (error !== null) {
        errors.push(error.message);
      }
    }
    backend.destroy();
  }
}
/** Return native results or an explicit failure to the host harness. */
scope.onmessage = async (): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await run() });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.message : String(error) });
  } finally {
    scope.close();
  }
};
