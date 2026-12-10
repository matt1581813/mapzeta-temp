import { Matrix4 } from '@cesium/core';
import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { GBufferDebugStage } from '../../../src/render/features/gbufferDebug/GBufferDebugStage.js';
import type { Scene } from '../../../src/render/scene/Scene.js';
import type { ImageryLayerCollection } from '../../../src/render/features/imagery/ImageryLayerCollection.js';
import type { GlobeSurface } from '../../../src/render/features/globe/GlobeSurface.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
const scope = self as unknown as DedicatedWorkerGlobalScope;
interface Access {
  readonly _scene: Scene;
  readonly _imagery: ImageryLayerCollection | undefined;
  readonly _globe: GlobeSurface | undefined;
  readonly _resources: ResourceClient;
}
const counts = { textures: 0, views: 0, groups: 0, pipelines: 0, submits: 0 };
const errors: string[] = [];
let backend: WebGPUBackend;
let stage: GBufferDebugStage | undefined;
const identities = new WeakMap<object, number>();
let nextIdentity = 0;
/**
 * @private Finite test-only object observation; no diagnostic snapshots or keys enter ordinary frames.
 */
function _id(value: object | undefined): number {
  if (value === undefined) {
    return 0;
  }
  let result = identities.get(value);
  if (result === undefined) {
    result = ++nextIdentity;
    identities.set(value, result);
  }
  return result;
}
const create = WebGPUBackend.create;
/** Observe genuine native creations/submit and final retirement while keeping the ordinary runtime as the only Scene owner. */
WebGPUBackend.create = async function (...args: Parameters<typeof create>) {
  backend = await create.apply(this, args);
  const device = backend.device;
  const texture = device.createTexture.bind(device);
  const group = device.createBindGroup.bind(device);
  const pipeline = device.createRenderPipelineAsync.bind(device);
  const submit = device.queue.submit.bind(device.queue);
  const view = backend.createTextureView.bind(backend);
  const destroy = backend.destroy.bind(backend);
  device.createTexture = (descriptor) => {
    counts.textures++;
    return texture(descriptor);
  };
  device.createBindGroup = (descriptor) => {
    counts.groups++;
    return group(descriptor);
  };
  device.createRenderPipelineAsync = (descriptor) => {
    counts.pipelines++;
    return pipeline(descriptor);
  };
  device.queue.submit = (buffers) => {
    counts.submits++;
    submit(buffers);
  };
  backend.createTextureView = (...values: Parameters<WebGPUBackend['createTextureView']>) => {
    counts.views++;
    return view(...values);
  };
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  backend.destroy = () => {
    stage?.destroy();
    stage = undefined;
    destroy();
    scope.postMessage({ __mrtFinal: true, state: _state() });
  };
  return backend;
};
const runtime = new SceneWorkerRuntime(scope);
const access = runtime as unknown as Access;
/**
 * @private Read already existing publications/native ownership at an explicit finite test boundary.
 */
function _state() {
  const info = backend.adapterInfo;
  const imagery = access._imagery as unknown as
    { _active: { currentImages: unknown[]; currentCoverage: boolean; current: unknown }[] } | undefined;
  return {
    serial: backend.frameSubmissionSerial,
    counts: { ...counts },
    errors: [...errors],
    adapter: { vendor: info.vendor, architecture: info.architecture, description: info.description },
    stage:
      stage === undefined
        ? undefined
        : { mode: stage.mode, width: stage.gBuffer.snapshot?.width, height: stage.gBuffer.snapshot?.height },
    effect: _id((backend as unknown as { _effect: object | undefined })._effect),
    resources: {
      textures: backend.textureCount,
      buffers: backend.bufferCount,
      registry: backend.resources.resourceCount,
    },
    requests: access._resources.diagnostics,
    globe: access._globe?.snapshot(),
    imagery: access._imagery?.snapshot(),
    published:
      imagery === undefined
        ? []
        : imagery._active
            .filter((tile) => tile.current !== undefined)
            .map((tile) => ({ layers: tile.currentImages.length, coverage: tile.currentCoverage })),
  };
}
/**
 * @private Developer actions only; original public HDR,Camera,resources and real rAF are not replaced.
 */
async function _command(value: {
  action: string;
  model?: number[];
  mode?: 'forward' | 'mrt';
  attachment?: number;
}) {
  if (value.action === 'install') {
    stage?.destroy();
    stage = new GBufferDebugStage(backend, Matrix4.fromArray(value.model!));
    await stage.prepare(backend.width, backend.height);
    backend.setFrameInspection(stage);
  } else if (value.action === 'mode') {
    stage!.setMode(value.mode!, value.attachment);
  } else if (value.action === 'uninstall') {
    stage?.destroy();
    stage = undefined;
  }
  return _state();
}
/** Keep all ordinary production messages intact; only the explicit test port can issue inspection controls. */
scope.onmessage = (event) => {
  if (event.data.type === 'connectMrtProbe') {
    const port = event.data.port as MessagePort;
    port.onmessage = async (event) => {
      try {
        port.postMessage({ id: event.data.id, result: await _command(event.data) });
      } catch (error) {
        port.postMessage({ id: event.data.id, error: String(error) });
      }
    };
    return;
  }
  void runtime.handleMessage(event.data);
};
