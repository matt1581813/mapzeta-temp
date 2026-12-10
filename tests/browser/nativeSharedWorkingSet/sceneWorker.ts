import { Cartesian3, Matrix4, FixedFrameTransforms } from '@cesium/core';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import { NativeGeometrySet } from '../../../src/render/features/virtualGeometry/NativeGeometrySet.js';
import { NativeGeometryPool } from '../../../src/render/features/virtualGeometry/NativeGeometryPool.js';
import { NativeGeometryBank } from '../../../src/render/features/virtualGeometry/NativeGeometryBank.js';
import { NativeRootPrimitive } from '../../../src/render/features/virtualGeometry/NativeRootPrimitive.js';
import type { NativeStreamRequest } from '../../../src/shared/nanite/NativeStream.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';
import { Scene } from '../../../src/render/scene/Scene.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';

interface Case {
  id: string;
  open: Extract<NativeStreamRequest, { action: 'open' }>;
  center: number[];
  radius: number;
  color: number[];
  doubleSided: boolean;
  positionPrecision: number;
  vertices: number;
  indices: number;
  bankVertices: number;
  bankIndices: number;
}
interface Component {
  input: Case;
  matrix: Matrix4;
  bank?: NativeGeometryBank | undefined;
  fixed?: NativeGeometryBank | undefined;
  set?: NativeGeometrySet | undefined;
  oracle?: NativeRootPrimitive | undefined;
}
const scope = self as DedicatedWorkerGlobalScope;
const components: Component[] = [];
const packets: IndexedDraw[] = [];
const extras: GPUBuffer[] = [];
const errors: string[] = [];
const events: unknown[] = [];
const waits: { serial: number; resolve: () => void; reject: (error: unknown) => void }[] = [];
const placement = FixedFrameTransforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(116.459, 39.912, 150));
const up = Matrix4.multiplyByPointAsVector(placement, Cartesian3.UNIT_Z, new Cartesian3());
const pressureOwner = { retireNativePage(_page: number): void {} };
let backend: WebGPUBackend;
let scene: Scene;
let client: ResourceClient;
let child: Worker;
let pool: NativeGeometryPool | undefined;
let pipeline: FramePipeline;
let scheduler: FrameScheduler;
let tasks: FrameTasksRuntime;
let resourceClosed: Promise<unknown>;
let inspection: ((value: unknown) => void) | undefined;
let pressure = -1;
let bufferCreates = 0;
let computes = 0;
let bundles = 0;
let submits = 0;
let completions = 0;
let requests = 0;

/** Wait for accepted production Scene frames; this fixture owns no alternate frame source. */
function _frames(count: number): Promise<void> {
  return new Promise((resolve, reject) =>
    waits.push({ serial: backend.frameSubmissionSerial + count, resolve, reject })
  );
}
/** Three explicit test poses, with the same ECEF/high-low transform for candidate and source oracle. */
function _pose(side: boolean): void {
  const eye = Matrix4.multiplyByPoint(
    placement,
    new Cartesian3(side ? 65 : 0, -110, side ? 40 : 13),
    new Cartesian3()
  );
  const direction = Cartesian3.normalize(
    Cartesian3.subtract(Matrix4.getTranslation(placement, new Cartesian3()), eye, new Cartesian3()),
    new Cartesian3()
  );
  scene.camera.setView({ destination: eye, orientation: { direction, up } });
}
/** Independent component placements retain the source centering and UE handedness conversion. */
function _matrix(input: Case, index: number): Matrix4 {
  const shifted = Matrix4.multiplyByTranslation(
    placement,
    new Cartesian3(index === 0 ? -30 : 30, 0, 0),
    new Matrix4()
  );
  const matrix = Matrix4.multiply(shifted, Matrix4.fromScale(new Cartesian3(1, -1, 1)), new Matrix4());
  return Matrix4.multiplyByTranslation(
    matrix,
    new Cartesian3(-input.center[0]! * 0.01, -input.center[1]! * 0.01, -input.center[2]! * 0.01),
    matrix
  );
}
/** Explicit detached inspection, never evaluated in normal render preparation. */
function _snapshot() {
  const backing = {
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
  backend.buffers!.readStatsInto(backing);
  return {
    serial: backend.frameSubmissionSerial,
    bufferCreates,
    computes,
    bundles,
    submits,
    completions,
    requests,
    backing,
    states: components.map((row) => ({
      id: row.input.id,
      state: row.set?.inspect(),
      residency: row.bank?.inspectResidency(),
    })),
  };
}
/** One explicit message to the actual Resource owner at a lifecycle boundary. */
function _resourceState(): Promise<unknown> {
  return new Promise((resolve) => {
    inspection = resolve;
    child.postMessage({ type: 'inspect' });
  });
}
/** Open one real content identity; optional fixed control consumes the very same admitted page result. */
async function _open(row: Component, quality: number, control = false): Promise<void> {
  const result = await client.requestNativeStream(row.input.open).promise;
  if (result.kind !== 'opened') {
    throw new Error('Expected native directory.');
  }
  const quota = result.directory.vertexCount * 24 + result.directory.indexCount * 4;
  row.bank = await NativeGeometryBank.create(backend, result.key, result.directory, quota, pool!);
  if (control) {
    row.fixed = await NativeGeometryBank.create(backend, result.key, result.directory, quota);
    const original = row.bank.install;
    row.bank.install = async function (page, signal) {
      const accepted = await original.call(this, page, signal);
      if (accepted && row.fixed !== undefined) {
        await row.fixed.install(page, signal);
      }
      events.push({
        type: 'installation',
        component: row.input.id,
        page: page.pageIndex,
        accepted,
        serial: backend.frameSubmissionSerial,
      });
      return accepted;
    };
  }
  const root = await client.requestNativeStream({
    action: 'page',
    key: result.key,
    pageIndex: 0,
    url: row.input.open.geometry.root.url,
  }).promise;
  if (root.kind !== 'page') {
    throw new Error('Expected root page.');
  }
  await row.bank.install(root);
  row.set = await NativeGeometrySet.create(
    backend,
    client,
    row.bank,
    row.input.open.geometry,
    row.matrix,
    [...row.input.color, 1],
    row.input.doubleSided,
    { maximumPixelsPerEdge: quality, hysteresis: 0.1 }
  );
}
/** Read the real selected streams, restoring logical indices from their specific page and physical BANK. */
async function _decode(row: Component, fixed = false) {
  const bank = fixed ? row.fixed! : row.bank!;
  const set = row.set!;
  const state = set.inspect();
  if (state.activeRevision !== set.lod.revision) {
    throw new Error('Cannot read an uncommitted cut.');
  }
  const vertices = bank.directory.vertexCount;
  const indices = set.lod.triangleCount * 3;
  const buffer = backend.createBufferResource({
    size: vertices * 24 + indices * 4,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const layout = row.bank!.inspectResidency();
  const runs: { first: number; count: number; vertexBase: number; logicalBase: number; vertices: number }[] =
    [];
  try {
    const encoder = backend.createTextureWorkEncoder();
    if (fixed) {
      encoder.copyBufferToBuffer(bank.positions, 0, buffer, 0, vertices * 12);
      encoder.copyBufferToBuffer(bank.normals, 0, buffer, vertices * 12, vertices * 12);
    } else {
      for (const address of layout.pages) {
        if (!address.installed) {
          continue;
        }
        const page = bank.directory.pages[address.page]!;
        const streams = pool!.banks[address.bank!]!;
        encoder.copyBufferToBuffer(
          streams.positions,
          address.vertexBase! * 12,
          buffer,
          page.vertexBase * 12,
          page.vertexCount * 12
        );
        encoder.copyBufferToBuffer(
          streams.normals,
          address.vertexBase! * 12,
          buffer,
          vertices * 12 + page.vertexBase * 12,
          page.vertexCount * 12
        );
      }
    }
    let target = vertices * 24;
    for (let i = 0; i < set.lod.spanCount; i++) {
      let first = set.lod.spans[i * 2]!;
      let count = set.lod.spans[i * 2 + 1]!;
      if (fixed) {
        encoder.copyBufferToBuffer(bank.indices, first * 4, buffer, target, count * 4);
        target += count * 4;
        continue;
      }
      for (const address of layout.pages) {
        const page = bank.directory.pages[address.page]!;
        const end = page.indexBase + page.triangleCount * 3;
        if (first < page.indexBase || first >= end) {
          continue;
        }
        const length = Math.min(count, end - first);
        encoder.copyBufferToBuffer(
          pool!.banks[address.bank!]!.indices,
          (address.indexBase! + first - page.indexBase) * 4,
          buffer,
          target,
          length * 4
        );
        runs.push({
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
      if (count !== 0) {
        throw new Error('Selected indices lack physical coverage.');
      }
    }
    backend.submitTextureWork(encoder);
    await buffer.mapAsync(GPUMapMode.READ);
    const mapped = buffer.getMappedRange();
    const decoded = {
      positions: Array.from(new Float32Array(mapped, 0, vertices * 3)),
      normals: Array.from(new Float32Array(mapped, vertices * 12, vertices * 3)),
      indices: Array.from(new Uint32Array(mapped, vertices * 24, indices)),
    };
    for (const run of runs) {
      for (let i = run.first; i < run.first + run.count; i++) {
        const index = decoded.indices[i]!;
        if (index < run.vertexBase || index >= run.vertexBase + run.vertices) {
          throw new Error('GPU index escaped its owning page.');
        }
        decoded.indices[i] = index - run.vertexBase + run.logicalBase;
      }
    }
    buffer.unmap();
    return decoded;
  } finally {
    backend.releaseBufferResource(buffer);
  }
}
/** Hash real root GPU bytes at explicit transitions, not a CPU shadow. */
async function _rootDigest(row: Component): Promise<string> {
  const page = row.bank!.directory.pages[0]!;
  const address = row.bank!.inspectResidency().pages[0]!;
  const streams = pool!.banks[address.bank!]!;
  const bytes = page.vertexCount * 24 + page.triangleCount * 12;
  const buffer = backend.createBufferResource({
    size: bytes,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    const encoder = backend.createTextureWorkEncoder();
    encoder.copyBufferToBuffer(streams.positions, address.vertexBase! * 12, buffer, 0, page.vertexCount * 12);
    encoder.copyBufferToBuffer(
      streams.normals,
      address.vertexBase! * 12,
      buffer,
      page.vertexCount * 12,
      page.vertexCount * 12
    );
    encoder.copyBufferToBuffer(
      streams.indices,
      address.indexBase! * 4,
      buffer,
      page.vertexCount * 24,
      page.triangleCount * 12
    );
    backend.submitTextureWork(encoder);
    await buffer.mapAsync(GPUMapMode.READ);
    // A reopened root may move; compare its logical bytes rather than treating a new physical offset as corruption.
    const words = new Uint32Array(buffer.getMappedRange().slice(0));
    for (let i = page.vertexCount * 6; i < words.length; i++) {
      words[i] = words[i]! - address.vertexBase!;
    }
    const hash = await crypto.subtle.digest('SHA-256', words);
    buffer.unmap();
    return Array.from(new Uint8Array(hash), (v) => v.toString(16).padStart(2, '0')).join('');
  } finally {
    backend.releaseBufferResource(buffer);
  }
}
/** Bounded await using only the existing Scene's real frames. */
async function _until(predicate: () => boolean, phase: string): Promise<void> {
  for (let i = 0; i < 600; i++) {
    if (predicate()) {
      await _frames(8);
      return;
    }
    await _frames(1);
  }
  throw new Error('Phase did not converge: ' + phase + ' ' + JSON.stringify(_snapshot()));
}
/** Stable 32-new-frame window; only retained counters are updated by factory observers. */
async function _stable() {
  await _frames(8);
  const before = _snapshot();
  await _frames(32);
  return { before, after: _snapshot() };
}
/** Production factories remain intact; observations neither pool one-shot commands nor wait for GPU idle. */
function _observe(): void {
  const device = backend.device;
  const create = device.createBuffer;
  device.createBuffer = function (descriptor) {
    bufferCreates++;
    return create.call(this, descriptor);
  };
  const encode = device.createCommandEncoder;
  device.createCommandEncoder = function (descriptor) {
    const encoder = encode.call(this, descriptor);
    const begin = encoder.beginComputePass;
    encoder.beginComputePass = function (descriptor) {
      computes++;
      return begin.call(this, descriptor);
    };
    return encoder;
  };
  const bundle = device.createRenderBundleEncoder;
  device.createRenderBundleEncoder = function (descriptor) {
    bundles++;
    return bundle.call(this, descriptor);
  };
  const submit = device.queue.submit;
  device.queue.submit = function (commands) {
    submit.call(this, commands);
    submits++;
  };
  const completion = device.queue.onSubmittedWorkDone;
  device.queue.onSubmittedWorkDone = function () {
    completions++;
    return completion.call(this);
  };
  const request = client.requestNativeStream;
  client.requestNativeStream = function (value) {
    requests++;
    return request.call(this, value);
  };
  const end = backend.endNativeFrame;
  backend.endNativeFrame = function () {
    end.call(this);
    for (let i = waits.length - 1; i >= 0; i--) {
      if (this.frameSubmissionSerial >= waits[i]!.serial) {
        waits[i]!.resolve();
        waits.splice(i, 1);
      }
    }
  };
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
}
/** Start one sole GPU/Scene owner and its direct Resource channel. */
async function _start(canvas: OffscreenCanvas, origin: string, inputs: Case[], oracle: boolean) {
  const started = performance.now();
  child = new Worker(origin + '/resourceWorker.js', { type: 'module' });
  resourceClosed = new Promise((resolve, reject) => {
    child.onmessage = (event) => {
      if (event.data.type === 'closed') {
        resolve(event.data);
      } else if (event.data.type === 'inspection') {
        inspection!(event.data.metadata);
        inspection = undefined;
      } else {
        reject(new Error(event.data.message));
      }
    };
    child.onerror = (event) => reject(new Error(event.message));
  });
  const channel = new MessageChannel();
  const connecting = ResourceClient.connect(channel.port1, { publication: { maxPending: 8 } });
  child.postMessage(
    { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, maximumInFlight: 2, port: channel.port2 },
    [channel.port2]
  );
  client = await connecting;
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
  if (backend.adapterInfo.vendor !== 'nvidia' || backend.adapterInfo.architecture !== 'lovelace') {
    throw new Error('Requires actual nvidia/lovelace before geometry installation.');
  }
  backend.initializeBufferManager({ budgetBytes: 4 * 1024 * 1024, maximumBackings: 9 });
  _observe();
  for (let index = 0; index < inputs.length; index++) {
    components.push({ input: inputs[index]!, matrix: _matrix(inputs[index]!, index) });
  }
  if (!oracle) {
    const vertices = Math.max(...inputs.map((input) => input.bankVertices));
    const indices = Math.max(...inputs.map((input) => input.bankIndices));
    pool = NativeGeometryPool.create(backend, vertices, indices, 12, 3);
  }
  for (const row of components) {
    if (!oracle) {
      await _open(row, 0.1, true);
      continue;
    }
    const positions = new Float32Array(
      (await client.fetch({
        url: origin + '/case/' + row.input.id + '/oracle/positions',
        responseType: 'arraybuffer',
      }).promise) as ArrayBuffer
    );
    const indexBytes = (await client.fetch({
      url: origin + '/case/' + row.input.id + '/oracle/indices',
      responseType: 'arraybuffer',
    }).promise) as ArrayBuffer;
    const scale = 2 ** row.input.positionPrecision;
    for (let i = 0; i < positions.length; i++) {
      positions[i] = Math.fround(
        Math.fround(Math.floor(positions[i]! * scale + 0.5) / scale) * Math.fround(0.01)
      );
    }
    const pb = backend.createBufferResource({
      size: positions.byteLength,
      usage: GPUBufferUsage.VERTEX,
      mappedAtCreation: true,
    });
    extras.push(pb);
    new Float32Array(pb.getMappedRange()).set(positions);
    pb.unmap();
    const ib = backend.createBufferResource({
      size: indexBytes.byteLength,
      usage: GPUBufferUsage.INDEX,
      mappedAtCreation: true,
    });
    extras.push(ib);
    new Uint8Array(ib.getMappedRange()).set(new Uint8Array(indexBytes));
    ib.unmap();
    row.oracle = await NativeRootPrimitive.create(
      backend,
      { positions: pb, indices: ib, indexCount: indexBytes.byteLength / 4 },
      row.matrix,
      [...row.input.color, 1],
      row.input.doubleSided
    );
  }
  tasks = new FrameTasksRuntime(scene, { sendMainFrameSignal() {} });
  pipeline = new FramePipeline(backend, scene, tasks, client, {
    prepareFrame(camera, view) {
      let count = 0;
      for (const row of components) {
        const draws = row.set?.prepareFrame(camera, view) ?? row.oracle?.prepareFrame(camera, view);
        if (draws !== undefined) {
          for (const draw of draws) {
            packets[count++] = draw;
          }
        }
      }
      packets.length = count;
      return packets;
    },
  });
  scheduler = new FrameScheduler(
    pipeline,
    {
      reportFrameError(error) {
        errors.push(String(error));
        for (const wait of waits) {
          wait.reject(error);
        }
        waits.length = 0;
      },
    },
    scope,
    240
  );
  scheduler.start();
  if (!oracle) {
    await _until(() => components.every((row) => row.bank!.pageInstalled(1)), 'initial full');
  }
  const full = await _stable();
  const controls = [];
  if (!oracle) {
    for (const row of components) {
      controls.push({
        id: row.input.id,
        pooled: await _decode(row),
        fixed: await _decode(row, true),
        rootDigest: await _rootDigest(row),
      });
      row.fixed!.destroy();
      row.fixed = undefined;
    }
  }
  return {
    adapter: {
      vendor: backend.adapterInfo.vendor,
      architecture: backend.adapterInfo.architecture,
      device: backend.adapterInfo.device,
      description: backend.adapterInfo.description,
    },
    width: backend.width,
    height: backend.height,
    loadedMs: performance.now() - started,
    full,
    controls,
    resource: await _resourceState(),
    errors,
  };
}
/** Pressure two independent real working sets, then delete/reopen and release capacity through original ownership. */
async function _capacity() {
  const phases: unknown[] = [];
  for (const row of components) {
    row.set!.lod.configure({ maximumPixelsPerEdge: 64 });
  }
  await _frames(8);
  const freed = components.map((row) => row.set!.evictUnusedPages());
  if (freed.some((count) => count !== 1)) {
    throw new Error('Coarse cut did not release both detail pages.');
  }
  pressure = pool!.reserve(pressureOwner, 0, pool!.state.vertexCapacity, pool!.state.indexCapacity);
  if (pressure === -1) {
    throw new Error('Expected one empty pressure BANK.');
  }
  for (const row of components) {
    row.set!.lod.configure({ maximumPixelsPerEdge: 0.1 });
  }
  await _until(
    () =>
      components.filter((row) => row.bank!.pageInstalled(1)).length === 1 &&
      components.some((row) => row.set!.inspect().waitingForCapacity === 1),
    'one admitted/one waiting'
  );
  const winner = components.findIndex((row) => row.bank!.pageInstalled(1));
  const loser = 1 - winner;
  const waiting = await _stable();
  const roots = await Promise.all(components.map(_rootDigest));
  phases.push({ phase: 'pressure', winner, loser, freed, waiting, roots });
  const removed = components[winner]!;
  const survivor = components[loser]!;
  const oldBank = removed.bank!;
  const oldSet = removed.set!;
  removed.set = undefined;
  await oldSet.destroy();
  removed.bank = undefined;
  await _until(() => survivor.bank!.pageInstalled(1), 'survivor after removal');
  phases.push({
    phase: 'removed',
    snapshot: _snapshot(),
    removedResidentBytes: oldBank.inspectResidency().residentBytes,
    survivorRoot: await _rootDigest(survivor),
    resource: await _resourceState(),
    stable: await _stable(),
  });
  await _open(removed, 64);
  await _frames(8);
  phases.push({
    phase: 'reopened-coarse',
    snapshot: _snapshot(),
    root: await _rootDigest(removed),
    resource: await _resourceState(),
  });
  removed.set!.lod.configure({ maximumPixelsPerEdge: 0.1 });
  await _until(() => removed.set!.inspect().waitingForCapacity === 1, 'reopened capacity wait');
  phases.push({ phase: 'reopened-waiting', stable: await _stable() });
  survivor.set!.lod.configure({ maximumPixelsPerEdge: 64 });
  await _frames(8);
  const survivorFreed = survivor.set!.evictUnusedPages();
  await _until(() => removed.bank!.pageInstalled(1), 'demand rotation');
  phases.push({
    phase: 'rotated',
    survivorFreed,
    snapshot: _snapshot(),
    roots: await Promise.all(components.map(_rootDigest)),
    stable: await _stable(),
  });
  pool!.unpin(pressure);
  pool!.release(pressure);
  pressure = -1;
  for (const row of components) {
    row.set!.lod.configure({ maximumPixelsPerEdge: 0.1 });
  }
  await _until(() => components.every((row) => row.bank!.pageInstalled(1)), 'full recovered');
  phases.push({
    phase: 'recovered',
    snapshot: _snapshot(),
    roots: await Promise.all(components.map(_rootDigest)),
    stable: await _stable(),
  });
  return { phases, events, errors };
}
/** Deterministic teardown returns all Resource, Manager and Backend ledgers. */
async function _destroy() {
  scheduler.destroy();
  for (const row of components) {
    const set = row.set;
    row.set = undefined;
    await set?.destroy();
    row.fixed?.destroy();
    row.oracle?.destroy();
  }
  packets.length = 0;
  pipeline.destroy();
  tasks.destroy();
  scene.destroy();
  for (const buffer of extras) {
    backend.releaseBufferResource(buffer);
  }
  if (pressure !== -1) {
    pool!.unpin(pressure);
    pool!.release(pressure);
    pressure = -1;
  }
  pool?.destroy();
  client.destroy();
  const resource = await resourceClosed;
  backend.destroy();
  return {
    snapshot: _snapshot(),
    buffers: backend.bufferCount,
    textures: backend.textureCount,
    registry: backend.resources.resourceCount,
    pending: client.diagnostics.pending,
    resource,
    errors,
  };
}

scope.onmessage = (event) => {
  const message = event.data;
  void (async () => {
    let result: unknown;
    if (message.type === 'start') {
      result = await _start(message.canvas, message.origin, message.inputs, message.oracle);
    } else if (message.type === 'capacity') {
      result = await _capacity();
    } else if (message.type === 'move') {
      _pose(message.side);
      await _frames(8);
      result = _snapshot();
    } else if (message.type === 'destroy') {
      result = await _destroy();
    } else {
      throw new Error('Unknown shared working-set test phase.');
    }
    scope.postMessage({ type: 'result', id: message.id, result });
    if (message.type === 'destroy') {
      scope.close();
    }
  })().catch((error) =>
    scope.postMessage({
      type: 'failure',
      id: message.id,
      message: error instanceof Error ? error.stack : String(error),
    })
  );
};
