/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { ComputeSubmissionProbe } from '../shared/ComputeSubmissionProbe.js';
import AtmosphereConfiguration from '../../../src/shared/environment/AtmosphereConfiguration.js';
import { AtmosphereMedium } from '../../../src/render/features/environment/atmosphere/AtmosphereMedium.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
let backend: WebGPUBackend;
let medium: AtmosphereMedium;
let configuration: AtmosphereConfiguration;
const errors: string[] = [];
const counts = {
  textures: 0,
  ownedViews: 0,
  buffers: 0,
  bindGroups: 0,
  computePipelines: 0,
  encoders: 0,
  computePasses: 0,
  renderPasses: 0,
};
let currentEncoder: GPUCommandEncoder | undefined;
let slots = 2;
let skipEncode = false;

/** IEEE binary16 conversion of real GPU bytes; this is a readback representation adapter, not atmosphere math. */
function _half(word: number): number {
  const sign = word & 32768 ? -1 : 1;
  const exponent = (word >> 10) & 31;
  const fraction = word & 1023;
  return exponent === 0
    ? sign * 2 ** -14 * (fraction / 1024)
    : exponent === 31
      ? fraction
        ? NaN
        : sign * Infinity
      : sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}
/** Capture explicit scalar evidence outside the frame loop. */
function _state() {
  const active = medium.scheduler.active;
  const candidate = medium.scheduler.candidate;
  return {
    serial: backend.frameSubmissionSerial,
    activeGeneration: active?.generation,
    candidateGeneration: candidate?.generation,
    transmittanceRow: candidate?.transmittanceRow,
    multipleScatteringRow: candidate?.multipleScatteringRow,
    activeKey: active?.resolved.mediumKey,
    desiredKey: medium.scheduler.desired?.mediumKey,
    activeTId:
      active === undefined ? undefined : backend.resources.get(active.resources.transmittance.view)?.id,
    candidateTId:
      candidate === undefined ? undefined : backend.resources.get(candidate.resources.transmittance.view)?.id,
    candidateReused: candidate?.resources.reusedTransmittance,
    pending: medium.pending,
    statistics: { ...medium.scheduler.statistics },
    dispatches: { ...medium.statistics },
    uniformLayout: medium.uniformLayout,
    resources: {
      textures: backend.textureCount,
      buffers: backend.bufferCount,
      registry: backend.resources.resourceCount,
    },
    counts: { ...counts },
  };
}
/** Initialize one actual GPU owner on a transferred OffscreenCanvas and instrument only external native factories. */
async function _initialize(canvas: OffscreenCanvas) {
  backend = await WebGPUBackend.create(
    canvas,
    { width: 64, height: 32, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const device = backend.device;
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const texture = device.createTexture.bind(device);
  const view = backend.createTextureView.bind(backend);
  const buffer = device.createBuffer.bind(device);
  const group = device.createBindGroup.bind(device);
  const compute = device.createComputePipelineAsync.bind(device);
  const encoder = device.createCommandEncoder.bind(device);
  device.createTexture = (descriptor) => {
    counts.textures++;
    return texture(descriptor);
  };
  backend.createTextureView = (parent, descriptor) => {
    counts.ownedViews++;
    return view(parent, descriptor);
  };
  device.createBuffer = (descriptor) => {
    counts.buffers++;
    return buffer(descriptor);
  };
  device.createBindGroup = (descriptor) => {
    counts.bindGroups++;
    return group(descriptor);
  };
  device.createComputePipelineAsync = (descriptor) => {
    counts.computePipelines++;
    return compute(descriptor);
  };
  device.createCommandEncoder = (descriptor) => {
    counts.encoders++;
    const result = encoder(descriptor);
    const beginCompute = result.beginComputePass.bind(result);
    const beginRender = result.beginRenderPass.bind(result);
    result.beginComputePass = (pass) => {
      counts.computePasses++;
      return beginCompute(pass);
    };
    result.beginRenderPass = (pass) => {
      counts.renderPasses++;
      return beginRender(pass);
    };
    return result;
  };
  medium = new AtmosphereMedium(backend);
  configuration = new AtmosphereConfiguration();
  const begin = backend.beginFrame.bind(backend);
  const end = backend.endFrame.bind(backend);
  backend.beginFrame = () => {
    currentEncoder = begin();
    let remaining = slots;
    medium.beginFrame(() => remaining-- > 0);
    return currentEncoder;
  };
  backend.endFrame = () => {
    try {
      if (skipEncode) {
        skipEncode = false;
      } else {
        medium.encode(currentEncoder!);
      }
      end();
    } finally {
      medium.endFrame();
      currentEncoder = undefined;
    }
  };
  configuration.update({ enabled: true });
  medium.request(configuration.getResolved());
  await medium.prepare();
  return {
    state: _state(),
    adapter: { vendor: device.adapterInfo.vendor, architecture: device.adapterInfo.architecture },
    fixture: 'real transferred canvas; Backend surface plus medium encoding in the same original transaction',
  };
}
/** Drive actual Worker rAF and production Backend drawing. Faults exercise genuine native submission boundaries. */
async function _frames(count: number, fault?: string) {
  const before = _state();
  const failures: string[] = [];
  const queue = backend.device.queue;
  const submit = queue.submit.bind(queue);
  const nativeEnd = backend.endNativeFrame.bind(backend);
  let once = false;
  if (fault === 'noEncode') {
    skipEncode = true;
  }
  if (fault === 'beforeSubmit') {
    queue.submit = (commands) => {
      if (!once) {
        once = true;
        throw new Error('intentional medium before-submit failure');
      }
      submit(commands);
    };
  }
  if (fault === 'afterSubmit') {
    backend.endNativeFrame = () => {
      nativeEnd();
      if (!once) {
        once = true;
        throw new Error('intentional medium after-submit observer failure');
      }
    };
  }
  try {
    for (let index = 0; index < count; index++) {
      await new Promise<void>((resolve) => {
        scope.requestAnimationFrame(() => {
          try {
            backend.draw();
          } catch (error) {
            failures.push(String(error));
            if (backend.frameActive) {
              backend.abortFrame();
            }
          }
          resolve();
        });
      });
    }
  } finally {
    queue.submit = submit;
    backend.endNativeFrame = nativeEnd;
  }
  return { before, after: _state(), failures };
}
/** Observe one genuine chunked-medium frame while retaining the original submit/discard/cursor rules.
 * @param rejected Whether to inject one explicit pre-acceptance queue error.
 * @returns Real frame state/failure plus native compute/finish/submit identities;no query pass is added.
 * @throws Actual setup errors;_frames preserves its existing captured frame failures.
 */
async function _computeContract(rejected: boolean) {
  const probe = new ComputeSubmissionProbe(backend, rejected);
  try {
    return { ...(await _frames(1)), observation: probe.snapshot };
  } finally {
    probe.stop();
  }
}

/** Copy the actual published FP16 LUT, summarize all texels and retain selected exact raw sample values. */
async function _read(kind: 'transmittance' | 'multipleScattering') {
  const active = medium.scheduler.active;
  if (active === undefined) {
    throw new Error('No actually published medium.');
  }
  const record = active.resources[kind];
  const width = record.width;
  const height = record.height;
  const stride = Math.ceil((width * 8) / 256) * 256;
  const readback = backend.createBufferResource({
    size: stride * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    const encoder = backend.createTextureWorkEncoder();
    encoder.copyTextureToBuffer(
      { texture: record.texture },
      { buffer: readback, bytesPerRow: stride },
      { width, height }
    );
    backend.submitTextureWork(encoder);
    await readback.mapAsync(GPUMapMode.READ);
    const words = new Uint16Array(readback.getMappedRange());
    const values: number[] = [];
    let minimum = Infinity;
    let maximum = -Infinity;
    let nonfinite = 0;
    let negative = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        for (let channel = 0; channel < 4; channel++) {
          const value = _half(words[(y * stride) / 2 + x * 4 + channel]!);
          values.push(value);
          if (!Number.isFinite(value)) {
            nonfinite++;
          }
          if (channel < 3) {
            minimum = Math.min(minimum, value);
            maximum = Math.max(maximum, value);
            if (value < 0) {
              negative++;
            }
          }
        }
      }
    }
    readback.unmap();
    return {
      kind,
      width,
      height,
      values,
      minimum,
      maximum,
      nonfinite,
      negative,
      parameters: active.resolved.km,
      generation: active.generation,
    };
  } finally {
    backend.releaseBufferResource(readback);
  }
}
/** Exercise late genuine native compiler completion after disable, without manufacturing a pipeline or GPU result. */
async function _cancelPending() {
  medium.destroy();
  medium = new AtmosphereMedium(backend);
  configuration.update({ enabled: true, quality: 'low' });
  medium.request(configuration.getResolved());
  const create = backend.createComputePipelineAsync.bind(backend);
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  backend.createComputePipelineAsync = async (descriptor) => {
    const pipeline = await create(descriptor);
    entered();
    await gate;
    return pipeline;
  };
  const work = medium.prepare();
  await ready;
  configuration.update({ enabled: false });
  medium.request(configuration.getResolved());
  release();
  let failure;
  try {
    await work;
  } catch (error) {
    failure = { name: (error as Error).name, message: String(error) };
  } finally {
    backend.createComputePipelineAsync = create;
  }
  medium.destroy();
  return { failure, state: _state() };
}
/** Hold the actual first uniform binding completion, then disable/destroy its real owner after texture/buffer allocation. */
async function _cancelBinding(destroy: boolean) {
  medium.destroy();
  medium = new AtmosphereMedium(backend);
  configuration.update({ enabled: true, quality: 'low' });
  medium.request(configuration.getResolved());
  const create = backend.createBindGroup.bind(backend);
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  backend.createBindGroup = async (descriptor) => {
    const group = await create(descriptor);
    const entry = Array.from(descriptor.entries)[0]?.resource as GPUBufferBinding | undefined;
    if (entry?.buffer !== undefined) {
      entered();
      await gate;
    }
    return group;
  };
  const work = medium.prepare();
  await ready;
  const during = _state();
  if (destroy) {
    medium.destroy();
  } else {
    configuration.update({ enabled: false });
    medium.request(configuration.getResolved());
  }
  release();
  let failure;
  try {
    await work;
  } catch (error) {
    failure = { name: (error as Error).name, message: String(error) };
  } finally {
    backend.createBindGroup = create;
  }
  medium.destroy();
  return { during, failure, state: _state() };
}
/** Force an actual second texture-view factory failure and verify the old accepted medium is still drawable/owned. */
async function _failReplacement() {
  const before = _state();
  const create = backend.createTextureView.bind(backend);
  let views = 0;
  backend.createTextureView = (texture, descriptor) => {
    if (++views === 2) {
      throw new Error('intentional medium replacement view failure');
    }
    return create(texture, descriptor);
  };
  configuration.update({ enabled: true, quality: 'high' });
  medium.request(configuration.getResolved());
  let failure;
  try {
    await medium.prepare();
  } catch (error) {
    failure = String(error);
  } finally {
    backend.createTextureView = create;
  }
  const after = _state();
  let repeated;
  try {
    await medium.prepare();
  } catch (error) {
    repeated = String(error);
  }
  const noRetry = _state();
  configuration.update({ enabled: false });
  medium.request(configuration.getResolved());
  configuration.update({ enabled: true, parameters: { mieAnisotropy: 0.3 } });
  medium.request(configuration.getResolved());
  await medium.prepare();
  return { before, after, failure, repeated, noRetry, restored: _state() };
}
/** Receive test-only operations. All CPU configuration and GPU content work is executed by actual production modules. */
async function _operation(message: Record<string, unknown>) {
  switch (message.action) {
    case 'computeContract':
      return await _computeContract(message.rejected === true);
    case 'initialize':
      return await _initialize(message.canvas as OffscreenCanvas);
    case 'state':
      return _state();
    case 'frames':
      slots = (message.slots as number) ?? 2;
      return await _frames(message.count as number, message.fault as string | undefined);
    case 'configure':
      configuration.update(message.configuration);
      medium.request(configuration.getResolved());
      if (message.prepare !== false && configuration.getResolved().enabled) {
        await medium.prepare();
      }
      return _state();
    case 'read':
      return await _read(message.kind as 'transmittance' | 'multipleScattering');
    case 'cancelPending':
      return await _cancelPending();
    case 'cancelBinding':
      return await _cancelBinding(false);
    case 'destroyBinding':
      return await _cancelBinding(true);
    case 'failReplacement':
      return await _failReplacement();
    case 'recreate':
      medium.destroy();
      medium = new AtmosphereMedium(backend);
      configuration.update({ enabled: true, quality: 'low' });
      medium.request(configuration.getResolved());
      await medium.prepare();
      return _state();
    case 'invalidate':
      backend.invalidateDevice();
      let failure;
      try {
        await medium.prepare();
      } catch (error) {
        failure = String(error);
      }
      return { failure, state: _state() };
    case 'destroy':
      medium.destroy();
      const state = _state();
      backend.destroy();
      return { state, errors };
    default:
      throw new Error('Unknown atmosphere medium test operation.');
  }
}
scope.onmessage = (event) => {
  void _operation(event.data as Record<string, unknown>).then(
    (result) => scope.postMessage({ id: event.data.id, result }),
    (error) => scope.postMessage({ id: event.data.id, error: (error as Error).stack ?? String(error) })
  );
};
