import AtmosphereConfiguration from "../../../src/shared/environment/AtmosphereConfiguration.js";
import {
  atmosphereQualities,
  resolveAtmosphereParameters,
} from "../../../src/shared/environment/AtmosphereParameters.js";
import { createAtmosphereUniformValues } from "../../../src/render/features/environment/atmosphere/AtmosphereUniformValues.js";
import { atmosphereStyleIds } from "../../../src/shared/environment/AtmosphereStyles.js";
import {
  transmission,
  aerialPerspective,
  multipleScattering,
} from "./atmosphereCpuReference.mjs";

/** Packs a fixed view with retained daylight lux and a quarter-lux Moon.
 * @param {object} options quality, heightMeters, cosSunZenith, solar and
 * optional orthographicWidth/atmosphereHeightMeters describe independent cases.
 * @returns {object} Production uniform values, including unchanged physical lux.
 * @throws {Error} Original parameter validation failure.
 * @private
 */
function _storageValues(options) {
  const resolved = AtmosphereConfiguration.resolve(
    AtmosphereConfiguration.normalize({
      enabled: true,
      quality: options.quality ?? "standard",
      parameters: options.atmosphereHeightMeters
        ? { atmosphereHeight: options.atmosphereHeightMeters }
        : {},
    }),
  );
  const halfWidth = (options.orthographicWidth ?? 0) / 2;
  const cosine = options.cosSunZenith ?? -1;
  return createAtmosphereUniformValues(
    resolved,
    {
      observer: [0, 0, resolved.km.bottomRadius + options.heightMeters / 1000],
      height: options.heightMeters / 1000,
      mapScale: [0.001, 0.001, 0.001],
      up: [0, 0, 1],
      tangentX: [1, 0, 0],
      tangentY: [0, 1, 0],
      viewport: [0, 0, 2, 2],
      orthographic: options.orthographicWidth !== undefined,
      inverseProjection: [
        halfWidth,
        0,
        0,
        0,
        0,
        halfWidth,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        -1,
        1,
      ],
      inverseViewRotation: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    },
    {
      solar: options.solar ?? true,
      direction: [Math.sqrt(1 - cosine * cosine), 0, cosine],
      color: [1, 1, 1],
      illuminanceLux: 100000,
      moonDirection: [0.6, 0, 0.8],
      moonColor: [1, 1, 1],
      moonIlluminanceLux: 0.25,
    },
  );
}

describe("Scene/environment/atmosphere parameters and independent CPU oracle", () => {
  it("reserves the fine volume only for high and separates interval precision from display work", () => {
    expect(atmosphereQualities.low.horizonPerspective).toBeUndefined();
    expect(atmosphereQualities.standard.horizonPerspective).toBeUndefined();
    expect(atmosphereQualities.high.horizonPerspective).toEqual([
      192, 152, 160, 8,
    ]);
    expect(atmosphereQualities.low.aerialPerspective).toEqual([16, 24, 32, 4]);
    expect(atmosphereQualities.standard.aerialPerspective).toEqual([
      128, 128, 128, 8,
    ]);
  });
  it("freezes the r3 direction budget while retaining LUT sizes and steps", () => {
    expect(atmosphereQualities.low.multipleScattering).toEqual([16, 16, 12, 2]);
    expect(atmosphereQualities.standard.multipleScattering).toEqual([
      32, 32, 16, 32,
    ]);
    expect(atmosphereQualities.high.multipleScattering).toEqual([
      48, 48, 24, 64,
    ]);
    const standard = AtmosphereConfiguration.resolve(
      AtmosphereConfiguration.normalize({ enabled: true }),
    );
    expect(standard.mediumKey).toContain(
      "ms-height-square-horizon-square-fibonacci-32",
    );
    expect(standard.transmittanceKey).not.toContain("ms-height");
  });
  it("keeps the compact guarded fine lattice at least as dense as the previous consumed band", () => {
    const extent = atmosphereQualities.high.horizonPerspective[1] - 1;
    // Independent inverse of the documented square mapping, including edge clamps.
    for (let i = 1; i < 10000; i++) {
      const h = i / 10000;
      const low = 0.5 - 0.5 * Math.sqrt(Math.min(0.18, h) / h);
      const high = 0.5 + 0.5 * Math.sqrt(Math.min(0.18, 1 - h) / (1 - h));
      const a = Math.max(0, low - 2 / extent);
      const b = Math.min(1, high + 2 / extent);
      expect((b - a) / extent).toBeLessThanOrEqual(1 / 191);
    }
  });
  it("defaults disabled and publishes detached immutable SI overrides", () => {
    const owner = new AtmosphereConfiguration();
    expect(owner.getSnapshot().enabled).toBe(false);
    expect(owner.getSnapshot().quality).toBe("standard");
    expect(AtmosphereConfiguration.normalize({ enabled: true }).quality).toBe(
      "standard",
    );
    const input = {
      enabled: true,
      parameters: { rayleighScattering: [0, 0, 0] },
    };
    owner.update(input);
    input.parameters.rayleighScattering[0] = 1;
    expect(owner.getSnapshot().parameters.rayleighScattering).toEqual([
      0, 0, 0,
    ]);
    expect(
      Object.isFrozen(owner.getSnapshot().parameters.rayleighScattering),
    ).toBe(true);
  });
  it("rejects explicit null at every configuration field and unknown overrides", () => {
    for (const name of ["enabled", "style", "quality", "parameters", "color"]) {
      expect(() =>
        AtmosphereConfiguration.normalize({ [name]: null }),
      ).toThrowError();
    }
    for (const input of [
      { exposureEV100: 12 },
      { parameters: { hdrExposure: 1 } },
      { color: { hue: 1 } },
      { enabled: 1 },
      { quality: "ultra" },
    ]) {
      expect(() => AtmosphereConfiguration.normalize(input)).toThrowError();
    }
  });
  it("does not notify or revise a same-value replacement", () => {
    const owner = new AtmosphereConfiguration();
    const changed = jasmine.createSpy("changed");
    owner.changed.addEventListener(changed);
    owner.update({ enabled: true });
    owner.update({ enabled: true, parameters: {}, color: {} });
    expect(owner.revision).toBe(1);
    expect(changed).toHaveBeenCalledTimes(1);
  });
  it("resolves once on creation, retains equal values and publishes derived data before events", () => {
    const resolve = spyOn(AtmosphereConfiguration, "resolve").and.callThrough();
    const owner = new AtmosphereConfiguration();
    expect(resolve).toHaveBeenCalledTimes(1);
    const initial = owner.getResolved();
    expect(Object.isFrozen(initial)).toBe(true);
    for (let frame = 0; frame < 240; frame++) {
      expect(owner.getResolved()).toBe(initial);
    }
    expect(resolve).toHaveBeenCalledTimes(1);
    const changes = [];
    owner.changed.addEventListener((snapshot) => {
      changes.push({ snapshot, resolved: owner.getResolved() });
    });
    owner.update({ enabled: true, color: { contrast: 2 } });
    const changed = owner.getResolved();
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(changed).not.toBe(initial);
    expect(changed.enabled).toBe(true);
    expect(changed.color.contrast).toBe(2);
    expect(changes).toEqual([
      { snapshot: owner.getSnapshot(), resolved: changed },
    ]);
    owner.update({ enabled: true, parameters: {}, color: { contrast: 2 } });
    expect(owner.getResolved()).toBe(changed);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(owner.revision).toBe(1);
    expect(changes.length).toBe(1);
  });
  it("does not publish partial state after rejected configuration or resolution failure", () => {
    const owner = new AtmosphereConfiguration();
    owner.update({ enabled: true });
    const snapshot = owner.getSnapshot();
    const resolved = owner.getResolved();
    const changed = jasmine.createSpy("changed");
    owner.changed.addEventListener(changed);
    expect(() =>
      owner.update({ parameters: { atmosphereHeight: 1e-40 } }),
    ).toThrowError(TypeError);
    const failure = new Error(
      "controlled configuration-boundary resolution failure",
    );
    spyOn(AtmosphereConfiguration, "resolve").and.throwError(failure);
    expect(() => owner.update({ enabled: true, quality: "high" })).toThrow(
      failure,
    );
    expect(owner.getSnapshot()).toBe(snapshot);
    expect(owner.getResolved()).toBe(resolved);
    expect(owner.revision).toBe(1);
    expect(changed).not.toHaveBeenCalled();
  });
  it("keeps derived configuration instance-local across different public atmosphere owners", () => {
    const first = new AtmosphereConfiguration();
    const second = new AtmosphereConfiguration();
    first.update({
      enabled: true,
      quality: "low",
      parameters: { mieAnisotropy: 0.2 },
    });
    second.update({
      enabled: true,
      quality: "high",
      parameters: { mieAnisotropy: 0.8 },
    });
    const retained = second.getResolved();
    expect(first.getResolved().km.mieAnisotropy).toBe(0.2);
    expect(retained.km.mieAnisotropy).toBe(0.8);
    first.update({ enabled: false });
    expect(second.getResolved()).toBe(retained);
    expect(retained.enabled).toBe(true);
  });
  it("separates transmittance, medium and display dependencies", () => {
    const a = AtmosphereConfiguration.resolve(
      AtmosphereConfiguration.normalize({ enabled: true }),
    );
    const color = AtmosphereConfiguration.resolve(
      AtmosphereConfiguration.normalize({
        enabled: true,
        color: { contrast: 2 },
      }),
    );
    const g = AtmosphereConfiguration.resolve(
      AtmosphereConfiguration.normalize({
        enabled: true,
        parameters: { mieAnisotropy: 0.2 },
      }),
    );
    expect(color.mediumKey).toBe(a.mediumKey);
    expect(g.transmittanceKey).toBe(a.transmittanceKey);
    expect(g.mediumKey).not.toBe(a.mediumKey);
    expect(a.km.rayleighScattering[0]).toBeCloseTo(
      a.parameters.rayleighScattering[0] * 1000,
      14,
    );
    expect(a.km.bottomRadius * 1000).toBe(a.parameters.bottomRadius);
  });
  it("rejects cross-field extinction and ozone violations", () => {
    expect(() =>
      resolveAtmosphereParameters("standardEarth", {
        mieScattering: [1, 1, 1],
      }),
    ).toThrowError();
    expect(() =>
      resolveAtmosphereParameters("standardEarth", { ozonePeakHeight: 10000 }),
    ).toThrowError();
    expect(() =>
      resolveAtmosphereParameters("standardEarth", { groundAlbedo: [1, 0, 0] }),
    ).toThrowError();
  });
  it("rejects positive SI distances that become zero or subnormal GPU divisors", () => {
    for (const name of [
      "bottomRadius",
      "atmosphereHeight",
      "rayleighScaleHeight",
      "mieScaleHeight",
    ]) {
      expect(() =>
        resolveAtmosphereParameters("standardEarth", {
          [name]: Number.MIN_VALUE,
        }),
      ).toThrowError(TypeError);
    }
    for (const name of ["rayleighScaleHeight", "mieScaleHeight"]) {
      expect(() =>
        resolveAtmosphereParameters("standardEarth", { [name]: 1e-40 }),
      ).toThrowError(TypeError);
    }
  });
  it("rejects either ozone interval collapsing after kilometre f32 upload", () => {
    for (const heights of [
      [25000, 25000.00001, 25000.00002],
      [25000, 25000.00001, 40000],
      [10000, 25000, 25000.00001],
    ]) {
      expect(() =>
        resolveAtmosphereParameters("standardEarth", {
          ozoneLowerHeight: heights[0],
          ozonePeakHeight: heights[1],
          ozoneUpperHeight: heights[2],
        }),
      ).toThrowError(TypeError);
    }
  });
  it("rejects collapsed shells and nonrepresentable derived radius or chord squares", () => {
    for (const parameters of [
      { atmosphereHeight: 0.01 },
      { bottomRadius: 1e-20 },
      { bottomRadius: 1e-18 },
      { bottomRadius: 1e23, atmosphereHeight: 1e22 },
      { bottomRadius: 1e18, atmosphereHeight: 1e23 },
      { bottomRadius: 1e18, atmosphereHeight: 1e22 },
    ]) {
      expect(() =>
        resolveAtmosphereParameters("standardEarth", parameters),
      ).toThrowError(TypeError);
    }
  });
  it("rejects coefficient conversion and derived extinction sum overflow", () => {
    for (const parameters of [
      { rayleighScattering: [4e35, 0, 0] },
      {
        rayleighScattering: [1.2e35, 0, 0],
        mieScattering: [0, 0, 0],
        mieExtinction: [1.2e35, 0, 0],
        absorptionExtinction: [1.2e35, 0, 0],
      },
    ]) {
      expect(() =>
        resolveAtmosphereParameters("standardEarth", parameters),
      ).toThrowError(TypeError);
    }
  });
  it("accepts adjacent f32 shell/profile boundaries without rewriting original SI values", () => {
    const parameters = {
      atmosphereHeight: 1000 / 2048,
      rayleighScaleHeight: 2 ** -126 * 1000,
      mieScaleHeight: 2 ** -126 * 1000,
      ozoneLowerHeight: 25000,
      ozonePeakHeight: (25 + 2 ** -19) * 1000,
      ozoneUpperHeight: (25 + 2 ** -18) * 1000,
    };
    const resolved = AtmosphereConfiguration.resolve(
      AtmosphereConfiguration.normalize({ parameters }),
    );
    for (const [name, value] of Object.entries(parameters)) {
      expect(resolved.parameters[name]).toBe(value);
      expect(resolved.km[name]).toBe(value / 1000);
    }
    const values = createAtmosphereUniformValues(resolved);
    const radii = Float32Array.from(values.radii);
    const ozone = Float32Array.from(values.ozone);
    expect(radii[1] - radii[0]).toBe(1 / 2048);
    expect(radii[2]).toBe(2 ** -126);
    expect(radii[3]).toBe(2 ** -126);
    expect(ozone[1] - ozone[0]).toBe(2 ** -19);
    expect(ozone[2] - ozone[1]).toBe(2 ** -19);
    expect(Object.isFrozen(resolved.parameters)).toBe(true);
    expect(Object.isFrozen(resolved.km)).toBe(true);
  });
  it("preserves all existing style values and legal zero-density medium", () => {
    for (const style of atmosphereStyleIds) {
      const resolved = AtmosphereConfiguration.resolve(
        AtmosphereConfiguration.normalize({ style }),
      );
      expect(resolved.parameters.bottomRadius).toBe(6360000);
      expect(resolved.km.bottomRadius).toBe(6360);
      const values = createAtmosphereUniformValues(resolved);
      expect(Float32Array.from(values.radii).every(Number.isFinite)).toBe(true);
      expect(Math.fround(resolved.color.contrast)).toBeGreaterThan(0);
    }
    const zero = resolveAtmosphereParameters("standardEarth", {
      rayleighScattering: [0, 0, 0],
      mieScattering: [0, 0, 0],
      mieExtinction: [0, 0, 0],
      absorptionExtinction: [0, 0, 0],
      groundAlbedo: [0, 0, 0],
    });
    expect(
      transmission(zero.km, [0, 0, zero.km.bottomRadius], [0, 0, 1], 40),
    ).toEqual([1, 1, 1]);
  });
  it("rejects positive contrast that cannot remain positive in shader f32", () => {
    for (const contrast of [0, Number.MIN_VALUE, 2 ** -150, 2 ** -140]) {
      expect(() =>
        AtmosphereConfiguration.normalize({ color: { contrast } }),
      ).toThrowError(TypeError);
    }
  });
  it("accepts minimum normal contrast and zero white balance/saturation without clamping", () => {
    const color = {
      contrast: 2 ** -126,
      whiteBalance: [0, 0, 0],
      saturation: 0,
    };
    const snapshot = AtmosphereConfiguration.normalize({ color });
    const resolved = AtmosphereConfiguration.resolve(snapshot);
    expect(snapshot.color).toEqual(color);
    expect(resolved.color).toEqual(color);
    expect(Math.fround(resolved.color.contrast)).toBe(2 ** -126);
    expect(resolved.color.whiteBalance).toEqual([0, 0, 0]);
    expect(resolved.color.saturation).toBe(0);
    expect(Object.isFrozen(snapshot.color.whiteBalance)).toBe(true);
  });
  it("packs exact lux including zero and preserves moon low-light Float32 values", () => {
    const resolved = AtmosphereConfiguration.resolve(
      AtmosphereConfiguration.normalize({ enabled: true }),
    );
    const view = {
      observer: [0, 0, 6360],
      height: 0,
      mapScale: [0.001, 0.001, 0.001],
      up: [0, 0, 1],
      tangentX: [1, 0, 0],
      tangentY: [0, 1, 0],
      viewport: [0, 0, 32, 32],
      orthographic: false,
    };
    const values = createAtmosphereUniformValues(resolved, view, {
      solar: true,
      direction: [0, 0, 1],
      color: [1, 1, 1],
      illuminanceLux: 0,
      moonDirection: [0, 0, 1],
      moonColor: [1, 1, 1],
      moonIlluminanceLux: 0.25,
    });
    expect(values.sunDirectionLux[3]).toBe(0);
    expect(values.moonDirectionLux[3]).toBe(0.25);
    expect(Math.fround(0.25 / 65536)).toBeGreaterThan(0);
    expect(values.aerialPerspective[3]).toBe(0.25);
  });
  it("retains physical solar lux but preserves lunar storage in deep night at every quality", () => {
    for (const quality of ["low", "standard", "high"]) {
      const values = _storageValues({ quality, heightMeters: 100 });
      expect(values.sunDirectionLux[3]).toBe(100000);
      expect(values.moonDirectionLux[3]).toBe(0.25);
      expect(values.aerialPerspective[3]).toBe(0.25);
    }
  });
  it("accounts for the orbital visible shell rather than using observer height as daylight", () => {
    const values = _storageValues({ heightMeters: 400000 });
    expect(values.aerialPerspective[3]).toBe(0.25);
    expect(values.sunDirectionLux[3]).toBe(100000);
  });
  it("retains solar storage units throughout daylight and twilight", () => {
    for (const cosSunZenith of [1, 0, -0.02, -0.1]) {
      expect(
        _storageValues({ heightMeters: 100, cosSunZenith })
          .aerialPerspective[3],
      ).toBe(100000);
    }
  });
  it("never applies Earth shadow normalization to a non-solar directional source", () => {
    expect(
      _storageValues({ heightMeters: 100, solar: false }).aerialPerspective[3],
    ).toBe(100000);
  });
  it("includes orthographic lateral origins and conservatively retains a world-wide source", () => {
    expect(
      _storageValues({ heightMeters: 1000, orthographicWidth: 2000 })
        .aerialPerspective[3],
    ).toBe(0.25);
    expect(
      _storageValues({ heightMeters: 1000, orthographicWidth: 40000000 })
        .aerialPerspective[3],
    ).toBe(100000);
  });
  it("retains solar headroom when distant observers or thick shells cannot prove full shadow", () => {
    expect(
      _storageValues({ heightMeters: 40000000 }).aerialPerspective[3],
    ).toBe(100000);
    expect(
      _storageValues({ heightMeters: 1000, atmosphereHeightMeters: 1000000 })
        .aerialPerspective[3],
    ).toBe(100000);
  });
  it("independently recovers constant extinction exponential transmission", () => {
    const p = {
      ...resolveAtmosphereParameters("standardEarth").km,
      rayleighScaleHeight: 1e20,
      mieScaleHeight: 1e20,
      rayleighScattering: [0.01, 0.02, 0.03],
      mieExtinction: [0, 0, 0],
      absorptionExtinction: [0, 0, 0],
    };
    const actual = transmission(p, [0, 0, p.bottomRadius], [0, 0, 1], 10);
    actual.forEach((value, i) =>
      expect(value).toBeCloseTo(Math.exp(-(0.01 + i * 0.01) * 10), 12),
    );
  });
  it("independently gives zero-medium T=1 and AP/MS radiance=0", () => {
    const p = {
      ...resolveAtmosphereParameters("standardEarth").km,
      rayleighScattering: [0, 0, 0],
      mieScattering: [0, 0, 0],
      mieExtinction: [0, 0, 0],
      absorptionExtinction: [0, 0, 0],
      groundAlbedo: [0, 0, 0],
    };
    expect(transmission(p, [0, 0, p.bottomRadius], [0, 0, 1], 40)).toEqual([
      1, 1, 1,
    ]);
    expect(
      aerialPerspective(
        p,
        {
          heightMeters: 100,
          cosViewZenith: 0.5,
          distanceMeters: 10000,
          cosLightZenith: 0.8,
          lux: 50000,
        },
        32,
      ).radiance,
    ).toEqual([0, 0, 0]);
    expect(
      multipleScattering(p, 0.1, 0.8, {
        polar: 2,
        azimuth: 2,
        steps: 8,
        transmission: 8,
      }),
    ).toEqual([0, 0, 0]);
  });
  it("independently verifies increasing optical distance and medium reduce T", () => {
    const p = resolveAtmosphereParameters("standardEarth").km;
    const origin = [0, 0, p.bottomRadius + 0.1];
    const a = transmission(p, origin, [0, 0, 1], 1);
    const b = transmission(p, origin, [0, 0, 1], 10);
    const c = transmission(
      { ...p, rayleighScattering: p.rayleighScattering.map((x) => x * 2) },
      origin,
      [0, 0, 1],
      10,
    );
    for (let i = 0; i < 3; i++) {
      expect(b[i]).toBeLessThan(a[i]);
      expect(c[i]).toBeLessThan(b[i]);
    }
  });
});
