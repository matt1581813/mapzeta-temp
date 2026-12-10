import {Ellipsoid} from "@cesium/core";
import {Cartesian3} from "@cesium/core";
import {
  mapAtmospherePosition,
  atmosphereRelativeHeight,
  atmosphereRayShell,
  getAtmosphereAerialDepthRange,
} from "../../../src/render/features/environment/atmosphere/AtmosphereCoordinates.js";

describe("Scene/environment/atmosphere Float64 ellipsoid and shell coordinates", () => {
  it("bounds the whole physical medium without a fixed orbital distance cutoff", () => {
    const medium = { bottomRadius: 6360, atmosphereHeight: 60 };
    for (const height of [0, 1, 400, 36000]) {
      const view = {
        observer: [0, 0, 6360 + height],
        mapScale: [0.001, 0.001, 0.001],
        orthographic: false,
      };
      const range = getAtmosphereAerialDepthRange(view, medium);
      const expected =
        1000 * (Math.sqrt(height * (12720 + height)) + Math.sqrt(60 * 12780));
      expect(range).toBeCloseTo(expected, 6);
      expect(range).toBeGreaterThan(height * 1000);
    }
  });
  it("includes off-centre orthographic origins and ellipsoid scaling", () => {
    const view = {
      observer: [0, 0, 6760],
      mapScale: [0.001, 0.0009, 0.0011],
      orthographic: false,
      inverseProjection: [
        1000000, 0, 0, 0, 0, 500000, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
      ],
    };
    expect(
      getAtmosphereAerialDepthRange(
        { ...view, orthographic: true },
        { bottomRadius: 6360, atmosphereHeight: 60 },
      ),
    ).toBeGreaterThan(
      getAtmosphereAerialDepthRange(view, {
        bottomRadius: 6360,
        atmosphereHeight: 60,
      }),
    );
  });
  it("maps equator, high latitude and both poles to the same physical lower boundary", () => {
    const e = Ellipsoid.WGS84;
    const radii = [e.radii.x, e.radii.y, e.radii.z];
    for (const latitude of [0, 70, 90, -90]) {
      const position = Cartesian3.fromDegrees(13, latitude, 0, e);
      const q = mapAtmospherePosition(
        [position.x, position.y, position.z],
        radii,
        6360000,
      );
      expect(Math.hypot(...q)).toBeCloseTo(6360, 10);
    }
  });
  it("preserves Float64 centimetre-scale relative altitude increments", () => {
    const origin = [0, 0, 6360.00001];
    expect(
      atmosphereRelativeHeight(origin, 0.00001, [0, 0, 0.00001]),
    ).toBeCloseTo(0.00002, 14);
  });
  it("keeps orbital shell entry and genuine space misses without clamping", () => {
    const hit = atmosphereRayShell([0, 0, 6760], [0, 0, -1], 6360, 6420);
    expect(hit.entry).toBe(340);
    expect(hit.exit).toBe(400);
    expect(hit.ground).toBe(true);
    expect(
      atmosphereRayShell([0, 0, 6760], [1, 0, 0], 6360, 6420),
    ).toBeUndefined();
    expect(
      atmosphereRayShell([0, 0, 6760], [0, 0, 1], 6360, 6420),
    ).toBeUndefined();
  });
  it("terminates ground rays and rejects underground coordinates", () => {
    const down = atmosphereRayShell([0, 0, 6360.1], [0, 0, -1], 6360, 6420);
    expect(down.exit).toBeCloseTo(0.1, 8);
    expect(down.ground).toBe(true);
    expect(
      atmosphereRayShell([0, 0, 6300], [0, 0, 1], 6360, 6420),
    ).toBeUndefined();
  });
});
