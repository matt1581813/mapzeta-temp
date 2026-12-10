import { Cartesian3, Matrix4, FixedFrameTransforms } from '@cesium/core';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
import type { NativeStreamRequest } from '../../../src/shared/nanite/NativeStream.js';
import type { NativePreparedRoots } from '../../../src/shared/nanite/NativePreparedRoots.js';
import { NativeModelCollection } from '../../../src/render/features/virtualGeometry/NativeModelCollection.js';
import { NativeGeometryBank } from '../../../src/render/features/virtualGeometry/NativeGeometryBank.js';
import { Scene } from '../../../src/render/scene/Scene.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import { SceneGpuTimestampWindow } from '../shared/SceneGpuTimestampWindow.js';
import type { MeshoptGeometryRequest } from '../../../src/shared/data/MeshoptGeometry.js';
import type { MeshoptGpuRequest } from '../../../src/shared/data/MeshoptGpuData.js';
import { UniformPacker } from '../../../src/render/gpu/uniforms/UniformPacker.js';
import { placementFromCatalog } from './placementFromCatalog.js';
import type { CatalogPlacement } from './placementFromCatalog.js';

interface CatalogGeometry extends CatalogPlacement {
  readonly instances?: readonly CatalogPlacement[];
}
interface Input {
  resources: (CatalogGeometry & {
    open: Extract<NativeStreamRequest, { action: 'open' }>;
    preloadPages: number[];
  })[];
  glass: (CatalogGeometry & {
    request: MeshoptGeometryRequest;
    gpu?: { positions: MeshoptGpuRequest; indices: MeshoptGpuRequest };
  })[];
  focus: number[];
  frontCamera: number[];
  budgetBytes: number;
  gpuLod?: boolean;
  preparedRoots?: NativePreparedRoots;
  managerBudgetBytes?: number;
}
const scope = self as DedicatedWorkerGlobalScope;
const empty: never[] = [];
const errors: string[] = [];
const zeroAxisProbes: { resource: string; page: number; actual: number; expected: number }[] = [];
const placement = FixedFrameTransforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(116.459, 39.912, 0));
const axes = Matrix4.multiply(placement, Matrix4.fromScale(new Cartesian3(1, -1, 1)), new Matrix4());
const eye = new Cartesian3();
const direction = new Cartesian3();
const localEye = new Cartesian3();
const focus = new Cartesian3();
const up = Matrix4.multiplyByPointAsVector(axes, Cartesian3.UNIT_Z, new Cartesian3());
const poseOptions = { destination: eye, orientation: { direction, up } };
let backend: WebGPUBackend;
let client: ResourceClient;
let scene: Scene;
let pipeline: FramePipeline;
let scheduler: FrameScheduler;
let tasks: FrameTasksRuntime;
let collection: NativeModelCollection | undefined;
let timing: SceneGpuTimestampWindow | undefined;
let resourceClosed: Promise<unknown>;
let input: Input;
let moving = false;
let motionStart = 0;
let motionAngle = 0;
let radius = 0;
let initialAngle = 0;
let timestampSupported = false;
let measuring = false;
let sampleCount = 0;
let samplePrevious = 0;
const samples = new Float64Array(65536 * 3);
let frameWait: { serial: number; resolve: () => void; reject: (e: unknown) => void } | undefined;
let timeWait: { deadline: number; resolve: () => void; reject: (e: unknown) => void } | undefined;
const counts = {
  buffers: 0,
  encoders: 0,
  renders: 0,
  computes: 0,
  bundles: 0,
  submits: 0,
  completions: 0,
  writes: 0,
  uniformPacks: 0,
  uniformWriteBytes: 0,
  installed: 0,
  bufferBytes: 0,
  peakBufferBytes: 0,
  largestStorageBufferBytes: 0,
  stagingBytes: 0,
  peakStagingBytes: 0,
};
const bufferSizes = new WeakMap<GPUBuffer, { size: number; staging: boolean }>();

function _frames(count: number): Promise<void> {
  return new Promise((resolve, reject) => {
    frameWait = { serial: backend.frameSubmissionSerial + count, resolve, reject };
  });
}
function _seconds(seconds: number): Promise<void> {
  return new Promise((resolve, reject) => {
    timeWait = { deadline: performance.now() + seconds * 1000, resolve, reject };
  });
}
function _pose(angle: number): void {
  localEye.x = input.focus[0]! * 0.01 + radius * Math.cos(angle);
  localEye.y = input.focus[1]! * 0.01 + radius * Math.sin(angle);
  localEye.z = input.frontCamera[2]! * 0.01;
  Matrix4.multiplyByPoint(axes, localEye, eye);
  Cartesian3.normalize(Cartesian3.subtract(focus, eye, direction), direction);
  scene.camera.setView(poseOptions);
}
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
    counts: { ...counts },
    backing,
    resource: client.diagnostics,
    model: collection?.inspect(),
    errors: errors.slice(),
  };
}
/** Observe native lifetime and original commands;no wrapper/descriptor is created for each frame's pass. */
function _observe(): void {
  const device = backend.device;
  const create = device.createBuffer;
  device.createBuffer = function (descriptor) {
    const buffer = create.call(this, descriptor);
    const staging =
      descriptor.label?.startsWith('native page ') === true ||
      descriptor.label === 'native cross-BANK reference map';
    bufferSizes.set(buffer, { size: descriptor.size, staging });
    counts.buffers++;
    counts.bufferBytes += descriptor.size;
    if ((descriptor.usage & GPUBufferUsage.STORAGE) !== 0) {
      counts.largestStorageBufferBytes = Math.max(counts.largestStorageBufferBytes, descriptor.size);
    }
    if (staging) {
      counts.stagingBytes += descriptor.size;
      counts.peakStagingBytes = Math.max(counts.peakStagingBytes, counts.stagingBytes);
    }
    counts.peakBufferBytes = Math.max(counts.peakBufferBytes, counts.bufferBytes);
    return buffer;
  };
  const destroy = GPUBuffer.prototype.destroy;
  GPUBuffer.prototype.destroy = function () {
    const data = bufferSizes.get(this);
    if (data !== undefined) {
      counts.bufferBytes -= data.size;
      if (data.staging) {
        counts.stagingBytes -= data.size;
      }
      bufferSizes.delete(this);
    }
    destroy.call(this);
  };
  const encode = GPUDevice.prototype.createCommandEncoder;
  GPUDevice.prototype.createCommandEncoder = function (descriptor) {
    counts.encoders++;
    return encode.call(this, descriptor);
  };
  const render = GPUCommandEncoder.prototype.beginRenderPass;
  GPUCommandEncoder.prototype.beginRenderPass = function (descriptor) {
    counts.renders++;
    return render.call(this, descriptor);
  };
  const compute = GPUCommandEncoder.prototype.beginComputePass;
  GPUCommandEncoder.prototype.beginComputePass = function (descriptor) {
    counts.computes++;
    return compute.call(this, descriptor);
  };
  const bundle = device.createRenderBundleEncoder;
  device.createRenderBundleEncoder = function (descriptor) {
    counts.bundles++;
    return bundle.call(this, descriptor);
  };
  const submit = GPUQueue.prototype.submit;
  GPUQueue.prototype.submit = function (commands) {
    submit.call(this, commands);
    counts.submits++;
  };
  const completion = GPUQueue.prototype.onSubmittedWorkDone;
  GPUQueue.prototype.onSubmittedWorkDone = function () {
    counts.completions++;
    return completion.call(this);
  };
  const write = device.queue.writeBuffer;
  device.queue.writeBuffer = function (buffer, offset, data, dataOffset, size) {
    counts.writes++;
    if ((buffer.usage & GPUBufferUsage.UNIFORM) !== 0) {
      // UniformPageOwner uploads Uint8Array; its dataOffset and size are bytes.
      counts.uniformWriteBytes += size ?? data.byteLength - (dataOffset ?? 0);
    }
    write.call(this, buffer, offset, data as GPUAllowSharedBufferSource, dataOffset, size);
  };
  const prepareWriter = UniformPacker.prototype.createPreparedWriter;
  UniformPacker.prototype.createPreparedWriter = function (values, target) {
    const writer = prepareWriter.call(this, values, target);
    return {
      bytes: writer.bytes,
      write() {
        counts.uniformPacks++;
        return writer.write();
      },
    };
  };
  const install = NativeGeometryBank.prototype.install;
  NativeGeometryBank.prototype.install = async function (page, signal) {
    const accepted = await install.call(this, page, signal);
    if (accepted) {
      counts.installed++;
      if (!measuring && counts.installed % 64 === 0) {
        scope.postMessage({ type: 'progress', phase: 'installing', installed: counts.installed });
      }
      if (zeroAxisProbes.length < 16) {
        await _probeConstantAxis(this, page);
      }
    }
    return accepted;
  };
}
/** Check actual GPU output for constant-axis clusters against their native integer origin,without CPU decoding vertices. */
async function _probeConstantAxis(
  bank: NativeGeometryBank,
  page: Parameters<NativeGeometryBank['install']>[0]
): Promise<void> {
  const p = page.data.parameters;
  const source = new DataView(page.data.source);
  let cluster = -1;
  let axis = -1;
  let vertex = -1;
  for (let c = 0; c < page.data.clusterCount && vertex === -1; c++) {
    for (let a = 0; a < 3; a++) {
      if (p[c * 64 + 17 + a] !== 0) {
        continue;
      }
      for (let v = 0; v < p[c * 64]!; v++) {
        if (((source.getUint32(p[c * 64 + 22]! + (v >>> 5) * 4, true) >>> (v & 31)) & 1) === 0) {
          cluster = c;
          axis = a;
          vertex = v;
          break;
        }
      }
      if (vertex !== -1) {
        break;
      }
    }
  }
  if (vertex === -1) {
    return;
  }
  // Reserve before the first await: separate resource installations may finish concurrently.
  const probe = { resource: bank.directory.resource, page: page.pageIndex, actual: NaN, expected: NaN };
  zeroAxisProbes.push(probe);
  const address = bank.inspectResidency().pages[page.pageIndex]!;
  const stream = bank.pool!.banks[address.bank!]!.positions;
  const index = address.vertexBase! + p[cluster * 64 + 23]! - page.vertexBase + vertex;
  const buffer = backend.createBufferResource({
    size: 4,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    const encoder = backend.createTextureWorkEncoder();
    encoder.copyBufferToBuffer(stream, (index * 3 + axis) * 4, buffer, 0, 4);
    backend.submitTextureWork(encoder);
    await buffer.mapAsync(GPUMapMode.READ);
    const actual = new Float32Array(buffer.getMappedRange())[0]!;
    const signed = new Int32Array(p.buffer);
    const expected = Math.fround(
      Math.fround(
        Math.fround(signed[cluster * 64 + 14 + axis]!) * Math.fround(2 ** -signed[cluster * 64 + 20]!)
      ) * Math.fround(0.01)
    );
    buffer.unmap();
    probe.actual = actual;
    probe.expected = expected;
    if (actual !== expected) {
      throw new Error('Native constant-axis GPU mismatch: ' + actual + ' vs ' + expected);
    }
  } finally {
    backend.releaseBufferResource(buffer);
  }
}
async function _start(canvas: OffscreenCanvas, origin: string, data: Input) {
  input = data;
  const started = performance.now();
  const child = new Worker(origin + '/resourceWorker.js', { type: 'module' });
  resourceClosed = new Promise((resolve, reject) => {
    child.onmessage = (event) =>
      event.data.type === 'closed' ? resolve(event.data) : reject(new Error(event.data.message));
    child.onerror = (event) => reject(new Error(event.message));
  });
  const channel = new MessageChannel();
  const connecting = ResourceClient.connect(channel.port1, {
    publication: { maxPending: 8 },
    maximumRequests: 4096,
    scheduling: { maximumQueuedRequests: 4096 },
  });
  child.postMessage(
    {
      type: 'initialize',
      version: RESOURCE_PROTOCOL_VERSION,
      maximumInFlight: input.preparedRoots === undefined ? 2 : 3,
      port: channel.port2,
    },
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
  Matrix4.multiplyByPoint(
    axes,
    new Cartesian3(input.focus[0]! * 0.01, input.focus[1]! * 0.01, input.focus[2]! * 0.01),
    focus
  );
  radius =
    Math.hypot(input.frontCamera[0]! - input.focus[0]!, input.frontCamera[1]! - input.focus[1]!) * 0.01;
  initialAngle = Math.atan2(input.frontCamera[1]! - input.focus[1]!, input.frontCamera[0]! - input.focus[0]!);
  _pose(initialAngle);
  const request = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = function (descriptor) {
    const features = new Set(descriptor?.requiredFeatures ?? []);
    if (this.features.has('timestamp-query')) {
      features.add('timestamp-query');
    }
    return request.call(this, { ...descriptor, requiredFeatures: [...features] });
  };
  try {
    backend = await WebGPUBackend.create(
      canvas,
      { width: canvas.width, height: canvas.height, clearColor: [0.025, 0.035, 0.05, 1] },
      scene.backgroundColor
    );
  } finally {
    GPUAdapter.prototype.requestDevice = request;
  }
  if (backend.adapterInfo.vendor !== 'nvidia' || backend.adapterInfo.architecture !== 'lovelace') {
    throw new Error('Requires actual nvidia/lovelace before geometry creation.');
  }
  backend.initializeBufferManager({
    budgetBytes: input.managerBudgetBytes ?? input.budgetBytes,
    maximumBackings: 256,
  });
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  timestampSupported = backend.device.features.has('timestamp-query');
  _observe();
  tasks = new FrameTasksRuntime(scene, { sendMainFrameSignal() {} });
  pipeline = new FramePipeline(backend, scene, tasks, client, {
    prepareFrame(camera, view) {
      return collection?.prepareFrame(camera, view) ?? empty;
    },
  });
  const render = pipeline.render;
  pipeline.render = function (timestamp) {
    const begin = performance.now();
    const before = backend.frameSubmissionSerial;
    if (moving) {
      motionAngle = initialAngle + (begin - motionStart) * ((Math.PI * 2) / 60000);
      _pose(motionAngle);
    }
    timing?.beforeFrame(before);
    render.call(this, timestamp);
    timing?.afterFrame(timestamp, before, backend.frameSubmissionSerial);
    if (measuring) {
      if (sampleCount === 65536 || backend.frameSubmissionSerial !== before + 1) {
        throw new Error('Frame measurement overflow/missing actual submit.');
      }
      if (samplePrevious !== 0) {
        samples[sampleCount * 3] = begin - samplePrevious;
        samples[sampleCount * 3 + 1] = performance.now() - begin;
        samples[sampleCount * 3 + 2] = backend.frameSubmissionSerial;
        sampleCount++;
      }
      samplePrevious = begin;
    }
    if (frameWait !== undefined && backend.frameSubmissionSerial >= frameWait.serial) {
      frameWait.resolve();
      frameWait = undefined;
    }
    if (timeWait !== undefined && begin >= timeWait.deadline) {
      timeWait.resolve();
      timeWait = undefined;
    }
  };
  scheduler = new FrameScheduler(
    pipeline,
    {
      reportFrameError(error) {
        errors.push(String(error));
        frameWait?.reject(error);
        frameWait = undefined;
        timeWait?.reject(error);
        timeWait = undefined;
        timing?.abort(error);
      },
    },
    scope,
    null
  );
  scheduler.start();
  scope.postMessage({ type: 'progress', phase: 'loading-real-full03', protocol: RESOURCE_PROTOCOL_VERSION });
  collection = await NativeModelCollection.create(
    backend,
    client,
    input.resources.map((row) => ({
      ...placementFromCatalog(row, axes, false),
      open: row.open,
      ...(row.instances === undefined
        ? {}
        : {
            instances: row.instances.map((instance) => placementFromCatalog(instance, axes, false)),
          }),
      preloadPages: row.preloadPages,
    })),
    input.glass.map((row) => ({
      ...placementFromCatalog(row, axes, true),
      request: row.request,
      ...(row.gpu === undefined ? {} : { gpu: row.gpu }),
      ...(row.instances === undefined
        ? {}
        : {
            instances: row.instances.map((instance) => placementFromCatalog(instance, axes, true)),
          }),
    })),
    { budgetBytes: input.budgetBytes },
    {
      gpuLod: input.gpuLod === true,
      ...(input.preparedRoots === undefined
        ? {}
        : { preparedRoots: input.preparedRoots, startupCamera: scene.camera }),
    }
  );
  for (let attempt = 0; attempt < 3000; attempt++) {
    await _frames(8);
    const state = collection.inspect();
    if (state.sets.some((row) => row.state.errors.length !== 0)) {
      throw new Error(
        'Full03 page failure: ' + JSON.stringify(state.sets.filter((row) => row.state.errors.length !== 0))
      );
    }
    if (collection.ready && client.diagnostics.pending === 0) {
      await _frames(16);
      const info = backend.adapterInfo;
      return {
        adapter: {
          vendor: info.vendor,
          architecture: info.architecture,
          device: info.device,
          description: info.description,
        },
        limits: {
          maxBufferSize: backend.device.limits.maxBufferSize,
          maxStorageBufferBindingSize: backend.device.limits.maxStorageBufferBindingSize,
        },
        width: backend.width,
        height: backend.height,
        loadToReadyMs: performance.now() - started,
        zeroAxisProbes,
        snapshot: _snapshot(),
        timestampSupported,
        applicationFrameCap: scheduler.targetFrameRate,
      };
    }
  }
  throw new Error('Full03 did not reach required resident readiness: ' + JSON.stringify(_snapshot()));
}
async function _sample(motion: boolean) {
  moving = motion;
  if (motion) {
    motionStart = performance.now();
  } else {
    _pose(initialAngle);
  }
  await _seconds(10);
  const before = _snapshot();
  sampleCount = 0;
  samplePrevious = 0;
  measuring = true;
  const started = performance.now();
  await _seconds(20);
  measuring = false;
  moving = false;
  const elapsedMs = performance.now() - started;
  const startedEpochMs = performance.timeOrigin + started;
  const endedEpochMs = startedEpochMs + elapsedMs;
  const after = _snapshot();
  const rows = Array.from(samples.subarray(0, sampleCount * 3));
  let gpu: Awaited<ReturnType<SceneGpuTimestampWindow['measure']>> | undefined;
  if (timestampSupported) {
    // No descriptor-copy/query observer runs inside either FPS window.
    timing = new SceneGpuTimestampWindow(backend.device);
    try {
      gpu = await timing.measure();
    } finally {
      timing.destroy();
      timing = undefined;
    }
  }
  moving = false;
  return {
    motion,
    elapsedMs,
    startedEpochMs,
    endedEpochMs,
    columns: ['intervalMs', 'cpuWallMs', 'acceptedSerial'],
    rows,
    before,
    after,
    gpu,
    gpuPose: motion
      ? 'stationary moving-endpoint after the FPS window'
      : 'stationary front after the FPS window',
    boundary:
      'first begin establishes interval origin;before-to-after has one more actual submit than interval rows',
    errors: errors.slice(),
  };
}
async function _destroy() {
  scheduler.destroy();
  const owner = collection;
  collection = undefined;
  await owner?.destroy();
  timing?.destroy();
  tasks.destroy();
  scene.destroy();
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
      result = await _start(message.canvas, message.origin, message.input);
    } else if (message.type === 'static') {
      result = await _sample(false);
    } else if (message.type === 'moving') {
      result = await _sample(true);
    } else if (message.type === 'restore') {
      moving = false;
      _pose(initialAngle);
      await _frames(32);
      result = _snapshot();
    } else if (message.type === 'side') {
      moving = false;
      _pose(initialAngle + Math.PI / 2);
      await _frames(16);
      result = _snapshot();
    } else if (message.type === 'destroy') {
      result = await _destroy();
    } else {
      throw new Error('Unknown full03 benchmark command.');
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
