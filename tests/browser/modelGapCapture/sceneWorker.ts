import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { ModelGapRecorder } from './ModelGapRecorder.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const recorder = new ModelGapRecorder();
const nativeRaf = scope.requestAnimationFrame;
const nativeSubmit = GPUQueue.prototype.submit;
const create = WebGPUBackend.create;
const render = FramePipeline.prototype.render;
const callbacks = new WeakMap<FrameRequestCallback, FrameRequestCallback>();
const errors: string[] = [];
let backend: WebGPUBackend;
let resolveCapture: (() => void) | undefined;
let rejectCapture: ((error: Error) => void) | undefined;

/** Resolve the one host waiter only after the row and trace marker have settled.
 * @returns No value.
 */
function _finish(): void {
  performance.mark('mapzeta.modelGap.end', { startTime: recorder.ended });
  const resolve = resolveCapture;
  resolveCapture = undefined;
  rejectCapture = undefined;
  resolve?.();
}
/** Preserve a real failure and stop only observation; production owns GPU/frame cleanup.
 * @param error Actual native/frame failure.
 * @returns No value.
 */
function _fail(error: Error): void {
  errors.push(error.message);
  if (!recorder.recording) {
    return;
  }
  recorder.stop(performance.now(), 'interrupted');
  const reject = rejectCapture;
  _finish();
  reject?.(error);
}

/** Record actual callback and next-request boundaries with one retained wrapper per callback.
 * @param callback Original native consumer.
 * @returns Native request ID.
 * @throws Original native errors.
 */
scope.requestAnimationFrame = function (callback: FrameRequestCallback): number {
  let wrapped = callbacks.get(callback);
  if (wrapped === undefined) {
    /** Native delivery invokes the original scheduler exactly once and records its real return. */
    wrapped = (timestamp) => {
      if (!recorder.recording) {
        callback(timestamp);
        return;
      }
      recorder.begin(timestamp, performance.now(), backend.frameSubmissionSerial);
      try {
        callback(timestamp);
      } finally {
        const outcome = recorder.end(performance.now(), backend.frameSubmissionSerial);
        if (outcome === 1) {
          performance.mark('mapzeta.modelGap.event', { startTime: recorder.eventNext });
        } else if (outcome === 2) {
          _finish();
        }
      }
    };
    callbacks.set(callback, wrapped);
  }
  const b = recorder.base;
  if (b >= 0) {
    recorder.values[b + 7] = performance.now();
  }
  try {
    return nativeRaf.call(scope, wrapped);
  } finally {
    if (b >= 0) {
      recorder.values[b + 8] = performance.now();
    }
  }
};

/** Time only the original synchronous native submit call,including failures.
 * @param buffers Original one-shot command buffers.
 * @returns No value.
 * @throws Original native errors.
 */
GPUQueue.prototype.submit = function (buffers: Iterable<GPUCommandBuffer>): undefined {
  const b = recorder.base;
  if (b >= 0) {
    recorder.values[b + 3] = performance.now();
  }
  try {
    nativeSubmit.call(this, buffers);
  } finally {
    if (b >= 0) {
      recorder.values[b + 4] = performance.now();
    }
  }
};

/** Enclose the actual product pipeline,including task/camera work and settlement.
 * @param timestamp Original rAF argument.
 * @returns No value.
 * @throws Original product error after retaining it.
 */
FramePipeline.prototype.render = function (timestamp: number): void {
  const b = recorder.base;
  if (b >= 0) {
    recorder.values[b + 2] = performance.now();
  }
  try {
    render.call(this, timestamp);
  } catch (error) {
    _fail(error instanceof Error ? error : new Error(String(error)));
    throw error;
  } finally {
    if (b >= 0) {
      recorder.values[b + 6] = performance.now();
    }
  }
};

/** Keep the real backend and observe its normal final resource retirement.
 * @param args Original admitted factory arguments.
 * @returns Actual backend.
 * @throws Original native initialization failure.
 */
WebGPUBackend.create = async function (...args: Parameters<typeof create>): Promise<WebGPUBackend> {
  backend = await create.apply(this, args);
  backend.device.addEventListener('uncapturederror', (event) => {
    _fail(new Error(event.error.message));
  });
  const destroy = backend.destroy.bind(backend);
  /** Preserve the ordinary destruction order and export only final counters. */
  backend.destroy = () => {
    destroy();
    const resources = (runtime as unknown as { _resources: ResourceClient })._resources;
    scope.postMessage({
      __performanceFinal: true,
      state: {
        textures: backend.textureCount,
        buffers: backend.bufferCount,
        registry: backend.resources.resourceCount,
        requests: resources.diagnostics.pending,
        errors: [...errors],
      },
    });
  };
  return backend;
};
const runtime = new SceneWorkerRuntime(scope);
/** Forward the complete production protocol to the original Scene runtime;observation adds no command handler. */
scope.onmessage = (event) => {
  void runtime.handleMessage(event.data);
};

/** Arm the sole finite window after prehistory is present.
 * @param durationMs Host-admitted maximum duration.
 * @returns Settles after first qualifying gap plus two callbacks,or deadline.
 * @throws On actual frame/native errors or reentry.
 */
export function armGapCapture(durationMs: number): Promise<void> {
  recorder.arm(performance.now(), durationMs);
  performance.mark('mapzeta.modelGap.start', { startTime: recorder.start });
  return new Promise((resolve, reject) => {
    resolveCapture = resolve;
    rejectCapture = reject;
  });
}
/** Stop only the observer after a host timeout.
 * @returns No value;product frames continue.
 */
export function stopGapCapture(): void {
  if (!recorder.recording) {
    return;
  }
  recorder.stop(performance.now(), 'interrupted');
  _finish();
}
/** Export stopped numeric data and actual native identity.
 * @returns Recorder rows,adapter and real resource/error boundaries.
 * @throws While recording or before actual initialization.
 */
export function exportGapCapture() {
  const info = backend.adapterInfo;
  const resources = (runtime as unknown as { _resources: ResourceClient })._resources;
  return {
    ...recorder.snapshot(),
    timeOrigin: performance.timeOrigin,
    adapter: {
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
    },
    resources: {
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      registry: backend.resources.resourceCount,
      requests: resources.diagnostics.pending,
    },
    errors: [...errors],
    objectTypesObserved: false,
  };
}
