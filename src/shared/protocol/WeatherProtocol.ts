import { captureResourceFields } from '../data/ResourceRequest.js';
import {
  readWeatherConfiguration,
  readWeatherParameters,
  readWeatherPreset,
  readWeatherQuality,
  readWeatherZone,
  readWeatherZones,
  readZoneId,
  readWeatherTransition,
  readLightningRequest,
  weatherNumber,
} from '../weather/WeatherConfiguration.js';
import type {
  WeatherOptions,
  WeatherPresetId,
  WeatherParametersOptions,
  WeatherQualityMode,
  WeatherZoneOptions,
  WeatherTransitionOptions,
  LightningStrikeRequest,
  WeatherLightningEventDetail,
  WeatherSnapshot,
} from '../weather/WeatherTypes.js';

export type WeatherOperation =
  | { readonly type: 'configureWeather'; readonly configuration: WeatherOptions }
  | {
      readonly type: 'setWeatherPreset';
      readonly preset: WeatherPresetId;
      readonly overrides?: WeatherParametersOptions;
    }
  | {
      readonly type: 'transitionWeather';
      readonly target: WeatherParametersOptions & { readonly preset?: WeatherPresetId };
      readonly options: WeatherTransitionOptions;
    }
  | { readonly type: 'setWeatherQuality'; readonly quality: WeatherQualityMode }
  | { readonly type: 'setWeatherZones'; readonly zones: readonly WeatherZoneOptions[] }
  | { readonly type: 'upsertWeatherZone'; readonly zone: WeatherZoneOptions }
  | { readonly type: 'removeWeatherZone'; readonly id: string }
  | {
      readonly type: 'queryWeatherAt';
      readonly longitudeDegrees: number;
      readonly latitudeDegrees: number;
      readonly altitudeMetres?: number;
    }
  | { readonly type: 'triggerLightning'; readonly request: LightningStrikeRequest };
const operationFields = {
  configureWeather: ['configuration'],
  setWeatherPreset: ['preset', 'overrides'],
  transitionWeather: ['target', 'options'],
  setWeatherQuality: ['quality'],
  setWeatherZones: ['zones'],
  upsertWeatherZone: ['zone'],
  removeWeatherZone: ['id'],
  queryWeatherAt: ['longitudeDegrees', 'latitudeDegrees', 'altitudeMetres'],
  triggerLightning: ['request'],
} as const;
export function isWeatherOperation(type: unknown): type is WeatherOperation['type'] {
  return typeof type === 'string' && Object.hasOwn(operationFields, type);
}
export function readWeatherOperation(type: WeatherOperation['type'], value: unknown): WeatherOperation {
  const r = captureResourceFields(
    value,
    new Set(['type', 'version', 'requestId', ...operationFields[type]]),
    'weather command'
  );
  switch (type) {
    case 'configureWeather':
      return { type, configuration: readWeatherConfiguration(r.configuration) };
    case 'setWeatherPreset':
      return {
        type,
        preset: readWeatherPreset(r.preset),
        ...(r.overrides === undefined ? {} : { overrides: readWeatherParameters(r.overrides) }),
      };
    case 'transitionWeather': {
      // Admit the flat public target without evaluating getters while extracting its optional preset.
      const descriptors = Object.getOwnPropertyDescriptors(r.target as object);
      const preset = descriptors.preset;
      if (preset !== undefined && (!Object.hasOwn(preset, 'value') || !preset.enumerable)) {
        throw new TypeError('Invalid weather transition preset.');
      }
      delete descriptors.preset;
      const rest = Object.create(Object.getPrototypeOf(r.target), descriptors);
      return {
        type,
        target: {
          ...readWeatherParameters(rest),
          ...(preset === undefined ? {} : { preset: readWeatherPreset(preset.value) }),
        },
        options: readWeatherTransition(r.options),
      };
    }
    case 'setWeatherQuality':
      return { type, quality: readWeatherQuality(r.quality) };
    case 'setWeatherZones':
      return { type, zones: readWeatherZones(r.zones) };
    case 'upsertWeatherZone':
      return { type, zone: readWeatherZone(r.zone) };
    case 'removeWeatherZone':
      return { type, id: readZoneId(r.id) };
    case 'queryWeatherAt':
      return {
        type,
        longitudeDegrees: weatherNumber(r.longitudeDegrees, 'longitudeDegrees', -180, 180),
        latitudeDegrees: weatherNumber(r.latitudeDegrees, 'latitudeDegrees', -90, 90),
        altitudeMetres:
          r.altitudeMetres === undefined
            ? 0
            : weatherNumber(r.altitudeMetres, 'altitudeMetres', -Number.MAX_VALUE, Number.MAX_VALUE),
      };
    case 'triggerLightning':
      return { type, request: readLightningRequest(r.request) };
  }
}
const lightningFields = new Set([
  'strikeId',
  'kind',
  'longitudeDegrees',
  'latitudeDegrees',
  'altitudeMetres',
  'distanceToCameraMetres',
  'thunderDelaySeconds',
  'peakPowerScale',
]);
export function readWeatherLightning(value: unknown): WeatherLightningEventDetail {
  const r = captureResourceFields(value, lightningFields, 'weather.lightning');
  const strikeId = weatherNumber(r.strikeId, 'strikeId', 1, Number.MAX_SAFE_INTEGER);
  if (!Number.isInteger(strikeId) || (r.kind !== 'ic' && r.kind !== 'cg')) {
    throw new TypeError('Invalid lightning identity.');
  }
  const distanceToCameraMetres = weatherNumber(
    r.distanceToCameraMetres,
    'distanceToCameraMetres',
    0,
    Number.MAX_VALUE
  );
  if (r.thunderDelaySeconds !== distanceToCameraMetres / 343) {
    throw new TypeError('Invalid thunder delay.');
  }
  return Object.freeze({
    strikeId,
    kind: r.kind,
    longitudeDegrees: weatherNumber(r.longitudeDegrees, 'longitudeDegrees', -180, 180),
    latitudeDegrees: weatherNumber(r.latitudeDegrees, 'latitudeDegrees', -90, 90),
    altitudeMetres: weatherNumber(r.altitudeMetres, 'altitudeMetres', -6378137, Number.MAX_VALUE),
    distanceToCameraMetres,
    thunderDelaySeconds: distanceToCameraMetres / 343,
    peakPowerScale: weatherNumber(r.peakPowerScale, 'peakPowerScale', 0, 12),
  });
}
const localRanges = {
  cloudCoverage: [0, 1],
  precipitationRateMmHr: [0, 120],
  visibilityMetres: [300, 120000],
  surfaceWetness: [0, 1],
  windSpeedMetresPerSecond: [0, 320],
  windDirectionDegrees: [0, 360],
  activeLightningNodes: [0, 8],
} as const;
export function readWeatherLocalState(value: unknown): WeatherSnapshot['localState'] {
  const r = captureResourceFields(value, new Set(Object.keys(localRanges)), 'weather.localState');
  if (!Number.isInteger(r.activeLightningNodes)) {
    throw new TypeError('Invalid active lightning node count.');
  }
  return Object.freeze(
    Object.fromEntries(
      Object.entries(localRanges).map(([k, [lo, hi]]) => [k, weatherNumber(r[k], k, lo, hi)])
    )
  ) as WeatherSnapshot['localState'];
}
export function readWeatherSnapshot(value: unknown): WeatherSnapshot {
  const r = captureResourceFields(
    value,
    new Set([
      'status',
      'error',
      'revision',
      'activeRevision',
      'quality',
      'activePreset',
      'targetPreset',
      'transitionProgress',
      'localState',
      'zones',
    ]),
    'weather.snapshot'
  );
  if (r.status !== 'ready' && r.status !== 'disabled' && r.status !== 'preparing' && r.status !== 'failed') {
    throw new TypeError('Invalid weather snapshot status.');
  }
  if (r.error !== undefined && typeof r.error !== 'string') {
    throw new TypeError('Invalid weather error.');
  }
  const revision = weatherNumber(r.revision, 'revision', 0, Number.MAX_SAFE_INTEGER);
  const activeRevision =
    r.activeRevision === undefined
      ? undefined
      : weatherNumber(r.activeRevision, 'activeRevision', 0, revision);
  if (!Number.isInteger(revision) || (activeRevision !== undefined && !Number.isInteger(activeRevision))) {
    throw new TypeError('Invalid weather revision.');
  }
  return Object.freeze({
    revision,
    activeRevision,
    status: r.status,
    error: r.error,
    quality: readWeatherQuality(r.quality),
    activePreset: readWeatherPreset(r.activePreset),
    targetPreset: readWeatherPreset(r.targetPreset),
    transitionProgress: weatherNumber(r.transitionProgress, 'transitionProgress', 0, 1),
    localState: readWeatherLocalState(r.localState),
    zones: readWeatherZones(r.zones),
  });
}
