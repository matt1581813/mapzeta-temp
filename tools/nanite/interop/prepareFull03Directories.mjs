import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { packNativeLodDirectories } from './packNativeLodDirectories.mjs';

/** Prepare one actual segment's metadata in sequential bounded batches; no geometry CPU decode or GPU work.
 * @param {string} configPath Explicit read-only source/engine/codec roots and a fresh output directory.
 * @returns {Promise<void>} All admitted directory identities, size maxima and a source-bound component catalog.
 * @throws {Error} Changed/missing source, native metadata incompatibility or an existing output.
 */
export async function main(configPath) {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const source = await readFile(resolve(config.encodedDirectory, 'manifest.json'));
  const manifest = JSON.parse(source);
  const expectedResources = config.expectedResources ?? 173;
  const expectedGlass = config.expectedGlass ?? 24;
  assert.equal(manifest.resources.length, expectedResources);
  assert.equal(manifest.meshes.filter((mesh) => !mesh.nanite).length, expectedGlass);
  await assert.rejects(stat(config.outputDirectory), { code: 'ENOENT' });
  await mkdir(config.outputDirectory);
  const resources = [];
  const maxima = {
    pages: 0,
    clusters: 0,
    nodes: 0,
    groups: 0,
    parts: 0,
    directoryBytes: 0,
    expandedBytes: 0,
    pageVertices: 0,
    pageIndices: 0,
  };
  const totals = { clusters: 0, pages: 0, directoryBytes: 0, expandedBytes: 0, rootBytes: 0 };
  for (let first = 0; first < manifest.resources.length; first += 8) {
    const ids = manifest.resources.slice(first, first + 8).map((row) => row.id);
    const batch = resolve(config.outputDirectory, 'batch' + String(first / 8).padStart(2, '0'));
    const result = await packNativeLodDirectories({ ...config, resources: ids, outputDirectory: batch });
    for (const row of result.resources) {
      const directory = JSON.parse(await readFile(resolve(batch, row.resource + '.lod.json'), 'utf8'));
      const clusters = directory.pages.reduce((sum, page) => sum + page.clusters.length, 0);
      const bytes = directory.vertexCount * 24 + directory.indexCount * 4;
      const parts = directory.groups.reduce((sum, group) => sum + group.parts.length, 0);
      for (const [name, value] of Object.entries({
        pages: directory.pages.length,
        clusters,
        nodes: directory.hierarchy.length / 60,
        groups: directory.groups.length,
        parts,
        directoryBytes: row.byteLength,
        expandedBytes: bytes,
        pageVertices: Math.max(...directory.pages.map((page) => page.vertexCount)),
        pageIndices: Math.max(...directory.pages.map((page) => page.triangleCount * 3)),
      })) {
        maxima[name] = Math.max(maxima[name], value);
      }
      totals.clusters += clusters;
      totals.pages += directory.pages.length;
      totals.directoryBytes += row.byteLength;
      totals.expandedBytes += bytes;
      totals.rootBytes += directory.pages[0].vertexCount * 24 + directory.pages[0].triangleCount * 12;
      resources.push({
        ...row,
        directoryFile: resolve(batch, row.resource + '.lod.json'),
        file: resolve(batch, row.file),
        clusters,
        expandedBytes: bytes,
      });
    }
    await writeFile(
      resolve(config.outputDirectory, 'progress.json'),
      JSON.stringify({ completed: resources.length, total: expectedResources, maxima, totals }, null, 2) +
        '\n'
    );
    console.log(JSON.stringify({ completed: resources.length, maximum: maxima }));
  }
  const result = {
    baseManifestSHA256: createHash('sha256').update(source).digest('hex'),
    engineCommit: manifest.engineCommit,
    resources,
    meshes: manifest.meshes,
    focus: manifest.focus,
    frontCamera: manifest.frontCamera,
    sideCamera: manifest.sideCamera,
    maxima,
    totals,
  };
  await writeFile(resolve(config.outputDirectory, 'manifest.json'), JSON.stringify(result, null, 2) + '\n', {
    flag: 'wx',
  });
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main(process.argv[2]);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
