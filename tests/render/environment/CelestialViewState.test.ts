import assert from 'node:assert/strict';
import { it, mock } from 'node:test';
import { Cartesian3, Color, Ellipsoid, Math as CesiumMath, Matrix3, Matrix4 } from '@cesium/core';
import { Camera } from '../../../src/render/scene/Camera.js';
import {
  SolarViewState,
  SOLAR_LUMINANCE,
} from '../../../src/render/features/environment/celestial/SolarViewState.js';
import { SCENE_COLOR_SCALE } from '../../../src/shared/color/SceneColorEncoding.js';
import { LunarViewState } from '../../../src/render/features/environment/celestial/LunarViewState.js';
import {
  isSolarDiskOutsideView,
  isLunarDiskOutsideView,
} from '../../../src/render/features/environment/celestial/isCelestialBodyOutsideView.js';

/**
 * @private Actual Camera/FrameView supplies world position and already computed inverse; no copied view math or GPU stand-in.
 */
function _fixture() {
  const earth = new Ellipsoid(6360000, 6360000, 6360000);
  const camera = new Camera(
    256,
    144,
    {
      view: {
        destination: new Cartesian3(0, 0, 6361000),
        orientation: { direction: new Cartesian3(0, 0, -1), up: new Cartesian3(0, 1, 0) },
      },
    },
    earth
  );
  const celestial = {
    sunPositionWC: new Cartesian3(0, 0, -149597870700),
    moonPositionWC: new Cartesian3(0, 0, -384400000),
    moonFixedToWorld: new Matrix3(1, 0, 0, 0, 1, 0, 0, 0, 1),
  };
  return { earth, camera, celestial, sun: new SolarViewState(), moon: new LunarViewState() };
}

it('240 actual FrameView updates retain every solar/lunar uniform vector without JSON or inverse recapture', () => {
  const f = _fixture();
  const view = f.camera.frameView;
  const solar = f.sun.updateFrame(view, f.celestial, f.earth);
  const moon = f.moon.updateFrame(view, f.celestial, f.earth);
  const solarVectors = Object.values(solar.values);
  const moonVectors = Object.values(moon);
  const stringify = mock.method(JSON, 'stringify', () => {
    throw new Error('Celestial frame serialization');
  });
  const inverse = mock.method(Matrix4, 'inverseTransformation', () => {
    throw new Error('Celestial frame inverse recapture');
  });
  try {
    for (let index = 0; index < 240; index++) {
      assert.equal(f.sun.updateFrame(view, f.celestial, f.earth), solar);
      assert.equal(f.moon.updateFrame(view, f.celestial, f.earth), moon);
      isSolarDiskOutsideView(solar);
      isLunarDiskOutsideView(moon);
    }
    for (let index = 0; index < solarVectors.length; index++) {
      assert.equal(Object.values(solar.values)[index], solarVectors[index]);
    }
    for (let index = 0; index < moonVectors.length; index++) {
      assert.equal(Object.values(moon)[index], moonVectors[index]);
    }
  } finally {
    stringify.mock.restore();
    inverse.mock.restore();
  }
});
it('actual moving Camera and IAU orientation rewrite existing vectors while preserving immutable physical parameters', () => {
  const f = _fixture();
  const solar = f.sun.updateFrame(f.camera.frameView, f.celestial, f.earth);
  const lunar = f.moon.updateFrame(f.camera.frameView, f.celestial, f.earth);
  const sunParameters = f.sun.parameters;
  const moonParameters = f.moon.parameters;
  const ray = solar.values.rayRight;
  const origin = lunar.moonOrigin;
  const oldOrigin = origin.slice();
  const oldLight = lunar.lightDirection.slice();
  f.camera.move(Cartesian3.UNIT_X, 1e6);
  Matrix3.fromRotationY(0.5, f.celestial.moonFixedToWorld);
  assert.equal(f.sun.updateFrame(f.camera.frameView, f.celestial, f.earth), solar);
  assert.equal(f.moon.updateFrame(f.camera.frameView, f.celestial, f.earth), lunar);
  assert.equal(solar.values.rayRight, ray);
  assert.equal(lunar.moonOrigin, origin);
  assert.notDeepEqual(origin, oldOrigin);
  assert.notDeepEqual(lunar.lightDirection, oldLight);
  assert.equal(f.sun.parameters, sunParameters);
  assert.equal(f.moon.parameters, moonParameters);
});
it('frame solar occluder position uses authoritative Camera ECEF storage through pure rotations', () => {
  const f = _fixture();
  f.camera.setView({
    destination: f.camera.positionWC,
    orientation: { direction: new Cartesian3(0.1, 0, -1), up: new Cartesian3(0, 1, 0) },
  });
  const result = f.sun.updateFrame(f.camera.frameView, f.celestial, f.earth);
  assert.equal(result.values.observerScaled[0], f.camera.positionWC.x * f.earth.oneOverRadii.x);
  assert.equal(result.values.observerScaled[1], f.camera.positionWC.y * f.earth.oneOverRadii.y);
  assert.equal(result.values.observerScaled[2], f.camera.positionWC.z * f.earth.oneOverRadii.z);
});
it('explicit retainable solar/lunar captures are unaffected by later borrowed workspace updates', () => {
  const f = _fixture();
  const snapshot = f.camera.captureDepthSnapshot();
  const solar = f.sun.capture(snapshot, f.celestial, f.earth, 1);
  const moon = f.moon.capture(snapshot, f.celestial, f.earth, 1);
  const oldSolar = solar.values.directionCosRadius.slice();
  const oldMoon = moon.moonOrigin.slice();
  f.celestial.sunPositionWC.x = 2e10;
  f.celestial.moonPositionWC.x = 2e7;
  f.sun.updateFrame(f.camera.frameView, f.celestial, undefined);
  f.moon.updateFrame(f.camera.frameView, f.celestial, undefined);
  assert.deepEqual(solar.values.directionCosRadius, oldSolar);
  assert.deepEqual(moon.moonOrigin, oldMoon);
  assert.ok(Object.isFrozen(solar.values.directionCosRadius));
  assert.ok(Object.isFrozen(moon.moonOrigin));
});
it('configured solar/lunar storage matches original explicit capture without rederiving frame photometry', () => {
  const f = _fixture();
  const snapshot = f.camera.captureDepthSnapshot();
  const expectedSun = new SolarViewState().capture(snapshot, f.celestial, f.earth, 0.5);
  const expectedMoon = new LunarViewState().capture(snapshot, f.celestial, f.earth, 2);
  const maximum = mock.method(f.moon, 'getMaximumLuminance', f.moon.getMaximumLuminance);
  f.sun.configureStorage(0.5);
  f.moon.configureStorage(2);
  const calls = maximum.mock.calls.length;
  for (let frame = 0; frame < 240; frame++) {
    assert.deepEqual(f.sun.updateFrame(f.camera.frameView, f.celestial, f.earth).values, expectedSun.values);
    assert.deepEqual(f.moon.updateFrame(f.camera.frameView, f.celestial, f.earth), expectedMoon);
  }
  assert.equal(maximum.mock.calls.length, calls);
  maximum.mock.restore();
});
it('lunar configured explicit zero lux remains dark through changed geometry and failed storage input leaves previous solar radiance intact', () => {
  const f = _fixture();
  f.moon.configureStorage(1, { illuminanceLux: 0, intensity: 100, color: Color.WHITE });
  f.sun.configureStorage(0.5);
  const solar = f.sun.frame.values.radianceScale.slice();
  assert.throws(() => f.sun.configureStorage(Infinity), /pre-exposure/);
  f.camera.move(Cartesian3.UNIT_X, 1000);
  assert.equal(f.moon.updateFrame(f.camera.frameView, f.celestial, f.earth).lightDirection[3], 0);
  assert.deepEqual(f.sun.updateFrame(f.camera.frameView, f.celestial, f.earth).values.radianceScale, solar);
});
it('original solar shader ABI applies independent pre-exposure once through w, retaining physical RGB radiance', () => {
  const sun = new SolarViewState();
  sun.configureStorage(2 ** -15);
  assert.deepEqual(sun.frame.values.radianceScale, [
    SOLAR_LUMINANCE * SCENE_COLOR_SCALE,
    SOLAR_LUMINANCE * SCENE_COLOR_SCALE,
    SOLAR_LUMINANCE * SCENE_COLOR_SCALE,
    2 ** -15,
  ]);
});

it('scaling sunlight changes the angular radius and outside-body guard while retaining its radiance and vectors', () => {
  const f = _fixture();
  const view = f.camera.frameView;
  const solar = f.sun.updateFrame(view, f.celestial, f.earth);
  const direction = solar.values.directionCosRadius;
  const radiance = solar.values.radianceScale.slice();
  const baseRadius = solar.angularRadius;
  for (const scale of [0.5, 2.5, 1]) {
    f.sun.configureScale(scale);
    assert.equal(f.sun.updateFrame(view, f.celestial, f.earth), solar);
    assert.equal(solar.values.directionCosRadius, direction);
    assert.equal(direction[3], Math.cos(solar.angularRadius));
    assert.ok(Math.abs(Math.sin(solar.angularRadius) / Math.sin(baseRadius) - scale) < 1e-14);
    assert.deepEqual(solar.values.radianceScale, radiance);
  }
  assert.throws(() => f.sun.configureScale(0), RangeError);
  assert.throws(() => f.sun.configureScale(Infinity), RangeError);
  f.celestial.sunPositionWC.z = f.camera.positionWC.z - 1.5 * CesiumMath.SOLAR_RADIUS;
  f.sun.updateFrame(view, f.celestial, f.earth);
  f.sun.configureScale(2);
  assert.throws(() => f.sun.updateFrame(view, f.celestial, f.earth), /outside the body/);
});

it('scaling a triaxial Moon updates the four unit-sphere vectors in place and preserves geodetic UV and lighting', () => {
  const f = _fixture();
  const state = new LunarViewState(new Ellipsoid(1700000, 1800000, 1900000));
  const view = f.camera.frameView;
  const lunar = state.updateFrame(view, f.celestial, f.earth);
  const basis = [lunar.moonOrigin, lunar.moonRight, lunar.moonUp, lunar.moonForward];
  const original = basis.map((values) => values.slice());
  const geodetic = lunar.geodeticScale.slice();
  const light = lunar.lightDirection.slice();
  for (const scale of [0.5, 2, 1]) {
    state.configureScale(scale);
    const result = state.updateFrame(view, f.celestial, f.earth);
    assert.equal(result, lunar);
    const updated = [result.moonOrigin, result.moonRight, result.moonUp, result.moonForward];
    for (let index = 0; index < updated.length; index++) {
      assert.equal(updated[index], basis[index]);
      assert.deepEqual(
        updated[index],
        original[index]!.map((value) => value / scale)
      );
    }
    assert.deepEqual(result.geodeticScale, geodetic);
    assert.deepEqual(result.lightDirection, light);
  }
  assert.throws(() => state.configureScale(-1), RangeError);
  assert.throws(() => state.configureScale(NaN), RangeError);
  assert.deepEqual(state.updateFrame(view, f.celestial, f.earth).moonOrigin, original[0]);
});
