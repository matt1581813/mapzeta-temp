// Original assertion bodies retained; source object fixtures use the same frozen defaults. Apache-2.0.
import {Cartesian3,Color} from "@cesium/core";
import NaturalLightingState from "../../../src/render/features/environment/lighting/NaturalLightingState.js";

/** Builds independent collinear full-Moon geometry, without the production ephemeris. */
function _celestial() {
  return {
    sunDirectionWC: new Cartesian3(1, 0, 0),
    moonDirectionWC: new Cartesian3(-1, 0, 0),
    sunPositionWC: new Cartesian3(150e9, 0, 0),
    moonPositionWC: new Cartesian3(-384e6, 0, 0),
  };
}

describe("Scene/environment/NaturalLightingState", function () {
  it("captures lunar position and changes revision when distance changes without direction", function () {
    const state = new NaturalLightingState();
    const options = {
      light: _sunLight(),
      celestialState: _celestial(),
      moonOptions: { moonEnabled: true },
    };
    state.update(options);
    const first = state.getSnapshot();
    expect(first.moonPosition).toEqual([-384e6, 0, 0]);
    options.celestialState.moonPositionWC.x = -400e6;
    expect(state.update(options)).toBe(true);
    expect(state.getSnapshot().moonPosition).toEqual([-400e6, 0, 0]);
    expect(first.moonPosition).toEqual([-384e6, 0, 0]);
    expect(state.update(options)).toBe(false);
    options.celestialState.moonPositionWC.x = Infinity;
    expect(() => state.update(options)).toThrowError(TypeError);
    expect(state.getSnapshot().moonPosition).toEqual([-400e6, 0, 0]);
  });

  it("converts legacy intensity without relabelling it as lux", function () {
    expect(NaturalLightingState.resolveIlluminanceLux(_sunLight())).toBe(
      100000,
    );
    expect(NaturalLightingState.resolveIlluminanceLux({ intensity: 1 })).toBe(
      50000,
    );
  });

  it("gives explicit zero lux priority and restores retained intensity", function () {
    const light = { intensity: 2, illuminanceLux: 0 };
    expect(NaturalLightingState.resolveIlluminanceLux(light)).toBe(0);
    light.intensity = 3;
    expect(NaturalLightingState.resolveIlluminanceLux(light)).toBe(0);
    light.illuminanceLux = undefined;
    expect(NaturalLightingState.resolveIlluminanceLux(light)).toBe(150000);
    expect(light.intensity).toBe(3);
  });

  it("rejects invalid lux rather than falling back to intensity", function () {
    for (const illuminanceLux of [null, -1, NaN, Infinity, "2"]) {
      expect(function () {
        NaturalLightingState.resolveIlluminanceLux({
          intensity: 2,
          illuminanceLux,
        });
      }).toThrowError(TypeError);
    }
    expect(function () {
      NaturalLightingState.resolveIlluminanceLux({
        intensity: Number.MAX_VALUE,
      });
    }).toThrowError(TypeError);
  });

  it("does not publish when effective lux or camera-independent data is unchanged", function () {
    const state = new NaturalLightingState();
    const light = _sunLight();
    light.illuminanceLux = 500;
    const options = { light, celestialState: _celestial() };
    expect(state.update(options)).toBe(true);
    const first = state.getSnapshot();
    light.intensity = 12;
    expect(state.update(options)).toBe(false);
    expect(state.getSnapshot()).toBe(first);
    light.illuminanceLux = 600;
    expect(state.update(options)).toBe(true);
    expect(state.getSnapshot().revision).toBe(2);
    expect(first.illuminanceLux).toBe(500);
  });

  it("keeps immutable snapshots and captures tint only on notification", function () {
    const state = new NaturalLightingState();
    const light = _sunLight();
    const options = { light, celestialState: _celestial() };
    state.update(options);
    const first = state.getSnapshot();
    light.color.red = 0.25;
    expect(first.color[0]).toBe(1);
    expect(Object.isFrozen(first.color)).toBe(true);
    expect(state.update(options)).toBe(true);
    expect(state.getSnapshot().color[0]).toBe(0.25);
  });

  it("reverses directional emission but not celestial direction", function () {
    const state = new NaturalLightingState();
    state.update({
      celestialState: _celestial(),
      light: _directionalLight({ direction: new Cartesian3(0, 2, 0) }),
    });
    const snapshot = state.getSnapshot();
    expect(snapshot.solar).toBe(false);
    expect(snapshot.direction[1]).toBe(-1);
    expect(snapshot.illuminanceLux).toBe(50000);
  });

  it("applies the full-Moon lux reference and phase once, independently of display", function () {
    const state = new NaturalLightingState();
    const options = {
      celestialState: _celestial(),
      light: _sunLight(),
      moonOptions: {
        moonEnabled: true,
        moonIlluminanceLux: 0.25,
        moonColor: Color.WHITE,
      },
    };
    state.update(options);
    expect(state.getSnapshot().moonIlluminanceLux).toBeCloseTo(0.25, 14);
    options.celestialState.moonPositionWC.x = 384e6;
    options.celestialState.moonDirectionWC.x = 1;
    state.update(options);
    expect(state.getSnapshot().moonIlluminanceLux).toBeCloseTo(0, 14);
    options.moonOptions.moonEnabled = false;
    state.update(options);
    expect(state.getSnapshot().moonIlluminanceLux).toBe(0);
  });

  it("rejects invalid updates without replacing the last valid state", function () {
    const state = new NaturalLightingState();
    const options = { celestialState: _celestial(), light: _sunLight() };
    state.update(options);
    const first = state.getSnapshot();
    options.light.color.red = NaN;
    expect(function () {
      state.update(options);
    }).toThrowError(TypeError);
    expect(state.getSnapshot()).toBe(first);
  });

  it("does not invalidate disabled lunar lighting when lunar parameters move", function () {
    const state = new NaturalLightingState();
    const options = {
      celestialState: _celestial(),
      light: _sunLight(),
      moonOptions: { moonEnabled: false },
    };
    state.update(options);
    const first = state.getSnapshot();
    options.celestialState.moonDirectionWC = Cartesian3.UNIT_Z;
    options.moonOptions.moonIlluminanceLux = 2;
    options.moonOptions.moonColor = Color.RED;
    expect(state.update(options)).toBe(false);
    expect(state.getSnapshot()).toBe(first);
    options.moonOptions.moonEnabled = null;
    expect(function () {
      state.update(options);
    }).toThrowError(TypeError);
    expect(state.getSnapshot()).toBe(first);
  });
});

/** @private Explicit legacy SunLight defaults; photometry is always executed by the real MapZeta state. */
function _sunLight(){return {color:Color.clone(Color.WHITE),intensity:2};}
/** @private Explicit legacy emission-vector input, preserving default intensity/color; not an alias-notification implementation. */
function _directionalLight({direction}){return {direction,color:Color.clone(Color.WHITE),intensity:1};}
