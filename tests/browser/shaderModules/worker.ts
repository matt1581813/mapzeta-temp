/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { createShaderDiagnostic } from '../../../src/render/gpu/shaders/ShaderDiagnostic.js';
import {
  createCompilationReport,
  ShaderCompilationError,
} from '../../../src/render/gpu/shaders/CompilationReport.js';
import { mapCompilationMessages } from '../../../src/render/gpu/shaders/mapCompilationMessages.js';
import type { ShaderModuleHandle } from '../../../src/render/gpu/shaders/ShaderModuleHandle.js';
import type { ShaderModuleCompileResult } from '../../../src/render/gpu/shaders/ShaderModuleCache.js';

interface TestScope {
  onmessage: (() => void) | null;
  postMessage(value: unknown): void;
  close(): void;
}
const scope = self as unknown as TestScope;

/** Exercise actual module objects and native compilation messages through the production cache/diagnostics. */
async function run(): Promise<unknown> {
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(8, 8),
    { width: 8, height: 8, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const cache = backend.shaderModules;
  const errors: string[] = [];
  /** Preserve only unexpected native failures; deliberate malformed WGSL is scoped and captured below. */
  device.addEventListener('uncapturederror', (event) => {
    errors.push(event.error.message);
  });
  device.pushErrorScope('validation');
  let errorScopeActive = true;
  let output: GPUBuffer | undefined;
  let readback: GPUBuffer | undefined;
  let nativeModules = 0;
  const code = `@group(0) @binding(0) var<storage, read_write> result: vec4u;
@compute @workgroup_size(1) fn main() { result = vec4u(17,31,59,127); }`;
  /** Native compiler is the external dependency of this lifecycle component; report/mapping/cache algorithms stay production. */
  async function compile(handle: ShaderModuleHandle): Promise<ShaderModuleCompileResult> {
    device.pushErrorScope('validation');
    nativeModules++;
    const module = device.createShaderModule({
      code: handle.moduleKey === 'hardware.bad' ? '@compute fn main( {' : code,
    });
    const validation = device.popErrorScope();
    const [info, nativeError] = await Promise.all([module.getCompilationInfo(), validation]);
    let diagnostics = mapCompilationMessages({
      moduleKey: handle.moduleKey,
      deviceGeneration: handle.deviceGeneration,
      stage: 'compute',
      messages: info.messages,
    });
    if (nativeError !== null && !diagnostics.some((message) => message.severity === 'error')) {
      diagnostics = [
        ...diagnostics,
        createShaderDiagnostic({
          code: 'native-validation',
          category: 'module',
          severity: 'error',
          message: nativeError.message,
        }),
      ];
    }
    const firstError = diagnostics.find((message) => message.severity === 'error');
    const report = createCompilationReport({
      status: firstError === undefined ? 'ready' : 'failed',
      moduleKey: handle.moduleKey,
      deviceGeneration: handle.deviceGeneration,
      stage: 'compute',
      diagnostics,
    });
    if (firstError !== undefined) {
      throw new ShaderCompilationError(firstError.message, report);
    }
    return { module, report };
  }
  try {
    const info = backend.adapterInfo;
    const adapter = {
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
    };
    const [a, b] = await Promise.all([
      cache.acquireModule({ moduleKey: 'hardware.main', deviceGeneration: 1, stage: 'compute', compile }),
      cache.acquireModule({ moduleKey: 'hardware.main', deviceGeneration: 1, stage: 'compute', compile }),
    ]);
    const shared = a === b && a.refCount === 2 && nativeModules === 1;
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module: a.module!, entryPoint: 'main' },
    });
    output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: output } }],
    });
    const encoder = backend.beginFrame();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
    backend.endFrame();
    const afterFirstRelease = cache.release(a);
    const retainedUntilFinalRelease = b.module !== undefined;
    const afterFinalRelease = cache.release(b);
    const releasedFromPromise = (await a.ready).module === undefined;
    const afterRelease = {
      firstRefCount: afterFirstRelease,
      finalRefCount: afterFinalRelease,
      retainedUntilFinalRelease,
      releasedFromPromise,
      cacheSize: cache.size,
    };
    const failureMessages: string[] = [];
    const beforeBad = nativeModules;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await cache.acquireModule({
          moduleKey: 'hardware.bad',
          deviceGeneration: 1,
          stage: 'compute',
          compile,
        });
      } catch (error) {
        failureMessages.push(error instanceof Error ? error.message : String(error));
      }
    }
    const badCreates = nativeModules - beforeBad;
    const negativeHits = cache.getStatistics().negativeHit;

    const late = cache.acquireModule({
      moduleKey: 'hardware.late',
      deviceGeneration: 1,
      stage: 'compute',
      compile,
    });
    // Observe the expected rejection immediately; no host timer determines the invalidation order.
    const canceledResult = late.then(
      () => false,
      () => true
    );
    const stale = cache.getHandle('hardware.late')!;
    cache.invalidate('hardware.late');
    const replacement = await cache.acquireModule({
      moduleKey: 'hardware.late',
      deviceGeneration: 1,
      stage: 'compute',
      compile,
    });
    const rejectedLate = await canceledResult;
    const keptReplacement =
      cache.getHandle('hardware.late') === replacement &&
      replacement.module !== undefined &&
      stale.module === undefined;
    backend.invalidateDevice();
    const loss = {
      staleState: replacement.state,
      clearedNative: replacement.module === undefined,
      destroyed: cache.isDestroyed(),
      negativeSize: cache.getStatistics().negativeSize,
    };
    cache.release(replacement);
    await readback.mapAsync(GPUMapMode.READ);
    const values = Array.from(new Uint32Array(readback.getMappedRange()));
    readback.unmap();
    const validation = await device.popErrorScope();
    errorScopeActive = false;
    if (validation !== null) {
      errors.push(validation.message);
    }
    return {
      adapter,
      values,
      shared,
      afterRelease,
      badCreates,
      negativeHits,
      failureMessages,
      rejectedLate,
      keptReplacement,
      loss,
      nativeModules,
      remainingCacheEntries: cache.size,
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

/** Return the real completed native result or concrete failure. */
scope.onmessage = async (): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await run() });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.message : String(error) });
  } finally {
    scope.close();
  }
};
