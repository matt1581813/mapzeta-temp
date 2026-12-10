import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const runtime = new SceneWorkerRuntime(scope);
const create = WebGPUBackend.create;
const errors: string[] = [];
/** Observe actual final owners after normal destruction;no renderer/scheduler/pass/queue is replaced. */
WebGPUBackend.create = async function (...args: Parameters<typeof create>) {
  const backend = await create.apply(this, args);
  const destroy = backend.destroy.bind(backend);
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  /** The normal runtime destroys features and the ResourceClient before this native Backend. */
  backend.destroy = () => {
    destroy();
    const resources = (runtime as unknown as { _resources: ResourceClient })._resources;
    scope.postMessage({
      __clockFinal: true,
      state: {
        textures: backend.textureCount,
        buffers: backend.bufferCount,
        registry: backend.resources.resourceCount,
        requests: resources.diagnostics.pending,
        errors: [...errors],
      },
    });
  };
  return backend;
};
/** Preserve the full production protocol and the actual native Worker rAF driver. */
scope.onmessage = (event) => {
  void runtime.handleMessage(event.data);
};
