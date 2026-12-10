/// <reference types="@webgpu/types" />
import { Cartesian3 } from '@cesium/core';
import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { Scene } from '../../../src/render/scene/Scene.js';
import type { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import type { NaturalEnvironment } from '../../../src/render/features/environment/NaturalEnvironment.js';
import type { AtmosphereViewRenderer } from '../../../src/render/features/environment/atmosphere/AtmosphereViewRenderer.js';
import type { SceneColorSnapshot } from '../../../src/render/gpu/SceneColorTarget.js';
import type { SceneDepthSnapshot } from '../../../src/render/pipeline/contracts/SceneDepth.js';
import { AerialSamplingFixture } from './AerialSamplingFixture.js';
import type { AerialSamplingInputs } from './AerialSamplingFixture.js';
import type { NaturalCelestialState } from '../../../src/render/features/environment/celestial/NaturalCelestialState.js';
import type NaturalLightingState from '../../../src/render/features/environment/lighting/NaturalLightingState.js';
import type { AtmosphereMedium } from '../../../src/render/features/environment/atmosphere/AtmosphereMedium.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const counts = {
  textures: 0,
  views: 0,
  groups: 0,
  buffers: 0,
  renderPasses: 0,
  computePasses: 0,
  encoders: 0,
  commandBuffers: 0,
  submits: 0,
  bufferWrites: 0,
};
interface RuntimeAccess {
  readonly _backend: WebGPUBackend;
  readonly _scene: Scene;
  readonly _pipeline: FramePipeline;
  readonly _environment: NaturalEnvironment | undefined;
}
interface EnvironmentAccess {
  readonly _current:
    | {
        readonly view: AtmosphereViewRenderer | undefined;
        readonly source: SceneColorSnapshot;
        readonly depth: SceneDepthSnapshot | undefined;
      }
    | undefined;
  readonly _preparation: unknown;
  readonly _ready: unknown;
  readonly _resizeWork: unknown;
  readonly _celestial: NaturalCelestialState;
  readonly _lightState: NaturalLightingState;
  readonly _medium: AtmosphereMedium | undefined;
}
interface BackendResourceAccess {
  readonly _textures: ReadonlySet<GPUTexture>;
  readonly _buffers: ReadonlySet<GPUBuffer>;
  readonly _uniformBuffers: ReadonlySet<GPUBuffer>;
}
let backend: WebGPUBackend;
let held = false;
let releaseBinding: (() => void) | undefined;
let restoreBinding: (() => void) | undefined;
const create = WebGPUBackend.create;
/** Instrument actual native factories; the Runtime, programs, geometry, encoder and compositor remain production code. */
WebGPUBackend.create = async function (canvas, surface, color) {
  backend = await create.call(this, canvas, surface, color);
  const device = backend.device;
  const texture = device.createTexture.bind(device);
  const view = backend.createTextureView.bind(backend);
  const group = device.createBindGroup.bind(device);
  const buffer = device.createBuffer.bind(device);
  const encoder = device.createCommandEncoder.bind(device);
  const submit = device.queue.submit.bind(device.queue);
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
  device.queue.submit = (commands) => {
    counts.submits++;
    submit(commands);
  };
  device.queue.writeBuffer = (...args: Parameters<GPUQueue['writeBuffer']>) => {
    counts.bufferWrites++;
    write(...args);
  };
  device.createCommandEncoder = (descriptor) => {
    counts.encoders++;
    const result = encoder(descriptor);
    const render = result.beginRenderPass.bind(result);
    const compute = result.beginComputePass.bind(result);
    const finish = result.finish.bind(result);
    result.beginRenderPass = (pass) => {
      counts.renderPasses++;
      return render(pass);
    };
    result.beginComputePass = (pass) => {
      counts.computePasses++;
      return compute(pass);
    };
    result.finish = (descriptor) => {
      counts.commandBuffers++;
      return finish(descriptor);
    };
    return result;
  };
  return backend;
};
const runtime = new SceneWorkerRuntime(scope);
const access = runtime as unknown as RuntimeAccess;
/** Count actual live native environment parents separately from terrain/imagery LOD caches that legitimately change after wheel/resize. */
function _environmentResources(current: EnvironmentAccess['_current']) {
  const owner = backend as unknown as BackendResourceAccess;
  let textures = 0;
  let buffers = 0;
  for (const texture of owner._textures) {
    if (
      /atmosphere/i.test(texture.label) ||
      texture.label.startsWith('scene.color.') ||
      texture.label === 'Absent celestial layers' ||
      texture === current?.depth?.texture
    ) {
      textures++;
    }
  }
  for (const buffer of owner._buffers) {
    if (/atmosphere/i.test(buffer.label)) {
      buffers++;
    }
  }
  for (const buffer of owner._uniformBuffers) {
    if (/atmosphere/i.test(buffer.label)) {
      buffers++;
    }
  }
  return { textures, buffers };
}
/** Explicit host observation only; no probe polls or notifications are added to production frames.
 * Modification: Codex,2026-11-02 — raw imagery records legitimately retain color while their atmosphere view/depth are absent;report this actual lifecycle state at the diagnostic boundary.
 */
function _state() {
  const environment = access._environment as unknown as EnvironmentAccess | undefined;
  const current = environment?._current;
  const view = current?.view;
  const front = view?.front;
  return {
    serial: backend.frameSubmissionSerial,
    width: backend.width,
    height: backend.height,
    counts: { ...counts },
    resources: {
      textures: backend.textureCount,
      buffers: backend.bufferCount,
      registry: backend.resources.resourceCount,
    },
    status: access._environment?.snapshot(),
    front:
      front === undefined
        ? undefined
        : {
            index: front.index,
            sky: backend.resources.get(front.sky.view)?.id,
            aerial: backend.resources.get(front.aerial.view)?.id,
            horizon: front.horizon === undefined ? undefined : backend.resources.get(front.horizon.view)?.id,
            source: current === undefined ? undefined : backend.resources.get(current.source.view)?.id,
            depth: current?.depth?.attachmentGeneration,
            width: current?.source.width,
            height: current?.source.height,
          },
    viewStats: view === undefined ? undefined : { ...view.statistics },
    preparing: environment?._preparation !== undefined,
    readyCandidate: environment?._ready !== undefined,
    resizePreparing: environment?._resizeWork !== undefined,
    environmentResources: _environmentResources(current),
    mediumPending: environment?._medium?.pending === true,
    activeMedium: environment?._medium?.scheduler.active?.generation,
    light: environment?._lightState.getSnapshot(),
    celestialRevision: environment?._celestial.revision,
    held,
    frameActive: backend.frameActive,
    loanOutside: backend.currentFrameInputs === undefined,
  };
}
/** Manual fault transactions are explicit paused-only diagnostic work, never a replacement for normal Worker rAF. */
function _manual(fault: string | undefined) {
  const before = _state();
  const submit = backend.device.queue.submit.bind(backend.device.queue);
  const end = backend.endNativeFrame.bind(backend);
  if (fault === 'beforeSubmit') {
    backend.device.queue.submit = () => {
      throw new Error('intentional ordinary atmosphere before-submit failure');
    };
  }
  if (fault === 'afterSubmit') {
    backend.endNativeFrame = () => {
      end();
      throw new Error('intentional ordinary atmosphere after-submit observer failure');
    };
  }
  let failure;
  try {
    access._pipeline.render(performance.now());
  } catch (error) {
    failure = String(error);
  } finally {
    backend.device.queue.submit = submit;
    backend.endNativeFrame = end;
  }
  return { before, after: _state(), failure };
}
/** Run the original sampler in one naturally delivered Scene frame; freeze submit accounting before asynchronous readback. */
async function _sampling(inputs: AerialSamplingInputs) {
  const beforeResources = _state().resources;
  const fixture = await AerialSamplingFixture.create(backend, inputs);
  const begin = backend.beginFrame.bind(backend);
  const end = backend.endFrame.bind(backend);
  let encoder: GPUCommandEncoder | undefined;
  let accept!: (value: { beforeSerial: number; afterSerial: number; extraSubmits: number }) => void;
  let reject!: (error: unknown) => void;
  const accepted = new Promise<{ beforeSerial: number; afterSerial: number; extraSubmits: number }>(
    (resolve, failure) => {
      accept = resolve;
      reject = failure;
    }
  );
  backend.beginFrame = () => {
    encoder = begin();
    return encoder;
  };
  backend.endFrame = () => {
    const beforeSerial = backend.frameSubmissionSerial;
    const beforeSubmits = counts.submits;
    try {
      fixture.encode(encoder!);
      end();
      const afterSerial = backend.frameSubmissionSerial;
      accept({
        beforeSerial,
        afterSerial,
        extraSubmits: counts.submits - beforeSubmits - (afterSerial - beforeSerial),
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
    const outputs = await fixture.read();
    return { ...identity, outputs, beforeResources };
  } finally {
    backend.beginFrame = begin;
    backend.endFrame = end;
    fixture.destroy();
  }
}
/** Control only concrete native fault/observation boundaries; all rendering still calls the actual Runtime/Backend implementation. */
async function _command(request: Record<string, unknown>): Promise<unknown> {
  if (request.action === 'state') {
    return _state();
  }
  if (request.action === 'move') {
    access._scene.camera.move(Cartesian3.UNIT_X, request.amount as number);
    return _state();
  }
  if (request.action === 'manual') {
    return _manual(request.fault as string | undefined);
  }
  if (request.action === 'sampling') {
    const result = await _sampling(request.inputs as unknown as AerialSamplingInputs);
    return { ...result, afterResources: _state().resources };
  }
  if (request.action === 'failView') {
    const native = backend.createTextureView.bind(backend);
    let remaining = request.nth as number;
    backend.createTextureView = (parent, descriptor) => {
      if (--remaining === 0) {
        backend.createTextureView = native;
        throw new Error('intentional ordinary atmosphere view creation failure');
      }
      return native(parent, descriptor);
    };
    return true;
  }
  if (request.action === 'holdBinding') {
    if (releaseBinding !== undefined) {
      throw new Error('An actual native binding is already held.');
    }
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
      if (!held && Array.from(descriptor.entries).length >= 7) {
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
  throw new Error('Unknown ordinary atmosphere probe action.');
}
/** Diagnostic control has its own explicit port. Every ordinary message is handled by the unmodified production Runtime. */
scope.onmessage = (event) => {
  if (event.data?.type === 'connectAtmosphereCompositeProbe') {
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
