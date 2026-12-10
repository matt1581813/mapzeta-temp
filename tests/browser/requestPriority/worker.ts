/// <reference lib="webworker" />
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
const scope = self as DedicatedWorkerGlobalScope;
/** Run finite native priority phases with a real child; the one-slot handshake makes dispatch order observable at HTTP. */
async function run(origin: string): Promise<unknown> {
  const worker = new Worker('/dist/workers/resourceWorker.js', { type: 'module' });
  const channel = new MessageChannel();
  const connecting = ResourceClient.connect(channel.port1);
  worker.postMessage(
    { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, port: channel.port2, maximumInFlight: 1 },
    [channel.port2]
  );
  const client = await connecting;
  let cache;
  try {
    const block = client.fetch({ url: origin + '/order/block' });
    const low = client.fetch({ url: origin + '/order/low' }, 3);
    const high = client.fetch({ url: origin + '/order/high' }, 1);
    const middle = client.fetch({ url: origin + '/order/middle' }, 2);
    await Promise.all([block.promise, low.promise, high.promise, middle.promise]);
    const updateBlock = client.fetch({ url: origin + '/update/block' });
    const a = client.fetch({ url: origin + '/update/a' }, 3);
    const b = client.fetch({ url: origin + '/update/b' }, 2);
    a.setPriority(1);
    await Promise.all([updateBlock.promise, a.promise, b.promise]);
    cache = await client.openCache({ applicationId: 'request-priority', partitionId: crypto.randomUUID() });
    await cache.registerSource({ sourceId: 'a', authPartition: 'public', contentRevision: '1' });
    const binding = cache.createSourceBinding('a');
    const cacheBlock = client.fetch({ url: origin + '/cache/block' });
    const first = binding.requestOperation({ url: origin + '/cache/shared', shareKey: 'same' }, 9);
    const leaving = binding.requestOperation({ url: origin + '/cache/shared', shareKey: 'same' }, 1);
    const other = client.fetch({ url: origin + '/cache/other' }, 3);
    let cacheCancellation = '';
    const rejected = leaving.promise.catch((error) => {
      cacheCancellation = error.name;
    });
    leaving.cancel();
    const [bytes] = await Promise.all([first.promise, rejected, cacheBlock.promise, other.promise]);
    binding.release(bytes);
    const imageBlock = client.fetch({ url: origin + '/image/block' });
    const imageOptions = { url: origin + '/image/shared', shareKey: 'image' };
    const image = client.image(imageOptions, 9);
    const cancelled = client.image(imageOptions, 1);
    const imageOther = client.fetch({ url: origin + '/image/other' }, 3);
    let imageCancellation = '';
    const imageRejected = cancelled.promise.catch((error) => {
      imageCancellation = error.name;
    });
    cancelled.cancel();
    const [bitmap] = await Promise.all([
      image.promise,
      imageRejected,
      imageBlock.promise,
      imageOther.promise,
    ]);
    const imageSize = [bitmap.width, bitmap.height];
    bitmap.close();
    return {
      cacheCancellation,
      imageCancellation,
      imageSize,
      cacheDiagnostics: cache.diagnostics,
      resources: client.diagnostics,
    };
  } finally {
    if (cache?.active) {
      await cache.clear();
      await cache.destroy();
    }
    client.destroy();
    worker.terminate();
  }
}
/** Execute one isolated native acceptance; no frame timer or application transport substitute. */
scope.onmessage = async (event: MessageEvent<{ origin: string }>) => {
  try {
    scope.postMessage({ type: 'result', result: await run(event.data.origin) });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
