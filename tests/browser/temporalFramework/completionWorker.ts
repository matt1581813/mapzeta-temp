import { Cartesian3, Cartesian4, Matrix4 } from '@cesium/core';
import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { TemporalHistory } from '../../../src/render/features/temporalReconstruction/TemporalHistory.js';
import { TemporalFrameState } from '../../../src/render/features/temporalReconstruction/TemporalFrameState.js';
import { ModelSourceLoader } from '../../../src/render/resources/ModelSourceLoader.js';
import { PostProcessColorPass } from '../../../src/render/features/postProcess/PostProcessColorPass.js';
import { HdrDisplayConsumer } from '../../../src/render/features/postProcess/hdr/HdrDisplayConsumer.js';
import { UnrealSdrOutputPass } from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrOutputPass.js';
import type { TemporalSceneHistoryEntry } from '../../../src/render/features/temporalReconstruction/TemporalSceneHistory.js';
import type {
  TemporalGeometry,
  TemporalIndexedDraw,
} from '../../../src/render/features/temporalReconstruction/TemporalGeometry.js';
import type { Scene } from '../../../src/render/scene/Scene.js';
import type { ModelCollection } from '../../../src/render/features/model/ModelCollection.js';
import type { NaturalEnvironment } from '../../../src/render/features/environment/NaturalEnvironment.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { SceneColorSnapshot } from '../../../src/render/gpu/SceneColorTarget.js';

interface Access {
  _scene: Scene;
  _models: Pick<ModelCollection, 'configure' | 'inspect'> & {
    _instances: Map<number, { draws: { world: Matrix4; command: { temporal?: TemporalIndexedDraw } }[] }>;
  };
  _resources: ResourceClient;
  _environment: Pick<
    NaturalEnvironment,
    'hdrSnapshot' | 'antiAliasingSnapshot' | 'resetAntiAliasingHistory'
  > & {
    _temporal?: { _entries: Set<TemporalSceneHistoryEntry> };
    _current: {
      temporal?: TemporalSceneHistoryEntry;
      hdr: {
        _target: SceneColorSnapshot;
        settings: { unreal: boolean };
        _unrealDisplay?: { _ditherOffset: number };
      };
    };
  };
}
interface Gate {
  kind: 'fail' | 'hold';
  entered: boolean;
  released: boolean;
  before: unknown;
  enteredState?: unknown;
  candidate: TemporalGeometry | undefined;
  resume: () => void;
  wait: Promise<void>;
}
interface Target {
  hdr: 'cesium' | 'unreal';
  aa: 'off' | 'taa';
  width: number;
  height: number;
  generation?: number;
}
interface Shot {
  label: string;
  target?: Target;
  complete: (value: unknown) => void;
  reject: (error: unknown) => void;
}
interface Sequence {
  mode: 'timeline' | 'still';
  step: number;
  end: number;
  captures: Promise<unknown>[];
  steps: Set<number>;
  complete: (value: unknown) => void;
  reject: (error: unknown) => void;
}
const scope = self as unknown as DedicatedWorkerGlobalScope;
const runtime = new SceneWorkerRuntime(scope);
const access = runtime as unknown as Access;
const errors: string[] = [];
const counts = {
  textures: 0,
  views: 0,
  groups: 0,
  buffers: 0,
  pipelines: 0,
  passes: 0,
  submits: 0,
  waits: 0,
};
let backend: WebGPUBackend;
let sequence: Sequence | undefined;
let shot: Shot | undefined;
let gate: Gate | undefined;
let fault:
  { kind: 'encode' | 'rejected' | 'accepted-observer'; complete: (value: unknown) => void } | undefined;
let visualTime: number | undefined;
let lastSubmitMs = 0;
let measurement:
  | {
      warmup: number;
      index: number;
      times: Float64Array;
      cpu: Float64Array;
      submit: Float64Array;
      before: typeof counts;
      complete: (value: unknown) => void;
    }
  | undefined;
let modelId = 0;
const edge = new Cartesian3();
let meshEdges: { a: Cartesian3; b: Cartesian3; faces: Cartesian3[][]; indices: number[] }[] = [];
let initialMatrix: number[] = [];
let initialPosition = new Cartesian3();
let initialRight = new Cartesian3();
const position = new Cartesian3();
const point = new Cartesian3();
const clip = new Cartesian4();
const matrix: number[] = [];
const expected = 'Intentional temporal framework completion';
const roiSize = 128;
const colorBytes = roiSize * roiSize * 16;
const totalBytes = roiSize * roiSize * 32;

const create = WebGPUBackend.create;
WebGPUBackend.create = async function (...args: Parameters<typeof create>) {
  backend = await create.apply(this, args);
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const device = backend.device;
  const createBuffer = device.createBuffer.bind(device);
  device.createBuffer = (descriptor) => {
    counts.buffers++;
    return createBuffer(descriptor);
  };
  const createGroup = device.createBindGroup.bind(device);
  device.createBindGroup = (descriptor) => {
    counts.groups++;
    return createGroup(descriptor);
  };
  const pipeline = device.createRenderPipelineAsync.bind(device);
  device.createRenderPipelineAsync = (descriptor) => {
    counts.pipelines++;
    return pipeline(descriptor);
  };
  const destroy = backend.destroy.bind(backend);
  backend.destroy = () => {
    const acceptedFrames = backend.frameSubmissionSerial;
    destroy();
    scope.postMessage({
      __temporalFrameworkFinal: true,
      state: {
        textures: backend.textureCount,
        buffers: backend.bufferCount,
        registry: backend.resources.resourceCount,
        requests: access._resources.diagnostics.pending,
        acceptedFrames,
        counts: { ...counts },
        errors: [...errors],
      },
    });
  };
  return backend;
};
const texture = WebGPUBackend.prototype.createTextureResource;
WebGPUBackend.prototype.createTextureResource = function (...args: Parameters<typeof texture>) {
  counts.textures++;
  return texture.apply(this, args);
};
const view = WebGPUBackend.prototype.createTextureView;
WebGPUBackend.prototype.createTextureView = function (...args: Parameters<typeof view>) {
  counts.views++;
  return view.apply(this, args);
};
const beginPass = GPUCommandEncoder.prototype.beginRenderPass;
GPUCommandEncoder.prototype.beginRenderPass = function (...args: Parameters<typeof beginPass>) {
  counts.passes++;
  return beginPass.apply(this, args);
};
const submit = GPUQueue.prototype.submit;
GPUQueue.prototype.submit = function (...args: Parameters<typeof submit>) {
  const start = performance.now();
  try {
    const result = submit.apply(this, args);
    counts.submits++;
    return result;
  } finally {
    lastSubmitMs = performance.now() - start;
  }
};
const done = GPUQueue.prototype.onSubmittedWorkDone;
GPUQueue.prototype.onSubmittedWorkDone = function () {
  counts.waits++;
  return done.call(this);
};

// Retain the small real mesh topology only for a diagnostic silhouette ROI, never as replacement rendering geometry.
const load = ModelSourceLoader.prototype.load;
ModelSourceLoader.prototype.load = function (...args: Parameters<typeof load>) {
  const operation = load.apply(this, args);
  return {
    ...operation,
    promise: operation.promise.then((asset) => {
      const geometry = asset.geometries[asset.draws[0]!.geometry]!;
      const edges = new Map<
        string,
        { a: Cartesian3; b: Cartesian3; faces: Cartesian3[][]; indices: number[] }
      >();
      for (let i = 0; i < geometry.indices.length; i += 3) {
        const triangle = [0, 1, 2].map((j) => {
          const vertex = geometry.indices[i + j]! * 3;
          return new Cartesian3(
            geometry.positions[vertex]!,
            geometry.positions[vertex + 1]!,
            geometry.positions[vertex + 2]!
          );
        });
        for (let j = 0; j < 3; j++) {
          const a = geometry.indices[i + j]!;
          const b = geometry.indices[i + ((j + 1) % 3)]!;
          const key = [triangle[j]!, triangle[(j + 1) % 3]!]
            .map((value) => [value.x, value.y, value.z].join(','))
            .sort()
            .join('/');
          const previous = edges.get(key);
          if (previous === undefined) {
            edges.set(key, {
              a: triangle[j]!,
              b: triangle[(j + 1) % 3]!,
              faces: [triangle],
              indices: [a, b],
            });
          } else {
            previous.faces.push(triangle);
          }
        }
      }
      meshEdges = [...edges.values()];
      return asset;
    }),
  };
};

// Delay/refuse only after actual native display preparation. HdrScenePasses/NaturalEnvironment perform all cleanup.
const prepare = PostProcessColorPass.prototype.prepare;
PostProcessColorPass.prototype.prepare = async function () {
  await prepare.call(this);
  const active = gate;
  if (
    active === undefined ||
    active.entered ||
    !(this instanceof HdrDisplayConsumer || this instanceof UnrealSdrOutputPass)
  ) {
    return;
  }
  active.entered = true;
  active.candidate = [...(access._environment._temporal?._entries ?? [])].find(
    (entry) => entry !== access._environment._current.temporal
  )?.geometry;
  active.enteredState = getState();
  if (active.kind === 'fail') {
    throw new Error(expected + ' preparation failure');
  }
  await active.wait;
  active.released = true;
};
const cesiumEncode = HdrDisplayConsumer.prototype.encode;
HdrDisplayConsumer.prototype.encode = function (...args: Parameters<typeof cesiumEncode>) {
  cesiumEncode.apply(this, args);
  if (fault?.kind === 'encode') {
    throw new Error(expected + ' encode');
  }
};
const unrealEncode = UnrealSdrOutputPass.prototype.encode;
UnrealSdrOutputPass.prototype.encode = function (...args: Parameters<typeof unrealEncode>) {
  unrealEncode.apply(this, args);
  if (fault?.kind === 'encode') {
    throw new Error(expected + ' encode');
  }
};
const endNative = WebGPUBackend.prototype.endNativeFrame;
WebGPUBackend.prototype.endNativeFrame = function () {
  if (fault?.kind === 'rejected') {
    throw new Error(expected + ' rejected');
  }
  endNative.call(this);
  if (fault?.kind === 'accepted-observer') {
    throw new Error(expected + ' accepted-observer');
  }
};
const beginHistory = TemporalHistory.prototype.beginFrame;
TemporalHistory.prototype.beginFrame = function (...args: Parameters<typeof beginHistory>) {
  if (visualTime !== undefined) {
    args[2] = visualTime;
  }
  return beginHistory.apply(this, args);
};
const capture = TemporalFrameState.prototype.capture;
TemporalFrameState.prototype.capture = function (...args: Parameters<typeof capture>) {
  const timestamp = args[0].timestamp;
  if (visualTime !== undefined) {
    args[0].timestamp = visualTime;
  }
  try {
    return capture.apply(this, args);
  } finally {
    args[0].timestamp = timestamp;
  }
};

/** Exact native owner snapshots only at finite fixture boundaries. */
export function getState() {
  const current = access._environment?._current;
  const geometry = current?.temporal?.geometry;
  const h = geometry?.history;
  const draw = modelId === 0 ? undefined : access._models._instances.get(modelId)?.draws[0]?.command.temporal;
  const state = current?.temporal?.state as unknown as
    { _previousProfile: unknown; _previousGamma: unknown; _previousDirections: Float64Array } | undefined;
  return {
    width: backend?.width,
    height: backend?.height,
    adapter:
      backend === undefined
        ? undefined
        : { vendor: backend.adapterInfo.vendor, architecture: backend.adapterInfo.architecture },
    hdr: access._environment?.hdrSnapshot(),
    aa: access._environment?.antiAliasingSnapshot(),
    serial: backend?.frameSubmissionSerial,
    history:
      h === undefined
        ? null
        : {
            id: h.id,
            serial: h.serial,
            role: h.readIndex,
            valid: h.valid,
            phase: geometry!.jitter.index,
            generation: h.generation,
            previousTime: h.previousTimestamp,
            previousExposure: h.previousExposureEV100,
            previousView: Array.from(h.previousView),
          },
    pose:
      draw === undefined
        ? null
        : {
            serial: draw.pose.serial,
            world: Array.from(draw.pose.previousWorld),
            materialSerial: draw.material.serial,
          },
    photometry:
      state === undefined
        ? null
        : {
            profile: state._previousProfile,
            gamma: state._previousGamma,
            directions: Array.from(state._previousDirections),
          },
    dither: current?.hdr._unrealDisplay?._ditherOffset,
    resources:
      backend === undefined
        ? undefined
        : {
            textures: backend.textureCount,
            buffers: backend.bufferCount,
            registry: backend.resources.resourceCount,
          },
    candidates: [...(access._environment?._temporal?._entries ?? [])].map((entry) => ({
      id: entry.geometry.history.id,
      serial: entry.geometry.history.serial,
      references: entry.references,
    })),
    counts: { ...counts },
    errors: [...errors],
  };
}

export function preparationState() {
  const candidate = gate?.candidate;
  return {
    kind: gate?.kind,
    entered: gate?.entered,
    released: gate?.released,
    before: gate?.before,
    enteredState: gate?.enteredState,
    candidate:
      candidate === undefined
        ? null
        : {
            id: candidate.history.id,
            serial: candidate.history.serial,
            phase: candidate.jitter.index,
            destroyed: (candidate as unknown as { _destroyed: boolean })._destroyed,
          },
    state: getState(),
  };
}
export function armPreparation(kind: Gate['kind']) {
  let resume!: () => void;
  const wait = new Promise<void>((complete) => {
    resume = complete;
  });
  gate = { kind, entered: false, released: false, before: getState(), candidate: undefined, resume, wait };
  return preparationState();
}
export function releasePreparation() {
  gate!.resume();
  return preparationState();
}
export function clearPreparation() {
  const result = preparationState();
  gate = undefined;
  return result;
}
export function checkFault(kind: NonNullable<typeof fault>['kind']): Promise<unknown> {
  return new Promise((complete) => {
    fault = { kind, complete };
  });
}
export function measureFrames(): Promise<unknown> {
  return new Promise((complete) => {
    measurement = {
      warmup: 8,
      index: 0,
      times: new Float64Array(32),
      cpu: new Float64Array(32),
      submit: new Float64Array(32),
      before: { ...counts },
      complete,
    };
  });
}

/** Request the first accepted frame whose actual adopted record matches the expected profile/AA/extent. */
export function captureAdoption(label: string, target: Target): Promise<unknown> {
  return new Promise((complete, reject) => {
    shot = { label, target, complete, reject };
  });
}

/** Known mesh edge drives the ROI; sequence/reset only controls numeric inputs, never the real rAF scheduler. */
export function captureSequence(id: number, mode: Sequence['mode'] = 'timeline'): Promise<unknown> {
  modelId = id;
  if (initialMatrix.length === 0) {
    initialMatrix = Array.from(access._models.inspect(id).modelMatrix);
    initialPosition = Cartesian3.clone(access._scene.camera.positionWC);
    initialRight = Cartesian3.clone(access._scene.camera.rightWC);
  }
  access._environment.resetAntiAliasingHistory();
  const display = access._environment._current.hdr._unrealDisplay;
  if (display !== undefined) {
    display._ditherOffset = 0;
  }
  const steps =
    mode === 'timeline'
      ? [
          ...Array.from({ length: 8 }, (_, i) => 16 + i),
          40,
          56,
          ...Array.from({ length: 9 }, (_, i) => 64 + i),
          79,
          95,
        ]
      : [0, 8];
  return new Promise((complete, reject) => {
    sequence = {
      mode,
      step: 0,
      end: mode === 'timeline' ? 95 : 8,
      steps: new Set(steps),
      captures: [],
      complete,
      reject,
    };
  });
}

function _matches(target: Target): boolean {
  const current = access._environment._current;
  return (
    backend.width === target.width &&
    backend.height === target.height &&
    (current.hdr.settings.unreal ? 'unreal' : 'cesium') === target.hdr &&
    (current.temporal === undefined ? 'off' : 'taa') === target.aa &&
    (target.generation === undefined || current.temporal!.geometry.history.generation >= target.generation)
  );
}
function _origin() {
  const draw = access._models._instances.get(modelId)!.draws[0]!;
  const selected = meshEdges.find((value) => {
    const facing = value.faces.map((face) => _facing(face, draw.world));
    return facing.length === 1 || (facing.some((value) => value > 0) && facing.some((value) => value < 0));
  })!;
  Cartesian3.midpoint(selected.a, selected.b, edge);
  Matrix4.multiplyByPoint(draw.world, edge, point);
  Matrix4.multiplyByVector(
    access._scene.camera.frameView.viewProjection,
    new Cartesian4(point.x, point.y, point.z, 1),
    clip
  );
  const x = ((clip.x / clip.w) * 0.5 + 0.5) * backend.width;
  const y = (0.5 - (clip.y / clip.w) * 0.5) * backend.height;
  return {
    x: Math.max(0, Math.min(backend.width - roiSize, Math.floor(x) - roiSize / 2)),
    y: Math.max(0, Math.min(backend.height - roiSize, Math.floor(y) - roiSize / 2)),
    edgePixel: [x, y],
    edgeLocal: [edge.x, edge.y, edge.z],
    edgeIndices: selected.indices,
    faceFacing: selected.faces.map((face) => _facing(face, draw.world)),
    drawWorld: Array.from(draw.world),
  };
}
function _facing(face: Cartesian3[], world: Matrix4): number {
  const a = Matrix4.multiplyByPoint(world, face[0]!, new Cartesian3());
  const b = Matrix4.multiplyByPoint(world, face[1]!, new Cartesian3());
  const c = Matrix4.multiplyByPoint(world, face[2]!, new Cartesian3());
  Cartesian3.subtract(b, a, b);
  Cartesian3.subtract(c, a, c);
  const normal = Cartesian3.cross(b, c, new Cartesian3());
  return Cartesian3.dot(normal, Cartesian3.subtract(access._scene.camera.positionWC, a, new Cartesian3()));
}
async function _save(png: Promise<Blob>, buffer: GPUBuffer, metadata: object, bytes: number) {
  try {
    await buffer.mapAsync(GPUMapMode.READ);
    const binary = new Blob([new Uint8Array(buffer.getMappedRange(), 0, bytes).slice().buffer]);
    const reader = new FileReaderSync();
    return { ...metadata, png: reader.readAsDataURL(await png), binary: reader.readAsDataURL(binary) };
  } finally {
    buffer.destroy();
  }
}

const render = FramePipeline.prototype.render;
FramePipeline.prototype.render = function (timestamp: number) {
  const run = sequence;
  const request = shot;
  const activeFault = fault;
  const beforeFault = activeFault === undefined ? undefined : getState();
  const sample = measurement;
  if (run !== undefined) {
    visualTime = 100000 + run.step * (1000 / 240);
    const offset = run.mode === 'timeline' ? Math.min(Math.max(run.step - 31, 0), 16) * 0.125 : 0;
    Cartesian3.multiplyByScalar(initialRight, offset, position);
    Cartesian3.add(initialPosition, position, position);
    access._scene.camera.positionForInput(position, false);
    const actor = run.mode === 'timeline' ? Math.min(Math.max(run.step - 47, 0), 16) * -0.18 : 0;
    for (let i = 0; i < 16; i++) {
      matrix[i] = initialMatrix[i]!;
    }
    matrix[12] = initialMatrix[12]! + initialRight.x * actor;
    matrix[13] = initialMatrix[13]! + initialRight.y * actor;
    matrix[14] = initialMatrix[14]! + initialRight.z * actor;
    access._models.configure(modelId, { modelMatrix: matrix });
  }
  const wantsCapture = request !== undefined || (run !== undefined && run.steps.has(run.step));
  let buffer: GPUBuffer | undefined;
  let captured = false;
  let origin: ReturnType<typeof _origin> | undefined;
  let hasHistory = false;
  if (wantsCapture) {
    backend.setFrameInspection({
      encode(encoder) {
        if (request?.target !== undefined && !_matches(request.target)) {
          return;
        }
        buffer = backend.device.createBuffer({
          size: totalBytes,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        const destination = buffer;
        const current = access._environment._current;
        const h = current.temporal?.geometry.history;
        hasHistory = h !== undefined;
        const output = h?.frames[h.readIndex === 0 ? 1 : 0];
        origin = _origin();
        const nativeOrigin = { x: origin.x, y: origin.y };
        encoder.copyTextureToBuffer(
          { texture: output?.color.texture ?? current.hdr._target.texture, origin: nativeOrigin },
          { buffer: destination, bytesPerRow: roiSize * 16 },
          [roiSize, roiSize]
        );
        if (h !== undefined) {
          encoder.copyTextureToBuffer(
            { texture: h.motion.texture, origin: nativeOrigin },
            { buffer: destination, offset: colorBytes, bytesPerRow: roiSize * 4 },
            [roiSize, roiSize]
          );
          encoder.copyTextureToBuffer(
            { texture: h.surface.texture, origin: nativeOrigin },
            { buffer: destination, offset: colorBytes + roiSize * roiSize * 4, bytesPerRow: roiSize * 8 },
            [roiSize, roiSize]
          );
          encoder.copyTextureToBuffer(
            { texture: output!.depth.texture, origin: nativeOrigin },
            { buffer: destination, offset: colorBytes + roiSize * roiSize * 12, bytesPerRow: roiSize * 4 },
            [roiSize, roiSize]
          );
        }
        captured = true;
      },
      endFrame() {},
    });
  }
  const serial = backend.frameSubmissionSerial;
  const start = performance.now();
  try {
    render.call(this, timestamp);
    if (backend.frameSubmissionSerial !== serial + 1) {
      throw new Error('Expected one real accepted native frame');
    }
    if (sample !== undefined) {
      if (sample.warmup > 0) {
        if (--sample.warmup === 0) {
          sample.before = { ...counts };
        }
      } else {
        sample.times[sample.index] = timestamp;
        sample.cpu[sample.index] = performance.now() - start;
        sample.submit[sample.index] = lastSubmitMs;
        if (++sample.index === 32) {
          measurement = undefined;
          sample.complete({
            times: Array.from(sample.times),
            cpu: Array.from(sample.cpu),
            submit: Array.from(sample.submit),
            before: sample.before,
            after: { ...counts },
            state: getState(),
          });
        }
      }
    }
    if (captured) {
      const metadata = {
        label: request?.label,
        step: run?.step,
        visualTime,
        nativeTimestamp: timestamp,
        origin,
        roiSize,
        hasHistory,
        ...getState(),
      };
      const canvas = (backend as unknown as { _canvas: OffscreenCanvas })._canvas;
      const saving = _save(
        canvas.convertToBlob({ type: 'image/png' }),
        buffer!,
        metadata,
        hasHistory ? totalBytes : colorBytes
      );
      buffer = undefined;
      if (request !== undefined) {
        shot = undefined;
        void saving.then(request.complete, request.reject);
      } else {
        run!.captures.push(saving);
        void saving.catch((error) => {
          if (sequence === run) {
            sequence = undefined;
            visualTime = undefined;
          }
          run!.reject(error);
        });
      }
    }
    if (run !== undefined) {
      if (run.step === run.end) {
        sequence = undefined;
        visualTime = undefined;
        access._environment.resetAntiAliasingHistory();
        void Promise.all(run.captures).then(run.complete, run.reject);
      } else {
        run.step++;
      }
    }
  } catch (error) {
    if (activeFault !== undefined && error instanceof Error && error.message.startsWith(expected)) {
      fault = undefined;
      activeFault.complete({
        kind: activeFault.kind,
        before: beforeFault,
        after: getState(),
        error: error.message,
      });
      return;
    }
    if (run !== undefined) {
      sequence = undefined;
      visualTime = undefined;
      run.reject(error);
    }
    if (request !== undefined) {
      shot = undefined;
      request.reject(error);
    }
    throw error;
  } finally {
    buffer?.destroy();
    if (wantsCapture) {
      backend.setFrameInspection(undefined);
    }
  }
};
scope.onmessage = (event) => {
  void runtime.handleMessage(event.data);
};
