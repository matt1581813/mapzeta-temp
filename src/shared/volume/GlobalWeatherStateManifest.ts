import { captureResourceFields } from '../data/ResourceRequest.js';

export const GLOBAL_WEATHER_STATE_SCHEMA = 'mapzeta.globalWeatherState.v1';

export type GlobalWeatherSourceKind = 'real-nwp' | 'satellite-derived' | 'procedural';

export interface GlobalWeatherLayer1Scale {
  readonly precipMaxMmHr: number;
  readonly precipEncoding: 'log1p';
  readonly lwpMaxKgM2: number;
  readonly lwpEncoding: 'sqrt';
  readonly windAbsMaxMps: number;
  readonly windEncoding: 'linear';
}

export interface GlobalWeatherRegionEntry {
  readonly id: string;
  readonly boundsDeg: readonly [number, number, number, number];
  readonly featherDeg: number;
  readonly priority: number;
  readonly width: number;
  readonly height: number;
  readonly layer0: string;
  readonly layer1: string | undefined;
}

export interface GlobalWeatherFrameEntry {
  readonly timeIso: string;
  readonly preview: string | undefined;
  readonly layer0: string;
  readonly layer1: string | undefined;
  readonly regions: readonly GlobalWeatherRegionEntry[];
}

export interface GlobalWeatherStateManifest {
  readonly schema: typeof GLOBAL_WEATHER_STATE_SCHEMA;
  readonly sourceKind: GlobalWeatherSourceKind;
  readonly sourceLabel: string;
  readonly seed: number | null;
  readonly width: number;
  readonly height: number;
  readonly layer1Scale: GlobalWeatherLayer1Scale | null;
  readonly frames: readonly GlobalWeatherFrameEntry[];
}

export interface RegionSelectionThresholds {
  readonly enterAltitudeMetres?: number;
  readonly exitAltitudeMetres?: number;
  readonly enterMarginDeg?: number;
  readonly exitMarginDeg?: number;
}

const DEFAULT_ENTER_ALTITUDE_M = 2_800_000;
const DEFAULT_EXIT_ALTITUDE_M = 3_200_000;
const DEFAULT_ENTER_MARGIN_DEG = 6.0;
const DEFAULT_EXIT_MARGIN_DEG = 9.0;

const allowedProtocols = new Set(['http:', 'https:', 'blob:', 'data:']);
const allowedSourceKinds = new Set<unknown>(['real-nwp', 'satellite-derived', 'procedural']);
const rootFields = new Set([
  'schema',
  'sourceKind',
  'sourceLabel',
  'seed',
  'width',
  'height',
  'layer1Scale',
  'frames',
]);
const scaleFields = new Set([
  'precipMaxMmHr',
  'precipEncoding',
  'lwpMaxKgM2',
  'lwpEncoding',
  'windAbsMaxMps',
  'windEncoding',
]);
const frameFields = new Set(['timeIso', 'preview', 'layer0', 'layer1', 'regions']);
const regionFields = new Set(['id', 'boundsDeg', 'featherDeg', 'priority', 'width', 'height', 'layer0', 'layer1']);
const emptyRegions: readonly GlobalWeatherRegionEntry[] = Object.freeze([]);

function readDataArrayEntry(array: readonly unknown[], index: number, label: string): unknown {
  const desc = Object.getOwnPropertyDescriptor(array, String(index));
  if (desc === undefined || !('value' in desc)) {
    throw new TypeError(`${label} entries must be plain data values.`);
  }
  return desc.value;
}

function resolveAssetUrl(raw: unknown, baseUrl: string, label: string): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new TypeError(`${label} must be a nonempty URL string.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw, baseUrl);
  } catch {
    throw new TypeError(`${label} is not a valid URL.`);
  }
  if (!allowedProtocols.has(parsed.protocol)) {
    throw new TypeError(`${label} must resolve to http:, https:, blob:, or data:.`);
  }
  return parsed.href;
}

function readPositiveInt(raw: unknown, min: number, label: string): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min) {
    throw new TypeError(`${label} must be an integer >= ${min}.`);
  }
  return raw;
}

function readPositiveFinite(raw: unknown, label: string): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new TypeError(`${label} must be a positive finite number.`);
  }
  return raw;
}

function parseLayer1Scale(raw: unknown): GlobalWeatherLayer1Scale | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const s = captureResourceFields(raw, scaleFields, 'weather manifest layer1Scale');
  const precipMaxMmHr = readPositiveFinite(s.precipMaxMmHr, 'layer1Scale.precipMaxMmHr');
  const lwpMaxKgM2 = readPositiveFinite(s.lwpMaxKgM2, 'layer1Scale.lwpMaxKgM2');
  const windAbsMaxMps = readPositiveFinite(s.windAbsMaxMps, 'layer1Scale.windAbsMaxMps');
  if (s.precipEncoding !== 'log1p' || s.lwpEncoding !== 'sqrt' || s.windEncoding !== 'linear') {
    throw new TypeError('layer1Scale encodings must match log1p / sqrt / linear.');
  }
  return Object.freeze({
    precipMaxMmHr,
    precipEncoding: 'log1p',
    lwpMaxKgM2,
    lwpEncoding: 'sqrt',
    windAbsMaxMps,
    windEncoding: 'linear',
  });
}

function parseRegion(raw: unknown, baseUrl: string): GlobalWeatherRegionEntry {
  const r = captureResourceFields(raw, regionFields, 'weather manifest region');
  if (typeof r.id !== 'string' || r.id.trim().length === 0) {
    throw new TypeError('weather manifest region id must be a nonempty string.');
  }
  if (!Array.isArray(r.boundsDeg) || r.boundsDeg.length !== 4) {
    throw new TypeError(`region "${r.id}" boundsDeg must contain [west, south, east, north].`);
  }
  const west = readDataArrayEntry(r.boundsDeg, 0, 'boundsDeg');
  const south = readDataArrayEntry(r.boundsDeg, 1, 'boundsDeg');
  const east = readDataArrayEntry(r.boundsDeg, 2, 'boundsDeg');
  const north = readDataArrayEntry(r.boundsDeg, 3, 'boundsDeg');
  if (
    typeof west !== 'number' ||
    typeof south !== 'number' ||
    typeof east !== 'number' ||
    typeof north !== 'number' ||
    !Number.isFinite(west) ||
    !Number.isFinite(south) ||
    !Number.isFinite(east) ||
    !Number.isFinite(north) ||
    west < -180 ||
    east > 180 ||
    west >= east ||
    south < -90 ||
    north > 90 ||
    south >= north
  ) {
    throw new TypeError(`region "${r.id}" boundsDeg must satisfy -180 <= west < east <= 180 and -90 <= south < north <= 90.`);
  }
  const featherDeg = r.featherDeg === undefined ? 0 : r.featherDeg;
  if (typeof featherDeg !== 'number' || !Number.isFinite(featherDeg) || featherDeg < 0) {
    throw new TypeError(`region "${r.id}" featherDeg must be a finite nonnegative number.`);
  }
  const priority = r.priority === undefined ? 0 : r.priority;
  if (typeof priority !== 'number' || !Number.isFinite(priority)) {
    throw new TypeError(`region "${r.id}" priority must be finite.`);
  }
  const width = readPositiveInt(r.width, 2, `region "${r.id}" width`);
  const height = readPositiveInt(r.height, 2, `region "${r.id}" height`);
  const layer0 = resolveAssetUrl(r.layer0, baseUrl, `region "${r.id}" layer0`);
  const layer1 = r.layer1 === undefined || r.layer1 === null ? undefined : resolveAssetUrl(r.layer1, baseUrl, `region "${r.id}" layer1`);
  return Object.freeze({
    id: r.id,
    boundsDeg: Object.freeze([west, south, east, north] as const),
    featherDeg,
    priority,
    width,
    height,
    layer0,
    layer1,
  });
}

/**
 * Validate and resolve an untrusted JSON payload conforming to `mapzeta.globalWeatherState.v1`.
 * Relative asset references are resolved strictly against `manifestUrl`.
 */
export function parseGlobalWeatherStateManifest(raw: unknown, manifestUrl: string): GlobalWeatherStateManifest {
  const baseUrl = new URL(manifestUrl, 'https://weather-manifest.invalid/').href;
  const root = captureResourceFields(raw, rootFields, 'weather manifest');
  if (root.schema !== GLOBAL_WEATHER_STATE_SCHEMA) {
    throw new TypeError(`Unsupported weather manifest schema: ${String(root.schema)}.`);
  }
  if (!allowedSourceKinds.has(root.sourceKind)) {
    throw new TypeError('weather manifest sourceKind must be real-nwp, satellite-derived, or procedural.');
  }
  const sourceLabel = typeof root.sourceLabel === 'string' ? root.sourceLabel : '';
  const seed = root.seed === undefined ? null : root.seed;
  if (seed !== null && (typeof seed !== 'number' || !Number.isInteger(seed))) {
    throw new TypeError('weather manifest seed must be an integer or null.');
  }
  const width = readPositiveInt(root.width, 2, 'weather manifest width');
  const height = readPositiveInt(root.height, 2, 'weather manifest height');
  if (width % 2 !== 0 || height % 2 !== 0 || width !== height * 2) {
    throw new TypeError(`weather manifest width/height must be even 2:1 dimensions, got ${width}x${height}.`);
  }
  const layer1Scale = parseLayer1Scale(root.layer1Scale);
  if (!Array.isArray(root.frames) || root.frames.length === 0) {
    throw new TypeError('weather manifest frames must be a nonempty array.');
  }
  const frames: GlobalWeatherFrameEntry[] = [];
  for (let i = 0; i < root.frames.length; i++) {
    const entry = readDataArrayEntry(root.frames, i, 'weather manifest frames');
    const f = captureResourceFields(entry, frameFields, `weather manifest frame[${i}]`);
    if (typeof f.timeIso !== 'string' || f.timeIso.trim().length === 0) {
      throw new TypeError(`weather manifest frame[${i}].timeIso must be a nonempty string.`);
    }
    const layer0 = resolveAssetUrl(f.layer0, baseUrl, `frame[${i}].layer0`);
    const preview =
      f.preview === undefined || f.preview === null ? undefined : resolveAssetUrl(f.preview, baseUrl, `frame[${i}].preview`);
    const layer1 =
      f.layer1 === undefined || f.layer1 === null ? undefined : resolveAssetUrl(f.layer1, baseUrl, `frame[${i}].layer1`);
    let regions: readonly GlobalWeatherRegionEntry[] = emptyRegions;
    if (f.regions !== undefined) {
      if (!Array.isArray(f.regions)) {
        throw new TypeError(`weather manifest frame[${i}].regions must be an array.`);
      }
      const seenIds = new Set<string>();
      const parsedRegions: GlobalWeatherRegionEntry[] = [];
      for (let j = 0; j < f.regions.length; j++) {
        const reg = parseRegion(readDataArrayEntry(f.regions, j, `frame[${i}].regions`), baseUrl);
        if (seenIds.has(reg.id)) {
          throw new TypeError(`Duplicate region id "${reg.id}" in frame[${i}].`);
        }
        seenIds.add(reg.id);
        parsedRegions.push(reg);
      }
      regions = parsedRegions.length === 0 ? emptyRegions : Object.freeze(parsedRegions);
    }
    frames.push(Object.freeze({ timeIso: f.timeIso, preview, layer0, layer1, regions }));
  }
  return Object.freeze({
    schema: GLOBAL_WEATHER_STATE_SCHEMA,
    sourceKind: root.sourceKind as GlobalWeatherSourceKind,
    sourceLabel,
    seed,
    width,
    height,
    layer1Scale,
    frames: Object.freeze(frames),
  });
}

function longitudeDistanceToIntervalDeg(lonDeg: number, westDeg: number, eastDeg: number): number {
  const wrapped = ((((lonDeg + 180) % 360) + 360) % 360) - 180;
  if (wrapped >= westDeg && wrapped <= eastDeg) {
    return 0;
  }
  const dWest = Math.abs((((wrapped - westDeg + 180) % 360) + 360) % 360 - 180);
  const dEast = Math.abs((((wrapped - eastDeg + 180) % 360) + 360) % 360 - 180);
  return Math.min(dWest, dEast);
}

/**
 * Select the highest-priority nested regional weather overlay matching the observer longitude, latitude, and altitude.
 * Uses enter/exit hysteresis around `currentRegionId` to prevent rapid thrashing near altitude or domain boundaries.
 * Zero heap allocation so Scene Worker `beginFrame` can call it directly every frame.
 */
export function selectActiveWeatherRegion(
  regions: readonly GlobalWeatherRegionEntry[],
  lonDeg: number,
  latDeg: number,
  cameraHeightMetres: number,
  currentRegionId?: string,
  thresholds?: RegionSelectionThresholds
): GlobalWeatherRegionEntry | undefined {
  if (regions.length === 0) {
    return undefined;
  }
  const enterAlt = thresholds?.enterAltitudeMetres ?? DEFAULT_ENTER_ALTITUDE_M;
  const exitAlt = thresholds?.exitAltitudeMetres ?? DEFAULT_EXIT_ALTITUDE_M;
  const enterMargin = thresholds?.enterMarginDeg ?? DEFAULT_ENTER_MARGIN_DEG;
  const exitMargin = thresholds?.exitMarginDeg ?? DEFAULT_EXIT_MARGIN_DEG;
  let best: GlobalWeatherRegionEntry | undefined;
  let bestArea = Infinity;
  for (let i = 0; i < regions.length; i++) {
    const region = regions[i]!;
    const active = region.id === currentRegionId;
    const maxAlt = active ? exitAlt : enterAlt;
    if (cameraHeightMetres > maxAlt) {
      continue;
    }
    const margin = active ? exitMargin : enterMargin;
    const [west, south, east, north] = region.boundsDeg;
    if (latDeg < south - margin || latDeg > north + margin) {
      continue;
    }
    if (longitudeDistanceToIntervalDeg(lonDeg, west, east) > margin) {
      continue;
    }
    const area = (east - west) * (north - south);
    if (
      best === undefined ||
      region.priority > best.priority ||
      (region.priority === best.priority && area < bestArea)
    ) {
      best = region;
      bestArea = area;
    }
  }
  return best;
}
