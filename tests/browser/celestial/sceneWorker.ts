/// <reference types="@webgpu/types" />
import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { CelestialPixelFixture } from './CelestialPixelFixture.js';
import type { SolarPixelInput } from './CelestialPixelFixture.js';
import { CelestialBodyResources } from '../../../src/render/features/environment/celestial/CelestialBodyResources.js';
import { LunarTexture } from '../../../src/render/features/environment/celestial/LunarTexture.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const counts = { textures: 0, views: 0, groups: 0, buffers: 0, renderPasses: 0, bufferWrites: 0, submits: 0 };
let backend: WebGPUBackend;
interface RuntimeAccess {
  readonly _resources: ResourceClient;
}
const originalCreate = WebGPUBackend.create;
/** Passive native factory counters stay inside this diagnostic Worker; all actual Runtime/frame/submit behavior is production. */
WebGPUBackend.create = async function (canvas, surface, color) {
  backend = await originalCreate.call(this, canvas, surface, color);
  const device = backend.device;
  const texture = device.createTexture.bind(device);
  const view = backend.createTextureView.bind(backend);
  const group = device.createBindGroup.bind(device);
  const buffer = device.createBuffer.bind(device);
  const write = device.queue.writeBuffer.bind(device.queue);
  const submit = device.queue.submit.bind(device.queue);
  const createEncoder = device.createCommandEncoder.bind(device);
  device.createTexture = (descriptor) => {
    counts.textures++;
    return texture(descriptor);
  };
  backend.createTextureView = (parent, descriptor) => {
    counts.views++;
    return view(parent, descriptor);
  };
  device.createBindGroup = (descriptor) => {
    counts.groups++;
    return group(descriptor);
  };
  device.createBuffer = (descriptor) => {
    counts.buffers++;
    return buffer(descriptor);
  };
  device.queue.writeBuffer = (...args: Parameters<GPUQueue['writeBuffer']>) => {
    counts.bufferWrites++;
    write(...args);
  };
  device.queue.submit = (commands) => {
    counts.submits++;
    submit(commands);
  };
  device.createCommandEncoder = (descriptor) => {
    const encoder = createEncoder(descriptor);
    const begin = encoder.beginRenderPass.bind(encoder);
    encoder.beginRenderPass = (pass) => {
      counts.renderPasses++;
      return begin(pass);
    };
    return encoder;
  };
  return backend;
};
const runtime = new SceneWorkerRuntime(scope);
const access = runtime as unknown as RuntimeAccess;
/** Explicit diagnostic snapshots only; no observation is added to product frames. */
function _state() {
  return {
    serial: backend.frameSubmissionSerial,
    resources: {
      textures: backend.textureCount,
      buffers: backend.bufferCount,
      registry: backend.resources.resourceCount,
    },
    counts: { ...counts },
    resourceClient: access._resources.diagnostics,
    frameActive: backend.frameActive,
  };
}
/** Encode requested component work in exactly one naturally delivered original Scene frame; freeze counters before asynchronous mapping. */
async function _transaction(fixture: CelestialPixelFixture, retireBeforeSubmit = true) {
  const begin = backend.beginFrame.bind(backend);
  const end = backend.endFrame.bind(backend);
  let encoder: GPUCommandEncoder | undefined;
  let accept!: (value: unknown) => void;
  let reject!: (reason: unknown) => void;
  const accepted = new Promise((resolve, failure) => {
    accept = resolve;
    reject = failure;
  });
  backend.beginFrame = () => {
    encoder = begin();
    return encoder;
  };
  backend.endFrame = () => {
    const before = _state();
    try {
      fixture.encode(encoder!, retireBeforeSubmit);
      end();
      const after = _state();
      accept({
        before,
        after,
        extraSubmits: after.counts.submits - before.counts.submits - (after.serial - before.serial),
      });
    } catch (error) {
      reject(error);
      throw error;
    } finally {
      backend.beginFrame = begin;
      backend.endFrame = end;
    }
  };
  try {
    const transaction = await accepted;
    const pixels = await fixture.read();
    return { transaction, pixels };
  } finally {
    backend.beginFrame = begin;
    backend.endFrame = end;
  }
}
/** Hold one genuine async native result then retire its real owner; no fake GPU handle is returned. */
async function _late(kind: 'pipeline' | 'binding', url: string) {
  const baseline = _state();
  const lunar = kind === 'binding' ? new LunarTexture(backend, access._resources, url) : undefined;
  if (lunar !== undefined) {
    await lunar.prepare();
  }
  const before = _state();
  const body = new CelestialBodyResources(backend, {
    kind: kind === 'pipeline' ? 'sun' : 'moon',
    format: kind === 'pipeline' ? 'rgba16float' : 'rgba8unorm',
    ...(lunar === undefined ? {} : { texture: { view: lunar.view, sampler: lunar.sampler } }),
  });
  const nativePipeline = backend.createRenderPipelineAsync.bind(backend);
  const nativeBinding = backend.createBindGroup.bind(backend);
  let release!: () => void;
  let entered!: () => void;
  let held = false;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  if (kind === 'pipeline') {
    backend.createRenderPipelineAsync = async (descriptor) => {
      const actual = await nativePipeline(descriptor);
      if (!held) {
        held = true;
        entered();
        await gate;
      }
      return actual;
    };
  } else {
    backend.createBindGroup = async (descriptor) => {
      const actual = await nativeBinding(descriptor);
      if (!held && Array.from(descriptor.entries).length === 2) {
        held = true;
        entered();
        await gate;
      }
      return actual;
    };
  }
  const work = body.prepare();
  let failure;
  try {
    await ready;
    body.destroy();
    let prepareAfterDestroyRejected = false;
    try {
      body.prepare();
    } catch {
      prepareAfterDestroyRejected = true;
    }
    release();
    try {
      await work;
    } catch (error) {
      failure = String(error);
    }
    return { kind, before, after: _state(), failure, prepareAfterDestroyRejected };
  } finally {
    release();
    backend.createRenderPipelineAsync = nativePipeline;
    backend.createBindGroup = nativeBinding;
    body.destroy();
    lunar?.destroy();
    if (JSON.stringify(_state().resources) !== JSON.stringify(baseline.resources)) {
      throw new Error('Late celestial preparation leaked actual resource parents.');
    }
  }
}
/** Hold a real Resource Worker bitmap after delivery, cancel its lunar owner, and prove the late bitmap closes without a GPU upload. */
async function _lateTexture(url: string) {
  const resources = access._resources;
  const image = resources.image.bind(resources);
  const before = _state();
  let release!: () => void;
  let entered!: () => void;
  let bitmap: ImageBitmap | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  resources.image = (options, priority) => {
    const operation = image(options, priority);
    return {
      ...operation,
      promise: (async () => {
        bitmap = await operation.promise;
        entered();
        await gate;
        return bitmap;
      })(),
    };
  };
  const owner = new LunarTexture(backend, resources, url);
  const work = owner.prepare();
  let failure;
  try {
    await ready;
    const delivered = { width: bitmap!.width, height: bitmap!.height };
    owner.destroy();
    release();
    try {
      await work;
    } catch (error) {
      failure = String(error);
    }
    return {
      before,
      after: _state(),
      delivered,
      closed: { width: bitmap!.width, height: bitmap!.height },
      failure,
    };
  } finally {
    release();
    resources.image = image;
    owner.destroy();
  }
}
/** Decode a real one-row PNG exceeding the actual device width through Resource Worker; reject before any native GPU allocation. */
async function _oversizedTexture() {
  const width = backend.device.limits.maxTextureDimension2D + 1;
  const canvas = new OffscreenCanvas(width, 1);
  canvas.getContext('2d');
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  const url = URL.createObjectURL(blob);
  const owner = new LunarTexture(backend, access._resources, url);
  const before = _state();
  let failure;
  try {
    try {
      await owner.prepare();
    } catch (error) {
      failure = String(error);
    }
    return { width, before, after: _state(), failure };
  } finally {
    owner.destroy();
    URL.revokeObjectURL(url);
  }
}
/** Keep one real prepared body active across24 new Scene frames; readback occurs only after restoring the ordinary hook. */
async function _stable(inputs: readonly SolarPixelInput[]) {
  const baseline = _state();
  const fixture = await CelestialPixelFixture.solar(backend, inputs.slice(0, 1), false);
  const begin = backend.beginFrame.bind(backend);
  const end = backend.endFrame.bind(backend);
  let encoder: GPUCommandEncoder | undefined;
  let remaining = 24;
  let accept!: (value: unknown) => void;
  let reject!: (reason: unknown) => void;
  const complete = new Promise((resolve, failure) => {
    accept = resolve;
    reject = failure;
  });
  await _transaction(fixture, false);
  const before = _state();
  backend.beginFrame = () => {
    encoder = begin();
    return encoder;
  };
  backend.endFrame = () => {
    try {
      fixture.encode(encoder!, false);
      end();
      if (--remaining === 0) {
        backend.beginFrame = begin;
        backend.endFrame = end;
        accept(_state());
      }
    } catch (error) {
      backend.beginFrame = begin;
      backend.endFrame = end;
      reject(error);
      throw error;
    }
  };
  try {
    const after = await complete;
    return { before, after, pixels: await fixture.read(), baseline };
  } finally {
    backend.beginFrame = begin;
    backend.endFrame = end;
    fixture.destroy();
  }
}
/** Route only explicit test controls; the formal Runtime owns all normal messages and the actual Resource Worker. */
async function _command(request: Record<string, unknown>): Promise<unknown> {
  if (request.action === 'state') {
    return _state();
  }
  if (request.action === 'oversizedTexture') {
    return _oversizedTexture();
  }
  if (request.action === 'lateTexture') {
    return _lateTexture(request.url as string);
  }
  if (request.action === 'late') {
    return _late(request.kind as 'pipeline' | 'binding', request.url as string);
  }
  if (request.action === 'stable') {
    const result = await _stable(request.inputs as unknown as readonly SolarPixelInput[]);
    return { ...result, retired: _state() };
  }
  let fixture: CelestialPixelFixture;
  if (request.action === 'solar') {
    fixture = await CelestialPixelFixture.solar(
      backend,
      request.inputs as unknown as readonly SolarPixelInput[]
    );
  } else if (request.action === 'moon') {
    fixture = await CelestialPixelFixture.lunar(backend, access._resources, request.url as string);
  } else {
    throw new Error('Unknown celestial native test action.');
  }
  const before = _state();
  const layout = fixture.uniformLayout;
  try {
    return { ...(await _transaction(fixture)), before, uniformLayout: layout };
  } finally {
    fixture.destroy();
  }
}
scope.onmessage = (event) => {
  if (event.data?.type === 'connectCelestialProbe') {
    const port = event.data.port as MessagePort;
    port.onmessage = (message) => {
      void _command(message.data as Record<string, unknown>).then(
        (result) => port.postMessage({ id: message.data.id, result }),
        (error) => port.postMessage({ id: message.data.id, error: String(error) })
      );
    };
    port.start();
  } else {
    void runtime.handleMessage(event.data);
  }
};
