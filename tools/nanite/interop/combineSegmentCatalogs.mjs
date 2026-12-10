import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareNativeStartupAssets, removeNativeStartupAssets } from './prepareNativeStartupAssets.mjs';
import { shareNativeCatalogGeometry } from './shareNativeCatalogGeometry.mjs';

/** Namespace offline segment catalogs while retaining each content hash, byte range and shared source identity.
 * @param {{segments:{name:string,catalogFile:string}[],cameraFile:string,outputFile:string,preparedRoots?:boolean}} config Ordered segments, fixed camera and destination. Set preparedRoots to false only to emit the old catalog format.
 * @returns {Promise<object>} Combined catalog, including rebuilt startup batches when the complete GPU profile is present.
 */
export async function combineSegmentCatalogs(config) {
  const camera = JSON.parse(await readFile(config.cameraFile, 'utf8'));
  const resources = [],
    glass = [],
    transport = [],
    segments = [];
  const names = new Set();
  for (const segment of config.segments) {
    assert.match(segment.name, /^(?:0[1-7]|bottom|top)$/);
    assert.ok(!names.has(segment.name), 'Repeated segment');
    names.add(segment.name);
    const catalog = JSON.parse(await readFile(segment.catalogFile, 'utf8'));
    // A combined catalog owns fresh ordinals and embedded transport paths.
    removeNativeStartupAssets(catalog);
    const prefix = '/segments/' + segment.name;
    _namespaceUrls(catalog.resources, prefix);
    _namespaceUrls(catalog.glass, prefix);
    for (const row of catalog.resources) resources.push(_inSegment(segment.name, row));
    for (const row of catalog.glass) glass.push(_inSegment(segment.name, row));
    for (const row of catalog.transport) transport.push({ ...row, path: prefix + row.path });
    segments.push({
      name: segment.name,
      catalogFile: resolve(segment.catalogFile),
      resources: catalog.resources.reduce((sum, row) => sum + 1 + (row.instances?.length ?? 0), 0),
      glass: catalog.glass.reduce((sum, row) => sum + 1 + (row.instances?.length ?? 0), 0),
    });
  }
  const result = {
    resources,
    glass,
    transport,
    segments,
    focus: camera.focusCm,
    frontCamera: camera.cameraPositionCm,
    horizontalFovDegrees: 60,
    orbitPeriodSeconds: 60,
  };
  if (config.preparedRoots !== false &&
      resources.length !== 0 && resources.every((row) => row.open.geometry.gpuPages !== undefined)) {
    const startupOutput = resolve(config.outputFile + '.assets');
    await mkdir(startupOutput);
    await prepareNativeStartupAssets(result, startupOutput);
  } else {
    shareNativeCatalogGeometry(result);
  }
  await writeFile(config.outputFile, JSON.stringify(result) + '\n', { flag: 'wx' });
  return result;
}

function _inSegment(segment, row) {
  return {
    ...row,
    id: segment + ':' + row.id,
    segment,
    ...(row.instances === undefined ? {} : {
      instances: row.instances.map((instance) => ({ ...instance, id: segment + ':' + instance.id, segment })),
    }),
  };
}

/** Offline transport relocation only; content IDs and filesystem paths keep their original meaning. */
function _namespaceUrls(value, prefix) {
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (key === 'url') {
      const url = new URL(child);
      assert.equal(url.origin, 'http://full03.invalid');
      value[key] = url.origin + prefix + url.pathname + url.search;
    } else _namespaceUrls(child, prefix);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const result = await combineSegmentCatalogs(JSON.parse(await readFile(process.argv[2], 'utf8')));
  console.log(
    JSON.stringify({
      segments: result.segments,
      resources: result.resources.length,
      glass: result.glass.length,
    })
  );
}
