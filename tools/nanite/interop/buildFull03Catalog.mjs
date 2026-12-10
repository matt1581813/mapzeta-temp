import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Build transport facts for the actual full03 package;no geometry,shader or timing substitute is generated.
 * @param {string} configPath Same explicit input roots as directory preparation.
 * @returns {Promise<void>} Content-identified173 resource catalogs,24 ordinary meshes and bounded HTTP range lookup records.
 * @throws {Error} Missing codec/layout identity or an existing output.
 */
export async function main(configPath) {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const sidecars = JSON.parse(await readFile(resolve(config.outputDirectory, 'manifest.json'), 'utf8'));
  const bytes = await readFile(resolve(config.encodedDirectory, 'manifest.json'));
  const manifest = JSON.parse(bytes);
  const blocks = new Map(manifest.blocks.map((row) => [row.id, row]));
  const transport = [];
  /** @private Reuse exact block descriptors;real servers replace this placeholder origin before requests are admitted. */
  function _block(row, path, file) {
    transport.push({ path, file: resolve(file), storedByteLength: row.storedByteLength });
    return {
      url: 'http://full03.invalid' + path,
      byteLength: row.byteLength,
      storedByteLength: row.storedByteLength,
    };
  }
  const resources = [];
  for (const directory of sidecars.resources) {
    const mesh = manifest.meshes.find((row) => row.root === directory.geometry.rootBlock);
    const root = blocks.get(directory.geometry.rootBlock);
    const stream = blocks.get(directory.geometry.streamBlock);
    const path = '/case/' + directory.resource;
    const details = [];
    for (const segment of stream?.segments ?? []) {
      const container = manifest.containers.find((row) => row.file === stream.file);
      details.push({
        url: 'http://full03.invalid' + path + '/details',
        pageIndex: segment.pageIndex,
        byteLength: segment.byteLength,
        paddedByteLength: segment.paddedByteLength,
        storedByteLength: segment.storedByteLength,
        storedByteOffset: segment.storedByteOffset,
        dependencyPageIndices: segment.dependencyPageIndices,
        containerByteLength: container.byteLength,
      });
      transport.push({
        path: path + '/details',
        file: resolve(config.encodedDirectory, stream.file),
        storedByteOffset: segment.storedByteOffset,
        storedByteLength: segment.storedByteLength,
        containerByteLength: container.byteLength,
      });
    }
    resources.push({
      id: directory.resource,
      ..._placements(directory.resource, mesh, false),
      directoryFile: directory.directoryFile,
      open: {
        action: 'open',
        directory: _block(directory, path + '/directory', directory.file),
        geometry: {
          root: _block(root, path + '/root', resolve(config.encodedDirectory, root.file)),
          details,
          pageCount: directory.geometry.pageCount,
          cut: 'root',
        },
      },
    });
  }
  const glass = [];
  for (const mesh of manifest.meshes.filter((row) => !row.nanite)) {
    const positions = blocks.get(mesh.positions);
    const indices = blocks.get(mesh.indices);
    assert.equal(positions.mode, 'vertex');
    assert.equal(positions.stride, 12);
    assert.equal(indices.mode, 'indexSequence');
    assert.equal(indices.stride, 4);
    assert.equal(mesh.sections.length, 1);
    const id = mesh.positions.split('.')[0];
    const path = '/case/' + id;
    glass.push({
      id,
      ..._placements(id, mesh, true),
      request: {
        positions: _block(positions, path + '/positions', resolve(config.encodedDirectory, positions.file)),
        indices: _block(indices, path + '/indices', resolve(config.encodedDirectory, indices.file)),
      },
    });
  }
  const catalog = {
    resources,
    glass,
    transport,
    focus: manifest.focus,
    frontCamera: manifest.frontCamera,
    sideCamera: manifest.sideCamera,
    horizontalFovDegrees: 60,
    orbitPeriodSeconds: 60,
  };
  await writeFile(resolve(config.outputDirectory, 'catalog.json'), JSON.stringify(catalog) + '\n', {
    flag: 'wx',
  });
  console.log(
    JSON.stringify({ resources: resources.length, glass: glass.length, transports: transport.length })
  );
}

/** Turn the raw export's per-geometry transform records into stable catalog placement IDs. */
function _placements(id, source, translucent) {
  const { instances, ...mesh } = source;
  const parts = [mesh, ...(instances ?? [])];
  for (const placement of parts) {
    if (translucent) {
      assert.equal(placement.blendMode, 2, 'Ordinary glass requires translucent material.');
    } else {
      assert.ok(
        placement.blendMode === 0 || (placement.blendMode === 1 && placement.maskConstantPass === true),
        'Native geometry requires opaque or verified constant-pass masked material.'
      );
    }
  }
  return {
    mesh,
    ...(instances === undefined ? {} : {
      instances: instances.map((placement, index) => ({ id: id + '@' + (index + 1), mesh: placement })),
    }),
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main(process.argv[2]);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
