import { Cartesian3, Ellipsoid } from '@cesium/core';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { Scene } from '../../../src/render/scene/Scene.js';
import { exportPerformance } from '../performance/sceneWorker.js';
export { finishStartupObservation, inspectPreparation } from '../performance/sceneWorker.js';

interface Position {
  readonly longitude: number;
  readonly latitude: number;
  readonly altitude: number;
}
interface UploadWindow {
  readonly name: string;
  readonly frames: number;
  readonly pose: Position;
  readonly delta?: Position;
}
interface BufferIdentity {
  readonly id: number;
  readonly label: string;
  readonly size: number;
  readonly usage: number;
  readonly firstUseStack: string | undefined;
}
const writeColumns = ['attempt', 'bufferId', 'destinationOffset', 'bytes', 'sourceByteOffset', 'at'] as const;
const frameColumns = [
  'attempt',
  'timestamp',
  'serialBefore',
  'serialAfter',
  'draws',
  'firstWrite',
  'writes',
] as const;
const maxWrites = 16384;
const maxFrames = 128;
const maxBuffers = 512;
const writes = new Float64Array(maxWrites * writeColumns.length);
const frames = new Float64Array(maxFrames * frameColumns.length);
const destination = new Cartesian3();
const view = { destination, orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 } };
const write = GPUQueue.prototype.writeBuffer;
const render = FramePipeline.prototype.render;
const before = FrameTasksRuntime.prototype.beforeFrame;
const draw = WebGPUBackend.prototype.draw;
let active = false;
let window: UploadWindow | undefined;
let writeCount = 0;
let frameCount = 0;
let submitted = 0;
let currentAttempt = 0;
let drawCount = 0;
let overflow = false;
let identities = new WeakMap<GPUBuffer, number>();
let buffers: BufferIdentity[] = [];
let resolveWindow: (() => void) | undefined;
let rejectWindow: ((error: unknown) => void) | undefined;

/** Record successful native uploads only;fixed rows contain no resource references or per-call JS records. */
GPUQueue.prototype.writeBuffer = function (
  this: GPUQueue,
  buffer: GPUBuffer,
  offset: GPUSize64,
  data: GPUAllowSharedBufferSource,
  dataOffset?: GPUSize64,
  size?: GPUSize64
): undefined {
  write.call(this, buffer, offset, data, dataOffset, size);
  if (!active) {
    return;
  }
  let id = identities.get(buffer);
  if (id === undefined) {
    if (buffers.length === maxBuffers) {
      overflow = true;
      return;
    }
    id = buffers.length + 1;
    identities.set(buffer, id);
    buffers.push({
      id,
      label: buffer.label,
      size: buffer.size,
      usage: buffer.usage,
      firstUseStack: new Error('First observed upload to this native buffer').stack,
    });
  }
  if (writeCount === maxWrites) {
    overflow = true;
    return;
  }
  // WebGPU typed-array offsets/sizes are elements;ArrayBuffer and DataView use bytes.
  const elementBytes = (data as { readonly BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT ?? 1;
  const sourceOffset = (dataOffset ?? 0) * elementBytes;
  const length = size === undefined ? data.byteLength - sourceOffset : size * elementBytes;
  const base = writeCount++ * writeColumns.length;
  writes[base] = currentAttempt;
  writes[base + 1] = id;
  writes[base + 2] = offset;
  writes[base + 3] = length;
  writes[base + 4] = sourceOffset;
  writes[base + 5] = performance.now();
};

/** Count the actual prepared packets supplied to the existing native Backend;no replacement draw path. */
WebGPUBackend.prototype.draw = function (this: WebGPUBackend, ...args: Parameters<typeof draw>): void {
  if (active && currentAttempt !== 0) {
    drawCount = args[0]?.length ?? 0;
  }
  draw.apply(this, args);
};

/** Move only inside the existing diagnostic frame task boundary,using retained geodetic/matrix inputs. */
FrameTasksRuntime.prototype.beforeFrame = function (this: FrameTasksRuntime, timestamp: number): void {
  if (active && window!.delta !== undefined) {
    const pose = window!.pose;
    const delta = window!.delta!;
    const ratio = (submitted + 1) / window!.frames;
    Cartesian3.fromDegrees(
      pose.longitude + delta.longitude * ratio,
      pose.latitude + delta.latitude * ratio,
      pose.altitude + delta.altitude * ratio,
      Ellipsoid.WGS84,
      destination
    );
    (this as unknown as { _scene: Scene })._scene.camera.setView(view);
  }
  before.call(this, timestamp);
};

/** Associate native uploads with the actual accepted Scene serial,retaining failed attempts without extra frames. */
FramePipeline.prototype.render = function (this: FramePipeline, timestamp: number): void {
  if (!active) {
    render.call(this, timestamp);
    return;
  }
  const backend = (this as unknown as { _backend: WebGPUBackend })._backend;
  const serial = backend.frameSubmissionSerial;
  const firstWrite = writeCount;
  const attempt = frameCount + 1;
  currentAttempt = attempt;
  drawCount = 0;
  try {
    render.call(this, timestamp);
  } catch (error) {
    active = false;
    rejectWindow?.(error);
    resolveWindow = undefined;
    rejectWindow = undefined;
    throw error;
  } finally {
    currentAttempt = 0;
    if (frameCount < maxFrames) {
      const base = frameCount++ * frameColumns.length;
      frames[base] = attempt;
      frames[base + 1] = timestamp;
      frames[base + 2] = serial;
      frames[base + 3] = backend.frameSubmissionSerial;
      frames[base + 4] = drawCount;
      frames[base + 5] = firstWrite;
      frames[base + 6] = writeCount - firstWrite;
    } else {
      overflow = true;
    }
  }
  if (backend.frameSubmissionSerial !== serial) {
    submitted++;
  }
  if (submitted === window!.frames) {
    active = false;
    const done = resolveWindow;
    resolveWindow = undefined;
    rejectWindow = undefined;
    done!();
  }
};

/** Arm one finite test window on subsequent real Worker rAF frames.
 * @param configuration Fixed name,at most64 accepted frames,geodetic starting pose,and optional per-window movement delta.
 * @returns Completion after exactly the requested native Scene submissions;no polling,timer or GPU wait.
 * @throws Error for overlapping/oversized diagnostics or actual Scene failure.
 */
export function recordUniformUploads(configuration: UploadWindow): Promise<void> {
  if (
    active ||
    !Number.isInteger(configuration.frames) ||
    configuration.frames < 1 ||
    configuration.frames > 64
  ) {
    throw new RangeError('A diagnostic requires one bounded nonoverlapping native-frame window.');
  }
  window = configuration;
  writeCount = 0;
  frameCount = 0;
  submitted = 0;
  currentAttempt = 0;
  overflow = false;
  identities = new WeakMap();
  buffers = [];
  active = true;
  return new Promise((resolve, reject) => {
    resolveWindow = resolve;
    rejectWindow = reject;
  });
}

/** Export numeric data after stopping;GPU objects remain weak identities and are never retained by the ledger.
 * @returns Actual window,frame/upload rows,buffer metadata and ordinary observer error/resource state.
 * @throws Error if called during a diagnostic window.
 */
export function exportUniformUploads() {
  if (active) {
    throw new Error('Stop the native-frame diagnostic before exporting.');
  }
  return {
    scope: 'Native upload attribution;not FPS/GC acceptance',
    configuration: window,
    submitted,
    overflow,
    writeColumns,
    frameColumns,
    writeCount,
    frameCount,
    writes: Array.from(writes.subarray(0, writeCount * writeColumns.length)),
    frames: Array.from(frames.subarray(0, frameCount * frameColumns.length)),
    buffers,
    numericBytes: writes.byteLength + frames.byteLength,
    ordinary: exportPerformance(),
  };
}
