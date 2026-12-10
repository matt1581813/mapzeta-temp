/// <reference lib="webworker" />
import { ResourceWorkerRuntime } from '../../../src/resource/ResourceWorkerRuntime.js';
const scope = self as DedicatedWorkerGlobalScope;
const open = indexedDB.open.bind(indexedDB);
/** Fail the actual native open dependency once, preserving real runtime initialization/error cleanup. */
indexedDB.open = () => {
  indexedDB.open = open;
  throw new Error('controlled native cache open failure');
};
const runtime = new ResourceWorkerRuntime(scope);
/** Run the unmodified product endpoint on the transferred native port. */
scope.onmessage = (event) => runtime.initialize(event.data);
