import assert from 'node:assert/strict';
import test from 'node:test';
import { Cartesian3, Ellipsoid, Matrix4 } from '@cesium/core';
import {
  compileEngineeringTinToMzn,
  parseObjToEngineeringTin,
  parseLandXmlToEngineeringTin,
} from '../../../src/shared/terrain/buildEngineeringTinMzn.js';
import { computeEngineeringTerrainMatrix } from '../../../src/main/terrain/EngineeringTerrainPatch.js';
import { parseMznRootBin, readMznManifest } from '../../../src/shared/nanite/MznFormat.js';
import {
  decodeAndPrepackMzpgPage,
  decodeMzpgToRawClusters,
} from '../../../src/resource/loaders/nanite/mzn/decodeMzpg.js';

test('compileEngineeringTinToMzn produces spec-compliant MZN v1 manifest, MZRT/MZDR/MZPG binaries for overhanging 3D TIN', async () => {
  // Build an overhanging cliff face (two surfaces at the same X/Y with different Z - impossible in 2.5D heightfields).
  const segU = 18;
  const segV = 12;
  const pos: number[] = [];
  const idx: number[] = [];
  for (let j = 0; j <= segV; j++) {
    const v = j / segV;
    const z = v * 120;
    const overhangY = -30 * v * v; // overhangs past base vertically!
    for (let i = 0; i <= segU; i++) {
      const u = i / segU;
      pos.push((u - 0.5) * 200, overhangY, z);
    }
  }
  const stride = segU + 1;
  for (let j = 0; j < segV; j++) {
    for (let i = 0; i < segU; i++) {
      const a = j * stride + i;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      idx.push(a, b, c, b, d, c);
    }
  }

  const compiled = compileEngineeringTinToMzn({
    name: 'cliff_overhang',
    positions: new Float32Array(pos),
    indices: new Uint32Array(idx),
    posStepMeters: 0.01,
    doubleSided: true,
  });

  // 1. Validate manifest via official MapZeta reader
  const manifest = readMznManifest(JSON.parse(JSON.stringify(compiled.manifest)));
  assert.equal(manifest.format, 'mzn-v1');
  assert.equal(manifest.summary.totalClusters, compiled.clusterCount);
  assert.equal(manifest.summary.sourceTriangles, segU * segV * 2);

  // 2. Validate MZRT + MZDR + CRC-32 via official binary parser
  const parsedRoot = parseMznRootBin(compiled.rootBin.buffer, true);
  assert.equal(parsedRoot.meshes.length, 1);
  assert.equal(parsedRoot.instances.length, 1);
  assert.equal(parsedRoot.instances[0]!.flags & 1, 1);
  assert.equal(parsedRoot.directories[0]!.clusterCount, compiled.clusterCount);
  assert.equal(parsedRoot.pageDirectory.length, 1);

  // 3. Validate inline MZPG page decodes cleanly through Resource Worker decoder & prepacker
  const mzpgSlice = compiled.rootBin.subarray(
    parsedRoot.rootPagesOffset,
    parsedRoot.rootPagesOffset + parsedRoot.rootPagesBytes
  );
  const prepacked = await decodeAndPrepackMzpgPage(mzpgSlice, {
    globalPageId: 0,
    meshIndex: 0,
    localPageIndex: 0,
    fromCache: false,
    verifyCrc: true,
  });
  assert.equal(prepacked.clusterCount, compiled.clusterCount);
  assert.equal(prepacked.totalTriangles, segU * segV * 2);

  const raw = await decodeMzpgToRawClusters(mzpgSlice);
  assert.equal(raw.clusters.length, compiled.clusterCount);
});

test('parseObjToEngineeringTin triangulates OBJ polygons and computeEngineeringTerrainMatrix anchors ENU on WGS84', () => {
  const obj = [
    '# Simple engineering quad + overhang triangle',
    'v 0 0 0',
    'v 10 0 0',
    'v 10 0 10',
    'v 0 0 10',
    'f 1 2 3 4',
  ].join('\n');
  const tin = parseObjToEngineeringTin(obj, 'wall');
  assert.equal(tin.positions.length, 12);
  assert.equal(tin.indices.length, 6);

  const mat = computeEngineeringTerrainMatrix({
    longitudeDegrees: 7.6586,
    latitudeDegrees: 45.9766,
    heightMeters: 3500,
  }, 30);
  const originWorld = Matrix4.getTranslation(mat, new Cartesian3());
  const expected = Cartesian3.fromDegrees(7.6586, 45.9766, 3500, Ellipsoid.WGS84);
  assert.ok(Cartesian3.distance(originWorld, expected) < 1e-6);
});

test('parseLandXmlToEngineeringTin parses LandXML 1.2 TIN (UTM recentering, non-sequential IDs, hole faces) and compiles cleanly to MZN v1', async () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<LandXML xmlns="http://www.landxml.org/schema/LandXML-1.2" version="1.2">
  <Units><Metric linearUnit="meter" areaUnit="squareMeter"/></Units>
  <Surfaces>
    <Surface name="Quarry Bench TIN">
      <Definition surfType="TIN">
        <Pnts>
          <P id="10">5630100.000 688500.000 100.000</P>
          <P id="20">5630100.000 688600.000 100.000</P>
          <P id="30">5630200.000 688600.000 145.500</P>
          <P id="40">5630200.000 688500.000 145.500</P>
        </Pnts>
        <Faces>
          <F>10 20 30</F>
          <F>10 30 40</F>
          <F i="1">20 30 40</F>
        </Faces>
      </Definition>
    </Surface>
  </Surfaces>
</LandXML>`;

  const parsed = parseLandXmlToEngineeringTin(xml);
  assert.equal(parsed.name, 'Quarry_Bench_TIN');
  assert.equal(parsed.positions.length, 12);
  assert.equal(parsed.indices.length, 6); // 2 visible faces; 1 invisible hole face skipped
  assert.equal(parsed.skippedInvisibleFaces, 1);
  assert.ok(Math.abs(parsed.centroidNorthingMeters - 5630150) < 1e-6);
  assert.ok(Math.abs(parsed.centroidEastingMeters - 688550) < 1e-6);
  // Recentered local ENU coords keep full sub-millimetre precision
  assert.ok(Math.abs(parsed.positions[0]! - -50) < 1e-4);
  assert.ok(Math.abs(parsed.positions[1]! - -50) < 1e-4);

  // Compile straight to MZN v1 and verify full binary integrity + Resource Worker decode
  const compiled = compileEngineeringTinToMzn(parsed);
  const parsedRoot = parseMznRootBin(compiled.rootBin.buffer, true);
  assert.equal(parsedRoot.instances[0]!.flags & 1, 1);
  const mzpg = compiled.rootBin.subarray(
    parsedRoot.rootPagesOffset,
    parsedRoot.rootPagesOffset + parsedRoot.rootPagesBytes
  );
  const prepacked = await decodeAndPrepackMzpgPage(mzpg, {
    globalPageId: 0,
    meshIndex: 0,
    localPageIndex: 0,
    fromCache: false,
    verifyCrc: true,
  });
  assert.equal(prepacked.totalTriangles, 2);
});
