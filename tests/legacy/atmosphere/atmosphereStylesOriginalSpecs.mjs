import {
  getAtmosphereStyle,
  atmosphereStyleIds,
} from "../../../src/shared/environment/AtmosphereStyles.js";
import AtmosphereConfiguration from "../../../src/shared/environment/AtmosphereConfiguration.js";

describe("Scene/environment/atmosphere supported style subset", () => {
  it("retains all fifteen explicit numeric subsets and unsupported source metadata", () => {
    expect(atmosphereStyleIds.length).toBe(15);
    for (const id of atmosphereStyleIds) {
      const row = getAtmosphereStyle(id);
      expect(row.parameters.bottomRadius).toBe(6360000);
      expect(row.unsupported.length).toBeGreaterThan(0);
      expect(Object.isFrozen(row.parameters)).toBe(true);
    }
  });
  it("rejects all five hidden production debug presets", () => {
    for (const style of [
      "brunetonOnly",
      "oldIntegralReference",
      "volumeOnly",
      "haloOnly",
      "lutValidation",
    ]) {
      expect(() => AtmosphereConfiguration.normalize({ style })).toThrowError();
    }
  });
  it("shares the supported copper/coastal physics/color instead of recalculating for style names", () => {
    const a = AtmosphereConfiguration.resolve(
      AtmosphereConfiguration.normalize({ style: "copperHazeSunset" }),
    );
    const b = AtmosphereConfiguration.resolve(
      AtmosphereConfiguration.normalize({ style: "humidCoastalSunset" }),
    );
    expect(a.mediumKey).toBe(b.mediumKey);
    expect(a.color).toEqual(b.color);
    expect(a.solarGlowKey).toBe(b.solarGlowKey);
  });
  it("uses resolved default-slider glare values rather than the reference's base values", () => {
    const standard = getAtmosphereStyle("standardEarth").solarGlow;
    expect(standard.strength).toBeGreaterThan(0);
    expect(standard.edgeStrength).toBeGreaterThan(0);
    for (const id of ["goldenSunset", "cinematicLowSun"]) {
      const glow = getAtmosphereStyle(id).solarGlow;
      expect(standard.strength).toBeLessThan(glow.strength);
      expect(standard.edgeStrength).toBeLessThan(glow.edgeStrength);
    }
    expect(getAtmosphereStyle("cinematicLowSun").solarGlow.strength).toBe(
      1.375,
    );
    expect(getAtmosphereStyle("dreamyBloomSun").solarGlow.strength).toBeCloseTo(
      1.70375,
      12,
    );
    expect(getAtmosphereStyle("dreamyBloomSun").solarGlow.radiusScale).toBe(
      3.8,
    );
    expect(
      getAtmosphereStyle("cinematicLowSun").solarGlow.edgeStrength,
    ).toBeCloseTo(2.435907 * 0.19548, 12);
    for (const id of atmosphereStyleIds) {
      expect(Object.isFrozen(getAtmosphereStyle(id).solarGlow)).toBe(true);
    }
  });
  it("keeps physical reference and lunar-only halo free of artistic solar sources", () => {
    for (const id of ["threePhysicalReference", "nightMoon"]) {
      const glow = getAtmosphereStyle(id).solarGlow;
      expect(glow.strength).toBe(0);
      expect(glow.edgeStrength).toBe(0);
      expect(glow.radiusScale).toBe(1);
      expect(glow.softness).toBe(1);
    }
    expect(getAtmosphereStyle("dreamyBloomSun").unsupported).not.toContain(
      "sunGlare",
    );
    expect(getAtmosphereStyle("dreamyBloomSun").unsupported).toContain(
      "sunGlareBroadBloom",
    );
    expect(getAtmosphereStyle("dreamyBloomSun").unsupported).toContain("halo");
  });
});
