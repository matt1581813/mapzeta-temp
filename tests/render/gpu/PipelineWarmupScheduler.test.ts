import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { PipelineCompiler } from '../../../src/render/gpu/shaders/PipelineCompiler.js';
import type { PipelineCompilerBackend } from '../../../src/render/gpu/shaders/PipelineCompiler.js';
import { PipelineWarmupScheduler } from '../../../src/render/gpu/shaders/PipelineWarmupScheduler.js';
import { ShaderModuleCache } from '../../../src/render/gpu/shaders/ShaderModuleCache.js';
import { BindGroupLayoutCache } from '../../../src/render/gpu/shaders/BindGroupLayoutCache.js';
import { PipelineLayoutCache } from '../../../src/render/gpu/shaders/PipelineLayoutCache.js';
import { createCompilationReport } from '../../../src/render/gpu/shaders/CompilationReport.js';

/** Native GPU ports only;all preparation,capture,handles,caches and scheduling are actual production modules. */
class Backend implements PipelineCompilerBackend {
  deviceGeneration = 1;
  destroyed = false;
  readonly shaderModules = new ShaderModuleCache({ deviceGeneration: 1 });
  readonly bindGroupLayouts = new BindGroupLayoutCache({ backend: this });
  readonly pipelineLayouts = new PipelineLayoutCache({ backend: this });
  readonly started: number[] = [];
  factory: (descriptor: GPURenderPipelineDescriptor) => Promise<GPURenderPipeline> = async () =>
    ({}) as GPURenderPipeline;
  /**
   * @returns One opaque native group-layout identity.
   */
  createBindGroupLayout(): GPUBindGroupLayout {
    return {} as GPUBindGroupLayout;
  }
  /**
   * @returns One opaque native pipeline-layout identity.
   */
  createPipelineLayout(): GPUPipelineLayout {
    return {} as GPUPipelineLayout;
  }
  /**
   * @param descriptor Real compiler-captured request.
   * @returns Controlled native completion only.
   */
  createRenderPipelineAsync(descriptor: GPURenderPipelineDescriptor): Promise<GPURenderPipeline> {
    this.started.push(descriptor.vertex.constants!.tag!);
    return this.factory(descriptor);
  }
  /**
   * @returns Unused native compute port;the original warmup contract is render-only.
   */
  async createComputePipelineAsync(): Promise<GPUComputePipeline> {
    return {} as GPUComputePipeline;
  }
}
/**
 * @private Create a controllable native Promise;no scheduler/Compiler algorithm is imitated.
 * @returns Native promise plus explicit completion/failure ports.
 */
function _deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
/**
 * @private Prepare real source and layout owners around the external native ports.
 * @returns Backend,Compiler,source handle,layout and explicit caller-owned Scheduler.
 */
async function _fixture() {
  const backend = new Backend();
  const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
  const layout = await backend.pipelineLayouts.getOrCreate([empty, empty, empty, empty]);
  const vertex = await backend.shaderModules.acquireModule({
    moduleKey: 'warmup.vertex',
    deviceGeneration: 1,
    stage: 'vertex',
    compile: () => ({
      module: {} as GPUShaderModule,
      report: createCompilationReport({
        moduleKey: 'warmup.vertex',
        deviceGeneration: 1,
        stage: 'vertex',
        status: 'ready',
      }),
    }),
  });
  const compiler = new PipelineCompiler({ backend });
  return { backend, compiler, vertex, layout, scheduler: new PipelineWarmupScheduler({ compiler }) };
}
/**
 * @private Distinct admitted specialization values make native start order directly observable.
 * @param f Actual prepared owners.
 * @param tag Native variant identity.
 * @returns Mutable caller request,which production must detach at schedule time.
 */
function _request(f: Awaited<ReturnType<typeof _fixture>>, tag: number) {
  return {
    layout: f.layout,
    vertex: { module: f.vertex, entryPoint: 'main', constants: { tag } },
    primitive: { topology: 'triangle-list' },
  };
}
/**
 * @private Retire actual Scheduler/Compiler and remaining caller module/layout owners.
 * @param f Actual fixture owners.
 * @returns No value.
 */
function _dispose(f: Awaited<ReturnType<typeof _fixture>>): void {
  f.scheduler.destroy();
  f.compiler.destroy();
  f.backend.shaderModules.release(f.vertex);
  f.backend.shaderModules.destroy();
  f.backend.pipelineLayouts.destroy();
  f.backend.bindGroupLayouts.destroy();
}

/** Original warmup1:queued request must be captured/frozen at scheduling,including native source borrows. */
test('warmup captures and freezes queued render state before caller mutation', async () => {
  const f = await _fixture();
  const native = _deferred<GPURenderPipeline>();
  const started = _deferred<void>();
  let received: GPURenderPipelineDescriptor | undefined;
  f.backend.factory = async (descriptor) => {
    if (descriptor.vertex.constants!.tag === 1) {
      started.resolve();
      return await native.promise;
    }
    received = descriptor;
    return {} as GPURenderPipeline;
  };
  const first = f.scheduler.schedule(_request(f, 1));
  await started.promise;
  const request = _request(f, 2);
  const second = f.scheduler.schedule(request);
  request.vertex.constants.tag = 999;
  request.vertex.entryPoint = 'changed';
  request.primitive.topology = 'line-list';
  f.backend.shaderModules.release(f.vertex);
  assert.equal(f.vertex.refCount, 2);
  native.resolve({} as GPURenderPipeline);
  const [a, b] = await Promise.all([first.promise, second.promise]);
  assert.equal(received!.vertex.entryPoint, 'main');
  assert.equal(received!.vertex.constants!.tag, 2);
  assert.equal(received!.primitive!.topology, 'triangle-list');
  assert.equal(Object.isFrozen(received), true);
  assert.equal(Object.isFrozen(received!.vertex), true);
  assert.equal(f.vertex.refCount, 0);
  f.compiler.release(a);
  f.compiler.release(b);
  _dispose(f);
});

/** Original warmup2:concurrency1,queued cancellation and subsequent request progress retain the original assertions. */
test('warmup limits concurrency and removes a cancelled queued ticket', async () => {
  const f = await _fixture();
  const native = _deferred<GPURenderPipeline>();
  const started = _deferred<void>();
  let active = 0;
  let maximum = 0;
  f.backend.factory = async (descriptor) => {
    active++;
    maximum = Math.max(maximum, active);
    try {
      if (descriptor.vertex.constants!.tag === 1) {
        started.resolve();
        return await native.promise;
      }
      return {} as GPURenderPipeline;
    } finally {
      active--;
    }
  };
  const first = f.scheduler.schedule(_request(f, 1));
  await started.promise;
  const second = f.scheduler.schedule(_request(f, 2));
  const rejected = assert.rejects(second.promise, { name: 'PipelineWarmupCancelledError' });
  assert.equal(f.scheduler.cancel(second.id), true);
  assert.equal(f.scheduler.getStatistics().queued, 0);
  const third = f.scheduler.schedule(_request(f, 3));
  native.resolve({} as GPURenderPipeline);
  const [a, b] = await Promise.all([first.promise, third.promise]);
  await rejected;
  assert.equal(maximum, 1);
  assert.deepEqual(f.backend.started, [1, 3]);
  assert.equal(f.scheduler.getStatistics().cancelled, 1);
  f.compiler.release(a);
  f.compiler.release(b);
  _dispose(f);
});

/** Original warmup3:destroy rejects both owners immediately;real native completion releases exactly one result later. */
test('warmup destroy rejects queued and running work but waits for native settlement', async () => {
  const f = await _fixture();
  const native = _deferred<GPURenderPipeline>();
  const started = _deferred<void>();
  f.backend.factory = () => {
    started.resolve();
    return native.promise;
  };
  const first = f.scheduler.schedule(_request(f, 1));
  await started.promise;
  const second = f.scheduler.schedule(_request(f, 2));
  const firstRejected = assert.rejects(first.promise, { name: 'PipelineWarmupCancelledError' });
  const secondRejected = assert.rejects(second.promise, { name: 'PipelineWarmupCancelledError' });
  f.scheduler.destroy();
  assert.equal(f.scheduler.isDestroyed(), true);
  assert.equal(f.scheduler.getStatistics().queued, 0);
  assert.equal(f.scheduler.runningCount, 1);
  await Promise.all([firstRejected, secondRejected]);
  assert.equal(f.vertex.refCount, 2);
  native.resolve({} as GPURenderPipeline);
  await setImmediate();
  assert.equal(f.scheduler.runningCount, 0);
  assert.equal(f.compiler.renderCache.getStatistics().release, 1);
  assert.equal(f.compiler.renderCache.size, 0);
  assert.equal(f.vertex.refCount, 1);
  assert.equal(f.scheduler.getStatistics().cancelled, 2);
  _dispose(f);
});

/** A cancelled running acquisition still consumes one native compile slot and cannot over-admit a successor. */
test('running cancellation keeps its native slot until actual completion', async () => {
  const f = await _fixture();
  const firstNative = _deferred<GPURenderPipeline>();
  const secondNative = _deferred<GPURenderPipeline>();
  const started = _deferred<void>();
  const secondStarted = _deferred<void>();
  f.backend.factory = (descriptor) => {
    if (descriptor.vertex.constants!.tag === 1) {
      started.resolve();
      return firstNative.promise;
    }
    secondStarted.resolve();
    return secondNative.promise;
  };
  const first = f.scheduler.schedule(_request(f, 1));
  await started.promise;
  const second = f.scheduler.schedule(_request(f, 2));
  const rejected = assert.rejects(first.promise, { name: 'PipelineWarmupCancelledError' });
  assert.equal(f.scheduler.cancel(first.id), true);
  await rejected;
  await setImmediate();
  assert.deepEqual(f.backend.started, [1]);
  assert.equal(f.scheduler.runningCount, 1);
  firstNative.resolve({} as GPURenderPipeline);
  await secondStarted.promise;
  assert.equal(f.scheduler.runningCount, 1);
  assert.equal(f.compiler.renderCache.getStatistics().release, 1);
  secondNative.resolve({} as GPURenderPipeline);
  const handle = await second.promise;
  assert.deepEqual(f.backend.started, [1, 2]);
  assert.equal(f.scheduler.cancel(first.id), false);
  f.compiler.release(handle);
  _dispose(f);
});

/** Original documented priority contract:larger priority first,then FIFO among equal priorities. */
test('warmup starts queued priorities before lower priority and preserves ties', async () => {
  const f = await _fixture();
  const native = _deferred<GPURenderPipeline>();
  const started = _deferred<void>();
  f.backend.factory = (descriptor) => {
    if (descriptor.vertex.constants!.tag === 1) {
      started.resolve();
      return native.promise;
    }
    return Promise.resolve({} as GPURenderPipeline);
  };
  const first = f.scheduler.schedule(_request(f, 1));
  await started.promise;
  const low = f.scheduler.schedule(_request(f, 2), { priority: -1 });
  const high = f.scheduler.schedule(_request(f, 3), { priority: 10 });
  const tie = f.scheduler.schedule(_request(f, 4), { priority: 10 });
  native.resolve({} as GPURenderPipeline);
  const handles = await Promise.all([first.promise, low.promise, high.promise, tie.promise]);
  assert.deepEqual(f.backend.started, [1, 3, 4, 2]);
  for (const handle of handles) {
    f.compiler.release(handle);
  }
  _dispose(f);
});

/** Real native failure is observable and must not strand a later queued owner. */
test('warmup native failure advances the queue and preserves cache error semantics', async () => {
  const f = await _fixture();
  f.backend.factory = async (descriptor) => {
    if (descriptor.vertex.constants!.tag === 1) {
      throw new Error('native warmup refused');
    }
    return {} as GPURenderPipeline;
  };
  const first = f.scheduler.schedule(_request(f, 1));
  const rejected = assert.rejects(first.promise, /native warmup refused/);
  const second = f.scheduler.schedule(_request(f, 2));
  await rejected;
  const handle = await second.promise;
  assert.deepEqual(f.backend.started, [1, 2]);
  assert.equal(f.scheduler.getStatistics().failed, 1);
  assert.equal(f.compiler.renderCache.getStatistics().negativeSize, 1);
  f.compiler.release(handle);
  _dispose(f);
});

/** The lazy compiler-owned queue must retire on the existing single-owner device loss path. */
test('compiler loss closes its lazy warmup queue and releases late native borrows', async () => {
  const f = await _fixture();
  const native = _deferred<GPURenderPipeline>();
  const started = _deferred<void>();
  f.backend.factory = () => {
    started.resolve();
    return native.promise;
  };
  const scheduler = f.compiler.warmup;
  assert.equal(f.compiler.warmup, scheduler);
  const first = scheduler.schedule(_request(f, 1));
  await started.promise;
  const second = scheduler.schedule(_request(f, 2));
  const one = assert.rejects(first.promise, { name: 'PipelineWarmupCancelledError' });
  const two = assert.rejects(second.promise, { name: 'PipelineWarmupCancelledError' });
  f.compiler.markDeviceLost({ message: 'test owner retired' });
  await Promise.all([one, two]);
  assert.equal(scheduler.isDestroyed(), true);
  assert.equal(scheduler.runningCount, 1);
  assert.throws(() => f.compiler.warmup, /destroyed|stale/);
  native.resolve({} as GPURenderPipeline);
  await setImmediate();
  assert.equal(scheduler.runningCount, 0);
  assert.equal(f.compiler.renderCache.size, 0);
  assert.equal(f.vertex.refCount, 1);
  assert.deepEqual(f.backend.started, [1]);
  _dispose(f);
});

/** Scheduler configuration and job priority are admitted once at the preparation/API boundary. */
test('warmup rejects invalid entry controls before borrowing source handles', async () => {
  const f = await _fixture();
  assert.throws(() => new PipelineWarmupScheduler({ compiler: f.compiler, concurrency: 0 }), /concurrency/);
  assert.throws(() => f.scheduler.schedule(_request(f, 1), { priority: NaN }), /priority/);
  assert.throws(() => f.scheduler.cancel(0), /id/);
  assert.equal(f.vertex.refCount, 1);
  assert.equal(f.scheduler.cancel(99), false);
  f.scheduler.destroy();
  assert.throws(() => f.scheduler.schedule(_request(f, 1)), /destroyed/);
  _dispose(f);
});

/** Configured concurrency2 and enqueue must limit genuinely unsettled native calls rather than only public tickets. */
test('warmup honors an explicit two-slot budget and enqueue shares the same queue', async () => {
  const f = await _fixture();
  const scheduler = new PipelineWarmupScheduler({ compiler: f.compiler, concurrency: 2 });
  const native = [
    _deferred<GPURenderPipeline>(),
    _deferred<GPURenderPipeline>(),
    _deferred<GPURenderPipeline>(),
  ];
  const started = [_deferred<void>(), _deferred<void>(), _deferred<void>()];
  let active = 0;
  let maximum = 0;
  f.backend.factory = async (descriptor) => {
    const index = descriptor.vertex.constants!.tag! - 1;
    active++;
    maximum = Math.max(maximum, active);
    started[index]!.resolve();
    try {
      return await native[index]!.promise;
    } finally {
      active--;
    }
  };
  const first = scheduler.schedule(_request(f, 1));
  const second = scheduler.schedule(_request(f, 2));
  const third = scheduler.enqueue(_request(f, 3));
  await Promise.all([started[0]!.promise, started[1]!.promise]);
  assert.deepEqual(scheduler.getStatistics(), {
    scheduled: 3,
    started: 2,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    queued: 1,
    running: 2,
  });
  // Two concurrently admitted hashes may finish in either order;only their membership and native slot bound are contractual.
  assert.deepEqual(new Set(f.backend.started), new Set([1, 2]));
  native[0]!.resolve({} as GPURenderPipeline);
  await started[2]!.promise;
  assert.equal(active, 2);
  native[1]!.resolve({} as GPURenderPipeline);
  native[2]!.resolve({} as GPURenderPipeline);
  const handles = await Promise.all([first.promise, second.promise, third]);
  assert.equal(maximum, 2);
  assert.equal(scheduler.runningCount, 0);
  for (const handle of handles) {
    f.compiler.release(handle);
  }
  scheduler.destroy();
  _dispose(f);
});
