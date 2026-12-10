import test from 'node:test';
import assert from 'node:assert/strict';
import { MeshoptGpuDecoder } from '../../src/render/gpu/codecs/MeshoptGpuDecoder.js';
import { createNativeGeometryBackingFixture } from './nativeGeometryBackingFixture.js';

const input = {
  source: new Uint8Array([0xa1, 0, 0, 0, 0]),
  mode: 'vertex' as const,
  stride: 4 as const,
  byteLength: 4,
  sha256: '0'.repeat(64),
  crc32: 0,
};

test('GPU codec unwinds partial allocation and native status-map rejection through the real Manager', async () => {
  for (const partial of [true, false]) {
    const native = await createNativeGeometryBackingFixture({
      managerOptions: { budgetBytes: 1048576, maximumBackings: 16 },
    });
    let decoder: MeshoptGpuDecoder | undefined;
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'GPUMapMode');
    Object.defineProperty(globalThis, 'GPUMapMode', { configurable: true, value: { READ: 1 } });
    native.backend.device.queue.writeBuffer = () => {};
    const create = native.backend.device.createBuffer;
    native.backend.device.createBuffer = function (descriptor) {
      const buffer = create.call(this, descriptor);
      buffer.mapAsync = () => Promise.reject(new Error('native codec map rejected'));
      return buffer;
    };
    try {
      decoder = await MeshoptGpuDecoder.create(native.backend);
      if (partial) {
        native.state.failAt = native.state.creates + 3;
      }
      await assert.rejects(
        decoder.decode(input),
        partial ? /native allocation failure/ : /native codec map rejected/
      );
      assert.equal(native.stats().backingBytes, 0);
      assert.equal(native.backend.bufferCount, 0);
      await decoder.destroy();
      assert.throws(() => decoder!.decode(input), /closed/);
    } finally {
      await decoder?.destroy();
      native.close();
      if (previous === undefined) {
        Reflect.deleteProperty(globalThis, 'GPUMapMode');
      } else {
        Object.defineProperty(globalThis, 'GPUMapMode', previous);
      }
    }
  }
});

test('GPU codec close drains its sole active job and cannot publish a late lease', async () => {
  const native = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 1048576, maximumBackings: 16 },
  });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'GPUMapMode');
  Object.defineProperty(globalThis, 'GPUMapMode', { configurable: true, value: { READ: 1 } });
  native.backend.device.queue.writeBuffer = () => {};
  const create = native.backend.device.createBuffer;
  let rejectMap!: (reason: unknown) => void;
  let entered!: () => void;
  const mapping = new Promise<void>((resolve) => {
    entered = resolve;
  });
  native.backend.device.createBuffer = function (descriptor) {
    const buffer = create.call(this, descriptor);
    buffer.mapAsync = () => {
      entered();
      return new Promise<undefined>((resolve, reject) => {
        rejectMap = reject;
      });
    };
    return buffer;
  };
  const decoder = await MeshoptGpuDecoder.create(native.backend);
  try {
    const pending = decoder.decode(input);
    const rejected = assert.rejects(pending, /device map failed/);
    await mapping;
    const closing = decoder.destroy();
    rejectMap(new Error('device map failed'));
    await rejected;
    await closing;
    assert.equal(native.stats().backingBytes, 0);
    assert.equal(native.backend.bufferCount, 0);
  } finally {
    await decoder.destroy();
    native.close();
    if (previous === undefined) {
      Reflect.deleteProperty(globalThis, 'GPUMapMode');
    } else {
      Object.defineProperty(globalThis, 'GPUMapMode', previous);
    }
  }
});
