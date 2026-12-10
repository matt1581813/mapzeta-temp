import assert from 'node:assert/strict';
import test from 'node:test';
import { NATIVE_DETAIL_READ_LANES } from '../../src/shared/nanite/NativeProfileLimits.js';
import {
  encodeNativeLodBinaryDirectory,
  readNativeLodBinaryDirectory,
} from '../../src/shared/nanite/NativeLodBinaryDirectory.js';
import { readNativeLodDirectory } from '../../src/shared/nanite/NativeLodDirectory.js';

function createValidV2Directory() {
  const hierarchy = new Array<number>(60).fill(0);
  // Node 0, child 0: leaf with 1 cluster; child 1: leaf with 1 cluster; children 2..3 empty.
  hierarchy[48] = 1;
  hierarchy[49] = (1 << 16) | 65535;
  hierarchy[51] = 2;
  hierarchy[52] = (1 << 16) | 65535;
  return {
    format: 'native-lod-directory-v2' as const,
    engineCommit: '726c6b8ecaf688541ecab4dac2c4829a86afec84',
    resource: 'mesh1',
    hierarchy,
    roots: [0],
    rootReferences: [0, 0, 0, 0],
    pageRanges: [0, 1, 1, 1],
    pages: [
      {
        byteLength: 64,
        dependencies: [],
        vertexBase: 0,
        indexBase: 0,
        vertexCount: 3,
        triangleCount: 1,
        clusters: [{ vertices: 3, triangles: 1, flags: 9, vertexBase: 0, indexBase: 0 }],
      },
      {
        byteLength: 64,
        dependencies: [0],
        vertexBase: 3,
        indexBase: 3,
        vertexCount: 3,
        triangleCount: 1,
        clusters: [{ vertices: 3, triangles: 1, flags: 4, vertexBase: 3, indexBase: 3 }],
      },
    ],
    groups: [
      {
        pages: [0],
        parts: [{ page: 0, firstCluster: 0, numClusters: 1, leafCounter: 0, locations: [0] }],
        parents: [],
      },
      {
        pages: [1],
        parts: [{ page: 1, firstCluster: 0, numClusters: 1, leafCounter: 0, locations: [1] }],
        parents: [{ group: 0, part: 0, clusters: [0] }],
      },
    ],
    vertexCount: 6,
    indexCount: 6,
    clusterLod: [0, 0, 0, 0x3f800000, 0, 0, 0, 0, 0x3f800000, 0],
  };
}

test('NATIVE_DETAIL_READ_LANES matches the verified 12-lane detail read ceiling', () => {
  assert.equal(NATIVE_DETAIL_READ_LANES, 12);
});

test('readNativeLodBinaryDirectory validates single-page groups and parent cluster subsets identically', () => {
  const raw = createValidV2Directory();
  const admitted = readNativeLodDirectory(raw);
  const encoded = encodeNativeLodBinaryDirectory(admitted);
  const decoded = readNativeLodBinaryDirectory(encoded);

  assert.equal(decoded.pages.length, 2);
  assert.equal(decoded.groups.length, 2);
  assert.deepEqual(Array.from(decoded.groups[1]!.parents[0]!.clusters), [0]);

  const duplicateGroupPages = structuredClone(raw);
  duplicateGroupPages.groups[0]!.pages = [0, 0];
  assert.throws(
    () => readNativeLodDirectory(duplicateGroupPages),
    /Empty\/duplicate native coverage pages\./
  );

  const duplicateParentCluster = structuredClone(raw);
  duplicateParentCluster.groups[1]!.parents[0]!.clusters = [0, 0];
  assert.throws(
    () => readNativeLodDirectory(duplicateParentCluster),
    /Invalid native parent cluster subset\./
  );

  const outOfRangeParentCluster = structuredClone(raw);
  outOfRangeParentCluster.groups[1]!.parents[0]!.clusters = [1];
  assert.throws(
    () => readNativeLodDirectory(outOfRangeParentCluster),
    /Invalid native parent cluster subset\./
  );

  const emptyParentCluster = structuredClone(raw);
  emptyParentCluster.groups[1]!.parents[0]!.clusters = [];
  assert.throws(() => readNativeLodDirectory(emptyParentCluster), /Invalid native parent cluster subset\./);
});
