/// <reference lib="webworker" />
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
const scope = self as DedicatedWorkerGlobalScope;
/** Observe intentional failure while preserving actual returned operation identity. */
function watch<T extends { promise: Promise<unknown> }>(operation: T): T {
  void operation.promise.catch(() => {});
  return operation;
}
/** Return actual error facts without replacing the resource operation. */
async function failure(promise: Promise<unknown>) {
  try {
    await promise;
    return { name: 'unexpected success' };
  } catch (error) {
    return { name: (error as Error).name, statusCode: (error as { statusCode?: number }).statusCode };
  }
}
/** Execute failures/retries over a real independent Resource Worker and HTTP server. */
async function run(origin: string) {
  const worker = new Worker('/dist/workers/resourceWorker.js', { type: 'module' });
  const channel = new MessageChannel();
  const opening = ResourceClient.connect(channel.port1);
  worker.postMessage(
    { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, port: channel.port2, maximumInFlight: 1 },
    [channel.port2]
  );
  const client = await opening;
  try {
    const counts: number[] = [];
    const eventual = await client.fetch({
      url: origin + '/eventual',
      retryAttempts: 1,
      /** Preserve original callback URL and pre-increment retry count semantics. */
      retryCallback(context: { url: string; retryCount: number }, error: { statusCode: number }) {
        if (context.url !== origin + '/eventual' || error.statusCode !== 503) {
          throw new Error('Wrong retry facts');
        }
        counts.push(context.retryCount);
        return true;
      },
    }).promise;
    let exhaustedCalls = 0;
    let deniedCalls = 0;
    const exhausted = await failure(
      client.fetch({
        url: origin + '/exhausted',
        retryAttempts: 2,
        /** Approve until the real operation's finite budget is exhausted. */
        retryCallback() {
          exhaustedCalls++;
          return true;
        },
      }).promise
    );
    const denied = await failure(
      client.fetch({
        url: origin + '/denied',
        retryAttempts: 3,
        /** Refusal ends this operation after one actual HTTP failure. */
        retryCallback() {
          deniedCalls++;
          return false;
        },
      }).promise
    );
    let decide!: (retry: boolean) => void;
    let called!: () => void;
    const entered = new Promise<void>((resolve) => {
      called = resolve;
    });
    const cancelled = watch(
      client.fetch({
        url: origin + '/cancelled',
        retryAttempts: 1,
        /** Hold a real asynchronous policy across user cancellation. */
        retryCallback() {
          called();
          return new Promise<boolean>((resolve) => {
            decide = resolve;
          });
        },
      })
    );
    await entered;
    cancelled.cancel();
    const cancellation = await failure(cancelled.promise);
    decide(true);
    await new Promise<void>((resolve) => scope.setTimeout(resolve, 0));
    let imageCalls = 0;
    const image = await client.image({
      url: origin + '/image',
      retryAttempts: 1,
      /** Decoder failure retries the original image operation and remains within publication admission. */
      retryCallback() {
        imageCalls++;
        return true;
      },
    }).promise;
    const imageSize = [image.width, image.height];
    image.close();
    let imageExhaustedCalls = 0;
    let imageDeniedCalls = 0;
    const imageErrors: string[] = [];
    const imageExhausted = await failure(
      client.image({
        url: origin + '/imageExhausted',
        retryAttempts: 2,
        /** A permanently invalid native image consumes exactly its finite retry budget. */
        retryCallback(_context: unknown, error: Error) {
          imageExhaustedCalls++;
          imageErrors.push(error.name);
          return true;
        },
      }).promise
    );
    const imageDenied = await failure(
      client.image({
        url: origin + '/imageDenied',
        retryAttempts: 2,
        /** Final decoder failure still settles through actual image publication after a refusal. */
        retryCallback(_context: unknown, error: Error) {
          imageDeniedCalls++;
          imageErrors.push(error.name);
          return false;
        },
      }).promise
    );
    let sharedCalls = 0;
    /** Equivalent shared policy executes once for the canonical, not once per subscriber. */
    const sharedCallback = () => {
      sharedCalls++;
      return true;
    };
    const options = {
      url: origin + '/shared',
      responseType: 'blob',
      shareKey: 'same',
      retryAttempts: 1,
      retryCallback: sharedCallback,
    };
    const a = client.fetch(options);
    const b = client.fetch(options);
    const blobs = (await Promise.all([a.promise, b.promise])) as Blob[];
    return {
      eventual,
      counts,
      exhausted,
      exhaustedCalls,
      denied,
      deniedCalls,
      cancellation,
      imageSize,
      imageCalls,
      imageExhausted,
      imageExhaustedCalls,
      imageDenied,
      imageDeniedCalls,
      imageErrors,
      sharedCalls,
      sharedIndependent: blobs[0] !== blobs[1],
      sharedBodies: await Promise.all(blobs.map((blob) => blob.text())),
      final: client.diagnostics,
    };
  } finally {
    client.destroy();
    worker.terminate();
  }
}
/** Run one finite real Worker gate; no replacement transport, render loop or retry timer. */
scope.onmessage = async (event: MessageEvent<{ origin: string }>) => {
  try {
    scope.postMessage({ type: 'result', result: await run(event.data.origin) });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
