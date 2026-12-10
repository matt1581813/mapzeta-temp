import { ResourceWorkerRuntime } from './ResourceWorkerRuntime.js';
import { maximumPreparedRoots } from '../shared/nanite/NativePreparedRoots.js';

const scope = self as DedicatedWorkerGlobalScope;
// Startup metadata draws from these existing ceilings only when a Nanite collection opens.
const runtime = new ResourceWorkerRuntime(scope, {
  maximumResources: maximumPreparedRoots,
  maximumBytes: 256 * 1024 * 1024,
});

/** Transfer startup ownership to the resource execution endpoint. */
scope.onmessage = (event: MessageEvent<unknown>): void => runtime.initialize(event.data);
