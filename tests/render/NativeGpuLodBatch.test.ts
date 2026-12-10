import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Cartesian3, FixedFrameTransforms } from '@cesium/core';
import { NativeGpuLodBatch } from '../../src/render/features/virtualGeometry/NativeGpuLodBatch.js';
import { NativeGpuLodSelector } from '../../src/render/features/virtualGeometry/NativeGpuLodSelector.js';
import { NativeGpuDrawCompactor } from '../../src/render/features/virtualGeometry/NativeGpuDrawCompactor.js';
import { NativeGpuLodFeedback } from '../../src/render/features/virtualGeometry/NativeGpuLodFeedback.js';
import { NativeGeometryPool } from '../../src/render/features/virtualGeometry/NativeGeometryPool.js';
import type { IndexedDraw } from '../../src/render/gpu/IndexedDraw.js';
import { prepareNativeGpuLodBatch } from '../../src/render/features/virtualGeometry/prepareNativeGpuLodBatch.js';
import { readNativeLodDirectory } from '../../src/shared/nanite/NativeLodDirectory.js';
import { Camera } from '../../src/render/scene/Camera.js';
import { NativePageStore } from '../../src/resource/loaders/nanite/NativePageStore.js';
import { readNativeStreamRequest } from '../../src/shared/nanite/NativeStream.js';
import { createNativeGeometryBackingFixture } from './nativeGeometryBackingFixture.js';
import { nativeGpuLodBatchFixture } from '../browser/nativeGpuLodBatch/fixture.js';

const catalog = JSON.parse(
  readFileSync('D:/aitmp/mapzeta-nanite/artifacts/migration/naniteWebFull03Data/catalog.json', 'utf8')
);
const modelMatrix = FixedFrameTransforms.eastNorthUpToFixedFrame(
  Cartesian3.fromDegrees(116.459, 39.912, 150)
);
const ids = nativeGpuLodBatchFixture.resources;
const entries = ids.map((id) => {
  const row = catalog.resources.find((item: { id: string }) => item.id === id);
  return {
    directory: readNativeLodDirectory(JSON.parse(readFileSync(row.directoryFile, 'utf8'))),
    modelMatrix,
  };
});
const limits = {
  maxBufferSize: 32 * 1024 * 1024,
  maxStorageBufferBindingSize: 32 * 1024 * 1024,
  maxComputeWorkgroupsPerDimension: 65535,
};

test('eight-component resource fixture admits the actual directories and releases all metadata', async (t) => {
  const previous = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    const row = catalog.transport.find((item: { path: string }) => item.path === path);
    return new Response(new Uint8Array(readFileSync(row.file)), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = previous;
  });
  const store = new NativePageStore(nativeGpuLodBatchFixture.nativeMetadata);
  t.after(() => store.destroy());
  for (const id of ids) {
    const row = catalog.resources.find((item: { id: string }) => item.id === id);
    assert.equal(
      (await store.execute(readNativeStreamRequest(row.open), new AbortController().signal)).kind,
      'opened'
    );
  }
  assert.equal(store.diagnostics.entries, 8);
  store.destroy();
  assert.deepEqual(store.diagnostics, { entries: 0, pages: 0, pending: 0, reservedBytes: 0 });
});

test('eight-component full-residency fixture reproduces the 2MiB shortage and admits all12 pages with 3MiB', async () => {
  for (const budgetMiB of [2, 3]) {
    const native = await createNativeGeometryBackingFixture({
      managerOptions: nativeGpuLodBatchFixture.bufferManager,
    });
    const pool = NativeGeometryPool.createManaged(
      native.backend,
      entries.map((item) => item.directory),
      { budgetBytes: budgetMiB === 2 ? 2 * 1024 * 1024 : nativeGpuLodBatchFixture.geometryBudgetBytes }
    );
    const slots: number[] = [];
    let failedResource: string | undefined;
    try {
      for (const item of entries) {
        for (const [pageIndex, page] of item.directory.pages.entries()) {
          const slot = pool.reserve(
            { retireNativePage() {} },
            pageIndex,
            page.vertexCount,
            page.triangleCount * 3
          );
          if (slot === -1) {
            failedResource = item.directory.resource;
            break;
          }
          slots.push(slot);
        }
        if (failedResource !== undefined) {
          break;
        }
      }
      if (budgetMiB === 2) {
        assert.equal(failedResource, 'mesh103');
        assert.equal(slots.length, 7);
        assert.equal(pool.capacityBytes, 1774140);
      } else {
        assert.equal(failedResource, undefined);
        assert.equal(slots.length, 12);
        assert.ok(pool.capacityBytes <= 3 * 1024 * 1024);
      }
    } finally {
      for (const slot of slots) {
        pool.unpin(slot);
        pool.release(slot);
      }
      pool.destroy();
      assert.equal(native.stats().backingBytes, 0);
      native.close();
    }
  }
});

test('batch packing preserves component metadata and places all page requests after isolated mask ranges', () => {
  const prepared = prepareNativeGpuLodBatch(entries, limits);
  assert.equal(prepared.banks.length, 1);
  assert.deepEqual(
    prepared.components.map((item) => item.data.pages),
    [2, 2, 2, 2, 1, 1, 1, 1]
  );
  let maskEnd = 0;
  let argsEnd = 0;
  let requestEnd = prepared.banks[0]!.requestWord;
  for (const item of prepared.components) {
    const bank = prepared.banks[item.bank]!;
    const metadataStart = bank.states[item.recordWord]!;
    const metadata = bank.metadata.slice(metadataStart, metadataStart + item.data.words.length);
    assert.equal(metadata[15], item.requestWord);
    metadata[15] = 0;
    assert.deepEqual(metadata, item.data.words);
    assert.equal(item.readyWord, bank.states[item.recordWord + 1]);
    assert.equal(item.maskWord, maskEnd);
    assert.equal(item.requestWord, requestEnd);
    assert.equal(item.argumentWord, argsEnd);
    assert.equal(item.readyView.buffer, bank.states.buffer);
    maskEnd += item.data.clusters * 4 + 2;
    requestEnd += item.data.pages;
    argsEnd += item.data.clusters * 5;
    assert.equal(item.source.selectionPasses, 0);
  }
  assert.equal(maskEnd, prepared.banks[0]!.requestWord);
  assert.equal(requestEnd, prepared.banks[0]!.maskWords);
  assert.equal(argsEnd, prepared.banks[0]!.argumentWords);
});

test('logical components split automatically at actual dispatch and physical binding limits', () => {
  const dispatch = prepareNativeGpuLodBatch(entries, { ...limits, maxComputeWorkgroupsPerDimension: 3 });
  assert.deepEqual(
    dispatch.banks.map((bank) => bank.components.length),
    [3, 3, 2]
  );
  const storage = prepareNativeGpuLodBatch(entries, {
    ...limits,
    maxBufferSize: 8192,
    maxStorageBufferBindingSize: 8192,
  });
  assert.ok(storage.banks.length > 1);
  for (const bank of storage.banks) {
    const first = storage.components[bank.components[0]!]!;
    const last = storage.components[bank.components.at(-1)!]!;
    assert.equal(first.maskWord, 0);
    assert.equal(first.requestWord, bank.requestWord);
    assert.equal(last.requestWord + last.data.pages, bank.maskWords);
    assert.ok(
      Math.max(
        bank.metadata.byteLength,
        bank.states.byteLength,
        bank.maskWords * 4,
        bank.argumentWords * 4
      ) <= 8192
    );
  }
  assert.throws(
    () => prepareNativeGpuLodBatch(entries, { ...limits, maxStorageBufferBindingSize: 128 }),
    /storage window/
  );
  assert.throws(() => prepareNativeGpuLodBatch([], limits), /at least one/);
  assert.throws(
    () => prepareNativeGpuLodBatch([{ ...entries[0]!, firstIndices: new Uint32Array(1) }], limits),
    /firstIndex/
  );
});

/** Native byte transport only; no selection algorithm is simulated. */
function observeWrites(native: Awaited<ReturnType<typeof createNativeGeometryBackingFixture>>) {
  const writes: { buffer: GPUBuffer; bytes: Uint8Array }[] = [];
  native.backend.device.queue.writeBuffer = (buffer, offset, data, dataOffset = 0, size) => {
    const unit = ArrayBuffer.isView(data) ? data.byteLength / (data as Uint32Array).length : 1;
    const backing = ArrayBuffer.isView(data) ? data.buffer : data;
    const start = (ArrayBuffer.isView(data) ? data.byteOffset : 0) + dataOffset * unit;
    const length =
      size === undefined
        ? (ArrayBuffer.isView(data) ? data.byteLength : data.byteLength) - dataOffset * unit
        : size * unit;
    const bytes = new Uint8Array(backing, start, length);
    new Uint8Array((buffer as unknown as { bytes: ArrayBuffer }).bytes).set(bytes, offset);
    writes.push({ buffer, bytes: bytes.slice() });
  };
  return writes;
}

test('batch shares view upload, encodes all components once, then dispatches sparse events and preserves unencoded work', async () => {
  const native = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 1048576, maximumBackings: 64 },
  });
  const writes = observeWrites(native);
  let batch: NativeGpuLodBatch | undefined;
  let single: NativeGpuLodSelector | undefined;
  try {
    batch = await NativeGpuLodBatch.create(native.backend, entries);
    single = await NativeGpuLodSelector.create(native.backend, entries[2]!.directory, modelMatrix);
    const camera = new Camera(8, 8);
    batch.prepareFrame(camera, 8);
    single.prepareFrame(camera, 8);
    const viewWrites = writes.filter((write) => write.bytes.length === 192);
    assert.equal(viewWrites.length, 2);
    // Shared camera position, direction, depth convention and six planes retain exactly the accepted single ABI.
    assert.deepEqual(viewWrites[0]!.bytes.subarray(0, 48), viewWrites[1]!.bytes.subarray(0, 48));
    assert.deepEqual(viewWrites[0]!.bytes.subarray(96), viewWrites[1]!.bytes.subarray(96));
    batch.encode(native.backend.beginFrame());
    native.backend.endFrame();
    assert.equal(batch.inspect().components.filter((item) => item.hasHistory).length, 8);
    assert.equal(batch.selectionPasses, 1);
    assert.equal(batch.selectionWorkgroups, 8);
    const creates = native.creates;
    const uploads = writes.length;
    for (let frame = 0; frame < 32; frame++) {
      batch.prepareFrame(camera, 8);
      batch.encode(native.backend.beginFrame());
      native.backend.endFrame();
    }
    assert.equal(writes.length, uploads);
    assert.equal(native.creates, creates);
    const accepted = batch.inspect().components.map((item) => item.activeSlot);
    batch.setPageReady(2, 0, true);
    batch.prepareFrame(camera, 8);
    // No encoder was created: a later stable preparation must retain this source-only update.
    batch.prepareFrame(camera, 8);
    batch.encode(native.backend.beginFrame());
    native.backend.endFrame();
    const sparse = batch.inspect();
    assert.equal(sparse.selectionPasses, 2);
    assert.equal(sparse.selectionWorkgroups, 9);
    assert.equal(sparse.viewUploads, 1);
    assert.equal(sparse.components[2]!.activeSlot, 1 - accepted[2]!);
    assert.equal(sparse.components[1]!.activeSlot, accepted[1]);
    batch.configure(6, { maximumPixelsPerEdge: 2, hysteresis: 0.2 });
    batch.prepareFrame(camera, 8);
    batch.encode(native.backend.beginFrame());
    native.backend.abortFrame();
    assert.equal(batch.inspect().components[6]!.activeSlot, accepted[6]);
    batch.prepareFrame(camera, 8);
    batch.encode(native.backend.beginFrame());
    native.state.failSubmit = true;
    assert.throws(() => native.backend.endFrame(), /submit/);
    native.state.failSubmit = false;
    assert.equal(batch.inspect().components[6]!.activeSlot, accepted[6]);
    batch.prepareFrame(camera, 8);
    batch.encode(native.backend.beginFrame());
    native.backend.endFrame();
    assert.equal(batch.inspect().components[6]!.activeSlot, 1 - accepted[6]!);
    assert.equal(batch.selectionWorkgroups, 12);
    assert.equal(
      batch.inspect().components.every((item) => item.cpuSelectionPasses === 0),
      true
    );
  } finally {
    batch?.destroy();
    single?.destroy();
    assert.equal(native.stats().backingBytes, 0);
    assert.equal(native.backend.bufferCount, 0);
    native.close();
  }
});

test('batch multiple physical banks all encode and retire through the original Manager', async () => {
  const native = await createNativeGeometryBackingFixture({
    maxBufferSize: 8192,
    managerOptions: { budgetBytes: 1048576, maximumBackings: 64 },
  });
  observeWrites(native);
  let batch: NativeGpuLodBatch | undefined;
  try {
    batch = await NativeGpuLodBatch.create(native.backend, entries);
    batch.prepareFrame(new Camera(8, 8), 8);
    batch.encode(native.backend.beginFrame());
    native.backend.endFrame();
    const state = batch.inspect();
    assert.ok(state.banks > 1);
    assert.equal(state.selectionPasses, state.banks);
    assert.equal(state.selectionWorkgroups, 8);
    assert.ok(state.components.every((item) => item.hasHistory));
  } finally {
    batch?.destroy();
    assert.equal(native.stats().backingBytes, 0);
    native.close();
  }
});

test('batch partial native allocation failure releases every already admitted backing', async () => {
  const native = await createNativeGeometryBackingFixture({
    failAt: 4,
    managerOptions: { budgetBytes: 1048576, maximumBackings: 64 },
  });
  observeWrites(native);
  try {
    await assert.rejects(NativeGpuLodBatch.create(native.backend, entries), /native allocation failure/);
    assert.equal(native.stats().backingBytes, 0);
    assert.equal(native.backend.bufferCount, 0);
  } finally {
    native.close();
  }
});

test('installed-page address events update GPU metadata and re-encode after a rejected original submit', async () => {
  const native = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 1048576, maximumBackings: 64 },
  });
  const writes = observeWrites(native);
  let batch: NativeGpuLodBatch | undefined;
  try {
    batch = await NativeGpuLodBatch.create(native.backend, entries);
    const camera = new Camera(8, 8);
    batch.prepareFrame(camera, 8);
    batch.encode(native.backend.beginFrame());
    native.backend.endFrame();
    batch.inspect();
    const firstState = batch.inspect();
    const before = writes.length;
    batch.setPageAddress(2, 0, 500);
    assert.equal(writes.length, before + 1);
    const addressBytes = new Uint32Array(writes.at(-1)!.bytes.buffer);
    const prepared = batch.borrowStorage().components[2]!;
    const source = prepared.data.source;
    const count = source.pageClusterBase[1]!;
    for (let cluster = 0; cluster < count; cluster++) {
      assert.equal(addressBytes[cluster * 12 + 8], 500 + source.indices[cluster]! - source.indices[0]!);
    }
    batch.prepareFrame(camera, 8);
    batch.encode(native.backend.beginFrame());
    native.state.failSubmit = true;
    assert.throws(() => native.backend.endFrame(), /native submit rejected/);
    assert.equal(batch.inspect().components[2]!.activeSlot, firstState.components[2]!.activeSlot);
    native.state.failSubmit = false;
    batch.prepareFrame(camera, 8);
    assert.equal(batch.needsEncode, true);
    batch.encode(native.backend.beginFrame());
    native.backend.endFrame();
    assert.equal(batch.inspect().components[2]!.activeSlot, 1 - firstState.components[2]!.activeSlot);
    assert.equal(batch.inspect().components[2]!.cpuSelectionPasses, 0);
  } finally {
    batch?.destroy();
    assert.equal(native.stats().backingBytes, 0);
    native.close();
  }
});

test('GPU compaction is bounded by physical index capacity and cleans every partially created native backing', async () => {
  for (const fail of [false, true]) {
    const native = await createNativeGeometryBackingFixture({
      managerOptions: { budgetBytes: 1048576, maximumBackings: 64 },
    });
    observeWrites(native);
    let batch: NativeGpuLodBatch | undefined;
    let compact: NativeGpuDrawCompactor | undefined;
    const positions = native.backend.createBufferResource({
      size: 1024,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE,
    });
    const indices = native.backend.createBufferResource({
      size: 4096,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.STORAGE,
    });
    const normals = native.backend.createBufferResource({
      size: 1024,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE,
    });
    try {
      batch = await NativeGpuLodBatch.create(native.backend, entries);
      const before = native.stats().backingBytes;
      if (fail) {
        native.state.failAt = native.state.creates + 3;
        await assert.rejects(
          NativeGpuDrawCompactor.create(native.backend, batch, [{ positions, indices, normals }]),
          /native allocation failure/
        );
        assert.equal(native.stats().backingBytes, before);
      } else {
        compact = await NativeGpuDrawCompactor.create(native.backend, batch, [
          { positions, indices, normals },
        ]);
        assert.equal(compact.borrowOutputs()[0]!.indices.size, indices.size);
        compact.setPageBank(2, 0, 0);
        compact.encode(native.backend.beginFrame());
        native.backend.endFrame();
        assert.equal(compact.encodes, 1);
      }
    } finally {
      compact?.destroy();
      batch?.destroy();
      native.backend.releaseBufferResource(positions);
      native.backend.releaseBufferResource(indices);
      native.backend.releaseBufferResource(normals);
      assert.equal(native.stats().backingBytes, 0);
      assert.equal(native.backend.bufferCount, 0);
      native.close();
    }
  }
});

test('compacted draws follow first and last page residency in each BANK while retaining order and packet identities', async () => {
  const native = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 1048576, maximumBackings: 64 },
  });
  observeWrites(native);
  const geometry = [0, 1, 2].map(() => ({
    positions: native.backend.createBufferResource({ size: 1024, usage: GPUBufferUsage.VERTEX }),
    indices: native.backend.createBufferResource({ size: 4096, usage: GPUBufferUsage.INDEX }),
    normals: native.backend.createBufferResource({ size: 1024, usage: GPUBufferUsage.VERTEX }),
  }));
  let batch: NativeGpuLodBatch | undefined;
  let compact: NativeGpuDrawCompactor | undefined;
  try {
    const component = entries.findIndex(({ directory }) => directory.pages.length >= 2);
    assert.ok(component >= 0);
    batch = await NativeGpuLodBatch.create(native.backend, entries);
    compact = await NativeGpuDrawCompactor.create(native.backend, batch, geometry);
    const base: IndexedDraw = {
      ...geometry[0]!,
      pipeline: {} as GPURenderPipeline,
      bindings: {} as IndexedDraw['bindings'],
      indexFormat: 'uint32',
      indexCount: 3,
    };

    // Roots are already resident when the collection registers its borrowed draw list.
    compact.setPageBank(component, 0, 2);
    const draws = compact.createDraws(component, base);
    assert.equal(draws.length, 1);
    const root = draws[0]!;
    assert.equal(root.positions, geometry[2]!.positions);
    assert.equal(root.indices, compact.borrowOutputs()[2]!.indices);
    assert.equal(root.indirect?.buffer, compact.borrowOutputs()[2]!.arguments);
    assert.equal(root.indirect?.offset, component * 20);
    assert.equal(root.bindings, base.bindings);
    assert.equal(root.bundleRange, draws);
    const revision = root.bundleRevision!;
    const initialRevision = revision.value;

    compact.setPageBank(component, 1, 2);
    compact.setPageBank(component, 1, 2);
    compact.setPageBank(component, 1, 0xffffffff);
    assert.deepEqual(draws, [root]);
    assert.equal(revision.value, initialRevision, 'An already occupied BANK keeps its recording.');

    compact.setPageBank(component, 1, 1);
    assert.equal(draws.length, 2);
    const detail = draws[0]!;
    assert.equal(detail.positions, geometry[1]!.positions);
    assert.equal(detail.bundleRange, draws);
    assert.equal(draws[1], root);
    assert.equal(root.bundleRange, undefined);
    assert.equal(detail.bundleRevision, revision);
    assert.equal(revision.value, initialRevision + 1);

    compact.setPageBank(component, 1, 0);
    assert.equal(draws.length, 2);
    assert.equal(draws[0]!.positions, geometry[0]!.positions);
    assert.equal(draws[0]!.bundleRange, draws);
    assert.equal(detail.bundleRange, undefined);
    assert.equal(draws[1], root);
    assert.equal(
      revision.value,
      initialRevision + 2,
      'A same-length BANK replacement invalidates the recording.'
    );

    compact.setPageBank(component, 1, 0xffffffff);
    compact.setPageBank(component, 0, 0xffffffff);
    assert.equal(draws.length, 0);
    assert.equal(root.bundleRange, undefined);
    compact.setPageBank(component, 0, 2);
    assert.equal(draws.length, 1);
    assert.equal(draws[0], root);
    assert.equal(root.bundleRange, draws);
    assert.equal(revision.value, initialRevision + 5);
  } finally {
    compact?.destroy();
    batch?.destroy();
    for (const bank of geometry) {
      native.backend.releaseBufferResource(bank.positions);
      native.backend.releaseBufferResource(bank.indices);
      native.backend.releaseBufferResource(bank.normals);
    }
    assert.equal(native.stats().backingBytes, 0);
    assert.equal(native.backend.bufferCount, 0);
    native.close();
  }
});

test('GPU feedback never maps discarded submits, bounds one map and closes without late publication', async () => {
  const native = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 1048576, maximumBackings: 64 },
  });
  observeWrites(native);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'GPUMapMode');
  Object.defineProperty(globalThis, 'GPUMapMode', { configurable: true, value: { READ: 1 } });
  let batch: NativeGpuLodBatch | undefined;
  let compact: NativeGpuDrawCompactor | undefined;
  let feedback: NativeGpuLodFeedback | undefined;
  const positions = native.backend.createBufferResource({
    size: 1024,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE,
  });
  const indices = native.backend.createBufferResource({
    size: 4096,
    usage: GPUBufferUsage.INDEX | GPUBufferUsage.STORAGE,
  });
  const normals = native.backend.createBufferResource({
    size: 1024,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE,
  });
  try {
    batch = await NativeGpuLodBatch.create(native.backend, entries);
    compact = await NativeGpuDrawCompactor.create(native.backend, batch, [{ positions, indices, normals }]);
    let consumed = 0;
    let maps = 0;
    let resolveMap!: () => void;
    feedback = NativeGpuLodFeedback.create(
      native.backend,
      batch,
      compact,
      entries.map(() => () => {
        consumed++;
      })
    );
    const storage = batch.borrowStorage();
    const pageBank = storage.banks[0]!;
    const compactArguments = compact.borrowOutputs()[0]!.arguments;
    const copied: { source: GPUBuffer; offset: number; destination: number; bytes: number }[] = [];
    const destinations: GPUBuffer[] = [];
    const buffer = native.buffers.at(-1)! as unknown as GPUBuffer;
    buffer.mapAsync = () => {
      maps++;
      return new Promise<undefined>((resolve) => {
        resolveMap = () => resolve(undefined);
      });
    };
    const encoder = native.backend.beginFrame();
    Object.assign(encoder, {
      copyBufferToBuffer(
        source: GPUBuffer,
        offset: number,
        destination: GPUBuffer,
        destinationOffset: number,
        bytes: number
      ) {
        destinations.push(destination);
        copied.push({ source, offset, destination: destinationOffset, bytes });
      },
    });
    feedback.encode(encoder);
    assert.deepEqual(copied, [
      { source: pageBank.masks, offset: pageBank.requestWord * 4, destination: 0, bytes: 48 },
      { source: compactArguments, offset: 0, destination: 48, bytes: 160 },
    ]);
    assert.deepEqual(destinations, [buffer, buffer]);
    native.backend.abortFrame();
    feedback.settle(false);
    assert.equal(maps, 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    feedback.encode(native.backend.beginFrame());
    native.backend.endFrame();
    feedback.settle(true);
    assert.equal(maps, 1);
    feedback.request();
    feedback.encode(native.backend.beginFrame());
    native.backend.endFrame();
    feedback.settle(true);
    assert.equal(maps, 1, 'Only one mapping can be in flight.');
    const closing = feedback.destroy();
    resolveMap();
    await closing;
    assert.equal(consumed, 0, 'Closing suppresses late publication.');
    feedback = undefined;
    const failed = NativeGpuLodFeedback.create(
      native.backend,
      batch,
      compact,
      entries.map(() => () => {
        consumed++;
      })
    );
    feedback = failed;
    const readback = native.buffers.at(-1)! as unknown as GPUBuffer;
    const failure = new Error('native map rejected');
    readback.mapAsync = () => Promise.reject(failure);
    failed.encode(native.backend.beginFrame());
    native.backend.endFrame();
    failed.settle(true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(failed.failure, failure);
    assert.equal(consumed, 0);
    await failed.destroy();
    feedback = undefined;
  } finally {
    await feedback?.destroy();
    compact?.destroy();
    batch?.destroy();
    native.backend.releaseBufferResource(positions);
    native.backend.releaseBufferResource(indices);
    native.backend.releaseBufferResource(normals);
    assert.equal(native.stats().backingBytes, 0);
    native.close();
    if (previous === undefined) {
      Reflect.deleteProperty(globalThis, 'GPUMapMode');
    } else {
      Object.defineProperty(globalThis, 'GPUMapMode', previous);
    }
  }
});
