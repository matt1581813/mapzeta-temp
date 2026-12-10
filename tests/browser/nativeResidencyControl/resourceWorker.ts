import { ResourceWorkerRuntime } from '../../../src/resource/ResourceWorkerRuntime.js';
const scope = self as DedicatedWorkerGlobalScope;
const detached: number[] = [];
const runtime = new ResourceWorkerRuntime({
  /** Capture actual post-shutdown Resource ledgers. */ close() {
    scope.postMessage({ type: 'closed', metadata: runtime.nativePageDiagnostics, detached });
    scope.close();
  },
  /** Preserve real faults. */ reportError(error) {
    scope.postMessage({ type: 'failure', message: String(error) });
  },
});
/** Observe real transfer detachment only for the two explicit page results. */
scope.onmessage = (event) => {
  const port = event.data.port as MessagePort;
  const post = port.postMessage.bind(port);
  port.postMessage = (value: unknown, transfer: Transferable[] | StructuredSerializeOptions = []) => {
    const buffers = Array.isArray(transfer) ? transfer : (transfer.transfer ?? []);
    post(value, buffers);
    for (const b of buffers) {
      if (b instanceof ArrayBuffer) {
        detached.push(b.byteLength);
      }
    }
  };
  runtime.initialize(event.data);
};
