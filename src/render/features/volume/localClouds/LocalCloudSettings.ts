/**
 * Settings and weather presets for the clean-slate AllWeatherJS-ported local low-cloud system
 * coupled directly to MapZeta's native physical atmosphere (zero legacy cloud layers).
 */

export type LocalCloudPresetId =
  | 'fair'
  | 'cloudBank'
  | 'evening'
  | 'weatherFront'
  | 'congestus'
  | 'overcast';

export interface LocalCloudSettings {
  /** AllWeatherJS master cloud cover control in [0, 1] (~0.42 fair, ~0.62 cloud bank, ~0.88 overcast). */
  readonly coverage: number;
  /** Initial phase of the advected field, integer 0..65535. Omitted patches inherit the seed (default 8495). */
  readonly weatherSeed?: number;
  /** Frontal band amplitude [0,1], independent of total coverage. Default 0.25. */
  readonly frontStrength?: number;
  /** Band normal clockwise from north, in degrees. Default 130. */
  readonly frontAngleDeg?: number;
  /** Tower growth [0,1]. Default 0.55. */
  readonly convectionIntensity?: number;
  /** Fraction favouring a stratiform deck [0,1]. Default 0.35. */
  readonly stratiformBias?: number;
  /** Physical lifting condensation level (cloud base altitude) in metres above WGS84 ellipsoid. */
  readonly baseAltitudeMetres: number;
  /** Physical cloud layer vertical thickness in metres. */
  readonly layerDepthMetres: number;
  /** Horizontal spatial scale multiplier relative to AllWeatherJS's native 478 m reference volume. */
  readonly horizontalScale: number;
  /** Extinction scale multiplier (1.0 matches exact AllWeatherJS optical depth scaled by layerDepth). */
  readonly extinctionScale: number;
  /** Horizontal advection speed in metres per second. */
  readonly windSpeedMetresPerSecond: number;
  /** Wind azimuth in degrees (clockwise from North). */
  readonly windAzimuthDeg: number;
  /** Precipitation darkening factor in [0, 1] (0 = dry fair/bank, >0 = rain cloud dampening). */
  readonly rainfall: number;
  /** Snowfall cooling factor in [0, 1]. */
  readonly snowfall: number;
  /** Fine detail erosion toggle/strength in [0, 1]. */
  readonly detailStrength: number;
  /** Nominal density sampling budget (32..128), rescaled by path length. */
  readonly marchSteps: number;
  /** Directional tap pairs per cache voxel (2..6). The view shader traces its own solar ray. */
  readonly lightSteps: number;
  /** Manual exposure EV bias applied on top of MapZeta AgX auto-exposure. */
  readonly exposureBiasEv: number;
  /** Stylized backlit golden-lining intensity in [0, 2] (0 = pure physical, 1 = default stylized). */
  readonly goldenRimStrength?: number;
  /** Stylized backlit golden-lining angular & optical shoulder width in [0, 2] (0 = tight rim, 1 = default, 2 = broad). */
  readonly goldenRimWidth?: number;
  /** Ground albedo RGB in linear sRGB for Earth surface & gentle ground bounce. */
  readonly groundAlbedo: readonly [number, number, number];
}

export const defaultLocalCloudSettings: Required<LocalCloudSettings> = Object.freeze({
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
});

export const localCloudPresets: Readonly<Record<LocalCloudPresetId, Partial<LocalCloudSettings>>> =
  Object.freeze({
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
    }),
  });

function clampFinite(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, value));
}

export function normalizeLocalCloudSettings(
  patch: Partial<LocalCloudSettings> | undefined,
  base: LocalCloudSettings = defaultLocalCloudSettings
): LocalCloudSettings {
  if (!patch) {
    return base;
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
      : base.groundAlbedo;

  const defaults = defaultLocalCloudSettings;
  const angle = clampFinite(patch.frontAngleDeg, base.frontAngleDeg ?? defaults.frontAngleDeg, -3600, 3600);
  return Object.freeze({
    weatherSeed: Math.round(clampFinite(patch.weatherSeed, base.weatherSeed ?? defaults.weatherSeed, 0, 65535)),
    coverage: clampFinite(patch.coverage, base.coverage, 0.0, 1.0),
    frontStrength: clampFinite(patch.frontStrength, base.frontStrength ?? defaults.frontStrength, 0, 1),
    frontAngleDeg: ((angle % 360) + 360) % 360,
    convectionIntensity: clampFinite(
      patch.convectionIntensity,
      base.convectionIntensity ?? defaults.convectionIntensity,
      0,
      1
    ),
    stratiformBias: clampFinite(patch.stratiformBias, base.stratiformBias ?? defaults.stratiformBias, 0, 1),
    baseAltitudeMetres: clampFinite(patch.baseAltitudeMetres, base.baseAltitudeMetres, 250, 4500),
    layerDepthMetres: clampFinite(patch.layerDepthMetres, base.layerDepthMetres, 250, 4000),
    horizontalScale: clampFinite(patch.horizontalScale, base.horizontalScale, 0.75, 6.0),
    extinctionScale: clampFinite(patch.extinctionScale, base.extinctionScale, 0.2, 3.0),
    windSpeedMetresPerSecond: clampFinite(
      patch.windSpeedMetresPerSecond,
      base.windSpeedMetresPerSecond,
      0,
      60
    ),
    windAzimuthDeg:
      (((clampFinite(patch.windAzimuthDeg, base.windAzimuthDeg, -3600, 3600) % 360) + 360) % 360),
    rainfall: clampFinite(patch.rainfall, base.rainfall, 0.0, 1.0),
    snowfall: clampFinite(patch.snowfall, base.snowfall, 0.0, 1.0),
    detailStrength: clampFinite(patch.detailStrength, base.detailStrength, 0.0, 1.0),
    marchSteps: Math.round(clampFinite(patch.marchSteps, base.marchSteps, 32, 128)),
    lightSteps: Math.round(clampFinite(patch.lightSteps, base.lightSteps, 2, 6)),
    exposureBiasEv: clampFinite(patch.exposureBiasEv, base.exposureBiasEv, -4.0, 4.0),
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
  });
}
