/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { createShaderSource } from '../../../src/render/gpu/shaders/ShaderSource.js';
import type { CompilationReport } from '../../../src/render/gpu/shaders/CompilationReport.js';

interface TestScope {
  onmessage: (() => void) | null;
  postMessage(value: unknown): void;
  close(): void;
}
const scope = self as unknown as TestScope;

/** Use the actual product compiler; this fixture creates no substitute native compile callback. */
async function run(): Promise<unknown> {
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(8, 8),
    { width: 8, height: 8, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  const errors: string[] = [];
  /** Retain unexpected native failures independently of expected scoped compiler diagnostics. */
  device.addEventListener('uncapturederror', (event) => {
    errors.push(event.error.message);
  });
  device.pushErrorScope('validation');
  let errorScopeActive = true;
  let creates = 0;
  let output: GPUBuffer | undefined;
  let readback: GPUBuffer | undefined;
  const nativeCreate = backend.createShaderModule;
  /** Observe the real Backend factory without changing descriptors or native results. */
  backend.createShaderModule = function (descriptor: GPUShaderModuleDescriptor): GPUShaderModule {
    creates++;
    return nativeCreate.call(this, descriptor);
  };
  try {
    const info = backend.adapterInfo;
    const adapter = {
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
    };
    const code = `@group(0) @binding(0) var<storage, read_write> result: vec4u;
@compute @workgroup_size(1) fn main() { result=vec4u(17,31,59,127); }`;
    const source = await createShaderSource({
      id: 'compiler.hardware',
      stage: 'compute',
      code,
      entryPoints: ['main'],
    });
    const [a, b] = await Promise.all([
      backend.shaderCompiler.acquireModule({ source, label: 'first' }),
      backend.shaderCompiler.acquireModule({ source, label: 'second' }),
    ]);
    const shared = a === b && creates === 1 && a.compilationReport?.status === 'ready';
    const storage = await backend.bindGroupLayouts.getOrCreate({
      entries: [{ binding: 0, visibility: 4, buffer: { type: 'storage', minBindingSize: 16 } }],
    });
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const layout = await backend.pipelineLayouts.getOrCreate([storage, empty, empty, empty]);
    const pipeline = await device.createComputePipelineAsync({
      layout: layout.layout,
      compute: { module: a.module!, entryPoint: 'main' },
    });
    output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const group = device.createBindGroup({
      layout: storage.layout,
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
    backend.shaderCompiler.release(a);
    backend.shaderCompiler.release(b);
    const beforeBad = creates;
    const badCode = '@compute @workgroup_size(1)\nfn main() {\n let broken = ;\n}\n';
    const bad = await createShaderSource({
      id: 'compiler.bad',
      stage: 'compute',
      code: badCode,
      entryPoints: ['main'],
      sourceMap: {
        lineCount: 4,
        sourceMap: Array.from({ length: 4 }, (_, line) => ({
          sourceId: 'fixture.compute',
          sourceRevision: 1,
          sourceLine: 100 + line,
          includeStack: ['fixture.compute'],
        })),
      },
    });
    let badReport: CompilationReport | undefined;
    try {
      await backend.shaderCompiler.acquireModule({ source: bad });
    } catch (error) {
      badReport = (error as { compilationReport: CompilationReport }).compilationReport;
    }
    let negativeRejected = false;
    try {
      await backend.shaderCompiler.acquireModule({ source: bad });
    } catch {
      negativeRejected = true;
    }
    const badCreates = creates - beforeBad;
    const primary = badReport?.diagnostics.find((item) => item.severity === 'error');

    const beforeBlocked = creates;
    const limitSource = await createShaderSource({
      id: 'compiler.limit',
      stage: 'compute',
      code,
      entryPoints: ['main'],
      requiredLimits: { maxBindGroups: device.limits.maxBindGroups + 1 },
    });
    const featureSource = await createShaderSource({
      id: 'compiler.feature',
      stage: 'compute',
      code,
      entryPoints: ['main'],
      requiredFeatures: ['mapzeta-test-missing-feature'],
    });
    const blockedCodes: string[] = [];
    for (const input of [limitSource, featureSource]) {
      try {
        await backend.shaderCompiler.acquireModule({ source: input });
      } catch (error) {
        const report = (error as { compilationReport: CompilationReport }).compilationReport;
        blockedCodes.push(report.diagnostics.find((item) => item.severity === 'error')!.code);
      }
    }
    const blockedNativeCreates = creates - beforeBlocked;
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
      badCreates,
      negativeRejected,
      primary,
      failedReportStatus: badReport?.status,
      blockedCodes,
      blockedNativeCreates,
      finalCacheSize: backend.shaderModules.size,
      errors,
    };
  } finally {
    backend.createShaderModule = nativeCreate;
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

/** Report actual compiler/native execution or a concrete failure. */
scope.onmessage = async (): Promise<void> => {
  try {
    scope.postMessage({ type: 'result', result: await run() });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.message : String(error) });
  } finally {
    scope.close();
  }
};
