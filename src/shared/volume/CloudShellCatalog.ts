/**
 * Extensible WMO stratified curved-shell cloud catalog shared across main, Scene Worker,
 * and UnifiedCloudRenderer (zero DOM, WebGPU, or network dependencies).
 *
 * Adding a new mid-level (CM) or high-level (CH) curved-shell species only requires appending a
 * declarative {@link CloudShellSpeciesSpec} entry backed by one of the reusable WGSL kernels.
 */

export type CloudShellBand = 'mid' | 'high';

export type CloudShellKernel =
  | 'none'
  | 'synopticMixed'
  | 'volumeBank'
  | 'backlitWave'
  | 'iceVeil'
  | 'featheredPlumes';

/** Numeric kernel ABI matching `UC_SHELL_KERNEL_*` constants in `unifiedCloudCommon.wgsl`. */
export const CLOUD_SHELL_KERNEL_ID: Readonly<Record<CloudShellKernel, number>> = Object.freeze({
  none: 0,
  synopticMixed: 1,
  volumeBank: 2,
  backlitWave: 3,
  iceVeil: 4,
  featheredPlumes: 5,
});

/** Bit flags packed into `UcCloudShell.scale.z` (matching `UC_SHELL_FLAG_*` in WGSL). */
export const CLOUD_SHELL_FLAG_VOLUME_MARCH = 1 << 0;
export const CLOUD_SHELL_FLAG_ICE_PHASE = 1 << 1;
export const CLOUD_SHELL_FLAG_ROT45 = 1 << 2;
export const CLOUD_SHELL_FLAG_BANK_FLOOR = 1 << 3;
export const CLOUD_SHELL_FLAG_FAR_WEATHER_BREAK = 1 << 4;
export const CLOUD_SHELL_FLAG_READY = 1 << 5;

/** Fixed float count (20 x vec4f = 80 floats = 320 bytes) per `UcCloudShell` uniform entry. */
export const CLOUD_SHELL_UNIFORM_FLOATS = 80;

/** Active curved-shell slot count compiled into `UnifiedCloudUniforms.shells`. */
export const CLOUD_SHELL_SLOT_COUNT = 2;

export type CloudShellAtlasId =
  | 'synoptic'
  | 'altocumulusRadiatus'
  | 'altocumulusFrontal'
  | 'altocumulusUndulatus'
  | 'cirrostratusFibratus'
  | 'cirrusVertebratus';

export type UnifiedCloudMidType =
  | 'synopticMid'
  | 'altocumulusRadiatus'
  | 'altocumulusFrontal'
  | 'altocumulusUndulatus';

export type UnifiedCloudHighType = 'cirrusJet' | 'cirrostratusFibratus' | 'cirrusVertebratus';

/** Legacy combined pack selector retained solely for backwards-compatible callers. */
export type UnifiedCloudHighPack = CloudShellAtlasId;

export type Vec3Tuple = readonly [number, number, number];

export interface CloudShellSpeciesSpec<TId extends string = string> {
  readonly id: TId;
  readonly band: CloudShellBand;
  readonly label: string;
  readonly shortLabel: string;
  readonly wmoCode: string;
  readonly description: string;
  readonly atlasId: CloudShellAtlasId;
  readonly kernel: Exclude<CloudShellKernel, 'none'>;
  /** Source RGBA channel [0..3] used by single-channel kernels (`volumeBank`, `backlitWave`, `iceVeil`). */
  readonly channel: 0 | 1 | 2 | 3;
  /** Read `highTauMax`/`highSigmaM`/`highGain` from atlas metadata instead of `mid*` fields. */
  readonly usesUpperAtlasFields: boolean;
  /** Whether the backing atlas stores extra optical-depth scales in `uvOffsetX/Y` instead of UV phase bias. */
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
  /** Cloud vertical relief shading envelope (lo when sunlit crest/thin, hi when thick shaded underside). */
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
  /** Target channel index in the global multi-layer cloud state (1 = mid CM, 2 = high CH). */
  readonly globalBandIndex: 1 | 2;
}

export const midCloudSpecies: Readonly<Record<UnifiedCloudMidType, CloudShellSpeciesSpec<UnifiedCloudMidType>>> =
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
      defaultCoverage: 0.62,
      defaultDensity: 1.0,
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
      curlAmpScale: 1.0,
      softMu: 0.009,
      maxAirMass: 6.8,
      veilTauCut: 0.0,
      veilTauScale: 1.0,
      grazingDamp: 1.0,
      haloStrength: 0.0,
      duskChromaWeight: 1.0,
      directGainNight: 6.55,
      directGainDay: 6.55,
      reliefShadeLo: 1.14,
      reliefShadeHi: 0.74,
      reliefTauMax: 0.42,
      sunDuskTint: Object.freeze([1.04, 0.95, 0.9] as const),
      sunDayTint: Object.freeze([0.91, 0.97, 1.14] as const),
      skyDuskTint: Object.freeze([0.96, 0.88, 0.9] as const),
      skyDayTint: Object.freeze([0.64, 0.86, 1.38] as const),
      skyGain: 0.66,
      selfOccRate: 0.38,
      skyVisFloor: 0.62,
      bounceVis: 0.75,
      moonGain: 7.8,
      moonSkyGain: 0.92,
      albedoOverride: null,
      globalBandIndex: 1,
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
      directGainNight: 5.45,
      directGainDay: 5.45,
      reliefShadeLo: 1.0,
      reliefShadeHi: 1.0,
      reliefTauMax: 0.4,
      sunDuskTint: Object.freeze([1.0, 1.0, 1.0] as const),
      sunDayTint: Object.freeze([0.96, 0.99, 1.05] as const),
      skyDuskTint: Object.freeze([1.0, 0.92, 0.88] as const),
      skyDayTint: Object.freeze([0.68, 0.88, 1.32] as const),
      skyGain: 0.56,
      selfOccRate: 0.38,
      skyVisFloor: 0.62,
      bounceVis: 0.75,
      moonGain: 7.8,
      moonSkyGain: 0.92,
      albedoOverride: null,
      globalBandIndex: 1,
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
      curlAmpScale: 0.72,
      softMu: 0.009,
      maxAirMass: 6.8,
      veilTauCut: 0.0,
      veilTauScale: 1.0,
      grazingDamp: 1.0,
      haloStrength: 0.0,
      duskChromaWeight: 1.0,
      directGainNight: 6.0,
      directGainDay: 6.55,
      reliefShadeLo: 1.12,
      reliefShadeHi: 0.72,
      reliefTauMax: 0.34,
      sunDuskTint: Object.freeze([1.0, 1.0, 1.0] as const),
      sunDayTint: Object.freeze([0.89, 0.96, 1.15] as const),
      skyDuskTint: Object.freeze([1.0, 0.92, 0.88] as const),
      skyDayTint: Object.freeze([0.64, 0.86, 1.38] as const),
      skyGain: 0.7,
      selfOccRate: 0.38,
      skyVisFloor: 0.62,
      bounceVis: 0.75,
      moonGain: 7.8,
      moonSkyGain: 0.92,
      albedoOverride: null,
      globalBandIndex: 1,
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
      directGainNight: 4.2,
      directGainDay: 4.2,
      reliefShadeLo: 1.0,
      reliefShadeHi: 1.0,
      reliefTauMax: 0.4,
      sunDuskTint: Object.freeze([1.0, 1.0, 1.0] as const),
      sunDayTint: Object.freeze([0.96, 0.99, 1.05] as const),
      skyDuskTint: Object.freeze([0.72, 0.86, 1.1] as const),
      skyDayTint: Object.freeze([0.72, 0.86, 1.1] as const),
      skyGain: 0.34,
      selfOccRate: 0.72,
      skyVisFloor: 0.42,
      bounceVis: 0.35,
      moonGain: 7.8,
      moonSkyGain: 0.92,
      albedoOverride: null,
      globalBandIndex: 1,
    }),
  });

export const highCloudSpecies: Readonly<Record<UnifiedCloudHighType, CloudShellSpeciesSpec<UnifiedCloudHighType>>> =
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
      defaultCoverage: 0.66,
      defaultDensity: 1.0,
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
      directGainNight: 9.6,
      directGainDay: 9.6,
      reliefShadeLo: 1.02,
      reliefShadeHi: 1.56,
      reliefTauMax: 0.22,
      sunDuskTint: Object.freeze([1.08, 0.94, 0.88] as const),
      sunDayTint: Object.freeze([0.88, 0.97, 1.2] as const),
      skyDuskTint: Object.freeze([1.04, 0.92, 0.86] as const),
      skyDayTint: Object.freeze([0.68, 0.94, 1.44] as const),
      skyGain: 0.92,
      selfOccRate: 0.38,
      skyVisFloor: 0.62,
      bounceVis: 0.75,
      moonGain: 12.2,
      moonSkyGain: 1.35,
      albedoOverride: 0.992,
      globalBandIndex: 2,
    }),
    cirrostratusFibratus: Object.freeze({
      id: 'cirrostratusFibratus',
      band: 'high',
      label: '毛卷层云薄幕',
      shortLabel: '毛卷层云',
      wmoCode: 'Cs fibratus',
      description: '8.2 km 细腻半透明珠光冰晶薄幕，夜间满月时最适合触发 22° 六角冰晶月晕。',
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
      directGainNight: 9.6,
      directGainDay: 9.6,
      reliefShadeLo: 1.02,
      reliefShadeHi: 1.56,
      reliefTauMax: 0.22,
      sunDuskTint: Object.freeze([1.08, 0.94, 0.88] as const),
      sunDayTint: Object.freeze([0.88, 0.97, 1.2] as const),
      skyDuskTint: Object.freeze([1.04, 0.92, 0.86] as const),
      skyDayTint: Object.freeze([0.68, 0.94, 1.44] as const),
      skyGain: 0.92,
      selfOccRate: 0.38,
      skyVisFloor: 0.62,
      bounceVis: 0.75,
      moonGain: 12.2,
      moonSkyGain: 1.35,
      albedoOverride: 0.992,
      globalBandIndex: 2,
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
      directGainNight: 9.45,
      directGainDay: 9.45,
      reliefShadeLo: 1.08,
      reliefShadeHi: 1.48,
      reliefTauMax: 0.28,
      sunDuskTint: Object.freeze([1.08, 0.94, 0.88] as const),
      sunDayTint: Object.freeze([0.88, 0.97, 1.2] as const),
      skyDuskTint: Object.freeze([1.04, 0.92, 0.86] as const),
      skyDayTint: Object.freeze([0.68, 0.94, 1.44] as const),
      skyGain: 0.92,
      selfOccRate: 0.38,
      skyVisFloor: 0.62,
      bounceVis: 0.75,
      moonGain: 12.2,
      moonSkyGain: 1.35,
      albedoOverride: 0.992,
      globalBandIndex: 2,
    }),
  });

export const midCloudSpeciesList: readonly CloudShellSpeciesSpec<UnifiedCloudMidType>[] = Object.freeze(
  Object.values(midCloudSpecies)
);

export const highCloudSpeciesList: readonly CloudShellSpeciesSpec<UnifiedCloudHighType>[] = Object.freeze(
  Object.values(highCloudSpecies)
);

export function isMidCloudType(value: unknown): value is UnifiedCloudMidType {
  return (
    value === 'synopticMid' ||
    value === 'altocumulusRadiatus' ||
    value === 'altocumulusFrontal' ||
    value === 'altocumulusUndulatus'
  );
}

export function isHighCloudType(value: unknown): value is UnifiedCloudHighType {
  return value === 'cirrusJet' || value === 'cirrostratusFibratus' || value === 'cirrusVertebratus';
}

export interface LegacyHighPackMapping {
  readonly midCloudEnabled: boolean;
  readonly midCloudType?: UnifiedCloudMidType;
  readonly highCloudEnabled: boolean;
  readonly highCloudType?: UnifiedCloudHighType;
}

/** Map a legacy combined `highCloudPack` identifier onto independent mid (CM) and high (CH) layers. */
export function mapLegacyHighPackToLayers(pack: UnifiedCloudHighPack): LegacyHighPackMapping {
  switch (pack) {
    case 'synoptic':
      return { midCloudEnabled: true, midCloudType: 'synopticMid', highCloudEnabled: true, highCloudType: 'cirrusJet' };
    case 'altocumulusRadiatus':
      return {
        midCloudEnabled: true,
        midCloudType: 'altocumulusRadiatus',
        highCloudEnabled: true,
        highCloudType: 'cirrusJet',
      };
    case 'altocumulusFrontal':
      return { midCloudEnabled: true, midCloudType: 'altocumulusFrontal', highCloudEnabled: false };
    case 'altocumulusUndulatus':
      return { midCloudEnabled: true, midCloudType: 'altocumulusUndulatus', highCloudEnabled: false };
    case 'cirrostratusFibratus':
      return { midCloudEnabled: false, highCloudEnabled: true, highCloudType: 'cirrostratusFibratus' };
    case 'cirrusVertebratus':
      return { midCloudEnabled: false, highCloudEnabled: true, highCloudType: 'cirrusVertebratus' };
  }
}
