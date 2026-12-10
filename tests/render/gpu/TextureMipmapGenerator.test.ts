import assert from 'node:assert/strict';
import { it } from 'node:test';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { TextureMipmapGenerator } from '../../../src/render/gpu/textures/TextureMipmapGenerator.js';

/** Only the external GPU entry points are simulated; Backend, registry, shader/pipeline/binding caches and mipmap code are production classes. */
class NativeDevice {
  readonly limits = {
    maxTextureDimension2D: 8192,
    maxBindGroups: 4,
    minUniformBufferOffsetAlignment: 256,
    minStorageBufferOffsetAlignment: 256,
    maxUniformBufferBindingSize: 65536,
  };
  readonly features = new Set<string>();
  submits = 0;
  shaderCreates = 0;
  textureDestroys = 0;
  readonly views: { texture: GPUTexture; descriptor: GPUTextureViewDescriptor }[] = [];
  readonly encoders: NativeEncoder[] = [];
  shaderGate: ReturnType<typeof gate> | undefined;
  bindingGate: ReturnType<typeof gate> | undefined;
  pipelineGate: ReturnType<typeof gate> | undefined;
  failViewLevel: number | undefined;
  private _material = false;
  readonly queue = {
    writeBuffer() {},
    submit: () => {
      this.submits++;
    },
  };
  /** Layout scopes report no error;binding holds use afterBindGroup at the Backend boundary, never a replacement for product lifetime logic. */
  pushErrorScope(): void {}
  async popErrorScope(): Promise<null> {
    return null;
  }
  /** Hold only the real mip material binding after Backend creation returns;the product's own await is the cancellation boundary. */
  async afterBindGroup(): Promise<void> {
    if (this._material && this.bindingGate !== undefined) {
      this._material = false;
      const pause = this.bindingGate;
      pause.started.resolve();
      await pause.finish.promise;
    }
  }
  /** A native module is an opaque result; real WGSL correctness is separately verified by the retained hardware specs. */
  createShaderModule(): GPUShaderModule {
    this.shaderCreates++;
    return {
      getCompilationInfo: async () => {
        if (this.shaderGate !== undefined) {
          const pause = this.shaderGate;
          pause.started.resolve();
          await pause.finish.promise;
        }
        return { messages: [] };
      },
    } as unknown as GPUShaderModule;
  }
  createBindGroupLayout(descriptor: GPUBindGroupLayoutDescriptor): GPUBindGroupLayout {
    return { descriptor } as unknown as GPUBindGroupLayout;
  }
  createPipelineLayout(descriptor: GPUPipelineLayoutDescriptor): GPUPipelineLayout {
    return { descriptor } as unknown as GPUPipelineLayout;
  }
  async createRenderPipelineAsync(): Promise<GPURenderPipeline> {
    if (this.pipelineGate !== undefined) {
      const pause = this.pipelineGate;
      pause.started.resolve();
      await pause.finish.promise;
    }
    return {} as GPURenderPipeline;
  }
  createBindGroup(descriptor: GPUBindGroupDescriptor): GPUBindGroup {
    this._material = Array.from(descriptor.entries).length > 0;
    return { descriptor } as unknown as GPUBindGroup;
  }
  createSampler(): GPUSampler {
    return {} as GPUSampler;
  }
  createBuffer(descriptor: GPUBufferDescriptor): GPUBuffer {
    return { size: descriptor.size, usage: descriptor.usage, destroy() {} } as GPUBuffer;
  }
  /** Preserve native metadata and record only actual external view/destroy calls. */
  createTexture(descriptor: GPUTextureDescriptor): GPUTexture {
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
      createView: (view: GPUTextureViewDescriptor = {}) => {
        if (view.baseMipLevel === this.failViewLevel) {
          throw new Error('injected output view failure');
        }
        this.views.push({ texture: texture as GPUTexture, descriptor: view });
        return { texture, descriptor: view } as unknown as GPUTextureView;
      },
      destroy: () => {
        this.textureDestroys++;
      },
    };
    return texture as GPUTexture;
  }
  createCommandEncoder(): GPUCommandEncoder {
    const encoder = new NativeEncoder();
    this.encoders.push(encoder);
    return encoder as unknown as GPUCommandEncoder;
  }
  destroy(): void {}
}
/** Native encoder records actual submitted descriptors; it does not implement mip selection or lifecycle. */
class NativeEncoder {
  readonly passes: GPURenderPassDescriptor[] = [];
  beginRenderPass(descriptor: GPURenderPassDescriptor): GPURenderPassEncoder {
    this.passes.push(descriptor);
    return {
      setPipeline() {},
      setBindGroup() {},
      setVertexBuffer() {},
      draw() {},
      end() {},
    } as unknown as GPURenderPassEncoder;
  }
  finish(): GPUCommandBuffer {
    return {} as GPUCommandBuffer;
  }
}
/** Controlled native completion, with a distinct started event instead of guessed delays. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
/** Two native-boundary milestones let a real consumer cancel/retire while compilation is actually pending. */
function gate() {
  return { started: deferred(), finish: deferred() };
}
/** Actual Backend construction through a fake external navigator/device/context boundary. */
async function fixture() {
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
    GPUBufferUsage: { COPY_DST: 8, VERTEX: 32 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  });
  const canvas = {
    width: 8,
    height: 8,
    getContext() {
      return { configure() {}, unconfigure() {} };
    },
  } as unknown as OffscreenCanvas;
  const backend = await WebGPUBackend.create(
    canvas,
    { width: 8, height: 8, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  {
    const create = backend.createBindGroup.bind(backend);
    backend.createBindGroup = async (descriptor) => {
      const group = await create(descriptor);
      await native.afterBindGroup();
      return group;
    };
  }
  assert.equal(native.textureDestroys, 1);
  assert.equal(native.submits, 0);
  native.textureDestroys = 0;
  native.encoders.length = 0;
  const generator = new TextureMipmapGenerator(backend);
  return {
    native,
    backend,
    generator,
    texture(patch: Partial<GPUTextureDescriptor> = {}) {
      return backend.createTextureResource({
        size: { width: 4, height: 4, depthOrArrayLayers: 1 },
        format: 'rgba8unorm',
        usage: 20,
        mipLevelCount: 3,
        ...patch,
      });
    },
    close() {
      generator.destroy();
      backend.destroy();
    },
  };
}

it('original mipmap 1: one level creates no shader resources or auxiliary submit', async () => {
  const f = await fixture();
  const texture = f.texture({ mipLevelCount: 1 });
  const prepared = await f.generator.prepare({ texture });
  assert.equal(prepared.passCount, 0);
  assert.equal(f.native.shaderCreates, 0);
  assert.equal(f.native.submits, 0);
  assert.equal(f.generator.release(prepared), true);
  assert.equal(f.generator.release(prepared), false);
  f.close();
});
it('original mipmap 2: mip order and native views are reused across preparations', async () => {
  const f = await fixture();
  const texture = f.texture();
  const first = await f.generator.prepare({ texture });
  const encoder = f.native.createCommandEncoder();
  f.generator.encode(first, encoder);
  assert.deepEqual(
    f.native.views.map((view) => view.descriptor.baseMipLevel),
    [0, 1, 2]
  );
  assert.equal(first.passCount, 2);
  f.generator.release(first);
  const second = await f.generator.prepare({ texture });
  assert.equal(f.native.views.length, 3);
  assert.equal(second.passCount, 2);
  f.generator.release(second);
  f.close();
});
it('original mipmap 3: concurrent preparations query/register views without duplicate native creation', async () => {
  const f = await fixture();
  const texture = f.texture();
  const handles = await Promise.all([f.generator.prepare({ texture }), f.generator.prepare({ texture })]);
  assert.equal(f.native.views.length, 3);
  for (const handle of handles) {
    f.generator.release(handle);
  }
  assert.equal(f.native.textureDestroys, 0);
  f.close();
});
it('original mipmap 4: prepared work encodes once and does not own the caller texture', async () => {
  const f = await fixture();
  const texture = f.texture();
  const prepared = await f.generator.prepare({ texture });
  const encoder = f.native.createCommandEncoder();
  f.generator.encode(prepared, encoder);
  assert.throws(() => f.generator.encode(prepared, encoder), /encoded/);
  f.generator.release(prepared);
  assert.equal(f.native.textureDestroys, 0);
  f.close();
});
it('reusable mipmap receipt: encodes once per regeneration with no new bindings or views', async () => {
  const f = await fixture();
  const texture = f.texture();
  const prepared = await f.generator.prepare({ texture, reusable: true });
  const views = f.native.views.length;
  const bindings = f.backend.bindGroups.getStats().size;
  const encoder = f.native.createCommandEncoder();
  f.generator.encode(prepared, encoder);
  f.generator.encode(prepared, encoder);
  assert.equal(f.native.encoders.at(-1)!.passes.length, 4);
  assert.equal(f.native.views.length, views);
  assert.equal(f.backend.bindGroups.getStats().size, bindings);
  f.generator.release(prepared);
  assert.equal(f.native.textureDestroys, 0);
  f.close();
});
it('original mipmap 5: output-view failure releases acquired temporary bindings', async () => {
  const f = await fixture();
  const texture = f.texture();
  f.native.failViewLevel = 2;
  await assert.rejects(f.generator.prepare({ texture }), /output view/);
  assert.equal(f.backend.bindGroups.getStats().evictableCount, f.backend.bindGroups.getStats().size);
  assert.equal(f.native.submits, 0);
  f.close();
});
it('original mipmap 6: prepared cancellation rejects later encoding', async () => {
  const f = await fixture();
  const texture = f.texture();
  const abort = new AbortController();
  const prepared = await f.generator.prepare({ texture, signal: abort.signal });
  abort.abort();
  assert.throws(() => f.generator.encode(prepared, f.native.createCommandEncoder()), { name: 'AbortError' });
  f.generator.release(prepared);
  assert.equal(f.native.submits, 0);
  f.close();
});
it('original mipmap 7: abort during real pending native static setup does not publish prepared work', async () => {
  const f = await fixture();
  const texture = f.texture();
  const abort = new AbortController();
  const pause = (f.native.shaderGate = gate());
  const operation = f.generator.prepare({ texture, signal: abort.signal });
  await pause.started.promise;
  abort.abort();
  pause.finish.resolve();
  await assert.rejects(operation, { name: 'AbortError' });
  assert.equal(f.native.submits, 0);
  f.close();
});
it('original mipmap 8: destruction during pending native static setup retires late resources', async () => {
  const f = await fixture();
  const texture = f.texture();
  const pause = (f.native.shaderGate = gate());
  const operation = f.generator.prepare({ texture });
  await pause.started.promise;
  f.generator.destroy();
  pause.finish.resolve();
  await assert.rejects(operation, /destroyed|retired/);
  assert.equal(f.backend.resources.resourceCount, 0);
  f.backend.destroy();
});
it('original mipmap 9: cancellation during actual native binding acquisition releases the acquired lease', async () => {
  const f = await fixture();
  const texture = f.texture();
  const abort = new AbortController();
  const pause = (f.native.bindingGate = gate());
  const operation = f.generator.prepare({ texture, signal: abort.signal });
  await pause.started.promise;
  abort.abort();
  pause.finish.resolve();
  await assert.rejects(operation, { name: 'AbortError' });
  assert.equal(f.backend.bindGroups.getStats().evictableCount, f.backend.bindGroups.getStats().size);
  f.close();
});
it('original mipmap 10: cancellation during pipeline command preparation has no submission', async () => {
  const f = await fixture();
  const texture = f.texture();
  const abort = new AbortController();
  const pause = (f.native.pipelineGate = gate());
  const operation = f.generator.prepare({ texture, signal: abort.signal });
  await pause.started.promise;
  abort.abort();
  pause.finish.resolve();
  await assert.rejects(operation, { name: 'AbortError' });
  assert.equal(f.native.submits, 0);
  f.close();
});
it('original mipmap 11: all transitions submit in one auxiliary batch', async () => {
  const f = await fixture();
  const texture = f.texture();
  const result = await f.generator.generate({ texture });
  assert.equal(result.passCount, 2);
  assert.equal(result.submitted, true);
  assert.equal(f.native.submits, 1);
  assert.equal(f.native.encoders[0]!.passes.length, 2);
  assert.equal(f.backend.bindGroups.getStats().evictableCount, f.backend.bindGroups.getStats().size);
  f.close();
});
it('original mipmap 12: generator destruction and real Backend invalidation revoke prepared work', async () => {
  const f = await fixture();
  const texture = f.texture();
  const prepared = await f.generator.prepare({ texture });
  f.generator.destroy();
  assert.throws(
    () => f.generator.encode(prepared, f.native.createCommandEncoder()),
    /released|foreign|destroyed/
  );
  f.backend.destroy();
  const lost = await fixture();
  const lostTexture = lost.texture();
  const lostPrepared = await lost.generator.prepare({ texture: lostTexture });
  lost.backend.invalidateDevice();
  assert.throws(
    () => lost.generator.encode(lostPrepared, lost.native.createCommandEncoder()),
    /destroyed|retired|generation/
  );
  lost.close();
});
it('original mipmap 13: retired caller texture is rejected before external encoding', async () => {
  const f = await fixture();
  const texture = f.texture();
  const prepared = await f.generator.prepare({ texture });
  f.backend.releaseTextureResource(texture);
  assert.throws(() => f.generator.encode(prepared, f.native.createCommandEncoder()), /texture|retired/);
  f.generator.release(prepared);
  f.close();
});
it('original mipmap 14: two parallel texture preparations remain isolated', async () => {
  const f = await fixture();
  const first = f.texture();
  const second = f.texture();
  const a = f.generator.generate({ texture: first });
  const b = f.generator.generate({ texture: second });
  assert.deepEqual(
    (await Promise.all([a, b])).map((result) => result.passCount),
    [2, 2]
  );
  assert.equal(f.native.submits, 2);
  assert.equal(new Set(f.native.views.map((view) => view.texture)).size, 2);
  f.close();
});
it('original mipmap 15: 100 generations return to the same live registry/binding counts', async () => {
  const f = await fixture();
  const first = f.texture();
  await f.generator.generate({ texture: first });
  f.backend.releaseTextureResource(first);
  const resources = f.backend.resources.resourceCount;
  const bindings = f.backend.bindGroups.getStats().size;
  for (let i = 0; i < 100; i++) {
    const texture = f.texture();
    await f.generator.generate({ texture });
    f.backend.releaseTextureResource(texture);
    assert.equal(f.backend.resources.resourceCount, resources);
    assert.equal(f.backend.bindGroups.getStats().size, bindings);
  }
  f.close();
});
it('original mipmap 16: parent-owned mip lookup survives more than 64 live views without native duplicates', async () => {
  const f = await fixture();
  const textures: GPUTexture[] = [];
  for (let i = 0; i < 24; i++) {
    const texture = f.texture();
    textures.push(texture);
    const handle = await f.generator.prepare({ texture });
    f.generator.release(handle);
  }
  assert.equal(f.native.views.length, 72);
  const again = await f.generator.prepare({ texture: textures[0]! });
  assert.equal(f.native.views.length, 72);
  f.generator.release(again);
  for (const texture of textures) {
    f.backend.releaseTextureResource(texture);
  }
  assert.equal(f.backend.textureMipmapViewCount, 0);
  f.close();
});
it('original mipmap 17: a pipeline finishing after generator destruction releases its late result', async () => {
  const f = await fixture();
  const texture = f.texture();
  const pause = (f.native.pipelineGate = gate());
  const operation = f.generator.prepare({ texture });
  await pause.started.promise;
  f.generator.destroy();
  pause.finish.resolve();
  await assert.rejects(operation, /destroyed|retired/);
  assert.equal(f.backend.resources.resourceCount, 0);
  assert.equal(f.backend.pipelineCompiler.renderCache.getStatistics().size, 0);
  f.backend.destroy();
});
it('original mipmap 18: unsupported dimensions/samples/array metadata fail before auxiliary submit', async () => {
  const f = await fixture();
  for (const patch of [
    { dimension: '3d' },
    { sampleCount: 4 },
    { size: { width: 4, height: 4, depthOrArrayLayers: 2 } },
    { usage: 4 },
    { mipLevelCount: 5 },
  ] as Partial<GPUTextureDescriptor>[]) {
    const texture = f.texture(patch);
    await assert.rejects(f.generator.prepare({ texture }));
    f.backend.releaseTextureResource(texture);
  }
  assert.equal(f.native.submits, 0);
  f.close();
});
it('original mipmap 19: foreign and retired resources cannot generate work', async () => {
  const f = await fixture();
  const texture = f.texture();
  f.backend.releaseTextureResource(texture);
  await assert.rejects(f.generator.prepare({ texture }), /texture|retired/);
  await assert.rejects(f.generator.prepare({ texture: {} as GPUTexture }), /texture|foreign/);
  assert.equal(f.native.submits, 0);
  f.close();
});
it('original mipmap 20: unsupported color format and pre-aborted work fail before native setup', async () => {
  const f = await fixture();
  const texture = f.texture({ format: 'rgba32float' });
  await assert.rejects(f.generator.prepare({ texture }), /format/);
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(f.generator.prepare({ texture: f.texture(), signal: abort.signal }), {
    name: 'AbortError',
  });
  assert.equal(f.native.shaderCreates, 0);
  f.close();
});

/** Actual in-frame preparation uses the original encoder;the standalone generation entry must reject before setup. */
it('mipmap standalone admission rejects an active Scene frame while prepare encode retains its original encoder', async () => {
  const f = await fixture();
  let prepared;
  try {
    const texture = f.texture();
    const encoder = f.backend.beginFrame();
    await assert.rejects(f.generator.generate({ texture }), /active Scene frame/);
    assert.equal(f.native.shaderCreates, 0);
    assert.equal(f.native.encoders.length, 1);
    assert.equal(f.native.submits, 0);
    assert.equal(f.backend.frameActive, true);
    prepared = await f.generator.prepare({ texture });
    f.generator.encode(prepared, encoder);
    assert.equal(f.native.encoders.length, 1);
    assert.equal(f.native.encoders[0]!.passes.length, 2);
    assert.equal(f.native.submits, 0);
    f.backend.endFrame();
    assert.equal(f.backend.frameSubmissionSerial, 1);
    assert.equal(f.native.submits, 1);
  } finally {
    if (f.backend.frameActive) {
      f.backend.abortFrame();
    }
    if (prepared !== undefined) {
      f.generator.release(prepared);
    }
    f.close();
  }
});

/** A real encoder-consumer failure must escape unchanged;the generator owns no implicit finish/submit fallback. */
it('mipmap encoding failure propagates without submitting and releases its prepared bindings', async () => {
  const f = await fixture();
  let prepared;
  try {
    const texture = f.texture();
    prepared = await f.generator.prepare({ texture });
    const encoder = f.native.createCommandEncoder();
    const failure = new Error('Actual mip encoder failure');
    encoder.beginRenderPass = () => {
      throw failure;
    };
    assert.throws(
      () => f.generator.encode(prepared!, encoder),
      (error) => error === failure
    );
    assert.equal(f.native.submits, 0);
    assert.equal(f.backend.frameSubmissionSerial, 0);
    assert.equal(f.generator.release(prepared), true);
    prepared = undefined;
    assert.equal(f.backend.bindGroups.getStats().evictableCount, f.backend.bindGroups.getStats().size);
  } finally {
    if (prepared !== undefined) {
      f.generator.release(prepared);
    }
    f.close();
  }
});
