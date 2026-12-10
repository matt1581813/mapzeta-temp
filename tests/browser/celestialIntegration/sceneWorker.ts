/// <reference types="@webgpu/types" />
import { Cartesian3 } from '@cesium/core';
import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { Scene } from '../../../src/render/scene/Scene.js';
import type { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import type { NaturalEnvironment } from '../../../src/render/features/environment/NaturalEnvironment.js';
import type { NaturalCelestialState } from '../../../src/render/features/environment/celestial/NaturalCelestialState.js';
import type { SceneColorSnapshot } from '../../../src/render/gpu/SceneColorTarget.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { AtmosphereViewRenderer } from '../../../src/render/features/environment/atmosphere/AtmosphereViewRenderer.js';
import type { CelestialEnvironment } from '../../../src/render/features/environment/celestial/CelestialEnvironment.js';
import type { CameraProjection } from '../../../src/shared/protocol/CameraProtocol.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
interface RuntimeAccess {
  readonly _backend: WebGPUBackend;
  readonly _scene: Scene;
  readonly _pipeline: FramePipeline;
  readonly _environment: NaturalEnvironment | undefined;
  readonly _resources: ResourceClient;
}
interface TargetsAccess {
  readonly sun: SceneColorSnapshot | undefined;
  readonly moon: SceneColorSnapshot | undefined;
  readonly sunCleared: boolean;
  readonly moonCleared: boolean;
}
interface EnvironmentAccess {
  readonly _celestial: NaturalCelestialState;
  readonly _current:
    | { readonly bodies: TargetsAccess | undefined; readonly view: AtmosphereViewRenderer | undefined }
    | undefined;
  readonly _bodies: CelestialEnvironment;
  readonly _preparation: unknown;
  readonly _ready: unknown;
  readonly _resizeWork: unknown;
}
interface BodyAccess {
  readonly _sunWork: unknown;
  readonly _moonWork: unknown;
  readonly _sun: unknown;
  readonly _moon: unknown;
  readonly _moonPending: unknown;
}
let backend: WebGPUBackend;
let failLunarClear = false;
let held = false;
let releaseBinding: (() => void) | undefined;
let restoreBinding: (() => void) | undefined;
const counts = {
  textures: 0,
  views: 0,
  groups: 0,
  buffers: 0,
  bufferWrites: 0,
  renderPasses: 0,
  computePasses: 0,
  submits: 0,
  sunDraws: 0,
  moonDraws: 0,
  sunClears: 0,
  moonClears: 0,
};
const create = WebGPUBackend.create;
/** Record actual native pass identities/factories without changing the production Runtime/Scene/Resource/frame owner. */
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
    counts.bufferWrites++;
    write(...args);
  };
  device.queue.submit = (commands) => {
    counts.submits++;
    submit(commands);
  };
  device.createCommandEncoder = (descriptor) => {
    const result = encoder(descriptor);
    const begin = result.beginRenderPass.bind(result);
    const compute = result.beginComputePass.bind(result);
    result.beginComputePass = (descriptor) => {
      counts.computePasses++;
      return compute(descriptor);
    };
    result.beginRenderPass = (descriptor) => {
      const label = descriptor.label;
      if (failLunarClear && label === 'Clear lunar layer') {
        failLunarClear = false;
        throw new Error('intentional ordinary celestial partial clear failure');
      }
      counts.renderPasses++;
      if (label === 'Celestial sun disk') {
        counts.sunDraws++;
      }
      if (label === 'Celestial moon disk') {
        counts.moonDraws++;
      }
      if (label === 'Clear solar layer') {
        counts.sunClears++;
      }
      if (label === 'Clear lunar layer') {
        counts.moonClears++;
      }
      return begin(descriptor);
    };
    return result;
  };
  return backend;
};
const runtime = new SceneWorkerRuntime(scope);
const access = runtime as unknown as RuntimeAccess;
/** Explicit test-port observation only; no frame-time snapshot, RPC or diagnostic notification is added to product code. */
function _state() {
  const environment = access._environment as unknown as EnvironmentAccess | undefined;
  const bodies = environment?._current?.bodies;
  const programs = environment?._bodies as unknown as BodyAccess | undefined;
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
    preparing: environment?._preparation !== undefined,
    bodyWork: programs?._sunWork !== undefined || programs?._moonWork !== undefined,
    programs: {
      sun: programs?._sun !== undefined,
      moon: programs?._moon !== undefined,
      moonPending: programs?._moonPending !== undefined,
    },
    readyCandidate: environment?._ready !== undefined,
    resizePreparing: environment?._resizeWork !== undefined,
    width: backend.width,
    height: backend.height,
    held,
    viewStats:
      environment?._current?.view === undefined ? undefined : { ...environment._current.view.statistics },
    bodies:
      bodies === undefined
        ? undefined
        : {
            sun:
              bodies.sun === undefined
                ? undefined
                : {
                    view: backend.resources.get(bodies.sun.view)?.id,
                    width: bodies.sun.width,
                    height: bodies.sun.height,
                  },
            moon:
              bodies.moon === undefined
                ? undefined
                : {
                    view: backend.resources.get(bodies.moon.view)?.id,
                    width: bodies.moon.width,
                    height: bodies.moon.height,
                  },
            sunCleared: bodies.sunCleared,
            moonCleared: bodies.moonCleared,
          },
    frameActive: backend.frameActive,
  };
}
/** Derive a viewing pose from the real Scene Clock/ephemeris, never a substituted body position. */
function _pose(kind: 'sun' | 'moon' | 'both', opposite: boolean) {
  const environment = access._environment as unknown as EnvironmentAccess;
  if (environment === undefined) {
    throw new Error('Create ordinary environment before requesting its actual celestial pose.');
  }
  environment._celestial.update(access._scene.clock.currentTime);
  const position =
    kind === 'moon' ? environment._celestial.moonPositionWC : environment._celestial.sunPositionWC;
  const direction = Cartesian3.normalize(position, new Cartesian3());
  if (kind === 'both') {
    Cartesian3.add(
      direction,
      Cartesian3.normalize(environment._celestial.moonPositionWC, new Cartesian3()),
      direction
    );
    Cartesian3.normalize(direction, direction);
  }
  const radius = access._scene.camera.ellipsoid.maximumRadius + 10000;
  return {
    destination: { x: direction.x * radius, y: direction.y * radius, z: direction.z * radius },
    orientation: {
      direction: {
        x: direction.x * (opposite ? -1 : 1),
        y: direction.y * (opposite ? -1 : 1),
        z: direction.z * (opposite ? -1 : 1),
      },
      up: Math.abs(direction.z) > 0.9 ? { x: 0, y: 1, z: 0 } : { x: 0, y: 0, z: 1 },
    },
  };
}
/** Explicit paused-only original frame fault transactions; ordinary windows continue to use real Worker rAF. */
function _manual(fault: string | undefined) {
  const before = _state();
  const submit = backend.device.queue.submit.bind(backend.device.queue);
  const end = backend.endNativeFrame.bind(backend);
  if (fault === 'beforeSubmit') {
    backend.device.queue.submit = () => {
      throw new Error('intentional ordinary celestial before-submit failure');
    };
  }
  if (fault === 'afterSubmit') {
    backend.endNativeFrame = () => {
      end();
      throw new Error('intentional ordinary celestial after-submit observer failure');
    };
  }
  if (fault === 'partialClear') {
    failLunarClear = true;
  }
  let failure;
  try {
    access._pipeline.render(performance.now());
  } catch (error) {
    failure = String(error);
  } finally {
    backend.device.queue.submit = submit;
    backend.endNativeFrame = end;
    failLunarClear = false;
  }
  return { before, after: _state(), failure };
}
/** Control only actual observation/Camera/fault boundaries; scene and native producers remain production implementations. */
async function _command(request: Record<string, unknown>): Promise<unknown> {
  if (request.action === 'state') {
    return _state();
  }
  if (request.action === 'pose') {
    return _pose(request.kind as 'sun' | 'moon', request.opposite === true);
  }
  if (request.action === 'manual') {
    return _manual(request.fault as string | undefined);
  }
  if (request.action === 'failView') {
    const native = backend.createTextureView.bind(backend);
    let remaining = request.nth as number;
    backend.createTextureView = (parent, descriptor) => {
      if (--remaining === 0) {
        backend.createTextureView = native;
        throw new Error('intentional ordinary celestial view creation failure');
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
      if (!held && Array.from(descriptor.entries).length === (request.entries as number)) {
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
  if (request.action === 'projection') {
    access._scene.camera.setProjection(request.projection as CameraProjection);
    return _state();
  }
  throw new Error('Unknown ordinary celestial probe action.');
}
scope.onmessage = (event) => {
  if (event.data?.type === 'connectCelestialIntegrationProbe') {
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
