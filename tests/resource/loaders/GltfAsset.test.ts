import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { it } from 'node:test';
import { GltfAsset } from '../../../src/resource/loaders/GltfAsset.js';

/** Frozen original Box fixture is input, never a replacement loader or renderer. */
const box = JSON.parse(await readFile('tests/browser/gltfAsset/fixtures/Box.gltf', 'utf8'));
/** Encode external JSON input, preserving independent fixtures and production parsing. */
function bytes(value: unknown): ArrayBuffer {
  return new TextEncoder().encode(JSON.stringify(value)).buffer;
}
/** Obtain an independent original fixture for a single malformed/capability case. */
function fixture() {
  return structuredClone(box);
}
/** Decode the original external input buffer for tests of buffer ownership/layout. */
function originalBuffer(): ArrayBuffer {
  const data = Buffer.from(box.buffers[0].uri.split(',')[1], 'base64');
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
}
/** Build a separate valid GLB 2.0 fixture from standard header/chunk constants. */
function glb(document: unknown, binary: ArrayBuffer): ArrayBuffer {
  const json = new TextEncoder().encode(JSON.stringify(document));
  const jsonLength = Math.ceil(json.length / 4) * 4;
  const binLength = Math.ceil(binary.byteLength / 4) * 4;
  const out = new ArrayBuffer(28 + jsonLength + binLength);
  const view = new DataView(out);
  const data = new Uint8Array(out);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, out.byteLength, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  data.fill(32, 20, 20 + jsonLength);
  data.set(json, 20);
  view.setUint32(20 + jsonLength, binLength, true);
  view.setUint32(24 + jsonLength, 0x004e4942, true);
  data.set(new Uint8Array(binary), 28 + jsonLength);
  return out;
}

it('prepares the original Box positions, uint16 indices, base color and node hierarchy', () => {
  const parsed = GltfAsset.parse(bytes(box));
  const asset = parsed.prepare();
  assert.deepEqual(parsed.bufferUris, [box.buffers[0].uri]);
  assert.equal(asset.geometries.length, 1);
  assert.equal(asset.draws.length, 1);
  const geometry = asset.geometries[0]!;
  const draw = asset.draws[0]!;
  assert.equal(geometry.positions.length, 72);
  assert.ok(geometry.indices instanceof Uint16Array);
  assert.equal(geometry.indices.length, 36);
  assert.deepEqual([...geometry.positions.slice(0, 3)], [-0.5, -0.5, 0.5]);
  assert.deepEqual([...geometry.indices.slice(0, 6)], [0, 1, 2, 3, 2, 1]);
  assert.deepEqual(geometry.minimum, [-0.5, -0.5, -0.5]);
  assert.deepEqual(geometry.maximum, [0.5, 0.5, 0.5]);
  assert.deepEqual([...draw.matrix], box.nodes[0].matrix);
  assert.deepEqual(draw.color, box.materials[0].pbrMetallicRoughness.baseColorFactor);
  assert.equal(draw.geometry, 0);
  assert.equal(draw.doubleSided, false);
});
it('retains the original three-index triangle variant and material default', () => {
  const document = fixture();
  document.accessors[0].count = 3;
  delete document.meshes[0].primitives[0].material;
  const asset = GltfAsset.parse(bytes(document)).prepare();
  assert.equal(asset.geometries[0]!.indices.length, 3);
  assert.deepEqual(asset.draws[0]!.color, [1, 1, 1, 1]);
});
it('reads GLB 2.0 BIN and keeps supplied source bytes intact', () => {
  const document = fixture();
  delete document.buffers[0].uri;
  const source = glb(document, originalBuffer());
  const copy = source.slice(0);
  const asset = GltfAsset.parse(source).prepare();
  assert.equal(asset.geometries[0]!.indices.length, 36);
  assert.deepEqual(source, copy);
});
it('discovers external buffers and prepares from their actual bytes', () => {
  const document = fixture();
  document.buffers[0].uri = 'geometry.bin';
  const parsed = GltfAsset.parse(bytes(document));
  assert.deepEqual(parsed.bufferUris, ['geometry.bin']);
  assert.throws(() => parsed.prepare(), /buffer/i);
  const source = originalBuffer();
  const asset = parsed.prepare([source]);
  assert.equal(source.byteLength, 648);
  assert.equal(asset.geometries[0]!.positions.length, 72);
  assert.throws(() => parsed.prepare([source.slice(0, 20)]), /buffer|length/i);
});
it('packs strided positions with accessor offsets once and admits uint32 indices', () => {
  const document = fixture();
  const buffer = new ArrayBuffer(60);
  const view = new DataView(buffer);
  for (const [i, position] of [
    [0, [0, 0, 0]],
    [1, [1, 0, 0]],
    [2, [0, 1, 0]],
  ] as const) {
    for (let axis = 0; axis < 3; axis++) {
      view.setFloat32(i * 16 + axis * 4, position[axis]!, true);
    }
  }
  for (let index = 0; index < 3; index++) {
    view.setUint32(48 + index * 4, index, true);
  }
  document.buffers = [{ byteLength: 60, uri: 'geometry.bin' }];
  document.bufferViews = [
    { buffer: 0, byteLength: 48, byteStride: 16 },
    { buffer: 0, byteOffset: 48, byteLength: 12 },
  ];
  document.accessors = [
    { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
    { bufferView: 1, componentType: 5125, count: 3, type: 'SCALAR' },
  ];
  document.meshes[0].primitives[0].attributes = { POSITION: 0 };
  document.meshes[0].primitives[0].indices = 1;
  const asset = GltfAsset.parse(bytes(document)).prepare([buffer]);
  assert.deepEqual([...asset.geometries[0]!.positions], [0, 0, 0, 1, 0, 0, 0, 1, 0]);
  assert.ok(asset.geometries[0]!.indices instanceof Uint32Array);
  assert.deepEqual([...asset.geometries[0]!.indices], [0, 1, 2]);
});
it('prepares node TRS and repeated mesh instances without duplicating geometry', () => {
  const document = fixture();
  document.nodes = [
    { translation: [10, 20, 30], children: [1, 2] },
    { mesh: 0, translation: [1, 2, 3] },
    { mesh: 0, scale: [2, 2, 2] },
  ];
  const asset = GltfAsset.parse(bytes(document)).prepare();
  assert.equal(asset.geometries.length, 1);
  assert.equal(asset.draws.length, 2);
  assert.deepEqual([...asset.draws[0]!.matrix].slice(12, 15), [11, 22, 33]);
  assert.deepEqual([...asset.draws[1]!.matrix].slice(12, 15), [10, 20, 30]);
  assert.equal(asset.draws[1]!.matrix[0], 2);
});
it('retains original opaque admission and rejects the original BLEND gate', () => {
  for (const alphaMode of ['BLEND', 'MASK']) {
    const document = fixture();
    document.materials[0].alphaMode = alphaMode;
    assert.throws(() => GltfAsset.parse(bytes(document)), /opaque|transparent|baseColor/i);
  }
  const document = fixture();
  document.materials[0].doubleSided = true;
  assert.equal(GltfAsset.parse(bytes(document)).prepare().draws[0]!.doubleSided, true);
});
it('rejects original unsupported images, deformation and extension capabilities', () => {
  for (const [field, value] of [
    ['images', [{}]],
    ['skins', [{}]],
    ['animations', [{}]],
    ['extensionsUsed', ['KHR_materials_unlit']],
    ['extensionsRequired', ['KHR_materials_unlit']],
    ['extensions', {}],
  ] as const) {
    const document = fixture();
    document[field] = value;
    assert.throws(() => GltfAsset.parse(bytes(document)), /support|extension|static/i);
  }
  for (const field of ['skin', 'weights', 'extensions']) {
    const document = fixture();
    document.nodes[1][field] = field === 'skin' ? 0 : {};
    assert.throws(() => GltfAsset.parse(bytes(document)), /support|deform|static|extension/i);
  }
});
it('rejects unsupported material textures, primitive deformation and geometry modes', () => {
  for (const field of ['normalTexture', 'occlusionTexture', 'emissiveTexture', 'extensions']) {
    const document = fixture();
    document.materials[0][field] = {};
    assert.throws(() => GltfAsset.parse(bytes(document)), /texture|support|baseColor|extension/i);
  }
  for (const field of ['baseColorTexture', 'metallicRoughnessTexture']) {
    const document = fixture();
    document.materials[0].pbrMetallicRoughness[field] = {};
    assert.throws(() => GltfAsset.parse(bytes(document)), /texture|support|baseColor/i);
  }
  for (const field of ['targets', 'extensions']) {
    const document = fixture();
    document.meshes[0].primitives[0][field] = {};
    assert.throws(() => GltfAsset.parse(bytes(document)), /support|triangle|extension/i);
  }
  const document = fixture();
  document.meshes[0].primitives[0].mode = 1;
  assert.throws(() => GltfAsset.parse(bytes(document)), /triangle/i);
});
it('rejects unsupported accessor representations and missing declared position bounds', () => {
  for (const change of [
    { componentType: 5123 },
    { type: 'VEC2' },
    { sparse: {} },
    { min: undefined },
    { max: undefined },
    { normalized: true },
  ]) {
    const document = fixture();
    Object.assign(document.accessors[2], change);
    assert.throws(() => GltfAsset.parse(bytes(document)), /position|FLOAT|bounds|support/i);
  }
  for (const componentType of [5120, 5121, 5122, 5126]) {
    const document = fixture();
    document.accessors[0].componentType = componentType;
    assert.throws(() => GltfAsset.parse(bytes(document)), /index|indices|support/i);
  }
});
it('checks binary ranges and actual index values before geometry publication', () => {
  const range = fixture();
  range.accessors[2].count = 100;
  assert.throws(() => GltfAsset.parse(bytes(range)).prepare(), /range|bounds|length/i);
  const document = fixture();
  document.buffers[0].uri = 'geometry.bin';
  const invalid = originalBuffer();
  new DataView(invalid).setUint16(576, 24, true);
  assert.throws(() => GltfAsset.parse(bytes(document)).prepare([invalid]), /index|indices|vertex/i);
  const badPosition = originalBuffer();
  new DataView(badPosition).setFloat32(288, NaN, true);
  assert.throws(() => GltfAsset.parse(bytes(document)).prepare([badPosition]), /finite|position/i);
});
it('rejects cyclic/multiple-parent node graphs and invalid references', () => {
  const cycle = fixture();
  cycle.nodes[1].children = [0];
  assert.throws(() => GltfAsset.parse(bytes(cycle)), /cycle|parent|tree/i);
  const parent = fixture();
  parent.nodes[0].children = [1, 1];
  assert.throws(() => GltfAsset.parse(bytes(parent)), /parent|tree|duplicate/i);
  const document = fixture();
  document.nodes[1].mesh = 5;
  assert.throws(() => GltfAsset.parse(bytes(document)), /mesh|reference|index/i);
});
it('rejects malformed JSON, non-2.0 assets and invalid GLB headers', () => {
  for (const value of [null, {}, [], { asset: { version: '1.0' } }, { asset: { version: '2.1' } }]) {
    assert.throws(() => GltfAsset.parse(bytes(value)));
  }
  const bad = glb(fixture(), originalBuffer());
  new DataView(bad).setUint32(8, bad.byteLength + 4, true);
  assert.throws(() => GltfAsset.parse(bad), /GLB|length/i);
  const version = glb(fixture(), originalBuffer());
  new DataView(version).setUint32(4, 1, true);
  assert.throws(() => GltfAsset.parse(version), /GLB|version/i);
  assert.throws(() => GltfAsset.parse(new TextEncoder().encode('{').buffer));
});
it('uses accessor caches for shared position/index data and returns detached numeric output', () => {
  const document = fixture();
  document.meshes[0].primitives.push(structuredClone(document.meshes[0].primitives[0]));
  const parsed = GltfAsset.parse(bytes(document));
  const first = parsed.prepare();
  const second = parsed.prepare();
  assert.equal(first.draws.length, 2);
  assert.equal(first.geometries[0]!.positions, first.geometries[1]!.positions);
  assert.equal(first.geometries[0]!.indices, first.geometries[1]!.indices);
  assert.notEqual(first.geometries[0]!.positions, second.geometries[0]!.positions);
});
it('handles a deep valid node tree iteratively and rejects missing primitive arrays', () => {
  const document = fixture();
  document.nodes = Array.from({ length: 4096 }, (_, index) =>
    index === 4095 ? { mesh: 0 } : { children: [index + 1] }
  );
  const asset = GltfAsset.parse(bytes(document)).prepare();
  assert.equal(asset.draws.length, 1);
  assert.equal(asset.geometries[0]!.positions.length, 72);
  for (const primitives of [undefined, [], {}]) {
    const invalid = fixture();
    invalid.meshes[0].primitives = primitives;
    assert.throws(() => GltfAsset.parse(bytes(invalid)), /primitive/i);
  }
});
it('rejects hierarchy arithmetic overflow before publishing a numeric model matrix', () => {
  const document = fixture();
  document.nodes = [
    { scale: [1e200, 1e200, 1e200], children: [1] },
    { mesh: 0, scale: [1e200, 1e200, 1e200] },
  ];
  assert.throws(() => GltfAsset.parse(bytes(document)).prepare(), /matrix.*finite/i);
});
it('requires only the buffers referenced by active geometry, excluding unused attributes/assets', () => {
  const document = fixture();
  document.buffers.push({ byteLength: 4, uri: 'unused.bin' });
  const parsed = GltfAsset.parse(bytes(document));
  assert.deepEqual(parsed.requiredBuffers, [0]);
  assert.equal(parsed.prepare().draws.length, 1);
});
