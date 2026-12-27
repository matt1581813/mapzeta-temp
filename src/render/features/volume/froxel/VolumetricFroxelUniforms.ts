/**
 * Double-precision camera-relative coordinate manager and zero-allocation uniform packer
 * for MapZeta's 3D Froxel volumetric lighting and fog pass.
 *
 * Maintains exact Float64 ECEF predecessor positions for sub-millimetre 3D temporal reprojection,
 * rotation-adaptive blend alpha (eliminating pan smearing), dual-cascade cloud shadow bounds,
 * and world-anchored 3D turbulence coordinates.
 */

import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { ResolvedAtmosphere } from '../../../../shared/environment/AtmosphereTypes.js';
import type { CapturedAtmosphereView } from '../../environment/atmosphere/AtmosphereView.js';
import type { NaturalLightSnapshot } from '../../environment/lighting/NaturalLightingState.js';
import { computeLocalEnuBasis } from '../clouds/CloudFrameCoordinates.js';
import type { CloudShadowSnapshot } from '../clouds/CloudShadowMapPass.js';
import {
  MAX_LOCAL_FOG_VOLUMES,
  type VolumetricFogConfiguration,
  type VolumetricFroxelProfile,
} from '../../../../shared/volume/VolumetricFog.js';

const SCENE_RADIANCE_DIVISOR = 65536.0;
const TELEPORT_CUT_METRES = 25000.0;

/** 26 header vec4f + 8 * 3 local volume vec4f = 50 vec4f = 200 floats = 800 bytes. */
export const VOLUMETRIC_FROXEL_HEADER_FLOATS = 104;
export const VOLUMETRIC_FROXEL_UNIFORM_FLOATS = VOLUMETRIC_FROXEL_HEADER_FLOATS + MAX_LOCAL_FOG_VOLUMES * 12;
export const VOLUMETRIC_FROXEL_UNIFORM_BYTES = VOLUMETRIC_FROXEL_UNIFORM_FLOATS * 4;

/** Shared 112-byte (7 vec4f) sample + surface cloud-shadow params read by AtmosphereComposite & CloudHighShellPass. */
export const VOLUMETRIC_FROXEL_SAMPLE_FLOATS = 28;
export const VOLUMETRIC_FROXEL_SAMPLE_BYTES = VOLUMETRIC_FROXEL_SAMPLE_FLOATS * 4;

export interface VolumetricFroxelCaptureInput {
  readonly displayView: FrameView;
  readonly atmosphereView: CapturedAtmosphereView;
  readonly light: NaturalLightSnapshot;
  readonly resolved: ResolvedAtmosphere;
  readonly configuration: VolumetricFogConfiguration;
  readonly profile: VolumetricFroxelProfile;
  readonly cloudShadow?: CloudShadowSnapshot | undefined;
  readonly historyValid: boolean;
  readonly simTimeSec: number;
  readonly outputWidth: number;
  readonly outputHeight: number;
}

export class VolumetricFroxelUniforms {
  readonly data = new Float32Array(VOLUMETRIC_FROXEL_UNIFORM_FLOATS);
  readonly sampleData = new Float32Array(VOLUMETRIC_FROXEL_SAMPLE_FLOATS);

  private readonly _east = new Float64Array(3);
  private readonly _north = new Float64Array(3);
  private readonly _curPos = new Float64Array(3);
  private readonly _curRight = new Float64Array(3);
  private readonly _curUp = new Float64Array(3);
  private readonly _curForward = new Float64Array(3);
  private _curTanX = 1;
  private _curTanY = 1;
  private _curStorageDivisor = SCENE_RADIANCE_DIVISOR;
  private _curUsingSun = true;
  private readonly _curLightDir = new Float64Array(3);

  private readonly _committedPos = new Float64Array(3);
  private readonly _committedRight = new Float64Array(3);
  private readonly _committedUp = new Float64Array(3);
  private readonly _committedForward = new Float64Array(3);
  private _committedTanX = 1;
  private _committedTanY = 1;
  private _committedStorageDivisor = SCENE_RADIANCE_DIVISOR;
  private _committedUsingSun = true;
  private readonly _committedLightDir = new Float64Array(3);
  private _hasCommitted = false;
  private _cutPending = true;
  private _frameIndex = 0;

  get storageDivisor(): number {
    return this._curStorageDivisor;
  }

  get cutPending(): boolean {
    return this._cutPending;
  }

  invalidate(): void {
    this._cutPending = true;
  }

  capture(input: VolumetricFroxelCaptureInput): void {
    const { displayView, atmosphereView, light, resolved, configuration, profile, cloudShadow } = input;
    const pos = displayView.positionWC;
    this._curPos[0] = pos.x;
    this._curPos[1] = pos.y;
    this._curPos[2] = pos.z;

    const upArr = atmosphereView.up;
    const up0 = upArr[0]!;
    const up1 = upArr[1]!;
    const up2 = upArr[2]!;
    computeLocalEnuBasis([up0, up1, up2], this._east, this._north);

    // Extract camera basis directly from inverseViewMatrix (right-handed camera convention).
    const iv = displayView.inverseViewMatrix;
    const rLen = Math.hypot(iv[0]!, iv[1]!, iv[2]!) || 1;
    const uLen = Math.hypot(iv[4]!, iv[5]!, iv[6]!) || 1;
    const fLen = Math.hypot(iv[8]!, iv[9]!, iv[10]!) || 1;
    this._curRight[0] = iv[0]! / rLen;
    this._curRight[1] = iv[1]! / rLen;
    this._curRight[2] = iv[2]! / rLen;
    this._curUp[0] = iv[4]! / uLen;
    this._curUp[1] = iv[5]! / uLen;
    this._curUp[2] = iv[6]! / uLen;
    this._curForward[0] = -iv[8]! / fLen;
    this._curForward[1] = -iv[9]! / fLen;
    this._curForward[2] = -iv[10]! / fLen;

    const ip = displayView.inverseProjection;
    this._curTanX = Math.max(1e-4, Math.abs(ip[0]!));
    this._curTanY = Math.max(1e-4, Math.abs(ip[5]!));

    const sx = light.direction[0]!;
    const sy = light.direction[1]!;
    const sz = light.direction[2]!;
    const sLen = Math.hypot(sx, sy, sz) || 1;
    const sunX = sx / sLen;
    const sunY = sy / sLen;
    const sunZ = sz / sLen;
    const sunMu = sunX * up0 + sunY * up1 + sunZ * up2;
    const effectiveSunLux = sunMu < -0.18 && light.moonIlluminanceLux > 0 ? 0 : light.illuminanceLux;
    const usingSun = effectiveSunLux > 0;
    const activeLux = usingSun ? effectiveSunLux : light.moonIlluminanceLux;

    const mx = light.moonDirection[0]!;
    const my = light.moonDirection[1]!;
    const mz = light.moonDirection[2]!;
    const mLen = Math.hypot(mx, my, mz) || 1;
    this._curLightDir[0] = usingSun ? sunX : mx / mLen;
    this._curLightDir[1] = usingSun ? sunY : my / mLen;
    this._curLightDir[2] = usingSun ? sunZ : mz / mLen;
    this._curUsingSun = usingSun;

    const sunElevScale = usingSun ? Math.pow(Math.max(0.06, Math.min(1.0, (sunMu + 0.06) / 0.28)), 2.4) : 1.0;
    const storageDivisor = Math.max(0.01, Math.min(SCENE_RADIANCE_DIVISOR, activeLux * 0.25 * sunElevScale));
    this._curStorageDivisor = storageDivisor;

    let cut = this._cutPending || !this._hasCommitted || !input.historyValid;
    if (this._hasCommitted && usingSun !== this._committedUsingSun) {
      cut = true;
    }

    let deltaX = 0;
    let deltaY = 0;
    let deltaZ = 0;
    let moveM = 0;
    let rotRad = 0;
    if (!cut && this._hasCommitted) {
      deltaX = this._curPos[0]! - this._committedPos[0]!;
      deltaY = this._curPos[1]! - this._committedPos[1]!;
      deltaZ = this._curPos[2]! - this._committedPos[2]!;
      moveM = Math.hypot(deltaX, deltaY, deltaZ);
      const fwdDot = Math.max(
        -1,
        Math.min(
          1,
          this._curForward[0]! * this._committedForward[0]! +
            this._curForward[1]! * this._committedForward[1]! +
            this._curForward[2]! * this._committedForward[2]!
        )
      );
      rotRad = Math.acos(fwdDot);
      // Hard cut on >800 m jump OR single-frame whip-snap (> ~14 deg) so extreme snaps never carry
      // cross-ridge Froxel history ghosts onto newly uncovered sky/terrain while smooth 16m/step glides reproject cleanly.
      if (moveM > 800.0 || rotRad > 0.24) {
        cut = true;
        deltaX = 0;
        deltaY = 0;
        deltaZ = 0;
        moveM = 0;
      }
    }

    const lightDot = this._hasCommitted
      ? this._curLightDir[0]! * this._committedLightDir[0]! +
        this._curLightDir[1]! * this._committedLightDir[1]! +
        this._curLightDir[2]! * this._committedLightDir[2]!
      : 1.0;

    // Angular-velocity & translation-adaptive temporal blend prevents smearing during fast pans
    // while preserving rock-steady low temporal blend on stationary/slowly gliding cameras.
    let blendAlpha = profile.temporalBlend;
    if (cut) {
      blendAlpha = 1.0;
    } else {
      const rotBoost = Math.min(0.72, Math.max(0, (rotRad - 0.0012) * 18.0));
      const moveBoost = Math.min(0.22, Math.max(0, (moveM - 2.0) * 0.006));
      const maxBlend = rotRad > 0.025 ? 0.85 : 0.45;
      blendAlpha = Math.min(
        maxBlend,
        Math.max(profile.temporalBlend, profile.temporalBlend + rotBoost + moveBoost)
      );
      if (lightDot < 0.9995) {
        blendAlpha = Math.max(0.35, blendAlpha);
      }
    }
    const historyScale = cut ? 1.0 : this._committedStorageDivisor / storageDivisor;

    const altitudeM = Math.max(0, atmosphereView.height * 1000.0);
    const rBotM = resolved.km.bottomRadius * 1000.0;
    const rTopM = (resolved.km.bottomRadius + resolved.km.atmosphereHeight) * 1000.0;
    const zNear = profile.nearMetres;
    const zFar = Math.max(zNear * 10, configuration.maxDistanceMetres);
    const logRatio = Math.log(zFar / zNear);
    const invLogRatio = 1.0 / logRatio;

    // Periodic world-locked ENU phase in metres (mod 4096 m) for rock-steady 3D fog turbulence.
    const ecefE =
      this._curPos[0]! * this._east[0]! +
      this._curPos[1]! * this._east[1]! +
      this._curPos[2]! * this._east[2]!;
    const ecefN =
      this._curPos[0]! * this._north[0]! +
      this._curPos[1]! * this._north[1]! +
      this._curPos[2]! * this._north[2]!;
    const wrap4096 = (v: number): number => ((v % 4096) + 4096) % 4096;

    const d = this.data;
    // 0: camRight (xyz, tanHalfFovX)
    d[0] = this._curRight[0]!;
    d[1] = this._curRight[1]!;
    d[2] = this._curRight[2]!;
    d[3] = this._curTanX;
    // 1: camUp (xyz, tanHalfFovY)
    d[4] = this._curUp[0]!;
    d[5] = this._curUp[1]!;
    d[6] = this._curUp[2]!;
    d[7] = this._curTanY;
    // 2: camForward (xyz, observerAltM)
    d[8] = this._curForward[0]!;
    d[9] = this._curForward[1]!;
    d[10] = this._curForward[2]!;
    d[11] = altitudeM;
    // 3: localUp (xyz, frameIndex)
    d[12] = up0;
    d[13] = up1;
    d[14] = up2;
    d[15] = this._frameIndex;
    // 4: localEast (xyz, simTimeSec)
    d[16] = this._east[0]!;
    d[17] = this._east[1]!;
    d[18] = this._east[2]!;
    d[19] = input.simTimeSec;
    // 5: localNorth (xyz, storageDivisor)
    d[20] = this._north[0]!;
    d[21] = this._north[1]!;
    d[22] = this._north[2]!;
    d[23] = storageDivisor;
    // 6: prevRight (xyz, prevTanX)
    d[24] = cut ? this._curRight[0]! : this._committedRight[0]!;
    d[25] = cut ? this._curRight[1]! : this._committedRight[1]!;
    d[26] = cut ? this._curRight[2]! : this._committedRight[2]!;
    d[27] = cut ? this._curTanX : this._committedTanX;
    // 7: prevUp (xyz, prevTanY)
    d[28] = cut ? this._curUp[0]! : this._committedUp[0]!;
    d[29] = cut ? this._curUp[1]! : this._committedUp[1]!;
    d[30] = cut ? this._curUp[2]! : this._committedUp[2]!;
    d[31] = cut ? this._curTanY : this._committedTanY;
    // 8: prevForward (xyz, cutFlag)
    d[32] = cut ? this._curForward[0]! : this._committedForward[0]!;
    d[33] = cut ? this._curForward[1]! : this._committedForward[1]!;
    d[34] = cut ? this._curForward[2]! : this._committedForward[2]!;
    d[35] = cut ? 1.0 : 0.0;
    // 9: prevCamDelta (xyz = curPosWC - prevPosWC, w = blendAlpha)
    d[36] = deltaX;
    d[37] = deltaY;
    d[38] = deltaZ;
    d[39] = blendAlpha;
    // 10: froxelDims (W, H, D, 1/D)
    d[40] = profile.width;
    d[41] = profile.height;
    d[42] = profile.depth;
    d[43] = 1.0 / profile.depth;
    // 11: depthRange (zNear, zFar, logRatio, invLogRatio)
    d[44] = zNear;
    d[45] = zFar;
    d[46] = logRatio;
    d[47] = invLogRatio;
    // 12: fogParams (fogDensity, 1/heightFalloffM, baseAltM, anisotropyG)
    d[48] = configuration.fogDensity;
    d[49] = 1.0 / Math.max(50, configuration.heightFalloffMetres);
    d[50] = configuration.baseAltitudeMetres;
    d[51] = configuration.anisotropy;
    // 13: tyndallParams (tyndallStrength, ambientFill, screenSpaceOcclusion, localVolumeCount)
    let activeLocalCount = 0;
    for (let i = 0; i < configuration.localVolumes.length && activeLocalCount < MAX_LOCAL_FOG_VOLUMES; i++) {
      const lv = configuration.localVolumes[i]!;
      if (!lv.show || lv.density <= 0) {
        continue;
      }
      const rx = lv.centerWC[0] - this._curPos[0]!;
      const ry = lv.centerWC[1] - this._curPos[1]!;
      const rz = lv.centerWC[2] - this._curPos[2]!;
      const off = VOLUMETRIC_FROXEL_HEADER_FLOATS + activeLocalCount * 12;
      d[off + 0] = rx * this._east[0]! + ry * this._east[1]! + rz * this._east[2]!;
      d[off + 1] = rx * this._north[0]! + ry * this._north[1]! + rz * this._north[2]!;
      d[off + 2] = rx * up0 + ry * up1 + rz * up2;
      d[off + 3] = lv.density;
      d[off + 4] = lv.halfExtentsMetres[0];
      d[off + 5] = lv.halfExtentsMetres[1];
      d[off + 6] = lv.halfExtentsMetres[2];
      d[off + 7] = lv.falloff;
      const minHoriz = Math.min(lv.halfExtentsMetres[0], lv.halfExtentsMetres[1]);
      const boxTau = lv.density * minHoriz * 1.2;
      const autoSoftness = Math.max(0, Math.min(1, 1 - (boxTau - 0.45) / 1.75));
      const effSoftness = lv.softness ?? autoSoftness;
      d[off + 8] = lv.albedo[0];
      d[off + 9] = lv.albedo[1];
      d[off + 10] = lv.albedo[2];
      // Encodes active (>= 1.0) + continuous mist softness / veil weight in [0, 1] without expanding struct size.
      d[off + 11] = 1.0 + effSoftness;
      activeLocalCount++;
    }
    const hasShadow = cloudShadow?.active ? 1.0 : 0.0;
    const c0E = cloudShadow?.nearCenterEastMetres ?? 0;
    const c0N = cloudShadow?.nearCenterNorthMetres ?? 0;
    const c0Inv =
      cloudShadow !== undefined && cloudShadow.nearSpanMetres > 0 ? 1.0 / cloudShadow.nearSpanMetres : 0;
    const c1E = cloudShadow?.farCenterEastMetres ?? 0;
    const c1N = cloudShadow?.farCenterNorthMetres ?? 0;
    const c1Inv =
      cloudShadow !== undefined && cloudShadow.farSpanMetres > 0 ? 1.0 / cloudShadow.farSpanMetres : 0;
    const cloudBaseM = cloudShadow?.cloudBaseAltitudeMetres ?? 950;
    const cloudTopM = cloudShadow?.cloudTopAltitudeMetres ?? 2200;

    d[52] = configuration.tyndall.strength;
    d[53] = configuration.ambientFill;
    d[54] = configuration.screenSpaceOcclusion;
    d[55] = activeLocalCount;
    // 14: fogAlbedo (rgb, hasCloudShadow)
    d[56] = configuration.albedo[0];
    d[57] = configuration.albedo[1];
    d[58] = configuration.albedo[2];
    d[59] = hasShadow;
    // 15: shadowC0 (c0CenterE, c0CenterN, invC0Span, cloudBaseAltM)
    d[60] = c0E;
    d[61] = c0N;
    d[62] = c0Inv;
    d[63] = cloudBaseM;
    // 16: shadowC1 (c1CenterE, c1CenterN, invC1Span, cloudTopAltM)
    d[64] = c1E;
    d[65] = c1N;
    d[66] = c1Inv;
    d[67] = cloudTopM;
    // 17: lightDirLux (xyz, activeLux)
    d[68] = this._curLightDir[0]!;
    d[69] = this._curLightDir[1]!;
    d[70] = this._curLightDir[2]!;
    d[71] = activeLux;
    // 18: lightColor (rgb, ssSteps)
    d[72] = usingSun ? light.color[0]! : light.moonColor[0]! * 0.88;
    d[73] = usingSun ? light.color[1]! : light.moonColor[1]! * 0.95;
    d[74] = usingSun ? light.color[2]! : light.moonColor[2]! * 1.12;
    d[75] = profile.screenSpaceSteps;
    // 19: atmoMie (rgb in m^-1, invMieScaleHeightM)
    const mieKm = resolved.km.mieScattering;
    const mieScaleH = Math.max(100, resolved.km.mieScaleHeight * 1000.0);
    d[76] = mieKm[0] * 0.001;
    d[77] = mieKm[1] * 0.001;
    d[78] = mieKm[2] * 0.001;
    d[79] = 1.0 / mieScaleH;
    // 20: depthProj (inverseProjection[10, 14, 11, 15])
    d[80] = ip[10]!;
    d[81] = ip[14]!;
    d[82] = ip[11]!;
    d[83] = ip[15]!;
    // 21: planetHistory (rBotM, rTopM, historyScale, usingSun)
    d[84] = rBotM;
    d[85] = rTopM;
    d[86] = historyScale;
    d[87] = usingSun ? 1.0 : 0.0;
    // 22: worldNoiseAnchor (ecefE mod 4096, ecefN mod 4096, altitudeM mod 4096, 0)
    d[88] = wrap4096(ecefE);
    d[89] = wrap4096(ecefN);
    d[90] = wrap4096(altitudeM);
    d[91] = 0;
    // 23: tyndallOptics (contrast, softness, spread, midCloudOcclusion)
    const tyndall = configuration.tyndall;
    d[92] = tyndall.contrast;
    d[93] = tyndall.softness;
    d[94] = tyndall.spread;
    d[95] = tyndall.midCloudOcclusion;
    // 24: tyndallProfile (1/heightScaleM, 1/rangeM, 0, 0)
    d[96] = 1.0 / Math.max(300, tyndall.heightScaleMetres);
    d[97] = 1.0 / Math.max(3000, tyndall.rangeMetres);
    d[98] = 0;
    d[99] = 0;
    // 25: tyndallTint (rgb = explicit linear tint clamped to energy-conserving <=0.99, w = customTintActive 1/0)
    if (tyndall.tint !== undefined) {
      d[100] = Math.min(0.99, Math.max(0, tyndall.tint[0]));
      d[101] = Math.min(0.99, Math.max(0, tyndall.tint[1]));
      d[102] = Math.min(0.99, Math.max(0, tyndall.tint[2]));
      d[103] = 1.0;
    } else {
      d[100] = 0;
      d[101] = 0;
      d[102] = 0;
      d[103] = 0;
    }

    // Sample + surface cloud shadow params (112 bytes) read by AtmosphereComposite & CloudHighShellPass.
    const s = this.sampleData;
    // 0: depthRange
    s[0] = zNear;
    s[1] = zFar;
    s[2] = logRatio;
    s[3] = invLogRatio;
    // 1: scaleCtrl
    s[4] = storageDivisor / SCENE_RADIANCE_DIVISOR;
    s[5] = storageDivisor;
    s[6] = configuration.enabled ? 1.0 : 0.0;
    s[7] = 1.0 / profile.depth;
    // 2: shadowC0
    s[8] = c0E;
    s[9] = c0N;
    s[10] = c0Inv;
    s[11] = hasShadow;
    // 3: shadowC1
    s[12] = c1E;
    s[13] = c1N;
    s[14] = c1Inv;
    s[15] = cloudTopM;
    // 4: lightDirAlt
    s[16] = this._curLightDir[0]!;
    s[17] = this._curLightDir[1]!;
    s[18] = this._curLightDir[2]!;
    s[19] = altitudeM;
    // 5: localEast
    s[20] = this._east[0]!;
    s[21] = this._east[1]!;
    s[22] = this._east[2]!;
    s[23] = rBotM;
    // 6: localNorth
    s[24] = this._north[0]!;
    s[25] = this._north[1]!;
    s[26] = this._north[2]!;
    s[27] = cloudBaseM;

    void input.outputWidth;
    void input.outputHeight;
  }

  settleFrame(accepted: boolean): void {
    if (!accepted) {
      return;
    }
    this._committedPos.set(this._curPos);
    this._committedRight.set(this._curRight);
    this._committedUp.set(this._curUp);
    this._committedForward.set(this._curForward);
    this._committedTanX = this._curTanX;
    this._committedTanY = this._curTanY;
    this._committedStorageDivisor = this._curStorageDivisor;
    this._committedUsingSun = this._curUsingSun;
    this._committedLightDir.set(this._curLightDir);
    this._hasCommitted = true;
    this._cutPending = false;
    this._frameIndex = (this._frameIndex + 1) & 0x7fffffff;
  }
}
