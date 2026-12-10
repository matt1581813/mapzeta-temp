import assert from 'node:assert/strict';
import test from 'node:test';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { TextureMipmapGenerator } from '../../../src/render/gpu/textures/TextureMipmapGenerator.js';
import { DrawBindingCompiler } from '../../../src/render/gpu/shaders/DrawBindingCompiler.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';
import { scenePassDefinitions } from '../../../src/render/pipeline/scenePassDefinitions.js';
import { SceneColorTarget } from '../../../src/render/gpu/SceneColorTarget.js';
import { SurfacePassBindings } from '../../../src/render/pipeline/SurfacePassBindings.js';
import type { IndexedBundlePass } from '../../../src/render/gpu/IndexedRenderBundleCache.js';
import type {
  GpuBufferManager,
  GpuBufferManagerStatistics,
  ManagedBufferBacking,
} from '../../../src/render/gpu/buffers/GpuBufferManager.js';
import type {
  GpuBufferAllocation,
  GpuBufferPool,
  GpuBufferPoolProfile,
  GpuBufferPoolStatistics,
} from '../../../src/render/gpu/buffers/GpuBufferPool.js';

/**
 * @private Hold only a native Promise completion;product scheduling and resource algorithms remain untouched.
 */
function _deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Native buffer port provides mapped memory and destruction counters,not resource ownership or retirement decisions. */
class NativeBuffer {
  readonly bytes: ArrayBuffer;
  destroys = 0;
  unmaps = 0;
  /**
   * @param descriptor Exact native allocation descriptor received from the product.
   */
  constructor(readonly descriptor: GPUBufferDescriptor) {
    this.bytes = new ArrayBuffer(descriptor.size);
  }
  /** Native allocation capacity. */
  get size(): number {
    return this.bytes.byteLength;
  }
  /** Expose native mapped memory for the actual caller's write. */
  getMappedRange(): ArrayBuffer {
    return this.bytes;
  }
  /** Record native mapping settlement. */
  unmap(): void {
    this.unmaps++;
  }
  /** Record actual destruction requested by Backend. */
  destroy(): void {
    this.destroys++;
  }
}

/**
 * @private Install native GPU/context factories only;the real Backend builds every frame graph/cache/transaction.
 * @returns Native call observations,configurable native faults,actual Backend factory and global restoration.
 * Modification:Codex,2026-11-15;provide actual device buffer limits and standard usage bits for managed-backing integration.
 * @throws Actual initialization errors only when create is called.
 */
function _nativeHost() {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const previousTextureUsage = Object.getOwnPropertyDescriptor(globalThis, 'GPUTextureUsage');
  const previousBufferUsage = Object.getOwnPropertyDescriptor(globalThis, 'GPUBufferUsage');
  const events: string[] = [];
  const buffers: NativeBuffer[] = [];
  const textures: { texture: GPUTexture; destroys: number; descriptor: GPUTextureDescriptor }[] = [];
  const state = {
    configureError: undefined as Error | undefined,
    viewError: undefined as Error | undefined,
    submitError: undefined as Error | undefined,
    finishError: undefined as Error | undefined,
    deviceDestroys: 0,
    configures: 0,
    unconfigures: 0,
    encoders: 0,
    passes: 0,
    finishes: 0,
    submits: 0,
    draws: 0,
    syncPipelines: 0,
    scopeDepth: 0,
    renderDescriptor: undefined as GPURenderPipelineDescriptor | undefined,
    computeDescriptor: undefined as GPUComputePipelineDescriptor | undefined,
    groupDescriptor: undefined as GPUBindGroupDescriptor | undefined,
    groupLayoutDescriptor: undefined as GPUBindGroupLayoutDescriptor | undefined,
    pipelineLayoutDescriptor: undefined as GPUPipelineLayoutDescriptor | undefined,
  };
  const adapterRequests: (GPURequestAdapterOptions | undefined)[] = [];
  const pendingScopes: Promise<GPUError | null>[] = [];
  const passDescriptors: GPURenderPassDescriptor[] = [];
  const recording: unknown[][] = [];
  const bundleDescriptors: GPURenderBundleEncoderDescriptor[] = [];
  const bundleCalls: unknown[][][] = [];
  const render = _deferred<GPURenderPipeline>();
  const compute = _deferred<GPUComputePipeline>();
  const presentation = {
    /** Borrowed canvas view creation;expiry remains the real Backend's decision. */ createView() {
      return {} as GPUTextureView;
    },
    /** Native canvas texture destruction observation. */ destroy() {
      events.push('presentation.destroy');
    },
  } as unknown as GPUTexture;
  const device = {
    limits: {
      maxTextureDimension2D: 8192,
      minUniformBufferOffsetAlignment: 256,
      minStorageBufferOffsetAlignment: 256,
      maxBufferSize: 256,
      maxStorageBufferBindingSize: 32,
    },
    /** Native factory preserves descriptor identity and Promise identity. */ createRenderPipelineAsync(
      descriptor: GPURenderPipelineDescriptor
    ) {
      state.renderDescriptor = descriptor;
      return render.promise;
    },
    /** Native compute factory remains asynchronous. */ createComputePipelineAsync(
      descriptor: GPUComputePipelineDescriptor
    ) {
      state.computeDescriptor = descriptor;
      return compute.promise;
    },
    /** A synchronous fallback would be a real test failure. */ createRenderPipeline() {
      state.syncPipelines++;
      throw new Error('Unexpected synchronous fallback.');
    },
    /** Observe real scope entry. */ pushErrorScope() {
      state.scopeDepth++;
      events.push('push');
    },
    /** Pop at invocation;the external native completion may still be held. */ popErrorScope() {
      state.scopeDepth--;
      events.push('pop');
      return pendingScopes.shift() ?? Promise.resolve(null);
    },
    /** Native group creation only. */ createBindGroup(descriptor: GPUBindGroupDescriptor) {
      state.groupDescriptor = descriptor;
      events.push('group');
      return {} as GPUBindGroup;
    },
    /** Native layout creation only. */ createBindGroupLayout(descriptor: GPUBindGroupLayoutDescriptor) {
      state.groupLayoutDescriptor = descriptor;
      events.push('groupLayout');
      return {} as GPUBindGroupLayout;
    },
    /** Native ordered pipeline layout creation only. */ createPipelineLayout(
      descriptor: GPUPipelineLayoutDescriptor
    ) {
      state.pipelineLayoutDescriptor = descriptor;
      events.push('pipelineLayout');
      return {} as GPUPipelineLayout;
    },
    /** Native buffer memory only;Backend registers and retires it. */ createBuffer(
      descriptor: GPUBufferDescriptor
    ) {
      const buffer = new NativeBuffer(descriptor);
      buffers.push(buffer);
      return buffer as unknown as GPUBuffer;
    },
    /** Native bundle recording only;production code decides all cache keys,hits and invalidation. */ createRenderBundleEncoder(
      descriptor: GPURenderBundleEncoderDescriptor
    ) {
      const calls: unknown[][] = [];
      bundleDescriptors.push(descriptor);
      return {
        /** Capture native pipeline identity. */ setPipeline(pipeline: GPURenderPipeline) {
          calls.push(['pipeline', pipeline]);
        },
        /** Native recording captures dynamic offset values immediately. */ setBindGroup(
          index: number,
          group: GPUBindGroup,
          offsets: readonly number[]
        ) {
          calls.push(['group', index, group, Array.from(offsets)]);
        },
        /** Capture the actual native vertex stream. */ setVertexBuffer(slot: number, buffer: GPUBuffer) {
          calls.push(['vertex', slot, buffer]);
        },
        /** Preserve native index format. */ setIndexBuffer(buffer: GPUBuffer, format: GPUIndexFormat) {
          calls.push(['index', buffer, format]);
        },
        /** Retain the native draw arguments without executing a product algorithm. */ drawIndexed(
          count: number,
          instances?: number,
          firstIndex?: number
        ) {
          calls.push(
            firstIndex === undefined ? ['drawIndexed', count] : ['drawIndexed', count, instances, firstIndex]
          );
        },
        /** A finished native bundle contains only this immutable command recording. */ finish() {
          bundleCalls.push(calls);
          return { calls } as unknown as GPURenderBundle;
        },
        drawIndexedIndirect(buffer: GPUBuffer, offset: number) {
          calls.push(['drawIndexedIndirect', buffer, offset]);
        },
      };
    },
    /** Native texture/view fault seam;Backend owns every registration and cleanup. */ createTexture(
      descriptor: GPUTextureDescriptor
    ) {
      const extent = descriptor.size as readonly number[];
      const record = { descriptor, destroys: 0, texture: undefined as unknown as GPUTexture };
      record.texture = {
        format: descriptor.format,
        width: extent[0],
        height: extent[1],
        /** Inject only an actual native view-creation failure. */ createView() {
          if (state.viewError !== undefined) {
            throw state.viewError;
          }
          return {} as GPUTextureView;
        },
        /** Count physical retirement. */ destroy() {
          record.destroys++;
        },
      } as GPUTexture;
      textures.push(record);
      return record.texture;
    },
    /** Native one-shot encoder/pass/command buffer ports only. Modification:Codex,2026-11-01;execute recorded native bundle calls without implementing cache decisions in the double. */ createCommandEncoder() {
      state.encoders++;
      events.push('encoder');
      return {
        /** Record native pass entry and actual draw calls. */ beginRenderPass(
          descriptor: GPURenderPassDescriptor
        ) {
          state.passes++;
          passDescriptors.push(descriptor);
          return {
            /** Observe selected pipeline identity. */ setPipeline(pipeline: GPURenderPipeline) {
              recording.push(['pipeline', pipeline]);
            },
            /** Observe prepared group and dynamic address. */ setBindGroup(
              index: number,
              group: GPUBindGroup,
              offsets: Uint32Array
            ) {
              recording.push(['group', index, group, offsets]);
            },
            /** Observe native stream slot and resource identity. */ setVertexBuffer(
              slot: number,
              buffer: GPUBuffer
            ) {
              recording.push(['vertex', slot, buffer]);
            },
            /** Observe native index format without normalizing it. */ setIndexBuffer(
              buffer: GPUBuffer,
              format: GPUIndexFormat
            ) {
              recording.push(['index', buffer, format]);
            },
            /** Count a real Backend-requested draw. */ drawIndexed(count: number) {
              state.draws++;
              recording.push(['drawIndexed', count]);
            },
            /** Native replay executes the already recorded stream;it performs no product cache lookup. */ executeBundles(
              bundles: Iterable<GPURenderBundle>
            ) {
              for (const bundle of bundles) {
                for (const call of (bundle as unknown as { calls: unknown[][] }).calls) {
                  recording.push(call);
                  if (call[0] === 'drawIndexed') {
                    state.draws++;
                  }
                }
              }
            },
            /** Observe one native pass closure. */ end() {
              recording.push(['end']);
            },
          };
        },
        /** Native finish may reject before submission. */ finish() {
          state.finishes++;
          if (state.finishError !== undefined) {
            throw state.finishError;
          }
          return {};
        },
      } as unknown as GPUCommandEncoder;
    },
    queue: {
      /** Native queue acceptance only;no product submission algorithm is copied here. */ submit() {
        events.push('submit');
        if (state.submitError !== undefined) {
          throw state.submitError;
        }
        state.submits++;
      },
    },
    /** Native device teardown observation. */ destroy() {
      state.deviceDestroys++;
      events.push('device.destroy');
    },
  };
  const context = {
    /** Native configure fault seam. */ configure() {
      state.configures++;
      if (state.configureError !== undefined) {
        throw state.configureError;
      }
    },
    /** Native context teardown observation. */ unconfigure() {
      state.unconfigures++;
    },
    /** The actual canvas provider owns current texture identity. */ getCurrentTexture() {
      return presentation;
    },
  };
  const canvas = {
    width: 8,
    height: 8,
    /** Native context acquisition only. */ getContext() {
      return context;
    },
  } as unknown as OffscreenCanvas;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      gpu: {
        /** Native adapter negotiation records actual initialization preference. */ async requestAdapter(
          options?: GPURequestAdapterOptions
        ) {
          adapterRequests.push(options);
          return {
            info: { vendor: 'native-boundary-only' },
            /** Native device negotiation. */ async requestDevice() {
              return device;
            },
          };
        },
        /** Native presentation format. */ getPreferredCanvasFormat() {
          return 'rgba8unorm';
        },
      },
    },
  });
  // Node has no browser GPU constants;provide the standard immutable native bits at this external API boundary only.
  Object.defineProperty(globalThis, 'GPUTextureUsage', {
    configurable: true,
    value: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
  });
  Object.defineProperty(globalThis, 'GPUBufferUsage', {
    configurable: true,
    value: {
      MAP_READ: 1,
      MAP_WRITE: 2,
      COPY_SRC: 4,
      COPY_DST: 8,
      INDEX: 16,
      VERTEX: 32,
      UNIFORM: 64,
      STORAGE: 128,
      INDIRECT: 256,
      QUERY_RESOLVE: 512,
    },
  });
  return {
    state,
    device,
    context,
    canvas,
    events,
    buffers,
    textures,
    passDescriptors,
    recording,
    bundleDescriptors,
    bundleCalls,
    pendingScopes,
    render,
    compute,
    adapterRequests,
    /** Create the actual production Backend through its normal entry. */ create() {
      return WebGPUBackend.create(
        canvas,
        { width: 8, height: 8, clearColor: [0, 0, 0, 1] },
        { r: 0, g: 0, b: 0, a: 1 }
      );
    },
    /** Restore only this test's native environment override. */ restore() {
      if (previous === undefined) {
        Reflect.deleteProperty(globalThis, 'navigator');
      } else {
        Object.defineProperty(globalThis, 'navigator', previous);
      }
      if (previousTextureUsage === undefined) {
        Reflect.deleteProperty(globalThis, 'GPUTextureUsage');
      } else {
        Object.defineProperty(globalThis, 'GPUTextureUsage', previousTextureUsage);
      }
      if (previousBufferUsage === undefined) {
        Reflect.deleteProperty(globalThis, 'GPUBufferUsage');
      } else {
        Object.defineProperty(globalThis, 'GPUBufferUsage', previousBufferUsage);
      }
    },
  };
}

/**
 * @private Reuse the native-boundary fixture while keeping real Backend initialization and cleanup.
 * @returns Actual Backend plus native observations and idempotent product cleanup.
 * @throws Actual initialization failure after restoring the native host override.
 */
async function _fixture() {
  const host = _nativeHost();
  try {
    const backend = await host.create();
    // Initialization now probes one discarded native attachment. Assert cleanup before measuring the original operation-only contracts.
    assert.equal(host.textures.length, 1);
    assert.equal(host.textures[0]!.destroys, 1);
    assert.equal(host.state.submits, 0);
    host.textures.length = 0;
    host.events.length = 0;
    host.passDescriptors.length = 0;
    host.recording.length = 0;
    host.state.encoders = 0;
    host.state.passes = 0;
    return {
      ...host,
      backend,
      /** Dispose the real GPU owner before restoring external globals. */ close() {
        backend.destroy();
        host.restore();
      },
    };
  } catch (error) {
    host.restore();
    throw error;
  }
}

type WarmupBackend = WebGPUBackend & {
  readonly externalImageCopyWarmup: {
    readonly status: string;
    readonly formats: readonly GPUTextureFormat[];
    readonly message?: string;
  };
};

/**
 * @private Install only native bitmap/queue ports;the actual Backend owns all prewarm decisions and lifetimes.
 * @param options Native bitmap/copy/done failures or a held completion;no product implementation is supplied by this fixture.
 * @returns Existing real Backend factory,copy/bitmap observations and restoration of both native API surfaces.
 * @throws Native initialization failure from create;ports inject only the explicitly selected external fault.
 */
function _warmupHost(
  options: {
    copyError?: Error;
    bitmapError?: Error;
    bitmap?: Promise<void>;
    doneError?: Error;
    done?: Promise<void>;
  } = {}
) {
  const host = _nativeHost();
  const restoreGpu = host.restore;
  const previousData = Object.getOwnPropertyDescriptor(globalThis, 'ImageData');
  const previousBitmap = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  const counts = { bitmapCreates: 0, bitmapCloses: 0, copies: 0, done: 0 };
  const events: string[] = [];
  const copies: {
    source: Parameters<GPUQueue['copyExternalImageToTexture']>[0];
    destination: Parameters<GPUQueue['copyExternalImageToTexture']>[1];
    size: GPUExtent3D;
    sourceWidth: number;
  }[] = [];
  const doneEntered = _deferred<void>();
  const bitmapEntered = _deferred<void>();
  const loss = _deferred<GPUDeviceLostInfo>();
  Object.assign(host.device, { lost: loss.promise });
  const bitmap = {
    width: 1,
    height: 1,
    /** Record a real native close request and invalidate the external handle. */ close() {
      counts.bitmapCloses++;
      this.width = 0;
      this.height = 0;
    },
  };
  Object.defineProperty(globalThis, 'ImageData', {
    configurable: true,
    value: class {
      /** Admit only the actual constructor arguments used by the production helper. */
      constructor(
        readonly data: Uint8ClampedArray,
        readonly width: number,
        readonly height: number
      ) {}
    },
  });
  Object.defineProperty(globalThis, 'createImageBitmap', {
    configurable: true,
    /** Native async bitmap construction only. */ value: async (data: ImageData) => {
      counts.bitmapCreates++;
      bitmapEntered.resolve();
      assert.equal(data.width, 1);
      assert.equal(data.height, 1);
      assert.equal(data.data.length, 4);
      if (options.bitmap !== undefined) {
        await options.bitmap;
      }
      if (options.bitmapError !== undefined) {
        throw options.bitmapError;
      }
      return bitmap;
    },
  });
  Object.assign(host.device.queue, {
    /** Observe the native call immediately;do not implement any product resource/capture algorithm. */
    copyExternalImageToTexture(
      source: Parameters<GPUQueue['copyExternalImageToTexture']>[0],
      destination: Parameters<GPUQueue['copyExternalImageToTexture']>[1],
      size: GPUExtent3D
    ) {
      events.push('copy');
      counts.copies++;
      copies.push({ source, destination, size, sourceWidth: (source.source as ImageBitmap).width });
      if (options.copyError !== undefined) {
        throw options.copyError;
      }
    },
    /** This external queue completion may be held independently of all actual product scope handling. */
    onSubmittedWorkDone() {
      events.push('done');
      counts.done++;
      doneEntered.resolve();
      if (options.doneError !== undefined) {
        return Promise.reject(options.doneError);
      }
      return options.done ?? Promise.resolve();
    },
  });
  return {
    ...host,
    counts,
    warmupEvents: events,
    copies,
    bitmap,
    doneEntered,
    bitmapEntered,
    loss,
    /** Restore the caller's environment even when the real production factory rejects. */
    restore() {
      restoreGpu();
      if (previousData === undefined) {
        Reflect.deleteProperty(globalThis, 'ImageData');
      } else {
        Object.defineProperty(globalThis, 'ImageData', previousData);
      }
      if (previousBitmap === undefined) {
        Reflect.deleteProperty(globalThis, 'createImageBitmap');
      } else {
        Object.defineProperty(globalThis, 'createImageBitmap', previousBitmap);
      }
    },
  };
}

/** Original57:the native browser-copy warmup belongs to initialization,not to any rendered Scene frame. */
test('Backend warms one rgba8 external-image copy before its first frame and retires the temporary parents', async () => {
  const f = _warmupHost();
  let backend: WarmupBackend | undefined;
  try {
    backend = (await f.create()) as WarmupBackend;
    assert.deepEqual(f.adapterRequests, [{ powerPreference: 'high-performance' }]);
    assert.equal(f.counts.copies, 1);
    assert.deepEqual(f.warmupEvents, ['copy', 'done']);
    assert.deepEqual(f.counts, { bitmapCreates: 1, bitmapCloses: 1, copies: 1, done: 1 });
    const copy = f.copies[0]!;
    const target = f.textures.find((record) => record.texture === copy.destination.texture)!;
    assert.equal(copy.source.flipY, false);
    assert.equal(copy.sourceWidth, 1);
    assert.equal((copy.source.source as ImageBitmap).width, 0);
    assert.equal(copy.destination.premultipliedAlpha, false);
    assert.deepEqual(copy.size, { width: 1, height: 1 });
    assert.equal(target.descriptor.format, 'rgba8unorm');
    assert.deepEqual(target.descriptor.size, { width: 1, height: 1 });
    assert.equal(target.destroys, 1);
    assert.equal(backend.externalImageCopyWarmup.status, 'complete');
    assert.deepEqual(backend.externalImageCopyWarmup.formats, ['rgba8unorm']);
    assert.equal(Object.isFrozen(backend.externalImageCopyWarmup), true);
    assert.equal(Object.isFrozen(backend.externalImageCopyWarmup.formats), true);
    assert.equal(f.state.submits, 0);
    assert.equal(backend.frameSubmissionSerial, 0);
    assert.equal(backend.textureCount, 0);
    backend.draw();
    backend.draw();
    assert.equal(f.counts.copies, 1);
    assert.equal(f.counts.done, 1);
    assert.equal(backend.frameSubmissionSerial, 2);
    assert.equal(f.adapterRequests.length, 1);
  } finally {
    backend?.destroy();
    f.restore();
  }
});

/** Original58:optional warmup failure is recorded;the real upload path remains responsible for its own later errors. */
test('Backend records external-copy warmup failure while keeping initialization and temporary cleanup correct', async () => {
  const f = _warmupHost({ copyError: new Error('copy unavailable') });
  let backend: WarmupBackend | undefined;
  try {
    backend = (await f.create()) as WarmupBackend;
    assert.equal(backend.externalImageCopyWarmup.status, 'failed');
    assert.equal(backend.externalImageCopyWarmup.message, 'copy unavailable');
    assert.deepEqual(f.warmupEvents, ['copy']);
    assert.equal(f.counts.bitmapCloses, 1);
    const texture = f.textures.find(
      (record) => record.descriptor.label === 'MapZeta external image copy warmup'
    )!;
    assert.equal(texture.destroys, 1);
    assert.equal(f.state.scopeDepth, 0);
    backend.draw();
    assert.equal(backend.frameSubmissionSerial, 1);
  } finally {
    backend?.destroy();
    f.restore();
  }
});

/** Original59:an unavailable optional initialization optimization must not invent a copy implementation. */
test('Backend records unsupported image warmup without allocating a bitmap or querying queue completion', async () => {
  const f = _warmupHost();
  Reflect.deleteProperty(f.device.queue, 'copyExternalImageToTexture');
  let backend: WarmupBackend | undefined;
  try {
    backend = (await f.create()) as WarmupBackend;
    assert.equal(backend.externalImageCopyWarmup.status, 'unsupported');
    assert.deepEqual(f.counts, { bitmapCreates: 0, bitmapCloses: 0, copies: 0, done: 0 });
    backend.draw();
    assert.equal(backend.frameSubmissionSerial, 1);
  } finally {
    backend?.destroy();
    f.restore();
  }
});

/** Original60:async native validation is part of the warmup result,not an uncaptured Scene fault. */
test('Backend balances the image warmup validation scope and records the native failure', async () => {
  const f = _warmupHost();
  f.pendingScopes.push(Promise.resolve({ message: 'bad copy' } as GPUError));
  let backend: WarmupBackend | undefined;
  try {
    backend = (await f.create()) as WarmupBackend;
    assert.equal(backend.externalImageCopyWarmup.status, 'failed');
    assert.equal(backend.externalImageCopyWarmup.message, 'bad copy');
    assert.equal(f.state.scopeDepth, 0);
    assert.equal(f.counts.bitmapCloses, 1);
    assert.equal(f.counts.done, 1);
  } finally {
    backend?.destroy();
    f.restore();
  }
});

/** Original61:the native pop Promise may reject,including on device loss;the optional optimization must settle its owned resources. */
test('Backend records rejected image warmup scope completion without rejecting ordinary initialization', async () => {
  const f = _warmupHost();
  const rejected = Promise.reject(new Error('pop on lost device'));
  void rejected.catch(() => {});
  f.pendingScopes.push(rejected);
  let backend: WarmupBackend | undefined;
  try {
    backend = (await f.create()) as WarmupBackend;
    assert.equal(backend.externalImageCopyWarmup.status, 'failed');
    assert.equal(backend.externalImageCopyWarmup.message, 'pop on lost device');
    assert.equal(f.state.scopeDepth, 0);
    assert.equal(f.counts.bitmapCloses, 1);
    assert.equal(f.counts.done, 1);
  } finally {
    backend?.destroy();
    f.restore();
  }
});

/** A partial native startup has no bitmap to close;the optional failure must not masquerade as a completed copy. */
test('Backend records native bitmap warmup failure before allocating its temporary texture', async () => {
  const f = _warmupHost({ bitmapError: new Error('bitmap unavailable') });
  let backend: WarmupBackend | undefined;
  try {
    backend = (await f.create()) as WarmupBackend;
    assert.equal(backend.externalImageCopyWarmup.status, 'failed');
    assert.equal(backend.externalImageCopyWarmup.message, 'bitmap unavailable');
    assert.deepEqual(f.counts, { bitmapCreates: 1, bitmapCloses: 0, copies: 0, done: 0 });
    assert.equal(
      f.textures.filter((record) => record.descriptor.label === 'MapZeta external image copy warmup').length,
      0
    );
  } finally {
    backend?.destroy();
    f.restore();
  }
});

/** Queue completion rejection is separate from synchronous copy and native validation failure. */
test('Backend retires warmup texture and bitmap after native queue completion rejects', async () => {
  const f = _warmupHost({ doneError: new Error('queue lost') });
  let backend: WarmupBackend | undefined;
  try {
    backend = (await f.create()) as WarmupBackend;
    assert.equal(backend.externalImageCopyWarmup.status, 'failed');
    assert.equal(backend.externalImageCopyWarmup.message, 'queue lost');
    assert.equal(f.counts.bitmapCloses, 1);
    assert.equal(f.counts.done, 1);
    assert.equal(
      f.textures.find((record) => record.descriptor.label === 'MapZeta external image copy warmup')!.destroys,
      1
    );
    assert.equal(f.state.scopeDepth, 0);
  } finally {
    backend?.destroy();
    f.restore();
  }
});

/** Scope ownership must end before the initialization-only queue wait;ordinary frames never repeat that wait. */
test('Backend pops image validation before awaiting one initialization completion', async () => {
  const done = _deferred<void>();
  const f = _warmupHost({ done: done.promise });
  const started = f.create();
  let backend: WebGPUBackend | undefined;
  try {
    const entered = await Promise.race([f.doneEntered.promise.then(() => true), started.then(() => false)]);
    assert.equal(entered, true);
    assert.equal(f.state.scopeDepth, 0);
    assert.equal(f.counts.done, 1);
    assert.equal(f.state.submits, 0);
    done.resolve();
    backend = await started;
    backend.draw();
    backend.draw();
    assert.equal(f.counts.done, 1);
  } finally {
    done.resolve();
    backend ??= await started;
    backend.destroy();
    f.restore();
  }
});

/** Original63 adaptation:the factory never publishes a backend whose device was actually lost during its new async initialization work. */
test('Backend rejects startup and releases context/device when loss occurs during warmup completion', async () => {
  const done = _deferred<void>();
  const f = _warmupHost({ done: done.promise });
  let backend: WebGPUBackend | undefined;
  const started = f.create().then((value) => {
    backend = value;
    return value;
  });
  try {
    await f.doneEntered.promise;
    f.loss.resolve({ reason: 'unknown', message: 'adapter reset' } as GPUDeviceLostInfo);
    await Promise.resolve();
    done.resolve();
    await assert.rejects(started, /WebGPU device lost during image-copy warmup: adapter reset/);
    assert.equal(f.counts.bitmapCloses, 1);
    assert.equal(
      f.textures.find((record) => record.descriptor.label === 'MapZeta external image copy warmup')!.destroys,
      1
    );
    assert.equal(f.state.scopeDepth, 0);
    assert.equal(f.state.deviceDestroys, 1);
    assert.equal(f.state.unconfigures, 1);
    assert.equal(f.state.submits, 0);
  } finally {
    done.resolve();
    await started.catch(() => {});
    backend?.destroy();
    f.restore();
  }
});

/** The bitmap await can invalidate device ownership before any GPU object or native scope is created. */
test('Backend does not allocate copy resources after device loss during bitmap creation', async () => {
  const bitmap = _deferred<void>();
  const f = _warmupHost({ bitmap: bitmap.promise });
  let backend: WebGPUBackend | undefined;
  const started = f.create().then((value) => {
    backend = value;
    return value;
  });
  try {
    await f.bitmapEntered.promise;
    f.loss.resolve({ reason: 'unknown', message: 'lost during bitmap' } as GPUDeviceLostInfo);
    await Promise.resolve();
    bitmap.resolve();
    await assert.rejects(started, /WebGPU device lost during image-copy warmup: lost during bitmap/);
    assert.deepEqual(f.counts, { bitmapCreates: 1, bitmapCloses: 1, copies: 0, done: 0 });
    assert.equal(f.textures.length, 0);
    assert.equal(f.state.scopeDepth, 0);
    assert.equal(f.state.deviceDestroys, 1);
    assert.equal(f.state.unconfigures, 1);
  } finally {
    bitmap.resolve();
    await started.catch(() => {});
    backend?.destroy();
    f.restore();
  }
});

/** Prepare a real compiler/registry-owned indexed command for cache contracts;only GPU factories are doubled.
 * @private
 * @param f Actual production Backend and native-boundary observations.
 * @returns Prepared draw plus explicit consumer/parent release operation.
 * @throws Real layout,binding or buffer ownership failure.
 */
async function _bundleDraw(f: Awaited<ReturnType<typeof _fixture>>) {
  const empty = await f.backend.bindGroupLayouts.getOrCreate({ entries: [] });
  const compiler = await DrawBindingCompiler.create(f.backend, {
    groups: Array.from({ length: 4 }, () => ({ layout: empty, bindings: [] })),
  });
  const bindings = await compiler.prepare({});
  const positions = f.backend.createBufferResource({ size: 36, usage: 32 });
  const indices = f.backend.createBufferResource({ size: 24, usage: 16 });
  const draw: IndexedDraw = {
    pipeline: { label: 'bundle triangle' } as GPURenderPipeline,
    positions,
    indices,
    indexFormat: 'uint16',
    indexCount: 3,
    bindings,
  };
  return {
    draw,
    /** Retire real consumer and parents in their ownership order. */ release() {
      compiler.release(bindings);
      compiler.destroy();
      f.backend.releaseBufferResource(positions);
      f.backend.releaseBufferResource(indices);
    },
  };
}

test('surface uniforms prepare once for adjacent identical bindings and restart after an aborted frame', async () => {
  const f = await _fixture();
  const a = await _bundleDraw(f);
  const b = await _bundleDraw(f);
  let aWrites = 0;
  let bWrites = 0;
  let fail = false;
  const aDraw: IndexedDraw = {
    ...a.draw,
    bindings: {
      records: a.draw.bindings.records,
      bindGroups: a.draw.bindings.bindGroups,
      writeUniforms() {
        aWrites++;
        a.draw.bindings.writeUniforms();
      },
      setBindGroups(pass, draw) {
        a.draw.bindings.setBindGroups(pass, draw);
      },
    },
  };
  const bDraw: IndexedDraw = {
    ...b.draw,
    bindings: {
      records: b.draw.bindings.records,
      bindGroups: b.draw.bindings.bindGroups,
      writeUniforms() {
        bWrites++;
        if (fail) {
          throw new Error('injected uniform failure');
        }
        b.draw.bindings.writeUniforms();
      },
      setBindGroups(pass, draw) {
        b.draw.bindings.setBindGroups(pass, draw);
      },
    },
  };
  try {
    const draws = [aDraw, aDraw, bDraw, bDraw, aDraw];
    f.backend.draw(draws);
    assert.deepEqual([aWrites, bWrites], [2, 1]);
    const serial = f.backend.frameSubmissionSerial;
    fail = true;
    assert.throws(() => f.backend.draw(draws), /injected uniform failure/);
    assert.equal(f.backend.frameSubmissionSerial, serial);
    fail = false;
    f.backend.draw(draws);
    assert.deepEqual([aWrites, bWrites], [5, 3]);
    assert.equal(f.backend.frameSubmissionSerial, serial + 1);
    a.release();
    b.release();
    assert.equal(f.backend.renderBundles.getStats().size, 0);
  } finally {
    f.close();
  }
});

test('certified range versions skip stable command reads but invalidate on version and resource retirement', async () => {
  const f = await _fixture();
  const prepared = await _bundleDraw(f);
  const revision = { value: 0 };
  let reads = 0;
  let indexCount = 3;
  const draw: IndexedDraw = {
    ...prepared.draw,
    bundleRevision: revision,
    get indexCount() {
      reads++;
      return indexCount;
    },
  };
  const range = [draw, { ...prepared.draw }];
  draw.bundleRange = range;
  try {
    f.backend.draw(range);
    const firstReads = reads;
    f.backend.draw(range);
    assert.equal(reads, firstReads, 'unchanged certified range never rereads per-command fields');
    assert.equal(f.backend.renderBundles.getStats().recordCount, 1);
    indexCount = 6;
    revision.value++;
    f.backend.draw(range);
    assert.ok(reads > firstReads);
    assert.equal(f.backend.renderBundles.getStats().recordCount, 2);
    prepared.release();
    assert.equal(f.backend.renderBundles.getStats().size, 0);
    assert.equal(f.backend.renderBundles.getStats().resourceIndexSize, 0);
  } finally {
    f.close();
  }
});

/** Original22:each native pass owns its complete ordered formats and depth contract,including removal of a previous depth attachment. */
test('Indexed cache isolates five-target read-only state from the next single target and reordered MRT pass', async () => {
  const f = await _fixture();
  const prepared = await _bundleDraw(f);
  try {
    const formats: GPUTextureFormat[] = [
      'rgba8unorm-srgb',
      'rg16float',
      'rgba8unorm',
      'rgba16float',
      'rg16float',
    ];
    const five: IndexedBundlePass = {
      colorFormats: formats,
      depthStencilFormat: 'depth32float',
      sampleCount: 1,
      depthReadOnly: true,
      stencilReadOnly: false,
    };
    const single: IndexedBundlePass = {
      colorFormats: ['rgba8unorm'],
      depthStencilFormat: undefined,
      sampleCount: 1,
      depthReadOnly: false,
      stencilReadOnly: false,
    };
    const reordered: IndexedBundlePass = {
      ...single,
      colorFormats: [formats[0]!, formats[2]!, formats[1]!, formats[3]!, formats[4]!],
    };
    for (const configuration of [five, single, reordered]) {
      _cachedPass(f, prepared.draw, configuration);
      _cachedPass(f, prepared.draw, configuration);
    }
    assert.equal(f.bundleDescriptors.length, 3);
    assert.deepEqual(
      f.bundleDescriptors.map((descriptor) => Array.from(descriptor.colorFormats)),
      [formats, ['rgba8unorm'], reordered.colorFormats]
    );
    assert.deepEqual(
      f.bundleDescriptors.map((descriptor) => descriptor.depthStencilFormat),
      ['depth32float', undefined, undefined]
    );
    assert.deepEqual(
      f.bundleDescriptors.map((descriptor) => descriptor.depthReadOnly),
      [true, false, false]
    );
    assert.equal(Object.hasOwn(f.bundleDescriptors[1]!, 'depthStencilFormat'), false);
    assert.equal(Object.hasOwn(f.bundleDescriptors[2]!, 'depthStencilFormat'), false);
    const stats = f.backend.renderBundles.getStats();
    assert.equal(stats.recordCount, 3);
    assert.equal(stats.hitCount, 3);
    assert.equal(stats.size, 1);
    assert.equal(stats.executedBundles, 6);
    prepared.release();
    assert.equal(f.backend.renderBundles.getStats().size, 0);
    assert.equal(f.backend.renderBundles.getStats().resourceIndexSize, 0);
  } finally {
    f.close();
  }
});

/** Execute a real production cache pass against the native recording port,without copying its matching algorithm.
 * @private
 * @param f Actual Backend/registry/native ports.
 * @param draw Already prepared actual command.
 * @param configuration Full prepared pass state,including ordered MRT formats and independent read-only aspects.
 * @returns No value;native calls and cache statistics remain available on f.
 * @throws Actual cache/native encoding failure.
 */
function _cachedPass(
  f: Awaited<ReturnType<typeof _fixture>>,
  draw: IndexedDraw,
  configuration: IndexedBundlePass
): void {
  const pass = f.backend.device.createCommandEncoder().beginRenderPass({ colorAttachments: [] });
  f.backend.renderBundles.beginPass(configuration);
  try {
    f.backend.renderBundles.add(draw);
    f.backend.renderBundles.execute(pass);
    pass.end();
  } finally {
    f.backend.renderBundles.endPass();
  }
}

/** Original19/20:all six native compatibility fields retain independent meaning,including ordered MRT slots. */
test('Indexed cache replaces one entry for every actual pass compatibility transition', async () => {
  const f = await _fixture();
  const prepared = await _bundleDraw(f);
  try {
    const base: IndexedBundlePass = {
      colorFormats: ['bgra8unorm'],
      depthStencilFormat: undefined,
      sampleCount: 1,
      depthReadOnly: false,
      stencilReadOnly: false,
    };
    _cachedPass(f, prepared.draw, base);
    _cachedPass(f, prepared.draw, base);
    const color = { ...base, colorFormats: ['rgba8unorm' as const] };
    const samples = { ...color, sampleCount: 4 };
    const depth = { ...samples, depthStencilFormat: 'depth24plus-stencil8' as const };
    const readDepth = { ...depth, depthReadOnly: true };
    const readStencil = { ...readDepth, stencilReadOnly: true };
    for (const configuration of [color, samples, depth, readDepth, readStencil]) {
      _cachedPass(f, prepared.draw, configuration);
    }
    _cachedPass(f, prepared.draw, readStencil);
    assert.equal(f.bundleCalls.length, 6);
    assert.deepEqual(f.bundleDescriptors[5], {
      colorFormats: ['rgba8unorm'],
      depthStencilFormat: 'depth24plus-stencil8',
      sampleCount: 4,
      depthReadOnly: true,
      stencilReadOnly: true,
    });
    assert.equal(f.backend.renderBundles.getStats().size, 1);
    assert.equal(f.backend.renderBundles.getStats().hitCount, 2);
    const mrt = {
      ...base,
      colorFormats: ['rgba8unorm', 'rgba16float', 'rg16float', 'rgba8unorm', 'rgba16float'] as const,
    };
    _cachedPass(f, prepared.draw, mrt);
    _cachedPass(f, prepared.draw, mrt);
    _cachedPass(f, prepared.draw, {
      ...mrt,
      colorFormats: ['rgba16float', 'rgba8unorm', 'rg16float', 'rgba8unorm', 'rgba16float'],
    });
    assert.equal(f.bundleCalls.length, 8);
    assert.equal(f.backend.renderBundles.getStats().size, 1);
  } finally {
    prepared.release();
    f.close();
  }
});

/** Original16/23:explicit removal/clear and resource retirement revoke native references before any new hit can bypass them. */
test('Indexed cache deletes one entry,clears ownership and cannot replay released bindings', async () => {
  const f = await _fixture();
  const prepared = await _bundleDraw(f);
  let released = false;
  try {
    f.backend.draw([prepared.draw]);
    f.backend.draw([prepared.draw]);
    const first = f.bundleCalls[0];
    assert.equal(f.backend.renderBundles.delete(prepared.draw), true);
    assert.equal(f.backend.renderBundles.delete(prepared.draw), false);
    assert.equal(f.backend.renderBundles.delete(undefined), false);
    assert.equal(f.backend.renderBundles.delete({}), false);
    assert.equal(f.backend.renderBundles.getStats().resourceIndexSize, 0);
    f.backend.draw([prepared.draw]);
    assert.equal(f.bundleCalls.length, 2);
    assert.notEqual(f.bundleCalls[1], first);
    f.backend.renderBundles.clear();
    assert.equal(f.backend.renderBundles.getStats().size, 0);
    f.backend.draw([prepared.draw]);
    assert.equal(f.bundleCalls.length, 3);
    const serial = f.backend.frameSubmissionSerial;
    prepared.release();
    released = true;
    assert.equal(f.backend.renderBundles.getStats().size, 0);
    assert.equal(f.backend.renderBundles.getStats().resourceIndexSize, 0);
    assert.throws(() => f.backend.draw([prepared.draw]), /released|retired/);
    assert.equal(f.backend.frameSubmissionSerial, serial);
  } finally {
    if (!released) {
      prepared.release();
    }
    f.close();
    assert.equal(f.backend.renderBundles.delete(undefined), false);
  }
});

/** Cached bundle ownership follows the visible working set and actual registry retirement,not elapsed frame history. */
test('Indexed cache drops unselected entries and synchronously invalidates retired geometry', async () => {
  const f = await _fixture();
  const a = await _bundleDraw(f);
  const b = await _bundleDraw(f);
  let aReleased = false;
  let bReleased = false;
  try {
    f.backend.draw([a.draw, b.draw]);
    assert.equal(f.backend.renderBundles.getStats().size, 2);
    f.backend.draw([a.draw]);
    assert.equal(f.backend.renderBundles.getStats().size, 1);
    assert.equal(f.backend.renderBundles.getStats().resourceIndexSize, 2);
    a.release();
    aReleased = true;
    assert.equal(f.backend.renderBundles.getStats().size, 0);
    assert.equal(f.backend.renderBundles.getStats().resourceIndexSize, 0);
    f.backend.draw([b.draw]);
    assert.equal(f.backend.renderBundles.getStats().size, 1);
    b.release();
    bReleased = true;
    assert.equal(f.backend.renderBundles.getStats().size, 0);
    assert.equal(f.backend.resources.resourceCount, 0);
  } finally {
    if (!aReleased) {
      a.release();
    }
    if (!bReleased) {
      b.release();
    }
    f.close();
  }
});

/** Prepared pass/material publication and dynamic offsets can change without changing the retained command identity. */
test('Indexed cache observes actual mutable profile,material,offset and pipeline changes', async () => {
  const f = await _fixture();
  const prepared = await _bundleDraw(f);
  const owned: GPUBuffer[] = [];
  const records: Awaited<ReturnType<typeof f.backend.bindGroups.getOrCreate>>[] = [];
  try {
    const profileLayout = await f.backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: 3,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 },
        },
      ],
    });
    const materialLayout = await f.backend.bindGroupLayouts.getOrCreate({
      entries: [{ binding: 0, visibility: 2, buffer: { type: 'uniform', minBindingSize: 16 } }],
    });
    for (let index = 0; index < 3; index++) {
      owned.push(f.backend.createBufferResource({ size: 512, usage: 64 }));
    }
    const profile = await f.backend.bindGroups.getOrCreate({
      layout: profileLayout,
      bindings: [{ binding: 0, resource: f.backend.resources.get(owned[0]!), staticSize: 16 }],
    });
    const materialA = await f.backend.bindGroups.getOrCreate({
      layout: materialLayout,
      bindings: [{ binding: 0, resource: f.backend.resources.get(owned[1]!), staticSize: 16 }],
    });
    const materialB = await f.backend.bindGroups.getOrCreate({
      layout: materialLayout,
      bindings: [{ binding: 0, resource: f.backend.resources.get(owned[2]!), staticSize: 16 }],
    });
    records.push(profile, materialA, materialB);
    const bindings = new SurfacePassBindings(
      prepared.draw.bindings,
      { command: { index: 1, record: profile, dynamicOffsets: [0] } },
      materialA
    );
    const draw: IndexedDraw = { ...prepared.draw, bindings };
    f.backend.draw([draw]);
    f.backend.draw([draw]);
    assert.equal(f.bundleCalls.length, 1);
    bindings.setProfile({ command: { index: 1, record: profile, dynamicOffsets: [256] } });
    f.backend.draw([draw]);
    assert.equal(f.bundleCalls.length, 2);
    assert.deepEqual(f.bundleCalls[0]!.find((call) => call[0] === 'group' && call[1] === 1)?.[3], [0]);
    assert.deepEqual(f.bundleCalls[1]!.find((call) => call[0] === 'group' && call[1] === 1)?.[3], [256]);
    bindings.setMaterial(materialB);
    f.backend.draw([draw]);
    assert.equal(f.bundleCalls.length, 3);
    draw.pipeline = { label: 'changed actual pipeline' } as GPURenderPipeline;
    f.backend.draw([draw]);
    assert.equal(f.bundleCalls.length, 4);
  } finally {
    for (const record of records) {
      f.backend.bindGroups.release(record);
    }
    for (const buffer of owned) {
      f.backend.releaseBufferResource(buffer);
    }
    prepared.release();
    f.close();
  }
});

/** A binding-cache clear revokes native handles even when geometry buffers and the command object remain live. */
test('Indexed cache cannot bypass independently revoked native binding records', async () => {
  const f = await _fixture();
  const prepared = await _bundleDraw(f);
  try {
    f.backend.draw([prepared.draw]);
    assert.equal(f.backend.renderBundles.getStats().size, 1);
    const serial = f.backend.frameSubmissionSerial;
    f.backend.bindGroups.clear();
    assert.equal(f.backend.resources.resourceCount, 2);
    assert.throws(() => f.backend.draw([prepared.draw]), /binding resource is retired/);
    assert.equal(f.backend.frameSubmissionSerial, serial);
    assert.equal(f.backend.renderBundles.getStats().size, 0);
    assert.equal(f.backend.renderBundles.getStats().resourceIndexSize, 0);
  } finally {
    prepared.release();
    f.close();
  }
});

/** Native bundle finish can fail before publication;retry must record a fresh valid object on a new Scene encoder. */
test('Indexed cache discards a failed native recording and retries without a partial entry', async () => {
  const f = await _fixture();
  const prepared = await _bundleDraw(f);
  const create = f.backend.device.createRenderBundleEncoder;
  try {
    f.backend.draw([prepared.draw]);
    prepared.draw.pipeline = { label: 'recording replacement' } as GPURenderPipeline;
    let fail = true;
    /** Inject one external native-boundary failure,without replacing cache matching or recording. */ f.backend.device.createRenderBundleEncoder =
      function (this: GPUDevice, descriptor: GPURenderBundleEncoderDescriptor) {
        const encoder = create.call(this, descriptor);
        const finish = encoder.finish;
        /** Fail before actual native finish exactly once. */ encoder.finish = function (
          this: GPURenderBundleEncoder,
          ...args: Parameters<GPURenderBundleEncoder['finish']>
        ) {
          if (fail) {
            fail = false;
            throw new Error('injected bundle finish failure');
          }
          return finish.apply(this, args);
        };
        return encoder;
      };
    assert.throws(() => f.backend.draw([prepared.draw]), /injected bundle finish failure/);
    assert.equal(f.backend.frameSubmissionSerial, 1);
    assert.equal(f.backend.frameActive, false);
    assert.equal(f.backend.renderBundles.getStats().recordCount, 1);
    assert.equal(f.backend.renderBundles.getStats().size, 0);
    f.backend.draw([prepared.draw]);
    assert.equal(f.backend.frameSubmissionSerial, 2);
    assert.equal(f.bundleCalls.length, 2);
  } finally {
    f.backend.device.createRenderBundleEncoder = create;
    prepared.release();
    f.close();
  }
});

/** A rejected command-buffer submission does not invalidate its immutable bundle;the original uniform transaction still retries. */
test('Indexed cache reuses valid recording after rejected Scene submission', async () => {
  const f = await _fixture();
  const prepared = await _bundleDraw(f);
  try {
    f.state.submitError = new Error('injected cached submit failure');
    assert.throws(() => f.backend.draw([prepared.draw]), /injected cached submit failure/);
    assert.equal(f.backend.frameSubmissionSerial, 0);
    assert.equal(f.bundleCalls.length, 1);
    f.state.submitError = undefined;
    f.backend.draw([prepared.draw]);
    assert.equal(f.backend.frameSubmissionSerial, 1);
    assert.equal(f.bundleCalls.length, 1);
    assert.equal(f.backend.renderBundles.getStats().hitCount, 1);
    assert.equal(f.state.submits, 1);
  } finally {
    prepared.release();
    f.close();
  }
});

/** Original18:native recording happens once while both actual Scene frames still encode/submit/present. */
test('Backend records one native bundle and reuses it for a stable indexed command', async () => {
  const f = await _fixture();
  const prepared = await _bundleDraw(f);
  try {
    f.backend.draw([prepared.draw]);
    f.backend.draw([prepared.draw]);
    assert.equal(f.bundleCalls.length, 1);
    assert.equal(f.state.draws, 2);
    assert.equal(f.state.encoders, 2);
    assert.equal(f.state.submits, 2);
    assert.equal(f.backend.frameSubmissionSerial, 2);
  } finally {
    prepared.release();
    f.close();
  }
});

/** Original19:retained command identity does not override actual color/depth compatibility changes. */
test('Backend re-records bundles for actual surface format and depth changes', async () => {
  const f = await _fixture();
  const prepared = await _bundleDraw(f);
  const target = new SceneColorTarget(f.backend);
  const depthOwner = {};
  try {
    f.backend.draw([prepared.draw]);
    f.backend.draw([prepared.draw]);
    assert.equal(f.bundleCalls.length, 1);
    const surface = target.prepare({ width: 8, height: 8, format: 'rgba16float' });
    target.publish(surface);
    f.backend.setFrameEffect({
      surface,
      /** No pre-surface work in this attachment contract. */ beginFrame() {},
      /** Pixel transforms are exercised by actual GPU gates. */ encode() {},
      /** No temporal state to settle here. */ endFrame() {},
    });
    f.backend.draw([prepared.draw]);
    assert.equal(f.bundleCalls.length, 2);
    assert.deepEqual(Array.from(f.bundleDescriptors[1]!.colorFormats), ['rgba16float']);
    f.backend.prepareIndexedDepth(depthOwner);
    f.backend.draw([prepared.draw]);
    f.backend.draw([prepared.draw]);
    assert.equal(f.bundleCalls.length, 3);
    assert.equal(f.bundleDescriptors[2]!.depthStencilFormat, 'depth32float');
    f.backend.setFrameEffect(undefined);
    f.backend.draw([prepared.draw]);
    assert.equal(f.bundleCalls.length, 4);
  } finally {
    f.backend.setFrameEffect(undefined);
    f.backend.releaseIndexedDepth(depthOwner);
    target.destroy();
    prepared.release();
    f.close();
  }
});

/** Original24:one prepared ordered range records one native bundle,preserving both draw counts on every replay. */
test('Backend records a contiguous prepared draw range into one cached bundle', async () => {
  const f = await _fixture();
  const prepared = await _bundleDraw(f);
  try {
    const a = prepared.draw;
    const b: IndexedDraw = {
      ...a,
      pipeline: { label: 'range second' } as GPURenderPipeline,
      indexFormat: 'uint32',
      indexCount: 6,
    };
    const range = [a, b];
    Object.assign(a, { bundleRange: range });
    f.backend.draw(range);
    f.backend.draw(range);
    assert.equal(f.bundleCalls.length, 1);
    assert.deepEqual(
      f.bundleCalls[0]!.filter((call) => call[0] === 'drawIndexed').map((call) => call[1]),
      [3, 6]
    );
    assert.equal(f.state.draws, 4);
    assert.equal(f.state.submits, 2);
  } finally {
    prepared.release();
    f.close();
  }
});

/** Original14:the prepared graph's logical surface role must reach the actual native pass descriptor. */
test('Backend forwards the prepared surface semantic label to the actual native pass', async () => {
  const f = await _fixture();
  try {
    f.backend.draw();
    assert.equal(f.passDescriptors[0]!.label, scenePassDefinitions.forwardOpaque.label);
  } finally {
    f.close();
  }
});

/** Original7:the actual native Promise is forwarded,and compute uses the same explicit asynchronous policy. */
test('Backend forwards native asynchronous pipeline promises without a synchronous fallback', async () => {
  const f = await _fixture();
  try {
    const render = {
      layout: 'auto',
      vertex: { module: {} as GPUShaderModule, entryPoint: 'main' },
    } satisfies GPURenderPipelineDescriptor;
    const compute = {
      layout: 'auto',
      compute: { module: {} as GPUShaderModule, entryPoint: 'main' },
    } satisfies GPUComputePipelineDescriptor;
    assert.equal(f.backend.createRenderPipelineAsync(render), f.render.promise);
    assert.equal(f.backend.createComputePipelineAsync(compute), f.compute.promise);
    assert.equal(f.state.renderDescriptor, render);
    assert.equal(f.state.computeDescriptor, compute);
    assert.equal(f.state.syncPipelines, 0);
  } finally {
    f.close();
  }
});

/** Original8 does not authorize a fallback or repeated per-frame native capability checks. */
test('Backend propagates an absent native async factory without trying a synchronous pipeline', async () => {
  const f = await _fixture();
  try {
    Reflect.deleteProperty(f.device, 'createRenderPipelineAsync');
    assert.throws(
      () =>
        f.backend.createRenderPipelineAsync({ layout: 'auto', vertex: { module: {} as GPUShaderModule } }),
      TypeError
    );
    assert.equal(f.state.syncPipelines, 0);
  } finally {
    f.close();
  }
});

/** Actual checked factories must preserve descriptors and balance each real native validation scope. */
test('Backend forwards binding descriptors directly and layout descriptors through balanced native scopes', async () => {
  const f = await _fixture();
  try {
    const group = { layout: {} as GPUBindGroupLayout, entries: [] };
    const bgl = { entries: [] };
    const pipeline = { bindGroupLayouts: [] };
    await f.backend.createBindGroup(group);
    await f.backend.createBindGroupLayout(bgl);
    await f.backend.createPipelineLayout(pipeline);
    assert.equal(f.state.groupDescriptor, group);
    assert.equal(f.state.groupLayoutDescriptor, bgl);
    assert.equal(f.state.pipelineLayoutDescriptor, pipeline);
    assert.equal(f.state.scopeDepth, 0);
    assert.deepEqual(f.events, ['group', 'push', 'groupLayout', 'pop', 'push', 'pipelineLayout', 'pop']);
  } finally {
    f.close();
  }
});

/** Pop must be invoked before awaiting so two independent native preparations cannot share the wrong scope. */
test('Backend pops native validation scopes before held completions and isolates the failing caller', async () => {
  const f = await _fixture();
  const first = _deferred<GPUError | null>();
  const second = _deferred<GPUError | null>();
  try {
    f.pendingScopes.push(first.promise, second.promise);
    const a = f.backend.createBindGroupLayout({ entries: [] });
    const b = f.backend.createPipelineLayout({ bindGroupLayouts: [] });
    assert.equal(f.state.scopeDepth, 0);
    assert.deepEqual(f.events, ['push', 'groupLayout', 'pop', 'push', 'pipelineLayout', 'pop']);
    const rejected = assert.rejects(b, /Pipeline layout validation failed: native B/);
    second.resolve({ message: 'native B' } as GPUError);
    await rejected;
    first.resolve(null);
    await a;
    assert.equal(f.state.scopeDepth, 0);
  } finally {
    first.resolve(null);
    second.resolve(null);
    f.close();
  }
});

/** Initialization owns a device before canvas configuration;that ownership must be released on failure. */
test('Backend destroys an acquired device when native canvas configuration fails', async () => {
  const f = _nativeHost();
  const failure = new Error('Actual configure failure');
  try {
    f.state.configureError = failure;
    await assert.rejects(f.create(), (error) => error === failure);
    assert.equal(f.state.deviceDestroys, 1);
    assert.equal(f.state.encoders, 0);
    assert.equal(f.buffers.length, 0);
    assert.equal(f.textures.length, 0);
  } finally {
    f.restore();
  }
});

/** Original availability query is now an explicit asynchronous creation rejection,with no fallback renderer. */
test('Backend rejects unavailable WebGPU before acquiring native ownership', async () => {
  const f = _nativeHost();
  try {
    Reflect.deleteProperty(navigator, 'gpu');
    await assert.rejects(f.create(), /WebGPU is unavailable in Scene Worker/);
    assert.equal(f.state.configures, 0);
    assert.equal(f.state.deviceDestroys, 0);
    assert.equal(f.state.encoders, 0);
  } finally {
    f.restore();
  }
});

/** A real null adapter result must not become a synthetic/default adapter or successful scene. */
test('Backend rejects an unavailable native adapter without configuring a canvas', async (context) => {
  const f = _nativeHost();
  try {
    context.mock.method(navigator.gpu, 'requestAdapter', async () => null);
    await assert.rejects(f.create(), /No WebGPU adapter is available/);
    assert.equal(f.state.configures, 0);
    assert.equal(f.state.deviceDestroys, 0);
    assert.equal(f.state.encoders, 0);
  } finally {
    f.restore();
  }
});

/** Device ownership acquired before context creation must be released when the actual context port is unavailable. */
test('Backend releases an acquired native device when the canvas has no WebGPU context', async () => {
  const f = _nativeHost();
  try {
    f.canvas.getContext = () => null;
    await assert.rejects(f.create(), /Cannot create the OffscreenCanvas WebGPU context/);
    assert.equal(f.state.configures, 0);
    assert.equal(f.state.deviceDestroys, 1);
    assert.equal(f.state.encoders, 0);
  } finally {
    f.restore();
  }
});

/** Original9/41 native descriptor responsibilities stay explicit at the new allocation API. */
test('Backend preserves mapped buffer and texture descriptors and registers their actual identities', async () => {
  const f = await _fixture();
  try {
    const descriptor = { size: 16, usage: 32, mappedAtCreation: true };
    const buffer = f.backend.createBufferResource(descriptor);
    const native = f.buffers[0]!;
    assert.equal(native.descriptor, descriptor);
    new Float32Array(buffer.getMappedRange()).set([1, 2, 3, 4]);
    buffer.unmap();
    assert.deepEqual(Array.from(new Float32Array(native.bytes)), [1, 2, 3, 4]);
    assert.equal(native.unmaps, 1);
    assert.equal(f.backend.resources.get(buffer)!.byteLength, 16);
    const image = { size: [8, 8], format: 'rgba8unorm', usage: 4 } satisfies GPUTextureDescriptor;
    const texture = f.backend.createTextureResource(image);
    const view = f.backend.createTextureView(texture);
    assert.equal(f.textures[0]!.descriptor, image);
    assert.equal(f.backend.resources.get(view)!.live, true);
    f.backend.releaseTextureResource(texture);
    f.backend.releaseBufferResource(buffer);
    assert.equal(native.destroys, 1);
    assert.equal(f.textures[0]!.destroys, 1);
    assert.equal(f.backend.resources.resourceCount, 0);
  } finally {
    f.close();
  }
});

for (const settlement of ['submit', 'abort', 'reject'] as const) {
  /** Actual transaction ownership must protect native parents while revoking new preparation access immediately. */
  test(`Backend retires general resources only after actual ${settlement} settlement`, async () => {
    const f = await _fixture();
    try {
      const buffer = f.backend.createBufferResource({ size: 16, usage: 128 });
      const texture = f.backend.createTextureResource({ size: [1, 1], format: 'rgba8unorm', usage: 4 });
      const view = f.backend.createTextureView(texture);
      const bufferReference = f.backend.resources.get(buffer)!;
      const viewReference = f.backend.resources.get(view)!;
      f.backend.beginFrame();
      f.backend.releaseBufferResource(buffer);
      f.backend.releaseTextureResource(texture);
      assert.equal(bufferReference.live, false);
      assert.equal(viewReference.live, false);
      assert.equal(f.buffers[0]!.destroys, 0);
      assert.equal(f.textures[0]!.destroys, 0);
      if (settlement === 'abort') {
        f.backend.abortFrame();
      } else if (settlement === 'reject') {
        f.state.submitError = new Error('Actual submit failure');
        assert.throws(() => f.backend.endFrame(), /Actual submit failure/);
      } else {
        f.backend.endFrame();
      }
      assert.equal(f.buffers[0]!.destroys, 1);
      assert.equal(f.textures[0]!.destroys, 1);
      assert.equal(f.backend.frameActive, false);
      assert.equal(f.backend.frameSubmissionSerial, settlement === 'submit' ? 1 : 0);
      assert.equal(f.backend.bufferCount, 0);
      assert.equal(f.backend.textureCount, 0);
      assert.equal(f.backend.resources.resourceCount, 0);
    } finally {
      f.close();
    }
  });
}

/** Auxiliary submissions use the actual Backend queue storage while preserving the independent Scene serial. */
test('Backend submits auxiliary texture work once without advancing Scene submission state', async (context) => {
  const f = await _fixture();
  const arrays: Iterable<GPUCommandBuffer>[] = [];
  try {
    context.mock.method(f.backend.device.queue, 'submit', (commands: Iterable<GPUCommandBuffer>) => {
      arrays.push(commands);
      f.state.submits++;
    });
    for (let work = 0; work < 2; work++) {
      const encoder = f.backend.createTextureWorkEncoder();
      const pass = encoder.beginRenderPass({ colorAttachments: [] });
      pass.end();
      f.backend.submitTextureWork(encoder);
    }
    assert.equal(f.state.submits, 2);
    assert.equal(f.state.encoders, 2);
    assert.equal(f.backend.frameSubmissionSerial, 0);
    assert.equal(f.backend.frameActive, false);
    assert.equal(arrays[0], arrays[1]);
    assert.deepEqual(Array.from(arrays[0]!), []);
    f.backend.draw();
    assert.equal(f.backend.frameSubmissionSerial, 1);
    assert.equal(f.state.submits, 3);
  } finally {
    f.close();
  }
});

/** Auxiliary rejection must not consume/replace the active Scene encoder or finish an independently prepared encoder. */
test('Backend rejects auxiliary texture overlap while preserving the original Scene transaction', async () => {
  const f = await _fixture();
  try {
    const auxiliary = f.backend.createTextureWorkEncoder();
    f.backend.beginFrame();
    assert.throws(() => f.backend.createTextureWorkEncoder(), /active Scene frame/);
    assert.throws(() => f.backend.submitTextureWork(auxiliary), /active Scene frame/);
    assert.equal(f.state.encoders, 2);
    assert.equal(f.state.finishes, 0);
    assert.equal(f.state.submits, 0);
    assert.equal(f.backend.frameActive, true);
    f.backend.endFrame();
    assert.equal(f.backend.frameSubmissionSerial, 1);
    f.backend.submitTextureWork(auxiliary);
    assert.equal(f.backend.frameSubmissionSerial, 1);
    assert.equal(f.state.submits, 2);
  } finally {
    f.close();
  }
});

for (const phase of ['finish', 'submit'] as const) {
  /** An auxiliary failure clears command-buffer references and never masquerades as a presented Scene frame. */
  test(`Backend clears rejected auxiliary ${phase} work and accepts a fresh retry`, async () => {
    const f = await _fixture();
    const failure = new Error('Actual auxiliary ' + phase + ' failure');
    try {
      const encoder = f.backend.createTextureWorkEncoder();
      if (phase === 'finish') {
        f.state.finishError = failure;
      } else {
        f.state.submitError = failure;
      }
      assert.throws(
        () => f.backend.submitTextureWork(encoder),
        (error) => error === failure
      );
      const owned = f.backend as unknown as { _textureCommands: readonly GPUCommandBuffer[] };
      assert.equal(owned._textureCommands.length, 0);
      assert.equal(f.backend.frameActive, false);
      assert.equal(f.backend.frameSubmissionSerial, 0);
      f.state.finishError = undefined;
      f.state.submitError = undefined;
      f.backend.submitTextureWork(f.backend.createTextureWorkEncoder());
      assert.equal(f.state.submits, 1);
      assert.equal(f.backend.frameSubmissionSerial, 0);
    } finally {
      f.close();
    }
  });
}

/** Device invalidation revokes all logical identities once;later cleanup must still destroy their native parents exactly once. */
test('Backend allows physical cleanup after invalidation without accepting new resources', async () => {
  const f = await _fixture();
  try {
    const buffer = f.backend.createBufferResource({ size: 16, usage: 128 });
    const texture = f.backend.createTextureResource({ size: [1, 1], format: 'rgba8unorm', usage: 4 });
    const view = f.backend.createTextureView(texture);
    const reference = f.backend.resources.get(view)!;
    f.backend.beginFrame();
    f.backend.invalidateDevice();
    assert.equal(f.backend.deviceGeneration, 2);
    assert.equal(reference.live, false);
    assert.equal(f.backend.resources.resourceCount, 0);
    assert.throws(() => f.backend.createBufferResource({ size: 16, usage: 128 }), /inactive/);
    f.backend.releaseBufferResource(buffer);
    f.backend.releaseTextureResource(texture);
    assert.equal(f.buffers[0]!.destroys, 0);
    f.backend.abortFrame();
    assert.equal(f.buffers[0]!.destroys, 1);
    assert.equal(f.textures[0]!.destroys, 1);
    f.backend.destroy();
    assert.equal(f.backend.deviceGeneration, 2);
    assert.equal(f.state.deviceDestroys, 1);
    assert.equal(f.backend.destroyed, true);
  } finally {
    f.close();
  }
});

/** A failed finish cannot publish a frame or poison the next normal draw transaction. */
test('Backend discards a native finish failure and submits the next fresh frame', async () => {
  const f = await _fixture();
  try {
    f.state.finishError = new Error('Actual finish failure');
    assert.throws(() => f.backend.draw(), /Actual finish failure/);
    assert.equal(f.backend.frameActive, false);
    assert.equal(f.backend.currentFrameInputs, undefined);
    assert.equal(f.backend.frameSubmissionSerial, 0);
    f.state.finishError = undefined;
    f.backend.draw();
    assert.equal(f.backend.frameSubmissionSerial, 1);
    assert.equal(f.state.encoders, 2);
    assert.equal(f.state.submits, 1);
  } finally {
    f.close();
  }
});

/** Current depth ownership must survive a failed replacement,and accepted replacements keep Reverse-Z and revoke only the old identity. */
test('Backend preserves current depth on native replacement failure and publishes a complete Reverse-Z depth', async () => {
  const f = await _fixture();
  const owner = {};
  try {
    const current = f.backend.prepareIndexedDepth(owner);
    f.state.viewError = new Error('Actual depth view failure');
    assert.throws(() => f.backend.prepareResize(16, 12), /Actual depth view failure/);
    assert.equal(f.backend.width, 8);
    assert.equal(f.backend.height, 8);
    assert.equal(f.backend.isSceneDepthSnapshot(current), true);
    assert.equal(f.textures[1]!.destroys, 1);
    assert.equal(f.backend.textureCount, 1);
    f.state.viewError = undefined;
    const prepared = f.backend.prepareResize(16, 12);
    assert.equal(f.backend.isSceneDepthSnapshot(prepared.depth), false);
    f.backend.publishResize(prepared);
    assert.equal(f.backend.isSceneDepthSnapshot(current), false);
    assert.equal(f.backend.isSceneDepthSnapshot(prepared.depth), true);
    assert.equal(prepared.depth!.width, 16);
    assert.equal(prepared.depth!.height, 12);
    f.backend.draw();
    const depth = f.passDescriptors[0]!.depthStencilAttachment!;
    assert.equal(depth.depthClearValue, 0);
    assert.equal(depth.depthLoadOp, 'clear');
    assert.equal(depth.depthStoreOp, 'store');
    f.backend.releaseIndexedDepth(owner);
    assert.equal(f.backend.textureCount, 0);
  } finally {
    f.close();
  }
});

/** Retained commands now reuse one actual native bundle while preserving all24fresh encoder/submit and logical draw assertions. */
test('Backend draws retained commands with prepared bindings and one stable native bundle', async () => {
  const f = await _fixture();
  let compiler: DrawBindingCompiler | undefined;
  try {
    const empty = await f.backend.bindGroupLayouts.getOrCreate({ entries: [] });
    compiler = await DrawBindingCompiler.create(f.backend, {
      groups: Array.from({ length: 4 }, () => ({ layout: empty, bindings: [] })),
    });
    const bindings = await compiler.prepare({});
    const positions = f.backend.createBufferResource({ size: 12, usage: 32 });
    const indices = f.backend.createBufferResource({ size: 8, usage: 16 });
    const draw: IndexedDraw = {
      pipeline: {} as GPURenderPipeline,
      positions,
      indices,
      indexFormat: 'uint16',
      indexCount: 3,
      bindings,
    };
    for (let frame = 0; frame < 24; frame++) {
      f.backend.draw([draw]);
    }
    assert.equal(f.bundleCalls.length, 1);
    assert.equal(f.state.encoders, 24);
    assert.equal(f.state.submits, 24);
    assert.equal(f.state.passes, 24);
    assert.equal(f.state.draws, 24);
    assert.equal(new Set(f.passDescriptors).size, 1);
    assert.equal(f.backend.frameSubmissionSerial, 24);
    assert.equal(f.backend.currentFrameInputs, undefined);
    assert.equal(f.backend.bindGroups.getStats().createCount, 1);
    compiler.release(bindings);
    f.backend.releaseBufferResource(positions);
    f.backend.releaseBufferResource(indices);
    assert.equal(f.backend.resources.resourceCount, 0);
  } finally {
    compiler?.destroy();
    f.close();
  }
});

/** Original24/25:order,index types and counts belong to the retained command;WebGPU one-shot recording still happens for every real frame. */
test('Backend replays two retained indexed commands in order with exact native streams and counts', async () => {
  const f = await _fixture();
  let compiler: DrawBindingCompiler | undefined;
  const owned: GPUBuffer[] = [];
  try {
    const empty = await f.backend.bindGroupLayouts.getOrCreate({ entries: [] });
    compiler = await DrawBindingCompiler.create(f.backend, {
      groups: Array.from({ length: 4 }, () => ({ layout: empty, bindings: [] })),
    });
    const bindings = await compiler.prepare({});
    for (const size of [36, 8, 72, 24, 24]) {
      owned.push(f.backend.createBufferResource({ size, usage: 32 }));
    }
    const a: IndexedDraw = {
      pipeline: { label: 'A' } as GPURenderPipeline,
      bindings,
      positions: owned[0]!,
      indices: owned[1]!,
      indexFormat: 'uint16',
      indexCount: 3,
    };
    const b: IndexedDraw = {
      pipeline: { label: 'B' } as GPURenderPipeline,
      bindings,
      positions: owned[2]!,
      indices: owned[3]!,
      coordinates: owned[4]!,
      indexFormat: 'uint32',
      indexCount: 6,
    };
    const commands = [a, b];
    f.backend.draw(commands);
    assert.deepEqual(
      f.recording.filter((call) => call[0] !== 'group'),
      [
        ['pipeline', a.pipeline],
        ['vertex', 0, a.positions],
        ['index', a.indices, 'uint16'],
        ['drawIndexed', 3],
        ['pipeline', b.pipeline],
        ['vertex', 0, b.positions],
        ['vertex', 1, b.coordinates],
        ['index', b.indices, 'uint32'],
        ['drawIndexed', 6],
        ['end'],
      ]
    );
    const groups = f.recording.filter((call) => call[0] === 'group');
    assert.deepEqual(
      groups.map((call) => call[1]),
      [0, 1, 2, 3, 0, 1, 2, 3]
    );
    f.recording.length = 0;
    commands.reverse();
    a.pipeline = { label: 'replacement A' } as GPURenderPipeline;
    f.backend.draw(commands);
    assert.deepEqual(
      f.recording.filter((call) => call[0] === 'pipeline').map((call) => call[1]),
      [b.pipeline, a.pipeline]
    );
    assert.deepEqual(
      f.recording.filter((call) => call[0] === 'drawIndexed').map((call) => call[1]),
      [6, 3]
    );
    assert.equal(f.state.submits, 2);
    assert.equal(f.backend.bindGroups.getStats().createCount, 1);
    assert.equal(f.backend.currentFrameInputs, undefined);
    compiler.release(bindings);
    for (const buffer of owned) {
      f.backend.releaseBufferResource(buffer);
    }
    assert.equal(f.backend.resources.resourceCount, 0);
  } finally {
    compiler?.destroy();
    f.close();
  }
});

/** Original10:an actual color owner may redirect the surface without leaving its attachment or depth in a later direct presentation. */
test('Backend restores presentation attachments after an actual SceneColorTarget effect retires', async () => {
  const f = await _fixture();
  const target = new SceneColorTarget(f.backend);
  const depthOwner = {};
  try {
    const color = target.prepare({ width: 8, height: 8, format: 'rgba16float' });
    target.publish(color);
    f.backend.prepareIndexedDepth(depthOwner);
    f.backend.setFrameEffect({
      surface: color,
      /** This external consumer needs no pre-surface work. */ beginFrame() {},
      /** Observe surface selection;display pixels have their own native integration gate. */ encode() {},
      /** The consumer owns no temporal state. */ endFrame() {},
    });
    f.backend.draw();
    const first = f.passDescriptors[0]!;
    const selected = Array.from(first.colorAttachments)[0]!;
    assert.equal(selected.view, color.view);
    assert.equal(selected.loadOp, 'clear');
    assert.equal(selected.storeOp, 'store');
    assert.equal(first.depthStencilAttachment!.depthClearValue, 0);
    f.backend.setFrameEffect(undefined);
    f.backend.releaseIndexedDepth(depthOwner);
    target.destroy();
    f.backend.draw();
    const second = f.passDescriptors[1]!;
    const restored = Array.from(second.colorAttachments);
    assert.equal(first, second);
    assert.equal(restored.length, 1);
    assert.notEqual(restored[0]!.view, color.view);
    assert.deepEqual(restored[0]!.clearValue, { r: 0, g: 0, b: 0, a: 1 });
    assert.equal(second.depthStencilAttachment, undefined);
    assert.equal(f.backend.textureCount, 0);
    assert.equal(f.state.submits, 2);
  } finally {
    f.backend.setFrameEffect(undefined);
    target.destroy();
    f.close();
  }
});

/** New vertex streams participate in real cache identity and registry retirement, independently of positions. */
test('Indexed cache records and retires a replaced normal stream while positions stay unchanged', async () => {
  const f = await _fixture();
  const prepared = await _bundleDraw(f);
  const a = f.backend.createBufferResource({ size: 36, usage: 32 });
  const b = f.backend.createBufferResource({ size: 36, usage: 32 });
  let released = false;
  try {
    Object.assign(prepared.draw, { normals: a });
    f.backend.draw([prepared.draw]);
    f.backend.draw([prepared.draw]);
    assert.equal(f.backend.renderBundles.getStats().recordCount, 1);
    assert.equal(f.backend.renderBundles.getStats().hitCount, 1);
    Object.assign(prepared.draw, { normals: b });
    f.backend.draw([prepared.draw]);
    assert.equal(f.backend.renderBundles.getStats().recordCount, 2);
    f.backend.releaseBufferResource(a);
    assert.equal(f.backend.renderBundles.getStats().size, 1);
    f.backend.releaseBufferResource(b);
    assert.equal(f.backend.renderBundles.getStats().size, 0);
    assert.equal(f.backend.renderBundles.getStats().resourceIndexSize, 0);
    prepared.release();
    released = true;
    assert.equal(f.backend.resources.resourceCount, 0);
  } finally {
    if (!released) {
      prepared.release();
    }
    f.close();
  }
});

/** A firstIndex-only mutation changes the actual native command even when geometry/count/bindings stay equal. */
test('Indexed cache records firstIndex and invalidates an offset-only change', async () => {
  const f = await _fixture();
  const prepared = await _bundleDraw(f);
  try {
    Object.assign(prepared.draw, { firstIndex: 3 });
    f.backend.draw([prepared.draw]);
    f.backend.draw([prepared.draw]);
    assert.deepEqual(
      f.bundleCalls[0]!.find((call) => call[0] === 'drawIndexed'),
      ['drawIndexed', 3, 1, 3]
    );
    assert.equal(f.backend.renderBundles.getStats().recordCount, 1);
    Object.assign(prepared.draw, { firstIndex: 6 });
    f.backend.draw([prepared.draw]);
    assert.deepEqual(
      f.bundleCalls[1]!.find((call) => call[0] === 'drawIndexed'),
      ['drawIndexed', 3, 1, 6]
    );
    assert.equal(f.backend.renderBundles.getStats().recordCount, 2);
  } finally {
    prepared.release();
    f.close();
  }
});

test('Indexed cache records GPU indirect identity, reuses changing contents and revokes a retired argument buffer', async () => {
  const f = await _fixture();
  const prepared = await _bundleDraw(f);
  const argumentsBuffer = f.backend.createBufferResource({
    size: 40,
    usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
  });
  let retired = false;
  try {
    Object.assign(prepared.draw, { indirect: { buffer: argumentsBuffer, offset: 0 } });
    f.backend.draw([prepared.draw]);
    assert.deepEqual(
      f.bundleCalls[0]!.find((call) => call[0] === 'drawIndexedIndirect'),
      ['drawIndexedIndirect', argumentsBuffer, 0]
    );
    new Uint32Array((argumentsBuffer as unknown as NativeBuffer).bytes).set([3, 1, 0, 0, 0]);
    f.backend.draw([prepared.draw]);
    assert.equal(f.backend.renderBundles.getStats().recordCount, 1);
    Object.assign(prepared.draw, { indirect: { buffer: argumentsBuffer, offset: 20 } });
    f.backend.draw([prepared.draw]);
    assert.equal(f.backend.renderBundles.getStats().recordCount, 2);
    assert.deepEqual(
      f.bundleCalls[1]!.find((call) => call[0] === 'drawIndexedIndirect'),
      ['drawIndexedIndirect', argumentsBuffer, 20]
    );
    f.backend.releaseBufferResource(argumentsBuffer);
    retired = true;
    assert.equal(f.backend.renderBundles.getStats().size, 0);
  } finally {
    if (!retired) {
      f.backend.releaseBufferResource(argumentsBuffer);
    }
    prepared.release();
    f.close();
  }
});

/**
 * @private Read the real manager's complete accounting at explicit test checkpoints.
 * @param manager Backend-owned production backing manager.
 * @returns Caller-owned snapshot of byte/count/device statistics.
 */
function _backingStats(manager: GpuBufferManager): GpuBufferManagerStatistics {
  const target = {
    budgetBytes: -1,
    backingBytes: -1,
    pendingCreateReservedBytes: -1,
    budgetChargedBytes: -1,
    retiringBackingBytes: -1,
    backingCount: -1,
    pendingCreateCount: -1,
    retiringBackingCount: -1,
    peakBudgetChargedBytes: -1,
    deviceGeneration: -1,
    active: false,
  };
  manager.readStatsInto(target);
  return target;
}

/**
 * @private Require success from the real manager, without replacing native ownership or retirement.
 * @param manager Backend-owned manager.
 * @param size Exact backing bytes; native storage usage is used in these integration cases.
 * @returns The stable Registry-backed handle.
 */
function _managedBacking(manager: GpuBufferManager, size: number): ManagedBufferBacking {
  const result = manager.tryCreateBacking({ size, usage: 128 });
  assert.ok('resource' in result, JSON.stringify(result));
  return result;
}

/** Normal Backend creation stays unconfigured; manager initialization is explicit and one-time. */
test('Backend backing manager initialization is explicit and rejects repeat or inactive initialization', async () => {
  const f = await _fixture();
  try {
    assert.equal(f.backend.buffers, undefined);
    const ordinary = f.backend.createBufferResource({ size: 16, usage: 128 });
    f.backend.releaseBufferResource(ordinary);
    assert.equal(f.backend.buffers, undefined);
    assert.throws(
      () => f.backend.initializeBufferManager({ budgetBytes: 0, maximumBackings: 2 }),
      RangeError
    );
    assert.equal(f.backend.buffers, undefined);
    const manager = f.backend.initializeBufferManager({ budgetBytes: 128, maximumBackings: 2 });
    assert.equal(f.backend.buffers, manager);
    assert.equal(f.buffers.length, 1);
    assert.equal(_backingStats(manager).backingCount, 0);
    assert.throws(
      () => f.backend.initializeBufferManager({ budgetBytes: 128, maximumBackings: 2 }),
      /already initialized/
    );
    assert.throws(
      () => f.backend.initializeBufferManager({ budgetBytes: 64, maximumBackings: 1 }),
      /already initialized/
    );
    f.backend.invalidateDevice();
    assert.equal(_backingStats(manager).active, false);
    assert.throws(
      () => f.backend.initializeBufferManager({ budgetBytes: 128, maximumBackings: 2 }),
      /inactive/
    );
    assert.throws(() => manager.tryCreateBacking({ size: 4, usage: 128 }), /inactive/);
  } finally {
    f.close();
  }
  const g = await _fixture();
  try {
    g.backend.destroy();
    assert.throws(
      () => g.backend.initializeBufferManager({ budgetBytes: 1, maximumBackings: 1 }),
      /inactive/
    );
  } finally {
    g.close();
  }
});

/** Managed backing creation uses device maxBufferSize without applying a storage binding-window cap. */
test('managed storage backing shares Registry identity and can exceed the single binding limit', async () => {
  const f = await _fixture();
  try {
    const manager = f.backend.initializeBufferManager({ budgetBytes: 256, maximumBackings: 4 });
    const a = _managedBacking(manager, 64);
    const b = _managedBacking(manager, 80);
    assert.equal(a.resource, f.backend.resources.get(a.resource.resource!));
    assert.equal(a.resource.byteLength, 64);
    assert.equal(a.resource.deviceGeneration, f.backend.deviceGeneration);
    assert.ok(Object.isFrozen(a));
    assert.equal(f.device.limits.maxStorageBufferBindingSize, 32);
    assert.equal(_backingStats(manager).backingBytes, 144);
    assert.equal(f.backend.bufferCount, 2);
    assert.equal(f.backend.resources.resourceCount, 2);
    assert.equal(f.buffers[0]!.descriptor.size, 64);
    manager.releaseBacking(a);
    manager.releaseBacking(b);
    assert.equal(_backingStats(manager).budgetChargedBytes, 0);
    assert.equal(f.backend.resources.resourceCount, 0);
  } finally {
    f.close();
  }
});

for (const maximumBytes of [64, 128]) {
  /** Same explicit manager config derives admission from each actual device limit. */
  test(`manager admission uses actual maxBufferSize ${maximumBytes}`, async () => {
    const f = await _fixture();
    try {
      f.device.limits.maxBufferSize = maximumBytes;
      const manager = f.backend.initializeBufferManager({ budgetBytes: 160, maximumBackings: 2 });
      const result = manager.tryCreateBacking({ size: 96, usage: 128 });
      if (maximumBytes === 64) {
        assert.deepEqual(result, { reason: 'request-too-large', requestedBytes: 96, maximumBytes: 64 });
        assert.equal(f.buffers.length, 0);
      } else {
        assert.ok('resource' in result);
        assert.equal(f.buffers.length, 1);
        manager.releaseBacking(result);
      }
    } finally {
      f.close();
    }
  });
}

/** Native creation failures retain existing owned backing until its owner explicitly releases it. */
test('managed third native create failure rolls back pending bytes and preserves earlier ownership', async (context) => {
  const f = await _fixture();
  try {
    const manager = f.backend.initializeBufferManager({ budgetBytes: 128, maximumBackings: 4 });
    const a = _managedBacking(manager, 16);
    const b = _managedBacking(manager, 24);
    const failure = new Error('third real native buffer factory failed');
    /** Inject only native createBuffer failure, after observing the production pending reservation. */
    const native = context.mock.method(f.device, 'createBuffer', () => {
      const stats = _backingStats(manager);
      assert.equal(stats.backingBytes, 40);
      assert.equal(stats.pendingCreateReservedBytes, 32);
      assert.equal(stats.pendingCreateCount, 1);
      throw failure;
    });
    assert.throws(
      () => manager.tryCreateBacking({ size: 32, usage: 128 }),
      (error) => error === failure
    );
    native.mock.restore();
    assert.equal(_backingStats(manager).pendingCreateReservedBytes, 0);
    assert.equal(_backingStats(manager).backingBytes, 40);
    assert.equal(_backingStats(manager).backingCount, 2);
    assert.equal(_backingStats(manager).peakBudgetChargedBytes, 72);
    assert.equal(f.buffers.length, 2);
    assert.equal(f.buffers[0]!.destroys, 0);
    assert.equal(f.buffers[1]!.destroys, 0);
    assert.equal(f.backend.resources.resourceCount, 2);
    manager.releaseBacking(a);
    manager.releaseBacking(b);
    assert.equal(f.buffers[0]!.destroys, 1);
    assert.equal(f.buffers[1]!.destroys, 1);
    assert.equal(_backingStats(manager).budgetChargedBytes, 0);
  } finally {
    f.close();
  }
});

/** Immediate release revokes stable Registry identity and budget exactly once through ordinary Backend ownership. */
test('managed immediate and ordinary Backend release reject duplicate and forged handles', async () => {
  const f = await _fixture();
  try {
    const manager = f.backend.initializeBufferManager({ budgetBytes: 32, maximumBackings: 2 });
    const first = _managedBacking(manager, 16);
    assert.throws(() => manager.releaseBacking({ resource: first.resource }), /retired|another manager/);
    manager.releaseBacking(first);
    assert.equal(first.resource.live, false);
    assert.equal(first.resource.resource, undefined);
    assert.equal(f.buffers[0]!.destroys, 1);
    assert.equal(_backingStats(manager).budgetChargedBytes, 0);
    assert.throws(() => manager.releaseBacking(first), /retired|another manager/);
    const second = _managedBacking(manager, 32);
    const buffer = second.resource.resource!;
    f.backend.releaseBufferResource(buffer);
    assert.equal(second.resource.live, false);
    assert.equal(f.buffers[1]!.destroys, 1);
    assert.equal(_backingStats(manager).backingCount, 0);
    assert.throws(() => manager.releaseBacking(second), /retired|another manager/);
    assert.throws(() => f.backend.releaseBufferResource(buffer), /retired|another backend/);
    assert.equal(_backingStats(manager).retiringBackingBytes, 0);
  } finally {
    f.close();
  }
});

/** A real handle from a different device/Backend cannot pass this manager's ownership boundary. */
test('managed handles cannot be released through a different Backend manager', async () => {
  const f = await _fixture();
  const g = await _fixture();
  try {
    const manager = f.backend.initializeBufferManager({ budgetBytes: 32, maximumBackings: 2 });
    const other = g.backend.initializeBufferManager({ budgetBytes: 32, maximumBackings: 2 });
    const backing = _managedBacking(manager, 16);
    assert.throws(() => other.releaseBacking(backing), /retired|another manager/);
    assert.equal(backing.resource.live, true);
    assert.equal(_backingStats(other).backingBytes, 0);
    manager.releaseBacking(backing);
  } finally {
    g.close();
    f.close();
  }
});

for (const settlement of ['submit', 'abort', 'submit-reject', 'finish-reject'] as const) {
  /** Existing FrameTransaction determines exactly when a retired backing can stop being charged. */
  test(`managed backing remains charged until actual ${settlement} settlement`, async () => {
    const f = await _fixture();
    try {
      const manager = f.backend.initializeBufferManager({ budgetBytes: 32, maximumBackings: 2 });
      const backing = _managedBacking(manager, 24);
      const buffer = backing.resource.resource!;
      f.backend.beginFrame();
      // Exercise ordinary Backend release during an active encoder, not just the new manager entry.
      f.backend.releaseBufferResource(buffer);
      const retiring = _backingStats(manager);
      assert.equal(backing.resource.resource, undefined);
      assert.equal(backing.resource.live, false);
      assert.equal(f.backend.resources.resourceCount, 0);
      assert.equal(retiring.backingBytes, 24);
      assert.equal(retiring.budgetChargedBytes, 24);
      assert.equal(retiring.retiringBackingBytes, 24);
      assert.equal(retiring.retiringBackingCount, 1);
      assert.equal(retiring.backingCount, 1);
      assert.equal(f.buffers[0]!.destroys, 0);
      assert.deepEqual(manager.tryCreateBacking({ size: 16, usage: 128 }), {
        reason: 'budget-exhausted',
        requestedBytes: 16,
        remainingBytes: 8,
      });
      assert.throws(() => manager.releaseBacking(backing), /retired|another manager/);
      if (settlement === 'abort') {
        f.backend.abortFrame();
      } else if (settlement.endsWith('reject')) {
        const failure = new Error(settlement);
        if (settlement === 'submit-reject') {
          f.state.submitError = failure;
        } else {
          f.state.finishError = failure;
        }
        assert.throws(
          () => f.backend.endFrame(),
          (error) => error === failure
        );
      } else {
        f.backend.endFrame();
      }
      const settled = _backingStats(manager);
      assert.equal(settled.backingBytes, 0);
      assert.equal(settled.budgetChargedBytes, 0);
      assert.equal(settled.backingCount, 0);
      assert.equal(settled.retiringBackingBytes, 0);
      assert.equal(settled.retiringBackingCount, 0);
      assert.equal(f.buffers[0]!.destroys, 1);
      assert.equal(f.backend.frameActive, false);
      assert.equal(f.backend.frameSubmissionSerial, settlement === 'submit' ? 1 : 0);
      const reused = _managedBacking(manager, 32);
      manager.releaseBacking(reused);
      assert.equal(f.buffers[1]!.destroys, 1);
    } finally {
      f.close();
    }
  });
}

/** Use the actual post-submit inspection boundary; the observer never replaces transaction/retirement code. */
test('post-submit observer failure preserves accepted serial and already settled backing accounting', async () => {
  const f = await _fixture();
  try {
    const manager = f.backend.initializeBufferManager({ budgetBytes: 32, maximumBackings: 1 });
    const backing = _managedBacking(manager, 24);
    const failure = new Error('post-submit observer failed');
    let observedAcceptance = false;
    f.backend.setFrameInspection({
      /** Retire in the actual active frame; native destruction must wait for its submit. */
      encode(): void {
        manager.releaseBacking(backing);
        assert.equal(f.buffers[0]!.destroys, 0);
      },
      /** Fail only after real queue acceptance and production resource settlement. */
      endFrame(submitted: boolean): void {
        observedAcceptance = submitted;
        assert.equal(_backingStats(manager).budgetChargedBytes, 0);
        assert.equal(f.buffers[0]!.destroys, 1);
        throw failure;
      },
    });
    assert.throws(
      () => f.backend.draw(),
      (error) => error === failure
    );
    assert.equal(observedAcceptance, true);
    assert.equal(f.backend.frameSubmissionSerial, 1);
    assert.equal(f.backend.frameActive, false);
    assert.equal(f.backend.currentFrameInputs, undefined);
    assert.equal(f.state.submits, 1);
    f.backend.setFrameInspection(undefined);
    f.backend.draw();
    assert.equal(f.backend.frameSubmissionSerial, 2);
    assert.equal(f.buffers[0]!.destroys, 1);
  } finally {
    f.backend.setFrameInspection(undefined);
    f.close();
  }
});

/** Invalidating a device revokes references and stops creation, while actual pending cleanup remains charged. */
test('managed device invalidation keeps live and retiring charges until existing owners clean up', async () => {
  const f = await _fixture();
  try {
    const manager = f.backend.initializeBufferManager({ budgetBytes: 64, maximumBackings: 3 });
    const live = _managedBacking(manager, 16);
    const retiring = _managedBacking(manager, 24);
    f.backend.beginFrame();
    manager.releaseBacking(retiring);
    f.backend.invalidateDevice();
    const lost = _backingStats(manager);
    assert.equal(lost.active, false);
    assert.equal(lost.backingBytes, 40);
    assert.equal(lost.retiringBackingBytes, 24);
    assert.equal(lost.deviceGeneration, 1);
    assert.equal(f.backend.deviceGeneration, 2);
    assert.equal(live.resource.resource, undefined);
    assert.equal(retiring.resource.resource, undefined);
    assert.equal(f.backend.resources.resourceCount, 0);
    assert.equal(f.buffers[0]!.destroys, 0);
    assert.equal(f.buffers[1]!.destroys, 0);
    assert.throws(() => manager.tryCreateBacking({ size: 1, usage: 128 }), /inactive/);
    manager.releaseBacking(live);
    assert.equal(_backingStats(manager).retiringBackingBytes, 40);
    f.backend.abortFrame();
    assert.equal(_backingStats(manager).budgetChargedBytes, 0);
    assert.equal(_backingStats(manager).retiringBackingCount, 0);
    assert.equal(f.buffers[0]!.destroys, 1);
    assert.equal(f.buffers[1]!.destroys, 1);
    f.backend.destroy();
    f.backend.destroy();
    assert.equal(_backingStats(manager).backingCount, 0);
    assert.equal(f.state.deviceDestroys, 1);
  } finally {
    f.close();
  }
});

/** Backend destruction already owns the native loops; no additional manager cleanup loop is required. */
test('Backend destroy settles unreleased managed backing and isolates ordinary and uniform budgets', async () => {
  const f = await _fixture();
  try {
    const manager = f.backend.initializeBufferManager({ budgetBytes: 32, maximumBackings: 2 });
    const ordinary = f.backend.createBufferResource({ size: 40, usage: 128 });
    const uniform = f.backend.createUniformBuffer(64, 'unmanaged uniform');
    const live = _managedBacking(manager, 16);
    const retiring = _managedBacking(manager, 16);
    assert.equal(_backingStats(manager).backingBytes, 32);
    assert.equal(f.backend.bufferCount, 4);
    f.backend.beginFrame();
    manager.releaseBacking(retiring);
    f.backend.releaseBufferResource(ordinary);
    f.backend.releaseUniformBuffer(uniform);
    assert.equal(_backingStats(manager).retiringBackingBytes, 16);
    f.backend.destroy();
    const final = _backingStats(manager);
    assert.equal(final.active, false);
    assert.equal(final.budgetChargedBytes, 0);
    assert.equal(final.backingCount, 0);
    assert.equal(final.retiringBackingCount, 0);
    assert.equal(final.pendingCreateCount, 0);
    assert.equal(final.peakBudgetChargedBytes, 32);
    assert.equal(live.resource.live, false);
    assert.equal(f.backend.resources.resourceCount, 0);
    assert.equal(f.backend.bufferCount, 0);
    for (const buffer of f.buffers) {
      assert.equal(buffer.destroys, 1);
    }
    f.backend.destroy();
    for (const buffer of f.buffers) {
      assert.equal(buffer.destroys, 1);
    }
    assert.throws(() => manager.releaseBacking(live), /retired|another manager/);
  } finally {
    f.close();
  }
});

/** Stable normal Backend frames perform their original work with no manager statistics scan or completion wait. */
test('stable Backend frames with managed backing retain one encoder and submit per draw', async (context) => {
  const f = await _fixture();
  try {
    const manager = f.backend.initializeBufferManager({ budgetBytes: 32, maximumBackings: 2 });
    const backing = _managedBacking(manager, 16);
    const before = _backingStats(manager);
    /** A frame-time statistics call would violate the manager's explicit diagnostic boundary. */
    const stats = context.mock.method(manager, 'readStatsInto', () => {
      throw new Error('Unexpected manager statistics scan during draw.');
    });
    /** A new GPU completion wait is forbidden in stable submission. */
    Object.assign(f.device.queue, {
      onSubmittedWorkDone(): never {
        throw new Error('Unexpected frame completion wait.');
      },
    });
    for (let frame = 0; frame < 8; frame++) {
      f.backend.draw();
    }
    stats.mock.restore();
    assert.equal(f.buffers.length, 1);
    assert.equal(f.state.encoders, 8);
    assert.equal(f.state.finishes, 8);
    assert.equal(f.state.submits, 8);
    assert.equal(f.backend.frameSubmissionSerial, 8);
    assert.deepEqual(_backingStats(manager), before);
    manager.releaseBacking(backing);
  } finally {
    f.close();
  }
});

const storagePoolProfile: GpuBufferPoolProfile = {
  label: 'Backend storage Pool',
  usage: 128,
  preferredBankBytes: 32,
  budgetBytes: 96,
  maximumAllocations: 8,
  allocationAlignment: 4,
  bindingMode: 'whole-bank',
};

/**
 * @private
 * @param pool Actual Backend-owned Pool.
 * @returns Complete caller-owned Pool diagnostics.
 */
function _poolStats(pool: GpuBufferPool): GpuBufferPoolStatistics {
  const target = {
    poolId: 0,
    active: false,
    effectiveBankBytes: 0,
    bankCount: 0,
    retiringBankCount: 0,
    backingBytes: 0,
    pendingCreateReservedBytes: 0,
    budgetChargedBytes: 0,
    retiringBackingBytes: 0,
    allocationCount: 0,
    requestedBytes: 0,
    reservedBytes: 0,
    pinnedAllocationCount: 0,
    totalFreeBytes: 0,
    largestFreeRangeBytes: 0,
    largestAllocatableBytes: 0,
  };
  pool.readStatsInto(target);
  return target;
}

/**
 * @private
 * @param pool Actual Backend-owned Pool.
 * @param byteLength Logical bytes.
 * @returns Its successful exact allocation identity.
 */
function _poolAllocation(pool: GpuBufferPool, byteLength: number): GpuBufferAllocation {
  const result = pool.tryAllocate(byteLength);
  assert.ok('slot' in result, JSON.stringify(result));
  return result;
}

/** Empty BANK retention is deliberate; explicit trim reuses the already accepted actual Backend destruction path. */
test('Pool free reuses a BANK and explicit immediate trim settles both real ledgers once', async () => {
  const f = await _fixture();
  try {
    const manager = f.backend.initializeBufferManager({ budgetBytes: 128, maximumBackings: 4 });
    const pool = manager.createPool(storagePoolProfile);
    const first = _poolAllocation(pool, 9);
    const resource = pool.prepareBinding(first).resource;
    pool.free(first);
    assert.equal(_poolStats(pool).bankCount, 1);
    assert.equal(_poolStats(pool).backingBytes, 32);
    assert.equal(f.buffers[0]!.destroys, 0);
    const next = _poolAllocation(pool, 9);
    assert.equal(next.generation, 2);
    assert.equal(pool.prepareBinding(next).resource, resource);
    assert.equal(f.buffers.length, 1);
    assert.throws(() => pool.destroy(), /live allocations/);
    pool.free(next);
    pool.trimEmptyBanks();
    pool.trimEmptyBanks();
    assert.equal(resource.resource, undefined);
    assert.equal(_poolStats(pool).backingBytes, 0);
    assert.equal(_poolStats(pool).bankCount, 0);
    assert.equal(_backingStats(manager).budgetChargedBytes, 0);
    assert.equal(f.buffers[0]!.destroys, 1);
    assert.equal(manager.poolCount, 1);
    pool.destroy();
    pool.destroy();
    assert.equal(manager.poolCount, 0);
  } finally {
    f.close();
  }
});

for (const operation of ['trim', 'destroy'] as const) {
  for (const settlement of ['submit', 'abort'] as const) {
    /** Actual encoder ownership holds BANK charges until the original transaction submits or discards. */
    test(`Pool ${operation} keeps BANK charged through actual ${settlement} settlement`, async () => {
      const f = await _fixture();
      try {
        const manager = f.backend.initializeBufferManager({ budgetBytes: 64, maximumBackings: 2 });
        const pool = manager.createPool({ ...storagePoolProfile, budgetBytes: 32 });
        const handle = _poolAllocation(pool, 32);
        const resource = pool.prepareBinding(handle).resource;
        pool.free(handle);
        f.backend.beginFrame();
        if (operation === 'trim') {
          pool.trimEmptyBanks();
          pool.trimEmptyBanks();
        } else {
          pool.destroy();
          pool.destroy();
        }
        const pending = _poolStats(pool);
        const parent = _backingStats(manager);
        assert.equal(resource.resource, undefined);
        assert.equal(pending.backingBytes, 32);
        assert.equal(pending.budgetChargedBytes, 32);
        assert.equal(pending.retiringBackingBytes, 32);
        assert.equal(pending.bankCount, 1);
        assert.equal(pending.retiringBankCount, 1);
        assert.equal(parent.retiringBackingBytes, 32);
        assert.equal(parent.budgetChargedBytes, 32);
        assert.equal(f.buffers[0]!.destroys, 0);
        assert.equal(manager.poolCount, operation === 'trim' ? 1 : 0);
        if (operation === 'trim') {
          assert.deepEqual(pool.tryAllocate(4), {
            reason: 'budget-exhausted',
            scope: 'pool',
            requestedBytes: 4,
            requiredBackingBytes: 32,
            remainingBytes: 0,
          });
        } else {
          assert.throws(() => pool.tryAllocate(4), /inactive/);
        }
        if (settlement === 'submit') {
          f.backend.endFrame();
        } else {
          f.backend.abortFrame();
        }
        assert.equal(_poolStats(pool).bankCount, 0);
        assert.equal(_poolStats(pool).budgetChargedBytes, 0);
        assert.equal(_poolStats(pool).retiringBankCount, 0);
        assert.equal(_backingStats(manager).budgetChargedBytes, 0);
        assert.equal(f.buffers[0]!.destroys, 1);
        assert.equal(f.backend.frameSubmissionSerial, settlement === 'submit' ? 1 : 0);
        if (operation === 'trim') {
          const reused = _poolAllocation(pool, 4);
          assert.equal(pool.prepareBinding(reused).bankId, 2);
          pool.free(reused);
          pool.destroy();
        }
      } finally {
        f.close();
      }
    });
  }
}

/** Ordinary Backend release is reachable outside Pool.free; invalidation must happen at the real retirement event. */
test('external Pool parent retirement stops publication and actual destruction revokes residual pinned handles', async () => {
  const f = await _fixture();
  try {
    const manager = f.backend.initializeBufferManager({ budgetBytes: 64, maximumBackings: 2 });
    const pool = manager.createPool(storagePoolProfile);
    const a = _poolAllocation(pool, 8);
    const b = _poolAllocation(pool, 8);
    const native = pool.prepareBinding(a).resource.resource!;
    pool.pin(a);
    pool.pin(b);
    f.backend.beginFrame();
    f.backend.releaseBufferResource(native);
    assert.equal(manager.poolCount, 0);
    assert.equal(_poolStats(pool).active, false);
    assert.equal(_poolStats(pool).allocationCount, 2);
    assert.equal(_poolStats(pool).retiringBackingBytes, 32);
    assert.throws(() => pool.tryAllocate(4), /inactive/);
    assert.throws(() => pool.pin(a), /inactive/);
    assert.throws(() => pool.prepareBinding(a), /inactive/);
    pool.unpin(a);
    assert.equal(pool.free(a), true);
    f.backend.abortFrame();
    assert.equal(_poolStats(pool).allocationCount, 0);
    assert.equal(_poolStats(pool).pinnedAllocationCount, 0);
    assert.equal(_poolStats(pool).reservedBytes, 0);
    assert.equal(_poolStats(pool).backingBytes, 0);
    assert.equal(_backingStats(manager).backingBytes, 0);
    assert.throws(() => pool.unpin(b), /stale|another Pool/);
    pool.destroy();
    assert.equal(f.buffers[0]!.destroys, 1);
  } finally {
    f.close();
  }
});

/** Invalid Pool close can revoke unusable records and retire other still-owned BANKs through the real Backend. */
test('invalid Pool destroy retires all owned parents without waiting or resurrecting old handles', async () => {
  const f = await _fixture();
  try {
    const manager = f.backend.initializeBufferManager({ budgetBytes: 96, maximumBackings: 3 });
    const pool = manager.createPool(storagePoolProfile);
    const first = _poolAllocation(pool, 32);
    const second = _poolAllocation(pool, 32);
    pool.pin(second);
    const parent = pool.prepareBinding(first).resource.resource!;
    f.backend.beginFrame();
    f.backend.releaseBufferResource(parent);
    pool.destroy();
    pool.destroy();
    assert.equal(manager.poolCount, 0);
    assert.equal(_poolStats(pool).allocationCount, 0);
    assert.equal(_poolStats(pool).retiringBackingBytes, 64);
    assert.equal(_backingStats(manager).budgetChargedBytes, 64);
    assert.equal(f.buffers[0]!.destroys, 0);
    assert.equal(f.buffers[1]!.destroys, 0);
    f.backend.abortFrame();
    assert.equal(_poolStats(pool).backingBytes, 0);
    assert.equal(_poolStats(pool).retiringBankCount, 0);
    assert.equal(_backingStats(manager).backingCount, 0);
    assert.throws(() => pool.free(second), /stale|another Pool/);
    assert.equal(f.buffers[0]!.destroys, 1);
    assert.equal(f.buffers[1]!.destroys, 1);
  } finally {
    f.close();
  }
});

/** Manager invalidation detaches empty registrations while preserving old-owner cleanup for retained backing. */
test('device invalidation detaches empty Pools and allows existing owner unpin/free/destroy cleanup', async () => {
  const f = await _fixture();
  try {
    const manager = f.backend.initializeBufferManager({ budgetBytes: 96, maximumBackings: 3 });
    const pool = manager.createPool(storagePoolProfile);
    const empty = manager.createPool(storagePoolProfile);
    const handle = _poolAllocation(pool, 9);
    pool.pin(handle);
    f.backend.invalidateDevice();
    assert.equal(manager.poolCount, 0);
    assert.equal(_poolStats(empty).active, false);
    assert.equal(_poolStats(pool).backingBytes, 32);
    assert.equal(_backingStats(manager).budgetChargedBytes, 32);
    assert.throws(() => pool.prepareBinding(handle), /inactive/);
    pool.unpin(handle);
    pool.free(handle);
    pool.destroy();
    empty.destroy();
    assert.equal(_poolStats(pool).bankCount, 0);
    assert.equal(_backingStats(manager).budgetChargedBytes, 0);
    assert.equal(f.buffers[0]!.destroys, 1);
  } finally {
    f.close();
  }
});

/** Native Backend destruction reaches Pool accounting through the protected production helper without extra loops. */
test('Backend destroy clears live Pool allocations, pins, budgets and empty registrations once', async () => {
  const f = await _fixture();
  try {
    const manager = f.backend.initializeBufferManager({ budgetBytes: 96, maximumBackings: 3 });
    const pool = manager.createPool(storagePoolProfile);
    const empty = manager.createPool(storagePoolProfile);
    const handle = _poolAllocation(pool, 9);
    pool.pin(handle);
    f.backend.destroy();
    f.backend.destroy();
    assert.equal(manager.poolCount, 0);
    assert.equal(_poolStats(empty).active, false);
    assert.equal(_poolStats(pool).active, false);
    assert.equal(_poolStats(pool).allocationCount, 0);
    assert.equal(_poolStats(pool).pinnedAllocationCount, 0);
    assert.equal(_poolStats(pool).backingBytes, 0);
    assert.equal(_backingStats(manager).budgetChargedBytes, 0);
    assert.equal(f.backend.resources.resourceCount, 0);
    assert.equal(f.buffers[0]!.destroys, 1);
    assert.throws(() => pool.free(handle), /stale|another Pool/);
    pool.destroy();
    empty.destroy();
  } finally {
    f.close();
  }
});

/** Partial creation failure is injected only at native create; both production pending ledgers unwind. */
test('real Backend native BANK creation failure leaves existing Pool resources and slot generation intact', async (context) => {
  const f = await _fixture();
  try {
    const manager = f.backend.initializeBufferManager({ budgetBytes: 128, maximumBackings: 4 });
    const pool = manager.createPool(storagePoolProfile);
    const a = _poolAllocation(pool, 32);
    const b = _poolAllocation(pool, 32);
    const failure = new Error('native third Pool BANK failed');
    const before = _poolStats(pool);
    /** Inject the real native boundary fault after checking both pre-native reservations. */
    const native = context.mock.method(f.device, 'createBuffer', () => {
      assert.equal(_poolStats(pool).pendingCreateReservedBytes, 32);
      assert.equal(_backingStats(manager).pendingCreateReservedBytes, 32);
      throw failure;
    });
    assert.throws(
      () => pool.tryAllocate(4),
      (error) => error === failure
    );
    native.mock.restore();
    assert.deepEqual(_poolStats(pool), before);
    assert.equal(_backingStats(manager).pendingCreateReservedBytes, 0);
    assert.equal(f.backend.resources.resourceCount, 2);
    assert.equal(f.buffers[0]!.destroys, 0);
    const retry = _poolAllocation(pool, 4);
    assert.equal(retry.slot, 2);
    assert.equal(retry.generation, 1);
    pool.free(a);
    pool.free(b);
    pool.free(retry);
    pool.destroy();
    assert.equal(_poolStats(pool).backingBytes, 0);
    assert.equal(_backingStats(manager).backingBytes, 0);
  } finally {
    f.close();
  }
});

/** Prepared windows can be retained without calling Pool/Manager preparation or diagnostics every frame. */
test('stable real Backend frames reuse prepared Pool resources with no create, scan, bind or completion wait', async (context) => {
  const f = await _fixture();
  try {
    const manager = f.backend.initializeBufferManager({ budgetBytes: 96, maximumBackings: 3 });
    const pool = manager.createPool(storagePoolProfile);
    const handle = _poolAllocation(pool, 9);
    const prepared = pool.prepareBinding(handle);
    const before = _poolStats(pool);
    /** Preparation/diagnostics are explicit cold boundaries; a stable draw calling them is a regression. */
    const prepare = context.mock.method(pool, 'prepareBinding', () => {
      throw new Error('Unexpected frame-time Pool preparation.');
    });
    const stats = context.mock.method(pool, 'readStatsInto', () => {
      throw new Error('Unexpected frame-time Pool scan.');
    });
    const create = context.mock.method(manager, 'tryCreatePoolBacking', () => {
      throw new Error('Unexpected frame-time BANK allocation.');
    });
    /** Reject a newly introduced completion wait at the native API seam. */
    Object.assign(f.device.queue, {
      onSubmittedWorkDone(): never {
        throw new Error('Unexpected stable-frame completion wait.');
      },
    });
    for (let frame = 0; frame < 8; frame++) {
      f.backend.draw();
    }
    prepare.mock.restore();
    stats.mock.restore();
    create.mock.restore();
    assert.equal(f.buffers.length, 1);
    assert.equal(f.state.encoders, 8);
    assert.equal(f.state.submits, 8);
    assert.equal(f.backend.bindGroups.getStats().createCount, 0);
    assert.equal(prepared.resource.resource, f.backend.resources.resolve(prepared.resource).resource);
    assert.deepEqual(_poolStats(pool), before);
    pool.free(handle);
    pool.destroy();
  } finally {
    f.close();
  }
});
