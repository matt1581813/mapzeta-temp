import type { ShaderSource } from '../../../src/render/gpu/shaders/ShaderSource.js';
import { Cartesian3, Matrix4, FixedFrameTransforms } from '@cesium/core';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import { NativeGeometrySet } from '../../../src/render/features/virtualGeometry/NativeGeometrySet.js';
import { NativeGeometryPool } from '../../../src/render/features/virtualGeometry/NativeGeometryPool.js';
import { NativeGeometryBank } from '../../../src/render/features/virtualGeometry/NativeGeometryBank.js';
import type { NativeStreamRequest } from '../../../src/shared/nanite/NativeStream.js';
import { NativeRootPrimitive } from '../../../src/render/features/virtualGeometry/NativeRootPrimitive.js';
import { Scene } from '../../../src/render/scene/Scene.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';
interface Case {
  open: Extract<NativeStreamRequest, { action: 'open' }>;
  center: number[];
  radius: number;
  color: number[];
  doubleSided: boolean;
  positionPrecision: number;
}
const scope = self as DedicatedWorkerGlobalScope;
const noDraws: readonly IndexedDraw[] = [];
const errors: string[] = [];
const extra: GPUBuffer[] = [];
const waiters: { frame: number; resolve: () => void; reject: (e: unknown) => void }[] = [];
let backend: WebGPUBackend;
let client: ResourceClient;
let scene: Scene;
let scheduler: FrameScheduler;
let pipeline: FramePipeline;
let tasks: FrameTasksRuntime;
let bank: NativeGeometryBank | undefined;
let runtime: NativeGeometrySet | undefined;
let primitive: NativeRootPrimitive | undefined;
let resourceClosed: Promise<unknown>;
let testInput: Case;
let key: string | undefined;
const dispatches: number[] = [];
const drawRanges: { count: number; firstIndex: number; vertexBank: number; indexBank: number }[] = [];
let bundleCreates = 0;
let rejectSubmit = false;
let observerFault = false;
let expectedFault: ((reason: string) => void) | undefined;
let pool: NativeGeometryPool | undefined;
let prefix = -1;
let secondPrefix = -1;
let crossReferenceRows = 0;
let fixedBank: NativeGeometryBank | undefined;
const fingerprints: {
  page: number;
  sourceSHA256: string;
  parametersSHA256: string;
  normalInputSHA256: string;
  afterSourceSHA256: string;
  afterParametersSHA256: string;
}[] = [];
const moduleFacts: { sourceKey: string; moduleKey: string; nativeModule: number }[] = [];
const dispatchFacts: { clusters: number; pipeline: number }[] = [];
const pipelineIds = new WeakMap<GPUComputePipeline, number>();
const moduleIds = new WeakMap<GPUShaderModule, number>();
let nextPipeline = 0;
let nextModule = 0;
/** Test-only allocator pressure;it supplies no substitute scene geometry. */
const pressureOwner = { retireNativePage(_page: number): void {} };
let bufferCreates = 0;
let computes = 0;
let renders = 0;
let submits = 0;
let completions = 0;
let distance = 50;
const placement = FixedFrameTransforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(116.459, 39.912, 150));
const eye = new Cartesian3();
const direction = new Cartesian3();
const up = Matrix4.multiplyByPointAsVector(placement, new Cartesian3(0, 0, 1), new Cartesian3());
/** Await actual native Scene submissions, never a second scheduling loop. */
function _frames(count: number): Promise<void> {
  return new Promise((resolve, reject) =>
    waiters.push({ frame: backend.frameSubmissionSerial + count, resolve, reject })
  );
}
/** Move the authoritative camera around the isolated component bounds. */
function _pose(side: boolean): void {
  Matrix4.multiplyByPoint(
    placement,
    new Cartesian3(side ? distance * 0.65 : 0, -distance, side ? distance * 0.4 : distance * 0.12),
    eye
  );
  Cartesian3.normalize(
    Cartesian3.subtract(Matrix4.getTranslation(placement, new Cartesian3()), eye, direction),
    direction
  );
  scene.camera.setView({ destination: eye, orientation: { direction, up } });
}
/** Inspect fixed scalar counters only at explicit test boundaries. */
function _snapshot() {
  return {
    serial: backend.frameSubmissionSerial,
    bufferCreates,
    computes,
    renders,
    submits,
    completions,
    buffers: backend.bufferCount,
    textures: backend.textureCount,
    requests: client.diagnostics.pending,
    dispatches: dispatches.slice(),
    bundleCreates,
    backing: _backingStats(),
    crossReferenceRows,
    physicalLayout: bank?.inspectResidency(),
  };
}
/** Read the actual Manager only at explicit diagnostic boundaries;this is not a frame observer.
 * @returns Managed backing bytes/counts,including deferred retirement and device state. */
function _backingStats() {
  const target = {
    budgetBytes: 0,
    backingBytes: 0,
    pendingCreateReservedBytes: 0,
    budgetChargedBytes: 0,
    retiringBackingBytes: 0,
    backingCount: 0,
    pendingCreateCount: 0,
    retiringBackingCount: 0,
    peakBudgetChargedBytes: 0,
    deviceGeneration: 0,
    active: false,
  };
  backend.buffers!.readStatsInto(target);
  return target;
}
/** Build a real two-Worker Scene with production frame ownership and either candidate or explicitly labelled oracle geometry. */
async function _start(canvas: OffscreenCanvas, url: string, input: Case, oracle: boolean) {
  testInput = input;
  const child = new Worker(url + '/resourceWorker.js', { type: 'module' });
  const channel = new MessageChannel();
  resourceClosed = new Promise((resolve, reject) => {
    child.onmessage = (e) => {
      if (e.data.type === 'closed') {
        resolve(e.data);
      } else {
        reject(new Error(e.data.message));
      }
    };
    child.onerror = (e) => reject(new Error(e.message));
  });
  const connecting = ResourceClient.connect(channel.port1, { publication: { maxPending: 8 } });
  child.postMessage(
    { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, maximumInFlight: 2, port: channel.port2 },
    [channel.port2]
  );
  client = await connecting;
  distance = Math.max(40, input.radius * 0.01 * 2.4);
  scene = new Scene(
    [0.025, 0.035, 0.05, 1],
    { shouldAnimate: false },
    { projection: { kind: 'perspective', fov: Math.PI / 3, near: 0.1, far: 10000 } },
    canvas.width,
    canvas.height
  );
  _pose(false);
  backend = await WebGPUBackend.create(
    canvas,
    { width: canvas.width, height: canvas.height, clearColor: [0.025, 0.035, 0.05, 1] },
    scene.backgroundColor
  );
  const device = backend.device;
  if (backend.adapterInfo.vendor !== 'nvidia' || backend.adapterInfo.architecture !== 'lovelace') {
    throw new Error(
      'Native multi-BANK requires NVIDIA before geometry installation: ' +
        backend.adapterInfo.vendor +
        '/' +
        backend.adapterInfo.architecture
    );
  }
  // This fixture admits six physical backing buffers; oracle/fixed and temporary buffers remain separately counted.
  backend.initializeBufferManager({ budgetBytes: 32 * 1024 * 1024, maximumBackings: 6 });
  device.addEventListener('uncapturederror', (e) => errors.push(e.error.message));
  const create = device.createBuffer;
  const encoder = device.createCommandEncoder;
  const submit = device.queue.submit;
  const bundle = device.createRenderBundleEncoder;
  const completion = device.queue.onSubmittedWorkDone;
  const end = backend.endNativeFrame;
  /** Observe native factories without replacing production allocation. */ device.createBuffer = function (
    this: GPUDevice,
    d
  ) {
    bufferCreates++;
    if (d.label === 'native cross-BANK reference map') {
      crossReferenceRows += d.size / 8;
    }
    return create.call(this, d);
  };
  /** Observe actual dispatch sizes without replacing native work. */ device.createCommandEncoder = function (
    this: GPUDevice,
    d
  ) {
    const e = encoder.call(this, d);
    const compute = e.beginComputePass;
    const render = e.beginRenderPass;
    e.beginComputePass = function (this: GPUCommandEncoder, d) {
      computes++;
      const pass = compute.call(this, d);
      const dispatch = pass.dispatchWorkgroups;
      const set = pass.setPipeline;
      let pipeline = 0;
      pass.setPipeline = function (this: GPUComputePassEncoder, p) {
        let id = pipelineIds.get(p);
        if (id === undefined) {
          id = ++nextPipeline;
          pipelineIds.set(p, id);
        }
        pipeline = id;
        set.call(this, p);
      };
      pass.dispatchWorkgroups = function (this: GPUComputePassEncoder, x, y, z) {
        dispatches.push(x);
        dispatchFacts.push({ clusters: x, pipeline });
        dispatch.call(this, x, y, z);
      };
      return pass;
    };
    e.beginRenderPass = function (this: GPUCommandEncoder, d) {
      renders++;
      return render.call(this, d);
    };
    return e;
  };
  /** Preserve real queue acceptance. */ device.queue.submit = function (this: GPUQueue, commands) {
    if (rejectSubmit) {
      rejectSubmit = false;
      throw new Error('injected Scene submit rejection');
    }
    submit.call(this, commands);
    submits++;
  };
  /** Detect unexpected steady-state GPU-idle waits. */ device.queue.onSubmittedWorkDone = function (
    this: GPUQueue
  ) {
    completions++;
    return completion.call(this);
  };
  /** Resolve test waits after actual queue acceptance. */ backend.endNativeFrame = function (
    this: WebGPUBackend
  ) {
    end.call(this);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (this.frameSubmissionSerial >= waiters[i]!.frame) {
        waiters[i]!.resolve();
        waiters.splice(i, 1);
      }
    }
  };
  /** Record actual firstIndex arguments; the production cache still owns all recording/reuse decisions. */
  device.createRenderBundleEncoder = function (this: GPUDevice, descriptor) {
    bundleCreates++;
    const encoder = bundle.call(this, descriptor);
    const draw = encoder.drawIndexed;
    const setVertex = encoder.setVertexBuffer;
    const setIndex = encoder.setIndexBuffer;
    let vertices: GPUBuffer | null | undefined;
    let indices: GPUBuffer | undefined;
    // Observe recording only;stable frames replay the production bundle without executing this observer.
    encoder.setVertexBuffer = function (slot, buffer, offset, size) {
      if (slot === 0) {
        vertices = buffer;
      }
      setVertex.call(this, slot, buffer, offset, size);
    };
    encoder.setIndexBuffer = function (buffer, format, offset, size) {
      indices = buffer;
      setIndex.call(this, buffer, format, offset, size);
    };
    encoder.drawIndexed = function (
      this: GPURenderBundleEncoder,
      count,
      instances,
      firstIndex,
      baseVertex,
      firstInstance
    ) {
      drawRanges.push({
        count,
        firstIndex: firstIndex ?? 0,
        vertexBank: pool?.banks.findIndex((streams) => streams.positions === vertices) ?? -1,
        indexBank: pool?.banks.findIndex((streams) => streams.indices === indices) ?? -1,
      });
      draw.call(this, count, instances, firstIndex, baseVertex, firstInstance);
    };
    return encoder;
  };
  const acquire = backend.shaderCompiler.acquireModule;
  /** Observe actual prepared native identity;the real compiler remains the owner. */
  backend.shaderCompiler.acquireModule = async function (options) {
    const handle = await acquire.call(this, options);
    const source = (options as { source: ShaderSource }).source;
    if (source.id === 'nativePages.install') {
      const module = handle.module!;
      let id = moduleIds.get(module);
      if (id === undefined) {
        id = ++nextModule;
        moduleIds.set(module, id);
      }
      moduleFacts.push({ sourceKey: source.key, moduleKey: handle.moduleKey, nativeModule: id });
    }
    return handle;
  };
  tasks = new FrameTasksRuntime(scene, { /** No per-frame main notification. */ sendMainFrameSignal() {} });
  const afterTasks = tasks.afterFrame;
  tasks.afterFrame = function (timestamp) {
    afterTasks.call(this, timestamp);
    if (observerFault) {
      observerFault = false;
      throw new Error('injected accepted frame observer failure');
    }
  };
  pipeline = new FramePipeline(backend, scene, tasks, client, {
    /** Borrow prepared native packets. */ prepareFrame(camera, view) {
      return runtime?.prepareFrame(camera, view) ?? primitive?.prepareFrame(camera, view) ?? noDraws;
    },
  });
  scheduler = new FrameScheduler(
    pipeline,
    {
      /** Propagate actual stopped-frame errors. */ reportFrameError(error) {
        if (expectedFault !== undefined) {
          const notify = expectedFault;
          expectedFault = undefined;
          notify(String(error));
          return;
        }
        errors.push(String(error));
        for (const w of waiters) {
          w.reject(error);
        }
        waiters.length = 0;
      },
    },
    scope,
    240
  );
  scheduler.start();
  const matrix = _matrix(input);
  if (oracle) {
    const positionBytes = (await client.fetch({ url: url + '/oracle/positions', responseType: 'arraybuffer' })
      .promise) as ArrayBuffer;
    const indexBytes = (await client.fetch({ url: url + '/oracle/indices', responseType: 'arraybuffer' })
      .promise) as ArrayBuffer;
    const positions = new Float32Array(positionBytes);
    const scale = 2 ** input.positionPrecision;
    const metresPerCentimetre = Math.fround(0.01);
    for (let i = 0; i < positions.length; i++) {
      positions[i] = Math.fround(
        Math.fround(Math.floor(positions[i]! * scale + 0.5) / scale) * metresPerCentimetre
      );
    }
    const pb = backend.createBufferResource({
      size: positions.byteLength,
      usage: GPUBufferUsage.VERTEX,
      mappedAtCreation: true,
    });
    extra.push(pb);
    new Float32Array(pb.getMappedRange()).set(positions);
    pb.unmap();
    const ib = backend.createBufferResource({
      size: indexBytes.byteLength,
      usage: GPUBufferUsage.INDEX,
      mappedAtCreation: true,
    });
    extra.push(ib);
    new Uint8Array(ib.getMappedRange()).set(new Uint8Array(indexBytes));
    ib.unmap();
    primitive = await NativeRootPrimitive.create(
      backend,
      { positions: pb, indices: ib, indexCount: indexBytes.byteLength / 4 },
      matrix,
      [...input.color, 1],
      input.doubleSided
    );
  } else {
    const opened = await client.requestNativeStream(input.open).promise;
    if (opened.kind !== 'opened') {
      throw new Error('Expected native directory.');
    }
    key = opened.key;
    pool = NativeGeometryPool.create(
      backend,
      opened.directory.pages[1]!.vertexCount + 17,
      opened.directory.pages[1]!.triangleCount * 3 + 21,
      8,
      2
    );
    const backing = _backingStats();
    const expectedBytes = 2 * (pool.positions.size + pool.normals.size + pool.indices.size);
    if (
      backing.backingCount !== 6 ||
      backing.backingBytes !== expectedBytes ||
      backing.budgetChargedBytes !== expectedBytes
    ) {
      throw new Error('Native pool managed backing mismatch.');
    }
    const full = pool.reserve(pressureOwner, 0, pool.state.vertexCapacity, pool.state.indexCapacity);
    secondPrefix = pool.reserve(pressureOwner, 0, 17, 21);
    pool.unpin(full);
    pool.release(full);
    prefix = pool.reserve(pressureOwner, 0, 17, 21);
    bank = await NativeGeometryBank.create(backend, key, opened.directory, 1048576, pool);
    fixedBank = await NativeGeometryBank.create(backend, key, opened.directory, 1048576);
    _attachControl();
    const root = await client.requestNativeStream({
      action: 'page',
      key,
      pageIndex: 0,
      url: input.open.geometry.root.url,
    }).promise;
    if (root.kind !== 'page') {
      throw new Error('Expected root page.');
    }
    await bank.install(root);
    runtime = await NativeGeometrySet.create(
      backend,
      client,
      bank,
      input.open.geometry,
      matrix,
      [...input.color, 1],
      input.doubleSided,
      { maximumPixelsPerEdge: 1, hysteresis: 0.1 }
    );
  }
  await _frames(4);
  const before = _snapshot();
  await _frames(32);
  const after = _snapshot();
  const info = backend.adapterInfo;
  return {
    adapter: {
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
    },
    before,
    after,
    state: runtime?.inspect(),
    decoded: runtime ? await _readSelected() : undefined,
    rootProbe: runtime ? await _rootWords() : undefined,
    errors,
  };
}
/** Same static local-metres/ECEF placement as the accepted native/GLB fixture. */
function _matrix(input: Case) {
  const matrix = Matrix4.multiply(placement, Matrix4.fromScale(new Cartesian3(1, -1, 1)), new Matrix4());
  Matrix4.multiplyByTranslation(
    matrix,
    new Cartesian3(-input.center[0]! * 0.01, -input.center[1]! * 0.01, -input.center[2]! * 0.01),
    matrix
  );
  return matrix;
}
/** Copy actual selected BANK ranges only at explicit diagnostic boundaries. */
async function _readSelected() {
  const state = runtime!.inspect();
  if (state.activeRevision !== runtime!.lod.revision) {
    throw new Error('Cannot read an uncommitted selection.');
  }
  const vertices = bank!.directory.vertexCount;
  const indices = runtime!.lod.triangleCount * 3;
  const readback = backend.createBufferResource({
    size: vertices * 24 + indices * 4,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const layout = bank!.inspectResidency();
  const indexRuns: {
    first: number;
    count: number;
    vertexBase: number;
    logicalBase: number;
    vertices: number;
  }[] = [];
  try {
    const encoder = backend.createTextureWorkEncoder();
    for (const address of layout.pages) {
      if (!address.installed) {
        continue;
      }
      const page = bank!.directory.pages[address.page]!;
      const streams = pool!.banks[address.bank!]!;
      encoder.copyBufferToBuffer(
        streams.positions,
        address.vertexBase! * 12,
        readback,
        page.vertexBase * 12,
        page.vertexCount * 12
      );
      encoder.copyBufferToBuffer(
        streams.normals,
        address.vertexBase! * 12,
        readback,
        vertices * 12 + page.vertexBase * 12,
        page.vertexCount * 12
      );
    }
    let target = vertices * 24;
    for (let i = 0; i < runtime!.lod.spanCount; i++) {
      let first = runtime!.lod.spans[i * 2]!;
      let count = runtime!.lod.spans[i * 2 + 1]!;
      for (const address of layout.pages) {
        const page = bank!.directory.pages[address.page]!;
        const end = page.indexBase + page.triangleCount * 3;
        if (first < page.indexBase || first >= end) {
          continue;
        }
        const length = Math.min(count, end - first);
        encoder.copyBufferToBuffer(
          pool!.banks[address.bank!]!.indices,
          (address.indexBase! + first - page.indexBase) * 4,
          readback,
          target,
          length * 4
        );
        indexRuns.push({
          first: (target - vertices * 24) / 4,
          count: length,
          vertexBase: address.vertexBase!,
          logicalBase: page.vertexBase,
          vertices: page.vertexCount,
        });
        target += length * 4;
        first += length;
        count -= length;
        if (count === 0) {
          break;
        }
      }
    }
    backend.submitTextureWork(encoder);
    await readback.mapAsync(GPUMapMode.READ);
    const mapped = readback.getMappedRange();
    const result = {
      positions: Array.from(new Float32Array(mapped, 0, vertices * 3)),
      normals: Array.from(new Float32Array(mapped, vertices * 12, vertices * 3)),
      indices: Array.from(new Uint32Array(mapped, vertices * 24, indices)),
    };
    // Each index span identifies its actual source page/BANK; overlapping local offsets cannot identify it globally.
    for (const run of indexRuns) {
      for (let i = run.first; i < run.first + run.count; i++) {
        const index = result.indices[i]!;
        if (index < run.vertexBase || index >= run.vertexBase + run.vertices) {
          throw new Error('GPU index points outside its actual physical page.');
        }
        result.indices[i] = index - run.vertexBase + run.logicalBase;
      }
    }
    readback.unmap();
    return result;
  } finally {
    backend.releaseBufferResource(readback);
  }
}
/** Root output bit patterns must remain unchanged across every LOD/cancel/submit transition. */
async function _rootWords() {
  const p = bank!.directory.pages[0]!;
  const bytes = p.vertexCount * 24 + p.triangleCount * 12;
  const buffer = backend.createBufferResource({
    size: bytes,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    const encoder = backend.createTextureWorkEncoder();
    const address = bank!.inspectResidency().pages[0]!;
    const streams = pool!.banks[address.bank!]!;
    encoder.copyBufferToBuffer(streams.positions, address.vertexBase! * 12, buffer, 0, p.vertexCount * 12);
    encoder.copyBufferToBuffer(
      streams.normals,
      address.vertexBase! * 12,
      buffer,
      p.vertexCount * 12,
      p.vertexCount * 12
    );
    encoder.copyBufferToBuffer(
      streams.indices,
      address.indexBase! * 4,
      buffer,
      p.vertexCount * 24,
      p.triangleCount * 12
    );
    backend.submitTextureWork(encoder);
    await buffer.mapAsync(GPUMapMode.READ);
    const words = Array.from(new Uint32Array(buffer.getMappedRange()));
    buffer.unmap();
    return words;
  } finally {
    backend.releaseBufferResource(buffer);
  }
}
/** Finite test camera transition; native selection must derive its own cut from the actual projection. */
async function _go(value: number, width?: number) {
  distance = value;
  scene.camera.setProjection({ kind: 'perspective', fov: Math.PI / 3, near: 0.1, far: 10000 });
  _pose(false);
  if (width !== undefined) {
    scene.camera.setProjection({ kind: 'orthographic', width, near: 0.1, far: 10000 });
  }
  await _frames(16);
  return { state: runtime!.inspect(), snapshot: _snapshot(), rootProbe: await _rootWords() };
}
/** Revisit after the intentionally cancelled first Range; wait a finite number of actual native frames for installation. */
async function _load() {
  await _go(50);
  for (let i = 0; i < 240 && !bank!.pageInstalled(1); i++) {
    await _frames(1);
  }
  if (!bank!.pageInstalled(1)) {
    throw new Error('Detail did not become installed: ' + JSON.stringify(runtime!.inspect()));
  }
  await _frames(8);
  const before = _snapshot();
  const state = runtime!.inspect();
  await _frames(32);
  const after = _snapshot();
  return {
    state,
    before,
    after,
    decoded: await _readSelected(),
    rootProbe: await _rootWords(),
    drawRanges: drawRanges.slice(),
    errors,
  };
}
/** Reject an actual Scene submit or throw after its acceptance; the normal scheduler must stop and resume. */
async function _fault(accepted: boolean, value: number) {
  const before = runtime!.inspect();
  const serial = backend.frameSubmissionSerial;
  distance = value;
  scene.camera.setProjection({ kind: 'perspective', fov: Math.PI / 3, near: 0.1, far: 10000 });
  _pose(false);
  const stopped = new Promise<string>((resolve) => {
    expectedFault = resolve;
  });
  if (accepted) {
    observerFault = true;
  } else {
    rejectSubmit = true;
  }
  const reason = await stopped;
  const after = runtime!.inspect();
  const serialAfter = backend.frameSubmissionSerial;
  const running = scheduler.running;
  const evictedDuringRejected = accepted ? undefined : runtime!.evictUnusedPages();
  scheduler.start();
  await _frames(8);
  return {
    reason,
    before,
    after,
    serial,
    serialAfter,
    running,
    evictedDuringRejected,
    resumed: runtime!.inspect(),
    rootProbe: await _rootWords(),
  };
}
/** Stable cut should neither reselect nor allocate/record new native resources while real frames continue. */
async function _stable() {
  await _frames(4);
  const state = runtime!.inspect();
  const before = _snapshot();
  await _frames(32);
  return { state, afterState: runtime!.inspect(), before, after: _snapshot(), errors };
}
/** Remove an owner while its actual new-page binding Promise is held; destroy must wait for temporary retirement. */
async function _destroyPending() {
  await runtime!.destroy();
  runtime = undefined;
  bank = undefined;
  const opened = await client.requestNativeStream(testInput.open).promise;
  if (opened.kind !== 'opened') {
    throw new Error('Expected reopen.');
  }
  key = opened.key;
  bank = await NativeGeometryBank.create(backend, key, opened.directory, 1048576, pool!);
  const root = await client.requestNativeStream({
    action: 'page',
    key,
    pageIndex: 0,
    url: testInput.open.geometry.root.url,
  }).promise;
  if (root.kind !== 'page') {
    throw new Error('Expected root.');
  }
  await bank.install(root);
  const next = await NativeGeometrySet.create(
    backend,
    client,
    bank,
    testInput.open.geometry,
    _matrix(testInput),
    [...testInput.color, 1],
    testInput.doubleSided
  );
  const binding = backend.createBindGroup;
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held = new Promise<void>((resolve) => {
    started = resolve;
  });
  backend.createBindGroup = async function (descriptor) {
    const group = await binding.call(this, descriptor);
    started();
    await gate;
    return group;
  };
  runtime = next;
  await held;
  let settled = false;
  const closing = runtime.destroy().then(() => {
    settled = true;
  });
  await Promise.resolve();
  const waitedForPreparation = !settled;
  release();
  await closing;
  backend.createBindGroup = binding;
  runtime = undefined;
  bank = undefined;
  await _frames(4);
  return {
    waitedForPreparation,
    buffers: backend.bufferCount,
    registry: backend.resources.resourceCount,
    pool: pool!.state.usedVertices,
    errors,
  };
}
/** Finite commands; the production FrameScheduler remains the only source of frames. */
scope.onmessage = (e) => {
  const m = e.data;
  void (async () => {
    let result: unknown;
    if (m.type === 'start') {
      result = await _start(m.canvas, m.url, m.input, m.oracle);
    } else if (m.type === 'go') {
      result = await _go(m.distance, m.width);
    } else if (m.type === 'load') {
      result = await _load();
    } else if (m.type === 'fault') {
      result = await _fault(m.accepted, m.distance);
    } else if (m.type === 'stable') {
      result = await _stable();
    } else if (m.type === 'control') {
      result = await _control();
    } else if (m.type === 'capacity') {
      result = await _capacity();
    } else if (m.type === 'destroyPending') {
      result = await _destroyPending();
    } else if (m.type === 'move') {
      _pose(m.side);
      await _frames(8);
      result = _snapshot();
    } else if (m.type === 'destroy') {
      if (runtime !== undefined) {
        await runtime.destroy();
        runtime = undefined;
        bank = undefined;
      } else if (key !== undefined) {
        await client.requestNativeStream({ action: 'close', key }).promise;
      }
      scheduler.destroy();
      pipeline.destroy();
      tasks.destroy();
      fixedBank?.destroy();
      primitive?.destroy();
      bank?.destroy();
      for (const b of extra) {
        backend.releaseBufferResource(b);
      }
      scene.destroy();
      client.destroy();
      const resource = await resourceClosed;
      if (pool !== undefined) {
        pool.unpin(prefix);
        pool.release(prefix);
        pool.unpin(secondPrefix);
        pool.release(secondPrefix);
        pool.destroy();
      }
      backend.destroy();
      const backing = _backingStats();
      if (
        backing.backingBytes !== 0 ||
        backing.backingCount !== 0 ||
        backing.retiringBackingBytes !== 0 ||
        backing.pendingCreateReservedBytes !== 0
      ) {
        throw new Error('Native managed backing did not retire to zero.');
      }
      result = {
        backing,
        buffers: backend.bufferCount,
        textures: backend.textureCount,
        registry: backend.resources.resourceCount,
        requests: client.diagnostics.pending,
        resource,
        errors,
      };
    } else {
      throw new Error('Unknown LOD test phase.');
    }
    scope.postMessage({ type: 'result', id: m.id, result });
    if (m.type === 'destroy') {
      scope.close();
    }
  })().catch((error) =>
    scope.postMessage({
      type: 'failure',
      id: m.id,
      message: error instanceof Error ? error.stack : String(error),
    })
  );
};

/** Exercise actual freed addresses and bounded downloaded-data waiting;only the production scheduler supplies frames. */
async function _capacity() {
  await _go(5000);
  const beforeLayout = bank!.inspectResidency();
  const freed = runtime!.evictUnusedPages();
  const emptyLayout = bank!.inspectResidency();
  const page = bank!.directory.pages[1]!;
  const pressure = pool!.reserve(pressureOwner, 1, page.vertexCount, page.triangleCount * 3);
  if (pressure === -1) {
    throw new Error('Freed detail capacity was not reusable.');
  }
  await _go(50);
  for (let i = 0; i < 240 && runtime!.inspect().waitingForCapacity === 0; i++) {
    await _frames(1);
  }
  const waiting = runtime!.inspect();
  if (waiting.waitingForCapacity !== 1) {
    throw new Error('No bounded capacity wait: ' + JSON.stringify(waiting));
  }
  const before = _snapshot();
  await _frames(32);
  const after = _snapshot();
  pool!.unpin(pressure);
  pool!.release(pressure);
  for (let i = 0; i < 240 && !bank!.pageInstalled(1); i++) {
    await _frames(1);
  }
  if (!bank!.pageInstalled(1)) {
    throw new Error('Capacity release did not resume actual page installation.');
  }
  await _frames(8);
  const loaded = runtime!.inspect();
  const afterLayout = bank!.inspectResidency();
  const stable = await _stable();
  const decoded = await _readSelected();
  const rootProbe = await _rootWords();
  return {
    freed,
    beforeLayout,
    emptyLayout,
    waiting,
    before,
    after,
    loaded,
    afterLayout,
    stable,
    decoded,
    rootProbe,
    errors,
  };
}

/** Hash actual diagnostic inputs once per installed page,never a stable frame. */
async function _digest(bytes: ArrayBuffer | Uint32Array): Promise<string> {
  const copy =
    bytes instanceof Uint32Array
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice()
      : new Uint8Array(bytes).slice();
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', copy)), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');
}
/** Feed the very same admitted input object into both production installers on the same Backend. */
function _attachControl(): void {
  const install = bank!.install;
  bank!.install = async function (result, signal) {
    if (fixedBank === undefined) {
      return install.call(this, result, signal);
    }
    const data = result.data;
    const sourceSHA256 = await _digest(data.source);
    const parametersSHA256 = await _digest(data.parameters);
    const normal = new Uint32Array(data.clusterCount * 7);
    for (let c = 0; c < data.clusterCount; c++) {
      for (const [i, field] of [0, 10, 11, 12, 13, 21, 25].entries()) {
        normal[c * 7 + i] = data.parameters[c * 64 + field]!;
      }
    }
    const normalInputSHA256 = await _digest(normal);
    await fixedBank.install(result, signal);
    const installed = await install.call(this, result, signal);
    fingerprints.push({
      page: result.pageIndex,
      sourceSHA256,
      parametersSHA256,
      normalInputSHA256,
      afterSourceSHA256: await _digest(data.source),
      afterParametersSHA256: await _digest(data.parameters),
    });
    return installed;
  };
}
/** Read the actual fixed BANK over exactly the same logical selected spans;no visual or numerical substitute is generated. */
async function _readFixed() {
  const vertices = fixedBank!.directory.vertexCount;
  const indices = runtime!.lod.triangleCount * 3;
  const bytes = vertices * 24 + indices * 4;
  const readback = backend.createBufferResource({
    size: bytes,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    const encoder = backend.createTextureWorkEncoder();
    encoder.copyBufferToBuffer(fixedBank!.positions, 0, readback, 0, vertices * 12);
    encoder.copyBufferToBuffer(fixedBank!.normals, 0, readback, vertices * 12, vertices * 12);
    let target = vertices * 24;
    for (let i = 0; i < runtime!.lod.spanCount; i++) {
      const first = runtime!.lod.spans[i * 2]!;
      const count = runtime!.lod.spans[i * 2 + 1]!;
      encoder.copyBufferToBuffer(fixedBank!.indices, first * 4, readback, target, count * 4);
      target += count * 4;
    }
    backend.submitTextureWork(encoder);
    await readback.mapAsync(GPUMapMode.READ);
    const mapped = readback.getMappedRange();
    const result = {
      positions: Array.from(new Float32Array(mapped, 0, vertices * 3)),
      normals: Array.from(new Float32Array(mapped, vertices * 12, vertices * 3)),
      indices: Array.from(new Uint32Array(mapped, vertices * 24, indices)),
    };
    readback.unmap();
    return result;
  } finally {
    backend.releaseBufferResource(readback);
  }
}
/** Compare native results after both actual installations,then retire the diagnostic BANK before ordinary residency checks. */
async function _control() {
  const fixed = await _readFixed();
  const pooled = await _readSelected();
  const result = {
    fixed,
    pooled,
    fingerprints: fingerprints.slice(),
    modules: moduleFacts.slice(),
    dispatches: dispatchFacts.slice(),
    crossReferenceRows,
    physicalLayout: bank!.inspectResidency(),
    errors,
  };
  fixedBank!.destroy();
  fixedBank = undefined;
  await _frames(4);
  return result;
}
