import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { Cartesian3, Matrix4 } from '@cesium/core';

import { NativeGeometryPool } from '../../src/render/features/virtualGeometry/NativeGeometryPool.js';
import { NativeRootPrimitive } from '../../src/render/features/virtualGeometry/NativeRootPrimitive.js';
import { Camera } from '../../src/render/scene/Camera.js';
import { ModelViewUniforms } from '../../src/render/features/model/ModelViewUniforms.js';
import { StaticModelProgram } from '../../src/render/features/model/StaticModelProgram.js';
import { UniformPacker } from '../../src/render/gpu/uniforms/UniformPacker.js';
import { TemporalDrawUniforms } from '../../src/render/features/temporalReconstruction/TemporalDrawUniforms.js';
import { createNativeGeometryBackingFixture } from './nativeGeometryBackingFixture.js';

test('model presentation, HDR and temporal pipelines use UE near-or-equal while glass remains depth read-only', async (t) => {
  const native = await createNativeGeometryBackingFixture();
  const descriptors: GPURenderPipelineDescriptor[] = [];
  const create = native.backend.device.createRenderPipelineAsync;
  native.backend.device.createRenderPipelineAsync = async function (descriptor) {
    descriptors.push(descriptor);
    return create.call(this, descriptor);
  };
  let view: ModelViewUniforms | undefined;
  let opaque: StaticModelProgram | undefined;
  let glass: StaticModelProgram | undefined;
  let temporal: TemporalDrawUniforms | undefined;
  t.after(() => {
    temporal?.destroy();
    glass?.destroy();
    opaque?.destroy();
    view?.destroy();
    native.close();
  });
  view = await ModelViewUniforms.create(native.backend);
  opaque = await StaticModelProgram.create(native.backend, false, view.layout);
  glass = await StaticModelProgram.create(native.backend, true, view.layout);
  await opaque.prepareColorFormat('hdr');
  await glass.prepareColorFormat('hdr');
  temporal = await TemporalDrawUniforms.create(native.backend);
  await opaque.prepareTemporal(temporal.layout);
  assert.equal(descriptors.length, 18);
  assert.equal(descriptors.filter((descriptor) => descriptor.fragment!.targets.length === 3).length, 6);
  let glassVariants = 0;
  for (const descriptor of descriptors) {
    const blended = descriptor.fragment!.targets[0]!.blend !== undefined;
    glassVariants += Number(blended);
    assert.equal(descriptor.depthStencil!.format, 'depth32float');
    assert.equal(descriptor.depthStencil!.depthCompare, 'greater-equal');
    assert.equal(descriptor.depthStencil!.depthWriteEnabled, !blended);
  }
  assert.equal(glassVariants, 6);
});

test('actual model vertex and fragment modules read the same 48-byte static instance layout', async (t) => {
  const native = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 1024, maximumBackings: 6 },
  });
  let pool: NativeGeometryPool | undefined;
  let model: NativeRootPrimitive | undefined;
  t.after(() => {
    model?.destroy();
    pool?.destroy();
    native.close();
  });
  const codes: string[] = [];
  const createModule = native.backend.device.createShaderModule;
  native.backend.device.createShaderModule = function (descriptor) {
    codes.push(descriptor.code);
    return createModule.call(this, descriptor);
  };
  pool = NativeGeometryPool.create(native.backend, 4, 4, 4, 1);
  model = await NativeRootPrimitive.create(
    native.backend,
    { positions: pool.positions, indices: pool.indices, indexCount: 3 },
    Matrix4.IDENTITY,
    [0.25, 0.5, 0.75, 0.35],
    true
  );
  const vertex = codes.find((code) => code.includes('@vertex fn main'))!;
  const fragment = codes.find((code) => code.includes('@fragment fn main'))!;
  const vertexInstance = vertex.match(/struct ModelUniforms\s*\{([^}]+)}/)![1]!.replace(/\s/g, '');
  const fragmentInstance = fragment.match(/struct ModelUniforms\s*\{([^}]+)}/)![1]!.replace(/\s/g, '');
  assert.equal(fragmentInstance, vertexInstance, 'fragment must not retain the removed MVP before color');
  assert.equal(fragmentInstance, 'color:vec4f,anchorHigh:vec4f,anchorLow:vec4f');
  const writes: Uint8Array[] = [];
  native.backend.device.queue.writeBuffer = (buffer, _offset, data, start, size) => {
    const index = native.buffers.findIndex((entry) => (entry as unknown) === buffer);
    if (native.descriptors[index]!.label!.startsWith('native root placement')) {
      writes.push((data as Uint8Array).slice(start, (start ?? 0) + size!));
    }
  };
  native.backend.beginFrame();
  model.prepareFrame(new Camera(8, 8))[0]!.bindings.writeUniforms();
  native.backend.flushUniformPages();
  native.backend.endFrame();
  assert.equal(writes.length, 1);
  assert.equal(writes[0]!.byteLength, 48);
  const bytes = new Float32Array(writes[0]!.buffer);
  assert.deepEqual(Array.from(bytes.subarray(0, 4)), [0.25, 0.5, 0.75, Math.fround(0.35)]);
});

test('moving a static native model updates the shared View and original double-precision MVP, leaving static data untouched', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 1024, maximumBackings: 6 },
  });
  t.after(n.close);
  const geometry = NativeGeometryPool.create(n.backend, 4, 4, 4, 1);
  const primitive = await NativeRootPrimitive.create(
    n.backend,
    { positions: geometry.positions, indices: geometry.indices, indexCount: 3 },
    Matrix4.IDENTITY,
    [1, 1, 1, 1],
    true
  );
  const uploads: number[] = [];
  n.backend.device.queue.writeBuffer = (_buffer, _offset, _data, _dataOffset, size) => {
    uploads.push(size!);
  };
  const camera = new Camera(8, 8);
  for (let frame = 0; frame < 2; frame++) {
    if (frame === 1) {
      camera.zoomIn(10);
      camera.lookForInput(Cartesian3.UNIT_Z, 0.1);
    }
    n.backend.beginFrame();
    for (const draw of primitive.prepareFrame(camera)) {
      draw.bindings.writeUniforms();
    }
    n.backend.flushUniformPages();
    n.backend.endFrame();
  }
  assert.deepEqual(
    uploads.slice(-2).sort((a, b) => a - b),
    [64, 96]
  );
  primitive.destroy();
  geometry.destroy();
  assert.equal(n.backend.bufferCount, 0);
});

test('a ranged glass root keeps its material and sidedness through cluster and indexed draws', async (t) => {
  const native = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 1024, maximumBackings: 6 },
  });
  t.after(native.close);
  const pool = NativeGeometryPool.create(native.backend, 4, 4, 4, 1);
  const view = await ModelViewUniforms.create(native.backend);
  const program = await StaticModelProgram.create(native.backend, true, view.layout);
  const primitive = await NativeRootPrimitive.createRanged(
    native.backend,
    { positions: pool.positions, indices: pool.indices, indexCount: 3 },
    Matrix4.IDENTITY,
    [0.1, 0.2, 0.3, 0.4],
    true,
    1,
    undefined,
    view,
    program
  );
  try {
    const placement = primitive.borrowClusterPlacement();
    assert.equal(placement.blend, true);
    assert.equal(placement.mode, 3);
    primitive.stageRanges(0, new Uint32Array([0, 3]), 1, pool.banks, new Uint8Array([0]));
    const camera = new Camera(8, 8);
    const [draw] = primitive.prepareRangeFrame(camera, camera.frameView, 0);
    assert.equal(draw!.glassWinding, 2);
    assert.equal(draw!.indexCount, 3);
  } finally {
    primitive.destroy();
    program.destroy();
    view.destroy();
    pool.destroy();
  }
});

test('staged BANK identities change only the proposed packet slot and stable packets remain reused', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 1024, maximumBackings: 6 },
  });
  t.after(n.close);
  const pool = NativeGeometryPool.create(n.backend, 4, 4, 4, 2);
  const primitive = await NativeRootPrimitive.createRanged(
    n.backend,
    { positions: pool.positions, indices: pool.indices, indexCount: 4 },
    Matrix4.IDENTITY,
    [1, 1, 1, 1],
    true,
    2
  );
  const camera = new Camera(8, 8);
  const spans = new Uint32Array([0, 3, 0, 3]);
  primitive.stageRanges(0, spans, 2, pool.banks, new Uint8Array([0, 0]));
  const active = primitive.prepareRangeFrame(camera, camera.frameView, 0);
  const first = active[0]!;
  const tail = active[1]!;
  const bindings = first.bindings;
  assert.equal(tail.positions, pool.banks[0]!.positions);

  primitive.stageRanges(1, spans, 2, pool.banks, new Uint8Array([0, 1]));
  const proposed = primitive.prepareRangeFrame(camera, camera.frameView, 1);
  assert.equal(active[0], first);
  assert.equal(active[1], tail);
  assert.equal(tail.positions, pool.banks[0]!.positions);
  assert.equal(proposed[1]!.positions, pool.banks[1]!.positions);
  assert.equal(proposed[1]!.indices, pool.banks[1]!.indices);
  assert.equal(proposed[0]!.bindings, bindings);
  assert.equal(proposed[0]!.bundleRange, proposed);
  const creates = n.creates;
  const groups = n.state.bindings;
  assert.equal(primitive.prepareRangeFrame(camera, camera.frameView, 1), proposed);
  assert.equal(n.creates, creates);
  assert.equal(n.state.bindings, groups);
  assert.equal(n.state.submits, 0);
  primitive.destroy();
  pool.destroy();
  assert.equal(n.stats().backingBytes, 0);
  assert.equal(n.backend.bufferCount, 0);
});

test('197 primitives retain static data and share one exact-linear double-precision projection through submit rejection', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 1024, maximumBackings: 6 },
  });
  t.after(n.close);
  let projectionPacks = 0;
  let projectionWriters = 0;
  const prepare = UniformPacker.prototype.createPreparedWriter;
  mock.method(
    UniformPacker.prototype,
    'createPreparedWriter',
    function (this: UniformPacker, values: unknown, target?: unknown) {
      const writer = prepare.call(this, values, target);
      if (this.getLayout().blockSize !== 64) {
        return writer;
      }
      projectionWriters++;
      return {
        bytes: writer.bytes,
        write() {
          projectionPacks++;
          return writer.write();
        },
      };
    }
  );
  t.after(() => mock.restoreAll());
  const geometry = NativeGeometryPool.create(n.backend, 4, 4, 4, 1);
  const pages = n.backend.createUniformPageSet({
    blockSize: 48,
    pageSlots: 256,
    uploadMode: 'span',
    label: 'shared placement test',
  });
  const view = await ModelViewUniforms.create(n.backend);
  const uploads: { buffer: GPUBuffer; offset: number; bytes: Uint8Array }[] = [];
  n.backend.device.queue.writeBuffer = (buffer, offset, data, dataOffset, size) => {
    uploads.push({
      buffer,
      offset,
      bytes: new Uint8Array(data as ArrayBuffer).slice(dataOffset, (dataOffset ?? 0) + size!),
    });
  };
  const primitives: NativeRootPrimitive[] = [];
  for (let index = 0; index < 197; index++) {
    primitives.push(
      await NativeRootPrimitive.createRanged(
        n.backend,
        { positions: geometry.positions, indices: geometry.indices, indexCount: 4 },
        Matrix4.IDENTITY,
        [index / 256, 0.5, 0.25, 1],
        true,
        2,
        pages,
        view
      )
    );
  }
  const camera = new Camera(8, 8);
  const spans = new Uint32Array([0, 3, 0, 3]);
  const buffers = new Set<unknown>();
  for (const primitive of primitives) {
    primitive.stageRanges(0, spans, 2);
    const draws = primitive.prepareRangeFrame(camera, camera.frameView, 0);
    assert.equal(draws[0]!.bindings, draws[1]!.bindings);
    buffers.add(draws[0]!.bindings.records[0]);
  }
  assert.equal(pages.slotCount, 197);
  assert.equal(view.modelPages.slotCount, 1);
  assert.equal(projectionWriters, 1);
  assert.equal(buffers.size, 1);
  for (const [frame, moving] of [false, false, true].entries()) {
    if (moving) {
      camera.zoomIn(10);
      camera.lookForInput(Cartesian3.UNIT_Z, 0.1);
    }
    n.backend.beginFrame();
    view.prepareFrame(camera.frameView);
    const before = uploads.length;
    for (const primitive of primitives) {
      for (const draw of primitive.prepareRangeFrame(camera, camera.frameView, 0)) {
        draw.bindings.writeUniforms();
      }
    }
    n.backend.flushUniformPages();
    assert.equal(uploads.length - before, frame === 0 ? 3 : moving ? 2 : 0);
    assert.equal(projectionPacks, moving ? 2 : 1);
    n.backend.endFrame();
  }
  assert.deepEqual(
    uploads
      .slice(-2)
      .map((row) => row.bytes.byteLength)
      .sort((a, b) => a - b),
    [64, 96]
  );
  const uploaded = uploads.find((row) => row.bytes.byteLength === 196 * 256 + 48)!.bytes;
  const projections = uploads.filter((row) => row.bytes.byteLength === 64).at(-1)!.bytes;
  for (let index = 0; index < 197; index++) {
    const values = new DataView(uploaded.buffer, index * 256, 48);
    assert.equal(values.getFloat32(0, true), index / 256);
    assert.equal(values.getFloat32(4, true), 0.5);
    const mvp = new DataView(projections.buffer, 0, 64);
    for (let element = 0; element < 16; element++) {
      assert.equal(
        mvp.getFloat32(element * 4, true),
        Math.fround(camera.frameView.relativeViewProjection[element]!)
      );
    }
  }
  camera.zoomIn(5);
  camera.lookForInput(Cartesian3.UNIT_Z, 0.03);
  n.backend.beginFrame();
  view.prepareFrame(camera.frameView);
  for (const primitive of primitives) {
    primitive.prepareRangeFrame(camera, camera.frameView, 0)[0]!.bindings.writeUniforms();
  }
  n.backend.flushUniformPages();
  const rejectedBytes = uploads.slice(-2).map((row) => row.bytes);
  const submit = n.backend.device.queue.submit;
  n.backend.device.queue.submit = () => {
    throw new Error('injected native projection submit rejection');
  };
  assert.throws(() => n.backend.endFrame(), /projection submit rejection/);
  n.backend.device.queue.submit = submit;
  const serial = n.backend.frameSubmissionSerial;
  const revision = view.revision;
  const beforeRetry = uploads.length;
  n.backend.beginFrame();
  view.prepareFrame(camera.frameView);
  for (const primitive of primitives) {
    primitive.prepareRangeFrame(camera, camera.frameView, 0)[0]!.bindings.writeUniforms();
  }
  n.backend.endFrame();
  assert.equal(view.revision, revision, 'retry uses the unchanged shared source revision');
  assert.equal(n.backend.frameSubmissionSerial, serial + 1);
  assert.equal(uploads.length - beforeRetry, 2);
  assert.deepEqual(
    uploads.slice(-2).map((row) => row.bytes),
    rejectedBytes
  );
  assert.equal(projectionPacks, 3, 'submit rejection retries without duplicating numeric packing');
  primitives[0]!.destroy();
  assert.equal(pages.slotCount, 196);
  assert.equal(pages.pageCount, 1);
  assert.equal(view.modelPages.slotCount, 1, 'a live peer retains the shared projection');
  n.backend.beginFrame();
  view.prepareFrame(camera.frameView);
  primitives[1]!.prepareRangeFrame(camera, camera.frameView, 0)[0]!.bindings.writeUniforms();
  n.backend.endFrame();
  assert.equal(projectionPacks, 3, 'surviving peers do not depend on the first program');
  for (let index = 1; index < primitives.length; index++) {
    primitives[index]!.destroy();
  }
  assert.equal(pages.slotCount, 0);
  assert.equal(pages.pageCount, 0);
  assert.equal(view.modelPages.slotCount, 0);
  assert.equal(view.modelPages.pageCount, 0);
  n.backend.releaseUniformPageSet(pages);
  view.destroy();
  geometry.destroy();
  assert.equal(n.backend.bufferCount, 0);
});

test('a failed borrowed placement releases its slot without retiring a live peer or the collection arena', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 1024, maximumBackings: 6 },
  });
  t.after(n.close);
  const geometry = NativeGeometryPool.create(n.backend, 4, 4, 4, 1);
  const streams = { positions: geometry.positions, indices: geometry.indices, indexCount: 4 };
  const pages = n.backend.createUniformPageSet({
    blockSize: 48,
    pageSlots: 4,
    label: 'borrowed placement failure',
  });
  const view = await ModelViewUniforms.create(n.backend);
  const peer = await NativeRootPrimitive.create(
    n.backend,
    streams,
    Matrix4.IDENTITY,
    [1, 1, 1, 1],
    true,
    false,
    pages,
    view
  );
  await assert.rejects(
    NativeRootPrimitive.create(
      n.backend,
      streams,
      Matrix4.IDENTITY,
      [NaN, 1, 1, 1],
      true,
      false,
      pages,
      view
    ),
    /finite/
  );
  assert.equal(pages.slotCount, 1);
  assert.equal(pages.pageCount, 1);
  assert.equal(view.modelPages.slotCount, 1);
  const camera = new Camera(8, 8);
  n.backend.beginFrame();
  view.prepareFrame(camera.frameView);
  peer.prepareFrame(camera)[0]!.bindings.writeUniforms();
  peer.destroy();
  assert.equal(pages.slotCount, 0);
  assert.equal(pages.pageCount, 1, 'active encoder keeps the retired physical slot alive');
  n.backend.abortFrame();
  assert.equal(pages.pageCount, 0);
  n.backend.releaseUniformPageSet(pages);
  view.destroy();
  geometry.destroy();
  assert.equal(n.backend.bufferCount, 0);
});

test('retiring a borrowed-program primitive leaves its peer and collection program usable', async () => {
  const native = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 8192, maximumBackings: 16 },
  });
  const view = await ModelViewUniforms.create(native.backend);
  const geometry = NativeGeometryPool.create(native.backend, 4, 4, 4, 1);
  const program = await StaticModelProgram.create(native.backend, false, view.layout);
  const geometryInput = { positions: geometry.positions, indices: geometry.indices, indexCount: 3 };
  let first: NativeRootPrimitive | undefined;
  let peer: NativeRootPrimitive | undefined;
  try {
    first = await NativeRootPrimitive.create(
      native.backend,
      geometryInput,
      Matrix4.IDENTITY,
      [1, 1, 1, 1],
      false,
      false,
      undefined,
      view,
      program
    );
    peer = await NativeRootPrimitive.create(
      native.backend,
      geometryInput,
      Matrix4.IDENTITY,
      [0, 1, 0, 1],
      false,
      false,
      undefined,
      view,
      program
    );
    assert.equal(first.borrowBaseDraw().pipeline, peer.borrowBaseDraw().pipeline);
    const released = mock.method(program, 'destroy');
    first.destroy();
    assert.equal(released.mock.callCount(), 0);
    await assert.rejects(
      NativeRootPrimitive.create(
        native.backend,
        geometryInput,
        Matrix4.IDENTITY,
        [NaN, 1, 1, 1],
        false,
        false,
        undefined,
        view,
        program
      ),
      /finite/
    );
    assert.equal(released.mock.callCount(), 0);
    const camera = new Camera(8, 8);
    const serial = native.backend.frameSubmissionSerial;
    const uploads: number[] = [];
    native.backend.device.queue.writeBuffer = (_buffer, _offset, _data, _sourceOffset, size) => {
      uploads.push(size!);
    };
    native.backend.beginFrame();
    view.prepareFrame(camera.frameView);
    peer.prepareFrame(camera)[0]!.bindings.writeUniforms();
    native.backend.endFrame();
    assert.equal(native.backend.frameSubmissionSerial, serial + 1);
    assert.ok(uploads.includes(48), 'The surviving model still uploads its instance values.');
  } finally {
    if (native.backend.frameActive) {
      native.backend.abortFrame();
    }
    first?.destroy();
    peer?.destroy();
    program.destroy();
    geometry.destroy();
    view.destroy();
    assert.equal(native.backend.bufferCount, 0);
    native.close();
  }
});
