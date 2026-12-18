/**
 * Shared protocol, configuration contracts, scientific provenance tags, and ABI constants
 * for MapZeta's authoritative engine-level wind channel (`SceneWindHub`).
 *
 * Pure shared boundary: zero DOM, WebGPU, or Worker dependencies.
 */

/** Canonical physical data source category (kept distinct from derivation method). */
export type WindSourceKind = 'procedural' | 'real-nwp' | 'real-cfd';

/** How the currently active wind field was derived from its raw source. */
export type WindDerivationKind = 'native' | 'diagnosed' | 'terrain-downscaled' | 'gpu-cfd' | 'analytical';

/** Explicit validity classification preventing silent calm/missing confusion. */
export type WindValidityState = 'valid' | 'effective-calm' | 'valid-clear' | 'missing' | 'unresident';

/** Active execution tier for local SceneWindHub evaluation. */
export type WindQualityTier =
  'off' | 'analytical-b' | 'urban-2d' | 'disaster-clipmap-3d' | 'cfd-a0-64' | 'cfd-a1-96';

/** Active published GPU sampling layout mode inside SceneWindHub. */
export type WindPublicationMode = 'off' | 'analytical' | 'urban-2d' | 'disaster-clipmap-3d';

/** Explicit vertical datum tag required by cross-scale atmosphere/ground alignment. */
export type WindHeightReference = 'ellipsoid' | 'msl' | 'agl' | 'geopotential';

/** Frozen SceneWindFrame UBO size: 18 x vec4 (288 bytes, 16-byte aligned). */
export const SCENE_WIND_UNIFORM_BYTES = 288;

/** Uniform flag bits packed in `SceneWindFrame.windMeta.x`. */
export const SCENE_WIND_FLAG_ACTIVE_VOLUME = 1 << 0;
export const SCENE_WIND_FLAG_ANALYTICAL_GUST = 1 << 1;
export const SCENE_WIND_FLAG_LOCAL_VORTEX = 1 << 2;
export const SCENE_WIND_FLAG_DEGRADED = 1 << 3;
export const SCENE_WIND_FLAG_MODE_URBAN_2D = 1 << 4;
export const SCENE_WIND_FLAG_MODE_CLIPMAP_3D = 1 << 5;

/** Source provenance bitmask packed in `SceneWindFrame.windMeta.y`. */
export const SCENE_WIND_SOURCE_BIT_PROCEDURAL = 1 << 0;
export const SCENE_WIND_SOURCE_BIT_REAL_NWP = 1 << 1;
export const SCENE_WIND_SOURCE_BIT_GPU_CFD = 1 << 2;
export const SCENE_WIND_SOURCE_BIT_REAL_CFD = 1 << 3;
export const SCENE_WIND_SOURCE_BIT_CYCLONE = 1 << 4;
export const SCENE_WIND_SOURCE_BIT_VORTEX = 1 << 5;

/** Default sea-level ISA air density (kg/m^3). */
export const DEFAULT_AIR_DENSITY_KG_M3 = 1.225;

/** Default atmospheric boundary-layer power-law exponent (urban/suburban). */
export const DEFAULT_ABL_POWER_ALPHA = 0.22;

/** Default local China Zun-capable physical wind domain extent (m) covering 528m tower + 240m ceiling buffer. */
export const DEFAULT_WIND_DOMAIN_EXTENT_M: readonly [number, number, number] = Object.freeze([768, 768, 768]);

/** Immutable 3D vector tuple (ECEF meters, ENU meters, or m/s depending on field contract). */
export type Vec3Tuple = readonly [number, number, number];

/** User-defined ambient wind baseline when no NWP layer overrides it. */
export interface CustomWindConfig {
  readonly enabled?: boolean;
  /** Meteorological wind speed at reference height (m/s, >= 0). */
  readonly speedMps?: number;
  /** Direction the wind blows TOWARD in degrees clockwise from geographic North [0, 360). */
  readonly headingDegrees?: number;
  /** Reference height above ground (m, default 10 m). */
  readonly referenceHeightM?: number;
  /** Power-law vertical shear exponent alpha in [0, 0.6] (default 0.22). */
  readonly ablPowerAlpha?: number;
  /** Divergence-free analytical gust amplitude for B-tier turbulence (m/s, default 0). */
  readonly gustAmplitudeMps?: number;
  /** Spatial wavelength for analytical curl gusts (m, default 65 m). */
  readonly gustWavelengthM?: number;
}

export interface NormalizedCustomWindConfig {
  readonly enabled: boolean;
  readonly speedMps: number;
  readonly headingDegrees: number;
  readonly referenceHeightM: number;
  readonly ablPowerAlpha: number;
  readonly gustAmplitudeMps: number;
  readonly gustWavelengthM: number;
}

/**
 * Physical spherical synoptic cyclone source in true metric units (m/s),
 * uncoupled from legacy cloud WGSL `windMag * 0.48` (~57.6 m/s) packing cap.
 */
export interface CycloneSource {
  readonly id?: string;
  readonly enabled?: boolean;
  readonly longitudeDeg: number;
  readonly latitudeDeg: number;
  /** Radius of maximum sustained wind (m, typically 18,000..85,000 m). */
  readonly radiusOfMaximumWindM?: number;
  /** Outer circulation envelope radius (m, typically 350,000..800,000 m). */
  readonly outerRadiusM?: number;
  /** Peak sustained tangential wind speed at RMW (m/s, e.g. 33..85 m/s). */
  readonly maximumWindMps?: number;
  /** Boundary-layer inflow angle (radians, default ~18 deg = 0.314159 rad). */
  readonly inflowAngleRad?: number;
  /** Upper-tropospheric (~12-16 km) anticyclonic outflow scale [0, 1.5]. */
  readonly upperOutflowScale?: number;
  /** +1 CCW (NH), -1 CW (SH), or 'auto' from latitude sign. */
  readonly spinDirection?: 'auto' | 1 | -1;
  readonly sourceKind?: WindSourceKind;
}

export interface NormalizedCycloneSource {
  readonly id: string;
  readonly enabled: boolean;
  readonly longitudeDeg: number;
  readonly latitudeDeg: number;
  readonly radiusOfMaximumWindM: number;
  readonly outerRadiusM: number;
  readonly maximumWindMps: number;
  readonly inflowAngleRad: number;
  readonly upperOutflowScale: number;
  readonly spinSign: 1 | -1;
  readonly sourceKind: WindSourceKind;
}

/** Localized intense vortex source (tornado column or convective microburst) in anchor ENU meters. */
export interface LocalVortexSource {
  readonly enabled?: boolean;
  readonly kind?: 'tornado' | 'microburst';
  /** Center offset in SceneWindHub anchor ENU (m). */
  readonly centerEnuM?: Vec3Tuple;
  /** Peak tangential wind speed at core radius (m/s). */
  readonly peakTangentialMps?: number;
  /** Core radius of maximum wind (m). */
  readonly coreRadiusM?: number;
  /** Outer influence cutoff radius (m). */
  readonly outerRadiusM?: number;
  /** Vertical funnel height ceiling above ground (m). */
  readonly ceilingHeightM?: number;
  /** Peak radial inflow (positive inward, m/s). */
  readonly inflowMps?: number;
  /** Peak vertical updraft (m/s). */
  readonly updraftMps?: number;
  /** Cyclone/vortex spin sign: +1 CCW, -1 CW. */
  readonly spinSign?: 1 | -1;
}

export interface NormalizedLocalVortexSource {
  readonly enabled: boolean;
  readonly kind: 'tornado' | 'microburst';
  readonly centerEnuM: Vec3Tuple;
  readonly peakTangentialMps: number;
  readonly coreRadiusM: number;
  readonly outerRadiusM: number;
  readonly ceilingHeightM: number;
  readonly inflowMps: number;
  readonly updraftMps: number;
  readonly spinSign: 1 | -1;
}

/** Solid architectural or terrain obstacle proxy box in SceneWindHub local ENU (m). */
export interface WindObstacleBox {
  readonly id?: string;
  /** Box center in Hub ENU (m): [east, north, zMidAboveAnchor]. */
  readonly centerEnuM: Vec3Tuple;
  /** Positive half-extents in box local axes (m): [halfX, halfY, halfZ]. */
  readonly halfExtentsM: Vec3Tuple;
  /** Counter-clockwise yaw rotation around Hub Up axis in radians (default 0). */
  readonly yawRad?: number;
}

export interface NormalizedWindObstacleBox {
  readonly id: string;
  readonly centerEnuM: Vec3Tuple;
  readonly halfExtentsM: Vec3Tuple;
  readonly yawRad: number;
}

/** Wind field diagnostic slice & 3D streamline visualization parameters. */
export interface WindVisualizationConfig {
  readonly sliceEnabled?: boolean;
  /** Slice orientation: 'xy' (horizontal), 'xz' (east-vertical), 'yz' (north-vertical). */
  readonly sliceAxis?: 'xy' | 'xz' | 'yz';
  /** Slice coordinate along the normal axis in Hub ENU (m). */
  readonly sliceOffsetM?: number;
  /** Slice visual opacity [0, 1]. */
  readonly sliceOpacity?: number;
  readonly streamlinesEnabled?: boolean;
  /** Number of concurrent RK2 streamlines [64..8192]. */
  readonly streamlineCount?: number;
  /** Minimum reference wind speed mapped to cool green (m/s, default 2). */
  readonly minSpeedMps?: number;
  /** Maximum reference wind speed mapped to hot red (m/s, default 45). */
  readonly maxSpeedMps?: number;
  /** Ribbon world half-width in metres (default 1.2). */
  readonly streamlineWidthM?: number;
}

export interface NormalizedWindVisualizationConfig {
  readonly sliceEnabled: boolean;
  readonly sliceAxis: 'xy' | 'xz' | 'yz';
  readonly sliceOffsetM: number;
  readonly sliceOpacity: number;
  readonly streamlinesEnabled: boolean;
  readonly streamlineCount: number;
  readonly minSpeedMps: number;
  readonly maxSpeedMps: number;
  readonly streamlineWidthM: number;
}

/** Public configuration admitted at main/Scene Worker boundaries. */
export interface WindFieldConfiguration {
  readonly enabled?: boolean;
  readonly qualityTier?: WindQualityTier;
  /** Fixed world-space WGS84 ECEF anchor point (m) for local wind domain. */
  readonly anchorEcef?: Vec3Tuple;
  /** Optional local disaster focus offset in Hub ENU (m) for L0 inner Clipmap grid snapping. */
  readonly focusEnuM?: Vec3Tuple;
  /** Local domain physical span [eastM, northM, upM]. */
  readonly domainExtentM?: Vec3Tuple;
  /** Ground elevation above anchor origin in anchor Up axis (m, default 0). */
  readonly groundOffsetM?: number;
  /** Reference sea-level air density (kg/m^3, default 1.225). */
  readonly airDensityKgM3?: number;
  /** Base ambient wind when NWP is absent or outside coverage. */
  readonly customWind?: CustomWindConfig;
  /** Synoptic spherical cyclones/typhoons. */
  readonly cyclones?: readonly CycloneSource[];
  /** Optional localized tornado / microburst column. */
  readonly localVortex?: LocalVortexSource;
  /** Solid building/terrain obstacle boxes rasterized into 2D/3D CFD boundary masks. */
  readonly obstacles?: readonly WindObstacleBox[];
  /** Independent 2D slice and 3D RK2 streamline visualization settings. */
  readonly visualization?: WindVisualizationConfig;
  /** Enable zero-edit MZWX bridge coordination with UnifiedClouds when weather manifests are present. */
  readonly bridgeCloudWeather?: boolean;
}

export interface NormalizedWindFieldConfiguration {
  readonly enabled: boolean;
  readonly qualityTier: WindQualityTier;
  readonly anchorEcef: Vec3Tuple;
  readonly focusEnuM: Vec3Tuple;
  readonly domainExtentM: Vec3Tuple;
  readonly groundOffsetM: number;
  readonly airDensityKgM3: number;
  readonly customWind: NormalizedCustomWindConfig;
  readonly cyclones: readonly NormalizedCycloneSource[];
  readonly localVortex: NormalizedLocalVortexSource;
  readonly obstacles: readonly NormalizedWindObstacleBox[];
  readonly visualization: NormalizedWindVisualizationConfig;
  readonly bridgeCloudWeather: boolean;
}

/** Scientific provenance & uncertainty metadata reported in every WindFieldSnapshot. */
export interface WindProvenanceInfo {
  readonly sourceKind: WindSourceKind;
  readonly derivation: WindDerivationKind;
  readonly validity: WindValidityState;
  readonly heightReference: WindHeightReference;
  readonly verticalExtrapolated: boolean;
  readonly quantizationStepMps: number;
  readonly effectiveCalmThresholdMps: number;
  readonly datasetId: string | undefined;
  readonly regionId: string | undefined;
}

/** Cloud/Wind weather synchronization diagnostics (honestly separated across cloud internal submits). */
export interface WindCloudBridgeSyncState {
  readonly enabled: boolean;
  readonly cloudActiveGeneration: number;
  readonly windActiveGeneration: number;
  readonly synchronized: boolean;
  readonly lastError: string | undefined;
}

/** Low-frequency authoritative state snapshot exposed to UI, diagnostics, and tests. */
export interface WindFieldSnapshot {
  readonly enabled: boolean;
  readonly qualityTier: WindQualityTier;
  readonly activeMode: WindPublicationMode;
  readonly solverSleeping: boolean;
  readonly degradedReason: string | undefined;
  readonly activeGeneration: number;
  readonly topologyGeneration: number;
  readonly anchorEcef: Vec3Tuple;
  readonly domainExtentM: Vec3Tuple;
  readonly requestedTimeSeconds: number;
  readonly simulationTimeSeconds: number;
  readonly availableTimeSeconds: number;
  readonly displayTimeSeconds: number;
  readonly simulationAgeSeconds: number;
  readonly referenceWindEcefMps: Vec3Tuple;
  readonly referenceWindSpeedMps: number;
  readonly provenance: WindProvenanceInfo;
  readonly cloudBridge: WindCloudBridgeSyncState;
}

/** CPU-side authoritative sample result returned by `SceneWindHub.queryWindAt()`. */
export interface WindSampleCpuResult {
  readonly velocityEcefMps: Vec3Tuple;
  readonly velocityEnuMps: Vec3Tuple;
  readonly speedMps: number;
  readonly dynamicPressurePa: number;
  readonly vortexPressureDropPa: number;
  readonly airDensityKgM3: number;
  readonly fluidWeight: number;
  readonly provenance: WindProvenanceInfo;
}

function _requireFinite(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number.`);
  }
  return value;
}

function _requireRange(value: unknown, min: number, max: number, label: string): number {
  const n = _requireFinite(value, label);
  if (n < min || n > max) {
    throw new RangeError(`${label} must be within [${min}, ${max}].`);
  }
  return n;
}

function _readVec3(value: unknown, fallback: Vec3Tuple, label: string): Vec3Tuple {
  if (value === undefined) {
    return fallback;
  }
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError(`${label} must be a 3-element numeric tuple.`);
  }
  return Object.freeze([
    _requireFinite(value[0], `${label}[0]`),
    _requireFinite(value[1], `${label}[1]`),
    _requireFinite(value[2], `${label}[2]`),
  ]);
}

function _normalizeCustomWind(input: CustomWindConfig | undefined): NormalizedCustomWindConfig {
  if (input === undefined) {
    return Object.freeze({
      enabled: false,
      speedMps: 0,
      headingDegrees: 90,
      referenceHeightM: 10,
      ablPowerAlpha: DEFAULT_ABL_POWER_ALPHA,
      gustAmplitudeMps: 0,
      gustWavelengthM: 65,
    });
  }
  const speedMps =
    input.speedMps === undefined ? 12 : _requireRange(input.speedMps, 0, 200, 'customWind.speedMps');
  const rawHeading =
    input.headingDegrees === undefined
      ? 90
      : _requireFinite(input.headingDegrees, 'customWind.headingDegrees');
  const headingDegrees = ((rawHeading % 360) + 360) % 360;
  const referenceHeightM =
    input.referenceHeightM === undefined
      ? 10
      : _requireRange(input.referenceHeightM, 0.5, 5000, 'customWind.referenceHeightM');
  const ablPowerAlpha =
    input.ablPowerAlpha === undefined
      ? DEFAULT_ABL_POWER_ALPHA
      : _requireRange(input.ablPowerAlpha, 0, 0.6, 'customWind.ablPowerAlpha');
  const gustAmplitudeMps =
    input.gustAmplitudeMps === undefined
      ? 0
      : _requireRange(input.gustAmplitudeMps, 0, 50, 'customWind.gustAmplitudeMps');
  const gustWavelengthM =
    input.gustWavelengthM === undefined
      ? 65
      : _requireRange(input.gustWavelengthM, 4, 2000, 'customWind.gustWavelengthM');
  return Object.freeze({
    enabled: input.enabled ?? speedMps > 0,
    speedMps,
    headingDegrees,
    referenceHeightM,
    ablPowerAlpha,
    gustAmplitudeMps,
    gustWavelengthM,
  });
}

function _normalizeCyclone(input: CycloneSource, index: number): NormalizedCycloneSource {
  const longitudeDeg = _requireRange(input.longitudeDeg, -180, 180, `cyclones[${index}].longitudeDeg`);
  const latitudeDeg = _requireRange(input.latitudeDeg, -89.9, 89.9, `cyclones[${index}].latitudeDeg`);
  const radiusOfMaximumWindM =
    input.radiusOfMaximumWindM === undefined
      ? 38_000
      : _requireRange(input.radiusOfMaximumWindM, 2_000, 300_000, `cyclones[${index}].radiusOfMaximumWindM`);
  const outerRadiusM =
    input.outerRadiusM === undefined
      ? 520_000
      : _requireRange(
          input.outerRadiusM,
          radiusOfMaximumWindM * 1.5,
          3_000_000,
          `cyclones[${index}].outerRadiusM`
        );
  const maximumWindMps =
    input.maximumWindMps === undefined
      ? 55
      : _requireRange(input.maximumWindMps, 0, 130, `cyclones[${index}].maximumWindMps`);
  const inflowAngleRad =
    input.inflowAngleRad === undefined
      ? (18 * Math.PI) / 180
      : _requireRange(
          input.inflowAngleRad,
          -Math.PI * 0.45,
          Math.PI * 0.45,
          `cyclones[${index}].inflowAngleRad`
        );
  const upperOutflowScale =
    input.upperOutflowScale === undefined
      ? 0.85
      : _requireRange(input.upperOutflowScale, 0, 1.5, `cyclones[${index}].upperOutflowScale`);
  const spinSign: 1 | -1 =
    input.spinDirection === 1 || input.spinDirection === -1 ? input.spinDirection : latitudeDeg < 0 ? -1 : 1;
  return Object.freeze({
    id: typeof input.id === 'string' && input.id.length > 0 ? input.id : `cyclone-${index}`,
    enabled: input.enabled ?? true,
    longitudeDeg,
    latitudeDeg,
    radiusOfMaximumWindM,
    outerRadiusM,
    maximumWindMps,
    inflowAngleRad,
    upperOutflowScale,
    spinSign,
    sourceKind: input.sourceKind ?? 'procedural',
  });
}

function _normalizeLocalVortex(input: LocalVortexSource | undefined): NormalizedLocalVortexSource {
  if (input === undefined) {
    return Object.freeze({
      enabled: false,
      kind: 'tornado',
      centerEnuM: Object.freeze([0, 0, 0] as const),
      peakTangentialMps: 0,
      coreRadiusM: 42,
      outerRadiusM: 260,
      ceilingHeightM: 600,
      inflowMps: 18,
      updraftMps: 24,
      spinSign: 1,
    });
  }
  const kind = input.kind ?? 'tornado';
  if (kind !== 'tornado' && kind !== 'microburst') {
    throw new TypeError(`Unsupported localVortex.kind "${String(kind)}".`);
  }
  const coreRadiusM =
    input.coreRadiusM === undefined
      ? 42
      : _requireRange(input.coreRadiusM, 4, 500, 'localVortex.coreRadiusM');
  const outerRadiusM =
    input.outerRadiusM === undefined
      ? Math.max(260, coreRadiusM * 4)
      : _requireRange(input.outerRadiusM, coreRadiusM * 1.2, 4000, 'localVortex.outerRadiusM');
  const peakTangentialMps =
    input.peakTangentialMps === undefined
      ? 85
      : _requireRange(input.peakTangentialMps, 0, 160, 'localVortex.peakTangentialMps');
  const ceilingHeightM =
    input.ceilingHeightM === undefined
      ? 600
      : _requireRange(input.ceilingHeightM, 20, 4000, 'localVortex.ceilingHeightM');
  const inflowMps =
    input.inflowMps === undefined ? 18 : _requireRange(input.inflowMps, -80, 80, 'localVortex.inflowMps');
  const updraftMps =
    input.updraftMps === undefined ? 24 : _requireRange(input.updraftMps, -80, 100, 'localVortex.updraftMps');
  const spinSign: 1 | -1 = input.spinSign === -1 ? -1 : 1;
  return Object.freeze({
    enabled: input.enabled ?? false,
    kind,
    centerEnuM: _readVec3(input.centerEnuM, Object.freeze([0, 0, 0] as const), 'localVortex.centerEnuM'),
    peakTangentialMps,
    coreRadiusM,
    outerRadiusM,
    ceilingHeightM,
    inflowMps,
    updraftMps,
    spinSign,
  });
}

const VALID_TIERS = new Set<WindQualityTier>([
  'off',
  'analytical-b',
  'urban-2d',
  'disaster-clipmap-3d',
  'cfd-a0-64',
  'cfd-a1-96',
]);

function _normalizeObstacle(input: WindObstacleBox, index: number): NormalizedWindObstacleBox {
  if (typeof input !== 'object' || input === null) {
    throw new TypeError(`obstacles[${index}] must be an object.`);
  }
  const centerEnuM = _readVec3(
    input.centerEnuM,
    Object.freeze([0, 0, 0] as const),
    `obstacles[${index}].centerEnuM`
  );
  const halfExtentsM = _readVec3(
    input.halfExtentsM,
    Object.freeze([10, 10, 10] as const),
    `obstacles[${index}].halfExtentsM`
  );
  for (let i = 0; i < 3; i++) {
    if (halfExtentsM[i]! <= 0 || halfExtentsM[i]! > 5000) {
      throw new RangeError(`obstacles[${index}].halfExtentsM[${i}] must be in (0, 5000].`);
    }
  }
  const yawRad = input.yawRad === undefined ? 0 : _requireFinite(input.yawRad, `obstacles[${index}].yawRad`);
  return Object.freeze({
    id: input.id ?? `obstacle-${index}`,
    centerEnuM,
    halfExtentsM,
    yawRad,
  });
}

function _normalizeVisualization(
  input: WindVisualizationConfig | undefined,
  fallback?: NormalizedWindVisualizationConfig
): NormalizedWindVisualizationConfig {
  if (input === undefined) {
    if (fallback !== undefined) {
      return fallback;
    }
    return Object.freeze({
      sliceEnabled: false,
      sliceAxis: 'xy',
      sliceOffsetM: 20,
      sliceOpacity: 0.72,
      streamlinesEnabled: false,
      streamlineCount: 2048,
      minSpeedMps: 2,
      maxSpeedMps: 45,
      streamlineWidthM: 1.2,
    });
  }
  const sliceAxis = input.sliceAxis ?? fallback?.sliceAxis ?? 'xy';
  if (sliceAxis !== 'xy' && sliceAxis !== 'xz' && sliceAxis !== 'yz') {
    throw new TypeError(`Unsupported visualization.sliceAxis "${String(sliceAxis)}".`);
  }
  const minSpeedMps =
    input.minSpeedMps === undefined
      ? (fallback?.minSpeedMps ?? 2)
      : _requireRange(input.minSpeedMps, 0, 120, 'visualization.minSpeedMps');
  const maxSpeedMps =
    input.maxSpeedMps === undefined
      ? Math.max(minSpeedMps + 1, fallback?.maxSpeedMps ?? 45)
      : _requireRange(input.maxSpeedMps, minSpeedMps + 0.5, 200, 'visualization.maxSpeedMps');
  const streamlineCount =
    input.streamlineCount === undefined
      ? (fallback?.streamlineCount ?? 2048)
      : Math.floor(_requireRange(input.streamlineCount, 64, 8192, 'visualization.streamlineCount'));
  return Object.freeze({
    sliceEnabled: input.sliceEnabled ?? fallback?.sliceEnabled ?? false,
    sliceAxis,
    sliceOffsetM:
      input.sliceOffsetM === undefined
        ? (fallback?.sliceOffsetM ?? 20)
        : _requireRange(input.sliceOffsetM, -2000, 4000, 'visualization.sliceOffsetM'),
    sliceOpacity:
      input.sliceOpacity === undefined
        ? (fallback?.sliceOpacity ?? 0.72)
        : _requireRange(input.sliceOpacity, 0.05, 1.0, 'visualization.sliceOpacity'),
    streamlinesEnabled: input.streamlinesEnabled ?? fallback?.streamlinesEnabled ?? false,
    streamlineCount,
    minSpeedMps,
    maxSpeedMps,
    streamlineWidthM:
      input.streamlineWidthM === undefined
        ? (fallback?.streamlineWidthM ?? 1.2)
        : _requireRange(input.streamlineWidthM, 0.1, 20, 'visualization.streamlineWidthM'),
  });
}

/**
 * Validate and normalize external WindFieldConfiguration once at the ingress boundary.
 * Internal hot paths consume only `NormalizedWindFieldConfiguration`.
 */
export function normalizeWindFieldConfiguration(
  rawInput: unknown,
  fallback?: NormalizedWindFieldConfiguration
): NormalizedWindFieldConfiguration {
  if (rawInput === undefined) {
    if (fallback !== undefined) {
      return fallback;
    }
    return Object.freeze({
      enabled: false,
      qualityTier: 'off',
      anchorEcef: Object.freeze([6_378_137, 0, 0] as const),
      focusEnuM: Object.freeze([0, 0, 0] as const),
      domainExtentM: DEFAULT_WIND_DOMAIN_EXTENT_M,
      groundOffsetM: 0,
      airDensityKgM3: DEFAULT_AIR_DENSITY_KG_M3,
      customWind: _normalizeCustomWind(undefined),
      cyclones: Object.freeze([]),
      localVortex: _normalizeLocalVortex(undefined),
      obstacles: Object.freeze([]),
      visualization: _normalizeVisualization(undefined),
      bridgeCloudWeather: false,
    });
  }
  if (typeof rawInput !== 'object' || rawInput === null) {
    throw new TypeError('WindFieldConfiguration must be an object.');
  }
  const input = rawInput as WindFieldConfiguration;
  const enabled = input.enabled ?? fallback?.enabled ?? false;
  const qualityTier: WindQualityTier =
    input.qualityTier ??
    (enabled
      ? fallback?.qualityTier && fallback.qualityTier !== 'off'
        ? fallback.qualityTier
        : 'analytical-b'
      : 'off');
  if (!VALID_TIERS.has(qualityTier)) {
    throw new TypeError(`Unsupported wind qualityTier "${String(qualityTier)}".`);
  }
  const defaultAnchor: Vec3Tuple = fallback?.anchorEcef ?? Object.freeze([6_378_137, 0, 0] as const);
  const anchorEcef = _readVec3(input.anchorEcef, defaultAnchor, 'anchorEcef');
  const focusEnuM = _readVec3(
    input.focusEnuM,
    fallback?.focusEnuM ?? Object.freeze([0, 0, 0] as const),
    'focusEnuM'
  );
  const domainExtentM = _readVec3(
    input.domainExtentM,
    fallback?.domainExtentM ?? DEFAULT_WIND_DOMAIN_EXTENT_M,
    'domainExtentM'
  );
  for (let i = 0; i < 3; i++) {
    if (domainExtentM[i]! < 32 || domainExtentM[i]! > 20_000) {
      throw new RangeError(`domainExtentM[${i}] must be within [32, 20000] metres.`);
    }
  }
  const groundOffsetM =
    input.groundOffsetM === undefined
      ? (fallback?.groundOffsetM ?? 0)
      : _requireRange(input.groundOffsetM, -5000, 12_000, 'groundOffsetM');
  const airDensityKgM3 =
    input.airDensityKgM3 === undefined
      ? (fallback?.airDensityKgM3 ?? DEFAULT_AIR_DENSITY_KG_M3)
      : _requireRange(input.airDensityKgM3, 0.05, 3.0, 'airDensityKgM3');
  const cyclones =
    input.cyclones === undefined
      ? (fallback?.cyclones ?? Object.freeze([]))
      : (() => {
          if (!Array.isArray(input.cyclones)) {
            throw new TypeError('cyclones must be an array.');
          }
          if (input.cyclones.length > 8) {
            throw new RangeError('At most 8 synoptic cyclones may be active simultaneously.');
          }
          return Object.freeze(input.cyclones.map((c, idx) => _normalizeCyclone(c, idx)));
        })();
  const obstacles =
    input.obstacles === undefined
      ? (fallback?.obstacles ?? Object.freeze([]))
      : (() => {
          if (!Array.isArray(input.obstacles)) {
            throw new TypeError('obstacles must be an array.');
          }
          if (input.obstacles.length > 256) {
            throw new RangeError('At most 256 solid wind obstacle boxes are supported.');
          }
          return Object.freeze(input.obstacles.map((box, idx) => _normalizeObstacle(box, idx)));
        })();
  return Object.freeze({
    enabled,
    qualityTier: enabled ? qualityTier : 'off',
    anchorEcef,
    focusEnuM,
    domainExtentM,
    groundOffsetM,
    airDensityKgM3,
    customWind:
      input.customWind === undefined && fallback !== undefined
        ? fallback.customWind
        : _normalizeCustomWind(input.customWind),
    cyclones,
    localVortex:
      input.localVortex === undefined && fallback !== undefined
        ? fallback.localVortex
        : _normalizeLocalVortex(input.localVortex),
    obstacles,
    visualization: _normalizeVisualization(input.visualization, fallback?.visualization),
    bridgeCloudWeather: input.bridgeCloudWeather ?? fallback?.bridgeCloudWeather ?? false,
  });
}

/** Explicit read-only diagnostic snapshot of SceneWindHub returned on demand (zero per-frame IPC). */
export interface SceneWindRuntimeSnapshot {
  readonly enabled: boolean;
  readonly qualityTier: WindQualityTier;
  readonly activeMode: WindPublicationMode;
  readonly solverReady: boolean;
  readonly solverSleeping: boolean;
  readonly lastFrameDispatches: number;
  readonly clipmapSliceIndex: number;
  readonly topologyGeneration: number;
  readonly obstacleCount: number;
  readonly bindGroupCreates: number;
  readonly innerOriginEnuM: Vec3Tuple;
  readonly configuration: NormalizedWindFieldConfiguration;
}

/** Validate a SceneWindRuntimeSnapshot across the Scene Worker <-> Main message boundary. */
export function readSceneWindRuntimeSnapshot(value: unknown): SceneWindRuntimeSnapshot {
  if (typeof value !== 'object' || value === null) {
    throw new TypeError('SceneWindRuntimeSnapshot must be an object.');
  }
  const r = value as Record<string, unknown>;
  if (typeof r.enabled !== 'boolean') {
    throw new TypeError('SceneWindRuntimeSnapshot.enabled must be boolean.');
  }
  if (typeof r.solverReady !== 'boolean' || typeof r.solverSleeping !== 'boolean') {
    throw new TypeError('SceneWindRuntimeSnapshot solver readiness flags must be boolean.');
  }
  const activeMode = r.activeMode;
  if (
    activeMode !== 'off' &&
    activeMode !== 'analytical' &&
    activeMode !== 'urban-2d' &&
    activeMode !== 'disaster-clipmap-3d'
  ) {
    throw new TypeError(`Unsupported SceneWindRuntimeSnapshot.activeMode "${String(activeMode)}".`);
  }
  const qualityTier = r.qualityTier;
  if (
    qualityTier !== 'off' &&
    qualityTier !== 'analytical-b' &&
    qualityTier !== 'urban-2d' &&
    qualityTier !== 'disaster-clipmap-3d' &&
    qualityTier !== 'cfd-a0-64' &&
    qualityTier !== 'cfd-a1-96'
  ) {
    throw new TypeError(`Unsupported SceneWindRuntimeSnapshot.qualityTier "${String(qualityTier)}".`);
  }
  for (const field of [
    'lastFrameDispatches',
    'clipmapSliceIndex',
    'topologyGeneration',
    'obstacleCount',
    'bindGroupCreates',
  ] as const) {
    const num = r[field];
    if (typeof num !== 'number' || !Number.isSafeInteger(num) || num < 0) {
      throw new TypeError(`SceneWindRuntimeSnapshot.${field} must be a non-negative integer.`);
    }
  }
  const innerOriginEnuM = _readVec3(r.innerOriginEnuM, [0, 0, 0], 'wind.innerOriginEnuM');
  const configuration = normalizeWindFieldConfiguration(r.configuration as WindFieldConfiguration);
  return Object.freeze({
    enabled: r.enabled,
    qualityTier,
    activeMode,
    solverReady: r.solverReady,
    solverSleeping: r.solverSleeping,
    lastFrameDispatches: r.lastFrameDispatches as number,
    clipmapSliceIndex: r.clipmapSliceIndex as number,
    topologyGeneration: r.topologyGeneration as number,
    obstacleCount: r.obstacleCount as number,
    bindGroupCreates: r.bindGroupCreates as number,
    innerOriginEnuM,
    configuration,
  });
}
