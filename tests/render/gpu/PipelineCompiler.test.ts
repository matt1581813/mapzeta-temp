import assert from 'node:assert/strict';
import test from 'node:test';
import { PipelineCompiler } from '../../../src/render/gpu/shaders/PipelineCompiler.js';
import type { PipelineCompilerBackend } from '../../../src/render/gpu/shaders/PipelineCompiler.js';
import { ShaderModuleCache } from '../../../src/render/gpu/shaders/ShaderModuleCache.js';
import { BindGroupLayoutCache } from '../../../src/render/gpu/shaders/BindGroupLayoutCache.js';
import { PipelineLayoutCache } from '../../../src/render/gpu/shaders/PipelineLayoutCache.js';
import { createCompilationReport } from '../../../src/render/gpu/shaders/CompilationReport.js';
import type { ShaderStage } from '../../../src/render/gpu/shaders/ShaderDiagnostic.js';

/** External native factories are the only doubles. All layouts, modules, compiler and lifecycle caches are production. */
class Backend implements PipelineCompilerBackend {
  deviceGeneration = 1;
  destroyed = false;
  renderCalls = 0;
  computeCalls = 0;
  layoutCalls = 0;
  readonly shaderModules = new ShaderModuleCache({ deviceGeneration: 1 });
  readonly bindGroupLayouts = new BindGroupLayoutCache({ backend: this });
  readonly pipelineLayouts = new PipelineLayoutCache({ backend: this });
  renderFactory: (descriptor: GPURenderPipelineDescriptor) => Promise<GPURenderPipeline> = async () =>
    ({}) as GPURenderPipeline;
  computeFactory: (descriptor: GPUComputePipelineDescriptor) => Promise<GPUComputePipeline> = async () =>
    ({}) as GPUComputePipeline;
  lastRender: GPURenderPipelineDescriptor | undefined;
  lastCompute: GPUComputePipelineDescriptor | undefined;
  /** Return one external native group-layout identity. */
  createBindGroupLayout(): GPUBindGroupLayout {
    return {} as GPUBindGroupLayout;
  }
  /** Observe layout ownership without imitating the product layout cache. */
  createPipelineLayout(): GPUPipelineLayout {
    this.layoutCalls++;
    return {} as GPUPipelineLayout;
  }
  /** Native asynchronous render creation. */
  createRenderPipelineAsync(descriptor: GPURenderPipelineDescriptor): Promise<GPURenderPipeline> {
    this.renderCalls++;
    this.lastRender = descriptor;
    return this.renderFactory(descriptor);
  }
  /** Native asynchronous compute creation. */
  createComputePipelineAsync(descriptor: GPUComputePipelineDescriptor): Promise<GPUComputePipeline> {
    this.computeCalls++;
    this.lastCompute = descriptor;
    return this.computeFactory(descriptor);
  }
}
/** Prepare actual factory-owned layouts/module handles, replacing only the native module result. */
async function _fixture(backend = new Backend()) {
  const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
  const layout = await backend.pipelineLayouts.getOrCreate([empty, empty, empty, empty]);
  /** Stage reports are admitted with the real product report factory. */
  async function module(stage: ShaderStage) {
    return await backend.shaderModules.acquireModule({
      moduleKey: stage,
      deviceGeneration: backend.deviceGeneration,
      stage,
      compile: () => ({
        module: {} as GPUShaderModule,
        report: createCompilationReport({
          status: 'ready',
          stage,
          moduleKey: stage,
          deviceGeneration: backend.deviceGeneration,
        }),
      }),
    });
  }
  const [vertex, fragment, compute] = await Promise.all([
    module('vertex'),
    module('fragment'),
    module('compute'),
  ]);
  return { backend, layout, vertex, fragment, compute, compiler: new PipelineCompiler({ backend }) };
}
/** Resolve external native work without timing loops. */
function _deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Original render descriptor case captures stable state before key preparation; caller keys/layout identities are derived. */
test('captures pipeline state before hashing with labels excluded from identity', async () => {
  const f = await _fixture();
  const state = { topology: 'triangle-list' };
  const options = { layout: f.layout, vertex: { module: f.vertex, entryPoint: 'main' }, primitive: state };
  const pending = f.compiler.acquireRender(options);
  state.topology = 'line-list';
  const a = await pending;
  const b = await f.compiler.acquireRender({
    layout: f.layout,
    vertex: options.vertex,
    primitive: { topology: 'triangle-list' },
    label: 'another label',
  });
  assert.equal(a, b);
  assert.match(a.pipelineKey, /^[0-9a-f-]{36}$/);
  assert.equal(f.backend.lastRender!.primitive!.topology, 'triangle-list');
  f.compiler.release(a);
  f.compiler.release(b);
  f.compiler.destroy();
});
/** Original render case 1 requires an existing Backend, rather than a raw GPUDevice. */
test('requires the existing pipeline Backend owner', () => {
  assert.throws(
    () => new PipelineCompiler({ device: {} } as unknown as { backend: PipelineCompilerBackend }),
    /backend/
  );
});
/** Original render case 2 uses asynchronous creation with the original external layout, including depth-only rendering. */
test('uses native asynchronous render creation and leaves layouts external', async () => {
  const f = await _fixture();
  const before = f.backend.layoutCalls;
  const handle = await f.compiler.acquireRender({
    layout: f.layout,
    vertex: { module: f.vertex, entryPoint: 'main' },
  });
  assert.equal(handle.state, 'ready');
  assert.equal(f.backend.renderCalls, 1);
  assert.equal(f.backend.lastRender!.layout, f.layout.layout);
  assert.equal(f.backend.lastRender!.vertex.entryPoint, 'main');
  assert.equal(f.backend.lastRender!.fragment, undefined);
  assert.equal(f.backend.layoutCalls, before);
  f.compiler.release(handle);
  f.compiler.destroy();
});
/** Original render case 3 rejects a shader handle from another native device generation before creating a pipeline. */
test('rejects shader modules from another generation or owner', async () => {
  const f = await _fixture();
  const other = await _fixture();
  await assert.rejects(
    f.compiler.acquireRender({ layout: f.layout, vertex: { module: other.vertex, entryPoint: 'main' } })
  );
  other.backend.deviceGeneration = 2;
  await assert.rejects(
    f.compiler.acquireRender({ layout: other.layout, vertex: { module: f.vertex, entryPoint: 'main' } })
  );
  assert.equal(f.backend.renderCalls, 0);
  f.compiler.destroy();
  other.compiler.destroy();
});
/** Original render case 4 rejects raw/copy identities; this API derives layout/module keys and rejects caller overrides. */
test('rejects forged layouts, raw modules and caller-provided identities', async () => {
  const f = await _fixture();
  for (const options of [
    { layout: { ...f.layout }, vertex: { module: f.vertex, entryPoint: 'main' } },
    { layout: f.layout, vertex: { module: {} as GPUShaderModule, entryPoint: 'main' } },
    { layout: f.layout, vertex: { module: f.vertex, entryPoint: 'main' }, pipelineKey: 'caller' },
  ]) {
    await assert.rejects(f.compiler.acquireRender(options));
  }
  assert.equal(f.backend.renderCalls, 0);
  f.compiler.destroy();
});
/** Original render case 5 maps listener ownership to the already approved sole Backend loss coordinator. */
test('retires both pipeline domains when Backend forwards device loss', async () => {
  const f = await _fixture();
  const a = await f.compiler.acquireRender({
    layout: f.layout,
    vertex: { module: f.vertex, entryPoint: 'main' },
  });
  const b = await f.compiler.acquireCompute({
    layout: f.layout,
    compute: { module: f.compute, entryPoint: 'main' },
  });
  f.compiler.markDeviceLost({ message: 'lost' });
  assert.equal(f.compiler.isDestroyed(), true);
  assert.equal(a.pipeline, undefined);
  assert.equal(b.pipeline, undefined);
  f.compiler.release(a);
  f.compiler.release(b);
  f.compiler.destroy();
});
/** Original render case 6 provides a synchronous ready lookup that never compiles or returns pending native work. */
test('looks up prepared ready pipelines synchronously without starting work', async () => {
  const f = await _fixture();
  const native = _deferred<GPURenderPipeline>();
  const started = _deferred<void>();
  f.backend.renderFactory = () => {
    started.resolve();
    return native.promise;
  };
  let preparedKey = '';
  const acquire = f.compiler.renderCache.acquirePipeline;
  /** Observe the already prepared key at the real cache boundary; no product-only test hook is required. */
  f.compiler.renderCache.acquirePipeline = function (options) {
    preparedKey = options.pipelineKey;
    return acquire.call(this, options);
  };
  assert.equal(f.compiler.acquireReadyRender('unknown'), undefined);
  const pending = f.compiler.acquireRender({
    layout: f.layout,
    vertex: { module: f.vertex, entryPoint: 'main' },
  });
  await started.promise;
  assert.ok(preparedKey);
  assert.equal(f.compiler.acquireReadyRender(preparedKey), undefined);
  native.resolve({} as GPURenderPipeline);
  const handle = await pending;
  assert.equal(f.compiler.acquireReadyRender(handle.pipelineKey), handle);
  assert.equal(f.backend.renderCalls, 1);
  f.compiler.release(handle);
  f.compiler.release(handle);
  f.compiler.destroy();
});
/** Original compute case 1 uses a key domain that cannot collide with render pipelines. */
test('uses a distinct complete compute key domain', async () => {
  const f = await _fixture();
  const handle = await f.compiler.acquireCompute({
    layout: f.layout,
    compute: { module: f.compute, entryPoint: 'main' },
  });
  assert.match(handle.pipelineKey, /^[0-9a-f-]{36}$/);
  f.compiler.release(handle);
  f.compiler.destroy();
});
/** Original compute case 2 shares pending/ready native compilation and releases all consumer references. */
test('coalesces compute pipelines through the shared lifecycle cache', async () => {
  const f = await _fixture();
  const options = { layout: f.layout, compute: { module: f.compute, entryPoint: 'main' } };
  const [a, b] = await Promise.all([f.compiler.acquireCompute(options), f.compiler.acquireCompute(options)]);
  assert.equal(a, b);
  assert.equal(f.backend.computeCalls, 1);
  assert.equal(f.compiler.release(a), 1);
  assert.equal(f.compiler.release(b), 0);
  const stats = f.compiler.computeCache.getStatistics();
  assert.equal(stats.hit + stats.pending, 1);
  assert.equal(stats.size, 0);
  f.compiler.destroy();
});
/** Original compute case 3 uses factory-issued modules/layouts and current generation, without trusting object copies. */
test('rejects forged compute modules and layouts before native creation', async () => {
  const f = await _fixture();
  await assert.rejects(
    f.compiler.acquireCompute({ layout: f.layout, compute: { module: { ...f.compute }, entryPoint: 'main' } })
  );
  await assert.rejects(
    f.compiler.acquireCompute({ layout: { ...f.layout }, compute: { module: f.compute, entryPoint: 'main' } })
  );
  await assert.rejects(
    f.compiler.acquireCompute({ layout: f.layout, compute: { module: f.vertex, entryPoint: 'main' } })
  );
  assert.equal(f.backend.computeCalls, 0);
  f.compiler.destroy();
});
/** Original compute case 4 retains a native failure and does not silently retry the same request. */
test('negative-caches native compute compilation failure', async () => {
  const f = await _fixture();
  f.backend.computeFactory = async () => {
    throw new Error('native failure');
  };
  const options = { layout: f.layout, compute: { module: f.compute, entryPoint: 'main' } };
  await assert.rejects(f.compiler.acquireCompute(options), /native failure/);
  await assert.rejects(f.compiler.acquireCompute(options));
  assert.equal(f.backend.computeCalls, 1);
  assert.equal(f.compute.refCount, 1);
  f.compiler.destroy();
});
/** Original compute case 5 rejects native completion after owner destruction. */
test('rejects a compute pipeline completing after owner destruction', async () => {
  const f = await _fixture();
  const native = _deferred<GPUComputePipeline>();
  const started = _deferred<void>();
  f.backend.computeFactory = () => {
    started.resolve();
    return native.promise;
  };
  const pending = f.compiler.acquireCompute({
    layout: f.layout,
    compute: { module: f.compute, entryPoint: 'main' },
  });
  await started.promise;
  f.compiler.destroy();
  native.resolve({} as GPUComputePipeline);
  await assert.rejects(pending);
  assert.equal(f.compiler.computeCache.size, 0);
  assert.equal(f.compiler.computeCache.getStatistics().negativeSize, 0);
});
/** Original compute case 6 requires the actual asynchronous capability and rejects a synchronous fallback. */
test('does not accept synchronous native pipeline fallback', async () => {
  const f = await _fixture();
  f.backend.computeFactory = (() => ({}) as GPUComputePipeline) as unknown as Backend['computeFactory'];
  await assert.rejects(
    f.compiler.acquireCompute({ layout: f.layout, compute: { module: f.compute, entryPoint: 'main' } }),
    /asynchronous/
  );
  f.compiler.destroy();
});

/** Pipeline compilation borrows source handles through both async boundaries and releases its own references on success/failure. */
test('retains modules until native pipeline completion then releases its preparation borrows', async () => {
  const f = await _fixture();
  const native = _deferred<GPUComputePipeline>();
  const started = _deferred<void>();
  f.backend.computeFactory = () => {
    started.resolve();
    return native.promise;
  };
  const pending = f.compiler.acquireCompute({
    layout: f.layout,
    compute: { module: f.compute, entryPoint: 'main' },
  });
  f.backend.shaderModules.release(f.compute);
  await started.promise;
  assert.ok(f.backend.lastCompute!.compute.module);
  assert.equal(f.compute.refCount, 1);
  native.resolve({} as GPUComputePipeline);
  const handle = await pending;
  assert.equal(f.compute.refCount, 0);
  assert.equal(f.compute.module, undefined);
  assert.ok(handle.pipeline);
  f.compiler.release(handle);
  f.compiler.destroy();
});
/** Actual device generation can advance while native pipeline creation is awaiting; no old result/failure may be published. */
test('permanently retires pipelines on generation change during native await', async () => {
  const f = await _fixture();
  const native = _deferred<GPURenderPipeline>();
  const started = _deferred<void>();
  f.backend.renderFactory = () => {
    started.resolve();
    return native.promise;
  };
  const pending = f.compiler.acquireRender({
    layout: f.layout,
    vertex: { module: f.vertex, entryPoint: 'main' },
  });
  await started.promise;
  f.backend.deviceGeneration++;
  native.resolve({} as GPURenderPipeline);
  await assert.rejects(pending);
  assert.equal(f.compiler.isDestroyed(), true);
  assert.equal(f.compiler.renderCache.size, 0);
  assert.equal(f.compiler.renderCache.getStatistics().negativeSize, 0);
});

/** Stable nested GPU state/defaults must reuse one pipeline; a real specialization/state change must prepare a different one. */
test('captures nested vertex/target/constant state and canonicalizes native defaults', async () => {
  const f = await _fixture();
  const buffers = [{ arrayStride: 16, attributes: [{ format: 'float32x4', offset: 0, shaderLocation: 0 }] }];
  const targets = [{ format: 'rgba8unorm', writeMask: 15 }];
  const constants = { scale: 1 };
  const pending = f.compiler.acquireRender({
    layout: f.layout,
    vertex: { module: f.vertex, entryPoint: 'main', buffers, constants },
    fragment: { module: f.fragment, entryPoint: 'main', targets },
  });
  buffers[0]!.arrayStride = 32;
  targets[0]!.writeMask = 0;
  constants.scale = 2;
  const a = await pending;
  assert.equal(f.backend.lastRender!.vertex.buffers![0]!.arrayStride, 16);
  assert.equal(f.backend.lastRender!.fragment!.targets[0]!.writeMask, 15);
  assert.equal(f.backend.lastRender!.vertex.constants!.scale, 1);
  const vertex = {
    module: f.vertex,
    entryPoint: 'main',
    buffers: [{ arrayStride: 16, attributes: [{ format: 'float32x4', offset: 0, shaderLocation: 0 }] }],
    constants: { scale: 1 },
  };
  const b = await f.compiler.acquireRender({
    layout: f.layout,
    vertex,
    fragment: { module: f.fragment, entryPoint: 'main', targets: [{ format: 'rgba8unorm' }] },
    primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'none', unclippedDepth: false },
    multisample: { count: 1, mask: 0xffffffff, alphaToCoverageEnabled: false },
  });
  assert.equal(a, b);
  const c = await f.compiler.acquireRender({
    layout: f.layout,
    vertex: { ...vertex, constants: { scale: 2 } },
    fragment: { module: f.fragment, entryPoint: 'main', targets: [{ format: 'rgba8unorm' }] },
  });
  assert.notEqual(a, c);
  assert.equal(f.backend.renderCalls, 2);
  for (const handle of [a, b, c]) {
    f.compiler.release(handle);
  }
  f.compiler.destroy();
});
