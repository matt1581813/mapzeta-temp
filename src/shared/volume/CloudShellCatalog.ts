/**
 * Extensible WMO stratified curved-shell mid/high cloud catalog shared across main,
 * Scene Worker, and standalone lab (zero DOM, WebGPU, or network dependencies).
 *
 * Adding a new mid-level (CM) or high-level (CH) curved-shell species only requires
 * appending a declarative {@link CloudShellSpeciesSpec} entry backed by one of the
 * five reusable WGSL kernels.
 */

export type CloudShellBand = 'mid' | 'high';

export type CloudShellKernel =
  | 'none'
  | 'synopticMixed'
  | 'volumeBank'
  | 'backlitWave'
  | 'iceVeil'
  | 'featheredPlumes';

/** Numeric kernel ABI matching `CH_KERNEL_*` constants in `cloudHighShellsDensity.wgsl`. */
export const CLOUD_SHELL_KERNEL_ID: Readonly<Record<CloudShellKernel, number>> = Object.freeze({
  none: 0,
  synopticMixed: 1,
  volumeBank: 2,
  backlitWave: 3,
  iceVeil: 4,
  featheredPlumes: 5,
});

/** Bit flags packed into `CloudShellDesc.scale.z` (matching `CH_FLAG_*` in WGSL). */
export const CLOUD_SHELL_FLAG_VOLUME_MARCH = 1 << 0;
export const CLOUD_SHELL_FLAG_ICE_PHASE = 1 << 1;
export const CLOUD_SHELL_FLAG_ROT45 = 1 << 2;
export const CLOUD_SHELL_FLAG_BANK_FLOOR = 1 << 3;
export const CLOUD_SHELL_FLAG_FAR_WEATHER_BREAK = 1 << 4;
export const CLOUD_SHELL_FLAG_READY = 1 << 5;

/** Fixed float count (20 x vec4f = 80 floats = 320 bytes) per `CloudShellDesc` uniform entry. */
export const CLOUD_SHELL_UNIFORM_FLOATS = 80;

/** Active curved-shell slot count compiled into `CloudHighShellUniforms.shells`. */
export const CLOUD_SHELL_SLOT_COUNT = 2;

export type CloudShellAtlasId =
  | 'synoptic'
  | 'altocumulusRadiatus'
  | 'altocumulusFrontal'
  | 'altocumulusUndulatus'
  | 'cirrostratusFibratus'
  | 'cirrusVertebratus';

export type CloudMidType =
  | 'synopticMid'
  | 'altocumulusRadiatus'
  | 'altocumulusFrontal'
  | 'altocumulusUndulatus';

export type CloudHighType = 'cirrusJet' | 'cirrostratusFibratus' | 'cirrusVertebratus';

export type Vec3Tuple = readonly [number, number, number];

export interface CloudShellAtlasMeta {
  readonly id: CloudShellAtlasId;
  readonly fileName: string;
  readonly width: number;
  readonly height: number;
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

/** Calibrated 2048^2 RGBA8 curved-shell atlas optical metadata (zero extra runtime manifest fetch). */
export const cloudShellAtlasCatalog: Readonly<Record<CloudShellAtlasId, CloudShellAtlasMeta>> = Object.freeze({
  synoptic: Object.freeze({
    id: 'synoptic',
    fileName: 'ue59_synoptic_2048.png',
    width: 2048,
    height: 2048,
    midTauMax: 1.447695,
    highTauMax: 0.31218,
    uvOffsetX: 0.44,
    uvOffsetY: 1.516,
    midSigmaM: 62.0,
    highSigmaM: 44.0,
    midGain: 1.12,
    highGain: 0.92,
    phaseG: 0.56,
    phaseG2: -0.16,
    phaseBlend: 0.2,
    msContrib: 0.54,
    msOcc: 0.44,
    msEcc: 0.54,
    shadowWeight: 0.92,
    albedoMid: 0.985,
  }),
  altocumulusRadiatus: Object.freeze({
    id: 'altocumulusRadiatus',
    fileName: 'ue59_sea_2048.png',
    width: 2048,
    height: 2048,
    midTauMax: 1.447695,
    highTauMax: 0.65,
    uvOffsetX: 0.0,
    uvOffsetY: 0.34,
    midSigmaM: 74.0,
    highSigmaM: 50.0,
    midGain: 1.18,
    highGain: 0.86,
    phaseG: 0.58,
    phaseG2: -0.18,
    phaseBlend: 0.22,
    msContrib: 0.56,
    msOcc: 0.44,
    msEcc: 0.55,
    shadowWeight: 1.0,
    albedoMid: 0.985,
  }),
  altocumulusFrontal: Object.freeze({
    id: 'altocumulusFrontal',
    fileName: 'ue59_bank_2048.png',
    width: 2048,
    height: 2048,
    midTauMax: 0.44,
    highTauMax: 0.0,
    uvOffsetX: 0.0,
    uvOffsetY: 0.0,
    midSigmaM: 48.0,
    highSigmaM: 18.0,
    midGain: 1.0,
    highGain: 0.0,
    phaseG: 0.35,
    phaseG2: -0.15,
    phaseBlend: 0.12,
    msContrib: 0.5,
    msOcc: 0.5,
    msEcc: 0.5,
    shadowWeight: 1.0,
    albedoMid: 0.985,
  }),
  altocumulusUndulatus: Object.freeze({
    id: 'altocumulusUndulatus',
    fileName: 'ue59_wave_2048.png',
    width: 2048,
    height: 2048,
    midTauMax: 1.516,
    highTauMax: 0.0,
    uvOffsetX: 0.0625,
    uvOffsetY: 0.5,
    midSigmaM: 14.0,
    highSigmaM: 12.0,
    midGain: 1.0,
    highGain: 0.0,
    phaseG: 0.28,
    phaseG2: -0.15,
    phaseBlend: 0.12,
    msContrib: 0.55,
    msOcc: 0.4,
    msEcc: 0.5,
    shadowWeight: 0.0,
    albedoMid: 0.985,
  }),
  cirrostratusFibratus: Object.freeze({
    id: 'cirrostratusFibratus',
    fileName: 'ue59_veil_2048.png',
    width: 2048,
    height: 2048,
    midTauMax: 0.0,
    highTauMax: 0.31218,
    uvOffsetX: 0.0,
    uvOffsetY: 0.18,
    midSigmaM: 7.2,
    highSigmaM: 7.2,
    midGain: 0.0,
    highGain: 0.8,
    phaseG: 0.4,
    phaseG2: -0.15,
    phaseBlend: 0.12,
    msContrib: 0.5,
    msOcc: 0.5,
    msEcc: 0.5,
    shadowWeight: 0.35,
    albedoMid: 0.992,
  }),
  cirrusVertebratus: Object.freeze({
    id: 'cirrusVertebratus',
    fileName: 'ue59_cirrus_2048.png',
    width: 2048,
    height: 2048,
    midTauMax: 0.36,
    highTauMax: 0.052,
    uvOffsetX: 0.32,
    uvOffsetY: 0.0,
    midSigmaM: 22.0,
    highSigmaM: 18.0,
    midGain: 1.0,
    highGain: 1.0,
    phaseG: 0.62,
    phaseG2: -0.18,
    phaseBlend: 0.16,
    msContrib: 0.58,
    msOcc: 0.45,
    msEcc: 0.52,
    shadowWeight: 0.25,
    albedoMid: 0.992,
  }),
});

export interface CloudShellSpeciesSpec<TId extends string = string> {
  readonly id: TId;
  readonly band: CloudShellBand;
  readonly label: string;
  readonly shortLabel: string;
  readonly wmoCode: string;
  readonly description: string;
  readonly atlasId: CloudShellAtlasId;
  readonly kernel: Exclude<CloudShellKernel, 'none'>;
  readonly channel: 0 | 1 | 2 | 3;
  readonly usesUpperAtlasFields: boolean;
  readonly packedMultiChannelOptics: boolean;
  readonly defaultAltitudeMetres: number;
  readonly defaultCoverage: number;
  readonly defaultDensity: number;
  readonly defaultPeriodMetres: number;
  readonly macroPeriodMultiplier: number;
  readonly minMacroPeriodMetres: number;
  readonly macroGrid: readonly [number, number];
  readonly macroSeed: number;
  readonly macroUvOffset: readonly [number, number];
  readonly driftFactor: number;
  readonly isVolumeMarch: boolean;
  readonly isIcePhase: boolean;
  readonly rot45: boolean;
  readonly applyBankFloor: boolean;
  readonly bankFloorCut: number;
  readonly farWeatherBreak: boolean;
  readonly minJetCurlMetres: number;
  readonly shearMetres: number;
  readonly curlAmpScale: number;
  readonly softMu: number;
  readonly maxAirMass: number;
  readonly veilTauCut: number;
  readonly veilTauScale: number;
  readonly grazingDamp: number;
  readonly haloStrength: number;
  readonly duskChromaWeight: number;
  readonly directGainNight: number;
  readonly directGainDay: number;
  readonly reliefShadeLo: number;
  readonly reliefShadeHi: number;
  readonly reliefTauMax: number;
  readonly sunDuskTint: Vec3Tuple;
  readonly sunDayTint: Vec3Tuple;
  readonly skyDuskTint: Vec3Tuple;
  readonly skyDayTint: Vec3Tuple;
  readonly skyGain: number;
  readonly selfOccRate: number;
  readonly skyVisFloor: number;
  readonly bounceVis: number;
  readonly moonGain: number;
  readonly moonSkyGain: number;
  readonly albedoOverride: number | null;
}

export const midCloudSpecies: Readonly<Record<CloudMidType, CloudShellSpeciesSpec<CloudMidType>>> =
  Object.freeze({
    synopticMid: Object.freeze({
      id: 'synopticMid',
      band: 'mid',
      label: '锋面综合中云 (推荐)',
      shortLabel: '综合中云',
      wmoCode: 'CM=7 / Sc-Ac',
      description: '单图 R/G/B 三通道按锋面位置连续混合放射状高积云、锋面云墙与重力波包。',
      atlasId: 'synoptic',
      kernel: 'synopticMixed',
      channel: 0,
      usesUpperAtlasFields: false,
      packedMultiChannelOptics: true,
      defaultAltitudeMetres: 5400,
      defaultCoverage: 0.42,
      defaultDensity: 0.92,
      defaultPeriodMetres: 45000,
      macroPeriodMultiplier: 4.6,
      minMacroPeriodMetres: 220000,
      macroGrid: Object.freeze([3, 4] as const),
      macroSeed: 3.1,
      macroUvOffset: Object.freeze([0, 0] as const),
      driftFactor: 0.62,
      isVolumeMarch: true,
      isIcePhase: false,
      rot45: false,
      applyBankFloor: false,
      bankFloorCut: 0.38,
      farWeatherBreak: false,
      minJetCurlMetres: 135,
      shearMetres: 26,
      curlAmpScale: 0.34,
      softMu: 0.009,
      maxAirMass: 6.8,
      veilTauCut: 0.0,
      veilTauScale: 1.0,
      grazingDamp: 1.0,
      haloStrength: 0.0,
      duskChromaWeight: 1.0,
      directGainNight: 4.85,
      directGainDay: 5.75,
      reliefShadeLo: 1.14,
      reliefShadeHi: 0.72,
      reliefTauMax: 0.42,
      sunDuskTint: Object.freeze([1.05, 0.94, 0.86] as const),
      sunDayTint: Object.freeze([0.96, 0.99, 1.06] as const),
      skyDuskTint: Object.freeze([0.76, 0.84, 1.14] as const),
      skyDayTint: Object.freeze([0.82, 0.92, 1.16] as const),
      skyGain: 0.58,
      selfOccRate: 0.42,
      skyVisFloor: 0.56,
      bounceVis: 0.78,
      moonGain: 5.5,
      moonSkyGain: 0.84,
      albedoOverride: null,
    }),
    altocumulusRadiatus: Object.freeze({
      id: 'altocumulusRadiatus',
      band: 'mid',
      label: '放射状高积云',
      shortLabel: '放射高积',
      wmoCode: 'Ac radiatus',
      description: '5.2 km 顺急流铺展的平行风梳状高积云带，透视下向地平线自然辐合。',
      atlasId: 'altocumulusRadiatus',
      kernel: 'volumeBank',
      channel: 0,
      usesUpperAtlasFields: false,
      packedMultiChannelOptics: false,
      defaultAltitudeMetres: 5200,
      defaultCoverage: 0.62,
      defaultDensity: 1.0,
      defaultPeriodMetres: 46000,
      macroPeriodMultiplier: 4.5,
      minMacroPeriodMetres: 210000,
      macroGrid: Object.freeze([3, 4] as const),
      macroSeed: 14.9,
      macroUvOffset: Object.freeze([0, 0] as const),
      driftFactor: 0.62,
      isVolumeMarch: true,
      isIcePhase: false,
      rot45: false,
      applyBankFloor: false,
      bankFloorCut: 0.0,
      farWeatherBreak: false,
      minJetCurlMetres: 0,
      shearMetres: 0,
      curlAmpScale: 0.72,
      softMu: 0.009,
      maxAirMass: 6.8,
      veilTauCut: 0.0,
      veilTauScale: 1.0,
      grazingDamp: 1.0,
      haloStrength: 0.0,
      duskChromaWeight: 1.0,
      directGainNight: 4.55,
      directGainDay: 5.2,
      reliefShadeLo: 1.0,
      reliefShadeHi: 1.0,
      reliefTauMax: 0.4,
      sunDuskTint: Object.freeze([1.04, 0.95, 0.88] as const),
      sunDayTint: Object.freeze([0.97, 0.99, 1.04] as const),
      skyDuskTint: Object.freeze([0.78, 0.85, 1.14] as const),
      skyDayTint: Object.freeze([0.84, 0.93, 1.14] as const),
      skyGain: 0.54,
      selfOccRate: 0.4,
      skyVisFloor: 0.58,
      bounceVis: 0.76,
      moonGain: 5.4,
      moonSkyGain: 0.84,
      albedoOverride: null,
    }),
    altocumulusFrontal: Object.freeze({
      id: 'altocumulusFrontal',
      band: 'mid',
      label: '锋面层状高积云',
      shortLabel: '锋面高积',
      wmoCode: 'Ac stratiformis',
      description: '4.6 km 厚实连绵的锋面翻卷高积云墙，外缘三维羽化、云腹呈柔和冷灰蓝阴影。',
      atlasId: 'altocumulusFrontal',
      kernel: 'volumeBank',
      channel: 0,
      usesUpperAtlasFields: false,
      packedMultiChannelOptics: false,
      defaultAltitudeMetres: 4600,
      defaultCoverage: 0.68,
      defaultDensity: 1.0,
      defaultPeriodMetres: 46000,
      macroPeriodMultiplier: 3.8,
      minMacroPeriodMetres: 185000,
      macroGrid: Object.freeze([3, 4] as const),
      macroSeed: 5.7,
      macroUvOffset: Object.freeze([0, 0] as const),
      driftFactor: 0.62,
      isVolumeMarch: true,
      isIcePhase: false,
      rot45: false,
      applyBankFloor: true,
      bankFloorCut: 0.38,
      farWeatherBreak: false,
      minJetCurlMetres: 0,
      shearMetres: 0,
      curlAmpScale: 0.24,
      softMu: 0.009,
      maxAirMass: 6.8,
      veilTauCut: 0.0,
      veilTauScale: 1.0,
      grazingDamp: 1.0,
      haloStrength: 0.0,
      duskChromaWeight: 1.0,
      directGainNight: 4.65,
      directGainDay: 5.65,
      reliefShadeLo: 1.12,
      reliefShadeHi: 0.68,
      reliefTauMax: 0.34,
      sunDuskTint: Object.freeze([1.06, 0.94, 0.86] as const),
      sunDayTint: Object.freeze([0.95, 0.98, 1.07] as const),
      skyDuskTint: Object.freeze([0.74, 0.82, 1.16] as const),
      skyDayTint: Object.freeze([0.82, 0.92, 1.16] as const),
      skyGain: 0.58,
      selfOccRate: 0.42,
      skyVisFloor: 0.55,
      bounceVis: 0.78,
      moonGain: 5.2,
      moonSkyGain: 0.82,
      albedoOverride: null,
    }),
    altocumulusUndulatus: Object.freeze({
      id: 'altocumulusUndulatus',
      band: 'mid',
      label: '波状高积云',
      shortLabel: '波状高积',
      wmoCode: 'Ac undulatus',
      description: '4.8 km 大气重力波调制出的波纹高积云幕，仰视呈单调透光银缝与冷岩灰云肋。',
      atlasId: 'altocumulusUndulatus',
      kernel: 'backlitWave',
      channel: 0,
      usesUpperAtlasFields: false,
      packedMultiChannelOptics: false,
      defaultAltitudeMetres: 4800,
      defaultCoverage: 0.72,
      defaultDensity: 1.0,
      defaultPeriodMetres: 42000,
      macroPeriodMultiplier: 3.8,
      minMacroPeriodMetres: 185000,
      macroGrid: Object.freeze([3, 4] as const),
      macroSeed: 8.0,
      macroUvOffset: Object.freeze([0, 0] as const),
      driftFactor: 0.62,
      isVolumeMarch: false,
      isIcePhase: false,
      rot45: false,
      applyBankFloor: false,
      bankFloorCut: 0.0,
      farWeatherBreak: true,
      minJetCurlMetres: 0,
      shearMetres: 0,
      curlAmpScale: 0.35,
      softMu: 0.009,
      maxAirMass: 6.8,
      veilTauCut: 0.0,
      veilTauScale: 1.0,
      grazingDamp: 1.0,
      haloStrength: 0.0,
      duskChromaWeight: 1.0,
      directGainNight: 3.9,
      directGainDay: 4.2,
      reliefShadeLo: 1.0,
      reliefShadeHi: 1.0,
      reliefTauMax: 0.4,
      sunDuskTint: Object.freeze([1.01, 0.98, 0.95] as const),
      sunDayTint: Object.freeze([0.97, 0.99, 1.04] as const),
      skyDuskTint: Object.freeze([0.86, 0.91, 1.06] as const),
      skyDayTint: Object.freeze([0.84, 0.92, 1.08] as const),
      skyGain: 0.36,
      selfOccRate: 0.68,
      skyVisFloor: 0.44,
      bounceVis: 0.55,
      moonGain: 5.6,
      moonSkyGain: 0.86,
      albedoOverride: null,
    }),
  });

export const highCloudSpecies: Readonly<Record<CloudHighType, CloudShellSpeciesSpec<CloudHighType>>> =
  Object.freeze({
    cirrusJet: Object.freeze({
      id: 'cirrusJet',
      band: 'high',
      label: '急流丝缕卷云 (推荐)',
      shortLabel: '急流卷云',
      wmoCode: 'Ci fibratus',
      description: '9.4 km 对流层顶高空急流冰晶卷云，带 45° Ekman 顺转与下曳尾幡，可与任意中云自由混搭。',
      atlasId: 'synoptic',
      kernel: 'iceVeil',
      channel: 3,
      usesUpperAtlasFields: true,
      packedMultiChannelOptics: true,
      defaultAltitudeMetres: 9400,
      defaultCoverage: 0.52,
      defaultDensity: 0.95,
      defaultPeriodMetres: 50000,
      macroPeriodMultiplier: 4.6,
      minMacroPeriodMetres: 220000,
      macroGrid: Object.freeze([3, 3] as const),
      macroSeed: 11.7,
      macroUvOffset: Object.freeze([0.31, 0.19] as const),
      driftFactor: 1.0,
      isVolumeMarch: true,
      isIcePhase: true,
      rot45: true,
      applyBankFloor: false,
      bankFloorCut: 0.2,
      farWeatherBreak: false,
      minJetCurlMetres: 135,
      shearMetres: 145,
      curlAmpScale: 0.85,
      softMu: 0.012,
      maxAirMass: 6.8,
      veilTauCut: 0.0,
      veilTauScale: 1.0,
      grazingDamp: 0.4,
      haloStrength: 0.11,
      duskChromaWeight: 0.55,
      directGainNight: 6.85,
      directGainDay: 8.35,
      reliefShadeLo: 1.02,
      reliefShadeHi: 1.48,
      reliefTauMax: 0.22,
      sunDuskTint: Object.freeze([1.08, 0.94, 0.84] as const),
      sunDayTint: Object.freeze([0.95, 0.99, 1.08] as const),
      skyDuskTint: Object.freeze([0.84, 0.90, 1.12] as const),
      skyDayTint: Object.freeze([0.84, 0.95, 1.16] as const),
      skyGain: 0.78,
      selfOccRate: 0.38,
      skyVisFloor: 0.62,
      bounceVis: 0.65,
      moonGain: 9.4,
      moonSkyGain: 1.12,
      albedoOverride: 0.992,
    }),
    cirrostratusFibratus: Object.freeze({
      id: 'cirrostratusFibratus',
      band: 'high',
      label: '毛卷层云薄幕',
      shortLabel: '毛卷层云',
      wmoCode: 'Cs fibratus',
      description: '8.2 km 细腻半透明珠光冰晶薄幕，高空广布柔散日光并自然滤柔下层积云明暗。',
      atlasId: 'cirrostratusFibratus',
      kernel: 'iceVeil',
      channel: 1,
      usesUpperAtlasFields: true,
      packedMultiChannelOptics: false,
      defaultAltitudeMetres: 8200,
      defaultCoverage: 0.64,
      defaultDensity: 1.0,
      defaultPeriodMetres: 48000,
      macroPeriodMultiplier: 3.8,
      minMacroPeriodMetres: 185000,
      macroGrid: Object.freeze([3, 3] as const),
      macroSeed: 7.3,
      macroUvOffset: Object.freeze([0, 0] as const),
      driftFactor: 1.0,
      isVolumeMarch: false,
      isIcePhase: true,
      rot45: false,
      applyBankFloor: false,
      bankFloorCut: 0.0,
      farWeatherBreak: true,
      minJetCurlMetres: 0,
      shearMetres: 0,
      curlAmpScale: 0.72,
      softMu: 0.075,
      maxAirMass: 2.45,
      veilTauCut: 0.024,
      veilTauScale: 0.56,
      grazingDamp: 0.4,
      haloStrength: 0.07,
      duskChromaWeight: 0.55,
      directGainNight: 6.85,
      directGainDay: 8.35,
      reliefShadeLo: 1.02,
      reliefShadeHi: 1.48,
      reliefTauMax: 0.22,
      sunDuskTint: Object.freeze([1.08, 0.94, 0.84] as const),
      sunDayTint: Object.freeze([0.95, 0.99, 1.08] as const),
      skyDuskTint: Object.freeze([0.84, 0.90, 1.12] as const),
      skyDayTint: Object.freeze([0.84, 0.95, 1.16] as const),
      skyGain: 0.78,
      selfOccRate: 0.38,
      skyVisFloor: 0.62,
      bounceVis: 0.65,
      moonGain: 9.4,
      moonSkyGain: 1.12,
      albedoOverride: 0.992,
    }),
    cirrusVertebratus: Object.freeze({
      id: 'cirrusVertebratus',
      band: 'high',
      label: '羽状毛卷云 · 鱼骨卷云',
      shortLabel: '羽状卷云',
      wmoCode: 'Ci vertebratus',
      description: '10.2 km 按冰面过饱和度 RHi 生长的主/次羽状卷云与下风雾状卷层云薄纱。',
      atlasId: 'cirrusVertebratus',
      kernel: 'featheredPlumes',
      channel: 0,
      usesUpperAtlasFields: true,
      packedMultiChannelOptics: true,
      defaultAltitudeMetres: 10200,
      defaultCoverage: 0.58,
      defaultDensity: 1.0,
      defaultPeriodMetres: 54000,
      macroPeriodMultiplier: 3.8,
      minMacroPeriodMetres: 185000,
      macroGrid: Object.freeze([3, 3] as const),
      macroSeed: 19.5,
      macroUvOffset: Object.freeze([0, 0] as const),
      driftFactor: 1.0,
      isVolumeMarch: false,
      isIcePhase: true,
      rot45: false,
      applyBankFloor: false,
      bankFloorCut: 0.0,
      farWeatherBreak: false,
      minJetCurlMetres: 32,
      shearMetres: 0,
      curlAmpScale: 0.16,
      softMu: 0.068,
      maxAirMass: 2.35,
      veilTauCut: 0.0,
      veilTauScale: 0.78,
      grazingDamp: 0.4,
      haloStrength: 0.11,
      duskChromaWeight: 0.55,
      directGainNight: 6.8,
      directGainDay: 8.2,
      reliefShadeLo: 1.08,
      reliefShadeHi: 1.42,
      reliefTauMax: 0.28,
      sunDuskTint: Object.freeze([1.08, 0.94, 0.84] as const),
      sunDayTint: Object.freeze([0.95, 0.99, 1.08] as const),
      skyDuskTint: Object.freeze([0.84, 0.90, 1.12] as const),
      skyDayTint: Object.freeze([0.84, 0.95, 1.16] as const),
      skyGain: 0.78,
      selfOccRate: 0.38,
      skyVisFloor: 0.62,
      bounceVis: 0.65,
      moonGain: 9.4,
      moonSkyGain: 1.12,
      albedoOverride: 0.992,
    }),
  });

export const midCloudSpeciesList: readonly CloudShellSpeciesSpec<CloudMidType>[] = Object.freeze(
  Object.values(midCloudSpecies)
);

export const highCloudSpeciesList: readonly CloudShellSpeciesSpec<CloudHighType>[] = Object.freeze(
  Object.values(highCloudSpecies)
);

export function isMidCloudType(value: unknown): value is CloudMidType {
  return (
    value === 'synopticMid' ||
    value === 'altocumulusRadiatus' ||
    value === 'altocumulusFrontal' ||
    value === 'altocumulusUndulatus'
  );
}

export function isHighCloudType(value: unknown): value is CloudHighType {
  return value === 'cirrusJet' || value === 'cirrostratusFibratus' || value === 'cirrusVertebratus';
}

/** Physical volumetric half-thickness (metres) per WMO mid/high species; matches WGSL `chBandHalfThickM`. */
export function cloudShellBandHalfThicknessMetres(spec: CloudShellSpeciesSpec): number {
  const meta = cloudShellAtlasCatalog[spec.atlasId];
  if (spec.isIcePhase) {
    return spec.kernel === 'featheredPlumes' ? 1050 : 920;
  }
  if (spec.kernel === 'backlitWave') {
    return 680;
  }
  const sigmaM = Math.max(14, spec.usesUpperAtlasFields ? meta.highSigmaM : meta.midSigmaM);
  return Math.max(820, Math.min(960, sigmaM * 14));
}
