/// <reference lib="webworker" />
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
const scope = self as DedicatedWorkerGlobalScope;
/** Observe intentional displaced callers without suppressing their contract assertions. */
function watch<T extends { promise: Promise<unknown> }>(operation: T): T {
  void operation.promise.catch(() => {});
  return operation;
}
/** Capture actual local admission error facts for the receiving test owner. */
async function failure(promise: Promise<unknown>) {
  try {
    await promise;
    return { name: 'unexpected success' };
  } catch (error) {
    return {
      name: (error as Error).name,
      retryable: (error as { retryable?: boolean }).retryable,
      reason: (error as { reason?: string }).reason,
    };
  }
}
/** Run original capacity/replacement/resize contracts over a real native resource endpoint. */
async function run(origin: string): Promise<unknown> {
  const worker = new Worker('/dist/workers/resourceWorker.js', { type: 'module' });
  const channel = new MessageChannel();
  const connecting = ResourceClient.connect(channel.port1, { scheduling: { maximumRequestsPerServer: 0 } });
  worker.postMessage(
    { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, port: channel.port2, maximumInFlight: 1 },
    [channel.port2]
  );
  const client = await connecting;
  try {
    const medium = Array.from({ length: 20 }, (_, index) =>
      watch(client.fetch({ url: origin + `/medium/${index}` }, 0.5))
    );
    const low = watch(client.fetch({ url: origin + '/low' }, 1));
    const high = watch(client.fetch({ url: origin + '/high' }, 0));
    const lowFailure = await failure(low.promise);
    const displaced = await failure(medium[19]!.promise);
    client.configureScheduling({ maximumRequestsPerServer: 18 });
    await Promise.all([high.promise, ...medium.slice(0, 19).map((operation) => operation.promise)]);
    const retry = await client.fetch({ url: origin + '/low' }, 1).promise;
    client.configureScheduling({ maximumRequestsPerServer: 0, maximumQueuedRequests: 1 });
    const first = watch(client.fetch({ url: origin + '/resize/first' }, 0));
    const second = watch(client.fetch({ url: origin + '/resize/second' }, 1));
    const secondFailure = await failure(second.promise);
    client.configureScheduling({ maximumQueuedRequests: 3 });
    const third = watch(client.fetch({ url: origin + '/resize/third' }, 2));
    const fourth = watch(client.fetch({ url: origin + '/resize/fourth' }, 3));
    const fifth = watch(client.fetch({ url: origin + '/resize/fifth' }, 4));
    const fifthFailure = await failure(fifth.promise);
    client.configureScheduling({ maximumQueuedRequests: 2 });
    const resized = await failure(first.promise);
    client.configureScheduling({ maximumRequestsPerServer: 18 });
    await Promise.all([third.promise, fourth.promise]);
    return { lowFailure, displaced, retry, secondFailure, fifthFailure, resized, final: client.diagnostics };
  } finally {
    client.destroy();
    worker.terminate();
  }
}
/** Execute one finite native test, without a replacement resource or frame loop. */
scope.onmessage = async (event: MessageEvent<{ origin: string }>) => {
  try {
    scope.postMessage({ type: 'result', result: await run(event.data.origin) });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
