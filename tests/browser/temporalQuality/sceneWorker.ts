// Finite functional adapter for the frozen original quality test;all geometry/HDR/TAA pixels are actual production output.
import { Cartesian3 } from '@cesium/core';
import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { Scene } from '../../../src/render/scene/Scene.js';
import type { ModelCollection } from '../../../src/render/features/model/ModelCollection.js';
import type { NaturalEnvironment } from '../../../src/render/features/environment/NaturalEnvironment.js';
import type { TemporalSceneHistoryEntry } from '../../../src/render/features/temporalReconstruction/TemporalSceneHistory.js';
import type { SceneColorSnapshot } from '../../../src/render/gpu/SceneColorTarget.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { ModelSnapshot } from '../../../src/shared/protocol/ModelProtocol.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
interface NativeRecord {
  readonly temporal: TemporalSceneHistoryEntry | undefined;
  readonly hdr: { readonly _target: SceneColorSnapshot; readonly _storageCompensation: number };
  readonly hdrSettings: { readonly unreal: boolean };
}
interface Access {
  readonly _scene: Scene;
  readonly _models: ModelCollection;
  readonly _environment: Pick<
    NaturalEnvironment,
    'hdrSnapshot' | 'antiAliasingSnapshot' | 'resetAntiAliasingHistory'
  > & { readonly _current: NativeRecord };
  readonly _resources: ResourceClient;
}
interface PoseState {
  readonly modelMatrix: number[];
  readonly models: { readonly matrix: number[]; readonly show: boolean }[];
  readonly camera: { readonly position: Cartesian3; readonly direction: Cartesian3; readonly up: Cartesian3 };
}
interface PoseOptions {
  readonly modelMeters?: number;
  readonly cameraMeters?: number;
  readonly cut?: boolean;
  readonly show?: boolean;
  readonly motion?: boolean | string;
  readonly state?: PoseState;
}
interface CaptureOptions {
  readonly frames: number;
  readonly rgb?: boolean;
  readonly pose?: PoseOptions;
}
interface ImageState extends PoseState {
  readonly width: number;
  readonly height: number;
  readonly serial: number;
  readonly capturedAt: number;
  readonly inputProfile: string;
  readonly colorNormalization: number;
  readonly jitterIndex: number | null;
  readonly jitterUV: number[] | null;
  readonly red: number[];
  readonly rgb: number[] | undefined;
}
let backend: WebGPUBackend;
let base:
  | { matrix: number[]; position: Cartesian3; direction: Cartesian3; up: Cartesian3; right: Cartesian3 }
  | undefined;
let motion = 'none';
let step = 0;
let actorMotion = false;
let actorStep = 0;
let actors: number[][] | undefined;
let pending:
  | {
      frames: number;
      remaining: number;
      rgb: boolean;
      complete: (images: ImageState[]) => void;
      reject: (error: unknown) => void;
      samples: Promise<ImageState>[];
    }
  | undefined;
const errors: string[] = [];
const frame = FramePipeline.prototype.render;
const create = WebGPUBackend.create;
const runtime = new SceneWorkerRuntime(scope);
const access = runtime as unknown as Access;

/** Retain native frame stacks before the real runtime publishes its clone-safe error. */
const report = SceneWorkerRuntime.prototype.reportFrameError;
SceneWorkerRuntime.prototype.reportFrameError = function (error) {
  errors.push(error instanceof Error ? error.stack! : String(error));
  report.call(this, error);
};
/** Observe real device errors/final resources;no replacement resources or submission are introduced. */
WebGPUBackend.create = async function (...args: Parameters<typeof create>) {
  backend = await create.apply(this, args);
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const destroy = backend.destroy.bind(backend);
  backend.destroy = () => {
    destroy();
    scope.postMessage({
      __qualityFinal: true,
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

/** Apply the original sine trajectory before the real preparation/render transaction;capture only the requested accepted frames. */
FramePipeline.prototype.render = function (timestamp) {
  if (actorMotion) {
    const distance = Math.sin(actorStep++ * 0.16) * 5;
    _placeActor(0, distance);
    _placeActor(1, -distance);
  }
  if (motion !== 'none' && base !== undefined) {
    const distance = Math.sin(step++ * 0.16) * 5;
    if (motion === 'rigid') {
      _placeActor(0, distance);
    } else {
      _moveCamera(distance);
    }
  }
  const request = pending;
  const capture = request !== undefined && --request.frames === 0;
  let buffer: GPUBuffer | undefined;
  let image: Omit<ImageState, 'red' | 'rgb'> | undefined;
  let row = 0;
  if (capture) {
    backend.setFrameInspection({
      /** Copy the actual HDR result after display encoding and before the original queue.submit;history roles have not rotated yet. */ encode(
        encoder
      ) {
        const record = access._environment._current;
        const temporal = record.temporal;
        const target =
          temporal === undefined
            ? record.hdr._target
            : temporal.geometry.history.frames[temporal.geometry.history.readIndex === 0 ? 1 : 0].color;
        const normalization = record.hdrSettings.unreal ? record.hdr._storageCompensation : 1;
        row = Math.ceil((target.width * 16) / 256) * 256;
        buffer = backend.device.createBuffer({
          label: 'Finite quality readback',
          size: row * target.height,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        image = {
          ..._pose(),
          width: target.width,
          height: target.height,
          serial: backend.frameSubmissionSerial + 1,
          capturedAt: performance.now(),
          inputProfile: record.hdrSettings.unreal ? 'unreal' : 'cesium',
          colorNormalization: normalization,
          jitterIndex: temporal?.geometry.jitter.index ?? null,
          jitterUV: temporal === undefined ? null : Array.from(temporal.geometry.jitter.uv),
        };
        encoder.copyTextureToBuffer({ texture: target.texture }, { buffer, bytesPerRow: row }, [
          target.width,
          target.height,
        ]);
      },
      /** Acceptance stays with the real Backend and temporal owners. */ endFrame() {},
    });
  }
  try {
    frame.call(this, timestamp);
    if (capture) {
      request.samples.push(_read(buffer!, image!, row, request.rgb));
      if (--request.remaining === 0) {
        pending = undefined;
        void Promise.all(request.samples).then(request.complete, request.reject);
      } else {
        request.frames = 1;
      }
    }
  } catch (error) {
    buffer?.destroy();
    if (request !== undefined) {
      pending = undefined;
      request.reject(error);
    }
    throw error;
  } finally {
    if (capture) {
      backend.setFrameInspection(undefined);
    }
  }
};

/**
 * @private Read one already-submitted diagnostic copy and always release the finite map buffer.
 */
async function _read(
  buffer: GPUBuffer,
  image: Omit<ImageState, 'red' | 'rgb'>,
  row: number,
  rgb: boolean
): Promise<ImageState> {
  try {
    await buffer.mapAsync(GPUMapMode.READ);
    const pixels = new Float32Array(buffer.getMappedRange());
    const red = new Float32Array(image.width * image.height);
    const channels = rgb ? new Float32Array(image.width * image.height * 3) : undefined;
    for (let y = 0; y < image.height; y++) {
      for (let x = 0; x < image.width; x++) {
        const source = (y * row) / 4 + x * 4;
        const index = y * image.width + x;
        red[index] = pixels[source]! * image.colorNormalization;
        if (channels !== undefined) {
          for (let c = 0; c < 3; c++) {
            channels[index * 3 + c] = pixels[source + c]! * image.colorNormalization;
          }
        }
      }
    }
    return { ...image, red: Array.from(red), rgb: channels === undefined ? undefined : Array.from(channels) };
  } finally {
    buffer.destroy();
  }
}
/**
 * @private Snapshot only at an explicit captured frame;all matrices belong to real native model owners.
 */
function _pose(): PoseState {
  const camera = access._scene.camera;
  const models = _models();
  return {
    models: models.map((model) => ({ matrix: Array.from(model.modelMatrix), show: model.show })),
    modelMatrix: Array.from(models[0]!.modelMatrix),
    camera: {
      position: Cartesian3.clone(camera.positionWC),
      direction: Cartesian3.clone(camera.directionWC),
      up: Cartesian3.clone(camera.upWC),
    },
  };
}
/**
 * @private Observe the actual public model identities created by the page.
 */
function _models(): ModelSnapshot[] {
  const collection = access._models as unknown as { _instances: Map<number, unknown> };
  return [...collection._instances.keys()].map((id) => access._models.inspect(id));
}
/**
 * @private Apply the original base translation through the actual native collection transform entry.
 */
function _placeActor(index: number, offset: number): void {
  const matrix = Array.from(actors?.[index] ?? base!.matrix);
  matrix[12]! += base!.right.x * offset;
  matrix[13]! += base!.right.y * offset;
  matrix[14]! += base!.right.z * offset;
  access._models.configure(_models()[index]!.id, { modelMatrix: matrix });
}
/**
 * @private Preserve the original captured direction/up while moving sideways in world metres.
 */
function _moveCamera(distance: number): void {
  access._scene.camera.setView({
    destination: {
      x: base!.position.x + base!.right.x * distance,
      y: base!.position.y + base!.right.y * distance,
      z: base!.position.z + base!.right.z * distance,
    },
    orientation: { direction: base!.direction, up: base!.up },
  });
}

/** Capture the original geographic model/camera once before the frozen scenarios.
 * @returns No value;only diagnostic base poses are retained.
 * @throws Native owner error.
 */
export function configureTemporalQuality(): void {
  const camera = access._scene.camera;
  base = {
    matrix: Array.from(_models()[0]!.modelMatrix),
    position: Cartesian3.clone(camera.positionWC),
    direction: Cartesian3.clone(camera.directionWC),
    up: Cartesian3.clone(camera.upWC),
    right: Cartesian3.clone(camera.rightWC),
  };
}
/** Apply the exact captured/offset pose at a functional boundary without manufacturing temporal validity.
 * @param options Original model/camera metre offsets,cut/hide and captured-pose restoration.
 * @returns No value;real model/camera/history owners process these changes.
 * @throws Native mutation error.
 */
export function setTemporalQualityPose(options: PoseOptions): void {
  motion = options.motion === true ? 'rigid' : options.motion === 'camera' ? 'camera' : 'none';
  step = 0;
  const models = _models();
  if (options.state !== undefined) {
    actorMotion = false;
    for (let index = 0; index < options.state.models.length; index++) {
      const saved = options.state.models[index]!;
      access._models.configure(models[index]!.id, { modelMatrix: saved.matrix, show: saved.show });
    }
    access._models.configure(models[0]!.id, { modelMatrix: options.state.modelMatrix });
    access._scene.camera.setView({
      destination: options.state.camera.position,
      orientation: { direction: options.state.camera.direction, up: options.state.camera.up },
    });
  } else {
    _placeActor(0, options.modelMeters ?? 0);
    _moveCamera(options.cameraMeters ?? 0);
  }
  access._models.configure(models[0]!.id, { show: options.show ?? true });
  if (options.cut) {
    access._environment.resetAntiAliasingHistory();
  }
}
/** Queue one future accepted native frame capture;this never drives a frame.
 * @param options Original accepted frame count and optional exact pose/RGB request.
 * @returns Real HDR readback plus its submitted pose.
 * @throws Mutation/native readback error.
 */
export function captureNextTemporalQuality(options: CaptureOptions): Promise<ImageState> {
  if (options.pose !== undefined) {
    setTemporalQualityPose(options.pose);
  }
  return new Promise((complete, reject) => {
    pending = {
      frames: options.frames,
      remaining: 1,
      rgb: options.rgb === true,
      complete: (images) => complete(images[0]!),
      reject,
      samples: [],
    };
  });
}
/**
 * @returns Eight consecutive accepted real HDR captures with their exact jitter phases.
 * @throws Native capture error.
 */
export function captureTemporalQualityCycle(): Promise<ImageState[]> {
  return new Promise((complete, reject) => {
    pending = { frames: 1, remaining: 8, rgb: false, complete, reject, samples: [] };
  });
}
/** Load the original blue glTF foreground panel as a second actual native model,not an overlay substitute.
 * @returns Readiness after the native Resource/model owner publishes real geometry.
 * @throws Actual source/preparation error.
 */
export async function configureTemporalActors(): Promise<void> {
  setTemporalQualityPose({ show: true, modelMeters: 0, cameraMeters: 0 });
  Object.assign(access._scene.backgroundColor, { r: 0.08, g: 0.16, b: 0.24, a: 1 });
  const front = Array.from(base!.matrix);
  front[12]! -= base!.direction.x * 3;
  front[13]! -= base!.direction.y * 3;
  front[14]! -= base!.direction.z * 3;
  const collection = access._models as unknown as { _instances: Map<number, unknown> };
  const id = Math.max(...collection._instances.keys()) + 1;
  access._models.create(id, {
    source: { url: new URL('/tests/browser/temporalQuality/fixtures/front.gltf', scope.location.href).href },
    modelMatrix: front,
    scale: _models()[0]!.scale,
    show: true,
    heightReference: 0,
  });
  await new Promise<void>((complete, reject) => {
    /** Observe readiness on existing Worker rAF without rendering or waiting for GPU-idle. */ function check() {
      const model = access._models.inspect(id);
      if (model.status === 'ready') {
        complete();
        return;
      }
      if (model.status === 'failed') {
        reject(new Error(model.error?.message));
        return;
      }
      scope.requestAnimationFrame(check);
    }
    scope.requestAnimationFrame(check);
  });
  actors = [Array.from(base!.matrix), front];
  setTemporalActorPose({ first: 0, second: 0 });
}
/**
 * @param options Original lateral offsets or opposite sine-motion flag.
 * @returns No value;both native models remain visible.
 * @throws Native model owner error.
 */
export function setTemporalActorPose(options: {
  readonly first?: number;
  readonly second?: number;
  readonly moving?: boolean;
}): void {
  motion = 'none';
  actorMotion = options.moving === true;
  actorStep = 0;
  _placeActor(0, options.first ?? 0);
  _placeActor(1, options.second ?? 0);
  for (const model of _models()) {
    access._models.configure(model.id, { show: true });
  }
}
/**
 * @returns Actual readiness/errors for finite host diagnostics,never used by production scheduling.
 */
export function getTemporalQualityState() {
  return {
    hdr: access._environment?.hdrSnapshot(),
    antiAliasing: access._environment?.antiAliasingSnapshot(),
    models: access._models === undefined ? [] : _models(),
    errors: [...errors],
  };
}
/** Preserve the complete production protocol;only direct finite module exports above supply test control. */
scope.onmessage = (event) => {
  void runtime.handleMessage(event.data);
};
