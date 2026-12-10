import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { createFillCase } from '../../fixtures/terrainFill/meshCases.js';
import type { NativeFillCases } from '../../fixtures/terrainFill/meshCases.js';
import {
  captureTerrainFillRequest,
  readTerrainFillRequest,
  readTerrainFillResult,
} from '../../../src/shared/data/TerrainFillRequest.js';
import { createTerrainFillMesh } from '../../../src/shared/terrain/createTerrainFillMesh.js';
import {
  readResourceReply,
  RESOURCE_PROTOCOL_VERSION,
} from '../../../src/shared/protocol/ResourceProtocol.js';

const fixture = JSON.parse(
  readFileSync('tests/fixtures/terrainFill/nativeMeshes.json', 'utf8')
) as NativeFillCases;
for (const item of fixture.cases) {
  it(`clone-safe fill request retains original geometry: ${item.name}`, () => {
    const input = createFillCase(fixture, item);
    const request = captureTerrainFillRequest(input);
    const received = readTerrainFillRequest(structuredClone(request));
    const result = createTerrainFillMesh(received);
    for (let i = 0; i < item.expected.vertices.length; i++) {
      assert.ok(Math.abs(result.vertices[i]! - item.expected.vertices[i]!) < 1e-5, `vertex ${i}`);
    }
    assert.deepEqual([...result.indices], item.expected.indices);
    assert.deepEqual([...result.heights], item.expected.heights);
    assert.equal(
      readTerrainFillResult(result).vertices,
      result.vertices,
      'admission must not copy native geometry storage'
    );
  });
}

it('captures mutable dirty state once and sends each repeated source once, without unused triangle data', () => {
  const item = fixture.cases.find((c) => c.name === 'adjacent-edges')!;
  const input = createFillCase(fixture, item);
  const source = input.west[0]!;
  let dirty = true;
  const live = {
    tile: source.tile,
    mesh: source.mesh,
    get dirty() {
      return dirty;
    },
  };
  const request = captureTerrainFillRequest({ ...input, west: [live], northwest: live, southwest: live });
  dirty = false;
  assert.equal(request.sources.length, 4);
  assert.equal(request.west[0], request.northwest);
  assert.equal(request.west[0], request.southwest);
  assert.equal(request.sources[request.west[0]!]!.dirty, true);
  assert.equal('indices' in request.sources[0]!.mesh, false);
  assert.equal(
    request.sources[0]!.mesh.vertices,
    source.mesh.vertices,
    'sender must not deep-copy its owned mesh before native structured clone'
  );
});

it('rejects malformed new requests at the receiving boundary', () => {
  const input = createFillCase(
    fixture,
    fixture.cases.find((c) => c.name === 'adjacent-edges')!
  );
  const wire = captureTerrainFillRequest(input);
  for (const bad of [
    { ...wire, maximumGeometricError: 0 },
    { ...wire, minimumHeight: 10, maximumHeight: 0 },
    { ...wire, west: [999] },
    { ...wire, northwest: -2 },
    { ...wire, sources: [{ ...wire.sources[0], dirty: 'yes' }] },
    { ...wire, extra: true },
  ]) {
    assert.throws(() => readTerrainFillRequest(bad));
  }
  const malformed = structuredClone(wire);
  malformed.sources[0]!.mesh.edges.west[0] = 65535;
  assert.throws(() => readTerrainFillRequest(malformed));
});

it('rejects incompatible result layouts before GPU publication', () => {
  const mesh = createTerrainFillMesh(createFillCase(fixture, fixture.cases[0]!));
  for (const bad of [
    { ...mesh, vertices: new Float32Array(7) },
    { ...mesh, heights: new Float32Array(1) },
    { ...mesh, indices: new Uint16Array([65535, 0, 1]) },
    { ...mesh, center: [NaN, 0, 0] },
    { ...mesh, surfaceVertexCount: 999 },
  ]) {
    assert.throws(() => readTerrainFillResult(bad));
  }
  assert.equal(
    readResourceReply({
      type: 'result',
      version: RESOURCE_PROTOCOL_VERSION,
      id: 1,
      operation: 'terrainFill',
      success: true,
      result: mesh,
    }).type,
    'result'
  );
  assert.throws(() =>
    readResourceReply({
      type: 'result',
      version: 7,
      id: 1,
      operation: 'terrainFill',
      success: true,
      result: mesh,
    })
  );
});
