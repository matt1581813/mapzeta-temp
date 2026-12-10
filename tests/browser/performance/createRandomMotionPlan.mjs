/** Creates a reproducible schedule of pans, zooms, combined moves and stationary intervals.
 * @param {{durationMs:number,seed:number,longitude:number,latitude:number,altitude:number}} config Complete window duration, integer seed and original camera position.
 * @returns {{seed:number,durationMs:number,segments:object[]}} Continuous segments with start/end, kind and scalar from/to coordinates; all allocations happen before timing.
 * @throws {Error} Duration cannot cover the initial stationary interval.
 */
export function createRandomMotionPlan(config) {
  if (config.durationMs < 6000) {
    throw new Error("Random motion measurement needs at least six seconds.");
  }
  let state = config.seed >>> 0;
  /** Advances the local seeded PRNG only while constructing the plan. @returns {number} Value in [0,1). */
  function random() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  }
  const segments = [];
  let at = 0, longitude = config.longitude, latitude = config.latitude, altitude = config.altitude;
  while (at < config.durationMs) {
    const moving = segments.length !== 0 && random() >= 0.42;
    const duration = segments.length === 0 ? 6000 : moving ? 5000 + Math.floor(random() * 13000) : 3000 + Math.floor(random() * 9000);
    const endMs = Math.min(at + duration, config.durationMs);
    const choice = moving ? random() : 0;
    const kind = !moving ? "stationary" : choice < 0.45 ? "pan" : choice < 0.75 ? "zoom" : "pan-zoom";
    let toLongitude = longitude, toLatitude = latitude, toAltitude = altitude;
    if (kind === "pan" || kind === "pan-zoom") {
      toLongitude = Math.max(35, Math.min(165, longitude + (random() * 2 - 1) * 35));
      toLatitude = Math.max(0, Math.min(50, latitude + (random() * 2 - 1) * 12));
    }
    if (kind === "zoom" || kind === "pan-zoom") {
      toAltitude = 3000000 + random() * 7000000;
    }
    segments.push({ index: segments.length, startMs: at, endMs, moving, kind, longitude, latitude, altitude, toLongitude, toLatitude, toAltitude });
    at = endMs;
    longitude = toLongitude;
    latitude = toLatitude;
    altitude = toAltitude;
  }
  return { seed: config.seed, durationMs: config.durationMs, segments };
}
