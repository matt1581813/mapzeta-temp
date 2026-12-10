import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readNativePageInstallation } from '../../../src/resource/loaders/nanite/readNativeGeometryPages.js';
import { readNativeLodDirectory } from '../../../src/shared/nanite/NativeLodDirectory.js';
const raw = 'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-12-streaming-format-full03/raw/';
const sidecar =
  'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-13-native-incremental/sidecars/mesh90.lod.json';
/**
 * @private Copy the actual immutable native bulk into caller-owned transfer storage.
 */
function _bytes(name: string): ArrayBuffer {
  return new Uint8Array(readFileSync(raw + name)).buffer;
}
test('single-page address preparation retains root metadata without retaining its transferred bytes', () => {
  const root = readNativePageInstallation(
    { pageIndex: 0, bytes: _bytes('mesh90.root.bin'), dependencies: [] },
    new Map(),
    0,
    0
  );
  assert.equal(root.data.clusterCount, 23);
  assert.equal(root.data.vertexCount, 3899);
  assert.equal(root.data.triangleCount, 1447);
  structuredClone(root.data, { transfer: [root.data.source, root.data.parameters.buffer] });
  assert.equal(root.data.source.byteLength, 0);
  const detail = readNativePageInstallation(
    { pageIndex: 1, bytes: _bytes('mesh90.stream.bin'), dependencies: [0] },
    new Map([[0, root.metadata]]),
    3899,
    4341
  );
  assert.equal(detail.data.clusterCount, 61);
  assert.equal(detail.data.vertexCount, 11898);
  assert.equal(detail.data.triangleCount, 5581);
  assert.equal(detail.data.source.byteLength, 89688);
  assert.equal(detail.data.parameters[23], 3899);
  assert.equal(detail.data.parameters[24], 4341);
  assert.equal(detail.data.parameters[38], 3899);
  let cross = 0;
  for (const target of detail.metadata.targets) {
    if (target < 3899) {
      cross++;
    }
  }
  assert.equal(cross, 1702);
});
test('an incremental page never silently substitutes missing transcode dependencies', () => {
  assert.throws(
    () =>
      readNativePageInstallation(
        { pageIndex: 1, bytes: _bytes('mesh90.stream.bin'), dependencies: [0] },
        new Map(),
        3899,
        4341
      ),
    /Missing native reference page/
  );
});
test('versioned LOD sidecar preserves native error bits and cross-page parent subsets', () => {
  const value = JSON.parse(readFileSync(sidecar, 'utf8'));
  const d = readNativeLodDirectory(value);
  assert.equal(d.vertexCount, 15797);
  assert.equal(d.indexCount, 21084);
  assert.equal(d.pages[0]!.clusters.length, 23);
  assert.equal(d.pages[1]!.clusters.length, 61);
  assert.equal(d.hierarchy[0 * 60 + 16 + 2 * 4 + 3]! & 65535, 0x7c00);
  assert.deepEqual(
    d.groups[5]!.parts.map((p) => [p.page, p.firstCluster, p.numClusters]),
    [
      [0, 14, 9],
      [1, 0, 5],
    ]
  );
  assert.deepEqual(d.groups[5]!.parents[0], { group: 0, part: 0, clusters: [6, 7, 8, 9, 10, 11, 12, 13] });
  const bad = structuredClone(value);
  bad.groups[5].parts[0].numClusters = 10;
  assert.throws(() => readNativeLodDirectory(bad));
  const cycle = structuredClone(value);
  cycle.groups[0].parents = [{ group: 5, part: 0, clusters: [14] }];
  assert.throws(() => readNativeLodDirectory(cycle), /cycle/);
});
test('v2 cluster metrics preserve original bits while v1 remains readable without dynamic selection fields', () => {
  const value = JSON.parse(
    readFileSync(
      'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-13-native-runtime-lod/sidecars/mesh90.lod.json',
      'utf8'
    )
  );
  const d = readNativeLodDirectory(value);
  assert.equal(d.format, 'native-lod-directory-v2');
  assert.equal(d.clusterLod!.length, 84 * 5);
  assert.deepEqual(d.clusterLod, value.clusterLod);
  const legacy = readNativeLodDirectory(JSON.parse(readFileSync(sidecar, 'utf8')));
  assert.equal(legacy.format, 'native-lod-directory-v1');
  assert.equal(legacy.clusterLod, undefined);
  const mixed = { ...value, format: 'native-lod-directory-v1' };
  assert.throws(() => readNativeLodDirectory(mixed), /v1 cannot carry/);
});
test('v2 admission rejects incomplete metrics, nonfinite spheres and binary16 NaN before Scene selection', () => {
  const value = JSON.parse(
    readFileSync(
      'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-13-native-runtime-lod/sidecars/mesh90.lod.json',
      'utf8'
    )
  );
  const short = structuredClone(value);
  short.clusterLod.pop();
  assert.throws(() => readNativeLodDirectory(short), /Incomplete native cluster/);
  const sphere = structuredClone(value);
  sphere.clusterLod[3] = 0x7f800000;
  assert.throws(() => readNativeLodDirectory(sphere), /sphere/);
  const error = structuredClone(value);
  error.clusterLod[4] = (error.clusterLod[4] & 0xffff0000) | 0x7e00;
  error.clusterLod[4] >>>= 0;
  assert.throws(() => readNativeLodDirectory(error), /NaN native LOD/);
});
test('v2 admission rejects cyclic hierarchy, unsupported assembly and leaves without admitted coverage', () => {
  const value = JSON.parse(
    readFileSync(
      'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-13-native-runtime-lod/sidecars/mesh90.lod.json',
      'utf8'
    )
  );
  let internal = -1;
  for (let node = 0; node < value.hierarchy.length / 60; node++) {
    for (let child = 0; child < 4; child++) {
      if (value.hierarchy[node * 60 + 48 + child * 3] === 0xffffffff) {
        internal = node * 4 + child;
        break;
      }
    }
  }
  assert.ok(internal >= 0);
  const node = internal >>> 2;
  const child = internal & 3;
  const cycle = structuredClone(value);
  cycle.hierarchy[node * 60 + 32 + child * 4 + 3] = node;
  assert.throws(() => readNativeLodDirectory(cycle), /cycle/);
  const assembly = structuredClone(value);
  assembly.hierarchy[node * 60 + 48 + child * 3 + 1] &= 0xffff0000;
  assembly.hierarchy[node * 60 + 48 + child * 3 + 1] >>>= 0;
  assert.throws(() => readNativeLodDirectory(assembly), /assembly/);
  const uncovered = structuredClone(value);
  uncovered.hierarchy[node * 60 + 48 + child * 3] = 1;
  assert.throws(() => readNativeLodDirectory(uncovered), /no complete group part/);
});
