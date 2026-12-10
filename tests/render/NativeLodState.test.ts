import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Cartesian3, Matrix4, FixedFrameTransforms } from '@cesium/core';
import { Camera } from '../../src/render/scene/Camera.js';
import { NativeLodState } from '../../src/render/features/virtualGeometry/NativeLodState.js';
import { projectNativeEdgeScales } from '../../src/render/features/virtualGeometry/projectNativeEdgeScales.js';
import { encodeNativeLodBinaryDirectory } from '../../src/shared/nanite/NativeLodBinaryDirectory.js';
import { residentLodDirectory } from '../../src/resource/loaders/nanite/mztt/residentLodDirectory.js';
import { readNativeLodDirectory } from '../../src/shared/nanite/NativeLodDirectory.js';
const path =
  'D:/aitmp/mapzeta-nanite/artifacts/migration/naniteUe/2026-11-13-native-runtime-lod/sidecars/mesh90.lod.json';
const placement = FixedFrameTransforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(116.459, 39.912, 150));
const forward = Matrix4.multiplyByPointAsVector(placement, new Cartesian3(0, 1, 0), new Cartesian3());
const up = Matrix4.multiplyByPointAsVector(placement, new Cartesian3(0, 0, 1), new Cartesian3());
/**
 * @private Read real v2 native metrics; no test-generated geometry or inferred LOD tree.
 */
function _state() {
  return new NativeLodState(readNativeLodDirectory(JSON.parse(readFileSync(path, 'utf8'))), placement, {
    maximumPixelsPerEdge: 1,
    hysteresis: 0,
  });
}
/**
 * @private Native Camera with explicit metre-space pose, independent of display/DOM.
 */
function _camera(distance: number) {
  return new Camera(2560, 1440, {
    projection: { kind: 'perspective', fov: Math.PI / 3, near: 0.1, far: 10000 },
    view: {
      destination: Matrix4.multiplyByPoint(placement, new Cartesian3(0, -distance, 0), new Cartesian3()),
      orientation: { direction: forward, up },
    },
  });
}
test('native projected edge scales match analytic spheres, off-axis points, near clipping and orthographic units', () => {
  const result = new Float64Array(2);
  const camera = new Cartesian3(100, 200, 300);
  const direction = Cartesian3.UNIT_Z;
  const spheres = new Float64Array([100, 200, 310, 2, 103, 200, 304, 0, 100, 200, 300, 2, 100, 200, 290, 1]);
  projectNativeEdgeScales(spheres, 0, camera, direction, 1, false, result);
  assert.ok(Math.abs(result[0]! - (8 * Math.sqrt(96)) / 10) < 1e-12);
  assert.equal(result[1], 12);
  projectNativeEdgeScales(spheres, 4, camera, direction, 1, false, result);
  assert.ok(Math.abs(result[0]! - 3.2) < 1e-12);
  assert.ok(Math.abs(result[1]! - 3.2) < 1e-12);
  projectNativeEdgeScales(spheres, 8, camera, direction, 1, false, result);
  assert.ok(Math.abs(result[0]! - 0.5) < 1e-12);
  assert.equal(result[1], 2);
  projectNativeEdgeScales(spheres, 12, camera, direction, 1, false, result);
  assert.deepEqual(Array.from(result), [0, 0]);
  projectNativeEdgeScales(spheres, 0, camera, direction, 1, true, result);
  assert.deepEqual(Array.from(result), [1, 1]);
});
test('missing detail groups request one page and retain the complete 504-triangle root fallback', () => {
  const state = _state();
  const camera = _camera(50);
  state.setPageReady(0, true);
  state.select(camera, 1440);
  assert.equal(state.triangleCount, 504);
  assert.equal(state.clusterCount, 8);
  assert.deepEqual(Array.from(state.requestedPages.subarray(0, state.requestCount)), [1]);
  assert.equal(state.spanCount, 1);
});
test('native hierarchy AND cluster errors select coarsest/cross-page/middle/full cuts by physical projection', () => {
  for (const [distance, triangles] of [
    [5000, 126],
    [1500, 882],
    [800, 1764],
    [50, 3500],
  ]) {
    const state = _state();
    state.setPageReady(0, true);
    state.setPageReady(1, true);
    state.select(_camera(distance!), 1440);
    assert.equal(state.triangleCount, triangles, `distance ${distance}`);
    assert.equal(state.spanCount, 1);
    assert.equal(state.requestCount, 0);
  }
});
test('logical loss of a detail page restores parent fallback and stable views reuse all selection containers', () => {
  const state = _state();
  const camera = _camera(50);
  state.setPageReady(0, true);
  state.setPageReady(1, true);
  state.select(camera, 1440);
  const spans = state.spans;
  const mask = state.selected;
  const requests = state.requestedPages;
  const revision = state.revision;
  const passes = state.selectionPasses;
  state.select(camera, 1440);
  assert.equal(state.revision, revision);
  assert.equal(state.selectionPasses, passes);
  assert.equal(state.spans, spans);
  assert.equal(state.selected, mask);
  assert.equal(state.requestedPages, requests);
  state.setPageReady(1, false);
  state.select(camera, 1440);
  assert.equal(state.triangleCount, 504);
});
test('orthographic zoom selects native LOD without a distance proxy and off-frustum parts generate no requests', () => {
  const state = _state();
  const camera = _camera(50);
  state.setPageReady(0, true);
  state.setPageReady(1, true);
  camera.setProjection({ kind: 'orthographic', width: 10000, near: 0.1, far: 10000 });
  state.select(camera, 1440);
  assert.equal(state.triangleCount, 126);
  camera.setProjection({ kind: 'orthographic', width: 100, near: 0.1, far: 10000 });
  state.select(camera, 1440);
  assert.equal(state.triangleCount, 3500);
  camera.setView({
    destination: Matrix4.multiplyByPoint(placement, new Cartesian3(0, -50, 0), new Cartesian3()),
    orientation: { direction: Cartesian3.negate(forward, new Cartesian3()), up },
  });
  state.select(camera, 1440);
  assert.equal(state.clusterCount, 0);
  assert.equal(state.requestCount, 0);
});
test('quality hysteresis retains a complete native cut inside its coherent pixel band', () => {
  const strict = _state();
  const band = _state();
  const camera = _camera(1100);
  band.configure({ hysteresis: 0.1 });
  for (const state of [strict, band]) {
    state.setPageReady(0, true);
    state.setPageReady(1, true);
    state.select(camera, 1440);
    assert.equal(state.triangleCount, 882);
  }
  const revision = band.revision;
  camera.setView({
    destination: Matrix4.multiplyByPoint(placement, new Cartesian3(0, -950, 0), new Cartesian3()),
    orientation: { direction: forward, up },
  });
  strict.select(camera, 1440);
  band.select(camera, 1440);
  assert.equal(strict.triangleCount, 1764);
  assert.equal(band.triangleCount, 882);
  assert.equal(band.revision, revision);
  camera.setView({
    destination: Matrix4.multiplyByPoint(placement, new Cartesian3(0, -800, 0), new Cartesian3()),
    orientation: { direction: forward, up },
  });
  band.select(camera, 1440);
  assert.equal(band.triangleCount, 1764);
});
test('nonuniform model scale uses native min-error/max-sphere scales and rejects unsupported shear at preparation', () => {
  const directory = readNativeLodDirectory(JSON.parse(readFileSync(path, 'utf8')));
  const matrix = Matrix4.multiply(placement, Matrix4.fromScale(new Cartesian3(2, 0.5, 1)), new Matrix4());
  const state = new NativeLodState(directory, matrix, { hysteresis: 0 });
  state.setPageReady(0, true);
  state.setPageReady(1, true);
  state.select(_camera(5000), 1440);
  assert.equal(state.triangleCount, 126);
  const shear = Matrix4.fromArray([1, 0, 0, 0, 0.3, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  assert.throws(() => new NativeLodState(directory, shear), /sheared/);
});

test('borrowed view planes preserve independent LOD cuts and demand across projection, viewport and residency changes', () => {
  const standalone = _state();
  const shared = _state();
  const camera = _camera(800);
  for (const state of [standalone, shared]) {
    state.configure({ hysteresis: 0.1 });
    state.setPageReady(0, true);
  }
  for (let step = 0; step < 6; step++) {
    if (step === 1 || step === 4) {
      for (const state of [standalone, shared]) {
        state.setPageReady(1, step === 1);
      }
    } else if (step === 2) {
      camera.setProjection({ kind: 'orthographic', width: 10000, near: 0.1, far: 10000 });
    } else if (step === 3) {
      camera.setProjection({ kind: 'orthographic', width: 100, near: 0.1, far: 10000 });
    } else if (step === 5) {
      camera.resize(1920, 1080);
      camera.setProjection({ kind: 'perspective', fov: Math.PI / 3, near: 0.1, far: 10000 });
    }
    const height = step === 5 ? 1080 : 1440;
    standalone.select(camera, height);
    const volume = camera.frustum.computeCullingVolume(camera.positionWC, camera.directionWC, camera.upWC);
    const frustum = camera.frustum;
    const compute = frustum.computeCullingVolume;
    let calls = 0;
    frustum.computeCullingVolume = function (position, direction, up) {
      calls++;
      return compute.call(this, position, direction, up);
    };
    try {
      shared.select(camera, height, volume);
      assert.equal(calls, 0, 'An admitted shared volume must not be recomputed by the component.');
    } finally {
      frustum.computeCullingVolume = compute;
    }
    assert.deepEqual(shared.selected, standalone.selected);
    assert.deepEqual(shared.spans, standalone.spans);
    assert.deepEqual(shared.requestedPages, standalone.requestedPages);
    for (const field of [
      'revision',
      'spanCount',
      'requestCount',
      'clusterCount',
      'triangleCount',
      'selectionPasses',
    ] as const) {
      assert.equal(shared[field], standalone[field], field);
    }
  }
});

test('demand work changes on requested IDs or residency, independently of view scans and cut revisions', () => {
  const state = _state();
  const camera = _camera(50);
  state.setPageReady(0, true);
  state.select(camera, 1440);
  const initial = state.demandRevision;
  assert.equal(initial, 1);
  const scan = state.selectionPasses;
  camera.setView({
    destination: Matrix4.multiplyByPoint(placement, new Cartesian3(0.000001, -50, 0), new Cartesian3()),
    orientation: { direction: forward, up },
  });
  state.select(camera, 1440);
  assert.equal(state.selectionPasses, scan + 1);
  assert.equal(state.demandRevision, initial);
  state.setPageReady(1, true);
  state.select(camera, 1440);
  assert.equal(state.demandRevision, initial + 1);
  assert.equal(state.requestCount, 0);
  camera.setView({
    destination: Matrix4.multiplyByPoint(placement, new Cartesian3(0, -5000, 0), new Cartesian3()),
    orientation: { direction: forward, up },
  });
  state.select(camera, 1440);
  assert.equal(
    state.demandRevision,
    initial + 1,
    'A new cut with the same empty demand needs no request work.'
  );
  state.setPageReady(1, false);
  state.select(camera, 1440);
  assert.equal(state.requestCount, 0);
  assert.equal(
    state.demandRevision,
    initial + 2,
    'Readiness changes wake pending dependency/preload work even with no new IDs.'
  );
});

test('reuses an admitted MZTT directory and validates a replacement backing independently', () => {
  const source = readNativeLodDirectory(JSON.parse(readFileSync(path, 'utf8')));
  const bytes = encodeNativeLodBinaryDirectory(source);
  const directory = residentLodDirectory(bytes);
  assert.equal(directory.resource, source.resource);
  assert.equal(directory.vertexCount, source.vertexCount);
  assert.equal(directory.indexCount, source.indexCount);
  assert.equal(directory.pages.length, source.pages.length);
  for (let i = 0; i < directory.pages.length; i++) {
    const page = directory.pages[i]!;
    assert.ok(page.clusters instanceof Uint32Array && page.clusters.buffer === bytes);
    assert.ok(page.dependencies instanceof Uint32Array && page.dependencies.buffer === bytes);
  }
  assert.equal(residentLodDirectory(bytes), directory);
  const damaged = bytes.slice(0);
  new Uint32Array(damaged)[3] = 0; // Declared vertex total disagrees with the intact pages.
  assert.throws(() => residentLodDirectory(damaged), /output budget/);
  assert.equal(residentLodDirectory(bytes), directory);
});
