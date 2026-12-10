/// <reference types="@webgpu/types" />
import { Cartesian3 } from '@cesium/core';
import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { Scene } from '../../../src/render/scene/Scene.js';
import type { NaturalEnvironment } from '../../../src/render/features/environment/NaturalEnvironment.js';
import type { NaturalCelestialState } from '../../../src/render/features/environment/celestial/NaturalCelestialState.js';
import type { SceneColorSnapshot } from '../../../src/render/gpu/SceneColorTarget.js';
import type { SceneColorTarget } from '../../../src/render/gpu/SceneColorTarget.js';
import type { SolarView } from '../../../src/render/features/environment/celestial/SolarViewState.js';
import type { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { SunBloomRenderer } from '../../../src/render/features/postProcess/bloom/SunBloomRenderer.js';
import { runBloomNumerics } from './BloomNumerics.js';
import { BloomReference } from './BloomReference.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
interface RuntimeAccess {
  readonly _scene: Scene;
  readonly _environment: NaturalEnvironment;
  readonly _pipeline: FramePipeline;
  readonly _resources: ResourceClient;
}
interface EnvironmentAccess {
  readonly _celestial: NaturalCelestialState;
  readonly _bodies: { readonly sunView: SolarView | undefined };
  readonly _current:
    | {
        readonly bloom: SunBloomRenderer | undefined;
        readonly bodies: { readonly sun: SceneColorSnapshot | undefined };
      }
    | undefined;
  readonly _preparation: unknown;
}
let backend: WebGPUBackend;
let failStage = 0;
let held = false;
let releaseBinding: (() => void) | undefined;
let restoreBinding: (() => void) | undefined;
const counts = {
  passes: 0,
  bloomPasses: 0,
  referencePasses: 0,
  textures: 0,
  views: 0,
  groups: 0,
  buffers: 0,
  writes: 0,
  submits: 0,
};
const create = WebGPUBackend.create;
/** Native counters preserve actual Renderer/runtime behavior. */
WebGPUBackend.create = async function (canvas, surface, color) {
  backend = await create.call(this, canvas, surface, color);
  const device = backend.device;
  const texture = device.createTexture.bind(device);
  const view = backend.createTextureView.bind(backend);
  const group = device.createBindGroup.bind(device);
  const buffer = device.createBuffer.bind(device);
  const write = device.queue.writeBuffer.bind(device.queue);
  const submit = device.queue.submit.bind(device.queue);
  const encoder = device.createCommandEncoder.bind(device);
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
    counts.writes++;
    write(...args);
  };
  device.queue.submit = (commands) => {
    counts.submits++;
    submit(commands);
  };
  device.createCommandEncoder = (descriptor) => {
    const result = encoder(descriptor);
    const begin = result.beginRenderPass.bind(result);
    result.beginRenderPass = (descriptor) => {
      if (descriptor.label?.startsWith('Solar bloom ')) {
        if (failStage > 0 && --failStage === 0) {
          throw new Error('Intentional solar bloom stage failure');
        }
        counts.bloomPasses++;
      }
      if (descriptor.label === 'Original reference solar bloom') {
        counts.referencePasses++;
      }
      counts.passes++;
      return begin(descriptor);
    };
    return result;
  };
  return backend;
};
const runtime = new SceneWorkerRuntime(scope);
const access = runtime as unknown as RuntimeAccess;
/** Explicit probe reads only, outside ordinary frame execution. */
function _state() {
  const environment = access._environment as unknown as EnvironmentAccess;
  return {
    serial: backend.frameSubmissionSerial,
    counts: { ...counts },
    resources: {
      textures: backend.textureCount,
      buffers: backend.bufferCount,
      registry: backend.resources.resourceCount,
    },
    requests: access._resources.diagnostics,
    status: access._environment?.snapshot(),
    bloom: environment?._current?.bloom !== undefined,
    preparing: environment?._preparation !== undefined,
    held,
    frameActive: backend.frameActive,
  };
}
/** Original fixture faces actual solar ECEF from a fixed20Mm observer; front/back is a true camera-plane crossing. */
function _pose(front: boolean) {
  const environment = access._environment as unknown as EnvironmentAccess;
  environment._celestial.update(access._scene.clock.currentTime);
  const destination = new Cartesian3(26378137, 0, 0);
  const direction = Cartesian3.normalize(
    Cartesian3.subtract(environment._celestial.sunPositionWC, destination, new Cartesian3()),
    new Cartesian3()
  );
  if (!front) {
    Cartesian3.negate(direction, direction);
  }
  const right = Cartesian3.normalize(
    Cartesian3.cross(direction, Cartesian3.UNIT_Z, new Cartesian3()),
    new Cartesian3()
  );
  const up = Cartesian3.cross(right, direction, new Cartesian3());
  return { destination, orientation: { direction, up } };
}
/** Capture one actually delivered ordinary frame's native pass/submit increments, with no extra frame or GPU wait. */
async function _sample() {
  const begin = backend.beginFrame.bind(backend);
  const end = backend.endFrame.bind(backend);
  let previous!: typeof counts;
  let serial = 0;
  let accept!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const result = new Promise((resolve, failure) => {
    accept = resolve;
    reject = failure;
  });
  backend.beginFrame = () => {
    previous = { ...counts };
    serial = backend.frameSubmissionSerial;
    return begin();
  };
  backend.endFrame = () => {
    try {
      end();
      const environment = access._environment as unknown as EnvironmentAccess;
      const delta = Cartesian3.normalize(
        Cartesian3.subtract(
          environment._celestial.sunPositionWC,
          access._scene.camera.positionWC,
          new Cartesian3()
        ),
        new Cartesian3()
      );
      const v = access._scene.camera.frameView.viewMatrix;
      const z = v[2]! * delta.x + v[6]! * delta.y + v[10]! * delta.z;
      accept({
        serialDelta: backend.frameSubmissionSerial - serial,
        submitDelta: counts.submits - previous.submits,
        bloomPasses: counts.bloomPasses - previous.bloomPasses,
        nativePasses: counts.passes - previous.passes,
        z,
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
    return await result;
  } finally {
    backend.beginFrame = begin;
    backend.endFrame = end;
  }
}
/** Compare all actual intermediates to manually bound production kernels on the same Scene submit. */
async function _reference() {
  const environment = access._environment as unknown as EnvironmentAccess;
  const bloom = environment._current!.bloom as unknown as {
    readonly _source: SceneColorSnapshot;
    readonly _targets: readonly SceneColorTarget[];
  };
  const before = _state();
  const reference = await BloomReference.create(
    backend,
    bloom._source,
    bloom._targets.map((target) => target.snapshot!),
    access._scene.camera.frameView,
    environment._bodies.sunView!,
    access._environment.snapshot().requested.naturalLighting.exposureEV100
  );
  const begin = backend.beginFrame.bind(backend);
  const end = backend.endFrame.bind(backend);
  let encoder: GPUCommandEncoder | undefined;
  let previous!: typeof counts;
  let serial = 0;
  let accept!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const accepted = new Promise((resolve, failure) => {
    accept = resolve;
    reject = failure;
  });
  backend.beginFrame = () => {
    previous = { ...counts };
    serial = backend.frameSubmissionSerial;
    encoder = begin();
    return encoder;
  };
  backend.endFrame = () => {
    try {
      reference.encode(encoder!);
      end();
      accept({
        serialDelta: backend.frameSubmissionSerial - serial,
        submitDelta: counts.submits - previous.submits,
        productPasses: counts.bloomPasses - previous.bloomPasses,
        referencePasses: counts.referencePasses - previous.referencePasses,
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
    const identity = await accepted;
    const readback = await reference.read();
    return { before, identity, ...readback };
  } finally {
    backend.beginFrame = begin;
    backend.endFrame = end;
    reference.destroy();
  }
}
/** Actual Scene encode/submit fault boundaries while its ordinary scheduler is explicitly paused. */
function _manual(fault: string | undefined) {
  const before = _state();
  const submit = backend.device.queue.submit.bind(backend.device.queue);
  const end = backend.endNativeFrame.bind(backend);
  if (fault === 'stage') {
    failStage = 2;
  }
  if (fault === 'beforeSubmit') {
    backend.device.queue.submit = () => {
      throw new Error('Intentional solar bloom queue rejection');
    };
  }
  if (fault === 'afterSubmit') {
    backend.endNativeFrame = () => {
      end();
      throw new Error('Intentional solar bloom after-submit observer');
    };
  }
  let failure;
  try {
    access._pipeline.render(performance.now());
  } catch (error) {
    failure = String(error);
  } finally {
    failStage = 0;
    backend.device.queue.submit = submit;
    backend.endNativeFrame = end;
  }
  const bloom = (access._environment as unknown as EnvironmentAccess)._current!.bloom as unknown as {
    readonly _passes: readonly { readonly _attachment: { readonly view: GPUTextureView | undefined } }[];
  };
  return {
    before,
    after: _state(),
    failure,
    viewsReleased: bloom._passes.every((pass) => pass._attachment.view === undefined),
  };
}
/** Actual partial target failure and created native material held across cancellation, with original parents kept live. */
async function _lifetime() {
  const before = _state();
  const source = (access._environment as unknown as EnvironmentAccess)._current!.bodies.sun!;
  const partial = new SunBloomRenderer(backend, source);
  const nativeView = backend.createTextureView;
  let remaining = 2;
  let partialError;
  backend.createTextureView = (parent, descriptor) => {
    if (--remaining === 0) {
      backend.createTextureView = nativeView;
      throw new Error('Intentional solar bloom partial view failure');
    }
    return nativeView.call(backend, parent, descriptor);
  };
  try {
    await partial.prepare();
  } catch (error) {
    partialError = String(error);
  } finally {
    backend.createTextureView = nativeView;
  }
  const afterPartial = _state();
  const controller = new AbortController();
  const late = new SunBloomRenderer(backend, source, controller.signal);
  const nativeGroup = backend.createBindGroup.bind(backend);
  let release!: () => void;
  let arrived!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const arrival = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  backend.createBindGroup = async (descriptor) => {
    const group = await nativeGroup(descriptor);
    if (Array.from(descriptor.entries).length === 2) {
      arrived();
      await gate;
    }
    return group;
  };
  const pending = late.prepare().then(
    () => ({ ok: true, error: '' }),
    (error) => ({ ok: false, error: String(error) })
  );
  let outcome;
  try {
    await arrival;
    controller.abort();
    release();
    outcome = await pending;
  } finally {
    backend.createBindGroup = nativeGroup;
    release();
    late.destroy();
  }
  return {
    before,
    partialError,
    partialOutput: partial.output !== undefined,
    afterPartial,
    late: outcome,
    lateOutput: late.output !== undefined,
    after: _state(),
  };
}
/** Only actual Scene/native test boundaries; no production frame or message owner is replaced. */
async function _command(request: Record<string, unknown>): Promise<unknown> {
  if (request.action === 'state') {
    return _state();
  }
  if (request.action === 'pose') {
    return _pose(request.front === true);
  }
  if (request.action === 'numerics') {
    return runBloomNumerics(backend);
  }
  if (request.action === 'sample') {
    return _sample();
  }
  if (request.action === 'manual') {
    return _manual(request.fault as string | undefined);
  }
  if (request.action === 'lifetime') {
    return _lifetime();
  }
  if (request.action === 'reference') {
    return _reference();
  }
  if (request.action === 'failView') {
    const native = backend.createTextureView.bind(backend);
    let remaining = request.nth as number;
    backend.createTextureView = (parent, descriptor) => {
      if (--remaining === 0) {
        backend.createTextureView = native;
        throw new Error('Intentional solar bloom view creation failure');
      }
      return native(parent, descriptor);
    };
    return true;
  }
  if (request.action === 'holdBinding') {
    const native = backend.createBindGroup.bind(backend);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    held = false;
    releaseBinding = release;
    restoreBinding = () => {
      backend.createBindGroup = native;
    };
    backend.createBindGroup = async (descriptor) => {
      const group = await native(descriptor);
      if (!held && Array.from(descriptor.entries).length === 2) {
        held = true;
        await gate;
      }
      return group;
    };
    return true;
  }
  if (request.action === 'releaseBinding') {
    restoreBinding?.();
    restoreBinding = undefined;
    const release = releaseBinding;
    releaseBinding = undefined;
    release?.();
    return _state();
  }
  throw new Error('Unknown solar bloom probe action.');
}
scope.onmessage = (event) => {
  if (event.data?.type === 'connectBloomProbe') {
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
