import {
  defaultUnifiedCloudSettings,
  highCloudSpecies,
  highCloudSpeciesList,
  isHighCloudType,
  isMidCloudType,
  midCloudSpecies,
  midCloudSpeciesList,
  normalizeUnifiedCloudSettings,
  unifiedCloudMoonPresets,
  unifiedCloudQualitySpecs,
  unifiedCloudSunPresets,
  unifiedCloudWeatherPresetList,
  unifiedCloudWeatherPresets,
  type UnifiedCloudHighPack,
  type UnifiedCloudHighType,
  type UnifiedCloudLightingMode,
  type UnifiedCloudLowRegime,
  type UnifiedCloudMidType,
  type UnifiedCloudMoonPreset,
  type UnifiedCloudQuality,
  type UnifiedCloudSettings,
  type UnifiedCloudShapeStyle,
  type UnifiedCloudSunPreset,
  type UnifiedCloudTimingSnapshot,
  type UnifiedCloudToneMapper,
  type UnifiedCloudWeatherPreset,
} from '../../src/shared/volume/UnifiedClouds.js';

interface CameraSpec {
  longitude: number;
  latitude: number;
  altitude: number;
  headingDeg: number;
  pitchDeg: number;
  fovDeg: number;
}

interface AdapterMeta {
  vendor: string;
  architecture: string;
  device: string;
  description: string;
}

const CAMERA_PRESETS: Record<string, CameraSpec & { label: string; short: string }> = {
  lowUp: {
    label: '云下远眺 (260 m)',
    short: 'lowUp',
    longitude: 26.805,
    latitude: 2.865,
    altitude: 260,
    headingDeg: 150,
    pitchDeg: 19,
    fovDeg: 52,
  },
  groundUp: {
    label: '地面仰视 (50 m)',
    short: 'groundUp',
    longitude: 26.82,
    latitude: 2.845,
    altitude: 50,
    headingDeg: 154,
    pitchDeg: 34,
    fovDeg: 56,
  },
  highSky: {
    label: '仰看高空云 (1.2 km)',
    short: 'highSky',
    longitude: 26.76326,
    latitude: 2.93272,
    altitude: 1200,
    headingDeg: 148,
    pitchDeg: 22,
    fovDeg: 54,
  },
  highZenith: {
    label: '仰视天顶 (1.2 km)',
    short: 'highZenith',
    longitude: 26.76326,
    latitude: 2.93272,
    altitude: 1200,
    headingDeg: 148,
    pitchDeg: 52,
    fovDeg: 58,
  },
  highPass: {
    label: '穿高云层 (6.6 km)',
    short: 'highPass',
    longitude: 26.76326,
    latitude: 2.93272,
    altitude: 6600,
    headingDeg: 148,
    pitchDeg: 3,
    fovDeg: 56,
  },
  highAbove: {
    label: '万米俯瞰 (13.8 km)',
    short: 'highAbove',
    longitude: 26.76326,
    latitude: 2.93272,
    altitude: 13800,
    headingDeg: 148,
    pitchDeg: -22,
    fovDeg: 54,
  },
  side: {
    label: '侧看浅积云 (2.2 km)',
    short: 'side',
    longitude: 26.76326,
    latitude: 2.93272,
    altitude: 2150,
    headingDeg: 150,
    pitchDeg: -5,
    fovDeg: 54,
  },
  above: {
    label: '俯看云海 (4.9 km)',
    short: 'above',
    longitude: 26.76326,
    latitude: 2.93272,
    altitude: 4850,
    headingDeg: 145,
    pitchDeg: -36,
    fovDeg: 54,
  },
  flythrough: {
    label: '穿云近景 (2.0 km)',
    short: 'flythrough',
    longitude: 26.785,
    latitude: 2.905,
    altitude: 2000,
    headingDeg: 148,
    pitchDeg: 4,
    fovDeg: 56,
  },
  baseThick: {
    label: '云底·厚云 (440 m)',
    short: 'baseThick',
    longitude: 26.76326,
    latitude: 2.93272,
    altitude: 440,
    headingDeg: 165,
    pitchDeg: 46,
    fovDeg: 56,
  },
  baseEdge: {
    label: '云底·云缘 (420 m)',
    short: 'baseEdge',
    longitude: 26.82,
    latitude: 2.84,
    altitude: 420,
    headingDeg: 155,
    pitchDeg: 48,
    fovDeg: 56,
  },
  horizon: {
    label: '地平线远眺 (2.8 km)',
    short: 'horizon',
    longitude: 26.76326,
    latitude: 2.93272,
    altitude: 2800,
    headingDeg: 150,
    pitchDeg: -4.5,
    fovDeg: 52,
  },
  heroTower: {
    label: '英雄塔云 (2.7 km)',
    short: 'heroTower',
    longitude: 26.76326,
    latitude: 2.93272,
    altitude: 2650,
    headingDeg: 152,
    pitchDeg: 2.5,
    fovDeg: 50,
  },
  ue59Origin: {
    label: 'UE5.9 对标视角',
    short: 'ue59Origin',
    longitude: 0.0,
    latitude: 0.0,
    altitude: 25,
    headingDeg: 90,
    pitchDeg: 18,
    fovDeg: 50,
  },
  ue59Orbit90: {
    label: 'UE5.9 转向90°',
    short: 'ue59Orbit90',
    longitude: 0.0,
    latitude: 0.0,
    altitude: 25,
    headingDeg: 0,
    pitchDeg: 18,
    fovDeg: 50,
  },
  stratosphere55k: {
    label: '平流层 55 km',
    short: 'strat55k',
    longitude: -28.0,
    latitude: 42.0,
    altitude: 55000,
    headingDeg: 120,
    pitchDeg: -22,
    fovDeg: 58,
  },
  leo360k: {
    label: '低轨 360 km',
    short: 'leo360k',
    longitude: -32.0,
    latitude: 34.0,
    altitude: 360000,
    headingDeg: 112,
    pitchDeg: -28,
    fovDeg: 62,
  },
  fullGlobe: {
    label: '太空整球',
    short: 'globe',
    longitude: -18.0,
    latitude: 18.0,
    altitude: 12500000,
    headingDeg: 0,
    pitchDeg: -89,
    fovDeg: 50,
  },
};

const TIME_PRESETS: Record<string, { label: string; short: string }> = {
  noon: { label: '正午 66°', short: 'noon' },
  sunset6: { label: '夕照 6°', short: 'sunset6' },
  sunrise: { label: '日出 1.2°', short: 'sunrise' },
  dusk: { label: '暮光 −2°', short: 'dusk' },
  moonrise: { label: '升月 7.5°', short: 'moonrise' },
  night: { label: '满月夜 37°', short: 'night' },
};

const canvas = document.getElementById('viewport') as HTMLCanvasElement;
const badgeEl = document.getElementById('viewport-badge') as HTMLDivElement;
const hudPanel = document.getElementById('hud-panel') as HTMLElement;
const hudToggle = document.getElementById('hud-toggle') as HTMLButtonElement;
const errorBanner = document.getElementById('error-banner') as HTMLDivElement;

let currentSettings: UnifiedCloudSettings = defaultUnifiedCloudSettings;
let currentCamera: CameraSpec = { ...CAMERA_PRESETS.lowUp! };
let activePreset = 'lowUp';
let activeTimePreset = 'noon';
let activeWeatherPreset: UnifiedCloudWeatherPreset | undefined;
let activeMotion: 'none' | 'lateral' = 'none';
let adapterMeta: AdapterMeta = { vendor: '', architecture: '', device: '', description: '' };
let currentWidth = 1;
let currentHeight = 1;
let currentSunElevDeg = 66.5;
let latestTiming: UnifiedCloudTimingSnapshot | undefined;
let liveTeacherSamples = 0;
let startupMs = 0;
let liveResources = 0;
const collectedErrors: string[] = [];

const pendingRpc = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>();
let nextRpcId = 1;

const LOW_REGIME_PRESETS: Readonly<Record<UnifiedCloudLowRegime, Partial<UnifiedCloudSettings>>> = {
  cumulusHumilis: {
    lowCloudEnabled: true,
    lowCloudRegime: 'cumulusHumilis',
    coverage: 0.48,
    densityScale: 1.1,
    baseAltitudeMetres: 1100,
    topAltitudeMetres: 2050,
    weatherPeriodMetres: 34000,
    vdbBlendWeight: 0.0,
    shapeErosion: 0.74,
    detailErosion: 0.56,
    curlStrengthMetres: 62,
    curlWispiness: 0.5,
    powderStrength: 0.62,
  },
  cumulusMediocris: {
    lowCloudEnabled: true,
    lowCloudRegime: 'cumulusMediocris',
    coverage: 0.54,
    densityScale: 1.16,
    baseAltitudeMetres: 1150,
    topAltitudeMetres: 2950,
    weatherPeriodMetres: 46000,
    vdbBlendWeight: 0.0,
    shapeErosion: 0.76,
    detailErosion: 0.54,
    curlStrengthMetres: 76,
    curlWispiness: 0.5,
    powderStrength: 0.64,
  },
  cumulusCongestus: {
    lowCloudEnabled: true,
    lowCloudRegime: 'cumulusCongestus',
    coverage: 0.72,
    densityScale: 1.2,
    baseAltitudeMetres: 950,
    topAltitudeMetres: 3200,
    weatherPeriodMetres: 48000,
    vdbBlendWeight: 0.0,
    shapeErosion: 0.78,
    detailErosion: 0.44,
    curlStrengthMetres: 88,
    curlWispiness: 0.5,
    powderStrength: 0.66,
  },
  stratocumulus: {
    lowCloudEnabled: true,
    lowCloudRegime: 'stratocumulus',
    coverage: 0.56,
    densityScale: 0.86,
    baseAltitudeMetres: 950,
    topAltitudeMetres: 2450,
    weatherPeriodMetres: 48000,
    vdbBlendWeight: 0.0,
    shapeErosion: 0.68,
    detailErosion: 0.52,
    curlStrengthMetres: 84,
    curlWispiness: 0.5,
    powderStrength: 0.58,
  },
  cumulusRadiatus: {
    lowCloudEnabled: true,
    lowCloudRegime: 'cumulusRadiatus',
    coverage: 0.52,
    densityScale: 1.02,
    baseAltitudeMetres: 950,
    topAltitudeMetres: 2600,
    weatherPeriodMetres: 44000,
    vdbBlendWeight: 0.0,
    shapeErosion: 0.72,
    detailErosion: 0.54,
    curlStrengthMetres: 84,
    curlWispiness: 0.5,
    powderStrength: 0.62,
  },
  stratusOvercast: {
    lowCloudEnabled: true,
    lowCloudRegime: 'stratusOvercast',
    coverage: 0.8,
    densityScale: 0.72,
    baseAltitudeMetres: 650,
    topAltitudeMetres: 2350,
    weatherPeriodMetres: 88000,
    vdbBlendWeight: 0.0,
    shapeErosion: 0.66,
    detailErosion: 0.5,
    curlStrengthMetres: 94,
    curlWispiness: 0.5,
    powderStrength: 0.54,
  },
};

function parseInitialParams(): {
  settingsPatch: Partial<UnifiedCloudSettings>;
  preset: string;
  timePreset: string;
  motion: 'none' | 'lateral';
  hudVisible: boolean;
  pipelineVersion: 'v1' | 'v2' | 'low3d';
  low3dDebug: 'full' | 'silhouette' | 'slice' | undefined;
  low3dDetail: number | undefined;
  low3dMode: 'physical' | 'cinematic' | undefined;
  low3dMacro: 'plume' | 'fluid' | undefined;
} {
  const sp = new URLSearchParams(window.location.search);
  const patch: Record<string, unknown> = {};
  const q = sp.get('quality');
  if (q === 'low' || q === 'medium' || q === 'high' || q === 'reference') {
    patch.quality = q;
  }
  const l = sp.get('lighting');
  if (l === 'analytic' || l === 'teacher' || l === 'student') {
    patch.lightingMode = l;
  }
  const t = sp.get('tone');
  if (t === 'agx' || t === 'cesiumAces' || t === 'ueFilmic') {
    patch.toneMapper = t;
  }
  const exp = sp.get('exposure');
  if (exp === 'auto' || exp === 'fixed') {
    patch.exposureMode = exp;
  }
  const numParam = (key: string, target: string): void => {
    const raw = sp.get(key);
    if (raw !== null && raw.length > 0) {
      const n = Number(raw);
      if (Number.isFinite(n)) {
        patch[target] = n;
      }
    }
  };
  const lr = sp.get('lowregime');
  if (
    lr === 'cumulusHumilis' ||
    lr === 'cumulusMediocris' ||
    lr === 'cumulusCongestus' ||
    lr === 'stratocumulus' ||
    lr === 'cumulusRadiatus' ||
    lr === 'stratusOvercast'
  ) {
    Object.assign(patch, LOW_REGIME_PRESETS[lr]);
  }
  const shapeParam = sp.get('shape');
  if (shapeParam === 'natural' || shapeParam === 'sculpted') {
    patch.cloudShapeStyle = shapeParam;
  }
  numParam('ev', 'exposureEV100');
  numParam('coverage', 'coverage');
  numParam('density', 'densityScale');
  numParam('vdb', 'vdbBlendWeight');
  numParam('bounces', 'teacherMaxBounces');
  numParam('wind', 'windSpeedMetresPerSecond');
  const lowParam = sp.get('low');
  if (lowParam === '0' || lowParam === 'false') {
    patch.lowCloudEnabled = false;
  }
  if (lowParam === '1' || lowParam === 'true') {
    patch.lowCloudEnabled = true;
  }
  const hp = sp.get('highpack');
  const hpAlias: Readonly<Record<string, UnifiedCloudHighPack>> = {
    synoptic: 'synoptic',
    altocumulusRadiatus: 'altocumulusRadiatus',
    altocumulusFrontal: 'altocumulusFrontal',
    altocumulusUndulatus: 'altocumulusUndulatus',
    cirrostratusFibratus: 'cirrostratusFibratus',
    cirrusVertebratus: 'cirrusVertebratus',
    ue59: 'altocumulusRadiatus',
    ue59Sea: 'altocumulusRadiatus',
    ue59Bank: 'altocumulusFrontal',
    ue59Wave: 'altocumulusUndulatus',
    ue59Veil: 'cirrostratusFibratus',
    ue59Cirrus: 'cirrusVertebratus',
  };
  if (hp && hpAlias[hp]) {
    patch.highCloudPack = hpAlias[hp];
  }
  const mt = sp.get('midtype');
  if (mt && isMidCloudType(mt)) {
    const spec = midCloudSpecies[mt];
    patch.midCloudType = spec.id;
    patch.midCloudAltitudeMetres = spec.defaultAltitudeMetres;
    patch.midCloudCoverage = spec.defaultCoverage;
    patch.midCloudDensity = spec.defaultDensity;
    patch.midCloudPeriodMetres = spec.defaultPeriodMetres;
    patch.midCloudEnabled = true;
  }
  const ht = sp.get('hightype');
  if (ht && isHighCloudType(ht)) {
    const spec = highCloudSpecies[ht];
    patch.highCloudType = spec.id;
    patch.highCirrusAltitudeMetres = spec.defaultAltitudeMetres;
    patch.highCirrusCoverage = spec.defaultCoverage;
    patch.highCirrusDensity = spec.defaultDensity;
    patch.highCirrusPeriodMetres = spec.defaultPeriodMetres;
    patch.highCloudEnabled = true;
  }
  const midParam = sp.get('mid');
  if (midParam === '0' || midParam === 'false') {
    patch.midCloudEnabled = false;
  }
  if (midParam === '1' || midParam === 'true') {
    patch.midCloudEnabled = true;
  }
  const highParam = sp.get('high');
  if (highParam === '0' || highParam === 'false') {
    patch.highCloudEnabled = false;
  }
  if (highParam === '1' || highParam === 'true') {
    patch.highCloudEnabled = true;
  }

  const presetRaw = sp.get('preset') ?? 'lowUp';
  const preset = CAMERA_PRESETS[presetRaw] ? presetRaw : 'lowUp';
  const timeRaw = sp.get('time') ?? 'noon';
  const timePreset = TIME_PRESETS[timeRaw] ? timeRaw : 'noon';
  const motion = sp.get('motion') === 'lateral' ? 'lateral' : 'none';
  const hudVisible = sp.get('hud') !== '0';
  const pipelineRaw = sp.get('pipeline');
  const pipelineVersion: 'v1' | 'v2' | 'low3d' =
    pipelineRaw === 'v2' ? 'v2' : pipelineRaw === 'low3d' ? 'low3d' : 'v1';
  const low3dDebugRaw = sp.get('low3dDebug');
  const low3dDebug =
    low3dDebugRaw === 'full' || low3dDebugRaw === 'silhouette' || low3dDebugRaw === 'slice'
      ? low3dDebugRaw
      : undefined;
  const low3dDetailRaw = sp.get('low3dDetail');
  const low3dDetailNum = low3dDetailRaw === null ? Number.NaN : Number(low3dDetailRaw);
  const low3dDetail = Number.isFinite(low3dDetailNum) ? Math.min(1, Math.max(0, low3dDetailNum)) : undefined;
  const low3dModeRaw = sp.get('low3dMode');
  const low3dMode =
    low3dModeRaw === 'physical' || low3dModeRaw === 'cinematic' ? low3dModeRaw : undefined;
  const low3dMacroRaw = sp.get('low3dMacro');
  const low3dMacro =
    low3dMacroRaw === 'plume' || low3dMacroRaw === 'fluid' ? low3dMacroRaw : undefined;
  return {
    settingsPatch: patch as Partial<UnifiedCloudSettings>,
    preset,
    timePreset,
    motion,
    hudVisible,
    pipelineVersion,
    low3dDebug,
    low3dDetail,
    low3dMode,
    low3dMacro,
  };
}

const initParams = parseInitialParams();
activePreset = initParams.preset;
activeTimePreset = initParams.timePreset;
activeMotion = initParams.motion;
currentCamera = { ...CAMERA_PRESETS[activePreset]! };
currentSettings = normalizeUnifiedCloudSettings(initParams.settingsPatch, defaultUnifiedCloudSettings);

function setHudVisible(visible: boolean): void {
  hudPanel.classList.toggle('collapsed', !visible);
  hudToggle.textContent = visible ? '隐藏面板' : '控制面板';
}
setHudVisible(initParams.hudVisible);
hudToggle.addEventListener('click', () => {
  setHudVisible(hudPanel.classList.contains('collapsed'));
});

function showError(message: string): void {
  collectedErrors.push(message);
  console.error('[UnifiedCloudLab]', message);
  errorBanner.textContent = `WebGPU / Worker Error: ${message}`;
  errorBanner.classList.add('visible');
}

function physicalCanvasSize(): { width: number; height: number } {
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const rect = canvas.getBoundingClientRect();
  return {
    width: Math.max(1, Math.round((rect.width || window.innerWidth) * dpr)),
    height: Math.max(1, Math.round((rect.height || window.innerHeight) * dpr)),
  };
}

function updateViewportBadge(): void {
  const spec = unifiedCloudQualitySpecs[currentSettings.quality];
  const lightingLabel =
    currentSettings.lightingMode === 'teacher'
      ? `teacher MC (${liveTeacherSamples} spp · 不计耗时)`
      : currentSettings.lightingMode === 'student'
        ? 'student (M3 预留→analytic)'
        : 'analytic';
  const expText =
    currentSettings.exposureMode === 'auto' ? 'EV auto' : `EV ${currentSettings.exposureEV100.toFixed(1)}`;
  const vendor = adapterMeta.vendor ? adapterMeta.vendor.toUpperCase() : 'INIT';
  const motionTag = activeMotion === 'lateral' ? ' · lateral' : '';
  const cloudMs =
    latestTiming && latestTiming.timestampsSupported && currentSettings.lightingMode !== 'teacher'
      ? ` · cloud ${latestTiming.cloudTotalMs.toFixed(2)}ms`
      : '';
  const activeLayers: string[] = [];
  if (currentSettings.lowCloudEnabled) {
    activeLayers.push(`CL(${currentSettings.lowCloudRegime})`);
  }
  if (currentSettings.midCloudEnabled) {
    activeLayers.push(`CM(${currentSettings.midCloudType})`);
  }
  if (currentSettings.highCloudEnabled) {
    activeLayers.push(`CH(${currentSettings.highCloudType})`);
  }
  const layerTag = activeLayers.length > 0 ? activeLayers.join('+') : 'clouds off';
  const compMs =
    latestTiming && latestTiming.timestampsSupported
      ? ` · comp ${latestTiming.compositeMs.toFixed(2)}ms`
      : '';
  badgeEl.textContent =
    `UnifiedCloud M2 | ${activePreset} / ${activeTimePreset} (sun ${currentSunElevDeg.toFixed(1)}°) | ` +
    `${spec.id} (${spec.bayerStride}×${spec.bayerStride}) | ${lightingLabel} | ` +
    `${layerTag} | ` +
    `${currentSettings.toneMapper} ${expText} | ${currentWidth}×${currentHeight} | ${vendor}${motionTag}${cloudMs}${compMs}`;
}

function fmtMs(val: number | undefined, supported: boolean): string {
  if (!supported || val === undefined || !Number.isFinite(val)) {
    return '—';
  }
  return `${val.toFixed(2)} ms`;
}

function updateTelemetryPanel(): void {
  const t = latestTiming;
  const sup = Boolean(t?.timestampsSupported);
  const spec = unifiedCloudQualitySpecs[currentSettings.quality];
  const cloudTotalEl = document.getElementById('stat-cloud-total')!;
  const budgetEl = document.getElementById('stat-cloud-budget')!;
  if (currentSettings.lightingMode === 'teacher') {
    cloudTotalEl.textContent = '不计入预算';
    cloudTotalEl.className = 'stat-val neutral';
    budgetEl.textContent = 'Teacher 真值模式';
  } else {
    cloudTotalEl.textContent = fmtMs(t?.cloudTotalMs, sup);
    if (sup && t && spec.budgetMs !== null) {
      cloudTotalEl.className =
        t.cloudTotalMs <= spec.budgetMs
          ? 'stat-val pass'
          : t.cloudTotalMs <= spec.budgetMs * 1.15
            ? 'stat-val warn'
            : 'stat-val fail';
      budgetEl.textContent = `预算 ≤ ${spec.budgetMs.toFixed(1)} ms`;
    } else {
      cloudTotalEl.className = 'stat-val neutral';
      budgetEl.textContent = spec.budgetMs === null ? '无预算限制 (1×1)' : '无 timestamp-query';
    }
  }
  document.getElementById('stat-march')!.textContent = fmtMs(t?.cloudMarchMs, sup);
  document.getElementById('stat-resolve')!.textContent = fmtMs(t?.cloudResolveMs, sup);
  document.getElementById('stat-atmo')!.textContent = fmtMs(t?.atmosphereViewMs, sup);
  document.getElementById('stat-teacher')!.textContent =
    currentSettings.lightingMode === 'teacher'
      ? `${fmtMs(t?.teacherPassMs, sup)} · ${t?.teacherSamples ?? 0} spp`
      : '未启用';
  document.getElementById('stat-composite')!.textContent = fmtMs(t?.compositeMs, sup);
  document.getElementById('stat-span')!.textContent = fmtMs(t?.totalGpuSpanMs, sup);
  document.getElementById('stat-fps')!.textContent = t ? `${t.submitFps.toFixed(1)} FPS` : '—';
  document.getElementById('stat-cpu')!.textContent = t ? `${t.cpuEncodeMs.toFixed(2)} ms` : '—';
  document.getElementById('stat-moon')!.textContent = t
    ? t.secondaryMoonSkipped
      ? '已剔除 (省 50%)'
      : '参与计算'
    : '—';
  document.getElementById('stat-res')!.textContent = `${liveResources} obj · err ${collectedErrors.length}`;
  document.getElementById('stat-gpu')!.textContent =
    adapterMeta.description || `${adapterMeta.vendor} ${adapterMeta.architecture}`.trim() || '—';
}

const worker = new Worker('/build/sceneWorker.js', { type: 'module' });

function rpc<T = unknown>(payload: Record<string, unknown>, timeoutMs = 120000): Promise<T> {
  const id = nextRpcId++;
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      pendingRpc.delete(id);
      reject(new Error(`Worker RPC timed out (${String(payload.type)}) after ${timeoutMs} ms`));
    }, timeoutMs);
    pendingRpc.set(id, {
      resolve: (val) => {
        window.clearTimeout(timer);
        resolve(val as T);
      },
      reject: (err) => {
        window.clearTimeout(timer);
        reject(err);
      },
    });
    worker.postMessage({ ...payload, id });
  });
}

let resolveReady!: (val: unknown) => void;
let rejectReady!: (err: Error) => void;
const readyPromise = new Promise<unknown>((resolve, reject) => {
  resolveReady = resolve;
  rejectReady = reject;
});

worker.addEventListener('error', (ev) => {
  const msg = ev.message || 'Unknown worker script error';
  showError(msg);
  rejectReady(new Error(msg));
});

worker.addEventListener('message', (ev: MessageEvent) => {
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') {
    return;
  }
  switch (msg.type) {
    case 'ready':
      startupMs = msg.startupMs;
      adapterMeta = msg.adapter;
      currentSettings = msg.settings;
      currentCamera = msg.camera;
      currentWidth = msg.width;
      currentHeight = msg.height;
      liveResources = msg.liveResources;
      syncControlsFromState();
      updateViewportBadge();
      updateTelemetryPanel();
      if (activeMotion === 'lateral') {
        worker.postMessage({ type: 'setMotion', mode: 'lateral' });
      }
      resolveReady({
        startupMs,
        adapter: adapterMeta,
        timestampsSupported: msg.timestampsSupported,
        width: currentWidth,
        height: currentHeight,
        settings: currentSettings,
        camera: currentCamera,
        liveResources,
      });
      break;
    case 'telemetry':
      latestTiming = msg.timing;
      liveTeacherSamples =
        typeof msg.teacherSamples === 'number' ? msg.teacherSamples : (msg.timing?.teacherSamples ?? 0);
      currentSunElevDeg = msg.sunElevDeg;
      currentCamera = msg.camera;
      currentWidth = msg.width;
      currentHeight = msg.height;
      liveResources = msg.liveResources;
      updateViewportBadge();
      updateTelemetryPanel();
      break;
    case 'gpuError':
      showError(String(msg.message));
      break;
    case 'fatal':
      showError(String(msg.message));
      rejectReady(new Error(String(msg.message)));
      break;
    case 'ack':
    case 'benchDone':
    case 'teacherDone':
    case 'inspectResult':
    case 'destroyed': {
      const entry = pendingRpc.get(msg.id);
      if (entry) {
        pendingRpc.delete(msg.id);
        entry.resolve(msg);
      }
      break;
    }
  }
});

// Build HUD interactive controls.
interface SliderDef {
  key: keyof UnifiedCloudSettings;
  label: string;
  min: number;
  max: number;
  step: number;
  fmt: (v: number) => string;
}

const LOW_MACRO_SLIDERS: readonly SliderDef[] = [
  { key: 'coverage', label: '云量 Coverage', min: 0, max: 1, step: 0.01, fmt: (v) => v.toFixed(2) },
  {
    key: 'densityScale',
    label: '密度倍率 Density',
    min: 0.1,
    max: 2.5,
    step: 0.02,
    fmt: (v) => `${v.toFixed(2)}×`,
  },
  {
    key: 'baseAltitudeMetres',
    label: '云底高度 Base (LCL)',
    min: 300,
    max: 4000,
    step: 25,
    fmt: (v) => `${Math.round(v)} m`,
  },
  {
    key: 'topAltitudeMetres',
    label: '云顶高度 Top',
    min: 1400,
    max: 7500,
    step: 50,
    fmt: (v) => `${Math.round(v)} m`,
  },
  {
    key: 'weatherPeriodMetres',
    label: '天气水平周期 Scale',
    min: 16000,
    max: 120000,
    step: 1000,
    fmt: (v) => `${Math.round(v / 1000)} km`,
  },
  { key: 'vdbBlendWeight', label: 'VDB 英雄塔融合', min: 0, max: 1, step: 0.02, fmt: (v) => v.toFixed(2) },
];

const LOW_MORPH_SLIDERS: readonly SliderDef[] = [
  { key: 'shapeErosion', label: '主形状侵蚀 Shape', min: 0, max: 1, step: 0.01, fmt: (v) => v.toFixed(2) },
  { key: 'detailErosion', label: '细节侵蚀 Detail', min: 0, max: 1, step: 0.01, fmt: (v) => v.toFixed(2) },
  {
    key: 'curlStrengthMetres',
    label: '旋度扰动 Curl',
    min: 0,
    max: 400,
    step: 5,
    fmt: (v) => `${Math.round(v)} m`,
  },
  { key: 'curlWispiness', label: '边缘拉丝 Wisp', min: 0, max: 1, step: 0.02, fmt: (v) => v.toFixed(2) },
  { key: 'detailCrispness', label: '细节锐度 Crisp', min: 0, max: 1, step: 0.02, fmt: (v) => v.toFixed(2) },
  { key: 'powderStrength', label: '糖粉明暗 Powder', min: 0, max: 1, step: 0.02, fmt: (v) => v.toFixed(2) },
];

const LOW_LIGHT_SLIDERS: readonly SliderDef[] = [
  {
    key: 'multiScatterGain',
    label: '多散射增益 MS',
    min: 0.3,
    max: 1.8,
    step: 0.02,
    fmt: (v) => v.toFixed(2),
  },
  { key: 'skyAmbientGain', label: '天光补光 Sky', min: 0.3, max: 2.2, step: 0.02, fmt: (v) => v.toFixed(2) },
  {
    key: 'groundBounceGain',
    label: '地表反弹 Ground',
    min: 0,
    max: 2.2,
    step: 0.05,
    fmt: (v) => v.toFixed(2),
  },
  {
    key: 'windSpeedMetresPerSecond',
    label: '低空风速 Wind',
    min: 0,
    max: 40,
    step: 0.5,
    fmt: (v) => `${v.toFixed(1)} m/s`,
  },
];

const MID_SHELL_SLIDERS: readonly SliderDef[] = [
  {
    key: 'midCloudCoverage',
    label: '中云覆盖 Coverage',
    min: 0,
    max: 1,
    step: 0.01,
    fmt: (v) => v.toFixed(2),
  },
  {
    key: 'midCloudDensity',
    label: '中云厚度 Tau',
    min: 0,
    max: 2.6,
    step: 0.02,
    fmt: (v) => `${v.toFixed(2)}×`,
  },
  {
    key: 'midCloudAltitudeMetres',
    label: '中云高度 Alt',
    min: 2500,
    max: 8500,
    step: 100,
    fmt: (v) => `${(v / 1000).toFixed(1)} km`,
  },
  {
    key: 'midCloudPeriodMetres',
    label: '中云周期 Scale',
    min: 10000,
    max: 120000,
    step: 1000,
    fmt: (v) => `${Math.round(v / 1000)} km`,
  },
];

const HIGH_SHELL_SLIDERS: readonly SliderDef[] = [
  {
    key: 'highCirrusCoverage',
    label: '高云覆盖 Coverage',
    min: 0,
    max: 1,
    step: 0.01,
    fmt: (v) => v.toFixed(2),
  },
  {
    key: 'highCirrusDensity',
    label: '高云厚度 Tau',
    min: 0,
    max: 2.6,
    step: 0.02,
    fmt: (v) => `${v.toFixed(2)}×`,
  },
  {
    key: 'highCirrusAltitudeMetres',
    label: '高云高度 Alt',
    min: 5500,
    max: 15000,
    step: 100,
    fmt: (v) => `${(v / 1000).toFixed(1)} km`,
  },
  {
    key: 'highCirrusPeriodMetres',
    label: '高云周期 Scale',
    min: 16000,
    max: 120000,
    step: 1000,
    fmt: (v) => `${Math.round(v / 1000)} km`,
  },
];

const HIGH_MORPH_SLIDERS: readonly SliderDef[] = [
  {
    key: 'highShapeErosion',
    label: '主形状侵蚀 Shape',
    min: 0,
    max: 1,
    step: 0.01,
    fmt: (v) => v.toFixed(2),
  },
  {
    key: 'highDetailErosion',
    label: '细节侵蚀 Detail',
    min: 0,
    max: 1,
    step: 0.01,
    fmt: (v) => v.toFixed(2),
  },
  {
    key: 'highCurlStrengthMetres',
    label: '流场扰动 Curl',
    min: 0,
    max: 400,
    step: 5,
    fmt: (v) => `${Math.round(v)} m`,
  },
  {
    key: 'highPowderStrength',
    label: '逆光明暗 Powder',
    min: 0,
    max: 1,
    step: 0.02,
    fmt: (v) => v.toFixed(2),
  },
];

const HIGH_LIGHT_SLIDERS: readonly SliderDef[] = [
  {
    key: 'highMultiScatterGain',
    label: '多散射增益 MS',
    min: 0.3,
    max: 1.8,
    step: 0.02,
    fmt: (v) => v.toFixed(2),
  },
  {
    key: 'highSkyAmbientGain',
    label: '天光补光 Sky',
    min: 0.3,
    max: 2.2,
    step: 0.02,
    fmt: (v) => v.toFixed(2),
  },
  {
    key: 'highGroundBounceGain',
    label: '地表反弹 Ground',
    min: 0,
    max: 2.2,
    step: 0.05,
    fmt: (v) => v.toFixed(2),
  },
  {
    key: 'highWindSpeedMetresPerSecond',
    label: '高空急流 Jet Wind',
    min: 0,
    max: 80,
    step: 1,
    fmt: (v) => `${v.toFixed(0)} m/s`,
  },
];

const DYNAMICS_SLIDERS: readonly SliderDef[] = [
  {
    key: 'windHeadingDeg',
    label: '基底风向 Heading',
    min: 0,
    max: 359,
    step: 1,
    fmt: (v) => `${Math.round(v)}°`,
  },
  {
    key: 'windShearDeg',
    label: '垂直风切变 Ekman Shear',
    min: -90,
    max: 90,
    step: 1,
    fmt: (v) => `${v > 0 ? '+' : ''}${Math.round(v)}°`,
  },
];

const GLOBAL_CLOUD_SLIDERS: readonly SliderDef[] = [
  {
    key: 'globalCloudBlend',
    label: '全球宏观融合 Blend',
    min: 0.0,
    max: 1.0,
    step: 0.02,
    fmt: (v) => `${Math.round(v * 100)}%`,
  },
  {
    key: 'globalCloudLongitudeOffsetDeg',
    label: '经度相位偏移 Lon',
    min: -180.0,
    max: 180.0,
    step: 1.0,
    fmt: (v) => `${v > 0 ? '+' : ''}${Math.round(v)}°`,
  },
];

const GLOBAL_SLIDERS: readonly SliderDef[] = [
  {
    key: 'teacherMaxBounces',
    label: 'Teacher 反弹次数',
    min: 1,
    max: 64,
    step: 1,
    fmt: (v) => `${Math.round(v)}`,
  },
];

const SUN_OPTICS_SLIDERS: readonly SliderDef[] = [
  {
    key: 'sunAngularScale',
    label: '视半径倍率 Disk',
    min: 0.5,
    max: 3.0,
    step: 0.05,
    fmt: (v) => `${v.toFixed(2)}× (${(0.533 * v).toFixed(2)}°)`,
  },
  {
    key: 'sunCoronaScale',
    label: '日冕火球尺度 Corona',
    min: 0.2,
    max: 2.2,
    step: 0.02,
    fmt: (v) => `${v.toFixed(2)}×`,
  },
  {
    key: 'sunCoronaIntensity',
    label: '衍射华强度 Intensity',
    min: 0.0,
    max: 2.2,
    step: 0.02,
    fmt: (v) => `${v.toFixed(2)}×`,
  },
  {
    key: 'sunBloomIntensity',
    label: '镜头眩光 Bloom',
    min: 0.0,
    max: 2.2,
    step: 0.02,
    fmt: (v) => `${v.toFixed(2)}×`,
  },
  {
    key: 'sunHazeBias',
    label: '气溶胶湿润度 Haze',
    min: 0.0,
    max: 2.0,
    step: 0.02,
    fmt: (v) => `${v.toFixed(2)}×`,
  },
  {
    key: 'sunWarmth',
    label: '暖金珊瑚色度 Warmth',
    min: 0.0,
    max: 1.6,
    step: 0.02,
    fmt: (v) => `${v.toFixed(2)}×`,
  },
];

const MOON_OPTICS_SLIDERS: readonly SliderDef[] = [
  {
    key: 'moonAngularScale',
    label: '视半径倍率 Disk',
    min: 0.5,
    max: 4.0,
    step: 0.05,
    fmt: (v) => `${v.toFixed(2)}× (${(0.518 * v).toFixed(2)}°)`,
  },
  {
    key: 'moonPhaseDeg',
    label: '月相角 Phase (<0 自动)',
    min: -1,
    max: 360,
    step: 1,
    fmt: (v) =>
      v < 0
        ? 'auto 历表'
        : `${Math.round(v)}° (${v < 15 || v > 345 ? '新月' : v < 75 ? '峨眉' : v < 115 ? '上弦' : v < 165 ? '盈凸' : v < 195 ? '满月' : v < 245 ? '亏凸' : v < 285 ? '下弦' : '残月'})`,
  },
  {
    key: 'moonDetailContrast',
    label: '月海反差 Maria',
    min: 0.0,
    max: 1.5,
    step: 0.02,
    fmt: (v) => `${v.toFixed(2)}×`,
  },
  {
    key: 'moonCoronaScale',
    label: '月华尺度 Corona',
    min: 0.2,
    max: 2.2,
    step: 0.02,
    fmt: (v) => `${v.toFixed(2)}×`,
  },
  {
    key: 'moonCoronaIntensity',
    label: '月华 & 银边 Bloom',
    min: 0.0,
    max: 2.2,
    step: 0.02,
    fmt: (v) => `${v.toFixed(2)}×`,
  },
  {
    key: 'moonTintWarmth',
    label: '冷银↔丰收↔血月 Tint',
    min: -1.0,
    max: 1.5,
    step: 0.02,
    fmt: (v) => (v > 0 ? `+${v.toFixed(2)}` : v.toFixed(2)),
  },
];

interface SliderBinding {
  readonly row: HTMLLabelElement;
  readonly nameEl: HTMLSpanElement;
  readonly input: HTMLInputElement;
  readonly valEl: HTMLSpanElement;
  readonly def: SliderDef;
}

const sliderInputs = new Map<string, SliderBinding[]>();
const evSlider = document.getElementById('slider-ev') as HTMLInputElement;
const evValueEl = document.getElementById('val-ev') as HTMLSpanElement;

type GlobalCloudSource = 'nasa' | 'procedural';
let activeGlobalCloudSource: GlobalCloudSource = 'nasa';

async function setGlobalCloudSource(source: GlobalCloudSource): Promise<GlobalCloudSource> {
  const normalized: GlobalCloudSource = source === 'procedural' ? 'procedural' : 'nasa';
  activeGlobalCloudSource = normalized;
  syncControlsFromState();
  const res = await rpc<{ source: GlobalCloudSource }>({ type: 'setGlobalCloudSource', source: normalized });
  if (res?.source) {
    activeGlobalCloudSource = res.source;
    syncControlsFromState();
  }
  return activeGlobalCloudSource;
}

async function applySettings(patch: Partial<UnifiedCloudSettings>): Promise<UnifiedCloudSettings> {
  currentSettings = normalizeUnifiedCloudSettings(patch, currentSettings);
  syncControlsFromState();
  updateViewportBadge();
  const res = (await rpc<{ settings: UnifiedCloudSettings }>({ type: 'setSettings', patch })) ?? {
    settings: currentSettings,
  };
  currentSettings = res.settings;
  syncControlsFromState();
  updateViewportBadge();
  return currentSettings;
}

async function applyPreset(name: string): Promise<CameraSpec> {
  const spec = CAMERA_PRESETS[name];
  if (!spec) {
    throw new Error(`Unknown camera preset: ${name}`);
  }
  activePreset = name;
  activeMotion = 'none';
  worker.postMessage({ type: 'setMotion', mode: 'none' });
  currentCamera = {
    longitude: spec.longitude,
    latitude: spec.latitude,
    altitude: spec.altitude,
    headingDeg: spec.headingDeg,
    pitchDeg: spec.pitchDeg,
    fovDeg: spec.fovDeg,
  };
  syncControlsFromState();
  updateViewportBadge();
  await rpc({ type: 'setCamera', camera: currentCamera, cut: true });
  return currentCamera;
}

async function applyTimePreset(name: string): Promise<void> {
  if (!TIME_PRESETS[name]) {
    throw new Error(`Unknown time preset: ${name}`);
  }
  activeTimePreset = name;
  syncControlsFromState();
  updateViewportBadge();
  await rpc({ type: 'setTime', preset: name });
}

async function applyWeatherPreset(id: UnifiedCloudWeatherPreset): Promise<UnifiedCloudSettings> {
  const spec = unifiedCloudWeatherPresets[id];
  if (!spec) {
    throw new Error(`Unknown weather preset: ${id}`);
  }
  activeWeatherPreset = id;
  await applyTimePreset(spec.recommendedTimePreset);
  const next = await applySettings(spec.settings);
  activeWeatherPreset = id;
  syncControlsFromState();
  return next;
}

function buildControls(): void {
  const weatherGroup = document.getElementById('weather-presets')!;
  for (const spec of unifiedCloudWeatherPresetList) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = spec.id === 'marineOvercast' ? 'chip wide' : 'chip';
    btn.dataset.weatherpreset = spec.id;
    btn.textContent = spec.shortLabel;
    btn.title = spec.label;
    btn.addEventListener('click', () => void applyWeatherPreset(spec.id));
    weatherGroup.appendChild(btn);
  }
  document.getElementById('btn-supp-toggle')!.addEventListener('click', () => {
    activeWeatherPreset = undefined;
    void applySettings({ convectiveSuppression: !currentSettings.convectiveSuppression });
  });

  const camGroup = document.getElementById('camera-presets')!;
  for (const [key, spec] of Object.entries(CAMERA_PRESETS)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip';
    btn.dataset.preset = key;
    btn.textContent = spec.label;
    btn.addEventListener('click', () => void applyPreset(key));
    camGroup.appendChild(btn);
  }

  const timeGroup = document.getElementById('time-presets')!;
  for (const [key, spec] of Object.entries(TIME_PRESETS)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip';
    btn.dataset.time = key;
    btn.textContent = spec.label;
    btn.addEventListener('click', () => void applyTimePreset(key));
    timeGroup.appendChild(btn);
  }

  const motionBtn = document.getElementById('btn-motion') as HTMLButtonElement;
  motionBtn.addEventListener('click', () => {
    activeMotion = activeMotion === 'lateral' ? 'none' : 'lateral';
    worker.postMessage({ type: 'setMotion', mode: activeMotion });
    syncControlsFromState();
    updateViewportBadge();
  });

  const lowToggleBtn = document.getElementById('btn-low-toggle') as HTMLButtonElement;
  lowToggleBtn.addEventListener('click', () => {
    void applySettings({ lowCloudEnabled: !currentSettings.lowCloudEnabled });
  });
  const midToggleBtn = document.getElementById('btn-mid-toggle') as HTMLButtonElement;
  midToggleBtn.addEventListener('click', () => {
    void applySettings({ midCloudEnabled: !currentSettings.midCloudEnabled });
  });
  const highToggleBtn = document.getElementById('btn-high-toggle') as HTMLButtonElement;
  highToggleBtn.addEventListener('click', () => {
    void applySettings({ highCloudEnabled: !currentSettings.highCloudEnabled });
  });

  const buildMidPatch = (id: UnifiedCloudMidType): Partial<UnifiedCloudSettings> => {
    const spec = midCloudSpecies[id];
    return {
      midCloudEnabled: true,
      midCloudType: spec.id,
      midCloudAltitudeMetres: spec.defaultAltitudeMetres,
      midCloudCoverage: spec.defaultCoverage,
      midCloudDensity: spec.defaultDensity,
      midCloudPeriodMetres: spec.defaultPeriodMetres,
    };
  };
  const buildHighPatch = (id: UnifiedCloudHighType): Partial<UnifiedCloudSettings> => {
    const spec = highCloudSpecies[id];
    return {
      highCloudEnabled: true,
      highCloudType: spec.id,
      highCirrusAltitudeMetres: spec.defaultAltitudeMetres,
      highCirrusCoverage: spec.defaultCoverage,
      highCirrusDensity: spec.defaultDensity,
      highCirrusPeriodMetres: spec.defaultPeriodMetres,
    };
  };

  // Populate mid (CM) and high (CH) species selectors directly from the shared CloudShellCatalog registry.
  const midGrid = document.getElementById('mid-type-grid')!;
  for (const spec of midCloudSpeciesList) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip';
    btn.dataset.midtype = spec.id;
    btn.textContent = spec.shortLabel;
    btn.title = `${spec.label} (${spec.wmoCode})`;
    btn.addEventListener('click', () => void applySettings(buildMidPatch(spec.id)));
    midGrid.appendChild(btn);
  }
  const highGrid = document.getElementById('high-type-grid')!;
  for (const spec of highCloudSpeciesList) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = spec.id === 'cirrusJet' ? 'chip wide' : 'chip';
    btn.dataset.hightype = spec.id;
    btn.textContent = spec.shortLabel;
    btn.title = `${spec.label} (${spec.wmoCode})`;
    btn.addEventListener('click', () => void applySettings(buildHighPatch(spec.id)));
    highGrid.appendChild(btn);
  }

  document.getElementById('btn-mid-reset')!.addEventListener('click', () => {
    void applySettings(buildMidPatch(currentSettings.midCloudType));
  });
  document.getElementById('btn-high-reset')!.addEventListener('click', () => {
    void applySettings(buildHighPatch(currentSettings.highCloudType));
  });

  document.querySelectorAll<HTMLButtonElement>('[data-lowregime]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const regime = btn.dataset.lowregime as UnifiedCloudLowRegime;
      // Independent low-cloud WMO presets never mutate high-altitude cloud parameters.
      void applySettings(LOW_REGIME_PRESETS[regime] ?? { lowCloudRegime: regime });
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-shapestyle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const style = btn.dataset.shapestyle as UnifiedCloudShapeStyle;
      void applySettings({ cloudShapeStyle: style });
    });
  });

  document.getElementById('btn-low-reset')!.addEventListener('click', () => {
    const d = defaultUnifiedCloudSettings;
    const preset = LOW_REGIME_PRESETS[currentSettings.lowCloudRegime];
    void applySettings({
      ...preset,
      multiScatterGain: d.multiScatterGain,
      skyAmbientGain: d.skyAmbientGain,
      groundBounceGain: d.groundBounceGain,
      windSpeedMetresPerSecond: d.windSpeedMetresPerSecond,
    });
  });

  const setActiveTab = (tabId: string): void => {
    document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((b) => {
      const on = b.dataset.tab === tabId;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    document.querySelectorAll<HTMLElement>('.tab-pane').forEach((pane) => {
      pane.classList.toggle('active', pane.id === `tab-${tabId}`);
    });
  };
  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => setActiveTab(btn.dataset.tab ?? 'low'));
  });

  document.querySelectorAll<HTMLButtonElement>('[data-quality]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void applySettings({ quality: btn.dataset.quality as UnifiedCloudQuality });
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-lighting]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void applySettings({ lightingMode: btn.dataset.lighting as UnifiedCloudLightingMode });
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-tone]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void applySettings({ toneMapper: btn.dataset.tone as UnifiedCloudToneMapper });
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-exposure]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void applySettings({ exposureMode: btn.dataset.exposure as 'auto' | 'fixed' });
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-sunpreset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.sunpreset as UnifiedCloudSunPreset;
      const spec = unifiedCloudSunPresets[id];
      if (!spec) {
        return;
      }
      void applySettings({
        sunPreset: spec.id,
        sunAngularScale: spec.sunAngularScale,
        sunCoronaScale: spec.sunCoronaScale,
        sunCoronaIntensity: spec.sunCoronaIntensity,
        sunBloomIntensity: spec.sunBloomIntensity,
        sunHazeBias: spec.sunHazeBias,
        sunWarmth: spec.sunWarmth,
      });
    });
  });

  document.getElementById('btn-sun-reset')!.addEventListener('click', () => {
    const def = unifiedCloudSunPresets.harborMarine;
    void applySettings({
      sunPreset: def.id,
      sunAngularScale: def.sunAngularScale,
      sunCoronaScale: def.sunCoronaScale,
      sunCoronaIntensity: def.sunCoronaIntensity,
      sunBloomIntensity: def.sunBloomIntensity,
      sunHazeBias: def.sunHazeBias,
      sunWarmth: def.sunWarmth,
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-moonpreset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.moonpreset as UnifiedCloudMoonPreset;
      const spec = unifiedCloudMoonPresets[id];
      if (!spec) {
        return;
      }
      void applySettings({
        moonPreset: spec.id,
        moonAngularScale: spec.moonAngularScale,
        moonPhaseDeg: spec.moonPhaseDeg,
        moonDetailContrast: spec.moonDetailContrast,
        moonCoronaScale: spec.moonCoronaScale,
        moonCoronaIntensity: spec.moonCoronaIntensity,
        moonTintWarmth: spec.moonTintWarmth,
      });
    });
  });

  document.getElementById('btn-moon-reset')!.addEventListener('click', () => {
    const def = unifiedCloudMoonPresets.clearFullMoon;
    void applySettings({
      moonPreset: def.id,
      moonAngularScale: def.moonAngularScale,
      moonPhaseDeg: def.moonPhaseDeg,
      moonDetailContrast: def.moonDetailContrast,
      moonCoronaScale: def.moonCoronaScale,
      moonCoronaIntensity: def.moonCoronaIntensity,
      moonTintWarmth: def.moonTintWarmth,
    });
  });

  evSlider.addEventListener('input', () => {
    const v = Number(evSlider.value);
    evValueEl.textContent = v.toFixed(1);
    currentSettings = normalizeUnifiedCloudSettings(
      { exposureMode: 'fixed', exposureEV100: v },
      currentSettings
    );
    worker.postMessage({ type: 'setSettings', patch: { exposureMode: 'fixed', exposureEV100: v } });
    syncControlsFromState();
    updateViewportBadge();
  });

  const mountSliders = (container: HTMLElement, defs: readonly SliderDef[]): void => {
    for (const def of defs) {
      const row = document.createElement('label');
      row.className = 'slider-row';
      const head = document.createElement('div');
      head.className = 'slider-head';
      const nameEl = document.createElement('span');
      nameEl.textContent = def.label;
      const valEl = document.createElement('span');
      valEl.className = 'slider-val';
      head.append(nameEl, valEl);

      const input = document.createElement('input');
      input.type = 'range';
      input.min = String(def.min);
      input.max = String(def.max);
      input.step = String(def.step);
      input.addEventListener('input', () => {
        const n = Number(input.value);
        const bindings = sliderInputs.get(def.key);
        if (bindings) {
          for (const b of bindings) {
            b.input.value = String(n);
            b.valEl.textContent = b.def.fmt(n);
          }
        }
        const patch = { [def.key]: n } as Partial<UnifiedCloudSettings>;
        currentSettings = normalizeUnifiedCloudSettings(patch, currentSettings);
        worker.postMessage({ type: 'setSettings', patch });
        updateViewportBadge();
      });
      row.append(head, input);
      container.appendChild(row);
      const list = sliderInputs.get(def.key) ?? [];
      list.push({ row, nameEl, input, valEl, def });
      sliderInputs.set(def.key, list);
    }
  };
  mountSliders(document.getElementById('low-macro-sliders')!, LOW_MACRO_SLIDERS);
  mountSliders(document.getElementById('low-morph-sliders')!, LOW_MORPH_SLIDERS);
  mountSliders(document.getElementById('low-light-sliders')!, LOW_LIGHT_SLIDERS);
  mountSliders(document.getElementById('mid-shell-sliders')!, MID_SHELL_SLIDERS);
  mountSliders(document.getElementById('mid-morph-sliders')!, HIGH_MORPH_SLIDERS);
  mountSliders(document.getElementById('mid-light-sliders')!, HIGH_LIGHT_SLIDERS);
  mountSliders(document.getElementById('high-shell-sliders')!, HIGH_SHELL_SLIDERS);
  mountSliders(document.getElementById('high-morph-sliders')!, HIGH_MORPH_SLIDERS);
  mountSliders(document.getElementById('high-light-sliders')!, HIGH_LIGHT_SLIDERS);
  mountSliders(document.getElementById('sun-optics-sliders')!, SUN_OPTICS_SLIDERS);
  mountSliders(document.getElementById('moon-optics-sliders')!, MOON_OPTICS_SLIDERS);
  mountSliders(document.getElementById('dynamics-sliders')!, DYNAMICS_SLIDERS);
  mountSliders(document.getElementById('global-cloud-sliders')!, GLOBAL_CLOUD_SLIDERS);
  mountSliders(document.getElementById('global-sliders')!, GLOBAL_SLIDERS);
  document.getElementById('btn-global-toggle')!.addEventListener('click', () => {
    void applySettings({ globalCloudEnabled: !currentSettings.globalCloudEnabled });
  });
  document.getElementById('btn-climate-toggle')!.addEventListener('click', () => {
    void applySettings({ globalClimateDrive: !currentSettings.globalClimateDrive });
  });
  document.querySelectorAll<HTMLButtonElement>('[data-globalsource]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const src = btn.dataset.globalsource === 'procedural' ? 'procedural' : 'nasa';
      void setGlobalCloudSource(src);
    });
  });

  document.getElementById('btn-reset')!.addEventListener('click', () => {
    void applySettings({ ...defaultUnifiedCloudSettings });
    void applyPreset('lowUp');
    void applyTimePreset('noon');
  });
}

function syncControlsFromState(): void {
  const lowToggleBtn = document.getElementById('btn-low-toggle') as HTMLButtonElement;
  lowToggleBtn.classList.toggle('active', currentSettings.lowCloudEnabled);
  lowToggleBtn.textContent = currentSettings.lowCloudEnabled ? '低云 CL: 开' : '低云 CL: 关';
  const midToggleBtn = document.getElementById('btn-mid-toggle') as HTMLButtonElement;
  midToggleBtn.classList.toggle('active', currentSettings.midCloudEnabled);
  midToggleBtn.textContent = currentSettings.midCloudEnabled ? '中云 CM: 开' : '中云 CM: 关';
  const highToggleBtn = document.getElementById('btn-high-toggle') as HTMLButtonElement;
  highToggleBtn.classList.toggle('active', currentSettings.highCloudEnabled);
  highToggleBtn.textContent = currentSettings.highCloudEnabled ? '高云 CH: 开' : '高云 CH: 关';
  document.querySelectorAll<HTMLButtonElement>('[data-weatherpreset]').forEach((b) => {
    b.classList.toggle('active', b.dataset.weatherpreset === activeWeatherPreset);
  });
  const weatherDescEl = document.getElementById('weather-preset-desc');
  if (weatherDescEl) {
    weatherDescEl.textContent = activeWeatherPreset
      ? unifiedCloudWeatherPresets[activeWeatherPreset].description
      : '保留各层独立开关与自由混搭，点击可一键加载物理自洽的三族组合与推荐时段。';
  }
  const suppToggleBtn = document.getElementById('btn-supp-toggle') as HTMLButtonElement | null;
  if (suppToggleBtn) {
    suppToggleBtn.classList.toggle('active', currentSettings.convectiveSuppression);
    suppToggleBtn.textContent = currentSettings.convectiveSuppression
      ? '上层遮挡抑制低云对流: 开启'
      : '上层遮挡抑制低云对流: 关闭';
  }
  const globalToggleBtn = document.getElementById('btn-global-toggle') as HTMLButtonElement | null;
  if (globalToggleBtn) {
    globalToggleBtn.classList.toggle('active', currentSettings.globalCloudEnabled);
    globalToggleBtn.textContent = currentSettings.globalCloudEnabled ? '全球云图: 开启' : '全球云图: 关闭';
  }
  const climateToggleBtn = document.getElementById('btn-climate-toggle') as HTMLButtonElement | null;
  if (climateToggleBtn) {
    climateToggleBtn.classList.toggle('active', currentSettings.globalClimateDrive);
    climateToggleBtn.textContent = currentSettings.globalClimateDrive ? '全球驱动: 开启' : '全球驱动: 关闭';
  }
  document.querySelectorAll<HTMLButtonElement>('[data-globalsource]').forEach((b) => {
    b.classList.toggle('active', b.dataset.globalsource === activeGlobalCloudSource);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-lowregime]').forEach((b) => {
    b.classList.toggle('active', b.dataset.lowregime === currentSettings.lowCloudRegime);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-shapestyle]').forEach((b) => {
    b.classList.toggle('active', b.dataset.shapestyle === currentSettings.cloudShapeStyle);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-midtype]').forEach((b) => {
    b.classList.toggle('active', b.dataset.midtype === currentSettings.midCloudType);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-hightype]').forEach((b) => {
    b.classList.toggle('active', b.dataset.hightype === currentSettings.highCloudType);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((b) => {
    b.classList.toggle('active', b.dataset.preset === activePreset);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-time]').forEach((b) => {
    b.classList.toggle('active', b.dataset.time === activeTimePreset);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-quality]').forEach((b) => {
    b.classList.toggle('active', b.dataset.quality === currentSettings.quality);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-lighting]').forEach((b) => {
    b.classList.toggle('active', b.dataset.lighting === currentSettings.lightingMode);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-tone]').forEach((b) => {
    b.classList.toggle('active', b.dataset.tone === currentSettings.toneMapper);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-exposure]').forEach((b) => {
    b.classList.toggle('active', b.dataset.exposure === currentSettings.exposureMode);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-sunpreset]').forEach((b) => {
    b.classList.toggle('active', b.dataset.sunpreset === currentSettings.sunPreset);
  });
  const sunDescEl = document.getElementById('sun-preset-desc');
  if (sunDescEl) {
    sunDescEl.textContent = unifiedCloudSunPresets[currentSettings.sunPreset]?.description ?? '';
  }
  document.querySelectorAll<HTMLButtonElement>('[data-moonpreset]').forEach((b) => {
    b.classList.toggle('active', b.dataset.moonpreset === currentSettings.moonPreset);
  });
  const moonDescEl = document.getElementById('moon-preset-desc');
  if (moonDescEl) {
    moonDescEl.textContent = unifiedCloudMoonPresets[currentSettings.moonPreset]?.description ?? '';
  }
  const motionBtn = document.getElementById('btn-motion') as HTMLButtonElement;
  motionBtn.classList.toggle('active', activeMotion === 'lateral');
  motionBtn.textContent = activeMotion === 'lateral' ? '停止横移测试' : '开启横移测试';

  evSlider.value = String(currentSettings.exposureEV100);
  evValueEl.textContent =
    currentSettings.exposureMode === 'auto'
      ? `auto (${currentSettings.exposureEV100.toFixed(1)})`
      : currentSettings.exposureEV100.toFixed(1);

  for (const [key, bindings] of sliderInputs) {
    const val = currentSettings[key as keyof UnifiedCloudSettings] as number;
    for (const entry of bindings) {
      entry.input.value = String(val);
      entry.valEl.textContent = entry.def.fmt(val);
    }
  }

  const midSpec = midCloudSpecies[currentSettings.midCloudType];
  const highSpec = highCloudSpecies[currentSettings.highCloudType];
  const setLabel = (key: keyof UnifiedCloudSettings, label: string): void => {
    const bindings = sliderInputs.get(key);
    if (!bindings) {
      return;
    }
    for (const b of bindings) {
      b.nameEl.textContent = label;
    }
  };
  setLabel('midCloudCoverage', `${midSpec.shortLabel}覆盖 Coverage`);
  setLabel('midCloudDensity', `${midSpec.shortLabel}厚度 Tau`);
  setLabel('midCloudAltitudeMetres', `${midSpec.shortLabel}高度 Alt`);
  setLabel('midCloudPeriodMetres', `${midSpec.shortLabel}周期 Scale`);
  setLabel('highCirrusCoverage', `${highSpec.shortLabel}覆盖 Coverage`);
  setLabel('highCirrusDensity', `${highSpec.shortLabel}厚度 Tau`);
  setLabel('highCirrusAltitudeMetres', `${highSpec.shortLabel}高度 Alt`);
  setLabel('highCirrusPeriodMetres', `${highSpec.shortLabel}周期 Scale`);

  const midDescEl = document.getElementById('mid-type-desc');
  if (midDescEl) {
    midDescEl.textContent = `${midSpec.wmoCode} · ${midSpec.description}`;
  }
  const highDescEl = document.getElementById('high-type-desc');
  if (highDescEl) {
    highDescEl.textContent = `${highSpec.wmoCode} · ${highSpec.description}`;
  }

  const lowTitle = document.getElementById('low-sliders-title');
  if (lowTitle) {
    const lr = currentSettings.lowCloudRegime;
    lowTitle.textContent =
      lr === 'cumulusHumilis'
        ? '低云 · 淡积云 (Cu humilis)'
        : lr === 'cumulusMediocris'
          ? '低云 · 中积云群 (Cu mediocris)'
          : lr === 'cumulusCongestus'
            ? '低云 · 浓积云塔 (Cu congestus)'
            : lr === 'stratocumulus'
              ? '低云 · 成片层积云 (Sc stratiformis)'
              : lr === 'cumulusRadiatus'
                ? '低云 · 辐辏云街 (Cu/Sc radiatus)'
                : '低云 · 蔽光层云幕 (Sc opacus / St)';
  }
  const midTitle = document.getElementById('mid-sliders-title');
  if (midTitle) {
    midTitle.textContent = `中云 · ${midSpec.label} (${midSpec.wmoCode})`;
  }
  const highTitle = document.getElementById('high-sliders-title');
  if (highTitle) {
    highTitle.textContent = `高云 · ${highSpec.label} (${highSpec.wmoCode})`;
  }
  document.getElementById('sec-low-sliders')?.classList.toggle('is-dimmed', !currentSettings.lowCloudEnabled);
  document.getElementById('sec-mid-sliders')?.classList.toggle('is-dimmed', !currentSettings.midCloudEnabled);
  document
    .getElementById('sec-high-sliders')
    ?.classList.toggle('is-dimmed', !currentSettings.highCloudEnabled);
  const lowTag = document.getElementById('low-sliders-tag');
  if (lowTag) {
    lowTag.textContent = currentSettings.lowCloudEnabled ? '已启用' : '已隐藏';
  }
  const midTag = document.getElementById('mid-sliders-tag');
  if (midTag) {
    midTag.textContent = currentSettings.midCloudEnabled ? '已启用' : '已隐藏';
  }
  const highTag = document.getElementById('high-sliders-tag');
  if (highTag) {
    highTag.textContent = currentSettings.highCloudEnabled ? '已启用' : '已隐藏';
  }
}

buildControls();
syncControlsFromState();

// Interactive camera navigation (mouse drag, wheel zoom, WASD/QE flight).
let dragging = false;
let lastX = 0;
let lastY = 0;

canvas.addEventListener('pointerdown', (ev) => {
  if (ev.button !== 0) {
    return;
  }
  dragging = true;
  lastX = ev.clientX;
  lastY = ev.clientY;
  canvas.setPointerCapture(ev.pointerId);
});

canvas.addEventListener('pointermove', (ev) => {
  if (!dragging) {
    return;
  }
  const dx = ev.clientX - lastX;
  const dy = ev.clientY - lastY;
  lastX = ev.clientX;
  lastY = ev.clientY;
  activePreset = 'custom';
  currentCamera = {
    ...currentCamera,
    headingDeg: (((currentCamera.headingDeg + dx * 0.22) % 360) + 360) % 360,
    pitchDeg: Math.max(-88, Math.min(88, currentCamera.pitchDeg - dy * 0.2)),
  };
  worker.postMessage({ type: 'setCamera', camera: currentCamera, cut: false });
});

canvas.addEventListener('pointerup', (ev) => {
  dragging = false;
  if (canvas.hasPointerCapture(ev.pointerId)) {
    canvas.releasePointerCapture(ev.pointerId);
  }
});

canvas.addEventListener(
  'wheel',
  (ev) => {
    ev.preventDefault();
    activePreset = 'custom';
    const scale = Math.exp(ev.deltaY * 0.0012);
    currentCamera = {
      ...currentCamera,
      altitude: Math.max(80, Math.min(120000, currentCamera.altitude * scale)),
    };
    worker.postMessage({ type: 'setCamera', camera: currentCamera, cut: false });
  },
  { passive: false }
);

const pressedKeys = new Set<string>();
window.addEventListener('keydown', (ev) => {
  if (ev.target instanceof HTMLInputElement) {
    return;
  }
  pressedKeys.add(ev.code);
});
window.addEventListener('keyup', (ev) => {
  pressedKeys.delete(ev.code);
});

let lastKeyMs = performance.now();
function pollKeyboard(nowMs: number): void {
  const dt = Math.min(0.1, (nowMs - lastKeyMs) * 0.001);
  lastKeyMs = nowMs;
  if (pressedKeys.size > 0 && activeMotion === 'none') {
    const speed = (pressedKeys.has('ShiftLeft') || pressedKeys.has('ShiftRight') ? 1200 : 320) * dt;
    const hRad = (currentCamera.headingDeg * Math.PI) / 180;
    const sinH = Math.sin(hRad);
    const cosH = Math.cos(hRad);
    let eastM = 0;
    let northM = 0;
    let upM = 0;
    if (pressedKeys.has('KeyW')) {
      eastM += sinH * speed;
      northM += cosH * speed;
    }
    if (pressedKeys.has('KeyS')) {
      eastM -= sinH * speed;
      northM -= cosH * speed;
    }
    if (pressedKeys.has('KeyD')) {
      eastM += cosH * speed;
      northM -= sinH * speed;
    }
    if (pressedKeys.has('KeyA')) {
      eastM -= cosH * speed;
      northM += sinH * speed;
    }
    if (pressedKeys.has('KeyE')) {
      upM += speed * 0.6;
    }
    if (pressedKeys.has('KeyQ')) {
      upM -= speed * 0.6;
    }
    if (eastM !== 0 || northM !== 0 || upM !== 0) {
      activePreset = 'custom';
      const latCos = Math.max(0.15, Math.cos((currentCamera.latitude * Math.PI) / 180));
      currentCamera = {
        ...currentCamera,
        longitude: currentCamera.longitude + eastM / (111320 * latCos),
        latitude: Math.max(-85, Math.min(85, currentCamera.latitude + northM / 110574)),
        altitude: Math.max(80, Math.min(120000, currentCamera.altitude + upM)),
      };
      worker.postMessage({ type: 'setCamera', camera: currentCamera, cut: false });
    }
  }
  window.requestAnimationFrame(pollKeyboard);
}
window.requestAnimationFrame(pollKeyboard);

// Transfer OffscreenCanvas once to Scene Worker.
const initialSize = physicalCanvasSize();
currentWidth = initialSize.width;
currentHeight = initialSize.height;
const offscreen = canvas.transferControlToOffscreen();
worker.postMessage(
  {
    type: 'init',
    canvas: offscreen,
    width: initialSize.width,
    height: initialSize.height,
    origin: window.location.origin,
    pipelineVersion: initParams.pipelineVersion,
    low3dDebug: initParams.low3dDebug,
    low3dDetail: initParams.low3dDetail,
    low3dMode: initParams.low3dMode,
    low3dMacro: initParams.low3dMacro,
    initialSettings: currentSettings,
    initialCamera: currentCamera,
    initialTimePreset: activeTimePreset,
  },
  [offscreen]
);

const ro = new ResizeObserver(() => {
  const next = physicalCanvasSize();
  if (next.width !== currentWidth || next.height !== currentHeight) {
    currentWidth = next.width;
    currentHeight = next.height;
    worker.postMessage({ type: 'resize', width: next.width, height: next.height });
    updateViewportBadge();
  }
});
ro.observe(canvas);

// Automation RPC interface for headless GPU verification.
const cloudLab = {
  ready: () => readyPromise,
  setSettings: (patch: Partial<UnifiedCloudSettings>) => applySettings(patch),
  setPreset: (name: string) => applyPreset(name),
  setCamera: async (camera: Partial<CameraSpec>, cut = true) => {
    activePreset = 'custom';
    currentCamera = { ...currentCamera, ...camera };
    syncControlsFromState();
    updateViewportBadge();
    return rpc({ type: 'setCamera', camera: currentCamera, cut });
  },
  setTime: (preset: string) => applyTimePreset(preset),
  setLow3DDebug: (opts: {
    debug?: 'full' | 'silhouette' | 'slice';
    detail?: number;
    mode?: 'physical' | 'cinematic';
    macroModel?: 'plume' | 'fluid';
  }) =>
    rpc({
      type: 'setLow3DDebug',
      debug: opts.debug,
      detail: opts.detail,
      mode: opts.mode,
      macroModel: opts.macroModel,
    }),
  setGlobalCloudSource,
  setGlobalSynopticCyclone: (config: Record<string, unknown> | undefined) =>
    rpc({ type: 'setGlobalSynopticCyclone', config }),
  applyWeatherPreset,
  setMotion: async (mode: 'none' | 'lateral') => {
    activeMotion = mode;
    syncControlsFromState();
    updateViewportBadge();
    return rpc({ type: 'setMotion', mode });
  },
  setHudVisible,
  waitFrames: (count = 20) => rpc({ type: 'waitFrames', count }),
  waitTeacher: (samples = 24, timeoutMs = 300000) =>
    rpc<{ samples: number }>({ type: 'waitTeacher', samples }, timeoutMs),
  runBench: (opts?: { frames?: number; warmup?: number; track?: 'static' | 'lateral' }) =>
    rpc<{ samples: UnifiedCloudTimingSnapshot[] }>(
      {
        type: 'runBench',
        frames: opts?.frames ?? 64,
        warmup: opts?.warmup ?? 24,
        track: opts?.track ?? 'static',
      },
      180000
    ),
  inspect: () => rpc({ type: 'inspect' }),
  getErrors: () => [...collectedErrors],
  destroy: async () => {
    ro.disconnect();
    const res = await rpc<{ remainingResources: number; errors: string[] }>({ type: 'destroy' });
    worker.terminate();
    return res;
  },
};

(window as unknown as { cloudLab: typeof cloudLab }).cloudLab = cloudLab;
