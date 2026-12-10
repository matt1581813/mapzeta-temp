import { ResourceWorkerRuntime } from '../../../src/resource/ResourceWorkerRuntime.js';
const scope = self as DedicatedWorkerGlobalScope;
const detached: number[] = [];
const runtime = new ResourceWorkerRuntime(
  {
    close() {
      scope.postMessage({ type: 'closed', metadata: runtime.nativePageDiagnostics, detached });
      scope.close();
    },
    reportError(error) {
      scope.postMessage({ type: 'failure', message: String(error) });
    },
  },
  { maximumResources: 256, maximumBytes: 256 * 1024 * 1024 }
);
scope.onmessage = (event) => {
  const port = event.data.port as MessagePort;
  const post = port.postMessage.bind(port);
  port.postMessage = (value: unknown, transfer: Transferable[] | StructuredSerializeOptions = []) => {
    const list = Array.isArray(transfer) ? transfer : (transfer.transfer ?? []);
    post(value, list);
    for (const buffer of list) {
      if (buffer instanceof ArrayBuffer) {
        detached.push(buffer.byteLength);
      }
    }
  };
  runtime.initialize(event.data);
};
