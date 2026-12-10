import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Cartesian3, Matrix4 } from '@cesium/core';
import { NativeModelCollection } from '../../src/render/features/virtualGeometry/NativeModelCollection.js';
import { NativeGeometryBank } from '../../src/render/features/virtualGeometry/NativeGeometryBank.js';
import { Camera } from '../../src/render/scene/Camera.js';
import { createNativeGeometryBackingFixture } from './nativeGeometryBackingFixture.js';
import { readNativeLodDirectory } from '../../src/shared/nanite/NativeLodDirectory.js';
import { readNativePageInstallation } from '../../src/resource/loaders/nanite/readNativeGeometryPages.js';
import type { NativeStreamRequest } from '../../src/shared/nanite/NativeStream.js';
import type { ResourceClient } from '../../src/render/resources/ResourceClient.js';

/** External RPC seam only;all directory/metadata preparation,Scene primitives,storage and retirement use real code. */
async function _input() {
  const catalog = JSON.parse(
    await readFile('D:/aitmp/mapzeta-nanite/artifacts/migration/naniteWebFull03Data/catalog.json', 'utf8')
  );
  const row = catalog.resources.find((row: { id: string }) => row.id === 'mesh90');
  const directory = readNativeLodDirectory(JSON.parse(await readFile(row.directoryFile, 'utf8')));
  const raw = 'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-full03/raw/';
  const r = readNativePageInstallation(
    { pageIndex: 0, bytes: new Uint8Array(await readFile(raw + 'mesh90.root.bin')).buffer, dependencies: [] },
    new Map(),
    0,
    0
  );
  const d = readNativePageInstallation(
    {
      pageIndex: 1,
      bytes: new Uint8Array(await readFile(raw + 'mesh90.stream.bin')).buffer,
      dependencies: [0],
    },
    new Map([[0, r.metadata]]),
    directory.pages[1]!.vertexBase,
    directory.pages[1]!.indexBase
  );
  const closed: string[] = [];
  const client = {
    active: true,
    requestNativeStream(request: NativeStreamRequest) {
      if (request.action !== 'open' && request.action !== 'page' && request.action !== 'close') {
        throw new Error('The legacy input must not request a prepared root batch.');
      }
      if (request.action === 'close') {
        closed.push(request.key);
      }
      const page = request.action === 'page' && request.pageIndex === 1 ? d.data : r.data;
      const { pageIndex, vertexBase, indexBase, ...data } = page;
      return {
        promise: Promise.resolve(
          request.action === 'open'
            ? { kind: 'opened', key: row.open.directory.sha256, directory }
            : request.action === 'close'
              ? { kind: 'closed', key: request.key }
              : { kind: 'page', key: request.key, pageIndex, vertexBase, indexBase, data }
        ),
        cancel() {},
      };
    },
    loadMeshoptGeometry() {
      return {
        promise: Promise.resolve({
          positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1]),
          indices: new Uint32Array([0, 1, 2]),
          minimum: [0, 0, 0],
          maximum: [1, 0, 1],
        }),
        cancel() {},
      };
    },
  } as unknown as ResourceClient;
  return { row, catalog, client, closed };
}

test('native and ordinary glass share logical storage/surface order,keep prepared blend/depth variants and retire to zero', async (t) => {
  const native = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 1048576, maximumBackings: 8 },
  });
  t.after(native.close);
  const input = await _input();
  const pipelines: GPURenderPipelineDescriptor[] = [];
  const create = native.backend.device.createRenderPipelineAsync;
  native.backend.device.createRenderPipelineAsync = async function (descriptor) {
    pipelines.push(descriptor);
    return create.call(this, descriptor);
  };
  const source = {
    id: 'mesh90',
    open: input.row.open,
    matrix: Matrix4.IDENTITY,
    color: [1, 1, 1, 1],
    doubleSided: true,
    preloadPages: [0, 1],
  };
  const glass = {
    id: 'near',
    request: input.catalog.glass[0].request,
    matrix: Matrix4.IDENTITY,
    color: [1, 0, 0, 0.35],
    doubleSided: true,
  };
  const collection = await NativeModelCollection.create(
    native.backend,
    input.client,
    [source],
    [glass, { ...glass, id: 'far', matrix: Matrix4.fromTranslation(new Cartesian3(0, 10, 0)) }],
    { budgetBytes: 1048576 }
  );
  t.after(() => collection.destroy());
  await new Promise<void>((resolve) => setImmediate(resolve));
  const camera = new Camera(8, 8, {
    view: {
      destination: new Cartesian3(0, -50, 10),
      orientation: { direction: new Cartesian3(0, 1, -0.2), up: Cartesian3.UNIT_Z },
    },
  });
  let cullingCalls = 0;
  const compute = camera.frustum.computeCullingVolume.bind(camera.frustum);
  camera.frustum.computeCullingVolume = (position, direction, up) => {
    cullingCalls++;
    return compute(position, direction, up);
  };
  native.backend.beginFrame();
  collection.prepareFrame(camera);
  native.backend.endFrame();
  assert.equal(cullingCalls, 1, 'Native LOD and ordinary glass must borrow one shared view volume.');
  assert.deepEqual(collection.inspect().glassOrder, ['far', 'near']);
  assert.equal(collection.ready, true);
  const blend = pipelines.filter((row) => row.fragment?.targets[0]?.blend !== undefined);
  assert.equal(blend.length, 3);
  assert.ok(
    blend.every(
      (row) =>
        row.depthStencil?.depthWriteEnabled === false && row.depthStencil.depthCompare === 'greater-equal'
    )
  );
  const target = blend[0]!.fragment!.targets[0]!;
  assert.equal(target.blend!.color.srcFactor, 'src-alpha');
  assert.equal(target.blend!.color.dstFactor, 'one-minus-src-alpha');
  assert.ok(
    pipelines
      .filter((row) => row.fragment?.targets[0]?.blend === undefined)
      .every((row) => row.depthStencil?.depthWriteEnabled === true)
  );
  camera.setView({
    destination: new Cartesian3(0, 50, 10),
    orientation: { direction: new Cartesian3(0, -1, -0.2), up: Cartesian3.UNIT_Z },
  });
  native.backend.beginFrame();
  collection.prepareFrame(camera);
  native.backend.endFrame();
  assert.equal(cullingCalls, 2, 'Moving updates the common planes once instead of retaining old planes.');
  assert.deepEqual(collection.inspect().glassOrder, ['near', 'far']);
  await collection.destroy();
  assert.equal(native.backend.bufferCount, 0);
  assert.equal(native.stats().backingBytes, 0);
  assert.equal(input.closed.length, 1);
});

test('a rejected preload after actual primitive preparation releases the adopted Set and shared parents', async (t) => {
  const native = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 1048576, maximumBackings: 8 },
  });
  t.after(native.close);
  const input = await _input();
  await assert.rejects(
    NativeModelCollection.create(
      native.backend,
      input.client,
      [
        {
          id: 'mesh90',
          open: input.row.open,
          matrix: Matrix4.IDENTITY,
          color: [1, 1, 1, 1],
          doubleSided: true,
          preloadPages: [64],
        },
      ],
      [],
      { budgetBytes: 1048576 }
    ),
    /preload/
  );
  assert.equal(native.backend.bufferCount, 0);
  assert.equal(native.stats().backingBytes, 0);
  assert.equal(input.closed.length, 1);
});

test('camera motion with unchanged resident demand does not rescan BANK pages for requests', async (t) => {
  const native = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 1048576, maximumBackings: 8 },
  });
  let collection: NativeModelCollection | undefined;
  t.after(async () => {
    try {
      await collection?.destroy();
    } finally {
      native.close();
    }
  });
  const input = await _input();
  collection = await NativeModelCollection.create(
    native.backend,
    input.client,
    [
      {
        id: 'mesh90',
        open: input.row.open,
        matrix: Matrix4.IDENTITY,
        color: [1, 1, 1, 1],
        doubleSided: true,
        preloadPages: [0, 1],
      },
    ],
    [],
    { budgetBytes: 1048576 }
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(collection.ready, false);
  const camera = new Camera(8, 8, {
    view: {
      destination: new Cartesian3(0, -50, 10),
      orientation: { direction: new Cartesian3(0, 1, -0.2), up: Cartesian3.UNIT_Z },
    },
  });
  native.backend.beginFrame();
  collection.prepareFrame(camera);
  native.backend.endFrame();
  const before = collection.inspect().sets[0]!.state;
  assert.equal(collection.ready, true);
  const readPage = NativeGeometryBank.prototype.pageInstalled;
  let pageChecks = 0;
  NativeGeometryBank.prototype.pageInstalled = function (page) {
    pageChecks++;
    return readPage.call(this, page);
  };
  t.after(() => {
    NativeGeometryBank.prototype.pageInstalled = readPage;
  });
  for (let step = 1; step <= 8; step++) {
    camera.setView({
      destination: new Cartesian3(step * 0.000001, -50, 10),
      orientation: { direction: new Cartesian3(0, 1, -0.2), up: Cartesian3.UNIT_Z },
    });
    native.backend.beginFrame();
    collection.prepareFrame(camera);
    native.backend.endFrame();
  }
  assert.equal(pageChecks, 0, 'Unchanged preloaded demand must not re-enter the request admission scan.');
  const after = collection.inspect().sets[0]!.state;
  assert.equal(after.selectionPasses, before.selectionPasses + 8);
  assert.equal(after.selectionRevision, before.selectionRevision);
  assert.equal(after.requests, 0);
});
