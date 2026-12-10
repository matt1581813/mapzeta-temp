import { ResourceWorkerRuntime } from '../../../src/resource/ResourceWorkerRuntime.js';

const scope = self as DedicatedWorkerGlobalScope;
const detached: number[] = [];
const runtime = new ResourceWorkerRuntime({
  close() {
    scope.postMessage({ type: 'closed', metadata: runtime.nativePageDiagnostics, detached });
    scope.close();
  },
  reportError(error) {
    scope.postMessage({ type: 'failure', message: String(error) });
  },
});

// Explicit phase-boundary inspection only; ordinary resource traffic uses the direct production port.
scope.onmessage = (event) => {
  if (event.data.type === 'inspect') {
    scope.postMessage({ type: 'inspection', metadata: runtime.nativePageDiagnostics });
    return;
  }
  const port = event.data.port as MessagePort;
  const post = port.postMessage.bind(port);
  port.postMessage = (value: unknown, transfer: Transferable[] | StructuredSerializeOptions = []) => {
    const buffers = Array.isArray(transfer) ? transfer : (transfer.transfer ?? []);
    post(value, buffers);
    for (const buffer of buffers) {
      if (buffer instanceof ArrayBuffer) {
        detached.push(buffer.byteLength);
      }
    }
  };
  runtime.initialize(event.data);
};
