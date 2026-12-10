/// <reference lib="webworker" />
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';

const scope = self as DedicatedWorkerGlobalScope;
/**
 * @param pageBaseUrl Explicit page address, intentionally different from this Worker script directory.
 * @returns Actual resource owner and direct Scene client.
 */
async function connect(pageBaseUrl: string) {
  const worker = new Worker('/dist/workers/resourceWorker.js', { type: 'module' });
  const channel = new MessageChannel();
  const opening = ResourceClient.connect(channel.port1, { environment: { pageBaseUrl } });
  worker.postMessage({ type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, port: channel.port2 }, [
    channel.port2,
  ]);
  try {
    return { client: await opening, worker };
  } catch (error) {
    worker.terminate();
    channel.port1.close();
    throw error;
  }
}
/**
 * @param origin Actual HTTP fixture origin.
 * @returns Real remote byte/image/cache and independent environment facts.
 */
async function run(origin: string): Promise<unknown> {
  const a = await connect(origin + '/page/app/index.html');
  const b = await connect(origin + '/other/index.html');
  let cache;
  try {
    const first = await a.client.fetch({ url: 'tile', responseType: 'text' }).promise;
    const second = await b.client.fetch({ url: 'tile', responseType: 'text' }).promise;
    const image = await a.client.image({ url: 'image' }).promise;
    const imageSize = [image.width, image.height];
    image.close();
    cache = await a.client.openCache({ applicationId: 'resource-address', partitionId: crypto.randomUUID() });
    await cache.configure({ enabled: true, ttlMs: 60000 });
    await cache.registerSource({ sourceId: 'a', authPartition: 'public', contentRevision: '1' });
    const binding = cache.createSourceBinding('a');
    const options = { url: 'cached', shareKey: 'same' };
    const [relative, absolute] = await Promise.all([
      binding.request(options),
      binding.request({ ...options, url: origin + '/page/app/cached' }),
    ]);
    const sameIdentity = binding.ticketIdentity(relative) === binding.ticketIdentity(absolute);
    const differentBlobs = relative !== absolute;
    binding.accept(relative);
    binding.release(relative);
    binding.release(absolute);
    await cache.getStats();
    const hit = await binding.request({ url: origin + '/page/app/cached' });
    const hitText = await hit.text();
    binding.release(hit);
    const stats = await cache.getStats();
    await cache.clear();
    await cache.destroy();
    a.client.destroy();
    const afterOtherDestroyed = await b.client.fetch({ url: 'tile', responseType: 'text' }).promise;
    return {
      first,
      second,
      imageSize,
      sameIdentity,
      differentBlobs,
      hitText,
      hits: stats.hits,
      writes: stats.writes,
      nativeLeases: stats.outstandingLeases,
      afterOtherDestroyed,
      secondEnvironment: b.client.environment,
    };
  } finally {
    if (cache?.active) {
      await cache.clear();
      await cache.destroy();
    }
    a.client.destroy();
    b.client.destroy();
    a.worker.terminate();
    b.worker.terminate();
  }
}
/** Run the single isolated functional fixture; no render path is faked. */
scope.onmessage = async (event: MessageEvent<{ origin: string }>) => {
  try {
    scope.postMessage({ type: 'result', result: await run(event.data.origin) });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
