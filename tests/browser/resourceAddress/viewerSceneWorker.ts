/// <reference lib="webworker" />
/// <reference types="@webgpu/types" />
import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
const scope = self as DedicatedWorkerGlobalScope;
const runtime = new SceneWorkerRuntime(scope);
/** Observe real initialization and one actual resource request; no renderer, request or environment algorithm is replaced. */
scope.onmessage = async (event) => {
  await runtime.handleMessage(event.data);
  if (event.data.type !== 'initialize') {
    return;
  }
  // Test-only inspection of the real owner; production exposes no debug RPC or per-frame environment snapshot.
  const owner = runtime as unknown as { _resources: ResourceClient; _backend: WebGPUBackend };
  const text = await owner._resources.fetch({ url: 'viewerProbe', responseType: 'text' }).promise;
  const adapter = owner._backend.adapterInfo;
  console.log(
    'mapzetaResourceEnvironmentProof:' +
      JSON.stringify({
        text,
        environment: owner._resources.environment,
        adapter: {
          vendor: adapter.vendor,
          architecture: adapter.architecture,
          device: adapter.device,
          description: adapter.description,
        },
      })
  );
};
