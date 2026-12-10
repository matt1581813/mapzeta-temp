/// <reference lib="webworker" />
import { measure as measureTrajectory } from './performanceSceneWorker.js';
import { GpuTimestampCapture, type TimestampPassToken } from '../shared/GpuTimestampCapture.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { FrameCadence } from '../../../src/render/runtime/FrameCadence.js';
import { ModelCollection } from '../../../src/render/features/model/ModelCollection.js';
import { NativeLodState } from '../../../src/render/features/virtualGeometry/NativeLodState.js';
import { TemporalGeometry } from '../../../src/render/features/temporalReconstruction/TemporalGeometry.js';
export { activateGpuOrbitTrial, auditGpuOrbitTrial, pauseGpuOrbitFeedback } from './MzttGpuOrbitTrial.js';

const cpuColumns = [
  'serial',
  'startMs',
  'elapsedMs',
  'modelMs',
  'lodMs',
  'scans',
  'cutChanges',
  'temporalMs',
  'drawMs',
];
const frameLimit = 8192;
const cpuRows = new Float64Array(frameLimit * cpuColumns.length);
const callbackRows = new Float64Array(frameLimit * 3);
const gpuFramesPerWindow = 64;
const windows = ['lateStatic', 'firstOrbit', 'laterOrbit'];
const marks: { name: string; elapsedMs: number }[] = [];
let callbackCount = 0;
let frameCount = 0;
let started = -1;
let modelMs = 0;
let lodMs = 0;
let scans = 0;
let cutChanges = 0;
let temporalMs = 0;
let drawMs = 0;
let active = false;
let rendering = false;
let gpuFrame = false;
let targetTimes: number[];
let captureCounts: number[];
let gpu: GpuTimestampCapture;
let backend: WebGPUBackend;

const request = GPUAdapter.prototype.requestDevice;
GPUAdapter.prototype.requestDevice = function (descriptor) {
  const requiredFeatures = new Set(descriptor?.requiredFeatures ?? []);
  if (this.features.has('timestamp-query')) {
    requiredFeatures.add('timestamp-query');
  }
  return request.call(this, { ...descriptor, requiredFeatures: [...requiredFeatures] });
};
const create = WebGPUBackend.create;
WebGPUBackend.create = async function (...args: Parameters<typeof create>) {
  backend = await create.apply(this, args);
  gpu = new GpuTimestampCapture(backend.device, {
    enabled: true,
    adapterSupported: backend.device.features.has('timestamp-query'),
  });
  return backend;
};

let pass: { encoder: GPUCommandEncoder; token: TimestampPassToken } | undefined;
function openPass(encoder: GPUCommandEncoder, kind: 'render' | 'compute', label: string | undefined) {
  const token = gpu.beginPass(kind, label ?? null);
  if (token === undefined) {
    throw new Error('MZTT GPU timestamp pass capacity exceeded');
  }
  pass = { encoder, token };
  return token.timestampWrites;
}
function closePass() {
  if (pass === undefined) {
    return;
  }
  gpu.endPass(pass.encoder, pass.token);
  pass = undefined;
}
const renderPass = GPUCommandEncoder.prototype.beginRenderPass;
GPUCommandEncoder.prototype.beginRenderPass = function (descriptor) {
  return renderPass.call(
    this,
    gpuFrame ? { ...descriptor, timestampWrites: openPass(this, 'render', descriptor.label) } : descriptor
  );
};
const computePass = GPUCommandEncoder.prototype.beginComputePass;
GPUCommandEncoder.prototype.beginComputePass = function (descriptor) {
  return computePass.call(
    this,
    gpuFrame ? { ...descriptor, timestampWrites: openPass(this, 'compute', descriptor?.label) } : descriptor
  );
};
const renderPassEnd = GPURenderPassEncoder.prototype.end;
GPURenderPassEncoder.prototype.end = function () {
  renderPassEnd.call(this);
  closePass();
};
const computePassEnd = GPUComputePassEncoder.prototype.end;
GPUComputePassEncoder.prototype.end = function () {
  computePassEnd.call(this);
  closePass();
};

const due = FrameCadence.prototype.isFrameDue;
FrameCadence.prototype.isFrameDue = function (timestamp) {
  const accepted = due.call(this, timestamp);
  if (active && callbackCount < frameLimit) {
    const offset = callbackCount++ * 3;
    callbackRows[offset] = performance.now();
    callbackRows[offset + 1] = timestamp;
    callbackRows[offset + 2] = Number(accepted);
  }
  return accepted;
};
const model = ModelCollection.prototype.prepareFrame;
ModelCollection.prototype.prepareFrame = function (...args: Parameters<typeof model>) {
  if (!rendering) {
    return model.apply(this, args);
  }
  const start = performance.now();
  const draws = model.apply(this, args);
  modelMs += performance.now() - start;
  return draws;
};
const select = NativeLodState.prototype.select;
NativeLodState.prototype.select = function (...args: Parameters<typeof select>) {
  if (!rendering) {
    return select.apply(this, args);
  }
  const previousScans = this.selectionPasses;
  const previousCut = this.revision;
  const start = performance.now();
  select.apply(this, args);
  lodMs += performance.now() - start;
  scans += this.selectionPasses - previousScans;
  cutChanges += Number(this.revision !== previousCut);
};
const temporal = TemporalGeometry.prototype.beginFrame;
TemporalGeometry.prototype.beginFrame = function (...args: Parameters<typeof temporal>) {
  if (!rendering) {
    return temporal.apply(this, args);
  }
  const start = performance.now();
  temporal.apply(this, args);
  temporalMs += performance.now() - start;
};
const draw = WebGPUBackend.prototype.draw;
WebGPUBackend.prototype.draw = function (...args: Parameters<typeof draw>) {
  if (!rendering) {
    return draw.apply(this, args);
  }
  const start = performance.now();
  draw.apply(this, args);
  drawMs += performance.now() - start;
};

const render = FramePipeline.prototype.render;
FramePipeline.prototype.render = function (timestamp) {
  if (!active) {
    return render.call(this, timestamp);
  }
  const entering = performance.now();
  if (started < 0) {
    started = entering;
    performance.mark('mapzeta.mztt.trace-start', { startTime: started });
  }
  const elapsed = entering - started;
  const window =
    elapsed >= targetTimes[2]! ? 2 : elapsed >= targetTimes[1]! ? 1 : elapsed >= targetTimes[0]! ? 0 : -1;
  const before = backend.frameSubmissionSerial;
  if (window !== -1 && captureCounts[window]! < gpuFramesPerWindow) {
    if (captureCounts[window] === 0) {
      const name = 'mapzeta.mztt.' + windows[window];
      performance.mark(name, { startTime: entering });
      marks.push({ name, elapsedMs: elapsed });
    }
    gpuFrame = true;
    gpu.beginFrame(before + 1);
    captureCounts[window] = captureCounts[window]! + 1;
  }
  modelMs = lodMs = scans = cutChanges = temporalMs = drawMs = 0;
  rendering = true;
  try {
    render.call(this, timestamp);
  } finally {
    rendering = false;
    if (gpuFrame) {
      if (backend.frameSubmissionSerial === before) {
        gpu.abortFrame();
      } else {
        gpu.endFrame();
      }
      gpuFrame = false;
    }
  }
  if (backend.frameSubmissionSerial === before || frameCount === frameLimit) {
    return;
  }
  const offset = frameCount++ * cpuColumns.length;
  cpuRows[offset] = backend.frameSubmissionSerial;
  cpuRows[offset + 1] = entering;
  cpuRows[offset + 2] = elapsed;
  cpuRows[offset + 3] = modelMs;
  cpuRows[offset + 4] = lodMs;
  cpuRows[offset + 5] = scans;
  cpuRows[offset + 6] = cutChanges;
  cpuRows[offset + 7] = temporalMs;
  cpuRows[offset + 8] = drawMs;
};

/** Record native pass timings around the transition, alongside the ordinary Worker trajectory. */
export async function measure(plan: Parameters<typeof measureTrajectory>[0]) {
  frameCount = callbackCount = 0;
  started = -1;
  marks.length = 0;
  const startOrbit = plan.phases[1]!;
  targetTimes = [startOrbit - 1200, startOrbit, startOrbit + 3500];
  captureCounts = [0, 0, 0];
  gpu.beginCapture({ maximumPassesPerFrame: 16, maximumCaptureFrames: windows.length * gpuFramesPerWindow });
  active = true;
  try {
    const ordinary = await measureTrajectory(plan);
    active = false;
    const timing = await gpu.endCapture();
    return {
      ...(ordinary as object),
      diagnostics: {
        cpuColumns,
        cpu: Array.from(cpuRows.subarray(0, frameCount * cpuColumns.length)),
        callbackColumns: ['enteredMs', 'rafTimestampMs', 'due'],
        callbacks: Array.from(callbackRows.subarray(0, callbackCount * 3)),
        timing,
        marks,
        captureCounts,
        clockOrigin: performance.timeOrigin,
      },
    };
  } finally {
    active = false;
    gpu.destroy();
  }
}
