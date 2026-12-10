import * as fixture from '../imageryBatchReplay/runtimeWorker.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { ImagerySurfaceDraw } from '../../../src/render/globe/imagery/ImagerySurfaceDraw.js';
import { SceneGpuTimestampWindow } from '../shared/SceneGpuTimestampWindow.js';
export {
  prepareFixture,
  selectPhase,
  inspectState,
  releaseFixture,
} from '../imageryBatchReplay/runtimeWorker.js';

const create = WebGPUBackend.create;
const render = FramePipeline.prototype.render;
const createImagery = ImagerySurfaceDraw.create;
let backend: WebGPUBackend;
let probe: SceneGpuTimestampWindow;
let program: ImagerySurfaceDraw;

/** Admit timestamp-query at cold device creation;preserve the original Scene Backend and ownership.
 * @param args Original Backend factory arguments.
 * @returns Original Backend with a test-only query observer.
 * @throws Original native failure or unsupported diagnostic capability.
 */
WebGPUBackend.create = async function (...args: Parameters<typeof create>) {
  const request = GPUAdapter.prototype.requestDevice;
  /** The diagnostic requires real hardware queries and has no CPU-time fallback. */
  GPUAdapter.prototype.requestDevice = function (descriptor) {
    if (!this.features.has('timestamp-query')) {
      throw new Error('GPU cost diagnostic requires timestamp-query');
    }
    const features = new Set(descriptor?.requiredFeatures ?? []);
    features.add('timestamp-query');
    return request.call(this, { ...descriptor, requiredFeatures: [...features] });
  };
  try {
    backend = await create.apply(this, args);
  } finally {
    GPUAdapter.prototype.requestDevice = request;
  }
  probe = new SceneGpuTimestampWindow(backend.device);
  backend.device.addEventListener('uncapturederror', (event) => probe.abort(new Error(event.error.message)));
  const destroy = backend.destroy.bind(backend);
  /** Retire the bounded query resources before the original Backend. */
  backend.destroy = () => {
    probe.destroy();
    destroy();
  };
  return backend;
};
/** Observe the actual producer for one cold full-screen matrix edit.
 * @param args Original producer factory arguments.
 * @returns Original renderer.
 * @throws Original preparation failure.
 */
ImagerySurfaceDraw.create = async function (...args: Parameters<typeof createImagery>) {
  program = await createImagery.apply(this, args);
  return program;
};
/** Measure only normal Worker-rAF-driven Scene frames.
 * @param timestamp Native Worker rAF time.
 * @returns No value;records the original render call.
 * @throws Original render failure.
 */
FramePipeline.prototype.render = function (timestamp: number) {
  const before = backend.frameSubmissionSerial;
  probe.beforeFrame(before);
  try {
    render.call(this, timestamp);
    probe.afterFrame(timestamp, before, backend.frameSubmissionSerial);
  } catch (error) {
    probe.abort(error);
    throw error;
  }
};

/** Expand fixture geometry to the actual physical drawingBuffer without changing any sampling or layer inputs.
 * @returns Actual dimensions and number of shared producer matrices.
 * @throws Never after fixture preparation.
 */
export function setFullScreen() {
  const states = (program as unknown as { _states: Map<unknown, { values: { mvp: Float64Array } }> })._states;
  const matrices = new Set<Float64Array>();
  for (const state of states.values()) {
    matrices.add(state.values.mvp);
  }
  for (const mvp of matrices) {
    mvp[0] = 1;
    mvp[5] = 1;
  }
  const info = backend.adapterInfo;
  return {
    width: backend.width,
    height: backend.height,
    matrices: matrices.size,
    adapter: {
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
      isFallback: info.isFallbackAdapter,
    },
  };
}
/** Measure exactly64accepted frames after8native warmup frames.
 * @returns Original pass queries and frame counters.
 * @throws Original native/query failure.
 */
export function measure() {
  return probe.measure();
}
/** Restore test hooks before ordinary Viewer destruction.
 * @returns Actual Scene state after restoration.
 * @throws Original state inspection failure.
 */
export function finishDiagnostics() {
  probe.destroy();
  FramePipeline.prototype.render = render;
  WebGPUBackend.create = create;
  ImagerySurfaceDraw.create = createImagery;
  return fixture.finishDiagnostics();
}
