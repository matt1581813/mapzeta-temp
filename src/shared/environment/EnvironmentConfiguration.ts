import { getAtmosphereStyle } from './AtmosphereStyles.js';
import {
  disabledWeather,
  readWeatherConfiguration,
  validateWeatherPipeline,
  type WeatherConfiguration,
} from '../weather/WeatherConfiguration.js';
import type { WeatherOptions } from '../weather/WeatherTypes.js';
import { weatherPresets, resolveWeatherMaterial } from '../weather/WeatherPresets.js';
import { readHomogeneousVolumes, validateVolumePipeline } from '../volume/HomogeneousVolume.js';
import { readCloudConfiguration, validateCloudPipeline } from '../volume/Clouds.js';
import type { CloudOptions, CloudConfiguration } from '../volume/Clouds.js';
import type {
  HomogeneousVolumeOptions,
  HomogeneousVolumeConfiguration,
} from '../volume/HomogeneousVolume.js';
import { captureResourceFields } from '../data/ResourceRequest.js';
import AtmosphereConfiguration from './AtmosphereConfiguration.js';
import { readAtmosphereVector } from './AtmosphereParameters.js';
import type {
  AtmosphereOptions,
  AtmosphereSnapshot,
  AtmosphereVector3,
  ResolvedAtmosphere,
} from './AtmosphereTypes.js';
import NaturalLightingConfiguration from './NaturalLightingConfiguration.js';
import type {
  NaturalLightingOptions,
  NaturalLightingConfigurationSnapshot,
} from './NaturalLightingConfiguration.js';
import { getDisplayExposureMultiplier, getScenePreExposure } from '../color/SceneColorEncoding.js';
import { readSunConfiguration, readMoonConfiguration } from './CelestialConfiguration.js';
import type {
  SunOptions,
  MoonOptions,
  SunConfiguration,
  MoonConfiguration,
} from './CelestialConfiguration.js';

/** A Sun source uses the real ephemeris. Directional sources specify the emission direction in ECEF. */
export interface EnvironmentLightOptions {
  readonly kind?: 'sun' | 'directional';
  readonly direction?: AtmosphereVector3 | undefined;
  readonly color?: AtmosphereVector3;
  readonly intensity?: number;
  readonly illuminanceLux?: number | undefined;
}
/** Complete environment replacement; absent atmosphere stays disabled until explicitly enabled, matching the original opt-in producer. */
export interface EnvironmentOptions {
  readonly weather?: WeatherOptions;
  readonly clouds?: CloudOptions;
  readonly volumes?: readonly HomogeneousVolumeOptions[];
  readonly atmosphere?: AtmosphereOptions;
  readonly naturalLighting?: NaturalLightingOptions;
  readonly light?: EnvironmentLightOptions;
  readonly sky?: boolean;
  readonly sun?: SunOptions | undefined;
  readonly moon?: MoonOptions | undefined;
  readonly sunBloom?: boolean;
}
export interface EnvironmentLightConfiguration {
  readonly kind: 'sun' | 'directional';
  readonly direction: AtmosphereVector3 | undefined;
  readonly color: AtmosphereVector3;
  readonly intensity: number;
  readonly illuminanceLux: number | undefined;
}
export interface EnvironmentConfigurationSnapshot {
  readonly weather?: WeatherConfiguration;
  readonly clouds: CloudConfiguration;
  readonly volumes: readonly HomogeneousVolumeConfiguration[];
  readonly atmosphere: AtmosphereSnapshot;
  readonly naturalLighting: NaturalLightingConfigurationSnapshot;
  readonly light: EnvironmentLightConfiguration;
  readonly sky: boolean;
  readonly sun: SunConfiguration | undefined;
  readonly moon: MoonConfiguration | undefined;
  readonly sunBloom: boolean;
}
/** Explicit state boundaries only: submitted means accepted by the native queue, not monitor scanout. */
export interface EnvironmentSnapshot {
  readonly revision: number;
  readonly requested: EnvironmentConfigurationSnapshot;
  readonly status: 'disabled' | 'preparing' | 'ready' | 'failed';
  readonly error: string | undefined;
  readonly mediumGeneration: number | undefined;
  readonly activeRevision: number | undefined;
}
const fields = new Set([
  'weather',
  'atmosphere',
  'naturalLighting',
  'light',
  'sky',
  'sun',
  'moon',
  'sunBloom',
  'volumes',
  'clouds',
]);
const lightFields = new Set(['kind', 'direction', 'color', 'intensity', 'illuminanceLux']);

/** Immutable public/Worker input owner. Physical dependency keys and exposure are derived only on replacement. */
export class EnvironmentConfiguration {
  revision = 0;
  private _snapshot: EnvironmentConfigurationSnapshot;
  private _resolved: ResolvedAtmosphere;
  private _key: string;
  private _exposure: number;
  private _surfacePreExposure: number;
  private _bodyLayoutKey = 0;
  private _bloomEnabled = false;
  /**
   * @returns Disabled atmosphere with native photometric defaults; no GPU work or notifications.
   */
  constructor() {
    this._snapshot = EnvironmentConfiguration.normalize({});
    this._resolved = AtmosphereConfiguration.resolve(this._snapshot.atmosphere);
    this._key = JSON.stringify(this._snapshot);
    this._exposure = getDisplayExposureMultiplier(this._snapshot.naturalLighting.exposureEV100);
    this._surfacePreExposure = _surfacePreExposure(this._snapshot);
  }
  /** Capture a closed replacement at a real external trust boundary.
   * @param input Atmosphere, natural lighting, primary source and sky settings; omitted fields restore defaults.
   * @returns Immutable owned public values, independent of caller arrays/Colors.
   * @throws TypeError for unsupported/executable fields, invalid photometry or nonrepresentable GPU source units.
   */
  static normalize(
    input: unknown,
    previous?: EnvironmentConfigurationSnapshot
  ): EnvironmentConfigurationSnapshot {
    if (
      typeof input === 'object' &&
      input !== null &&
      cloudSources.has(input as EnvironmentConfigurationSnapshot)
    ) {
      return input as EnvironmentConfigurationSnapshot;
    }
    const raw = captureResourceFields(input, fields, 'environment');
    const atmosphere = AtmosphereConfiguration.normalize(raw.atmosphere === undefined ? {} : raw.atmosphere);
    const naturalLighting = NaturalLightingConfiguration.normalize(
      raw.naturalLighting === undefined ? {} : raw.naturalLighting
    );
    const sky = raw.sky === undefined ? true : raw.sky;
    const sunBloom = raw.sunBloom === undefined ? true : raw.sunBloom;
    if (typeof sky !== 'boolean' || typeof sunBloom !== 'boolean') {
      throw new TypeError('Environment sky/sunBloom must be boolean.');
    }
    const requested = captureResourceFields(
      raw.light === undefined ? {} : raw.light,
      lightFields,
      'environment light'
    );
    const kind = requested.kind === undefined ? 'sun' : requested.kind;
    if (kind !== 'sun' && kind !== 'directional') {
      throw new TypeError('Environment light kind must be sun or directional.');
    }
    const color = _vector(requested.color === undefined ? [1, 1, 1] : requested.color, true);
    const direction = requested.direction === undefined ? undefined : _vector(requested.direction, false);
    if ((kind === 'directional' && direction === undefined) || (kind === 'sun' && direction !== undefined)) {
      throw new TypeError('Only directional emission requires an explicit direction.');
    }
    if (direction !== undefined && Math.hypot(...direction) === 0) {
      throw new TypeError('Directional emission must be nonzero.');
    }
    const intensity = _nonnegative(
      requested.intensity === undefined ? (kind === 'sun' ? 2 : 1) : requested.intensity,
      'intensity'
    );
    const illuminanceLux =
      requested.illuminanceLux === undefined
        ? undefined
        : _nonnegative(requested.illuminanceLux, 'illuminanceLux');
    const effective = illuminanceLux ?? intensity * 50000;
    if (
      !Number.isFinite(Math.fround(effective)) ||
      !Number.isFinite(Math.fround(naturalLighting.moonIlluminanceLux)) ||
      !Number.isFinite(Math.fround(effective * Math.max(...color))) ||
      !Number.isFinite(
        Math.fround(
          naturalLighting.moonIlluminanceLux *
            Math.max(
              naturalLighting.moonColor.red,
              naturalLighting.moonColor.green,
              naturalLighting.moonColor.blue
            )
        )
      )
    ) {
      throw new TypeError('Environment light exceeds finite GPU radiance units.');
    }
    const volumes = readHomogeneousVolumes(raw.volumes);
    const weather = raw.weather === undefined ? undefined : readWeatherConfiguration(raw.weather);
    const original = readCloudConfiguration(
      raw.clouds,
      previous === undefined ? undefined : cloudSources.get(previous)?.clouds
    );
    const source = {
      clouds: original,
      layers:
        raw.clouds !== undefined &&
        Object.getOwnPropertyDescriptor(raw.clouds, 'layers')?.value !== undefined,
      coverage:
        raw.clouds !== undefined &&
        Object.getOwnPropertyDescriptor(raw.clouds, 'coverage')?.value !== undefined,
    };
    validateVolumePipeline({ volumes, atmosphere }, true, 'off');
    const next = Object.freeze({
      clouds: original,
      volumes,
      atmosphere,
      naturalLighting,
      sky,
      sunBloom,
      sun: readSunConfiguration(raw.sun),
      moon: readMoonConfiguration(raw.moon),
      light: Object.freeze({ kind, direction, color, intensity, illuminanceLux }),
    });
    cloudSources.set(next, source);
    return withEnvironmentWeather(next, weather);
  }
  /** Publish numeric/derived values together, retaining identical configurations by identity.
   * @param input Complete replacement at the receiving boundary.
   * @param acceptExposure Optional receiving-owner joint HDR/storage check, called after derivation and before any configuration mutation.
   * @returns Whether requested configuration changed.
   * @throws TypeError before publication for an invalid replacement.
   */
  update(
    input: unknown,
    acceptExposure?: (multiplier: number, snapshot: EnvironmentConfigurationSnapshot) => void
  ): boolean {
    const next = EnvironmentConfiguration.normalize(input, this._snapshot);
    return this.updateCaptured(next, acceptExposure);
  }
  updateCaptured(
    next: EnvironmentConfigurationSnapshot,
    acceptExposure?: (multiplier: number, snapshot: EnvironmentConfigurationSnapshot) => void
  ): boolean {
    const key = JSON.stringify(next);
    if (key === this._key) {
      return false;
    }
    let atmosphere = next.atmosphere;
    if (next.weather?.enabled) {
      const weather = resolveWeatherMaterial(weatherPresets[next.weather.preset], next.weather);
      const physical = getAtmosphereStyle(atmosphere.style).parameters;
      const scattering = atmosphere.parameters.mieScattering ?? physical.mieScattering;
      const extinction = atmosphere.parameters.mieExtinction ?? physical.mieExtinction;
      // Near-ground humidity contributes to visibility separately in the ray integrator.
      const scale = weather.aerosol * Math.sqrt(80000 / weather.visibilityMetres);
      const scaled = (rgb: AtmosphereVector3): AtmosphereVector3 => [
        rgb[0] * scale,
        rgb[1] * scale,
        rgb[2] * scale,
      ];
      atmosphere = {
        ...atmosphere,
        parameters: {
          ...atmosphere.parameters,
          mieScattering: scaled(scattering),
          mieExtinction: scaled(extinction),
        },
      };
    }
    const medium = AtmosphereConfiguration.resolve(atmosphere);
    const resolved = next.weather?.enabled
      ? Object.freeze({ ...medium, mediumKey: medium.mediumKey + '|weather', weatherAirScale: 4.13 })
      : medium;
    const exposure = getDisplayExposureMultiplier(next.naturalLighting.exposureEV100);
    const surfacePreExposure = _surfacePreExposure(next);
    acceptExposure?.(exposure, next);
    this._snapshot = next;
    this._resolved = resolved;
    this._exposure = exposure;
    this._surfacePreExposure = surfacePreExposure;
    this._key = key;
    this._bodyLayoutKey = (next.sun === undefined ? 0 : 1) | (next.moon === undefined ? 0 : 2);
    this._bloomEnabled = next.sunBloom && next.sun !== undefined;
    this.revision++;
    return true;
  }
  /**
   * @returns Current immutable requested values, with no frame-time work.
   */
  getSnapshot(): EnvironmentConfigurationSnapshot {
    return this._snapshot;
  }
  /**
   * @returns Prepared physics/quality/display dependencies owned by this configuration revision.
   */
  getResolved(): ResolvedAtmosphere {
    return this._resolved;
  }
  /**
   * @returns Cached manual exposure multiplier; stable frames do not revalidate EV or calculate powers.
   */
  get exposureMultiplier(): number {
    return this._exposure;
  }
  /**
   * @returns Half-float material storage scale,derived only at configuration ingress from original Scene EV and actual admitted radiance bounds.
   */
  get surfacePreExposure(): number {
    return this._surfacePreExposure;
  }
  /**
   * @returns Configuration-derived actual layer layout, never a serialized frame key: bit0 Sun, bit1 Moon.
   */
  get bodyLayoutKey(): number {
    return this._bodyLayoutKey;
  }
  /**
   * @returns Cached structural Bloom demand; the native flag alone never requests a Sun or extra resource.
   */
  get bloomEnabled(): boolean {
    return this._bloomEnabled;
  }
  /**
   * @returns Whether the explicit environment needs its real surface/composite path, including retained hidden body instances.
   */
  get effectEnabled(): boolean {
    return this._resolved.enabled || this._bodyLayoutKey !== 0 || this._snapshot.volumes.length !== 0;
  }
}
// Capture authorship before cloud defaults are expanded. This lets a later weather command distinguish
// explicit legacy shape controls from identical defaults and restore the authored clouds on disable.
interface CloudSource {
  readonly clouds: CloudConfiguration;
  readonly layers: boolean;
  readonly coverage: boolean;
}
const cloudSources = new WeakMap<EnvironmentConfigurationSnapshot, CloudSource>();
export function environmentRequest(snapshot: EnvironmentConfigurationSnapshot): EnvironmentOptions {
  const source = cloudSources.get(snapshot)!;
  const { coverage, layers, ...rest } = source.clouds;
  return {
    ...snapshot,
    clouds: { ...rest, ...(source.coverage ? { coverage } : {}), ...(source.layers ? { layers } : {}) },
  };
}
export function withEnvironmentWeather(
  snapshot: EnvironmentConfigurationSnapshot,
  weather: WeatherConfiguration | undefined,
  transitioning = false
): EnvironmentConfigurationSnapshot {
  const source = cloudSources.get(snapshot)!;
  const current = weather ?? disabledWeather;
  validateWeatherPipeline(
    { weather: current, atmosphere: snapshot.atmosphere },
    true,
    source.layers || source.coverage
  );
  let clouds = source.clouds;
  if (current.enabled) {
    const material = resolveWeatherMaterial(weatherPresets[current.preset], current);
    let bottom = material.cloudBaseAltitudeMetres;
    let top = material.cloudTopAltitudeMetres;
    for (const zone of current.zones) {
      const local = resolveWeatherMaterial(
        zone.preset === undefined ? material : weatherPresets[zone.preset],
        zone.overrides ?? {}
      );
      bottom = Math.min(bottom, local.cloudBaseAltitudeMetres);
      top = Math.max(top, local.cloudTopAltitudeMetres);
    }
    const layers = Object.freeze([
      Object.freeze({
        channel: 'r' as const,
        altitude: bottom,
        height: top - bottom,
        densityScale: material.cloudDensityScale,
      }),
    ]);
    if (current.preset === 'cyclone' && clouds.cyclones.length === 0) {
      const zone = current.zones.find((z) => z.preset === 'cyclone');
      const cyclones = readCloudConfiguration({
        cyclones: [
          { longitudeDegrees: zone?.longitudeDegrees ?? 0, latitudeDegrees: zone?.latitudeDegrees ?? 0 },
        ],
      }).cyclones;
      clouds = Object.freeze({ ...clouds, cyclones });
    }
    if (current.assetBaseUrl !== undefined) {
      const file = (name: string) => new URL(name, current.assetBaseUrl).href;
      clouds = Object.freeze({
        ...clouds,
        assets:
          clouds.assets ??
          Object.freeze({
            weather: file('local_weather.png'),
            turbulence: file('turbulence.png'),
            shape: file('shape.bin'),
            detail: file('shape_detail.bin'),
            stbn: file('stbn.bin'),
          }),
        globalMap: Object.freeze({
          ...clouds.globalMap,
          url: clouds.globalMap.url ?? file('global_clouds_4k.jpg'),
        }),
        cyclones: Object.freeze(
          clouds.cyclones.map((c) => Object.freeze({ ...c, url: c.url ?? file('cyclone_cat5_384.mzcv') }))
        ),
      });
    }
    clouds = Object.freeze({
      ...clouds,
      enabled:
        transitioning || material.cloudCoverage * material.cloudDensityScale > 0 || current.zones.length > 0,
      coverage: material.cloudCoverage,
      layers,
      regionalSea: Object.freeze({ ...clouds.regionalSea, enabled: false }),
    });
  }
  validateCloudPipeline({ volumes: snapshot.volumes, atmosphere: snapshot.atmosphere, clouds }, true, 'off');
  const next = Object.freeze({ ...snapshot, clouds, ...(weather === undefined ? {} : { weather }) });
  cloudSources.set(next, source);
  return next;
}
/** Derive the original physical surface storage bound before authoritative mutation.
 * @param snapshot Admitted source lux/tints,maximum lunar lux and Scene EV; material factors are bounded to one by existing asset/Globe ingress.
 * @returns Positive representable pre-exposure retaining half-float headroom,including unit-radiance unlit models.
 * @throws Original exposure/radiance bound error at this receiving boundary.
 * @private
 */
function _surfacePreExposure(snapshot: EnvironmentConfigurationSnapshot): number {
  const light = snapshot.light;
  const natural = snapshot.naturalLighting;
  const primary = (light.illuminanceLux ?? light.intensity * 50000) * Math.max(...light.color);
  const moon =
    natural.moonIlluminanceLux *
    Math.max(natural.moonColor.red, natural.moonColor.green, natural.moonColor.blue);
  return getScenePreExposure(natural.exposureEV100, Math.max(1, (primary + moon) / Math.PI));
}
/**
 * @private Capture exactly one finite source triple at the configuration boundary, with native f32 representability.
 */
function _vector(value: unknown, color: boolean): AtmosphereVector3 {
  const captured = readAtmosphereVector(value, 'environment source vector', true);
  if (color && captured.some((component) => component < 0)) {
    throw new TypeError('Environment source color must be nonnegative.');
  }
  return captured;
}

/**
 * @private Validate new scalar photometry at ingress; no calls are inserted into frame encoding.
 */
function _nonnegative(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(Math.fround(value)) || value < 0) {
    throw new TypeError('Environment ' + name + ' must be finite and nonnegative.');
  }
  return value;
}

/** Read clone-safe explicit environment state at the main-thread reply boundary.
 * @param value New Worker status/configuration publication.
 * @returns Captured supported state with independent public data.
 * @throws TypeError for malformed status/revisions/configuration or unexpected fields.
 */
export function readEnvironmentSnapshot(value: unknown): EnvironmentSnapshot {
  const raw = captureResourceFields(
    value,
    new Set(['revision', 'requested', 'status', 'error', 'mediumGeneration', 'activeRevision']),
    'environment snapshot'
  );
  if (
    typeof raw.revision !== 'number' ||
    !Number.isSafeInteger(raw.revision) ||
    raw.revision < 0 ||
    !['disabled', 'preparing', 'ready', 'failed'].includes(raw.status as string) ||
    (raw.error !== undefined && typeof raw.error !== 'string')
  ) {
    throw new TypeError('Invalid environment publication.');
  }
  for (const name of ['mediumGeneration', 'activeRevision'] as const) {
    if (
      raw[name] !== undefined &&
      (typeof raw[name] !== 'number' || !Number.isSafeInteger(raw[name]) || raw[name] < 0)
    ) {
      throw new TypeError('Invalid environment publication revision.');
    }
  }
  return {
    revision: raw.revision,
    requested: readPublishedConfiguration(raw.requested),
    status: raw.status as EnvironmentSnapshot['status'],
    error: raw.error as string | undefined,
    mediumGeneration: raw.mediumGeneration as number | undefined,
    activeRevision: raw.activeRevision as number | undefined,
  };
}

function readPublishedConfiguration(value: unknown): EnvironmentConfigurationSnapshot {
  const record = captureResourceFields(value, fields, 'published environment');
  if (
    record.weather !== undefined &&
    Object.getOwnPropertyDescriptor(record.weather, 'enabled')?.value === true
  ) {
    const cloud = readCloudConfiguration(record.clouds);
    return EnvironmentConfiguration.normalize({
      ...record,
      clouds: { globalMap: cloud.globalMap, assets: cloud.assets, cyclones: cloud.cyclones },
    });
  }
  return EnvironmentConfiguration.normalize(record);
}
