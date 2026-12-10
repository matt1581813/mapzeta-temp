/** 宏观天气预设；首版开放 8 种，Phase 2 扩展 'fog' | 'snow' */
export type WeatherPresetId =
  | 'clear'
  | 'cumulus-sea'
  | 'cumulus-congestus'
  | 'stratocumulus-banks'
  | 'overcast'
  | 'rain'
  | 'storm'
  | 'cyclone';

/** 运行质量档位：realtime 守住 1440p <= 2ms；reference 为高步进参考档 */
export type WeatherQualityMode = 'realtime' | 'reference';

/** 降水类型（首版支持 none | rain，Phase 2 开放 sleet | snow） */
export type PrecipitationType = 'none' | 'rain';

/** 过渡曲线 */
export type WeatherTransitionEasing = 'linear' | 'smoothstep' | 'easeInOut';

/** 统一风场配置 */
export interface WeatherWindOptions {
  /** 地表 10m 风速 (m/s)，范围 [0, 80] */
  readonly speedMetresPerSecond?: number;
  /** 来风方向角 (度，0=北风，90=东风)，范围 [0, 360) */
  readonly directionDegrees?: number;
  /** 高空风切变倍率（控制云砧拖拽与斜雨幕倾角），范围 [0.5, 4]，默认 1.6 */
  readonly altitudeShear?: number;
}

/** 闪电系统配置 */
export interface WeatherLightningOptions {
  readonly enabled?: boolean;
  /** 自动放电活跃度 [0, 1]；0 = 仅响应 triggerLightning() 手动触发 */
  readonly activity?: number;
  /** 云内闪电(IC)占比 [0, 1]，其余为云地闪电(CG)，默认 0.72 */
  readonly intraCloudRatio?: number;
  /** 物理辐射强度倍率 [0, 3]，默认 1.0 */
  readonly intensityScale?: number;
  /** 确定性随机种子（省略时绑定 SceneClock 保证可复现） */
  readonly seed?: number;
}

/** 可覆盖的连续气象物理参数（可作用于全局或单个 WeatherZone） */
export interface WeatherParametersOptions {
  readonly cloudCoverage?: number; // [0, 1]
  readonly cloudBaseAltitudeMetres?: number; // [200, 6000]
  readonly cloudTopAltitudeMetres?: number; // [800, 18000]
  readonly cloudDensityScale?: number; // [0, 3]
  readonly precipitationType?: PrecipitationType;
  readonly precipitationRateMmHr?: number; // [0, 120]，驱动雨幕密度与增湿速率
  readonly rainCurtainScale?: number; // [0, 3]，斜雨幕光学倍率
  readonly visibilityMetres?: number; // [300, 120000]，驱动大气 Mie 与能见度
  /** Multiplier [0, 8] of the atmosphere's near-surface aerosol loading. */
  readonly aerosol?: number;
  readonly wetMistScale?: number; // [0, 3]，低空 0-4.2km 湿雾倍率
  readonly surfaceWetness?: number; // [0, 1]，省略时随降水速率自动积分增湿/缓干
  readonly wind?: WeatherWindOptions;
  readonly lightning?: WeatherLightningOptions;
}

/** 局部气象单体（最多 8 个），基于 WGS84 球面大圆弧距平滑混合 */
export interface WeatherZoneOptions {
  readonly id: string;
  readonly longitudeDegrees: number; // [-180, 180]
  readonly latitudeDegrees: number; // [-85, 85]
  /** 核心全权重半径 (m)，范围 [1000, 1500000] */
  readonly innerRadiusMetres: number;
  /** 外沿归零半径 (m)，必须 > innerRadiusMetres */
  readonly outerRadiusMetres: number;
  /** 可选随时间移动的速度矢量 (m/s, ENU) */
  readonly driftVelocityEnu?: readonly [number, number];
  readonly preset?: WeatherPresetId;
  readonly overrides?: WeatherParametersOptions;
}

/** environment.weather 顶层声明式配置 */
export interface WeatherOptions extends WeatherParametersOptions {
  readonly enabled?: boolean; // 默认 false（保持旧场景零变动）
  readonly preset?: WeatherPresetId; // 默认 'cumulus-sea'
  readonly quality?: WeatherQualityMode; // 默认 'realtime'
  /** 资产基础 URL 覆盖（blob/data Worker 时显式传入 .mzwv / weights 目录） */
  readonly assetBaseUrl?: string;
  /** 局部天气区列表（最多 8 个） */
  readonly zones?: readonly WeatherZoneOptions[];
}

/** 过渡控制参数 */
export interface WeatherTransitionOptions {
  readonly durationSeconds: number; // [0, 3600]
  readonly easing?: WeatherTransitionEasing; // 默认 'smoothstep'
}

/** 主动触发一次指定坐标的物理闪电（支持演示、剧本、气象预警联动） */
export interface LightningStrikeRequest {
  readonly kind: 'ic' | 'cg';
  readonly longitudeDegrees: number;
  readonly latitudeDegrees: number;
  /** IC 放电海拔 (m，省略则自动探测云砧下方最优凹腔)；CG 忽略并自动锚定云底到地形/椭球面 */
  readonly altitudeMetres?: number;
  /** 相对能量倍率 [0.1, 4.0]，默认 1.0 */
  readonly powerScale?: number;
  /** 回击脉冲次数 [1, 4]，默认随机/确定性 2 次 */
  readonly strokes?: number;
  /** 确定性分叉几何种子 */
  readonly seed?: number;
}

/** 低频发布给主线程的只读天气状态快照（零 GPU 引用） */
export interface WeatherSnapshot {
  readonly revision: number;
  readonly activeRevision: number | undefined;
  readonly status: 'disabled' | 'preparing' | 'ready' | 'failed';
  readonly error: string | undefined;
  readonly quality: WeatherQualityMode;
  readonly activePreset: WeatherPresetId;
  readonly targetPreset: WeatherPresetId;
  /** 跨风格过渡进度 [0, 1]，1 表示已收敛 */
  readonly transitionProgress: number;
  /** 相机当前位置的实际混合气象状态（只读数值） */
  readonly localState: {
    readonly cloudCoverage: number;
    readonly precipitationRateMmHr: number;
    readonly visibilityMetres: number;
    readonly surfaceWetness: number;
    readonly windSpeedMetresPerSecond: number;
    readonly windDirectionDegrees: number;
    readonly activeLightningNodes: number;
  };
  readonly zones: readonly WeatherZoneOptions[];
}

/** 闪电触发事件（供业务层联动音效、警报 UI、相机震动等） */
export interface WeatherLightningEventDetail {
  readonly strikeId: number;
  readonly kind: 'ic' | 'cg';
  readonly longitudeDegrees: number;
  readonly latitudeDegrees: number;
  readonly altitudeMetres: number;
  readonly distanceToCameraMetres: number;
  /** 物理雷声到达相机的预计延迟 (distance / 343 s) */
  readonly thunderDelaySeconds: number;
  readonly peakPowerScale: number;
}

/** The receipt and the lightning event describe the same authoritative discharge. */
export type WeatherLightningReceipt = WeatherLightningEventDetail;
