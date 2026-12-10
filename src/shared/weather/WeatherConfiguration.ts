import { captureResourceFields } from '../data/ResourceRequest.js';
import { weatherPresets } from './WeatherPresets.js';
import type {
  WeatherOptions,
  WeatherZoneOptions,
  WeatherParametersOptions,
  WeatherWindOptions,
  WeatherLightningOptions,
  WeatherPresetId,
  WeatherQualityMode,
  LightningStrikeRequest,
  WeatherTransitionOptions,
} from './WeatherTypes.js';

export interface WeatherConfiguration extends WeatherOptions {
  readonly enabled: boolean;
  readonly preset: WeatherPresetId;
  readonly quality: WeatherQualityMode;
  readonly zones: readonly WeatherZoneOptions[];
}
const bounds = {
  cloudCoverage: [0, 1],
  cloudBaseAltitudeMetres: [200, 6000],
  cloudTopAltitudeMetres: [800, 18000],
  cloudDensityScale: [0, 3],
  precipitationRateMmHr: [0, 120],
  rainCurtainScale: [0, 3],
  aerosol: [0, 8],
  visibilityMetres: [300, 120000],
  wetMistScale: [0, 3],
  surfaceWetness: [0, 1],
} as const;
const windBounds = {
  speedMetresPerSecond: [0, 80],
  directionDegrees: [0, 360],
  altitudeShear: [0.5, 4],
} as const;
const lightningBounds = { activity: [0, 1], intraCloudRatio: [0, 1], intensityScale: [0, 3] } as const;
const parameterFields = new Set([...Object.keys(bounds), 'precipitationType', 'wind', 'lightning']);
const weatherFields = new Set([...parameterFields, 'enabled', 'preset', 'quality', 'zones', 'assetBaseUrl']);
const zoneFields = new Set([
  'id',
  'longitudeDegrees',
  'latitudeDegrees',
  'innerRadiusMetres',
  'outerRadiusMetres',
  'driftVelocityEnu',
  'preset',
  'overrides',
]);
const noZones = Object.freeze([] as WeatherZoneOptions[]);
export function weatherNumber(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new TypeError(`weather.${name} must be finite in [${min}, ${max}].`);
  }
  return value;
}
function numericFields(
  raw: Record<string, unknown>,
  ranges: Readonly<Record<string, readonly [number, number]>>
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, [min, max]] of Object.entries(ranges)) {
    if (raw[key] !== undefined) {
      out[key] = weatherNumber(raw[key], key, min, max);
    }
  }
  return out;
}
function boolean(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') {
    throw new TypeError('weather.' + name + ' must be boolean.');
  }
  return value;
}
function seed(value: unknown, name = 'seed'): number {
  const n = weatherNumber(value, name, 0, 0xffffffff);
  if (!Number.isInteger(n)) {
    throw new TypeError('weather.' + name + ' must be an integer.');
  }
  return n;
}
export function readWeatherPreset(value: unknown): WeatherPresetId {
  if (typeof value !== 'string' || !Object.hasOwn(weatherPresets, value)) {
    throw new TypeError('Unknown weather preset.');
  }
  return value as WeatherPresetId;
}
export function readWeatherQuality(value: unknown): WeatherQualityMode {
  if (value !== 'reference' && value !== 'realtime') {
    throw new TypeError('weather.quality requires realtime or reference.');
  }
  return value;
}
function parameters(raw: Record<string, unknown>): WeatherParametersOptions {
  const nums = numericFields(raw, bounds);
  const precipitationType = raw.precipitationType;
  if (precipitationType !== undefined && precipitationType !== 'rain' && precipitationType !== 'none') {
    throw new TypeError('Unsupported precipitationType.');
  }
  let wind: WeatherWindOptions | undefined;
  if (raw.wind !== undefined) {
    const w = numericFields(
      captureResourceFields(raw.wind, new Set(Object.keys(windBounds)), 'weather.wind'),
      windBounds
    );
    if (w.directionDegrees === 360) {
      throw new TypeError('Wind direction must be below 360 degrees.');
    }
    wind = Object.freeze(w);
  }
  let lightning: WeatherLightningOptions | undefined;
  if (raw.lightning !== undefined) {
    const l = captureResourceFields(
      raw.lightning,
      new Set([...Object.keys(lightningBounds), 'enabled', 'seed']),
      'weather.lightning'
    );
    lightning = Object.freeze({
      ...numericFields(l, lightningBounds),
      ...(l.enabled === undefined ? {} : { enabled: boolean(l.enabled, 'lightning.enabled') }),
      ...(l.seed === undefined ? {} : { seed: seed(l.seed) }),
    });
  }
  return Object.freeze({
    ...nums,
    ...(precipitationType === undefined ? {} : { precipitationType }),
    ...(wind === undefined ? {} : { wind }),
    ...(lightning === undefined ? {} : { lightning }),
  });
}
export function readWeatherParameters(value: unknown): WeatherParametersOptions {
  return parameters(captureResourceFields(value, parameterFields, 'weather.parameters'));
}
export function validateWeatherHeights(
  options: WeatherParametersOptions,
  base: { readonly cloudBaseAltitudeMetres: number; readonly cloudTopAltitudeMetres: number }
): void {
  if (
    (options.cloudBaseAltitudeMetres ?? base.cloudBaseAltitudeMetres) >=
    (options.cloudTopAltitudeMetres ?? base.cloudTopAltitudeMetres)
  ) {
    throw new TypeError('Weather cloud top must exceed cloud base.');
  }
}
export function readZoneId(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 128) {
    throw new TypeError('Weather zone requires a nonempty id of at most 128 characters.');
  }
  return value;
}
// Read array descriptors so accessors, sparse slots and extra properties cannot cross the public boundary.
function items(value: unknown, max: number, name: string): unknown[] {
  if (!Array.isArray(value) || value.length > max || Reflect.ownKeys(value).length !== value.length + 1) {
    throw new TypeError('Invalid or oversized weather ' + name + ' array.');
  }
  const out: unknown[] = [];
  for (let i = 0; i < value.length; i++) {
    const prop = Object.getOwnPropertyDescriptor(value, i);
    if (!prop?.enumerable || !Object.hasOwn(prop, 'value')) {
      throw new TypeError('Invalid weather ' + name + ' item.');
    }
    out.push(prop.value);
  }
  return out;
}
export function readWeatherZone(value: unknown): WeatherZoneOptions {
  const r = captureResourceFields(value, zoneFields, 'weather.zone');
  const innerRadiusMetres = weatherNumber(r.innerRadiusMetres, 'innerRadiusMetres', 1000, 1500000);
  const outerRadiusMetres = weatherNumber(r.outerRadiusMetres, 'outerRadiusMetres', 1000, Math.PI * 6378137);
  if (outerRadiusMetres <= innerRadiusMetres) {
    throw new TypeError('Weather outerRadiusMetres must exceed innerRadiusMetres.');
  }
  let driftVelocityEnu: readonly [number, number] | undefined;
  if (r.driftVelocityEnu !== undefined) {
    const v = items(r.driftVelocityEnu, 2, 'driftVelocityEnu');
    driftVelocityEnu = Object.freeze([
      weatherNumber(v[0], 'east', -3.4e38, 3.4e38),
      weatherNumber(v[1], 'north', -3.4e38, 3.4e38),
    ] as const);
  }
  return Object.freeze({
    id: readZoneId(r.id),
    longitudeDegrees: weatherNumber(r.longitudeDegrees, 'longitudeDegrees', -180, 180),
    latitudeDegrees: weatherNumber(r.latitudeDegrees, 'latitudeDegrees', -85, 85),
    innerRadiusMetres,
    outerRadiusMetres,
    ...(driftVelocityEnu === undefined ? {} : { driftVelocityEnu }),
    ...(r.preset === undefined ? {} : { preset: readWeatherPreset(r.preset) }),
    ...(r.overrides === undefined ? {} : { overrides: readWeatherParameters(r.overrides) }),
  });
}
export function readWeatherZones(value: unknown): readonly WeatherZoneOptions[] {
  const zones = items(value, 8, 'zones').map(readWeatherZone);
  if (new Set(zones.map((z) => z.id)).size !== zones.length) {
    throw new TypeError('Weather zone ids must be unique.');
  }
  return Object.freeze(zones);
}
export function readWeatherConfiguration(value: unknown): WeatherConfiguration {
  const r = captureResourceFields(value, weatherFields, 'weather');
  const preset = r.preset === undefined ? 'cumulus-sea' : readWeatherPreset(r.preset);
  const p = parameters(r);
  validateWeatherHeights(p, weatherPresets[preset]);
  const zones = r.zones === undefined ? noZones : readWeatherZones(r.zones);
  const base = { ...weatherPresets[preset], ...p };
  for (const z of zones) {
    validateWeatherHeights(z.overrides ?? {}, z.preset === undefined ? base : weatherPresets[z.preset]);
  }
  let assetBaseUrl: string | undefined;
  if (r.assetBaseUrl !== undefined) {
    if (typeof r.assetBaseUrl !== 'string') {
      throw new TypeError('weather.assetBaseUrl requires an absolute HTTP(S) directory URL.');
    }
    const url = new URL(r.assetBaseUrl);
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw new TypeError('weather.assetBaseUrl requires an HTTP(S) directory.');
    }
    if (!url.pathname.endsWith('/')) {
      url.pathname += '/';
    }
    assetBaseUrl = url.href;
  }
  return Object.freeze({
    ...p,
    enabled: r.enabled === undefined ? false : boolean(r.enabled, 'enabled'),
    preset,
    quality: r.quality === undefined ? 'realtime' : readWeatherQuality(r.quality),
    zones,
    ...(assetBaseUrl === undefined ? {} : { assetBaseUrl }),
  });
}
export const disabledWeather = readWeatherConfiguration({});
export function validateWeatherPipeline(
  environment: { readonly weather?: WeatherOptions; readonly atmosphere: { readonly enabled: boolean } },
  hdrEnabled: boolean,
  manualCloudShape = false
): void {
  if (!environment.weather?.enabled) {
    return;
  }
  if (!environment.atmosphere.enabled || !hdrEnabled) {
    throw new TypeError('Weather requires enabled atmosphere and HDR.');
  }
  if (manualCloudShape) {
    throw new TypeError('weather controls clouds.layers and clouds.coverage. Remove the manual cloud shape.');
  }
}
export function readWeatherTransition(value: unknown): Required<WeatherTransitionOptions> {
  const r = captureResourceFields(value, new Set(['durationSeconds', 'easing']), 'weather.transition');
  const easing = r.easing === undefined ? 'smoothstep' : r.easing;
  if (easing !== 'linear' && easing !== 'smoothstep' && easing !== 'easeInOut') {
    throw new TypeError('Unknown weather transition easing.');
  }
  return Object.freeze({
    durationSeconds: weatherNumber(r.durationSeconds, 'durationSeconds', 0, 3600),
    easing,
  });
}
export function readLightningRequest(value: unknown): LightningStrikeRequest {
  const r = captureResourceFields(
    value,
    new Set([
      'kind',
      'longitudeDegrees',
      'latitudeDegrees',
      'altitudeMetres',
      'powerScale',
      'seed',
      'strokes',
    ]),
    'weather.strike'
  );
  if (r.kind !== 'ic' && r.kind !== 'cg') {
    throw new TypeError('Lightning kind must be ic or cg.');
  }
  const strokes = r.strokes === undefined ? undefined : weatherNumber(r.strokes, 'strokes', 1, 4);
  if (strokes !== undefined && !Number.isInteger(strokes)) {
    throw new TypeError('Lightning strokes must be integral.');
  }
  return Object.freeze({
    kind: r.kind,
    longitudeDegrees: weatherNumber(r.longitudeDegrees, 'longitudeDegrees', -180, 180),
    latitudeDegrees: weatherNumber(r.latitudeDegrees, 'latitudeDegrees', -90, 90),
    ...(r.altitudeMetres === undefined
      ? {}
      : { altitudeMetres: weatherNumber(r.altitudeMetres, 'altitudeMetres', -6378137, Number.MAX_VALUE) }),
    ...(strokes === undefined ? {} : { strokes }),
    ...(r.seed === undefined ? {} : { seed: seed(r.seed) }),
    ...(r.powerScale === undefined ? {} : { powerScale: weatherNumber(r.powerScale, 'powerScale', 0.1, 4) }),
  });
}

export const disabledWeatherSnapshot = Object.freeze({
  revision: 0,
  activeRevision: undefined,
  status: 'disabled',
  error: undefined,
  quality: 'realtime',
  activePreset: 'cumulus-sea',
  targetPreset: 'cumulus-sea',
  transitionProgress: 1,
  zones: noZones,
  localState: Object.freeze({
    cloudCoverage: 0,
    precipitationRateMmHr: 0,
    visibilityMetres: 120000,
    surfaceWetness: 0,
    windSpeedMetresPerSecond: 2,
    windDirectionDegrees: 315,
    activeLightningNodes: 0,
  }),
} as const);
