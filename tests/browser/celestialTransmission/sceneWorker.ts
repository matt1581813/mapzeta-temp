/// <reference types="@webgpu/types" />
import { Cartesian3 } from '@cesium/core';
import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { Scene } from '../../../src/render/scene/Scene.js';
import type { NaturalEnvironment } from '../../../src/render/features/environment/NaturalEnvironment.js';
import type { NaturalCelestialState } from '../../../src/render/features/environment/celestial/NaturalCelestialState.js';
import { SceneColorTarget } from '../../../src/render/gpu/SceneColorTarget.js';
import type { SceneColorSnapshot } from '../../../src/render/gpu/SceneColorTarget.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import type { AtmosphereViewRenderer } from '../../../src/render/features/environment/atmosphere/AtmosphereViewRenderer.js';
import { TransmissionReference } from './TransmissionReference.js';
import { AtmosphereCelestialTransmissionPass } from '../../../src/render/features/environment/atmosphere/AtmosphereCelestialTransmissionPass.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
interface TransmissionAccess {
  readonly sun: SceneColorSnapshot;
  readonly moon: SceneColorSnapshot;
}
interface EnvironmentAccess {
  readonly _celestial: NaturalCelestialState;
  readonly _current:
    | {
        readonly transmission: TransmissionAccess | undefined;
        readonly view: AtmosphereViewRenderer;
        readonly bodies: {
          readonly sun: SceneColorSnapshot | undefined;
          readonly moon: SceneColorSnapshot | undefined;
        };
      }
    | undefined;
}
interface RuntimeAccess {
  readonly _scene: Scene;
  readonly _environment: NaturalEnvironment | undefined;
  readonly _resources: ResourceClient;
  readonly _pipeline: FramePipeline;
}
let backend: WebGPUBackend;
const create = WebGPUBackend.create;
const counts = {
  passes: 0,
  transmissionPasses: 0,
  referencePasses: 0,
  submits: 0,
  textures: 0,
  views: 0,
  groups: 0,
  buffers: 0,
  writes: 0,
};
let failTransmission = false;
/** Native boundary counters do not alter Runtime/Scene/Resource/render behavior. */
WebGPUBackend.create = async function (canvas, surface, color) {
  backend = await create.call(this, canvas, surface, color);
  const device = backend.device;
  const encoder = device.createCommandEncoder.bind(device);
  const submit = device.queue.submit.bind(device.queue);
  const texture = device.createTexture.bind(device);
  const view = backend.createTextureView.bind(backend);
  const group = device.createBindGroup.bind(device);
  const buffer = device.createBuffer.bind(device);
  const write = device.queue.writeBuffer.bind(device.queue);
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
  device.createCommandEncoder = (descriptor) => {
    const result = encoder(descriptor);
    const begin = result.beginRenderPass.bind(result);
    result.beginRenderPass = (descriptor) => {
      if (failTransmission && descriptor.label === 'Sun and Moon atmospheric transmission') {
        failTransmission = false;
        throw new Error('Intentional transmission encoding failure');
      }
      counts.passes++;
      if (descriptor.label === 'Sun and Moon atmospheric transmission') {
        counts.transmissionPasses++;
      }
      if (descriptor.label === 'Original independent single-body transmission') {
        counts.referencePasses++;
      }
      return begin(descriptor);
    };
    return result;
  };
  device.queue.submit = (commands) => {
    counts.submits++;
    submit(commands);
  };
  return backend;
};
const runtime = new SceneWorkerRuntime(scope);
const access = runtime as unknown as RuntimeAccess;
/** Explicit observation only; no production-frame snapshots or RPCs are introduced. */
function _state() {
  const environment = access._environment as unknown as EnvironmentAccess | undefined;
  return {
    serial: backend.frameSubmissionSerial,
    counts: { ...counts },
    transmission: environment?._current?.transmission !== undefined,
    status: access._environment?.snapshot(),
    resources: {
      textures: backend.textureCount,
      buffers: backend.bufferCount,
      registry: backend.resources.resourceCount,
    },
    requests: access._resources.diagnostics,
  };
}
/** Actual ephemeris/Clock drives the camera fixture, including an observer outside atmosphere. */
function _pose(kind: string, altitude: number) {
  const environment = access._environment as unknown as EnvironmentAccess;
  environment._celestial.update(access._scene.clock.currentTime);
  const direction = Cartesian3.normalize(
    kind === 'sun' ? environment._celestial.sunPositionWC : environment._celestial.moonPositionWC,
    new Cartesian3()
  );
  const radius = access._scene.camera.ellipsoid.maximumRadius + altitude;
  return {
    destination: { x: direction.x * radius, y: direction.y * radius, z: direction.z * radius },
    orientation: { direction, up: Math.abs(direction.z) > 0.9 ? { x: 0, y: 1, z: 0 } : { x: 0, y: 0, z: 1 } },
  };
}
/** Add original reference draws/copies to one actually delivered Scene frame; native queue acceptance is recorded before mapping. */
async function _capture() {
  const record = (access._environment as unknown as EnvironmentAccess)._current!;
  const transmission = record.transmission!;
  if (transmission === undefined) {
    throw new Error('Actual transmission producer is missing.');
  }
  const before = _state();
  const reference = await TransmissionReference.create(
    backend,
    [record.bodies.sun!, record.bodies.moon!],
    [transmission.sun, transmission.moon],
    record.view.transmittance.view,
    record.view.parameterValues
  );
  const begin = backend.beginFrame.bind(backend);
  const end = backend.endFrame.bind(backend);
  let encoder: GPUCommandEncoder | undefined;
  let accept!: (value: {
    serialDelta: number;
    submitDelta: number;
    pairedPasses: number;
    referencePasses: number;
  }) => void;
  let reject!: (error: unknown) => void;
  const accepted = new Promise<{
    serialDelta: number;
    submitDelta: number;
    pairedPasses: number;
    referencePasses: number;
  }>((resolve, failure) => {
    accept = resolve;
    reject = failure;
  });
  let countsAtBegin: typeof counts;
  backend.beginFrame = () => {
    countsAtBegin = { ...counts };
    encoder = begin();
    return encoder;
  };
  backend.endFrame = () => {
    const serial = backend.frameSubmissionSerial;
    try {
      reference.encode(encoder!);
      end();
      accept({
        serialDelta: backend.frameSubmissionSerial - serial,
        submitDelta: counts.submits - countsAtBegin.submits,
        pairedPasses: counts.transmissionPasses - countsAtBegin.transmissionPasses,
        referencePasses: counts.referencePasses - countsAtBegin.referencePasses,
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
/** Original failure does not submit a partial Scene and must release every output attachment borrow. */
function _manual(fault: boolean, submitFault: boolean) {
  const before = _state();
  const submit = backend.device.queue.submit.bind(backend.device.queue);
  failTransmission = fault;
  if (submitFault) {
    backend.device.queue.submit = () => {
      throw new Error('Intentional transmission queue rejection');
    };
  }
  let failure;
  try {
    access._pipeline.render(performance.now());
  } catch (error) {
    failure = String(error);
  } finally {
    failTransmission = false;
    backend.device.queue.submit = submit;
  }
  const current = (access._environment as unknown as EnvironmentAccess)._current!;
  const pass = current.transmission as unknown as {
    readonly _attachments: readonly { readonly view: GPUTextureView | undefined }[];
  };
  return {
    before,
    after: _state(),
    failure,
    borrowedViewsReleased: pass._attachments.every((attachment) => attachment.view === undefined),
  };
}
/** Original unprepared/destroyed/compile-rejected lifetime assertions use the actual current Scene/device and native transaction. */
async function _lifetime() {
  const record = (access._environment as unknown as EnvironmentAccess)._current!;
  const owner = new AtmosphereCelestialTransmissionPass({
    backend,
    view: record.view,
    bodies: record.bodies,
  });
  const start = _state();
  let unprepared: string | undefined;
  let destroyed: string | undefined;
  let rejected: string | undefined;
  let encoder = backend.beginFrame();
  try {
    owner.encode(encoder, record.view.currentFrame!);
  } catch (error) {
    unprepared = String(error);
  } finally {
    backend.abortFrame();
  }
  const accessOwner = owner as unknown as {
    readonly _attachments: readonly { readonly view: GPUTextureView | undefined }[];
  };
  const afterUnprepared = accessOwner._attachments.every((attachment) => attachment.view === undefined);
  owner.destroy();
  encoder = backend.beginFrame();
  try {
    owner.encode(encoder, record.view.currentFrame!);
  } catch (error) {
    destroyed = String(error);
  } finally {
    backend.abortFrame();
  }
  const other = new AtmosphereCelestialTransmissionPass({
    backend,
    view: record.view,
    bodies: record.bodies,
  });
  const acquire = backend.shaderCompiler.acquireModule;
  backend.shaderCompiler.acquireModule = async () => {
    throw new Error('compile rejected');
  };
  try {
    await other.prepare();
  } catch (error) {
    rejected = String(error);
  } finally {
    backend.shaderCompiler.acquireModule = acquire;
  }
  const afterRejected = (
    other as unknown as { readonly _attachments: readonly { readonly view: GPUTextureView | undefined }[] }
  )._attachments.every((attachment) => attachment.view === undefined);
  return {
    start,
    unprepared,
    destroyed,
    rejected,
    afterUnprepared,
    afterRejected,
    retired: other.destroyed,
    after: _state(),
  };
}
/** Partial real texture/view failure and an actually created lunar/solar material group held across owner cancellation. */
async function _partialAndLate() {
  const record = (access._environment as unknown as EnvironmentAccess)._current!;
  const before = _state();
  const partial = new AtmosphereCelestialTransmissionPass({
    backend,
    view: record.view,
    bodies: record.bodies,
  });
  const nativeView = backend.createTextureView;
  let partialFailure: string | undefined;
  backend.createTextureView = () => {
    backend.createTextureView = nativeView;
    throw new Error('Intentional transmission target view failure');
  };
  try {
    await partial.prepare();
  } catch (error) {
    partialFailure = String(error);
  } finally {
    backend.createTextureView = nativeView;
  }
  const partialAfter = _state();
  const rawOwner = new SceneColorTarget(backend);
  const raw = rawOwner.prepare({
    width: record.bodies.sun!.width,
    height: record.bodies.sun!.height,
    format: 'rgba16float',
  });
  rawOwner.publish(raw);
  const controller = new AbortController();
  const late = new AtmosphereCelestialTransmissionPass({
    backend,
    view: record.view,
    bodies: { sun: raw, moon: record.bodies.moon },
    signal: controller.signal,
  });
  const nativeGroup = backend.createBindGroup.bind(backend);
  let release!: () => void;
  let held!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const arrived = new Promise<void>((resolve) => {
    held = resolve;
  });
  backend.createBindGroup = async (descriptor) => {
    const group = await nativeGroup(descriptor);
    if (Array.from(descriptor.entries).length === 3) {
      held();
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
    await arrived;
    controller.abort();
    release();
    outcome = await pending;
  } finally {
    backend.createBindGroup = nativeGroup;
    release();
    late.destroy();
    rawOwner.destroy();
  }
  return {
    before,
    partialFailure,
    partialRetired: partial.destroyed,
    partialAfter,
    late: outcome,
    lateRetired: late.destroyed,
    after: _state(),
  };
}
/** Test-only command boundary; raw readback will consume actual product transmission outputs after this missing-capability check. */
async function _command(request: Record<string, unknown>): Promise<unknown> {
  if (request.action === 'state') {
    return _state();
  }
  if (request.action === 'pose') {
    return _pose(request.kind as string, request.altitude as number);
  }
  if (request.action === 'capture') {
    return _capture();
  }
  if (request.action === 'manual') {
    return _manual(request.fault === true, request.submitFault === true);
  }
  if (request.action === 'lifetime') {
    return _lifetime();
  }
  if (request.action === 'partialAndLate') {
    return _partialAndLate();
  }
  throw new Error('Unknown transmission probe action.');
}
scope.onmessage = (event) => {
  if (event.data?.type === 'connectTransmissionProbe') {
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
