import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  Cartesian3,
  Matrix4,
  FixedFrameTransforms,
  EncodedCartesian3,
  OrthographicFrustum,
} from '@cesium/core';
import { NativeLodState } from '../../src/render/features/virtualGeometry/NativeLodState.js';
import { NativeGpuLodSelector } from '../../src/render/features/virtualGeometry/NativeGpuLodSelector.js';
import {
  prepareNativeGpuLod,
  writeNativeGpuLodReadiness,
} from '../../src/render/features/virtualGeometry/prepareNativeGpuLod.js';
import { readNativeLodDirectory } from '../../src/shared/nanite/NativeLodDirectory.js';
import { Camera } from '../../src/render/scene/Camera.js';
import { createNativeGeometryBackingFixture } from './nativeGeometryBackingFixture.js';
import { applyNativeGpuLodPose } from '../browser/nativeGpuLod/applyNativeGpuLodPose.js';

const directory = readNativeLodDirectory(
  JSON.parse(
    readFileSync(
      'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-13-native-runtime-lod/sidecars/mesh90.lod.json',
      'utf8'
    )
  )
);
const placement = FixedFrameTransforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(116.459, 39.912, 150));

test('native browser pose retains requested orthographic widths after actual Camera.setView', () => {
  const camera = new Camera(2560, 1440);
  const up = Matrix4.multiplyByPointAsVector(placement, Cartesian3.UNIT_Z, new Cartesian3());
  for (const width of [10000, 100, 10000]) {
    applyNativeGpuLodPose(camera, placement, up, { distance: 50, ready: true, width });
    assert.ok(camera.frustum instanceof OrthographicFrustum);
    assert.equal(camera.frustum.width, width);
    assert.equal(camera.frameView.depthConvention, 'reverse-z-finite-orthographic');
    assert.equal(camera.frameView.projection[5], camera.frustum.projectionMatrix[5]);
  }
  applyNativeGpuLodPose(camera, placement, up, { distance: 50, ready: true });
  assert.equal(camera.frameView.depthConvention, 'reverse-z-infinite-perspective');
});

test('GPU LOD metadata retains Cesium halves, exact native cluster arguments and dependency-ordered hierarchy layers', () => {
  const state = new NativeLodState(directory, placement);
  const source = state.borrowPreparedData();
  const data = prepareNativeGpuLod(directory, source);
  const floats = new Float32Array(data.words.buffer);
  const levels = new Int16Array(data.nodes).fill(-1);
  for (let level = 0; level < data.levels; level++) {
    for (let i = data.words[data.words[7]! + level]!; i < data.words[data.words[7]! + level + 1]!; i++) {
      levels[data.words[data.words[8]! + i]!] = level;
    }
  }
  for (let loc = 0; loc < data.nodes * 4; loc++) {
    const base = data.words[5]! + loc * 16;
    if (data.words[base + 9] === 1) {
      assert.ok(levels[data.words[base + 10]!]! > levels[loc >>> 2]!);
    }
    const expected = EncodedCartesian3.fromCartesian(
      new Cartesian3(...source.nodeBounds.slice(loc * 4, loc * 4 + 3))
    );
    assert.deepEqual(Array.from(floats.subarray(base, base + 3)), [
      expected.high.x,
      expected.high.y,
      expected.high.z,
    ]);
    assert.deepEqual(
      Array.from(floats.subarray(base + 4, base + 7)),
      [expected.low.x, expected.low.y, expected.low.z].map(Math.fround)
    );
  }
  for (let c = 0; c < data.clusters; c++) {
    const base = data.words[6]! + c * 12;
    assert.equal(data.words[base + 8], source.indices[c]);
    assert.equal(data.words[base + 9], source.triangles[c]! * 3);
  }
  assert.equal(state.selectionPasses, 0);
});

test('GPU readiness packing uses original group completeness and native parent/leaf fixups without selecting on CPU', () => {
  const state = new NativeLodState(directory, Matrix4.IDENTITY);
  const data = prepareNativeGpuLod(directory, state.borrowPreparedData());
  const ready = new Uint32Array(data.readinessWords);
  for (const value of [true, false, true]) {
    state.setPageReady(0, true);
    state.setPageReady(1, value);
    writeNativeGpuLodReadiness(data, ready);
    assert.deepEqual(Array.from(ready.subarray(0, data.pages)), [1, Number(value)]);
    assert.deepEqual(
      ready.subarray(data.words[11], data.words[12]),
      new Uint32Array(data.source.groupsReady)
    );
    assert.deepEqual(ready.subarray(data.words[13]), new Uint32Array(data.source.streamingLeaf));
  }
  assert.equal(state.selectionPasses, 0);
});

test('GPU selection commits only encoded accepted history and stable real submissions create no new selection work', async () => {
  const native = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 1048576, maximumBackings: 8 },
  });
  let selector: NativeGpuLodSelector | undefined;
  try {
    native.backend.device.queue.writeBuffer = (buffer, offset, data) => {
      const bytes = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);
      new Uint8Array((buffer as unknown as { bytes: ArrayBuffer }).bytes).set(bytes, offset);
    };
    selector = await NativeGpuLodSelector.create(native.backend, directory, placement);
    selector.setPageReady(0, true);
    const camera = new Camera(8, 8);
    selector.prepareFrame(camera, 8);
    selector.encode(native.backend.beginFrame());
    native.backend.abortFrame();
    assert.equal(selector.inspect().hasHistory, false);
    selector.prepareFrame(camera, 8);
    selector.encode(native.backend.beginFrame());
    native.backend.endFrame();
    const accepted = selector.inspect();
    assert.equal(accepted.hasHistory, true);
    const creates = native.creates;
    for (let frame = 0; frame < 32; frame++) {
      selector.prepareFrame(camera, 8);
      selector.encode(native.backend.beginFrame());
      native.backend.endFrame();
    }
    assert.equal(selector.selectionEncodes, 2);
    assert.equal(native.creates, creates);
    assert.equal(selector.inspect().cpuSelectionPasses, 0);
    camera.setView({ destination: new Cartesian3(7000000, 0, 0) });
    selector.prepareFrame(camera, 8);
    selector.encode(native.backend.beginFrame());
    native.state.failSubmit = true;
    assert.throws(() => native.backend.endFrame(), /submit/);
    native.state.failSubmit = false;
    assert.equal(selector.inspect().activeSlot, accepted.activeSlot);
    selector.prepareFrame(camera, 8);
    selector.encode(native.backend.beginFrame());
    native.backend.endFrame();
    assert.notEqual(selector.inspect().activeSlot, accepted.activeSlot);
  } finally {
    selector?.destroy();
    assert.equal(native.stats().backingBytes, 0);
    assert.equal(native.backend.bufferCount, 0);
    native.close();
  }
});

test('GPU selection admission retires partially created managed backings on a real native failure', async () => {
  const native = await createNativeGeometryBackingFixture({
    failAt: 3,
    managerOptions: { budgetBytes: 1048576, maximumBackings: 8 },
  });
  try {
    await assert.rejects(
      NativeGpuLodSelector.create(native.backend, directory, placement),
      /native allocation failure/
    );
    assert.equal(native.stats().backingBytes, 0);
    assert.equal(native.backend.bufferCount, 0);
  } finally {
    native.close();
  }
});
