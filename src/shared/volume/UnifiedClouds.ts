/**
 * Pure data contracts for the isolated Phase-A unified single-layer cloud system.
 * Shared across main and Scene Worker without DOM, WebGPU, or network dependencies.
 */

import {
  isHighCloudType,
  isMidCloudType,
  mapLegacyHighPackToLayers,
  type UnifiedCloudHighPack,
  type UnifiedCloudHighType,
  type UnifiedCloudMidType,
} from './CloudShellCatalog.js';

export type {
  CloudShellAtlasId,
  CloudShellBand,
  CloudShellKernel,
  CloudShellSpeciesSpec,
  UnifiedCloudHighPack,
  UnifiedCloudHighType,
  UnifiedCloudMidType,
} from './CloudShellCatalog.js';
export {
  CLOUD_SHELL_FLAG_BANK_FLOOR,
  CLOUD_SHELL_FLAG_FAR_WEATHER_BREAK,
  CLOUD_SHELL_FLAG_ICE_PHASE,
  CLOUD_SHELL_FLAG_READY,
  CLOUD_SHELL_FLAG_ROT45,
  CLOUD_SHELL_FLAG_VOLUME_MARCH,
  CLOUD_SHELL_KERNEL_ID,
  CLOUD_SHELL_SLOT_COUNT,
  CLOUD_SHELL_UNIFORM_FLOATS,
  highCloudSpecies,
  highCloudSpeciesList,
  isHighCloudType,
  isMidCloudType,
  mapLegacyHighPackToLayers,
  midCloudSpecies,
  midCloudSpeciesList,
} from './CloudShellCatalog.js';

export type UnifiedCloudQuality = 'low' | 'medium' | 'high' | 'reference';
export type UnifiedCloudLightingMode = 'analytic' | 'teacher' | 'student';
export type UnifiedCloudToneMapper = 'agx' | 'cesiumAces' | 'ueFilmic';
export type UnifiedCloudExposureMode = 'auto' | 'fixed';
export type UnifiedCloudLowRegime =
  | 'cumulusHumilis'
  | 'cumulusMediocris'
  | 'cumulusCongestus'
  | 'stratocumulus'
  | 'cumulusRadiatus'
  | 'stratusOvercast';
/** Low-cloud volumetric shaping aesthetic: smooth natural flight clouds (Tailfin+Gonchar) vs bold sculpted cauliflower (Tailfin+Cloud-Lab). */
export type UnifiedCloudShapeStyle = 'natural' | 'sculpted';
export type UnifiedCloudSunPreset =
  'harborMarine' | 'alpineClear' | 'humidHaze' | 'telephotoHero' | 'crimsonDusk' | 'nordicCrisp';
export type UnifiedCloudMoonPreset =
  'clearFullMoon' | 'harvestHorizon' | 'superMoonHero' | 'bloodEclipseMoon' | 'crescentSilver';

export interface UnifiedCloudMoonPresetSpec {
  readonly id: UnifiedCloudMoonPreset;
  readonly category: 'physical' | 'stylized';
  readonly label: string;
  readonly description: string;
  /** Lunar disk angular radius scale relative to true astronomical 0.259 deg (1.0 = exact physics). */
  readonly moonAngularScale: number;
  /** Lunar phase angle in degrees [0, 360] (180 = full, 90 = first quarter, 42 = crescent); negative = auto ephemeris. */
  readonly moonPhaseDeg: number;
  /** Maria/highland surface albedo relief contrast [0, 1.5]. */
  readonly moonDetailContrast: number;
  /** Lunar corona & backlit thin-cloud silver-lining angular scale [0.2, 2.2]. */
  readonly moonCoronaScale: number;
  /** Lunar corona, backlit thin-cloud glow & nighttime 6-level Bloom intensity [0, 2.2]. */
  readonly moonCoronaIntensity: number;
  /** Chromatic warmth / eclipse tint [-1, 1.5]: 0 = pure atmospheric transmittance, >0 harvest gold / blood eclipse, <0 cool silver. */
  readonly moonTintWarmth: number;
}

export const unifiedCloudMoonPresets: Readonly<Record<UnifiedCloudMoonPreset, UnifiedCloudMoonPresetSpec>> =
  Object.freeze({
    clearFullMoon: Object.freeze({
      id: 'clearFullMoon',
      category: 'physical',
      label: '清辉满月 · 标准天文',
      description: '1.0× 真实 0.518° 天文月盘，Lommel-Seeliger 平盘冲日反射与清晰月海，克制清冷银蓝微月华。',
      moonAngularScale: 1.0,
      moonPhaseDeg: -1,
      moonDetailContrast: 1.0,
      moonCoronaScale: 0.85,
      moonCoronaIntensity: 0.85,
      moonTintWarmth: 0.0,
    }),
    harvestHorizon: Object.freeze({
      id: 'harvestHorizon',
      category: 'physical',
      label: '丰收低月 · 贴地暖金',
      description: '1.0× 真月盘结合低空大气折射微扁与湿润气溶胶，贴地升月自然消光为暖金琥珀色与宽月华。',
      moonAngularScale: 1.0,
      moonPhaseDeg: -1,
      moonDetailContrast: 1.08,
      moonCoronaScale: 1.32,
      moonCoronaIntensity: 1.22,
      moonTintWarmth: 0.42,
    }),
    superMoonHero: Object.freeze({
      id: 'superMoonHero',
      category: 'stylized',
      label: '超级大满月 · 广角电影',
      description: '2.6× 视半径补偿广角“月亮错觉”，月海环形山立体清晰，配空灵银白月华与薄云穿月银边。',
      moonAngularScale: 2.6,
      moonPhaseDeg: 180,
      moonDetailContrast: 1.12,
      moonCoronaScale: 1.15,
      moonCoronaIntensity: 1.12,
      moonTintWarmth: 0.06,
    }),
    bloodEclipseMoon: Object.freeze({
      id: 'bloodEclipseMoon',
      category: 'stylized',
      label: '绯红血月 · 月全食赤铜',
      description: '2.35× 大月盘与地球大气瑞利折射赤铜暗红本影，与冷蓝夜云形成强烈冷暖戏剧张力。',
      moonAngularScale: 2.35,
      moonPhaseDeg: 180,
      moonDetailContrast: 1.25,
      moonCoronaScale: 1.22,
      moonCoronaIntensity: 1.15,
      moonTintWarmth: 1.4,
    }),
    crescentSilver: Object.freeze({
      id: 'crescentSilver',
      category: 'stylized',
      label: '峨眉银钩 · 地球灰光',
      description: '锁定 44° 峨眉月相与 2.2× 舒展视半径，暗面呈现冷蓝地球反照灰光（新月抱旧月）。',
      moonAngularScale: 2.2,
      moonPhaseDeg: 44,
      moonDetailContrast: 1.05,
      moonCoronaScale: 0.82,
      moonCoronaIntensity: 0.85,
      moonTintWarmth: -0.18,
    }),
  });

export interface UnifiedCloudSunPresetSpec {
  readonly id: UnifiedCloudSunPreset;
  readonly category: 'physical' | 'stylized';
  readonly label: string;
  readonly description: string;
  /** Solar disk angular radius scale relative to true astronomical 0.2666 deg (1.0 = exact physics). */
  readonly sunAngularScale: number;
  /** Low-sun Fraunhofer fireball & forward Mie aureole angular scale multiplier. */
  readonly sunCoronaScale: number;
  /** Solar diffraction fireball, aureole, and thin-cloud burn-through energy multiplier. */
  readonly sunCoronaIntensity: number;
  /** 6-level energy-conserving optical lens Bloom intensity multiplier. */
  readonly sunBloomIntensity: number;
  /** Boundary-layer aerosol / humidity coupling multiplier (modulates altitude & LCL haze). */
  readonly sunHazeBias: number;
  /** Sunset golden-amber / Chappuis coral chroma & AgX warm highlight preservation gain. */
  readonly sunWarmth: number;
}

export type UnifiedCloudWeatherPreset =
  'fairWeatherHigh' | 'warmFrontApproach' | 'postColdFront' | 'sunsetAfterglow' | 'marineOvercast';

export interface UnifiedCloudWeatherPresetSpec {
  readonly id: UnifiedCloudWeatherPreset;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
  readonly recommendedTimePreset: 'noon' | 'sunset6' | 'sunrise' | 'dusk' | 'moonrise' | 'night';
  readonly settings: Partial<UnifiedCloudSettings>;
}

export const unifiedCloudWeatherPresets: Readonly<
  Record<UnifiedCloudWeatherPreset, UnifiedCloudWeatherPresetSpec>
> = Object.freeze({
  fairWeatherHigh: Object.freeze({
    id: 'fairWeatherHigh',
    label: '高压晴空 · 淡积配羽卷',
    shortLabel: '高压晴空',
    description: '对流层中层干沉降晴朗，仅留稀疏午后热力淡积云（CL）与高空 10.2 km 羽状毛卷云（CH）。',
    recommendedTimePreset: 'noon',
    settings: Object.freeze({
      enabled: true,
      lowCloudEnabled: true,
      lowCloudRegime: 'cumulusHumilis',
      coverage: 0.44,
      densityScale: 1.08,
      baseAltitudeMetres: 1150,
      topAltitudeMetres: 2050,
      weatherPeriodMetres: 36000,
      vdbBlendWeight: 0.0,
      midCloudEnabled: false,
      highCloudEnabled: true,
      highCloudType: 'cirrusVertebratus',
      highCirrusAltitudeMetres: 10200,
      highCirrusCoverage: 0.46,
      highCirrusDensity: 0.96,
      highCirrusPeriodMetres: 68000,
      highCurlStrengthMetres: 32,
      highDetailErosion: 0.54,
      windSpeedMetresPerSecond: 5.0,
      highWindSpeedMetresPerSecond: 28.0,
      windHeadingDeg: 62.0,
      windShearDeg: 30.0,
      convectiveSuppression: true,
      globalClimateDrive: false,
    }),
  }),
  warmFrontApproach: Object.freeze({
    id: 'warmFrontApproach',
    label: '暖锋渐近 · 三族滑升云序',
    shortLabel: '暖锋渐近',
    description: '经典暖锋前部层状叠合（Cs → Ac frontal → Sc），强暖平流风向顺转 42° 与中性岩灰漫射天光。',
    recommendedTimePreset: 'noon',
    settings: Object.freeze({
      enabled: true,
      lowCloudEnabled: true,
      lowCloudRegime: 'stratocumulus',
      coverage: 0.6,
      densityScale: 0.88,
      baseAltitudeMetres: 950,
      topAltitudeMetres: 2400,
      weatherPeriodMetres: 52000,
      vdbBlendWeight: 0.0,
      midCloudEnabled: true,
      midCloudType: 'altocumulusFrontal',
      midCloudAltitudeMetres: 4600,
      midCloudCoverage: 0.72,
      midCloudDensity: 1.0,
      midCloudPeriodMetres: 58000,
      highCloudEnabled: true,
      highCloudType: 'cirrostratusFibratus',
      highCirrusAltitudeMetres: 8200,
      highCirrusCoverage: 0.84,
      highCirrusDensity: 1.0,
      highCirrusPeriodMetres: 38000,
      highCurlStrengthMetres: 65,
      highDetailErosion: 0.6,
      windSpeedMetresPerSecond: 8.0,
      highWindSpeedMetresPerSecond: 40.0,
      windHeadingDeg: 95.0,
      windShearDeg: 42.0,
      convectiveSuppression: true,
      globalClimateDrive: false,
    }),
  }),
  postColdFront: Object.freeze({
    id: 'postColdFront',
    label: '冷锋后云街 · 辐辏重力波',
    shortLabel: '冷锋云街',
    description: '不稳定冷平流在低空排布辐辏云街（CL），中空伴生重力波状高积云，高空残着急流丝缕卷云。',
    recommendedTimePreset: 'noon',
    settings: Object.freeze({
      enabled: true,
      lowCloudEnabled: true,
      lowCloudRegime: 'cumulusRadiatus',
      coverage: 0.52,
      densityScale: 1.02,
      baseAltitudeMetres: 950,
      topAltitudeMetres: 2550,
      weatherPeriodMetres: 44000,
      vdbBlendWeight: 0.0,
      midCloudEnabled: true,
      midCloudType: 'altocumulusUndulatus',
      midCloudAltitudeMetres: 5000,
      midCloudCoverage: 0.48,
      midCloudDensity: 0.92,
      midCloudPeriodMetres: 36000,
      highCloudEnabled: true,
      highCloudType: 'cirrusJet',
      highCirrusAltitudeMetres: 9400,
      highCirrusCoverage: 0.48,
      highCirrusDensity: 0.96,
      highCirrusPeriodMetres: 52000,
      highCurlStrengthMetres: 110,
      highDetailErosion: 0.58,
      windSpeedMetresPerSecond: 11.0,
      highWindSpeedMetresPerSecond: 46.0,
      windHeadingDeg: 132.0,
      windShearDeg: 28.0,
      convectiveSuppression: true,
      globalClimateDrive: false,
    }),
  }),
  sunsetAfterglow: Object.freeze({
    id: 'sunsetAfterglow',
    label: '晚霞叠层 · 波云羽卷夕照',
    shortLabel: '晚霞叠层',
    description: '低太阳角 6° 穿透三层空隙，低层积云吃进暖霞漫射，中层波状高积与高层羽卷拉开垂直金粉阶梯。',
    recommendedTimePreset: 'sunset6',
    settings: Object.freeze({
      enabled: true,
      lowCloudEnabled: true,
      lowCloudRegime: 'stratocumulus',
      coverage: 0.48,
      densityScale: 0.88,
      baseAltitudeMetres: 950,
      topAltitudeMetres: 2400,
      weatherPeriodMetres: 48000,
      vdbBlendWeight: 0.0,
      midCloudEnabled: true,
      midCloudType: 'altocumulusUndulatus',
      midCloudAltitudeMetres: 4800,
      midCloudCoverage: 0.72,
      midCloudDensity: 0.98,
      midCloudPeriodMetres: 30000,
      highCloudEnabled: true,
      highCloudType: 'cirrusVertebratus',
      highCirrusAltitudeMetres: 10200,
      highCirrusCoverage: 0.74,
      highCirrusDensity: 1.02,
      highCirrusPeriodMetres: 72000,
      highCurlStrengthMetres: 35,
      highDetailErosion: 0.52,
      windSpeedMetresPerSecond: 6.0,
      highWindSpeedMetresPerSecond: 34.0,
      windHeadingDeg: 78.0,
      windShearDeg: 34.0,
      convectiveSuppression: true,
      globalClimateDrive: false,
    }),
  }),
  marineOvercast: Object.freeze({
    id: 'marineOvercast',
    label: '层积阴幕 · 多层闭合灰天',
    shortLabel: '层积阴幕',
    description: '厚实连续蔽光层云幕（CL）叠合综合中云与毛卷层云，呈现 Two-stream 中性岩灰漫射光照。',
    recommendedTimePreset: 'noon',
    settings: Object.freeze({
      enabled: true,
      lowCloudEnabled: true,
      lowCloudRegime: 'stratusOvercast',
      coverage: 0.84,
      densityScale: 0.96,
      baseAltitudeMetres: 720,
      topAltitudeMetres: 2450,
      weatherPeriodMetres: 56000,
      vdbBlendWeight: 0.0,
      midCloudEnabled: true,
      midCloudType: 'synopticMid',
      midCloudAltitudeMetres: 5200,
      midCloudCoverage: 0.74,
      midCloudDensity: 1.0,
      midCloudPeriodMetres: 48000,
      highCloudEnabled: true,
      highCloudType: 'cirrostratusFibratus',
      highCirrusAltitudeMetres: 8600,
      highCirrusCoverage: 0.78,
      highCirrusDensity: 1.0,
      highCirrusPeriodMetres: 42000,
      highCurlStrengthMetres: 120,
      highDetailErosion: 0.62,
      windSpeedMetresPerSecond: 9.0,
      highWindSpeedMetresPerSecond: 36.0,
      windHeadingDeg: 52.0,
      windShearDeg: 24.0,
      convectiveSuppression: true,
      globalClimateDrive: false,
    }),
  }),
});

export const unifiedCloudWeatherPresetList: readonly UnifiedCloudWeatherPresetSpec[] = Object.freeze(
  Object.values(unifiedCloudWeatherPresets)
);

export const unifiedCloudSunPresets: Readonly<Record<UnifiedCloudSunPreset, UnifiedCloudSunPresetSpec>> =
  Object.freeze({
    harborMarine: Object.freeze({
      id: 'harborMarine',
      category: 'physical',
      label: '海洋港口 · 湿润大日冕',
      description: '标准海平面湿润边界层与粗盐核前向衍射，1.0× 严格天文日盘，高空与正午自动收敛锐利。',
      sunAngularScale: 1.0,
      sunCoronaScale: 1.0,
      sunCoronaIntensity: 1.0,
      sunBloomIntensity: 1.0,
      sunHazeBias: 1.0,
      sunWarmth: 1.0,
    }),
    alpineClear: Object.freeze({
      id: 'alpineClear',
      category: 'physical',
      label: '高原干洁 · 锐利天文盘',
      description: '极低气溶胶干爽大气（青藏高原/晴冬内陆），1.0× 利落日盘与临边昏暗，极弱日晕。',
      sunAngularScale: 1.0,
      sunCoronaScale: 0.42,
      sunCoronaIntensity: 0.48,
      sunBloomIntensity: 0.45,
      sunHazeBias: 0.25,
      sunWarmth: 0.72,
    }),
    humidHaze: Object.freeze({
      id: 'humidHaze',
      category: 'physical',
      label: '闷湿雾霾 · 宽广漫射华',
      description: '高湿轻雾/海洋大粒径气溶胶，前向 Mie 漫射显著展宽，薄云穿日灼烧浑厚柔和。',
      sunAngularScale: 1.0,
      sunCoronaScale: 1.48,
      sunCoronaIntensity: 1.32,
      sunBloomIntensity: 1.38,
      sunHazeBias: 1.65,
      sunWarmth: 1.05,
    }),
    telephotoHero: Object.freeze({
      id: 'telephotoHero',
      category: 'stylized',
      label: '长焦大落日 · 广角电影感',
      description:
        '补偿常规 45–54° 广角视口的地平线太阳错觉（类似 UE SourceAngle），无需切长焦即可呈现硕大落日。',
      sunAngularScale: 1.85,
      sunCoronaScale: 1.25,
      sunCoronaIntensity: 1.15,
      sunBloomIntensity: 1.12,
      sunHazeBias: 1.15,
      sunWarmth: 1.08,
    }),
    crimsonDusk: Object.freeze({
      id: 'crimsonDusk',
      category: 'stylized',
      label: '绯红残阳 · 胶片反转片',
      description: '强化臭氧 Chappuis 绿波段吸收与高光保色，呈现深琥珀金核、炽热绯红日冕与浓郁玫瑰晚霞。',
      sunAngularScale: 1.35,
      sunCoronaScale: 1.18,
      sunCoronaIntensity: 1.24,
      sunBloomIntensity: 1.28,
      sunHazeBias: 1.25,
      sunWarmth: 1.45,
    }),
    nordicCrisp: Object.freeze({
      id: 'nordicCrisp',
      category: 'stylized',
      label: '北欧清冷 · 纪实中性片',
      description: '高纬度清爽空气与克制中性 AgX 胶片调色，淡香槟金微冕与极低镜头眩光，适合写实底图。',
      sunAngularScale: 1.0,
      sunCoronaScale: 0.72,
      sunCoronaIntensity: 0.72,
      sunBloomIntensity: 0.58,
      sunHazeBias: 0.55,
      sunWarmth: 0.42,
    }),
  });

/** Teacher exports 12 target lanes: sunOrders(4) + skyVis(3) + groundBounce(1) + directionalBounce(4). */
export const UNIFIED_CLOUD_TEACHER_TARGET_DIMS = 12;
/** Default realtime Student 3D lighting cache uses 2 x rgba16float textures (8 lanes). */
export const UNIFIED_CLOUD_STUDENT_CACHE_DIMS = 8;
/** Optional third rgba16float cache texture carries directional cloud-to-cloud bounce (4 lanes). */
export const UNIFIED_CLOUD_STUDENT_EXTENDED_DIMS = 12;
/** Pure geometric/density input vector count: 8 x vec4f = 32 floats (no preset IDs or fixed world noise). */
export const UNIFIED_CLOUD_FEATURE_VEC4_COUNT = 8;
/** Minimum relative ratio for secondary lunar lighting to remain active when sunlit. */
export const UNIFIED_CLOUD_SECONDARY_LIGHT_THRESHOLD = 1e-4;

export interface UnifiedCloudQualitySpec {
  readonly id: UnifiedCloudQuality;
  readonly label: string;
  /** Budget in GPU milliseconds for clouds alone (excluding standard atmosphere). */
  readonly budgetMs: number | null;
  /** Interleaved Bayer block side: 4 (1/16), 2 (1/4), or 1 (full-res, history-free). */
  readonly bayerStride: 1 | 2 | 4;
  readonly usesTemporalHistory: boolean;
  readonly maxMarchSteps: number;
  readonly minStepMetres: number;
  readonly maxStepMetres: number;
  readonly stepGrowth: number;
  readonly coarseMultiplier: number;
  readonly shadowTaps: number;
  readonly fineShadowTaps: number;
  readonly detailMaxFootprintMetres: number;
  readonly skyProbeEnabled: boolean;
}

export const unifiedCloudQualitySpecs: Readonly<Record<UnifiedCloudQuality, UnifiedCloudQualitySpec>> =
  Object.freeze({
    low: Object.freeze({
      id: 'low',
      label: '低档 (4×4)',
      budgetMs: 1.0,
      bayerStride: 4,
      usesTemporalHistory: true,
      maxMarchSteps: 60,
      minStepMetres: 60,
      maxStepMetres: 520,
      stepGrowth: 0.024,
      coarseMultiplier: 3.2,
      shadowTaps: 4,
      fineShadowTaps: 0,
      detailMaxFootprintMetres: 22,
      skyProbeEnabled: false,
    }),
    medium: Object.freeze({
      id: 'medium',
      label: '中档 (4×4)',
      budgetMs: 3.0,
      bayerStride: 4,
      usesTemporalHistory: true,
      maxMarchSteps: 104,
      minStepMetres: 36,
      maxStepMetres: 380,
      stepGrowth: 0.014,
      coarseMultiplier: 2.75,
      shadowTaps: 5,
      fineShadowTaps: 1,
      detailMaxFootprintMetres: 52,
      skyProbeEnabled: true,
    }),
    high: Object.freeze({
      id: 'high',
      label: '高档 (2×2 · 母本画质)',
      budgetMs: 5.0,
      bayerStride: 2,
      usesTemporalHistory: true,
      maxMarchSteps: 96,
      minStepMetres: 40,
      maxStepMetres: 410,
      stepGrowth: 0.019,
      coarseMultiplier: 2.9,
      shadowTaps: 6,
      fineShadowTaps: 1,
      detailMaxFootprintMetres: 56,
      skyProbeEnabled: true,
    }),
    reference: Object.freeze({
      id: 'reference',
      label: '无历史真值 (1×1)',
      budgetMs: null,
      bayerStride: 1,
      usesTemporalHistory: false,
      maxMarchSteps: 160,
      minStepMetres: 22,
      maxStepMetres: 260,
      stepGrowth: 0.009,
      coarseMultiplier: 2.2,
      shadowTaps: 6,
      fineShadowTaps: 2,
      detailMaxFootprintMetres: 88,
      skyProbeEnabled: true,
    }),
  });

/** Macro coverage contract shared between Phase A (local weather) and Phase B (global probability). */
export interface UnifiedCloudSettings {
  readonly enabled: boolean;
  readonly quality: UnifiedCloudQuality;
  readonly lightingMode: UnifiedCloudLightingMode;
  readonly toneMapper: UnifiedCloudToneMapper;
  readonly exposureMode: UnifiedCloudExposureMode;
  /** Fixed exposure EV100 (or bias around auto EV when exposureMode is 'auto'). */
  readonly exposureEV100: number;
  /** Global coverage control in [0, 1]. */
  readonly coverage: number;
  /** Peak extinction multiplier in [0, 3]; 1.0 maps to 0.055 m^-1. */
  readonly densityScale: number;
  /** Base altitude of the single layer above mapped ellipsoid, in metres. */
  readonly baseAltitudeMetres: number;
  /** Maximum top altitude of towering crowns, in metres. */
  readonly topAltitudeMetres: number;
  /** Periodic horizontal scale of local_weather.png, in metres (isotropic). */
  readonly weatherPeriodMetres: number;
  /** Base 3D Perlin-Worley cauliflower erosion strength in [0, 1]. */
  readonly shapeErosion: number;
  /** High-frequency billow/wisp 3D erosion strength in [0, 1]. */
  readonly detailErosion: number;
  /** 3D curl displacement strength in metres [0, 450]. */
  readonly curlStrengthMetres: number;
  /** Low-cloud edge curl wispiness in [0, 1] (0 = isotropic billowing cumulus, 0.5 = soft silky wisps, 1 = stylized strong streaking). */
  readonly curlWispiness: number;
  /** Low-cloud close-up cauliflower crispness & micro-contrast in [0, 1] (0 = soft, 0.5 = balanced default, 1 = bold sculpted lobes). */
  readonly detailCrispness: number;
  /** Schneider Beer-Powder relief weight in [0, 1]. */
  readonly powderStrength: number;
  /** Multi-scattering floor/bounce gain in [0.2, 2.0]. */
  readonly multiScatterGain: number;
  /** Sky ambient fill gain in [0.2, 2.5]. */
  readonly skyAmbientGain: number;
  /** Ground albedo bounce gain in [0, 2.5]. */
  readonly groundBounceGain: number;
  /** M2 hero VDB atlas blend weight in [0, 1] (0 in M1 texture-only mode). */
  readonly vdbBlendWeight: number;
  /** Max bounces for progressive Monte Carlo Teacher (untimed). */
  readonly teacherMaxBounces: number;
  /** Horizontal drift speed scale (0 freezes cloud advection for deterministic A/B comparisons). */
  readonly windSpeedMetresPerSecond: number;
  /** Optional Phase-B external macro probability override [0, 1]; negative disables override. */
  readonly macroProbabilityOverride: number;
  /** Ground albedo RGB used consistently by standard atmosphere, terrain, and cloud bounce. */
  readonly groundAlbedo: readonly [number, number, number];
  /** Toggle for lower volumetric cumulus & hero VDB layer (independent from analytic high-altitude shells). */
  readonly lowCloudEnabled: boolean;
  /** WMO physical low-cloud organizational regime (small convective cumulus vs. large mesoscale sheets/streets). */
  readonly lowCloudRegime: UnifiedCloudLowRegime;
  /** Low-cloud 3D signed-field sculpting style ('natural' = Tailfin+Gonchar creamy billows, 'sculpted' = Tailfin+Cloud-Lab bold cauliflower). */
  readonly cloudShapeStyle: UnifiedCloudShapeStyle;
  /** Toggle for independent WMO mid-level curved-shell clouds (CM: altocumulus 3-7 km). */
  readonly midCloudEnabled: boolean;
  /** Active WMO mid-level (CM) cloud species identifier from `midCloudSpecies`. */
  readonly midCloudType: UnifiedCloudMidType;
  /** Mid-level curved-shell altitude above mapped ellipsoid, in metres. */
  readonly midCloudAltitudeMetres: number;
  /** Mid-level curved-shell macro coverage in [0, 1]. */
  readonly midCloudCoverage: number;
  /** Mid-level curved-shell optical-depth scale multiplier in [0, 3]. */
  readonly midCloudDensity: number;
  /** Mid-level periodic horizontal world scale, in metres. */
  readonly midCloudPeriodMetres: number;
  /** Toggle for independent WMO high-level curved-shell ice clouds (CH: cirrus / cirrostratus 6-13+ km). */
  readonly highCloudEnabled: boolean;
  /** Active WMO high-level (CH) cloud species identifier from `highCloudSpecies`. */
  readonly highCloudType: UnifiedCloudHighType;
  /** Legacy combined selector mirrored for backwards compatibility; prefer `midCloudType` + `highCloudType`. */
  readonly highCloudPack: UnifiedCloudHighPack;
  /** Upper fibrous cirrus / cirrostratus shell altitude above mapped ellipsoid, in metres. */
  readonly highCirrusAltitudeMetres: number;
  /** Upper cirrus macro coverage in [0, 1]. */
  readonly highCirrusCoverage: number;
  /** Upper cirrus optical-depth scale multiplier in [0, 3]. */
  readonly highCirrusDensity: number;
  /** Independent periodic horizontal world scale of the upper cirrus shell, in metres. */
  readonly highCirrusPeriodMetres: number;
  /** Mid-high altocumulus undulatus wave-bank shell altitude above mapped ellipsoid, in metres. */
  readonly highWaveAltitudeMetres: number;
  /** Mid-high wave-bank macro coverage in [0, 1]. */
  readonly highWaveCoverage: number;
  /** Mid-high wave-bank optical-depth scale multiplier in [0, 3]. */
  readonly highWaveDensity: number;
  /** Independent periodic horizontal world scale of the mid-high wave-bank shell, in metres. */
  readonly highWavePeriodMetres: number;
  /** Independent high-cloud shape erosion / carving strength in [0, 1] (0 = verbatim UE 5.9 raw optical depth). */
  readonly highShapeErosion: number;
  /** Independent high-cloud sub-scale filament/ripple detail strength in [0, 1]. */
  readonly highDetailErosion: number;
  /** Independent high-cloud diffeomorphic flow curl warp in metres [0, 450]. */
  readonly highCurlStrengthMetres: number;
  /** Independent high-cloud backlit crest/rib relief strength in [0, 1]. */
  readonly highPowderStrength: number;
  /** Independent high-cloud multi-scattering gain in [0.2, 2.0]. */
  readonly highMultiScatterGain: number;
  /** Independent high-cloud sky ambient fill gain in [0.2, 2.5]. */
  readonly highSkyAmbientGain: number;
  /** Independent high-cloud ground albedo bounce gain in [0, 2.5]. */
  readonly highGroundBounceGain: number;
  /** Independent upper-troposphere jet-stream wind speed in m/s [0, 100]. */
  readonly highWindSpeedMetresPerSecond: number;
  /** Shared boundary-layer synoptic flow heading azimuth in degrees [0, 360) (0=north, 90=east). */
  readonly windHeadingDeg: number;
  /** Total vertical Ekman directional wind shear from CL to CH in degrees [-90, 90] (flips sign in Southern Hemisphere). */
  readonly windShearDeg: number;
  /** Suppress shallow daytime thermal cumulus (CL=0..2) beneath optically shaded CM/CH decks using overhead transmittance. */
  readonly convectiveSuppression: boolean;
  /** Active physical or stylized solar optics preset identifier. */
  readonly sunPreset: UnifiedCloudSunPreset;
  /** Solar disk angular radius multiplier relative to 0.2666 deg [0.5, 3.0] (1.0 = exact astronomy). */
  readonly sunAngularScale: number;
  /** Low-sun diffraction fireball & forward Mie aureole angular scale [0.2, 2.2]. */
  readonly sunCoronaScale: number;
  /** Low-sun diffraction fireball, aureole & thin-cloud burn-through energy [0, 2.2]. */
  readonly sunCoronaIntensity: number;
  /** 6-level optical lens Bloom glare intensity [0, 2.2]. */
  readonly sunBloomIntensity: number;
  /** Boundary-layer aerosol / humidity coupling multiplier [0, 2.0]. */
  readonly sunHazeBias: number;
  /** Sunset golden-amber / Chappuis coral chroma & warm AgX highlight preservation [0, 1.6]. */
  readonly sunWarmth: number;
  /** Active physical or stylized lunar optics preset identifier. */
  readonly moonPreset: UnifiedCloudMoonPreset;
  /** Lunar disk angular radius multiplier relative to 0.259 deg [0.5, 4.0] (1.0 = exact astronomy). */
  readonly moonAngularScale: number;
  /** Lunar phase angle override in degrees [0, 360] (180=full, 44=crescent); negative uses live Sun-Moon ephemeris. */
  readonly moonPhaseDeg: number;
  /** Lunar maria/highlands albedo contrast [0, 1.5]. */
  readonly moonDetailContrast: number;
  /** Lunar diffraction corona & backlit silver-lining angular scale [0.2, 2.2]. */
  readonly moonCoronaScale: number;
  /** Lunar corona, thin-cloud silver-lining & nighttime Bloom intensity [0, 2.2]. */
  readonly moonCoronaIntensity: number;
  /** Lunar chromatic warmth / eclipse tint [-1.0, 1.5] (0 = pure physical atmospheric transmittance). */
  readonly moonTintWarmth: number;
  /** Enable Phase-B 4K spherical global cloud map modulation and seamless orbital planet-scale cloud shell. */
  readonly globalCloudEnabled: boolean;
  /** Weight [0, 1] blending planetary satellite cloud distribution at mesoscale/stratospheric/orbital distances. */
  readonly globalCloudBlend: number;
  /** Drive low- and high-altitude local coverage directly from the global satellite map and zonal climate belts. */
  readonly globalClimateDrive: boolean;
  /** Longitude offset applied to the global equirectangular cloud map in degrees [-180, 180]. */
  readonly globalCloudLongitudeOffsetDeg: number;
}

export const defaultUnifiedCloudSettings: UnifiedCloudSettings = Object.freeze({
  enabled: true,
  quality: 'high',
  lightingMode: 'analytic',
  toneMapper: 'agx',
  exposureMode: 'auto',
  exposureEV100: 13.6,
  coverage: 0.54,
  densityScale: 1.16,
  baseAltitudeMetres: 1150,
  topAltitudeMetres: 2950,
  weatherPeriodMetres: 46000,
  shapeErosion: 0.76,
  detailErosion: 0.54,
  curlStrengthMetres: 76,
  curlWispiness: 0.5,
  detailCrispness: 0.5,
  powderStrength: 0.64,
  multiScatterGain: 1.0,
  skyAmbientGain: 1.02,
  groundBounceGain: 1.0,
  vdbBlendWeight: 0.0,
  teacherMaxBounces: 32,
  windSpeedMetresPerSecond: 0.0,
  macroProbabilityOverride: -1.0,
  groundAlbedo: Object.freeze([0.085, 0.115, 0.072] as const),
  lowCloudEnabled: true,
  lowCloudRegime: 'cumulusMediocris',
  cloudShapeStyle: 'natural',
  midCloudEnabled: true,
  midCloudType: 'synopticMid',
  midCloudAltitudeMetres: 5400,
  midCloudCoverage: 0.62,
  midCloudDensity: 1.0,
  midCloudPeriodMetres: 45000,
  highCloudEnabled: true,
  highCloudType: 'cirrusJet',
  highCloudPack: 'synoptic',
  highCirrusAltitudeMetres: 9400,
  highCirrusCoverage: 0.66,
  highCirrusDensity: 1.0,
  highCirrusPeriodMetres: 50000,
  highWaveAltitudeMetres: 5400,
  highWaveCoverage: 0.62,
  highWaveDensity: 1.0,
  highWavePeriodMetres: 45000,
  highShapeErosion: 0.0,
  highDetailErosion: 0.68,
  highCurlStrengthMetres: 165,
  highPowderStrength: 0.62,
  highMultiScatterGain: 1.0,
  highSkyAmbientGain: 1.0,
  highGroundBounceGain: 1.0,
  highWindSpeedMetresPerSecond: 0.0,
  windHeadingDeg: 67.4,
  windShearDeg: 36.0,
  convectiveSuppression: true,
  sunPreset: 'harborMarine',
  sunAngularScale: 1.0,
  sunCoronaScale: 1.0,
  sunCoronaIntensity: 1.0,
  sunBloomIntensity: 1.0,
  sunHazeBias: 1.0,
  sunWarmth: 1.0,
  moonPreset: 'clearFullMoon',
  moonAngularScale: 1.0,
  moonPhaseDeg: -1,
  moonDetailContrast: 1.0,
  moonCoronaScale: 0.85,
  moonCoronaIntensity: 0.85,
  moonTintWarmth: 0.0,
  globalCloudEnabled: true,
  globalCloudBlend: 0.88,
  globalClimateDrive: false,
  globalCloudLongitudeOffsetDeg: 0.0,
});

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, value));
}

/** Validate and normalize external settings once at the Worker message boundary. */
export function normalizeUnifiedCloudSettings(
  input: Partial<UnifiedCloudSettings> | undefined,
  base: UnifiedCloudSettings = defaultUnifiedCloudSettings
): UnifiedCloudSettings {
  if (!input || typeof input !== 'object') {
    return base;
  }
  const quality: UnifiedCloudQuality =
    input.quality === 'low' ||
    input.quality === 'medium' ||
    input.quality === 'high' ||
    input.quality === 'reference'
      ? input.quality
      : base.quality;
  const lightingMode: UnifiedCloudLightingMode =
    input.lightingMode === 'analytic' || input.lightingMode === 'teacher' || input.lightingMode === 'student'
      ? input.lightingMode
      : base.lightingMode;
  const toneMapper: UnifiedCloudToneMapper =
    input.toneMapper === 'agx' || input.toneMapper === 'cesiumAces' || input.toneMapper === 'ueFilmic'
      ? input.toneMapper
      : base.toneMapper;
  const exposureMode: UnifiedCloudExposureMode =
    input.exposureMode === 'auto' || input.exposureMode === 'fixed' ? input.exposureMode : base.exposureMode;
  const rawLowRegime = input.lowCloudRegime as string | undefined;
  const lowCloudRegime: UnifiedCloudLowRegime =
    rawLowRegime === 'cumulusHumilis' ||
    rawLowRegime === 'cumulusMediocris' ||
    rawLowRegime === 'cumulusCongestus' ||
    rawLowRegime === 'stratocumulus' ||
    rawLowRegime === 'cumulusRadiatus' ||
    rawLowRegime === 'stratusOvercast'
      ? rawLowRegime
      : base.lowCloudRegime;
  const cloudShapeStyle: UnifiedCloudShapeStyle =
    input.cloudShapeStyle === 'natural' || input.cloudShapeStyle === 'sculpted'
      ? input.cloudShapeStyle
      : base.cloudShapeStyle;
  const rawPack = input.highCloudPack as string | undefined;
  const explicitLegacyPack: UnifiedCloudHighPack | undefined =
    rawPack === 'synoptic'
      ? 'synoptic'
      : rawPack === 'altocumulusRadiatus' || rawPack === 'ue59Sea' || rawPack === 'ue59'
        ? 'altocumulusRadiatus'
        : rawPack === 'altocumulusFrontal' || rawPack === 'ue59Bank'
          ? 'altocumulusFrontal'
          : rawPack === 'altocumulusUndulatus' || rawPack === 'ue59Wave'
            ? 'altocumulusUndulatus'
            : rawPack === 'cirrostratusFibratus' || rawPack === 'ue59Veil'
              ? 'cirrostratusFibratus'
              : rawPack === 'cirrusVertebratus' || rawPack === 'ue59Cirrus'
                ? 'cirrusVertebratus'
                : undefined;
  const legacyLayers = explicitLegacyPack ? mapLegacyHighPackToLayers(explicitLegacyPack) : undefined;
  const midCloudType: UnifiedCloudMidType = isMidCloudType(input.midCloudType)
    ? input.midCloudType
    : (legacyLayers?.midCloudType ?? base.midCloudType);
  const highCloudType: UnifiedCloudHighType = isHighCloudType(input.highCloudType)
    ? input.highCloudType
    : (legacyLayers?.highCloudType ?? base.highCloudType);
  const midCloudEnabled =
    typeof input.midCloudEnabled === 'boolean'
      ? input.midCloudEnabled
      : (legacyLayers?.midCloudEnabled ?? base.midCloudEnabled);
  const highCloudEnabled =
    typeof input.highCloudEnabled === 'boolean'
      ? input.highCloudEnabled
      : (legacyLayers?.highCloudEnabled ?? base.highCloudEnabled);
  const highCloudPack: UnifiedCloudHighPack =
    explicitLegacyPack ??
    (midCloudEnabled
      ? midCloudType === 'synopticMid'
        ? 'synoptic'
        : midCloudType
      : highCloudType === 'cirrusJet'
        ? 'synoptic'
        : highCloudType);
  const midCloudAltitudeMetres = clampNumber(
    input.midCloudAltitudeMetres ?? input.highWaveAltitudeMetres,
    base.midCloudAltitudeMetres,
    2400,
    12000
  );
  const midCloudCoverage = clampNumber(
    input.midCloudCoverage ?? input.highWaveCoverage,
    base.midCloudCoverage,
    0.0,
    1.0
  );
  const midCloudDensity = clampNumber(
    input.midCloudDensity ?? input.highWaveDensity,
    base.midCloudDensity,
    0.0,
    3.0
  );
  const midCloudPeriodMetres = clampNumber(
    input.midCloudPeriodMetres ?? input.highWavePeriodMetres,
    base.midCloudPeriodMetres,
    10000,
    120000
  );
  const rawSunPreset = input.sunPreset as string | undefined;
  const sunPreset: UnifiedCloudSunPreset =
    rawSunPreset === 'harborMarine' ||
    rawSunPreset === 'alpineClear' ||
    rawSunPreset === 'humidHaze' ||
    rawSunPreset === 'telephotoHero' ||
    rawSunPreset === 'crimsonDusk' ||
    rawSunPreset === 'nordicCrisp'
      ? rawSunPreset
      : base.sunPreset;
  const rawMoonPreset = input.moonPreset as string | undefined;
  const moonPreset: UnifiedCloudMoonPreset =
    rawMoonPreset === 'clearFullMoon' ||
    rawMoonPreset === 'harvestHorizon' ||
    rawMoonPreset === 'superMoonHero' ||
    rawMoonPreset === 'bloodEclipseMoon' ||
    rawMoonPreset === 'crescentSilver'
      ? rawMoonPreset
      : base.moonPreset;
  const baseAltitudeMetres = clampNumber(input.baseAltitudeMetres, base.baseAltitudeMetres, 250, 4500);
  const topAltitudeMetres = clampNumber(
    input.topAltitudeMetres,
    base.topAltitudeMetres,
    baseAltitudeMetres + 500,
    9000
  );
  const albedo =
    Array.isArray(input.groundAlbedo) && input.groundAlbedo.length === 3
      ? ([
          clampNumber(input.groundAlbedo[0], base.groundAlbedo[0], 0.01, 0.85),
          clampNumber(input.groundAlbedo[1], base.groundAlbedo[1], 0.01, 0.85),
          clampNumber(input.groundAlbedo[2], base.groundAlbedo[2], 0.01, 0.85),
        ] as const)
      : base.groundAlbedo;

  return Object.freeze({
    enabled: typeof input.enabled === 'boolean' ? input.enabled : base.enabled,
    quality,
    lightingMode,
    toneMapper,
    exposureMode,
    exposureEV100: clampNumber(input.exposureEV100, base.exposureEV100, -6.0, 18.0),
    coverage: clampNumber(input.coverage, base.coverage, 0.0, 1.0),
    densityScale: clampNumber(input.densityScale, base.densityScale, 0.0, 3.0),
    baseAltitudeMetres,
    topAltitudeMetres,
    weatherPeriodMetres: clampNumber(input.weatherPeriodMetres, base.weatherPeriodMetres, 12000, 140000),
    shapeErosion: clampNumber(input.shapeErosion, base.shapeErosion, 0.0, 1.0),
    detailErosion: clampNumber(input.detailErosion, base.detailErosion, 0.0, 1.0),
    curlStrengthMetres: clampNumber(input.curlStrengthMetres, base.curlStrengthMetres, 0.0, 450.0),
    curlWispiness: clampNumber(input.curlWispiness, base.curlWispiness, 0.0, 1.0),
    detailCrispness: clampNumber(input.detailCrispness, base.detailCrispness, 0.0, 1.0),
    powderStrength: clampNumber(input.powderStrength, base.powderStrength, 0.0, 1.0),
    multiScatterGain: clampNumber(input.multiScatterGain, base.multiScatterGain, 0.2, 2.0),
    skyAmbientGain: clampNumber(input.skyAmbientGain, base.skyAmbientGain, 0.2, 2.5),
    groundBounceGain: clampNumber(input.groundBounceGain, base.groundBounceGain, 0.0, 2.5),
    vdbBlendWeight: clampNumber(input.vdbBlendWeight, base.vdbBlendWeight, 0.0, 1.0),
    teacherMaxBounces: Math.round(clampNumber(input.teacherMaxBounces, base.teacherMaxBounces, 1, 64)),
    windSpeedMetresPerSecond: clampNumber(
      input.windSpeedMetresPerSecond,
      base.windSpeedMetresPerSecond,
      0.0,
      80.0
    ),
    macroProbabilityOverride:
      typeof input.macroProbabilityOverride === 'number' &&
      Number.isFinite(input.macroProbabilityOverride) &&
      input.macroProbabilityOverride >= 0
        ? Math.min(1.0, input.macroProbabilityOverride)
        : -1.0,
    groundAlbedo: Object.freeze(albedo),
    lowCloudEnabled:
      typeof input.lowCloudEnabled === 'boolean' ? input.lowCloudEnabled : base.lowCloudEnabled,
    lowCloudRegime,
    cloudShapeStyle,
    midCloudEnabled,
    midCloudType,
    midCloudAltitudeMetres,
    midCloudCoverage,
    midCloudDensity,
    midCloudPeriodMetres,
    highCloudEnabled,
    highCloudType,
    highCloudPack,
    highCirrusAltitudeMetres: clampNumber(
      input.highCirrusAltitudeMetres,
      base.highCirrusAltitudeMetres,
      4000,
      16000
    ),
    highCirrusCoverage: clampNumber(input.highCirrusCoverage, base.highCirrusCoverage, 0.0, 1.0),
    highCirrusDensity: clampNumber(input.highCirrusDensity, base.highCirrusDensity, 0.0, 3.0),
    highCirrusPeriodMetres: clampNumber(
      input.highCirrusPeriodMetres,
      base.highCirrusPeriodMetres,
      14000,
      140000
    ),
    highWaveAltitudeMetres: midCloudAltitudeMetres,
    highWaveCoverage: midCloudCoverage,
    highWaveDensity: midCloudDensity,
    highWavePeriodMetres: midCloudPeriodMetres,
    highShapeErosion: clampNumber(input.highShapeErosion, base.highShapeErosion, 0.0, 1.0),
    highDetailErosion: clampNumber(input.highDetailErosion, base.highDetailErosion, 0.0, 1.0),
    highCurlStrengthMetres: clampNumber(
      input.highCurlStrengthMetres,
      base.highCurlStrengthMetres,
      0.0,
      450.0
    ),
    highPowderStrength: clampNumber(input.highPowderStrength, base.highPowderStrength, 0.0, 1.0),
    highMultiScatterGain: clampNumber(input.highMultiScatterGain, base.highMultiScatterGain, 0.2, 2.0),
    highSkyAmbientGain: clampNumber(input.highSkyAmbientGain, base.highSkyAmbientGain, 0.2, 2.5),
    highGroundBounceGain: clampNumber(input.highGroundBounceGain, base.highGroundBounceGain, 0.0, 2.5),
    highWindSpeedMetresPerSecond: clampNumber(
      input.highWindSpeedMetresPerSecond,
      base.highWindSpeedMetresPerSecond,
      0.0,
      100.0
    ),
    windHeadingDeg: (() => {
      const raw = input.windHeadingDeg;
      if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        return base.windHeadingDeg;
      }
      if (raw >= 0 && raw < 360) {
        return raw === 0 ? 0 : raw;
      }
      const wrapped = ((raw % 360) + 360) % 360;
      return wrapped >= 360 ? 0 : wrapped;
    })(),
    windShearDeg: clampNumber(input.windShearDeg, base.windShearDeg, -90.0, 90.0),
    convectiveSuppression:
      typeof input.convectiveSuppression === 'boolean'
        ? input.convectiveSuppression
        : base.convectiveSuppression,
    sunPreset,
    sunAngularScale: clampNumber(input.sunAngularScale, base.sunAngularScale, 0.5, 3.0),
    sunCoronaScale: clampNumber(input.sunCoronaScale, base.sunCoronaScale, 0.2, 2.2),
    sunCoronaIntensity: clampNumber(input.sunCoronaIntensity, base.sunCoronaIntensity, 0.0, 2.2),
    sunBloomIntensity: clampNumber(input.sunBloomIntensity, base.sunBloomIntensity, 0.0, 2.2),
    sunHazeBias: clampNumber(input.sunHazeBias, base.sunHazeBias, 0.0, 2.0),
    sunWarmth: clampNumber(input.sunWarmth, base.sunWarmth, 0.0, 1.6),
    moonPreset,
    moonAngularScale: clampNumber(input.moonAngularScale, base.moonAngularScale, 0.5, 4.0),
    moonPhaseDeg:
      typeof input.moonPhaseDeg === 'number' && Number.isFinite(input.moonPhaseDeg)
        ? input.moonPhaseDeg < 0
          ? -1
          : Math.max(0, Math.min(360, input.moonPhaseDeg))
        : base.moonPhaseDeg,
    moonDetailContrast: clampNumber(input.moonDetailContrast, base.moonDetailContrast, 0.0, 1.5),
    moonCoronaScale: clampNumber(input.moonCoronaScale, base.moonCoronaScale, 0.2, 2.2),
    moonCoronaIntensity: clampNumber(input.moonCoronaIntensity, base.moonCoronaIntensity, 0.0, 2.2),
    moonTintWarmth: clampNumber(input.moonTintWarmth, base.moonTintWarmth, -1.0, 1.5),
    globalCloudEnabled:
      typeof input.globalCloudEnabled === 'boolean' ? input.globalCloudEnabled : base.globalCloudEnabled,
    globalCloudBlend: clampNumber(input.globalCloudBlend, base.globalCloudBlend, 0.0, 1.0),
    globalClimateDrive:
      typeof input.globalClimateDrive === 'boolean' ? input.globalClimateDrive : base.globalClimateDrive,
    globalCloudLongitudeOffsetDeg: clampNumber(
      input.globalCloudLongitudeOffsetDeg,
      base.globalCloudLongitudeOffsetDeg,
      -180.0,
      180.0
    ),
  });
}

/** 4x4 Bayer order used for interleaved cloud sampling (identical coverage order for 2x2 prefix). */
const bayer4: readonly (readonly [number, number])[] = Object.freeze([
  [0, 0],
  [2, 2],
  [2, 0],
  [0, 2],
  [1, 1],
  [3, 3],
  [3, 1],
  [1, 3],
  [1, 0],
  [3, 2],
  [3, 0],
  [1, 2],
  [0, 1],
  [2, 3],
  [2, 1],
  [0, 3],
]);

const bayer2: readonly (readonly [number, number])[] = Object.freeze([
  [0, 0],
  [1, 1],
  [1, 0],
  [0, 1],
]);

export function unifiedCloudBayerOffset(phase: number, stride: 1 | 2 | 4): readonly [number, number] {
  if (stride === 1) {
    return [0, 0];
  }
  if (stride === 2) {
    return bayer2[phase & 3]!;
  }
  return bayer4[phase & 15]!;
}

/** Per-frame native GPU pass timings (milliseconds). Teacher is reported separately and excluded from cloudTotalMs. */
export interface UnifiedCloudTimingSnapshot {
  readonly timestampsSupported: boolean;
  readonly frameIndex: number;
  readonly submitFps: number;
  readonly cpuEncodeMs: number;
  /** Standard atmosphere sky/AP pass (excluded from cloud 1/3/5 ms budget). */
  readonly atmosphereViewMs: number;
  readonly cloudMarchMs: number;
  readonly cloudResolveMs: number;
  readonly compositeMs: number;
  /** Realtime cloud total = cloudMarchMs + cloudResolveMs (excludes atmosphere and untimed teacher). */
  readonly cloudTotalMs: number;
  /** Untimed physical Teacher Monte Carlo pass; 0 when inactive. */
  readonly teacherPassMs: number;
  readonly teacherSamples: number;
  readonly totalGpuSpanMs: number;
  readonly secondaryMoonSkipped: boolean;
  /** Optional fine-grained pass breakdown when scene timing diagnostics are enabled. */
  readonly skyShellMs?: number;
  readonly sceneLayerMs?: number;
  readonly sceneOverMs?: number;
  readonly marchPipelineLabel?: string;
  readonly atmoDirty?: boolean;
}
