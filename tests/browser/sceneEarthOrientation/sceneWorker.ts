import { Matrix3, Cartesian3 } from '@cesium/core';
import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { Scene } from '../../../src/render/scene/Scene.js';
import type { SceneEarthOrientation } from '../../../src/render/scene/SceneEarthOrientation.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { NaturalCelestialState } from '../../../src/render/features/environment/celestial/NaturalCelestialState.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const counts = { textures: 0, groups: 0, writes: 0, submits: 0 };
let backend: WebGPUBackend;
interface RuntimeAccess {
  readonly _scene: Scene;
  readonly _earthOrientation: SceneEarthOrientation | undefined;
  readonly _resources: ResourceClient;
  readonly _environment: { readonly _celestial: NaturalCelestialState } | undefined;
}
interface MatrixAccess {
  readonly _matrix: Matrix3;
}
const create = WebGPUBackend.create;
/** Observe genuine native factories/submit; no renderer,time driver or mathematical result is replaced. */
WebGPUBackend.create = async function (...args: Parameters<typeof create>) {
  backend = await create.apply(this, args);
  const device = backend.device;
  const texture = device.createTexture.bind(device);
  const group = device.createBindGroup.bind(device);
  const write = device.queue.writeBuffer.bind(device.queue);
  const submit = device.queue.submit.bind(device.queue);
  const destroy = backend.destroy.bind(backend);
  device.createTexture = (descriptor) => {
    counts.textures++;
    return texture(descriptor);
  };
  device.createBindGroup = (descriptor) => {
    counts.groups++;
    return group(descriptor);
  };
  device.queue.writeBuffer = (...values: Parameters<GPUQueue['writeBuffer']>) => {
    counts.writes++;
    write(...values);
  };
  device.queue.submit = (buffers) => {
    counts.submits++;
    submit(buffers);
  };
  backend.destroy = () => {
    destroy();
    scope.postMessage({ __earthFinal: true, state: _state() });
  };
  return backend;
};
const runtime = new SceneWorkerRuntime(scope);
const access = runtime as unknown as RuntimeAccess;
/** Explicit test-only observation borrows already-computed real state; it never advances the provider or the Scene. */
function _state() {
  const owner = access._earthOrientation;
  const celestial = access._environment?._celestial;
  const info = backend.adapterInfo;
  return {
    adapter: {
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
    },
    serial: backend.frameSubmissionSerial,
    counts: { ...counts },
    resources: {
      textures: backend.textureCount,
      buffers: backend.bufferCount,
      registry: backend.resources.resourceCount,
    },
    requests: access._resources.diagnostics,
    earth: owner?.snapshot(),
    matrix: owner === undefined ? undefined : Matrix3.pack((owner as unknown as MatrixAccess)._matrix, []),
    celestial:
      celestial === undefined
        ? undefined
        : { revision: celestial.revision, sun: Cartesian3.pack(celestial.sunPositionWC, []) },
    time: {
      dayNumber: access._scene.clock.currentTime.dayNumber,
      secondsOfDay: access._scene.clock.currentTime.secondsOfDay,
    },
  };
}
/** Control messages observe the real runtime; ordinary production commands retain their actual message boundary. */
scope.onmessage = (event) => {
  if (event.data.__earthProbe !== undefined) {
    scope.postMessage({ __earthProbe: event.data.__earthProbe, state: _state() });
    return;
  }
  void runtime.handleMessage(event.data);
};
