/// <reference lib="webworker" />
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { CacheClient } from '../../../src/render/resources/CacheClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';

/** Create actual independent Scene/resource ownership; only port packets are passively recorded. */
export async function openFixture(partitionId = crypto.randomUUID(), failure = false) {
  const channel = new MessageChannel();
  const worker = new Worker(
    failure ? '/testAssets/cacheControl/failingResourceWorker.js' : '/dist/workers/resourceWorker.js',
    { type: 'module', name: 'Cache control actual resource owner' }
  );
  const sent: unknown[] = [];
  const nativePost = channel.port1.postMessage.bind(channel.port1);
  /** Observe the real wire packet while preserving actual native structured cloning. */
  channel.port1.postMessage = ((value: unknown, transfer: Transferable[] = []) => {
    sent.push(value);
    nativePost(value, transfer);
  }) as typeof channel.port1.postMessage;
  const connecting = ResourceClient.connect(channel.port1, { maximumRequests: 16 });
  worker.postMessage(
    { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, port: channel.port2, maximumInFlight: 2 },
    [channel.port2]
  );
  const resources = await connecting;
  try {
    const cache = await resources.openCache({ applicationId: 'mapzeta-cache-control', partitionId });
    if (!(cache instanceof CacheClient)) {
      throw new Error('Expected actual cache facade');
    }
    return { worker, resources, cache, sent, partitionId, port: channel.port1 };
  } catch (error) {
    resources.destroy();
    worker.terminate();
    throw error;
  }
}
