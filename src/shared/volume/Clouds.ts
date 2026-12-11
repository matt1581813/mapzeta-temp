import { validateWeatherPipeline } from '../weather/WeatherConfiguration.js';
import { captureResourceFields } from '../data/ResourceRequest.js';
import {
  defaultUnifiedCloudSettings,
  normalizeUnifiedCloudSettings,
  type UnifiedCloudSettings,
} from './UnifiedClouds.js';

/** One fixed RGBA weather channel; heights use the global mapped atmosphere shell, in metres. */
export interface CloudLayerOptions {
  readonly channel?: 'r' | 'g' | 'b' | 'a';
  readonly altitude?: number;
  readonly height?: number;
  readonly densityScale?: number;
  readonly shapeAmount?: number;
  readonly shapeDetailAmount?: number;
  readonly weatherExponent?: number;
  readonly shapeAlteringBias?: number;
  readonly coverageFilterWidth?: number;
  readonly shadow?: boolean;
  readonly densityProfile?: {
    readonly expTerm?: number;
    readonly exponent?: number;
    readonly linearTerm?: number;
    readonly constantTerm?: number;
  };
}
/** Complete numerical texture set. Raw volumes retain their fixed upstream byte layouts. */
export interface CloudAssetUrls {
  readonly weather: string;
  readonly turbulence: string;
  readonly shape: string;
  readonly detail: string;
  readonly stbn: string;
}

export type CloudGlobalMapChannel = 'luminance' | 'alpha' | 'r' | 'g' | 'b' | 'rgba';
const crownProfiles = ['original', 'lowDeck', 'localLift', 'rolling', 'isolatedPeaks'] as const;
export type CloudCrownProfile = (typeof crownProfiles)[number];

/** North-up equirectangular coverage. The prime meridian is at the image center. */
export interface CloudGlobalMapOptions {
  /** Use the global field. Defaults to true when a global image is available. */
  readonly enabled?: boolean;
  /** Static or live equirectangular image URL. Omission selects the bundled NASA cloud map. */
  readonly url?: string | undefined;
  /** Optional Layer 1 equirectangular hydrology/wind image URL (R=precip, G=LWP, B=windU, A=windV) used by `clouds.unified`. */
  readonly layer1Url?: string | undefined;
  /** Optional `mapzeta.globalWeatherState.v1` JSON manifest URL supporting progressive preview, Layer 1, and nested regions. */
  readonly manifestUrl?: string | undefined;
  /** Zero-based frame index selected when `manifestUrl` lists multiple forecast/reanalysis timestamps. Defaults to 0. */
  readonly frameIndex?: number | undefined;
  /** Scalar coverage source, or one channel per layer in RGBA mode. Defaults to luminance. */
  readonly channel?: CloudGlobalMapChannel;
  /** Eastward pattern rotation in degrees, from -360 to 360. Defaults to 0. */
  readonly longitudeOffsetDegrees?: number;
  /** Coverage floor in [0, 0.95] removed before contrast. Defaults to 0. */
  readonly threshold?: number;
  /** Coverage exponent in [0.2, 4]. Defaults to 1. */
  readonly contrast?: number;
  /** Absolute latitude at which polar attenuation begins, from 50 to 90 degrees. Defaults to 90. */
  readonly polarFadeStartDegrees?: number;
  /** Maximum attenuation at either pole, from 0 to 1. Defaults to 0. */
  readonly polarFadeStrength?: number;
  /** Near-field 3D erosion strength in [0, 1]. Defaults to 1. */
  readonly detailBreakup?: number;
  /** Optical density of ordinary scalar-map parcels in [0, 4]. Defaults to 1. */
  readonly densityScale?: number;
  /** Upper-column shape of ordinary scalar-map clouds. Defaults to the original parcel. */
  readonly crownProfile?: CloudCrownProfile;
  /** Form nearby scalar-map clouds from the low and middle local-weather channels. Defaults to false. */
  readonly localWeatherCoverage?: boolean;
  /** Directional cloud-top relief strength in [0, 2]. Defaults to 1. */
  readonly reliefShadowStrength?: number;
  /** Direct solar attenuation from clouds at the surface, from 0 to 1. Defaults to 0.65. */
  readonly surfaceShadowStrength?: number;
}

export interface CloudGlobalMapConfiguration {
  readonly enabled: boolean;
  readonly url: string | undefined;
  readonly layer1Url: string | undefined;
  readonly manifestUrl: string | undefined;
  readonly frameIndex: number;
  readonly channel: CloudGlobalMapChannel;
  readonly longitudeOffsetDegrees: number;
  readonly threshold: number;
  readonly contrast: number;
  readonly polarFadeStartDegrees: number;
  readonly polarFadeStrength: number;
  readonly detailBreakup: number;
  readonly densityScale: number;
  readonly crownProfile: CloudCrownProfile;
  readonly localWeatherCoverage: boolean;
  readonly reliefShadowStrength: number;
  readonly surfaceShadowStrength: number;
}

/** World-fixed periodic low-altitude Nubis cloud sea beneath the global field. */
export interface CloudRegionalSeaOptions {
  /** Enable the regional sea. Defaults to true. */
  readonly enabled?: boolean;
  /** Satellite coverage coupling in [0, 1]. Defaults to 1. */
  readonly globalMapCoupling?: number;
  /** Density multiplier in [0, 4]. Defaults to 1. */
  readonly densityScale?: number;
  /** Base altitude in mapped metres, [100, 3000]. Defaults to 650. */
  readonly baseAltitudeMetres?: number;
  /** Top altitude in [800, 6000] mapped metres, at least 400 m above base. Defaults to 2250. */
  readonly topAltitudeMetres?: number;
  /** Depth-sorted cirrus streaks. Defaults to true. */
  readonly cirrusEnabled?: boolean;
  /** Near-field micro self-shadowing. Defaults to true. */
  readonly microShadowEnabled?: boolean;
  /** Conservative empty-space SDF jumps. Defaults to true. */
  readonly sdfSkipEnabled?: boolean;
  /** Optional custom .mzcs container URL. */
  readonly url?: string | undefined;
}

export interface CloudRegionalSeaConfiguration {
  readonly enabled: boolean;
  readonly globalMapCoupling: number;
  readonly densityScale: number;
  readonly baseAltitudeMetres: number;
  readonly topAltitudeMetres: number;
  readonly cirrusEnabled: boolean;
  readonly microShadowEnabled: boolean;
  readonly sdfSkipEnabled: boolean;
  readonly url: string | undefined;
}

export type CloudCycloneHemisphere = 'north' | 'south';

/** Space-to-eye curved spherical-shell 3D volumetric tropical cyclone / hurricane placement. */
export interface CloudCycloneOptions {
  /** Geodetic longitude of the calm eye center in degrees, from -180 to 180. */
  readonly longitudeDegrees: number;
  /** Geodetic latitude of the calm eye center in degrees, from -85 to 85. */
  readonly latitudeDegrees: number;
  /** Outer storm radius along the curved planetary shell in metres, from 50000 to 1800000. Defaults to 600000. */
  readonly radiusMetres?: number;
  /** Cloud base altitude above the mapped sphere in metres, from 100 to 6000. Defaults to 600. */
  readonly baseAltitudeMetres?: number;
  /** Cloud top altitude above the mapped sphere in metres, from 3000 to 22000. Defaults to 15000. */
  readonly topAltitudeMetres?: number;
  /** Initial spiral orientation around the local vertical axis in degrees, from -360 to 360. Defaults to 0. */
  readonly rotationDegrees?: number;
  /** Live angular spin rate in degrees per second when motion is active, from -60 to 60. */
  readonly spinDegreesPerSecond?: number | undefined;
  /** Optical density multiplier in [0, 4]. Defaults to 1. */
  readonly densityScale?: number;
  /** Background global cloud clearing inside the calm eye and core footprint in [0, 1]. Defaults to 0.95. */
  readonly eyeClearStrength?: number;
  /** Spiral chirality: north (CCW inflow) or south (CW inflow). Defaults from latitude sign. */
  readonly hemisphere?: CloudCycloneHemisphere;
  /** Optional custom .mzcv 3D volume URL (e.g., 256x256x40 baseline or VDB-baked volume). Omission selects bundled 384x384x48. */
  readonly url?: string | undefined;
}

export interface CloudCycloneConfiguration {
  readonly longitudeDegrees: number;
  readonly latitudeDegrees: number;
  readonly radiusMetres: number;
  readonly baseAltitudeMetres: number;
  readonly topAltitudeMetres: number;
  readonly rotationDegrees: number;
  readonly spinDegreesPerSecond: number | undefined;
  readonly densityScale: number;
  readonly eyeClearStrength: number;
  readonly hemisphere: CloudCycloneHemisphere;
  readonly url: string | undefined;
}

/** Subtle continuous cloud advection and cyclone vortex rotation driven purely by uniforms. */
export interface CloudMotionOptions {
  /** Enable subtle real-time or offset-driven cloud drift. Defaults to false for deterministic frames. */
  readonly enabled?: boolean;
  /** Global animation time scale multiplier in [0, 100]. Defaults to 1. */
  readonly speed?: number;
  /** Eastward global cloud-deck drift in degrees per second, from -10 to 10. Defaults to 0.008. */
  readonly globalDriftDegreesPerSecond?: number;
  /** High-altitude wisp & near-field 3D billowing advection scale in [0, 50]. Defaults to 1. */
  readonly detailAdvectionSpeed?: number;
  /** Default hurricane spin speed in degrees per second, from -60 to 60. Defaults to 0.8. */
  readonly cycloneSpinDegreesPerSecond?: number;
  /** Deterministic explicit time offset in seconds, from -1000000 to 1000000. Defaults to 0. */
  readonly timeOffsetSeconds?: number;
}

export interface CloudMotionConfiguration {
  readonly enabled: boolean;
  readonly speed: number;
  readonly globalDriftDegreesPerSecond: number;
  readonly detailAdvectionSpeed: number;
  readonly cycloneSpinDegreesPerSecond: number;
  readonly timeOffsetSeconds: number;
}

/** Complete replacement of the first non-temporal cloud configuration. */
export interface CloudOptions {
  readonly enabled?: boolean;
  readonly coverage?: number;
  readonly layers?: readonly CloudLayerOptions[];
  readonly assets?: CloudAssetUrls | undefined;
  /** Optional high/mid-altitude curved-shell atlas manifest JSON URL used by `clouds.unified` (CM/CH local layers). */
  readonly highCloudManifestUrl?: string | undefined;
  readonly globalMap?: CloudGlobalMapOptions | undefined;
  readonly cyclones?: readonly CloudCycloneOptions[] | undefined;
  readonly motion?: CloudMotionOptions | undefined;
  readonly regionalSea?: CloudRegionalSeaOptions | undefined;
  readonly unified?: Partial<UnifiedCloudSettings> | undefined;
}
/** Detached values captured at each public/Worker receiving boundary. */
export interface CloudConfiguration {
  readonly enabled: boolean;
  readonly coverage: number;
  readonly layers: readonly CloudLayerOptions[];
  readonly assets: CloudAssetUrls | undefined;
  readonly highCloudManifestUrl: string | undefined;
  readonly globalMap: CloudGlobalMapConfiguration;
  readonly cyclones: readonly CloudCycloneConfiguration[];
  readonly motion: CloudMotionConfiguration;
  readonly regionalSea: CloudRegionalSeaConfiguration;
  readonly unified: UnifiedCloudSettings | undefined;
}
const fields = new Set([
  'enabled',
  'coverage',
  'layers',
  'assets',
  'highCloudManifestUrl',
  'globalMap',
  'cyclones',
  'motion',
  'regionalSea',
  'unified',
]);
const unifiedFields = new Set(Object.keys(defaultUnifiedCloudSettings));
const globalMapRanges = {
  longitudeOffsetDegrees: [0, -360, 360],
  threshold: [0, 0, 0.95],
  contrast: [1, 0.2, 4],
  polarFadeStartDegrees: [90, 50, 90],
  polarFadeStrength: [0, 0, 1],
  detailBreakup: [1, 0, 1],
  densityScale: [1, 0, 4],
  reliefShadowStrength: [1, 0, 2],
  surfaceShadowStrength: [0.65, 0, 1],
} as const;
const globalMapNumbers = Object.keys(globalMapRanges) as (keyof typeof globalMapRanges)[];
const globalMapFields = new Set([
  'enabled',
  'url',
  'layer1Url',
  'manifestUrl',
  'frameIndex',
  'channel',
  'crownProfile',
  'localWeatherCoverage',
  ...globalMapNumbers,
]);
const globalCrownProfiles = new Set<unknown>(crownProfiles);
const globalMapChannels = new Set<unknown>(['luminance', 'alpha', 'r', 'g', 'b', 'rgba']);
const globalMapProtocols = new Set(['http:', 'https:', 'blob:', 'data:']);
const regionalSeaRanges = {
  globalMapCoupling: [1, 0, 1],
  densityScale: [1, 0, 4],
  baseAltitudeMetres: [650, 100, 3000],
  topAltitudeMetres: [2250, 800, 6000],
} as const;
const regionalSeaNumbers = Object.keys(regionalSeaRanges) as (keyof typeof regionalSeaRanges)[];
const regionalSeaFlags = ['enabled', 'cirrusEnabled', 'microShadowEnabled', 'sdfSkipEnabled'] as const;
const regionalSeaFields = new Set(['url', ...regionalSeaFlags, ...regionalSeaNumbers]);
const defaultRegionalSea: CloudRegionalSeaConfiguration = Object.freeze({
  enabled: true,
  globalMapCoupling: 1,
  densityScale: 1,
  baseAltitudeMetres: 650,
  topAltitudeMetres: 2250,
  cirrusEnabled: true,
  microShadowEnabled: true,
  sdfSkipEnabled: true,
  url: undefined,
});
const cycloneFields = new Set([
  'longitudeDegrees',
  'latitudeDegrees',
  'radiusMetres',
  'baseAltitudeMetres',
  'topAltitudeMetres',
  'rotationDegrees',
  'spinDegreesPerSecond',
  'densityScale',
  'eyeClearStrength',
  'hemisphere',
  'url',
]);
const cycloneHemispheres = new Set<unknown>(['north', 'south']);
const emptyCyclones: readonly CloudCycloneConfiguration[] = Object.freeze([]);
const motionRanges = {
  speed: [1, 0, 100],
  globalDriftDegreesPerSecond: [0.008, -10, 10],
  detailAdvectionSpeed: [1, 0, 50],
  cycloneSpinDegreesPerSecond: [0.8, -60, 60],
  timeOffsetSeconds: [0, -1_000_000, 1_000_000],
} as const;
const motionNumbers = Object.keys(motionRanges) as (keyof typeof motionRanges)[];
const motionFields = new Set(['enabled', ...motionNumbers]);
const defaultCloudMotion: CloudMotionConfiguration = Object.freeze({
  enabled: false,
  speed: 1,
  globalDriftDegreesPerSecond: 0.008,
  detailAdvectionSpeed: 1,
  cycloneSpinDegreesPerSecond: 0.8,
  timeOffsetSeconds: 0,
});
const assetNames = ['weather', 'turbulence', 'shape', 'detail', 'stbn'] as const;
const assetFields = new Set(assetNames);
const layerFields = new Set([
  'channel',
  'altitude',
  'height',
  'densityScale',
  'shapeAmount',
  'shapeDetailAmount',
  'weatherExponent',
  'shapeAlteringBias',
  'coverageFilterWidth',
  'shadow',
  'densityProfile',
]);
const profileFields = new Set(['expTerm', 'exponent', 'linearTerm', 'constantTerm']);
// CloudLayers.DEFAULT from three-geospatial 55e36d6f (MIT, Shota Matsuda).
export const defaultCloudLayers: readonly CloudLayerOptions[] = Object.freeze(
  [
    { channel: 'r', altitude: 750, height: 650, shadow: true },
    { channel: 'g', altitude: 1000, height: 1200, shadow: true },
    {
      channel: 'b',
      altitude: 7500,
      height: 500,
      densityScale: 0.003,
      shapeAmount: 0.4,
      shapeDetailAmount: 0,
      coverageFilterWidth: 0.5,
    },
    { channel: 'a' },
  ].map((value) => Object.freeze(value as CloudLayerOptions))
);
const defaultLayerKey = JSON.stringify(defaultCloudLayers);

/** Capture a closed clone-safe replacement, retaining unchanged dependency identities.
 * @param value External cloud fields; omission restores the disabled defaults.
 * @param previous Previous captured dependency values, if owned by this receiving configuration.
 * @returns Immutable owned values with no render or native dependency.
 * @throws TypeError for unknown/executable fields, malformed layers, nonfinite values or incomplete URLs.
 */
export function readCloudConfiguration(value: unknown, previous?: CloudConfiguration): CloudConfiguration {
  const raw = captureResourceFields(value === undefined ? {} : value, fields, 'clouds');
  const enabled = raw.enabled === undefined ? false : raw.enabled;
  const coverage = raw.coverage === undefined ? 0.3 : raw.coverage;
  if (
    typeof enabled !== 'boolean' ||
    typeof coverage !== 'number' ||
    !Number.isFinite(coverage) ||
    coverage < 0 ||
    coverage > 1
  ) {
    throw new TypeError('Cloud enabled must be boolean and coverage must be in [0,1].');
  }
  let layers: readonly CloudLayerOptions[] = defaultCloudLayers;
  if (raw.layers !== undefined) {
    if (!Array.isArray(raw.layers) || raw.layers.length > 4) {
      throw new TypeError('Cloud layers must contain at most four entries.');
    }
    layers = Object.freeze(
      Array.from({ length: raw.layers.length }, (_, index) => {
        const entry = Object.getOwnPropertyDescriptor(raw.layers, String(index));
        if (entry === undefined || !('value' in entry)) {
          throw new TypeError('Cloud layers must contain data values.');
        }
        const source = captureResourceFields(entry.value, layerFields, 'cloud layer');
        const result: { [key: string]: unknown } = {};
        for (const name of layerFields) {
          const item = source[name];
          if (item === undefined) {
            continue;
          }
          if (name === 'channel') {
            if (typeof item !== 'string' || !['r', 'g', 'b', 'a'].includes(item)) {
              throw new TypeError('Cloud channel must be r/g/b/a.');
            }
            result[name] = item;
          } else if (name === 'shadow') {
            if (typeof item !== 'boolean') {
              throw new TypeError('Cloud layer shadow must be boolean.');
            }
            result[name] = item;
          } else if (name === 'densityProfile') {
            const profile = captureResourceFields(item, profileFields, 'cloud density profile');
            const captured: { [key: string]: number } = {};
            for (const field of profileFields) {
              if (profile[field] !== undefined) {
                captured[field] = _number(profile[field], field);
              }
            }
            result[name] = Object.freeze(captured);
          } else {
            const number = _number(item, name);
            if (
              [
                'altitude',
                'height',
                'densityScale',
                'shapeAmount',
                'shapeDetailAmount',
                'weatherExponent',
                'coverageFilterWidth',
              ].includes(name) &&
              number < 0
            ) {
              throw new TypeError('Cloud ' + name + ' must be nonnegative.');
            }
            result[name] = number;
          }
        }
        const layer = result as CloudLayerOptions;
        const altitude = layer.altitude ?? 0;
        const height = layer.height ?? 0;
        if (altitude + height > 1000000) {
          throw new TypeError('Cloud layer top must not exceed 1000000 mapped metres.');
        }
        const profile = layer.densityProfile;
        const exponent = profile?.exponent ?? 0;
        const expTerm = profile?.expTerm ?? 0;
        const linear = profile?.linearTerm ?? 0.75;
        const constant = profile?.constantTerm ?? 0.25;
        // The kernel evaluates every profile lane, even expTerm=0. Normalized
        // heights are [0,1]; reject overflow here instead of masking 0*Infinity.
        if (
          exponent > 80 ||
          !Number.isFinite(
            Math.fround(
              Math.abs(expTerm) * Math.exp(Math.max(0, exponent)) + Math.abs(linear) + Math.abs(constant)
            )
          )
        ) {
          throw new TypeError(
            'Cloud density profile exceeds the finite normalized-height GPU domain (exponent <= 80).'
          );
        }
        return Object.freeze(result) as CloudLayerOptions;
      })
    );
    const key = JSON.stringify(layers);
    if (key === defaultLayerKey) {
      layers = defaultCloudLayers;
    } else if (previous !== undefined && key === JSON.stringify(previous.layers)) {
      layers = previous.layers;
    }
  }
  let assets: CloudAssetUrls | undefined;
  if (raw.assets !== undefined) {
    const source = captureResourceFields(raw.assets, assetFields, 'cloud assets');
    const captured = {} as { [key in (typeof assetNames)[number]]: string };
    for (const name of assetNames) {
      const url = source[name];
      if (typeof url !== 'string' || url.trim().length === 0) {
        throw new TypeError('Cloud assets require all five nonempty URLs.');
      }
      try {
        new URL(url, 'https://cloud-assets.invalid/');
      } catch {
        throw new TypeError('Cloud ' + name + ' URL is invalid.');
      }
      captured[name] = url;
    }
    assets = Object.freeze(captured);
  }
  const globalMap = _readGlobalMap(raw.globalMap, previous?.globalMap);
  const cyclones = _readCyclones(raw.cyclones, previous?.cyclones);
  const motion = _readMotion(raw.motion, previous?.motion);
  const highCloudManifestUrl = _readGlobalMapUrl(raw.highCloudManifestUrl, 'highCloudManifestUrl');
  const regionalSea = _readRegionalSea(raw.regionalSea, previous?.regionalSea);
  const unified = _readUnified(raw.unified, previous?.unified);
  if (previous !== undefined) {
    if (JSON.stringify(assets) === JSON.stringify(previous.assets)) {
      assets = previous.assets;
    }
    if (
      enabled === previous.enabled &&
      coverage === previous.coverage &&
      layers === previous.layers &&
      assets === previous.assets &&
      highCloudManifestUrl === previous.highCloudManifestUrl &&
      globalMap === previous.globalMap &&
      cyclones === previous.cyclones &&
      motion === previous.motion &&
      regionalSea === previous.regionalSea &&
      unified === previous.unified
    ) {
      return previous;
    }
  }
  return Object.freeze({
    enabled,
    coverage,
    layers,
    assets,
    highCloudManifestUrl,
    globalMap,
    cyclones,
    motion,
    regionalSea,
    unified,
  });
}

function _readUnified(
  value: unknown,
  previous?: UnifiedCloudSettings
): UnifiedCloudSettings | undefined {
  if (value === undefined) {
    return undefined;
  }
  const raw = captureResourceFields(value, unifiedFields, 'clouds.unified');
  const captured: { [key: string]: unknown } = { ...raw };
  if (raw.groundAlbedo !== undefined) {
    if (!Array.isArray(raw.groundAlbedo) || raw.groundAlbedo.length !== 3) {
      throw new TypeError('Cloud unified groundAlbedo must be a 3-element numeric array.');
    }
    const rgb: [number, number, number] = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
      const desc = Object.getOwnPropertyDescriptor(raw.groundAlbedo, String(i));
      if (desc === undefined || !('value' in desc)) {
        throw new TypeError('Cloud unified groundAlbedo entries must be data values.');
      }
      rgb[i] = _number(desc.value, 'unified.groundAlbedo');
    }
    captured.groundAlbedo = rgb;
  }
  const normalized = normalizeUnifiedCloudSettings(captured as Partial<UnifiedCloudSettings>);
  if (previous !== undefined && JSON.stringify(normalized) === JSON.stringify(previous)) {
    return previous;
  }
  return normalized;
}

function _readRegionalSea(
  value: unknown,
  previous?: CloudRegionalSeaConfiguration
): CloudRegionalSeaConfiguration {
  if (value === undefined) {
    return defaultRegionalSea;
  }
  const raw = captureResourceFields(value, regionalSeaFields, 'clouds.regionalSea');
  const flags = {} as Record<(typeof regionalSeaFlags)[number], boolean>;
  for (const key of regionalSeaFlags) {
    const flag = raw[key] === undefined ? true : raw[key];
    if (typeof flag !== 'boolean') {
      throw new TypeError(`Cloud regional sea ${key} must be boolean.`);
    }
    flags[key] = flag;
  }
  const numbers = {} as Record<(typeof regionalSeaNumbers)[number], number>;
  for (const key of regionalSeaNumbers) {
    const [fallback, minimum, maximum] = regionalSeaRanges[key];
    const item = raw[key] === undefined ? fallback : _number(raw[key], 'regional sea ' + key);
    if (item < minimum || item > maximum) {
      throw new TypeError(`Cloud regional sea ${key} must be in [${minimum}, ${maximum}].`);
    }
    numbers[key] = item;
  }
  if (numbers.topAltitudeMetres < numbers.baseAltitudeMetres + 400) {
    throw new TypeError('Cloud regional sea top must be at least 400 m above base.');
  }
  const url = raw.url;
  if (url !== undefined) {
    if (typeof url !== 'string' || url.trim().length === 0) {
      throw new TypeError('Cloud regional sea URL must be a nonempty .mzcs URL.');
    }
    let parsed: URL;
    try {
      parsed = new URL(url, 'https://cloud-assets.invalid/');
    } catch {
      throw new TypeError('Cloud regional sea URL is invalid.');
    }
    if (!globalMapProtocols.has(parsed.protocol)) {
      throw new TypeError('Cloud regional sea URL must use HTTP, HTTPS, blob, data or a relative path.');
    }
  }
  const candidate = previous ?? defaultRegionalSea;
  if (
    candidate.url === url &&
    regionalSeaFlags.every((key) => candidate[key] === flags[key]) &&
    regionalSeaNumbers.every((key) => candidate[key] === numbers[key])
  ) {
    return candidate;
  }
  return Object.freeze({ ...flags, ...numbers, url });
}

/** @private Capture up to four curved-shell cyclone placements at the configuration boundary. */
function _readCyclones(
  value: unknown,
  previous?: readonly CloudCycloneConfiguration[]
): readonly CloudCycloneConfiguration[] {
  if (value === undefined) {
    return emptyCyclones;
  }
  if (!Array.isArray(value) || value.length > 4) {
    throw new TypeError('Cloud cyclones must be an array containing at most four entries.');
  }
  if (value.length === 0) {
    return emptyCyclones;
  }
  let sharedUrl: string | undefined;
  const captured: CloudCycloneConfiguration[] = [];
  for (let index = 0; index < value.length; index++) {
    const entry = Object.getOwnPropertyDescriptor(value, String(index));
    if (entry === undefined || !('value' in entry)) {
      throw new TypeError('Cloud cyclones must contain data values.');
    }
    const raw = captureResourceFields(entry.value, cycloneFields, 'clouds.cyclones');
    const longitudeDegrees = _number(raw.longitudeDegrees, 'cyclone longitudeDegrees');
    const latitudeDegrees = _number(raw.latitudeDegrees, 'cyclone latitudeDegrees');
    if (longitudeDegrees < -180 || longitudeDegrees > 180) {
      throw new TypeError('Cloud cyclone longitudeDegrees must be in [-180, 180].');
    }
    if (latitudeDegrees < -85 || latitudeDegrees > 85) {
      throw new TypeError('Cloud cyclone latitudeDegrees must be in [-85, 85].');
    }
    const radiusMetres =
      raw.radiusMetres === undefined ? 600_000 : _number(raw.radiusMetres, 'cyclone radiusMetres');
    if (radiusMetres < 50_000 || radiusMetres > 1_800_000) {
      throw new TypeError('Cloud cyclone radiusMetres must be in [50000, 1800000].');
    }
    const baseAltitudeMetres =
      raw.baseAltitudeMetres === undefined
        ? 600
        : _number(raw.baseAltitudeMetres, 'cyclone baseAltitudeMetres');
    if (baseAltitudeMetres < 100 || baseAltitudeMetres > 6_000) {
      throw new TypeError('Cloud cyclone baseAltitudeMetres must be in [100, 6000].');
    }
    const topAltitudeMetres =
      raw.topAltitudeMetres === undefined
        ? 15_000
        : _number(raw.topAltitudeMetres, 'cyclone topAltitudeMetres');
    if (
      topAltitudeMetres < 3_000 ||
      topAltitudeMetres > 22_000 ||
      topAltitudeMetres <= baseAltitudeMetres + 500
    ) {
      throw new TypeError(
        'Cloud cyclone topAltitudeMetres must be in [3000, 22000] and at least 500 m above base.'
      );
    }
    const rotationDegrees =
      raw.rotationDegrees === undefined ? 0 : _number(raw.rotationDegrees, 'cyclone rotationDegrees');
    if (rotationDegrees < -360 || rotationDegrees > 360) {
      throw new TypeError('Cloud cyclone rotationDegrees must be in [-360, 360].');
    }
    let spinDegreesPerSecond: number | undefined;
    if (raw.spinDegreesPerSecond !== undefined) {
      spinDegreesPerSecond = _number(raw.spinDegreesPerSecond, 'cyclone spinDegreesPerSecond');
      if (spinDegreesPerSecond < -60 || spinDegreesPerSecond > 60) {
        throw new TypeError('Cloud cyclone spinDegreesPerSecond must be in [-60, 60].');
      }
    }
    const densityScale =
      raw.densityScale === undefined ? 1 : _number(raw.densityScale, 'cyclone densityScale');
    if (densityScale < 0 || densityScale > 4) {
      throw new TypeError('Cloud cyclone densityScale must be in [0, 4].');
    }
    const eyeClearStrength =
      raw.eyeClearStrength === undefined ? 0.95 : _number(raw.eyeClearStrength, 'cyclone eyeClearStrength');
    if (eyeClearStrength < 0 || eyeClearStrength > 1) {
      throw new TypeError('Cloud cyclone eyeClearStrength must be in [0, 1].');
    }
    const hemisphere =
      raw.hemisphere === undefined ? (latitudeDegrees >= 0 ? 'north' : 'south') : raw.hemisphere;
    if (!cycloneHemispheres.has(hemisphere)) {
      throw new TypeError('Cloud cyclone hemisphere must be north or south.');
    }
    const url = raw.url;
    if (url !== undefined) {
      if (typeof url !== 'string' || url.trim().length === 0) {
        throw new TypeError('Cloud cyclone URL must be a nonempty .mzcv URL.');
      }
      let parsed: URL;
      try {
        parsed = new URL(url, 'https://cloud-assets.invalid/');
      } catch {
        throw new TypeError('Cloud cyclone URL is invalid.');
      }
      if (!globalMapProtocols.has(parsed.protocol)) {
        throw new TypeError('Cloud cyclone URL must use HTTP, HTTPS, blob, data or a relative path.');
      }
      if (sharedUrl !== undefined && sharedUrl !== url) {
        throw new TypeError('Simultaneous cloud cyclones must share a single volume URL.');
      }
      sharedUrl = url;
    }
    captured.push(
      Object.freeze({
        longitudeDegrees,
        latitudeDegrees,
        radiusMetres,
        baseAltitudeMetres,
        topAltitudeMetres,
        rotationDegrees,
        spinDegreesPerSecond,
        densityScale,
        eyeClearStrength,
        hemisphere: hemisphere as CloudCycloneHemisphere,
        url,
      })
    );
  }
  const frozen = Object.freeze(captured);
  if (previous !== undefined && JSON.stringify(frozen) === JSON.stringify(previous)) {
    return previous;
  }
  return frozen;
}

/** @private Capture subtle continuous cloud advection/spin controls at the configuration boundary. */
function _readMotion(value: unknown, previous?: CloudMotionConfiguration): CloudMotionConfiguration {
  if (value === undefined) {
    return defaultCloudMotion;
  }
  const raw = captureResourceFields(value, motionFields, 'clouds.motion');
  const enabled = raw.enabled === undefined ? false : raw.enabled;
  if (typeof enabled !== 'boolean') {
    throw new TypeError('Cloud motion enabled must be boolean.');
  }
  const numbers = {} as Record<(typeof motionNumbers)[number], number>;
  for (const key of motionNumbers) {
    const [fallback, minimum, maximum] = motionRanges[key];
    const item = raw[key] === undefined ? fallback : _number(raw[key], 'motion ' + key);
    if (item < minimum || item > maximum) {
      throw new TypeError(`Cloud motion ${key} must be in [${minimum}, ${maximum}].`);
    }
    numbers[key] = item;
  }
  if (
    previous !== undefined &&
    previous.enabled === enabled &&
    motionNumbers.every((key) => previous[key] === numbers[key])
  ) {
    return previous;
  }
  if (
    enabled === defaultCloudMotion.enabled &&
    motionNumbers.every((key) => defaultCloudMotion[key] === numbers[key])
  ) {
    return defaultCloudMotion;
  }
  return Object.freeze({ enabled, ...numbers });
}

/** @private Capture and compare the clone-safe map controls at the configuration boundary. */
function _readGlobalMap(value: unknown, previous?: CloudGlobalMapConfiguration): CloudGlobalMapConfiguration {
  const raw = captureResourceFields(value === undefined ? {} : value, globalMapFields, 'clouds.globalMap');
  const enabled = raw.enabled === undefined ? true : raw.enabled;
  const channel = raw.channel === undefined ? 'luminance' : raw.channel;
  const crownProfile = raw.crownProfile === undefined ? 'original' : raw.crownProfile;
  const localWeatherCoverage = raw.localWeatherCoverage === undefined ? false : raw.localWeatherCoverage;
  if (typeof localWeatherCoverage !== 'boolean') {
    throw new TypeError('Cloud local weather coverage must be boolean.');
  }
  if (!globalCrownProfiles.has(crownProfile)) {
    throw new TypeError('Unsupported cloud crown profile.');
  }
  if (typeof enabled !== 'boolean' || !globalMapChannels.has(channel)) {
    throw new TypeError('Cloud global map requires a boolean enabled and a supported channel.');
  }
  const url = _readGlobalMapUrl(raw.url, 'URL');
  const layer1Url = _readGlobalMapUrl(raw.layer1Url, 'layer1Url');
  const manifestUrl = _readGlobalMapUrl(raw.manifestUrl, 'manifestUrl');
  const frameIndex = raw.frameIndex === undefined ? 0 : raw.frameIndex;
  if (typeof frameIndex !== 'number' || !Number.isInteger(frameIndex) || frameIndex < 0) {
    throw new TypeError('Cloud global map frameIndex must be a nonnegative integer.');
  }
  const numbers = {} as Record<(typeof globalMapNumbers)[number], number>;
  for (const key of globalMapNumbers) {
    const [fallback, minimum, maximum] = globalMapRanges[key];
    const item = raw[key] === undefined ? fallback : _number(raw[key], 'global map ' + key);
    if (item < minimum || item > maximum) {
      throw new TypeError(`Cloud global map ${key} must be in [${minimum}, ${maximum}].`);
    }
    numbers[key] = item;
  }
  if (
    previous !== undefined &&
    previous.enabled === enabled &&
    previous.channel === channel &&
    previous.crownProfile === crownProfile &&
    previous.localWeatherCoverage === localWeatherCoverage &&
    previous.url === url &&
    previous.layer1Url === layer1Url &&
    previous.manifestUrl === manifestUrl &&
    previous.frameIndex === frameIndex &&
    globalMapNumbers.every((key) => previous[key] === numbers[key])
  ) {
    return previous;
  }
  return Object.freeze({
    enabled,
    channel: channel as CloudGlobalMapChannel,
    crownProfile: crownProfile as CloudCrownProfile,
    localWeatherCoverage,
    url,
    layer1Url,
    manifestUrl,
    frameIndex,
    ...numbers,
  });
}

function _readGlobalMapUrl(value: unknown, label: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`Cloud global map ${label} must be a nonempty image URL.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value, 'https://cloud-assets.invalid/');
  } catch {
    throw new TypeError(`Cloud global map ${label} is invalid.`);
  }
  if (!globalMapProtocols.has(parsed.protocol)) {
    throw new TypeError(`Cloud global map ${label} must use HTTP, HTTPS, blob, data or a relative path.`);
  }
  return value;
}
/** Admit only the implemented cloud composition at configuration ingress, before mutation or GPU allocation.
 * @param environment Captured atmosphere, clouds and volume values.
 * @param hdrEnabled Requested Cesium/UE HDR enablement.
 * @param aaMode Requested AA mode.
 * @throws TypeError for an unavailable composition.
 */
export function validateCloudPipeline(
  environment: {
    readonly clouds: CloudConfiguration;
    readonly atmosphere: { readonly enabled: boolean };
    readonly volumes: readonly unknown[];
  },
  hdrEnabled: boolean,
  aaMode: string
): void {
  validateWeatherPipeline(environment, hdrEnabled);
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
    throw new TypeError('Clouds support AA off or independent cloud history with scene TAA.');
  }
  if (environment.volumes.length !== 0) {
    throw new TypeError('Clouds cannot yet compose with homogeneous volumes.');
  }
}
/**
 * @private Capture each external number once; no numerical checks run in drawing.
 */
function _number(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(Math.fround(value))) {
    throw new TypeError('Cloud ' + name + ' must be finite in GPU units.');
  }
  return value;
}
