import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
const scope = self as unknown as DedicatedWorkerGlobalScope;
const runtime = new SceneWorkerRuntime(scope);
const scheduling = FramePipeline.prototype.configureFrameScheduling;
const create = WebGPUBackend.create;
let pipeline: FramePipeline;
const errors: string[] = [];
/** Observe only actual configuration changes;native frame work is completely unmodified. */
FramePipeline.prototype.configureFrameScheduling = function (...args: Parameters<typeof scheduling>) {
  pipeline = this;
  return scheduling.apply(this, args);
};
/** Observe final native resources after normal Scene shutdown. */
WebGPUBackend.create = async function (...args: Parameters<typeof create>) {
  const backend = await create.apply(this, args);
  const destroy = backend.destroy.bind(backend);
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  backend.destroy = () => {
    destroy();
    const resources = (runtime as unknown as { _resources: ResourceClient })._resources;
    scope.postMessage({
      __loadTimeFinal: true,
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
/** Query actual budget state at a finite host boundary;no fake deadline or alternative scheduling is used. */
export function getLoadTimeRatioState() {
  return {
    budget: pipeline.loadBudget.diagnostics,
    deadline: pipeline.loadBudget.getFrameDeadline(100, 100),
  };
}
/** Retain the production wire and real native Worker rAF/submission path. */
scope.onmessage = (event) => {
  void runtime.handleMessage(event.data);
};
