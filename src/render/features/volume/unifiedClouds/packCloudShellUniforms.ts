import {
  CLOUD_SHELL_FLAG_BANK_FLOOR,
  CLOUD_SHELL_FLAG_FAR_WEATHER_BREAK,
  CLOUD_SHELL_FLAG_ICE_PHASE,
  CLOUD_SHELL_FLAG_READY,
  CLOUD_SHELL_FLAG_ROT45,
  CLOUD_SHELL_FLAG_VOLUME_MARCH,
  CLOUD_SHELL_KERNEL_ID,
  CLOUD_SHELL_UNIFORM_FLOATS,
  type CloudShellSpeciesSpec,
} from '../../../../shared/volume/CloudShellCatalog.js';

export interface CloudShellAtlasMeta {
  readonly midTauMax: number;
  readonly highTauMax: number;
  readonly uvOffsetX: number;
  readonly uvOffsetY: number;
  readonly midSigmaM: number;
  readonly highSigmaM: number;
  readonly midGain: number;
  readonly highGain: number;
  readonly phaseG: number;
  readonly phaseG2: number;
  readonly phaseBlend: number;
  readonly msContrib: number;
  readonly msOcc: number;
  readonly msEcc: number;
  readonly shadowWeight: number;
  readonly albedoMid: number;
}

export interface CloudShellPackInput {
  readonly enabled: boolean;
  readonly spec: CloudShellSpeciesSpec;
  readonly meta: CloudShellAtlasMeta | undefined;
  readonly texSlot: 0 | 1;
  readonly altitudeMetres: number;
  readonly coverage: number;
  readonly density: number;
  readonly periodMetres: number;
  readonly shapeErosion: number;
  readonly detailErosion: number;
  readonly curlStrengthMetres: number;
  readonly powderStrength: number;
  readonly multiScatterGain: number;
  readonly skyAmbientGain: number;
  readonly groundBounceGain: number;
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
  readonly companionPeriodMetres: number;
}

function posFract64(value: number): number {
  const f = value - Math.floor(value);
  return f >= 1.0 ? 0.0 : f < 0.0 ? f + 1.0 : f;
}

/**
 * Serialize one stratified curved-shell cloud descriptor into 20 x vec4f (80 floats = 320 bytes)
 * matching `struct UcCloudShell` in `unifiedCloudCommon.wgsl`. Zero per-frame heap allocation.
 */
export function packCloudShellUniform(out: Float32Array, offset: number, input: CloudShellPackInput): void {
  const { spec, meta } = input;
  if (!input.enabled || !meta || input.coverage <= 0.002 || input.density <= 0.002) {
    out.fill(0, offset, offset + CLOUD_SHELL_UNIFORM_FLOATS);
    return;
  }

  const period = Math.max(1000.0, input.periodMetres);
  const invPeriod = 1.0 / period;
  const macroBasePeriod =
    spec.id === 'cirrusJet' && input.companionPeriodMetres > 0 ? input.companionPeriodMetres : period;
  const macroPeriod = Math.max(spec.minMacroPeriodMetres, macroBasePeriod * spec.macroPeriodMultiplier);
  const invMacroPeriod = 1.0 / macroPeriod;

  const uvOffX = spec.packedMultiChannelOptics ? 0.0 : meta.uvOffsetX;
  const uvOffY = spec.packedMultiChannelOptics ? 0.0 : meta.uvOffsetY;
  const cosYaw = input.cosYaw;
  const sinYaw = input.sinYaw;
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
  out[offset + 7] = input.texSlot;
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
  // 11: morph
  out[offset + 44] = input.shapeErosion;
  out[offset + 45] = input.detailErosion;
  out[offset + 46] = input.curlStrengthMetres;
  out[offset + 47] = input.powderStrength;
  // 12: lightGain
  out[offset + 48] = input.multiScatterGain;
  out[offset + 49] = input.skyAmbientGain;
  out[offset + 50] = input.groundBounceGain;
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
  out[offset + 74] = spec.globalBandIndex;
  out[offset + 75] = spec.skyGain;
  // 19: flowBasis / reserved: (cosYaw, sinYaw) world-locked Ekman wind-shear rotation; zw reserved for Phase B forcing.
  out[offset + 76] = cosYaw;
  out[offset + 77] = sinYaw;
  out[offset + 78] = 0.0;
  out[offset + 79] = 0.0;
}
