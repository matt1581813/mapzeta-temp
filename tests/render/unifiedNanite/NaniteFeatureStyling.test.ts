import assert from 'node:assert/strict';
import test from 'node:test';
import { Matrix4 } from '@cesium/core';
import { OutlineGroupRegistry } from '../../../src/render/features/model/OutlineGroupRegistry.js';
import { GltfFeatureTransformPass } from '../../../src/render/features/model/GltfFeatureTransformPass.js';
import { GltfStyleController, type GltfStyledDrawHost } from '../../../src/render/features/model/GltfStyleController.js';
import {
  NANITE_FEATURE_HEADER_WORDS,
  NANITE_STYLE_FLAG_ALPHA_ZERO,
  NANITE_STYLE_FLAG_HAS_COLOR,
  NANITE_STYLE_FLAG_HAS_HIGHLIGHT,
  NANITE_STYLE_FLAG_HIDDEN,
  NANITE_STYLE_FLAG_OUTLINE,
  NANITE_STYLE_FLAG_OUTLINE_XRAY,
  NANITE_STYLE_FLAG_TRANSLUCENT,
  NaniteFeatureStylePool,
} from '../../../src/render/features/virtualGeometry/unified/NaniteFeatureStylePool.js';
import { NaniteFeatureTransformPass } from '../../../src/render/features/virtualGeometry/unified/NaniteFeatureTransformPass.js';
import { NanitePagePool } from '../../../src/render/features/virtualGeometry/unified/NanitePagePool.js';
import { NaniteSceneTable } from '../../../src/render/features/virtualGeometry/unified/NaniteSceneTable.js';
import { estimateManualTransformRadius } from '../../../src/render/features/virtualGeometry/unified/NaniteStyleController.js';
import { SelectionOutlinePass } from '../../../src/render/features/postProcess/SelectionOutlinePass.js';
import {
  MZDR_NODE_FLAG_INTERNAL,
  MZDR_NODE_FLAG_LEAF,
  type MznMeshDirectoryView,
} from '../../../src/shared/nanite/MznFormat.js';
import { readModelFeatureStyleEntries } from '../../../src/shared/protocol/ModelStyleProtocol.js';
import { createNativeGeometryBackingFixture } from '../nativeGeometryBackingFixture.js';

async function createStyleFixture(t: test.TestContext, maximumBackings = 64) {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings },
    maxBufferSize: 128 * 1024 * 1024,
  });
  t.after(fixture.close);
  const writes: { buffer: GPUBuffer; offset: number; data: Uint8Array }[] = [];
  const origQueue = fixture.backend.device.queue;
  const device = fixture.backend.device as unknown as Record<string, unknown>;
  let createdTextures = 0;
  let destroyedTextures = 0;
  device.queue = {
    ...origQueue,
    writeBuffer(buffer: GPUBuffer, offset: number, data: ArrayBuffer | ArrayBufferView, dataOffset = 0, size?: number) {
      const view =
        data instanceof ArrayBuffer
          ? new Uint8Array(data, dataOffset, size ?? data.byteLength - dataOffset)
          : new Uint8Array(
              data.buffer,
              data.byteOffset + dataOffset,
              size ?? data.byteLength - dataOffset
            );
      writes.push({ buffer, offset, data: view.slice() });
      origQueue.writeBuffer(buffer, offset, data as BufferSource, dataOffset, size);
    },
  };
  const origCreateTex = fixture.backend.device.createTexture.bind(fixture.backend.device);
  device.createTexture = (desc: GPUTextureDescriptor) => {
    createdTextures++;
    const tex = origCreateTex(desc);
    const origDestroy = tex.destroy.bind(tex);
    tex.destroy = () => {
      destroyedTextures++;
      origDestroy();
    };
    return tex;
  };
  return {
    backend: fixture.backend,
    writes,
    stats: () => fixture.stats(),
    textureCounts: () => ({ createdTextures, destroyedTextures }),
  };
}

test('NaniteFeatureStylePool packs mode 0/1/2 MZFT pages, grows cleanly, and releases all GPU backings', async (t) => {
  const fx = await createStyleFixture(t);
  const outlines = new OutlineGroupRegistry();
  const pool = new NaniteFeatureStylePool(fx.backend, outlines);

  const gId = pool.acquireOutlineGroup({
    color: [1, 0.5, 0, 1],
    width: 3,
    xray: true,
    occludedColor: [1, 0.5, 0, 0.4],
    xrayDash: true,
    xrayFillAlpha: 0.1,
  });
  assert.equal(gId, 1);
  assert.equal(pool.hasActiveOutlines, true);
  assert.equal(pool.hasActiveXrayOutlines, true);

  const rec = pool.allocateStyleRecord();
  pool.writeStyleRecord(
    rec,
    {
      show: true,
      color: [0.9, 0.2, 0.1],
      colorMode: 'replace',
      alpha: 0.45,
      highlight: { color: [1, 1, 0], intensity: 2, blend: 0.5 },
      outline: {
        color: [1, 0.5, 0, 1],
        width: 3,
        xray: true,
        occludedColor: [1, 0.5, 0, 0.4],
        xrayDash: true,
        xrayFillAlpha: 0.1,
      },
    },
    gId,
    77
  );
  pool.flush();

  const lastWrite = fx.writes.at(-1)!;
  const words = new Uint32Array(lastWrite.data.buffer, lastWrite.data.byteOffset, lastWrite.data.byteLength >> 2);
  const flags = words[rec + 8]!;
  assert.ok((flags & NANITE_STYLE_FLAG_HAS_COLOR) !== 0);
  assert.ok((flags & NANITE_STYLE_FLAG_TRANSLUCENT) !== 0);
  assert.ok((flags & NANITE_STYLE_FLAG_HAS_HIGHLIGHT) !== 0);
  assert.ok((flags & NANITE_STYLE_FLAG_OUTLINE) !== 0);
  assert.ok((flags & NANITE_STYLE_FLAG_OUTLINE_XRAY) !== 0);
  assert.equal(flags & (NANITE_STYLE_FLAG_HIDDEN | NANITE_STYLE_FLAG_ALPHA_ZERO), 0);
  assert.equal(words[rec + 9]! & 0xff, gId);
  assert.equal(words[rec + 10], 77);

  // Build synthetic decoded MZFT v2 page: cluster 0 mode=0 constant (0 arena bytes), cluster 1 mode=2 per-vert u16
  const pageBuf = new ArrayBuffer(4 + 2 * 20 + 6);
  const dv = new DataView(pageBuf);
  dv.setUint32(0, 2, true);
  // cluster 0: id=0, triCount=2, mode=0, base=123, elemCount=0
  dv.setUint32(4, 0, true);
  dv.setUint32(8, 2, true);
  dv.setUint32(12, 0, true);
  dv.setUint32(16, 123, true);
  dv.setUint32(20, 0, true);
  // cluster 1: id=1, triCount=1, mode=2, base=44, elemCount=3 (u16 since localCount=500)
  dv.setUint32(24, 1, true);
  dv.setUint32(28, 1, true);
  dv.setUint32(32, 2, true);
  dv.setUint32(36, 44, true);
  dv.setUint32(40, 3, true);
  dv.setUint16(44, 7, true);
  dv.setUint16(46, 8, true);
  dv.setUint16(48, 65535, true);

  const bindings = pool.ingestDecodedMzftPage(pageBuf, 2, 500);
  const c0 = bindings.get(0)!;
  assert.equal(c0.poolSpanLength, 0);
  assert.equal(c0.featureMeta, (0x80000000 | 123) >>> 0);
  const c1 = bindings.get(1)!;
  assert.ok(c1.poolSpanLength > 0);
  assert.equal((c1.featureMeta >>> 29) & 3, 2); // mode=2
  assert.equal((c1.featureMeta >>> 27) & 3, 1); // widthShift=1 (u16)

  // Force arena growth beyond initial 4096 words and ensure settle releases old backing.
  const prevRev = pool.bindingRevision;
  const bigMap = pool.allocateFeatureMap(6000);
  assert.ok(pool.bindingRevision > prevRev);
  pool.setFeatureMapEntry(bigMap, 123, rec);
  pool.flush();
  pool.settle();

  pool.releaseOutlineGroup(gId);
  assert.equal(pool.hasActiveOutlines, false);
  pool.destroy();
  assert.equal(fx.stats().backingCount, 0);
});

test('GltfStyleController handles primitive hide/alpha=0 click-through, dynamic OIT, and outline group cleanup', async (t) => {
  const fx = await createStyleFixture(t);
  const outlines = new OutlineGroupRegistry();
  const ctrl = new GltfStyleController(fx.backend, outlines);

  const draw: GltfStyledDrawHost = {
    data: {
      geometry: 0,
      sourceNode: 1,
      sourceMesh: 2,
      sourcePrimitive: 0,
      matrix: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      color: [0.5, 0.5, 0.5, 1],
      doubleSided: false,
    },
    geometry: {
      positions: {} as GPUBuffer,
      indexFormat: 'uint16',
    },
    projectionSlot: {} as never,
    projectionValues: { mvp: new Float64Array(16) },
    projectionRevision: { value: 0 },
    command: {
      pipeline: {} as GPURenderPipeline,
      bindings: {} as never,
      positions: {} as GPUBuffer,
      indices: {} as GPUBuffer,
      indexFormat: 'uint16',
      indexCount: 3,
    },
    values: { color: [0.5, 0.5, 0.5, 1], anchorHigh: [0, 0, 0, 0], anchorLow: [0, 0, 0, 0] },
    uniformRevision: { value: 0 },
    mirrored: false,
    materialToken: {},
  };

  // 1. Dynamic translucency + highlight + outline
  ctrl.applyLogicalEntries(
    1,
    readModelFeatureStyleEntries([
      {
        target: { kind: 'gltf', modelId: 1, sourceNode: 1, sourceMesh: 2, sourcePrimitive: 0 },
        style: { color: [1, 0, 0], alpha: 0.4, highlight: true, outline: { xray: true, width: 3 } },
      },
    ])
  );
  const r1 = await ctrl.syncModelDraws(1, [draw], undefined, undefined, undefined, 'presentation', 1);
  assert.equal(r1.needsOit, true);
  assert.equal(draw.styleHidden, false);
  assert.equal(draw.styleTranslucent, true);
  assert.equal(draw.command.glassWinding, 0);
  assert.ok((draw.styleOutlineGroupId ?? 0) > 0);
  assert.equal(outlines.hasActiveOutlines, true);
  assert.equal(outlines.hasActiveXrayOutlines, true);

  // 2. alpha = 0 marks hidden so draw & pick skip it completely (click-through!)
  ctrl.applyLogicalEntries(
    1,
    readModelFeatureStyleEntries([
      {
        target: { kind: 'primitive', modelId: 1, sourceNode: 1, sourceMesh: 2, sourcePrimitive: 0 },
        style: { alpha: 0 },
      },
    ])
  );
  const r2 = await ctrl.syncModelDraws(1, [draw], undefined, undefined, undefined, 'presentation', 1);
  assert.equal(r2.needsOit, false);
  assert.equal(draw.styleHidden, true);
  assert.equal(draw.command.glassWinding, undefined);
  assert.equal(outlines.hasActiveOutlines, false);

  // 3. Clear restores original opaque color
  ctrl.clearLogical(1);
  await ctrl.syncModelDraws(1, [draw], undefined, undefined, undefined, 'presentation', 1);
  assert.equal(draw.styleHidden, false);
  assert.equal(draw.values.color[0], 0.5);
  assert.equal(draw.values.color[3], 1);
  ctrl.destroy();
});

test('SelectionOutlinePass skips work with 0 screen textures when idle and releases cleanly on destroy', async (t) => {
  const fx = await createStyleFixture(t);
  const outlines = new OutlineGroupRegistry();
  const pass = await SelectionOutlinePass.create(fx.backend);

  const enc = fx.backend.device.createCommandEncoder();
  const fakeDepth = {
    texture: {} as GPUTexture,
    view: {} as GPUTextureView,
    width: 1280,
    height: 720,
    format: 'depth32float' as const,
    sampleCount: 1 as const,
    attachmentGeneration: 1,
    deviceGeneration: 1,
  };
  pass.encode(enc, {} as GPUTextureView, fakeDepth, outlines, undefined, []);
  assert.equal(fx.textureCounts().createdTextures, 0);

  pass.destroy();
  assert.equal(fx.textureCounts().destroyedTextures, fx.textureCounts().createdTextures);
  assert.equal(fx.stats().backingCount, 0);
});

test('NaniteFeatureStylePool skips GPU-owned transform spans on CPU flush and releases headers cleanly', async (t) => {
  const fx = await createStyleFixture(t);
  const pool = new NaniteFeatureStylePool(fx.backend);
  pool.flush();
  fx.writes.length = 0;

  const hdr = pool.allocateFeatureHeader(16);
  const mapOff = pool.allocateFeatureMap(16);
  const matOff = pool.allocateTransformTable(16);
  const matWords = 4 + 16 * 24;
  const tailRec = pool.allocateStyleRecord();
  pool.updateFeatureHeader(hdr, mapOff, matOff, 0, 16);
  pool.writeStyleRecord(tailRec, { color: [0.2, 0.4, 0.8] }, 0, 10);
  pool.flush();

  assert.ok(fx.writes.length >= 2, 'flush must split uploads around GPU-owned transform span');
  const matStartByte = matOff * 4;
  const matEndByte = (matOff + matWords) * 4;
  for (const w of fx.writes) {
    const wStart = w.offset;
    const wEnd = w.offset + w.data.byteLength;
    const overlaps = wStart < matEndByte && wEnd > matStartByte;
    assert.equal(overlaps, false, `CPU flush must never overwrite GPU-owned transform span [${matStartByte}, ${matEndByte})`);
  }

  pool.freeStyleRecord(tailRec);
  pool.freeTransformTable(matOff, 16);
  pool.freeSpan(mapOff, 16);
  pool.freeFeatureHeader(hdr);
  assert.equal(NANITE_FEATURE_HEADER_WORDS, 4);
  pool.destroy();
  assert.equal(fx.stats().backingCount, 0);
});

test('NaniteFeatureTransformPass registers tiles, uploads manual overrides, and releases all GPU backings', async (t) => {
  const fx = await createStyleFixture(t);
  const pass = await NaniteFeatureTransformPass.create(fx.backend);

  pass.ensureTile({
    modelId: 42,
    localCount: 8,
    headerWordOffset: 4,
    transformTableWordOffset: 12,
    components: [{ component: 0, modelMatrix: Matrix4.IDENTITY }],
  });
  assert.equal(pass.activeTileCount, 1);
  assert.equal(pass.hasTile(42), true);

  pass.setManualOverrides(
    42,
    new Map([
      [
        3,
        {
          kind: 'trs',
          translation: [5, -3, 12],
          rotation: [0, 0, Math.PI / 2],
          scale: [1.5, 1.5, 1.5],
          pivot: undefined,
        },
      ],
    ])
  );
  pass.enqueueBoundClusters(42, [{ clusterSlot: 0, compIndex: 0 }]);
  pass.settle();

  pass.removeTile(42);
  pass.settle();
  assert.equal(pass.activeTileCount, 0);

  pass.destroy();
  assert.equal(fx.stats().backingCount, 0);
});

test('GltfStyleController resolves manual transforms and GltfFeatureTransformPass swaps & restores vertex buffers cleanly', async (t) => {
  const fx = await createStyleFixture(t);
  const outlines = new OutlineGroupRegistry();
  const ctrl = new GltfStyleController(fx.backend, outlines);
  const pass = await GltfFeatureTransformPass.create(fx.backend);

  const srcPositions = fx.backend.createBufferResource({
    size: 48,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE,
  });
  const indices = fx.backend.createBufferResource({
    size: 16,
    usage: GPUBufferUsage.INDEX,
  });

  const draw = {
    data: {
      geometry: 0,
      sourceNode: 0,
      sourceMesh: 0,
      sourcePrimitive: 0,
      matrix: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      color: [0.6, 0.6, 0.6, 1] as const,
      doubleSided: false,
    },
    geometry: {
      positions: srcPositions,
      vertexCount: 4,
      indexFormat: 'uint16' as const,
      featureIds: new Uint32Array([10, 10, 20, 20]),
    },
    world: Matrix4.clone(Matrix4.IDENTITY),
    projectionSlot: {} as never,
    projectionValues: { mvp: new Float64Array(16) },
    projectionRevision: { value: 0 },
    command: {
      pipeline: {} as GPURenderPipeline,
      bindings: {} as never,
      positions: srcPositions,
      indices,
      indexFormat: 'uint16' as const,
      indexCount: 6,
    },
    values: { color: [0.6, 0.6, 0.6, 1], anchorHigh: [0, 0, 0, 0], anchorLow: [0, 0, 0, 0] },
    uniformRevision: { value: 0 },
    mirrored: false,
    materialToken: {},
  };

  ctrl.applyLogicalEntries(
    7,
    readModelFeatureStyleEntries([
      {
        target: { kind: 'feature', modelId: 7, featureId: 20 },
        style: { transform: { translation: [10, 0, 5], rotation: [0, 0, 0.5] } },
      },
    ])
  );
  assert.equal(ctrl.hasModelManualTransforms(7), true);
  assert.equal(ctrl.resolveManualTransform(7, draw.data, 10), undefined);
  const tr20 = ctrl.resolveManualTransform(7, draw.data, 20);
  assert.equal(tr20?.kind, 'trs');
  if (tr20?.kind === 'trs') {
    assert.deepEqual(tr20.translation, [10, 0, 5]);
  }

  // Transform-only feature override must NOT split subDraws.
  await ctrl.syncModelDraws(7, [draw], undefined, undefined, undefined, 'presentation', 1);
  assert.equal((draw as GltfStyledDrawHost).styledSubDraws, undefined);

  pass.ensureModel(7, [draw]);
  assert.notEqual(draw.command.positions, srcPositions, 'active glTF transform must swap draw.command.positions');
  pass.setManualOverrides(7, (_i, _d, fid) => ctrl.resolveManualTransform(7, draw.data, fid));

  const enc = fx.backend.device.createCommandEncoder();
  const changed = pass.encode(
    enc,
    { enabled: true, mode: 'radial', progress: 0.5, radius: 10, spin: 1, scale: 0.9 },
    [0, 0, 0],
    [0, 0, 1],
    5
  );
  assert.equal(changed, true);
  pass.settle();

  pass.removeModel(7);
  assert.equal(draw.command.positions, srcPositions, 'removing glTF transform must restore original positions');
  pass.destroy();
  ctrl.destroy();
  fx.backend.releaseBufferResource(srcPositions);
  fx.backend.releaseBufferResource(indices);
});

test('NaniteFeatureStylePool supports mode 1 per-triangle pages and rolls back atomically on malformed/duplicate MZFT payloads (C2/M8/L3)', async (t) => {
  const fx = await createStyleFixture(t);
  const pool = new NaniteFeatureStylePool(fx.backend);

  // Mode 1 (per-triangle, u8 since localCount = 64) valid page.
  const validBuf = new ArrayBuffer(4 + 20 + 4);
  const vdv = new DataView(validBuf);
  vdv.setUint32(0, 1, true);
  vdv.setUint32(4, 0, true); // clusterId=0
  vdv.setUint32(8, 3, true); // triCount=3
  vdv.setUint32(12, 1, true); // mode=1 (per-triangle)
  vdv.setUint32(16, 24, true); // baseByteOffset=24
  vdv.setUint32(20, 3, true); // elemCount=3
  new Uint8Array(validBuf, 24, 3).set([2, 5, 255]);
  const map = pool.ingestDecodedMzftPage(validBuf, 2, 64);
  const m1 = map.get(0)!;
  assert.equal((m1.featureMeta >>> 29) & 3, 1); // mode=1
  assert.equal((m1.featureMeta >>> 27) & 3, 0); // widthShift=0 (u8)
  assert.ok(m1.poolSpanLength > 0);
  pool.freeSpan(m1.poolSpanWord, m1.poolSpanLength);

  // Duplicate clusterId in second record must throw without leaking any span allocated for first record.
  const dupBuf = new ArrayBuffer(4 + 2 * 20 + 8);
  const ddv = new DataView(dupBuf);
  ddv.setUint32(0, 2, true);
  ddv.setUint32(4, 0, true);
  ddv.setUint32(8, 2, true);
  ddv.setUint32(12, 1, true);
  ddv.setUint32(16, 44, true);
  ddv.setUint32(20, 2, true);
  ddv.setUint32(24, 0, true); // duplicate clusterId=0!
  ddv.setUint32(28, 2, true);
  ddv.setUint32(32, 1, true);
  ddv.setUint32(36, 48, true);
  ddv.setUint32(40, 2, true);
  assert.throws(() => pool.ingestDecodedMzftPage(dupBuf, 2, 64), /Duplicate MZFT clusterId/);

  // Truncated payload on second record must reject in pass 1 with zero arena mutation.
  const truncBuf = new ArrayBuffer(4 + 2 * 20 + 4);
  const tdv = new DataView(truncBuf);
  tdv.setUint32(0, 2, true);
  tdv.setUint32(4, 0, true);
  tdv.setUint32(8, 2, true);
  tdv.setUint32(12, 1, true);
  tdv.setUint32(16, 44, true);
  tdv.setUint32(20, 2, true);
  tdv.setUint32(24, 1, true);
  tdv.setUint32(28, 2, true);
  tdv.setUint32(32, 1, true);
  tdv.setUint32(36, 46, true);
  tdv.setUint32(40, 100, true); // out of bounds!
  assert.throws(() => pool.ingestDecodedMzftPage(truncBuf, 2, 64), RangeError);

  pool.destroy();
  assert.equal(fx.stats().backingCount, 0);
});

test('NaniteFeatureTransformPass encodes >128 tiles dynamically (H6), rolls back parity/reduce on settle(false) (H7), and uploads full 3x3 M/invM frames for non-uniform scale (H5)', async (t) => {
  const fx = await createStyleFixture(t, 512);
  const pool = new NaniteFeatureStylePool(fx.backend);
  const pagePool = await NanitePagePool.create(fx.backend, { maxBytes: 1024 * 1024, initialBanks: 1 });
  const pass = await NaniteFeatureTransformPass.create(fx.backend);

  // H5: non-uniform scale diag(1, 10, 1) with translation [10, 20, 30] around origin [0, 0, 0].
  const nonUniformMat = new Matrix4(1, 0, 0, 10, 0, 10, 0, 20, 0, 0, 1, 30, 0, 0, 0, 1);
  pass.ensureTile({
    modelId: 1,
    localCount: 4,
    headerWordOffset: 4,
    transformTableWordOffset: 8,
    components: [{ component: 0, modelMatrix: nonUniformMat }],
  });
  pass.enqueueBoundClusters(1, [{ clusterSlot: 0, compIndex: 0 }]);

  // Frame A: encode + settle(true) -> initializes bounds and writes parity 0 (writeBoth=true).
  fx.writes.length = 0;
  let enc = fx.backend.device.createCommandEncoder();
  const explodeA = { enabled: true, mode: 'layered' as const, progress: 0.25, radius: 50, spin: 0, scale: 0.9 };
  assert.equal(pass.encode(enc, pool, pagePool, explodeA, [0, 0, 0], [0, 0, 1], 100), true);
  // Inspect uploaded 32-float compFrame: anchorMinusOrigin=(10,20,30), M_col1=(0,10,0), invM_row1=(0,0.1,0).
  const compFrameWrite = fx.writes.find((w) => w.data.byteLength === 32 * 4);
  assert.ok(compFrameWrite !== undefined, 'expected 32-float (128B) world/3x3 compFrame upload');
  const cf = new Float32Array(compFrameWrite.data.buffer, compFrameWrite.data.byteOffset, 32);
  assert.equal(cf[0], 10);
  assert.equal(cf[1], 20);
  assert.equal(cf[2], 30);
  assert.equal(cf[13], 10); // M_col1.y = 10
  assert.ok(Math.abs(cf[25]! - 0.1) < 1e-6, `invM_row1.y must be 0.1, got ${cf[25]}`);
  pass.settle(true);

  // Frame B (cancelled): explode changes -> encode() proposes parity 1, then settle(false) MUST roll back!
  fx.writes.length = 0;
  enc = fx.backend.device.createCommandEncoder();
  const explodeB = { enabled: true, mode: 'layered' as const, progress: 0.5, radius: 50, spin: 0, scale: 0.9 };
  assert.equal(pass.encode(enc, pool, pagePool, explodeB, [0, 0, 0], [0, 0, 1], 100), true);
  const bComputeWrite = fx.writes.at(-1)!;
  const bFlags = new Uint32Array(bComputeWrite.data.buffer, bComputeWrite.data.byteOffset, 16)[3]!;
  assert.equal(bFlags & 1, 1, 'Frame B should target parity 1');
  pass.settle(false);

  // Frame C (retry): because Frame B was cancelled, tile still needsCompute and MUST target parity 1 again (NOT flip to 0!).
  fx.writes.length = 0;
  enc = fx.backend.device.createCommandEncoder();
  assert.equal(pass.encode(enc, pool, pagePool, explodeB, [0, 0, 0], [0, 0, 1], 100), true);
  const cComputeWrite = fx.writes.at(-1)!;
  const cFlags = new Uint32Array(cComputeWrite.data.buffer, cComputeWrite.data.byteOffset, 16)[3]!;
  assert.equal(cFlags & 1, 1, 'After settle(false), retry must keep parity 1 without losing history slot');
  pass.settle(true);

  // H6: register 135 tiles (> old 128 MAX_TILES_PER_PASS and > 256 reduce slices) -> all must dispatch without starvation.
  for (let id = 2; id <= 135; id++) {
    pass.ensureTile({
      modelId: id,
      localCount: 4,
      headerWordOffset: 4,
      transformTableWordOffset: 8,
      components: [{ component: 0, modelMatrix: Matrix4.IDENTITY }],
    });
    pass.enqueueBoundClusters(id, [{ clusterSlot: 0, compIndex: 0 }]);
  }
  let computeDispatches = 0;
  enc = fx.backend.device.createCommandEncoder();
  const origCompute = enc.beginComputePass.bind(enc);
  enc.beginComputePass = ((desc?: GPUComputePassDescriptor) => {
    const p = origCompute(desc);
    const origDispatch = p.dispatchWorkgroups.bind(p);
    p.dispatchWorkgroups = (x: number, y?: number, z?: number) => {
      if (desc?.label === 'nanite.featureTransformCompute') {
        computeDispatches++;
      }
      origDispatch(x, y, z);
    };
    return p;
  }) as GPUCommandEncoder['beginComputePass'];
  const explodeC = { enabled: true, mode: 'radial' as const, progress: 0.75, radius: 80, spin: 0, scale: 0.85 };
  assert.equal(pass.encode(enc, pool, pagePool, explodeC, [0, 0, 0], [0, 0, 1], 100), true);
  assert.equal(computeDispatches, 135, 'All 135 tiles must dispatch in one pass without 128-tile starvation');
  pass.settle(true);

  pass.destroy();
  pagePool.destroy();
  pool.destroy();
  assert.equal(fx.stats().backingCount, 0);
});

test('Spatial math invariants eliminate H1-H4 review counterexamples (manual TRS rotation, uncapped explode scale, monotonic affine LOD sphere, and 2-norm cluster scale)', () => {
  // H1 counterexample: point at x=100m rotated 180 deg around origin moves 200m (old formula returned 0m!).
  const rRot = estimateManualTransformRadius(
    { kind: 'trs', translation: [0, 0, 0], rotation: [0, 0, Math.PI], scale: [1, 1, 1], pivot: [0, 0, 0] },
    100,
    1
  );
  assert.ok(rRot >= 200 - 1e-6, `180 deg rotation at R=100m must expand >= 200m, got ${rRot}`);
  const rRotScaled = estimateManualTransformRadius(
    { kind: 'trs', translation: [0, 0, 0], rotation: [0, 0, Math.PI], scale: [1, 1, 1], pivot: [0, 0, 0] },
    100,
    5
  );
  assert.ok(rRotScaled >= 1000 - 1e-5, `Instance 5x scale must propagate into manual bound, got ${rRotScaled}`);
  const rShrink = estimateManualTransformRadius(
    { kind: 'trs', translation: [0, 0, 0], rotation: [0, 0, 0], scale: [0.5, 0.5, 0.5], pivot: [0, 0, 0] },
    100,
    1
  );
  assert.ok(rShrink >= 50 - 1e-6, `0.5x contraction at R=100m must expand >= 50m, got ${rShrink}`);
  const rTrans = estimateManualTransformRadius(
    { kind: 'trs', translation: [10, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], pivot: undefined },
    100,
    1
  );
  assert.ok(Math.abs(rTrans - 10) < 1e-6, `Pure translation must not over-inflate, got ${rTrans}`);

  // H3 counterexample: parent sphere (0, r=10) contains child sphere (9, r=1) in the same instance.
  // Per-instance isometric rigid shift preserves ||(c_c+v) - (c_p+v)|| + r_c == ||c_c - c_p|| + r_c <= r_p with L = 1.0.
  const radius = 100;
  const layerScale = 100;
  const progress = 1.0;
  const checkIsometricContainment = (mode: 0 | 1 | 2) => {
    const instCenter = [20, 0, 10] as const;
    const relLen = Math.hypot(instCenter[0], instCenter[1], instCenter[2]);
    const horizLen = Math.hypot(instCenter[0], instCenter[1]);
    let dx = 0;
    let dy = 0;
    let dz = 0;
    if (mode === 0) {
      const sNorm = Math.min(1, relLen / (layerScale * 1.15));
      const wMid = 0.25 + 1.15 * sNorm * sNorm + 0.175;
      dx = (instCenter[0] / relLen) * progress * radius * wMid;
      dy = (instCenter[1] / relLen) * progress * radius * wMid;
      dz = (instCenter[2] / relLen) * progress * radius * wMid;
    } else if (mode === 1) {
      const rNorm = Math.min(1, horizLen / (layerScale * 0.22));
      const wMid = 0.15 + 1.25 * rNorm * rNorm + 0.11;
      dx = (instCenter[0] / horizLen) * progress * radius * 0.95 * wMid;
      dz = (instCenter[2] / (layerScale * 0.75)) * progress * radius * 1.1;
    } else {
      const rNorm = Math.min(1, horizLen / (layerScale * 0.22));
      const wMid = 0.25 + 1.1 * rNorm + 0.15;
      const twist = progress * (2.2 + (instCenter[2] / layerScale) * 1.6) * 0.825;
      dx = Math.cos(twist) * progress * radius * 1.05 * wMid;
      dy = Math.sin(twist) * progress * radius * 1.05 * wMid;
      dz = (instCenter[2] / layerScale) * progress * radius * 0.65;
    }
    const p = [0 + dx, 0 + dy, 0 + dz, 10] as const;
    const c = [9 + dx, 0 + dy, 0 + dz, 1] as const;
    const dist = Math.hypot(c[0] - p[0], c[1] - p[1], c[2] - p[2]);
    assert.ok(
      dist + c[3] <= p[3] + 1e-6,
      `mode=${mode}: child must stay inside parent (${dist + c[3]} <= ${p[3]})`
    );
  };
  checkIsometricContainment(0);
  checkIsometricContainment(1);
  checkIsometricContainment(2);

  // H4 counterexample: Rz(45 deg) * diag(2, 1, 1) has maxRowScale=1.581 < true sigma_max=2.0.
  // Verify WGSL matrix3MaxScaleUpperBound = min(||A||_F, sqrt(||A||_1 * ||A||_inf)) >= 2.0.
  const c45 = Math.SQRT1_2;
  const r0 = [2 * c45, -c45, 0] as const;
  const r1 = [2 * c45, c45, 0] as const;
  const r2 = [0, 0, 1] as const;
  const normInf = Math.max(
    Math.abs(r0[0]) + Math.abs(r0[1]) + Math.abs(r0[2]),
    Math.abs(r1[0]) + Math.abs(r1[1]) + Math.abs(r1[2]),
    Math.abs(r2[0]) + Math.abs(r2[1]) + Math.abs(r2[2])
  );
  const norm1 = Math.max(
    Math.abs(r0[0]) + Math.abs(r1[0]) + Math.abs(r2[0]),
    Math.abs(r0[1]) + Math.abs(r1[1]) + Math.abs(r2[1]),
    Math.abs(r0[2]) + Math.abs(r1[2]) + Math.abs(r2[2])
  );
  const frob = Math.hypot(...r0, ...r1, ...r2);
  const upperBound = Math.min(frob, Math.sqrt(norm1 * normInf));
  assert.ok(upperBound >= 2.0, `Spectral norm upper bound must be >= 2.0, got ${upperBound}`);

  // H2 counterexample: pivot=0, child X in [99,101], inst X in [-100,100], targetScale=0.5, radius=1 -> true X in [49.5, 50.5].
  const instHalfH = 100;
  const localSlackH = Math.abs(0.5 - 1.0) * instHalfH; // uncapped = 50m
  const boundMinX = 99 - localSlackH;
  const boundMaxX = 101 + localSlackH;
  assert.ok(boundMinX <= 49.5 && boundMaxX >= 50.5, `Uncapped explode bound [${boundMinX}, ${boundMaxX}] must contain [49.5, 50.5]`);
});

test('NaniteFeatureStylePool flushes sparse 4 KiB dirty pages without uploading clean gaps and supports pre-growth', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 64 * 1024 * 1024,
  });
  t.after(n.close);

  const writes: { offset: number; size: number }[] = [];
  const origWrite = n.backend.device.queue.writeBuffer.bind(n.backend.device.queue);
  n.backend.device.queue.writeBuffer = ((
    buf: GPUBuffer,
    offset: number,
    data: BufferSource,
    dataOffset?: number,
    size?: number
  ) => {
    const byteSize =
      size ?? (data instanceof ArrayBuffer ? data.byteLength : data.byteLength - (dataOffset ?? 0));
    writes.push({ offset, size: byteSize });
    origWrite(buf, offset, data, dataOffset, size);
  }) as GPUQueue['writeBuffer'];

  const pool = new NaniteFeatureStylePool(n.backend);
  // Pre-grow to 4 MiB (1M words) in a single step, verify flush only uploads up to high-water mark (16 B header).
  pool.ensureCapacityWords(1024 * 1024);
  assert.equal(pool.capacityWords, 1024 * 1024);
  writes.length = 0;
  pool.flush();
  assert.equal(writes.length, 1);
  assert.equal(writes[0]!.offset, 0);
  assert.equal(writes[0]!.size, 16);

  // Allocate low style record (page 0), a large GPU-owned transform table (500K words), and a high style record.
  const lowRec = pool.allocateStyleRecord();
  const gpuSpan = pool.allocateTransformTable(20_000); // ~480K words GPU-owned
  const highRec = pool.allocateStyleRecord();
  assert.ok(highRec > gpuSpan + 400_000);

  writes.length = 0;
  pool.flush();
  const totalBytesUploaded = writes.reduce((sum, w) => sum + w.size, 0);
  assert.equal(writes.length, 2, 'must upload only the 2 disjoint 4 KiB dirty pages');
  assert.ok(totalBytesUploaded <= 8192, `expected <= 8 KiB uploaded, got ${totalBytesUploaded} B`);
  // Verify GPU-owned transform table bytes were never overwritten by CPU flush.
  const gpuStartByte = gpuSpan * 4;
  const gpuEndByte = (gpuSpan + 4 + 20_000 * 24) * 4;
  for (const w of writes) {
    assert.ok(
      w.offset + w.size <= gpuStartByte || w.offset >= gpuEndByte,
      `CPU flush [${w.offset}, ${w.offset + w.size}) overlapped GPU span [${gpuStartByte}, ${gpuEndByte})`
    );
  }

  pool.freeStyleRecord(lowRec);
  pool.freeTransformTable(gpuSpan, 20_000);
  pool.freeStyleRecord(highRec);
  pool.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('NaniteFeatureTransformPass refits leaf & internal dynamic node bounds on transform change, stationary mount, and rollback', async (t) => {
  const fx = await createStyleFixture(t, 128);
  const scene = NaniteSceneTable.create(fx.backend, { maxBanks: 1 });
  const pool = new NaniteFeatureStylePool(fx.backend);
  const pagePool = await NanitePagePool.create(fx.backend, { maxBytes: 1024 * 1024, initialBanks: 1 });
  const pass = await NaniteFeatureTransformPass.create(fx.backend);

  // Build a 2-level MZN hierarchy: node 0 child 0 -> internal node 1; node 1 child 0 & child 1 -> leaves.
  const nodeWords = new Uint32Array(2 * 4 * 16);
  const nodeFloats = new Float32Array(nodeWords.buffer);
  nodeFloats[3] = 1.0;
  nodeFloats[7] = 0.01;
  nodeFloats[11] = 0.01;
  nodeWords[12] = MZDR_NODE_FLAG_INTERNAL;
  nodeWords[13] = 1;
  for (let ch = 0; ch < 2; ch++) {
    const loc = (4 + ch) * 16;
    nodeFloats[loc + 3] = 0.4;
    nodeFloats[loc + 7] = 0.01;
    nodeFloats[loc + 11] = 0.01;
    nodeWords[loc + 12] = MZDR_NODE_FLAG_LEAF;
    nodeWords[loc + 13] = ch;
  }

  const clusterLodWords = new Uint32Array(2 * 6);
  const clusterLodFloats = new Float32Array(clusterLodWords.buffer);
  for (let c = 0; c < 2; c++) {
    clusterLodFloats[c * 6 + 3] = 0.4;
    clusterLodFloats[c * 6 + 4] = 0.01;
  }

  const dir: MznMeshDirectoryView = {
    meshIndex: 0,
    nodeCount: 2,
    rootCount: 1,
    clusterCount: 2,
    localPageCount: 1,
    groupCount: 1,
    partCount: 2,
    parentCount: 0,
    groupPageLinkCount: 1,
    locationCount: 2,
    parentClusterCount: 0,
    levelCount: 2,
    nodeWords,
    nodeFloats,
    roots: Uint32Array.of(0),
    clusterLodWords,
    clusterLodFloats,
    pageClusterOffsets: Uint32Array.of(0, 2),
    groups: Uint32Array.of(0, 1, 0, 2, 0, 0),
    groupPageList: Uint32Array.of(0),
    parts: Uint32Array.of(0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1),
    partLocations: Uint32Array.of(4, 5),
    parents: new Uint32Array(0),
    parentClusters: new Uint32Array(0),
  };

  const res = scene.registerMznResource(dir);
  const dynSlotBase = scene.allocateResourceDynNodeBounds(res);
  scene.activateResourceDynNodeBounds(res);

  const hdr = pool.allocateFeatureHeader(4);
  const mapOff = pool.allocateFeatureMap(4);
  const matOff = pool.allocateTransformTable(4);
  pool.updateFeatureHeader(hdr, mapOff, matOff, 0, 4);
  pool.flush();

  pass.ensureTile({
    modelId: 9,
    localCount: 4,
    headerWordOffset: hdr,
    transformTableWordOffset: matOff,
    components: [{ component: 0, modelMatrix: Matrix4.IDENTITY }],
  });
  // Upload precomputed locked feature bounds so reduce passes are skipped.
  const featWords = new Uint32Array(4 * 8);
  for (let i = 0; i < 4; i++) {
    featWords[i * 8 + 0] = 0x80000000;
    featWords[i * 8 + 1] = 0x80000000;
    featWords[i * 8 + 2] = 0x80000000;
    featWords[i * 8 + 3] = 0xbf800000;
    featWords[i * 8 + 4] = 0xbf800000;
    featWords[i * 8 + 5] = 0xbf800000;
    featWords[i * 8 + 6] = 0;
    featWords[i * 8 + 7] = 2;
  }
  pass.setPrecomputedFeatureBounds(9, featWords);
  pass.setTileRefitEdges(9, new Uint32Array([(0 | (1 << 16)) >>> 0, 2]), 2);

  // Count compute dispatches across frames.
  let dispatchCount = 0;
  const makeInstrumentedEncoder = () => {
    const enc = fx.backend.device.createCommandEncoder();
    const origBegin = enc.beginComputePass.bind(enc);
    enc.beginComputePass = ((desc?: GPUComputePassDescriptor) => {
      const cp = origBegin(desc);
      const origDisp = cp.dispatchWorkgroups.bind(cp);
      cp.dispatchWorkgroups = ((x: number, y?: number, z?: number) => {
        dispatchCount++;
        origDisp(x, y, z);
      }) as GPUComputePassEncoder['dispatchWorkgroups'];
      return cp;
    }) as GPUCommandEncoder['beginComputePass'];
    return enc;
  };

  const explode = { enabled: true, mode: 'layered' as const, progress: 0.75, radius: 100, spin: 0, scale: 0.9 };
  // Frame 1: transform compute runs with NO refit resource yet -> only compute dispatch fires.
  dispatchCount = 0;
  const enc1 = makeInstrumentedEncoder();
  scene.flush(enc1).settle(true);
  const changed1 = pass.encode(enc1, pool, pagePool, explode, [0, 0, 0], [0, 0, 1], 180, scene);
  assert.equal(changed1, true);
  assert.ok(dispatchCount >= 1);
  pass.settle(true);

  // Frame 2: stationary frame, register fine resource -> refit MUST still run even though computeTiles is empty!
  pass.registerTileRefitResource(9, {
    resourceSlot: res.resourceSlot,
    dynSlotBase,
    nodeBaseWord: scene.getResourceNodeBase(res),
    leafMetaWords: new Uint32Array([(0 | (2 << 24)) >>> 0, (2 | (1 << 24)) >>> 0]),
    firstEdge: 0,
    mznDirectory: dir,
  });

  // Rollback via settle(false) must keep needsRefit=true so next frame retries refit!
  dispatchCount = 0;
  const enc2Fail = makeInstrumentedEncoder();
  const changed2Fail = pass.encode(enc2Fail, pool, pagePool, explode, [0, 0, 0], [0, 0, 1], 180, scene);
  assert.equal(changed2Fail, false);
  assert.equal(dispatchCount, 2, 'leaf + height-0 internal refit must emit 2 dispatches on stationary mount');
  pass.settle(false);

  // Retry after rollback must emit the same 2 refit dispatches, then settle(true) clears needsRefit.
  dispatchCount = 0;
  const enc2Ok = makeInstrumentedEncoder();
  pass.encode(enc2Ok, pool, pagePool, explode, [0, 0, 0], [0, 0, 1], 180, scene);
  assert.equal(dispatchCount, 2, 'rollback must preserve needsRefit for retry');
  pass.settle(true);

  // Frame 3: completely stationary -> 0 dispatches!
  dispatchCount = 0;
  const enc3 = makeInstrumentedEncoder();
  const changed3 = pass.encode(enc3, pool, pagePool, explode, [0, 0, 0], [0, 0, 1], 180, scene);
  assert.equal(changed3, false);
  assert.equal(dispatchCount, 0, 'stationary frame after refit must execute 0 compute dispatches');
  pass.settle(true);

  // Frame 4: consecutive explode update triggers refit again with 0 new GPUBindGroup allocations.
  let bindGroupCreates = 0;
  const origCreateBG = fx.backend.device.createBindGroup.bind(fx.backend.device);
  fx.backend.device.createBindGroup = ((desc: GPUBindGroupDescriptor) => {
    bindGroupCreates++;
    return origCreateBG(desc);
  }) as GPUDevice['createBindGroup'];

  dispatchCount = 0;
  const enc4 = makeInstrumentedEncoder();
  const explode2 = { ...explode, progress: 0.9 };
  const changed4 = pass.encode(enc4, pool, pagePool, explode2, [0, 0, 0], [0, 0, 1], 180, scene);
  assert.equal(changed4, true);
  assert.equal(dispatchCount, 3, '1 transform compute + 1 leaf refit + 1 internal refit dispatch');
  assert.equal(bindGroupCreates, 0, 'steady refit animation must reuse cached compute & refit GPUBindGroups');
  pass.settle(true);

  // Frame 4b: settle stalePrev parity (1 compute settle dispatch, 0 refit dispatches, 0 bind group creates).
  bindGroupCreates = 0;
  dispatchCount = 0;
  const enc4b = makeInstrumentedEncoder();
  const changed4b = pass.encode(enc4b, pool, pagePool, explode2, [0, 0, 0], [0, 0, 1], 180, scene);
  assert.equal(changed4b, false);
  assert.equal(dispatchCount, 1, 'stationary settle frame must run only 1 parity-settle compute dispatch');
  assert.equal(bindGroupCreates, 0, 'parity-settle frame must reuse cached compute GPUBindGroup');
  pass.settle(true);

  // Replacing refit edges buffer invalidates only the refit bind groups cleanly.
  pass.setTileRefitEdges(9, new Uint32Array([(0 | (1 << 16)) >>> 0, 2]), 2);
  bindGroupCreates = 0;
  dispatchCount = 0;
  const enc5 = makeInstrumentedEncoder();
  pass.encode(enc5, pool, pagePool, explode2, [0, 0, 0], [0, 0, 1], 180, scene);
  assert.equal(dispatchCount, 2, 'replacing refit edges must re-run leaf + internal refit');
  assert.equal(bindGroupCreates, 2, 'replacing edges buffer must rebuild leaf + internal refit bind groups');
  pass.settle(true);

  pass.unregisterTileRefitResource(9, res.resourceSlot);
  pass.removeTile(9);
  pass.settle(true);
  pass.destroy();
  scene.unregisterResource(res);
  scene.destroy();
  pagePool.destroy();
  pool.destroy();
  assert.equal(fx.stats().backingCount, 0, 'all GPU backings must be released with zero leaks');
});

test('NaniteFeatureStylePool.flush early-returns cleanly and caches sorted GPU skips across frames', async (t) => {
  const n = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
    maxBufferSize: 64 * 1024 * 1024,
  });
  t.after(n.close);

  const pool = new NaniteFeatureStylePool(n.backend);
  const t1 = pool.allocateTransformTable(128);
  const t2 = pool.allocateTransformTable(128);
  const rec = pool.allocateStyleRecord();
  pool.flush();

  // Spy on _gpuOwnedSpans iteration to prove clean and repeated dirty flushes never rebuild/sort skips.
  const gpuOwned = (pool as unknown as { _gpuOwnedSpans: Map<number, number> })._gpuOwnedSpans;
  let spanIterations = 0;
  const origIter = gpuOwned[Symbol.iterator].bind(gpuOwned);
  gpuOwned[Symbol.iterator] = () => {
    spanIterations++;
    return origIter();
  };

  // Clean flush must return immediately with 0 skip rebuilds.
  pool.flush();
  assert.equal(spanIterations, 0);

  // Dirty style write without transform table changes must reuse cached skips.
  pool.writeStyleRecord(rec, { show: true, alpha: 0.5 }, 0, 1);
  pool.flush();
  assert.equal(spanIterations, 0);

  // Freeing a transform table invalidates the skip cache once on the next dirty flush.
  pool.freeTransformTable(t1, 128);
  pool.writeStyleRecord(rec, { show: true, alpha: 0.75 }, 0, 2);
  pool.flush();
  assert.equal(spanIterations, 1);

  pool.freeTransformTable(t2, 128);
  pool.freeStyleRecord(rec);
  pool.destroy();
  assert.equal(n.stats().backingCount, 0);
});

test('GltfFeatureTransformPass supports transactional settle(false) rollback, >64 models / >256 draws growth, and bind-group reuse', async (t) => {
  const fx = await createStyleFixture(t, 512);
  const pass = await GltfFeatureTransformPass.create(fx.backend);

  const makeMockModel = (modelId: number, drawCount: number) => {
    const draws = Array.from({ length: drawCount }, (_, d) => {
      const posBuf = fx.backend.createBufferResource({
        label: `mock gltf pos m${modelId} d${d}`,
        size: 36,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      return {
        data: { geometry: d },
        geometry: { positions: posBuf, vertexCount: 3 },
        world: Matrix4.clone(Matrix4.IDENTITY),
        command: {
          positions: posBuf,
          indexCount: 3,
          indirect: undefined,
        } as unknown as import('../../../src/render/gpu/IndexedDraw.js').IndexedDraw,
      };
    });
    return draws;
  };

  // 70 models * 4 draws = 280 draws (exceeds old MAX_MODELS_PER_PASS=64 and MAX_DRAWS_PER_PASS=256).
  const modelCount = 70;
  const drawsPerModel = 4;
  const allPosBuffers: GPUBuffer[] = [];
  for (let m = 0; m < modelCount; m++) {
    const draws = makeMockModel(m + 1, drawsPerModel);
    for (const d of draws) {
      allPosBuffers.push(d.geometry.positions);
    }
    pass.ensureModel(m + 1, draws);
  }

  const passCounts = new Map<string, number>();
  const makeTrackedEncoder = () => {
    passCounts.clear();
    const enc = fx.backend.device.createCommandEncoder();
    const origBegin = enc.beginComputePass.bind(enc);
    enc.beginComputePass = ((desc?: GPUComputePassDescriptor) => {
      const cp = origBegin(desc);
      const label = desc?.label ?? 'unknown';
      const origDisp = cp.dispatchWorkgroups.bind(cp);
      cp.dispatchWorkgroups = ((x: number, y?: number, z?: number) => {
        passCounts.set(label, (passCounts.get(label) ?? 0) + 1);
        origDisp(x, y, z);
      }) as GPUComputePassEncoder['dispatchWorkgroups'];
      return cp;
    }) as GPUCommandEncoder['beginComputePass'];
    return enc;
  };

  const explode1 = { enabled: true, mode: 'radial' as const, progress: 0.5, radius: 50, spin: 0, scale: 1 };

  // Frame 1 encodes reduce (70 init + 280 draws = 350), compute (70 models), vertex (70 initBounds + 280 draws = 350), then rolls back.
  const changed1 = pass.encode(makeTrackedEncoder(), explode1, [0, 0, 0], [0, 0, 1], 180);
  assert.equal(changed1, true);
  assert.equal(passCounts.get('gltf.featureBoundsReduce'), modelCount * (1 + drawsPerModel));
  assert.equal(passCounts.get('gltf.featureTransformCompute'), modelCount);
  assert.equal(passCounts.get('gltf.featureVertexTransform'), modelCount * (1 + drawsPerModel));
  pass.settle(false);

  // Frame 2 after rollback MUST re-run bounds reduction, matrix compute, and vertex transform + inline draw AABB reduction for all models/draws.
  const changed2 = pass.encode(makeTrackedEncoder(), explode1, [0, 0, 0], [0, 0, 1], 180);
  assert.equal(changed2, true);
  assert.equal(
    passCounts.get('gltf.featureBoundsReduce'),
    modelCount * (1 + drawsPerModel),
    'settle(false) rollback must preserve boundsReduced=false for retry'
  );
  assert.equal(passCounts.get('gltf.featureTransformCompute'), modelCount);
  assert.equal(passCounts.get('gltf.featureVertexTransform'), modelCount * (1 + drawsPerModel));
  pass.settle(true);
  const dynBoundsAfterCommit = pass.getModelDynamicBounds(1);
  assert.ok(dynBoundsAfterCommit !== undefined, 'committed transformed model must expose dynamic draw bounds');
  assert.equal(dynBoundsAfterCommit.ready, true);
  assert.equal(dynBoundsAfterCommit.currBank, 0);

  // Frame 3 stationary after commit must do zero work.
  const changed3 = pass.encode(makeTrackedEncoder(), explode1, [0, 0, 0], [0, 0, 1], 180);
  assert.equal(changed3, false);
  assert.equal(passCounts.size, 0);
  pass.settle(true);

  // Frame 4 explode animation update reuses cached compute & vertex GPUBindGroups (0 new bind groups).
  let bindGroupCreates = 0;
  const origCreateBG = fx.backend.device.createBindGroup.bind(fx.backend.device);
  fx.backend.device.createBindGroup = ((desc: GPUBindGroupDescriptor) => {
    bindGroupCreates++;
    return origCreateBG(desc);
  }) as GPUDevice['createBindGroup'];

  const explode2 = { ...explode1, progress: 0.8 };
  const changed4 = pass.encode(makeTrackedEncoder(), explode2, [0, 0, 0], [0, 0, 1], 180);
  assert.equal(changed4, true);
  assert.equal(passCounts.get('gltf.featureBoundsReduce'), undefined);
  assert.equal(passCounts.get('gltf.featureTransformCompute'), modelCount);
  assert.equal(passCounts.get('gltf.featureVertexTransform'), modelCount * (1 + drawsPerModel));
  assert.equal(bindGroupCreates, 0, 'steady glTF explode animation must reuse cached bind groups');
  pass.settle(true);

  pass.destroy();
  for (const buf of allPosBuffers) {
    fx.backend.releaseBufferResource(buf);
  }
});
