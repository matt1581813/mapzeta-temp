import { it, afterEach, mock } from 'node:test';
import nodeAssert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { Matrix4, Rectangle } from '@cesium/core';
import { FrameLoadBudget } from '../../../src/render/pipeline/FrameLoadBudget.js';
import { ImageryTileMapping } from '../../../src/render/globe/imagery/ImageryTileMapping.js';
import type { ImageryColorSourceProvider } from '../../../src/render/globe/imagery/ImageryColorSource.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { ImageryTextureArrayPool } from '../../../src/render/globe/imagery/ImageryTextureArrayPool.js';
import { ImagerySurfaceDraw } from '../../../src/render/globe/imagery/ImagerySurfaceDraw.js';
import type { ImagerySurfaceImage } from '../../../src/render/globe/imagery/ImagerySurfaceDraw.js';
import { readFileSync } from 'node:fs';
import { ImageryLayerCollection } from '../../../src/render/features/imagery/ImageryLayerCollection.js';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { ResourcePort } from '../../../src/render/resources/ResourceClient.js';
import type { ImagerySourceHandle } from '../../../src/render/features/imagery/ImageryTextureLoader.js';
import type { EllipsoidSurfaceTile } from '../../../src/render/features/globe/EllipsoidSurfaceTile.js';
import type { ImageryLayerSnapshot } from '../../../src/shared/protocol/ImageryProtocol.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import { readImageryLayerOptions } from '../../../src/shared/protocol/ImageryProtocol.js';
import { Camera } from '../../../src/render/scene/Camera.js';
import { TemporalGeometry } from '../../../src/render/features/temporalReconstruction/TemporalGeometry.js';
import type { TemporalIndexedDraw } from '../../../src/render/features/temporalReconstruction/TemporalGeometry.js';
import { TemporalTileState } from '../../../src/render/features/temporalReconstruction/TemporalSurfaceState.js';
import { GlobeLightingUniforms } from '../../../src/render/features/environment/lighting/GlobeLightingUniforms.js';
import { getImageryBatchLayout } from '../../../src/render/globe/imagery/ImageryBatchLayout.js';

// Codex,2026-11-05:node's assertion failure diff walks the whole object graph
// (IndexedDraw -> bindings -> backend -> device,shader source) and built
// gigabytes synchronously,exhausting the machine. Object operands therefore
// compare by identity/structure and fail with a short message;primitives
// keep node's normal diagnostics.
const _isObject = (value: unknown): boolean =>
  (typeof value === 'object' && value !== null) || typeof value === 'function';
const _describe = (value: unknown): string =>
  _isObject(value) ? ((value as object).constructor?.name ?? 'object') : String(value);
const assert: typeof nodeAssert = Object.assign(
  (value: unknown, message?: string | Error) => nodeAssert.ok(value, message),
  nodeAssert,
  {
    equal(actual: unknown, expected: unknown, message?: string | Error) {
      if (!_isObject(actual) && !_isObject(expected)) {
        return nodeAssert.equal(actual, expected, message);
      }
      if (actual !== expected) {
        throw new Error(
          String(message ?? 'expected the same ' + _describe(expected) + ', got ' + _describe(actual))
        );
      }
    },
    notEqual(actual: unknown, expected: unknown, message?: string | Error) {
      if (!_isObject(actual) && !_isObject(expected)) {
        return nodeAssert.notEqual(actual, expected, message);
      }
      if (actual === expected) {
        throw new Error(String(message ?? 'expected a different ' + _describe(expected)));
      }
    },
    deepEqual(actual: unknown, expected: unknown, message?: string | Error) {
      if (Array.isArray(actual) && actual.every((value) => !_isObject(value))) {
        return nodeAssert.deepEqual(actual, expected, message);
      }
      if (!isDeepStrictEqual(actual, expected)) {
        throw new Error(String(message ?? 'deep equality failed for ' + _describe(expected)));
      }
    },
  }
) as typeof nodeAssert;

/** Native validation milestone only; sharing and resource lifetime remain in production. */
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
/** External native device fixture records allocations/commands without implementing composition, batching or ownership. */
class Device {
  readonly limits = {
    maxTextureDimension2D: 8192,
    maxTextureArrayLayers: 2,
    maxBindGroups: 4,
    minUniformBufferOffsetAlignment: 256,
    minStorageBufferOffsetAlignment: 256,
    maxUniformBufferBindingSize: 65536,
    maxBufferSize: 268435456,
  };
  readonly features = new Set<string>();
  readonly buffers: GPUBuffer[] = [];
  readonly writes: { buffer: GPUBuffer; offset: number; bytes: Uint8Array }[] = [];
  readonly pipelines: GPURenderPipelineDescriptor[] = [];
  readonly shaderCodes: string[] = [];
  readonly encodedWork: string[][] = [];
  bindings = 0;
  materialBindings = 0;
  destroyedBuffers = 0;
  destroyedTextures = 0;
  compositeTextures = 0;
  destroyedCompositeTextures = 0;
  submits = 0;
  bindingGate: ReturnType<typeof gate> | undefined;
  private _material = false;
  pipelineGate: ReturnType<typeof gate> | undefined;
  pipelineFailure: Error | undefined;
  readonly queue = {
    writeBuffer: (
      buffer: GPUBuffer,
      offset: number,
      data: ArrayBuffer | ArrayBufferView,
      dataOffset = 0,
      size?: number
    ) => {
      const bytes = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset + dataOffset, size ?? data.byteLength - dataOffset)
        : new Uint8Array(data, dataOffset, size ?? data.byteLength - dataOffset);
      this.writes.push({ buffer, offset, bytes: bytes.slice() });
    },
    submit: () => {
      this.submits++;
    },
    /** Native upload boundary only;browser gates verify pixels. */ copyExternalImageToTexture() {},
  };
  /** Layout scopes report no error;binding holds use afterBindGroup at the Backend boundary. */
  pushErrorScope(): void {}
  /** Report native validation; no product cancellation is simulated. */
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
  /** Native shader result; browser tests execute the actual WGSL. */
  createShaderModule(descriptor: GPUShaderModuleDescriptor): GPUShaderModule {
    this.shaderCodes.push(descriptor.code);
    return {
      code: descriptor.code,
      getCompilationInfo: async () => ({ messages: [] }),
    } as unknown as GPUShaderModule;
  }
  /** Native layout identities only. */
  createBindGroupLayout(descriptor: GPUBindGroupLayoutDescriptor): GPUBindGroupLayout {
    return { descriptor } as unknown as GPUBindGroupLayout;
  }
  /** Native pipeline layout identity only. */
  createPipelineLayout(descriptor: GPUPipelineLayoutDescriptor): GPUPipelineLayout {
    return { descriptor } as unknown as GPUPipelineLayout;
  }
  /** Preserve the actual prepared pipeline descriptor. */
  async createRenderPipelineAsync(descriptor: GPURenderPipelineDescriptor): Promise<GPURenderPipeline> {
    this.pipelines.push(descriptor);
    if (this.pipelineGate !== undefined) {
      const pause = this.pipelineGate;
      this.pipelineGate = undefined;
      pause.enter();
      await pause.completed;
    }
    if (this.pipelineFailure !== undefined) {
      throw this.pipelineFailure;
    }
    return { descriptor } as unknown as GPURenderPipeline;
  }
  /** The actual material descriptor is the independent retirement boundary. */
  createBindGroup(descriptor: GPUBindGroupDescriptor): GPUBindGroup {
    this.bindings++;
    this._material = Array.from(descriptor.entries).length === 5;
    if (this._material) {
      this.materialBindings++;
    }
    return { descriptor } as unknown as GPUBindGroup;
  }
  /** Native mapped bytes only, not the production geometry/packing algorithm. */
  createBuffer(descriptor: GPUBufferDescriptor): GPUBuffer {
    const bytes = new ArrayBuffer(descriptor.size);
    const buffer = {
      size: descriptor.size,
      usage: descriptor.usage,
      getMappedRange: () => bytes,
      unmap() {},
      destroy: () => {
        this.destroyedBuffers++;
      },
    } as unknown as GPUBuffer;
    this.buffers.push(buffer);
    return buffer;
  }
  /** Native immutable sampler identity only. */
  createSampler(descriptor: GPUSamplerDescriptor): GPUSampler {
    return { descriptor } as unknown as GPUSampler;
  }
  /** Native texture metadata and actual view calls; no pixels are invented here. */
  /** Native allocation refusal for the tile composite target only;the product's fallback stays real. */
  compositeFailure: Error | undefined;
  /** Formats of the actual composite targets the product allocated,in allocation order. */
  readonly compositeFormats: GPUTextureFormat[] = [];
  createTexture(descriptor: GPUTextureDescriptor): GPUTexture {
    const composite = descriptor.label === 'MapZeta imagery tile composite';
    if (composite) {
      if (this.compositeFailure !== undefined) {
        throw this.compositeFailure;
      }
      this.compositeTextures++;
      this.compositeFormats.push(descriptor.format);
    }
    const input = descriptor.size;
    const size = Array.isArray(input)
      ? { width: input[0]!, height: input[1], depthOrArrayLayers: input[2] }
      : (input as GPUExtent3DDict);
    const texture = {
      width: size.width,
      height: size.height ?? 1,
      depthOrArrayLayers: size.depthOrArrayLayers ?? 1,
      mipLevelCount: descriptor.mipLevelCount ?? 1,
      sampleCount: descriptor.sampleCount ?? 1,
      dimension: descriptor.dimension ?? '2d',
      format: descriptor.format,
      usage: descriptor.usage,
      createView: () => ({ texture }) as unknown as GPUTextureView,
      destroy: () => {
        this.destroyedTextures++;
        if (composite) {
          this.destroyedCompositeTextures++;
        }
      },
    };
    return texture as GPUTexture;
  }
  /** Native copy commands have no batching/retirement implementation in the fixture. */
  /** Native render-pass commands are recorded only; composition/mip arithmetic is verified by browser gates. */
  readonly passes: { descriptor: GPURenderPassDescriptor; draws: number; pipelines: GPURenderPipeline[] }[] =
    [];
  createCommandEncoder(): GPUCommandEncoder {
    const passes = this.passes;
    const events: string[] = [];
    this.encodedWork.push(events);
    return {
      /** Native attachment probe only;no rendering/ownership behavior is simulated. */ beginRenderPass(
        descriptor: GPURenderPassDescriptor
      ) {
        events.push('pass');
        const pass = { descriptor, draws: 0, pipelines: [] as GPURenderPipeline[] };
        passes.push(pass);
        return {
          setPipeline(pipeline: GPURenderPipeline) {
            pass.pipelines.push(pipeline);
          },
          setBindGroup() {},
          setVertexBuffer() {},
          setIndexBuffer() {},
          draw() {
            pass.draws++;
          },
          drawIndexed() {
            pass.draws++;
          },
          end() {},
        };
      },
      copyTextureToTexture() {
        events.push('copy');
      },
      finish: () => {
        events.push('finish');
        return {};
      },
    } as unknown as GPUCommandEncoder;
  }
  /** Native teardown observation only. */
  destroy(): void {}
}
const owners: { draws: ImagerySurfaceDraw; pool: ImageryTextureArrayPool; backend: WebGPUBackend }[] = [];
const collectionOwners: { collection: ImageryLayerCollection; resources: ResourceClient }[] = [];

/** Actual production staging must shrink native material allocations without changing source participation. */
it('capacity buckets: small two-page batches upload224/128bytes into aligned shared slab slots instead of fixed12320', async () => {
  const f = await fixture();
  const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(receipt);
  const materials = _materialWrites(f.native);
  assert.deepEqual(
    materials.map((write) => write.bytes.length),
    [224, 128]
  );
  assert.ok(materials.every((write) => write.offset % 256 === 0));
  assert.notEqual(materials[0]!.buffer, materials[1]!.buffer);
  // Raw imagery publishes one precomposited tile draw;the two capacity batches are rasterized once into the composite.
  const pass = _compositePass(f.native);
  assert.equal(receipt.commands.length, 1);
  assert.equal(f.draws.compositeStatistics.composited, 1);
  assert.equal(f.draws.compositeStatistics.failures, 0);
  assert.equal(pass.draws, 2);
  assert.ok(_fragment(pass.pipelines[0]!).includes('array<vec4f,4>'));
  assert.ok(_fragment(pass.pipelines[1]!).includes('array<vec4f,2>'));
  assert.equal(f.pool.statistics.residentLayers, 6);
  assert.equal(f.pool.statistics.duplicateLayers, 0);
});

/** Tiles batching the same banks at one capacity share a slab and therefore one material bind group;only the dynamic offset differs. */
it('material slots: same-page tiles share one slab and native bind group with distinct aligned offsets', async () => {
  const f = await fixture(1);
  const a = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  const b = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(a);
  await f.draws.prepare(b);
  const writes = _materialWrites(f.native);
  assert.equal(writes.length, 2);
  assert.equal(writes[0]!.buffer, writes[1]!.buffer);
  assert.notEqual(writes[0]!.offset, writes[1]!.offset);
  assert.equal(writes[1]!.offset % 256, 0);
  assert.equal(f.native.materialBindings, 1);
  f.draws.release(a);
  f.draws.release(b);
});

/** A slot released while an encoder may still read it is not rewritten before that frame settles;afterwards it is reused. */
it('material slots: a slot released inside an open texture frame is reused only after the frame settles', async () => {
  const f = await fixture(1);
  const a = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(a);
  const first = _materialWrites(f.native)[0]!.offset;
  f.backend.beginTextureFrame();
  f.draws.release(a);
  const before = f.native.writes.length;
  const c = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  assert.notEqual(_materialWrites(f.native, before)[0]!.offset, first);
  f.backend.endTextureFrame();
  const settled = f.native.writes.length;
  const d = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  assert.equal(_materialWrites(f.native, settled)[0]!.offset, first);
  f.draws.release(c);
  f.draws.release(d);
});

/** A repeated source may span the maximum256 prefix and a real one-entry tail;only one physical image is resident. */
it('capacity buckets:256plus1 preserves ordered headers at each actual layout offset', async () => {
  const f = await fixture(1);
  const images = Array.from({ length: 257 }, (_, index) => ({ ...f.images[0]!, layerId: index }));
  const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images });
  await f.draws.prepare(receipt);
  const materials = _materialWrites(f.native);
  assert.deepEqual(
    materials.map((write) => write.bytes.length),
    [12320, 128]
  );
  assert.deepEqual(
    materials.map((write) => ({
      header: write.bytes.length - 32,
      count: new Float32Array(write.bytes.buffer)[(write.bytes.length - 32) / 4],
    })),
    [
      { header: 12288, count: 256 },
      { header: 96, count: 1 },
    ]
  );
  assert.equal(f.pool.statistics.residentLayers, 1);
});

/** Every actual capacity is exercised through production staging/native compilation with literal byte and capacity expectations. */
it('capacity buckets:all eight programs are prepared once and reused for repeated-source compositions', async () => {
  const f = await fixture(1);
  const pipelines = new Map<number, GPURenderPipeline>();
  for (const [count, capacity, bytes] of [
    [1, 2, 128],
    [2, 2, 128],
    [3, 4, 224],
    [4, 4, 224],
    [5, 8, 416],
    [9, 16, 800],
    [17, 32, 1568],
    [33, 64, 3104],
    [65, 128, 6176],
    [129, 256, 12320],
    [256, 256, 12320],
  ]) {
    const before = f.native.writes.length;
    const images = Array.from({ length: count! }, () => f.images[0]!);
    const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images });
    await f.draws.prepare(receipt);
    assert.deepEqual(
      _materialWrites(f.native, before).map((write) => write.bytes.length),
      [bytes]
    );
    assert.equal(receipt.commands.length, 1);
    const pipeline = _compositePass(f.native).pipelines[0]!;
    assert.ok(_fragment(pipeline).includes('array<vec4f,' + capacity + '>'));
    if (pipelines.has(capacity!)) {
      assert.equal(pipeline, pipelines.get(capacity!));
    } else {
      pipelines.set(capacity!, pipeline);
    }
    f.draws.release(receipt);
  }
  // Pipelines:8 retained screen batch programs+8 composite raster programs+1 requested presentation display+1 shared mipmap program.
  // Shaders:the original 9+composite vertex/display fragment+mipmap vertex/fragment.
  assert.equal(pipelines.size, 8);
  assert.equal(f.native.pipelines.length, 18);
  assert.equal(f.native.shaderCodes.length, 13);
  assert.equal(f.pool.statistics.residentLayers, 1);
});

/**
 * @private Inspect only the external native pipeline descriptor captured by the fixture.
 * @param pipeline Actual prepared native object returned to the production compiler.
 * @returns Exact fragment WGSL supplied at that native boundary.
 * @throws Assertion failure when the production consumer did not prepare a native fragment.
 */
function _fragment(pipeline: GPURenderPipeline): string {
  const native = pipeline as unknown as { descriptor: GPURenderPipelineDescriptor };
  return (native.descriptor.fragment!.module as unknown as { code: string }).code;
}
/**
 * @private Latest recorded tile composite raster pass,identified by its native imagery-material fragment (mip passes use another program).
 * @param native Fixture device recording actual product passes.
 * @returns The newest pass that rasterized imagery batches into a composite.
 */
/**
 * @private Batch material uploads: one complete layout block per batch, written into a uniform slab slot.
 * @param native Fixture device recording actual product writes.
 * @param from First write index to inspect.
 * @returns Writes whose length is an actual batch layout size.
 */
function _materialWrites(native: Device, from = 0): Device['writes'] {
  const sizes = new Set(
    [2, 4, 8, 16, 32, 64, 128, 256].map((capacity) => getImageryBatchLayout(capacity).byteLength)
  );
  return native.writes
    .slice(from)
    .filter((write) => (write.buffer.usage & 64) !== 0 && sizes.has(write.bytes.length));
}
function _compositePass(native: Device): Device['passes'][number] {
  for (let index = native.passes.length - 1; index >= 0; index--) {
    const pass = native.passes[index]!;
    if (pass.pipelines.length !== 0 && _fragment(pass.pipelines[0]!).includes('array<vec4f,')) {
      return pass;
    }
  }
  assert.fail('no tile composite pass was recorded');
}
/**
 * @private Whether a published command is the raw-keyed tile composite (presentation/compatibility contract).
 */
function _isRawComposite(draws: ImagerySurfaceDraw, command: unknown): boolean {
  if (command === undefined) {
    return false;
  }
  const owner = draws as unknown as {
    _colors: Map<object, unknown>;
    _states: Map<unknown, { composites: Map<object, { command: unknown }> }>;
  };
  for (const state of owner._states.values()) {
    for (const [key, composite] of state.composites) {
      if (composite.command === command && !owner._colors.has(key)) {
        return true;
      }
    }
  }
  return false;
}
/**
 * @private Whether a published command is the tile composite drawn for exactly this prepared color (keyed by the product's own state).
 */
function _isColorComposite(draws: ImagerySurfaceDraw, command: unknown, color: object): boolean {
  if (command === undefined) {
    return false;
  }
  for (const state of (
    draws as unknown as { _states: Map<unknown, { composites: Map<object, { command: unknown }> }> }
  )._states.values()) {
    if (state.composites.get(color)?.command === command) {
      return true;
    }
  }
  return false;
}

/** Both tiny and maximum-size batches must bind their own ABI in every supported color family. */
it('capacity buckets:raw Cesium UE and physical colors select the actual256and2 native programs', async () => {
  const f = await fixture(1, {
    /** Test raw textures are registered complete; nothing is deferred. */ prepareRaw() {
      return undefined;
    },
    /** Supply only an external color-source lease;GPU materials and native programs remain production. */ async prepareLinear(
      source
    ) {
      return { source, /** No external allocation is owned by this lease. */ release() {} };
    },
  });
  const images = Array.from({ length: 257 }, (_, layerId) => ({ ...f.images[0]!, layerId }));
  const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images });
  await f.draws.prepare(receipt);
  const lighting = await GlobeLightingUniforms.create(f.backend, {
    radii: [6378137, 6378137, 6356752],
    preExposure: 1,
  });
  let previous: Awaited<ReturnType<ImagerySurfaceDraw['prepareColor']>> | undefined;
  try {
    for (const format of ['presentation', 'hdr', 'unreal', 'physical', 'hdr'] as const) {
      const color = await f.draws.prepareColor(
        format,
        format === 'hdr' ? 2.2 : undefined,
        undefined,
        format === 'physical' ? lighting : undefined
      );
      f.draws.adoptColor(color);
      if (previous !== undefined) {
        f.draws.releaseColor(previous);
      }
      previous = color;
      // Every color family draws one tile composite;its pass still rasterizes both capacity batches with their own native ABI.
      const batches = _compositePass(f.native).pipelines;
      assert.equal(receipt.commands.length, 1);
      assert.equal(batches.length, 2);
      assert.ok(_fragment(batches[0]!).includes('array<vec4f,256>'));
      assert.ok(_fragment(batches[1]!).includes('array<vec4f,2>'));
      assert.notEqual(batches[0], batches[1]);
      assert.equal(f.pool.statistics.residentLayers, 1);
    }
  } finally {
    f.draws.release(receipt);
    if (previous !== undefined) {
      f.draws.releaseColor(previous);
    }
    lighting.destroy();
  }
});

/** Different native pipeline views share one real temporal binding,pose and material transaction across every batch. */
it('capacity buckets:TAA variants share a single reader and retain material validity across HDR changes', async () => {
  const f = await fixture(1, {
    /** Test raw textures are registered complete; nothing is deferred. */ prepareRaw() {
      return undefined;
    },
    /** External color lease only;temporal ownership and shaders are real product code. */ async prepareLinear(
      source
    ) {
      return { source, /** Caller continues owning the immutable source. */ release() {} };
    },
  });
  const camera = new Camera(4, 4);
  const owner = await TemporalGeometry.create(f.backend, camera);
  const images = Array.from({ length: 257 }, (_, layerId) => ({ ...f.images[0]!, layerId }));
  // Per-capacity TAA aliases belong to the batch fallback;refusing the composite target keeps that real fallback selected.
  f.native.compositeFailure = new Error('Composite refused:batch TAA contract under test');
  let receipt: ReturnType<ImagerySurfaceDraw['stage']> | undefined;
  let color: Awaited<ReturnType<ImagerySurfaceDraw['prepareColor']>> | undefined;
  try {
    await f.draws.prepareTemporal(owner);
    receipt = f.draws.stage({
      ...f.surface,
      mesh: f.mesh,
      images,
      temporal: { world: Matrix4.clone(Matrix4.IDENTITY), tile: new TemporalTileState(), geometryToken: {} },
    });
    await f.draws.prepare(receipt);
    f.draws.adoptTemporal(owner);
    for (const format of ['presentation', 'hdr', 'unreal'] as const) {
      const next = await f.draws.prepareColor(format, format === 'hdr' ? 2.2 : undefined);
      f.draws.adoptColor(next);
      if (color !== undefined) {
        f.draws.releaseColor(color);
      }
      color = next;
      const first: TemporalIndexedDraw = receipt.commands[0]!.temporal!;
      const second: TemporalIndexedDraw = receipt.commands[1]!.temporal!;
      assert.notEqual(first, second);
      assert.equal(first.binding, second.binding);
      assert.equal(first.pose, second.pose);
      assert.equal(first.material, second.material);
      assert.ok(_fragment(first.pipeline).includes('array<vec4f,256>'));
      assert.ok(_fragment(second.pipeline).includes('array<vec4f,2>'));
      const records = (owner as unknown as { _records: Set<unknown> })._records;
      assert.equal(records.size, 1);
      const before = first.materialToken;
      f.draws.setAlpha(receipt, 0, format === 'hdr' ? 0.75 : 0.5);
      assert.notEqual(first.materialToken, before);
      assert.equal(first.materialToken, second.materialToken);
      assert.equal(first.compositionToken, second.compositionToken);
      const aliases: (TemporalIndexedDraw | undefined)[] = receipt.commands.map(
        (command) => command.temporal
      );
      const buffers = f.backend.bufferCount;
      const pipelines = f.native.pipelines.length;
      f.draws.adoptTemporal(undefined);
      assert.ok(receipt.commands.every((command) => command.temporal === undefined));
      f.draws.adoptTemporal(owner);
      assert.deepEqual(
        receipt.commands.map((command) => command.temporal),
        aliases
      );
      assert.equal(f.backend.bufferCount, buffers);
      assert.equal(f.native.pipelines.length, pipelines);
    }
    f.draws.releaseTemporal(owner);
    assert.equal((owner as unknown as { _records: Set<unknown> })._records.size, 0);
    assert.ok(receipt.commands.every((command) => command.temporal === undefined));
  } finally {
    if (receipt !== undefined) {
      f.draws.release(receipt);
    }
    f.draws.releaseTemporal(owner);
    owner.destroy();
    if (color !== undefined) {
      f.draws.releaseColor(color);
    }
  }
});

/** A native failure is observable and cannot leave a partially published small-layout material. */
it('capacity buckets:native variant failure retires the unpublished material and propagates the error', async () => {
  const f = await fixture();
  const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  const materials = f.native.buffers.filter((buffer) => buffer.size === 224 || buffer.size === 128);
  f.native.pipelineFailure = new Error('Actual capacity pipeline failure');
  await assert.rejects(f.draws.prepare(receipt), /Actual capacity pipeline failure/);
  assert.equal(receipt.commands.length, 0);
  for (const material of materials) {
    assert.equal(f.backend.resources.get(material), undefined);
  }
  assert.equal(f.backend.bindGroups.getStats().pendingSize, 0);
});

/** A compiler result arriving after program destruction must not republish a retained pipeline or draw. */
it('capacity buckets:late native compilation is released after program destruction', async () => {
  const f = await fixture();
  const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  const pause = (f.native.pipelineGate = gate());
  const pending = f.draws.prepare(receipt);
  await pause.entered;
  f.draws.destroy();
  pause.finish();
  await assert.rejects(pending, /retired|destroyed|released/i);
  assert.equal(receipt.commands.length, 0);
  assert.equal(f.backend.bindGroups.getStats().pendingSize, 0);
  assert.equal(
    (f.draws as unknown as { _rawFamily: { pipelines: Map<number, unknown> } })._rawFamily.pipelines.size,
    0
  );
});

/** RawFP16 is the ordinary imagery contract;HDR toggles must not evict/recompile its one producer-owned shader. */
it('raw floating pipeline survives native HDR adoption and retires with its actual producer', async () => {
  const f = await fixture(1);
  const raw = await f.draws.prepareColor('hdr');
  const handle = raw.pipeline;
  const native = handle.pipeline;
  assert.ok(native);
  f.draws.adoptColor(raw);
  const hdr = await f.draws.prepareColor('hdr', 1);
  f.draws.adoptColor(hdr);
  f.draws.releaseColor(raw);
  assert.equal(handle.pipeline, native);
  const restored = await f.draws.prepareColor('hdr');
  assert.equal(restored.pipeline, handle);
  assert.equal(restored.pipeline.pipeline, native);
  f.draws.adoptColor(restored);
  f.draws.releaseColor(hdr);
  f.draws.releaseColor(restored);
  assert.equal(handle.pipeline, native);
  f.draws.destroy();
  assert.equal(handle.refCount, 0);
  assert.equal(handle.pipeline, undefined);
});

/** Original mesh selection ownership:keep100 actual command packets per independent tile receipt and clear every old tail on composition retirement. */
it('original mesh ownership:100 packet selections remain independent and retired tails do not survive', async () => {
  // Packet ownership belongs to the ordered-batch path;refusing the composite target keeps that real fallback selected.
  const f = await fixture(400);
  f.native.compositeFailure = new Error('Composite refused:packet ownership under test');
  const gamma = await f.draws.prepareColor('hdr', 2.2);
  f.draws.adoptColor(gamma);
  const first = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  const second = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await Promise.all([f.draws.prepare(first), f.draws.prepare(second)]);
  const selected = first.commands;
  const other = second.commands;
  const head = selected[0];
  const tail = selected[99];
  assert.equal(selected.length, 100);
  assert.equal(other.length, 100);
  assert.notEqual(selected, other);
  assert.notEqual(head, other[0]);
  await f.draws.prepare(first);
  assert.equal(first.commands, selected);
  assert.equal(selected[0], head);
  assert.equal(selected[99], tail);
  const smaller = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images.slice(0, 8) });
  await f.draws.prepare(smaller);
  assert.equal(smaller.commands.length, 2);
  f.draws.release(first);
  assert.equal(selected.length, 0);
  assert.equal(selected[99], undefined);
  assert.equal(other.length, 100);
  assert.notEqual(smaller.commands, selected);
  const empty = f.draws.stage({ ...f.surface, mesh: f.mesh, images: [] });
  await f.draws.prepare(empty);
  assert.equal(empty.commands.length, 0);
  assert.equal(other[0], second.commands[0]);
});

/**
 * @private Let the product's own asynchronous re-composite submission run;bounded so a missing submit fails the test.
 */
async function _settleComposite(f: Awaited<ReturnType<typeof fixture>>, composited: number): Promise<void> {
  for (let turn = 0; turn < 50 && f.draws.compositeStatistics.composited < composited; turn++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.equal(f.draws.compositeStatistics.composited, composited);
}

/** Raw publication draws one composite;alpha edits re-rasterize it and release returns its target to the pool. */
it('tile precomposite:raw publication draws one command,re-composites on alpha and pools its target', async () => {
  const f = await fixture();
  const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(receipt);
  const statistics = f.draws.compositeStatistics;
  const command = receipt.commands[0]!;
  assert.equal(receipt.commands.length, 1);
  assert.equal(statistics.tiles, 1);
  assert.ok(statistics.bytes > 0);
  assert.equal(statistics.composited, 1);
  const submits = f.native.submits;
  f.draws.setAlpha(receipt, 0, 0.5);
  await _settleComposite(f, 2);
  assert.equal(f.native.submits, submits + 1);
  assert.equal(receipt.commands[0], command);
  // Edits before the flush coalesce into one more submission,not one per edit.
  f.draws.setAlpha(receipt, 1, 0.75);
  f.draws.setAlpha(receipt, 2, 0.75);
  await _settleComposite(f, 3);
  assert.equal(f.native.submits, submits + 2);
  f.draws.release(receipt);
  assert.equal(statistics.tiles, 0);
  assert.equal(statistics.bytes, 0);
  assert.equal(f.native.destroyedCompositeTextures, 0);
  {
    const pool = f.draws.compositeTargetStatistics;
    assert.deepEqual([pool.created, pool.reused, pool.evicted, pool.idle, pool.inUse], [1, 0, 0, 1, 0]);
  }
});

/** A later same-size tile takes the idle target with its views,display binding and mip bindings;owner retirement destroys it. */
it('tile precomposite:a released target is reused without a new texture or its bindings', async () => {
  const f = await fixture();
  let bindings = f.native.bindings;
  const first = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(first);
  const firstBindings = f.native.bindings - bindings;
  f.draws.release(first);
  bindings = f.native.bindings;
  const second = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(second);
  assert.equal(second.commands.length, 1);
  assert.equal(f.native.compositeTextures, 1);
  {
    const pool = f.draws.compositeTargetStatistics;
    assert.deepEqual([pool.created, pool.reused, pool.evicted, pool.idle, pool.inUse], [1, 1, 0, 0, 1]);
    assert.equal(
      Object.values(pool.createdBySize).reduce((a, b) => a + b, 0),
      1
    );
  }
  assert.ok(
    f.native.bindings - bindings < firstBindings,
    'the reused target brings its display and mip bind groups'
  );
  // The reusable mip receipt encodes again for every re-composite of the new owner.
  const submits = f.native.submits;
  f.draws.setAlpha(second, 0, 0.5);
  await _settleComposite(f, 3);
  assert.equal(f.native.submits, submits + 1);
  f.draws.release(second);
  assert.equal(f.native.destroyedCompositeTextures, 0);
  f.draws.destroy();
  assert.equal(f.native.destroyedCompositeTextures, 1);
});

it('Scene compiles ordered batches only for a tile whose composite allocation fails', async () => {
  const f = await fixture(6, undefined, undefined, true);
  const input = { ...f.surface, mesh: f.mesh, images: f.images };
  const first = f.draws.stage(input);
  await f.draws.prepare(first);
  assert.ok(_isRawComposite(f.draws, first.commands[0]));
  const programs = f.native.pipelines.length;
  f.native.compositeFailure = new Error('Composite target unavailable');
  const fallback = f.draws.stage(input);
  await f.draws.prepare(fallback);
  assert.ok(fallback.commands.length > 1);
  assert.ok(!_isRawComposite(f.draws, fallback.commands[0]));
  assert.ok(f.native.pipelines.length > programs);
  assert.ok(_isRawComposite(f.draws, first.commands[0]));
});

/** A refused composite allocation is counted and the original ordered batches are drawn. */
it('tile precomposite:allocation failure falls back to the original batches', async () => {
  const f = await fixture();
  f.native.compositeFailure = new Error('Actual composite allocation failure');
  const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(receipt);
  const statistics = f.draws.compositeStatistics;
  assert.equal(receipt.commands.length, 2);
  assert.equal(statistics.failures, 1);
  assert.match(statistics.lastFailure!, /Actual composite allocation failure/);
  assert.equal(statistics.tiles, 0);
  assert.equal(statistics.bytes, 0);
});

/** Gamma,UE,physical and TAA contracts each draw their own composite variant:FP16 targets,gamma re-composition and the lit/temporal displays. */
it('tile precomposite:gamma,UE,physical and TAA contracts draw their own composite variants', async () => {
  const f = await fixture(6, {
    /** Test raw textures are registered complete; nothing is deferred. */ prepareRaw() {
      return undefined;
    },
    /** External linear-pixel lease only;composition,targets and displays are product code. */ async prepareLinear(
      source
    ) {
      return { source, /** Caller keeps the immutable source. */ release() {} };
    },
  });
  const receipt = f.draws.stage({
    ...f.surface,
    mesh: f.mesh,
    images: f.images,
    temporal: { world: Matrix4.clone(Matrix4.IDENTITY), tile: new TemporalTileState(), geometryToken: {} },
  });
  await f.draws.prepare(receipt);
  const raw = receipt.commands[0]!;
  assert.equal(receipt.commands.length, 1);
  assert.deepEqual(f.native.compositeFormats, ['rgba8unorm']);
  // Gamma reads the raw batches into an FP16 target;a real profile upload re-rasterizes the same target.
  const gamma = await f.draws.prepareColor('hdr', 2.2);
  f.draws.adoptColor(gamma);
  const gammaCommand = receipt.commands[0]!;
  assert.equal(receipt.commands.length, 1);
  assert.notEqual(gammaCommand, raw);
  assert.equal(f.native.compositeFormats.at(-1), 'rgba16float');
  assert.ok(_fragment(gammaCommand.pipeline).includes('tile precomposite display'));
  const composited = f.draws.compositeStatistics.composited;
  const textures = f.native.compositeTextures;
  gamma.profile!.setGamma(2.2);
  gamma.profile!.setGamma(1);
  await _settleComposite(f, composited + 1);
  assert.equal(f.native.compositeTextures, textures);
  assert.equal(receipt.commands[0], gammaCommand);
  assert.equal(
    f.draws.compositeStatistics.tiles,
    1,
    'an adopted gamma composite does not also keep the raw composite'
  );
  // Like SurfaceColorState,leaving HDR prepares a presentation token,which re-creates the raw composite before adoption.
  const presentation = await f.draws.prepareColor('presentation');
  f.draws.adoptColor(presentation);
  f.draws.releaseColor(gamma);
  const rawAgain = receipt.commands[0]!;
  assert.equal(receipt.commands.length, 1);
  assert.ok(_isRawComposite(f.draws, rawAgain), 'presentation draws the raw composite');
  assert.equal(
    f.native.compositeFormats.filter((format) => format === 'rgba8unorm').length,
    1,
    'the pooled raw target is reused,not re-allocated'
  );
  // UE linear reflectance and physical lighting draw FP16 composites;physical lights the composite in its display.
  const unreal = await f.draws.prepareColor('unreal');
  f.draws.adoptColor(unreal);
  assert.equal(receipt.commands.length, 1);
  assert.ok(_isColorComposite(f.draws, receipt.commands[0], unreal));
  assert.equal(f.native.compositeFormats.at(-1), 'rgba16float');
  f.draws.adoptColor(presentation);
  assert.ok(receipt.commands[0] === rawAgain, 'a still-prepared presentation keeps its raw composite');
  f.draws.releaseColor(unreal);
  const lighting = await GlobeLightingUniforms.create(f.backend, {
    radii: [6378137, 6378137, 6356752],
    preExposure: 1,
  });
  try {
    const physical = await f.draws.prepareColor('physical', undefined, undefined, lighting);
    f.draws.adoptColor(physical);
    assert.equal(receipt.commands.length, 1);
    assert.ok(_fragment(receipt.commands[0]!.pipeline).includes('under natural lighting'));
    f.draws.adoptColor(presentation);
    f.draws.releaseColor(physical);
  } finally {
    lighting.destroy();
  }
  assert.ok(receipt.commands[0] === rawAgain);
  // TAA keeps the one raw composite and adds its temporal display alias.
  const owner = await TemporalGeometry.create(f.backend, new Camera(4, 4));
  try {
    await f.draws.prepareTemporal(owner);
    f.draws.adoptTemporal(owner);
    assert.equal(receipt.commands.length, 1);
    assert.ok(receipt.commands[0] === rawAgain);
    assert.ok(rawAgain.temporal !== undefined);
    f.draws.adoptTemporal(undefined);
    assert.equal(rawAgain.temporal, undefined);
  } finally {
    f.draws.releaseTemporal(owner);
    owner.destroy();
  }
  assert.equal(f.draws.compositeStatistics.failures, 0, f.draws.compositeStatistics.lastFailure);
  f.draws.release(receipt);
  f.draws.releaseColor(presentation);
});

/** Original two-consumer mesh ownership:the actual shared geometry does not imply shared per-consumer uniform addresses. */
it('original mesh ownership:two draw owners isolate uniforms and retire only the selected owner', async () => {
  const f = await fixture(1);
  const secondOwner = await ImagerySurfaceDraw.create(f.backend, f.pool);
  try {
    const values = { ...f.surface.values, mvp: Float64Array.from(Matrix4.IDENTITY) };
    values.mvp[12] = 0.5;
    const first = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
    const second = secondOwner.stage({ ...f.surface, values, mesh: f.mesh, images: f.images });
    await Promise.all([f.draws.prepare(first), secondOwner.prepare(second)]);
    const a = first.commands[0]!;
    const b = second.commands[0]!;
    const left = a.bindings.records[0]!;
    const right = b.bindings.records[0]!;
    const rightNative = right.bindGroup;
    assert.equal(a.positions, b.positions);
    assert.equal(a.indices, b.indices);
    assert.notEqual(left, right);
    assert.notEqual(left.bindings[0]!.resource, right.bindings[0]!.resource);
    f.backend.beginUniformFrame();
    try {
      a.bindings.writeUniforms();
      b.bindings.writeUniforms();
      f.backend.flushUniformPages();
    } finally {
      f.backend.endUniformFrame(true);
    }
    const leftWrite = f.native.writes.find((row) => row.buffer === left.bindings[0]!.resource.resource)!;
    const rightWrite = f.native.writes.find((row) => row.buffer === right.bindings[0]!.resource.resource)!;
    assert.equal(new Float32Array(leftWrite.bytes.buffer)[12], 0);
    assert.equal(new Float32Array(rightWrite.bytes.buffer)[12], 0.5);
    f.draws.destroy();
    assert.equal(first.commands.length, 0);
    assert.equal(second.commands[0], b);
    assert.equal(right.bindGroup, rightNative);
    assert.notEqual(f.backend.resources.get(b.positions), undefined);
    f.backend.beginUniformFrame();
    try {
      b.bindings.writeUniforms();
      assert.equal(f.backend.flushUniformPages().calls, 0);
    } finally {
      f.backend.endUniformFrame(true);
    }
    assert.equal(f.pool.isDestroyed(), false);
  } finally {
    secondOwner.destroy();
  }
});

/** Original foreign/retired owner rejection is enforced at the current receipt/preparation boundary before native association. */
it('original mesh ownership:foreign receipts and retired owners cannot prepare new uniform readers', async () => {
  const f = await fixture(1);
  const secondOwner = await ImagerySurfaceDraw.create(f.backend, f.pool);
  try {
    const prepared = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
    const before = { buffers: f.backend.bufferCount, bindings: f.native.bindings };
    await assert.rejects(secondOwner.prepare(prepared), /foreign|released/);
    assert.equal(f.backend.bufferCount, before.buffers);
    assert.equal(f.native.bindings, before.bindings);
    secondOwner.destroy();
    const buffers = f.backend.bufferCount;
    assert.throws(
      () => secondOwner.stage({ ...f.surface, mesh: f.mesh, images: f.images }),
      /destroyed|retired/
    );
    assert.equal(f.backend.bufferCount, buffers);
    await f.draws.prepare(prepared);
    assert.equal(prepared.commands.length, 1);
  } finally {
    secondOwner.destroy();
  }
});
afterEach(() => {
  for (const owner of collectionOwners) {
    owner.collection.destroy();
    owner.resources.destroy();
  }
  collectionOwners.length = 0;
  for (const owner of owners) {
    owner.draws.destroy();
    owner.pool.destroy();
    owner.backend.destroy();
  }
  owners.length = 0;
});
/** Build all actual production owners via only external device/context ports. */
async function fixture(count = 6, colorSources?: ImageryColorSourceProvider, maximumBytes?: number, preferComposite = false) {
  const native = new Device();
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
    GPUBufferUsage: { COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  });
  const canvas = {
    width: 4,
    height: 4,
    getContext: () => ({ configure() {}, unconfigure() {} }),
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
  assert.equal(native.destroyedTextures, 1);
  assert.equal(native.submits, 0);
  native.destroyedTextures = 0;
  const pool = new ImageryTextureArrayPool({
    backend,
    ...(maximumBytes === undefined ? {} : { maximumBytes }),
  });
  const draws = await ImagerySurfaceDraw.create(backend, pool, colorSources, false, preferComposite);
  owners.push({ draws, pool, backend });
  const images: ImagerySurfaceImage[] = [];
  for (let index = 0; index < count; index++) {
    const texture = backend.createTextureResource({
      size: { width: 4, height: 4 },
      format: 'rgba8unorm',
      usage: 5,
    });
    const source = pool.registerSource({ texture, sampler: { minFilter: 'linear', magFilter: 'linear' } });
    if (maximumBytes === undefined) {
      pool.resolveBatch([source]);
    }
    images.push({
      source,
      layerId: index,
      alpha: 0.25,
      mapping: {
        textureCoordinateRectangle: [0, 0, 1, 1],
        translationAndScale: [index, 0, 1, 1],
        useWebMercatorT: index % 2 === 1,
      },
    });
  }
  const positions = backend.createBufferResource({ size: 60, usage: 32 });
  const indices = backend.createBufferResource({ size: 8, usage: 16 });
  const surface = {
    command: { positions, indices, indexCount: 3, indexFormat: 'uint16' as const },
    values: {
      mvp: Float64Array.from(Matrix4.IDENTITY),
      color: [0, 0, 1, 1],
      center: [0, 0, 0, 0],
      anchorHigh: [0, 0, 0, 0],
      anchorLow: [0, 0, 0, 0],
      cameraHigh: [0, 0, 0, 0],
      cameraLow: [0, 0, 0, 0],
    },
  };
  const mesh = {
    vertices: new Float32Array([0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
    webMercatorT: new Float32Array([0, 0.25, 1]),
  };
  return { native, backend, pool, draws, images, surface, mesh };
}

type TileSelection = ReturnType<ImageryLayerCollection['_prepareTile']>;
/**
 * @private External linear-pixel port;all residency,material and color ownership stays in the actual consumer.
 * @param count Independent raw source textures,initially without array residency.
 * @returns Native fixture plus observable source leases and real raw/linear receipts.
 * @throws Actual native setup or production preparation failure.
 */
async function _profileFixture(count = 2) {
  let f!: Awaited<ReturnType<typeof fixture>>;
  const linear = new Map<ImagerySurfaceImage['source'], ImagerySurfaceImage['source']>();
  const stats = { leases: 0 };
  f = await fixture(
    count,
    {
      /** Test raw textures are registered complete; nothing is deferred. */ prepareRaw() {
        return undefined;
      },
      /** Prepare external sRGB pixels only;the product decides whether and when they enter an array. */ async prepareLinear(
        source
      ) {
        let derived = linear.get(source);
        if (derived === undefined) {
          const texture = f.backend.createTextureResource({
            size: { width: 4, height: 4 },
            format: 'rgba8unorm-srgb',
            usage: 5,
          });
          derived = f.pool.registerSource({ texture, sampler: { minFilter: 'linear', magFilter: 'linear' } });
          linear.set(source, derived);
        }
        stats.leases++;
        return {
          source: derived,
          /** Release this external pixel borrow after the actual material reader retires. */ release() {
            stats.leases--;
          },
        };
      },
    },
    512
  );
  return { ...f, linear, stats };
}
/** Linear-only ownership must not reserve a second unused raw material or array layer for each image. */
it('linear-only publication retains only sampled array readers and preserves canonical raw sources', async () => {
  const f = await _profileFixture();
  const color = await f.draws.prepareColor('unreal');
  f.draws.adoptColor(color);
  const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(receipt);
  assert.equal(receipt.commands.length, 1);
  assert.ok(_isColorComposite(f.draws, receipt.commands[0], color));
  assert.equal(f.draws.compositeStatistics.tiles, 1, 'Linear-only must not also keep a raw composite');
  assert.equal(f.pool.statistics.residentLayers, 2);
  assert.equal(f.stats.leases, 2);
  for (const image of f.images) {
    assert.equal(f.pool.getResidency(image.source), undefined);
    assert.ok(f.pool.getResidency(f.linear.get(image.source)!));
  }
  assert.equal(f.pool.sourceCount, 4);
  const before = f.native.writes.length;
  f.draws.setAlpha(receipt, 0, 0.75);
  assert.equal(f.native.writes.length, before + 1);
  assert.equal(f.native.writes.at(-1)!.offset, 64);
});
/** A cold raw switch prepares real readers while the complete linear drawing remains active. */
it('cold raw restoration waits for native materials before adoption and releases unused linear readers', async () => {
  const f = await _profileFixture();
  const linear = await f.draws.prepareColor('unreal');
  f.draws.adoptColor(linear);
  const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(receipt);
  assert.equal(f.pool.statistics.residentLayers, 2);
  const command = receipt.commands[0]!;
  const pipeline = command.pipeline;
  const binding = command.bindings.bindGroups[2];
  const pause = (f.native.bindingGate = gate());
  const pending = f.draws.prepareColor('presentation');
  await pause.entered;
  assert.ok(_isColorComposite(f.draws, command, linear));
  assert.equal(receipt.commands[0], command);
  assert.equal(command.pipeline, pipeline);
  assert.equal(command.bindings.bindGroups[2], binding);
  pause.finish();
  const raw = await pending;
  assert.equal(command.pipeline, pipeline);
  // The restored raw contract publishes the tile composite (rasterized from the raw batches) instead of the linear batch packet.
  f.draws.adoptColor(raw);
  f.draws.releaseColor(linear);
  f.pool.releaseUnusedResidencies();
  assert.equal(receipt.commands.length, 1);
  assert.ok(receipt.commands[0] !== command);
  assert.equal(f.draws.compositeStatistics.tiles, 1);
  assert.equal(f.draws.compositeStatistics.failures, 0);
  assert.equal(f.stats.leases, 0);
  assert.equal(f.pool.statistics.residentLayers, 2);
  for (const image of f.images) {
    assert.ok(f.pool.getResidency(image.source));
    assert.equal(f.pool.getResidency(f.linear.get(image.source)!), undefined);
  }
});
/** Cancelling a raw candidate must release its late native result without changing or retiring the current linear readers. */
it('cancelled cold raw restoration preserves the current linear drawing and returns all candidate readers', async () => {
  const f = await _profileFixture();
  const linear = await f.draws.prepareColor('unreal');
  f.draws.adoptColor(linear);
  const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(receipt);
  assert.equal(f.pool.statistics.residentLayers, 2);
  const command = receipt.commands[0]!;
  const pipeline = command.pipeline;
  const binding = command.bindings.bindGroups[2];
  const pause = (f.native.bindingGate = gate());
  const controller = new AbortController();
  const pending = f.draws.prepareColor('presentation', undefined, controller.signal);
  await pause.entered;
  controller.abort();
  pause.finish();
  await assert.rejects(pending, /cancel|supersed|stale/i);
  f.pool.releaseUnusedResidencies();
  assert.equal(receipt.commands[0], command);
  assert.ok(_isColorComposite(f.draws, command, linear));
  assert.equal(command.pipeline, pipeline);
  assert.equal(command.bindings.bindGroups[2], binding);
  assert.equal(f.pool.statistics.residentLayers, 2);
  assert.equal(f.stats.leases, 2);
  for (const image of f.images) {
    assert.equal(f.pool.getResidency(image.source), undefined);
  }
  assert.equal(f.backend.bindGroups.getStats().pendingSize, 0);
});
/** A real old-plus-new working set can exceed the finite budget even though either profile fits alone;the old complete drawing must survive. */
it('cold raw restoration reports genuine overlap capacity without retiring the current linear drawing', async () => {
  const f = await _profileFixture(5);
  const linear = await f.draws.prepareColor('unreal');
  f.draws.adoptColor(linear);
  const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(receipt);
  assert.equal(f.pool.statistics.residentLayers, 5);
  const commands = [...receipt.commands];
  const pipelines = commands.map((command) => command.pipeline);
  const materials = commands.map((command) => command.bindings.records[2]);
  const buffers = f.backend.bufferCount;
  await assert.rejects(f.draws.prepareColor('presentation'), { name: 'ImageryArrayCapacityError' });
  f.pool.releaseUnusedResidencies();
  assert.ok(f.pool.statistics.reservationFailures > 0);
  assert.equal(f.pool.statistics.residentLayers, 5);
  assert.equal(f.backend.bufferCount, buffers);
  assert.equal(f.stats.leases, 5);
  assert.deepEqual(receipt.commands, commands);
  for (let index = 0; index < commands.length; index++) {
    assert.equal(commands[index]!.pipeline, pipelines[index]);
    assert.equal(commands[index]!.bindings.records[2], materials[index]);
  }
  for (const image of f.images) {
    assert.equal(f.pool.getResidency(image.source), undefined);
    assert.ok(f.pool.getResidency(f.linear.get(image.source)!));
  }
  f.draws.release(receipt);
  assert.equal(f.stats.leases, 0);
});
interface CollectionAccess {
  _pool: ImageryTextureArrayPool;
  _program: ImagerySurfaceDraw;
  _textures: ImageryLayerCollection['_textures'];
  _tiles: Map<EllipsoidSurfaceTile, TileSelection>;
  _prepareTile: ImageryLayerCollection['_prepareTile'];
  _publish: ImageryLayerCollection['_publish'];
  _deactivate: ImageryLayerCollection['_deactivate'];
  _update(state: TileSelection): void;
  _releaseCachedResidencies(): number;
}
/**
 * @private Compose actual collection/resource/publication/array owners around the native GPU port.
 * @param count Independently owned immutable source receipts.
 * @param maximumBytes Finite array budget;two4x4layers use128bytes.
 * @param colorSources Optional external linear-source preparation boundary.
 * @returns Real owners and their native observations;no cache recovery or publication algorithm is reproduced here.
 * @throws Actual setup failures.
 */
async function _collectionFixture(
  count: number,
  maximumBytes: number,
  colorSources?: ImageryColorSourceProvider,
  scheduleTileErrors?: () => void
) {
  const f = await fixture(count, colorSources, maximumBytes);
  const sent: { type: string; id: number }[] = [];
  const port: ResourcePort = {
    onmessage: null,
    onmessageerror: null,
    /** Native channel start only. */ start() {},
    /** Record external protocol requests without implementing loader or cache behavior. */ postMessage(
      value
    ) {
      sent.push(value as (typeof sent)[number]);
    },
    /** Native channel release only. */ close() {},
  };
  const opening = ResourceClient.connect(port);
  port.onmessage!({
    data: { type: 'ready', version: RESOURCE_PROTOCOL_VERSION, maximumInFlight: 8 },
  } as MessageEvent<unknown>);
  const resources = await opening;
  const changes: ImageryLayerSnapshot[] = [];
  const collection = new ImageryLayerCollection(
    f.backend,
    resources,
    /** Observe actual layer failures without replacing production error handling. */ (state) => {
      changes.push(state);
    },
    undefined,
    scheduleTileErrors
  );
  const access = collection as unknown as CollectionAccess;
  // All source receipts already belong to f.pool;replace the still-empty collection pool before any demand/program work.
  access._pool.destroy();
  access._pool = f.pool;
  (access._textures as unknown as { _pool: ImageryTextureArrayPool })._pool = f.pool;
  access._program = f.draws;
  collectionOwners.push({ collection, resources });
  return { ...f, collection, access, resources, changes, port, sent };
}
/**
 * @private Supply an accepted terrain publication to the actual tile-selection owner.
 * @param f Real fixture geometry;this test does not exercise geographic mapping or CPU meshing.
 * @returns Actual production TileSelection,using the real geometry/buffers and publication identity.
 * @throws Actual selection failure.
 */
function _collectionTile(f: Awaited<ReturnType<typeof _collectionFixture>>): TileSelection {
  const data = {
    draw: f.surface,
    renderedMesh: f.mesh,
    publication: { identity: {} },
  } as unknown as EllipsoidSurfaceTile;
  return f.access._prepareTile(data);
}
/**
 * @private Publish retained test-owned source pixels through the actual bounded ResourceClient and native draw path.
 * @param f Actual collection and GPU/resource owners.
 * @param tile Accepted tile-selection identity.
 * @param images Source receipts whose native lifetime remains owned by the fixture.
 * @returns Completion of the real publication,including its normal failure notification.
 * @throws Actual errors outside the production publication error boundary.
 */
async function _publishImages(
  f: Awaited<ReturnType<typeof _collectionFixture>>,
  tile: TileSelection,
  images: ImagerySurfaceImage[]
): Promise<void> {
  tile.preparing = true;
  await f.access._publish(tile, images, [], tile.revision, tile.data.publication!, true, images.length);
}
/**
 * @private Add the ordinary layer error observer to a manually supplied accepted content record.
 * @param tile Actual TileSelection used by the real publication method.
 * @returns No value;only error metadata is supplied,not mapping or rendering behavior.
 */
function _observeLayerFailure(tile: TileSelection): void {
  tile.associations.push({
    layer: { id: 99, status: 'ready', revision: 0, configuration: { show: true, alpha: 1 } },
    ancestors: [],
  } as unknown as TileSelection['associations'][number]);
}

/** Verify real bounded replacement admission and its native cancellation boundary.
 * @param cancelFirst Whether actual view departure cancels the held first transaction.
 * @returns Completion with correct old coverage,one deferred dirty tile and native resources within the six-slot budget.
 * @throws Original capacity,layer failure,ownership or progress assertion.
 * @private
 */
async function _verifyMaterialAdmission(cancelFirst: boolean): Promise<void> {
  const f = await _collectionFixture(0, 24);
  const first = _collectionTile(f);
  const second = _collectionTile(f);
  const nativeBitmap = Object.getOwnPropertyDescriptor(globalThis, 'ImageBitmap');
  const nativeDecode = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  /** Native image lifetime only;real ResourceClient cloning and texture preparation remain production implementations. */
  class Bitmap {
    width = 1;
    height = 1;
    /** Release the external native bitmap after actual product upload. */ close(): void {
      this.width = 0;
      this.height = 0;
    }
  }
  Object.defineProperty(globalThis, 'ImageBitmap', { configurable: true, writable: true, value: Bitmap });
  Object.defineProperty(globalThis, 'createImageBitmap', {
    configurable: true,
    writable: true,
    /** External native clone only. */ value: async () => new Bitmap(),
  });
  const pause = gate();
  try {
    // Use the real texture loader for raw and linear sources,not a replacement composition or cache implementation.
    f.draws.destroy();
    f.draws = await ImagerySurfaceDraw.create(f.backend, f.pool, f.access._textures);
    f.access._program = f.draws;
    owners.push({ draws: f.draws, pool: f.pool, backend: f.backend });
    const options = readImageryLayerOptions({
      source: {
        type: 'url-template',
        url: 'https://imagery.test/{z}/{x}/{y}.png',
        tilingScheme: 'geographic',
        tileWidth: 1,
        tileHeight: 1,
        maximumLevel: 2,
      },
    });
    const source = await f.access._textures.open(options.configuration.source);
    const tiles = [first, second, first, second];
    const leases = tiles.map((tile, index) => f.access._textures.acquire(source, index, 0, 2, false, tile));
    const replied = new Set<number>();
    f.access._textures.dispatch();
    for (let turn = 0; turn < 200 && leases.some((lease) => lease.state !== 'ready'); turn++) {
      for (const packet of f.sent) {
        if (packet.type === 'request' && !replied.has(packet.id)) {
          replied.add(packet.id);
          f.port.onmessage!({
            data: {
              type: 'result',
              version: RESOURCE_PROTOCOL_VERSION,
              id: packet.id,
              operation: 'image',
              success: true,
              opaque: false,
              result: new Bitmap(),
            },
          } as MessageEvent<unknown>);
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    assert.ok(
      leases.every((lease) => lease.state === 'ready'),
      JSON.stringify(leases.map((lease) => ({ state: lease.state, error: String(lease.error) })))
    );
    // Codex,2026-11-01:both profiles are actual readers in this six-slot regression;an owned pending raw token retains the original reservation boundary.
    await f.draws.prepareColor('presentation');
    const color = await f.draws.prepareColor('unreal');
    f.draws.adoptColor(color);
    const mapping = {
      textureCoordinateRectangle: [0, 0, 1, 1],
      translationAndScale: [0, 0, 1, 1],
      useWebMercatorT: false,
    } as const;
    // The actual loader owns these leases;only already-admitted geographic mapping metadata is supplied by this focused fixture.
    for (let index = 0; index < 2; index++) {
      const tile = tiles[index]!;
      const lease = leases[index]!;
      tile.associations.push({
        layer: { id: index, configuration: { show: true, alpha: 1 }, status: 'ready', revision: 0 },
        lease,
        selected: lease,
        selectedMapping: mapping,
        ancestors: [],
      } as unknown as TileSelection['associations'][number]);
      f.access._update(tile);
      for (let turn = 0; turn < 200 && tile.preparing; turn++) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      assert.equal(tile.preparing, false);
      assert.ok(tile.current);
    }
    const previous = [first.current, second.current];
    assert.equal(f.pool.statistics.residentLayers, 4);
    f.native.bindingGate = pause;
    for (let index = 0; index < 2; index++) {
      const tile = tiles[index]!;
      const association = tile.associations[0]!;
      f.access._textures.release(association.lease!, tile);
      association.lease = association.selected = leases[index + 2]!;
      tile.dirty = true;
      f.access._update(tile);
    }
    let entered = false;
    void pause.entered.then(() => {
      entered = true;
    });
    for (let turn = 0; turn < 200 && !entered; turn++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    assert.equal(
      entered,
      true,
      JSON.stringify({
        failures: f.changes,
        pool: f.pool.statistics,
        first: { preparing: first.preparing, dirty: first.dirty },
        second: { preparing: second.preparing, dirty: second.dirty },
        resources: f.resources.diagnostics,
      })
    );
    const held = {
      resident: f.pool.statistics.residentLayers,
      first: first.current === previous[0],
      second: second.current === previous[1],
      secondDirty: second.dirty,
    };
    if (cancelFirst) {
      f.access._deactivate(first);
      f.access._update(second);
      assert.equal(
        second.preparing,
        false,
        'Cancellation must keep the material lane until native validation really settles'
      );
      assert.equal(second.dirty, true);
      assert.equal(f.pool.statistics.residentLayers, held.resident);
    }
    pause.finish();
    for (let turn = 0; turn < 200 && (first.preparing || second.preparing); turn++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    // Revisit an existing dirty tile through the normal selection update,without an extra queue or retry timer in product code.
    if (second.dirty) {
      f.access._update(second);
    }
    for (let turn = 0; turn < 200 && second.preparing; turn++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    assert.equal(f.changes.length, 0, JSON.stringify({ held, failures: f.changes }));
    assert.equal(held.resident, 5, 'The held first replacement must leave space for its linear source');
    assert.equal(held.first, true);
    assert.equal(held.second, true);
    assert.equal(held.secondDirty, true);
    if (!cancelFirst) {
      assert.notEqual(first.current, previous[0]);
      assert.ok(_isColorComposite(f.draws, first.current?.commands[0], color));
    }
    assert.notEqual(second.current, previous[1]);
    assert.ok(_isColorComposite(f.draws, second.current?.commands[0], color));
    assert.equal(first.preparing, false);
    assert.equal(second.preparing, false);
    assert.equal(f.resources.diagnostics.pending, 0);
    assert.equal(f.pool.statistics.allocatedBytes, 24);
  } finally {
    pause.finish();
    f.native.bindingGate = undefined;
    if (nativeBitmap === undefined) {
      Reflect.deleteProperty(globalThis, 'ImageBitmap');
    } else {
      Object.defineProperty(globalThis, 'ImageBitmap', nativeBitmap);
    }
    if (nativeDecode === undefined) {
      Reflect.deleteProperty(globalThis, 'createImageBitmap');
    } else {
      Object.defineProperty(globalThis, 'createImageBitmap', nativeDecode);
    }
  }
}
/** Two replacement transactions fit after each old material retires;simultaneous raw reservations must not prevent either linear completion. */
it(
  'ordinary material admission completes two replacements without pinning an unfinished second raw batch',
  { timeout: 3000 },
  () => _verifyMaterialAdmission(false)
);
/** Cancelling demand does not pretend that the actual pending native validation has already completed. */
it(
  'ordinary material admission preserves its native lane through view cancellation and resumes the next dirty tile',
  { timeout: 3000 },
  () => _verifyMaterialAdmission(true)
);

/** Actual pressure may retire cached imagery independently from terrain and must preserve both active and unfinished records. */
it('imagery pressure retires only inactive settled caches and restores their same source on reentry', async () => {
  const f = await _collectionFixture(6, 256);
  const active = _collectionTile(f);
  const cached = _collectionTile(f);
  const pending = _collectionTile(f);
  await _publishImages(f, active, [f.images[0]!]);
  await _publishImages(f, cached, [f.images[1]!]);
  await _publishImages(f, pending, [f.images[2]!]);
  f.access._deactivate(cached);
  f.access._deactivate(pending);
  pending.preparing = true;
  f.pool.resolveBatch([f.images[3]!.source]);
  const live = f.pool.getResidency(f.images[0]!.source);
  const waiting = f.pool.getResidency(f.images[2]!.source);
  const geometry = active.data.draw!.command.positions;
  const target = _collectionTile(f);
  await _publishImages(f, target, [f.images[4]!]);
  assert.equal(target.current?.commands.length, 1);
  assert.equal(f.changes.length, 0);
  assert.equal(f.access._tiles.has(cached.data), false);
  assert.equal(f.access._tiles.has(pending.data), true);
  assert.equal(pending.current?.commands.length, 1);
  assert.equal(active.current?.commands.length, 1);
  assert.equal(f.pool.getResidency(f.images[0]!.source), live);
  assert.equal(f.pool.getResidency(f.images[2]!.source), waiting);
  assert.equal(f.pool.getResidency(f.images[3]!.source), undefined);
  assert.equal(active.data.draw!.command.positions, geometry);
  assert.equal(f.pool.statistics.banks, 2);
  const restored = f.access._prepareTile(cached.data);
  assert.notEqual(restored, cached);
  await _publishImages(f, restored, [f.images[1]!]);
  assert.equal(restored.current?.commands.length, 1);
  assert.equal(f.pool.sourceCount, 6);
  assert.equal(f.changes.length, 0);
  pending.preparing = false;
});
/** The true active working set can exceed the byte ceiling;one recovery must not become an unbounded retry queue. */
it('imagery pressure reports an oversized live working set after at most one recovery', async () => {
  const f = await _collectionFixture(4, 128);
  const active = _collectionTile(f);
  const cached = _collectionTile(f);
  await _publishImages(f, active, [f.images[0]!]);
  await _publishImages(f, cached, [f.images[1]!]);
  f.access._deactivate(cached);
  const target = _collectionTile(f);
  _observeLayerFailure(target);
  let attempts = 0;
  const stage = f.draws.stage.bind(f.draws);
  f.draws.stage = /** Count actual production staging attempts only. */ (input) => {
    attempts++;
    return stage(input);
  };
  const pinned = f.pool.getResidency(f.images[0]!.source);
  await _publishImages(f, target, f.images.slice(2));
  assert.equal(attempts, 2);
  assert.equal(target.current, undefined);
  assert.equal(f.changes.length, 1);
  assert.equal(f.changes[0]!.error!.name, 'ImageryArrayCapacityError');
  assert.equal(active.current?.commands.length, 1);
  assert.equal(f.pool.getResidency(f.images[0]!.source), pinned);
  assert.equal(f.pool.statistics.allocatedBytes, 128);
  assert.equal(f.resources.diagnostics.pending, 0);
});
/** Native queue failure is a real error,not an invitation to evict unrelated cached imagery. */
it('imagery native submission failure stays observable without pressure eviction', async () => {
  const f = await _collectionFixture(3, 384);
  const active = _collectionTile(f);
  const cached = _collectionTile(f);
  await _publishImages(f, active, [f.images[0]!]);
  await _publishImages(f, cached, [f.images[1]!]);
  f.access._deactivate(cached);
  const target = _collectionTile(f);
  _observeLayerFailure(target);
  f.native.queue.submit = /** Inject only the external native queue failure. */ () => {
    throw new Error('Actual native submit failed');
  };
  await _publishImages(f, target, [f.images[2]!]);
  assert.equal(target.current, undefined);
  assert.equal(f.changes.length, 1);
  assert.equal(f.changes[0]!.error!.message, 'Actual native submit failed');
  assert.equal(f.access._tiles.has(cached.data), true);
  assert.equal(cached.current?.commands.length, 1);
  assert.equal(active.current?.commands.length, 1);
  assert.equal(f.resources.diagnostics.pending, 0);
});
/** Pressure may first arise after raw preparation fits. One independent pinned raw reader preserves that boundary with shared compatible banks too.
 * Modification: Codex,2026-10-31 — the original three-source384-byte fixture now exactly fits both profiles;retain one extra real source so the derived admission must still reclaim the cached tile.
 */
it('imagery pressure also recovers when only the derived linear page is full', async () => {
  let f!: Awaited<ReturnType<typeof _collectionFixture>>;
  let leases = 0;
  let targetPreparations = 0;
  const derived = new Map<ImagerySurfaceImage['source'], ImagerySurfaceImage['source']>();
  f = await _collectionFixture(4, 384, {
    /** Test raw textures are registered complete; nothing is deferred. */ prepareRaw() {
      return undefined;
    },
    /** External linear-pixel producer only;all page admission,release and retry is production code. */ async prepareLinear(
      source
    ) {
      if (source === f.images[2]!.source) {
        targetPreparations++;
        assert.ok(
          f.pool.getResidency(source),
          'Raw target must fit before its derived allocation pressures the budget'
        );
      }
      let linear = derived.get(source);
      if (linear === undefined) {
        const texture = f.backend.createTextureResource({
          size: { width: 4, height: 4 },
          format: 'rgba8unorm-srgb',
          usage: 5,
        });
        linear = f.pool.registerSource({ texture, sampler: { minFilter: 'linear', magFilter: 'linear' } });
        derived.set(source, linear);
      }
      leases++;
      return {
        source: linear,
        /** Release this actual derived source lease once its material retires. */ release() {
          leases--;
        },
      };
    },
  });
  const color = await f.draws.prepareColor('unreal');
  f.draws.adoptColor(color);
  // Preserve the original two-profile pressure assertions with an actual pending raw contract,not an unused backup.
  await f.draws.prepareColor('presentation');
  const active = _collectionTile(f);
  const cached = _collectionTile(f);
  await _publishImages(f, active, [f.images[0]!]);
  await _publishImages(f, cached, [f.images[1]!]);
  f.access._deactivate(cached);
  f.pool.retainBatch([f.images[3]!.source]);
  const target = _collectionTile(f);
  await _publishImages(f, target, [f.images[2]!]);
  assert.equal(targetPreparations, 2);
  assert.ok(f.pool.statistics.reservationFailures > 0);
  assert.equal(target.current?.commands.length, 1);
  assert.ok(_isColorComposite(f.draws, target.current!.commands[0], color));
  assert.equal(f.access._tiles.has(cached.data), false);
  assert.equal(active.current?.commands.length, 1);
  assert.equal(leases, 2);
  assert.equal(f.changes.length, 0);
  assert.equal(f.pool.statistics.allocatedBytes, 384);
  f.pool.releaseBatch([f.images[3]!.source]);
  f.collection.destroy();
  assert.equal(leases, 0);
});

/** Concurrent async capacity failures can outlive a neighbor's recovery. Zero newly freed slots does not mean the now-shared pool is still full. */
it(
  'imagery concurrent pressure retries after another publication has already freed the shared slots',
  { timeout: 3000 },
  async () => {
    const bothWaiting = gate();
    const resume = gate();
    const recoveries: number[] = [];
    let f!: Awaited<ReturnType<typeof _collectionFixture>>;
    let targetPreparations = 0;
    let leases = 0;
    const derived = new Map<ImagerySurfaceImage['source'], ImagerySurfaceImage['source']>();
    f = await _collectionFixture(3, 256, {
      /** Test raw textures are registered complete; nothing is deferred. */ prepareRaw() {
        return undefined;
      },
      /** Hold only the external source completion until both real publications have staged their shared raw image. */
      async prepareLinear(source) {
        if (source === f.images[1]!.source && targetPreparations++ < 2) {
          if (targetPreparations === 2) {
            bothWaiting.enter();
          }
          await resume.completed;
        }
        let linear = derived.get(source);
        if (linear === undefined) {
          const texture = f.backend.createTextureResource({
            size: { width: 4, height: 4 },
            format: 'rgba8unorm-srgb',
            usage: 5,
          });
          linear = f.pool.registerSource({ texture, sampler: { minFilter: 'linear', magFilter: 'linear' } });
          derived.set(source, linear);
        }
        leases++;
        return {
          source: linear,
          /** Observe real source ownership;do not retain failed candidates. */ release() {
            leases--;
          },
        };
      },
    });
    // Keep a real pending raw reader so this remains the original shared-raw/concurrent-linear pressure case.
    await f.draws.prepareColor('presentation');
    const color = await f.draws.prepareColor('unreal');
    f.draws.adoptColor(color);
    const active = _collectionTile(f);
    await _publishImages(f, active, [f.images[0]!]);
    const pinned = f.pool.getResidency(f.images[0]!.source);
    const activeCommand = active.current!.commands[0];
    f.pool.resolveBatch([f.images[2]!.source]);
    const reclaim = f.access._releaseCachedResidencies.bind(f.access);
    f.access._releaseCachedResidencies =
      /** Observe each actual recovery result without replacing its release decisions. */ () => {
        const released = reclaim();
        recoveries.push(released);
        return released;
      };
    const left = _collectionTile(f);
    const right = _collectionTile(f);
    _observeLayerFailure(left);
    _observeLayerFailure(right);
    const first = _publishImages(f, left, [f.images[1]!]);
    const second = _publishImages(f, right, [f.images[1]!]);
    await bothWaiting.entered;
    assert.equal(f.pool.statistics.residentLayers, 4);
    resume.finish();
    await Promise.all([first, second]);
    assert.equal(
      f.changes.length,
      0,
      'Capacity cleared by another publication must not permanently fail the layer.'
    );
    assert.equal(left.current?.commands.length, 1);
    assert.equal(right.current?.commands.length, 1);
    assert.equal(active.current!.commands[0], activeCommand);
    assert.equal(f.pool.getResidency(f.images[0]!.source), pinned);
    assert.ok(recoveries.some((count) => count > 0));
    assert.ok(recoveries.includes(0));
    assert.equal(f.pool.getResidency(f.images[2]!.source), undefined);
    assert.equal(f.pool.statistics.residentLayers, 4);
    assert.equal(f.pool.statistics.allocatedBytes, 256);
    assert.equal(targetPreparations, 4);
    assert.equal(leases, 3);
    f.collection.destroy();
    assert.equal(leases, 0);
    assert.equal(f.resources.diagnostics.pending, 0);
  }
);

/** With every physical slot retained,zero reclamation still permits only the single bounded retry;real oversize remains an observable failure. */
it('imagery zero-reclamation pressure remains bounded when the live set truly cannot fit', async () => {
  const f = await _collectionFixture(3, 128);
  const left = _collectionTile(f);
  const right = _collectionTile(f);
  await _publishImages(f, left, [f.images[0]!]);
  await _publishImages(f, right, [f.images[1]!]);
  const leftCommand = left.current!.commands[0];
  const rightCommand = right.current!.commands[0];
  const target = _collectionTile(f);
  _observeLayerFailure(target);
  let attempts = 0;
  let recoveries = 0;
  const stage = f.draws.stage.bind(f.draws);
  const reclaim = f.access._releaseCachedResidencies.bind(f.access);
  f.draws.stage = /** Count real native staging attempts,without replacing admission. */ (input) => {
    attempts++;
    return stage(input);
  };
  f.access._releaseCachedResidencies =
    /** Observe the real zero-release result and the bounded recovery count. */ () => {
      recoveries++;
      const released = reclaim();
      assert.equal(released, 0);
      return released;
    };
  await _publishImages(f, target, [f.images[2]!]);
  assert.equal(attempts, 2);
  assert.equal(recoveries, 1);
  assert.equal(target.current, undefined);
  assert.equal(f.changes.length, 1);
  assert.equal(f.changes[0]!.error!.name, 'ImageryArrayCapacityError');
  assert.equal(left.current!.commands[0], leftCommand);
  assert.equal(right.current!.commands[0], rightCommand);
  assert.equal(f.pool.statistics.residentLayers, 2);
  assert.equal(f.pool.statistics.allocatedBytes, 128);
  assert.equal(f.resources.diagnostics.pending, 0);
});

/** Source closure/idle-byte eviction can free slots while retireTile releases its last draw lease,before the unused-residency sweep starts. */
it(
  'imagery pressure counts slots released by the actual source loader during cached-tile retirement',
  { timeout: 3000 },
  async () => {
    const bitmapDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'ImageBitmap');
    const decodeDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
    class Bitmap {
      readonly width = 1;
      readonly height = 1;
      /** Native bitmap close only. */ close(): void {}
    }
    Object.defineProperty(globalThis, 'ImageBitmap', { configurable: true, value: Bitmap });
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      /** Native independent bitmap clone only. */ value: async () => new Bitmap(),
    });
    const f = await _collectionFixture(0, 8);
    const nativeTexture = f.native.createTexture.bind(f.native);
    f.native.createTexture = /** Accept both real WebGPU extent forms at the external native boundary. */ (
      descriptor
    ) => {
      if (Array.isArray(descriptor.size)) {
        const [width, height = 1, depthOrArrayLayers = 1] = descriptor.size;
        return nativeTexture({ ...descriptor, size: { width: width!, height, depthOrArrayLayers } });
      }
      return nativeTexture(descriptor);
    };
    Object.assign(f.native.queue, {
      /** Native upload only;the real loader owns readiness and pixels are tested separately on hardware. */ copyExternalImageToTexture(): void {},
    });
    try {
      const loader = f.access._textures;
      const configuration = readImageryLayerOptions({
        source: { type: 'url-template', url: 'https://cache.example/{z}/{x}/{y}.png', maximumLevel: 0 },
      }).configuration.source;
      const source = await loader.open(configuration);
      let changed!: () => void;
      const ready = new Promise<void>((resolve) => {
        changed = resolve;
      });
      const observer = {
        /** Actual content notification completes after native readiness. */ imageChanged() {
          changed();
        },
      };
      const lease = loader.acquire(source, 0, 0, 0, false, observer);
      loader.dispatch();
      const packet = f.sent.find((packet) => packet.type === 'request')!;
      f.port.onmessage!({
        data: {
          type: 'result',
          version: RESOURCE_PROTOCOL_VERSION,
          id: packet.id,
          operation: 'image',
          success: true,
          opaque: false,
          result: new Bitmap(),
        },
      } as MessageEvent<unknown>);
      await ready;
      assert.equal(lease.state, 'ready');
      const tile = _collectionTile(f);
      const image: ImagerySurfaceImage = {
        source: lease.receipt!,
        layerId: 0,
        alpha: 1,
        mapping: {
          textureCoordinateRectangle: [0, 0, 1, 1],
          translationAndScale: [0, 0, 1, 1],
          useWebMercatorT: false,
        },
      };
      await _publishImages(f, tile, [image]);
      loader.retain(lease);
      tile.currentImages = [lease];
      loader.release(lease, observer);
      f.access._deactivate(tile);
      loader.close(source);
      assert.equal(f.pool.statistics.residentLayers, 1);
      assert.equal(f.access._releaseCachedResidencies(), 1);
      assert.equal(f.pool.statistics.residentLayers, 0);
      assert.equal(f.pool.sourceCount, 0);
      assert.equal(f.access._tiles.has(tile.data), false);
    } finally {
      f.collection.destroy();
      if (bitmapDescriptor === undefined) {
        Reflect.deleteProperty(globalThis, 'ImageBitmap');
      } else {
        Object.defineProperty(globalThis, 'ImageBitmap', bitmapDescriptor);
      }
      if (decodeDescriptor === undefined) {
        Reflect.deleteProperty(globalThis, 'createImageBitmap');
      } else {
        Object.defineProperty(globalThis, 'createImageBitmap', decodeDescriptor);
      }
    }
  }
);
/** UE/physical colors read only base mip 0, so the loader must not build an unread raw chain; a raw reader still gets the complete chain once. */
it('imagery loader defers raw mip chains until a raw reader requests them', { timeout: 3000 }, async () => {
  for (const size of [1, 4]) {
    const bitmapDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'ImageBitmap');
    const decodeDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
    class Bitmap {
      readonly width = size;
      readonly height = size;
      /** Native bitmap close only. */ close(): void {}
    }
    Object.defineProperty(globalThis, 'ImageBitmap', { configurable: true, value: Bitmap });
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      /** Native independent bitmap clone only. */ value: async () => new Bitmap(),
    });
    const f = await _collectionFixture(0, 8);
    const nativeTexture = f.native.createTexture.bind(f.native);
    f.native.createTexture = /** Accept both real WebGPU extent forms at the external native boundary. */ (
      descriptor
    ) => {
      if (Array.isArray(descriptor.size)) {
        const [width, height = 1, depthOrArrayLayers = 1] = descriptor.size;
        return nativeTexture({ ...descriptor, size: { width: width!, height, depthOrArrayLayers } });
      }
      return nativeTexture(descriptor);
    };
    Object.assign(f.native.queue, {
      /** Native upload only;the real loader owns readiness. */ copyExternalImageToTexture(): void {},
    });
    try {
      const loader = f.access._textures;
      const configuration = readImageryLayerOptions({
        source: { type: 'url-template', url: 'https://defer.example/{z}/{x}/{y}.png', maximumLevel: 0 },
      }).configuration.source;
      const source = await loader.open(configuration);
      let changed!: () => void;
      const ready = new Promise<void>((resolve) => {
        changed = resolve;
      });
      const observer = {
        /** Actual content notification completes after native readiness. */ imageChanged() {
          changed();
        },
      };
      const lease = loader.acquire(source, 0, 0, 0, false, observer);
      const geographic = loader.acquire(source, 0, 0, 0, true, observer);
      const before = f.native.passes.length;
      loader.dispatch();
      const packet = f.sent.find((packet) => packet.type === 'request')!;
      f.port.onmessage!({
        data: {
          type: 'result',
          version: RESOURCE_PROTOCOL_VERSION,
          id: packet.id,
          operation: 'image',
          success: true,
          opaque: false,
          result: new Bitmap(),
        },
      } as MessageEvent<unknown>);
      await ready;
      for (let turn = 0; turn < 50 && geographic.state !== 'ready'; turn++) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      assert.equal(lease.state, 'ready');
      assert.equal(geographic.state, 'ready');
      assert.equal(
        f.native.passes.length,
        before,
        'A ready raw source records no mip passes before a raw reader exists'
      );
      // Both projections share one base copy; a 1x1 linear source still requires that copy despite having no mip passes.
      const mipPasses = size === 1 ? 0 : 2;
      const encoders = f.native.encodedWork.length;
      const submits = f.native.submits;
      const [linear, linearGeographic] = await Promise.all([
        loader.prepareLinear(lease.receipt!),
        loader.prepareLinear(geographic.receipt!),
      ]);
      const work = f.native.encodedWork.slice(encoders);
      assert.equal(work.length, 2, 'Base copy must use the first consuming encoder');
      assert.equal(f.native.submits - submits, 2);
      assert.equal(work.flat().filter((event) => event === 'copy').length, 1);
      for (const commands of work) {
        if (commands.includes('copy')) {
          assert.equal(commands[0], 'copy', 'Copy must precede every read');
        }
      }
      assert.equal(f.native.passes.length, before + 1 + 2 * mipPasses);
      assert.equal(loader.prepareRaw([linear.source]), undefined);
      const first = loader.prepareRaw([lease.receipt!]);
      const second = loader.prepareRaw([lease.receipt!]);
      assert.ok(first !== undefined && second !== undefined);
      await Promise.all([first, second]);
      assert.equal(
        f.native.passes.length,
        before + 1 + 3 * mipPasses,
        'Concurrent raw readers share one deferred chain'
      );
      assert.equal(loader.prepareRaw([lease.receipt!]), undefined);
      // The geographic raw chain is one reprojection pass plus its two mip passes,generated only now.
      const submit = f.native.queue.submit;
      f.native.queue.submit =
        /** Fail only the external native queue; the loader must retire the failed preparation and permit a retry. */ () => {
          throw new Error('Deferred raw submit failed');
        };
      await assert.rejects(loader.prepareRaw([geographic.receipt!])!, /Deferred raw submit failed/);
      assert.equal(loader.reprojected, 1);
      f.native.queue.submit = submit;
      await loader.prepareRaw([geographic.receipt!]);
      assert.equal(f.native.passes.length, before + 3 + 5 * mipPasses);
      assert.equal(loader.reprojected, 2);
      assert.equal(loader.prepareRaw([geographic.receipt!]), undefined);
      // A failed first submit must not certify the shared base copy for a different live projection.
      const retrySource = await loader.open({
        ...configuration,
        url: 'https://copy-failure.example/{z}/{x}/{y}.png',
      });
      const retryReady = gate();
      const retryObserver = {
        /** Observe actual upload readiness without advancing or replacing the loader. */ imageChanged() {
          if (retryNative.state === 'ready' && retryGeographic.state === 'ready') {
            retryReady.finish();
          }
        },
      };
      const retryNative = loader.acquire(retrySource, 0, 0, 0, false, retryObserver);
      const retryGeographic = loader.acquire(retrySource, 0, 0, 0, true, retryObserver);
      loader.dispatch();
      const retryPacket = f.sent.filter((packet) => packet.type === 'request').at(-1)!;
      f.port.onmessage!({
        data: {
          type: 'result',
          version: RESOURCE_PROTOCOL_VERSION,
          id: retryPacket.id,
          operation: 'image',
          success: true,
          opaque: false,
          result: new Bitmap(),
        },
      } as MessageEvent<unknown>);
      await retryReady.completed;
      const retryEncoders = f.native.encodedWork.length;
      const retrySubmits = f.native.submits;
      f.native.queue.submit =
        /** Reject only the first native submission; a surviving projection must encode its own copy. */ () => {
          f.native.queue.submit = submit;
          throw new Error('Linear base submit failed');
        };
      await assert.rejects(loader.prepareLinear(retryNative.receipt!), /Linear base submit failed/);
      const survivor = await loader.prepareLinear(retryGeographic.receipt!);
      const retryWork = f.native.encodedWork.slice(retryEncoders);
      assert.equal(retryWork.length, 2);
      assert.equal(f.native.submits - retrySubmits, 1);
      for (const commands of retryWork) {
        assert.equal(commands[0], 'copy');
      }
      survivor.release();
      loader.release(retryNative, retryObserver);
      loader.release(retryGeographic, retryObserver);
      loader.close(retrySource);
      linear.release();
      linearGeographic.release();
      loader.release(lease, observer);
      loader.release(geographic, observer);
      loader.close(source);
    } finally {
      f.collection.destroy();
      if (bitmapDescriptor === undefined) {
        Reflect.deleteProperty(globalThis, 'ImageBitmap');
      } else {
        Object.defineProperty(globalThis, 'ImageBitmap', bitmapDescriptor);
      }
      if (decodeDescriptor === undefined) {
        Reflect.deleteProperty(globalThis, 'createImageBitmap');
      } else {
        Object.defineProperty(globalThis, 'createImageBitmap', decodeDescriptor);
      }
    }
  }
});
/** Raw arrays copy every mip level, so the surface completes deferred raw chains before the first residency copy. */
it('raw publication completes deferred source chains before copying them into arrays', async () => {
  const pause = gate();
  const requested: unknown[] = [];
  const f = await fixture(
    2,
    {
      /** External deferred-chain producer;residency and materials remain production. */ prepareRaw(sources) {
        requested.push(...sources);
        pause.enter();
        return pause.completed;
      },
      /** Raw publication never reads linear sources. */ async prepareLinear() {
        throw new Error('Raw publication requested a linear source');
      },
    },
    64 * 1024 * 1024
  );
  const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  const prepared = f.draws.prepare(receipt);
  await pause.entered;
  await new Promise((resolve) => setTimeout(resolve, 1));
  assert.deepEqual(
    requested,
    f.images.map((image) => image.source)
  );
  assert.equal(f.pool.statistics.copySubmissions, 0, 'No array copy may read an incomplete chain');
  pause.finish();
  await prepared;
  assert.ok(f.pool.statistics.copySubmissions > 0);
  f.draws.release(receipt);
});
/** Retiring a staged tile while its deferred source waits must not copy or publish that tile after the wait. */
it('raw publication retires cleanly while deferred source chains are pending', async () => {
  const pause = gate();
  const f = await fixture(
    2,
    {
      /** Hold only the external source preparation boundary. */ prepareRaw() {
        pause.enter();
        return pause.completed;
      },
      /** This raw-only scenario must not derive linear pixels. */ async prepareLinear() {
        throw new Error('Unexpected linear preparation');
      },
    },
    64 * 1024 * 1024
  );
  const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  const prepared = f.draws.prepare(receipt);
  await pause.entered;
  f.draws.release(receipt);
  pause.finish();
  await assert.rejects(prepared, /released|retired|superseded/);
  assert.equal(f.pool.statistics.copySubmissions, 0);
  assert.equal(receipt.commands.length, 0);
  assert.equal(f.backend.bindGroups.getStats().pendingSize, 0);
});
/** The frozen original names array textures imageryPage0/1; only that identifier is mapped to the Bank rename, every other byte must match. */
it('original array composition: preserve the actual generated evaluateGlobeImagery body', async () => {
  const f = await fixture(1);
  const body = readFileSync(
    'artifacts/migration/imagerySurfaceDraw/reference/nativeArrayEvaluation.wgsl',
    'utf8'
  )
    .trim()
    .replace(/imageryPage([01])/g, 'imageryBank$1');
  const images = Array.from({ length: 256 }, () => f.images[0]!);
  const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images });
  await f.draws.prepare(receipt);
  assert.ok(f.native.shaderCodes.some((code) => code.includes(body)));
});
/** A real publication replacement can retire one old composition while the global color candidate is awaiting its source. */
it('linear color preparation: a replaced published tile must not fail the still-current color candidate', async () => {
  const pause = gate();
  let calls = 0;
  let releases = 0;
  const f = await fixture(1, {
    /** Test raw textures are registered complete; nothing is deferred. */ prepareRaw() {
      return undefined;
    },
    /** Pause only the external derived-source lease;all composition/pipeline/material behavior is production code. */ async prepareLinear(
      source
    ) {
      if (calls++ === 0) {
        pause.enter();
        await pause.completed;
      }
      return {
        source,
        /** Count the actual ownership release,including a late lease from the retired composition. */ release() {
          releases++;
        },
      };
    },
  });
  const old = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(old);
  const pending = f.draws.prepareColor('unreal');
  await pause.entered;
  f.draws.release(old);
  const next = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(next);
  pause.finish();
  const color = await pending;
  f.draws.adoptColor(color);
  assert.equal(old.commands.length, 0);
  assert.equal(next.commands.length, 1);
  assert.ok(_isColorComposite(f.draws, next.commands[0], color));
  assert.equal(releases, 1);
  f.draws.release(next);
  assert.equal(releases, 2);
  f.draws.releaseColor(color);
  assert.equal(f.backend.bindGroups.getStats().pendingSize, 0);
});
/** A still-owned image failure belongs to the real candidate and must remain observable. */
it('linear color preparation: current source failures still reject without replacing the active draw', async () => {
  const f = await fixture(1, {
    /** Test raw textures are registered complete; nothing is deferred. */ prepareRaw() {
      return undefined;
    },
    /** Model an actual external decoder/linear-source error only. */ async prepareLinear() {
      throw new Error('Actual linear source failure');
    },
  });
  const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(receipt);
  const pipeline = receipt.commands[0]!.pipeline;
  await assert.rejects(f.draws.prepareColor('unreal'), /Actual linear source failure/);
  assert.equal(receipt.commands[0]!.pipeline, pipeline);
  assert.equal(receipt.commands.length, 1);
  assert.equal(f.backend.bindGroups.getStats().pendingSize, 0);
});
/** A global candidate may finish before a new tile publishes into the old format;adoption must find that tile's already prepared native variant. */
it('linear color preparation: late tile publication prepares the pending color before its atomic adoption', async () => {
  let leases = 0;
  const f = await fixture(1, {
    /** Test raw textures are registered complete; nothing is deferred. */ prepareRaw() {
      return undefined;
    },
    /** Retain the external source lease while real pool residency/material bindings are prepared. */ async prepareLinear(
      source
    ) {
      leases++;
      return {
        source,
        /** Observe release of actual ownership rather than retaining the source indefinitely. */ release() {
          leases--;
        },
      };
    },
  });
  const color = await f.draws.prepareColor('unreal');
  const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(receipt);
  f.draws.adoptColor(color);
  assert.equal(receipt.commands.length, 1);
  assert.ok(_isColorComposite(f.draws, receipt.commands[0], color));
  assert.equal(leases, 1);
  f.draws.release(receipt);
  assert.equal(leases, 0);
  f.draws.releaseColor(color);
});
/** Cancelling only a future color contract cannot fail a live ordinary tile while its actual source lease completes. */
it('linear color preparation: late tile publication survives cancellation of an unadopted candidate', async () => {
  for (const cancel of ['release', 'abort'] as const) {
    const pause = gate();
    let releases = 0;
    const controller = new AbortController();
    const f = await fixture(1, {
      /** Test raw textures are registered complete; nothing is deferred. */ prepareRaw() {
        return undefined;
      },
      /** Hold only the external source result;all native geometry/material publication remains real. */ async prepareLinear(
        source
      ) {
        pause.enter();
        await pause.completed;
        return {
          source,
          /** The cancelled color must release its late source exactly once. */ release() {
            releases++;
          },
        };
      },
    });
    const color = await f.draws.prepareColor('unreal', undefined, controller.signal);
    const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
    const pending = f.draws.prepare(receipt);
    await pause.entered;
    if (cancel === 'release') {
      f.draws.releaseColor(color);
    } else {
      controller.abort();
    }
    pause.finish();
    await pending;
    assert.equal(receipt.commands.length, 1);
    assert.notEqual(receipt.commands[0]!.pipeline, color.pipeline.pipeline);
    assert.equal(releases, 1);
    f.draws.release(receipt);
    f.draws.releaseColor(color);
    assert.equal(f.backend.bindGroups.getStats().pendingSize, 0);
  }
});
/** The parent color request remains cancelled even if an individual old composition also retired during its wait. */
it('linear color preparation: retired-tile cleanup cannot hide cancellation of the owning color request', async () => {
  const pause = gate();
  let releases = 0;
  const controller = new AbortController();
  const f = await fixture(1, {
    /** Test raw textures are registered complete; nothing is deferred. */ prepareRaw() {
      return undefined;
    },
    /** Hold the external source completion until both real ownership transitions occur. */ async prepareLinear(
      source
    ) {
      pause.enter();
      await pause.completed;
      return {
        source,
        /** The late native lease must be released exactly once. */ release() {
          releases++;
        },
      };
    },
  });
  const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(receipt);
  const pending = f.draws.prepareColor('unreal', undefined, controller.signal);
  await pause.entered;
  f.draws.release(receipt);
  controller.abort();
  pause.finish();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(releases, 1);
  assert.equal(receipt.commands.length, 0);
});
it('original consumer flat storage: one block upload per batch retains source order across a third-bank split', async () => {
  const f = await fixture();
  const prepared = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(prepared);
  assert.equal(prepared.commands.length, 1);
  assert.equal(f.draws.compositeStatistics.composited, 1);
  assert.equal(f.pool.statistics.banks, 3);
  assert.equal(f.pool.statistics.residentLayers, 6);
  assert.equal(f.pool.statistics.duplicateLayers, 0);
  const materials = _materialWrites(f.native);
  assert.deepEqual(
    materials.map((write) => write.bytes.length),
    [224, 128]
  );
  assert.deepEqual(
    Array.from(new Float32Array(materials[0]!.bytes.buffer).subarray(32, 48)),
    [0.25, 0, 0, 0, 0.25, 1, 0, 1, 0.25, 0, 1, 0, 0.25, 1, 1, 1]
  );
  assert.equal(new Float32Array(materials[0]!.bytes.buffer)[48], 4);
  assert.equal(f.draws.release(prepared), true);
  assert.equal(f.draws.release(prepared), false);
});
it('surface alpha update: change only matching actual material words without rebuilding bindings', async () => {
  const f = await fixture(3);
  const prepared = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(prepared);
  const before = f.native.bindings;
  const writes = f.native.writes.length;
  f.draws.setAlpha(prepared, 1, 0.75);
  assert.equal(f.native.bindings, before);
  assert.equal(f.native.writes.length, writes + 1);
  const last = f.native.writes.at(-1)!;
  assert.equal(last.offset, 144);
  assert.equal(last.bytes.length, 4);
  assert.equal(new Float32Array(last.bytes.buffer)[0], 0.75);
  f.draws.setAlpha(prepared, 1, 0.75);
  assert.equal(f.native.writes.length, writes + 1);
});
it('surface geometry: source UV/T and vertex/index ownership remain independent of caller mutations', async () => {
  const f = await fixture(1);
  const prepared = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  const write = f.native.writes.find((value) => (value.buffer.usage & 32) !== 0)!;
  f.mesh.vertices.fill(999);
  f.mesh.webMercatorT.fill(999);
  assert.deepEqual(Array.from(new Float32Array(write.bytes.buffer)), [0, 0, 0, 1, 0, 0.25, 0, 1, 1]);
  await f.draws.prepare(prepared);
  assert.equal(prepared.commands[0]!.positions, f.surface.command.positions);
  assert.equal(prepared.commands[0]!.indices, f.surface.command.indices);
  assert.notEqual(prepared.commands[0]!.coordinates, undefined);
});
it('surface preparation: release during native binding validation closes late results without republishing', async () => {
  const f = await fixture(1);
  const prepared = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  const pause = (f.native.bindingGate = gate());
  const pending = f.draws.prepare(prepared);
  await pause.entered;
  f.draws.release(prepared);
  pause.finish();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(prepared.commands.length, 0);
  assert.equal(f.backend.bindGroups.getStats().pendingSize, 0);
});
it('surface lifetime: destruction leaves caller textures/geometry and shared pool alive', async () => {
  const f = await fixture(1);
  const prepared = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(prepared);
  f.draws.destroy();
  assert.equal(prepared.commands.length, 0);
  assert.notEqual(f.backend.resources.get(f.surface.command.positions), undefined);
  assert.equal(f.pool.isDestroyed(), false);
  assert.equal(f.pool.sourceCount, 1);
  assert.equal(f.backend.bindGroups.getStats().pendingSize, 0);
});
it('original ordered/repeated source behavior: split uniform capacity without duplicating the same image residency', async () => {
  const f = await fixture(1);
  const images = Array.from({ length: 257 }, (_, index) => ({ ...f.images[0]!, layerId: index }));
  const prepared = f.draws.stage({ ...f.surface, mesh: f.mesh, images });
  await f.draws.prepare(prepared);
  assert.equal(prepared.commands.length, 1);
  assert.equal(_compositePass(f.native).draws, 2);
  assert.equal(f.pool.statistics.residentLayers, 1);
  assert.equal(f.pool.statistics.duplicateLayers, 0);
  assert.deepEqual(
    _materialWrites(f.native).map(
      (write) => new Float32Array(write.bytes.buffer)[(write.bytes.length - 32) / 4]
    ),
    [256, 1]
  );
});
it('surface empty selection: allocate no geometry, material or slot for an empty image list', async () => {
  const f = await fixture(0);
  const before = f.backend.bufferCount;
  const prepared = f.draws.stage({ ...f.surface, mesh: f.mesh, images: [] });
  await f.draws.prepare(prepared);
  assert.equal(f.backend.bufferCount, before);
  assert.equal(prepared.commands.length, 0);
});

/** The actual collection replacement path must keep one UV/T allocation for one immutable terrain publication. */
it('geometry publication coordinates: twenty real collection replacements reuse one upload until retirement', async () => {
  const f = await _collectionFixture(20, 1024 * 1024);
  const tile = _collectionTile(f);
  const seen: GPUBuffer[] = [];
  let original: GPUBuffer | undefined;
  for (let count = 1; count <= 20; count++) {
    await _publishImages(f, tile, f.images.slice(0, count));
    assert.ok(tile.current);
    const command = tile.current.commands[0]!;
    original ??= command.coordinates;
    assert.ok(command.coordinates);
    seen.push(command.coordinates);
    assert.ok(f.backend.resources.get(command.coordinates)?.live);
  }
  // The 24-byte buffer is the tile composite's owner-lifetime mipmap triangle (3×vec2f),not a coordinate upload.
  const buffers = f.native.buffers.filter(
    (buffer) => (buffer.usage & 32) !== 0 && buffer !== f.surface.command.positions && buffer.size !== 24
  );
  const writes = f.native.writes.filter((write) => buffers.includes(write.buffer));
  console.log(
    'GeometryCoordinateAccounting ' +
      JSON.stringify({
        publications: 20,
        coordinateBuffers: buffers.length,
        uploads: writes.length,
        uploadedBytes: writes.reduce((sum, write) => sum + write.bytes.length, 0),
      })
  );
  assert.equal(new Set(seen).size, 1);
  assert.equal(buffers.length, 1);
  assert.equal(writes.length, 1);
  assert.equal(writes[0]!.bytes.length, 36);
  f.collection.retireTile(tile.data);
  assert.equal(f.backend.resources.get(original!), undefined);
  assert.equal(f.sent.length, 0);
});

/** Shared coordinates do not merge the distinct material or spatial-uniform owners of two receipts. */
it('geometry publication coordinates: overlapping receipts share only coordinates and release the last reader', async () => {
  const f = await fixture(2);
  const geometryToken = {};
  const first = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images.slice(0, 1), geometryToken });
  const second = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images, geometryToken });
  await Promise.all([f.draws.prepare(first), f.draws.prepare(second)]);
  const a = first.commands[0]!;
  const b = second.commands[0]!;
  const coordinates = a.coordinates!;
  assert.equal(coordinates, b.coordinates);
  assert.notEqual(a.bindings, b.bindings);
  assert.notEqual(a.bindings.records[2], b.bindings.records[2]);
  assert.notDeepEqual(a.bindings.bindGroups[0]!.dynamicOffsets, b.bindings.bindGroups[0]!.dynamicOffsets);
  f.draws.release(first);
  assert.ok(f.backend.resources.get(coordinates)?.live);
  assert.equal(second.commands[0], b);
  f.draws.release(second);
  assert.equal(f.backend.resources.get(coordinates), undefined);
  assert.equal(f.draws.release(second), false);
});

/** A new publication token represents a new immutable capture even when a caller reuses its numeric storage. */
it('geometry publication coordinates: replacement tokens capture changed UV/T without invalidating the old reader', async () => {
  const f = await fixture(1);
  const a = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images, geometryToken: {} });
  await f.draws.prepare(a);
  const original = a.commands[0]!.coordinates!;
  f.mesh.webMercatorT.fill(0.75);
  const b = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images, geometryToken: {} });
  await f.draws.prepare(b);
  const replacement = b.commands[0]!.coordinates!;
  assert.notEqual(replacement, original);
  const write = f.native.writes.find((row) => row.buffer === replacement)!;
  assert.deepEqual(Array.from(new Float32Array(write.bytes.buffer)), [0, 0, 0.75, 1, 0, 0.75, 0, 1, 0.75]);
  f.draws.release(a);
  assert.equal(f.backend.resources.get(original), undefined);
  assert.ok(f.backend.resources.get(replacement)?.live);
  f.draws.release(b);
  assert.equal(f.backend.resources.get(replacement), undefined);
});

/** The optional publication contract must not turn generic mutable inputs into an implicit identity cache. */
it('geometry publication coordinates: untagged stage keeps independent mutable-input snapshots', async () => {
  const f = await fixture(1);
  const a = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(a);
  f.mesh.webMercatorT.fill(0.5);
  const b = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(b);
  assert.notEqual(a.commands[0]!.coordinates, b.commands[0]!.coordinates);
  const write = f.native.writes.find((row) => row.buffer === b.commands[0]!.coordinates)!;
  assert.deepEqual(Array.from(new Float32Array(write.bytes.buffer)), [0, 0, 0.5, 1, 0, 0.5, 0, 1, 0.5]);
});

/** A real failed native upload must remove its incomplete cache owner before the same publication is retried. */
it('geometry publication coordinates: failed upload releases the partial owner and permits a correct new capture', async () => {
  const f = await fixture(1);
  const geometryToken = {};
  const write = f.native.queue.writeBuffer;
  const failure = new Error('coordinate upload failed');
  let once = true;
  /** Reject only the external native upload;the product must perform all rollback itself. */
  f.native.queue.writeBuffer = (...args: Parameters<typeof write>): void => {
    if (once && (args[0].usage & 32) !== 0) {
      once = false;
      throw failure;
    }
    write(...args);
  };
  const count = f.backend.bufferCount;
  assert.throws(
    () => f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images, geometryToken }),
    (error) => error === failure
  );
  assert.equal(f.backend.bufferCount, count);
  const prepared = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images, geometryToken });
  await f.draws.prepare(prepared);
  assert.ok(f.backend.resources.get(prepared.commands[0]!.coordinates!)?.live);
  f.draws.release(prepared);
  // Owner-lifetime buffers remain:the composite mipmap triangle and one empty material slab kept for tile churn;every coordinate/slot owner was released.
  assert.equal(f.backend.bufferCount, count + 2);
});

/** Cancelling one pending reader must leave the already-published shared geometry available to its old draw. */
it('geometry publication coordinates: cancelled native preparation releases only its shared reader', async () => {
  const f = await fixture(1);
  const geometryToken = {};
  const first = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images, geometryToken });
  await f.draws.prepare(first);
  // A different capacity selects another material slab,so the second reader still prepares a new native material binding.
  const coordinates = first.commands[0]!.coordinates!;
  const second = f.draws.stage({
    ...f.surface,
    mesh: f.mesh,
    images: [f.images[0]!, f.images[0]!, f.images[0]!],
    geometryToken,
  });
  const pause = (f.native.bindingGate = gate());
  const pending = f.draws.prepare(second);
  await pause.entered;
  f.draws.release(second);
  pause.finish();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(second.commands.length, 0);
  assert.ok(f.backend.resources.get(coordinates)?.live);
  f.draws.release(first);
  assert.equal(f.backend.resources.get(coordinates), undefined);
  assert.equal(f.backend.bindGroups.getStats().pendingSize, 0);
});

/** Compare actual published selection state,including independently updated alpha,without rebuilding GPU resources. */
it('unchanged material selection: compare source/order/mapping/alpha and immutable geometry identity', async () => {
  const f = await fixture(2);
  const geometryToken = {};
  const prepared = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images, geometryToken });
  await f.draws.prepare(prepared);
  const clone = f.images.map((image) => ({
    ...image,
    mapping: {
      ...image.mapping,
      textureCoordinateRectangle: [...image.mapping.textureCoordinateRectangle] as [
        number,
        number,
        number,
        number,
      ],
      translationAndScale: [...image.mapping.translationAndScale] as [number, number, number, number],
    },
  }));
  assert.equal(f.draws.matchesSelection(prepared, clone, geometryToken), true);
  assert.equal(f.draws.matchesSelection(prepared, clone, {}), false);
  assert.equal(f.draws.matchesSelection(prepared, clone.slice(1), geometryToken), false);
  assert.equal(f.draws.matchesSelection(prepared, [clone[1]!, clone[0]!], geometryToken), false);
  for (const changed of [
    { ...clone[0]!, source: clone[1]!.source },
    { ...clone[0]!, layerId: 99 },
    { ...clone[0]!, alpha: 0.75 },
    { ...clone[0]!, mapping: { ...clone[0]!.mapping, useWebMercatorT: true } },
    { ...clone[0]!, mapping: { ...clone[0]!.mapping, translationAndScale: [0.5, 0, 1, 1] as const } },
    { ...clone[0]!, mapping: { ...clone[0]!.mapping, textureCoordinateRectangle: [0, 0, 0.5, 1] as const } },
  ]) {
    assert.equal(f.draws.matchesSelection(prepared, [changed, clone[1]!], geometryToken), false);
  }
  f.draws.setAlpha(prepared, clone[0]!.layerId, 0.75);
  clone[0]!.alpha = 0.75;
  assert.equal(f.draws.matchesSelection(prepared, clone, geometryToken), true);
});

/** The old publication retains its real source leases while a dirtiness notification confirms identical visible sampling. */
it('unchanged material selection: actual dirty collection keeps its receipt and converges final state without another preparation', async () => {
  const f = await _readySelectionFixture();
  const tile = f.tile;
  const previous = tile.current!;
  const before = {
    buffers: f.native.buffers.length,
    bindings: f.native.bindings,
    published: f.resources.publications.diagnostics.completed,
  };
  tile.currentFinal = false;
  tile.dirty = true;
  f.access._update(tile);
  assert.equal(tile.preparing, false);
  assert.equal(tile.current, previous);
  assert.equal(tile.currentFinal, true);
  assert.equal(tile.dirty, false);
  assert.equal(f.native.buffers.length, before.buffers);
  assert.equal(f.native.bindings, before.bindings);
  assert.equal(f.resources.publications.diagnostics.completed, before.published);
  const association = tile.associations[0]!;
  const mapping = association.selectedMapping!;
  association.selectedMapping = {
    ...mapping,
    translationAndScale: [...mapping.translationAndScale],
    textureCoordinateRectangle: [...mapping.textureCoordinateRectangle],
  };
  tile.dirty = true;
  f.access._update(tile);
  assert.equal(tile.current, previous);
  assert.equal(tile.preparing, false);
});

/** A real changed mapping must still publish a new material through the ordinary queue,using the same geometry owner. */
it('unchanged material selection: actual changed mapping rebuilds material instead of retaining stale sampling', async () => {
  const f = await _readySelectionFixture();
  const tile = f.tile;
  const previous = tile.current!;
  const coordinates = previous.commands[0]!.coordinates;
  const association = tile.associations[0]!;
  const mapping = association.selectedMapping!;
  association.selectedMapping = { ...mapping, translationAndScale: [0.5, 0, 1, 1] };
  tile.dirty = true;
  f.access._update(tile);
  assert.equal(tile.preparing, true);
  for (let turn = 0; turn < 100 && tile.preparing; turn++) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.equal(tile.preparing, false);
  assert.notEqual(tile.current, previous);
  assert.equal(previous.commands.length, 0);
  assert.equal(tile.current!.commands[0]!.coordinates, coordinates);
});

const nativeImageRestorers: (() => void)[] = [];
/** Restore only the external native image ports after real production ownership has retired. */
afterEach(() => {
  for (const restore of nativeImageRestorers) {
    restore();
  }
  nativeImageRestorers.length = 0;
  mock.restoreAll();
});
/**
 * @private
 * @returns Actual ready texture lease,real collection publication and its admitted mapping metadata. Native image decode is the sole simulated external effect.
 */
async function _readySelectionFixture(level = 2) {
  const f = await _collectionFixture(0, 1024 * 1024);
  const tile = _collectionTile(f);
  const Bitmap = _nativeImagePorts();
  const options = readImageryLayerOptions({
    source: {
      type: 'url-template',
      url: 'https://selection.test/{z}/{x}/{y}.png',
      tilingScheme: 'geographic',
      tileWidth: 1,
      tileHeight: 1,
      maximumLevel: 2,
    },
  });
  const source = await f.access._textures.open(options.configuration.source);
  const lease = f.access._textures.acquire(source, 0, 0, level, false, tile);
  const replied = new Set<number>();
  f.access._textures.dispatch();
  for (let turn = 0; turn < 100 && lease.state !== 'ready'; turn++) {
    for (const packet of f.sent) {
      if (packet.type === 'request' && !replied.has(packet.id)) {
        replied.add(packet.id);
        f.port.onmessage!({
          data: {
            type: 'result',
            version: RESOURCE_PROTOCOL_VERSION,
            id: packet.id,
            operation: 'image',
            success: true,
            opaque: false,
            result: new Bitmap(),
          },
        } as MessageEvent<unknown>);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.equal(lease.state, 'ready');
  const mapping = {
    textureCoordinateRectangle: [0, 0, 1, 1],
    translationAndScale: [0, 0, 1, 1],
    useWebMercatorT: false,
  } as const;
  tile.associations.push({
    layer: { id: 1, status: 'ready', revision: 0, configuration: options.configuration },
    lease,
    selected: lease,
    selectedMapping: mapping,
    ancestors: [],
  } as unknown as TileSelection['associations'][number]);
  f.access._update(tile);
  for (let turn = 0; turn < 100 && tile.preparing; turn++) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.ok(tile.current);
  return { ...f, tile, source };
}

/**
 * @private
 * @returns One bitmap constructor at the unavoidable CPU-test native boundary,restored after actual product teardown.
 */
function _nativeImagePorts() {
  const bitmapDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'ImageBitmap');
  const decodeDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  /** CPU tests observe native bitmap ownership;hardware gates supply real decoded pixels. */
  class Bitmap {
    width = 1;
    height = 1;
    /** Release the external native bitmap. */ close(): void {
      this.width = 0;
      this.height = 0;
    }
  }
  Object.defineProperty(globalThis, 'ImageBitmap', { configurable: true, writable: true, value: Bitmap });
  Object.defineProperty(globalThis, 'createImageBitmap', {
    configurable: true,
    writable: true,
    /** Simulate only external native decoding. */ value: async () => new Bitmap(),
  });
  nativeImageRestorers.push(() => {
    if (bitmapDescriptor === undefined) {
      Reflect.deleteProperty(globalThis, 'ImageBitmap');
    } else {
      Object.defineProperty(globalThis, 'ImageBitmap', bitmapDescriptor);
    }
    if (decodeDescriptor === undefined) {
      Reflect.deleteProperty(globalThis, 'createImageBitmap');
    } else {
      Object.defineProperty(globalThis, 'createImageBitmap', decodeDescriptor);
    }
  });
  return Bitmap;
}

/** Ordinary layer creation and real mapping must resume,not repeat,when the same frame time budget yields. */
it('incremental imagery CPU: twenty layers and two tiles resume fair mapping under the existing budget', async () => {
  const f = await _continuationFixture();
  const calls: number[] = [];
  const map = ImageryTileMapping.prototype.map;
  mock.method(
    ImageryTileMapping.prototype,
    'map',
    function (this: ImageryTileMapping, ...args: Parameters<typeof map>) {
      calls.push(args[0].rectangle.west);
      return map.apply(this, args);
    }
  );
  const clock = _continuationClock(f);
  clock.frame(f.tiles);
  assert.ok(calls.length < 40, 'One bounded frame mapped the entire two-tile cohort');
  assert.equal(f.collection.hasReadyTile(f.tiles[0]!), false);
  assert.equal(f.collection.hasFinalTile(f.tiles[0]!), false);
  assert.equal(f.collection.snapshot().tilesLoaded, false);
  for (let turn = 0; turn < 8; turn++) {
    clock.frame(f.tiles);
  }
  assert.ok(
    calls.some((west) => west < 0) && calls.some((west) => west === 0),
    'One tile monopolized all partial mapping progress'
  );
  assert.ok(calls.filter((west) => west < 0).length < 20 && calls.filter((west) => west === 0).length < 20);
  for (let turn = 0; turn < 300 && calls.length < 40; turn++) {
    clock.frame(f.tiles);
  }
  assert.equal(calls.length, 40);
  assert.equal(calls.filter((west) => west < 0).length, 20);
  assert.equal(calls.filter((west) => west === 0).length, 20);
  for (let turn = 0; turn < 30; turn++) {
    clock.frame(f.tiles);
  }
  assert.equal(calls.length, 40, 'Completed layer maps were replayed');
});

/** New topology cannot make a partially built association vector certify the old published material as final. */
it('incremental imagery CPU: incomplete mapping keeps old commands without prematurely reporting final', async () => {
  const f = await _readySelectionFixture();
  const tile = f.tile;
  const previous = tile.current!;
  Object.assign(tile.data, {
    tile: { rectangle: new Rectangle(-Math.PI, -Math.PI / 2, 0, Math.PI / 2), level: 0 },
    geometricError: 1e7,
  });
  (f.access as unknown as { _programPromise: Promise<ImagerySurfaceDraw> })._programPromise = Promise.resolve(
    f.draws
  );
  const configuration = readImageryLayerOptions({
    source: {
      type: 'url-template',
      url: 'https://continuation.test/new/{z}/{x}/{y}.png',
      maximumLevel: 0,
      tileWidth: 1,
      tileHeight: 1,
    },
    alpha: 0.5,
  }).configuration;
  f.collection.create(21, configuration);
  for (let turn = 0; turn < 50 && f.collection.inspect(21).status !== 'ready'; turn++) {
    await Promise.resolve();
  }
  assert.equal(f.collection.inspect(21).status, 'ready');
  const clock = _continuationClock(f);
  clock.frame([tile.data]);
  assert.equal(tile.current, previous);
  assert.ok(previous.commands.length > 0);
  assert.equal(f.collection.hasFinalTile(tile.data), false);
});

/** View departure must unlink partially mapped work and cancel its actual pending source demand. */
it('incremental imagery CPU: leaving the view drops queued continuation and never maps the stale tail', async () => {
  const f = await _continuationFixture();
  const map = ImageryTileMapping.prototype.map;
  let calls = 0;
  mock.method(
    ImageryTileMapping.prototype,
    'map',
    function (this: ImageryTileMapping, ...args: Parameters<typeof map>) {
      calls++;
      return map.apply(this, args);
    }
  );
  const clock = _continuationClock(f);
  clock.frame(f.tiles);
  assert.ok(calls < 40);
  clock.frame([]);
  const stopped = calls;
  for (let turn = 0; turn < 20; turn++) {
    clock.frame([]);
  }
  assert.equal(calls, stopped);
  assert.equal(f.resources.diagnostics.pending, 0);
  assert.equal(f.access._textures.pending, 0);
});

/** A fully spent frame must hold new CPU work,then resume it under a later real positive slice. */
it('incremental imagery CPU: zero remaining budget neither maps nor loops and a later slice resumes', async () => {
  const f = await _continuationFixture(2);
  const map = ImageryTileMapping.prototype.map;
  let calls = 0;
  mock.method(
    ImageryTileMapping.prototype,
    'map',
    function (this: ImageryTileMapping, ...args: Parameters<typeof map>) {
      calls++;
      return map.apply(this, args);
    }
  );
  const closed = _continuationClock(f, 0);
  for (let turn = 0; turn < 4; turn++) {
    closed.frame(f.tiles);
  }
  assert.equal(calls, 0);
  assert.equal(f.collection.snapshot().tilesLoaded, false);
  const resumed = _continuationClock(f);
  for (let turn = 0; turn < 100 && calls < 4; turn++) {
    resumed.frame(f.tiles);
  }
  assert.equal(calls, 4);
});

/** A new actual geometry publication invalidates an unfinished material capture even when the geographic mapping is unchanged. */
it('incremental imagery CPU: geometry replacement discards a partial material draft and captures the new coordinate owner', async () => {
  const { f, clock, state } = await _verifyIncrementalOpaque(true);
  const before = state.current!.commands[0]!.coordinates;
  state.imageChanged();
  for (let turn = 0; turn < 100 && state.work.phase !== 'collect'; turn++) {
    clock.frame([f.tiles[0]!]);
  }
  assert.equal(state.work.phase, 'collect');
  Object.assign(f.tiles[0]!, { publication: { identity: {} } });
  clock.frame([f.tiles[0]!]);
  assert.equal(state.current, undefined);
  for (let turn = 0; turn < 200 && !f.collection.hasFinalTile(f.tiles[0]!); turn++) {
    clock.frame([f.tiles[0]!]);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.equal(f.collection.hasFinalTile(f.tiles[0]!), true);
  assert.notEqual(state.current!.commands[0]!.coordinates, before);
});

/** A real layer removal invalidates unfinished mapping and must not leave an obsolete association in the new cohort. */
it('incremental imagery CPU: layer revision cancels the old mapping tail before rebuilding current membership', async () => {
  const f = await _continuationFixture();
  const clock = _continuationClock(f);
  clock.frame(f.tiles);
  f.collection.remove(10);
  for (let turn = 0; turn < 300; turn++) {
    clock.frame(f.tiles);
  }
  const states = (f.collection as unknown as { _tiles: Map<EllipsoidSurfaceTile, TileSelection> })._tiles;
  for (const tile of f.tiles) {
    const state = states.get(tile)!;
    assert.equal(state.associations.length, 19);
    assert.equal(
      state.associations.some((a) => a.layer.id === 10),
      false
    );
    assert.equal(f.collection.hasReadyTile(tile), false);
  }
});

/** The unbudgeted API drains the same mapper/association implementation,providing an independent completion reference. */
it('incremental imagery CPU: bounded and manual completion preserve the same layer order and mappings', async () => {
  const f = await _continuationFixture(5);
  const clock = _continuationClock(f);
  for (let turn = 0; turn < 200; turn++) {
    clock.frame([f.tiles[0]!]);
  }
  f.collection.beginSelection();
  f.collection.demandTile(f.tiles[1]!);
  f.collection.endSelection();
  const states = (f.collection as unknown as { _tiles: Map<EllipsoidSurfaceTile, TileSelection> })._tiles;
  const left = states.get(f.tiles[0]!)!.associations;
  const right = states.get(f.tiles[1]!)!.associations;
  assert.deepEqual(
    left.map((a) => a.layer.id),
    right.map((a) => a.layer.id)
  );
  assert.equal(left.length, 5);
  for (let i = 0; i < 5; i++) {
    assert.equal(left[i]!.mapping.x, 0);
    assert.equal(right[i]!.mapping.x, 1);
    assert.deepEqual(
      left[i]!.mapping.textureCoordinateRectangle,
      right[i]!.mapping.textureCoordinateRectangle
    );
  }
});

/** One held cohort may not obstruct a different eligible image sharing the ordinary loader queue. */
it('incremental imagery CPU: a blocked image observer does not dispatch early or stall another eligible image', async () => {
  const f = await _continuationFixture(1);
  const source = (
    f.collection as unknown as {
      _layers: Map<number, { source: Parameters<typeof f.access._textures.acquire>[0] }>;
    }
  )._layers.get(1)!.source;
  const blocked = f.access._textures.acquire(source, 0, 0, 0, false, {
    imageDemandBlocked: true,
    /** No external request should complete during this admission check. */ imageChanged() {},
  });
  const allowed = f.access._textures.acquire(source, 1, 0, 0, false, {
    /** External ready owner with no coverage gate. */ imageChanged() {},
  });
  f.access._textures.dispatch();
  assert.equal(blocked.state, 'queued');
  assert.equal(allowed.state, 'loading');
  assert.equal(f.sent.length, 1);
});

/** Notifications arriving between collected segments must cause another ready scan,not a premature loaded certificate. */
it(
  'incremental imagery CPU: ready notifications between material segments converge without losing their revision',
  { timeout: 3000 },
  async () => {
    const f = await _continuationFixture(2, { distinctSources: true });
    const clock = _continuationClock(f, 0.015);
    const states = (f.collection as unknown as { _tiles: Map<EllipsoidSurfaceTile, TileSelection> })._tiles;
    for (let turn = 0; turn < 100; turn++) {
      clock.frame([f.tiles[0]!]);
      f.collection.dispatch();
      const state = states.get(f.tiles[0]!);
      if (state?.work.phase === 'collect' && state.work.scan?.index === 1) {
        break;
      }
    }
    const state = states.get(f.tiles[0]!)!;
    assert.equal(state.work.scan?.index, 1);
    // A 1ms host delay is not a GPU-preparation completion signal. Observe the real notification while keeping selection paused between segments.
    const notified = gate();
    const notify = state.imageChanged;
    state.imageChanged = () => {
      notify.call(state);
      notified.finish();
    };
    await _replyImageRequests(f, new Set());
    await notified.completed;
    state.imageChanged = notify;
    assert.ok(state.imageRevision > state.work.imageRevision);
    assert.equal(f.collection.hasFinalTile(f.tiles[0]!), false);
    assert.equal(f.collection.snapshot().tilesLoaded, false);
    for (let turn = 0; turn < 200 && !f.collection.hasFinalTile(f.tiles[0]!); turn++) {
      clock.frame([f.tiles[0]!]);
      f.collection.dispatch();
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    assert.equal(f.collection.hasFinalTile(f.tiles[0]!), true);
    assert.equal(f.collection.snapshot().tilesLoaded, true);
    assert.equal(state.pending, 0);
    assert.equal(state.work.phase, undefined);
  }
);

/** A selected ancestor owns its real source pin until the captured material transfers ownership,even if its target completes first. */
it('incremental imagery CPU: a target becoming ready does not release the still-selected ancestor during collection', async () => {
  const f = await _readySelectionFixture(1);
  const state = f.tile;
  const association = state.associations[0]!;
  const parent = association.lease!;
  (f.collection as unknown as { _releaseCurrent(state: TileSelection): void })._releaseCurrent(state);
  const replied = new Set(f.sent.filter((p) => p.type === 'request').map((p) => p.id));
  const target = f.access._textures.acquire(f.source, 0, 0, 2, false, state);
  association.lease = target;
  association.selected = parent;
  association.ancestors = [{ x: 0, y: 0, level: 1, reproject: false, lease: parent }];
  f.access._textures.dispatch();
  for (let turn = 0; turn < 100 && target.state !== 'ready'; turn++) {
    await _replyImageRequests(f, replied);
  }
  assert.equal(target.state, 'ready');
  const users = (parent as unknown as { users: number }).users;
  const scan = {
    index: 0,
    missing: 0,
    images: [] as ImagerySurfaceImage[],
    leases: [] as typeof state.currentImages,
    imageRevision: state.imageRevision,
  };
  (
    f.collection as unknown as {
      _collectMaterial(owner: TileSelection, snapshot: typeof scan, item: typeof association): void;
    }
  )._collectMaterial(state, scan, association);
  assert.equal(scan.leases[0], parent);
  assert.equal(association.ancestors.length, 1);
  assert.equal((parent as unknown as { users: number }).users, users);
});

/** The accepted complete opaque proof must survive incremental mapping without a single hidden lower request. */
it('incremental imagery CPU: cached opaque top cancels lower demand before dispatch and opacity removal restores it', async () => {
  const { f, clock, state, replied, initialRequests } = await _verifyIncrementalOpaque(true);
  assert.equal(f.sent.filter((p) => p.type === 'request').length, initialRequests);
  assert.equal(state.occludedPrefix, 1);
  assert.equal(state.associations[0]!.lease, undefined);
  f.collection.configure(2, { alpha: 0.5 });
  for (let turn = 0; turn < 200; turn++) {
    clock.frame([f.tiles[0]!]);
    f.collection.dispatch();
    await _replyImageRequests(f, replied);
    if (f.collection.hasFinalTile(f.tiles[0]!)) {
      break;
    }
  }
  assert.equal(state.occludedPrefix, 0);
  assert.equal(f.collection.hasFinalTile(f.tiles[0]!), true);
  assert.ok(f.sent.filter((p) => p.type === 'request').length > initialRequests);
});

/** Ready pixels with unknown transparency are never treated as certified opaque coverage. */
it('incremental imagery CPU: cached top with unknown transparency still dispatches the lower image', async () => {
  const { f, state, initialRequests } = await _verifyIncrementalOpaque(false);
  assert.equal(state.occludedPrefix, 0);
  assert.ok(f.sent.filter((p) => p.type === 'request').length > initialRequests);
});

/** A second local notification must update the live admission gate even when this observer already owns a worklist node. */
it('incremental imagery CPU: queued image notifications refresh the coverage gate without duplicate nodes', async () => {
  const { f, clock, state } = await _verifyIncrementalOpaque(true);
  state.imageChanged();
  for (let turn = 0; turn < 100 && state.work.phase !== 'collect'; turn++) {
    clock.frame([f.tiles[0]!]);
  }
  assert.equal(state.work.phase, 'collect');
  assert.equal(state.queued, true);
  assert.equal(state.imageDemandBlocked, false);
  state.imageChanged();
  assert.equal(state.imageDemandBlocked, true);
  assert.equal((f.collection as unknown as { _workCount: number })._workCount, 1);
});

/**
 * @private
 * @param opaque Whether source metadata explicitly certifies the top texture.
 * @returns Actual converged selection and request ledger under forced cross-frame yields.
 */
async function _verifyIncrementalOpaque(opaque: boolean) {
  const f = await _continuationFixture(2, { distinctSources: true, opaqueTop: opaque, topAlpha: 1 });
  const observer = { /** External preloaded-cache subscriber. */ imageChanged() {} };
  const lease = f.access._textures.acquire(f.layers.get(2)!.source, 0, 0, 0, false, observer);
  const replied = new Set<number>();
  f.access._textures.dispatch();
  for (let turn = 0; turn < 100 && lease.state !== 'ready'; turn++) {
    await _replyImageRequests(f, replied);
  }
  assert.equal(lease.state, 'ready');
  const initialRequests = f.sent.filter((p) => p.type === 'request').length;
  const clock = _continuationClock(f, 0.015);
  const states = (f.collection as unknown as { _tiles: Map<EllipsoidSurfaceTile, TileSelection> })._tiles;
  clock.frame([f.tiles[0]!]);
  for (let turn = 0; turn < 200 && !f.collection.hasFinalTile(f.tiles[0]!); turn++) {
    clock.frame([f.tiles[0]!]);
    f.collection.dispatch();
    if (opaque) {
      assert.equal(f.sent.filter((p) => p.type === 'request').length, initialRequests);
    }
    await _replyImageRequests(f, replied);
  }
  assert.equal(f.collection.hasFinalTile(f.tiles[0]!), true);
  f.access._textures.release(lease, observer);
  return { f, clock, state: states.get(f.tiles[0]!)!, replied, initialRequests };
}

/**
 * @private
 * @param f Real direct-port fixture.
 * @param replied Already observed request IDs.
 * @returns Native-like image result delivery;all request,decode,publish and ownership code remains production.
 */
async function _replyImageRequests(
  f: { sent: { type: string; id: number }[]; port: ResourcePort },
  replied: Set<number>
): Promise<void> {
  for (const packet of f.sent) {
    if (packet.type === 'request' && !replied.has(packet.id)) {
      replied.add(packet.id);
      const bitmap = await createImageBitmap(new Blob());
      f.port.onmessage!({
        data: {
          type: 'result',
          version: RESOURCE_PROTOCOL_VERSION,
          id: packet.id,
          operation: 'image',
          success: true,
          opaque: false,
          result: bitmap,
        },
      } as MessageEvent<unknown>);
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 1));
}

/**
 * @private
 * @param layers Actual ordinary ready layer count.
 * @returns Real collection/source owners and two admitted geographic root publications;there is no replacement mapping algorithm.
 */
async function _continuationFixture(
  layers = 20,
  options: {
    distinctSources?: boolean;
    opaqueTop?: boolean;
    topAlpha?: number;
    maximumLevel?: number;
    reportTileErrors?: boolean;
    scheduleTileErrors?: () => void;
  } = {}
) {
  const f = await _collectionFixture(0, 1024 * 1024, undefined, options.scheduleTileErrors);
  _nativeImagePorts();
  (f.access as unknown as { _programPromise: Promise<ImagerySurfaceDraw> })._programPromise = Promise.resolve(
    f.draws
  );
  for (let id = 1; id <= layers; id++) {
    const top = id === layers;
    const configuration = readImageryLayerOptions({
      alpha: top ? (options.opaqueTop ? 1 : (options.topAlpha ?? 0.5)) : 0.5,
      source: {
        type: 'url-template',
        url:
          'https://continuation.test/' +
          (options.distinctSources || options.opaqueTop ? id + '/' : '') +
          '{z}/{x}/{y}.png',
        tilingScheme: 'geographic',
        minimumLevel: 0,
        maximumLevel: options.maximumLevel ?? 0,
        tileWidth: 1,
        tileHeight: 1,
        hasAlphaChannel: !(top && options.opaqueTop),
      },
      reportTileErrors: options.reportTileErrors ?? false,
    }).configuration;
    f.collection.create(id, configuration);
  }
  for (
    let turn = 0;
    turn < 100 && f.changes.filter((change) => change.status === 'ready').length < layers;
    turn++
  ) {
    await Promise.resolve();
  }
  assert.equal(f.changes.filter((change) => change.status === 'ready').length, layers);
  const tiles = [-Math.PI, 0].map(
    (west) =>
      ({
        draw: { ...f.surface, world: Matrix4.clone(Matrix4.IDENTITY) },
        renderedMesh: f.mesh,
        publication: { identity: {} },
        tile: { rectangle: new Rectangle(west, -Math.PI / 2, west + Math.PI, Math.PI / 2), level: 0 },
        geometricError: 1e7,
      }) as unknown as EllipsoidSurfaceTile
  );
  const actualLayers = (f.collection as unknown as { _layers: Map<number, { source: ImagerySourceHandle }> })
    ._layers;
  return { ...f, tiles, layers: actualLayers };
}

/**
 * @private
 * @param f Actual collection.
 * @returns Frame driver controlling only the external clock and the existing FrameLoadBudget;it contains no loading/continuation algorithm.
 */
function _continuationClock(f: { collection: ImageryLayerCollection }, slice = 0.04) {
  const clock = { now: 0, frame: 0 };
  mock.method(performance, 'now', () => (clock.now += 0.01));
  const budget = new FrameLoadBudget({
    now: () => clock.now,
    frameIntervalMs: 16,
    reserveMs: 0,
    maximumLoadSliceMs: slice,
  });
  return {
    /** Deliver one actual admitted synchronous selection boundary with the original CPU budget owner. */ frame(
      tiles: readonly EllipsoidSurfaceTile[]
    ) {
      clock.now = ++clock.frame * 16;
      budget.setFrameTimestamp(clock.now);
      budget.beginFrame();
      f.collection.beginSelection(budget);
      for (const tile of tiles) {
        f.collection.demandTile(tile);
      }
      f.collection.endSelection();
      budget.endFrame();
    },
  };
}
it('native HDR profile: prepare without changing live commands, adopt only pipeline/pass group and restore actual original identities', async () => {
  const f = await fixture(3);
  const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(receipt);
  // Raw publication draws the raw tile composite;an adopted gamma profile draws its own FP16 composite rasterized from the same raw batches.
  const composite = receipt.commands[0]!;
  const compositePipeline = composite.pipeline;
  const before = { copies: f.pool.statistics.copySubmissions, buffers: f.backend.bufferCount };
  assert.equal(receipt.commands.length, 1);
  const color = await f.draws.prepareColor('hdr', 2.2);
  assert.ok(receipt.commands[0] === composite && composite.pipeline === compositePipeline);
  assert.equal(f.backend.bufferCount, before.buffers + 1);
  f.draws.adoptColor(color);
  const commands = [...receipt.commands];
  const pipelines = [compositePipeline];
  assert.equal(commands.length, 1);
  {
    const command = commands[0]!;
    assert.ok(command !== composite);
    assert.ok(command.pipeline !== compositePipeline);
    assert.ok(_isColorComposite(f.draws, command, color));
    assert.ok(_fragment(_compositePass(f.native).pipelines[0]!).includes('array<vec4f,4>'));
    assert.ok(command.positions === f.surface.command.positions);
  }
  assert.equal(f.pool.statistics.copySubmissions, before.copies);
  assert.equal(f.native.pipelines.at(-1)!.fragment!.targets[0]!.format, 'rgba16float');
  const writes = f.native.writes.length;
  color.profile!.setGamma(2.2);
  assert.equal(f.native.writes.length, writes);
  color.profile!.setGamma(1);
  assert.equal(f.native.writes.length, writes + 1);
  assert.deepEqual(Array.from(new Float32Array(f.native.writes.at(-1)!.bytes.buffer)), [1, 0, 0, 0]);
  // Leaving HDR prepares a presentation token (SurfaceColorState's cold restoration),which re-creates the raw composite.
  const presentation = await f.draws.prepareColor('presentation');
  f.draws.adoptColor(presentation);
  f.draws.releaseColor(color);
  assert.equal(receipt.commands.length, 1);
  assert.ok(_isRawComposite(f.draws, receipt.commands[0]));
  assert.ok(receipt.commands[0]!.pipeline === pipelines[0]);
  assert.equal(f.backend.bufferCount, before.buffers);
  f.draws.releaseColor(presentation);
});
it('native HDR publication: an awaited existing material adopts the current prepared format/profile without rebuilding source residency', async () => {
  const f = await fixture(1);
  const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  const pause = (f.native.bindingGate = gate());
  const pending = f.draws.prepare(receipt);
  await pause.entered;
  const color = await f.draws.prepareColor('hdr', 2.2);
  f.draws.adoptColor(color);
  pause.finish();
  await pending;
  assert.equal(receipt.commands.length, 1);
  assert.ok(_isColorComposite(f.draws, receipt.commands[0], color));
  // The gamma profile is bound once by the composite raster pass,not by the published display draw.
  const composite = [
    ...(
      f.draws as unknown as { _states: Map<unknown, { composites: Map<object, { profile: unknown }> }> }
    )._states.values(),
  ][0]!.composites.get(color)!;
  assert.equal(composite.profile, color.profile);
  f.draws.adoptColor(undefined);
  f.draws.releaseColor(color);
});
it('native HDR cancellation: a prepared unused profile retires all owned numeric storage and cannot change the current draw', async () => {
  const f = await fixture(1);
  const receipt = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(receipt);
  const before = f.backend.bufferCount;
  const pipeline = receipt.commands[0]!.pipeline;
  const color = await f.draws.prepareColor('hdr', 2.2);
  f.draws.releaseColor(color);
  assert.equal(f.backend.bufferCount, before);
  assert.equal(receipt.commands[0]!.pipeline, pipeline);
  assert.equal(f.draws.releaseColor(color), false);
});
it('original source retirement behavior: a retired image cannot publish a staged batch', async () => {
  const f = await fixture(1);
  const prepared = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  f.pool.releaseSource(f.images[0]!.source);
  await assert.rejects(f.draws.prepare(prepared), /retired/);
  assert.equal(prepared.commands.length, 0);
  assert.equal(f.draws.release(prepared), false);
});
it('surface destroy during preparation: complete native tails without publishing or restarting a dead owner', async () => {
  const f = await fixture(1);
  const prepared = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  const pending = f.draws.prepare(prepared);
  f.draws.destroy();
  // Teardown can invalidate a pending native bind group before the tile observes owner retirement.
  await assert.rejects(pending, (error: Error & { code?: string }) =>
    error.code === 'binding-stale' || /retired|released/.test(error.message)
  );
  assert.equal(prepared.commands.length, 0);
  assert.equal(f.backend.bindGroups.getStats().pendingSize, 0);
});
it('original stable consumer behavior: frame encoding neither resolves array batches nor acquires bindings', async () => {
  const f = await fixture(1);
  const prepared = f.draws.stage({ ...f.surface, mesh: f.mesh, images: f.images });
  await f.draws.prepare(prepared);
  const bindings = f.native.bindings;
  const submissions = f.pool.statistics.copySubmissions;
  /** Deliberately reject a forbidden frame-time preparation lookup; native encoding remains production behavior. */
  f.pool.resolveBatch = () => {
    throw new Error('frame-time array resolution');
  };
  for (let frame = 0; frame < 3; frame++) {
    f.backend.beginFrame();
    for (const command of prepared.commands) {
      command.bindings.writeUniforms();
      command.bindings.setBindGroups({
        /** Observe only the native binding side effect. */ setBindGroup() {},
      });
    }
    f.backend.endFrame();
  }
  assert.equal(f.native.bindings, bindings);
  assert.equal(f.pool.statistics.copySubmissions, submissions);
});

/** One failed source tile follows original Cesium FAILED semantics: the closest parent is requested and substitutes, and the layer stays ready. */
it('incremental imagery CPU: a failed target tile falls back to its parent without failing the layer', async () => {
  const f = await _continuationFixture(1, { maximumLevel: 1 });
  const clock = _continuationClock(f);
  const replied = new Set<number>();
  const requests = f.sent as { type: string; id: number; options?: { request?: { url?: string } } }[];
  const tile = {
    ...f.tiles[1]!,
    publication: { identity: {} },
    tile: { rectangle: new Rectangle(0, 0, Math.PI / 2, Math.PI / 2), level: 1 },
  } as unknown as EllipsoidSurfaceTile;
  for (let turn = 0; turn < 300; turn++) {
    clock.frame([tile]);
    f.collection.dispatch();
    if (turn > 0 && f.collection.hasFinalTile(tile)) {
      break;
    }
    for (const packet of requests) {
      if (
        packet.type === 'request' &&
        !replied.has(packet.id) &&
        new URL(packet.options!.request!.url!).pathname.startsWith('/1/')
      ) {
        replied.add(packet.id);
        f.port.onmessage!({
          data: {
            type: 'result',
            version: RESOURCE_PROTOCOL_VERSION,
            id: packet.id,
            operation: 'image',
            success: false,
            error: { name: 'ResourceRequestError', message: 'net::ERR_CONNECTION_CLOSED' },
          },
        } as MessageEvent<unknown>);
      }
    }
    await _replyImageRequests(f, replied);
  }
  const state = (f.collection as unknown as { _tiles: Map<EllipsoidSurfaceTile, TileSelection> })._tiles.get(
    tile
  )!;
  const urls = requests
    .filter((p) => p.type === 'request')
    .map((p) => new URL(p.options!.request!.url!).pathname);
  assert.deepEqual(urls, ['/1/2/0.png', '/0/1/0.png']);
  assert.equal(f.collection.hasFinalTile(tile), true);
  assert.equal(state.currentCoverage, true);
  assert.equal(state.currentImages.length, 1);
  assert.equal(state.associations[0]!.lease!.state, 'failed');
  assert.equal(state.associations[0]!.selected, state.associations[0]!.fallback!.lease);
  assert.equal(f.collection.snapshot().failedImages, 1);
  assert.equal(
    f.changes.some((change) => change.status === 'failed'),
    false
  );
});

/** Opt-in tile error notification: a subscribed layer queues one record per terminal source failure and schedules one flush; an unsubscribed layer queues nothing. */
it('imagery tile errors: only a layer with reportTileErrors queues failure records and schedules one flush', async () => {
  for (const report of [true, false]) {
    let scheduled = 0;
    const f = await _continuationFixture(2, {
      distinctSources: true,
      reportTileErrors: report,
      scheduleTileErrors: () => {
        scheduled++;
      },
    });
    const clock = _continuationClock(f);
    const replied = new Set<number>();
    for (let turn = 0; turn < 300; turn++) {
      clock.frame([f.tiles[0]!]);
      f.collection.dispatch();
      if (turn > 0 && f.collection.hasFinalTile(f.tiles[0]!)) {
        break;
      }
      for (const packet of f.sent as {
        type: string;
        id: number;
        options?: { request?: { url?: string } };
      }[]) {
        if (
          packet.type === 'request' &&
          !replied.has(packet.id) &&
          packet.options?.request?.url?.includes('continuation.test/1/')
        ) {
          replied.add(packet.id);
          f.port.onmessage!({
            data: {
              type: 'result',
              version: RESOURCE_PROTOCOL_VERSION,
              id: packet.id,
              operation: 'image',
              success: false,
              error: { name: 'ResourceRequestError', message: 'net::ERR_CONNECTION_CLOSED' },
            },
          } as MessageEvent<unknown>);
        }
      }
      await _replyImageRequests(f, replied);
    }
    assert.equal(f.collection.snapshot().failedImages, 1);
    if (report) {
      assert.equal(scheduled, 1);
      assert.deepEqual(f.collection.takeTileErrors(), [
        {
          layer: 1,
          x: 0,
          y: 0,
          level: 0,
          name: 'ResourceRequestError',
          message: 'net::ERR_CONNECTION_CLOSED',
        },
      ]);
    } else {
      assert.equal(scheduled, 0);
    }
    assert.equal(f.collection.takeTileErrors(), undefined);
  }
});

/** A failed root tile has no substitute; like original Cesium the tile is done without that layer and the other layers still converge. */
it('incremental imagery CPU: a failed root tile completes the tile without that layer instead of failing the layer', async () => {
  const f = await _continuationFixture(2, { distinctSources: true });
  const clock = _continuationClock(f);
  const replied = new Set<number>();
  for (let turn = 0; turn < 300; turn++) {
    clock.frame([f.tiles[0]!]);
    f.collection.dispatch();
    if (turn > 0 && f.collection.hasFinalTile(f.tiles[0]!)) {
      break;
    }
    for (const packet of f.sent as { type: string; id: number; options?: { request?: { url?: string } } }[]) {
      if (
        packet.type === 'request' &&
        !replied.has(packet.id) &&
        packet.options?.request?.url?.includes('continuation.test/1/')
      ) {
        replied.add(packet.id);
        f.port.onmessage!({
          data: {
            type: 'result',
            version: RESOURCE_PROTOCOL_VERSION,
            id: packet.id,
            operation: 'image',
            success: false,
            error: { name: 'ResourceRequestError', message: 'net::ERR_CONNECTION_CLOSED' },
          },
        } as MessageEvent<unknown>);
      }
    }
    await _replyImageRequests(f, replied);
  }
  const snapshot = f.collection.snapshot();
  assert.equal(f.collection.hasFinalTile(f.tiles[0]!), true);
  assert.equal(snapshot.tilesLoaded, true);
  assert.equal(snapshot.failedImages, 1);
  assert.equal(
    f.changes.some((change) => change.status === 'failed'),
    false
  );
});
