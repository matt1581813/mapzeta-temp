/**
 * Public configuration, presets, normalization, and pipeline admission for MapZeta volumetric clouds.
 * Pure shared data contract (zero GPU or DOM dependencies).
 */

import { captureResourceFields } from '../data/ResourceRequest.js';
import { readAtmosphereVector } from '../environment/AtmosphereParameters.js';
import { validateWeatherPipeline } from '../weather/WeatherConfiguration.js';
import type { WeatherOptions } from '../weather/WeatherTypes.js';
import {
  highCloudSpecies,
  isHighCloudType,
  isMidCloudType,
  midCloudSpecies,
  type CloudHighType,
  type CloudMidType,
} from './CloudShellCatalog.js';

export type CloudPresetId =
  | 'fair'
  | 'cloudBank'
  | 'evening'
  | 'weatherFront'
  | 'congestus'
  | 'overcast';

/** Structural rendering quality tier for volumetric clouds (`reference` retains frozen v0.7.0 1x1 FP32 truth; `ultra` keeps flagship 960x540; default `high` targets <=3ms full weather budget). */
export type CloudQuality = 'reference' | 'ultra' | 'high' | 'medium' | 'low';

/** Immutable structural resource profile resolved once per (quality, outputExtent). */
export interface CloudQualityProfile {
  readonly quality: CloudQuality;
  readonly internalWidth: number;
  readonly internalHeight: number;
  readonly shellWidth: number;
  readonly shellHeight: number;
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly decoupledResolution: boolean;
  readonly colorFormat: 'rgba32float' | 'rgba16float';
  readonly completeFormat: 'rgba8unorm';
  readonly useDynamicStorageScale: boolean;
  readonly fieldGridSize: number;
  readonly fieldNearSlices: number;
  readonly fieldFarSlices: number;
  readonly fieldScatterPasses: number;
  readonly fieldLightingChunks: number;
  readonly fieldTimeSliced: boolean;
}

/** Detached configuration for one stratified mid-level (CM, 2.5–9 km) curved-shell cloud layer. */
export interface CloudMidLayerConfiguration {
  readonly enabled: boolean;
  readonly type: CloudMidType;
  readonly altitudeMetres: number;
  readonly coverage: number;
  readonly density: number;
  readonly periodMetres: number;
}

/** Public user options for `environment.clouds.midLayer`. */
export type CloudMidLayerOptions = Partial<CloudMidLayerConfiguration>;

/** Detached configuration for one stratified high-level (CH, 6–15 km) ice-crystal curved-shell cloud layer. */
export interface CloudHighLayerConfiguration {
  readonly enabled: boolean;
  readonly type: CloudHighType;
  readonly altitudeMetres: number;
  readonly coverage: number;
  readonly density: number;
  readonly periodMetres: number;
}

/** Public user options for `environment.clouds.highLayer`. */
export type CloudHighLayerOptions = Partial<CloudHighLayerConfiguration>;

/** Pure visual & physical cloud parameters shared by public API and standalone lab. */
export interface CloudParameters {
  /** Enable the 3D volumetric low-altitude cumulus/stratocumulus deck (default true). */
  readonly lowLayerEnabled: boolean;
  /** Master cloud cover control in [0, 1] (~0.44 fair, ~0.66 cloud bank, ~0.88 overcast). */
  readonly coverage: number;
  /** Initial phase of the advected field, integer 0..65535 (default 8495). */
  readonly weatherSeed: number;
  /** Frontal band amplitude [0, 1], independent of total coverage. Default 0.25. */
  readonly frontStrength: number;
  /** Band normal clockwise from north, in degrees [0, 360). Default 130. */
  readonly frontAngleDeg: number;
  /** Tower growth [0, 1]. Default 0.55. */
  readonly convectionIntensity: number;
  /** Fraction favouring a stratiform deck [0, 1]. Default 0.35. */
  readonly stratiformBias: number;
  /** Physical lifting condensation level (cloud base altitude) in metres above WGS84 ellipsoid. */
  readonly baseAltitudeMetres: number;
  /** Physical cloud layer vertical thickness in metres. */
  readonly layerDepthMetres: number;
  /** Horizontal spatial scale multiplier relative to the 478 m reference volume. */
  readonly horizontalScale: number;
  /** Extinction scale multiplier (1.0 matches calibrated optical depth scaled by layerDepth). */
  readonly extinctionScale: number;
  /** Horizontal advection speed in metres per second. */
  readonly windSpeedMetresPerSecond: number;
  /** Wind azimuth in degrees (clockwise from North). */
  readonly windAzimuthDeg: number;
  /** Precipitation darkening factor in [0, 1]. */
  readonly rainfall: number;
  /** Snowfall cooling factor in [0, 1]. */
  readonly snowfall: number;
  /** Fine detail erosion strength in [0, 1]. */
  readonly detailStrength: number;
  /** Nominal density sampling budget (32..128), rescaled by path length. */
  readonly marchSteps: number;
  /** Directional tap pairs per cache voxel (2..6). */
  readonly lightSteps: number;
  /** Optional exposure EV bias (used by standalone lab; main pipeline uses NaturalLighting EV100). */
  readonly exposureBiasEv: number;
  /** Stylized backlit golden-lining intensity in [0, 2] (0 = pure physical, 1 = default stylized). */
  readonly goldenRimStrength: number;
  /** Stylized backlit golden-lining angular & optical shoulder width in [0, 2] (1 = default). */
  readonly goldenRimWidth: number;
  /** Ground albedo RGB in linear sRGB for subtle cloud-base bounce illumination. */
  readonly groundAlbedo: readonly [number, number, number];
  /** Mid-altitude (CM, 4.6–5.4 km) stratified curved-shell cloud layer configuration. */
  readonly midLayer: CloudMidLayerConfiguration;
  /** High-altitude (CH, 8.2–10.2 km) ice-crystal curved-shell cloud layer configuration. */
  readonly highLayer: CloudHighLayerConfiguration;
}

/** Public user options accepted under `environment.clouds`. */
export interface CloudOptions extends Partial<Omit<CloudParameters, 'midLayer' | 'highLayer'>> {
  readonly enabled?: boolean;
  readonly preset?: CloudPresetId | undefined;
  readonly quality?: CloudQuality | undefined;
  readonly midLayer?: CloudMidLayerOptions | undefined;
  readonly highLayer?: CloudHighLayerOptions | undefined;
  /** Optional directory URL hosting `ue59_*_2048.png` mid/high cloud atlases (defaults to deployed `assets/clouds/`). */
  readonly assetBaseUrl?: string | undefined;
}

/** Detached immutable cloud configuration stored on `EnvironmentConfigurationSnapshot`. */
export interface CloudConfiguration extends CloudParameters {
  readonly enabled: boolean;
  readonly preset: CloudPresetId | undefined;
  readonly quality: CloudQuality;
  readonly assetBaseUrl?: string | undefined;
}

export const defaultCloudMidLayer: CloudMidLayerConfiguration = Object.freeze({
  enabled: true,
  type: 'synopticMid',
  altitudeMetres: midCloudSpecies.synopticMid.defaultAltitudeMetres,
  coverage: midCloudSpecies.synopticMid.defaultCoverage,
  density: midCloudSpecies.synopticMid.defaultDensity,
  periodMetres: midCloudSpecies.synopticMid.defaultPeriodMetres,
});

export const defaultCloudHighLayer: CloudHighLayerConfiguration = Object.freeze({
  enabled: true,
  type: 'cirrusJet',
  altitudeMetres: highCloudSpecies.cirrusJet.defaultAltitudeMetres,
  coverage: highCloudSpecies.cirrusJet.defaultCoverage,
  density: highCloudSpecies.cirrusJet.defaultDensity,
  periodMetres: highCloudSpecies.cirrusJet.defaultPeriodMetres,
});

export const defaultCloudParameters: CloudParameters = Object.freeze({
  lowLayerEnabled: true,
  coverage: 0.62,
  weatherSeed: 8495,
  frontStrength: 0.25,
  frontAngleDeg: 130,
  convectionIntensity: 0.55,
  stratiformBias: 0.35,
  baseAltitudeMetres: 950,
  layerDepthMetres: 1150,
  horizontalScale: 2.4,
  extinctionScale: 1.0,
  windSpeedMetresPerSecond: 10,
  windAzimuthDeg: 245,
  rainfall: 0.0,
  snowfall: 0.0,
  detailStrength: 1.0,
  marchSteps: 84,
  lightSteps: 6,
  exposureBiasEv: 0.0,
  goldenRimStrength: 1.0,
  goldenRimWidth: 1.0,
  groundAlbedo: Object.freeze([0.095, 0.115, 0.092] as const),
  midLayer: defaultCloudMidLayer,
  highLayer: defaultCloudHighLayer,
});

export const defaultCloudConfiguration: CloudConfiguration = Object.freeze({
  enabled: false,
  preset: undefined,
  quality: 'high' as CloudQuality,
  ...defaultCloudParameters,
});

export const cloudPresets: Readonly<Record<CloudPresetId, Partial<CloudParameters>>> = Object.freeze({
  fair: Object.freeze({
    weatherSeed: 39843,
    coverage: 0.44,
    frontStrength: 0.05,
    frontAngleDeg: 65,
    convectionIntensity: 0.36,
    stratiformBias: 0.1,
    baseAltitudeMetres: 1050,
    layerDepthMetres: 1220,
    horizontalScale: 2.2,
    extinctionScale: 1.0,
    rainfall: 0.0,
    midLayer: Object.freeze({ ...defaultCloudMidLayer, enabled: true, type: 'synopticMid', coverage: 0.28 }),
    highLayer: Object.freeze({ ...defaultCloudHighLayer, enabled: true, type: 'cirrusJet', coverage: 0.48 }),
  }),
  cloudBank: Object.freeze({
    weatherSeed: 26122,
    coverage: 0.66,
    frontStrength: 0.38,
    frontAngleDeg: 134,
    convectionIntensity: 0.68,
    stratiformBias: 0.24,
    baseAltitudeMetres: 950,
    layerDepthMetres: 1320,
    horizontalScale: 2.45,
    extinctionScale: 1.0,
    rainfall: 0.0,
    midLayer: Object.freeze({ ...defaultCloudMidLayer, enabled: true, type: 'synopticMid', coverage: 0.42 }),
    highLayer: Object.freeze({ ...defaultCloudHighLayer, enabled: true, type: 'cirrusJet', coverage: 0.52 }),
  }),
  evening: Object.freeze({
    weatherSeed: 61310,
    coverage: 0.62,
    frontStrength: 0.18,
    frontAngleDeg: 112,
    convectionIntensity: 0.32,
    stratiformBias: 0.56,
    baseAltitudeMetres: 1020,
    layerDepthMetres: 1240,
    horizontalScale: 2.3,
    extinctionScale: 1.0,
    rainfall: 0.0,
    midLayer: Object.freeze({ ...defaultCloudMidLayer, enabled: true, type: 'synopticMid', coverage: 0.48 }),
    highLayer: Object.freeze({ ...defaultCloudHighLayer, enabled: true, type: 'cirrusJet', coverage: 0.58 }),
  }),
  weatherFront: Object.freeze({
    weatherSeed: 2492,
    coverage: 0.56,
    frontStrength: 1,
    frontAngleDeg: 130,
    convectionIntensity: 0.59,
    stratiformBias: 0.31,
    baseAltitudeMetres: 920,
    layerDepthMetres: 1480,
    horizontalScale: 2.4,
    extinctionScale: 1.05,
    rainfall: 0.0,
    midLayer: Object.freeze({ ...defaultCloudMidLayer, enabled: true, type: 'synopticMid', coverage: 0.65 }),
    highLayer: Object.freeze({
      ...defaultCloudHighLayer,
      enabled: true,
      type: 'cirrostratusFibratus',
      altitudeMetres: highCloudSpecies.cirrostratusFibratus.defaultAltitudeMetres,
      coverage: 0.64,
      periodMetres: highCloudSpecies.cirrostratusFibratus.defaultPeriodMetres,
    }),
  }),
  congestus: Object.freeze({
    weatherSeed: 3584,
    coverage: 0.54,
    frontStrength: 0,
    frontAngleDeg: 35,
    convectionIntensity: 1,
    stratiformBias: 0.02,
    baseAltitudeMetres: 900,
    layerDepthMetres: 3200,
    horizontalScale: 3.15,
    extinctionScale: 1.08,
    rainfall: 0.0,
    midLayer: Object.freeze({ ...defaultCloudMidLayer, enabled: true, type: 'synopticMid', coverage: 0.30 }),
    highLayer: Object.freeze({ ...defaultCloudHighLayer, enabled: true, type: 'cirrusJet', coverage: 0.44 }),
  }),
  overcast: Object.freeze({
    weatherSeed: 44544,
    coverage: 0.88,
    frontStrength: 0,
    frontAngleDeg: 90,
    convectionIntensity: 0.13,
    stratiformBias: 0.98,
    baseAltitudeMetres: 850,
    layerDepthMetres: 1280,
    horizontalScale: 2.55,
    extinctionScale: 1.0,
    rainfall: 0.15,
    midLayer: Object.freeze({
      ...defaultCloudMidLayer,
      enabled: true,
      type: 'altocumulusFrontal',
      altitudeMetres: midCloudSpecies.altocumulusFrontal.defaultAltitudeMetres,
      coverage: 0.76,
      periodMetres: midCloudSpecies.altocumulusFrontal.defaultPeriodMetres,
    }),
    highLayer: Object.freeze({
      ...defaultCloudHighLayer,
      enabled: true,
      type: 'cirrostratusFibratus',
      altitudeMetres: highCloudSpecies.cirrostratusFibratus.defaultAltitudeMetres,
      coverage: 0.70,
      periodMetres: highCloudSpecies.cirrostratusFibratus.defaultPeriodMetres,
    }),
  }),
});

const presetNames = new Set<unknown>(Object.keys(cloudPresets));
const qualityNames = new Set<unknown>(['reference', 'ultra', 'high', 'medium', 'low']);
const shellLayerFields = new Set(['enabled', 'type', 'altitudeMetres', 'coverage', 'density', 'periodMetres']);
const cloudFields = new Set([
  'enabled',
  'preset',
  'quality',
  'lowLayerEnabled',
  'coverage',
  'weatherSeed',
  'frontStrength',
  'frontAngleDeg',
  'convectionIntensity',
  'stratiformBias',
  'baseAltitudeMetres',
  'layerDepthMetres',
  'horizontalScale',
  'extinctionScale',
  'windSpeedMetresPerSecond',
  'windAzimuthDeg',
  'rainfall',
  'snowfall',
  'detailStrength',
  'marchSteps',
  'lightSteps',
  'exposureBiasEv',
  'goldenRimStrength',
  'goldenRimWidth',
  'groundAlbedo',
  'midLayer',
  'highLayer',
  'assetBaseUrl',
]);

function clampFinite(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, value));
}

function readBoundedNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  name: string,
  integer = false
): number {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new TypeError(`Cloud ${name} must be a finite number in [${min}, ${max}].`);
  }
  if (integer && !Number.isInteger(value)) {
    throw new TypeError(`Cloud ${name} must be an integer in [${min}, ${max}].`);
  }
  return value;
}

function readAngleDegrees(value: unknown, fallback: number, name: string): number {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < -3600 || value > 3600) {
    throw new TypeError(`Cloud ${name} must be a finite angle in [-3600, 3600] degrees.`);
  }
  return ((value % 360) + 360) % 360;
}

function readMidLayerConfiguration(
  value: unknown,
  base: CloudMidLayerConfiguration
): CloudMidLayerConfiguration {
  if (value === undefined) {
    return base;
  }
  const raw = captureResourceFields(value, shellLayerFields, 'clouds.midLayer');
  const enabled = raw.enabled === undefined ? base.enabled : raw.enabled;
  if (typeof enabled !== 'boolean') {
    throw new TypeError('Cloud midLayer.enabled must be boolean.');
  }
  let type = base.type;
  if (raw.type !== undefined) {
    if (!isMidCloudType(raw.type)) {
      throw new TypeError(`Unknown cloud midLayer.type "${String(raw.type)}".`);
    }
    type = raw.type;
  }
  const species = midCloudSpecies[type];
  const sameType = type === base.type;
  return Object.freeze({
    enabled,
    type,
    altitudeMetres: readBoundedNumber(
      raw.altitudeMetres,
      sameType ? base.altitudeMetres : species.defaultAltitudeMetres,
      2500,
      9000,
      'midLayer.altitudeMetres'
    ),
    coverage: readBoundedNumber(
      raw.coverage,
      sameType ? base.coverage : species.defaultCoverage,
      0,
      1,
      'midLayer.coverage'
    ),
    density: readBoundedNumber(
      raw.density,
      sameType ? base.density : species.defaultDensity,
      0,
      2,
      'midLayer.density'
    ),
    periodMetres: readBoundedNumber(
      raw.periodMetres,
      sameType ? base.periodMetres : species.defaultPeriodMetres,
      10000,
      150000,
      'midLayer.periodMetres'
    ),
  });
}

function readHighLayerConfiguration(
  value: unknown,
  base: CloudHighLayerConfiguration
): CloudHighLayerConfiguration {
  if (value === undefined) {
    return base;
  }
  const raw = captureResourceFields(value, shellLayerFields, 'clouds.highLayer');
  const enabled = raw.enabled === undefined ? base.enabled : raw.enabled;
  if (typeof enabled !== 'boolean') {
    throw new TypeError('Cloud highLayer.enabled must be boolean.');
  }
  let type = base.type;
  if (raw.type !== undefined) {
    if (!isHighCloudType(raw.type)) {
      throw new TypeError(`Unknown cloud highLayer.type "${String(raw.type)}".`);
    }
    type = raw.type;
  }
  const species = highCloudSpecies[type];
  const sameType = type === base.type;
  return Object.freeze({
    enabled,
    type,
    altitudeMetres: readBoundedNumber(
      raw.altitudeMetres,
      sameType ? base.altitudeMetres : species.defaultAltitudeMetres,
      6000,
      15000,
      'highLayer.altitudeMetres'
    ),
    coverage: readBoundedNumber(
      raw.coverage,
      sameType ? base.coverage : species.defaultCoverage,
      0,
      1,
      'highLayer.coverage'
    ),
    density: readBoundedNumber(
      raw.density,
      sameType ? base.density : species.defaultDensity,
      0,
      2,
      'highLayer.density'
    ),
    periodMetres: readBoundedNumber(
      raw.periodMetres,
      sameType ? base.periodMetres : species.defaultPeriodMetres,
      10000,
      150000,
      'highLayer.periodMetres'
    ),
  });
}

function normalizeMidLayer(
  patch: Partial<CloudMidLayerConfiguration> | undefined,
  base: CloudMidLayerConfiguration
): CloudMidLayerConfiguration {
  if (!patch) {
    return base;
  }
  const type = isMidCloudType(patch.type) ? patch.type : base.type;
  const species = midCloudSpecies[type];
  const sameType = type === base.type;
  return Object.freeze({
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : base.enabled,
    type,
    altitudeMetres: clampFinite(
      patch.altitudeMetres,
      sameType ? base.altitudeMetres : species.defaultAltitudeMetres,
      2500,
      9000
    ),
    coverage: clampFinite(patch.coverage, sameType ? base.coverage : species.defaultCoverage, 0, 1),
    density: clampFinite(patch.density, sameType ? base.density : species.defaultDensity, 0, 2),
    periodMetres: clampFinite(
      patch.periodMetres,
      sameType ? base.periodMetres : species.defaultPeriodMetres,
      10000,
      150000
    ),
  });
}

function normalizeHighLayer(
  patch: Partial<CloudHighLayerConfiguration> | undefined,
  base: CloudHighLayerConfiguration
): CloudHighLayerConfiguration {
  if (!patch) {
    return base;
  }
  const type = isHighCloudType(patch.type) ? patch.type : base.type;
  const species = highCloudSpecies[type];
  const sameType = type === base.type;
  return Object.freeze({
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : base.enabled,
    type,
    altitudeMetres: clampFinite(
      patch.altitudeMetres,
      sameType ? base.altitudeMetres : species.defaultAltitudeMetres,
      6000,
      15000
    ),
    coverage: clampFinite(patch.coverage, sameType ? base.coverage : species.defaultCoverage, 0, 1),
    density: clampFinite(patch.density, sameType ? base.density : species.defaultDensity, 0, 2),
    periodMetres: clampFinite(
      patch.periodMetres,
      sameType ? base.periodMetres : species.defaultPeriodMetres,
      10000,
      150000
    ),
  });
}

/** Clamping helper for interactive UI sliders / lab controls. */
export function normalizeCloudParameters(
  patch: Partial<CloudParameters> | undefined,
  base: Partial<CloudParameters> = defaultCloudParameters
): CloudParameters {
  const defaults = defaultCloudParameters;
  const baseMid = base.midLayer ?? defaults.midLayer;
  const baseHigh = base.highLayer ?? defaults.highLayer;
  if (!patch) {
    return Object.freeze({
      ...defaults,
      ...base,
      groundAlbedo: base.groundAlbedo ?? defaults.groundAlbedo,
      midLayer: baseMid,
      highLayer: baseHigh,
    });
  }
  const groundAlbedo =
    Array.isArray(patch.groundAlbedo) &&
    patch.groundAlbedo.length === 3 &&
    patch.groundAlbedo.every((v) => typeof v === 'number' && Number.isFinite(v))
      ? Object.freeze([
          Math.max(0.01, Math.min(1.0, patch.groundAlbedo[0]!)),
          Math.max(0.01, Math.min(1.0, patch.groundAlbedo[1]!)),
          Math.max(0.01, Math.min(1.0, patch.groundAlbedo[2]!)),
        ] as const)
      : (base.groundAlbedo ?? defaults.groundAlbedo);
  const angle = clampFinite(patch.frontAngleDeg, base.frontAngleDeg ?? defaults.frontAngleDeg, -3600, 3600);
  const windAngle = clampFinite(
    patch.windAzimuthDeg,
    base.windAzimuthDeg ?? defaults.windAzimuthDeg,
    -3600,
    3600
  );
  return Object.freeze({
    lowLayerEnabled:
      typeof patch.lowLayerEnabled === 'boolean'
        ? patch.lowLayerEnabled
        : (base.lowLayerEnabled ?? defaults.lowLayerEnabled),
    weatherSeed: Math.round(clampFinite(patch.weatherSeed, base.weatherSeed ?? defaults.weatherSeed, 0, 65535)),
    coverage: clampFinite(patch.coverage, base.coverage ?? defaults.coverage, 0.0, 1.0),
    frontStrength: clampFinite(patch.frontStrength, base.frontStrength ?? defaults.frontStrength, 0, 1),
    frontAngleDeg: ((angle % 360) + 360) % 360,
    convectionIntensity: clampFinite(
      patch.convectionIntensity,
      base.convectionIntensity ?? defaults.convectionIntensity,
      0,
      1
    ),
    stratiformBias: clampFinite(patch.stratiformBias, base.stratiformBias ?? defaults.stratiformBias, 0, 1),
    baseAltitudeMetres: clampFinite(
      patch.baseAltitudeMetres,
      base.baseAltitudeMetres ?? defaults.baseAltitudeMetres,
      250,
      4500
    ),
    layerDepthMetres: clampFinite(
      patch.layerDepthMetres,
      base.layerDepthMetres ?? defaults.layerDepthMetres,
      250,
      4000
    ),
    horizontalScale: clampFinite(
      patch.horizontalScale,
      base.horizontalScale ?? defaults.horizontalScale,
      0.75,
      6.0
    ),
    extinctionScale: clampFinite(
      patch.extinctionScale,
      base.extinctionScale ?? defaults.extinctionScale,
      0.2,
      3.0
    ),
    windSpeedMetresPerSecond: clampFinite(
      patch.windSpeedMetresPerSecond,
      base.windSpeedMetresPerSecond ?? defaults.windSpeedMetresPerSecond,
      0,
      60
    ),
    windAzimuthDeg: ((windAngle % 360) + 360) % 360,
    rainfall: clampFinite(patch.rainfall, base.rainfall ?? defaults.rainfall, 0.0, 1.0),
    snowfall: clampFinite(patch.snowfall, base.snowfall ?? defaults.snowfall, 0.0, 1.0),
    detailStrength: clampFinite(patch.detailStrength, base.detailStrength ?? defaults.detailStrength, 0.0, 1.0),
    marchSteps: Math.round(clampFinite(patch.marchSteps, base.marchSteps ?? defaults.marchSteps, 32, 128)),
    lightSteps: Math.round(clampFinite(patch.lightSteps, base.lightSteps ?? defaults.lightSteps, 2, 6)),
    exposureBiasEv: clampFinite(patch.exposureBiasEv, base.exposureBiasEv ?? defaults.exposureBiasEv, -4.0, 4.0),
    goldenRimStrength: clampFinite(
      patch.goldenRimStrength,
      base.goldenRimStrength ?? defaults.goldenRimStrength,
      0.0,
      2.0
    ),
    goldenRimWidth: clampFinite(
      patch.goldenRimWidth,
      base.goldenRimWidth ?? defaults.goldenRimWidth,
      0.0,
      2.0
    ),
    groundAlbedo,
    midLayer: normalizeMidLayer(patch.midLayer, baseMid),
    highLayer: normalizeHighLayer(patch.highLayer, baseHigh),
  });
}

/**
 * Capture and validate external `environment.clouds` options at trust boundaries without executing getters.
 * Omitted input restores disabled defaults; explicit `preset` supplies base fields overridden by explicit scalars.
 */
export function readCloudConfiguration(value: unknown): CloudConfiguration {
  if (value === undefined) {
    return defaultCloudConfiguration;
  }
  const raw = captureResourceFields(value, cloudFields, 'clouds');
  const enabled = raw.enabled === undefined ? false : raw.enabled;
  if (typeof enabled !== 'boolean') {
    throw new TypeError('Cloud enabled must be boolean.');
  }
  let preset: CloudPresetId | undefined;
  if (raw.preset !== undefined) {
    if (!presetNames.has(raw.preset)) {
      throw new TypeError(`Unknown cloud preset "${String(raw.preset)}".`);
    }
    preset = raw.preset as CloudPresetId;
  }
  let quality: CloudQuality = defaultCloudConfiguration.quality;
  if (raw.quality !== undefined) {
    if (!qualityNames.has(raw.quality)) {
      throw new TypeError(`Unknown cloud quality "${String(raw.quality)}".`);
    }
    quality = raw.quality as CloudQuality;
  }
  let assetBaseUrl: string | undefined;
  if (raw.assetBaseUrl !== undefined) {
    if (typeof raw.assetBaseUrl !== 'string' || raw.assetBaseUrl.length === 0) {
      throw new TypeError('Cloud assetBaseUrl must be a non-empty URL string.');
    }
    assetBaseUrl = raw.assetBaseUrl.endsWith('/') ? raw.assetBaseUrl : `${raw.assetBaseUrl}/`;
  }
  const base: CloudParameters =
    preset === undefined
      ? defaultCloudParameters
      : Object.freeze({ ...defaultCloudParameters, ...cloudPresets[preset] });
  const lowLayerEnabled = raw.lowLayerEnabled === undefined ? base.lowLayerEnabled : raw.lowLayerEnabled;
  if (typeof lowLayerEnabled !== 'boolean') {
    throw new TypeError('Cloud lowLayerEnabled must be boolean.');
  }
  let groundAlbedo = base.groundAlbedo;
  if (raw.groundAlbedo !== undefined) {
    const vec = readAtmosphereVector(raw.groundAlbedo, 'cloud groundAlbedo', true);
    if (vec.some((c) => c < 0.01 || c > 1.0)) {
      throw new TypeError('Cloud groundAlbedo channels must be in [0.01, 1.0].');
    }
    groundAlbedo = Object.freeze([vec[0], vec[1], vec[2]] as const);
  }
  return Object.freeze({
    enabled,
    preset,
    quality,
    lowLayerEnabled,
    ...(assetBaseUrl === undefined ? {} : { assetBaseUrl }),
    coverage: readBoundedNumber(raw.coverage, base.coverage, 0, 1, 'coverage'),
    weatherSeed: readBoundedNumber(raw.weatherSeed, base.weatherSeed, 0, 65535, 'weatherSeed', true),
    frontStrength: readBoundedNumber(raw.frontStrength, base.frontStrength, 0, 1, 'frontStrength'),
    frontAngleDeg: readAngleDegrees(raw.frontAngleDeg, base.frontAngleDeg, 'frontAngleDeg'),
    convectionIntensity: readBoundedNumber(
      raw.convectionIntensity,
      base.convectionIntensity,
      0,
      1,
      'convectionIntensity'
    ),
    stratiformBias: readBoundedNumber(raw.stratiformBias, base.stratiformBias, 0, 1, 'stratiformBias'),
    baseAltitudeMetres: readBoundedNumber(
      raw.baseAltitudeMetres,
      base.baseAltitudeMetres,
      250,
      4500,
      'baseAltitudeMetres'
    ),
    layerDepthMetres: readBoundedNumber(
      raw.layerDepthMetres,
      base.layerDepthMetres,
      250,
      4000,
      'layerDepthMetres'
    ),
    horizontalScale: readBoundedNumber(raw.horizontalScale, base.horizontalScale, 0.75, 6, 'horizontalScale'),
    extinctionScale: readBoundedNumber(raw.extinctionScale, base.extinctionScale, 0.2, 3, 'extinctionScale'),
    windSpeedMetresPerSecond: readBoundedNumber(
      raw.windSpeedMetresPerSecond,
      base.windSpeedMetresPerSecond,
      0,
      60,
      'windSpeedMetresPerSecond'
    ),
    windAzimuthDeg: readAngleDegrees(raw.windAzimuthDeg, base.windAzimuthDeg, 'windAzimuthDeg'),
    rainfall: readBoundedNumber(raw.rainfall, base.rainfall, 0, 1, 'rainfall'),
    snowfall: readBoundedNumber(raw.snowfall, base.snowfall, 0, 1, 'snowfall'),
    detailStrength: readBoundedNumber(raw.detailStrength, base.detailStrength, 0, 1, 'detailStrength'),
    marchSteps: readBoundedNumber(raw.marchSteps, base.marchSteps, 32, 128, 'marchSteps', true),
    lightSteps: readBoundedNumber(raw.lightSteps, base.lightSteps, 2, 6, 'lightSteps', true),
    exposureBiasEv: readBoundedNumber(raw.exposureBiasEv, base.exposureBiasEv, -4, 4, 'exposureBiasEv'),
    goldenRimStrength: readBoundedNumber(
      raw.goldenRimStrength,
      base.goldenRimStrength,
      0,
      2,
      'goldenRimStrength'
    ),
    goldenRimWidth: readBoundedNumber(raw.goldenRimWidth, base.goldenRimWidth, 0, 2, 'goldenRimWidth'),
    groundAlbedo,
    midLayer: readMidLayerConfiguration(raw.midLayer, base.midLayer),
    highLayer: readHighLayerConfiguration(raw.highLayer, base.highLayer),
  });
}

/**
 * Admit only implemented volumetric cloud compositions at configuration/initialization boundaries.
 * Clouds require active physical atmosphere and HDR (Cesium or Unreal), supporting AA off or TAA.
 */
export function validateCloudPipeline(
  environment: {
    readonly clouds: CloudConfiguration;
    readonly atmosphere: { readonly enabled: boolean };
    readonly volumes: readonly unknown[];
    readonly weather?: WeatherOptions | undefined;
  },
  hdrEnabled: boolean,
  aaMode: string
): void {
  validateWeatherPipeline(
    environment.weather === undefined
      ? { atmosphere: environment.atmosphere }
      : { atmosphere: environment.atmosphere, weather: environment.weather },
    hdrEnabled
  );
  if (!environment.clouds.enabled) {
    return;
  }
  if (!environment.atmosphere.enabled) {
    throw new TypeError('Clouds require enabled atmosphere.');
  }
  if (!hdrEnabled) {
    throw new TypeError('Clouds require enabled Cesium or UE HDR.');
  }
  if (aaMode !== 'off' && aaMode !== 'taa') {
    throw new TypeError('Clouds support AA off or independent cloud temporal plugin with scene TAA.');
  }
  if (environment.volumes.length !== 0) {
    throw new TypeError('Clouds cannot yet compose simultaneously with homogeneous volumes.');
  }
}

/**
 * Map public `CloudQuality` to the compile-time WGSL `lcTier` specialization constant:
 * `0 = reference`, `1 = ultra` (flagship 960x540), `2 = high` (default 768x432), `3 = medium/low`.
 */
export function resolveCloudShaderTier(quality: CloudQuality): 0 | 1 | 2 | 3 {
  if (quality === 'reference') {
    return 0;
  }
  if (quality === 'ultra') {
    return 1;
  }
  if (quality === 'high') {
    return 2;
  }
  return 3;
}

/**
 * Resolve immutable internal rendering dimensions, history format, and 3D field cache
 * topology for a given `(quality, outputWidth, outputHeight)`. Never upscales beyond output size.
 */
export function resolveCloudQualityProfile(
  quality: CloudQuality,
  outputWidth: number,
  outputHeight: number
): CloudQualityProfile {
  const outW = Math.max(1, Math.floor(outputWidth));
  const outH = Math.max(1, Math.floor(outputHeight));
  if (quality === 'reference') {
    return Object.freeze({
      quality,
      internalWidth: outW,
      internalHeight: outH,
      shellWidth: outW,
      shellHeight: outH,
      outputWidth: outW,
      outputHeight: outH,
      decoupledResolution: false,
      colorFormat: 'rgba32float',
      completeFormat: 'rgba8unorm',
      useDynamicStorageScale: false,
      fieldGridSize: 256,
      fieldNearSlices: 32,
      fieldFarSlices: 24,
      fieldScatterPasses: 3,
      fieldLightingChunks: 1,
      fieldTimeSliced: false,
    });
  }
  const maxW =
    quality === 'ultra' ? 960 : quality === 'high' ? 768 : quality === 'medium' ? 640 : 512;
  const maxH =
    quality === 'ultra' ? 540 : quality === 'high' ? 432 : quality === 'medium' ? 360 : 288;
  const scale = Math.min(1, maxW / outW, maxH / outH);
  const internalWidth = scale >= 1 ? outW : Math.max(2, Math.round((outW * scale) / 2) * 2);
  const internalHeight = scale >= 1 ? outH : Math.max(2, Math.round((outH * scale) / 2) * 2);
  // Stratified mid/high curved-shell clouds carry high-frequency cirrus filaments and gravity-wave
  // ripples, so Ultra decouples the composed shell target to half-res 1440p (1280x720) and default High
  // uses 1024x576 (1.78x sharper than 768x432 while staying firmly inside the <=2.3ms weather budget).
  const maxShellW =
    quality === 'ultra' ? 1280 : quality === 'high' ? 1024 : quality === 'medium' ? 896 : 768;
  const maxShellH =
    quality === 'ultra' ? 720 : quality === 'high' ? 576 : quality === 'medium' ? 504 : 432;
  const shellScale = Math.min(1, maxShellW / outW, maxShellH / outH);
  const shellWidth =
    shellScale >= 1
      ? outW
      : Math.max(internalWidth, Math.round((outW * shellScale) / 2) * 2);
  const shellHeight =
    shellScale >= 1
      ? outH
      : Math.max(internalHeight, Math.round((outH * shellScale) / 2) * 2);
  const decoupledResolution = internalWidth < outW || internalHeight < outH;
  if (quality === 'ultra') {
    return Object.freeze({
      quality,
      internalWidth,
      internalHeight,
      shellWidth,
      shellHeight,
      outputWidth: outW,
      outputHeight: outH,
      decoupledResolution,
      colorFormat: 'rgba16float',
      completeFormat: 'rgba8unorm',
      useDynamicStorageScale: true,
      fieldGridSize: 192,
      fieldNearSlices: 20,
      fieldFarSlices: 16,
      fieldScatterPasses: 3,
      fieldLightingChunks: 6,
      fieldTimeSliced: true,
    });
  }
  if (quality === 'high') {
    return Object.freeze({
      quality,
      internalWidth,
      internalHeight,
      shellWidth,
      shellHeight,
      outputWidth: outW,
      outputHeight: outH,
      decoupledResolution,
      colorFormat: 'rgba16float',
      completeFormat: 'rgba8unorm',
      useDynamicStorageScale: true,
      fieldGridSize: 192,
      fieldNearSlices: 16,
      fieldFarSlices: 12,
      fieldScatterPasses: 3,
      fieldLightingChunks: 6,
      fieldTimeSliced: true,
    });
  }
  if (quality === 'medium') {
    return Object.freeze({
      quality,
      internalWidth,
      internalHeight,
      shellWidth,
      shellHeight,
      outputWidth: outW,
      outputHeight: outH,
      decoupledResolution,
      colorFormat: 'rgba16float',
      completeFormat: 'rgba8unorm',
      useDynamicStorageScale: true,
      fieldGridSize: 96,
      fieldNearSlices: 16,
      fieldFarSlices: 12,
      fieldScatterPasses: 3,
      fieldLightingChunks: 4,
      fieldTimeSliced: true,
    });
  }
  return Object.freeze({
    quality: 'low',
    internalWidth,
    internalHeight,
    shellWidth,
    shellHeight,
    outputWidth: outW,
    outputHeight: outH,
    decoupledResolution,
    colorFormat: 'rgba16float',
    completeFormat: 'rgba8unorm',
    useDynamicStorageScale: true,
    fieldGridSize: 96,
    fieldNearSlices: 12,
    fieldFarSlices: 10,
    fieldScatterPasses: 3,
    fieldLightingChunks: 4,
    fieldTimeSliced: true,
  });
}
