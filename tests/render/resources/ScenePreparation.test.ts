import assert from 'node:assert/strict';
import { afterEach, it, mock } from 'node:test';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { ResourcePort } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION as version } from '../../../src/shared/protocol/ResourceProtocol.js';
import { Ellipsoid, Rectangle } from '@cesium/core';

/** Native communication seam only; local preparation always executes through the real product owner/queue. */
class Port implements ResourcePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly sent: unknown[] = [];
  postMessage(value: unknown): void {
    this.sent.push(structuredClone(value));
  }
  start(): void {}
  close(): void {}
}
const clients: ResourceClient[] = [];
/** Close actual owners after observing expected job failures. */
afterEach(() => {
  for (const client of clients) {
    client.destroy();
  }
  clients.length = 0;
  mock.restoreAll();
});
/**
 * @returns Ready real client with one shared publication reservation.
 */
async function fixture() {
  const port = new Port();
  const opening = ResourceClient.connect(port, { publication: { maxPending: 1 } });
  port.onmessage!({ data: { type: 'ready', version, maximumInFlight: 1 } } as MessageEvent);
  const client = await opening;
  clients.push(client);
  return { client, port };
}

it('executes Scene GPU preparation outside the active frame without a child RPC', async () => {
  const { client, port } = await fixture();
  let calls = 0;
  client.beginFrame();
  const operation = client.schedulePreparation({
    execute() {
      calls++;
    },
  });
  assert.equal(calls, 0);
  assert.equal(client.diagnostics.admissionOutstanding, 1);
  client.endFrame();
  await operation.promise;
  assert.equal(calls, 1);
  assert.equal(port.sent.length, 0);
  assert.equal(client.diagnostics.admissionOutstanding, 0);
});
it('shares the bounded publication admission and preserves FIFO for preparation work', async () => {
  const { client } = await fixture();
  const order: number[] = [];
  client.setFramePending(true);
  const first = client.schedulePreparation({
    execute() {
      order.push(1);
    },
  });
  const second = client.schedulePreparation({
    execute() {
      order.push(2);
    },
  });
  assert.equal(client.diagnostics.admissionOutstanding, 1);
  assert.equal(client.diagnostics.waitingPublishedIds.length, 1);
  client.setFramePending(false);
  await Promise.all([first.promise, second.promise]);
  assert.deepEqual(order, [1, 2]);
  assert.equal(client.publications.diagnostics.rejected, 0);
  assert.equal(client.diagnostics.pending, 0);
});
it('uses the default immediate scheduler through the actual local GPU preparation caller', async () => {
  const { client, port } = await fixture();
  const timers = mock.method(globalThis, 'setTimeout');
  const order: number[] = [];
  const jobs = [];
  client.beginFrame();
  for (let index = 0; index < 12; index++) {
    jobs.push(
      client.schedulePreparation({
        execute() {
          order.push(index);
        },
      })
    );
  }
  assert.deepEqual(order, []);
  assert.equal(client.diagnostics.admissionOutstanding, 1);
  client.endFrame();
  await Promise.all(jobs.map((job) => job.promise));
  assert.deepEqual(
    order,
    Array.from({ length: 12 }, (_, i) => i)
  );
  assert.equal(port.sent.length, 0);
  assert.equal(timers.mock.callCount(), 0);
  assert.equal(client.diagnostics.admissionOutstanding, 0);
  assert.equal(client.diagnostics.pending, 0);
});
it('cancels a queued preparation without executing stale GPU work or freeing a held publication early', async () => {
  const { client } = await fixture();
  let calls = 0;
  client.setFramePending(true);
  const operation = client.schedulePreparation({
    execute() {
      calls++;
    },
  });
  operation.cancel();
  await assert.rejects(operation.promise, { name: 'AbortError' });
  assert.equal(client.diagnostics.admissionOutstanding, 1);
  client.setFramePending(false);
  await client.publications.drain();
  assert.equal(calls, 0);
  assert.equal(client.diagnostics.admissionOutstanding, 0);
});
it('preserves a real preparation exception and queue accounting while leaving the connection usable', async () => {
  const { client } = await fixture();
  const failure = new Error('native allocation failed');
  const operation = client.schedulePreparation({
    execute() {
      throw failure;
    },
  });
  await assert.rejects(operation.promise, (error) => error === failure);
  assert.equal(client.publications.diagnostics.failed, 1);
  assert.equal(client.diagnostics.pending, 0);
  assert.equal(client.active, true);
  await client.schedulePreparation({ execute() {} }).promise;
});

it('shares terrain publication reservations with GPU work and releases cancelled results at actual settlement', async () => {
  const { client, port } = await fixture();
  client.setFramePending(true);
  const terrain = client.prepareEllipsoidTile({ x: 0, y: 0, level: 0 });
  let gpuCalls = 0;
  const gpu = client.schedulePreparation({
    execute() {
      gpuCalls++;
    },
  });
  assert.equal(port.sent.length, 1);
  assert.equal(client.diagnostics.admissionOutstanding, 1);
  assert.equal(client.diagnostics.waitingPublishedIds.length, 1);
  port.onmessage!({
    data: {
      type: 'result',
      version,
      id: terrain.id,
      operation: 'ellipsoid',
      success: true,
      result: {
        vertices: new Float32Array(1600),
        heights: new Float32Array(320),
        webMercatorT: new Float32Array(320),
        center: [0, 0, 0],
        skirtHeight: 1000,
        maximumGeometricError: 10,
      },
    },
  } as MessageEvent);
  assert.equal(client.diagnostics.remoteInFlight, 0);
  terrain.cancel();
  await assert.rejects(terrain.promise, { name: 'AbortError' });
  assert.equal(client.diagnostics.admissionOutstanding, 1);
  assert.equal(gpuCalls, 0);
  client.setFramePending(false);
  await gpu.promise;
  assert.equal(gpuCalls, 1);
  assert.equal(client.diagnostics.admissionOutstanding, 0);
  assert.equal(client.diagnostics.pending, 0);
  assert.equal(client.publications.diagnostics.rejected, 0);
});

it('destroying a connection releases its remote-owner ledger instead of retaining a phantom request', async () => {
  const { client } = await fixture();
  const input = {
    tile: { x: 0, y: 0, level: 0, rectangle: new Rectangle(-Math.PI, -Math.PI / 2, 0, Math.PI / 2) },
    ellipsoid: Ellipsoid.WGS84,
    maximumGeometricError: 1000,
    minimumHeight: 0,
    maximumHeight: 0,
    west: [],
    south: [],
    east: [],
    north: [],
    southwest: undefined,
    southeast: undefined,
    northwest: undefined,
    northeast: undefined,
  };
  const operation = client.requestTerrainFill(input);
  const rejected = assert.rejects(operation.promise, /was destroyed/);
  assert.equal(client.diagnostics.remoteInFlight, 1);
  client.destroy();
  await rejected;
  assert.equal(client.diagnostics.pending, 0);
  assert.equal(client.diagnostics.ownedRequests, 0);
  assert.equal(client.diagnostics.admissionOutstanding, 0);
  assert.equal(client.diagnostics.remoteInFlight, 0);
});
