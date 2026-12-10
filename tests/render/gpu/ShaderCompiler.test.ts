import assert from 'node:assert/strict';
import test from 'node:test';
import { createShaderSource } from '../../../src/render/gpu/shaders/ShaderSource.js';
import { ShaderCompiler } from '../../../src/render/gpu/shaders/ShaderCompiler.js';
import type { ShaderCompilerBackend } from '../../../src/render/gpu/shaders/ShaderCompiler.js';
import { ShaderModuleCache } from '../../../src/render/gpu/shaders/ShaderModuleCache.js';

/** The new Source boundary accepts its actual schema only;legacy interface declarations cannot override native WGSL facts. */
test('original aggregate schema and language overrides are rejected at source admission', async () => {
  await assert.rejects(_source({ schemaVersion: 2 }), /unsupported field schemaVersion/);
  await assert.rejects(_source({ language: 'wgsl' }), /unsupported field language/);
  await assert.rejects(
    _source({ attributes: [{ name: 'x', type: 'f32', location: -1 }] }),
    /unsupported field attributes/
  );
});

/** Caller code order is Source content identity,while independently prepared native layout order is normalized by its own cache. */
test('WGSL declaration order has content identity rather than a second sorted attribute Manifest', async () => {
  const entry = '@vertex fn main()->@builtin(position) vec4f{return vec4f(a(),b(),0,1);}';
  const first = await _source({ code: 'fn a()->f32{return 0;}fn b()->f32{return 0;}' + entry });
  const reordered = await _source({ code: 'fn b()->f32{return 0;}fn a()->f32{return 0;}' + entry });
  assert.notEqual(first.key, reordered.key);
  assert.equal(Object.isFrozen(first), true);
});

/** Nested public capability metadata is captured without evaluating caller accessors. */
test('original nested metadata getters remain unexecuted at public Source admission', async () => {
  let reads = 0;
  const requiredLimits = {
    get maxBindGroups() {
      reads++;
      return 4;
    },
  };
  await assert.rejects(_source({ requiredLimits }), /enumerable data field/);
  assert.equal(reads, 0);
});

/** Native module factories, feature/limit queries and native compilation info are the only test doubles. */
class Backend implements ShaderCompilerBackend {
  deviceGeneration: number;
  destroyed = false;
  readonly shaderModules: ShaderModuleCache;
  creates = 0;
  infoCalls = 0;
  scopePops = 0;
  lostReads = 0;
  lastLabel: string | undefined;
  info: unknown = { messages: [] };
  nativeInfo: (() => Promise<unknown>) | undefined;
  /**
   * @param generation Matching actual owner/cache generation;tests must not fake a new owner over an old cache.
   */
  constructor(generation = 1) {
    this.deviceGeneration = generation;
    this.shaderModules = new ShaderModuleCache({ deviceGeneration: generation });
  }
  readonly device = {
    features: new Set<string>(),
    limits: { maxBindGroups: 8, maxUniformBufferBindingSize: 65536 },
    /** Native validation scopes are observed but their semantics remain at the production compiler boundary. */
    pushErrorScope(): void {},
    /** Return only the external native validation result. */
    popErrorScope: async (): Promise<GPUError | null> => {
      this.scopePops++;
      return null;
    },
  };
  /** Create a native identity exposing only the actual API consumed by the production compiler. */
  createShaderModule(descriptor: GPUShaderModuleDescriptor): GPUShaderModule {
    this.creates++;
    this.lastLabel = descriptor.label;
    const backend = this;
    return {
      /** Native info is an external asynchronous result, including deliberately malformed fixtures. */ getCompilationInfo:
        async () => {
          backend.infoCalls++;
          return backend.nativeInfo === undefined ? backend.info : await backend.nativeInfo();
        },
    } as unknown as GPUShaderModule;
  }
}

/** Source metadata uses the new CPU snapshot API instead of the legacy GLSL Recipe/Artifact frontend. */
async function _source(overrides: Record<string, unknown> = {}) {
  return await createShaderSource({
    id: 'runtime-family',
    stage: 'vertex',
    code: '@vertex fn main() -> @builtin(position) vec4f { return vec4f(0,0,0,1); }',
    entryPoints: ['main'],
    ...overrides,
  });
}
/** Resolve a native result deterministically without timers. */
function _deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Original module-descriptor immutability/clone assertions apply to CPU Source/report;opaque ready handles retain native ownership locally. */
test('original module identity metadata is frozen and CPU cloneable with a readable native source label', async () => {
  const source = await _source({ id: 'cesium.depthPlane', revision: 1 });
  const backend = new Backend();
  const compiler = new ShaderCompiler({ backend });
  const handle = await compiler.acquireModule({ source });
  const clone = structuredClone(source);
  assert.equal(Object.isFrozen(source), true);
  assert.equal(Object.isFrozen(source.entryPoints), true);
  assert.deepEqual(clone, source);
  assert.match(source.key, /^[0-9a-f-]{36}$/);
  assert.match(handle.moduleKey, /^[0-9a-f-]{36}$/);
  assert.equal(backend.lastLabel, 'cesium.depthPlane');
  assert.equal(handle.compilationReport!.stage, 'vertex');
  assert.equal(handle.compilationReport!.deviceGeneration, 1);
  assert.equal(Object.isFrozen(handle.compilationReport), true);
  assert.deepEqual(structuredClone(handle.compilationReport), handle.compilationReport);
  await assert.rejects(compiler.acquireModule({ source: clone }), /admitted ShaderSource/);
  assert.equal(backend.creates, 1);
  compiler.release(handle);
  compiler.destroy();
});

/** Original module-key device separation derives from the actual owner/cache,not a caller's arbitrary generation string. */
test('original module keys distinguish actual matching Backend device generations', async () => {
  const source = await _source();
  const firstBackend = new Backend(7);
  const secondBackend = new Backend(8);
  const first = new ShaderCompiler({ backend: firstBackend });
  const second = new ShaderCompiler({ backend: secondBackend });
  const a = await first.acquireModule({ source });
  const b = await second.acquireModule({ source });
  assert.notEqual(a.moduleKey, b.moduleKey);
  assert.equal(a.deviceGeneration, 7);
  assert.equal(b.deviceGeneration, 8);
  assert.equal(firstBackend.creates, 1);
  assert.equal(secondBackend.creates, 1);
  first.release(a);
  second.release(b);
  first.destroy();
  second.destroy();
});

/** Original ABI override and vertex-to-compute selection are rejected at the new request boundary;compute requires its own admitted Source. */
test('original module requests cannot override ABI hash device stage or compilation options', async () => {
  const backend = new Backend();
  const compiler = new ShaderCompiler({ backend });
  const source = await _source();
  for (const [name, value] of Object.entries({
    abiKey: 'f'.repeat(64),
    finalWgslHash: 'b'.repeat(64),
    moduleKey: 'a'.repeat(64),
    deviceGeneration: 'device/8',
    stage: 'compute',
    compilationOptions: { boundsChecks: true },
  })) {
    await assert.rejects(compiler.acquireModule({ source, [name]: value }), /unsupported field/);
  }
  await assert.rejects(_source({ key: 'A'.repeat(64) }), /unsupported field key/);
  assert.equal(backend.creates, 0);
  compiler.destroy();
});

/** Original malformed request cases preserve duplicate-entry/accessor/cycle rejection at the actual accepted CPU source fields. */
test('original duplicate entries source accessors and cyclic metadata are rejected without execution', async () => {
  await assert.rejects(_source({ entryPoints: ['main', 'main'] }), TypeError);
  const cycle: { self?: unknown } = {};
  cycle.self = cycle;
  await assert.rejects(_source({ sourceMap: cycle }), TypeError);
  let calls = 0;
  const input = {
    id: 'accessor',
    code: '@vertex fn main()->@builtin(position) vec4f{return vec4f(0,0,0,1);}',
    entryPoints: ['main'],
    get stage() {
      calls++;
      return 'vertex';
    },
  };
  await assert.rejects(createShaderSource(input), TypeError);
  assert.equal(calls, 0);
});

/** Original compiler case 1 requires the actual Backend and rejects a caller-supplied native/key descriptor. */
test('requires a compiler Backend owner and rejects caller descriptors', async () => {
  assert.throws(
    () => new ShaderCompiler({ device: {} } as unknown as { backend: ShaderCompilerBackend }),
    /backend/
  );
  const backend = new Backend();
  const compiler = new ShaderCompiler({ backend });
  const source = await _source();
  await assert.rejects(compiler.acquireModule({ source, descriptor: {} }), /unsupported field descriptor/);
  compiler.destroy();
});
/** Original case 2 requires actual native compilation information before publishing readiness. */
test('creates modules through the Backend and requires native compilation info', async () => {
  const backend = new Backend();
  const compiler = new ShaderCompiler({ backend });
  const handle = await compiler.acquireModule({ source: await _source(), label: 'runtime shader' });
  assert.equal(handle.state, 'ready');
  assert.equal(backend.creates, 1);
  assert.equal(backend.infoCalls, 1);
  assert.equal(backend.scopePops, 1);
  assert.equal(backend.lastLabel, 'runtime shader');
  compiler.destroy();
});
/** Original case 3 rejects entry points absent from the captured declaration before native creation. */
test('rejects requested entry points absent from the captured source', async () => {
  const backend = new Backend();
  const compiler = new ShaderCompiler({ backend });
  await assert.rejects(
    compiler.acquireModule({ source: await _source(), entryPointSet: ['missing'] }),
    /entryPointSet/
  );
  assert.equal(backend.creates, 0);
  compiler.destroy();
});
/** Original case 4 does not confuse unknown concrete texture-view compatibility with a shader compile failure. */
test('retains deferred texture-view facts as warnings', async () => {
  const backend = new Backend();
  const compiler = new ShaderCompiler({ backend });
  const source = await _source({ sampledTextures: ['imagery'] });
  const handle = await compiler.acquireModule({ source });
  const diagnostic = handle.compilationReport!.diagnostics.find(
    (item) => item.code === 'texture-view-compatibility-unverified'
  );
  assert.equal(handle.state, 'ready');
  assert.equal(diagnostic?.severity, 'warning');
  assert.equal(handle.compilationReport!.status, 'ready');
  compiler.destroy();
});
/** Original case 5 preserves CPU/GPU/capability diagnostic order. */
test('merges source, native compilation and capability diagnostics in original order', async () => {
  const backend = new Backend();
  backend.info = { messages: [{ type: 'warning', message: 'GPU warning', lineNum: 1 }] };
  const compiler = new ShaderCompiler({ backend });
  const source = await _source({
    sampledTextures: ['imagery'],
    diagnostics: [
      { category: 'preprocess', code: 'cpu-warning', message: 'CPU warning', severity: 'warning' },
    ],
  });
  const handle = await compiler.acquireModule({ source });
  assert.deepEqual(
    handle.compilationReport!.diagnostics.map((item) => item.code),
    ['cpu-warning', 'webgpu-compilation-warning', 'texture-view-compatibility-unverified']
  );
  assert.equal(Object.isFrozen(handle.compilationReport!.diagnostics), true);
  compiler.destroy();
});
/** Original case 6 checks granted four-group capacity before attempting native module creation. */
test('fails before native creation when a granted device limit blocks the source', async () => {
  const backend = new Backend();
  backend.device.limits.maxBindGroups = 1;
  const compiler = new ShaderCompiler({ backend });
  await assert.rejects(compiler.acquireModule({ source: await _source() }), (error: unknown) => {
    const report = (error as { compilationReport?: { diagnostics: { code: string }[] } }).compilationReport;
    return report?.diagnostics.some((item) => item.code === 'webgpu-limit-insufficient') === true;
  });
  assert.equal(backend.creates, 0);
  compiler.destroy();
});
/** Original case 7 required features belong to the actual granted device, not adapter maxima. */
test('fails before native creation when a required device feature is absent', async () => {
  const backend = new Backend();
  const compiler = new ShaderCompiler({ backend });
  await assert.rejects(
    compiler.acquireModule({ source: await _source({ requiredFeatures: ['bgra8unorm-storage'] }) }),
    (error: unknown) =>
      (
        error as { compilationReport: { diagnostics: { code: string }[] } }
      ).compilationReport.diagnostics.some((item) => item.code === 'webgpu-feature-missing')
  );
  assert.equal(backend.creates, 0);
  compiler.destroy();
});
/** Original case 8 retains prior warnings while rejecting native WGSL errors with a structured primary cause. */
test('retains shader warnings while failing on native WGSL errors', async () => {
  const backend = new Backend();
  backend.info = {
    messages: [
      { type: 'warning', message: 'warn', lineNum: 1, linePos: 1 },
      { type: 'error', message: 'error', lineNum: 1, linePos: 2 },
    ],
  };
  const compiler = new ShaderCompiler({ backend });
  await assert.rejects(
    compiler.acquireModule({
      source: await _source({
        diagnostics: [
          { category: 'preprocess', code: 'cpu-warning', message: 'CPU warning', severity: 'warning' },
        ],
      }),
    }),
    (error: unknown) => {
      const failure = error as {
        code: string;
        diagnostic: { code: string };
        compilationReport: { diagnostics: { code: string }[] };
      };
      return (
        failure.code === 'webgpu-compilation-error' &&
        failure.diagnostic.code === failure.code &&
        failure.compilationReport.diagnostics[0]!.code === 'cpu-warning'
      );
    }
  );
  assert.equal(compiler.getStatistics().compileFailure, 1);
  compiler.destroy();
});
/** Original case 9 rejects malformed native info rather than silently publishing a fake ready shader. */
test('rejects malformed native compilation info', async () => {
  const backend = new Backend();
  backend.info = { messages: 'not-an-array' };
  const compiler = new ShaderCompiler({ backend });
  await assert.rejects(compiler.acquireModule({ source: await _source() }), (error: unknown) =>
    (error as { compilationReport: { diagnostics: { code: string }[] } }).compilationReport.diagnostics.some(
      (item) => item.code === 'webgpu-shader-compilation-info-invalid'
    )
  );
  assert.equal(compiler.isDestroyed(), false);
  compiler.destroy();
});
/** Original case 10: an actual generation change across native compilation permanently retires the old owner. */
test('does not publish after Backend generation changes during compilation', async () => {
  const backend = new Backend();
  const info = _deferred<unknown>();
  const started = _deferred<void>();
  backend.nativeInfo = () => {
    started.resolve();
    return info.promise;
  };
  const compiler = new ShaderCompiler({ backend });
  const pending = compiler.acquireModule({ source: await _source() });
  await started.promise;
  backend.deviceGeneration = 2;
  info.resolve({ messages: [] });
  await assert.rejects(pending);
  assert.equal(compiler.isDestroyed(), true);
  assert.equal(compiler.cache.size, 0);
  assert.equal(compiler.getStatistics().negativeSize, 0);
});
/** Original case 11 routes a device-loss event through the sole Backend coordinator, then rejects the late result. */
test('does not publish after Backend forwards device loss', async () => {
  const backend = new Backend();
  const info = _deferred<unknown>();
  const started = _deferred<void>();
  backend.nativeInfo = () => {
    started.resolve();
    return info.promise;
  };
  const compiler = new ShaderCompiler({ backend });
  const pending = compiler.acquireModule({ source: await _source() });
  await started.promise;
  compiler.markDeviceLost({ message: 'lost for test' });
  info.resolve({ messages: [] });
  await assert.rejects(pending);
  assert.equal(compiler.isDestroyed(), true);
  assert.equal(compiler.cache.size, 0);
  assert.equal(compiler.getStatistics().compileSuccess, 0);
});
/** Original case 12 listener cleanup adapts to the approved single-Backend architecture: no extra device listener exists to leak. */
test('does not add a second device-loss listener and destroys idempotently', () => {
  const backend = new Backend();
  Object.defineProperty(backend.device, 'lost', {
    get() {
      backend.lostReads++;
      return new Promise(() => {});
    },
  });
  const compiler = new ShaderCompiler({ backend });
  compiler.destroy();
  compiler.destroy();
  assert.equal(backend.lostReads, 0);
  assert.equal(compiler.cache.isDestroyed(), true);
});

/** Source state is captured before its hash await; caller mutation cannot make code and its key disagree. */
test('captures source data before hashing and excludes debug labels from module identity', async () => {
  const backend = new Backend();
  const compiler = new ShaderCompiler({ backend });
  const options = {
    id: 'captured',
    stage: 'vertex',
    code: '@vertex fn main() -> @builtin(position) vec4f { return vec4f(0,0,0,1); }',
    entryPoints: ['main'],
  };
  const pending = createShaderSource(options);
  options.code = 'invalid';
  options.entryPoints[0] = 'missing';
  const source = await pending;
  const a = await compiler.acquireModule({ source, label: 'a' });
  const b = await compiler.acquireModule({ source, label: 'b' });
  assert.equal(a, b);
  assert.equal(backend.creates, 1);
  assert.equal(source.code.includes('invalid'), false);
  compiler.release(a);
  compiler.release(b);
  compiler.destroy();
});
/** Distinct source content/revision/map facts must not collide under a shared shader family label. */
test('keeps different source revisions and contexts in different module identities', async () => {
  const backend = new Backend();
  const compiler = new ShaderCompiler({ backend });
  const a = await compiler.acquireModule({ source: await _source({ revision: 1 }) });
  const b = await compiler.acquireModule({ source: await _source({ revision: 2 }) });
  assert.notEqual(a.moduleKey, b.moduleKey);
  assert.equal(backend.creates, 2);
  compiler.destroy();
});

/** Unknown preparation data cannot execute accessors, retain caller aliases or impersonate a factory-issued source. */
test('admits source and request data only at their actual boundaries', async () => {
  let reads = 0;
  await assert.rejects(
    createShaderSource({
      get id() {
        reads++;
        return 'unsafe';
      },
    }),
    TypeError
  );
  for (const field of ['sampledTextures', 'requiredFeatures', 'diagnostics', 'requiredLimits']) {
    await assert.rejects(_source({ [field]: null }), TypeError);
  }
  const backend = new Backend();
  const compiler = new ShaderCompiler({ backend });
  const source = await _source();
  await assert.rejects(compiler.acquireModule({ source: { ...source } }), /admitted ShaderSource/);
  await assert.rejects(
    compiler.acquireModule({
      get source() {
        reads++;
        return source;
      },
    }),
    TypeError
  );
  assert.equal(reads, 0);
  assert.equal(backend.creates, 0);
  compiler.destroy();
});

/** Source metadata used by reports and capability checks must match the key captured before Web Crypto completes. */
test('detaches diagnostic, map and capability metadata before hashing', async () => {
  const diagnostics = [{ code: 'before', message: 'before', severity: 'warning' }];
  const limits = { maxBindGroups: 4 };
  const features: string[] = [];
  const sourceMap = {
    lineCount: 1,
    sourceMap: [{ sourceId: 'original', sourceRevision: 1, sourceLine: 8, includeStack: ['original'] }],
  };
  const pending = _source({ diagnostics, requiredLimits: limits, requiredFeatures: features, sourceMap });
  diagnostics[0]!.message = 'after';
  limits.maxBindGroups = 99;
  features.push('ungranted');
  sourceMap.sourceMap[0]!.sourceLine = 99;
  const source = await pending;
  const backend = new Backend();
  backend.info = { messages: [{ type: 'warning', message: 'native', lineNum: 1 }] };
  const compiler = new ShaderCompiler({ backend });
  const handle = await compiler.acquireModule({ source });
  assert.equal(handle.compilationReport!.diagnostics[0]!.message, 'before');
  assert.equal(handle.compilationReport!.diagnostics[1]!.sourceLine, 8);
  assert.equal(Object.isFrozen(source.requiredLimits), true);
  compiler.destroy();
});

/** Entry declarations select an identity set; input order is not an excuse to compile an equivalent module twice. */
test('deduplicates reordered entry-point selections', async () => {
  const backend = new Backend();
  const compiler = new ShaderCompiler({ backend });
  const source = await _source({ entryPoints: ['a', 'b'] });
  const [a, b] = await Promise.all([
    compiler.acquireModule({ source, entryPointSet: ['a', 'b'] }),
    compiler.acquireModule({ source, entryPointSet: ['b', 'a'] }),
  ]);
  assert.equal(a, b);
  assert.equal(backend.creates, 1);
  compiler.release(a);
  compiler.release(b);
  compiler.destroy();
});

/** Native validation can fail even with empty compilation-info messages; that result cannot be cached as ready. */
test('rejects scoped native validation errors and balances synchronous creation failure', async () => {
  const backend = new Backend();
  backend.device.popErrorScope = async () => {
    backend.scopePops++;
    return { message: 'native validation' } as GPUError;
  };
  const compiler = new ShaderCompiler({ backend });
  await assert.rejects(
    compiler.acquireModule({ source: await _source() }),
    (error: unknown) => (error as { code: string }).code === 'webgpu-shader-module-validation-error'
  );
  assert.equal(compiler.getStatistics().compileSuccess, 0);
  assert.equal(backend.scopePops, 1);
  compiler.destroy();
  const failed = new Backend();
  failed.createShaderModule = () => {
    throw new Error('create threw');
  };
  const failedCompiler = new ShaderCompiler({ backend: failed });
  await assert.rejects(failedCompiler.acquireModule({ source: await _source() }), /create threw/);
  assert.equal(failed.scopePops, 1);
  failedCompiler.destroy();
});

/** Concurrent native preparations must pop their own error scopes before either compilation-info await. */
test('pops native scopes synchronously while pending compiles overlap', async () => {
  const backend = new Backend();
  const events: string[] = [];
  const pending = _deferred<unknown>();
  backend.device.pushErrorScope = () => {
    events.push('push');
  };
  backend.device.popErrorScope = async () => {
    events.push('pop');
    return null;
  };
  backend.nativeInfo = () => {
    events.push('info');
    return pending.promise;
  };
  const compiler = new ShaderCompiler({ backend });
  const sources = await Promise.all([_source({ revision: 1 }), _source({ revision: 2 })]);
  const a = compiler.acquireModule({ source: sources[0] });
  const b = compiler.acquireModule({ source: sources[1] });
  // One event-loop turn lets actual Web Crypto/native preparations begin without waiting for GPU info.
  await new Promise<void>((done) => {
    setImmediate(done);
  });
  pending.resolve({ messages: [] });
  await Promise.all([a, b]);
  assert.deepEqual(events, ['push', 'info', 'pop', 'push', 'info', 'pop']);
  compiler.destroy();
});

/** A readiness observer may advance the Backend just before the outer compiler acquisition resumes. */
test('retires a ready module when the Backend changes before the compiler continuation', async () => {
  const backend = new Backend();
  const compiler = new ShaderCompiler({ backend });
  const native = _deferred<unknown>();
  const started = _deferred<void>();
  backend.nativeInfo = () => {
    started.resolve();
    return native.promise;
  };
  const acquire = backend.shaderModules.acquireModule;
  backend.shaderModules.acquireModule = async function (options) {
    const operation = acquire.call(this, options);
    const handle = this.getHandle(options.moduleKey)!;
    void handle.ready.then(() => {
      backend.deviceGeneration++;
    });
    return await operation;
  };
  const pending = compiler.acquireModule({ source: await _source() });
  await started.promise;
  native.resolve({ messages: [] });
  await assert.rejects(pending, /destroyed or stale/);
  assert.equal(compiler.isDestroyed(), true);
  assert.equal(compiler.cache.size, 0);
});
