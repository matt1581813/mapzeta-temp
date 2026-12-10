import { Cartesian3, Matrix4, FixedFrameTransforms } from '@cesium/core';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import { NativeGeometryBank } from '../../../src/render/features/virtualGeometry/NativeGeometryBank.js';
import { NativeGeometryPool } from '../../../src/render/features/virtualGeometry/NativeGeometryPool.js';
import { NativeRootPrimitive } from '../../../src/render/features/virtualGeometry/NativeRootPrimitive.js';
import { NativeLodState } from '../../../src/render/features/virtualGeometry/NativeLodState.js';
import { NativeGpuLodSelector } from '../../../src/render/features/virtualGeometry/NativeGpuLodSelector.js';
import { Scene } from '../../../src/render/scene/Scene.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';
import type { NativeStreamRequest } from '../../../src/shared/nanite/NativeStream.js';
import { applyNativeGpuLodPose } from './applyNativeGpuLodPose.js';
import type { NativeGpuLodPose as Pose } from './applyNativeGpuLodPose.js';

interface Input {
  open: Extract<NativeStreamRequest, { action: 'open' }>;
  center: number[];
  color: number[];
  doubleSided: boolean;
}
const scope = self as DedicatedWorkerGlobalScope;
const errors: string[] = [];
const waiters: { serial: number; resolve(): void; reject(error: unknown): void }[] = [];
const counts = { buffers: 0, encoders: 0, computes: 0, renders: 0, submits: 0, completions: 0, bundles: 0 };
const placement = FixedFrameTransforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(116.459, 39.912, 150));
const up = Matrix4.multiplyByPointAsVector(placement, Cartesian3.UNIT_Z, new Cartesian3());
let backend: WebGPUBackend;
let client: ResourceClient;
let scene: Scene;
let pipeline: FramePipeline;
let scheduler: FrameScheduler;
let tasks: FrameTasksRuntime;
let pool: NativeGeometryPool;
let bank: NativeGeometryBank;
let primitive: NativeRootPrimitive;
let selector: NativeGpuLodSelector;
let oracle: NativeLodState;
let gpuDraws: readonly IndexedDraw[];
let pinned: Uint8Array;
let physical: Uint32Array;
let mode: 'gpu' | 'cpu' = 'gpu';
let childClosed: Promise<unknown>;
let rejectSubmit = false;
let expectedFault: ((error: string) => void) | undefined;

function _frames(count: number): Promise<void> {
  return new Promise((resolve, reject) =>
    waiters.push({ serial: backend.frameSubmissionSerial + count, resolve, reject })
  );
}
function _snapshot() {
  return {
    serial: backend.frameSubmissionSerial,
    ...counts,
    selection: selector.inspect(),
    cpuPasses: oracle.selectionPasses,
  };
}
function _pose(pose: Pose): void {
  applyNativeGpuLodPose(scene.camera, placement, up, pose);
  selector.setPageReady(1, pose.ready);
  oracle.setPageReady(1, pose.ready);
  selector.configure({ hysteresis: pose.hysteresis ?? 0.1 });
  oracle.configure({ hysteresis: pose.hysteresis ?? 0.1 });
}

async function _start(canvas: OffscreenCanvas, url: string, input: Input) {
  const child = new Worker(url + '/resourceWorker.js', { type: 'module' });
  const channel = new MessageChannel();
  childClosed = new Promise((resolve, reject) => {
    child.onmessage = (event) =>
      event.data.type === 'closed' ? resolve(event.data) : reject(new Error(event.data.message));
    child.onerror = (event) => reject(new Error(event.message));
  });
  const connecting = ResourceClient.connect(channel.port1, { publication: { maxPending: 8 } });
  child.postMessage(
    { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, maximumInFlight: 2, port: channel.port2 },
    [channel.port2]
  );
  client = await connecting;
  scene = new Scene([0.025, 0.035, 0.05, 1], { shouldAnimate: false }, {}, canvas.width, canvas.height);
  backend = await WebGPUBackend.create(
    canvas,
    { width: canvas.width, height: canvas.height, clearColor: [0.025, 0.035, 0.05, 1] },
    scene.backgroundColor
  );
  backend.initializeBufferManager({ budgetBytes: 4 * 1024 * 1024, maximumBackings: 16 });
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const device = backend.device;
  const create = device.createBuffer.bind(device);
  device.createBuffer = (descriptor) => {
    counts.buffers++;
    return create(descriptor);
  };
  const command = device.createCommandEncoder.bind(device);
  device.createCommandEncoder = (descriptor) => {
    counts.encoders++;
    const encoder = command(descriptor);
    const compute = encoder.beginComputePass.bind(encoder);
    encoder.beginComputePass = (value) => {
      counts.computes++;
      return compute(value);
    };
    const render = encoder.beginRenderPass.bind(encoder);
    encoder.beginRenderPass = (value) => {
      counts.renders++;
      return render(value);
    };
    return encoder;
  };
  const submit = device.queue.submit.bind(device.queue);
  device.queue.submit = (commands) => {
    if (rejectSubmit) {
      rejectSubmit = false;
      throw new Error('injected native selection submit rejection');
    }
    submit(commands);
    counts.submits++;
  };
  const completion = device.queue.onSubmittedWorkDone.bind(device.queue);
  device.queue.onSubmittedWorkDone = () => {
    counts.completions++;
    return completion();
  };
  const bundle = device.createRenderBundleEncoder.bind(device);
  device.createRenderBundleEncoder = (descriptor) => {
    counts.bundles++;
    return bundle(descriptor);
  };
  const opened = await client.requestNativeStream(input.open).promise;
  if (opened.kind !== 'opened') {
    throw new Error('Expected real native directory.');
  }
  pool = NativeGeometryPool.createManaged(backend, [opened.directory], { budgetBytes: 1024 * 1024 });
  if (pool.banks.length !== 1) {
    throw new Error('This first prototype requires a single retained component BANK.');
  }
  bank = await NativeGeometryBank.create(backend, opened.key, opened.directory, 1024 * 1024, pool);
  for (let pageIndex = 0; pageIndex < 2; pageIndex++) {
    const page = await client.requestNativeStream({
      action: 'page',
      key: opened.key,
      pageIndex,
      url: pageIndex === 0 ? input.open.geometry.root.url : input.open.geometry.details[pageIndex - 1]!.url,
    }).promise;
    if (page.kind !== 'page') {
      throw new Error('Expected real native page.');
    }
    await bank.install(page);
  }
  const matrix = Matrix4.multiply(placement, Matrix4.fromScale(new Cartesian3(1, -1, 1)), new Matrix4());
  Matrix4.multiplyByTranslation(
    matrix,
    new Cartesian3(-input.center[0]! * 0.01, -input.center[1]! * 0.01, -input.center[2]! * 0.01),
    matrix
  );
  oracle = new NativeLodState(opened.directory, matrix);
  const clusters = oracle.selected.length;
  const firstIndices = new Uint32Array(clusters);
  pinned = new Uint8Array(opened.directory.pages.length);
  physical = new Uint32Array(clusters * 2);
  const logical = new Uint32Array(2);
  const one = new Uint32Array(2);
  let c = 0;
  for (const page of opened.directory.pages) {
    for (const cluster of page.clusters) {
      logical[0] = cluster.indexBase;
      logical[1] = cluster.triangles * 3;
      if (bank.retainRanges(logical, 1, one, pinned) !== 1) {
        throw new Error('Expected one retained physical cluster range.');
      }
      firstIndices[c++] = one[0]!;
    }
  }
  for (let page = 0; page < pinned.length; page++) {
    bank.acknowledgeInstallation(page);
  }
  selector = await NativeGpuLodSelector.create(backend, opened.directory, matrix, firstIndices);
  selector.setPageReady(0, true);
  oracle.setPageReady(0, true);
  primitive = await NativeRootPrimitive.createRanged(
    backend,
    { positions: pool.positions, indices: pool.indices, indexCount: opened.directory.indexCount },
    matrix,
    [...input.color, 1],
    input.doubleSided,
    clusters
  );
  gpuDraws = selector.createDraws(primitive.prepareFrame(scene.camera)[0]!);
  const begin = backend.beginNativeFrame.bind(backend);
  backend.beginNativeFrame = () => {
    const encoder = begin();
    if (mode === 'gpu') {
      selector.encode(encoder);
    }
    return encoder;
  };
  const end = backend.endNativeFrame.bind(backend);
  backend.endNativeFrame = () => {
    end();
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (backend.frameSubmissionSerial >= waiters[i]!.serial) {
        waiters[i]!.resolve();
        waiters.splice(i, 1);
      }
    }
  };
  tasks = new FrameTasksRuntime(scene, { sendMainFrameSignal() {} });
  pipeline = new FramePipeline(backend, scene, tasks, client, {
    prepareFrame(camera, view) {
      if (mode === 'gpu') {
        selector.prepareFrame(camera, backend.height);
        primitive.prepareFrame(camera, view);
        return gpuDraws;
      }
      oracle.select(camera, backend.height);
      const count = bank.retainRanges(oracle.spans, oracle.spanCount, physical, pinned);
      primitive.stageRanges(0, physical, count);
      return primitive.prepareRangeFrame(camera, view ?? camera.frameView, 0);
    },
  });
  scheduler = new FrameScheduler(
    pipeline,
    {
      reportFrameError(error) {
        if (expectedFault !== undefined) {
          const notify = expectedFault;
          expectedFault = undefined;
          notify(String(error));
          return;
        }
        errors.push(String(error));
        for (const waiter of waiters) {
          waiter.reject(error);
        }
        waiters.length = 0;
      },
    },
    scope,
    240
  );
  _pose({ distance: 50, ready: false, away: true });
  scheduler.start();
  await _frames(4);
  const info = backend.adapterInfo;
  return {
    adapter: {
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
    },
    width: backend.width,
    height: backend.height,
    data: {
      nodes: selector.data.nodes,
      clusters,
      pages: selector.data.pages,
      levels: selector.data.levels,
      metadataBytes: selector.data.words.byteLength,
      physicalFirstIndices: Array.from(firstIndices),
      indexCounts: opened.directory.pages.flatMap((page) =>
        page.clusters.map((cluster) => cluster.triangles * 3)
      ),
    },
    state: _snapshot(),
    errors,
  };
}

async function _capture() {
  const state = selector.inspect();
  const bytes = (state.maskWords + state.argumentWords) * 4;
  const readback = backend.createBufferResource({
    size: bytes,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    await new Promise<void>((resolve, reject) => {
      let copied = false;
      backend.setFrameInspection({
        encode(encoder) {
          if (!copied) {
            encoder.copyBufferToBuffer(selector.maskBuffer, 0, readback, 0, state.maskWords * 4);
            encoder.copyBufferToBuffer(
              selector.indirectBuffer,
              0,
              readback,
              state.maskWords * 4,
              state.argumentWords * 4
            );
            copied = true;
          }
        },
        endFrame(submitted) {
          backend.setFrameInspection(undefined);
          if (submitted) {
            resolve();
          } else {
            reject(new Error('Diagnostic copy was discarded.'));
          }
        },
      });
    });
    await readback.mapAsync(GPUMapMode.READ);
    const result = new Uint32Array(readback.getMappedRange()).slice();
    readback.unmap();
    const n = selector.data.clusters;
    oracle.select(scene.camera, backend.height);
    return {
      slot: state.activeSlot,
      selected: Array.from(result.subarray(state.activeSlot * n, (state.activeSlot + 1) * n)),
      requests: Array.from(result.subarray(n * 4, n * 4 + selector.data.pages)),
      arguments: Array.from(result.subarray(state.maskWords)),
      expectedSelected: Array.from(oracle.selected),
      expectedPages: Array.from(oracle.requestedPages.subarray(0, oracle.requestCount)),
      triangles: oracle.triangleCount,
      projection: scene.camera.snapshot().projection,
      depthConvention: scene.camera.frameView.depthConvention,
      projectionY: scene.camera.frameView.projection[5],
      state: _snapshot(),
      errors,
    };
  } finally {
    backend.releaseBufferResource(readback);
  }
}

scope.onmessage = (event) => {
  const message = event.data;
  void (async () => {
    let result: unknown;
    if (message.type === 'start') {
      result = await _start(message.canvas, message.url, message.input);
    } else if (message.type === 'pose') {
      mode = 'gpu';
      _pose(message.pose);
      await _frames(3);
      result = await _capture();
    } else if (message.type === 'mode') {
      mode = message.mode;
      await _frames(3);
      result = _snapshot();
    } else if (message.type === 'stable') {
      mode = 'gpu';
      await _frames(3);
      const before = _snapshot();
      await _frames(32);
      result = { before, after: _snapshot(), errors };
    } else if (message.type === 'fault') {
      mode = 'gpu';
      const before = _snapshot();
      const rejected = new Promise<string>((resolve) => {
        expectedFault = resolve;
      });
      _pose(message.pose);
      rejectSubmit = true;
      const error = await rejected;
      const failed = _snapshot();
      scheduler.start();
      await _frames(3);
      result = { before, failed, error, recovered: await _capture() };
    } else if (message.type === 'destroy') {
      scheduler.destroy();
      pipeline.destroy();
      tasks.destroy();
      selector.destroy();
      primitive.destroy();
      bank.releaseRanges(pinned);
      bank.destroy();
      pool.destroy();
      await client.requestNativeStream({ action: 'close', key: bank.key }).promise;
      scene.destroy();
      client.destroy();
      const resource = await childClosed;
      const backing = {
        backingBytes: 0,
        backingCount: 0,
        budgetChargedBytes: 0,
        pendingCreateReservedBytes: 0,
        retiringBackingBytes: 0,
        retiringBackingCount: 0,
        pendingCreateCount: 0,
        peakBudgetChargedBytes: 0,
        budgetBytes: 0,
        deviceGeneration: 0,
        active: false,
      };
      backend.buffers!.readStatsInto(backing);
      result = {
        buffers: backend.bufferCount,
        textures: backend.textureCount,
        registry: backend.resources.resourceCount,
        requests: client.diagnostics.pending,
        backing,
        resource,
        errors,
      };
      backend.destroy();
    } else {
      throw new Error('Unknown GPU selection diagnostic command.');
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
