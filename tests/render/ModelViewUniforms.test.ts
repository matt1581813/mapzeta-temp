import test from 'node:test';
import assert from 'node:assert/strict';
import { Cartesian3, Matrix4 } from '@cesium/core';
import { Camera } from '../../src/render/scene/Camera.js';
import { ModelViewUniforms } from '../../src/render/features/model/ModelViewUniforms.js';
import { writeModelProjection } from '../../src/render/features/model/writeModelProjection.js';
import { TemporalJitter } from '../../src/render/features/temporalReconstruction/TemporalJitter.js';
import { createNativeGeometryBackingFixture } from './nativeGeometryBackingFixture.js';

test('packed projection preserves every double with Cesium multiplication order', () => {
  const view = new Camera(1280, 720).frameView.relativeViewProjection;
  const model = Matrix4.fromRowMajorArray([1.1, 0.2, -0.3, 4, 0.4, -5, 0.6, 7, 0.7, 0.8, 0.9, 8, 0, 0, 0, 1]);
  const expected = Matrix4.toArray(Matrix4.multiply(view, model, new Matrix4()));
  const projection = new Float64Array(16);
  writeModelProjection(Float64Array.from(view), Float64Array.from(model), projection);
  assert.deepEqual(projection, Float64Array.from(expected));
});

test('shared View tracks actual camera identity and jitter, and retries an aborted upload without changing source data', async (t) => {
  const native = await createNativeGeometryBackingFixture();
  t.after(native.close);
  const view = await ModelViewUniforms.create(native.backend);
  const a = new Camera(8, 8);
  const b = new Camera(8, 8);
  const jitter = new TemporalJitter({ width: 8, height: 8 });
  const uploads: Uint8Array[] = [];
  native.backend.device.queue.writeBuffer = (_buffer, _offset, data, dataOffset, size) => {
    uploads.push(new Uint8Array(data as ArrayBuffer).slice(dataOffset, (dataOffset ?? 0) + size!));
  };
  for (const [frame, current] of [a.frameView, b.frameView, jitter.prepare(a.frameView)].entries()) {
    native.backend.beginFrame();
    view.prepareFrame(current);
    for (let model = 0; model < 197; model++) {
      view.writeUniforms();
    }
    assert.equal(native.backend.flushUniformPages().calls, frame === 1 ? 0 : 1);
    if (frame === 2) {
      native.backend.abortFrame();
    } else {
      native.backend.endFrame();
    }
  }
  native.backend.beginFrame();
  view.writeUniforms();
  assert.equal(native.backend.flushUniformPages().calls, 1);
  native.backend.endFrame();
  assert.deepEqual(uploads.at(-1), uploads.at(-2));
  jitter.commit();
  native.backend.beginFrame();
  const raster = jitter.prepare(a.frameView);
  view.prepareFrame(raster);
  view.writeUniforms();
  assert.equal(native.backend.flushUniformPages().calls, 1);
  const floats = new Float32Array(uploads.at(-1)!.buffer);
  for (let i = 0; i < 16; i++) {
    assert.equal(floats[i], Math.fround(raster.relativeViewProjection[i]!));
  }
  view.destroy();
  assert.throws(() => view.writeUniforms(), /released/);
  native.backend.abortFrame();
  assert.equal(native.backend.bufferCount, 0);
});

test('native projection loans share exact linears, preserve distinct scales and camera/jitter revisions, and initialize late peers', async (t) => {
  const native = await createNativeGeometryBackingFixture();
  t.after(native.close);
  const view = await ModelViewUniforms.create(native.backend);
  const first = Matrix4.fromTranslation(new Cartesian3(6378137.125, 100.25, -20));
  const translated = Matrix4.fromTranslation(new Cartesian3(-6378137.5, 0, 1000));
  const projection = view.acquireProjection(first);
  const peer = view.acquireProjection(translated);
  assert.equal(peer, projection);
  const scale = Matrix4.fromScale(new Cartesian3(2, 3, 4));
  const scaled = view.acquireProjection(scale);
  const mirror = Matrix4.fromScale(new Cartesian3(-1, 1, 1));
  const mirrored = view.acquireProjection(mirror);
  const almost = Matrix4.fromScale(new Cartesian3(1 + Number.EPSILON, 1, 1));
  const distinct = view.acquireProjection(almost);
  assert.notEqual(distinct, projection, 'near values must not be merged with an epsilon');
  assert.equal(view.modelPages.slotCount, 4);
  Matrix4.fromUniformScale(17, first);
  const a = new Camera(8, 8);
  const b = new Camera(8, 8);
  b.lookForInput(Cartesian3.UNIT_Z, 0.3);
  const jitter = new TemporalJitter({ width: 8, height: 8 });
  const multiply = Matrix4.multiply;
  const entries = [projection, scaled, mirrored, distinct];
  const writes = entries.map(() => 0);
  for (const [index, entry] of entries.entries()) {
    const destination = entry.values.mvp;
    Object.defineProperty(entry.values, 'mvp', {
      get() {
        writes[index] = writes[index]! + 1;
        return destination;
      },
    });
  }
  const expected = new Matrix4();
  for (const current of [a.frameView, b.frameView, jitter.prepare(a.frameView)]) {
    writes.fill(0);
    view.prepareFrame(current);
    assert.deepEqual(writes, [1, 1, 1, 1], 'one projection destination per distinct linear');
    const revision = projection.revision.value;
    view.prepareFrame(current);
    assert.equal(projection.revision.value, revision);
    assert.deepEqual(writes, [1, 1, 1, 1], 'the same view reuses every projection');
    for (const [entry, linear] of [
      [projection, Matrix4.IDENTITY],
      [scaled, scale],
      [mirrored, mirror],
      [distinct, almost],
    ] as const) {
      multiply(current.relativeViewProjection, linear, expected);
      for (let element = 0; element < 16; element++) {
        assert.equal(entry.values.mvp[element], expected[element]);
      }
    }
  }
  const lateMatrix = Matrix4.fromScale(new Cartesian3(5, 6, 7));
  const late = view.acquireProjection(lateMatrix);
  const raster = jitter.prepare(a.frameView);
  multiply(raster.relativeViewProjection, lateMatrix, expected);
  assert.deepEqual(Array.from(late.values.mvp), Matrix4.toArray(expected));
  view.releaseProjection(projection);
  assert.equal(view.modelPages.slotCount, 5);
  view.releaseProjection(peer);
  assert.equal(view.modelPages.slotCount, 4);
  for (const entry of [scaled, mirrored, distinct, late]) {
    view.releaseProjection(entry);
  }
  assert.equal(view.modelPages.slotCount, 0);
  assert.equal(view.modelPages.pageCount, 0);
  view.destroy();
  assert.equal(native.backend.bufferCount, 0);
});
