import { it } from 'node:test';
import assert from 'node:assert/strict';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { TextureMipmapGenerator } from '../../../src/render/gpu/textures/TextureMipmapGenerator.js';
import { ImageryReprojection } from '../../../src/render/globe/imagery/ImageryReprojection.js';
import { createImageryReprojectionMesh } from '../../../src/shared/imagery/createImageryReprojectionMesh.js';

/** Two actual native-boundary milestones, without guessed task delays. */
function gate() {
  let enter!: () => void;
  let finish!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const completed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return { entered, completed, enter, finish };
}
/** Fake native encoder records actual command order; it implements no projection or resource ownership. */
class NativeEncoder {
  readonly passes: {
    descriptor: GPURenderPassDescriptor;
    indexCount: number;
    vertexCount: number;
    buffers: GPUBuffer[];
  }[] = [];
  failDraw = false;
  /** Record pass arguments; one-shot behavior remains in production. */
  beginRenderPass(descriptor: GPURenderPassDescriptor): GPURenderPassEncoder {
    const row = { descriptor, indexCount: 0, vertexCount: 0, buffers: [] as GPUBuffer[] };
    this.passes.push(row);
    return {
      setPipeline() {},
      setBindGroup() {},
      setVertexBuffer(_slot: number, buffer: GPUBuffer) {
        row.buffers.push(buffer);
      },
      setIndexBuffer() {},
      drawIndexed: (count: number) => {
        if (this.failDraw) {
          throw new Error('injected partial draw failure');
        }
        row.indexCount = count;
      },
      draw(count: number) {
        row.vertexCount = count;
      },
      end() {},
    } as unknown as GPURenderPassEncoder;
  }
  /** Return an opaque native command buffer for actual Backend submission accounting. */
  finish(): GPUCommandBuffer {
    return {} as GPUCommandBuffer;
  }
}
/** Simulates only native GPU boundaries; actual Backend/registry/compilers/bindings/mipmap/reprojection run unchanged. */
class NativeDevice {
  readonly limits = {
    maxTextureDimension2D: 8192,
    maxBindGroups: 4,
    minUniformBufferOffsetAlignment: 256,
    minStorageBufferOffsetAlignment: 256,
    maxUniformBufferBindingSize: 65536,
    maxStorageBufferBindingSize: 134217728,
  };
  readonly features = new Set<string>();
  readonly shaderCodes: string[] = [];
  readonly views: { texture: GPUTexture; descriptor: GPUTextureViewDescriptor }[] = [];
  readonly writes: { buffer: GPUBuffer; bytes: Uint8Array }[] = [];
  readonly encoders: NativeEncoder[] = [];
  submits = 0;
  textureDestroys = 0;
  bufferDestroys = 0;
  failShader = false;
  failPipeline = false;
  shaderGate: ReturnType<typeof gate> | undefined;
  pipelineGate: ReturnType<typeof gate> | undefined;
  bindingGate: ReturnType<typeof gate> | undefined;
  bindingTarget: GPUTexture | undefined;
  private _material = false;
  readonly queue = {
    writeBuffer: (buffer: GPUBuffer, _offset: number, data: ArrayBuffer | ArrayBufferView) => {
      const bytes = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);
      this.writes.push({ buffer, bytes: bytes.slice() });
    },
    submit: () => {
      this.submits++;
    },
  };
  /** Layout scopes report no error;binding holds use afterBindGroup at the Backend boundary. */
  pushErrorScope(): void {}
  /** Delay only an actual material group, never emulate cache/cancellation logic. */
  async popErrorScope(): Promise<null> {
    return null;
  }
  /** Hold only the real imagery material binding after Backend creation returns;the product's own await is the cancellation boundary. */
  async afterBindGroup(): Promise<void> {
    if (this._material && this.bindingGate !== undefined) {
      this._material = false;
      this.bindingGate.enter();
      await this.bindingGate.completed;
    }
  }
  /** Compilation-info result is an external native port; correctness uses real hardware in the browser gate. */
  createShaderModule(descriptor: GPUShaderModuleDescriptor): GPUShaderModule {
    this.shaderCodes.push(descriptor.code);
    return {
      getCompilationInfo: async () => {
        if (this.shaderGate !== undefined) {
          this.shaderGate.enter();
          await this.shaderGate.completed;
        }
        if (this.failShader) {
          throw new Error('shared native compiler failed');
        }
        return { messages: [] };
      },
    } as unknown as GPUShaderModule;
  }
  /** Native layouts retain descriptors only. */
  createBindGroupLayout(descriptor: GPUBindGroupLayoutDescriptor): GPUBindGroupLayout {
    return { descriptor } as unknown as GPUBindGroupLayout;
  }
  /** Native pipeline layout is an opaque result. */
  createPipelineLayout(descriptor: GPUPipelineLayoutDescriptor): GPUPipelineLayout {
    return { descriptor } as unknown as GPUPipelineLayout;
  }
  /** Native pipeline compilation is independently controllable. */
  async createRenderPipelineAsync(): Promise<GPURenderPipeline> {
    if (this.pipelineGate !== undefined) {
      this.pipelineGate.enter();
      await this.pipelineGate.completed;
    }
    if (this.failPipeline) {
      throw new Error('native pipeline failed');
    }
    return {} as GPURenderPipeline;
  }
  /** Material descriptors identify which actual validation completion to pause. */
  createBindGroup(descriptor: GPUBindGroupDescriptor): GPUBindGroup {
    const entries = Array.from(descriptor.entries);
    const view = entries[1]?.resource as unknown as { texture?: GPUTexture } | undefined;
    this._material =
      entries.length === 2 && (this.bindingTarget === undefined || view?.texture === this.bindingTarget);
    return { descriptor } as unknown as GPUBindGroup;
  }
  /** Native buffer port records actual capacity/usage and explicit destruction. */
  createBuffer(descriptor: GPUBufferDescriptor): GPUBuffer {
    return {
      size: descriptor.size,
      usage: descriptor.usage,
      label: descriptor.label ?? '',
      destroy: () => {
        this.bufferDestroys++;
      },
    } as unknown as GPUBuffer;
  }
  /** Sampler metadata is native fixture data; no filtering algorithm is supplied. */
  createSampler(descriptor: GPUSamplerDescriptor): GPUSampler {
    return { descriptor } as unknown as GPUSampler;
  }
  /** Native textures supply factory metadata, actual view calls and destruction observations. */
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
        this.views.push({ texture: texture as GPUTexture, descriptor: view });
        return { texture, view } as unknown as GPUTextureView;
      },
      destroy: () => {
        this.textureDestroys++;
      },
    };
    return texture as GPUTexture;
  }
  /** Native encoder factory only; no submission is implicit. */
  createCommandEncoder(): GPUCommandEncoder {
    const encoder = new NativeEncoder();
    this.encoders.push(encoder);
    return encoder as unknown as GPUCommandEncoder;
  }
  /** Native teardown has no product behavior in this fixture. */
  destroy(): void {}
}
/** Build real product owners and caller textures through the external navigator/device/context boundary. */
async function fixture(colorProfile: 'legacy' | 'linear-lighting' = 'legacy') {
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
    GPUBufferUsage: { COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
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
  const mipmaps = new TextureMipmapGenerator(backend);
  const reprojection = new ImageryReprojection({ backend, mipmaps, colorProfile });
  /** Allocate actual same-owner native metadata; this fixture does not implement projection or sampling. */
  const texture = (patch: Partial<GPUTextureDescriptor> = {}) =>
    backend.createTextureResource({
      size: { width: 4, height: 4, depthOrArrayLayers: 1 },
      format: colorProfile === 'legacy' ? 'rgba8unorm' : 'rgba8unorm-srgb',
      usage: 21,
      mipLevelCount: 3,
      ...patch,
    });
  const source = texture({ mipLevelCount: 1 });
  const output = texture();
  return {
    native,
    backend,
    mipmaps,
    reprojection,
    source,
    output,
    texture,
    /** Invoke only actual product preparation with default original rectangle. */
    prepare(signal?: AbortSignal, rectangle = { west: -0.5, south: -0.2, east: 0.5, north: 0.2 }) {
      return reprojection.prepare({
        sourceTexture: source,
        outputTexture: output,
        rectangle,
        ...(signal === undefined ? {} : { signal }),
      });
    },
    /** Release owners in production dependency order. */
    close() {
      reprojection.destroy();
      mipmaps.destroy();
      backend.destroy();
    },
  };
}

it('original reprojection: accepts class-backed shared owners', async () => {
  const f = await fixture();
  class Context {
    get backend() {
      return f.backend;
    }
    get mipmaps() {
      return f.mipmaps;
    }
  }
  const owner = new ImageryReprojection(new Context());
  assert.equal(owner.deviceGeneration, f.backend.deviceGeneration);
  owner.destroy();
  assert.equal(f.backend.resources.resourceCount, 0);
  f.close();
});
for (const scenario of ['first', 'second', 'both', 'destroy', 'device', 'compileFailure'] as const) {
  it(`original reprojection: isolates cold-start callers during ${scenario}`, async () => {
    const f = await fixture();
    const pause = (f.native.shaderGate = gate());
    const signals = [new AbortController(), new AbortController()];
    const other = f.texture();
    const first = f.prepare(signals[0]!.signal);
    await pause.entered;
    const second = f.reprojection.prepare({
      sourceTexture: f.source,
      outputTexture: other,
      rectangle: { west: 0, south: 0.7, east: 1, north: 0.9 },
      signal: signals[1]!.signal,
    });
    const settled = Promise.allSettled([first, second]);
    if (scenario === 'first' || scenario === 'both') {
      signals[0]!.abort();
    }
    if (scenario === 'second' || scenario === 'both') {
      signals[1]!.abort();
    }
    if (scenario === 'destroy') {
      f.reprojection.destroy();
    }
    if (scenario === 'device') {
      f.backend.invalidateDevice();
    }
    if (scenario === 'compileFailure') {
      f.native.failShader = true;
    }
    pause.finish();
    const results = await settled;
    for (let index = 0; index < results.length; index++) {
      const result = results[index]!;
      const succeeds = (scenario === 'first' && index === 1) || (scenario === 'second' && index === 0);
      assert.equal(result.status, succeeds ? 'fulfilled' : 'rejected');
      if (result.status === 'fulfilled') {
        f.reprojection.release(result.value);
      } else if (signals[index]!.signal.aborted) {
        assert.equal((result.reason as Error).name, 'AbortError');
      } else if (scenario === 'compileFailure') {
        assert.match(String(result.reason), /compiler failed/);
      }
    }
    const modules = f.native.shaderCodes.filter((code) =>
      code.includes('imageryReprojectionVertexMain')
    ).length;
    assert.equal(modules, scenario === 'first' || scenario === 'second' ? 2 : 1);
    if (scenario === 'both') {
      const recovery = await f.prepare();
      f.reprojection.release(recovery);
    }
    f.close();
    assert.equal(f.backend.resources.resourceCount, 0);
  });
}
for (const phase of ['binding', 'command'] as const) {
  it(`original reprojection: reclaims cancellation during ${phase} preparation through actual native boundaries`, async () => {
    const f = await fixture();
    const abort = new AbortController();
    let pause: ReturnType<typeof gate>;
    if (phase === 'binding') {
      const warm = await f.prepare();
      f.reprojection.release(warm);
      pause = f.native.bindingGate = gate();
    } else {
      pause = f.native.pipelineGate = gate();
    }
    const baseline = f.backend.resources.resourceCount;
    const operation = f.prepare(abort.signal);
    await pause.entered;
    abort.abort();
    pause.finish();
    await assert.rejects(operation, { name: 'AbortError' });
    assert.equal(f.native.submits, 0);
    assert.equal(f.backend.bindGroups.getStats().pendingSize, 0);
    assert.equal(f.backend.resources.resourceCount, baseline);
    f.close();
  });
}
it('original reprojection: cancellation during immutable shader preparation starts no native module', async () => {
  const f = await fixture();
  const abort = new AbortController();
  const pending = f.prepare(abort.signal);
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(f.native.shaderCodes.length, 0);
  assert.equal(f.backend.resources.resourceCount, 0);
  f.close();
});
it('original reprojection: partial encoding cannot replay and releases all per-task state', async () => {
  const f = await fixture();
  const prepared = await f.prepare();
  const encoder = new NativeEncoder();
  encoder.failDraw = true;
  assert.throws(
    () => f.reprojection.encode(prepared, encoder as unknown as GPUCommandEncoder),
    /partial draw/
  );
  assert.throws(
    () => f.reprojection.encode(prepared, encoder as unknown as GPUCommandEncoder),
    /already encoded/
  );
  assert.equal(f.reprojection.release(prepared), true);
  assert.equal(f.reprojection.release(prepared), false);
  assert.equal(f.native.submits, 0);
  f.close();
});
it('original reprojection: one offscreen pass plus two mip transitions prepare without encoder or submit', async () => {
  const f = await fixture();
  const prepared = await f.prepare();
  assert.deepEqual(Object.keys(prepared), ['passCount']);
  assert.equal(prepared.passCount, 3);
  assert.equal(f.native.encoders.length, 0);
  assert.equal(f.native.submits, 0);
  f.reprojection.release(prepared);
  f.close();
});
it('original reprojection: native encoding writes geographic mip0 before the shared mip chain', async () => {
  const f = await fixture();
  const prepared = await f.prepare();
  const encoder = new NativeEncoder();
  f.reprojection.encode(prepared, encoder as unknown as GPUCommandEncoder);
  assert.equal(encoder.passes.length, 3);
  assert.equal(encoder.passes[0]!.indexCount, 378);
  assert.equal(encoder.passes[0]!.vertexCount, 0);
  assert.deepEqual(
    encoder.passes.slice(1).map((pass) => pass.vertexCount),
    [3, 3]
  );
  for (const pass of encoder.passes) {
    assert.equal(Array.from(pass.descriptor.colorAttachments)[0]!.loadOp, 'clear');
  }
  assert.equal(f.native.submits, 0);
  f.reprojection.release(prepared);
  f.close();
});
it('original reprojection: each concurrent task owns independent native Mercator T upload', async () => {
  const f = await fixture();
  const rectangles = [
    { west: -0.5, south: -0.2, east: 0.5, north: 0.2 },
    { west: -0.5, south: 1.2, east: 0.5, north: 1.4 },
  ];
  const other = f.texture();
  const handles = await Promise.all([
    f.prepare(undefined, rectangles[0]!),
    f.reprojection.prepare({ sourceTexture: f.source, outputTexture: other, rectangle: rectangles[1]! }),
  ]);
  const rows = f.native.writes.filter((write) => write.buffer.label.includes('Mercator T'));
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0]!.buffer, rows[1]!.buffer);
  for (let index = 0; index < 2; index++) {
    assert.deepEqual(
      Array.from(new Float32Array(rows[index]!.bytes.buffer)),
      Array.from(createImageryReprojectionMesh(rectangles[index]!).webMercatorT)
    );
  }
  for (const handle of handles) {
    f.reprojection.release(handle);
  }
  f.close();
});
it('original reprojection: invalid texture pairs and rectangles fail before registering task resources', async () => {
  const f = await fixture();
  const base = f.backend.resources.resourceCount;
  for (const patch of [
    { format: 'bgra8unorm' },
    { usage: 4 },
    { size: { width: 8, height: 4, depthOrArrayLayers: 1 } },
    { sampleCount: 4 },
    { dimension: '3d' },
    { mipLevelCount: 8 },
  ] as Partial<GPUTextureDescriptor>[]) {
    const output = f.texture(patch);
    await assert.rejects(
      f.reprojection.prepare({
        sourceTexture: f.source,
        outputTexture: output,
        rectangle: { west: 0, south: -0.2, east: 1, north: 0.2 },
      })
    );
    f.backend.releaseTextureResource(output);
    assert.equal(f.backend.resources.resourceCount, base);
  }
  const invalidSource = f.texture({ mipLevelCount: 0 });
  await assert.rejects(
    f.reprojection.prepare({
      sourceTexture: invalidSource,
      outputTexture: f.output,
      rectangle: { west: 0, south: -0.2, east: 1, north: 0.2 },
    })
  );
  f.backend.releaseTextureResource(invalidSource);
  await assert.rejects(
    f.reprojection.prepare({
      sourceTexture: f.source,
      outputTexture: f.source,
      rectangle: { west: 0, south: -0.2, east: 1, north: 0.2 },
    })
  );
  await assert.rejects(f.prepare(undefined, { west: 0, south: 1, east: 1, north: 0 }));
  assert.equal(f.native.shaderCodes.length, 0);
  f.close();
});
it('original reprojection: mismatched shared GPU owners are rejected at construction', async () => {
  const f = await fixture();
  const other = await fixture();
  assert.throws(
    () => new ImageryReprojection({ backend: f.backend, mipmaps: other.mipmaps }),
    /same Backend/
  );
  other.close();
  f.close();
});
it('original reprojection: pre-aborted work registers no resources or commands', async () => {
  const f = await fixture();
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(f.prepare(abort.signal), { name: 'AbortError' });
  assert.equal(f.native.shaderCodes.length, 0);
  assert.equal(f.native.submits, 0);
  assert.equal(f.backend.resources.resourceCount, 0);
  f.close();
});
it('original reprojection: native compiler failure leaves no published preparation or task resources', async () => {
  const f = await fixture();
  f.native.failPipeline = true;
  await assert.rejects(f.prepare(), /pipeline failed/);
  assert.equal(f.backend.resources.resourceCount, 0);
  assert.equal(f.backend.pipelineCompiler.renderCache.getStatistics().size, 0);
  assert.equal(f.native.submits, 0);
  f.close();
});
it('original reprojection: encoded/released handles cannot be used twice', async () => {
  const f = await fixture();
  const prepared = await f.prepare();
  const encoder = new NativeEncoder();
  f.reprojection.encode(prepared, encoder as unknown as GPUCommandEncoder);
  assert.throws(
    () => f.reprojection.encode(prepared, encoder as unknown as GPUCommandEncoder),
    /already encoded/
  );
  f.reprojection.release(prepared);
  assert.throws(
    () => f.reprojection.encode(prepared, encoder as unknown as GPUCommandEncoder),
    /not live|released/
  );
  f.close();
});
it('original reprojection: foreign receipts and unusable encoders fail at the operation boundary', async () => {
  const f = await fixture();
  const prepared = await f.prepare();
  assert.throws(() => f.reprojection.release({ passCount: 3 }), /owned|foreign/);
  assert.throws(
    () => f.reprojection.encode({ passCount: 3 }, new NativeEncoder() as unknown as GPUCommandEncoder),
    /owned|foreign/
  );
  assert.throws(() => f.reprojection.encode(prepared, null as unknown as GPUCommandEncoder), /encoder/);
  f.reprojection.release(prepared);
  f.close();
});
it('original reprojection: borrowed native texture retirement revokes later encoding', async () => {
  const f = await fixture();
  const prepared = await f.prepare();
  f.backend.releaseTextureResource(f.source);
  assert.throws(
    () => f.reprojection.encode(prepared, new NativeEncoder() as unknown as GPUCommandEncoder),
    /texture|retired/
  );
  f.reprojection.release(prepared);
  f.close();
});
it('original reprojection: a prepared handle retains its independent abort signal', async () => {
  const f = await fixture();
  const abort = new AbortController();
  const prepared = await f.prepare(abort.signal);
  abort.abort();
  assert.throws(() => f.reprojection.encode(prepared, new NativeEncoder() as unknown as GPUCommandEncoder), {
    name: 'AbortError',
  });
  f.reprojection.release(prepared);
  f.close();
});
it('original reprojection: destruction is idempotent and releases late native compilation', async () => {
  const f = await fixture();
  const pause = (f.native.pipelineGate = gate());
  const pending = f.prepare();
  await pause.entered;
  f.reprojection.destroy();
  f.reprojection.destroy();
  pause.finish();
  await assert.rejects(pending, /destroyed|retired/);
  assert.equal(f.backend.resources.resourceCount, 0);
  assert.equal(f.backend.pipelineCompiler.renderCache.getStatistics().size, 0);
  assert.equal(f.mipmaps.isDestroyed(), false);
  f.close();
});
it('original reprojection: actual Backend destruction rejects outstanding work', async () => {
  const f = await fixture();
  const pause = (f.native.shaderGate = gate());
  const pending = f.prepare();
  await pause.entered;
  f.backend.destroy();
  pause.finish();
  await assert.rejects(pending, /destroyed|retired|stale/);
  f.close();
});
it('original reprojection: repeated tasks return to the same native resource/binding counts', async () => {
  const f = await fixture();
  const warm = await f.prepare();
  f.reprojection.release(warm);
  const resources = f.backend.resources.resourceCount;
  const bindings = f.backend.bindGroups.getStats().size;
  for (let index = 0; index < 100; index++) {
    const prepared = await f.prepare();
    f.reprojection.release(prepared);
    assert.equal(f.backend.resources.resourceCount, resources);
    assert.equal(f.backend.bindGroups.getStats().size, bindings);
  }
  f.close();
});
it('original reprojection: shared parent-owned mip0 views create no duplicate on repeated preparation', async () => {
  const f = await fixture();
  const first = await f.prepare();
  f.reprojection.release(first);
  const count = f.native.views.length;
  const second = await f.prepare();
  assert.equal(f.native.views.length, count);
  f.reprojection.release(second);
  f.close();
});
it('original reprojection: per-task release never reads unrelated texture metadata or creates views', async () => {
  const f = await fixture();
  const prepared = await f.prepare();
  for (let index = 0; index < 200; index++) {
    const texture = f.texture();
    Object.defineProperty(texture, 'format', {
      get() {
        throw new Error('unrelated texture metadata scan');
      },
    });
  }
  const count = f.native.views.length;
  f.reprojection.release(prepared);
  assert.equal(f.native.views.length, count);
  f.close();
});
it('reprojection color profiles: linear-lighting uses source/output sRGB and an actual read-only row-buffer binding', async () => {
  const f = await fixture('linear-lighting');
  const prepared = await f.prepare();
  assert.ok(
    f.native.shaderCodes.some((code) => code.includes('reprojectionRows') && code.includes('textureLoad'))
  );
  assert.ok(
    f.native.writes.some(
      (write) =>
        write.buffer.label.includes('Mercator T') && (write.buffer.usage & GPUBufferUsage.STORAGE) !== 0
    )
  );
  f.reprojection.release(prepared);
  f.close();
  const legacy = await fixture();
  const wrong = legacy.texture({ format: 'rgba8unorm-srgb' });
  await assert.rejects(
    legacy.reprojection.prepare({
      sourceTexture: wrong,
      outputTexture: wrong,
      rectangle: { west: 0, south: 0, east: 1, north: 0.2 },
    })
  );
  legacy.close();
});
it('reprojection actual frame: prepared state may retire after encoding while the real frame retains native buffers', async () => {
  const f = await fixture();
  const prepared = await f.prepare();
  const before = f.native.bufferDestroys;
  const encoder = f.backend.beginFrame();
  f.reprojection.encode(prepared, encoder);
  f.reprojection.release(prepared);
  assert.equal(f.native.bufferDestroys, before);
  f.backend.endFrame();
  assert.equal(f.native.bufferDestroys, before + 1);
  assert.equal(f.backend.frameSubmissionSerial, 1);
  f.close();
});
it("reprojection cancellation: an abort during actual output mip binding preparation releases both owners' task leases", async () => {
  const f = await fixture();
  const abort = new AbortController();
  const pause = (f.native.bindingGate = gate());
  f.native.bindingTarget = f.output;
  const pending = f.prepare(abort.signal);
  await pause.entered;
  abort.abort();
  pause.finish();
  await assert.rejects(pending, { name: 'AbortError' });
  const rows = f.native.writes.find((write) => write.buffer.label.includes('Mercator T'))!.buffer;
  assert.equal(f.backend.resources.get(rows), undefined);
  assert.equal(f.backend.bindGroups.getStats().pendingSize, 0);
  assert.equal(f.backend.bindGroups.getStats().size, 0);
  assert.equal(f.native.submits, 0);
  assert.equal(f.backend.textureCount, 2);
  f.close();
  assert.equal(f.backend.resources.resourceCount, 0);
});
