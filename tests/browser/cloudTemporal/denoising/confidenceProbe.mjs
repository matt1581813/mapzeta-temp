import { SceneWorkerRuntime } from '../../../../src/render/runtime/SceneWorkerRuntime.ts';
import { WebGPUBackend } from '../../../../src/render/gpu/WebGPUBackend.ts';
import { FragmentControls, runDenoisingFragmentControls, runStatisticsControls } from './DenoisingControls.mjs';
import { captureCloudSequence } from './CloudSequenceCapture.mjs';
import { runMotionReconstructionControls } from './MotionReconstructionControls.mjs';
import { runPartialReconstructionControls } from './PartialReconstructionControls.mjs';
import { runMomentInitializationControls } from './MomentInitializationControls.mjs';
import { runZeroCountGeometryControls } from './ZeroCountGeometryControls.mjs';

let runtime;
let backend;
let pending;
const handle = SceneWorkerRuntime.prototype.handleMessage;
SceneWorkerRuntime.prototype.handleMessage = async function(message) {
  runtime = this;
  return await handle.call(this, message);
};
const create = WebGPUBackend.create;
WebGPUBackend.create = async function(...args) {
  backend = await create.apply(this, args);
  const flush = backend.flushUniformPages.bind(backend);
  const end = backend.endNativeFrame.bind(backend);
  backend.flushUniformPages = () => {
    if (pending && !pending.encoded) { pending.encode(backend._commandEncoder); pending.encoded = true; }
    return flush();
  };
  backend.endNativeFrame = () => {
    const item = pending;
    try { end(); if (item?.encoded) { pending = undefined; item.resolve(); } }
    catch(error) { pending = undefined; item?.reject(error); throw error; }
  };
  return backend;
};
function capture(item) {
  const result = new Promise((resolve,reject) => { pending = { ...item, resolve, reject }; });
  try { runtime._pipeline.render(performance.now()); }
  catch(error) { const item = pending; pending = undefined; item?.reject(error); }
  return result;
}

/** Spatial history must grow from cold start with the real 16-phase sampler,
 * not only when every history texel was seeded with maximum confidence. */
async function run() {
  const statistics = await runStatisticsControls(backend, capture);
  const controls = await runDenoisingFragmentControls(backend, runtime, capture);
  const owner = await FragmentControls.create(backend, runtime._environment._current.clouds.pass, 16);
  const rows = [];
  try {
    for (let frame = 0; frame < 128; frame++) {
      rows.push(await owner.frame(capture, {
        name: 'cold-spatial-feedback-' + frame,
        checker: false, currentColor: 2, historyColor: 2, count: 1,
        shiftX: .25, shiftY: .25,
      }, frame === 0));
    }
  } finally { owner.destroy(); }
  if (rows.slice(-16).some(row => row.fresh.count < 7 || row.target.count < 7)) {
    throw new Error('Cold 16-phase spatial feedback failed to accumulate seven units of confidence');
  }
  const edgeOwner = await FragmentControls.create(backend, runtime._environment._current.clouds.pass, 16);
  let edge;
  try {
    edge = await edgeOwner.frame(capture,{name:'complete-stochastic-miss-at-cloud-edge',currentPattern:2,checker:false,currentColor:1,historyColor:1,count:4});
    if(!(edge.fresh.color[3]>0&&edge.fresh.color[3]<.5&&edge.fresh.count>1&&edge.fresh.front>=0)){
      throw new Error('Complete stochastic miss bypassed cloud accumulation: '+JSON.stringify(edge));
    }
  } finally { edgeOwner.destroy(); }
  return { statistics, controls, rows, edge, adapter: {
    vendor: backend.device.adapterInfo.vendor, architecture: backend.device.adapterInfo.architecture,
  } };
}
async function runMotion(factor) {
  const original = factor === 'paired' || factor === 'background' ? await run() : {
    rows: [], statistics: { status: 'not_run' }, controls: { status: 'not_run' },
    adapter: { vendor: backend.device.adapterInfo.vendor, architecture: backend.device.adapterInfo.architecture },
  };
  const motion = await runMotionReconstructionControls(backend, runtime, capture, factor);
  return { ...original, motion };
}
async function runIntegrated() {
  const original = await runMotion('paired');
  const initialization = await runMomentInitializationControls(backend, runtime, capture);
  const partial = await runPartialReconstructionControls(backend, runtime, capture);
  return { ...original, initialization, partial: { ...partial.partial, rows: partial.rows } };
}
async function runZeroCount() {
  const original = await run();
  const zeroCount = await runZeroCountGeometryControls(backend, runtime, capture);
  return { ...original, zeroCount };
}
self.addEventListener('message', event => {
  if (event.data?.type !== 'cloudConfidenceReview') return;
  event.stopImmediatePropagation();
  const port = event.data.port;
  const work = event.data.action === 'sequence'
    ? captureCloudSequence(backend, runtime, capture, event.data.sequenceOptions ?? { frames:128, roi:{x:64,y:8,width:64,height:48} })
    : event.data.action === 'zeroCountControls' ? runZeroCount()
    : event.data.action === 'integratedControls' ? runIntegrated()
    : event.data.action === 'motionControls' ? runMotion(event.data.sequenceOptions?.factor ?? 'background') : run();
  work.then(result => port.postMessage({ result }, result.data ? [result.data] : []), error => port.postMessage({ error: String(error) }));
});
