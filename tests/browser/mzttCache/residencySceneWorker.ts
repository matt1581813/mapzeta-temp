/// <reference lib="webworker" />
import { BoundingSphere, Cartesian3, FixedFrameTransforms, Matrix4 } from '@cesium/core';
import { installTile } from '../../../src/render/features/virtualGeometry/mztt/installTile.js';
import type { TileComponent } from '../../../src/render/features/virtualGeometry/mztt/installTile.js';
import { TileGpuResidency } from '../../../src/render/features/virtualGeometry/mztt/TileGpuResidency.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { FrameScheduler } from '../../../src/render/runtime/FrameScheduler.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import { Scene } from '../../../src/render/scene/Scene.js';
import type { PreparedTile } from '../../../src/resource/loaders/nanite/mztt/prepareTile.js';
import { sectionCount, sectionWord, Slot } from '../../../src/resource/loaders/nanite/mztt/tileBootstrap.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';

type ResourceMetrics = {
  readonly index: {
    readonly memoryHits: number;
    readonly storageHits: number;
    readonly networkLoads: number;
  };
};
type PreparedPacket = {
  readonly buffer: ArrayBuffer;
  readonly geometries: PreparedTile['geometries'];
  readonly metrics: ResourceMetrics;
};
type Pose = 'both' | 'primary' | 'outside';

const scope = self as DedicatedWorkerGlobalScope;
const background = [0.025, 0.035, 0.05, 1] as const;
const emptyDraws = [] as const;
const angle = Math.PI / 4;
const distance = 292.72;
const tracked = new Map<GPUBuffer, number>();
let backend: WebGPUBackend;
let scene: Scene;
let scheduler: FrameScheduler;
let tasks: FrameTasksRuntime;
let child: Worker;
let resources: ResourceClient;
let resourceClosed: Promise<unknown>;
let residency: TileGpuResidency | undefined;
let setPose: (pose: Pose) => void;
let lastDraws = 0;
let rootSubmits = 0;
let publication = 0;
let installStarted = 0;
let resourceReady = 0;
let installMetrics: ResourceMetrics;
let holdPublication = false;

function failure(error: unknown): void {
  scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
}

function snapshot(type: 'residency' | 'submitted') {
  let trackedBytes = 0;
  for (const bytes of tracked.values()) {
    trackedBytes += bytes;
  }
  return {
    type,
    ...residency?.diagnostics,
    trackedBytes,
    trackedCount: tracked.size,
    draws: lastDraws,
    frameSerial: backend.frameSubmissionSerial,
    bufferCount: backend.bufferCount,
    textureCount: backend.textureCount,
    resource: installMetrics,
    rootSubmits,
    installMs: resourceReady === 0 ? 0 : performance.now() - resourceReady,
    workerMs: installStarted === 0 ? 0 : performance.now() - installStarted,
  };
}

async function initialize(canvas: OffscreenCanvas): Promise<void> {
  child = new Worker('/resourceWorker.js', { type: 'module' });
  resourceClosed = new Promise((resolve, reject) => {
    child.onmessage = ({ data }) => {
      if (data.type === 'closed') {
        resolve(data.metadata);
      } else if (data.type === 'failure') {
        failure(data.message);
        reject(new Error(data.message));
      }
    };
    child.onerror = (event) => reject(new Error(event.message));
  });
  const channel = new MessageChannel();
  const ready = ResourceClient.connect(channel.port1, { publication: { maxPending: 8 } });
  child.postMessage(
    { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, maximumInFlight: 2, port: channel.port2 },
    [channel.port2]
  );
  resources = await ready;
  scene = new Scene(
    [...background],
    { shouldAnimate: false },
    { projection: { kind: 'perspective', fov: Math.PI / 3, near: 0.1, far: 10000 } },
    canvas.width,
    canvas.height
  );
  backend = await WebGPUBackend.create(
    canvas,
    { width: canvas.width, height: canvas.height, clearColor: [...background] },
    scene.backgroundColor
  );
  backend.device.addEventListener('uncapturederror', (event) => failure(event.error.message));
  const createBuffer = backend.createBufferResource.bind(backend);
  backend.createBufferResource = (descriptor) => {
    const buffer = createBuffer(descriptor);
    tracked.set(buffer, buffer.size);
    return buffer;
  };
  const releaseBuffer = backend.releaseBufferResource.bind(backend);
  backend.releaseBufferResource = (buffer) => {
    releaseBuffer(buffer);
    tracked.delete(buffer);
  };
  const submitWork = backend.submitTextureWork.bind(backend);
  backend.submitTextureWork = (encoder) => {
    submitWork(encoder);
    rootSubmits++;
  };
  tasks = new FrameTasksRuntime(scene, { sendMainFrameSignal() {} });
  const pipeline = new FramePipeline(backend, scene, tasks, resources, {
    prepareFrame(camera, view = camera.frameView) {
      const draws = residency?.prepareFrame(camera, view) ?? emptyDraws;
      lastDraws = draws.length;
      return draws;
    },
  });
  const render = pipeline.render.bind(pipeline);
  pipeline.render = (timestamp) => {
    const serial = backend.frameSubmissionSerial;
    render(timestamp);
    if (backend.frameSubmissionSerial === serial) {
      return;
    }
    if (serial === 0) {
      const { vendor, architecture, device } = backend.adapterInfo;
      scope.postMessage({
        type: 'ready',
        adapter: { vendor, architecture, device },
        width: canvas.width,
        height: canvas.height,
      });
    }
    const adopted = residency?.diagnostics.adoptions ?? 0;
    if (lastDraws !== 0 && adopted !== publication) {
      publication = adopted;
      scope.postMessage(snapshot('submitted'));
    }
  };
  scheduler = new FrameScheduler(pipeline, { reportFrameError: failure }, scope, 240);
  scheduler.start();
}

function readTile(url: string): Promise<PreparedPacket> {
  const channel = new MessageChannel();
  return new Promise((resolve, reject) => {
    channel.port1.onmessage = ({ data }) => {
      channel.port1.close();
      if (data.type === 'tile') {
        resolve(data);
      } else {
        reject(new Error(data.message));
      }
    };
    child.postMessage({ type: 'loadTile', url, port: channel.port2 }, [channel.port2]);
  });
}

async function load(
  url: string,
  bounds: readonly [number, number, number, number],
  shared: boolean
): Promise<void> {
  let first: PreparedPacket | undefined = await readTile(url);
  const { buffer } = first;
  const words = new Uint32Array(buffer);
  const floats = new Float32Array(buffer);
  const doubles = new Float64Array(buffer);
  const enu = FixedFrameTransforms.eastNorthUpToFixedFrame(
    new Cartesian3(doubles[2], doubles[3], doubles[4])
  );
  const local = new Cartesian3(bounds[0], bounds[1], bounds[2]);
  const focus = Matrix4.multiplyByPoint(enu, local, new Cartesian3());
  const up = Matrix4.multiplyByPointAsVector(enu, Cartesian3.UNIT_Z, new Cartesian3());
  const lateral = new Cartesian3(-420 * Math.sin(angle), 420 * Math.cos(angle), 0);
  const translation = Matrix4.multiplyByPointAsVector(enu, lateral, new Cartesian3());
  const spheres = [new BoundingSphere(focus, bounds[3])];
  const base: TileComponent[] = [];
  const placements = [base];
  if (shared) {
    spheres.push(new BoundingSphere(Cartesian3.add(focus, translation, new Cartesian3()), bounds[3]));
    placements.push([]);
  }

  const refs = sectionWord(words, Slot.references);
  const materials = sectionWord(words, Slot.material);
  const count = sectionCount(words, Slot.instance);
  let row = sectionWord(words, Slot.instance);
  for (let index = 0; index < count; index++, row += 28) {
    const geometry = words[row + 2]!;
    const a = row / 2 + 2;
    const matrix = Matrix4.fromRowMajorArray([
      doubles[a]!,
      doubles[a + 1]!,
      doubles[a + 2]!,
      doubles[a + 3]!,
      doubles[a + 4]!,
      doubles[a + 5]!,
      doubles[a + 6]!,
      doubles[a + 7]!,
      doubles[a + 8]!,
      doubles[a + 9]!,
      doubles[a + 10]!,
      doubles[a + 11]!,
      0,
      0,
      0,
      1,
    ]);
    Matrix4.multiply(enu, matrix, matrix);
    if (first.geometries[geometry]!.kind === 'glass') {
      Matrix4.multiplyByUniformScale(matrix, doubles[5]!, matrix);
    }
    const material = materials + words[refs + words[row + 3]!]! * 8;
    const flags = words[material]!;
    const component = {
      geometry,
      matrix,
      color: Array.from(floats.subarray(material + 4, material + 8)),
      doubleSided: (flags & 4) !== 0,
      blend: (flags & 3) === 2,
    };
    base.push(component);
    if (shared) {
      const shifted = Matrix4.getTranslation(matrix, new Cartesian3());
      Cartesian3.add(shifted, translation, shifted);
      placements[1]!.push({ ...component, matrix: Matrix4.setTranslation(matrix, shifted, new Matrix4()) });
    }
  }

  setPose = (pose) => {
    const target = Cartesian3.clone(local);
    const d = pose === 'both' ? 900 : distance;
    if (pose === 'both') {
      Cartesian3.add(target, Cartesian3.multiplyByScalar(lateral, 0.5, new Cartesian3()), target);
    }
    const destination = new Cartesian3(
      target.x + Math.cos(angle) * d,
      target.y + Math.sin(angle) * d,
      target.z
    );
    Matrix4.multiplyByPoint(enu, destination, destination);
    Matrix4.multiplyByPoint(enu, target, target);
    const direction = Cartesian3.normalize(
      Cartesian3.subtract(target, destination, new Cartesian3()),
      new Cartesian3()
    );
    if (pose === 'outside') {
      Cartesian3.negate(direction, direction);
    }
    scene.camera.setView({ destination, orientation: { direction, up } });
  };
  residency = new TileGpuResidency(
    spheres,
    async (signal) => {
      installStarted = performance.now();
      const packet = first ?? (await readTile(url));
      first = undefined;
      signal.throwIfAborted();
      installMetrics = packet.metrics;
      resourceReady = performance.now();
      const tile = await installTile(backend, packet.geometries, placements, signal);
      if (holdPublication && !signal.aborted) {
        holdPublication = false;
        const canceled = new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true })
        );
        scope.postMessage({ type: 'publicationHeld' });
        await canceled;
      }
      return tile;
    },
    failure
  );
  setPose(shared ? 'both' : 'primary');
}

async function close(): Promise<void> {
  scheduler.destroy();
  await residency?.destroy();
  tasks.destroy();
  scene.destroy();
  resources.destroy();
  const metadata = await resourceClosed;
  backend.destroy();
  scope.postMessage({
    type: 'closed',
    buffers: backend.bufferCount,
    textures: backend.textureCount,
    metadata,
  });
  scope.close();
}

scope.onmessage = ({ data }) => {
  switch (data.type) {
    case 'sampleMemory':
      scope.postMessage(snapshot('residency'));
      return;
    case 'lookAway':
      setPose('outside');
      return;
    case 'measure':
      setPose('primary');
      return;
    case 'holdPublication':
      holdPublication = true;
      return;
    case 'initialize':
      void initialize(data.canvas).catch(failure);
      return;
    case 'load':
      void load(data.url, data.bounds, data.shared === true).catch(failure);
      return;
    case 'close':
      void close().catch(failure);
  }
};
