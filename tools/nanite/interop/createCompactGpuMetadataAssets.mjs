import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, open, stat } from 'node:fs/promises';
import { gzipSync, gunzipSync } from 'node:zlib';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { MeshoptDecoder } from '../../../src/resource/codecs/meshopt/meshopt_decoder.mjs';
import { prepareNativeStartupAssets, removeNativeStartupAssets } from './prepareNativeStartupAssets.mjs';

/** Preserve GPU bodies and rewrite only metadata into a fresh catalog/container set.
 * Every page roundtrips through the production CPU reconstruction and original installation reader.
 * @param {string} configPath Read-only v1 catalog, encoder module and independent output directory.
 * @returns {Promise<void>} Retained size/CPU/integrity evidence and a candidate package; old files are untouched.
 */
export async function main(configPath) {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  assert.ok(config.metadataCompression === undefined || config.metadataCompression === 'meshopt' || config.metadataCompression === 'gzip');
  const out = resolve(config.outputDirectory);
  await assert.rejects(stat(out), { code: 'ENOENT' });
  await mkdir(out, { recursive: true });
  await writeFile(resolve(out, 'claim.json'), JSON.stringify({ pid: process.pid, config, at: new Date().toISOString() }), { flag: 'wx' });
  const codecFile = resolve('.tmp/.build/naniteCompactMetadata/codec.mjs');
  await build({ stdin: { contents: "export * from './src/shared/data/CompactMeshoptGpuMetadata.ts'; export {readMeshoptGpuMetadata} from './src/shared/data/MeshoptGpuData.ts';", resolveDir: resolve('.'), loader: 'ts' }, outfile: codecFile, bundle: true, platform: 'node', format: 'esm' });
  const { packMeshoptGpuMetadata, expandMeshoptGpuMetadata, readMeshoptGpuMetadata } = await import(pathToFileURL(codecFile).href);
  const { MeshoptEncoder } = await import(pathToFileURL(config.encoderModule).href);
  await Promise.all([MeshoptDecoder.ready, MeshoptEncoder.ready]);
  const catalog = JSON.parse(await readFile(config.catalogFile, 'utf8'));
  const routes = new Map(catalog.transport.map(row => [row.path + '|' + (row.storedByteOffset ?? 0), row]));
  const oldPaths = new Set();
  for (const row of catalog.resources) for (const request of row.open.geometry.gpuPages) oldPaths.add(new URL(request.metadata.url).pathname);
  for (const row of catalog.glass) for (const request of [row.gpu.positions, row.gpu.indices]) oldPaths.add(new URL(request.metadata.url).pathname);
  catalog.transport = catalog.transport.filter(row => !oldPaths.has(row.path));
  const report = { status: 'running', pages: 0, compactPages: 0, fallbackPages: 0, baselineMetadataBytes: 0, candidateMetadataBytes: 0, baselineRawMetadataBytes: 0, candidateRawMetadataBytes: 0, packCpuMs: 0, baselineParseCpuMs: 0, candidateParseCpuMs: 0, expandedCacheBytes: 0, peakRssBytes: 0, samples: [] };
  try {
    for (const row of [...catalog.resources, ...catalog.glass]) {
      const jobs = row.open
        ? row.open.geometry.gpuPages.map((request, index) => ({ request, original: index === 0 ? row.open.geometry.root : row.open.geometry.details[index - 1] }))
        : [{ request: row.gpu.positions, original: row.request.positions }, { request: row.gpu.indices, original: row.request.indices }];
      const filePath = resolve(out, row.id + '.metadata.bin');
      const output = await open(filePath, 'wx');
      const descriptors = [], transport = [];
      let offset = 0;
      try {
        for (const { request, original } of jobs) {
          const old = request.metadata;
          const route = routes.get(new URL(old.url).pathname + '|' + old.storedByteOffset);
          const input = await open(route.file, 'r');
          const encoded = new Uint8Array(old.storedByteLength);
          try { assert.equal((await input.read(encoded, 0, encoded.length, old.storedByteOffset)).bytesRead, encoded.length); }
          finally { await input.close(); }
          const raw = new Uint8Array(old.byteLength);
          MeshoptDecoder.decodeVertexBuffer(raw, raw.length / 4, 4, encoded);
          let begin = performance.now();
          const baseline = readMeshoptGpuMetadata(raw.buffer, request.source.byteLength, original);
          const baselineMs = performance.now() - begin;
          begin = performance.now();
          const compact = packMeshoptGpuMetadata(raw.buffer);
          const packMs = performance.now() - begin;
          assert.deepEqual(new Uint8Array(expandMeshoptGpuMetadata(compact)), raw, row.id);
          begin = performance.now();
          const parsed = readMeshoptGpuMetadata(compact, request.source.byteLength, original);
          const candidateMs = performance.now() - begin;
          assert.deepEqual(parsed, baseline, row.id);
          const compressed = config.metadataCompression === 'gzip'
            ? gzipSync(new Uint8Array(compact), { level: 6 })
            : MeshoptEncoder.encodeVertexBuffer(new Uint8Array(compact), compact.byteLength / 4, 4);
          assert.ok(compressed.length <= 1048576);
          if (config.metadataCompression === 'gzip') assert.deepEqual(new Uint8Array(gunzipSync(compressed, { maxOutputLength: compact.byteLength })), new Uint8Array(compact));
          else {
            const check = new Uint8Array(compact.byteLength);
            MeshoptDecoder.decodeVertexBuffer(check, check.length / 4, 4, compressed);
            assert.deepEqual(check, new Uint8Array(compact));
          }
          await output.writeFile(compressed);
          const path = `/compact/${row.id}/metadata`;
          request.metadata = { ...old, url: 'http://full03.invalid' + path, byteLength: compact.byteLength, storedByteLength: compressed.length, storedByteOffset: offset, containerByteLength: 0 };
          descriptors.push(request.metadata);
          transport.push({ path, file: filePath, storedByteOffset: offset, storedByteLength: compressed.length, containerByteLength: 0 });
          offset += compressed.length;
          report.pages++;
          if (new Uint32Array(compact)[1] === 2) report.compactPages++; else report.fallbackPages++;
          report.baselineMetadataBytes += old.storedByteLength;
          report.candidateMetadataBytes += compressed.length;
          report.baselineRawMetadataBytes += raw.length;
          report.candidateRawMetadataBytes += compact.byteLength;
          report.packCpuMs += packMs; report.baselineParseCpuMs += baselineMs; report.candidateParseCpuMs += candidateMs;
          report.expandedCacheBytes += 128 + parsed.parameters.byteLength + parsed.encoding.chunks.length * 52;
          report.peakRssBytes = Math.max(report.peakRssBytes, process.memoryUsage().rss);
          report.samples.push({ resource: row.id, page: baseline.pageIndex, originalBytes: old.storedByteLength, candidateBytes: compressed.length, baselineMs, candidateMs, packMs });
        }
      } finally { await output.close(); }
      for (const request of descriptors) request.containerByteLength = offset;
      for (const entry of transport) { entry.containerByteLength = offset; catalog.transport.push(entry); }
      if (report.pages % 128 < jobs.length) console.log(`COMPACTED ${report.pages} streams`);
    }
    catalog.gpuAssetProfile = 'meshoptGpuChunks1CompactMetadata2';
    if (config.preparedRoots !== false) await prepareNativeStartupAssets(catalog, out);
    else removeNativeStartupAssets(catalog);
    await writeFile(resolve(out, 'catalog.json'), JSON.stringify(catalog));
    report.status = 'passed';
  } catch (error) { report.status = 'failed'; report.failure = error.stack; throw error; }
  finally { await writeFile(resolve(out, 'conversion.json'), JSON.stringify(report, null, 2)); }
  console.log(JSON.stringify({ ...report, samples: undefined }));
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main(process.argv[2]);
