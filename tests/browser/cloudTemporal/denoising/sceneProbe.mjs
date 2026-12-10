import '../shadowStability/sceneProbe.mjs';
import { SceneWorkerRuntime } from '../../../../src/render/runtime/SceneWorkerRuntime.ts';
import { WebGPUBackend } from '../../../../src/render/gpu/WebGPUBackend.ts';
import { captureCloudSequence } from './CloudSequenceCapture.mjs';

let runtime;
let backend;
let pending;
const handle = SceneWorkerRuntime.prototype.handleMessage;
SceneWorkerRuntime.prototype.handleMessage = async function (message) {
  runtime = this;
  return await handle.call(this, message);
};
const create = WebGPUBackend.create;
WebGPUBackend.create = async function (...args) {
  backend = await create.apply(this, args);
  const flush = backend.flushUniformPages.bind(backend);
  const end = backend.endNativeFrame.bind(backend);
  backend.flushUniformPages = () => {
    if (pending && !pending.encoded) {
      try {
        pending.encode(backend._commandEncoder);
        pending.encoded = true;
      } catch (error) {
        const item = pending;
        pending = undefined;
        item.reject(error);
        throw error;
      }
    }
    return flush();
  };
  backend.endNativeFrame = () => {
    const item = pending;
    try {
      end();
      if (item?.encoded) {
        pending = undefined;
        item.resolve();
      }
    } catch (error) {
      if (item) {
        pending = undefined;
        item.reject(error);
      }
      throw error;
    }
  };
  return backend;
};

/** Finite diagnostic driver, called only while the public render loop is explicitly disabled. */
function capture(item) {
  if (pending) throw new Error('Denoising diagnostic capture overlap');
  const result = new Promise((resolve, reject) => {
    pending = { ...item, resolve, reject };
  });
  try {
    runtime._pipeline.render(performance.now());
  } catch (error) {
    const failed = pending;
    pending = undefined;
    failed?.reject(error);
  }
  return result;
}

async function command(request) {
  if (request.action === 'controls') {
    if (__CLOUD_DENOISING_CANDIDATE__) {
      const controls = await import('./DenoisingControls.mjs');
      const statistics = await controls.runStatisticsControls(backend, capture);
      const resolve = await controls.runDenoisingFragmentControls(backend, runtime, capture);
      let noise;
      if (__CLOUD_SAMPLING_DECORRELATION__) {
        const sampling = await import('../noise/NoiseSamplingControls.mjs');
        noise = await sampling.runNoiseSamplingControls(backend, runtime, capture);
      }
      return {
        statistics,
        resolve,
        noise,
      };
    }
    throw new Error('Candidate-specific denoising controls are unavailable in the old baseline');
  }
  if (request.action === 'sequence') return await captureCloudSequence(backend, runtime, capture, request);
  throw new Error('Unknown bounded denoising probe action');
}

self.addEventListener('message', (event) => {
  if (event.data?.type !== 'connectCloudTemporalDenoising') return;
  event.stopImmediatePropagation();
  const port = event.data.port;
  port.onmessage = (message) => {
    void command(message.data).then(
      (result) =>
        port.postMessage(
          { id: message.data.id, result },
          result?.data instanceof ArrayBuffer ? [result.data] : []
        ),
      (error) => port.postMessage({ id: message.data.id, error: error.stack ?? String(error) })
    );
  };
  port.start();
});
