import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Matrix4 } from '@cesium/core';
import { readNativeLodDirectory } from '../../src/shared/nanite/NativeLodDirectory.js';
import { createNativeGeometryBackingFixture } from './nativeGeometryBackingFixture.js';
import {
  createNativeGpuLodAcceptanceBatch,
  readNativeGpuLodAdmissionFacts,
} from '../browser/nativeGpuLodBatch/createNativeGpuLodAcceptanceBatch.js';
import { nativeGpuLodBatchFixture } from '../browser/nativeGpuLodBatch/fixture.js';

const catalog = JSON.parse(
  readFileSync('D:/aitmp/mapzeta-nanite/artifacts/migration/naniteWebFull03Data/catalog.json', 'utf8')
);
const entries = nativeGpuLodBatchFixture.resources.map((id) => ({
  directory: readNativeLodDirectory(
    JSON.parse(
      readFileSync(catalog.resources.find((row: { id: string }) => row.id === id).directoryFile, 'utf8')
    )
  ),
  modelMatrix: Matrix4.IDENTITY,
}));

test('native multi-storage acceptance seam restores original capabilities and creation before frames', async () => {
  const native = await createNativeGeometryBackingFixture({
    managerOptions: nativeGpuLodBatchFixture.bufferManager,
  });
  const device = native.backend.device;
  device.queue.writeBuffer = () => {};
  const limits = device.limits;
  const create = device.createBuffer;
  try {
    const batch = await createNativeGpuLodAcceptanceBatch(native.backend, entries);
    assert.equal(device.limits, limits);
    assert.equal(device.createBuffer, create);
    const facts = readNativeGpuLodAdmissionFacts()!;
    assert.ok(facts.banks > 1);
    assert.equal(facts.buffers.length, 1 + facts.banks * 4);
    assert.ok(facts.buffers.every((buffer) => buffer.size <= 8192));
    assert.equal(facts.limitsRestored, true);
    assert.equal(facts.createBufferRestored, true);
    batch.destroy();
    assert.equal(native.stats().backingBytes, 0);
    assert.equal(native.backend.bufferCount, 0);
  } finally {
    native.close();
  }
});

test('failed native multi-storage admission restores the fixture and releases partial backing', async () => {
  const native = await createNativeGeometryBackingFixture({
    failAt: 4,
    managerOptions: nativeGpuLodBatchFixture.bufferManager,
  });
  const device = native.backend.device;
  device.queue.writeBuffer = () => {};
  const limits = device.limits;
  const create = device.createBuffer;
  try {
    await assert.rejects(
      createNativeGpuLodAcceptanceBatch(native.backend, entries),
      /native allocation failure/
    );
    assert.equal(device.limits, limits);
    assert.equal(device.createBuffer, create);
    assert.equal(native.stats().backingBytes, 0);
    assert.equal(native.backend.bufferCount, 0);
  } finally {
    native.close();
  }
});
