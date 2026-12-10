import { Cartesian3, Matrix4, FixedFrameTransforms } from '@cesium/core';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import { NativeGeometryBank } from '../../../src/render/features/virtualGeometry/NativeGeometryBank.js';
import { NativeGeometryPool } from '../../../src/render/features/virtualGeometry/NativeGeometryPool.js';
import { NativeRootPrimitive } from '../../../src/render/features/virtualGeometry/NativeRootPrimitive.js';
import { NativeLodState } from '../../../src/render/features/virtualGeometry/NativeLodState.js';
import { NativeGpuLodSelector } from '../../../src/render/features/virtualGeometry/NativeGpuLodSelector.js';
import { NativeGpuLodBatch } from '../../../src/render/features/virtualGeometry/NativeGpuLodBatch.js';
import { ModelViewUniforms } from '../../../src/render/features/model/ModelViewUniforms.js';
import { Scene } from '../../../src/render/scene/Scene.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';
import type { NativeLodCluster, NativeLodDirectory } from '../../../src/shared/nanite/NativeLodDirectory.js';
import type { NativeStreamRequest } from '../../../src/shared/nanite/NativeStream.js';
import { applyNativeGpuLodPose } from '../nativeGpuLod/applyNativeGpuLodPose.js';
import type { NativeGpuLodPose as Pose } from '../nativeGpuLod/applyNativeGpuLodPose.js';
import { NativeGpuLodBatchMeasurement } from './measurement.js';
import { nativeGpuLodBatchFixture } from './fixture.js';

interface Input {
  id: string;
  open: Extract<NativeStreamRequest, { action: 'open' }>;
  center: number[];
  color: number[];
  doubleSided: boolean;
}
interface Component {
  directory: NativeLodDirectory<readonly NativeLodCluster[]>;
  bank: NativeGeometryBank;
  oracle: NativeLodState;
  selector: NativeGpuLodSelector;
  primitive: NativeRootPrimitive;
  matrix: Matrix4;
  pinned: Uint8Array;
  physical: Uint32Array;
  bankIds: Uint8Array;
  firstIndices: Uint32Array;
  independentDraws: readonly IndexedDraw[];
  batchDraws: readonly IndexedDraw[];
  cpuRevision: number;
}
const scope = self as DedicatedWorkerGlobalScope;
const errors: string[] = [];
const waiters: { serial: number; resolve(): void; reject(error: unknown): void }[] = [];
const counts = {
  buffers: 0,
  encoders: 0,
  computes: 0,
  renders: 0,
  submits: 0,
  completions: 0,
  bundles: 0,
  writes: 0,
  writeBytes: 0,
};
const placement = FixedFrameTransforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(116.459, 39.912, 150));
const up = Matrix4.multiplyByPointAsVector(placement, Cartesian3.UNIT_Z, new Cartesian3());
const components: Component[] = [];
const drawList: IndexedDraw[] = [];
let backend: WebGPUBackend;
let client: ResourceClient;
let scene: Scene;
let pipeline: FramePipeline;
let scheduler: FrameScheduler;
let tasks: FrameTasksRuntime;
let pool: NativeGeometryPool;
let batch: NativeGpuLodBatch;
let sharedView: ModelViewUniforms;
let childClosed: Promise<unknown>;
let rejectSubmit = false;
let expectedFault: ((error: string) => void) | undefined;
let mode: 'batch' | 'independent' | 'cpu' = 'batch';
let measurement: NativeGpuLodBatchMeasurement;
let adapterSupported = false;

function _frames(count: number): Promise<void> {
  return new Promise((resolve, reject) =>
    waiters.push({ serial: backend.frameSubmissionSerial + count, resolve, reject })
  );
}
function _snapshot() {
  return {
    serial: backend.frameSubmissionSerial,
    ...counts,
    batch: batch.inspect(),
    independent: components.map((item) => item.selector.inspect()),
    cpuPasses: components.reduce((n, item) => n + item.oracle.selectionPasses, 0),
  };
}
function _pose(
  pose: Pose & { mixed?: boolean; configureComponent?: number; maximumPixelsPerEdge?: number }
): void {
  applyNativeGpuLodPose(scene.camera, placement, up, pose);
  for (let index = 0; index < components.length; index++) {
    const item = components[index]!;
    if (item.directory.pages.length > 1) {
      const ready = pose.mixed ? index % 2 === 0 : pose.ready;
      batch.setPageReady(index, 1, ready);
      item.selector.setPageReady(1, ready);
      item.oracle.setPageReady(1, ready);
    }
    const options = {
      hysteresis: pose.hysteresis ?? 0.1,
      maximumPixelsPerEdge: pose.configureComponent === index ? (pose.maximumPixelsPerEdge ?? 2) : 1,
    };
    batch.configure(index, options);
    item.selector.configure(options);
    item.oracle.configure(options);
  }
}
const driver = {
  prepareFrame(camera: Scene['camera'], height: number): void {
    if (mode === 'batch') {
      batch.prepareFrame(camera, height);
    } else if (mode === 'independent') {
      for (const item of components) {
        item.selector.prepareFrame(camera, height);
      }
    }
  },
  encode(encoder: GPUCommandEncoder): void {
    if (mode === 'batch') {
      batch.encode(encoder);
    } else if (mode === 'independent') {
      for (const item of components) {
        item.selector.encode(encoder);
      }
    }
  },
};

async function _start(canvas: OffscreenCanvas, url: string, inputs: Input[]) {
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
  const requestDevice = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = function (descriptor) {
    adapterSupported = this.features.has('timestamp-query');
    const features = new Set(descriptor?.requiredFeatures ?? []);
    if (adapterSupported) {
      features.add('timestamp-query');
    }
    return requestDevice.call(this, { ...descriptor, requiredFeatures: [...features] });
  };
  try {
    backend = await WebGPUBackend.create(
      canvas,
      { width: canvas.width, height: canvas.height, clearColor: [0.025, 0.035, 0.05, 1] },
      scene.backgroundColor
    );
  } finally {
    GPUAdapter.prototype.requestDevice = requestDevice;
  }
  backend.initializeBufferManager(nativeGpuLodBatchFixture.bufferManager);
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const device = backend.device;
  const create = device.createBuffer.bind(device);
  device.createBuffer = (descriptor) => {
    counts.buffers++;
    return create(descriptor);
  };
  const write = device.queue.writeBuffer.bind(device.queue);
  device.queue.writeBuffer = (buffer, offset, data, dataOffset = 0, size) => {
    counts.writes++;
    const unit = ArrayBuffer.isView(data) ? (data as Uint32Array).BYTES_PER_ELEMENT : 1;
    counts.writeBytes += size === undefined ? data.byteLength - dataOffset * unit : size * unit;
    write(buffer, offset, data, dataOffset, size);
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
      throw new Error('injected native batch submit rejection');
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
  const opened = [];
  for (const input of inputs) {
    const result = await client.requestNativeStream(input.open).promise;
    if (result.kind !== 'opened') {
      throw new Error('Expected real native directory.');
    }
    opened.push(result);
  }
  pool = NativeGeometryPool.createManaged(
    backend,
    opened.map((item) => item.directory),
    { budgetBytes: nativeGpuLodBatchFixture.geometryBudgetBytes }
  );
  sharedView = await ModelViewUniforms.create(backend);
  for (let index = 0; index < inputs.length; index++) {
    const input = inputs[index]!;
    const resource = opened[index]!;
    const directory = resource.directory;
    const bank = await NativeGeometryBank.create(backend, resource.key, directory, 1024 * 1024, pool);
    for (let pageIndex = 0; pageIndex < directory.pages.length; pageIndex++) {
      const page = await client.requestNativeStream({
        action: 'page',
        key: resource.key,
        pageIndex,
        url: pageIndex === 0 ? input.open.geometry.root.url : input.open.geometry.details[pageIndex - 1]!.url,
      }).promise;
      if (page.kind !== 'page') {
        throw new Error(input.id + ': expected real native page ' + pageIndex);
      }
      const installed = await bank.install(page);
      if (installed !== true) {
        throw new Error(
          input.id +
            ': native page ' +
            pageIndex +
            ' install=' +
            installed +
            ', poolBytes=' +
            pool.capacityBytes +
            ', usedVertices=' +
            pool.state.usedVertices +
            ', usedIndices=' +
            pool.state.usedIndices
        );
      }
    }
    const matrix = Matrix4.multiply(placement, Matrix4.fromScale(new Cartesian3(1, -1, 1)), new Matrix4());
    // Arrange the real components in an isolated 4x2 comparison grid; same transforms in all three paths.
    Matrix4.multiplyByTranslation(
      matrix,
      new Cartesian3(
        -input.center[0]! * 0.01 + ((index % 4) - 1.5) * 8,
        -input.center[1]! * 0.01,
        -input.center[2]! * 0.01 + (Math.floor(index / 4) - 0.5) * 8
      ),
      matrix
    );
    const oracle = new NativeLodState(directory, matrix);
    const clusters = oracle.selected.length;
    const firstIndices = new Uint32Array(clusters);
    const pinned = new Uint8Array(directory.pages.length);
    const physical = new Uint32Array(clusters * 2);
    const bankIds = new Uint8Array(clusters);
    const logical = new Uint32Array(2);
    const one = new Uint32Array(2);
    const oneBank = new Uint8Array(1);
    let c = 0;
    for (const page of directory.pages) {
      for (const cluster of page.clusters) {
        logical[0] = cluster.indexBase;
        logical[1] = cluster.triangles * 3;
        if (bank.retainRanges(logical, 1, one, pinned, oneBank) !== 1) {
          throw new Error('Expected physical cluster range.');
        }
        physical[c * 2] = firstIndices[c] = one[0]!;
        physical[c * 2 + 1] = one[1]!;
        bankIds[c++] = oneBank[0]!;
      }
    }
    for (let page = 0; page < pinned.length; page++) {
      bank.acknowledgeInstallation(page);
    }
    const selector = await NativeGpuLodSelector.create(backend, directory, matrix, firstIndices);
    selector.setPageReady(0, true);
    oracle.setPageReady(0, true);
    const primitive = await NativeRootPrimitive.createRanged(
      backend,
      { positions: pool.positions, indices: pool.indices, indexCount: directory.indexCount },
      matrix,
      [...input.color, 1],
      input.doubleSided,
      clusters,
      undefined,
      sharedView
    );
    primitive.stageRanges(1, physical, clusters, pool.banks, bankIds);
    const bases = primitive.prepareRangeFrame(scene.camera, scene.camera.frameView, 1);
    // This comparison admits the independent selector's original single-geometry-BANK contract.
    if (bankIds.some((id) => id !== bankIds[0])) {
      throw new Error('Independent baseline cannot address multiple geometry BANKs.');
    }
    const independentDraws = selector.createDraws(bases[0]!);
    components.push({
      directory,
      bank,
      oracle,
      selector,
      primitive,
      matrix,
      pinned,
      physical,
      bankIds,
      firstIndices,
      independentDraws,
      batchDraws: [],
      cpuRevision: -1,
    });
  }
  batch = await NativeGpuLodBatch.create(
    backend,
    components.map((item) => ({
      directory: item.directory,
      modelMatrix: item.matrix,
      firstIndices: item.firstIndices,
    }))
  );
  for (let index = 0; index < components.length; index++) {
    const item = components[index]!;
    batch.setPageReady(index, 0, true);
    item.batchDraws = batch.createDraws(
      index,
      item.primitive.prepareRangeFrame(scene.camera, scene.camera.frameView, 1)
    );
  }
  const begin = backend.beginNativeFrame.bind(backend);
  backend.beginNativeFrame = () => {
    const encoder = begin();
    driver.encode(encoder);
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
    prepareFrame(camera, frameView) {
      driver.prepareFrame(camera, backend.height);
      const view = frameView ?? camera.frameView;
      sharedView.prepareFrame(view);
      drawList.length = 0;
      for (const item of components) {
        item.primitive.prepareFrame(camera, view);
        let draws: readonly IndexedDraw[];
        if (mode === 'cpu') {
          item.oracle.select(camera, backend.height);
          if (item.cpuRevision !== item.oracle.revision) {
            const count = item.bank.retainRanges(
              item.oracle.spans,
              item.oracle.spanCount,
              item.physical,
              item.pinned,
              item.bankIds
            );
            item.primitive.stageRanges(0, item.physical, count, pool.banks, item.bankIds);
            item.cpuRevision = item.oracle.revision;
          }
          draws = item.primitive.prepareRangeFrame(camera, view, 0);
        } else {
          draws = mode === 'batch' ? item.batchDraws : item.independentDraws;
        }
        for (const draw of draws) {
          drawList.push(draw);
        }
      }
      return drawList;
    },
  });
  measurement = new NativeGpuLodBatchMeasurement(
    backend,
    scene.camera,
    pipeline,
    placement,
    _snapshot,
    driver,
    adapterSupported
  );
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
    data: components.map((item, index) => ({
      id: inputs[index]!.id,
      clusters: item.oracle.selected.length,
      pages: item.directory.pages.length,
      physicalFirstIndices: Array.from(item.firstIndices),
      indexCounts: item.directory.pages.flatMap((page) =>
        page.clusters.map((cluster) => cluster.triangles * 3)
      ),
    })),
    geometryBanks: pool.banks.length,
    state: _snapshot(),
    errors,
  };
}

async function _capture() {
  const state = _snapshot();
  const ranges = components.map((item, index) => {
    const loan = batch.borrowComponent(index);
    const data = loan.data;
    const batchMode = mode === 'batch';
    return {
      data,
      maskBuffer: batchMode ? loan.maskBuffer : item.selector.maskBuffer,
      maskWord: batchMode ? loan.maskWord : 0,
      requestWord: batchMode ? loan.requestWord : data.clusters * 4,
      indirectBuffer: batchMode ? loan.indirectBuffer : item.selector.indirectBuffer,
      argumentWord: batchMode ? loan.argumentWord : 0,
      slot: batchMode ? state.batch.components[index]!.activeSlot : state.independent[index]!.activeSlot,
      maskWords: data.clusters * 4,
      argumentWords: data.clusters * 5,
    };
  });
  const readback = backend.createBufferResource({
    size: ranges.reduce((sum, row) => sum + (row.maskWords + row.data.pages + row.argumentWords) * 4, 0),
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    await new Promise<void>((resolve, reject) => {
      backend.setFrameInspection({
        encode(encoder) {
          let offset = 0;
          for (const row of ranges) {
            encoder.copyBufferToBuffer(row.maskBuffer, row.maskWord * 4, readback, offset, row.maskWords * 4);
            offset += row.maskWords * 4;
            encoder.copyBufferToBuffer(
              row.maskBuffer,
              row.requestWord * 4,
              readback,
              offset,
              row.data.pages * 4
            );
            offset += row.data.pages * 4;
            encoder.copyBufferToBuffer(
              row.indirectBuffer,
              row.argumentWord * 4,
              readback,
              offset,
              row.argumentWords * 4
            );
            offset += row.argumentWords * 4;
          }
        },
        endFrame(submitted) {
          backend.setFrameInspection(undefined);
          submitted ? resolve() : reject(new Error('Diagnostic copy discarded.'));
        },
      });
    });
    await readback.mapAsync(GPUMapMode.READ);
    const result = new Uint32Array(readback.getMappedRange()).slice();
    readback.unmap();
    let offset = 0;
    const rows = ranges.map((row, index) => {
      const n = row.data.clusters;
      const oracle = components[index]!.oracle;
      oracle.select(scene.camera, backend.height);
      const argumentsStart = offset + row.maskWords + row.data.pages;
      const value = {
        selected: Array.from(result.subarray(offset + row.slot * n, offset + (row.slot + 1) * n)),
        requests: Array.from(result.subarray(offset + n * 4, offset + n * 4 + row.data.pages)),
        arguments: Array.from(result.subarray(argumentsStart, argumentsStart + row.argumentWords)),
        expectedSelected: Array.from(oracle.selected),
        expectedPages: Array.from(oracle.requestedPages.subarray(0, oracle.requestCount)),
        triangles: oracle.triangleCount,
      };
      offset = argumentsStart + row.argumentWords;
      return value;
    });
    return { rows, state: _snapshot(), projection: scene.camera.snapshot().projection, errors };
  } finally {
    backend.releaseBufferResource(readback);
  }
}

async function _destroy() {
  scheduler.destroy();
  pipeline.destroy();
  tasks.destroy();
  measurement.destroy();
  batch.destroy();
  for (const item of components) {
    item.selector.destroy();
    item.primitive.destroy();
    item.bank.releaseRanges(item.pinned);
    item.bank.destroy();
    await client.requestNativeStream({ action: 'close', key: item.bank.key }).promise;
  }
  sharedView.destroy();
  pool.destroy();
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
  const result = {
    buffers: backend.bufferCount,
    textures: backend.textureCount,
    registry: backend.resources.resourceCount,
    requests: client.diagnostics.pending,
    backing,
    resource,
    errors,
  };
  backend.destroy();
  return result;
}
scope.onmessage = (event) => {
  const message = event.data;
  void (async () => {
    let result: unknown;
    if (message.type === 'start') {
      result = await _start(message.canvas, message.url, message.inputs);
    } else if (message.type === 'pose') {
      mode = message.mode ?? 'batch';
      _pose(message.pose);
      await _frames(3);
      result = await _capture();
    } else if (message.type === 'mode') {
      mode = message.mode;
      await _frames(3);
      result = _snapshot();
    } else if (message.type === 'stable') {
      mode = 'batch';
      await _frames(3);
      const before = _snapshot();
      await _frames(32);
      result = { before, after: _snapshot(), errors };
    } else if (message.type === 'measure') {
      mode = message.mode;
      _pose({ distance: 50, ready: true });
      await _frames(4);
      result = await measurement.measure(message.moving, message.frames, message.warmupFrames);
    } else if (message.type === 'gpuWindow') {
      mode = message.mode;
      _pose({ distance: 50, ready: true });
      await _frames(4);
      result = await measurement.gpuWindow(true);
    } else if (message.type === 'fault') {
      mode = 'batch';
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
      result = await _destroy();
    } else {
      throw new Error('Unknown batch diagnostic command.');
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
