/**
 * Double-precision Mercator / polar-cap coordinate mapper and zero-allocation uniform packer
 * for MapZeta stratified mid-altitude (CM) and high-altitude (CH) curved-shell clouds.
 *
 * Matches `struct CloudHighShellUniforms` in `shaders/cloudHighShellsDensity.wgsl` 1:1.
 */

import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { ResolvedAtmosphere } from '../../../../shared/environment/AtmosphereTypes.js';
import type { CloudConfiguration } from '../../../../shared/volume/Clouds.js';
import {
  CLOUD_SHELL_FLAG_BANK_FLOOR,
  CLOUD_SHELL_FLAG_FAR_WEATHER_BREAK,
  CLOUD_SHELL_FLAG_ICE_PHASE,
  CLOUD_SHELL_FLAG_READY,
  CLOUD_SHELL_FLAG_ROT45,
  CLOUD_SHELL_FLAG_VOLUME_MARCH,
  CLOUD_SHELL_KERNEL_ID,
  CLOUD_SHELL_SLOT_COUNT,
  CLOUD_SHELL_UNIFORM_FLOATS,
  cloudShellAtlasCatalog,
  cloudShellBandHalfThicknessMetres,
  highCloudSpecies,
  midCloudSpecies,
  type CloudShellSpeciesSpec,
} from '../../../../shared/volume/CloudShellCatalog.js';

/** Header (5 x vec4f = 20 floats) + 2 curved-shell slots (2 x 80 = 160 floats) = 180 floats = 720 bytes. */
export const CLOUD_HIGH_SHELL_HEADER_FLOATS = 20;
export const CLOUD_HIGH_SHELL_UNIFORM_FLOATS =
  CLOUD_HIGH_SHELL_HEADER_FLOATS + CLOUD_SHELL_SLOT_COUNT * CLOUD_SHELL_UNIFORM_FLOATS;
export const CLOUD_HIGH_SHELL_UNIFORM_BYTES = CLOUD_HIGH_SHELL_UNIFORM_FLOATS * 4;

export interface CloudHighShellPackInput {
  readonly displayView: FrameView;
  readonly resolved: ResolvedAtmosphere;
  readonly configuration: CloudConfiguration;
  readonly up: readonly [number, number, number];
  readonly east: readonly [number, number, number];
  readonly north: readonly [number, number, number];
  readonly altitudeMetres: number;
  readonly simTimeSec: number;
  readonly shaderTier: 0 | 1 | 2 | 3;
  readonly outputWidth: number;
  readonly internalWidth: number;
  readonly shellWidth: number;
  readonly shellHeight: number;
  /** Ready texture-array slot [0 or 1] for mid layer, or undefined while streaming/disabled. */
  readonly midReadySlot: 0 | 1 | undefined;
  /** Ready texture-array slot [0 or 1] for high layer, or undefined while streaming/disabled. */
  readonly highReadySlot: 0 | 1 | undefined;
}

export interface CloudHighShellPackSummary {
  readonly anyActive: boolean;
  readonly activeCount: number;
  readonly minShellBotMetres: number;
  readonly maxShellTopMetres: number;
}

interface ShellSlotInput {
  readonly enabled: boolean;
  readonly spec: CloudShellSpeciesSpec;
  readonly texSlot: 0 | 1 | undefined;
  readonly altitudeMetres: number;
  readonly coverage: number;
  readonly density: number;
  readonly periodMetres: number;
  readonly companionPeriodMetres: number;
  readonly detailErosion: number;
  readonly mercE: number;
  readonly mercS: number;
  readonly obsSecLat: number;
  readonly baseSurfX: number;
  readonly baseSurfY: number;
  readonly driftE: number;
  readonly driftS: number;
  readonly driftX: number;
  readonly driftY: number;
  readonly cosYaw: number;
  readonly sinYaw: number;
}

function posFract64(value: number): number {
  const f = value - Math.floor(value);
  return f >= 1.0 ? 0.0 : f < 0.0 ? f + 1.0 : f;
}

function packShellSlot(out: Float32Array, offset: number, input: ShellSlotInput): boolean {
  const { spec, texSlot } = input;
  if (!input.enabled || texSlot === undefined || input.coverage <= 0.002 || input.density <= 0.002) {
    out.fill(0, offset, offset + CLOUD_SHELL_UNIFORM_FLOATS);
    return false;
  }
  const meta = cloudShellAtlasCatalog[spec.atlasId];
  const period = Math.max(1000.0, input.periodMetres);
  const invPeriod = 1.0 / period;
  const macroBasePeriod =
    spec.id === 'cirrusJet' && input.companionPeriodMetres > 0 ? input.companionPeriodMetres : period;
  const macroPeriod = Math.max(spec.minMacroPeriodMetres, macroBasePeriod * spec.macroPeriodMultiplier);
  const invMacroPeriod = 1.0 / macroPeriod;

  const uvOffX = spec.packedMultiChannelOptics ? 0.0 : meta.uvOffsetX;
  const uvOffY = spec.packedMultiChannelOptics ? 0.0 : meta.uvOffsetY;
  const { cosYaw, sinYaw } = input;
  const rawMercE = input.mercE + input.driftE * input.obsSecLat;
  const rawMercS = input.mercS + input.driftS * input.obsSecLat;
  const rotMercU = rawMercE * cosYaw - rawMercS * sinYaw;
  const rotMercV = rawMercE * sinYaw + rawMercS * cosYaw;
  const uMerc = posFract64(rotMercU * invPeriod + uvOffX);
  const vMerc = posFract64(rotMercV * invPeriod + uvOffY);
  const uMacro = posFract64(rawMercE * invMacroPeriod + spec.macroUvOffset[0]);
  const vMacro = posFract64(rawMercS * invMacroPeriod + spec.macroUvOffset[1]);

  const rawPolarX = input.baseSurfX + input.driftX;
  const rawPolarY = input.baseSurfY + input.driftY;
  const rotPolarU = rawPolarX * cosYaw - rawPolarY * sinYaw;
  const rotPolarV = rawPolarX * sinYaw + rawPolarY * cosYaw;
  const uPolar = posFract64(rotPolarU * invPeriod + uvOffX);
  const vPolar = posFract64(rotPolarV * invPeriod + uvOffY);
  const uMacroPolar = posFract64(rawPolarX * invMacroPeriod + spec.macroUvOffset[0]);
  const vMacroPolar = posFract64(rawPolarY * invMacroPeriod + spec.macroUvOffset[1]);

  let flags = CLOUD_SHELL_FLAG_READY;
  if (spec.isVolumeMarch) {
    flags |= CLOUD_SHELL_FLAG_VOLUME_MARCH;
  }
  if (spec.isIcePhase) {
    flags |= CLOUD_SHELL_FLAG_ICE_PHASE;
  }
  if (spec.rot45) {
    flags |= CLOUD_SHELL_FLAG_ROT45;
  }
  if (spec.applyBankFloor) {
    flags |= CLOUD_SHELL_FLAG_BANK_FLOOR;
  }
  if (spec.farWeatherBreak) {
    flags |= CLOUD_SHELL_FLAG_FAR_WEATHER_BREAK;
  }

  let tauScaleA: number;
  let tauScaleB: number;
  let tauScaleC: number;
  if (spec.kernel === 'synopticMixed') {
    tauScaleA = meta.midTauMax;
    tauScaleB = meta.uvOffsetX;
    tauScaleC = meta.uvOffsetY;
  } else if (spec.kernel === 'featheredPlumes') {
    tauScaleA = meta.midTauMax;
    tauScaleB = meta.uvOffsetX;
    tauScaleC = meta.highTauMax;
  } else {
    tauScaleA = spec.usesUpperAtlasFields ? meta.highTauMax : meta.midTauMax;
    tauScaleB = 0.0;
    tauScaleC = 0.0;
  }
  const layerGain = spec.usesUpperAtlasFields ? meta.highGain : meta.midGain;
  const sigmaM = Math.max(14.0, spec.usesUpperAtlasFields ? meta.highSigmaM : meta.midSigmaM);
  const albedo = spec.albedoOverride ?? meta.albedoMid;

  // 0: geom
  out[offset + 0] = input.altitudeMetres;
  out[offset + 1] = input.coverage;
  out[offset + 2] = input.density;
  out[offset + 3] = CLOUD_SHELL_KERNEL_ID[spec.kernel];
  // 1: scale
  out[offset + 4] = invPeriod;
  out[offset + 5] = invMacroPeriod;
  out[offset + 6] = flags;
  out[offset + 7] = texSlot;
  // 2: phaseMerc
  out[offset + 8] = uMerc;
  out[offset + 9] = vMerc;
  out[offset + 10] = input.obsSecLat;
  out[offset + 11] = spec.curlAmpScale;
  // 3: macroMerc
  out[offset + 12] = uMacro;
  out[offset + 13] = vMacro;
  out[offset + 14] = spec.macroGrid[0];
  out[offset + 15] = spec.macroGrid[1];
  // 4: polarPhase
  out[offset + 16] = uPolar;
  out[offset + 17] = vPolar;
  out[offset + 18] = uMacroPolar;
  out[offset + 19] = vMacroPolar;
  // 5: optics
  out[offset + 20] = tauScaleA;
  out[offset + 21] = tauScaleB;
  out[offset + 22] = tauScaleC;
  out[offset + 23] = layerGain;
  // 6: vertical
  out[offset + 24] = sigmaM;
  out[offset + 25] = spec.shearMetres;
  out[offset + 26] = spec.minJetCurlMetres;
  out[offset + 27] = spec.channel;
  // 7: macroCtrl
  out[offset + 28] = spec.macroSeed;
  out[offset + 29] = spec.bankFloorCut;
  out[offset + 30] = spec.softMu;
  out[offset + 31] = spec.maxAirMass;
  // 8: veilCtrl
  out[offset + 32] = spec.veilTauCut;
  out[offset + 33] = spec.veilTauScale;
  out[offset + 34] = spec.grazingDamp;
  out[offset + 35] = spec.haloStrength;
  // 9: phaseFn
  out[offset + 36] = meta.phaseG;
  out[offset + 37] = meta.phaseG2;
  out[offset + 38] = meta.phaseBlend;
  out[offset + 39] = meta.shadowWeight;
  // 10: ms
  out[offset + 40] = meta.msContrib;
  out[offset + 41] = meta.msOcc;
  out[offset + 42] = meta.msEcc;
  out[offset + 43] = albedo;
  // 11: morph (shapeErosion, detailErosion, curlStrengthM, powderStrength)
  out[offset + 44] = 0.0;
  out[offset + 45] = input.detailErosion;
  out[offset + 46] = 160.0;
  out[offset + 47] = 0.72;
  // 12: lightGain (msGain, skyGain, gndGain, duskChromaWeight)
  out[offset + 48] = 1.0;
  out[offset + 49] = 1.0;
  out[offset + 50] = 0.9;
  out[offset + 51] = spec.duskChromaWeight;
  // 13: sunGain
  out[offset + 52] = spec.directGainNight;
  out[offset + 53] = spec.directGainDay;
  out[offset + 54] = spec.reliefShadeLo;
  out[offset + 55] = spec.reliefShadeHi;
  // 14: sunDusk
  out[offset + 56] = spec.sunDuskTint[0];
  out[offset + 57] = spec.sunDuskTint[1];
  out[offset + 58] = spec.sunDuskTint[2];
  out[offset + 59] = spec.reliefTauMax;
  // 15: sunDay
  out[offset + 60] = spec.sunDayTint[0];
  out[offset + 61] = spec.sunDayTint[1];
  out[offset + 62] = spec.sunDayTint[2];
  out[offset + 63] = spec.selfOccRate;
  // 16: skyDusk
  out[offset + 64] = spec.skyDuskTint[0];
  out[offset + 65] = spec.skyDuskTint[1];
  out[offset + 66] = spec.skyDuskTint[2];
  out[offset + 67] = spec.skyVisFloor;
  // 17: skyDay
  out[offset + 68] = spec.skyDayTint[0];
  out[offset + 69] = spec.skyDayTint[1];
  out[offset + 70] = spec.skyDayTint[2];
  out[offset + 71] = spec.bounceVis;
  // 18: moonCtrl
  out[offset + 72] = spec.moonGain;
  out[offset + 73] = spec.moonSkyGain;
  out[offset + 74] = spec.band === 'mid' ? 1.0 : 2.0;
  out[offset + 75] = spec.skyGain;
  // 19: flowBasis
  out[offset + 76] = cosYaw;
  out[offset + 77] = sinYaw;
  out[offset + 78] = 0.0;
  out[offset + 79] = 0.0;
  return true;
}

/** Zero-allocation uniform workspace for mid/high curved-shell clouds. */
export class CloudHighShellUniforms {
  readonly data = new Float32Array(CLOUD_HIGH_SHELL_UNIFORM_FLOATS);
  private _summary: CloudHighShellPackSummary = {
    anyActive: false,
    activeCount: 0,
    minShellBotMetres: 1e9,
    maxShellTopMetres: 0,
  };

  get summary(): CloudHighShellPackSummary {
    return this._summary;
  }

  capture(input: CloudHighShellPackInput): CloudHighShellPackSummary {
    const { displayView, resolved, configuration, east, north, altitudeMetres, simTimeSec } = input;
    const rBotM = resolved.km.bottomRadius * 1000.0;
    const pos = displayView.positionWC;
    const obsR = Math.hypot(pos.x, pos.y, pos.z) || rBotM;
    const surfScale = rBotM / obsR;
    const baseSurfX = pos.x * surfScale;
    const baseSurfY = pos.y * surfScale;
    const obsSinLat = Math.max(-0.999999, Math.min(0.999999, pos.z / obsR));
    const obsLat = Math.asin(obsSinLat);
    const obsCosLat = Math.max(0.12, Math.cos(obsLat));
    const obsSecLat = 1.0 / obsCosLat;
    const obsTanLatOverR = Math.max(-3.0, Math.min(3.0, Math.tan(obsLat))) / Math.max(1.0, rBotM);
    const obsLon = Math.atan2(pos.y, pos.x);
    const mercE = rBotM * obsLon;
    const mercS = -rBotM * Math.asinh(Math.tan(obsLat));

    // Advect mid/high shells smoothly along upper-level Ekman-veered wind in Float64.
    const degToRad = Math.PI / 180.0;
    const windRad = configuration.windAzimuthDeg * degToRad;
    const hemiSign = obsLat >= 0 ? 1.0 : -1.0;
    const lowYawRad = -(configuration.windAzimuthDeg - 67.4) * degToRad;
    const midYawRad = lowYawRad - hemiSign * 14.0 * degToRad;
    const highYawRad = lowYawRad - hemiSign * 28.0 * degToRad;

    const baseWindDistM = configuration.windSpeedMetresPerSecond * simTimeSec;
    const midSpec = midCloudSpecies[configuration.midLayer.type];
    const highSpec = highCloudSpecies[configuration.highLayer.type];
    const midDist = baseWindDistM * (0.65 + midSpec.driftFactor * 0.85);
    const highDist = baseWindDistM * (0.95 + highSpec.driftFactor * 1.15);

    const midWindRad = windRad + hemiSign * 14.0 * degToRad;
    const highWindRad = windRad + hemiSign * 28.0 * degToRad;
    const midDriftE = Math.sin(midWindRad) * midDist;
    const midDriftN = Math.cos(midWindRad) * midDist;
    const highDriftE = Math.sin(highWindRad) * highDist;
    const highDriftN = Math.cos(highWindRad) * highDist;

    const midDriftX = east[0] * midDriftE + north[0] * midDriftN;
    const midDriftY = east[1] * midDriftE + north[1] * midDriftN;
    const highDriftX = east[0] * highDriftE + north[0] * highDriftN;
    const highDriftY = east[1] * highDriftE + north[1] * highDriftN;

    const d = this.data;
    const midActive = packShellSlot(d, CLOUD_HIGH_SHELL_HEADER_FLOATS, {
      enabled: configuration.enabled && configuration.midLayer.enabled,
      spec: midSpec,
      texSlot: input.midReadySlot,
      altitudeMetres: configuration.midLayer.altitudeMetres,
      coverage: configuration.midLayer.coverage,
      density: configuration.midLayer.density,
      periodMetres: configuration.midLayer.periodMetres,
      companionPeriodMetres: 0,
      detailErosion: configuration.detailStrength,
      mercE,
      mercS,
      obsSecLat,
      baseSurfX,
      baseSurfY,
      driftE: midDriftE,
      driftS: -midDriftN,
      driftX: midDriftX,
      driftY: midDriftY,
      cosYaw: Math.cos(midYawRad),
      sinYaw: Math.sin(midYawRad),
    });

    const highActive = packShellSlot(d, CLOUD_HIGH_SHELL_HEADER_FLOATS + CLOUD_SHELL_UNIFORM_FLOATS, {
      enabled: configuration.enabled && configuration.highLayer.enabled,
      spec: highSpec,
      texSlot: input.highReadySlot,
      altitudeMetres: configuration.highLayer.altitudeMetres,
      coverage: configuration.highLayer.coverage,
      density: configuration.highLayer.density,
      periodMetres: configuration.highLayer.periodMetres,
      companionPeriodMetres: configuration.midLayer.periodMetres,
      detailErosion: configuration.detailStrength,
      mercE,
      mercS,
      obsSecLat,
      baseSurfX,
      baseSurfY,
      driftE: highDriftE,
      driftS: -highDriftN,
      driftX: highDriftX,
      driftY: highDriftY,
      cosYaw: Math.cos(highYawRad),
      sinYaw: Math.sin(highYawRad),
    });

    let minShellBotM = 1e9;
    let maxShellTopM = 0.0;
    if (midActive) {
      const halfM = cloudShellBandHalfThicknessMetres(midSpec);
      minShellBotM = Math.min(minShellBotM, Math.max(400.0, configuration.midLayer.altitudeMetres - halfM));
      maxShellTopM = Math.max(maxShellTopM, configuration.midLayer.altitudeMetres + halfM);
    }
    if (highActive) {
      const halfM = cloudShellBandHalfThicknessMetres(highSpec);
      minShellBotM = Math.min(minShellBotM, Math.max(400.0, configuration.highLayer.altitudeMetres - halfM));
      maxShellTopM = Math.max(maxShellTopM, configuration.highLayer.altitudeMetres + halfM);
    }

    const activeCount = (midActive ? 1 : 0) + (highActive ? 1 : 0);
    const anyActive = activeCount > 0;
    const shellW = Math.max(1, input.shellWidth);
    const shellH = Math.max(1, input.shellHeight);
    // `cloudHighShells.wgsl` derives exact angular pixel pitch from `shellViewport.w`, so pixelStride stays 1.0.
    const pixelStride = 1.0;

    // Header vec4f[0]: shellFlags = (anyActive, activeCount, lowLayerEnabled, shaderTier)
    d[0] = anyActive ? 1.0 : 0.0;
    d[1] = activeCount;
    d[2] = configuration.lowLayerEnabled ? 1.0 : 0.0;
    d[3] = input.shaderTier;
    // Header vec4f[1]: earthGeo = (obsTanLatOverR, obsSecLat, pixelStride, camAltM)
    d[4] = obsTanLatOverR;
    d[5] = obsSecLat;
    d[6] = pixelStride;
    d[7] = altitudeMetres;
    // Header vec4f[2]: shellBounds = (minShellBotM, maxShellTopM, lowBaseAltM, lowTopAltM)
    d[8] = minShellBotM;
    d[9] = maxShellTopM;
    d[10] = configuration.baseAltitudeMetres;
    d[11] = configuration.baseAltitudeMetres + configuration.layerDepthMetres;
    // Header vec4f[3]: shellViewport = (shellW, shellH, 1/shellW, 1/shellH)
    d[12] = shellW;
    d[13] = shellH;
    d[14] = 1.0 / shellW;
    d[15] = 1.0 / shellH;
    // Header vec4f[4]: extraCtrl = (lowCoverage, 0, 0, 0)
    d[16] = configuration.coverage;
    d[17] = 0.0;
    d[18] = 0.0;
    d[19] = 0.0;

    this._summary = {
      anyActive,
      activeCount,
      minShellBotMetres: anyActive ? minShellBotM : 0,
      maxShellTopMetres: anyActive ? maxShellTopM : 0,
    };
    return this._summary;
  }
}
