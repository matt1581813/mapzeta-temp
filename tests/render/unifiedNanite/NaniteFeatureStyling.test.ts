import assert from 'node:assert/strict';
import test from 'node:test';
import { OutlineGroupRegistry } from '../../../src/render/features/model/OutlineGroupRegistry.js';
import { GltfStyleController, type GltfStyledDrawHost } from '../../../src/render/features/model/GltfStyleController.js';
import {
  NANITE_STYLE_FLAG_ALPHA_ZERO,
  NANITE_STYLE_FLAG_HAS_COLOR,
  NANITE_STYLE_FLAG_HAS_HIGHLIGHT,
  NANITE_STYLE_FLAG_HIDDEN,
  NANITE_STYLE_FLAG_OUTLINE,
  NANITE_STYLE_FLAG_OUTLINE_XRAY,
  NANITE_STYLE_FLAG_TRANSLUCENT,
  NaniteFeatureStylePool,
} from '../../../src/render/features/virtualGeometry/unified/NaniteFeatureStylePool.js';
import { SelectionOutlinePass } from '../../../src/render/features/postProcess/SelectionOutlinePass.js';
import { readModelFeatureStyleEntries } from '../../../src/shared/protocol/ModelStyleProtocol.js';
import { createNativeGeometryBackingFixture } from '../nativeGeometryBackingFixture.js';

async function createStyleFixture(t: test.TestContext) {
  const fixture = await createNativeGeometryBackingFixture({
    managerOptions: { budgetBytes: 64 * 1024 * 1024, maximumBackings: 64 },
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
