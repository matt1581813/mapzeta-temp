import {
  resolveWeatherMaterial,
  weatherMaterialKeys,
  weatherPresets,
  type WeatherMaterial,
} from './WeatherPresets.js';
import type { WeatherZoneOptions, WeatherSnapshot } from './WeatherTypes.js';

// Spherical distance on the WGS84 equatorial radius, in metres. Angles at the public boundary are degrees.
export const WEATHER_EARTH_RADIUS = 6378137;
const radians = Math.PI / 180;
export function greatCircleDistance(lonA: number, latA: number, lonB: number, latB: number): number {
  const h =
    Math.sin((latB - latA) * radians * 0.5) ** 2 +
    Math.cos(latA * radians) * Math.cos(latB * radians) * Math.sin((lonB - lonA) * radians * 0.5) ** 2;
  return 2 * WEATHER_EARTH_RADIUS * Math.asin(Math.sqrt(Math.min(1, h)));
}
export function weatherFalloff(distance: number, inner: number, outer: number): number {
  const t = Math.min(1, Math.max(0, (distance - inner) / (outer - inner)));
  return 1 - t * t * t * (t * (t * 6 - 15) + 10);
}
export function advectWeatherZone(zone: WeatherZoneOptions, seconds: number, out: Float64Array): void {
  const lon = zone.longitudeDegrees * radians;
  const lat = zone.latitudeDegrees * radians;
  const [east, north] = zone.driftVelocityEnu ?? still;
  const speed = Math.hypot(east, north);
  if (speed === 0 || seconds === 0) {
    out[0] = zone.longitudeDegrees;
    out[1] = zone.latitudeDegrees;
    return;
  }
  const angle = (speed * seconds) / WEATHER_EARTH_RADIUS;
  const s = Math.sin(angle);
  const c = Math.cos(angle);
  const vertical = Math.sin(lat) * c + (Math.cos(lat) * s * north) / speed;
  out[0] =
    (((lon + Math.atan2((s * east) / speed, c * Math.cos(lat) - (s * Math.sin(lat) * north) / speed)) /
      radians +
      540) %
      360) -
    180;
  out[1] = Math.asin(Math.min(1, Math.max(-1, vertical))) / radians;
}
const still = Object.freeze([0, 0] as const);
export function blendWeather(
  out: WeatherMaterial,
  a: Readonly<WeatherMaterial>,
  b: Readonly<WeatherMaterial>,
  weight: number
): void {
  for (const key of weatherMaterialKeys) {
    const from = a[key];
    const delta = b[key] - from;
    out[key] =
      key === 'windDirectionDegrees'
        ? (from + (((delta + 540) % 360) - 180) * weight + 360) % 360
        : from + delta * weight;
  }
}
export interface WeatherZone {
  readonly options: WeatherZoneOptions;
  readonly center: Float64Array;
  readonly material: WeatherMaterial;
  readonly originSeconds: number;
}
export function prepareWeatherZones(
  options: readonly WeatherZoneOptions[],
  base: WeatherMaterial,
  seconds: number,
  previous: readonly WeatherZone[] = []
): WeatherZone[] {
  return options.map((zone) => {
    const old = previous.find((z) => z.options.id === zone.id);
    const sameMotion =
      old !== undefined &&
      old.options.longitudeDegrees === zone.longitudeDegrees &&
      old.options.latitudeDegrees === zone.latitudeDegrees &&
      old.options.driftVelocityEnu?.[0] === zone.driftVelocityEnu?.[0] &&
      old.options.driftVelocityEnu?.[1] === zone.driftVelocityEnu?.[1];
    return {
      options: zone,
      center: new Float64Array(2),
      originSeconds: sameMotion ? old.originSeconds : seconds,
      material: resolveWeatherMaterial(
        zone.preset === undefined ? base : weatherPresets[zone.preset],
        zone.overrides ?? {}
      ),
    };
  });
}
// Four vec4 per zone: spherical unit vector / inner radius, outer radius / base / top / coverage,
// density / style / rain / mist, extinction / albedo / wetness / visibility. Later zones have priority.
export function packWeatherZones(zones: readonly WeatherZone[], seconds: number, out: Float32Array): void {
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i]!;
    advectWeatherZone(z.options, seconds - z.originSeconds, z.center);
    const lon = z.center[0]! * radians;
    const lat = z.center[1]! * radians;
    const j = i * 16;
    const m = z.material;
    out[j] = Math.cos(lat) * Math.cos(lon);
    out[j + 1] = Math.cos(lat) * Math.sin(lon);
    out[j + 2] = Math.sin(lat);
    out[j + 3] = z.options.innerRadiusMetres;
    out[j + 4] = z.options.outerRadiusMetres;
    out[j + 5] = m.cloudBaseAltitudeMetres;
    out[j + 6] = m.cloudTopAltitudeMetres;
    out[j + 7] = m.cloudCoverage;
    out[j + 8] = m.cloudDensityScale;
    out[j + 9] = m.styleIndex;
    out[j + 10] = m.precipitationRateMmHr;
    out[j + 11] = m.wetMistScale;
    out[j + 12] = m.extinction;
    out[j + 13] = m.albedo;
    out[j + 14] = m.wetness;
    out[j + 15] = m.visibilityMetres;
  }
}
export function evaluateWeatherAt(
  lon: number,
  lat: number,
  alt: number,
  base: WeatherMaterial,
  zones: readonly WeatherZone[],
  seconds: number,
  activeLightningNodes = 0
): WeatherSnapshot['localState'] {
  const result = { ...base };
  for (const z of zones) {
    advectWeatherZone(z.options, seconds - z.originSeconds, z.center);
    const distance = greatCircleDistance(lon, lat, z.center[0]!, z.center[1]!);
    blendWeather(
      result,
      result,
      z.material,
      weatherFalloff(distance, z.options.innerRadiusMetres, z.options.outerRadiusMetres)
    );
  }
  const shear = Math.min(1, Math.max(0, (alt - 10) / (result.cloudTopAltitudeMetres - 10)));
  return Object.freeze({
    cloudCoverage: result.cloudCoverage,
    precipitationRateMmHr: result.precipitationRateMmHr,
    visibilityMetres: result.visibilityMetres,
    surfaceWetness: result.surfaceWetness,
    windDirectionDegrees: result.windDirectionDegrees,
    windSpeedMetresPerSecond: result.windSpeedMetresPerSecond * (1 + shear * (result.altitudeShear - 1)),
    activeLightningNodes,
  });
}
