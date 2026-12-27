/**
 * Shared immutable configuration, quality profiles, and validation contracts for MapZeta's
 * unified 3D Froxel volumetric lighting and fog engine (Crepuscular / Tyndall god rays,
 * global exponential height fog, and bounded local fog volumes).
 *
 * Pure data contracts and math only — zero GPU, Worker, or DOM dependencies.
 */

import { captureResourceFields } from '../data/ResourceRequest.js';
import type { AtmosphereVector3 } from '../environment/AtmosphereTypes.js';

/** Supported quality tiers for the 3D Froxel grid and sun-aligned cloud shadow map. */
export type VolumetricFogQuality = 'low' | 'medium' | 'high' | 'ultra';

/** Bounded world-space local fog volume injected additively into the shared 3D Froxel grid. */
export interface LocalFogVolumeOptions {
  /** World-space ECEF centre in metres (kept in Float64 on CPU for camera-relative subtraction). */
  readonly centerWC: AtmosphereVector3;
  /** Half-extents [east, north, up] in local ENU metres. */
  readonly halfExtentsMetres: AtmosphereVector3;
  /** Peak extinction coefficient in m^-1 [0..0.05]. */
  readonly density: number;
  /** Linear RGB single-scattering albedo in [0, 1]^3; default [0.95, 0.96, 1.0]. */
  readonly albedo?: AtmosphereVector3;
  /** Soft edge radial/vertical falloff fraction in [0.05, 1.0]; default 0.45. */
  readonly falloff?: number;
  /**
   * Optional mist softness / veil weight in [0, 1] (`0` = dense billowing valley cloud bank,
   * `1` = lightweight ground-hugging sunlit warm-veil morning mist). When omitted, inferred
   * continuously from the volume's optical depth (`density * min(east, north)`).
   */
  readonly softness?: number | undefined;
  /** Visibility toggle; default true. */
  readonly show?: boolean;
}

/** Detached immutable local fog volume record. */
export interface LocalFogVolumeConfiguration {
  readonly centerWC: readonly [number, number, number];
  readonly halfExtentsMetres: readonly [number, number, number];
  readonly density: number;
  readonly albedo: readonly [number, number, number];
  readonly falloff: number;
  readonly softness: number | undefined;
  readonly show: boolean;
}

/** Public options for 3D Froxel crepuscular / Tyndall god-ray beams under `volumetricFog.tyndall`. */
export interface VolumetricTyndallOptions {
  /** Crepuscular scattering strength multiplier [0..3]; default 1.0 (0 disables cloud-gap shafts). */
  readonly strength?: number | undefined;
  /** Beam-vs-shadow corridor contrast [0..2]; default 1.0 (higher = deeper dark lanes & crisper cuts). */
  readonly contrast?: number | undefined;
  /** Solar-disc penumbra edge softness [0.25..2.5]; default 1.0 (lower = sharper beams, higher = softer glow). */
  readonly softness?: number | undefined;
  /** Wide-angle diagonal crepuscular fan spread [0..1]; default 0.32 (0 = tight solar burst, 1 = broad fan). */
  readonly spread?: number | undefined;
  /** Optional explicit linear RGB single-scattering tint [0..1]^3; when omitted, automatically warms at sunset and stays cool silver at night. */
  readonly tint?: AtmosphereVector3 | undefined;
  /** Humid boundary-layer crepuscular aerosol height scale in metres [300..10000]; default 2400. */
  readonly heightScaleMetres?: number | undefined;
  /** Radial crepuscular attenuation range in metres [3000..80000]; default 36000. */
  readonly rangeMetres?: number | undefined;
  /** Stratified mid-level cloud (CM) shadow occlusion weight [0..1]; default 0.42. */
  readonly midCloudOcclusion?: number | undefined;
}

/** Detached immutable Tyndall god-ray configuration stored on `VolumetricFogConfiguration`. */
export interface VolumetricTyndallConfiguration {
  readonly strength: number;
  readonly contrast: number;
  readonly softness: number;
  readonly spread: number;
  readonly tint: readonly [number, number, number] | undefined;
  readonly heightScaleMetres: number;
  readonly rangeMetres: number;
  readonly midCloudOcclusion: number;
}

/** Public options for unified 3D Froxel crepuscular rays, global height fog, and local fog volumes. */
export interface VolumetricFogOptions {
  /** Master opt-in switch; default false so existing clear-sky scenes remain unchanged. */
  readonly enabled?: boolean;
  /** Resolution & temporal quality preset; default 'high'. */
  readonly quality?: VolumetricFogQuality;
  /** Backward-compatible alias for `tyndall.strength` [0..3]; default 1.0 (`tyndall.strength` takes precedence when both are set). */
  readonly tyndallStrength?: number | undefined;
  /** Grouped crepuscular / Tyndall god-ray optics, contrast, penumbra softness, and spatial profile. */
  readonly tyndall?: VolumetricTyndallOptions | undefined;
  /** Global exponential height-fog base extinction at `baseAltitudeMetres` in m^-1 [0..0.01]; default 0.000035. */
  readonly fogDensity?: number;
  /** Exponential height falloff scale in metres [50..20000]; default 1450. */
  readonly heightFalloffMetres?: number;
  /** Base altitude of the global height-fog layer in metres [-500..10000]; default 0. */
  readonly baseAltitudeMetres?: number;
  /** Forward Henyey-Greenstein Mie anisotropy g [0.1..0.95]; default 0.78. */
  readonly anisotropy?: number;
  /** Linear RGB single-scattering albedo [0..1]^3; default [0.96, 0.97, 1.0]. */
  readonly albedo?: AtmosphereVector3;
  /** Sky ambient fill multiplier inside shadowed fog corridors [0..2]; default 1.0. */
  readonly ambientFill?: number;
  /** Maximum Froxel integration range in metres [2000..120000]; default 38000. */
  readonly maxDistanceMetres?: number;
  /** Forward-hemisphere screen-space Reverse-Z mountain/building shaft occlusion [0..1]; default 0.85. */
  readonly screenSpaceOcclusion?: number;
  /** Up to 8 bounded local fog volumes accumulated into the same 3D Froxel field. */
  readonly localVolumes?: readonly LocalFogVolumeOptions[];
}

/** Detached immutable volumetric fog configuration stored on `EnvironmentConfigurationSnapshot`. */
export interface VolumetricFogConfiguration {
  readonly enabled: boolean;
  readonly quality: VolumetricFogQuality;
  readonly tyndallStrength: number;
  readonly tyndall: VolumetricTyndallConfiguration;
  readonly fogDensity: number;
  readonly heightFalloffMetres: number;
  readonly baseAltitudeMetres: number;
  readonly anisotropy: number;
  readonly albedo: readonly [number, number, number];
  readonly ambientFill: number;
  readonly maxDistanceMetres: number;
  readonly screenSpaceOcclusion: number;
  readonly localVolumes: readonly LocalFogVolumeConfiguration[];
}

/** Immutable GPU Froxel grid dimensions and shadow-map parameters derived from quality tier. */
export interface VolumetricFroxelProfile {
  readonly quality: VolumetricFogQuality;
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly nearMetres: number;
  readonly shadowMapSize: number;
  readonly shadowSpanMetres: number;
  readonly farShadowSpanMetres: number;
  readonly temporalBlend: number;
  readonly screenSpaceSteps: number;
}

export const MAX_LOCAL_FOG_VOLUMES = 8;

const EMPTY_LOCAL_VOLUMES: readonly LocalFogVolumeConfiguration[] = Object.freeze([]);
const DEFAULT_ALBEDO: readonly [number, number, number] = Object.freeze([0.96, 0.97, 1.0]);
const DEFAULT_LOCAL_ALBEDO: readonly [number, number, number] = Object.freeze([0.95, 0.96, 1.0]);

export const defaultVolumetricTyndallConfiguration: VolumetricTyndallConfiguration = Object.freeze({
  strength: 1.0,
  contrast: 1.0,
  softness: 1.0,
  spread: 0.32,
  tint: undefined,
  heightScaleMetres: 2400,
  rangeMetres: 36000,
  midCloudOcclusion: 0.42,
});

export const defaultVolumetricFogConfiguration: VolumetricFogConfiguration = Object.freeze({
  enabled: false,
  quality: 'high',
  tyndallStrength: defaultVolumetricTyndallConfiguration.strength,
  tyndall: defaultVolumetricTyndallConfiguration,
  fogDensity: 0.000035,
  heightFalloffMetres: 1450,
  baseAltitudeMetres: 0,
  anisotropy: 0.78,
  albedo: DEFAULT_ALBEDO,
  ambientFill: 1.0,
  maxDistanceMetres: 38000,
  screenSpaceOcclusion: 0.85,
  localVolumes: EMPTY_LOCAL_VOLUMES,
});

const FOG_FIELDS = new Set([
  'enabled',
  'quality',
  'tyndallStrength',
  'tyndall',
  'fogDensity',
  'heightFalloffMetres',
  'baseAltitudeMetres',
  'anisotropy',
  'albedo',
  'ambientFill',
  'maxDistanceMetres',
  'screenSpaceOcclusion',
  'localVolumes',
]);

const TYNDALL_FIELDS = new Set([
  'strength',
  'contrast',
  'softness',
  'spread',
  'tint',
  'heightScaleMetres',
  'rangeMetres',
  'midCloudOcclusion',
]);

const LOCAL_FIELDS = new Set([
  'centerWC',
  'halfExtentsMetres',
  'density',
  'albedo',
  'falloff',
  'softness',
  'show',
]);

const VALID_QUALITIES = new Set<VolumetricFogQuality>(['low', 'medium', 'high', 'ultra']);

function readNumberRange(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new TypeError(`${label} must be a finite number in [${min}, ${max}].`);
  }
  return value;
}

function readVec3(
  value: unknown,
  label: string,
  min: number,
  max: number
): readonly [number, number, number] {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError(`${label} must be a 3-element numeric tuple.`);
  }
  const out: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const desc = Object.getOwnPropertyDescriptor(value, String(i));
    if (desc === undefined || !('value' in desc)) {
      throw new TypeError(`${label}[${i}] must be a data property.`);
    }
    out[i] = readNumberRange(desc.value, `${label}[${i}]`, min, max);
  }
  return Object.freeze(out);
}

function readLocalVolume(value: unknown, index: number): LocalFogVolumeConfiguration {
  const raw = captureResourceFields(value, LOCAL_FIELDS, `volumetricFog.localVolumes[${index}]`);
  const centerWC = readVec3(raw.centerWC, `localVolumes[${index}].centerWC`, -1e10, 1e10);
  const halfExtentsMetres = readVec3(
    raw.halfExtentsMetres,
    `localVolumes[${index}].halfExtentsMetres`,
    1,
    200000
  );
  const density = readNumberRange(raw.density, `localVolumes[${index}].density`, 0, 0.05);
  const albedo =
    raw.albedo === undefined
      ? DEFAULT_LOCAL_ALBEDO
      : readVec3(raw.albedo, `localVolumes[${index}].albedo`, 0, 1);
  const falloff =
    raw.falloff === undefined
      ? 0.45
      : readNumberRange(raw.falloff, `localVolumes[${index}].falloff`, 0.05, 1);
  const softness =
    raw.softness === undefined
      ? undefined
      : readNumberRange(raw.softness, `localVolumes[${index}].softness`, 0, 1);
  const show = raw.show === undefined ? true : raw.show;
  if (typeof show !== 'boolean') {
    throw new TypeError(`localVolumes[${index}].show must be boolean.`);
  }
  return Object.freeze({ centerWC, halfExtentsMetres, density, albedo, falloff, softness, show });
}

function readTyndallConfiguration(
  value: unknown,
  legacyStrength: number | undefined
): VolumetricTyndallConfiguration {
  if (value === undefined) {
    if (legacyStrength === undefined || legacyStrength === defaultVolumetricTyndallConfiguration.strength) {
      return defaultVolumetricTyndallConfiguration;
    }
    return Object.freeze({
      ...defaultVolumetricTyndallConfiguration,
      strength: legacyStrength,
    });
  }
  const raw = captureResourceFields(value, TYNDALL_FIELDS, 'volumetricFog.tyndall');
  const strength =
    raw.strength !== undefined
      ? readNumberRange(raw.strength, 'volumetricFog.tyndall.strength', 0, 3)
      : legacyStrength ?? defaultVolumetricTyndallConfiguration.strength;
  const contrast =
    raw.contrast === undefined
      ? defaultVolumetricTyndallConfiguration.contrast
      : readNumberRange(raw.contrast, 'volumetricFog.tyndall.contrast', 0, 2);
  const softness =
    raw.softness === undefined
      ? defaultVolumetricTyndallConfiguration.softness
      : readNumberRange(raw.softness, 'volumetricFog.tyndall.softness', 0.25, 2.5);
  const spread =
    raw.spread === undefined
      ? defaultVolumetricTyndallConfiguration.spread
      : readNumberRange(raw.spread, 'volumetricFog.tyndall.spread', 0, 1);
  const tint =
    raw.tint === undefined ? undefined : readVec3(raw.tint, 'volumetricFog.tyndall.tint', 0, 1);
  const heightScaleMetres =
    raw.heightScaleMetres === undefined
      ? defaultVolumetricTyndallConfiguration.heightScaleMetres
      : readNumberRange(raw.heightScaleMetres, 'volumetricFog.tyndall.heightScaleMetres', 300, 10000);
  const rangeMetres =
    raw.rangeMetres === undefined
      ? defaultVolumetricTyndallConfiguration.rangeMetres
      : readNumberRange(raw.rangeMetres, 'volumetricFog.tyndall.rangeMetres', 3000, 80000);
  const midCloudOcclusion =
    raw.midCloudOcclusion === undefined
      ? defaultVolumetricTyndallConfiguration.midCloudOcclusion
      : readNumberRange(raw.midCloudOcclusion, 'volumetricFog.tyndall.midCloudOcclusion', 0, 1);
  return Object.freeze({
    strength,
    contrast,
    softness,
    spread,
    tint,
    heightScaleMetres,
    rangeMetres,
    midCloudOcclusion,
  });
}

/** Validate and normalize public `VolumetricFogOptions` into a detached immutable record. */
export function readVolumetricFogConfiguration(value: unknown): VolumetricFogConfiguration {
  if (value === undefined) {
    return defaultVolumetricFogConfiguration;
  }
  const raw = captureResourceFields(value, FOG_FIELDS, 'volumetricFog');
  const enabled = raw.enabled === undefined ? defaultVolumetricFogConfiguration.enabled : raw.enabled;
  if (typeof enabled !== 'boolean') {
    throw new TypeError('volumetricFog.enabled must be boolean.');
  }
  const quality = raw.quality === undefined ? defaultVolumetricFogConfiguration.quality : raw.quality;
  if (typeof quality !== 'string' || !VALID_QUALITIES.has(quality as VolumetricFogQuality)) {
    throw new TypeError('volumetricFog.quality must be one of low, medium, high, ultra.');
  }
  const legacyTyndallStrength =
    raw.tyndallStrength === undefined
      ? undefined
      : readNumberRange(raw.tyndallStrength, 'volumetricFog.tyndallStrength', 0, 3);
  const tyndall = readTyndallConfiguration(raw.tyndall, legacyTyndallStrength);
  const tyndallStrength = tyndall.strength;
  const fogDensity =
    raw.fogDensity === undefined
      ? defaultVolumetricFogConfiguration.fogDensity
      : readNumberRange(raw.fogDensity, 'volumetricFog.fogDensity', 0, 0.01);
  const heightFalloffMetres =
    raw.heightFalloffMetres === undefined
      ? defaultVolumetricFogConfiguration.heightFalloffMetres
      : readNumberRange(raw.heightFalloffMetres, 'volumetricFog.heightFalloffMetres', 50, 20000);
  const baseAltitudeMetres =
    raw.baseAltitudeMetres === undefined
      ? defaultVolumetricFogConfiguration.baseAltitudeMetres
      : readNumberRange(raw.baseAltitudeMetres, 'volumetricFog.baseAltitudeMetres', -500, 10000);
  const anisotropy =
    raw.anisotropy === undefined
      ? defaultVolumetricFogConfiguration.anisotropy
      : readNumberRange(raw.anisotropy, 'volumetricFog.anisotropy', 0.1, 0.95);
  const albedo =
    raw.albedo === undefined
      ? defaultVolumetricFogConfiguration.albedo
      : readVec3(raw.albedo, 'volumetricFog.albedo', 0, 1);
  const ambientFill =
    raw.ambientFill === undefined
      ? defaultVolumetricFogConfiguration.ambientFill
      : readNumberRange(raw.ambientFill, 'volumetricFog.ambientFill', 0, 2);
  const maxDistanceMetres =
    raw.maxDistanceMetres === undefined
      ? defaultVolumetricFogConfiguration.maxDistanceMetres
      : readNumberRange(raw.maxDistanceMetres, 'volumetricFog.maxDistanceMetres', 2000, 120000);
  const screenSpaceOcclusion =
    raw.screenSpaceOcclusion === undefined
      ? defaultVolumetricFogConfiguration.screenSpaceOcclusion
      : readNumberRange(raw.screenSpaceOcclusion, 'volumetricFog.screenSpaceOcclusion', 0, 1);

  let localVolumes: readonly LocalFogVolumeConfiguration[] = EMPTY_LOCAL_VOLUMES;
  if (raw.localVolumes !== undefined) {
    if (!Array.isArray(raw.localVolumes) || raw.localVolumes.length > MAX_LOCAL_FOG_VOLUMES) {
      throw new TypeError(
        `volumetricFog.localVolumes must be an array of at most ${MAX_LOCAL_FOG_VOLUMES} entries.`
      );
    }
    const parsed: LocalFogVolumeConfiguration[] = [];
    for (let i = 0; i < raw.localVolumes.length; i++) {
      const desc = Object.getOwnPropertyDescriptor(raw.localVolumes, String(i));
      if (desc === undefined || !('value' in desc)) {
        throw new TypeError(`volumetricFog.localVolumes[${i}] must be a data property.`);
      }
      parsed.push(readLocalVolume(desc.value, i));
    }
    localVolumes = Object.freeze(parsed);
  }

  return Object.freeze({
    enabled,
    quality: quality as VolumetricFogQuality,
    tyndallStrength,
    tyndall,
    fogDensity,
    heightFalloffMetres,
    baseAltitudeMetres,
    anisotropy,
    albedo,
    ambientFill,
    maxDistanceMetres,
    screenSpaceOcclusion,
    localVolumes,
  });
}

/** Validate pipeline prerequisites when `volumetricFog.enabled` is true. */
export function validateVolumetricFogPipeline(
  environment: {
    readonly volumetricFog: VolumetricFogConfiguration;
    readonly atmosphere: { readonly enabled: boolean };
  },
  hdrEnabled: boolean
): void {
  if (!environment.volumetricFog.enabled) {
    return;
  }
  if (!environment.atmosphere.enabled) {
    throw new TypeError('VolumetricFog requires an enabled physical atmosphere.');
  }
  if (!hdrEnabled) {
    throw new TypeError('VolumetricFog requires enabled Cesium or Unreal HDR.');
  }
}

/** Resolve fixed 3D Froxel grid dimensions and dual-cascade cloud shadow map topology per tier. */
export function resolveVolumetricFroxelProfile(quality: VolumetricFogQuality): VolumetricFroxelProfile {
  if (quality === 'ultra') {
    return Object.freeze({
      quality,
      width: 192,
      height: 108,
      depth: 64,
      nearMetres: 12,
      shadowMapSize: 512,
      shadowSpanMetres: 28000,
      farShadowSpanMetres: 108000,
      temporalBlend: 0.08,
      screenSpaceSteps: 8,
    });
  }
  if (quality === 'high') {
    return Object.freeze({
      quality,
      width: 160,
      height: 90,
      depth: 64,
      nearMetres: 12,
      shadowMapSize: 384,
      shadowSpanMetres: 24000,
      farShadowSpanMetres: 92000,
      temporalBlend: 0.09,
      screenSpaceSteps: 6,
    });
  }
  if (quality === 'medium') {
    return Object.freeze({
      quality,
      width: 128,
      height: 72,
      depth: 48,
      nearMetres: 16,
      shadowMapSize: 320,
      shadowSpanMetres: 20000,
      farShadowSpanMetres: 64000,
      temporalBlend: 0.11,
      screenSpaceSteps: 4,
    });
  }
  return Object.freeze({
    quality: 'low',
    width: 96,
    height: 54,
    depth: 32,
    nearMetres: 20,
    shadowMapSize: 256,
    shadowSpanMetres: 20000,
    farShadowSpanMetres: 60000,
    temporalBlend: 0.14,
    screenSpaceSteps: 0,
  });
}
