import { Cartesian3, Matrix4, FixedFrameTransforms } from '@cesium/core';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import { NativeRootGeometry } from '../../../src/render/features/virtualGeometry/NativeRootGeometry.js';
import { NativeRootPrimitive } from '../../../src/render/features/virtualGeometry/NativeRootPrimitive.js';
import { Scene } from '../../../src/render/scene/Scene.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import type { NativeGeometryRequest, NativeGeometryData } from '../../../src/shared/nanite/NativeGeometry.js';
import type { NativeRootRequest } from '../../../src/shared/nanite/NativeRoot.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';
interface Case {
  legacy: boolean;
  request: NativeGeometryRequest;
  rootRequest: NativeRootRequest;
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
let geometry: NativeRootGeometry | undefined;
let primitive: NativeRootPrimitive | undefined;
let resourceClosed: Promise<void>;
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
  };
}
/** Build a real two-Worker Scene with production frame ownership and either candidate or explicitly labelled oracle geometry. */
async function _start(canvas: OffscreenCanvas, url: string, input: Case, oracle: boolean) {
  const child = new Worker(url + '/resourceWorker.js', { type: 'module' });
  const channel = new MessageChannel();
  resourceClosed = new Promise((resolve, reject) => {
    child.onmessage = (e) => {
      if (e.data.type === 'closed') {
        resolve();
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
  /** Observe real native compute/render passes. */ device.createCommandEncoder = function (
    this: GPUDevice,
    d
  ) {
    const e = encoder.call(this, d);
    const compute = e.beginComputePass;
    const render = e.beginRenderPass;
    /** Count actual compute. */ e.beginComputePass = function (this: GPUCommandEncoder, d) {
      computes++;
      return compute.call(this, d);
    };
    /** Count actual render. */ e.beginRenderPass = function (this: GPUCommandEncoder, d) {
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
  let gpu: Pick<NativeRootGeometry, 'positions' | 'indices' | 'indexCount'>;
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
      positions[i] = input.legacy
        ? positions[i]! * 0.01
        : Math.fround(Math.fround(Math.floor(positions[i]! * scale + 0.5) / scale) * metresPerCentimetre);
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
    const data = input.legacy
      ? await client.loadNativeRoot(input.rootRequest).promise
      : await client.loadNativeGeometry(input.request).promise;
    geometry = input.legacy
      ? await NativeRootGeometry.create(backend, data)
      : await NativeRootGeometry.createPages(
          backend,
          data as Awaited<ReturnType<ResourceClient['loadNativeGeometry']>['promise']>
        );
    gpu = geometry;
    const bytes = data.vertexCount * 24 + data.triangleCount * 12;
    const readback = backend.createBufferResource({
      size: bytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    try {
      const copy = backend.createTextureWorkEncoder();
      copy.copyBufferToBuffer(geometry.positions, 0, readback, 0, data.vertexCount * 12);
      copy.copyBufferToBuffer(geometry.normals, 0, readback, data.vertexCount * 12, data.vertexCount * 12);
      copy.copyBufferToBuffer(geometry.indices, 0, readback, data.vertexCount * 24, data.triangleCount * 12);
      backend.submitTextureWork(copy);
      await readback.mapAsync(GPUMapMode.READ);
      const mapped = readback.getMappedRange();
      decoded = {
        positions: Array.from(new Float32Array(mapped, 0, data.vertexCount * 3)),
        normals: Array.from(new Float32Array(mapped, data.vertexCount * 12, data.vertexCount * 3)),
        indices: Array.from(new Uint32Array(mapped, data.vertexCount * 24, data.triangleCount * 3)),
      };
      readback.unmap();
    } finally {
      backend.releaseBufferResource(readback);
    }
    // Codex, 2026-11-13: expose fixed-cut ownership once at setup so the host can verify actual GPU indices.
    // This diagnostic array never enters prepareFrame or the ordinary Worker entry.
    const selectedClusters: {
      page: number;
      cluster: number;
      vertexBase: number;
      vertexCount: number;
      indexBase: number;
      triangleCount: number;
    }[] = [];
    if (!input.legacy) {
      const native = data as NativeGeometryData;
      for (let c = 0; c < native.clusterCount; c++) {
        const p = c * 64;
        if (native.parameters[p + 24] !== 0xffffffff) {
          selectedClusters.push({
            page: native.parameters[p + 30]!,
            cluster: native.parameters[p + 31]!,
            vertexBase: native.parameters[p + 23]!,
            vertexCount: native.parameters[p]!,
            indexBase: native.parameters[p + 24]!,
            triangleCount: native.parameters[p + 1]!,
          });
        }
      }
    }
    metadata = input.legacy
      ? {
          clusterCount: 1,
          vertexCount: data.vertexCount,
          triangleCount: data.triangleCount,
          referenceCount: 0,
          pageCount: 1,
        }
      : {
          clusterCount: 'clusterCount' in data ? data.clusterCount : 0,
          vertexCount: data.vertexCount,
          triangleCount: data.triangleCount,
          referenceCount: 'referenceCount' in data ? data.referenceCount : 0,
          pageCount: 'pageCount' in data ? data.pageCount : 0,
          selectedClusters,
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
    errors,
  };
}
/** Explicit finite phases; product FrameScheduler continues to supply all new frames. */
scope.onmessage = (e) => {
  const m = e.data;
  void (async () => {
    let result: unknown;
    if (m.type === 'start') {
      result = await _start(m.canvas, m.url, m.input, m.oracle);
    } else if (m.type === 'move') {
      _pose(m.side);
      await _frames(8);
      result = _snapshot();
    } else if (m.type === 'destroy') {
      scheduler.destroy();
      pipeline.destroy();
      tasks.destroy();
      primitive?.destroy();
      geometry?.destroy();
      for (const b of extra) {
        backend.releaseBufferResource(b);
      }
      scene.destroy();
      client.destroy();
      await resourceClosed;
      backend.destroy();
      result = {
        buffers: backend.bufferCount,
        textures: backend.textureCount,
        registry: backend.resources.resourceCount,
        requests: client.diagnostics.pending,
        resourceClosed: true,
        errors,
      };
    } else {
      throw new Error('Unknown native page test phase.');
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
