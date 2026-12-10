import AtmosphereConfiguration from "../../../src/shared/environment/AtmosphereConfiguration.js";
import AtmosphereLutScheduler from "../../../src/render/features/environment/atmosphere/AtmosphereLutScheduler.js";

const request = (parameters = {}) =>
  AtmosphereConfiguration.resolve(
    AtmosphereConfiguration.normalize({ enabled: true, parameters }),
  );
const medium = (resolved, reusedTransmittance = false) => ({
  resolved,
  reusedTransmittance,
});
describe("Scene/environment/atmosphere medium-only submission scheduler", () => {
  it("completes bounded chunks while camera and Clock values change for 120 frames", () => {
    const s = new AtmosphereLutScheduler();
    const desired = request();
    s.setDesired(desired);
    s.beginCandidate(medium(desired));
    let completed;
    for (let frame = 0; frame < 120; frame++) {
      s.setDesired({ ...desired, camera: frame, clock: frame });
      const chunks = s.planFrame(() => true);
      expect(chunks.length).toBeLessThanOrEqual(2);
      const result = s.endFrame(true);
      completed ??= result.completed;
    }
    expect(completed).toBeDefined();
    expect(s.active).toBe(completed);
    expect(s.statistics.completedMedium).toBe(1);
    expect(s.statistics.acceptedChunks).toBe(16);
  });
  it("does not advance or publish before an accepted submit", () => {
    const s = new AtmosphereLutScheduler();
    const d = request();
    s.setDesired(d);
    s.beginCandidate(medium(d));
    s.planFrame(() => true);
    s.endFrame(false);
    expect(s.candidate.transmittanceRow).toBe(0);
    expect(s.active).toBeUndefined();
    expect(s.statistics.discardedChunks).toBe(2);
    s.planFrame(() => true);
    s.endFrame(true);
    expect(s.candidate.transmittanceRow).toBe(16);
  });
  it("finishes an overlapping obsolete candidate without publishing it over the latest desired medium", () => {
    const s = new AtmosphereLutScheduler();
    const a = request();
    const c = request({ mieAnisotropy: 0.3 });
    s.setDesired(a);
    s.beginCandidate(medium(a));
    s.setDesired(c);
    let stale;
    while (s.candidate) {
      s.planFrame(() => true);
      stale = s.endFrame(true);
    }
    expect(stale.stale).toBe(true);
    expect(s.active).toBeUndefined();
    expect(s.needsCandidate).toBe(true);
  });
  it("does not admit work beyond original budget slots", () => {
    const s = new AtmosphereLutScheduler();
    const d = request();
    s.setDesired(d);
    s.beginCandidate(medium(d));
    expect(s.planFrame(() => false)).toEqual([]);
    s.endFrame(true);
    expect(s.candidate.transmittanceRow).toBe(0);
  });
  it("reuses T for g/albedo-only medium changes and forbids cancellation inside a frame", () => {
    const s = new AtmosphereLutScheduler();
    const d = request();
    s.setDesired(d);
    s.beginCandidate(medium(d, true));
    expect(s.planFrame(() => true)[0].kind).toBe("multipleScattering");
    expect(() => s.cancelCandidate()).toThrowError();
    s.endFrame(false);
    expect(s.cancelCandidate()).toBeDefined();
  });
  it("same-value and display edits do not request another medium", () => {
    const s = new AtmosphereLutScheduler();
    const d = request();
    s.setDesired(d);
    expect(s.setDesired({ ...d, color: { contrast: 2 } })).toBe(false);
    expect(s.statistics.mediumRequests).toBe(1);
  });
});
