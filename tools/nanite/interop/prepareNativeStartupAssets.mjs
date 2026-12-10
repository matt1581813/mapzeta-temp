import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { MeshoptDecoder } from '../../../src/resource/codecs/meshopt/meshopt_decoder.mjs';
import { shareNativeCatalogGeometry } from './shareNativeCatalogGeometry.mjs';
import { writeNativeViewerManifest } from './writeNativeViewerManifest.mjs';

const project = fileURLToPath(new URL('../../../', import.meta.url));
const asBytes = (value) => Buffer.from(value.buffer, value.byteOffset, value.byteLength);

async function _codec() {
  const bundle = await build({
    stdin: {
      contents: [
        "export * from './src/shared/nanite/NativePreparedRoots.ts';",
        "export * from './src/shared/nanite/NativeRootCatalogLayout.ts';",
        "export * from './src/shared/nanite/NativeLodBinaryDirectory.ts';",
        "export { readNativeLodDirectory } from './src/shared/nanite/NativeLodDirectory.ts';",
        "export { readNativeStreamRequest } from './src/shared/nanite/NativeStream.ts';",
        "export { readMeshoptGpuMetadata } from './src/shared/data/MeshoptGpuData.ts';",
        "export { readMeshoptGeometryRequest } from './src/shared/data/MeshoptGeometry.ts';",
        "export { NativeLodState } from './src/render/features/virtualGeometry/NativeLodState.ts';",
        "export { prepareNativeGpuLod, bakeNativeGpuLodTopology } from './src/render/features/virtualGeometry/prepareNativeGpuLod.ts';",
        "export { Cartesian3, Matrix4 } from '@cesium/core';",
        "export { NativeRootCatalog } from './src/resource/loaders/nanite/NativeRootCatalog.ts';",
      ].join('\n'),
      resolveDir: project,
      loader: 'ts',
    },
    bundle: true, write: false, platform: 'node', format: 'esm',
  });
  return import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
}

async function _readStored(routes, block) {
  const url = new URL(block.url);
  const offset = block.storedByteOffset ?? 0;
  const route = routes.get(url.pathname + url.search + '|' + (block.storedByteOffset ?? ''));
  assert.ok(route, 'Missing source asset route ' + url.pathname);
  assert.equal(route.storedByteLength, block.storedByteLength);
  const file = await open(route.file, 'r');
  try {
    const bytes = new Uint8Array(block.storedByteLength);
    assert.equal((await file.read(bytes, 0, bytes.length, offset)).bytesRead, bytes.length, route.file);
    return bytes;
  } finally {
    await file.close();
  }
}

/** Match the production metadata codec framing and original content identity. */
async function _decodeBlock(routes, block, kind = 'words') {
  const encoded = await _readStored(routes, block);
  let decoded;
  if (kind === 'metadata' && encoded[0] === 0x1f && encoded[1] === 0x8b) {
    decoded = new Uint8Array(gunzipSync(encoded, { maxOutputLength: block.byteLength }));
  } else {
    decoded = new Uint8Array(block.byteLength);
    if (kind === 'indices') {
      MeshoptDecoder.decodeIndexSequence(decoded, decoded.length / 4, 4, encoded);
    } else {
      const stride = kind === 'positions' ? 12 : 4;
      MeshoptDecoder.decodeVertexBuffer(decoded, decoded.length / stride, stride, encoded);
    }
  }
  assert.equal(decoded.byteLength, block.byteLength, block.url);
  return decoded;
}

function _compareDirectories(original, packed, id) {
  const pages = packed.pages.map((page) => {
    const clusters = [];
    for (let offset = 0; offset < page.clusters.length; offset += 5) {
      const vertices = page.clusters[offset];
      const triangles = page.clusters[offset + 1];
      const flags = page.clusters[offset + 2];
      const vertexBase = page.clusters[offset + 3];
      const indexBase = page.clusters[offset + 4];
      clusters.push({ vertices, triangles, flags, vertexBase, indexBase });
    }
    return { ...page, clusters };
  });
  const normalize = (_, value) => value instanceof Uint32Array ? Array.from(value) : value;
  assert.deepEqual(
    JSON.parse(JSON.stringify({ ...packed, pages }, normalize)),
    JSON.parse(JSON.stringify(original, normalize)),
    'Packed LOD directory differs at ' + id
  );
}

/** Bind the same admitted block descriptions to contiguous ordinals in the compact MZCT table. */
function _encodeCatalog(codec, source, origin) {
  const resources = [], pages = [], blocks = [], dependencies = [];
  const urls = new Map();
  function add(block) {
    const url = new URL(block.url);
    assert.equal(url.origin, origin);
    const path = url.pathname + url.search;
    let urlIndex = urls.get(path);
    if (urlIndex === undefined) {
      urlIndex = urls.size;
      urls.set(path, urlIndex);
    }
    const offset = block.storedByteOffset ?? 0;
    const length = block.containerByteLength ?? block.storedByteLength;
    assert.ok(offset <= 0xffffffff && length <= 0xffffffff);
    const blockIndex = blocks.length / codec.nativeRootCatalogBlockWords;
    blocks.push(urlIndex, block.byteLength, block.storedByteLength, offset, length, 0, 0);
    return blockIndex;
  }
  let pageCount = 0;
  for (const { directory, geometry } of source) {
    resources.push(add(directory), pageCount, geometry.pageCount);
    for (let page = 0; page < geometry.pageCount; page++) {
      const detail = page === 0 ? undefined : geometry.details[page - 1];
      const block = detail ?? geometry.root;
      const gpu = geometry.gpuPages[page];
      const parents = detail?.dependencyPageIndices ?? [];
      pages.push(add(block), add(gpu.metadata), add(gpu.source), detail?.paddedByteLength ?? block.byteLength,
        dependencies.length, parents.length);
      dependencies.push(...parents);
      pageCount++;
    }
  }
  const paths = Buffer.from([...urls.keys()].join('\n'));
  const header = new Uint32Array([
    codec.nativeRootCatalogMagic, codec.nativeRootCatalogVersion, source.length, pageCount,
    blocks.length / codec.nativeRootCatalogBlockWords, dependencies.length, urls.size, paths.length,
  ]);
  const bytes = new Uint8Array(Buffer.concat([
    asBytes(header), asBytes(new Uint32Array(resources)), asBytes(new Uint32Array(pages)),
    asBytes(new Uint32Array(blocks)), asBytes(new Uint32Array(dependencies)), paths,
  ]));
  assert.ok(bytes.byteLength <= codec.nativeRootCatalogMaxBytes, 'Native startup catalog exceeds 16 MiB.');
  const key = randomUUID();
  const parsed = new codec.NativeRootCatalog(bytes.buffer, origin, key);
  for (let ordinal = 0; ordinal < source.length; ordinal++) {
    assert.deepEqual(codec.readNativeStreamRequest(parsed.read(ordinal)), source[ordinal]);
  }
  return { bytes, key };
}

/** Bake one root and check the actual encoded root body, its directory and its GPU installation tables. */
async function _bakeRoot(codec, routes, input, ordinal, storage, verificationMatrix, placements) {
  const raw = await _decodeBlock(routes, input.directory);
  const legacy = codec.readNativeLodDirectory(JSON.parse(new TextDecoder().decode(raw)));
  const directory = codec.encodeNativeLodBinaryDirectory(legacy);
  const packed = codec.readNativeLodBinaryDirectory(directory);
  _compareDirectories(legacy, packed, input.directory.url);
  assert.ok(directory.byteLength <= 1048576);
  assert.equal(packed.pages.length, input.geometry.pageCount);

  const { root, gpuPages } = input.geometry;
  const canonical = await _decodeBlock(routes, root);
  const gpu = gpuPages[0];
  const metadata = codec.readMeshoptGpuMetadata(
    (await _decodeBlock(routes, gpu.metadata, 'metadata')).buffer, gpu.source.byteLength, root
  );
  const encoded = await _readStored(routes, gpu.source);
  const page = packed.pages[0];
  assert.equal(metadata.encoding.mode, 'vertex');
  assert.equal(metadata.encoding.stride, 4);
  assert.equal(metadata.role, 0);
  assert.equal(metadata.pageIndex, 0);
  assert.equal(metadata.vertexBase, page.vertexBase);
  assert.equal(metadata.indexBase, page.indexBase);
  assert.equal(metadata.vertexCount, page.vertexCount);
  assert.equal(metadata.triangleCount, page.triangleCount);
  assert.equal(metadata.clusterCount * 5, page.clusters.length);
  assert.equal(metadata.parameters.length, metadata.clusterCount * 64 + metadata.vertexCount);
  let offset = 0;
  for (const chunk of metadata.encoding.chunks) {
    const decoded = new Uint8Array(chunk.paddedByteLength);
    const source = new Uint8Array(encoded.buffer, chunk.byteOffset, chunk.storedByteLength);
    MeshoptDecoder.decodeVertexBuffer(decoded, decoded.length / 4, 4, source);
    assert.equal(Buffer.compare(
      decoded.subarray(0, chunk.byteLength), canonical.subarray(offset, offset + chunk.byteLength)
    ), 0, root.url);
    offset += chunk.byteLength;
  }
  assert.equal(offset, canonical.byteLength);
  for (let row = 0; row < metadata.clusterCount; row++) {
    assert.equal(metadata.parameters[row * 64], page.clusters[row * 5]);
    assert.equal(metadata.parameters[row * 64 + 1], page.clusters[row * 5 + 1]);
    assert.equal(metadata.parameters[row * 64 + 29], page.clusters[row * 5 + 2]);
  }
  for (let index = 0; index < packed.pages.length; index++) {
    const layout = packed.pages[index];
    const descriptor = index === 0 ? root : input.geometry.details[index - 1];
    const parents = index === 0 ? [] : descriptor.dependencyPageIndices;
    assert.equal(layout.byteLength, descriptor.byteLength);
    assert.deepEqual(Array.from(layout.dependencies), parents);
    storage.pageVertices = Math.max(storage.pageVertices, layout.vertexCount);
    storage.pageIndices = Math.max(storage.pageIndices, layout.triangleCount * 3 * placements);
  }
  storage.rootVertices += page.vertexCount;
  storage.rootIndices += page.triangleCount * 3 * placements;
  storage.pages += packed.pages.length;
  const local = new codec.NativeLodState(packed, codec.Matrix4.IDENTITY).borrowPreparedData();
  const topology = codec.bakeNativeGpuLodTopology(codec.prepareNativeGpuLod(packed, local).words);
  const placed = new codec.NativeLodState(packed, verificationMatrix).borrowPreparedData();
  assert.equal(Buffer.compare(
    asBytes(codec.prepareNativeGpuLod(packed, placed).words),
    asBytes(codec.prepareNativeGpuLod(packed, placed, undefined, topology).words)
  ), 0, 'Baked LOD routing changed the placed GPU ABI.');
  const header = new Uint32Array([
    ordinal, directory.byteLength, canonical.byteLength, metadata.parameters.length,
    metadata.vertexBase, metadata.indexBase, metadata.vertexCount, metadata.triangleCount,
    metadata.clusterCount, metadata.referenceCount, topology.length,
  ]);
  return [asBytes(header), Buffer.from(directory), asBytes(canonical), asBytes(metadata.parameters), asBytes(topology)];
}

async function _bakeGlass(codec, routes, input, ordinal) {
  const request = codec.readMeshoptGeometryRequest(input.request);
  const positions = new Float32Array((await _decodeBlock(routes, request.positions, 'positions')).buffer);
  const indices = new Uint32Array((await _decodeBlock(routes, request.indices, 'indices')).buffer);
  const row = new Uint32Array(11);
  row.set([ordinal, positions.length, indices.length, 0, 0]);
  const bounds = new Float32Array(row.buffer, 20, 6);
  bounds.set([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);
  for (let index = 0; index < positions.length; index++) {
    const value = positions[index];
    assert.ok(Number.isFinite(value));
    const axis = index % 3;
    bounds[axis] = Math.min(bounds[axis], value);
    bounds[axis + 3] = Math.max(bounds[axis + 3], value);
  }
  for (const index of indices) {
    assert.ok(index < positions.length / 3, 'Prepared glass index exceeds its vertex data.');
  }
  return [asBytes(row), asBytes(positions), asBytes(indices)];
}

/**
 * Bake the default startup assets for a complete GPU Nanite catalog, then attach their manifest.
 * @param {object} catalog Existing asset catalog with original resource and transport records.
 * @param {string} outputDirectory Owner's output directory, which receives a new nativeStartup subdirectory.
 * @returns {Promise<object>} Startup descriptor for the caller's catalog. Each packet has at most 32 roots and 8 MiB.
 */
export async function prepareNativeStartupAssets(catalog, outputDirectory) {
  shareNativeCatalogGeometry(catalog);
  const codec = await _codec();
  await MeshoptDecoder.ready;
  assert.ok(catalog.resources.length > 0 && catalog.resources.length <= codec.maximumPreparedRoots);
  const inputs = catalog.resources.map(({ open }) => codec.readNativeStreamRequest(open));
  assert.ok(inputs.every((input) => input.action === 'open' && input.geometry.gpuPages !== undefined));
  const origin = new URL(inputs[0].directory.url).origin;
  const { bytes: compact, key } = _encodeCatalog(codec, inputs, origin);
  const routes = new Map(catalog.transport.map((row) => [row.path + '|' + (row.storedByteOffset ?? ''), row]));
  const output = resolve(outputDirectory, 'nativeStartup');
  await mkdir(output);
  const compactPath = '/nativeStartup/' + key + '.mzct';
  const compactFile = resolve(output, key + '.mzct');
  await writeFile(compactFile, compact, { flag: 'wx' });
  const transport = [{ path: compactPath, file: compactFile, storedByteLength: compact.byteLength }];
  const storage = { pageVertices: 0, pageIndices: 0, rootVertices: 0, rootIndices: 0, pages: 0 };
  const verificationMatrix = codec.Matrix4.multiply(
    codec.Matrix4.fromTranslation(new codec.Cartesian3(3910280, -1245432, 4888100)),
    codec.Matrix4.fromUniformScale(1.6),
    new codec.Matrix4()
  );
  const batches = [];
  const glassBatches = [];
  let parts = [], packetBytes = 16, first = 0, count = 0;

  async function writeBatch(magic, version, suffix, entries) {
    const header = new Uint32Array([magic, version, count, packetBytes]);
    const packet = Buffer.concat([asBytes(header), ...parts], packetBytes);
    const name = key + '-' + first + suffix;
    const path = '/nativeStartup/' + name;
    const file = resolve(output, name);
    await writeFile(file, packet, { flag: 'wx' });
    entries.push({ first, count, block: { url: origin + path, byteLength: packetBytes } });
    transport.push({ path, file, storedByteLength: packetBytes });
    first += count;
    count = 0;
    parts = [];
    packetBytes = 16;
  }
  for (let ordinal = 0; ordinal < inputs.length; ordinal++) {
    const placements = 1 + (catalog.resources[ordinal].instances?.length ?? 0);
    const row = await _bakeRoot(codec, routes, inputs[ordinal], ordinal, storage, verificationMatrix, placements);
    const bytes = row.reduce((sum, part) => sum + part.byteLength, 0);
    assert.ok(bytes + 16 <= codec.maximumPreparedRootBatchBytes, 'One native root exceeds the batch byte budget.');
    if (count === codec.maximumPreparedRootsPerBatch || packetBytes + bytes > codec.maximumPreparedRootBatchBytes) {
      await writeBatch(codec.preparedRootBatchMagic, codec.preparedRootBatchVersion, '.mzrb', batches);
    }
    parts.push(...row);
    packetBytes += bytes;
    count++;
  }
  if (count !== 0) {
    await writeBatch(codec.preparedRootBatchMagic, codec.preparedRootBatchVersion, '.mzrb', batches);
  }
  first = 0;
  for (let ordinal = 0; ordinal < catalog.glass.length; ordinal++) {
    const row = await _bakeGlass(codec, routes, catalog.glass[ordinal], ordinal);
    const bytes = row.reduce((sum, part) => sum + part.byteLength, 0);
    assert.ok(bytes + 16 <= codec.maximumPreparedRootBatchBytes, 'One glass component exceeds the batch byte budget.');
    if (count !== 0 && (count === codec.maximumPreparedRootsPerBatch ||
        packetBytes + bytes > codec.maximumPreparedRootBatchBytes ||
        catalog.glass[first].segment !== catalog.glass[ordinal].segment)) {
      await writeBatch(codec.preparedGlassMagic, 1, '.mzgb', glassBatches);
    }
    parts.push(...row);
    packetBytes += bytes;
    count++;
  }
  if (count !== 0) {
    await writeBatch(codec.preparedGlassMagic, 1, '.mzgb', glassBatches);
  }
  const prepared = codec.readNativePreparedRoots({
    catalog: { url: origin + compactPath, byteLength: compact.byteLength },
    batches, storage,
    ...(glassBatches.length === 0 ? {} : { glassBatches }),
  }, inputs.length, catalog.glass.length);
  removeNativeStartupAssets(catalog);
  catalog.transport.push(...transport);
  catalog.preparedRoots = prepared;
  return prepared;
}

/** Drop the old manifest routes when a catalog is repacked or its embedded paths are relocated. */
export function removeNativeStartupAssets(catalog) {
  const previous = catalog.preparedRoots;
  if (previous === undefined) return;
  const obsolete = new Set([previous.catalog.url, ...[...previous.batches, ...(previous.glassBatches ?? [])].map(({ block }) => block.url)]
    .map((url) => new URL(url).pathname));
  catalog.transport = catalog.transport.filter((row) => !obsolete.has(row.path));
  delete catalog.preparedRoots;
}

/** Convert an existing catalog into a prepared catalog in a new directory. */
export async function main(configPath) {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const catalog = JSON.parse(await readFile(config.catalogFile, 'utf8'));
  const output = resolve(config.outputDirectory);
  await mkdir(output);
  const prepared = await prepareNativeStartupAssets(catalog, output);
  await writeFile(resolve(output, 'catalog.json'), JSON.stringify(catalog) + '\n', { flag: 'wx' });
  const viewerManifestBytes = await writeNativeViewerManifest(catalog, resolve(output, 'viewer.json'));
  console.log(JSON.stringify({
    resources: catalog.resources.length, batches: prepared.batches.length,
    packetBytes: prepared.batches.reduce((sum, { block }) => sum + block.byteLength, 0),
    catalogBytes: prepared.catalog.byteLength,
    viewerManifestBytes,
  }));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main(process.argv[2]);
