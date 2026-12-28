/**
 * Double-precision WGS84 -> curved-Earth atmosphere tangent-frame coordinate mapper and
 * zero-allocation uniform packer for MapZeta volumetric clouds.
 *
 * Keeps CPU position differences in Float64 (continuous ENU anchor integration without
 * pole/antimeridian discontinuities), aligns planetary curvature 1:1 with AtmosphereViewRenderer,
 * and advances committed temporal predecessors strictly on accepted FrameTransactions.
 */

import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { ResolvedAtmosphere } from '../../../../shared/environment/AtmosphereTypes.js';
import type { CloudConfiguration } from '../../../../shared/volume/Clouds.js';
import type { CapturedAtmosphereView } from '../../environment/atmosphere/AtmosphereView.js';
import type { NaturalLightSnapshot } from '../../environment/lighting/NaturalLightingState.js';

import type { CloudFieldGenerationMeta } from './CloudFieldCache.js';

export const CLOUD_UNIFORM_FLOATS = 112;
export const CLOUD_UNIFORM_BYTES = CLOUD_UNIFORM_FLOATS * 4;
export const CLOUD_SCENE_UNIFORM_FLOATS = 64;
export const CLOUD_SCENE_UNIFORM_BYTES = CLOUD_SCENE_UNIFORM_FLOATS * 4;
const TELEPORT_CUT_METRES = 50_000;
const SCENE_RADIANCE_DIVISOR = 65536.0;

export interface CloudFrameCaptureInput {
  readonly displayView: FrameView;
  readonly rasterView: FrameView;
  readonly atmosphereView: CapturedAtmosphereView;
  readonly light: NaturalLightSnapshot;
  readonly resolved: ResolvedAtmosphere;
  readonly configuration: CloudConfiguration;
  /** Internal cloud march/history resolution. */
  readonly width: number;
  readonly height: number;
  /** Full display/depth output resolution (defaults to width/height when 1:1). */
  readonly outputWidth?: number;
  readonly outputHeight?: number;
  readonly useDynamicStorageScale?: boolean;
  readonly simTimeSec: number;
  readonly hasHorizon: boolean;
  readonly jitterUv?: readonly [number, number] | undefined;
}

/**
 * Derive a deterministic right-handed ENU tangent basis orthogonal to unit radial `up`.
 * Falls back smoothly near geographic poles where `hypot(up.x, up.y) < 1e-6`.
 */
export function computeLocalEnuBasis(
  up: readonly [number, number, number],
  outEast: Float64Array,
  outNorth: Float64Array
): void {
  const ux = up[0];
  const uy = up[1];
  const uz = up[2];
  const horiz = Math.hypot(ux, uy);
  if (horiz > 1e-6) {
    const inv = 1 / horiz;
    outEast[0] = -uy * inv;
    outEast[1] = ux * inv;
    outEast[2] = 0;
  } else {
    // Near poles: cross([0, 1, 0], up) = [uz, 0, -ux]
    const len = Math.hypot(uz, -ux) || 1;
    outEast[0] = uz / len;
    outEast[1] = 0;
    outEast[2] = -ux / len;
  }
  // north = cross(up, east)
  const ex = outEast[0]!;
  const ey = outEast[1]!;
  const ez = outEast[2]!;
  const nx = uy * ez - uz * ey;
  const ny = uz * ex - ux * ez;
  const nz = ux * ey - uy * ex;
  const nLen = Math.hypot(nx, ny, nz) || 1;
  outNorth[0] = nx / nLen;
  outNorth[1] = ny / nLen;
  outNorth[2] = nz / nLen;
}

/**
 * Scene-owned frame coordinate & uniform workspace for volumetric clouds.
 * Committed previous-frame state advances ONLY when `commitFrame()` is called after `queue.submit`.
 */
export class CloudFrameCoordinates {
  readonly cloudUniforms = new Float32Array(CLOUD_UNIFORM_FLOATS);
  readonly sceneUniforms = new Float32Array(CLOUD_SCENE_UNIFORM_FLOATS);

  private readonly _up: [number, number, number] = [0, 0, 1];
  private readonly _east = new Float64Array(3);
  private readonly _north = new Float64Array(3);
  private readonly _curRight = new Float64Array(4);
  private readonly _curUp = new Float64Array(4);
  private readonly _curForward = new Float64Array(4);
  private readonly _curPosWC = new Float64Array(3);

  private readonly _committedRight = new Float64Array([1, 0, 0, 1]);
  private readonly _committedUp = new Float64Array([0, 1, 0, 1]);
  private readonly _committedForward = new Float64Array([0, 0, -1, 0]);
  private readonly _committedPosWC = new Float64Array(3);
  private _committedAnchorEastM = 0;
  private _committedAnchorNorthM = 0;
  private _committedWindEastM = 0;
  private _committedWindNorthM = 0;
  private _committedAltM = 0;
  private _committedStorageDivisor = SCENE_RADIANCE_DIVISOR;
  private _committedUsingSun = true;
  private readonly _committedLightDir = new Float64Array([0, 0, 1]);
  private _committedConfiguration: CloudConfiguration | undefined;
  private _hasCommitted = false;

  private _stagedAnchorEastM = 0;
  private _stagedAnchorNorthM = 0;
  private _stagedWindEastM = 0;
  private _stagedWindNorthM = 0;
  private _stagedAltM = 0;
  private _stagedStorageDivisor = SCENE_RADIANCE_DIVISOR;
  private _stagedUsingSun = true;
  private readonly _stagedLightDir = new Float64Array([0, 0, 1]);
  private _stagedConfiguration: CloudConfiguration | undefined;
  private _stagedFieldBurst = true;
  private _frameIndex = 0;
  private _cutPending = true;
  private _cutReason = 'first-frame';

  get cutPending(): boolean {
    return this._cutPending;
  }

  get cutReason(): string {
    return this._cutReason;
  }

  get anchorEastMetres(): number {
    return this._stagedAnchorEastM;
  }

  get anchorNorthMetres(): number {
    return this._stagedAnchorNorthM;
  }

  get worldAnchorEastMetres(): number {
    return this._stagedAnchorEastM + this._stagedWindEastM;
  }

  get worldAnchorNorthMetres(): number {
    return this._stagedAnchorNorthM + this._stagedWindNorthM;
  }

  /** Active physical radiance divisor (`65536` for FP32 reference; illuminance-scaled for zero-banding FP16). */
  get storageDivisor(): number {
    return this._stagedStorageDivisor;
  }

  /** True when the current frame requires a synchronous 1-frame field cache burst rebuild. */
  get fieldBurstNeeded(): boolean {
    return this._stagedFieldBurst;
  }

  get localUp(): readonly [number, number, number] {
    return this._up;
  }

  get localEast(): readonly [number, number, number] {
    return [this._east[0]!, this._east[1]!, this._east[2]!];
  }

  get localNorth(): readonly [number, number, number] {
    return [this._north[0]!, this._north[1]!, this._north[2]!];
  }

  get altitudeMetres(): number {
    return this._stagedAltM;
  }

  /** Force temporal reset on next captured frame (e.g. camera cut, resize, or light/content change). */
  invalidate(reason: string): void {
    this._cutPending = true;
    this._cutReason = reason;
  }

  /** Pack current frame uniforms without mutating committed previous-frame state. */
  capture(input: CloudFrameCaptureInput): void {
    const {
      displayView,
      rasterView,
      atmosphereView,
      light,
      resolved,
      configuration,
      width,
      height,
      outputWidth = width,
      outputHeight = height,
      useDynamicStorageScale = false,
      simTimeSec,
      hasHorizon,
      jitterUv,
    } = input;

    const km = resolved.km;
    const rBotM = km.bottomRadius * 1000;
    const rTopM = (km.bottomRadius + km.atmosphereHeight) * 1000;
    const altitudeM = Math.max(0, atmosphereView.height * 1000);

    // Camera basis from unjittered displayView inverseViewMatrix (column-major: col0=right, col1=up, col2=-forward).
    const invView = displayView.inverseViewMatrix;
    const rx = invView[0]!;
    const ry = invView[1]!;
    const rz = invView[2]!;
    const rLen = Math.hypot(rx, ry, rz) || 1;
    const ux = invView[4]!;
    const uy = invView[5]!;
    const uz = invView[6]!;
    const uLen = Math.hypot(ux, uy, uz) || 1;
    const fx = -invView[8]!;
    const fy = -invView[9]!;
    const fz = -invView[10]!;
    const fLen = Math.hypot(fx, fy, fz) || 1;

    // Extract exact tanHalfFovX / tanHalfFovY from displayView.inverseProjection (column-major).
    const invProj = displayView.inverseProjection;
    const tanHalfFovX = Math.max(1e-4, Math.abs(invProj[0]!));
    const tanHalfFovY = Math.max(1e-4, Math.abs(invProj[5]!));

    this._curRight[0] = rx / rLen;
    this._curRight[1] = ry / rLen;
    this._curRight[2] = rz / rLen;
    this._curRight[3] = tanHalfFovX;
    this._curUp[0] = ux / uLen;
    this._curUp[1] = uy / uLen;
    this._curUp[2] = uz / uLen;
    this._curUp[3] = tanHalfFovY;
    this._curForward[0] = fx / fLen;
    this._curForward[1] = fy / fLen;
    this._curForward[2] = fz / fLen;
    this._curForward[3] = altitudeM;

    const posWC = displayView.positionWC;
    this._curPosWC[0] = posWC.x;
    this._curPosWC[1] = posWC.y;
    this._curPosWC[2] = posWC.z;

    // Exact WGS84 geodetic normal in ECEF keeps camera rays, solar/lunar vectors, and the
    // ellipsoid horizon aligned in one orthonormal world frame across all latitudes.
    const radX = atmosphereView.radii[0]!;
    const radY = atmosphereView.radii[1]!;
    const radZ = atmosphereView.radii[2]!;
    const gx = posWC.x / (radX * radX);
    const gy = posWC.y / (radY * radY);
    const gz = posWC.z / (radZ * radZ);
    const gLen = Math.hypot(gx, gy, gz);
    const up: readonly [number, number, number] =
      gLen > 0 ? [gx / gLen, gy / gLen, gz / gLen] : (atmosphereView.up as readonly [number, number, number]);
    this._up[0] = up[0];
    this._up[1] = up[1];
    this._up[2] = up[2];
    computeLocalEnuBasis(up, this._east, this._north);
    const east = this._east;
    const north = this._north;

    let cut = this._cutPending || !this._hasCommitted;
    let anchorEastM = this._committedAnchorEastM;
    let anchorNorthM = this._committedAnchorNorthM;
    let dEastCamM = 0;
    let dNorthCamM = 0;
    let jumpM = Infinity;

    if (this._hasCommitted) {
      const dx = posWC.x - this._committedPosWC[0]!;
      const dy = posWC.y - this._committedPosWC[1]!;
      const dz = posWC.z - this._committedPosWC[2]!;
      jumpM = Math.hypot(dx, dy, dz);
      // Scripted flythroughs invoke `camera.setView` (`invalidate('camera-cut')`) on small continuous
      // steps (`16 m / 0.35 deg`): preserve reprojected cloud history when displacement <= 450 m and
      // angular step < ~14 deg (`fwdDot >= 0.970`), while still cutting cleanly on whip-snaps (`05`, `08`) and teleports.
      if (cut && this._cutReason === 'camera-cut' && jumpM <= 450) {
        const fwdDot =
          this._curForward[0]! * this._committedForward[0]! +
          this._curForward[1]! * this._committedForward[1]! +
          this._curForward[2]! * this._committedForward[2]!;
        const upDot =
          this._curUp[0]! * this._committedUp[0]! +
          this._curUp[1]! * this._committedUp[1]! +
          this._curUp[2]! * this._committedUp[2]!;
        const fovSame =
          Math.abs(tanHalfFovX - this._committedRight[3]!) < 1e-4 &&
          Math.abs(tanHalfFovY - this._committedUp[3]!) < 1e-4;
        if (fwdDot >= 0.97 && upDot >= 0.97 && fovSame) {
          cut = false;
        }
      }
      if (jumpM > TELEPORT_CUT_METRES) {
        cut = true;
        this._cutReason = 'teleport';
        anchorEastM = 0;
        anchorNorthM = 0;
      } else {
        dEastCamM = dx * east[0]! + dy * east[1]! + dz * east[2]!;
        dNorthCamM = dx * north[0]! + dy * north[1]! + dz * north[2]!;
        anchorEastM += dEastCamM;
        anchorNorthM += dNorthCamM;
      }
    } else {
      anchorEastM = 0;
      anchorNorthM = 0;
    }

    const windRad = (configuration.windAzimuthDeg * Math.PI) / 180;
    const windWorldEastM = Math.sin(windRad) * configuration.windSpeedMetresPerSecond * simTimeSec;
    const windWorldNorthM = Math.cos(windRad) * configuration.windSpeedMetresPerSecond * simTimeSec;

    this._stagedAnchorEastM = anchorEastM;
    this._stagedAnchorNorthM = anchorNorthM;
    this._stagedWindEastM = windWorldEastM;
    this._stagedWindNorthM = windWorldNorthM;
    this._stagedAltM = altitudeM;

    const invScale = 1.0 / Math.max(0.5, configuration.horizontalScale);
    const driftE = windWorldEastM * invScale;
    const driftN = windWorldNorthM * invScale;
    const anchorE = anchorEastM * invScale;
    const anchorN = anchorNorthM * invScale;

    const dEastM = cut ? 0 : dEastCamM + (windWorldEastM - this._committedWindEastM);
    const dNorthM = cut ? 0 : dNorthCamM + (windWorldNorthM - this._committedWindNorthM);
    const dAltM = cut ? 0 : altitudeM - this._committedAltM;
    const motionX = east[0]! * dEastM + up[0] * dAltM + north[0]! * dNorthM;
    const motionY = east[1]! * dEastM + up[1] * dAltM + north[1]! * dNorthM;
    const motionZ = east[2]! * dEastM + up[2] * dAltM + north[2]! * dNorthM;

    // Normalize solar & lunar directions directly in ECEF to match camera rays and rendered celestial disks.
    const sx = light.direction[0]!;
    const sy = light.direction[1]!;
    const sz = light.direction[2]!;
    const sLen = Math.hypot(sx, sy, sz) || 1;

    const mx = light.moonDirection[0]!;
    const my = light.moonDirection[1]!;
    const mz = light.moonDirection[2]!;
    const mLen = Math.hypot(mx, my, mz) || 1;

    const sunX = sx / sLen;
    const sunY = sy / sLen;
    const sunZ = sz / sLen;
    const sunMu = sunX * up[0] + sunY * up[1] + sunZ * up[2];
    const effectiveSunLux = sunMu < -0.18 && light.moonIlluminanceLux > 0 ? 0 : light.illuminanceLux;
    const usingSun = effectiveSunLux > 0;
    const activeLux = usingSun ? effectiveSunLux : light.moonIlluminanceLux;
    // Scale daytime storage divisor smoothly down near/below horizon so twilight cloud bellies
    // (1..15 cd/m^2 at EV 8..11) never underflow into FP16 subnormals while preserving full headroom.
    const sunElevScale = usingSun ? Math.pow(Math.max(0.06, Math.min(1.0, (sunMu + 0.06) / 0.28)), 2.4) : 1.0;
    const storageDivisor = useDynamicStorageScale
      ? Math.max(0.01, Math.min(SCENE_RADIANCE_DIVISOR, activeLux * 0.25 * sunElevScale))
      : SCENE_RADIANCE_DIVISOR;
    if (this._hasCommitted && usingSun !== this._committedUsingSun) {
      cut = true;
      this._cutReason = 'light-handover';
    }
    const activeLightX = usingSun ? sunX : mx / mLen;
    const activeLightY = usingSun ? sunY : my / mLen;
    const activeLightZ = usingSun ? sunZ : mz / mLen;
    this._stagedLightDir[0] = activeLightX;
    this._stagedLightDir[1] = activeLightY;
    this._stagedLightDir[2] = activeLightZ;
    this._stagedConfiguration = configuration;
    const configChanged = this._hasCommitted && configuration !== this._committedConfiguration;
    const lightDot = this._hasCommitted
      ? activeLightX * this._committedLightDir[0]! +
        activeLightY * this._committedLightDir[1]! +
        activeLightZ * this._committedLightDir[2]!
      : 1.0;
    const paramTransient = !cut && this._hasCommitted && (configChanged || lightDot < 0.9995);
    this._stagedStorageDivisor = storageDivisor;
    this._stagedUsingSun = usingSun;
    const worldBurst =
      !this._hasCommitted ||
      jumpM > 4500 ||
      (cut && this._cutReason !== 'camera-cut' && this._cutReason !== 'history-invalid');
    this._stagedFieldBurst = worldBurst || configChanged || lightDot < 0.9995;
    const historyScale = cut ? 1.0 : this._committedStorageDivisor / storageDivisor;

    const tangent = Math.sqrt(altitudeM * (2 * rBotM + altitudeM));
    const horizonCos = -tangent / (rBotM + altitudeM);
    const pixelPitch = (2 * tanHalfFovY) / Math.max(1, height);
    const apMaxDistKm = Math.min(240.0, Math.max(175.0, altitudeM * 0.004 + 175.0));

    const d = this.cloudUniforms;
    d[0] = this._curRight[0]!;
    d[1] = this._curRight[1]!;
    d[2] = this._curRight[2]!;
    d[3] = tanHalfFovX;
    d[4] = this._curUp[0]!;
    d[5] = this._curUp[1]!;
    d[6] = this._curUp[2]!;
    d[7] = tanHalfFovY;
    d[8] = this._curForward[0]!;
    d[9] = this._curForward[1]!;
    d[10] = this._curForward[2]!;
    d[11] = altitudeM;
    d[12] = up[0];
    d[13] = up[1];
    d[14] = up[2];
    d[15] = this._frameIndex;
    d[16] = east[0]!;
    d[17] = east[1]!;
    d[18] = east[2]!;
    d[19] = simTimeSec;
    d[20] = north[0]!;
    d[21] = north[1]!;
    d[22] = north[2]!;
    d[23] = configuration.goldenRimStrength;
    d[24] = width;
    d[25] = height;
    d[26] = 1 / Math.max(1, width);
    d[27] = 1 / Math.max(1, height);
    d[28] = horizonCos;
    d[29] = tangent;
    d[30] = pixelPitch;
    // Physical storage scale ratio (EV100-independent; preserves exact history continuity across illuminance changes).
    d[31] = historyScale;

    d[32] = cut ? this._curRight[0]! : this._committedRight[0]!;
    d[33] = cut ? this._curRight[1]! : this._committedRight[1]!;
    d[34] = cut ? this._curRight[2]! : this._committedRight[2]!;
    d[35] = cut ? tanHalfFovX : this._committedRight[3]!;
    d[36] = cut ? this._curUp[0]! : this._committedUp[0]!;
    d[37] = cut ? this._curUp[1]! : this._committedUp[1]!;
    d[38] = cut ? this._curUp[2]! : this._committedUp[2]!;
    d[39] = cut ? tanHalfFovY : this._committedUp[3]!;
    d[40] = cut ? this._curForward[0]! : this._committedForward[0]!;
    d[41] = cut ? this._curForward[1]! : this._committedForward[1]!;
    d[42] = cut ? this._curForward[2]! : this._committedForward[2]!;
    d[43] = cut ? 1 : 0;

    d[44] = rBotM;
    d[45] = rTopM;
    d[46] = km.rayleighScaleHeight * 1000;
    d[47] = km.mieScaleHeight * 1000;
    d[48] = km.rayleighScattering[0];
    d[49] = km.rayleighScattering[1];
    d[50] = km.rayleighScattering[2];
    d[51] = km.mieAnisotropy;
    d[52] = km.mieScattering[0];
    d[53] = km.mieScattering[1];
    d[54] = km.mieScattering[2];
    d[55] = apMaxDistKm;
    d[56] = km.mieExtinction[0];
    d[57] = km.mieExtinction[1];
    d[58] = km.mieExtinction[2];
    d[59] = storageDivisor;
    d[60] = km.absorptionExtinction[0];
    d[61] = km.absorptionExtinction[1];
    d[62] = km.absorptionExtinction[2];
    d[63] = 0.0; // zOffset = 0 for synchronous builds; time-sliced builds overwrite in frozen uniform buffer
    d[64] = km.ozoneLowerHeight;
    d[65] = km.ozonePeakHeight;
    d[66] = km.ozoneUpperHeight;
    d[67] = paramTransient ? 0.35 : 1.0;

    d[68] = sunX;
    d[69] = sunY;
    d[70] = sunZ;
    d[71] = effectiveSunLux;
    d[72] = light.color[0]!;
    d[73] = light.color[1]!;
    d[74] = light.color[2]!;
    d[75] = 0.00465;
    d[76] = mx / mLen;
    d[77] = my / mLen;
    d[78] = mz / mLen;
    d[79] = light.moonIlluminanceLux;
    d[80] = light.moonColor[0]!;
    d[81] = light.moonColor[1]!;
    d[82] = light.moonColor[2]!;
    d[83] = 1.0;
    d[84] = configuration.groundAlbedo[0];
    d[85] = configuration.groundAlbedo[1];
    d[86] = configuration.groundAlbedo[2];
    d[87] = configuration.weatherSeed;

    d[88] = configuration.baseAltitudeMetres;
    d[89] = configuration.layerDepthMetres;
    d[90] = configuration.horizontalScale;
    d[91] = configuration.extinctionScale;
    d[92] = configuration.lowLayerEnabled ? configuration.coverage : 0.0;
    d[93] = configuration.rainfall;
    d[94] = configuration.snowfall;
    d[95] = configuration.detailStrength;
    d[96] = driftE;
    d[97] = 0;
    d[98] = driftN;
    d[99] = configuration.marchSteps;
    d[100] = anchorE;
    d[101] = anchorN;
    d[102] = configuration.lightSteps;
    d[103] = configuration.windSpeedMetresPerSecond;
    d[104] = motionX;
    d[105] = motionY;
    d[106] = motionZ;
    d[107] = configuration.goldenRimWidth;

    d[108] = configuration.frontStrength;
    d[109] = (configuration.frontAngleDeg * Math.PI) / 180;
    d[110] = configuration.convectionIntensity;
    d[111] = configuration.stratiformBias;

    // Pack main-scene Reverse-Z depth, decoupled dimensions, and jitter uniforms (208 bytes).
    const s = this.sceneUniforms;
    const rInvProj = rasterView.inverseProjection;
    const rInvView = rasterView.inverseViewMatrix;
    for (let i = 0; i < 16; i++) {
      s[i] = rInvProj[i]!;
      s[16 + i] = rInvView[i]!;
    }
    s[16 + 12] = 0;
    s[16 + 13] = 0;
    s[16 + 14] = 0;
    s[32] = jitterUv?.[0] ?? 0;
    s[33] = jitterUv?.[1] ?? 0;
    s[34] = rasterView.depthConvention === 'reverse-z-finite-orthographic' ? 1 : 0;
    s[35] = hasHorizon ? 1 : 0;
    s[36] = 18.0; // soft near-surface terrain/building intersection fade (metres)
    s[37] = width;
    s[38] = height;
    s[39] = width < outputWidth || height < outputHeight ? 1 : 0;
    // Default synchronous field snapshot bounds (overridden by packFieldSnapshot when managed cache is active).
    const defaultNearPitch = 13000 / 256;
    const defaultFarPitch = 84000 / 256;
    const defaultSuperFarPitch = 260000 / 256;
    const defaultMacroNearPitch = 20480 / 256;
    const defaultMacroMidPitch = 73728 / 256;
    const worldE = this._stagedAnchorEastM + this._stagedWindEastM;
    const worldN = this._stagedAnchorNorthM + this._stagedWindNorthM;
    const fract = (v: number): number => v - Math.floor(v);
    s[40] = 0;
    s[41] = 0;
    s[42] = 5000;
    s[43] = 6500 - defaultNearPitch;
    s[44] = 39500;
    s[45] = 42000 - defaultFarPitch;
    s[46] = 127.5 + fract(worldE / defaultNearPitch + 0.5);
    s[47] = 127.5 + fract(worldN / defaultNearPitch + 0.5);
    s[48] = 127.5 + fract(worldE / defaultFarPitch + 0.5);
    s[49] = 127.5 + fract(worldN / defaultFarPitch + 0.5);
    s[50] = outputWidth;
    s[51] = outputHeight;
    s[52] = 0;
    s[53] = 0;
    s[54] = 0;
    s[55] = configuration.lowLayerEnabled ? 1 : 0;
    s[56] = 127.5 + fract(worldE / defaultSuperFarPitch + 0.5);
    s[57] = 127.5 + fract(worldN / defaultSuperFarPitch + 0.5);
    s[58] = 10240 - defaultMacroNearPitch;
    s[59] = 36864 - defaultMacroMidPitch;
    s[60] = 127.5 + fract(worldE / defaultMacroNearPitch + 0.5);
    s[61] = 127.5 + fract(worldN / defaultMacroNearPitch + 0.5);
    s[62] = 127.5 + fract(worldE / defaultMacroMidPitch + 0.5);
    s[63] = 127.5 + fract(worldN / defaultMacroMidPitch + 0.5);
  }

  /** Pack active mid/high curved-shell altitude envelope for full-res silhouette occlusion. */
  packHighShellBounds(
    minShellBotM: number,
    maxShellTopM: number,
    active: boolean,
    lowLayerEnabled: boolean
  ): void {
    const s = this.sceneUniforms;
    s[52] = active ? minShellBotM : 0;
    s[53] = active ? maxShellTopM : 0;
    s[54] = active ? 1 : 0;
    s[55] = lowLayerEnabled ? 1 : 0;
  }

  /**
   * Pack the published front field cache generation's frozen world-anchor drift and safe cascade
   * fade radii in CPU Float64 so GPU lookups never mis-cull or shear across grid snap boundaries.
   */
  packFieldSnapshot(meta: CloudFieldGenerationMeta): void {
    const s = this.sceneUniforms;
    const shiftE = this.worldAnchorEastMetres - meta.anchorWorldEastM;
    const shiftN = this.worldAnchorNorthMetres - meta.anchorWorldNorthM;
    const driftMax = Math.max(Math.abs(shiftE), Math.abs(shiftN));
    const nearEnd = Math.max(2000, 6500 - meta.nearPitch - driftMax);
    const nearStart = Math.min(5000, Math.max(1000, nearEnd - 1400));
    const farEnd = Math.max(12000, 42000 - meta.farPitch - driftMax);
    const farStart = Math.min(39500, Math.max(6000, farEnd - 2400));
    const macroNearEnd = Math.max(3200, 10240 - meta.macroNearPitch - driftMax);
    const macroMidEnd = Math.max(14000, 36864 - meta.macroMidPitch - driftMax);
    s[40] = shiftE;
    s[41] = shiftN;
    s[42] = nearStart;
    s[43] = nearEnd;
    s[44] = farStart;
    s[45] = farEnd;
    s[46] = meta.nearOriginX;
    s[47] = meta.nearOriginY;
    s[48] = meta.farOriginX;
    s[49] = meta.farOriginY;
    s[56] = meta.superFarOriginX;
    s[57] = meta.superFarOriginY;
    s[58] = macroNearEnd;
    s[59] = macroMidEnd;
    s[60] = meta.macroNearOriginX;
    s[61] = meta.macroNearOriginY;
    s[62] = meta.macroMidOriginX;
    s[63] = meta.macroMidOriginY;
  }

  /** Settle frame transaction: advance committed predecessor ONLY on accepted native queue.submit. */
  settleFrame(accepted: boolean): void {
    if (!accepted) {
      return;
    }
    this._committedRight.set(this._curRight);
    this._committedUp.set(this._curUp);
    this._committedForward.set(this._curForward);
    this._committedPosWC.set(this._curPosWC);
    this._committedAnchorEastM = this._stagedAnchorEastM;
    this._committedAnchorNorthM = this._stagedAnchorNorthM;
    this._committedWindEastM = this._stagedWindEastM;
    this._committedWindNorthM = this._stagedWindNorthM;
    this._committedAltM = this._stagedAltM;
    this._committedStorageDivisor = this._stagedStorageDivisor;
    this._committedUsingSun = this._stagedUsingSun;
    this._committedLightDir.set(this._stagedLightDir);
    this._committedConfiguration = this._stagedConfiguration;
    this._hasCommitted = true;
    this._cutPending = false;
    this._frameIndex += 1;
  }
}
