import { ResourceWorkerRuntime } from '../../../src/resource/ResourceWorkerRuntime.js';

const scope = self as DedicatedWorkerGlobalScope;
const runtime = new ResourceWorkerRuntime(scope);
/** Report actual native jobs only on an explicit test request; the original runtime retains transport/CPU ownership. */
scope.onmessage = (event: MessageEvent): void => {
  if (event.data.type === 'connectResourceProbe') {
    const port = event.data.port as MessagePort;
    port.onmessage = (message) => {
      const owner = runtime as unknown as {
        _jobs: Map<number, { operation: string; request?: { url: string }; controller: AbortController }>;
        _terrainRgb: { _bytes: number; _ready: Map<string, unknown>; _pending: Map<string, unknown> };
      };
      port.postMessage({
        id: message.data.id,
        result: {
          jobs: [...owner._jobs].map(([id, job]) => ({
            id,
            operation: job.operation,
            url: job.request?.url,
            aborted: job.controller.signal.aborted,
          })),
          rasterBytes: owner._terrainRgb._bytes,
          rasterCount: owner._terrainRgb._ready.size,
          decoding: owner._terrainRgb._pending.size,
        },
      });
    };
    port.start();
  } else {
    runtime.initialize(event.data);
  }
};
