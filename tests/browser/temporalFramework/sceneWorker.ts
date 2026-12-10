import { Cartesian3 } from '@cesium/core';
import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { TemporalHistory } from '../../../src/render/features/temporalReconstruction/TemporalHistory.js';
import { TemporalFrameState } from '../../../src/render/features/temporalReconstruction/TemporalFrameState.js';
import type { TemporalSceneHistoryEntry } from '../../../src/render/features/temporalReconstruction/TemporalSceneHistory.js';
import type { Scene } from '../../../src/render/scene/Scene.js';
import type { ModelCollection } from '../../../src/render/features/model/ModelCollection.js';
import type { NaturalEnvironment } from '../../../src/render/features/environment/NaturalEnvironment.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { SceneColorSnapshot } from '../../../src/render/gpu/SceneColorTarget.js';

interface Access {
  readonly _scene: Scene;
  readonly _models: ModelCollection;
  readonly _resources: ResourceClient;
  readonly _environment: Pick<
    NaturalEnvironment,
    'hdrSnapshot' | 'antiAliasingSnapshot' | 'resetAntiAliasingHistory'
  > & {
    readonly _current: {
      readonly temporal: TemporalSceneHistoryEntry | undefined;
      readonly hdr: {
        readonly _target: SceneColorSnapshot;
        readonly _unrealDisplay: { _ditherOffset: number } | undefined;
      };
    };
  };
}

const scope = self as unknown as DedicatedWorkerGlobalScope;
const runtime = new SceneWorkerRuntime(scope);
const access = runtime as unknown as Access;
const errors: string[] = [];
const counts = { textures: 0, views: 0, groups: 0, passes: 0, submits: 0, waits: 0 };
let backend: WebGPUBackend;
let visualStep = -1;
let visualTime: number | undefined;
let lastSubmitMs = 0;
const base = new Cartesian3();
const right = new Cartesian3();
const position = new Cartesian3();
let modelId = 0;
let modelBase: number[] = [];
let modelMatrix: number[] = [];
let measure:
  | {
      remaining: number;
      warmup: number;
      index: number;
      timestamps: Float64Array;
      cpu: Float64Array;
      submit: Float64Array;
      start: typeof counts;
      complete: (value: unknown) => void;
    }
  | undefined;
let captureRun:
  | {
      complete: (value: unknown) => void;
      reject: (error: unknown) => void;
      captures: Promise<unknown>[];
    }
  | undefined;
let faultRun:
  | {
      kind: 'rejected' | 'accepted-observer';
      complete: (value: unknown) => void;
    }
  | undefined;
const captureSteps = new Set([16, 32, 48, 49, 56, 64]);
const expectedFault = 'Intentional temporal framework transaction fault';

const create = WebGPUBackend.create;
WebGPUBackend.create = async function (...args: Parameters<typeof create>) {
  backend = await create.apply(this, args);
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const destroy = backend.destroy.bind(backend);
  backend.destroy = () => {
    destroy();
    scope.postMessage({
      __temporalFrameworkFinal: true,
      state: {
        textures: backend.textureCount,
        buffers: backend.bufferCount,
        registry: backend.resources.resourceCount,
        requests: access._resources.diagnostics.pending,
        errors: [...errors],
      },
    });
  };
  return backend;
};

const createTexture = WebGPUBackend.prototype.createTextureResource;
WebGPUBackend.prototype.createTextureResource = function (...args: Parameters<typeof createTexture>) {
  counts.textures++;
  return createTexture.apply(this, args);
};
const createView = WebGPUBackend.prototype.createTextureView;
WebGPUBackend.prototype.createTextureView = function (...args: Parameters<typeof createView>) {
  counts.views++;
  return createView.apply(this, args);
};
const createGroup = WebGPUBackend.prototype.createBindGroup;
WebGPUBackend.prototype.createBindGroup = function (...args: Parameters<typeof createGroup>) {
  counts.groups++;
  return createGroup.apply(this, args);
};
const beginPass = GPUCommandEncoder.prototype.beginRenderPass;
GPUCommandEncoder.prototype.beginRenderPass = function (...args: Parameters<typeof beginPass>) {
  counts.passes++;
  return beginPass.apply(this, args);
};
const submit = GPUQueue.prototype.submit;
GPUQueue.prototype.submit = function (...args: Parameters<typeof submit>) {
  counts.submits++;
  const start = performance.now();
  try {
    return submit.apply(this, args);
  } finally {
    lastSubmitMs = performance.now() - start;
  }
};
const done = GPUQueue.prototype.onSubmittedWorkDone;
GPUQueue.prototype.onSubmittedWorkDone = function () {
  counts.waits++;
  return done.call(this);
};
const endNative = WebGPUBackend.prototype.endNativeFrame;
WebGPUBackend.prototype.endNativeFrame = function () {
  if (faultRun?.kind === 'rejected') {
    throw new Error(expectedFault);
  }
  endNative.call(this);
  if (faultRun?.kind === 'accepted-observer') {
    throw new Error(expectedFault);
  }
};

// Only the bounded visual fixture replays temporal numeric time. Scheduler and
// loading-budget timestamps remain native; the performance window never uses this.
const beginHistory = TemporalHistory.prototype.beginFrame;
TemporalHistory.prototype.beginFrame = function (...args: Parameters<typeof beginHistory>) {
  if (visualTime !== undefined) {
    args[2] = visualTime;
  }
  return beginHistory.apply(this, args);
};
const captureState = TemporalFrameState.prototype.capture;
TemporalFrameState.prototype.capture = function (...args: Parameters<typeof captureState>) {
  const originalTime = args[0].timestamp;
  if (visualTime !== undefined) {
    args[0].timestamp = visualTime;
  }
  try {
    return captureState.apply(this, args);
  } finally {
    args[0].timestamp = originalTime;
  }
};

const render = FramePipeline.prototype.render;
FramePipeline.prototype.render = function (timestamp: number): void {
  const sequence = captureRun;
  const sample = measure;
  const fault = faultRun;
  const beforeFault = fault === undefined ? undefined : getState();
  let readback: GPUBuffer | undefined;
  const step = visualStep;
  const capture = sequence !== undefined && captureSteps.has(step);
  if (sequence !== undefined) {
    visualTime = 100000 + step * (1000 / 240);
    const offset = step <= 16 ? 0 : Math.min(step - 16, 32) * 0.125;
    position.x = base.x + right.x * offset;
    position.y = base.y + right.y * offset;
    position.z = base.z + right.z * offset;
    access._scene.camera.positionForInput(position, false);
    const actor = step <= 32 ? 0 : Math.min(step - 32, 16) * -0.18;
    modelMatrix[12] = modelBase[12]! + right.x * actor;
    modelMatrix[13] = modelBase[13]! + right.y * actor;
    modelMatrix[14] = modelBase[14]! + right.z * actor;
    access._models.configure(modelId, { modelMatrix });
  }
  if (capture) {
    // 64x64 RGBA32F ROI is 64KiB, not a full-screen JS number array.
    readback = backend.device.createBuffer({
      size: 64 * 64 * 16,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const buffer = readback;
    backend.setFrameInspection({
      encode(encoder) {
        const record = access._environment._current;
        const history = record.temporal?.geometry.history;
        const target =
          history === undefined ? record.hdr._target : history.frames[history.readIndex === 0 ? 1 : 0].color;
        encoder.copyTextureToBuffer(
          {
            texture: target.texture,
            origin: { x: Math.floor(backend.width / 2) - 32, y: Math.floor(backend.height / 2) - 32 },
          },
          { buffer, bytesPerRow: 64 * 16 },
          [64, 64]
        );
      },
      endFrame() {},
    });
  }
  const serial = backend.frameSubmissionSerial;
  const start = performance.now();
  try {
    render.call(this, timestamp);
    const wall = performance.now() - start;
    if (backend.frameSubmissionSerial === serial) {
      throw new Error('Framework fixture expected an accepted native frame.');
    }
    if (sample !== undefined) {
      if (sample.warmup > 0) {
        sample.warmup--;
        if (sample.warmup === 0) {
          Object.assign(sample.start, counts);
        }
      } else {
        sample.timestamps[sample.index] = timestamp;
        sample.cpu[sample.index] = wall;
        sample.submit[sample.index++] = lastSubmitMs;
        if (--sample.remaining === 0) {
          measure = undefined;
          sample.complete({
            timestamps: Array.from(sample.timestamps),
            cpu: Array.from(sample.cpu),
            submit: Array.from(sample.submit),
            before: sample.start,
            after: { ...counts },
            state: getState(),
          });
        }
      }
    }
    if (sequence !== undefined) {
      if (capture) {
        const metadata = { step, visualTime, ...getState() };
        const canvas = (backend as unknown as { _canvas: OffscreenCanvas })._canvas;
        sequence.captures.push(_capture(canvas.convertToBlob({ type: 'image/png' }), readback!, metadata));
        readback = undefined;
      }
      if (step === 64) {
        captureRun = undefined;
        visualStep = -1;
        visualTime = undefined;
        access._environment.resetAntiAliasingHistory();
        void Promise.all(sequence.captures).then(sequence.complete, sequence.reject);
      } else {
        visualStep++;
      }
    }
  } catch (error) {
    readback?.destroy();
    if (fault !== undefined && error instanceof Error && error.message === expectedFault) {
      faultRun = undefined;
      fault.complete({
        kind: fault.kind,
        before: beforeFault,
        after: getState(),
        observedExpectedFault: true,
      });
      return;
    }
    if (sequence !== undefined) {
      captureRun = undefined;
      visualTime = undefined;
      sequence.reject(error);
    }
    throw error;
  } finally {
    if (capture) {
      backend.setFrameInspection(undefined);
    }
  }
};

async function _capture(png: Promise<Blob>, buffer: GPUBuffer, metadata: object) {
  try {
    await buffer.mapAsync(GPUMapMode.READ);
    const pixels = new Uint8Array(buffer.getMappedRange());
    const roi = new Blob([pixels.slice().buffer], { type: 'application/octet-stream' });
    const reader = new FileReaderSync();
    return { ...metadata, png: reader.readAsDataURL(await png), roi: reader.readAsDataURL(roi) };
  } finally {
    buffer.destroy();
  }
}

/** Host calls only at phase boundaries; no production protocol or frame observer RPC is added. */
export function getState() {
  const record = access._environment?._current;
  const history = record?.temporal?.geometry.history;
  return {
    width: backend?.width,
    height: backend?.height,
    adapter:
      backend === undefined
        ? undefined
        : {
            vendor: backend.adapterInfo.vendor,
            architecture: backend.adapterInfo.architecture,
            description: backend.adapterInfo.description,
          },
    hdr: access._environment?.hdrSnapshot(),
    aa: access._environment?.antiAliasingSnapshot(),
    serial: backend?.frameSubmissionSerial,
    history:
      history === undefined
        ? null
        : {
            id: history.id,
            serial: history.serial,
            role: history.readIndex,
            valid: history.valid,
            phase: record.temporal!.geometry.jitter.index,
          },
    errors: [...errors],
  };
}

export function measureFrames(): Promise<unknown> {
  return new Promise((complete) => {
    measure = {
      remaining: 32,
      warmup: 8,
      index: 0,
      timestamps: new Float64Array(32),
      cpu: new Float64Array(32),
      submit: new Float64Array(32),
      start: { ...counts },
      complete,
    };
  });
}

/** Only an explicit bounded lifecycle check arms this fault; normal/performance frames are unchanged. */
export function checkSubmissionFault(kind: 'rejected' | 'accepted-observer'): Promise<unknown> {
  return new Promise((complete) => {
    faultRun = { kind, complete };
  });
}

/** Replays camera/rigid poses and temporal inputs, using actual render math and accepted submissions. */
export function captureSequence(id: number): Promise<unknown> {
  modelId = id;
  modelBase = Array.from(access._models.inspect(id).modelMatrix);
  modelMatrix = modelBase.slice();
  Cartesian3.clone(access._scene.camera.positionWC, base);
  Cartesian3.clone(access._scene.camera.rightWC, right);
  access._environment.resetAntiAliasingHistory();
  const display = access._environment._current.hdr._unrealDisplay;
  if (display !== undefined) {
    display._ditherOffset = 0;
  }
  visualStep = 0;
  return new Promise((complete, reject) => {
    captureRun = { complete, reject, captures: [] };
  });
}

scope.onmessage = (event) => {
  void runtime.handleMessage(event.data);
};
