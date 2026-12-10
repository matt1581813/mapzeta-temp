import assert from 'node:assert/strict';
import { it, mock } from 'node:test';
import { Cartesian3, Ellipsoid } from '@cesium/core';
import { Camera } from '../../../src/render/scene/Camera.js';
import AtmosphereConfiguration from '../../../src/shared/environment/AtmosphereConfiguration.js';
import {
  captureAtmosphereView,
  equalAtmosphereViews,
} from '../../../src/render/features/environment/atmosphere/AtmosphereCoordinates.js';
import type {
  AtmosphereViewSource,
  CapturedAtmosphereView,
} from '../../../src/render/features/environment/atmosphere/AtmosphereView.js';
import { AtmosphereViewState } from '../../../src/render/features/environment/atmosphere/AtmosphereViewState.js';

/**
 * @private Real Camera/core matrices replace only the old CPU fixture's hardcoded arrays; original reuse/publication assertions remain.
 */
function _fixture() {
  const ellipsoid = new Ellipsoid(6360000, 6360000, 6360000);
  const camera = new Camera(
    1280,
    800,
    {
      view: {
        destination: new Cartesian3(0, 0, 6361000),
        orientation: { direction: new Cartesian3(0, 0, -1), up: new Cartesian3(0, 1, 0) },
      },
    },
    ellipsoid
  );
  const resolved = AtmosphereConfiguration.resolve(AtmosphereConfiguration.normalize({ enabled: true }));
  const source: AtmosphereViewSource = {
    positionWC: camera.frameView.positionWC,
    viewMatrix: camera.frameView.viewMatrix,
    inverseProjection: camera.frameView.inverseProjection,
    projectionKind: 'perspective',
    viewRevision: camera.frameView.viewRevision,
    projectionRevision: camera.frameView.projectionRevision,
    viewport: { x: 0, y: 0, width: 1280, height: 800 },
  };
  return {
    ellipsoid,
    camera,
    resolved,
    source,
    state: new AtmosphereViewState(),
    view: undefined as CapturedAtmosphereView | undefined,
    lightRevision: 1,
    generation: 1,
    glow: resolved.solarGlow,
  };
}
type Fixture = ReturnType<typeof _fixture>;
/**
 * @private Execute only actual coordinate capture and state planning/settlement; archive the synchronous plan for assertion.
 */
function _frame(f: Fixture, submitted = true) {
  const frame = f.camera.frameView;
  f.source.viewRevision = frame.viewRevision;
  f.source.projectionRevision = frame.projectionRevision;
  f.view = captureAtmosphereView(f.source, f.ellipsoid, f.resolved.km, f.view);
  const plan = { ...f.state.plan(f.view, f.generation, f.lightRevision, f.glow) };
  f.state.settle(submitted);
  return plan;
}

it('original view: retains published exact Sky/AP and capture on unchanged frames', () => {
  const f = _fixture();
  const first = _frame(f);
  const second = _frame(f);
  assert.equal(first.skyChanged, true);
  assert.equal(first.aerialChanged, true);
  assert.equal(second.skyChanged, false);
  assert.equal(second.aerialChanged, false);
  assert.equal(second.combination, first.combination);
  assert.equal(second.view, first.view);
});
it('original view: glow-only edits change Sky while retaining the actual AP', () => {
  const f = _fixture();
  const first = _frame(f);
  f.glow = AtmosphereConfiguration.resolve(
    AtmosphereConfiguration.normalize({ style: 'dreamyBloomSun' })
  ).solarGlow;
  const next = _frame(f);
  assert.equal(next.skyChanged, true);
  assert.equal(next.aerialChanged, false);
  assert.notEqual(next.combination.skyIndex, first.combination.skyIndex);
  assert.equal(next.combination.aerialIndex, first.combination.aerialIndex);
});
it('original view: discarded glow leaves front and proofs unchanged, then retries the same destination', () => {
  const f = _fixture();
  const first = _frame(f);
  f.glow = AtmosphereConfiguration.resolve(
    AtmosphereConfiguration.normalize({ style: 'dreamyBloomSun' })
  ).solarGlow;
  const discarded = _frame(f, false);
  assert.equal(f.state.front, first.combination);
  const retried = _frame(f);
  assert.equal(retried.skyChanged, true);
  assert.equal(retried.aerialChanged, false);
  assert.equal(retried.combination, discarded.combination);
  assert.equal(f.state.front, retried.combination);
});
it('original view: restoring earlier glow reuses the exact earlier bounded combination', () => {
  const f = _fixture();
  const first = _frame(f);
  const glow = f.glow;
  f.glow = AtmosphereConfiguration.resolve(
    AtmosphereConfiguration.normalize({ style: 'dreamyBloomSun' })
  ).solarGlow;
  _frame(f);
  f.glow = glow;
  const restored = _frame(f);
  assert.equal(restored.skyChanged, false);
  assert.equal(restored.aerialChanged, false);
  assert.equal(restored.combination, first.combination);
});
it('original view: exposure/display color edits cannot enter LUT proof identities', () => {
  const f = _fixture();
  _frame(f);
  f.resolved = AtmosphereConfiguration.resolve(
    AtmosphereConfiguration.normalize({ enabled: true, color: { contrast: 2, saturation: 0 } })
  );
  const next = _frame(f);
  assert.equal(next.skyChanged, false);
  assert.equal(next.aerialChanged, false);
});
it('original view: perspective rotation changes AP and preserves spherical Sky', () => {
  const f = _fixture();
  const first = _frame(f);
  f.camera.setView({
    destination: f.camera.positionWC,
    orientation: { direction: new Cartesian3(0.1, 0, -1), up: new Cartesian3(0, 1, 0) },
  });
  const next = _frame(f);
  assert.equal(next.skyChanged, false);
  assert.equal(next.aerialChanged, true);
  assert.equal(next.combination.skyIndex, first.combination.skyIndex);
  assert.notEqual(next.combination.aerialIndex, first.combination.aerialIndex);
});
it('original view: 240 frames retain exact capture/matrix arrays without serialization', () => {
  const f = _fixture();
  const first = _frame(f);
  const stringify = mock.method(JSON, 'stringify', () => {
    throw new Error('unexpected view stringification');
  });
  try {
    for (let index = 0; index < 240; index++) {
      const current = _frame(f);
      assert.equal(current.view, first.view);
      assert.equal(current.view.inverseProjection, first.view.inverseProjection);
      assert.equal(current.view.inverseViewRotation, first.view.inverseViewRotation);
      assert.equal(current.skyChanged, false);
      assert.equal(current.aerialChanged, false);
    }
  } finally {
    stringify.mock.restore();
  }
});
it('original view: exact A/B/A numeric poses reuse earlier pixels despite newer revisions', () => {
  const f = _fixture();
  const first = _frame(f);
  const orientation = { direction: new Cartesian3(0, 0, -1), up: new Cartesian3(0, 1, 0) };
  f.camera.setView({ destination: new Cartesian3(0, 0, 6362000), orientation });
  _frame(f);
  f.camera.setView({ destination: new Cartesian3(0, 0, 6361000), orientation });
  const restored = _frame(f);
  assert.equal(restored.skyChanged, false);
  assert.equal(restored.aerialChanged, false);
  assert.equal(restored.combination, first.combination);
  assert.notEqual(restored.view, first.view);
  assert.equal(equalAtmosphereViews(first.view, restored.view), true);
});
it('original view: perspective projection edits keep Sky and orthographic viewport edits refresh both', () => {
  const f = _fixture();
  _frame(f);
  f.camera.setProjection({ kind: 'perspective', fov: Math.PI / 4, near: 1, far: 5e8 });
  let next = _frame(f);
  assert.equal(next.skyChanged, false);
  assert.equal(next.aerialChanged, true);
  f.camera.setProjection({ kind: 'orthographic', width: 2000, near: 1, far: 1e8 });
  f.source.projectionKind = 'orthographic';
  next = _frame(f);
  assert.equal(next.skyChanged, true);
  assert.equal(next.aerialChanged, true);
  f.source.viewport.x = 1;
  next = _frame(f);
  assert.equal(next.skyChanged, true);
  assert.equal(next.aerialChanged, true);
});
it('original view: actual illumination or medium-generation changes refresh both proofs', () => {
  const f = _fixture();
  _frame(f);
  f.lightRevision++;
  let next = _frame(f);
  assert.equal(next.skyChanged, true);
  assert.equal(next.aerialChanged, true);
  f.generation++;
  next = _frame(f);
  assert.equal(next.skyChanged, true);
  assert.equal(next.aerialChanged, true);
});
it('MapZeta mutable frame: equal-aspect physical resize invalidates AP without relying on projection revision', () => {
  const f = _fixture();
  const first = _frame(f);
  f.source.viewport.width *= 2;
  f.source.viewport.height *= 2;
  const next = _frame(f);
  assert.notEqual(next.view, first.view);
  assert.equal(next.skyChanged, false);
  assert.equal(next.aerialChanged, true);
  assert.equal(next.view.viewport[2], 2560);
});
it('MapZeta mutable frame: projection kind participates even when a producer retains its numeric revision', () => {
  const f = _fixture();
  const first = _frame(f);
  f.source.projectionKind = 'orthographic';
  const next = _frame(f);
  assert.notEqual(next.view, first.view);
  assert.equal(next.view.orthographic, true);
  assert.equal(next.skyChanged, true);
  assert.equal(next.aerialChanged, true);
});
it('view planner refuses overlapping plans and never replaces the front on discard', () => {
  const f = _fixture();
  const first = _frame(f);
  f.state.plan(first.view, 1, 2, f.glow);
  assert.throws(() => f.state.plan(first.view, 1, 2, f.glow), /active|open/);
  f.state.settle(false);
  assert.equal(f.state.front, first.combination);
});
