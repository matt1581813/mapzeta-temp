import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BoundingSphere, Cartesian3, Matrix4, Quaternion } from '@cesium/core';

const ueAxes = Matrix4.fromScale(new Cartesian3(1, -1, 1));

/**
 * Write the public Viewer entry for an already prepared model package.
 * @param {{resources: object[], glass: object[], preparedRoots: object}} catalog
 * Prepared catalog with authored placements, the compact index, and root/glass packet fingerprints.
 * @param {string} outputFile New JSON file. Its host must serve the original paths embedded in the binary index.
 * @returns {Promise<number>} Public manifest byte length.
 * @throws {Error} Missing prepared output, incompatible asset origin or a file write failure.
 */
export async function writeNativeViewerManifest(catalog, outputFile) {
  assert.ok(catalog.preparedRoots, 'Prepare the binary startup assets before publishing a Viewer manifest.');
  const source = catalog.preparedRoots;
  const origin = new URL(source.catalog.url).origin;
  const bounds = new BoundingSphere();
  let hasBounds = false;

  /** Preserve grouped placement order and compute one local-space bound from the exported mesh records. */
  function _placements(row, glass) {
    const { mesh } = row;
    const minimum = glass ? mesh.boundsOrigin : (mesh.naniteBoundsOrigin ?? mesh.boundsOrigin);
    const radius = glass ? mesh.boundsRadius : (mesh.naniteBoundsRadius ?? mesh.boundsRadius);
    assert.ok(minimum?.length === 3 && minimum.every(Number.isFinite) && Number.isFinite(radius));

    const _place = (placement) => {
      const source = placement.mesh;
      const [x, y, z] = source.translation;
      const component = Matrix4.fromTranslationQuaternionRotationScale(
        new Cartesian3(x * 0.01, y * 0.01, z * 0.01),
        new Quaternion(...source.rotation),
        new Cartesian3(...source.scale),
        new Matrix4()
      );
      const matrix = Matrix4.multiply(ueAxes, component, new Matrix4());
      // Native page positions are already metres. The prepared ordinary glass buffer is still centimetres.
      if (glass) {
        Matrix4.multiplyByUniformScale(matrix, 0.01, matrix);
      }
      const scale = glass ? 1 : 0.01;
      const sphere = BoundingSphere.transform(
        new BoundingSphere(new Cartesian3(minimum[0] * scale, minimum[1] * scale, minimum[2] * scale), radius * scale),
        matrix
      );
      if (hasBounds) {
        BoundingSphere.union(bounds, sphere, bounds);
      } else {
        BoundingSphere.clone(sphere, bounds);
        hasBounds = true;
      }
      return {
        id: placement.id,
        matrix: Matrix4.toArray(matrix),
        color: [...source.color, glass ? source.alpha : 1],
        doubleSided: source.twoSided,
      };
    };
    return {
      placement: _place(row),
      ...(row.instances?.length ? { instances: row.instances.map(_place) } : {}),
    };
  }

  const resources = catalog.resources.map((row) => ({
    ..._placements(row, false),
    key: row.open.directory.url,
    pageCount: row.open.geometry.pageCount,
  }));
  assert.ok(resources.length !== 0, 'A Viewer manifest requires native geometry.');
  const glass = catalog.glass.map((row) => ({
    ..._placements(row, true),
    positions: _identity(row.request.positions),
    indices: _identity(row.request.indices),
  }));
  const preparedRoots = {
    catalog: _relativeBlock(source.catalog, origin),
    batches: source.batches.map(({ first, count, block }) => ({ first, count, block: _relativeBlock(block, origin) })),
    storage: source.storage,
    ...(source.glassBatches === undefined
      ? {}
      : {
          glassBatches: source.glassBatches.map(({ first, count, block }) => ({
            first,
            count,
            block: _relativeBlock(block, origin),
          })),
        }),
  };
  const text = JSON.stringify({
    format: 'mapzeta-nanite-v1',
    resources,
    glass,
    preparedRoots,
    bounds: [bounds.center.x, bounds.center.y, bounds.center.z, bounds.radius],
  }) + '\n';
  await writeFile(outputFile, text, { flag: 'wx' });
  return Buffer.byteLength(text);
}

/** @private Retain just the identity checked against the binary glass packet. */
function _identity({ byteLength }) {
  return { byteLength };
}

/** @private Preserve the origin-relative paths referenced by the published compact index. */
function _relativeBlock(block, origin) {
  const url = new URL(block.url);
  assert.equal(url.origin, origin);
  return { ...block, url: url.pathname + url.search };
}

/** @private Generate the public entry from a catalog that has already been prepared. */
async function _main(inputFile, outputFile) {
  assert.ok(inputFile && outputFile, 'Provide a prepared catalog path and a new Viewer manifest path.');
  const catalog = JSON.parse(await readFile(inputFile, 'utf8'));
  const bytes = await writeNativeViewerManifest(catalog, outputFile);
  console.log(JSON.stringify({ outputFile: resolve(outputFile), bytes }));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await _main(process.argv[2], process.argv[3]);
}
