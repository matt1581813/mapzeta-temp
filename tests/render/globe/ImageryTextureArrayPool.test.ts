import { it } from 'node:test';
import assert from 'node:assert/strict';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { ImageryTextureArrayPool } from '../../../src/render/globe/imagery/ImageryTextureArrayPool.js';

/** A raw and sRGB source keep independent data layers but may share a compatible native RGBA8 storage bank. */
it('compatible storage keeps distinct raw and sRGB layers/views in one physical bank', async () => {
  const f = await fixture(128);
  const a = f.source().source;
  const b = f.source({ format: 'rgba8unorm-srgb' }).source;
  const resolution = f.pool.resolveBatch([a, b]);
  const left = f.pool.getResidency(a)!;
  const right = f.pool.getResidency(b)!;
  assert.equal(f.pool.statistics.banks, 1);
  assert.equal(f.pool.statistics.allocatedBytes, 128);
  assert.equal(f.pool.statistics.residentLayers, 2);
  assert.equal(left.bank.texture, right.bank.texture);
  assert.notEqual(left.layer, right.layer);
  assert.notEqual(left.bank, right.bank);
  assert.notEqual(left.bank.view, right.bank.view);
  assert.equal(left.bank.format, 'rgba8unorm');
  assert.equal(right.bank.format, 'rgba8unorm-srgb');
  assert.equal(resolution.banks.length, 2);
  assert.deepEqual(resolution.slots, [0, 1]);
  assert.equal(f.native.samplerCreates, 1);
  f.close();
});

/** Mirrors the failed1536raw/673free-linear category boundary without any inactive or unpinned data to discard. */
it('compatible storage admits raw into remaining sRGB-bank capacity while all old layers stay pinned', async () => {
  const f = await fixture(256);
  const a = f.source().source;
  const b = f.source().source;
  const c = f.source({ format: 'rgba8unorm-srgb' }).source;
  const d = f.source().source;
  f.pool.retainBatch([a, b]);
  f.pool.retainBatch([c]);
  const pinned = [f.pool.getResidency(a), f.pool.getResidency(b), f.pool.getResidency(c)];
  assert.equal(f.pool.statistics.residentLayers, 3);
  assert.equal(f.pool.releaseUnusedResidencies(), 0);
  f.pool.retainBatch([d]);
  assert.equal(f.pool.statistics.banks, 2);
  assert.equal(f.pool.statistics.allocatedBytes, 256);
  assert.equal(f.pool.statistics.residentLayers, 4);
  assert.equal(f.pool.getResidency(c)!.bank.texture, f.pool.getResidency(d)!.bank.texture);
  assert.deepEqual([f.pool.getResidency(a), f.pool.getResidency(b), f.pool.getResidency(c)], pinned);
  f.pool.releaseBatch([a, b]);
  f.pool.releaseBatch([c]);
  f.pool.releaseBatch([d]);
  f.close();
});

/** Compatible storage must copy all distinct original mip chains without merging their layer addresses or data roles. */
it('compatible storage copies every raw and sRGB mip into different layers of the same native texture', async () => {
  const f = await fixture(168);
  const a = f.source({ mips: 3 });
  const b = f.source({ mips: 3, format: 'rgba8unorm-srgb' });
  await f.pool.ensureResident([a.source, b.source]);
  const left = f.pool.getResidency(a.source)!;
  const right = f.pool.getResidency(b.source)!;
  const copies = f.native.encoders[0]!.copies;
  assert.equal(copies.length, 6);
  assert.equal(f.pool.statistics.copySubmissions, 1);
  assert.equal(left.bank.texture, right.bank.texture);
  assert.notEqual(left.layer, right.layer);
  assert.deepEqual(
    copies.map((copy) => [
      copy.source.texture,
      copy.source.mipLevel,
      copy.destination.texture,
      copy.destination.mipLevel,
      (copy.destination.origin as GPUOrigin3DDict).z,
    ]),
    [0, 1, 2]
      .map((level) => [a.texture, level, left.bank.texture, level, left.layer])
      .concat([0, 1, 2].map((level) => [b.texture, level, right.bank.texture, level, right.layer]))
  );
  f.close();
});

/** Removing one source keeps the opposite view/layer live and cached;the shared native parent retires only once. */
it('compatible storage reuses both cached views and releases the shared bank once', async () => {
  const f = await fixture(128);
  const a = f.source().source;
  const b = f.source({ format: 'rgba8unorm-srgb' }).source;
  f.pool.resolveBatch([a, b]);
  const before = f.native.views.length;
  const right = f.pool.getResidency(b)!;
  const old = f.pool.getResidency(a)!;
  f.pool.releaseSource(a);
  const c = f.source().source;
  for (let index = 0; index < 100; index++) {
    f.pool.resolveBatch([c, b]);
  }
  assert.equal(f.native.views.length, before);
  assert.equal(f.pool.getResidency(c)!.layer, old.layer);
  assert.equal(f.pool.getResidency(b), right);
  assert.equal(old.released, true);
  const destroyed = f.native.textureDestroys;
  f.pool.destroy();
  assert.equal(f.native.textureDestroys, destroyed + 1);
  f.backend.destroy();
});

/** A failing alias view does not consume a free slot,allocate another physical bank,or revoke the existing view. */
it('compatible storage preserves the parent and free slot on second-view native failure', async () => {
  const f = await fixture(128);
  const a = f.source().source;
  const b = f.source({ format: 'rgba8unorm-srgb' }).source;
  f.pool.resolveBatch([a]);
  const parent = f.pool.getResidency(a)!.bank.texture;
  const creates = f.native.textureCreates;
  f.native.failView = true;
  assert.throws(() => f.pool.resolveBatch([b]), /failure/);
  assert.equal(f.native.textureCreates, creates);
  assert.equal(f.pool.statistics.residentLayers, 1);
  assert.equal(f.pool.getResidency(b), undefined);
  assert.equal(f.backend.hasTextureResource(parent), true);
  f.native.failView = false;
  f.pool.resolveBatch([b]);
  assert.equal(f.pool.getResidency(b)!.bank.texture, parent);
  assert.equal(f.pool.statistics.residentLayers, 2);
  f.close();
});

interface CopyCall {
  source: GPUTexelCopyTextureInfo;
  destination: GPUTexelCopyTextureInfo;
  size: GPUExtent3D;
}
/** External encoder only records native calls; it implements no admission, bank or resource-lifetime behavior. */
class NativeEncoder {
  readonly copies: CopyCall[] = [];
  /** Native initialization probe may open/end a pass without submitting;array copy assertions remain separate. */
  beginRenderPass(): GPURenderPassEncoder {
    return { end() {} } as GPURenderPassEncoder;
  }
  copyTextureToTexture(
    source: GPUTexelCopyTextureInfo,
    destination: GPUTexelCopyTextureInfo,
    size: GPUExtent3D
  ): void {
    this.copies.push({ source, destination, size });
  }
  finish(): GPUCommandBuffer {
    return { copies: this.copies } as unknown as GPUCommandBuffer;
  }
}
/** Fake native port for the actual Backend and production array-pool implementation. */
class NativeDevice {
  readonly limits = { maxTextureArrayLayers: 2, maxTextureDimension2D: 8192 };
  readonly encoders: NativeEncoder[] = [];
  readonly submitted: GPUCommandBuffer[][] = [];
  readonly views: GPUTextureViewDescriptor[] = [];
  textureCreates = 0;
  textureDestroys = 0;
  samplerCreates = 0;
  failSubmit = false;
  failView = false;
  failSampler = false;
  readonly queue = {
    submit: (commands: GPUCommandBuffer[]): void => {
      if (this.failSubmit) {
        throw new Error('injected native submission failure');
      }
      this.submitted.push(commands.slice());
    },
  };
  /** Record native texture metadata and destruction, without allocating or emulating array pixels. */
  createTexture(descriptor: GPUTextureDescriptor): GPUTexture {
    this.textureCreates++;
    const size = descriptor.size as GPUExtent3DDict;
    const texture = {
      width: size.width,
      height: size.height ?? 1,
      depthOrArrayLayers: size.depthOrArrayLayers ?? 1,
      mipLevelCount: descriptor.mipLevelCount ?? 1,
      sampleCount: descriptor.sampleCount ?? 1,
      dimension: descriptor.dimension ?? '2d',
      format: descriptor.format,
      usage: descriptor.usage,
      createView: (view: GPUTextureViewDescriptor = {}): GPUTextureView => {
        if (this.failView) {
          throw new Error('injected array view failure');
        }
        this.views.push(view);
        return { texture, view } as unknown as GPUTextureView;
      },
      destroy: (): void => {
        this.textureDestroys++;
      },
    };
    return texture as unknown as GPUTexture;
  }
  /** Return a native sampler boundary record; the real registry owns its identity. */
  createSampler(descriptor: GPUSamplerDescriptor): GPUSampler {
    if (this.failSampler) {
      throw new Error('injected sampler failure');
    }
    this.samplerCreates++;
    return { descriptor } as unknown as GPUSampler;
  }
  /** Record only native encoder creation and commands. */
  createCommandEncoder(): GPUCommandEncoder {
    const encoder = new NativeEncoder();
    this.encoders.push(encoder);
    return encoder as unknown as GPUCommandEncoder;
  }
  /** Native device teardown has no algorithm in this fixture. */
  destroy(): void {}
}
/** Build actual GPU owners with two-layer banks and the original three-bank, 384-byte CPU budget. */
async function fixture(maximumBytes = 384) {
  const native = new NativeDevice();
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      gpu: {
        requestAdapter: async () => ({
          info: { vendor: 'native-boundary-fixture' },
          requestDevice: async () => native,
        }),
        getPreferredCanvasFormat: () => 'rgba8unorm',
      },
    },
  });
  Object.assign(globalThis, {
    GPUTextureUsage: {
      COPY_SRC: 1,
      COPY_DST: 2,
      TEXTURE_BINDING: 4,
      STORAGE_BINDING: 8,
      RENDER_ATTACHMENT: 16,
    },
  });
  const canvas = {
    width: 4,
    height: 4,
    getContext() {
      return { configure() {}, unconfigure() {} };
    },
  } as unknown as OffscreenCanvas;
  const backend = await WebGPUBackend.create(
    canvas,
    { width: 4, height: 4, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  assert.equal(native.textureCreates, 1);
  assert.equal(native.textureDestroys, 1);
  assert.equal(native.submitted.length, 0);
  native.textureCreates = 0;
  native.textureDestroys = 0;
  native.encoders.length = 0;
  const pool = new ImageryTextureArrayPool({ backend, maximumBytes });
  return {
    native,
    backend,
    pool,
    /** Register a caller-owned native source once, before batch admission. */
    source(
      options: {
        size?: number;
        mips?: number;
        format?: GPUTextureFormat;
        sampler?: GPUSamplerDescriptor;
      } = {}
    ) {
      const texture = backend.createTextureResource({
        size: { width: options.size ?? 4, height: options.size ?? 4, depthOrArrayLayers: 1 },
        mipLevelCount: options.mips ?? 1,
        format: options.format ?? 'rgba8unorm',
        usage: 5,
      });
      return {
        texture,
        source: pool.registerSource({
          texture,
          sampler: options.sampler ?? { minFilter: 'linear', magFilter: 'linear' },
        }),
      };
    },
    /** Close the pool before the Backend and its caller-owned source textures. */
    close() {
      pool.destroy();
      backend.destroy();
    },
  };
}

it('original array admission: a third-bank split consumes no duplicate capacity needed by a newcomer', async () => {
  const f = await fixture();
  const owners = Array.from({ length: 6 }, () => f.source().source);
  for (const owner of owners) {
    f.pool.resolveBatch([owner]);
  }
  assert.equal(f.pool.statistics.banks, 3);
  f.pool.releaseSource(owners[3]!);
  const used = f.pool.statistics.residentLayers;
  const batch = f.pool.beginBatch();
  assert.equal(f.pool.admit(owners[2]!, batch), true);
  assert.equal(f.pool.admit(owners[4]!, batch), true);
  assert.equal(f.pool.admit(owners[0]!, batch), false);
  assert.equal(batch.residencies.length, 2);
  assert.equal(f.pool.statistics.residentLayers, used);
  const first = f.pool.getResidency(owners[0]!);
  f.pool.commitBatch([owners[2]!, owners[4]!], batch);
  const next = f.pool.beginBatch();
  assert.equal(f.pool.admit(owners[0]!, next), true);
  const newcomer = f.source().source;
  assert.equal(f.pool.admit(newcomer, next), true);
  f.pool.commitBatch([owners[0]!, newcomer], next);
  assert.equal(f.pool.getResidency(owners[0]!), first);
  assert.equal(f.pool.statistics.duplicateLayers, 0);
  assert.equal(f.pool.statistics.residentLayers, 6);
  assert.equal(f.pool.statistics.allocatedBytes, 384);
  f.close();
});
it('array batch: rejected third-bank admission preserves exact slots/layers and reserves its sole later layer', async () => {
  const f = await fixture(2048);
  const a = f.source().source;
  const b = f.source({ sampler: { minFilter: 'nearest' } }).source;
  const c = f.source({ size: 2 }).source;
  const batch = f.pool.beginBatch();
  assert.equal(f.pool.admit(a, batch), true);
  assert.equal(f.pool.admit(b, batch), true);
  const slots = batch.slots.slice();
  const layers = batch.layers.slice();
  assert.equal(f.pool.admit(c, batch), false);
  assert.deepEqual(batch.slots, slots);
  assert.deepEqual(batch.layers, layers);
  assert.equal(batch.banks.length, 2);
  assert.equal(batch.residencies.length, 2);
  assert.ok(f.pool.getResidency(c));
  assert.ok(!batch.banks.includes(f.pool.getResidency(c)!.bank));
  f.close();
});
it('array memo: later admissions keep the same live resolution and allocate no new native object', async () => {
  const f = await fixture();
  const sources = [f.source().source, f.source().source];
  const first = f.pool.resolveBatch(sources);
  const creates = f.native.textureCreates;
  const samplers = f.native.samplerCreates;
  const views = f.native.views.length;
  for (let i = 0; i < 100; i++) {
    assert.equal(f.pool.resolveBatch(sources), first);
  }
  assert.equal(f.native.textureCreates, creates);
  assert.equal(f.native.samplerCreates, samplers);
  assert.equal(f.native.views.length, views);
  assert.ok(Object.isFrozen(first));
  assert.ok(Object.isFrozen(first.slots));
  f.close();
});
it('array layer: release/reuse preserves neighbour and marks the old resolution unusable', async () => {
  const f = await fixture();
  const a = f.source().source;
  const b = f.source().source;
  const first = f.pool.resolveBatch([a, b]);
  const old = f.pool.getResidency(a)!;
  f.pool.releaseSource(a);
  const c = f.source().source;
  const next = f.pool.resolveBatch([c, b]);
  assert.equal(next.banks[0], first.banks[0]);
  assert.equal(next.layers[0], old.layer);
  assert.equal(next.layers[1], first.layers[1]);
  assert.equal(old.released, true);
  assert.throws(() => f.pool.resolveBatch([a, b]), /retired|foreign/);
  f.close();
});
it('array categories: equivalent sampler defaults/order share a bank; actual filter/format/mip differences do not', async () => {
  const f = await fixture(4096);
  const a = f.source({ sampler: { minFilter: 'linear', magFilter: 'linear' } }).source;
  const b = f.source({
    sampler: { magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge' },
  }).source;
  assert.equal(f.pool.resolveBatch([a, b]).banks.length, 1);
  const bank = f.pool.getResidency(a)!.bank;
  for (const option of [
    { sampler: { minFilter: 'nearest' as GPUFilterMode } },
    { format: 'rgba8unorm-srgb' as GPUTextureFormat },
    { mips: 2 },
  ]) {
    const source = f.source(option).source;
    f.pool.resolveBatch([source]);
    assert.notEqual(f.pool.getResidency(source)!.bank, bank);
  }
  f.close();
});
it('array budget: no partial native bank is allocated beyond the configured bytes', async () => {
  const f = await fixture(128);
  const a = f.source().source;
  const b = f.source().source;
  const c = f.source().source;
  f.pool.resolveBatch([a, b]);
  const count = f.native.textureCreates;
  assert.throws(() => f.pool.resolveBatch([c]), /two banks|budget/);
  assert.equal(f.native.textureCreates, count);
  assert.equal(f.pool.statistics.banks, 1);
  assert.equal(f.pool.statistics.allocatedBytes, 128);
  assert.equal(f.pool.statistics.residentLayers, 2);
  assert.equal(f.pool.statistics.reservationFailures, 1);
  f.close();
});
it('array copies: concurrent sources coalesce, copy all original mips in order and become ready after one accepted submit', async () => {
  const f = await fixture(4096);
  const a = f.source({ mips: 3 }).source;
  const b = f.source({ mips: 3 }).source;
  await Promise.all([f.pool.ensureResident([a]), f.pool.ensureResident([b])]);
  assert.equal(f.pool.statistics.copySubmissions, 1);
  assert.equal(f.pool.statistics.copiedLayers, 2);
  assert.equal(f.native.encoders.length, 1);
  assert.equal(f.native.encoders[0]!.copies.length, 6);
  assert.deepEqual(
    f.native.encoders[0]!.copies.slice(0, 3).map((copy) => [
      copy.source.mipLevel,
      copy.destination.mipLevel,
      copy.size,
    ]),
    [
      [0, 0, { width: 4, height: 4, depthOrArrayLayers: 1 }],
      [1, 1, { width: 2, height: 2, depthOrArrayLayers: 1 }],
      [2, 2, { width: 1, height: 1, depthOrArrayLayers: 1 }],
    ]
  );
  assert.equal(f.pool.getResidency(a)!.state, 'ready');
  assert.equal(f.backend.frameSubmissionSerial, 0);
  await f.pool.ensureResident([a, b]);
  assert.equal(f.pool.statistics.copySubmissions, 1);
  f.close();
});
it('array lifetime: releasing a queued source prevents copying to its layer and permits reuse', async () => {
  const f = await fixture();
  const a = f.source().source;
  const pending = f.pool.ensureResident([a]);
  f.pool.releaseSource(a);
  await assert.rejects(pending, /retired|copied/);
  assert.equal(f.pool.statistics.copySubmissions, 0);
  const b = f.source().source;
  await f.pool.ensureResident([b]);
  assert.equal(f.pool.statistics.banks, 1);
  assert.equal(f.pool.statistics.copiedLayers, 1);
  f.close();
});
it('array submission failure: preserve reserved ownership, then retry without an extra native layer', async () => {
  const f = await fixture();
  const a = f.source().source;
  f.native.failSubmit = true;
  await assert.rejects(f.pool.ensureResident([a]), /submission failure/);
  const first = f.pool.getResidency(a)!;
  assert.equal(first.state, 'reserved');
  assert.equal(f.pool.statistics.copySubmissions, 0);
  f.native.failSubmit = false;
  await f.pool.ensureResident([a]);
  assert.equal(f.pool.getResidency(a), first);
  assert.equal(first.state, 'ready');
  assert.equal(f.pool.statistics.copiedLayers, 1);
  f.close();
});
it('array actual frame: copy defers while encoder/resource borrows are open and resumes after real submission', async () => {
  const f = await fixture();
  const a = f.source().source;
  f.backend.beginFrame();
  let settled = false;
  const pending = f.pool.ensureResident([a]).then(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false);
  assert.equal(f.pool.statistics.copySubmissions, 0);
  f.backend.endFrame();
  await pending;
  assert.equal(f.pool.statistics.copySubmissions, 1);
  assert.equal(f.backend.frameSubmissionSerial, 1);
  f.close();
});
it('array actual frame: abort also releases the submission boundary without pretending a rendered frame was submitted', async () => {
  const f = await fixture();
  const a = f.source().source;
  f.backend.beginFrame();
  const pending = f.pool.ensureResident([a]);
  await Promise.resolve();
  f.backend.abortFrame();
  await pending;
  assert.equal(f.pool.statistics.copiedLayers, 1);
  assert.equal(f.backend.frameSubmissionSerial, 0);
  f.close();
});
it('array destruction: queued work rejects and its bank/sampler ownership returns to caller-only counts', async () => {
  const f = await fixture();
  const a = f.source().source;
  const pending = f.pool.ensureResident([a]);
  f.pool.destroy();
  await assert.rejects(pending, /retired|copied/);
  assert.equal(f.backend.textureCount, 1);
  assert.equal(f.backend.resources.resourceCount, 0);
  assert.equal(f.pool.sourceCount, 0);
  f.pool.destroy();
  f.backend.destroy();
});
it('array generation: real device invalidation rejects pending copies instead of publishing stale banks', async () => {
  const f = await fixture();
  const a = f.source().source;
  const pending = f.pool.ensureResident([a]);
  f.backend.invalidateDevice();
  await assert.rejects(pending, /retired|generation|copied/);
  assert.equal(f.pool.statistics.copySubmissions, 0);
  assert.throws(() => f.pool.resolveBatch([a]), /retired|generation/);
  f.close();
});
it('array creation failure: a failed native view/sampler releases the partial bank and leaves admission retryable', async () => {
  for (const port of ['failView', 'failSampler'] as const) {
    const f = await fixture();
    const a = f.source().source;
    f.native[port] = true;
    assert.throws(() => f.pool.resolveBatch([a]), /failure/);
    assert.equal(f.backend.textureCount, 1);
    assert.equal(f.backend.resources.resourceCount, 0);
    assert.equal(f.pool.statistics.banks, 0);
    assert.equal(f.pool.statistics.residentLayers, 0);
    f.native[port] = false;
    f.pool.resolveBatch([a]);
    assert.equal(f.pool.statistics.banks, 1);
    f.close();
  }
});
it('array registration: reject incompatible or retired native sources at preparation entry', async () => {
  const f = await fixture();
  const texture = f.backend.createTextureResource({
    size: { width: 4, height: 4, depthOrArrayLayers: 1 },
    format: 'rgba8unorm',
    usage: 4,
  });
  assert.throws(() => f.pool.registerSource({ texture, sampler: {} }), /COPY_SRC/);
  f.backend.releaseTextureResource(texture);
  assert.throws(() => f.pool.registerSource({ texture, sampler: {} }), /retired|foreign/);
  assert.throws(() => f.source({ format: 'bgra8unorm' }), /format/);
  assert.throws(() => new ImageryTextureArrayPool({ backend: f.backend, maximumBytes: -1 }), /maximumBytes/);
  const current = f.source().source;
  const foreign = new ImageryTextureArrayPool({ backend: f.backend, maximumBytes: 128 });
  assert.throws(() => foreign.resolveBatch([current]), /foreign/);
  foreign.destroy();
  f.close();
});
it('array memo retention: pinned resolution survives more than 512 idle records, then unpinned records remain bounded', async () => {
  const f = await fixture(128);
  const a = f.source().source;
  const b = f.source().source;
  const pair = [a, b];
  const first = f.pool.resolveBatch(pair);
  f.pool.retainBatch(pair);
  for (let count = 1; count <= 520; count++) {
    f.pool.resolveBatch(Array.from({ length: count }, () => a));
  }
  assert.equal(f.pool.idleResolutionCount, 512);
  assert.equal(f.pool.resolveBatch(pair), first);
  f.pool.releaseBatch(pair);
  assert.equal(f.pool.idleResolutionCount, 512);
  f.close();
});

/** Real array pressure must preserve live slots while source pixels remain independently cached. */
it('array pressure reclaims only unretained residencies and reuses existing bank storage', async () => {
  const f = await fixture(128);
  const a = f.source().source;
  const b = f.source().source;
  const c = f.source().source;
  f.pool.resolveBatch([a]);
  f.pool.retainBatch([a]);
  f.pool.resolveBatch([b]);
  const pinned = f.pool.getResidency(a);
  const idle = f.pool.getResidency(b)!;
  assert.throws(() => f.pool.resolveBatch([c]), /two banks|budget/);
  assert.equal(f.pool.releaseUnusedResidencies(), 1);
  assert.equal(f.pool.sourceCount, 3);
  assert.equal(idle.released, true);
  assert.equal(f.pool.getResidency(b), undefined);
  assert.equal(f.pool.getResidency(a), pinned);
  f.pool.resolveBatch([c]);
  await f.pool.ensureResident([c]);
  assert.equal(f.pool.statistics.banks, 1);
  assert.equal(f.pool.statistics.allocatedBytes, 128);
  assert.equal(f.pool.getResidency(c)!.layer, idle.layer);
  assert.equal(f.pool.getResidency(a), pinned);
  f.pool.releaseBatch([a]);
  f.close();
});
/** One source may be held by several ordered batches, including duplicate entries. */
it('array pressure protects every retained batch until its last independent release', async () => {
  const f = await fixture(256);
  const a = f.source().source;
  const b = f.source().source;
  const c = f.source().source;
  f.pool.retainBatch([a, a]);
  f.pool.retainBatch([a, b]);
  const pinned = f.pool.getResidency(a);
  f.pool.resolveBatch([c]);
  assert.equal(f.pool.releaseUnusedResidencies(), 1);
  f.pool.releaseBatch([a, a]);
  assert.equal(f.pool.releaseUnusedResidencies(), 0);
  assert.equal(f.pool.getResidency(a), pinned);
  f.pool.releaseBatch([a, b]);
  assert.equal(f.pool.releaseUnusedResidencies(), 2);
  assert.equal(f.pool.statistics.residentLayers, 0);
  assert.equal(f.pool.sourceCount, 3);
  f.pool.resolveBatch([a]);
  assert.equal(f.pool.statistics.banks, 2);
  f.close();
});
/** Public ensureResident also owns an unfinished native copy without a draw retain. */
it('array pressure leaves an unretained queued copy alive until actual queue acceptance', async () => {
  const f = await fixture(128);
  const a = f.source().source;
  const b = f.source().source;
  const pending = f.pool.ensureResident([a]);
  const queued = f.pool.getResidency(a)!;
  f.pool.resolveBatch([b]);
  assert.equal(queued.state, 'queued');
  assert.equal(f.pool.releaseUnusedResidencies(), 1);
  assert.equal(f.pool.getResidency(a), queued);
  assert.equal(queued.released, false);
  await pending;
  assert.equal(queued.state, 'ready');
  assert.equal(f.pool.releaseUnusedResidencies(), 1);
  assert.equal(f.pool.statistics.residentLayers, 0);
  f.close();
});
