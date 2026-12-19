import { resolveAtmosphereParameters } from '../../../../../shared/environment/AtmosphereParameters.js';
import {
  CLOUD_SHELL_SLOT_COUNT,
  CLOUD_SHELL_UNIFORM_FLOATS,
  UNIFIED_CLOUD_SECONDARY_LIGHT_THRESHOLD,
  highCloudSpecies,
  midCloudSpecies,
  unifiedCloudBayerOffset,
  unifiedCloudQualitySpecs,
  type CloudShellAtlasId,
  type UnifiedCloudSettings,
} from '../../../../../shared/volume/UnifiedClouds.js';
import { packCloudShellUniform, type CloudShellAtlasMeta } from '../packCloudShellUniforms.js';
import type { CloudSizeTargets } from '../targets/CloudRenderTargetPool.js';

export interface UnifiedCloudFrameCamera {
  /** Authoritative Float64 mapped observer position (metres on bottomRadius sphere). */
  readonly mappedPosition: readonly [number, number, number];
  /** Authoritative Float64 observer height above mapped bottomRadius (metres). */
  readonly heightMetres: number;
  /** Unit radial up vector at observer (Float64-derived). */
  readonly unitUp: readonly [number, number, number];
  /** Local ENU east and north unit vectors at observer. */
  readonly east: readonly [number, number, number];
  readonly north: readonly [number, number, number];
  /** Ellipsoid -> sphere mapping scale factors (bottomRadius / radii.xyz). */
  readonly mapScale: readonly [number, number, number];
  /** Column-major 4x4 camera projection (Reverse-Z perspective) and its inverse. */
  readonly projection: ArrayLike<number>;
  readonly inverseProjection: ArrayLike<number>;
  /** Column-major 4x4 view rotation (ECEF -> eye, translation zero) and its inverse. */
  readonly viewRotation: ArrayLike<number>;
  readonly inverseViewRotation: ArrayLike<number>;
  /** Angular footprint in radians per pixel. */
  readonly radiansPerPixel: number;
  /** Set true on teleport/preset jump to discard temporal history & Teacher accumulation immediately. */
  readonly cameraCut: boolean;
}

export interface UnifiedCloudFrameLight {
  readonly sunDirectionMapped: readonly [number, number, number];
  readonly sunColor: readonly [number, number, number];
  readonly sunLux: number;
  readonly moonDirectionMapped: readonly [number, number, number];
  readonly moonColor: readonly [number, number, number];
  readonly moonLux: number;
  readonly timeCut: boolean;
}

export type UnifiedCloudAuditViewMode = 'final' | 'cloudOnly' | 'historyRejection' | 'stepCost';

export interface UnifiedCloudAuditOptions {
  readonly viewMode?: UnifiedCloudAuditViewMode;
  readonly groundCloudShadowEnabled?: boolean;
}

export interface CompositeSpecialization {
  readonly enableHigh: boolean;
  readonly enableNearSlab: boolean;
}

export interface PreparedFrameEncode {
  targets: CloudSizeTargets;
  atmoDirty: boolean;
  lightGridDirty: boolean;
  lowActive: boolean;
  localPannusPossible: boolean;
  runSkyShell: boolean;
  nearSlabActive: boolean;
  teacherPipeline: GPURenderPipeline | undefined;
  isTeacher: boolean;
  midAtlasId: CloudShellAtlasId | undefined;
  highAtlasId: CloudShellAtlasId | undefined;
  writeHist: 0 | 1;
  writeTeacher: 0 | 1;
  activeCompositePipeline: GPURenderPipeline | undefined;
}

export interface CloudFramePackContext {
  readonly targets: CloudSizeTargets;
  readonly width: number;
  readonly height: number;
  readonly camera: UnifiedCloudFrameCamera;
  readonly light: UnifiedCloudFrameLight;
  readonly settings: UnifiedCloudSettings;
  readonly timestampMs: number;
  readonly overrideExposureScale: number | undefined;
  readonly hasVdbAtlas: boolean;
  readonly nubisAssetFlags?: number;
  readonly hasGlobalCloudMap: boolean;
  readonly hasGlobalWeatherLayer1: boolean;
  readonly hasActiveCyclone: boolean;
  readonly globalRegionBounds: readonly [number, number, number, number];
  readonly globalRegionMeta: readonly [number, number, number, number];
  readonly regionMaxAltMetres: number;
  readonly sceneIntegration: boolean;
  readonly hasHighPack: (id: CloudShellAtlasId) => boolean;
  readonly getHighPackMeta: (id: CloudShellAtlasId) => CloudShellAtlasMeta | undefined;
  readonly ensureTeacherPipeline: () => GPURenderPipeline | undefined;
  readonly resolveCompositePipeline: (
    wantAnyShell: boolean,
    cameraHeightMetres: number,
    midAltMetres: number | undefined,
    highAltMetres: number | undefined,
    isTeacher: boolean
  ) => {
    readonly activeCompositePipeline: GPURenderPipeline | undefined;
    readonly pipelineReadyForShells: boolean;
  };
  readonly hasLocalPannusNear: (rawLonRad: number, obsLatRad: number) => boolean;
  readonly packSynopticUniforms: (
    dst: Float32Array,
    offset: number,
    timestampMs: number,
    lonOffsetRad: number,
    globalEnabled: boolean
  ) => void;
}

interface PendingFrameState {
  active: boolean;
  mappedPosX: number;
  mappedPosY: number;
  mappedPosZ: number;
  readonly viewRot: Float64Array;
  readonly proj: Float64Array;
  lowActive: boolean;
  isTeacher: boolean;
  writeHist: 0 | 1;
  writeTeacher: 0 | 1;
  secondaryMoonSkipped: boolean;
  prevLastTimestampMs: number | undefined;
  prevDriftX: number;
  prevDriftY: number;
  prevDriftZ: number;
  prevUpdraftX: number;
  prevUpdraftY: number;
  prevUpdraftZ: number;
  prevMidDriftX: number;
  prevMidDriftY: number;
  prevMidDriftZ: number;
  prevHighDriftX: number;
  prevHighDriftY: number;
  prevHighDriftZ: number;
  prevHistValid: boolean;
  prevTeacherSamples: number;
  prevParamMorphHold: number;
  prevMotionHoldFrames: number;
  prevLastRadScale: number;
  prevHardResetKey: string;
  prevSoftParamKey: string;
  prevHasLightSig: boolean;
  readonly prevLightQ: Float64Array;
  prevHasTeacherDrift: boolean;
  readonly prevTeacherDriftQ: Float64Array;
  prevHasAtmoSig: boolean;
  readonly nextAtmoQ: Float64Array;
  prevHasLightGridSig: boolean;
  readonly nextLightGridQ: Float64Array;
  prevLgHasAnchor: boolean;
  prevLgAnchorSurfX: number;
  prevLgAnchorSurfY: number;
  prevLgAnchorSurfZ: number;
  prevLgAxisX0: number;
  prevLgAxisX1: number;
  prevLgAxisX2: number;
  prevLgAxisY0: number;
  prevLgAxisY1: number;
  prevLgAxisY2: number;
  prevRegionFadeProgress: number;
}

export const HIGH_SLAB_FADE_METRES = 450.0;
export const UNIFORM_SHELLS_OFFSET = 264;
export const UNIFORM_REGION_OFFSET =
  UNIFORM_SHELLS_OFFSET + CLOUD_SHELL_SLOT_COUNT * CLOUD_SHELL_UNIFORM_FLOATS;
export const UNIFORM_SYNOPTIC_OFFSET = UNIFORM_REGION_OFFSET + 8;
export const UNIFORM_LIGHTGRID_OFFSET = UNIFORM_SYNOPTIC_OFFSET + 16;
export const UNIFORM_SHAPE_OFFSET = UNIFORM_LIGHTGRID_OFFSET + 16;
export const UNIFORM_FLOATS = UNIFORM_SHAPE_OFFSET + 16;
export const UNIFORM_BYTES = UNIFORM_FLOATS * 4;
export const AP_WIDTH = 64;
export const AP_HEIGHT = 64;
export const AP_DEPTH = 64;
export const AP_MAX_DIST_KM = 96.0;
export const SKY_VIEW_WIDTH = 128;
export const SKY_VIEW_HEIGHT = 64;
export const PHASE_LUT_ENTRIES = 513;
export const PHASE_LUT_BYTES = PHASE_LUT_ENTRIES * 16;

const SHAPE_PERIOD_M = 1950.0;
const CURL_PERIOD_M = 1350.0;
const DETAIL_PERIOD_M = 280.0;
const WARP_PERIOD_M = 138000.0;
const VDB_CELL_M = 7600.0;
const VDB_WRAP_CELLS = 1024;
const MAX_RAY_DIST_M = 240000.0;
const LIGHT_SIG_FLOATS = 8;
const TEACHER_DRIFT_FLOATS = 7;
const ATMO_SIG_FLOATS = 30;
const LIGHTGRID_SIG_FLOATS = 26;

export function posFract64(value: number): number {
  const f = value - Math.floor(value);
  return f >= 1.0 ? 0.0 : f < 0.0 ? f + 1.0 : f;
}

export function setVec4(d: Float32Array, offset: number, x: number, y: number, z: number, w: number): void {
  d[offset] = x;
  d[offset + 1] = y;
  d[offset + 2] = z;
  d[offset + 3] = w;
}

function arraysEqual(a: ArrayLike<number>, b: ArrayLike<number>, eps = 1e-7): boolean {
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i]! - b[i]!) > eps) {
      return false;
    }
  }
  return true;
}

function exactFloatArraysEqual(a: Float64Array, b: Float64Array): boolean {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function quantScale(value: number, scale: number): number {
  return Math.round(value * scale);
}

export function resolveStartupCompositeSpec(
  initialSettings?: Partial<UnifiedCloudSettings>,
  initialCameraHeightMetres?: number
): CompositeSpecialization {
  if (!initialSettings) {
    return { enableHigh: true, enableNearSlab: true };
  }
  const midEnabled = initialSettings.midCloudEnabled ?? true;
  const highEnabled = initialSettings.highCloudEnabled ?? true;
  const enableHigh = (initialSettings.enabled ?? true) && (midEnabled || highEnabled);
  if (!enableHigh) {
    return { enableHigh: false, enableNearSlab: false };
  }
  const midAlt = initialSettings.midCloudAltitudeMetres ?? initialSettings.highWaveAltitudeMetres ?? 5400;
  const cirrusAlt = initialSettings.highCirrusAltitudeMetres ?? 9400;
  const enableNearSlab =
    initialCameraHeightMetres === undefined ||
    (midEnabled && Math.abs(initialCameraHeightMetres - midAlt) < HIGH_SLAB_FADE_METRES) ||
    (highEnabled && Math.abs(initialCameraHeightMetres - cirrusAlt) < HIGH_SLAB_FADE_METRES);
  return { enableHigh: true, enableNearSlab };
}

export function buildCompositeConstants(spec: CompositeSpecialization): Record<string, number> {
  return {
    UC_ENABLE_HIGH: spec.enableHigh ? 1 : 0,
    UC_ENABLE_HIGH_NEAR_SLAB: spec.enableNearSlab ? 1 : 0,
  };
}

export function buildCloudPhaseLutData(): Float32Array<ArrayBuffer> {
  const inv4Pi = 1.0 / (4.0 * Math.PI);
  const hg = (g: number, cosT: number): number => {
    const gg = g * g;
    const denom = Math.max(1e-6, 1.0 + gg - 2.0 * g * cosT);
    return (inv4Pi * (1.0 - gg)) / (denom * Math.sqrt(denom));
  };
  const draine = (cosT: number, g: number, alpha: number): number => {
    const gg = g * g;
    const denom = Math.max(1e-6, 1.0 + gg - 2.0 * g * cosT);
    return (
      ((1.0 - gg) * (1.0 + alpha * cosT * cosT)) /
      (4.0 * (1.0 + (alpha * (2.0 * gg + 1.0)) / 3.0) * Math.PI * denom * Math.sqrt(denom))
    );
  };
  const cloudPhase = (cosT: number, atten: number): number => {
    const fwd = hg(0.92 * atten, cosT);
    const dr = draine(cosT, 0.55567 * atten, 21.9955);
    const base = fwd + (dr - fwd) * 0.52;
    const back = hg(-0.34 * atten, cosT);
    return base + (back - base) * 0.18;
  };
  const data = new Float32Array(PHASE_LUT_ENTRIES * 4);
  const a1 = 0.48;
  const a2 = a1 * 0.48;
  const a3 = a2 * 0.48;
  const a4 = a3 * 0.48;
  for (let i = 0; i < PHASE_LUT_ENTRIES; i++) {
    const cosT = -1.0 + (2.0 * i) / (PHASE_LUT_ENTRIES - 1);
    const base = i * 4;
    data[base] = cloudPhase(cosT, a1);
    data[base + 1] = cloudPhase(cosT, a2);
    data[base + 2] = cloudPhase(cosT, a3);
    data[base + 3] = cloudPhase(cosT, a4);
  }
  return data;
}

/**
 * Owns temporal frame-state evolution (advection drift, Float64-wrapped phases, history validity,
 * atmosphere LUT dirty detection, auto-EV100, and atomic commit/rollback) plus CPU uniform packing.
 */
export class CloudFrameStatePacker {
  readonly uniformData = new Float32Array(UNIFORM_FLOATS);
  private _auditViewModeCode = 0;
  private _auditDisableGroundShadow = 0;
  readonly resolvedAtmo = resolveAtmosphereParameters('standardEarth');
  readonly bottomRadiusMetres: number;
  readonly atmosphereHeightMetres: number;

  private _histIndex: 0 | 1 = 0;
  private _histValid = false;
  private _hasPrevPose = false;
  private _teacherIndex: 0 | 1 = 0;
  private _teacherSamples = 0;
  private _phase = 0;
  private _frameIndex = 0;
  private _driftMetresX = 0;
  private _driftMetresY = 0;
  private _driftMetresZ = 0;
  private readonly _lowDriftScratch: [number, number, number] = [0, 0, 0];
  private _updraftMetresX = 0;
  private _updraftMetresY = 0;
  private _updraftMetresZ = 0;
  private _prevDriftMetresX = 0;
  private _prevDriftMetresY = 0;
  private _prevDriftMetresZ = 0;
  private _midDriftX = 0;
  private _midDriftY = 0;
  private _midDriftZ = 0;
  private _highDriftX = 0;
  private _highDriftY = 0;
  private _highDriftZ = 0;
  private _lastTimestampMs: number | undefined;
  private _regionFadeProgress = 1;

  private _prevMappedPos: [number, number, number] = [0, 0, 0];
  private readonly _prevViewRot = new Float64Array(16);
  private readonly _prevProj = new Float64Array(16);
  private _prevHasAtmoSig = false;
  private readonly _prevAtmoQ = new Float64Array(ATMO_SIG_FLOATS);
  private readonly _currAtmoQ = new Float64Array(ATMO_SIG_FLOATS);
  private _prevHasLightGridSig = false;
  private readonly _prevLightGridQ = new Float64Array(LIGHTGRID_SIG_FLOATS);
  private readonly _currLightGridQ = new Float64Array(LIGHTGRID_SIG_FLOATS);
  private _lgHasAnchor = false;
  private _lgAnchorSurfX = 0;
  private _lgAnchorSurfY = 0;
  private _lgAnchorSurfZ = 0;
  private _lgAxisX0 = 1;
  private _lgAxisX1 = 0;
  private _lgAxisX2 = 0;
  private _lgAxisY0 = 0;
  private _lgAxisY1 = 1;
  private _lgAxisY2 = 0;
  private _prevHardResetKey = '';
  private _prevSoftParamKey = '';
  private _cachedSettingsRef: UnifiedCloudSettings | undefined;
  private _cachedHardResetKey = '';
  private _cachedSoftParamKey = '';
  private _prevHasLightSig = false;
  private readonly _prevLightQ = new Float64Array(LIGHT_SIG_FLOATS);
  private readonly _currLightQ = new Float64Array(LIGHT_SIG_FLOATS);
  private _prevHasTeacherDrift = false;
  private readonly _prevTeacherDriftQ = new Float64Array(TEACHER_DRIFT_FLOATS);
  private readonly _currTeacherDriftQ = new Float64Array(TEACHER_DRIFT_FLOATS);
  private _paramMorphHold = 0;
  private _motionHoldFrames = 0;
  private _lastRadScale = -1;
  private _preparedFrameScratch: PreparedFrameEncode | undefined;

  private readonly _pendingCommit: PendingFrameState = {
    active: false,
    mappedPosX: 0,
    mappedPosY: 0,
    mappedPosZ: 0,
    viewRot: new Float64Array(16),
    proj: new Float64Array(16),
    lowActive: false,
    isTeacher: false,
    writeHist: 0,
    writeTeacher: 0,
    secondaryMoonSkipped: false,
    prevLastTimestampMs: undefined,
    prevDriftX: 0,
    prevDriftY: 0,
    prevDriftZ: 0,
    prevUpdraftX: 0,
    prevUpdraftY: 0,
    prevUpdraftZ: 0,
    prevMidDriftX: 0,
    prevMidDriftY: 0,
    prevMidDriftZ: 0,
    prevHighDriftX: 0,
    prevHighDriftY: 0,
    prevHighDriftZ: 0,
    prevHistValid: false,
    prevTeacherSamples: 0,
    prevParamMorphHold: 0,
    prevMotionHoldFrames: 0,
    prevLastRadScale: -1,
    prevHardResetKey: '',
    prevSoftParamKey: '',
    prevHasLightSig: false,
    prevLightQ: new Float64Array(LIGHT_SIG_FLOATS),
    prevHasTeacherDrift: false,
    prevTeacherDriftQ: new Float64Array(TEACHER_DRIFT_FLOATS),
    prevHasAtmoSig: false,
    nextAtmoQ: new Float64Array(ATMO_SIG_FLOATS),
    prevHasLightGridSig: false,
    nextLightGridQ: new Float64Array(LIGHTGRID_SIG_FLOATS),
    prevLgHasAnchor: false,
    prevLgAnchorSurfX: 0,
    prevLgAnchorSurfY: 0,
    prevLgAnchorSurfZ: 0,
    prevLgAxisX0: 1,
    prevLgAxisX1: 0,
    prevLgAxisX2: 0,
    prevLgAxisY0: 0,
    prevLgAxisY1: 1,
    prevLgAxisY2: 0,
    prevRegionFadeProgress: 1,
  };

  constructor() {
    this.bottomRadiusMetres = this.resolvedAtmo.parameters.bottomRadius;
    this.atmosphereHeightMetres = this.resolvedAtmo.parameters.atmosphereHeight;
  }

  get histIndex(): 0 | 1 {
    return this._histIndex;
  }

  get teacherIndex(): 0 | 1 {
    return this._teacherIndex;
  }

  get teacherSamples(): number {
    return this._teacherSamples;
  }

  get frameIndex(): number {
    return this._frameIndex;
  }

  get lowDriftMetres(): readonly [number, number, number] {
    this._lowDriftScratch[0] = this._driftMetresX;
    this._lowDriftScratch[1] = this._driftMetresY;
    this._lowDriftScratch[2] = this._driftMetresZ;
    return this._lowDriftScratch;
  }

  get hasPendingCommit(): boolean {
    return this._pendingCommit.active;
  }

  get pendingSecondaryMoonSkipped(): boolean {
    return this._pendingCommit.secondaryMoonSkipped;
  }

  /** Latest exposure multiplier packed into `uc.ozoneExtinction.w`. */
  get latestExposureScale(): number {
    return this.uniformData[119] ?? 1.0;
  }

  /** Configure zero-cost diagnostic view mode and ground cloud shadow toggle packed into `shells[0].reserved.zw`. */
  setAuditOptions(options?: UnifiedCloudAuditOptions): void {
    const mode = options?.viewMode ?? 'final';
    const nextCode = mode === 'cloudOnly' ? 1 : mode === 'historyRejection' ? 2 : mode === 'stepCost' ? 3 : 0;
    const prevCode = this._auditViewModeCode;
    this._auditViewModeCode = nextCode;
    this._auditDisableGroundShadow = options?.groundCloudShadowEnabled === false ? 1 : 0;
    if (prevCode !== nextCode && (prevCode === 3 || nextCode === 3)) {
      this._histValid = false;
    }
  }

  invalidateHistory(): void {
    this._histValid = false;
    this._teacherSamples = 0;
    this._prevHasLightGridSig = false;
  }

  invalidateLightGrid(): void {
    this._prevHasLightGridSig = false;
  }

  invalidateTemporalHistoryOnly(): void {
    this._histValid = false;
    this._prevHasLightGridSig = false;
  }

  resetRegionFadeProgress(): void {
    this._regionFadeProgress = 0;
  }

  dispose(): void {
    this._pendingCommit.active = false;
    this._cachedSettingsRef = undefined;
    this._preparedFrameScratch = undefined;
  }

  prepareFrame(ctx: CloudFramePackContext): PreparedFrameEncode {
    const {
      targets,
      width,
      height,
      camera,
      light,
      settings,
      timestampMs,
      overrideExposureScale,
      hasVdbAtlas,
      hasGlobalCloudMap,
      hasGlobalWeatherLayer1,
      hasActiveCyclone,
      globalRegionBounds,
      globalRegionMeta,
      regionMaxAltMetres,
    } = ctx;
    const p = this._pendingCommit;
    p.prevLastTimestampMs = this._lastTimestampMs;
    p.prevDriftX = this._driftMetresX;
    p.prevDriftY = this._driftMetresY;
    p.prevDriftZ = this._driftMetresZ;
    p.prevUpdraftX = this._updraftMetresX;
    p.prevUpdraftY = this._updraftMetresY;
    p.prevUpdraftZ = this._updraftMetresZ;
    p.prevMidDriftX = this._midDriftX;
    p.prevMidDriftY = this._midDriftY;
    p.prevMidDriftZ = this._midDriftZ;
    p.prevHighDriftX = this._highDriftX;
    p.prevHighDriftY = this._highDriftY;
    p.prevHighDriftZ = this._highDriftZ;
    p.prevHistValid = this._histValid;
    p.prevTeacherSamples = this._teacherSamples;
    p.prevParamMorphHold = this._paramMorphHold;
    p.prevMotionHoldFrames = this._motionHoldFrames;
    p.prevLastRadScale = this._lastRadScale;
    p.prevHardResetKey = this._prevHardResetKey;
    p.prevSoftParamKey = this._prevSoftParamKey;
    p.prevHasLightSig = this._prevHasLightSig;
    p.prevLightQ.set(this._prevLightQ);
    p.prevHasTeacherDrift = this._prevHasTeacherDrift;
    p.prevTeacherDriftQ.set(this._prevTeacherDriftQ);
    p.prevHasAtmoSig = this._prevHasAtmoSig;
    p.prevHasLightGridSig = this._prevHasLightGridSig;
    p.prevLgHasAnchor = this._lgHasAnchor;
    p.prevLgAnchorSurfX = this._lgAnchorSurfX;
    p.prevLgAnchorSurfY = this._lgAnchorSurfY;
    p.prevLgAnchorSurfZ = this._lgAnchorSurfZ;
    p.prevLgAxisX0 = this._lgAxisX0;
    p.prevLgAxisX1 = this._lgAxisX1;
    p.prevLgAxisX2 = this._lgAxisX2;
    p.prevLgAxisY0 = this._lgAxisY0;
    p.prevLgAxisY1 = this._lgAxisY1;
    p.prevLgAxisY2 = this._lgAxisY2;
    p.prevRegionFadeProgress = this._regionFadeProgress;

    const spec = unifiedCloudQualitySpecs[settings.quality];

    // Shared synoptic flow heading + vertical Ekman/thermal-wind directional shear along the local tangent plane
    // (Northern Hemisphere veers clockwise for positive shear; Southern Hemisphere flips sign automatically).
    const hemiSign = camera.unitUp[2] < -0.02 ? -1.0 : 1.0;
    const degToRad = Math.PI / 180.0;
    const lowHeadingRad = settings.windHeadingDeg * degToRad;
    const midHeadingRad = lowHeadingRad + hemiSign * settings.windShearDeg * 0.55 * degToRad;
    const highHeadingRad = lowHeadingRad + hemiSign * settings.windShearDeg * degToRad;
    if (this._lastTimestampMs !== undefined) {
      const dt = Math.max(0, Math.min(0.25, (timestampMs - this._lastTimestampMs) * 0.001));
      if (settings.windSpeedMetresPerSecond > 0) {
        const dist = settings.windSpeedMetresPerSecond * dt;
        const eW = Math.sin(lowHeadingRad);
        const nW = Math.cos(lowHeadingRad);
        this._driftMetresX += (camera.east[0] * eW + camera.north[0] * nW) * dist;
        this._driftMetresY += (camera.east[1] * eW + camera.north[1] * nW) * dist;
        this._driftMetresZ += (camera.east[2] * eW + camera.north[2] * nW) * dist;

        // Plan C: gentle realistic convective vertical boiling decoupled from horizontal advection (zero GPU cost).
        // Real cumulus crowns evolve over minutes rather than seconds; subtle speed prevents boiling/morphing artifacts
        // during camera sweeps while preserving slow organic life on stationary inspection.
        const baseUpdraftMps =
          settings.lowCloudRegime === 'cumulusCongestus'
            ? 0.42
            : settings.lowCloudRegime === 'cumulusMediocris'
              ? 0.32
              : settings.lowCloudRegime === 'cumulusRadiatus'
                ? 0.26
                : settings.lowCloudRegime === 'cumulusHumilis'
                  ? 0.2
                  : settings.lowCloudRegime === 'stratocumulus'
                    ? 0.12
                    : 0.0;
        if (baseUpdraftMps > 0) {
          // Keep vertical convective boiling gentle and decoupled from high horizontal wind tests
          // (e.g. 10x advection audits) so temporal reprojection tracks wind-advected clouds cleanly.
          const updraftSpeed = baseUpdraftMps * 0.42;
          const upDist = Math.min(0.008, updraftSpeed * dt);
          this._updraftMetresX += camera.unitUp[0] * upDist;
          this._updraftMetresY += camera.unitUp[1] * upDist;
          this._updraftMetresZ += camera.unitUp[2] * upDist;
        }
      }
      if (settings.highWindSpeedMetresPerSecond > 0) {
        const mDist = settings.highWindSpeedMetresPerSecond * 0.62 * dt;
        const meW = Math.sin(midHeadingRad);
        const mnW = Math.cos(midHeadingRad);
        this._midDriftX += (camera.east[0] * meW + camera.north[0] * mnW) * mDist;
        this._midDriftY += (camera.east[1] * meW + camera.north[1] * mnW) * mDist;
        this._midDriftZ += (camera.east[2] * meW + camera.north[2] * mnW) * mDist;

        const hDist = settings.highWindSpeedMetresPerSecond * dt;
        const heW = Math.sin(highHeadingRad);
        const hnW = Math.cos(highHeadingRad);
        this._highDriftX += (camera.east[0] * heW + camera.north[0] * hnW) * hDist;
        this._highDriftY += (camera.east[1] * heW + camera.north[1] * hnW) * hDist;
        this._highDriftZ += (camera.east[2] * heW + camera.north[2] * hnW) * hDist;
      }
    }
    this._lastTimestampMs = timestampMs;

    // Automatic daytime secondary-light culling: skip negligible moonlight when sunlit.
    const sunDotUp =
      camera.unitUp[0] * light.sunDirectionMapped[0] +
      camera.unitUp[1] * light.sunDirectionMapped[1] +
      camera.unitUp[2] * light.sunDirectionMapped[2];
    const sunElevDeg = (Math.asin(Math.max(-1, Math.min(1, sunDotUp))) * 180) / Math.PI;
    // Geometric Earth-limb dip angle expands the visible illuminated hemisphere at stratospheric/orbital altitude.
    const camHeightClamped = Math.max(0.0, camera.heightMetres);
    const horizonDipDeg =
      (Math.acos(Math.min(1.0, this.bottomRadiusMetres / (this.bottomRadiusMetres + camHeightClamped))) *
        180.0) /
      Math.PI;
    const orbExpT = Math.max(0.0, Math.min(1.0, (camHeightClamped - 8000.0) / 82000.0));
    const orbExpWeight = orbExpT * orbExpT * (3.0 - 2.0 * orbExpT);
    const invV = camera.inverseViewRotation;
    const fwdX = -(invV[8] ?? 0) * camera.mapScale[0];
    const fwdY = -(invV[9] ?? 0) * camera.mapScale[1];
    const fwdZ = -(invV[10] ?? 0) * camera.mapScale[2];
    const fwdLen = Math.hypot(fwdX, fwdY, fwdZ);
    const fwdDotSun =
      fwdLen > 1e-8
        ? (fwdX * light.sunDirectionMapped[0] +
            fwdY * light.sunDirectionMapped[1] +
            fwdZ * light.sunDirectionMapped[2]) /
          fwdLen
        : 0.0;
    const viewTowardSun = Math.max(0.0, Math.min(1.0, fwdDotSun * 0.5 + 0.5));
    const orbitalSunElevDeg = Math.min(90.0, sunElevDeg + horizonDipDeg * (0.48 + 0.44 * viewTowardSun));
    const exposureSunElevDeg = sunElevDeg + (orbitalSunElevDeg - sunElevDeg) * orbExpWeight;
    const horizonSunElevDeg = sunElevDeg + horizonDipDeg * orbExpWeight;

    const sunActive = light.sunLux > 0 && horizonSunElevDeg > -14.0;
    const effectiveSunLux = sunActive ? light.sunLux : 0;
    const secondaryMoonSkipped =
      light.moonLux > 0 &&
      effectiveSunLux > 0 &&
      exposureSunElevDeg > 1.0 &&
      light.moonLux < effectiveSunLux * UNIFIED_CLOUD_SECONDARY_LIGHT_THRESHOLD;
    const baseMoonLux = secondaryMoonSkipped ? 0 : light.moonLux;
    // Scale scene lunar irradiance smoothly when moonPhaseDeg overrides ephemeris phase so skyView/clouds
    // darken physically toward new moon while keeping a 1e-4 floor to preserve Earthshine disk rendering.
    let moonPhaseScale = 1.0;
    if (baseMoonLux > 0 && settings.moonPhaseDeg >= 0) {
      const phRad = (settings.moonPhaseDeg * Math.PI) / 180.0;
      const sinP = Math.sin(phRad);
      const cosP = Math.cos(phRad);
      const sunOnMoonZ = -cosP / Math.hypot(sinP, 0.18 * sinP, -cosP);
      const litFrac = Math.max(0.0, Math.min(1.0, 0.5 + 0.5 * sunOnMoonZ));
      const phaseEdge = Math.max(0.0, Math.min(1.0, (litFrac - 0.004) / 0.036));
      const phaseSmooth = phaseEdge * phaseEdge * (3.0 - 2.0 * phaseEdge);
      moonPhaseScale = Math.pow(litFrac, 1.25) * phaseSmooth;
    }
    const effectiveMoonLux = baseMoonLux > 0 ? baseMoonLux * Math.max(1e-4, moonPhaseScale) : 0;

    // Anchor FP16 scaling and night auto-EV to baseMoonLux so dimming phase override darkens the night naturally
    // instead of auto-exposure pumping a new moon back up to full-moon brightness.
    const twilightSunFactor = Math.max(0, Math.min(1, (exposureSunElevDeg + 9.0) / 14.0));
    const dominantLux = Math.max(effectiveSunLux * twilightSunFactor, baseMoonLux, 0.02);
    const radScale = Math.max(0.04, dominantLux * 0.65);

    // Calibrated monotonic auto-EV100 across full day -> golden hour -> sunrise disk -> dusk -> moonlit night.
    let ev100 = settings.exposureEV100;
    if (settings.exposureMode === 'auto') {
      const moonDotUp =
        camera.unitUp[0] * light.moonDirectionMapped[0] +
        camera.unitUp[1] * light.moonDirectionMapped[1] +
        camera.unitUp[2] * light.moonDirectionMapped[2];
      const moonElevDeg = (Math.asin(Math.max(-1, Math.min(1, moonDotUp))) * 180) / Math.PI;
      const lowMoonBoost =
        baseMoonLux > 0
          ? 1.35 *
            Math.max(0, Math.min(1, (18.0 - moonElevDeg) / 14.0)) *
            Math.max(0, Math.min(1, (moonElevDeg + 2.0) / 4.0))
          : 0.0;
      const nightEv = Math.log2(Math.max(0.015, baseMoonLux) / 0.2134) - 2.05 - lowMoonBoost;
      const anchors: readonly (readonly [number, number])[] = [
        [-12.0, nightEv],
        [-6.0, Math.max(nightEv + 1.5, 2.2)],
        [-2.0, 7.6],
        [1.2, 11.65],
        [6.0, 12.6],
        [18.0, 13.35],
        [45.0, 13.75],
        [90.0, 13.95],
      ];
      if (exposureSunElevDeg <= anchors[0]![0]) {
        ev100 = anchors[0]![1];
      } else if (exposureSunElevDeg >= anchors[anchors.length - 1]![0]) {
        ev100 = anchors[anchors.length - 1]![1];
      } else {
        for (let i = 0; i < anchors.length - 1; i++) {
          const [e0, v0] = anchors[i]!;
          const [e1, v1] = anchors[i + 1]!;
          if (exposureSunElevDeg >= e0 && exposureSunElevDeg <= e1) {
            const u = (exposureSunElevDeg - e0) / (e1 - e0);
            const s = u * u * (3.0 - 2.0 * u);
            ev100 = v0 + (v1 - v0) * s;
            break;
          }
        }
      }
    }
    const exposureScale =
      overrideExposureScale !== undefined ? overrideExposureScale : 1.0 / (1.2 * Math.pow(2.0, ev100));

    // Split structural history invalidation from continuous cloud parameter sliders & wind drift.
    let hardResetKey: string;
    let softParamKey: string;
    if (settings === this._cachedSettingsRef) {
      hardResetKey = this._cachedHardResetKey;
      softParamKey = this._cachedSoftParamKey;
    } else {
      hardResetKey = `${settings.enabled}|${settings.lowCloudEnabled}|${settings.lowCloudRegime}|${settings.quality}|${settings.lightingMode}`;
      softParamKey = [
        settings.cloudShapeStyle,
        settings.coverage.toFixed(4),
        settings.densityScale.toFixed(4),
        settings.baseAltitudeMetres.toFixed(1),
        settings.topAltitudeMetres.toFixed(1),
        settings.weatherPeriodMetres.toFixed(1),
        settings.shapeErosion.toFixed(4),
        settings.detailErosion.toFixed(4),
        settings.curlStrengthMetres.toFixed(1),
        settings.curlWispiness.toFixed(3),
        settings.detailCrispness.toFixed(3),
        settings.powderStrength.toFixed(4),
        settings.multiScatterGain.toFixed(4),
        settings.skyAmbientGain.toFixed(4),
        settings.groundBounceGain.toFixed(4),
        settings.vdbBlendWeight.toFixed(4),
        settings.macroProbabilityOverride.toFixed(4),
        settings.groundAlbedo.join(','),
        settings.midCloudEnabled ? '1' : '0',
        settings.midCloudType,
        settings.midCloudAltitudeMetres.toFixed(1),
        settings.midCloudCoverage.toFixed(3),
        settings.midCloudDensity.toFixed(3),
        settings.midCloudPeriodMetres.toFixed(1),
        settings.highCloudEnabled ? '1' : '0',
        settings.highCloudType,
        settings.highCirrusAltitudeMetres.toFixed(1),
        settings.highCirrusCoverage.toFixed(3),
        settings.highCirrusDensity.toFixed(3),
        settings.highCirrusPeriodMetres.toFixed(1),
        settings.highShapeErosion.toFixed(3),
        settings.highDetailErosion.toFixed(3),
        settings.highCurlStrengthMetres.toFixed(1),
        settings.highPowderStrength.toFixed(3),
        settings.globalCloudEnabled ? '1' : '0',
        settings.globalCloudBlend.toFixed(3),
        settings.globalClimateDrive ? '1' : '0',
        settings.globalCloudLongitudeOffsetDeg.toFixed(2),
        settings.windHeadingDeg.toFixed(1),
        settings.windShearDeg.toFixed(1),
        settings.convectiveSuppression ? '1' : '0',
      ].join('|');
      this._cachedSettingsRef = settings;
      this._cachedHardResetKey = hardResetKey;
      this._cachedSoftParamKey = softParamKey;
    }

    const currLightQ = this._currLightQ;
    currLightQ[0] = quantScale(light.sunDirectionMapped[0], 1e5);
    currLightQ[1] = quantScale(light.sunDirectionMapped[1], 1e5);
    currLightQ[2] = quantScale(light.sunDirectionMapped[2], 1e5);
    currLightQ[3] = quantScale(effectiveSunLux, 1e2);
    currLightQ[4] = quantScale(light.moonDirectionMapped[0], 1e5);
    currLightQ[5] = quantScale(light.moonDirectionMapped[1], 1e5);
    currLightQ[6] = quantScale(light.moonDirectionMapped[2], 1e5);
    currLightQ[7] = quantScale(effectiveMoonLux, 1e6);

    const currTeacherDriftQ = this._currTeacherDriftQ;
    currTeacherDriftQ[0] = settings.teacherMaxBounces;
    currTeacherDriftQ[1] = quantScale(this._driftMetresX, 1e2);
    currTeacherDriftQ[2] = quantScale(this._driftMetresY, 1e2);
    currTeacherDriftQ[3] = quantScale(this._driftMetresZ, 1e2);
    currTeacherDriftQ[4] = quantScale(this._updraftMetresX, 1e2);
    currTeacherDriftQ[5] = quantScale(this._updraftMetresY, 1e2);
    currTeacherDriftQ[6] = quantScale(this._updraftMetresZ, 1e2);

    const cameraMoved =
      !this._hasPrevPose ||
      camera.cameraCut ||
      Math.abs(camera.mappedPosition[0] - this._prevMappedPos[0]) > 1e-4 ||
      Math.abs(camera.mappedPosition[1] - this._prevMappedPos[1]) > 1e-4 ||
      Math.abs(camera.mappedPosition[2] - this._prevMappedPos[2]) > 1e-4 ||
      !arraysEqual(camera.viewRotation, this._prevViewRot, 1e-6) ||
      !arraysEqual(camera.projection, this._prevProj, 1e-6);

    const radScaleChanged =
      this._lastRadScale < 0 ||
      Math.abs(radScale - this._lastRadScale) / Math.max(1e-4, this._lastRadScale) > 0.02;

    const moveDist = this._hasPrevPose
      ? Math.hypot(
          camera.mappedPosition[0] - this._prevMappedPos[0],
          camera.mappedPosition[1] - this._prevMappedPos[1],
          camera.mappedPosition[2] - this._prevMappedPos[2]
        )
      : 0;
    const jumpLimit = Math.max(15000, Math.abs(camera.heightMetres) * 0.55);
    const forwardDot = this._hasPrevPose
      ? camera.viewRotation[2]! * this._prevViewRot[2]! +
        camera.viewRotation[6]! * this._prevViewRot[6]! +
        camera.viewRotation[10]! * this._prevViewRot[10]!
      : 1;
    const poseTeleport = this._hasPrevPose && (moveDist > jumpLimit || forwardDot < 0.7);
    const hardReset =
      camera.cameraCut ||
      poseTeleport ||
      light.timeCut ||
      hardResetKey !== this._prevHardResetKey ||
      radScaleChanged;
    const softParamChanged = this._prevSoftParamKey.length > 0 && softParamKey !== this._prevSoftParamKey;
    const lightChanged = this._prevHasLightSig && !exactFloatArraysEqual(currLightQ, this._prevLightQ);
    const teacherDriftChanged =
      !this._prevHasTeacherDrift || !exactFloatArraysEqual(currTeacherDriftQ, this._prevTeacherDriftQ);

    if (hardReset) {
      this._histValid = false;
      this._teacherSamples = 0;
      this._paramMorphHold = 0;
      this._motionHoldFrames = 0;
      this._lastRadScale = radScale;
    } else {
      if (softParamChanged || teacherDriftChanged || cameraMoved || lightChanged) {
        this._teacherSamples = 0;
      }
      if (cameraMoved) {
        this._motionHoldFrames = Math.max(
          this._motionHoldFrames,
          Math.min(8, spec.bayerStride * spec.bayerStride)
        );
      }
      if (softParamChanged || lightChanged) {
        this._paramMorphHold = Math.max(
          this._paramMorphHold,
          Math.min(8, spec.bayerStride * spec.bayerStride)
        );
      }
    }
    this._prevHardResetKey = hardResetKey;
    this._prevSoftParamKey = softParamKey;
    this._prevHasLightSig = true;
    this._prevLightQ.set(currLightQ);
    this._prevHasTeacherDrift = true;
    this._prevTeacherDriftQ.set(currTeacherDriftQ);

    // Atmosphere view LUTs recompute only when camera pose, light, or radScale changed (zero string allocation).
    const currAtmoQ = this._currAtmoQ;
    currAtmoQ[0] = quantScale(camera.mappedPosition[0], 10);
    currAtmoQ[1] = quantScale(camera.mappedPosition[1], 10);
    currAtmoQ[2] = quantScale(camera.mappedPosition[2], 10);
    for (let i = 0; i < 16; i++) {
      currAtmoQ[3 + i] = quantScale(camera.viewRotation[i]!, 1e5);
    }
    currAtmoQ[19] = quantScale(camera.projection[0]!, 1e5);
    currAtmoQ[20] = quantScale(camera.projection[5]!, 1e5);
    for (let i = 0; i < LIGHT_SIG_FLOATS; i++) {
      currAtmoQ[21 + i] = currLightQ[i]!;
    }
    currAtmoQ[29] = quantScale(radScale, 1e4);
    const atmoDirty = !this._prevHasAtmoSig || !exactFloatArraysEqual(currAtmoQ, this._prevAtmoQ);

    // High/low camera + wind advection displacement in mapped metres (temporal reprojection).
    const windDx = this._histValid ? this._driftMetresX - this._prevDriftMetresX : 0;
    const windDy = this._histValid ? this._driftMetresY - this._prevDriftMetresY : 0;
    const windDz = this._histValid ? this._driftMetresZ - this._prevDriftMetresZ : 0;
    const windMoved = Math.abs(windDx) + Math.abs(windDy) + Math.abs(windDz) > 1e-4;
    const dx = (this._histValid ? camera.mappedPosition[0] - this._prevMappedPos[0] : 0) + windDx;
    const dy = (this._histValid ? camera.mappedPosition[1] - this._prevMappedPos[1] : 0) + windDy;
    const dz = (this._histValid ? camera.mappedPosition[2] - this._prevMappedPos[2] : 0) + windDz;
    const dxH = Math.fround(dx);
    const dxL = dx - dxH;
    const dyH = Math.fround(dy);
    const dyL = dy - dyH;
    const dzH = Math.fround(dz);
    const dzL = dz - dzH;

    // Float64-modulo wrapped texture phases at observer so GPU sampling sees small [0, 1) numbers.
    const obs = camera.mappedPosition;
    const r0 = this.bottomRadiusMetres + camera.heightMetres;
    const surfScale = this.bottomRadiusMetres / r0;
    const baseSurfX = obs[0] * surfScale;
    const baseSurfY = obs[1] * surfScale;
    const sx = baseSurfX + this._driftMetresX;
    const sy = baseSurfY + this._driftMetresY;
    const sz = obs[2] * surfScale + this._driftMetresZ;
    const wx = obs[0] + this._driftMetresX;
    const wy = obs[1] + this._driftMetresY;
    const wz = obs[2] + this._driftMetresZ;

    const km = this.resolvedAtmo.km;
    const bayer = unifiedCloudBayerOffset(this._phase, spec.bayerStride);
    const tmIdx = settings.toneMapper === 'cesiumAces' ? 1 : settings.toneMapper === 'ueFilmic' ? 2 : 0;
    const d = this.uniformData;
    d.set(camera.inverseProjection, 0);
    d.set(camera.inverseViewRotation, 16);
    d.set(this._histValid ? this._prevViewRot : camera.viewRotation, 32);
    d.set(this._histValid ? this._prevProj : camera.projection, 48);

    setVec4(d, 64, width, height, targets.lowWidth, targets.lowHeight);
    setVec4(d, 68, camera.unitUp[0], camera.unitUp[1], camera.unitUp[2], camera.heightMetres);
    setVec4(
      d,
      72,
      this.bottomRadiusMetres,
      this.bottomRadiusMetres + this.atmosphereHeightMetres,
      this.resolvedAtmo.parameters.rayleighScaleHeight,
      this.resolvedAtmo.parameters.mieScaleHeight
    );
    setVec4(d, 76, camera.mapScale[0], camera.mapScale[1], camera.mapScale[2], camera.radiansPerPixel);
    const paramMorph = this._paramMorphHold > 0;
    const cameraOrParamMotion = cameraMoved || paramMorph || this._motionHoldFrames > 0;
    const dynamicMotionLevel = cameraOrParamMotion ? 2 : windMoved ? 1 : 0;
    setVec4(d, 80, dxH, dyH, dzH, paramMorph ? 1 : 0);
    setVec4(d, 84, dxL, dyL, dzL, dynamicMotionLevel);
    setVec4(
      d,
      88,
      light.sunDirectionMapped[0],
      light.sunDirectionMapped[1],
      light.sunDirectionMapped[2],
      effectiveSunLux
    );
    setVec4(d, 92, light.sunColor[0], light.sunColor[1], light.sunColor[2], horizonSunElevDeg > 0 ? 1 : 0);
    setVec4(
      d,
      96,
      light.moonDirectionMapped[0],
      light.moonDirectionMapped[1],
      light.moonDirectionMapped[2],
      effectiveMoonLux
    );
    setVec4(
      d,
      100,
      light.moonColor[0],
      light.moonColor[1],
      light.moonColor[2],
      (effectiveSunLux > 0 ? 1 : 0) | (effectiveMoonLux > 0 ? 2 : 0)
    );
    setVec4(
      d,
      104,
      km.rayleighScattering[0],
      km.rayleighScattering[1],
      km.rayleighScattering[2],
      km.mieAnisotropy
    );
    setVec4(d, 108, km.mieScattering[0], km.mieScattering[1], km.mieScattering[2], AP_MAX_DIST_KM);
    setVec4(d, 112, km.mieExtinction[0], km.mieExtinction[1], km.mieExtinction[2], radScale);
    setVec4(
      d,
      116,
      km.absorptionExtinction[0],
      km.absorptionExtinction[1],
      km.absorptionExtinction[2],
      exposureScale
    );
    setVec4(d, 120, km.ozoneLowerHeight, km.ozonePeakHeight, km.ozoneUpperHeight, tmIdx);
    setVec4(
      d,
      124,
      settings.groundAlbedo[0],
      settings.groundAlbedo[1],
      settings.groundAlbedo[2],
      settings.enabled ? 1 : 0
    );
    const camHorizM = Math.sqrt(
      Math.max(0.0, 2.0 * this.bottomRadiusMetres * Math.max(0.0, camera.heightMetres))
    );
    const effCovHint =
      settings.macroProbabilityOverride >= 0 ? settings.macroProbabilityOverride : settings.coverage;
    const overcastT = Math.max(0.0, Math.min(1.0, (effCovHint - 0.76) / 0.18));
    const lowMaxRayDistM = MAX_RAY_DIST_M + 100000.0 * overcastT;
    const dynamicMaxRayDistM =
      camera.heightMetres <= 10000.0
        ? lowMaxRayDistM
        : Math.min(1400000.0, Math.max(lowMaxRayDistM, camera.heightMetres * 2.5 + camHorizM * 0.65));
    const wp = settings.weatherPeriodMetres;
    setVec4(
      d,
      128,
      settings.baseAltitudeMetres,
      settings.topAltitudeMetres,
      wp,
      dynamicMaxRayDistM
    );
    setVec4(d, 132, settings.coverage, settings.densityScale, settings.shapeErosion, settings.detailErosion);
    setVec4(
      d,
      136,
      settings.curlStrengthMetres,
      settings.powderStrength,
      settings.multiScatterGain,
      settings.skyAmbientGain
    );
    const lowRegimeId =
      settings.lowCloudRegime === 'cumulusHumilis'
        ? 0
        : settings.lowCloudRegime === 'cumulusMediocris'
          ? 1
          : settings.lowCloudRegime === 'cumulusCongestus'
            ? 2
            : settings.lowCloudRegime === 'stratocumulus'
              ? 3
              : settings.lowCloudRegime === 'cumulusRadiatus'
                ? 4
                : 5;
    const regimeAllowsVdb = settings.globalClimateDrive || lowRegimeId <= 2;
    const effectiveVdbBlendWeight =
      settings.lightingMode !== 'teacher' &&
      (settings.quality === 'low' || camera.heightMetres > 16000 || !regimeAllowsVdb)
        ? 0.0
        : settings.vdbBlendWeight;
    setVec4(
      d,
      140,
      settings.groundBounceGain,
      effectiveVdbBlendWeight,
      settings.macroProbabilityOverride,
      settings.teacherMaxBounces
    );
    const sweepShift = spec.bayerStride === 4 ? 4 : spec.bayerStride === 2 ? 2 : 0;
    const sampleSweep = (this._phase >> sweepShift) & 63;
    setVec4(d, 144, bayer[0], bayer[1], spec.bayerStride, sampleSweep);
    setVec4(
      d,
      148,
      this._histValid && spec.usesTemporalHistory ? 1 : 0,
      this._frameIndex,
      this._teacherSamples,
      spec.skyProbeEnabled ? 1 : 0
    );
    // Preserve exact 9091d04 quality-tier march budgets without aggressive Froxel downscaling.
    setVec4(d, 152, spec.maxMarchSteps, spec.minStepMetres, spec.maxStepMetres, spec.stepGrowth);
    setVec4(
      d,
      156,
      spec.coarseMultiplier,
      spec.shadowTaps,
      spec.fineShadowTaps,
      spec.detailMaxFootprintMetres
    );
    const lowMacroCoherence =
      lowRegimeId === 0
        ? 0.28
        : lowRegimeId === 1
          ? 0.36
          : lowRegimeId === 2
            ? 0.48
            : lowRegimeId === 3
              ? 0.9
              : lowRegimeId === 4
                ? 0.92
                : 0.96;
    const lowSolidCore =
      lowRegimeId === 0
        ? 0.0
        : lowRegimeId === 1
          ? 0.1
          : lowRegimeId === 2
            ? 0.12
            : lowRegimeId === 3
              ? 0.52
              : lowRegimeId === 4
                ? 0.44
                : 0.56;
    const lowShapeScale =
      lowRegimeId === 0
        ? 0.84
        : lowRegimeId === 1
          ? 0.98
          : lowRegimeId === 2
            ? 1.08
            : lowRegimeId === 3
              ? 1.28
              : lowRegimeId === 4
                ? 1.22
                : 1.5;
    const lowMacroPeriodM =
      lowRegimeId === 3
        ? wp * 1.18
        : lowRegimeId === 4
          ? wp * 1.24
          : lowRegimeId === 5
            ? wp * 1.3
            : wp * 1.36;
    const shapePeriodM = SHAPE_PERIOD_M * lowShapeScale;
    setVec4(d, 160, posFract64(sx / wp), posFract64(sy / wp), posFract64(sz / wp), 1.0 / wp);
    setVec4(
      d,
      164,
      posFract64(sx / WARP_PERIOD_M),
      posFract64(sy / WARP_PERIOD_M),
      posFract64(sz / WARP_PERIOD_M),
      1.0 / WARP_PERIOD_M
    );
    const bx = wx - this._updraftMetresX;
    const by = wy - this._updraftMetresY;
    const bz = wz - this._updraftMetresZ;
    const detX = wx - this._updraftMetresX * 1.35;
    const detY = wy - this._updraftMetresY * 1.35;
    const detZ = wz - this._updraftMetresZ * 1.35;
    setVec4(
      d,
      168,
      posFract64(bx / shapePeriodM),
      posFract64(by / shapePeriodM),
      posFract64(bz / shapePeriodM),
      1.0 / shapePeriodM
    );
    setVec4(
      d,
      172,
      posFract64(bx / CURL_PERIOD_M),
      posFract64(by / CURL_PERIOD_M),
      posFract64(bz / CURL_PERIOD_M),
      1.0 / CURL_PERIOD_M
    );
    setVec4(
      d,
      176,
      posFract64(detX / DETAIL_PERIOD_M),
      posFract64(detY / DETAIL_PERIOD_M),
      posFract64(detZ / DETAIL_PERIOD_M),
      1.0 / DETAIL_PERIOD_M
    );
    const obsR = Math.hypot(obs[0], obs[1], obs[2]);
    const obsSinLat = Math.max(-0.999999, Math.min(0.999999, obs[2] / Math.max(1.0, obsR)));
    const obsLat = Math.asin(obsSinLat);
    const obsCosLat = Math.max(0.12, Math.cos(obsLat));
    const obsSecLat = 1.0 / obsCosLat;
    const clampedTanLat = Math.max(-3.0, Math.min(3.0, Math.tan(obsLat)));
    const obsTanLatOverR = clampedTanLat / Math.max(1.0, this.bottomRadiusMetres);
    const teacherPipeline = settings.lightingMode === 'teacher' ? ctx.ensureTeacherPipeline() : undefined;
    const isTeacher = teacherPipeline !== undefined;
    setVec4(d, 180, camera.east[0], camera.east[1], camera.east[2], isTeacher ? 1 : 0);
    setVec4(d, 184, camera.north[0], camera.north[1], camera.north[2], obsTanLatOverR);

    const invWp = 1.0 / wp;
    const invWp2 = 0.43 * invWp;
    const invWpC = 2.15 * invWp;
    setVec4(
      d,
      188,
      posFract64((sy * 0.9238795325112867 - sz * 0.3826834323650898) * invWp),
      posFract64((sy * 0.3826834323650898 + sz * 0.9238795325112867) * invWp),
      posFract64((sy * 0.8 + sz * 0.6) * invWp2 + 0.13),
      posFract64((sy * -0.6 + sz * 0.8) * invWp2 + 0.42)
    );
    setVec4(
      d,
      192,
      posFract64((sz * 0.7071067811865476 + sx * 0.7071067811865476) * invWp + 0.31),
      posFract64((sz * -0.7071067811865476 + sx * 0.7071067811865476) * invWp + 0.57),
      posFract64((sz * -0.6 - sx * 0.8) * invWp2 + 0.51),
      posFract64((sz * 0.8 - sx * 0.6) * invWp2 + 0.22)
    );
    setVec4(
      d,
      196,
      posFract64((sx * 0.3826834323650898 - sy * 0.9238795325112867) * invWp + 0.67),
      posFract64((sx * 0.9238795325112867 + sy * 0.3826834323650898) * invWp + 0.19),
      posFract64((sx * 0.6 - sy * 0.8) * invWp2 + 0.29),
      posFract64((sx * 0.8 + sy * 0.6) * invWp2 + 0.77)
    );

    const s2Scale = 2.15 / shapePeriodM;
    setVec4(
      d,
      200,
      posFract64((bx * 0.8 - bz * 0.6) * s2Scale + 0.19),
      posFract64((bx * 0.36 + by * 0.8 + bz * 0.48) * s2Scale + 0.47),
      posFract64((bx * 0.48 - by * 0.6 + bz * 0.64) * s2Scale + 0.63),
      s2Scale
    );
    const crisp = settings.detailCrispness;
    const crispLo = Math.min(1.0, crisp * 2.0);
    const crispHi = Math.max(0.0, crisp * 2.0 - 1.0);
    setVec4(
      d,
      204,
      crispLo + 1.1 * crispHi,
      0.58 + 0.42 * crispLo + 0.32 * crispHi,
      crispLo + 0.85 * crispHi,
      crispLo + 0.75 * crispHi
    );

    const invVdbCell = 1.0 / VDB_CELL_M;
    const vcx = sx * invVdbCell;
    const vcy = sy * invVdbCell;
    const vcz = sz * invVdbCell;
    const vix = Math.floor(vcx);
    const viy = Math.floor(vcy);
    const viz = Math.floor(vcz);
    setVec4(d, 208, vcx - vix, vcy - viy, vcz - viz, invVdbCell);
    setVec4(
      d,
      212,
      ((vix % VDB_WRAP_CELLS) + VDB_WRAP_CELLS) % VDB_WRAP_CELLS,
      ((viy % VDB_WRAP_CELLS) + VDB_WRAP_CELLS) % VDB_WRAP_CELLS,
      ((viz % VDB_WRAP_CELLS) + VDB_WRAP_CELLS) % VDB_WRAP_CELLS,
      hasVdbAtlas ? 1.0 : 0.0
    );

    const lowFlagOn = settings.enabled && settings.lowCloudEnabled;
    const globalCloudActiveNow = settings.globalCloudEnabled && (hasGlobalCloudMap || hasActiveCyclone);
    const lowOrbitalCulled =
      globalCloudActiveNow && settings.globalCloudBlend > 0.01 && camera.heightMetres > 65000 && !isTeacher;
    const lowActive = lowFlagOn && !lowOrbitalCulled;
    if (lowOrbitalCulled) {
      this._histValid = false;
    }
    const midSpec = midCloudSpecies[settings.midCloudType];
    const highSpec = highCloudSpecies[settings.highCloudType];
    const midAtlasId: CloudShellAtlasId | undefined = ctx.hasHighPack(midSpec.atlasId)
      ? midSpec.atlasId
      : undefined;
    const highAtlasId: CloudShellAtlasId | undefined = ctx.hasHighPack(highSpec.atlasId)
      ? highSpec.atlasId
      : undefined;
    const midEnabled = settings.enabled && settings.midCloudEnabled;
    const highEnabled = settings.enabled && settings.highCloudEnabled;
    const wantAnyShell = midEnabled || highEnabled;
    const { activeCompositePipeline, pipelineReadyForShells } = ctx.resolveCompositePipeline(
      wantAnyShell,
      camera.heightMetres,
      midEnabled ? settings.midCloudAltitudeMetres : undefined,
      highEnabled ? settings.highCirrusAltitudeMetres : undefined,
      isTeacher
    );
    const midMeta =
      midEnabled && pipelineReadyForShells && midAtlasId ? ctx.getHighPackMeta(midAtlasId) : undefined;
    const highMeta =
      highEnabled && pipelineReadyForShells && highAtlasId ? ctx.getHighPackMeta(highAtlasId) : undefined;
    const anyShellReady = midMeta !== undefined || highMeta !== undefined;
    const runSkyShell =
      !isTeacher &&
      anyShellReady &&
      camera.heightMetres < 76000 &&
      !(globalCloudActiveNow && settings.globalCloudBlend > 0.01 && camera.heightMetres >= 66500);
    const nearSlabActive =
      (midMeta !== undefined &&
        Math.abs(camera.heightMetres - settings.midCloudAltitudeMetres) < HIGH_SLAB_FADE_METRES) ||
      (highMeta !== undefined &&
        Math.abs(camera.heightMetres - settings.highCirrusAltitudeMetres) < HIGH_SLAB_FADE_METRES);
    setVec4(
      d,
      216,
      lowFlagOn ? 1.0 : 0.0,
      wantAnyShell ? 1.0 : 0.0,
      CLOUD_SHELL_SLOT_COUNT,
      anyShellReady ? 1.0 : 0.0
    );

    const obsLon = Math.atan2(obs[1], obs[0]);
    const mercE = this.bottomRadiusMetres * obsLon;
    const mercS = -this.bottomRadiusMetres * Math.asinh(Math.tan(obsLat));

    const lowDriftE =
      this._driftMetresX * camera.east[0] +
      this._driftMetresY * camera.east[1] +
      this._driftMetresZ * camera.east[2];
    const lowDriftS = -(
      this._driftMetresX * camera.north[0] +
      this._driftMetresY * camera.north[1] +
      this._driftMetresZ * camera.north[2]
    );
    const lowTierStepM =
      lowRegimeId === 0
        ? 440
        : lowRegimeId === 1
          ? 640
          : lowRegimeId === 2
            ? 840
            : lowRegimeId === 3
              ? -340
              : lowRegimeId === 4
                ? -310
                : -380;
    const lowYawRad = -(settings.windHeadingDeg - 67.4) * degToRad;
    const cosLowYaw = Math.cos(lowYawRad);
    const sinLowYaw = Math.sin(lowYawRad);
    const shearDeltaDeg = hemiSign * (settings.windShearDeg - 36.0);
    const midYawRad = lowYawRad - shearDeltaDeg * 0.55 * degToRad;
    const highYawRad = lowYawRad - shearDeltaDeg * degToRad;
    const rawLowMercE = mercE + lowDriftE * obsSecLat;
    const rawLowMercS = mercS + lowDriftS * obsSecLat;
    const rotLowMercU = rawLowMercE * cosLowYaw - rawLowMercS * sinLowYaw;
    const rotLowMercV = rawLowMercE * sinLowYaw + rawLowMercS * cosLowYaw;
    setVec4(d, 220, lowRegimeId, lowMacroCoherence, lowSolidCore, lowTierStepM);
    setVec4(
      d,
      224,
      posFract64(rotLowMercU / lowMacroPeriodM),
      posFract64(rotLowMercV / lowMacroPeriodM),
      obsSecLat,
      1.0 / lowMacroPeriodM
    );
    if (lowRegimeId === 3) {
      setVec4(d, 228, 1, 0, 0, 1);
      setVec4(d, 232, 1, 1, 0.28, 0.22);
      setVec4(d, 236, -0.52, 0.28, 0.2, 0.11);
    } else if (lowRegimeId === 4) {
      setVec4(d, 228, -1, 2, 0, 1);
      setVec4(d, 232, 2, 1, 0.2, 0.31);
      setVec4(d, 236, 0.64, -0.22, 0.14, 0.0);
    } else if (lowRegimeId === 5) {
      setVec4(d, 228, 0, 1, 1, 0);
      setVec4(d, 232, 2, -1, 0.82, 0.19);
      setVec4(d, 236, 0.68, 0.24, 0.08, 0.09);
    } else {
      // Exact 0.50-mean grand aperiodic 1x1 warped synoptic massif wave (breaks 2x2 biscuit grid without starving coverage!).
      setVec4(d, 228, 1, 0, 0, 1);
      setVec4(d, 232, 1, -1, 0.18, 0.61);
      setVec4(d, 236, 0.44, 0.34, 0.22, 0.36);
    }
    setVec4(
      d,
      240,
      settings.sunAngularScale,
      settings.sunCoronaScale,
      settings.sunCoronaIntensity,
      settings.sunBloomIntensity
    );
    setVec4(d, 244, settings.sunHazeBias, settings.sunWarmth, cosLowYaw, sinLowYaw);
    setVec4(
      d,
      248,
      settings.moonAngularScale,
      settings.moonPhaseDeg,
      settings.moonDetailContrast,
      settings.moonCoronaScale
    );
    const globalReady = settings.globalCloudEnabled && (hasGlobalCloudMap || hasActiveCyclone);
    let regionVisibility = 0.0;
    if (globalReady && hasGlobalCloudMap && globalRegionMeta[0] > 0.5) {
      const prevTs = p.prevLastTimestampMs;
      const fadeDt =
        prevTs !== undefined ? Math.max(0.0, Math.min(0.1, (timestampMs - prevTs) * 0.001)) : 0.0;
      this._regionFadeProgress = Math.min(1.0, this._regionFadeProgress + fadeDt / 0.75);
      const rf = this._regionFadeProgress;
      const readySmooth = rf * rf * (3.0 - 2.0 * rf);
      const maxAlt = regionMaxAltMetres;
      const altLo = maxAlt * 0.52;
      const altT = Math.max(
        0.0,
        Math.min(1.0, (camera.heightMetres - altLo) / Math.max(1.0, maxAlt - altLo))
      );
      const altSmooth = 1.0 - altT * altT * (3.0 - 2.0 * altT);
      regionVisibility = readySmooth * altSmooth;
    }
    setVec4(
      d,
      252,
      settings.moonCoronaIntensity,
      regionVisibility,
      settings.moonTintWarmth,
      globalReady && hasGlobalWeatherLayer1 ? 1.0 : 0.0
    );
    const lonOffsetRad = (settings.globalCloudLongitudeOffsetDeg * Math.PI) / 180.0;
    setVec4(
      d,
      256,
      globalReady ? 1.0 : 0.0,
      settings.globalCloudBlend,
      settings.globalClimateDrive ? 1.0 : 0.0,
      lonOffsetRad
    );
    const daySuppT = Math.max(0.0, Math.min(1.0, (sunElevDeg - 4.0) / 14.0));
    const daySuppSmooth = daySuppT * daySuppT * (3.0 - 2.0 * daySuppT);
    const regimeSupp = lowRegimeId === 0 ? 0.72 : lowRegimeId === 1 ? 0.52 : lowRegimeId === 2 ? 0.26 : 0.0;
    const convSuppStrength =
      settings.convectiveSuppression && anyShellReady && settings.macroProbabilityOverride < 0
        ? regimeSupp * daySuppSmooth
        : 0.0;
    const rotLowPolarU = sx * cosLowYaw - sy * sinLowYaw;
    const rotLowPolarV = sx * sinLowYaw + sy * cosLowYaw;
    setVec4(
      d,
      260,
      posFract64(rotLowPolarU / lowMacroPeriodM),
      posFract64(rotLowPolarV / lowMacroPeriodM),
      convSuppStrength,
      settings.curlWispiness
    );

    const mDriftE =
      this._midDriftX * camera.east[0] + this._midDriftY * camera.east[1] + this._midDriftZ * camera.east[2];
    const mDriftS = -(
      this._midDriftX * camera.north[0] +
      this._midDriftY * camera.north[1] +
      this._midDriftZ * camera.north[2]
    );
    const hDriftE =
      this._highDriftX * camera.east[0] +
      this._highDriftY * camera.east[1] +
      this._highDriftZ * camera.east[2];
    const hDriftS = -(
      this._highDriftX * camera.north[0] +
      this._highDriftY * camera.north[1] +
      this._highDriftZ * camera.north[2]
    );
    packCloudShellUniform(d, UNIFORM_SHELLS_OFFSET, {
      enabled: midEnabled,
      spec: midSpec,
      meta: midMeta,
      texSlot: 0,
      altitudeMetres: settings.midCloudAltitudeMetres,
      coverage: settings.midCloudCoverage,
      density: settings.midCloudDensity,
      periodMetres: settings.midCloudPeriodMetres,
      shapeErosion: settings.highShapeErosion,
      detailErosion: settings.highDetailErosion,
      curlStrengthMetres: settings.highCurlStrengthMetres,
      powderStrength: settings.highPowderStrength,
      multiScatterGain: settings.highMultiScatterGain,
      skyAmbientGain: settings.highSkyAmbientGain,
      groundBounceGain: settings.highGroundBounceGain,
      mercE,
      mercS,
      obsSecLat,
      baseSurfX,
      baseSurfY,
      driftE: mDriftE,
      driftS: mDriftS,
      driftX: this._midDriftX,
      driftY: this._midDriftY,
      cosYaw: Math.cos(midYawRad),
      sinYaw: Math.sin(midYawRad),
      companionPeriodMetres: settings.highCirrusPeriodMetres,
    });
    packCloudShellUniform(d, UNIFORM_SHELLS_OFFSET + CLOUD_SHELL_UNIFORM_FLOATS, {
      enabled: highEnabled,
      spec: highSpec,
      meta: highMeta,
      texSlot: 1,
      altitudeMetres: settings.highCirrusAltitudeMetres,
      coverage: settings.highCirrusCoverage,
      density: settings.highCirrusDensity,
      periodMetres: settings.highCirrusPeriodMetres,
      shapeErosion: settings.highShapeErosion,
      detailErosion: settings.highDetailErosion,
      curlStrengthMetres: settings.highCurlStrengthMetres,
      powderStrength: settings.highPowderStrength,
      multiScatterGain: settings.highMultiScatterGain,
      skyAmbientGain: settings.highSkyAmbientGain,
      groundBounceGain: settings.highGroundBounceGain,
      mercE,
      mercS,
      obsSecLat,
      baseSurfX,
      baseSurfY,
      driftE: hDriftE,
      driftS: hDriftS,
      driftX: this._highDriftX,
      driftY: this._highDriftY,
      cosYaw: Math.cos(highYawRad),
      sinYaw: Math.sin(highYawRad),
      companionPeriodMetres: settings.midCloudPeriodMetres,
    });

    d[UNIFORM_SHELLS_OFFSET + 78] = this._auditViewModeCode;
    d[UNIFORM_SHELLS_OFFSET + 79] = this._auditDisableGroundShadow;

    d.set(globalRegionBounds, UNIFORM_REGION_OFFSET);
    if (globalReady && hasGlobalCloudMap) {
      d.set(globalRegionMeta, UNIFORM_REGION_OFFSET + 4);
    } else {
      setVec4(d, UNIFORM_REGION_OFFSET + 4, 0, 0, 0, 0);
    }
    ctx.packSynopticUniforms(d, UNIFORM_SYNOPTIC_OFFSET, timestampMs, lonOffsetRad, globalReady);

    // World-grid-snapped 3D Cloud Light-Field Froxel (zero camera-motion swimming):
    // Locks horizontal tangent axes (anchor East/North) and snaps grid origin to integer cell multiples.
    const baseSurfZ = obs[2] * surfScale;
    const lgCellM = targets.lightGridCellMetres;
    const lgSpanX = targets.lightGridNx * lgCellM;
    const lgSpanY = targets.lightGridNy * lgCellM;
    const lgAltFade = Math.max(0.0, Math.min(1.0, 1.0 - (camera.heightMetres - 18000.0) / 6000.0));
    const lgPrimaryIsSun = effectiveSunLux > 0;
    const lgHasLight = effectiveSunLux > 0 || effectiveMoonLux > 0;
    const lgActiveWeight = lowActive && !isTeacher && lgHasLight ? lgAltFade : 0.0;

    let lgDu = 0.0;
    let lgDv = 0.0;
    if (this._lgHasAnchor) {
      const rx = baseSurfX - this._lgAnchorSurfX;
      const ry = baseSurfY - this._lgAnchorSurfY;
      const rz = baseSurfZ - this._lgAnchorSurfZ;
      lgDu = rx * this._lgAxisX0 + ry * this._lgAxisX1 + rz * this._lgAxisX2;
      lgDv = rx * this._lgAxisY0 + ry * this._lgAxisY1 + rz * this._lgAxisY2;
    }
    const maxAnchorDrift = lgSpanX * 0.14;
    if (!this._lgHasAnchor || Math.hypot(lgDu, lgDv) > maxAnchorDrift) {
      this._lgHasAnchor = true;
      this._lgAnchorSurfX = baseSurfX;
      this._lgAnchorSurfY = baseSurfY;
      this._lgAnchorSurfZ = baseSurfZ;
      this._lgAxisX0 = camera.east[0];
      this._lgAxisX1 = camera.east[1];
      this._lgAxisX2 = camera.east[2];
      this._lgAxisY0 = camera.north[0];
      this._lgAxisY1 = camera.north[1];
      this._lgAxisY2 = camera.north[2];
      lgDu = 0.0;
      lgDv = 0.0;
    }
    const lgIx = Math.round(lgDu / lgCellM);
    const lgIy = Math.round(lgDv / lgCellM);
    const lgCenterOffsetU = lgIx * lgCellM - lgDu;
    const lgCenterOffsetV = lgIy * lgCellM - lgDv;
    const lgBaseAltM = Math.max(40.0, settings.baseAltitudeMetres - 240.0);
    const lgHeroExtraM =
      effectiveVdbBlendWeight > 0.001 && hasVdbAtlas ? 1650.0 * effectiveVdbBlendWeight : 0.0;
    const lgTopAltM = settings.topAltitudeMetres + lgHeroExtraM + 120.0;
    const lgInvHeightSpan = 1.0 / Math.max(300.0, lgTopAltM - lgBaseAltM);
    setVec4(
      d,
      UNIFORM_LIGHTGRID_OFFSET,
      lgCenterOffsetU,
      lgCenterOffsetV,
      lgActiveWeight,
      lgPrimaryIsSun ? 1 : 0
    );
    setVec4(d, UNIFORM_LIGHTGRID_OFFSET + 4, this._lgAxisX0, this._lgAxisX1, this._lgAxisX2, 1.0 / lgSpanX);
    setVec4(d, UNIFORM_LIGHTGRID_OFFSET + 8, this._lgAxisY0, this._lgAxisY1, this._lgAxisY2, 1.0 / lgSpanY);
    setVec4(d, UNIFORM_LIGHTGRID_OFFSET + 12, lgBaseAltM, lgInvHeightSpan, lgCellM, 0.8);

    // Pack native dual-style signed-field shaping & 58-deg non-periodic cluster weather phases:
    const sculptWeight = settings.cloudShapeStyle === 'sculpted' ? 1.0 : 0.0;
    const sheetMix =
      lowRegimeId === 5 ? 0.92 : lowRegimeId === 3 ? 0.48 : lowRegimeId === 4 ? 0.28 : 0.0;
    const cos58 = 0.5299192642332049;
    const sin58 = 0.848048096156426;
    const nubisAssetFlags = ctx.nubisAssetFlags ?? 0;
    setVec4(d, UNIFORM_SHAPE_OFFSET, sculptWeight, sheetMix, invWpC, nubisAssetFlags);
    setVec4(
      d,
      UNIFORM_SHAPE_OFFSET + 4,
      posFract64((sy * cos58 - sz * sin58) * invWpC + 0.67),
      posFract64((sy * sin58 + sz * cos58) * invWpC + 0.29),
      posFract64((sz * cos58 - sx * sin58) * invWpC + 0.41),
      posFract64((sz * sin58 + sx * cos58) * invWpC + 0.83)
    );
    setVec4(
      d,
      UNIFORM_SHAPE_OFFSET + 8,
      posFract64((sx * cos58 - sy * sin58) * invWpC + 0.19),
      posFract64((sx * sin58 + sy * cos58) * invWpC + 0.61),
      0.43,
      2.15
    );
    const eShear = Math.sin(lowHeadingRad);
    const nShear = Math.cos(lowHeadingRad);
    const shDx = camera.east[0] * eShear + camera.north[0] * nShear;
    const shDy = camera.east[1] * eShear + camera.north[1] * nShear;
    const shDz = camera.east[2] * eShear + camera.north[2] * nShear;
    const shLen = Math.hypot(shDx, shDy, shDz) || 1.0;
    const shearMetres = 220.0 + sheetMix * 320.0 + (lowRegimeId === 2 ? 180.0 : 0.0);
    setVec4(d, UNIFORM_SHAPE_OFFSET + 12, shDx / shLen, shDy / shLen, shDz / shLen, shearMetres);

    const currLgQ = this._currLightGridQ;
    const pLightDir = lgPrimaryIsSun ? light.sunDirectionMapped : light.moonDirectionMapped;
    const driftU =
      this._driftMetresX * this._lgAxisX0 +
      this._driftMetresY * this._lgAxisX1 +
      this._driftMetresZ * this._lgAxisX2;
    const driftV =
      this._driftMetresX * this._lgAxisY0 +
      this._driftMetresY * this._lgAxisY1 +
      this._driftMetresZ * this._lgAxisY2;
    currLgQ[0] = lgIx;
    currLgQ[1] = lgIy;
    currLgQ[2] = quantScale(this._lgAnchorSurfX, 0.01);
    currLgQ[3] = quantScale(this._lgAnchorSurfY, 0.01);
    currLgQ[4] = quantScale(this._lgAnchorSurfZ, 0.01);
    currLgQ[5] = lgPrimaryIsSun ? 1 : 0;
    currLgQ[6] = quantScale(pLightDir[0], 2000);
    currLgQ[7] = quantScale(pLightDir[1], 2000);
    currLgQ[8] = quantScale(pLightDir[2], 2000);
    currLgQ[9] = quantScale(settings.coverage, 1000);
    currLgQ[10] = quantScale(settings.densityScale, 1000);
    currLgQ[11] = quantScale(settings.baseAltitudeMetres, 1);
    currLgQ[12] = quantScale(settings.topAltitudeMetres, 1);
    currLgQ[13] = quantScale(settings.weatherPeriodMetres, 0.1);
    currLgQ[14] = quantScale(settings.shapeErosion, 1000);
    currLgQ[15] = lowRegimeId;
    currLgQ[16] = quantScale(effectiveVdbBlendWeight, 1000);
    currLgQ[17] = globalReady ? 1 : 0;
    currLgQ[18] = settings.globalClimateDrive ? 1 : 0;
    currLgQ[19] = quantScale(settings.globalCloudBlend, 1000);
    currLgQ[20] = quantScale(settings.globalCloudLongitudeOffsetDeg, 100);
    currLgQ[21] = targets.lightGridNx;
    currLgQ[22] = targets.lightGridNz;
    currLgQ[23] = Math.round(driftU / (lgCellM * 0.25));
    currLgQ[24] = Math.round(driftV / (lgCellM * 0.25));
    currLgQ[25] = quantScale(settings.macroProbabilityOverride, 1000);
    const lightGridDirty =
      lgActiveWeight > 0.001 &&
      (!this._prevHasLightGridSig || !exactFloatArraysEqual(currLgQ, this._prevLightGridQ));

    const writeHist: 0 | 1 = this._histIndex === 0 ? 1 : 0;
    const writeTeacher: 0 | 1 = this._teacherIndex === 0 ? 1 : 0;
    p.active = true;
    p.nextAtmoQ.set(currAtmoQ);
    p.nextLightGridQ.set(currLgQ);
    p.mappedPosX = camera.mappedPosition[0];
    p.mappedPosY = camera.mappedPosition[1];
    p.mappedPosZ = camera.mappedPosition[2];
    p.viewRot.set(camera.viewRotation);
    p.proj.set(camera.projection);
    p.lowActive = lowActive;
    p.isTeacher = isTeacher;
    p.writeHist = writeHist;
    p.writeTeacher = writeTeacher;
    p.secondaryMoonSkipped = secondaryMoonSkipped;

    const localPannusPossible =
      settings.globalClimateDrive &&
      globalReady &&
      camera.heightMetres <= 11500.0 &&
      ctx.hasLocalPannusNear(obsLon + lonOffsetRad, obsLat);

    const out = this._preparedFrameScratch;
    if (out !== undefined) {
      out.targets = targets;
      out.atmoDirty = atmoDirty;
      out.lightGridDirty = lightGridDirty;
      out.lowActive = lowActive;
      out.localPannusPossible = localPannusPossible;
      out.runSkyShell = runSkyShell;
      out.nearSlabActive = nearSlabActive;
      out.teacherPipeline = teacherPipeline;
      out.isTeacher = isTeacher;
      out.midAtlasId = midAtlasId;
      out.highAtlasId = highAtlasId;
      out.writeHist = writeHist;
      out.writeTeacher = writeTeacher;
      out.activeCompositePipeline = activeCompositePipeline;
      return out;
    }
    const created: PreparedFrameEncode = {
      targets,
      atmoDirty,
      lightGridDirty,
      lowActive,
      localPannusPossible,
      runSkyShell,
      nearSlabActive,
      teacherPipeline,
      isTeacher,
      midAtlasId,
      highAtlasId,
      writeHist,
      writeTeacher,
      activeCompositePipeline,
    };
    this._preparedFrameScratch = created;
    return created;
  }

  commitPendingFrame(): void {
    const p = this._pendingCommit;
    p.active = false;
    this._prevHasAtmoSig = true;
    this._prevAtmoQ.set(p.nextAtmoQ);
    if (this._preparedFrameScratch?.lightGridDirty) {
      this._prevHasLightGridSig = true;
      this._prevLightGridQ.set(p.nextLightGridQ);
    }
    this._prevMappedPos[0] = p.mappedPosX;
    this._prevMappedPos[1] = p.mappedPosY;
    this._prevMappedPos[2] = p.mappedPosZ;
    this._prevDriftMetresX = this._driftMetresX;
    this._prevDriftMetresY = this._driftMetresY;
    this._prevDriftMetresZ = this._driftMetresZ;
    this._prevViewRot.set(p.viewRot);
    this._prevProj.set(p.proj);
    this._hasPrevPose = true;
    if (p.lowActive) {
      if (p.isTeacher) {
        this._teacherIndex = p.writeTeacher;
        this._teacherSamples += 1;
      } else {
        this._histIndex = p.writeHist;
        this._histValid = true;
        this._phase = (this._phase + 1) & 1023;
        if (this._paramMorphHold > 0) {
          this._paramMorphHold -= 1;
        }
        if (this._motionHoldFrames > 0) {
          this._motionHoldFrames -= 1;
        }
      }
    }
    this._frameIndex += 1;
  }

  rollbackPendingFrame(): void {
    const p = this._pendingCommit;
    p.active = false;
    this._lastTimestampMs = p.prevLastTimestampMs;
    this._driftMetresX = p.prevDriftX;
    this._driftMetresY = p.prevDriftY;
    this._driftMetresZ = p.prevDriftZ;
    this._updraftMetresX = p.prevUpdraftX;
    this._updraftMetresY = p.prevUpdraftY;
    this._updraftMetresZ = p.prevUpdraftZ;
    this._midDriftX = p.prevMidDriftX;
    this._midDriftY = p.prevMidDriftY;
    this._midDriftZ = p.prevMidDriftZ;
    this._highDriftX = p.prevHighDriftX;
    this._highDriftY = p.prevHighDriftY;
    this._highDriftZ = p.prevHighDriftZ;
    this._histValid = p.prevHistValid;
    this._teacherSamples = p.prevTeacherSamples;
    this._paramMorphHold = p.prevParamMorphHold;
    this._motionHoldFrames = p.prevMotionHoldFrames;
    this._lastRadScale = p.prevLastRadScale;
    this._prevHardResetKey = p.prevHardResetKey;
    this._prevSoftParamKey = p.prevSoftParamKey;
    this._prevHasLightSig = p.prevHasLightSig;
    this._prevLightQ.set(p.prevLightQ);
    this._prevHasTeacherDrift = p.prevHasTeacherDrift;
    this._prevTeacherDriftQ.set(p.prevTeacherDriftQ);
    this._prevHasAtmoSig = p.prevHasAtmoSig;
    this._prevHasLightGridSig = p.prevHasLightGridSig;
    this._lgHasAnchor = p.prevLgHasAnchor;
    this._lgAnchorSurfX = p.prevLgAnchorSurfX;
    this._lgAnchorSurfY = p.prevLgAnchorSurfY;
    this._lgAnchorSurfZ = p.prevLgAnchorSurfZ;
    this._lgAxisX0 = p.prevLgAxisX0;
    this._lgAxisX1 = p.prevLgAxisX1;
    this._lgAxisX2 = p.prevLgAxisX2;
    this._lgAxisY0 = p.prevLgAxisY0;
    this._lgAxisY1 = p.prevLgAxisY1;
    this._lgAxisY2 = p.prevLgAxisY2;
    this._regionFadeProgress = p.prevRegionFadeProgress;
  }
}
