import { ResourceWorkerRuntime } from '../../../src/resource/ResourceWorkerRuntime.js';
const scope = self as DedicatedWorkerGlobalScope;
const runtime = new ResourceWorkerRuntime({
  /** Observe actual production teardown without replacing any resource work. */ close() {
    scope.postMessage({ type: 'closed' });
    scope.close();
  },
  /** Forward real host errors. */ reportError(error) {
    scope.postMessage({ type: 'failure', message: String(error) });
  },
});
/** The real Resource runtime receives the dedicated Scene port. */
scope.onmessage = (event) => runtime.initialize(event.data);
