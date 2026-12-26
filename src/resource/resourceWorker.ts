import { MZN_DECODE_WORKER_NAME, startMznDecodeWorkerLoop } from './loaders/nanite/mzn/MznDecodePool.js';

const scope = self as DedicatedWorkerGlobalScope;
if (scope.name === MZN_DECODE_WORKER_NAME) {
  startMznDecodeWorkerLoop(scope);
} else {
  // Buffer initial handshake messages while the full ResourceWorkerRuntime chunk loads so nested
  // MZN decode workers stay lightweight and never parse unrelated runtime subsystems.
  const queued: unknown[] = [];
  scope.onmessage = (event: MessageEvent<unknown>): void => {
    queued.push(event.data);
  };
  void import('./ResourceWorkerRuntime.js').then(({ ResourceWorkerRuntime }) => {
    const runtime = new ResourceWorkerRuntime(scope);
    scope.onmessage = (event: MessageEvent<unknown>): void => runtime.initialize(event.data);
    for (const msg of queued) {
      runtime.initialize(msg);
    }
    queued.length = 0;
  });
}
