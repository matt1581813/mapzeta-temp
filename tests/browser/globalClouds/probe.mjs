import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.ts';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.ts';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.ts';
import { CloudTemporalHistory } from '../../../src/render/features/temporalReconstruction/clouds/CloudTemporalHistory.ts';
import globalSampling from '../../../src/render/features/volume/clouds/shaders/cloudGlobalMapSampling.wgsl';

let runtime;
let backend;
let port;
let windowCapture;
let motionCapture;
const waiters = [];
const errors = [];
const counts = {
  imageRequests: 0,
  fetchRequests: 0,
  uploads: 0,
  textures: 0,
  buffers: 0,
  samplers: 0,
  pipelines: 0,
  bindGroups: 0,
  layouts: 0,
  mapWrites: 0,
  cycloneWrites: 0,
  contentResets: 0,
  atmosphereWrites: 0,
};

function observe(method, counter) {
  return function (...args) {
    counts[counter]++;
    return Reflect.apply(method, this, args);
  };
}

const invalidate = CloudTemporalHistory.prototype.invalidate;
CloudTemporalHistory.prototype.invalidate = function (reason) {
  if (reason === 'cloud-content') counts.contentResets++;
  return invalidate.call(this, reason);
};

const handle = SceneWorkerRuntime.prototype.handleMessage;
SceneWorkerRuntime.prototype.handleMessage = function (value) {
  runtime = this;
  return handle.call(this, value);
};
ResourceClient.prototype.image = observe(ResourceClient.prototype.image, 'imageRequests');
ResourceClient.prototype.fetch = observe(ResourceClient.prototype.fetch, 'fetchRequests');

const create = WebGPUBackend.create;
WebGPUBackend.create = async function (...args) {
  const requestDevice = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = function (descriptor) {
    const requiredFeatures = new Set(descriptor?.requiredFeatures ?? []);
    if (this.features.has('timestamp-query')) {
      requiredFeatures.add('timestamp-query');
    }
    return requestDevice.call(this, { ...descriptor, requiredFeatures: [...requiredFeatures] });
  };
  try {
    backend = await create.apply(this, args);
  } finally {
    GPUAdapter.prototype.requestDevice = requestDevice;
  }
  const device = backend.device;
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  device.createTexture = observe(device.createTexture, 'textures');
  device.createBuffer = observe(device.createBuffer, 'buffers');
  device.createSampler = observe(device.createSampler, 'samplers');
  device.createBindGroup = observe(device.createBindGroup, 'bindGroups');
  device.createBindGroupLayout = observe(device.createBindGroupLayout, 'layouts');
  device.createPipelineLayout = observe(device.createPipelineLayout, 'layouts');
  device.createRenderPipeline = observe(device.createRenderPipeline, 'pipelines');
  device.createComputePipeline = observe(device.createComputePipeline, 'pipelines');
  device.createRenderPipelineAsync = observe(device.createRenderPipelineAsync, 'pipelines');
  device.createComputePipelineAsync = observe(device.createComputePipelineAsync, 'pipelines');
  device.queue.copyExternalImageToTexture = observe(device.queue.copyExternalImageToTexture, 'uploads');
  const writeBuffer = device.queue.writeBuffer;
  device.queue.writeBuffer = function (buffer, ...args) {
    if (buffer.label === 'Cloud global map controls') {
      counts.mapWrites++;
    }
    if (buffer.label === 'Cloud cyclone controls') {
      counts.cycloneWrites++;
    }
    if (buffer.label === 'MapZeta atmosphere current view uniforms') {
      counts.atmosphereWrites++;
    }
    return writeBuffer.call(this, buffer, ...args);
  };
  const end = backend.endNativeFrame;
  backend.endNativeFrame = function () {
    end.call(this);
    const serial = this.frameSubmissionSerial;
    for (let i = waiters.length - 1; i >= 0; i--) {
      const waiter = waiters[i];
      if (serial >= waiter.serial) {
        waiters.splice(i, 1);
        waiter.resolve(serial);
      }
    }
    if (motionCapture !== undefined && serial > motionCapture.serial) {
      const capture = motionCapture;
      capture.serial = serial;
      const record = runtime._environment._current;
      const pass = record.clouds.pass;
      const packed = pass._cycloneValues;
      const history = record.hdr._cloudTemporal?.history;
      capture.frames.push({
        serial,
        timestamp: runtime._scene.timestamp,
        elapsedSeconds: pass._motionElapsed,
        turns: packed[4],
        wisp: [packed[5], packed[6]],
        billowMetres: packed[7],
        cycloneEast: [packed[12], packed[13], packed[14]],
        cycloneWrites: counts.cycloneWrites,
        contentResets: counts.contentResets,
        history: { phase: history?.phase, valid: history?.valid, resetReason: history?.resetReason },
      });
      const size = capture.frames.length;
      if (capture.captureEndpoints && (size === 1 || size === capture.count)) {
        // Initiate each snapshot as its corresponding frame is submitted.
        const pending = this._canvas
          .convertToBlob({ type: 'image/png' })
          .then((blob) => new FileReaderSync().readAsDataURL(blob).split(',')[1]);
        // Keep snapshot errors attached to the request until the last frame arrives.
        void pending.catch(() => {});
        capture.pngs.push(pending);
      }
      if (size === capture.count) {
        motionCapture = undefined;
        capture.resolve(
          capture.captureEndpoints
            ? Promise.all(capture.pngs).then((pngs) => ({ frames: capture.frames, pngs }))
            : capture.frames
        );
      }
    }
    if (windowCapture !== undefined && serial >= windowCapture.first) {
      windowCapture.submissionTimes.push(performance.now());
      if (windowCapture.submissionTimes.length === windowCapture.count) {
        const done = windowCapture;
        windowCapture = undefined;
        done.resolve();
      }
    }
  };
  const destroy = backend.destroy;
  backend.destroy = function () {
    const before = resources();
    destroy.call(this);
    port?.postMessage({ id: 'final', result: { before, after: resources(), errors: [...errors] } });
  };
  return backend;
};

function timedDescriptor(encoder, descriptor, type) {
  const capture = windowCapture;
  if (
    capture === undefined ||
    encoder !== backend._commandEncoder ||
    capture.passes.length >= capture.capacity
  ) {
    return descriptor;
  }
  const index = capture.passes.length * 2;
  capture.passes.push({ frame: backend.frameSubmissionSerial, label: descriptor?.label ?? null, type });
  return {
    ...descriptor,
    timestampWrites: {
      querySet: capture.query,
      beginningOfPassWriteIndex: index,
      endOfPassWriteIndex: index + 1,
    },
  };
}

const beginRenderPass = GPUCommandEncoder.prototype.beginRenderPass;
GPUCommandEncoder.prototype.beginRenderPass = function (descriptor) {
  return beginRenderPass.call(this, timedDescriptor(this, descriptor, 'render'));
};
const beginComputePass = GPUCommandEncoder.prototype.beginComputePass;
GPUCommandEncoder.prototype.beginComputePass = function (descriptor) {
  return beginComputePass.call(this, timedDescriptor(this, descriptor, 'compute'));
};

function resources() {
  return {
    textures: backend.textureCount,
    buffers: backend.bufferCount,
    registry: backend.resources.resourceCount,
  };
}

function state() {
  const environment = runtime._environment;
  const record = environment?._current;
  const generation = record?.clouds;
  const pass = generation?.pass;
  const texture = generation?.material.textures.textures[5];
  const cyclone = generation?.material.textures.cycloneVolumeMeta;
  const history = record?.hdr?._cloudTemporal?.history;
  const adapter = backend.adapterInfo;
  return {
    adapter: {
      vendor: adapter.vendor,
      architecture: adapter.architecture,
      device: adapter.device,
      description: adapter.description,
    },
    extent: [backend.width, backend.height],
    serial: backend.frameSubmissionSerial,
    counts: { ...counts },
    resources: resources(),
    environment: environment?.snapshot(),
    preparing: environment?._preparation !== undefined,
    globeLighting: record?.lighting?.variantKey,
    cloud:
      pass === undefined
        ? undefined
        : {
            config: record.cloudConfiguration,
            record: record.id,
            texture:
              texture === undefined ? undefined : [texture.width, texture.height, texture.mipLevelCount],
            cyclone,
            cycloneUrl: generation.material.cycloneUrl,
            motionElapsed: pass._motionElapsed,
            history:
              history === undefined
                ? undefined
                : {
                    extent: [history.lowWidth, history.lowHeight],
                    valid: history.valid,
                    phase: history.phase,
                    resetReason: history.resetReason,
                  },
            viewStatistics: { ...record.view?.statistics },
            skyRows: generation.inputs.acceptedRows,
            statistics: { ...pass.statistics },
          },
    errors: [...errors],
  };
}

/** Timestamp real passes on their original encoder and read once after the finite window. */
async function timing(count) {
  const device = backend.device;
  if (!device.features.has('timestamp-query')) {
    throw new Error('The Viewer adapter does not expose timestamp-query.');
  }
  const capacity = count * 24;
  const query = device.createQuerySet({ type: 'timestamp', count: capacity * 2 });
  const resolveBuffer = device.createBuffer({
    size: capacity * 16,
    usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
  });
  const readBuffer = device.createBuffer({
    size: capacity * 16,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  const capture = {
    first: backend.frameSubmissionSerial + 1,
    count,
    capacity,
    query,
    passes: [],
    submissionTimes: [],
  };
  try {
    await new Promise((resolve) => {
      capture.resolve = resolve;
      windowCapture = capture;
    });
    if (capture.passes.length === capacity) {
      throw new Error('The acceptance timing window exceeded its pass capacity.');
    }
    const size = capture.passes.length * 16;
    const encoder = device.createCommandEncoder({ label: 'Global cloud timestamp readback' });
    encoder.resolveQuerySet(query, 0, capture.passes.length * 2, resolveBuffer, 0);
    encoder.copyBufferToBuffer(resolveBuffer, 0, readBuffer, 0, size);
    device.queue.submit([encoder.finish()]);
    await readBuffer.mapAsync(GPUMapMode.READ, 0, size);
    const times = new BigUint64Array(readBuffer.getMappedRange(0, size));
    const passes = capture.passes.map((pass, i) => ({
      ...pass,
      start: Number(times[2 * i]),
      end: Number(times[2 * i + 1]),
    }));
    return { passes, submissionTimes: capture.submissionTimes };
  } finally {
    windowCapture = undefined;
    readBuffer.destroy();
    resolveBuffer.destroy();
    query.destroy();
  }
}

/** Exercise the same shader and actual uploaded texture as the scene, at known ECEF directions. */
async function projection() {
  const device = backend.device;
  const shadow = runtime._environment._current.clouds.pass.preparedShadowResources;
  const shader = device.createShaderModule({
    code:
      'const ATM_PI:f32=3.141592653589793;\n' +
      globalSampling +
      `
@group(0) @binding(0) var<storage,read_write> results:array<vec4f>;
@compute @workgroup_size(8) fn main(@builtin(local_invocation_index) id:u32) {
  let points=array<vec3f,8>(vec3f(1,0,0),vec3f(0,1,0),vec3f(0,-1,0),vec3f(0,0,1),
    vec3f(0,0,-1),vec3f(-1,.000002,0),vec3f(-1,-.000002,0),vec3f(.70710678,0,.70710678));
  let point=points[id];
  let geo=cloudGlobalGeographic(point,vec3f(1));
  results[id]=vec4f(geo,cloudGlobalCoverage(point,vec3f(1),0.0).x);
}`,
  });
  const pipeline = await device.createComputePipelineAsync({
    layout: 'auto',
    compute: { module: shader, entryPoint: 'main' },
  });
  const size = 8 * 16;
  const results = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const readback = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  try {
    const resultGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: results } }],
    });
    const uniformGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(1),
      entries: [{ binding: 3, resource: { buffer: shadow.globalMapParameters } }],
    });
    const imageGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(2),
      entries: [
        { binding: 14, resource: shadow.globalMapView },
        { binding: 15, resource: shadow.globalMapSampler },
      ],
    });
    const encoder = device.createCommandEncoder({ label: 'Global cloud projection verification' });
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, resultGroup);
    pass.setBindGroup(1, uniformGroup);
    pass.setBindGroup(2, imageGroup);
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(results, 0, readback, 0, size);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    return Array.from(new Float32Array(readback.getMappedRange()));
  } finally {
    readback.destroy();
    results.destroy();
  }
}

async function query({ action, count, captureEndpoints }) {
  switch (action) {
    case 'state':
      return state();
    case 'frames':
      return new Promise((resolve) =>
        waiters.push({ resolve, serial: backend.frameSubmissionSerial + count })
      );
    case 'motionWindow':
      return new Promise((resolve) => {
        motionCapture = {
          count,
          captureEndpoints,
          frames: [],
          pngs: [],
          serial: backend.frameSubmissionSerial,
          resolve,
        };
      });
    case 'timing':
      return timing(count);
    case 'projection':
      return projection();
    default:
      throw new Error('Unknown global cloud acceptance action.');
  }
}

self.addEventListener('message', (event) => {
  if (event.data?.type !== 'connectGlobalCloudProbe') {
    return;
  }
  event.stopImmediatePropagation();
  port = event.data.port;
  port.onmessage = ({ data }) => {
    void query(data).then(
      (result) => port.postMessage({ id: data.id, result }),
      (error) => port.postMessage({ id: data.id, error: error.stack ?? String(error) })
    );
  };
  port.start();
});
