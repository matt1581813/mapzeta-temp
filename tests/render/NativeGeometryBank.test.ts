import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NativeGeometryBank } from '../../src/render/features/virtualGeometry/NativeGeometryBank.js';
import { nativeRootBatches } from '../../src/render/features/virtualGeometry/nativeRootBatches.js';
import type { MeshoptGpuDecoder } from '../../src/render/gpu/codecs/MeshoptGpuDecoder.js';
import { NaniteStreamingManager } from '../../src/render/features/virtualGeometry/NaniteStreamingManager.js';
import { NativeGeometryPool } from '../../src/render/features/virtualGeometry/NativeGeometryPool.js';
import { createNativeGeometryBackingFixture } from './nativeGeometryBackingFixture.js';
import { NativeGeometrySet } from '../../src/render/features/virtualGeometry/NativeGeometrySet.js';
import { Camera } from '../../src/render/scene/Camera.js';
import { Cartesian3, Matrix4 } from '@cesium/core';
import type { ResourceClient } from '../../src/render/resources/ResourceClient.js';
import type { NativeGeometryRequest } from '../../src/shared/nanite/NativeGeometry.js';
import type { NativeStreamRequest, NativeStreamResult } from '../../src/shared/nanite/NativeStream.js';
import { readNativeLodDirectory } from '../../src/shared/nanite/NativeLodDirectory.js';
import { readNativePageInstallation } from '../../src/resource/loaders/nanite/readNativeGeometryPages.js';
/**
 * @private
 * @returns Actual Backend/Manager/Registry/compiler lifecycle with a held asynchronous binding-result seam.
 */
async function _native() {
  const native = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 1048576, maximumBackings: 16 },
  });
  const create = native.backend.createBindGroup;
  /** Hold only the async result after the real production/native binding path has completed. */
  native.backend.createBindGroup = async function (descriptor) {
    const group = await create.call(this, descriptor);
    native.state.entered?.();
    await native.state.hold;
    return group;
  };
  return native;
}
/**
 * @private Prepare real native root/detail metadata without decoding any geometry on the CPU.
 */
function _input(resource = 'mesh90') {
  const root = 'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/';
  const directory = readNativeLodDirectory(
    JSON.parse(
      readFileSync(
        resource === 'mesh90'
          ? root + '2026-11-13-native-runtime-lod/sidecars/mesh90.lod.json'
          : 'artifacts/migration/naniteSharedWorkingSetData/sidecars/' + resource + '.lod.json',
        'utf8'
      )
    )
  );
  const raw = root + '2026-11-12-streaming-format-full03/raw/';
  const key = (resource === 'mesh90' ? 'a' : 'b').repeat(64);
  const r = readNativePageInstallation(
    {
      pageIndex: 0,
      bytes: new Uint8Array(readFileSync(raw + resource + '.root.bin')).buffer,
      dependencies: [],
    },
    new Map(),
    0,
    0
  );
  const d = readNativePageInstallation(
    {
      pageIndex: 1,
      bytes: new Uint8Array(readFileSync(raw + resource + '.stream.bin')).buffer,
      dependencies: [0],
    },
    new Map([[0, r.metadata]]),
    directory.pages[1]!.vertexBase,
    directory.pages[1]!.indexBase
  );
  return {
    directory,
    key,
    root: { kind: 'page' as const, key, pageIndex: 0, vertexBase: 0, indexBase: 0, data: r.data },
    detail: {
      kind: 'page' as const,
      key,
      pageIndex: 1,
      vertexBase: d.data.vertexBase,
      indexBase: d.data.indexBase,
      data: d.data,
    },
  };
}

test('a reserved detail group holds its extent across upload and transfers to a demand lease', async (t) => {
  const native = await _native();
  t.after(native.close);
  const { directory, key, root, detail } = _input();
  const pool = NativeGeometryPool.create(native.backend, directory.vertexCount, directory.indexCount);
  const bank = await NativeGeometryBank.create(native.backend, key, directory, 1048576, pool);
  await bank.install(root);

  assert.equal(bank.reserveDetailGroup([0, 1]), true);
  assert.equal(bank.pageInstalled(1), false);
  assert.equal(bank.evict(1), false);
  assert.equal(await bank.install(detail), true);
  bank.retainDemandPage(1);
  bank.acknowledgeInstallation(1);
  bank.releaseDetailGroup([0, 1]);
  assert.equal(bank.evict(1), false);
  bank.releaseDemandPage(1);
  assert.equal(bank.evict(1), true);

  assert.equal(bank.reserveDetailGroup([0, 1]), true);
  bank.releaseDetailGroup([0, 1]);
  assert.equal(pool.state.usedVertices, directory.pages[0]!.vertexCount);
  bank.destroy();
  pool.destroy();
});

test('relocating a coarse cut keeps dependency-only clusters from writing indices', async (t) => {
  const native = await _native();
  t.after(native.close);
  const { directory, key, root } = _input();
  const page = directory.pages[0]!;
  const indexCount = page.triangleCount * 3;
  const rootDirectory = { ...directory, pages: [page], vertexCount: page.vertexCount, indexCount };
  const pool = NativeGeometryPool.create(native.backend, page.vertexCount * 2, indexCount * 2);
  const first = await NativeGeometryBank.create(native.backend, key, rootDirectory, 1048576, pool);
  const nextKey = 'c'.repeat(64);
  const second = await NativeGeometryBank.create(native.backend, nextKey, rootDirectory, 1048576, pool);
  const parameters = root.data.parameters.slice();
  parameters[24] = 0xffffffff;
  await first.install(root);
  await second.install({ ...root, key: nextKey, data: { ...root.data, parameters } });

  assert.equal(second.borrowPageAddress(0)?.indexBase, indexCount);
  const uploaded = native.state.parameters[1]!;
  assert.equal(uploaded[24], 0xffffffff);
  assert.equal(uploaded[64 + 24], parameters[64 + 24]! + indexCount);
  second.destroy();
  first.destroy();
  pool.destroy();
});

test('two real resource quotas account only their own slots while sharing a larger physical pool', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 2 * 1024 * 1024, maximumBackings: 12 },
  });
  t.after(n.close);
  const a = _input('mesh89');
  const b = _input();
  const bytesA = a.directory.vertexCount * 24 + a.directory.indexCount * 4;
  const bytesB = b.directory.vertexCount * 24 + b.directory.indexCount * 4;
  const pool = NativeGeometryPool.create(
    n.backend,
    Math.max(a.directory.vertexCount, b.directory.vertexCount),
    Math.max(a.directory.indexCount, b.directory.indexCount),
    12,
    3
  );
  assert.ok(pool.capacityBytes > bytesA + bytesB);
  const first = await NativeGeometryBank.create(n.backend, a.key, a.directory, bytesA, pool);
  const second = await NativeGeometryBank.create(n.backend, b.key, b.directory, bytesB, pool);
  assert.equal(first.inspectResidency().residentBytes, 0);
  await first.install(a.root);
  await second.install(b.root);
  await first.install(a.detail);
  await second.install(b.detail);
  assert.equal(first.inspectResidency().residentBytes, bytesA);
  assert.equal(second.inspectResidency().residentBytes, bytesB);
  assert.equal(second.inspectResidency().poolCapacityBytes, pool.capacityBytes);
  assert.equal(n.stats().backingBytes, pool.capacityBytes);
  first.destroy();
  assert.equal(first.inspectResidency().residentBytes, 0);
  assert.equal(second.inspectResidency().residentBytes, bytesB);
  assert.equal(second.pageInstalled(0), true);
  assert.equal(second.pageInstalled(1), true);
  assert.equal(n.stats().backingCount, 9);
  second.destroy();
  assert.equal(second.inspectResidency().residentBytes, 0);
  pool.destroy();
  assert.equal(n.stats().backingBytes, 0);
});

for (const [adoptFine, detailOnly] of [
  [true, false],
  [false, false],
  [true, true],
  [false, true],
] as const) {
  test(`newly ready geometry keeps its handoff until Scene adopts ${adoptFine ? 'fine' : 'a changed coarse'} demand${detailOnly ? ' with authored root fallback' : ''}`, async (t) => {
    const n = await _native();
    const input = _input();
    const pool = NativeGeometryPool.create(
      n.backend,
      input.directory.vertexCount,
      input.directory.indexCount,
      8
    );
    const bank = await NativeGeometryBank.create(n.backend, input.key, input.directory, 1048576, pool);
    await bank.install(input.root);
    // Only the external Resource RPC is stubbed;the production Set performs all demand/install/cut transitions.
    const client = {
      active: true,
      requestNativeStream(request: NativeStreamRequest) {
        return {
          promise: Promise.resolve(
            request.action === 'close' ? { kind: 'closed', key: input.key } : input.detail
          ),
          cancel() {},
        };
      },
    } as unknown as ResourceClient;
    const root = {
      url: 'http://fixture.test/root',
      byteLength: 4,
      storedByteLength: 4,
      sha256: input.key,
      crc32: 0,
    };
    const catalog: NativeGeometryRequest = {
      root,
      details: [
        {
          ...root,
          url: 'http://fixture.test/detail',
          pageIndex: 1,
          paddedByteLength: 4,
          storedByteOffset: 0,
          containerByteLength: 4,
          dependencyPageIndices: [0],
        },
      ],
      pageCount: 2,
      cut: 'root',
    };
    const set = await NativeGeometrySet.create(
      n.backend,
      client,
      bank,
      catalog,
      Matrix4.IDENTITY,
      [1, 1, 1, 1],
      true,
      { maximumPixelsPerEdge: 0.001 }
    );
    let pressure = -1;
    t.after(async () => {
      if (pressure !== -1) {
        pool.unpin(pressure);
        pool.release(pressure);
      }
      await set.destroy();
      pool.destroy();
      n.close();
    });
    const camera = new Camera(8, 8);
    camera.setView({
      destination: new Cartesian3(0, -50, 10),
      orientation: {
        direction: Cartesian3.normalize(new Cartesian3(0, 1, -0.2), new Cartesian3()),
        up: Cartesian3.UNIT_Z,
      },
    });
    n.backend.beginFrame();
    const initial = set.prepareFrame(camera, camera.frameView, undefined, detailOnly);
    assert.equal(initial.length === 0, detailOnly);
    n.backend.endFrame();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(bank.pageInstalled(1), true);
    if (!adoptFine) {
      set.lod.configure({ maximumPixelsPerEdge: 64 });
    }
    const detail = input.directory.pages[1]!;
    pressure = pool.reserve(
      { retireNativePage(_page: number) {} },
      0,
      detail.vertexCount,
      detail.triangleCount * 3
    );
    assert.equal(pressure, -1, 'Another resource must not steal a ready page before its first Scene cut.');
    n.backend.beginFrame();
    const admitted = set.prepareFrame(camera, camera.frameView, undefined, detailOnly);
    assert.equal(admitted.length === 0, detailOnly && !adoptFine);
    n.backend.endFrame();
    set.inspect();
    if (adoptFine) {
      assert.equal(bank.evict(1), false);
      set.lod.configure({ maximumPixelsPerEdge: 64 });
      n.backend.beginFrame();
      const fallback = set.prepareFrame(camera, camera.frameView, undefined, detailOnly);
      assert.equal(fallback.length === 0, detailOnly);
      n.backend.endFrame();
      set.inspect();
    }
    assert.equal(bank.evict(1), true, 'A retired fine cut must release its handoff and actual-cut pins.');
  });
}

test('a permanently oversized transcode working set fails without allocating or borrowing another resource quota', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 2 * 1024 * 1024, maximumBackings: 12 },
  });
  t.after(n.close);
  const a = _input('mesh89');
  const b = _input();
  const bytesA = a.directory.vertexCount * 24 + a.directory.indexCount * 4;
  const bytesB = b.directory.vertexCount * 24 + b.directory.indexCount * 4;
  const pool = NativeGeometryPool.create(
    n.backend,
    Math.max(a.directory.vertexCount, b.directory.vertexCount),
    Math.max(a.directory.indexCount, b.directory.indexCount),
    12,
    3
  );
  const first = await NativeGeometryBank.create(n.backend, a.key, a.directory, bytesA - 1, pool);
  const second = await NativeGeometryBank.create(n.backend, b.key, b.directory, bytesB, pool);
  await first.install(a.root);
  await second.install(b.root);
  const creates = n.creates;
  const otherBytes = second.inspectResidency().residentBytes;
  const rootBytes = first.inspectResidency().residentBytes;
  await assert.rejects(first.install(a.detail), /working set exceeds.*resource resident byte quota/);
  assert.equal(n.creates, creates);
  assert.equal(first.inspectResidency().residentBytes, rootBytes);
  assert.equal(first.inspectResidency().pages[0]!.pins, 1);
  assert.equal(first.pageInstalled(1), false);
  assert.equal(second.inspectResidency().residentBytes, otherBytes);
  assert.equal(second.pageInstalled(0), true);
  first.destroy();
  second.destroy();
  pool.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('root and detail in different physical BANKs prepare one nonaliasing GPU reference batch', async (t) => {
  const n = await _native();
  t.after(n.close);
  const input = _input();
  const detail = input.directory.pages[1]!;
  const pool = NativeGeometryPool.create(n.backend, detail.vertexCount, detail.triangleCount * 3, 8, 2);
  const bank = await NativeGeometryBank.create(n.backend, input.key, input.directory, 1048576, pool);
  await bank.install(input.root);
  await bank.install(input.detail);

  const residency = bank.inspectResidency();
  assert.equal(residency.pages[0]!.bank, 0);
  assert.equal(residency.pages[1]!.bank, 1);
  assert.equal(n.state.computes, 5);
  assert.equal(n.state.submits, 2);
  const groups = n.state.groups.filter((group) => group.label === 'native cross-BANK references');
  assert.equal(groups.length, 1);
  const bindings = Array.from(groups[0]!.entries).map((entry) => (entry.resource as GPUBufferBinding).buffer);
  assert.equal(bindings[1], pool.banks[0]!.positions);
  assert.equal(bindings[2], pool.banks[0]!.normals);
  assert.equal(bindings[3], pool.banks[1]!.positions);
  assert.equal(bindings[4], pool.banks[1]!.normals);
  assert.notEqual(bindings[1], bindings[3]);
  const words = new Uint32Array((bindings[0] as unknown as { bytes: ArrayBuffer }).bytes);
  assert.ok(words.length > 0);
  const table = input.detail.data.parameters[37]!;
  const reference = Array.from(
    input.detail.data.parameters.slice(table, table + detail.vertexCount)
  ).findIndex((address) => address < detail.vertexBase);
  assert.ok(reference >= 0);
  const copied = n.state.parameters[1]!;
  assert.equal(copied[table + reference], 0xffffffff);
  const target = words.findIndex((value, index) => index % 2 === 1 && value === reference);
  assert.ok(target >= 1);
  assert.equal(words[target - 1], input.detail.data.parameters[table + reference]);
  for (const [page, source] of [input.root, input.detail].entries()) {
    for (let cluster = 0; cluster < source.data.clusterCount; cluster++) {
      for (const field of [0, 10, 11, 12, 13, 21, 25]) {
        assert.equal(
          n.state.parameters[page]![cluster * 64 + field],
          source.data.parameters[cluster * 64 + field]
        );
      }
    }
  }
  const creates = n.creates;
  assert.equal(await bank.install(input.detail), false);
  assert.equal(n.creates, creates);
  assert.equal(n.stats().backingCount, 6);
  assert.throws(() => bank.createCut('full'), /Multi-BANK/);
  bank.destroy();
  pool.destroy();
  assert.equal(n.stats().backingBytes, 0);
  assert.equal(n.live.size, 0);
});

test('adjacent local index offsets from different BANKs remain separate pinned draw ranges', async (t) => {
  const n = await _native();
  t.after(n.close);
  const input = _input();
  const rootIndices = input.directory.pages[0]!.triangleCount * 3;
  const detail = input.directory.pages[1]!;
  const pool = NativeGeometryPool.create(n.backend, detail.vertexCount, detail.triangleCount * 3, 8, 2);
  const bank = await NativeGeometryBank.create(n.backend, input.key, input.directory, 1048576, pool);
  await bank.install(input.root);
  await bank.install(input.detail);
  const spans = new Uint32Array([0, rootIndices, detail.indexBase + rootIndices, 3]);
  const physical = new Uint32Array(4);
  const banks = new Uint8Array(2);
  const pages = new Uint8Array(2);
  assert.equal(bank.retainRanges(spans, 2, physical, pages, banks), 2);
  assert.deepEqual(physical, new Uint32Array([0, rootIndices, rootIndices, 3]));
  assert.deepEqual(banks, new Uint8Array([0, 1]));
  assert.deepEqual(pages, new Uint8Array([1, 1]));
  assert.equal(bank.evict(1), false);
  bank.releaseRanges(pages);
  bank.acknowledgeInstallation(1);
  assert.equal(bank.evict(1), true);
  assert.equal(bank.pageInstalled(0), true);
  bank.destroy();
  pool.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('foreign reference preparation retains both BANKs until an actual cancellation settles', async (t) => {
  const n = await _native();
  t.after(n.close);
  const input = _input();
  const detail = input.directory.pages[1]!;
  const pool = NativeGeometryPool.create(n.backend, detail.vertexCount, detail.triangleCount * 3, 8, 2);
  const bank = await NativeGeometryBank.create(n.backend, input.key, input.directory, 1048576, pool);
  await bank.install(input.root);
  let entered!: () => void;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const create = n.backend.createBindGroup;
  n.backend.createBindGroup = async function (descriptor) {
    const group = await create.call(this, descriptor);
    if (descriptor.label === 'native cross-BANK references') {
      entered();
      await gate;
    }
    return group;
  };
  const controller = new AbortController();
  const pending = bank.install(input.detail, controller.signal);
  await held;
  assert.ok(bank.inspectResidency().pages[0]!.pins! >= 2);
  assert.equal(pool.release(bank.inspectResidency().pages[1]!.slot), false);
  controller.abort(new Error('cancel foreign reference preparation'));
  release();
  await assert.rejects(pending, (error) => error === controller.signal.reason);
  assert.equal(bank.pageInstalled(1), false);
  assert.equal(bank.pageInstalled(0), true);
  assert.equal(pool.state.usedVertices, input.directory.pages[0]!.vertexCount);
  assert.equal(n.live.size, 6);
  bank.destroy();
  pool.destroy();
  assert.equal(n.stats().backingBytes, 0);
});
test('successful installation retains its handoff pin until Scene adopts readiness,then physical addresses can be reused', async (t) => {
  const n = await _native();
  t.after(n.close);
  const input = _input();
  const pool = NativeGeometryPool.create(
    n.backend,
    input.directory.vertexCount + 17,
    input.directory.indexCount + 21
  );
  const owner = { retireNativePage(_page: number) {} };
  const prefix = pool.reserve(owner, 0, 17, 21);
  const bank = await NativeGeometryBank.create(n.backend, input.key, input.directory, 1048576, pool);
  const original = input.detail.data.parameters.slice();
  await bank.install(input.root);
  await bank.install(input.detail);
  // Inspect real production uploads:relocation must not alter any compressed-normal input or scan count.
  for (const [page, source] of [input.root, input.detail].entries()) {
    for (let c = 0; c < source.data.clusterCount; c++) {
      for (const field of [0, 10, 11, 12, 13, 21, 25]) {
        assert.equal(n.state.parameters[page]![c * 64 + field], source.data.parameters[c * 64 + field]);
      }
    }
  }
  const installed = bank.inspectResidency().pages[1]!;
  assert.equal(installed.vertexBase, input.directory.pages[1]!.vertexBase + 17);
  assert.equal(installed.indexBase, input.directory.pages[1]!.indexBase + 21);
  assert.equal(bank.evict(1), false);
  const count = n.creates;
  assert.equal(
    pool.reserve(
      owner,
      1,
      input.directory.pages[1]!.vertexCount,
      input.directory.pages[1]!.triangleCount * 3
    ),
    -1
  );
  assert.equal(n.creates, count);
  bank.acknowledgeInstallation(1);
  const pressure = pool.reserve(
    owner,
    1,
    input.directory.pages[1]!.vertexCount,
    input.directory.pages[1]!.triangleCount * 3
  );
  assert.notEqual(pressure, -1);
  assert.equal(bank.pageInstalled(1), false);
  pool.unpin(pressure);
  pool.release(pressure);
  await bank.install(input.detail);
  bank.acknowledgeInstallation(1);
  assert.ok(bank.inspectResidency().pages[1]!.generation! > installed.generation!);
  assert.deepEqual(input.detail.data.parameters, original);
  bank.destroy();
  pool.unpin(prefix);
  pool.release(prefix);
  pool.destroy();
  assert.equal(n.live.size, 0);
});
test('capacity deferral allocates no temporary GPU resources and never releases the pinned root', async (t) => {
  const n = await _native();
  t.after(n.close);
  const input = _input();
  const pool = NativeGeometryPool.create(n.backend, input.directory.vertexCount, input.directory.indexCount);
  const bank = await NativeGeometryBank.create(n.backend, input.key, input.directory, 1048576, pool);
  const owner = { retireNativePage(_page: number) {} };
  await bank.install(input.root);
  const p = input.directory.pages[1]!;
  const pressure = pool.reserve(owner, 1, p.vertexCount, p.triangleCount * 3);
  const creates = n.creates;
  const submits = n.state.submits;
  assert.equal(await bank.install(input.detail), undefined);
  assert.equal(n.creates, creates);
  assert.equal(n.state.submits, submits);
  assert.equal(bank.evict(0), false);
  assert.equal(bank.inspectResidency().pages[0]!.pins, 1);
  pool.unpin(pressure);
  pool.release(pressure);
  await bank.install(input.detail);
  bank.acknowledgeInstallation(1);
  bank.destroy();
  pool.destroy();
  assert.equal(n.live.size, 0);
});
test('destroy during actual binding await holds dependencies until rejected installation cleanup completes', async (t) => {
  const n = await _native();
  t.after(n.close);
  const input = _input();
  const pool = NativeGeometryPool.create(n.backend, input.directory.vertexCount, input.directory.indexCount);
  const bank = await NativeGeometryBank.create(n.backend, input.key, input.directory, 1048576, pool);
  await bank.install(input.root);
  let release!: () => void;
  let entered!: () => void;
  n.state.hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held = new Promise<void>((resolve) => {
    entered = resolve;
  });
  n.state.entered = entered;
  const installing = bank.install(input.detail);
  await held;
  bank.destroy();
  assert.equal(bank.pageInstalled(0), true);
  assert.ok(pool.state.usedVertices > 0);
  release();
  await assert.rejects(installing, /retired during/);
  assert.equal(pool.state.usedVertices, 0);
  pool.destroy();
  assert.equal(n.live.size, 0);
});
test('rejected native installation returns its reserved slot while root remains usable', async (t) => {
  const n = await _native();
  t.after(n.close);
  const input = _input();
  const pool = NativeGeometryPool.create(n.backend, input.directory.vertexCount, input.directory.indexCount);
  const bank = await NativeGeometryBank.create(n.backend, input.key, input.directory, 1048576, pool);
  await bank.install(input.root);
  n.state.failSubmit = true;
  await assert.rejects(bank.install(input.detail), /native submit rejected/);
  assert.equal(bank.pageInstalled(1), false);
  assert.equal(pool.state.usedVertices, input.directory.pages[0]!.vertexCount);
  assert.equal(n.live.size, 3);
  bank.destroy();
  pool.destroy();
  assert.equal(n.live.size, 0);
});

test('fixed-address BANK keeps its original installation contract without shared-pool ownership', async (t) => {
  const n = await _native();
  t.after(n.close);
  const input = _input();
  const bank = await NativeGeometryBank.create(n.backend, input.key, input.directory, 1048576);
  assert.equal(await bank.install(input.root), true);
  assert.equal(await bank.install(input.detail), true);
  const creates = n.creates;
  assert.equal(await bank.install(input.detail), false);
  assert.equal(n.creates, creates);
  assert.equal(bank.evict(1), false);
  bank.destroy();
  assert.equal(n.live.size, 0);
});

test('demand revisions preserve cancellation, late replies, explicit retry and capacity-event installation', async (t) => {
  const n = await _native();
  const input = _input();
  const pool = NativeGeometryPool.create(n.backend, input.directory.vertexCount, input.directory.indexCount);
  const bank = await NativeGeometryBank.create(n.backend, input.key, input.directory, 1048576, pool);
  let set: NativeGeometrySet | undefined;
  let pressure = -1;
  t.after(async () => {
    if (pressure !== -1) {
      pool.unpin(pressure);
      pool.release(pressure);
    }
    await set?.destroy();
    bank.destroy();
    pool.destroy();
    n.close();
  });
  await bank.install(input.root);
  const pending: {
    resolve(value: NativeStreamResult): void;
    reject(reason: unknown): void;
    cancelled: boolean;
  }[] = [];
  const client = {
    active: true,
    requestNativeStream(request: NativeStreamRequest) {
      if (request.action === 'close') {
        return { promise: Promise.resolve({ kind: 'closed', key: request.key }), cancel() {} };
      }
      let resolve!: (value: NativeStreamResult) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<NativeStreamResult>((accept, fail) => {
        resolve = accept;
        reject = fail;
      });
      const row = { resolve, reject, cancelled: false };
      pending.push(row);
      return {
        promise,
        cancel() {
          row.cancelled = true;
        },
      };
    },
  } as unknown as ResourceClient;
  const root = {
    url: 'http://fixture.test/root',
    byteLength: 4,
    storedByteLength: 4,
    sha256: input.key,
    crc32: 0,
  };
  const catalog: NativeGeometryRequest = {
    root,
    details: [
      {
        ...root,
        url: 'http://fixture.test/detail',
        pageIndex: 1,
        paddedByteLength: 4,
        storedByteOffset: 0,
        containerByteLength: 4,
        dependencyPageIndices: [0],
      },
    ],
    pageCount: 2,
    cut: 'root',
  };
  set = await NativeGeometrySet.create(
    n.backend,
    client,
    bank,
    catalog,
    Matrix4.IDENTITY,
    [1, 1, 1, 1],
    true,
    { maximumPixelsPerEdge: 0.001 }
  );
  const camera = new Camera(8, 8, {
    view: {
      destination: new Cartesian3(0, -50, 10),
      orientation: { direction: new Cartesian3(0, 1, -0.2), up: Cartesian3.UNIT_Z },
    },
  });
  n.backend.beginFrame();
  set.prepareFrame(camera);
  n.backend.endFrame();
  assert.equal(pending.length, 1);
  for (let step = 1; step <= 4; step++) {
    camera.setView({
      destination: new Cartesian3(step * 0.000001, -50, 10),
      orientation: { direction: new Cartesian3(0, 1, -0.2), up: Cartesian3.UNIT_Z },
    });
    n.backend.beginFrame();
    set.prepareFrame(camera);
    n.backend.endFrame();
  }
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.cancelled, false);
  camera.setView({
    destination: new Cartesian3(0, -50, 10),
    orientation: { direction: new Cartesian3(0, -1, 0), up: Cartesian3.UNIT_Z },
  });
  n.backend.beginFrame();
  set.prepareFrame(camera);
  n.backend.endFrame();
  assert.equal(pending[0]!.cancelled, true);
  pending[0]!.resolve(input.detail);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(bank.pageInstalled(1), false, 'A cancelled late page must not be installed.');
  set.preloadPages([1]);
  assert.equal(pending.length, 2, 'Explicit offscreen preload must enter the normal request path.');
  pending[1]!.reject(new Error('expected request failure'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  n.backend.beginFrame();
  set.prepareFrame(camera);
  n.backend.endFrame();
  assert.equal(pending.length, 2, 'Ordinary frames must not retry a failed source.');
  set.retryFailedPages();
  assert.equal(pending.length, 3);
  const detail = input.directory.pages[1]!;
  pressure = pool.reserve(
    { retireNativePage(_page: number) {} },
    0,
    detail.vertexCount,
    detail.triangleCount * 3
  );
  assert.notEqual(pressure, -1);
  pending[2]!.resolve(input.detail);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(set.inspect().waitingForCapacity, 1);
  assert.equal(bank.pageInstalled(1), false);
  pool.unpin(pressure);
  pool.release(pressure);
  pressure = -1;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(
    bank.pageInstalled(1),
    true,
    'Capacity events install pending preloads without camera motion.'
  );
  assert.equal(pending.length, 3);
  n.backend.beginFrame();
  set.prepareFrame(camera);
  n.backend.endFrame();
  set.preloadPages([]);
  assert.equal(set.inspect().waitingForCapacity, 0);
  assert.equal(bank.evict(1), true, 'Offscreen unused preloads release their installation handoff.');
});

test('MZTT roots and detail borrow the same GPU index and geometry until the last registration retires', async (t) => {
  const native = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 128 * 1024 * 1024, maximumBackings: 32 },
  });
  t.after(native.close);
  const manager = new NaniteStreamingManager(native.backend);
  const { directory } = _input();
  const root = manager.registerRoots([directory]);
  const detail = manager.registerDetail();
  assert.equal(root.geometry, detail.geometry);
  assert.equal(root.index, detail.index);
  const geometry = root.geometry;
  assert.equal(geometry.banks.length, 1);
  const page = { retireNativePage() {} };
  const a = geometry.reserve(page, 0, geometry.state.vertexCapacity, 4);
  const b = geometry.reserve(page, 1, 1, 4);
  assert.equal(geometry.state.bank[b], 1);
  assert.equal(geometry.banks.length, 2);
  const range = detail.index.tryAllocate(256);
  assert.ok(!('reason' in range));
  geometry.unpin(a);
  geometry.release(a);
  root.release();
  assert.equal(manager.diagnostics.rootRegistrations, 0);
  assert.equal(manager.diagnostics.registrations, 1);
  assert.equal(detail.index.prepareBinding(range).dataByteLength, 256);
  assert.equal(geometry.state.usedVertices, 1);
  geometry.unpin(b);
  geometry.release(b);
  detail.index.free(range);
  detail.release();
  assert.equal(native.stats().backingBytes, 0);
  assert.equal(manager.diagnostics.registrations, 0);
});

test('scene initial capacity preallocates only on first use and both registrations borrow the same banks', async (t) => {
  const native = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 80 * 1024 * 1024, maximumBackings: 16 },
  });
  t.after(native.close);
  const manager = new NaniteStreamingManager(native.backend, 48 * 1024 * 1024);
  assert.equal(native.creates, 0);
  const a = manager.registerDetail();
  const b = manager.registerDetail();
  assert.equal(a.geometry.banks.length, 2);
  assert.equal(native.creates, 6);
  a.release();
  b.release();
  assert.equal(native.stats().backingBytes, 0);
});

test('installDetailBatch stages decoded pages across distinct banks without invoking GPU decode', async (t) => {
  const n = await _native();
  t.after(n.close);
  const a = _input('mesh89');
  const b = _input('mesh90');
  const pool = NativeGeometryPool.create(
    n.backend,
    a.directory.vertexCount + b.directory.vertexCount,
    a.directory.indexCount + b.directory.indexCount,
    16,
    1
  );
  const bankA = await NativeGeometryBank.create(n.backend, a.key, a.directory, 1048576, pool);
  const bankB = await NativeGeometryBank.create(n.backend, b.key, b.directory, 1048576, pool);
  await NativeGeometryBank.installRootBatch(n.backend, [
    { bank: bankA, root: a.root },
    { bank: bankB, root: b.root },
  ]);
  const batches = [];
  for await (const batch of nativeRootBatches(
    [
      { bank: bankA, root: a.detail, job: { signal: new AbortController().signal } },
      { bank: bankB, root: b.detail, job: { signal: new AbortController().signal } },
      { bank: bankA, root: a.detail, job: { signal: new AbortController().signal } },
    ],
    n.backend.device.limits.minStorageBufferOffsetAlignment
  )) {
    batches.push(batch);
  }
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [2, 1]
  );
  const submitsBefore = n.state.submits;
  const decoder = {
    decodeBlocks() {
      throw new Error('GPU decoder must not run for already-decoded detail pages.');
    },
  } as unknown as MeshoptGpuDecoder;
  const outcomes = await NativeGeometryBank.installDetailBatch(n.backend, decoder, batches[0]!);
  assert.deepEqual(outcomes, [
    { status: 'fulfilled', value: true },
    { status: 'fulfilled', value: true },
  ]);
  assert.equal(n.state.submits, submitsBefore + 1);
  assert.equal(bankA.pageInstalled(1), true);
  assert.equal(bankB.pageInstalled(1), true);
  bankA.destroy();
  bankB.destroy();
  pool.destroy();
  assert.equal(n.live.size, 0);
});
