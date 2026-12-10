import { Cartesian3, Matrix4, FixedFrameTransforms } from '@cesium/core';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import { NativeGeometryBank } from '../../../src/render/features/virtualGeometry/NativeGeometryBank.js';
import type { NativeBankCut } from '../../../src/render/features/virtualGeometry/NativeGeometryBank.js';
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
let primitive: NativeRootPrimitive | undefined;
let resourceClosed: Promise<unknown>;
let testInput: Case;
let key: string | undefined;
const dispatches: number[] = [];
const cuts = new Map<'root' | 'full', NativeBankCut>();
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
  };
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
    { projection: { kind: 'perspective', fov: Math.PI / 3, near: 0.1, far: 5000 } },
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
  device.addEventListener('uncapturederror', (e) => errors.push(e.error.message));
  const create = device.createBuffer;
  const encoder = device.createCommandEncoder;
  const submit = device.queue.submit;
  const completion = device.queue.onSubmittedWorkDone;
  const end = backend.endNativeFrame;
  /** Observe native factories without replacing production allocation. */ device.createBuffer = function (
    this: GPUDevice,
    d
  ) {
    bufferCreates++;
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
      pass.dispatchWorkgroups = function (this: GPUComputePassEncoder, x, y, z) {
        dispatches.push(x);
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
  tasks = new FrameTasksRuntime(scene, { /** No per-frame main notification. */ sendMainFrameSignal() {} });
  pipeline = new FramePipeline(backend, scene, tasks, client, {
    /** Borrow prepared native packets. */ prepareFrame() {
      return primitive?.prepareFrame(scene.camera) ?? noDraws;
    },
  });
  scheduler = new FrameScheduler(
    pipeline,
    {
      /** Propagate actual stopped-frame errors. */ reportFrameError(error) {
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
  let gpu: Pick<NativeBankCut, 'positions' | 'indices' | 'indexCount'>;
  let decoded: unknown;
  let metadata: unknown;
  if (oracle) {
    const positionBytes = (await client.fetch({ url: url + '/oracle/positions', responseType: 'arraybuffer' })
      .promise) as ArrayBuffer;
    const indexBytes = (await client.fetch({ url: url + '/oracle/indices', responseType: 'arraybuffer' })
      .promise) as ArrayBuffer;
    const positions = new Float32Array(positionBytes);
    const scale = 2 ** input.positionPrecision;
    // Match native quantization AND the shader's f32 centimetre-to-metre multiplication. A double .01 then f32 cast
    // differed by one ULP and flipped two boundary pixels. Numerical error gates still use the unquantized source.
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
    gpu = { positions: pb, indices: ib, indexCount: indexBytes.byteLength / 4 };
  } else {
    const opened = await client.requestNativeStream(input.open).promise;
    if (opened.kind !== 'opened') {
      throw new Error('Expected directory.');
    }
    key = opened.key;
    bank = await NativeGeometryBank.create(backend, key, opened.directory, 1048576);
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
    const cut = bank.createCut('root');
    cuts.set('root', cut);
    gpu = cut;
    decoded = await _readCut(cut);
    metadata = {
      vertexCount: opened.directory.vertexCount,
      rootTriangles: cut.indexCount / 3,
      directoryResource: opened.directory.resource,
      fullUnavailable: _fullUnavailable(),
    };
  }
  const matrix = Matrix4.multiply(placement, Matrix4.fromScale(new Cartesian3(1, -1, 1)), new Matrix4());
  Matrix4.multiplyByTranslation(
    matrix,
    new Cartesian3(-input.center[0]! * 0.01, -input.center[1]! * 0.01, -input.center[2]! * 0.01),
    matrix
  );
  primitive = await NativeRootPrimitive.create(backend, gpu, matrix, [...input.color, 1], input.doubleSided);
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
    decoded,
    metadata,
    rootProbe: bank ? await _rootWords() : undefined,
    errors,
  };
}
/** Read only explicit phase boundaries, outside timing windows; no per-frame readback or queue-idle wait. */
async function _readCut(cut: NativeBankCut) {
  const count = bank!.directory.vertexCount;
  const bytes = count * 24 + cut.indexCount * 4;
  const readback = backend.createBufferResource({
    size: bytes,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    const encoder = backend.createTextureWorkEncoder();
    encoder.copyBufferToBuffer(cut.positions, 0, readback, 0, count * 12);
    encoder.copyBufferToBuffer(cut.normals, 0, readback, count * 12, count * 12);
    encoder.copyBufferToBuffer(cut.indices, 0, readback, count * 24, cut.indexCount * 4);
    backend.submitTextureWork(encoder);
    await readback.mapAsync(GPUMapMode.READ);
    const mapped = readback.getMappedRange();
    const result = {
      positions: Array.from(new Float32Array(mapped, 0, count * 3)),
      normals: Array.from(new Float32Array(mapped, count * 12, count * 3)),
      indices: Array.from(new Uint32Array(mapped, count * 24, cut.indexCount)),
    };
    readback.unmap();
    return result;
  } finally {
    backend.releaseBufferResource(readback);
  }
}
/** Read the actual root output bit patterns before/after detail installation, including every root cluster index. */
async function _rootWords() {
  const page = bank!.directory.pages[0]!;
  const bytes = page.vertexCount * 24 + page.triangleCount * 12;
  const readback = backend.createBufferResource({
    size: bytes,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    const encoder = backend.createTextureWorkEncoder();
    encoder.copyBufferToBuffer(bank!.positions, 0, readback, 0, page.vertexCount * 12);
    encoder.copyBufferToBuffer(bank!.normals, 0, readback, page.vertexCount * 12, page.vertexCount * 12);
    encoder.copyBufferToBuffer(bank!.indices, 0, readback, page.vertexCount * 24, page.triangleCount * 12);
    backend.submitTextureWork(encoder);
    await readback.mapAsync(GPUMapMode.READ);
    const result = Array.from(new Uint32Array(readback.getMappedRange()));
    readback.unmap();
    return result;
  } finally {
    backend.releaseBufferResource(readback);
  }
}
/** The fixed full cut cannot publish incomplete group coverage. */
function _fullUnavailable() {
  try {
    bank!.createCut('full');
    return false;
  } catch (error) {
    if (!String(error).includes('coverage is incomplete')) {
      throw error;
    }
    return true;
  }
}
/** Borrow a cached fixed cut through the original primitive/forward opaque consumer. */
async function _select(cut: 'root' | 'full') {
  let geometry = cuts.get(cut);
  if (geometry === undefined) {
    geometry = bank!.createCut(cut);
    cuts.set(cut, geometry);
  }
  const input = testInput;
  const matrix = Matrix4.multiply(placement, Matrix4.fromScale(new Cartesian3(1, -1, 1)), new Matrix4());
  Matrix4.multiplyByTranslation(
    matrix,
    new Cartesian3(-input.center[0]! * 0.01, -input.center[1]! * 0.01, -input.center[2]! * 0.01),
    matrix
  );
  const prepared = await NativeRootPrimitive.create(
    backend,
    geometry,
    matrix,
    [...input.color, 1],
    input.doubleSided
  );
  const old = primitive;
  primitive = prepared;
  old?.destroy();
}
/** Add only page1, deliberately fail its first submit, then retry the SAME Scene-owned data without another HTTP request. */
async function _expand() {
  const rootBefore = await _rootWords();
  const page = await client.requestNativeStream({
    action: 'page',
    key,
    pageIndex: 1,
    url: testInput.open.geometry.details[0]!.url,
  }).promise;
  if (page.kind !== 'page') {
    throw new Error('Expected detail page.');
  }
  const submit = backend.submitTextureWork;
  const beforeInstall = _snapshot();
  let injectedFailure = '';
  backend.submitTextureWork = () => {
    throw new Error('injected native installation submit failure');
  };
  try {
    await bank!.install(page);
  } catch (error) {
    injectedFailure = String(error);
  } finally {
    backend.submitTextureWork = submit;
  }
  if (!injectedFailure) {
    throw new Error('Expected failed installation.');
  }
  const fullUnavailableAfterFailure = _fullUnavailable();
  await _frames(8);
  const rootAfterFailure = await _rootWords();
  await bank!.install(page);
  const afterInstall = _snapshot();
  const rootAfter = await _rootWords();
  const duplicateBefore = _snapshot();
  const duplicate = await bank!.install(page);
  const duplicateAfter = _snapshot();
  await _select('full');
  await _frames(4);
  const before = _snapshot();
  await _frames(32);
  const after = _snapshot();
  return {
    injectedFailure,
    fullUnavailableAfterFailure,
    beforeInstall,
    afterInstall,
    rootBefore,
    rootAfterFailure,
    rootAfter,
    duplicate,
    duplicateBefore,
    duplicateAfter,
    before,
    after,
    decoded: await _readCut(cuts.get('full')!),
    errors,
  };
}
/** Finite test commands borrow the existing scheduler; ordinary frames never post diagnostics. */
scope.onmessage = (e) => {
  const m = e.data;
  void (async () => {
    let result: unknown;
    if (m.type === 'start') {
      result = await _start(m.canvas, m.url, m.input, m.oracle);
    } else if (m.type === 'expand') {
      result = await _expand();
    } else if (m.type === 'root') {
      await _select('root');
      _pose(false);
      await _frames(8);
      result = { snapshot: _snapshot(), rootProbe: await _rootWords() };
    } else if (m.type === 'move') {
      _pose(m.side);
      await _frames(8);
      result = _snapshot();
    } else if (m.type === 'destroy') {
      if (key !== undefined) {
        await client.requestNativeStream({ action: 'close', key }).promise;
      }
      scheduler.destroy();
      pipeline.destroy();
      tasks.destroy();
      primitive?.destroy();
      bank?.destroy();
      for (const b of extra) {
        backend.releaseBufferResource(b);
      }
      scene.destroy();
      client.destroy();
      const resource = await resourceClosed;
      backend.destroy();
      result = {
        buffers: backend.bufferCount,
        textures: backend.textureCount,
        registry: backend.resources.resourceCount,
        requests: client.diagnostics.pending,
        resource,
        errors,
      };
    } else {
      throw new Error('Unknown incremental test phase.');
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
