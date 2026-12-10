import assert from 'node:assert/strict';
import { readFile, writeFile, open, mkdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { MeshoptDecoder } from '../../../src/resource/codecs/meshopt/meshopt_decoder.mjs';

/** Convert verified v3 streams into independently authenticated GPU chunks, one resource at a time.
 * Original geometry fingerprints are conversion provenance; runtime verifies encoded bodies and each decoded chunk.
 * @param {string} configPath Explicit read-only catalog/encoder and a fresh output directory.
 * @returns {Promise<void>} A new catalog, bounded Range containers and conversion evidence; source files are untouched.
 */
export async function main(configPath) {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  assert.ok(Number.isSafeInteger(config.chunkBytes) && config.chunkBytes >= 12 && config.chunkBytes <= 65536, 'chunkBytes must be an integer in12..65536.');
  const out = resolve(config.outputDirectory);
  await assert.rejects(stat(out), { code: 'ENOENT' });
  await mkdir(out, { recursive: true });
  await writeFile(resolve(out, 'claim.json'), JSON.stringify({ pid: process.pid, at: new Date().toISOString(), config }), { flag: 'wx' });
  const parserPath = resolve('.tmp/.build/naniteCompletion/assetParser.mjs');
  await build({ entryPoints: ['src/resource/loaders/nanite/readNativeGeometryPages.ts'], outfile: parserPath, bundle: true, platform: 'node', format: 'esm' });
  const { readNativePageInstallation } = await import(pathToFileURL(parserPath).href);
  const { MeshoptEncoder } = await import(pathToFileURL(config.encoderModule).href);
  await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready]);
  const catalog = JSON.parse(await readFile(config.catalogFile, 'utf8'));
  const routes = new Map(catalog.transport.map(row => [row.path + '|' + (row.storedByteOffset ?? 0), row]));
  const report = { status: 'running', sourceCatalog: config.catalogFile, resources: 0, pages: 0, glass: 0, originalEncodedBytes: 0, gpuEncodedBytes: 0, metadataBytes: 0, peakRss: 0 };
  try {
    for (const resource of catalog.resources) {
      const directory = JSON.parse(await readFile(resource.directoryFile, 'utf8'));
      const graphs = new Map();
      const writer = await _writer(out, resource.id, catalog.transport);
      resource.open.geometry.gpuPages = [];
      try {
        for (let pageIndex = 0; pageIndex < directory.pages.length; pageIndex++) {
          const page = directory.pages[pageIndex];
          const original = pageIndex === 0 ? resource.open.geometry.root : resource.open.geometry.details[pageIndex - 1];
          const bytes = await _original(original, routes, 'vertex', 4);
          const prepared = readNativePageInstallation({ pageIndex, bytes: bytes.buffer, dependencies: page.dependencies }, graphs, page.vertexBase, page.indexBase);
          assert.equal(prepared.data.vertexCount, page.vertexCount);
          assert.equal(prepared.data.triangleCount, page.triangleCount);
          assert.equal(prepared.data.clusterCount, page.clusters.length);
          graphs.set(pageIndex, prepared.metadata);
          const chunked = _chunks(bytes, 'vertex', 4, config.chunkBytes, MeshoptEncoder);
          const metadata = _metadata(original, prepared.data, chunked, { role: 0, pageIndex, minimum: [0, 0, 0], maximum: [0, 0, 0] });
          resource.open.geometry.gpuPages.push(await writer.append(metadata, chunked.source, MeshoptEncoder));
          report.originalEncodedBytes += original.storedByteLength;
          report.gpuEncodedBytes += chunked.source.length;
          report.metadataBytes += metadata.length;
          report.pages++;
        }
      } finally { await writer.close(); }
      graphs.clear();
      report.resources++;
      report.peakRss = Math.max(report.peakRss, process.memoryUsage().rss);
      if (report.resources % 16 === 0) console.log(`CONVERTED ${report.resources}/${catalog.resources.length} resources, ${report.pages} pages`);
      await writeFile(resolve(out, 'progress.json'), JSON.stringify(report, null, 2));
    }
    for (const glass of catalog.glass) {
      const positions = await _original(glass.request.positions, routes, 'vertex', 12);
      const indices = await _original(glass.request.indices, routes, 'indexSequence', 4);
      const points = new Float32Array(positions.buffer);
      const minimum = [Infinity, Infinity, Infinity], maximum = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < points.length; i++) { assert.ok(Number.isFinite(points[i])); minimum[i % 3] = Math.min(minimum[i % 3], points[i]); maximum[i % 3] = Math.max(maximum[i % 3], points[i]); }
      for (const index of new Uint32Array(indices.buffer)) assert.ok(index < points.length / 3);
      const writer = await _writer(out, glass.id, catalog.transport);
      glass.gpu = {};
      try {
        for (const [role, raw, mode, stride, original] of [[1, positions, 'vertex', 12, glass.request.positions], [2, indices, 'indexSequence', 4, glass.request.indices]]) {
          const chunked = _chunks(raw, mode, stride, config.chunkBytes, MeshoptEncoder);
          const metadata = _metadata(original, { parameters: [], vertexCount: positions.length / 12, triangleCount: indices.length / 12, clusterCount: 0, referenceCount: 0, vertexBase: 0, indexBase: 0 }, chunked, { role, pageIndex: 0, minimum, maximum });
          glass.gpu[role === 1 ? 'positions' : 'indices'] = await writer.append(metadata, chunked.source, MeshoptEncoder);
          report.originalEncodedBytes += original.storedByteLength; report.gpuEncodedBytes += chunked.source.length; report.metadataBytes += metadata.length;
        }
      } finally { await writer.close(); }
      report.glass++;
    }
    catalog.gpuAssetProfile = 'meshoptGpuChunks1';
    await writeFile(resolve(out, 'catalog.json'), JSON.stringify(catalog));
    report.status = 'passed';
  } catch (error) { report.status = 'failed'; report.failure = error.stack; throw error; }
  finally { await writeFile(resolve(out, 'conversion.json'), JSON.stringify(report, null, 2)); }
  console.log(JSON.stringify(report));
}

/** @private Read only one admitted Range; verify the original whole-stream identity before conversion. */
async function _original(descriptor, routes, mode, stride) {
  const route = routes.get(new URL(descriptor.url).pathname + '|' + (descriptor.storedByteOffset ?? 0));
  assert.ok(route, descriptor.url);
  const file = await open(route.file, 'r'), encoded = Buffer.alloc(descriptor.storedByteLength);
  try { assert.equal((await file.read(encoded, 0, encoded.length, descriptor.storedByteOffset ?? 0)).bytesRead, encoded.length); }
  finally { await file.close(); }
  const decoded = new Uint8Array(descriptor.paddedByteLength ?? descriptor.byteLength);
  if (mode === 'vertex') MeshoptDecoder.decodeVertexBuffer(decoded, decoded.length / stride, stride, encoded);
  else MeshoptDecoder.decodeIndexSequence(decoded, decoded.length / 4, 4, encoded);
  const exact = decoded.slice(0, descriptor.byteLength);
  return exact;
}

/** @private Exact roundtrip every independently encoded chunk; compressed body is aligned for GPU uploads. */
function _chunks(raw, mode, stride, chunkBytes, encoder) {
  const span = Math.floor(chunkBytes / stride) * stride, chunks = [], bodies = [];
  let byteOffset = 0;
  for (let offset = 0; offset < raw.length; offset += span) {
    const bytes = raw.subarray(offset, Math.min(offset + span, raw.length));
    const padded = new Uint8Array(Math.ceil(bytes.length / stride) * stride); padded.set(bytes);
    const encoded = mode === 'vertex' ? encoder.encodeVertexBuffer(padded, padded.length / stride, stride) : encoder.encodeIndexSequence(padded, padded.length / 4, 4);
    const check = new Uint8Array(padded.length);
    if (mode === 'vertex') MeshoptDecoder.decodeVertexBuffer(check, check.length / stride, stride, encoded);
    else MeshoptDecoder.decodeIndexSequence(check, check.length / 4, 4, encoded);
    assert.deepEqual(check, padded);
    chunks.push({ byteOffset, storedByteLength: encoded.length, byteLength: bytes.length, paddedByteLength: padded.length });
    const body = Buffer.alloc(Math.ceil(encoded.length / 4) * 4); body.set(encoded); bodies.push(body); byteOffset += body.length;
  }
  return { chunks, source: Buffer.concat(bodies), mode, stride };
}

/** @private Binary metadata v1 mirrors the production reader, including offline conversion provenance. */
function _metadata(original, data, chunked, row) {
  const bytes = Buffer.alloc((32 + data.parameters.length + chunked.chunks.length * 13) * 4);
  const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4), floats = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
  words.set([0x4d5a4750, 1, row.role, row.pageIndex, data.vertexBase, data.indexBase, data.vertexCount, data.triangleCount, data.clusterCount, data.referenceCount, data.parameters.length, chunked.chunks.length, original.byteLength, chunked.mode === 'vertex' ? 0 : 2, chunked.stride, 0]);
  floats.set(row.minimum, 25); floats.set(row.maximum, 28); words.set(data.parameters, 32);
  for (let i = 0; i < chunked.chunks.length; i++) { const c = chunked.chunks[i]; words.set([c.byteOffset, c.storedByteLength, c.byteLength, c.paddedByteLength], 32 + data.parameters.length + i * 13); }
  return bytes;
}

/** @private One metadata/payload file pair per resource; offsets become immutable after the writer closes. */
async function _writer(out, id, transport) {
  const payloadFile = resolve(out, id + '.gpu.bin'), metadataFile = resolve(out, id + '.metadata.bin');
  const payload = await open(payloadFile, 'wx'), metadata = await open(metadataFile, 'wx');
  let sourceOffset = 0, metadataOffset = 0;
  const rows = [], requests = [];
  return {
    async append(rawMetadata, body, encoder) {
      const encoded = encoder.encodeVertexBuffer(rawMetadata, rawMetadata.length / 4, 4);
      await payload.writeFile(body); await metadata.writeFile(encoded);
      const sourcePath = `/gpu/${id}/payload`, metadataPath = `/gpu/${id}/metadata`;
      const request = {
        metadata: { url: 'http://full03.invalid' + metadataPath, byteLength: rawMetadata.length, storedByteLength: encoded.length, storedByteOffset: metadataOffset, containerByteLength: 0 },
        source: { url: 'http://full03.invalid' + sourcePath, byteLength: body.length, storedByteLength: body.length, storedByteOffset: sourceOffset, containerByteLength: 0 },
      };
      requests.push(request);
      rows.push({ path: sourcePath, file: payloadFile, storedByteOffset: sourceOffset, storedByteLength: body.length, containerByteLength: 0 }, { path: metadataPath, file: metadataFile, storedByteOffset: metadataOffset, storedByteLength: encoded.length, containerByteLength: 0 });
      sourceOffset += body.length; metadataOffset += encoded.length;
      return request;
    },
    async close() {
      await Promise.all([payload.close(), metadata.close()]);
      for (const request of requests) { request.source.containerByteLength = sourceOffset; request.metadata.containerByteLength = metadataOffset; }
      for (const row of rows) { row.containerByteLength = row.file === payloadFile ? sourceOffset : metadataOffset; transport.push(row); }
    },
  };
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main(process.argv[2]);
