// Original assertion bodies retained; source object fixtures use the same frozen defaults. Apache-2.0.
import {Cartesian3,Color} from "@cesium/core";
import NaturalLightingConfiguration from "../../../src/shared/environment/NaturalLightingConfiguration.js";

describe("Scene/environment/NaturalLightingConfiguration", function () {
  it("publishes complete immutable physical defaults", function () {
    const state = new NaturalLightingConfiguration();
    const snapshot = state.getSnapshot();
    expect(snapshot.moonEnabled).toBe(false);
    expect(snapshot.moonIlluminanceLux).toBe(0.25);
    expect(snapshot.exposureEV100).toBe(15);
    expect(Color.equals(snapshot.moonColor, Color.WHITE)).toBe(true);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.moonColor)).toBe(true);
    expect(state.revision).toBe(0);
  });

  it("clones tint and retains old immutable publications", function () {
    const state = new NaturalLightingConfiguration();
    const before = state.getSnapshot();
    const color = new Color(0.5, 0.25, 0.75, 1);
    expect(state.update({ moonEnabled: true, moonColor: color })).toBe(true);
    const after = state.getSnapshot();
    color.red = 0;
    expect(after.moonColor.red).toBe(0.5);
    expect(after.moonColor instanceof Color).toBe(true);
    expect(before.moonEnabled).toBe(false);
    expect(state.revision).toBe(1);
  });

  it("does not republish equivalent values and treats assignments as full replacements", function () {
    const state = new NaturalLightingConfiguration();
    const notify = jasmine.createSpy("notify");
    state.changed.addEventListener(notify);
    const before = state.getSnapshot();
    expect(state.update({})).toBe(false);
    expect(state.getSnapshot()).toBe(before);
    expect(notify).not.toHaveBeenCalled();
    state.update({
      moonEnabled: true,
      moonIlluminanceLux: 0,
      exposureEV100: 12,
    });
    state.update({ exposureEV100: 14 });
    expect(state.getSnapshot().moonEnabled).toBe(false);
    expect(state.getSnapshot().moonIlluminanceLux).toBe(0.25);
    expect(state.getSnapshot().exposureEV100).toBe(14);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("rejects invalid replacements without side effects", function () {
    const state = new NaturalLightingConfiguration();
    const before = state.getSnapshot();
    const notify = jasmine.createSpy("notify");
    state.changed.addEventListener(notify);
    for (const value of [
      null,
      [],
      1,
      { extra: 1 },
      { moonEnabled: 1 },
      { moonIlluminanceLux: -1 },
      { moonIlluminanceLux: NaN },
      { moonIlluminanceLux: null },
      { moonColor: null },
      { moonColor: new Color(-1, 0, 0) },
      { exposureEV100: Infinity },
      { exposureEV100: -1000 },
      { exposureEV100: 1000 },
      { exposureEV100: null },
    ]) {
      expect(() => state.update(value)).toThrowError(TypeError);
    }
    expect(state.getSnapshot()).toBe(before);
    expect(state.revision).toBe(0);
    expect(notify).not.toHaveBeenCalled();
  });
});
