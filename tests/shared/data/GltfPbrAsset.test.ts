import assert from 'node:assert/strict';
import test from 'node:test';
import { parseGltfPbrAsset, unpackGltfPbrContainer } from '../../../src/shared/data/GltfPbrAsset.js';
import {
  readModelCreateConfiguration,
  readModelOptions,
} from '../../../src/shared/protocol/ModelProtocol.js';

function buildMinimalTexturedGlb(): ArrayBuffer {
  // Single textured triangle: 3 vertices (positions 36B + uvs 24B + indices 6B padded to 8B = 68B) + 4B embedded fake KTX2
  const bin = new ArrayBuffer(72);
  const f32 = new Float32Array(bin, 0, 15);
  // Positions
  f32.set([0, 0, 0, 1, 0, 0, 0, 1, 0], 0);
  // UVs
  f32.set([0, 0, 1, 0, 0, 1], 9);
  const u16 = new Uint16Array(bin, 60, 3);
  u16.set([0, 1, 2]);
  const emb = new Uint8Array(bin, 68, 4);
  emb.set([0xab, 0x4b, 0x54, 0x58]);

  const doc = {
    asset: { version: '2.0' },
    buffers: [{ byteLength: 72 }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 24 },
      { buffer: 0, byteOffset: 60, byteLength: 6 },
      { buffer: 0, byteOffset: 68, byteLength: 4 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC2' },
      { bufferView: 2, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
    images: [
      { bufferView: 3, mimeType: 'image/ktx2' },
      { uri: 'textures/wall_arm.dds.zst' },
      { uri: 'textures/wall_nor.webp', mimeType: 'image/webp' },
    ],
    textures: [
      { extensions: { KHR_texture_basisu: { source: 0 } } },
      { source: 1 },
      { extensions: { EXT_texture_webp: { source: 2 } } },
    ],
    materials: [
      {
        name: 'brick_wall',
        doubleSided: true,
        pbrMetallicRoughness: {
          baseColorFactor: [0.9, 0.8, 0.7, 1.0],
          roughnessFactor: 0.75,
          metallicFactor: 0.1,
          baseColorTexture: { index: 0 },
          metallicRoughnessTexture: { index: 1 },
        },
        normalTexture: { index: 2, scale: 1.2 },
        extensions: {
          MZ_texture_ntc: { uri: 'textures/brick.ntc', mode: 'sample' },
          MZ_texture_jpeg_block: { mipUris: ['textures/brick_m0.jpg', 'textures/brick_m1.jpg'] },
        },
      },
    ],
    meshes: [
      {
        primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 }],
      },
    ],
    nodes: [{ mesh: 0, translation: [2, 3, 4] }],
    scenes: [{ nodes: [0] }],
    scene: 0,
  };

  const jsonBytes = new TextEncoder().encode(JSON.stringify(doc));
  const jsonPad = Math.ceil(jsonBytes.length / 4) * 4;
  const binPad = Math.ceil(bin.byteLength / 4) * 4;
  const glb = new ArrayBuffer(28 + jsonPad + binPad);
  const dv = new DataView(glb);
  const u8 = new Uint8Array(glb);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, glb.byteLength, true);
  dv.setUint32(12, jsonPad, true);
  dv.setUint32(16, 0x4e4f534a, true);
  u8.fill(0x20, 20, 20 + jsonPad);
  u8.set(jsonBytes, 20);
  dv.setUint32(20 + jsonPad, binPad, true);
  dv.setUint32(24 + jsonPad, 0x004e4942, true);
  u8.set(new Uint8Array(bin), 28 + jsonPad);
  return glb;
}

test('parseGltfPbrAsset parses KHR_texture_basisu, EXT_texture_webp, MZ_texture_ntc, MZ_texture_jpeg_block and computes normals/tangents', () => {
  const glb = buildMinimalTexturedGlb();
  const unpacked = unpackGltfPbrContainer(glb);
  const model = parseGltfPbrAsset(unpacked);

  assert.equal(model.images.length, 3);
  assert.equal(model.images[0]!.embeddedBytes?.byteLength, 4);
  assert.equal(model.materials.length, 1);

  const mat = model.materials[0]!;
  assert.equal(mat.name, 'brick_wall');
  assert.equal(mat.albedo?.isBasisKtx2, true);
  assert.equal(mat.arm?.uri, 'textures/wall_arm.dds.zst');
  assert.equal(mat.normal?.isWebp, true);
  assert.equal(mat.ntc?.uri, 'textures/brick.ntc');
  assert.equal(mat.ntc?.mode, 'sample');
  assert.deepEqual(mat.jpegBlock?.mipUris, ['textures/brick_m0.jpg', 'textures/brick_m1.jpg']);

  assert.equal(model.geometries.length, 1);
  const geom = model.geometries[0]!;
  assert.equal(geom.vertexCount, 3);
  assert.equal(geom.normalsAndTangents.length, 21);
  // Auto-computed normal on XY plane triangle is +Z (0, 0, 1)
  assert.ok(Math.abs(geom.normalsAndTangents[2]! - 1) < 1e-5);
  // Auto-computed tangent aligns with +X (1, 0, 0, ±1)
  assert.ok(Math.abs(geom.normalsAndTangents[3]! - 1) < 1e-5);

  assert.equal(model.draws.length, 1);
  assert.deepEqual([...model.draws[0]!.worldMatrix].slice(12, 15), [2, 3, 4]);
  assert.deepEqual(model.minimum, [2, 3, 4]);
  assert.deepEqual(model.maximum, [3, 4, 4]);
});

test('ModelProtocol admits type gltfPbr with textureMode and materialOverrides', () => {
  const parsed = readModelOptions({
    url: 'https://example.test/factory.glb',
    type: 'gltfPbr',
    gltfPbr: {
      textureMode: 'ktx2',
      preferCompactBc1: true,
      materialOverrides: [
        {
          materialName: 'brick',
          codec: 'ntc-sample',
          ntcUrl: 'https://example.test/brick.ntc',
        },
        {
          materialName: '*',
          codec: 'jpeg-block',
          jpegMipUrls: ['https://example.test/m0.jpg', 'https://example.test/m1.jpg'],
        },
      ],
    },
  });
  const cfg = readModelCreateConfiguration(parsed.configuration);
  assert.equal(cfg.type, 'gltfPbr');
  assert.equal(cfg.gltfPbr?.textureMode, 'ktx2');
  assert.equal(cfg.gltfPbr?.preferCompactBc1, true);
  assert.equal(cfg.gltfPbr?.materialOverrides?.length, 2);
  assert.equal(cfg.gltfPbr?.materialOverrides?.[0]?.codec, 'ntc-sample');
  assert.equal(cfg.gltfPbr?.materialOverrides?.[1]?.jpegMipUrls?.length, 2);

  assert.throws(
    () => readModelOptions({ url: 'https://example.test/a.glb', type: 'gltf', gltfPbr: {} }),
    /gltfPbr/i
  );
});
