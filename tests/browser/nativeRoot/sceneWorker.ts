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
import type { NativeRootRequest } from '../../../src/shared/nanite/NativeRoot.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';

const scope = self as DedicatedWorkerGlobalScope;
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
const errors: string[] = [];
const oracleBuffers: GPUBuffer[] = [];
const waiters: { frame: number; resolve: () => void; reject: (error: unknown) => void }[] = [];
const noDraws: readonly IndexedDraw[] = [];
const placement = FixedFrameTransforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(116.459, 39.912, 150));
const eye = new Cartesian3();
const direction = new Cartesian3();
const up = Matrix4.multiplyByPointAsVector(placement, new Cartesian3(0, 0, 1), new Cartesian3());

/** Wait for actual accepted Scene submissions; no main-thread frame loop or product GPU wait. */
function _frames(count: number): Promise<void> {
  return new Promise((resolve, reject) =>
    waiters.push({ frame: backend.frameSubmissionSerial + count, resolve, reject })
  );
}
/** Set a real ECEF camera; UE local axes are reflected from left handed X/Y to ENU. */
function _pose(side: boolean): void {
  Matrix4.multiplyByPoint(placement, new Cartesian3(side ? 24 : 0, -42, side ? 12 : 5), eye);
  Cartesian3.normalize(
    Cartesian3.subtract(Matrix4.getTranslation(placement, new Cartesian3()), eye, direction),
    direction
  );
  scene.camera.setView({ destination: eye, orientation: { direction, up } });
}
/** Inspect scalars only at explicit boundaries, outside measured frame windows. */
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
/** Start genuine transferred-canvas Scene/Resource execution with the accepted fixed descriptor. */
async function _start(
  canvas: OffscreenCanvas,
  url: string,
  request: NativeRootRequest,
  unsupported: NativeRootRequest,
  oracle: boolean
) {
  const child = new Worker(url + '/resourceWorker.js', { type: 'module' });
  const channel = new MessageChannel();
  resourceClosed = new Promise((resolve, reject) => {
    child.onmessage = (event) => {
      if (event.data.type === 'closed') {
        resolve();
      } else {
        reject(new Error(event.data.message));
      }
    };
    child.onerror = (event) => reject(new Error(event.message));
  });
  const connecting = ResourceClient.connect(channel.port1, { publication: { maxPending: 8 } });
  child.postMessage(
    { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, maximumInFlight: 2, port: channel.port2 },
    [channel.port2]
  );
  client = await connecting;
  scene = new Scene(
    [0.025, 0.035, 0.05, 1],
    { shouldAnimate: false },
    { projection: { kind: 'perspective', fov: Math.PI / 3, near: 0.1, far: 500 } },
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
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const create = device.createBuffer;
  const encoder = device.createCommandEncoder;
  const submit = device.queue.submit;
  const completion = device.queue.onSubmittedWorkDone;
  const end = backend.endNativeFrame;
  /** Count allocations only; native construction/mappings execute unchanged. */ device.createBuffer =
    function (this: GPUDevice, descriptor) {
      bufferCreates++;
      return create.call(this, descriptor);
    };
  /** Count real passes without changing commands or ownership. */ device.createCommandEncoder = function (
    this: GPUDevice,
    descriptor
  ) {
    const e = encoder.call(this, descriptor);
    const compute = e.beginComputePass;
    const render = e.beginRenderPass;
    /** Native compute observation. */ e.beginComputePass = function (this: GPUCommandEncoder, d) {
      computes++;
      return compute.call(this, d);
    };
    /** Native surface observation. */ e.beginRenderPass = function (this: GPUCommandEncoder, d) {
      renders++;
      return render.call(this, d);
    };
    return e;
  };
  /** Preserve native submissions. */ device.queue.submit = function (this: GPUQueue, commands) {
    submit.call(this, commands);
    submits++;
  };
  /** Detect accidental completion waits after initialization. */ device.queue.onSubmittedWorkDone =
    function (this: GPUQueue) {
      completions++;
      return completion.call(this);
    };
  /** Resolve frame waits only after real native queue acceptance. */ backend.endNativeFrame = function (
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
  tasks = new FrameTasksRuntime(scene, { /** No per-frame main RPC. */ sendMainFrameSignal() {} });
  const modelOwner = {
    /** Borrow existing real draw packets after publication. */ prepareFrame() {
      return primitive?.prepareFrame(scene.camera) ?? noDraws;
    },
  };
  pipeline = new FramePipeline(backend, scene, tasks, client, modelOwner);
  scheduler = new FrameScheduler(
    pipeline,
    {
      /** Propagate the actual stopped-frame failure. */ reportFrameError(error) {
        for (const waiter of waiters) {
          waiter.reject(error);
        }
        waiters.length = 0;
        errors.push(String(error));
      },
    },
    scope,
    240
  );
  scheduler.start();
  const component = Matrix4.fromTranslation(new Cartesian3(-0.5174998045, -15.9825000763, 147.8249969482));
  const axis = Matrix4.fromScale(new Cartesian3(1, -1, 1));
  // Preserve original component pose, then place that component's origin at the chosen geodetic anchor for this isolated view.
  Matrix4.multiply(placement, axis, axis);
  Matrix4.multiply(axis, component, component);
  const origin = Matrix4.getTranslation(component, new Cartesian3());
  const centered = Matrix4.clone(component);
  Matrix4.setTranslation(centered, Matrix4.getTranslation(placement, new Cartesian3()), centered);
  let gpu: Pick<NativeRootGeometry, 'positions' | 'indices' | 'indexCount'>;
  let decoded: unknown;
  if (oracle) {
    const positions = (await client.fetch({ url: url + '/oracle/positions', responseType: 'arraybuffer' })
      .promise) as ArrayBuffer;
    const indices = (await client.fetch({ url: url + '/oracle/indices', responseType: 'arraybuffer' })
      .promise) as ArrayBuffer;
    // Independent fallback is rendered only in the explicitly labelled oracle run, never in the native candidate.
    const floats = new Float32Array(positions);
    for (let i = 0; i < floats.length; i++) {
      floats[i] = floats[i]! * 0.01;
    }
    const pb = backend.createBufferResource({
      size: positions.byteLength,
      usage: GPUBufferUsage.VERTEX,
      mappedAtCreation: true,
    });
    new Float32Array(pb.getMappedRange()).set(floats);
    pb.unmap();
    oracleBuffers.push(pb);
    const ib = backend.createBufferResource({
      size: indices.byteLength,
      usage: GPUBufferUsage.INDEX,
      mappedAtCreation: true,
    });
    new Uint8Array(ib.getMappedRange()).set(new Uint8Array(indices));
    ib.unmap();
    oracleBuffers.push(ib);
    gpu = { positions: pb, indices: ib, indexCount: indices.byteLength / 4 };
  } else {
    // Negative cases exercise the actual direct protocol, Resource loader and HTTP response; every failure remains observable.
    const rejected: string[] = [];
    for (const options of [
      { ...request, sha256: '0'.repeat(64) },
      { ...request, url: url + '/truncated' },
      unsupported,
    ]) {
      try {
        await client.loadNativeRoot(options).promise;
        rejected.push('ACCEPTED');
      } catch (error) {
        rejected.push(String(error));
      }
    }
    const cancel = client.loadNativeRoot({ ...request, url: url + '/slow' });
    cancel.cancel();
    let cancelled = '';
    try {
      await cancel.promise;
    } catch (error) {
      cancelled = error instanceof Error ? error.name : String(error);
    }
    const data = await client.loadNativeRoot(request).promise;
    geometry = await NativeRootGeometry.create(backend, data);
    gpu = geometry;
    const total = data.vertexCount * 24 + data.triangleCount * 12;
    const readback = backend.createBufferResource({
      size: total,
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
        rejected,
        cancelled,
      };
      readback.unmap();
    } finally {
      backend.releaseBufferResource(readback);
    }
  }
  primitive = await NativeRootPrimitive.create(
    backend,
    gpu,
    centered,
    [0.501960814, 0.501960814, 0.501960814, 1],
    true
  );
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
    componentOrigin: Array.from({ length: 3 }, (_, i) => [origin.x, origin.y, origin.z][i]),
    errors,
  };
}
/** Handle explicit finite test phases; render cadence remains entirely in production FrameScheduler. */
scope.onmessage = (event) => {
  const m = event.data;
  void (async () => {
    let result: unknown;
    if (m.type === 'start') {
      result = await _start(m.canvas, m.url, m.request, m.unsupported, m.oracle);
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
      for (const buffer of oracleBuffers) {
        backend.releaseBufferResource(buffer);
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
      throw new Error('Unknown native-root test command.');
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
