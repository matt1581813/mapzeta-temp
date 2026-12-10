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
let program: ImagerySurfaceDraw | undefined;
/** Keep the production fixture/runtime owners;only request a native diagnostic capability at cold device admission. */
WebGPUBackend.create = async function (...args: Parameters<typeof create>) {
  const request = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = function (descriptor) {
    if (!this.features.has('timestamp-query')) {
      throw new Error('Coverage hardware lacks timestamp-query');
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
  backend.destroy = () => {
    probe.destroy();
    destroy();
  };
  return backend;
};
/** Observe the actual producer so cold fixture scale edits affect its original shared matrix,not a replacement renderer. */
ImagerySurfaceDraw.create = async function (...args: Parameters<typeof createImagery>) {
  const result = await createImagery.apply(this, args);
  program = result;
  return result;
};
/** The existing native rAF remains the only frame driver. */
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

/** Change only the controlled quad at an explicit cold case boundary;the original producer encodes its updated matrices. */
export function setProbeExtent(extent: number) {
  if (extent !== 64 && extent !== 512) {
    throw new RangeError('Coverage quad extent is outside the frozen cases');
  }
  const states = (program as unknown as { _states: Map<unknown, { values: { mvp: Float64Array } }> })._states;
  const matrices = new Set<Float64Array>();
  for (const state of states.values()) {
    matrices.add(state.values.mvp);
  }
  for (const mvp of matrices) {
    mvp[0] = extent / backend.width;
    mvp[5] = extent / backend.height;
  }
  return { extent, matrices: matrices.size };
}
/** Fixed-size pass timing on successful real Scene submissions. */
export function measure() {
  return probe.measure();
}
/** Restore layered observers from newest to oldest before ordinary Viewer destruction. */
export function finishDiagnostics() {
  probe.destroy();
  FramePipeline.prototype.render = render;
  WebGPUBackend.create = create;
  ImagerySurfaceDraw.create = createImagery;
  return fixture.finishDiagnostics();
}
