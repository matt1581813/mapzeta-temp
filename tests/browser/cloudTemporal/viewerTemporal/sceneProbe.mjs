import { Cartesian3 } from '@cesium/core';
import { SceneWorkerRuntime } from '../../../../src/render/runtime/SceneWorkerRuntime.ts';
import { WebGPUBackend } from '../../../../src/render/gpu/WebGPUBackend.ts';
import { FramePipeline } from '../../../../src/render/pipeline/FramePipeline.ts';
import { prepareSurfaceProbe } from '../../cloudViewer/surfaceProbe.mjs';
import { runCompositionControls } from './CompositionControls.mjs';
import { captureFullRaster } from './FullRasterCapture.mjs';

let runtime, backend, port, pendingCapture, finalResources, measurement, transition;
const errors = [], waiters = [], transitions = [];
const counts = { textures: 0, buffers: 0, views: 0, groups: 0, render: 0, compute: 0, shadow: 0, submit: 0, waits: 0, liveNativeTextures: 0, liveNativeBuffers: 0 };
const handle = SceneWorkerRuntime.prototype.handleMessage;
SceneWorkerRuntime.prototype.handleMessage = async function (message) {
  runtime = this;
  return await handle.call(this, message);
};
const create = WebGPUBackend.create;
WebGPUBackend.create = async function (...args) {
  backend = await create.apply(this, args);
  const b = backend, d = b.device;
  if (b.adapterInfo.vendor !== 'nvidia' || b.adapterInfo.architecture !== 'lovelace') {
    const actual = b.adapterInfo.vendor + '/' + b.adapterInfo.architecture;
    b.destroy();
    throw new Error('Ordinary Scene Worker NVIDIA gate failed: ' + actual);
  }
  for (const [method, total, live] of [['createTexture', 'textures', 'liveNativeTextures'], ['createBuffer', 'buffers', 'liveNativeBuffers']]) {
    const original = d[method].bind(d);
    d[method] = descriptor => {
      counts[total]++; counts[live]++;
      const resource = original(descriptor), destroy = resource.destroy.bind(resource);
      let retired = false;
      resource.destroy = () => { destroy(); if (!retired) { retired = true; counts[live]--; } };
      if (method === 'createTexture') {
        const view = resource.createView.bind(resource);
        resource.createView = descriptor => { counts.views++; return view(descriptor); };
      }
      return resource;
    };
  }
  const group = d.createBindGroup.bind(d), submit = d.queue.submit.bind(d.queue), wait = d.queue.onSubmittedWorkDone.bind(d.queue), encoder = d.createCommandEncoder.bind(d);
  d.createBindGroup = descriptor => { counts.groups++; return group(descriptor); };
  d.queue.submit = commands => { counts.submit++; return submit(commands); };
  d.queue.onSubmittedWorkDone = () => { counts.waits++; return wait(); };
  d.createCommandEncoder = descriptor => {
    const value = encoder(descriptor), render = value.beginRenderPass.bind(value), compute = value.beginComputePass.bind(value);
    value.beginRenderPass = descriptor => { counts.render++; return render(descriptor); };
    value.beginComputePass = descriptor => { counts.compute++; if (descriptor?.label === 'Cloud BSM source/cascades') counts.shadow++; return compute(descriptor); };
    return value;
  };
  d.addEventListener('uncapturederror', event => errors.push(event.error.message));
  const flush = b.flushUniformPages.bind(b), end = b.endNativeFrame.bind(b), destroy = b.destroy.bind(b);
  // Test-only passes must encode before the sole existing uniform flush and submit.
  b.flushUniformPages = () => {
    const item = pendingCapture;
    if (item && !item.encoded) {
      try { item.prepare?.(); item.encode(b._commandEncoder); item.encoded = true; }
      catch (error) { pendingCapture = undefined; item.reject(error); throw error; }
    }
    return flush();
  };
  b.endNativeFrame = () => {
    const item = pendingCapture;
    try {
      end();
      if (item?.encoded) { pendingCapture = undefined; item.resolve(); }
    } catch (error) {
      if (item) { pendingCapture = undefined; item.reject(error); }
      throw error;
    }
  };
  b.destroy = () => {
    const before = { textures: b.textureCount, buffers: b.bufferCount, registry: b.resources.resourceCount };
    destroy();
    finalResources = { before, after: { textures: b.textureCount, buffers: b.bufferCount, registry: b.resources.resourceCount }, counts: { ...counts }, errors: [...errors] };
    port?.postMessage({ id: 'final', result: finalResources });
  };
  return b;
};

const render = FramePipeline.prototype.render;
FramePipeline.prototype.render = function (...args) {
  const started = performance.now(), serial = backend?.frameSubmissionSerial;
  try { return render.apply(this, args); }
  finally {
    if (backend && backend.frameSubmissionSerial !== serial) {
      const record = runtime?._environment?._current;
      if (transition && record?.cloudConfiguration.enabled === transition.enabled && (transition.coverage === undefined || record.cloudConfiguration.coverage === transition.coverage)) {
        const row = { requested: { enabled: transition.enabled, coverage: transition.coverage }, sceneFlags: record.temporal?.state.flags, record: record.id, sceneSerial: record.temporal?.geometry.history.serial, cloudPhase: record.hdr?._cloudTemporal?.history.phase };
        transitions.push(row);
        const resolve = transition.resolve;
        transition = undefined;
        resolve?.(row);
      }
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (backend.frameSubmissionSerial >= waiters[i].serial) waiters.splice(i, 1)[0].resolve(state());
      }
      const active = measurement;
      if (active) {
        const now = performance.now();
        active.cpu.push(now - started);
        if (active.last !== undefined) active.gaps.push(now - active.last);
        active.last = now;
        if (active.move) {
          active.destination.y += 4;
          runtime._scene.camera.setView(active.pose);
        }
        if ((now - active.started >= active.durationMs && active.cpu.length >= active.count) || active.cpu.length >= active.maximumFrames) {
          measurement = undefined;
          const gapDuration = active.gaps.reduce((sum, value) => sum + value, 0);
          active.resolve({ count: active.cpu.length, durationMs: now - active.started, stoppedAtFrameCap: active.cpu.length >= active.maximumFrames, requestWindowFps: active.cpu.length * 1000 / (now - active.started), submittedIntervalFps: active.gaps.length * 1000 / gapDuration, gapsMs: active.gaps, frameCpuMs: active.cpu, move: active.move, before: active.before, after: state() });
        }
      }
    }
  }
};

function state() {
  const environment = runtime?._environment, record = environment?._current, hdr = record?.hdr, cloud = hdr?._cloudTemporal, history = record?.temporal?.geometry.history;
  return {
    serial: backend?.frameSubmissionSerial, extent: backend && [backend.width, backend.height],
    adapter: backend && { vendor: backend.adapterInfo.vendor, architecture: backend.adapterInfo.architecture, device: backend.adapterInfo.device, description: backend.adapterInfo.description },
    environment: environment?.snapshot(), hdr: environment?.hdrSnapshot(), aa: environment?.antiAliasingSnapshot(),
    record: record && { id: record.id, clouds: record.cloudConfiguration, lighting: record.lighting !== undefined, sceneRead: history?.readIndex, sceneSerial: history?.serial, sceneFlags: record.temporal?.state.flags, cloudRead: cloud?.history.readIndex, cloudPhase: cloud?.history.phase, cloudValid: cloud?.history.valid, cloudReset: cloud?.history.resetReason, cloudExtent: cloud && [cloud.history.width, cloud.history.height], composition: cloud && Array.from(hdr._cloudComposition) },
    counts: { ...counts }, errors: [...errors], resources: backend && { textures: backend.textureCount, buffers: backend.bufferCount, registry: backend.resources.resourceCount },
  };
}

function capture(item) {
  if (pendingCapture) throw new Error('Finite probe capture overlap');
  return new Promise((resolve, reject) => { pendingCapture = { ...item, resolve, reject }; });
}

function manual(kind) {
  const before = state(), submit = backend.device.queue.submit.bind(backend.device.queue), end = backend.endNativeFrame.bind(backend);
  let failure;
  if (kind === 'submit') backend.device.queue.submit = () => { throw new Error('Intentional integration submit rejection'); };
  if (kind === 'accepted') backend.endNativeFrame = () => { end(); throw new Error('Intentional accepted integration observer'); };
  try { runtime._pipeline.render(performance.now()); }
  catch (error) { failure = String(error); }
  finally { backend.device.queue.submit = submit; backend.endNativeFrame = end; }
  return { before, after: state(), failure, frameActive: backend.frameActive };
}

async function command(request) {
  switch (request.action) {
    case 'state': return state();
    case 'frames': return await new Promise(resolve => waiters.push({ serial: backend.frameSubmissionSerial + request.count, resolve }));
    case 'controls': return await runCompositionControls(backend, capture);
    case 'reference': return await captureFullRaster(backend, runtime, capture);
    case 'surface': {
      const probe = await prepareSurfaceProbe(backend, runtime);
      try { await capture(probe); return await probe.read(); }
      finally { probe.destroy(); }
    }
    case 'jitter': {
      const rows = [];
      for (let i = 0; i < 8; i++) {
        await capture({ encode() {
          const r = runtime._environment._current, c = r.hdr._cloudTemporal;
          const projection = backend._frameInputs.view.inverseProjection;
          const maximum = Math.max(...Array.from(c._view._data.slice(0, 16), (value, index) => Math.abs(value - Math.fround(projection[index]))));
          rows.push({ phase: c.history.phase, sceneJitter: Array.from(r.temporal.geometry.jitter.uv), maximum, sampling: Array.from(c._view._samplingData) });
          if (maximum !== 0) throw new Error('Ordinary cloud/opaque raster inverse differs');
        } });
      }
      return rows;
    }
    case 'armTransition': transition = { enabled: request.enabled, coverage: request.coverage }; return true;
    case 'transition': {
      if (!transition) return transitions.at(-1);
      return await new Promise(resolve => { transition.resolve = resolve; });
    }
    case 'window': {
      const camera = runtime._scene.camera;
      const destination = Cartesian3.clone(camera.positionWC);
      const pose = { destination, orientation: { direction: Cartesian3.clone(camera.directionWC), up: Cartesian3.clone(camera.upWC) } };
      return await new Promise(resolve => { measurement = { count: request.count, durationMs: request.durationMs, maximumFrames: request.maximumFrames, move: request.move, resolve, cpu: [], gaps: [], started: performance.now(), before: state(), destination, pose }; });
    }
    case 'manual': return manual(request.kind);
    case 'final': return finalResources;
    default: throw new Error('Unknown finite Viewer temporal probe');
  }
}

self.addEventListener('message', event => {
  if (event.data?.type !== 'connectCloudViewerTemporal') return;
  event.stopImmediatePropagation();
  port = event.data.port;
  port.onmessage = event => {
    void command(event.data).then(result => {
      const transfer = result?.data instanceof ArrayBuffer ? [result.data] : [];
      port.postMessage({ id: event.data.id, result }, transfer);
    }, error => port.postMessage({ id: event.data.id, error: error.stack ?? String(error) }));
  };
  port.start();
});
