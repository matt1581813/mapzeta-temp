/// <reference lib="webworker" />
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION } from '../../../src/shared/protocol/ResourceProtocol.js';
const scope = self as DedicatedWorkerGlobalScope;
/** Execute the actual direct endpoint with source limit one and global native limit two. */
async function run(a: string, b: string): Promise<unknown> {
  const worker = new Worker('/dist/workers/resourceWorker.js', { type: 'module' });
  const channel = new MessageChannel();
  const connecting = ResourceClient.connect(channel.port1, { scheduling: { maximumRequestsPerServer: 1 } });
  worker.postMessage(
    { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, port: channel.port2, maximumInFlight: 2 },
    [channel.port2]
  );
  const client = await connecting;
  try {
    const first = client.fetch({ url: a + '/1' });
    const waiting = client.fetch({ url: a + '/2' });
    const other = client.fetch({ url: b + '/1' });
    const initial = client.diagnostics;
    const values = await Promise.all([first.promise, waiting.promise, other.promise]);
    return { initial, values, final: client.diagnostics };
  } finally {
    client.destroy();
    worker.terminate();
  }
}
/** Isolated finite functional run; no frame polling or timer drives the production scheduler. */
scope.onmessage = async (event: MessageEvent<{ a: string; b: string }>) => {
  try {
    scope.postMessage({ type: 'result', result: await run(event.data.a, event.data.b) });
  } catch (error) {
    scope.postMessage({ type: 'failure', message: error instanceof Error ? error.stack : String(error) });
  } finally {
    scope.close();
  }
};
