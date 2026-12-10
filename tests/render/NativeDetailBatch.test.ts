import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { NativeDetailBatch } from '../../src/render/features/virtualGeometry/NativeDetailBatch.js';
import { AssetReadQueue } from '../../src/render/resources/AssetReadQueue.js';
import { NaniteLoaderGroup } from '../../src/render/resources/NaniteLoaderGroup.js';
import { NativeGeometryBank } from '../../src/render/features/virtualGeometry/NativeGeometryBank.js';
import type { MeshoptGpuDecoder } from '../../src/render/gpu/codecs/MeshoptGpuDecoder.js';
import type { WebGPUBackend } from '../../src/render/gpu/WebGPUBackend.js';
import type { ResourceClient } from '../../src/render/resources/ResourceClient.js';
import type { NativeStreamPageRequest, NativeStreamResult } from '../../src/shared/nanite/NativeStream.js';

function setup(holdRoots = false, queue?: AssetReadQueue) {
  const packets: { indices: number[]; finish(): void }[] = [];
  const client = {
    diagnostics: { maximumRequests: 32 },
    requestNativeStream({ pages }: { pages: NativeStreamPageRequest[] }) {
      let resolve!: (value: NativeStreamResult) => void;
      let cancel!: () => void;
      const promise = new Promise<NativeStreamResult>((ok, fail) => {
        resolve = ok;
        cancel = () => fail(new Error('closed'));
      });
      packets.push({
        indices: pages.map((p) => p.pageIndex),
        finish: () =>
          resolve({
            kind: 'preparedPages',
            rows: pages.map(({ key, pageIndex }) => ({
              kind: 'page',
              key,
              pageIndex,
              vertexBase: 0,
              indexBase: 0,
              data: {
                source: new ArrayBuffer(0),
                parameters: new Uint32Array(),
                vertexCount: 0,
                triangleCount: 0,
                clusterCount: 0,
                referenceCount: 0,
                pageCount: 1,
              },
            })),
          }),
      });
      return { promise, cancel };
    },
  };
  const batch = new NativeDetailBatch(
    { device: { limits: { minStorageBufferOffsetAlignment: 256 } } } as WebGPUBackend,
    client as unknown as ResourceClient,
    {} as MeshoptGpuDecoder,
    holdRoots,
    2,
    queue
  );
  function request(pageIndex: number, key = 'tower', score = 0, signal = new AbortController().signal) {
    return batch.request(
      {} as NativeGeometryBank,
      { action: 'page', key, pageIndex, url: 'https://example.org/model' },
      256,
      signal,
      score
    ).promise;
  }
  return { batch, packets, request };
}

test('a ready lookahead installs without stalling behind an unrelated packet while both retain their slots', async (t) => {
  const { batch, packets, request } = setup();
  const installed: number[] = [];
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.mock.method(
    NativeGeometryBank,
    'installDetailBatch',
    async (_backend: unknown, _decoder: unknown, rows: { root: { pageIndex: number } }[]) => {
      installed.push(...rows.map((r) => r.root.pageIndex));
      await hold;
      return rows.map(() => ({ status: 'fulfilled', value: true }));
    }
  );
  const pending = [request(1), request(2), request(3)];
  await nextTurn();
  assert.deepEqual(
    packets.map((p) => p.indices),
    [[1, 2], [3]]
  );
  pending.push(request(4));
  packets[1]!.finish();
  await nextTurn();
  assert.deepEqual(installed, [3]);
  assert.equal(packets.length, 2);
  release();
  await nextTurn();
  assert.deepEqual(packets[2]!.indices, [4]);
  packets[0]!.finish();
  packets[2]!.finish();
  assert.ok((await Promise.all(pending)).every((r) => r.installed));
  assert.deepEqual(installed, [3, 1, 2, 4]);
  await batch.close();
});

test('root reads and pages from multiple assets share one admission limit and page priority', async (t) => {
  const queue = new AssetReadQueue(1);
  let finishRoot!: () => void;
  const root = queue.run(
    undefined,
    () =>
      new Promise<void>((resolve) => {
        finishRoot = resolve;
      })
  );
  const { batch, packets, request } = setup(false, queue);
  t.mock.method(NativeGeometryBank, 'installDetailBatch', async () => [{ status: 'fulfilled', value: true }]);
  const pending = [request(1, 'bottom'), request(2, 'middle', 5), request(3, 'top', 10)];
  await nextTurn();
  assert.equal(packets.length, 0);
  assert.equal(queue.waiting, 1);
  const controller = new AbortController();
  const removed = queue.run(controller.signal, () => assert.fail('removed asset started a read'));
  controller.abort();
  await assert.rejects(removed, { name: 'AbortError' });
  finishRoot();
  await root;
  await nextTurn();
  assert.deepEqual(packets[0]!.indices, [3, 2]);
  assert.equal(queue.active, 1);
  packets[0]!.finish();
  await nextTurn();
  assert.deepEqual(packets[1]!.indices, [1]);
  packets[1]!.finish();
  assert.ok((await Promise.all(pending)).every((r) => r.installed));
  await batch.close();
  assert.equal(queue.active, 0);
  assert.equal(queue.waiting, 0);
});

test('root admission starts with one packet while the first read is pending', async () => {
  const { batch, packets, request } = setup(true);
  const pending = [1, 2, 3].map((page) => assert.rejects(request(page), /closed/));
  await nextTurn();
  assert.deepEqual(
    packets.map((p) => p.indices),
    [[1, 2]]
  );
  await Promise.all([batch.close(), ...pending]);
});

test('closing during a read cancels its queued successor', async () => {
  const { batch, packets, request } = setup();
  const first = assert.rejects(request(1), /closed/);
  await nextTurn();
  const second = assert.rejects(request(2), /closed/);
  await Promise.all([batch.close(), first, second]);
  assert.deepEqual(
    packets.map((p) => p.indices),
    [[1]]
  );
});
test('a retired asset waiting behind a root read releases only its own page', async (t) => {
  const queue = new AssetReadQueue(1);
  let finish!: () => void;
  const root = queue.run(
    undefined,
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      })
  );
  const { batch, packets, request } = setup(false, queue);
  const signal = new AbortController();
  const removed = assert.rejects(request(1, 'retired', 0, signal.signal), { name: 'AbortError' });
  const remaining = request(2, 'visible');
  t.mock.method(NativeGeometryBank, 'installDetailBatch', async () => [{ status: 'fulfilled', value: true }]);
  await nextTurn();
  signal.abort();
  finish();
  await root;
  await nextTurn();
  assert.deepEqual(
    packets.map((p) => p.indices),
    [[2]]
  );
  packets[0]!.finish();
  await removed;
  assert.equal((await remaining).installed, true);
  await batch.close();
});

test('ramped batching grows 4 -> 4 -> 8 -> 12 up to pagesPerBatch', async (t) => {
  const packets: { indices: number[]; finish(): void }[] = [];
  const client = {
    diagnostics: { maximumRequests: 64 },
    requestNativeStream({ pages }: { pages: NativeStreamPageRequest[] }) {
      let resolve!: (value: NativeStreamResult) => void;
      const promise = new Promise<NativeStreamResult>((ok) => {
        resolve = ok;
      });
      packets.push({
        indices: pages.map((page) => page.pageIndex),
        finish: () =>
          resolve({
            kind: 'preparedPages',
            rows: pages.map(({ key, pageIndex }) => ({
              kind: 'page',
              key,
              pageIndex,
              vertexBase: 0,
              indexBase: 0,
              data: {
                source: new ArrayBuffer(0),
                parameters: new Uint32Array(),
                vertexCount: 0,
                triangleCount: 0,
                clusterCount: 0,
                referenceCount: 0,
                pageCount: 1,
              },
            })),
          }),
      });
      return { promise, cancel() {} };
    },
  };
  const batch = new NativeDetailBatch(
    { device: { limits: { minStorageBufferOffsetAlignment: 256 } } } as WebGPUBackend,
    client as unknown as ResourceClient,
    {} as MeshoptGpuDecoder,
    false,
    12,
    new AssetReadQueue(8)
  );
  t.mock.method(
    NativeGeometryBank,
    'installDetailBatch',
    async (_backend: unknown, _decoder: unknown, rows: unknown[]) =>
      rows.map(() => ({ status: 'fulfilled', value: true }))
  );
  const pending = Array.from(
    { length: 28 },
    (_, index) =>
      batch.request(
        {} as NativeGeometryBank,
        { action: 'page', key: `bank-${index}`, pageIndex: index + 1, url: 'https://example.org/model' },
        256,
        new AbortController().signal,
        0
      ).promise
  );
  await nextTurn();
  assert.deepEqual(
    packets.map((packet) => packet.indices.length),
    [4, 4, 8, 12]
  );
  for (const packet of packets) {
    packet.finish();
  }
  assert.ok((await Promise.all(pending)).every((result) => result.installed));
  await batch.close();
});

test('same-bank dependency waves wait for a submitted frame while other banks proceed', async (t) => {
  const packets: { finish(): void }[] = [];
  const client = {
    diagnostics: { maximumRequests: 32 },
    requestNativeStream({ pages }: { pages: NativeStreamPageRequest[] }) {
      let resolve!: (value: NativeStreamResult) => void;
      const promise = new Promise<NativeStreamResult>((ok) => {
        resolve = ok;
      });
      packets.push({
        finish: () =>
          resolve({
            kind: 'preparedPages',
            rows: pages.map(({ key, pageIndex }) => ({
              kind: 'page',
              key,
              pageIndex,
              vertexBase: 0,
              indexBase: 0,
              data: {
                source: new ArrayBuffer(16),
                parameters: new Uint32Array(64),
                vertexCount: 1,
                triangleCount: 1,
                clusterCount: 1,
                referenceCount: 0,
                pageCount: 1,
              },
            })),
          }),
      });
      return { promise, cancel() {} };
    },
  };
  const backend = {
    frameSubmissionSerial: 1,
    device: { limits: { minStorageBufferOffsetAlignment: 256 } },
  };
  const batch = new NativeDetailBatch(
    backend as unknown as WebGPUBackend,
    client as unknown as ResourceClient,
    {} as MeshoptGpuDecoder,
    false,
    8,
    undefined,
    true
  );
  const makeBank = () => {
    const installed = new Set([0]);
    return {
      installed,
      directory: {
        pages: [{ dependencies: [] }, { dependencies: [0] }, { dependencies: [0, 1] }],
      },
      pageInstalled(page: number) {
        return installed.has(page);
      },
    };
  };
  const bankA = makeBank();
  const bankB = makeBank();
  const waves: string[][] = [];
  t.mock.method(
    NativeGeometryBank,
    'installDetailBatch',
    async (
      _backend: unknown,
      _decoder: unknown,
      rows: { bank: ReturnType<typeof makeBank>; root: { key: string; pageIndex: number } }[]
    ) => {
      waves.push(rows.map(({ root }) => `${root.key}/${root.pageIndex}`));
      for (const { bank, root } of rows) {
        bank.installed.add(root.pageIndex);
      }
      return rows.map(() => ({ status: 'fulfilled', value: true }));
    }
  );
  const pA2 = batch.request(
    bankA as unknown as NativeGeometryBank,
    { action: 'page', key: 'A', pageIndex: 2, url: 'https://example.org/model' },
    256,
    new AbortController().signal,
    10
  ).promise;
  const pA1 = batch.request(
    bankA as unknown as NativeGeometryBank,
    { action: 'page', key: 'A', pageIndex: 1, url: 'https://example.org/model' },
    256,
    new AbortController().signal,
    10
  ).promise;
  const pB1 = batch.request(
    bankB as unknown as NativeGeometryBank,
    { action: 'page', key: 'B', pageIndex: 1, url: 'https://example.org/model' },
    256,
    new AbortController().signal,
    10
  ).promise;
  await nextTurn();
  assert.equal(packets.length, 1);
  packets[0]!.finish();
  await nextTurn();
  assert.deepEqual(waves, [['A/1', 'B/1']]);
  assert.equal(bankA.installed.has(2), false);

  backend.frameSubmissionSerial++;
  batch.notifyFrameSubmitted();
  await nextTurn();
  assert.deepEqual(waves, [['A/1', 'B/1'], ['A/2']]);
  assert.ok((await Promise.all([pA1, pA2, pB1])).every((result) => result.installed));
  await batch.close();
});

test('AssetReadQueue.acquire releases idempotently and NaniteLoaderGroup decouples fineReads and row credits', async () => {
  const loader = new NaniteLoaderGroup({} as WebGPUBackend, {} as ResourceClient, 8);
  assert.equal(loader.reads.slots, 8);
  assert.equal(loader.fineReads.slots, 8);

  for (let i = 0; i < 16; i++) {
    assert.equal(loader.takeRow(), true);
  }
  assert.equal(loader.takeRow(), false);
  const aborted = new AbortController();
  const cancelledWait = loader.waitRow(aborted.signal);
  aborted.abort(new DOMException('cancel', 'AbortError'));
  await assert.rejects(cancelledWait, { name: 'AbortError' });

  let woke = false;
  const waiter = loader.waitRow(new AbortController().signal).then(() => {
    woke = true;
  });
  await nextTurn();
  assert.equal(woke, false);
  loader.notifyFrameSubmitted();
  await waiter;
  assert.equal(woke, true);

  const queue = new AssetReadQueue(1);
  const releaseFirst = await queue.acquire(undefined);
  let secondStarted = false;
  const second = queue.acquire(undefined).then((release) => {
    secondStarted = true;
    return release;
  });
  await nextTurn();
  assert.equal(secondStarted, false);
  releaseFirst();
  releaseFirst();
  const releaseSecond = await second;
  assert.equal(secondStarted, true);
  assert.equal(queue.active, 1);
  releaseSecond();
  assert.equal(queue.active, 0);
});

test('per-frame detail installation cap pauses at 18 pages and resumes on notifyFrameSubmitted', async (t) => {
  const packets: { finish(): void }[] = [];
  const client = {
    diagnostics: { maximumRequests: 64 },
    requestNativeStream({ pages }: { pages: NativeStreamPageRequest[] }) {
      let resolve!: (value: NativeStreamResult) => void;
      const promise = new Promise<NativeStreamResult>((ok) => {
        resolve = ok;
      });
      packets.push({
        finish: () =>
          resolve({
            kind: 'preparedPages',
            rows: pages.map(({ key, pageIndex }) => ({
              kind: 'page',
              key,
              pageIndex,
              vertexBase: 0,
              indexBase: 0,
              data: {
                source: new ArrayBuffer(16),
                parameters: new Uint32Array(64),
                vertexCount: 1,
                triangleCount: 1,
                clusterCount: 1,
                referenceCount: 0,
                pageCount: 1,
              },
            })),
          }),
      });
      return { promise, cancel() {} };
    },
  };
  const backend = {
    frameSubmissionSerial: 1,
    device: { limits: { minStorageBufferOffsetAlignment: 256 } },
  };
  const batch = new NativeDetailBatch(
    backend as unknown as WebGPUBackend,
    client as unknown as ResourceClient,
    {} as MeshoptGpuDecoder,
    false,
    12,
    new AssetReadQueue(8),
    true
  );
  let installedTotal = 0;
  t.mock.method(
    NativeGeometryBank,
    'installDetailBatch',
    async (_backend: unknown, _decoder: unknown, rows: unknown[]) => {
      installedTotal += rows.length;
      return rows.map(() => ({ status: 'fulfilled', value: true }));
    }
  );
  const pending = Array.from({ length: 20 }, (_, index) => {
    const bank = {
      directory: { pages: [{ dependencies: [] }, { dependencies: [0] }] },
      pageInstalled: (page: number) => page === 0,
    } as unknown as NativeGeometryBank;
    return batch.request(
      bank,
      { action: 'page', key: `cap-${index}`, pageIndex: 1, url: 'https://example.org/model' },
      256,
      new AbortController().signal,
      10
    ).promise;
  });
  await nextTurn();
  for (const packet of packets) {
    packet.finish();
  }
  await nextTurn();
  assert.equal(installedTotal, 18);

  backend.frameSubmissionSerial++;
  batch.notifyFrameSubmitted();
  await nextTurn();
  assert.equal(installedTotal, 20);
  assert.ok((await Promise.all(pending)).every((result) => result.installed));
  await batch.close();
});

test('coalesces already-ready packets, refills reads while awaiting cut, and enforces 6 ms install and row budgets', async (t) => {
  const packets: { finish(): void }[] = [];
  const client = {
    diagnostics: { maximumRequests: 64 },
    requestNativeStream({ pages }: { pages: NativeStreamPageRequest[] }) {
      let resolve!: (value: NativeStreamResult) => void;
      const promise = new Promise<NativeStreamResult>((ok) => {
        resolve = ok;
      });
      packets.push({
        finish: () =>
          resolve({
            kind: 'preparedPages',
            rows: pages.map(({ key, pageIndex }) => ({
              kind: 'page',
              key,
              pageIndex,
              vertexBase: 0,
              indexBase: 0,
              data: {
                source: new ArrayBuffer(16),
                parameters: new Uint32Array(64),
                vertexCount: 1,
                triangleCount: 1,
                clusterCount: 1,
                referenceCount: 0,
                pageCount: 1,
              },
            })),
          }),
      });
      return { promise, cancel() {} };
    },
  };
  const backend = {
    frameSubmissionSerial: 1,
    device: { limits: { minStorageBufferOffsetAlignment: 256 } },
  };
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  const loader = new NaniteLoaderGroup(
    backend as unknown as WebGPUBackend,
    client as unknown as ResourceClient,
    8
  );
  assert.equal(loader.takeRow(), true);
  now += 6;
  assert.equal(loader.takeRow(), false);
  loader.notifyFrameSubmitted();
  assert.equal(loader.takeRow(), true);

  const batch = new NativeDetailBatch(
    backend as unknown as WebGPUBackend,
    client as unknown as ResourceClient,
    {} as MeshoptGpuDecoder,
    false,
    4,
    new AssetReadQueue(8),
    true
  );
  const waveSizes: number[] = [];
  t.mock.method(
    NativeGeometryBank,
    'installDetailBatch',
    async (_backend: unknown, _decoder: unknown, rows: unknown[]) => {
      waveSizes.push(rows.length);
      now += 6;
      return rows.map(() => ({ status: 'fulfilled', value: true }));
    }
  );
  const makeBank = () =>
    ({
      directory: { pages: [{ dependencies: [] }, { dependencies: [0] }] },
      pageInstalled: (page: number) => page === 0,
    }) as unknown as NativeGeometryBank;
  const firstEight = Array.from(
    { length: 8 },
    (_, index) =>
      batch.request(
        makeBank(),
        { action: 'page', key: `coal-${index}`, pageIndex: 1, url: 'https://example.org/model' },
        256,
        new AbortController().signal,
        10
      ).promise
  );
  await nextTurn();
  assert.equal(packets.length, 2);
  packets[0]!.finish();
  packets[1]!.finish();
  await nextTurn();
  // Both packets coalesced into one 8-page wave; elapsed install budget (>= 6 ms) now pauses installs.
  assert.deepEqual(waveSizes, [8]);

  const ninth = batch.request(
    makeBank(),
    { action: 'page', key: 'coal-8', pageIndex: 1, url: 'https://example.org/model' },
    256,
    new AbortController().signal,
    10
  ).promise;
  await nextTurn();
  // Awaiting-cut refills read slots without installing until the next submitted frame.
  assert.equal(packets.length, 3);
  packets[2]!.finish();
  await nextTurn();
  assert.deepEqual(waveSizes, [8]);

  backend.frameSubmissionSerial++;
  batch.notifyFrameSubmitted();
  await nextTurn();
  assert.deepEqual(waveSizes, [8, 1]);
  assert.ok((await Promise.all([...firstEight, ninth])).every((result) => result.installed));
  await batch.close();
});
