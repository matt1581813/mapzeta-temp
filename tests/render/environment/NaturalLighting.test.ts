import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Cartesian3, Color } from '@cesium/core';
import NaturalLightingConfiguration from '../../../src/shared/environment/NaturalLightingConfiguration.js';
import NaturalLightingState from '../../../src/render/features/environment/lighting/NaturalLightingState.js';
import NaturalLightingGeometry from '../../../src/shared/lighting/NaturalLightingGeometry.js';
import {
  SCENE_COLOR_SCALE,
  decodeSceneSrgb,
  getDisplayExposureMultiplier,
  getScenePreExposure,
} from '../../../src/shared/color/SceneColorEncoding.js';

it('lighting configuration rejects an executable external field without reading it or publishing', () => {
  const state = new NaturalLightingConfiguration();
  const previous = state.getSnapshot();
  let calls = 0;
  assert.throws(
    () =>
      state.update({
        get moonEnabled() {
          calls++;
          return true;
        },
      }),
    TypeError
  );
  assert.equal(calls, 0);
  assert.equal(state.getSnapshot(), previous);
  assert.equal(state.revision, 0);
});
it('lighting configuration captures Color data without invoking component accessors', () => {
  const state = new NaturalLightingConfiguration();
  const previous = state.getSnapshot();
  let calls = 0;
  assert.throws(
    () =>
      state.update({
        moonColor: {
          get red() {
            calls++;
            return 1;
          },
          green: 1,
          blue: 1,
          alpha: 1,
        },
      }),
    TypeError
  );
  assert.equal(calls, 0);
  assert.equal(state.getSnapshot(), previous);
});
it('display exposure does not enter the effective physical light snapshot', () => {
  const configuration = new NaturalLightingConfiguration();
  const state = new NaturalLightingState();
  const light = { intensity: 2, color: Color.WHITE };
  const celestialState = {
    sunDirectionWC: Cartesian3.UNIT_X,
    moonDirectionWC: Cartesian3.UNIT_Y,
    sunPositionWC: new Cartesian3(150e9, 0, 0),
    moonPositionWC: new Cartesian3(0, 384e6, 0),
  };
  state.update({ light, celestialState, moonOptions: configuration.getSnapshot() });
  const previous = state.getSnapshot();
  configuration.update({ exposureEV100: 12 });
  assert.equal(state.update({ light, celestialState, moonOptions: configuration.getSnapshot() }), false);
  assert.equal(state.getSnapshot(), previous);
  assert.equal(previous!.illuminanceLux, 100000);
});
it('original Lambert phase preserves new/full endpoints within floating rounding and quarter brightness', () => {
  assert.ok(Math.abs(NaturalLightingGeometry.moonBrightness(-1)) < 1e-15);
  assert.equal(NaturalLightingGeometry.moonBrightness(1), 1);
  assert.ok(Math.abs(NaturalLightingGeometry.moonBrightness(0) - 1 / Math.PI) < 1e-15);
  assert.equal(
    NaturalLightingGeometry.phaseCosine(new Cartesian3(2, 0, 0), Cartesian3.ZERO, new Cartesian3(0, 3, 0)),
    0
  );
});
it('changing only the moonlight direction preserves phase-adjusted lux and restores the ephemeris on reset', () => {
  const config = new NaturalLightingConfiguration();
  const state = new NaturalLightingState();
  const light = { intensity: 2, color: Color.WHITE };
  const celestialState = {
    sunDirectionWC: Cartesian3.UNIT_X, moonDirectionWC: Cartesian3.UNIT_Y,
    sunPositionWC: new Cartesian3(150e9, 0, 0), moonPositionWC: new Cartesian3(0, 384e6, 0),
  };
  const source = { moonEnabled: true, moonIlluminanceLux: 3.746 };
  config.update(source);
  const apply = () => state.update({ light, celestialState, moonOptions: config.getSnapshot() });
  apply();
  const ephemeris = state.getSnapshot()!;
  const direction = [3, 0, 4];
  config.update({ ...source, moonDirectionWC: direction });
  direction[0] = 7;
  assert.equal(apply(), true);
  const aligned = state.getSnapshot()!;
  assert.deepEqual(aligned.moonDirection, [.6, 0, .8]);
  assert.equal(aligned.moonDirectional, true);
  assert.equal(aligned.moonIlluminanceLux, ephemeris.moonIlluminanceLux);
  assert.equal(config.update({ ...source, moonDirectionWC: [6, 0, 8] }), false);
  assert.throws(() => config.update({ ...source, moonDirectionWC: [0, 0, 0] }), TypeError);
  config.update(source);
  assert.equal(apply(), true);
  assert.equal(state.getSnapshot()!.moonDirectional, false);
  assert.deepEqual(state.getSnapshot()!.moonDirection, ephemeris.moonDirection);
});
it('apparent body geometry reuses its result and rejects an observer inside the real body', () => {
  const result = new Cartesian3(4, 5, 6);
  const angle = NaturalLightingGeometry.apparentBody(new Cartesian3(10, 0, 0), Cartesian3.ZERO, 1, result);
  assert.ok(Math.abs(angle - 0.1001674211615598) < 1e-15);
  assert.ok(Cartesian3.equals(result, Cartesian3.UNIT_X));
  assert.throws(
    () => NaturalLightingGeometry.apparentBody(Cartesian3.ZERO, Cartesian3.ZERO, 1, result),
    RangeError
  );
});
it('shared sRGB decoding preserves original black/white and transfer-function boundary', () => {
  assert.equal(decodeSceneSrgb(0), 0);
  assert.equal(decodeSceneSrgb(1), 1);
  assert.ok(Math.abs(decodeSceneSrgb(0.04045) - 0.0031308049535603713) < 1e-15);
  assert.ok(decodeSceneSrgb(0.04045 + 1e-6) > decodeSceneSrgb(0.04045));
});
it('fixed storage scale, one EV stop and paired pre-exposure have their original independent meanings', () => {
  assert.equal(SCENE_COLOR_SCALE, 1 / 65536);
  const original = getDisplayExposureMultiplier();
  assert.ok(Math.abs(original - 5 / 3) < 1e-15);
  assert.equal(getDisplayExposureMultiplier(16), original / 2);
  assert.equal(getDisplayExposureMultiplier(15, 2), original / 2);
});
it('pre-exposure retains actual FP16 headroom while compensating the same display signal', () => {
  const radiance = 2 ** 40;
  const scale = getScenePreExposure(15, radiance);
  const stored = radiance * SCENE_COLOR_SCALE * scale;
  assert.ok(scale > 0 && scale < 1);
  assert.ok(stored <= 32752);
  assert.ok(
    Math.abs(getDisplayExposureMultiplier(15, scale) * scale - getDisplayExposureMultiplier(15)) < 1e-12
  );
  assert.equal(getScenePreExposure(15, 0), 1);
});
it('unrepresentable exposure and radiance fail at their value boundary', () => {
  for (const exposure of [-1000, 1000, NaN, Infinity]) {
    assert.throws(() => getDisplayExposureMultiplier(exposure), TypeError);
  }
  for (const multiplier of [0, -1, Infinity]) {
    assert.throws(() => getDisplayExposureMultiplier(15, multiplier), TypeError);
  }
  assert.throws(() => getScenePreExposure(15, -1), TypeError);
  assert.throws(() => getScenePreExposure(15, Number.MAX_VALUE), RangeError);
});
