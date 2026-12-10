import { SceneWorkerRuntime } from './runtime/SceneWorkerRuntime.js';

const scope = self as DedicatedWorkerGlobalScope;
const runtime = new SceneWorkerRuntime(scope);

/** Receive explicit main-thread commands; rendering itself is driven locally by Worker rAF. */
scope.onmessage = (event: MessageEvent<unknown>): void => {
  void runtime.handleMessage(event.data);
};
