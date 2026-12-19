import {
  defaultUnifiedCloudSettings,
  unifiedCloudWeatherPresets,
  type UnifiedCloudQuality,
  type UnifiedCloudSettings,
  type UnifiedCloudShapeStyle,
  type UnifiedCloudTimingSnapshot,
} from '../../src/shared/volume/UnifiedClouds.js';
import type { UnifiedCloudAuditViewMode } from '../../src/render/features/volume/unifiedClouds/UnifiedCloudRenderer.js';
import { AUDIT_MOUNTAIN_CAMERA } from './auditSceneGeometry.js';

interface CameraSpec {
  longitude: number;
  latitude: number;
  altitude: number;
  headingDeg: number;
  pitchDeg: number;
  fovDeg: number;
}

type AuditViewpointId =
  | 'ground450'
  | 'backlit2300'
  | 'noon3200'
  | 'mountainCross'
  | 'insideCloud'
  | 'orbit30'
  | 'orbit450'
  | 'orbit9999';

type AuditTrackId = 'none' | 'verticalFlyThrough' | 'orbitAscent' | 'highSpeedYaw';
type AuditWindMode = '0x' | '1x' | '10x';
type AuditLayerName =
  'low' | 'mid' | 'high' | 'hero' | 'temporal' | 'groundShadow' | 'globalDrive' | 'geometry';
type AuditResolutionMode = '1440p' | 'window';

interface ClimatePresetOption {
  readonly id: string;
  readonly label: string;
  readonly patch: Partial<UnifiedCloudSettings>;
}

const CLIMATE_PRESETS: readonly ClimatePresetOption[] = [
  {
    id: 'standard3Layer',
    label: '壮阔浓积云海 · Hero 塔群 + 三层天幕 (默认)',
    patch: {
      enabled: true,
      lowCloudEnabled: true,
      lowCloudRegime: 'cumulusCongestus',
      coverage: 0.76,
      densityScale: 1.18,
      baseAltitudeMetres: 1050,
      topAltitudeMetres: 2950,
      weatherPeriodMetres: 48000,
      shapeErosion: 0.78,
      detailErosion: 0.44,
      curlStrengthMetres: 88,
      vdbBlendWeight: 0.0,
      midCloudEnabled: true,
      midCloudType: 'synopticMid',
      midCloudAltitudeMetres: 5900,
      midCloudCoverage: 0.24,
      midCloudDensity: 0.85,
      highCloudEnabled: true,
      highCloudType: 'cirrusJet',
      highCirrusAltitudeMetres: 10200,
      highCirrusCoverage: 0.34,
      highCirrusDensity: 0.90,
      globalCloudEnabled: true,
      globalCloudBlend: 1.0,
      globalClimateDrive: false,
      convectiveSuppression: false,
    },
  },
  {
    id: 'fairWeatherHigh',
    label: unifiedCloudWeatherPresets.fairWeatherHigh.label,
    patch: { ...unifiedCloudWeatherPresets.fairWeatherHigh.settings, globalCloudEnabled: true },
  },
  {
    id: 'convectiveTower',
    label: '强对流浓积 · 耸立 Hero 对流塔',
    patch: {
      enabled: true,
      lowCloudEnabled: true,
      lowCloudRegime: 'cumulusCongestus',
      coverage: 0.76,
      densityScale: 1.2,
      baseAltitudeMetres: 950,
      topAltitudeMetres: 3250,
      weatherPeriodMetres: 48000,
      shapeErosion: 0.78,
      detailErosion: 0.44,
      curlStrengthMetres: 90,
      vdbBlendWeight: 0.0,
      midCloudEnabled: true,
      midCloudType: 'altocumulusRadiatus',
      midCloudAltitudeMetres: 6000,
      midCloudCoverage: 0.3,
      highCloudEnabled: true,
      highCloudType: 'cirrusVertebratus',
      highCirrusAltitudeMetres: 10400,
      highCirrusCoverage: 0.42,
      globalCloudEnabled: true,
      globalCloudBlend: 1.0,
      globalClimateDrive: false,
      convectiveSuppression: false,
    },
  },
  {
    id: 'warmFrontApproach',
    label: unifiedCloudWeatherPresets.warmFrontApproach.label,
    patch: { ...unifiedCloudWeatherPresets.warmFrontApproach.settings, globalCloudEnabled: true },
  },
  {
    id: 'postColdFront',
    label: unifiedCloudWeatherPresets.postColdFront.label,
    patch: { ...unifiedCloudWeatherPresets.postColdFront.settings, globalCloudEnabled: true },
  },
  {
    id: 'sunsetAfterglow',
    label: unifiedCloudWeatherPresets.sunsetAfterglow.label,
    patch: { ...unifiedCloudWeatherPresets.sunsetAfterglow.settings, globalCloudEnabled: true },
  },
  {
    id: 'marineOvercast',
    label: unifiedCloudWeatherPresets.marineOvercast.label,
    patch: { ...unifiedCloudWeatherPresets.marineOvercast.settings, globalCloudEnabled: true },
  },
];

interface ViewpointSpec {
  readonly id: AuditViewpointId;
  readonly camera: CameraSpec;
  readonly sunElevDeg?: number;
  readonly sunAzimuthDeg?: number;
  readonly geometryEnabled?: boolean;
  readonly ensureGlobalCloud?: boolean;
  readonly ensureGlobalDrive?: boolean;
}

const VIEWPOINTS: Record<AuditViewpointId, ViewpointSpec> = {
  ground450: {
    id: 'ground450',
    camera: {
      longitude: 26.82,
      latitude: 2.845,
      altitude: 450,
      headingDeg: 152,
      pitchDeg: 35,
      fovDeg: 56,
    },
    sunElevDeg: 42,
    sunAzimuthDeg: 148,
    geometryEnabled: false,
    ensureGlobalDrive: false,
  },
  backlit2300: {
    id: 'backlit2300',
    camera: {
      longitude: 26.77,
      latitude: 2.92,
      altitude: 4300,
      headingDeg: 146,
      pitchDeg: -5.5,
      fovDeg: 56,
    },
    sunElevDeg: 6.0,
    sunAzimuthDeg: 150,
    geometryEnabled: false,
    ensureGlobalDrive: false,
  },
  noon3200: {
    id: 'noon3200',
    camera: {
      longitude: 26.765,
      latitude: 2.925,
      altitude: 3750,
      headingDeg: 142,
      pitchDeg: -6.5,
      fovDeg: 56,
    },
    sunElevDeg: 66.0,
    sunAzimuthDeg: 150,
    geometryEnabled: false,
    ensureGlobalDrive: false,
  },
  mountainCross: {
    id: 'mountainCross',
    camera: { ...AUDIT_MOUNTAIN_CAMERA },
    sunElevDeg: 24.0,
    sunAzimuthDeg: 132,
    geometryEnabled: true,
    ensureGlobalDrive: false,
  },
  insideCloud: {
    id: 'insideCloud',
    camera: {
      longitude: 26.78,
      latitude: 2.915,
      altitude: 1410,
      headingDeg: 150,
      pitchDeg: 5,
      fovDeg: 56,
    },
    sunElevDeg: 32.0,
    sunAzimuthDeg: 152,
    geometryEnabled: false,
    ensureGlobalDrive: false,
  },
  orbit30: {
    id: 'orbit30',
    camera: {
      longitude: -24.0,
      latitude: 38.0,
      altitude: 30000,
      headingDeg: 122,
      pitchDeg: -22,
      fovDeg: 56,
    },
    sunElevDeg: 36.0,
    sunAzimuthDeg: 140,
    geometryEnabled: false,
    ensureGlobalCloud: true,
    ensureGlobalDrive: true,
  },
  orbit450: {
    id: 'orbit450',
    camera: {
      longitude: -15.5,
      latitude: 31.8,
      altitude: 450000,
      headingDeg: 58,
      pitchDeg: -38,
      fovDeg: 58,
    },
    sunElevDeg: 40.0,
    sunAzimuthDeg: 138,
    geometryEnabled: false,
    ensureGlobalCloud: true,
    ensureGlobalDrive: true,
  },
  orbit9999: {
    id: 'orbit9999',
    camera: {
      longitude: -18.0,
      latitude: 18.0,
      altitude: 9999000,
      headingDeg: 0,
      pitchDeg: -89,
      fovDeg: 52,
    },
    sunElevDeg: 48.0,
    sunAzimuthDeg: 145,
    geometryEnabled: false,
    ensureGlobalCloud: true,
    ensureGlobalDrive: true,
  },
};

const VIEW_MODE_HINTS: Record<UnifiedCloudAuditViewMode, string> = {
  final: '当前显示最终合成画面；切换热力图时自动跳过 Bloom/AgX 以保留准确色阶。',
  cloudOnly: '纯黑底输出云层预乘 RGB，便于核查云底自阴影、云边半透明过渡与山体深度裁剪。',
  historyRejection: '重投影失效热力图：深蓝=高累积稳定，黄/红=历史拒绝、遮挡突变或 Temporal 关闭。',
  stepCost: '步进开销热力图：深蓝=早期剔除/0步，绿/黄=常规步进，鲜红=逼近 maxCloudSteps 上限。',
};

const canvas = document.getElementById('cloud-canvas') as HTMLCanvasElement;
const bootBanner = document.getElementById('boot-banner') as HTMLElement;
const perfHud = document.getElementById('perf-hud') as HTMLElement;
const auditPanel = document.getElementById('audit-panel') as HTMLElement;
const btnTogglePanel = document.getElementById('btn-toggle-panel') as HTMLButtonElement;
const btnToggleHud = document.getElementById('btn-toggle-hud') as HTMLButtonElement;

const hudModeBadge = document.getElementById('hud-mode-badge') as HTMLElement;
const hudErrorBadge = document.getElementById('hud-error-badge') as HTMLElement;
const hudRes = document.getElementById('hud-res') as HTMLElement;
const hudFps = document.getElementById('hud-fps') as HTMLElement;
const hudAlt = document.getElementById('hud-alt') as HTMLElement;
const hudSun = document.getElementById('hud-sun') as HTMLElement;
const hudTCloud = document.getElementById('hud-t-cloud') as HTMLElement;
const hudTHigh = document.getElementById('hud-t-high') as HTMLElement;
const hudTComp = document.getElementById('hud-t-comp') as HTMLElement;
const hudTTotal = document.getElementById('hud-t-total') as HTMLElement;
const hudHeatmapLegend = document.getElementById('hud-heatmap-legend') as HTMLElement;
const hudLegendLo = document.getElementById('hud-legend-lo') as HTMLElement;
const hudLegendHi = document.getElementById('hud-legend-hi') as HTMLElement;
const hudCamPose = document.getElementById('hud-cam-pose') as HTMLElement;
const hudTrackStatus = document.getElementById('hud-track-status') as HTMLElement;
const trackProgressFill = document.getElementById('track-progress-fill') as HTMLElement;

const selectClimate = document.getElementById('select-climate') as HTMLSelectElement;
const rangeSunElev = document.getElementById('range-sun-elev') as HTMLInputElement;
const valSunElev = document.getElementById('val-sun-elev') as HTMLElement;
const btnFullMoon = document.getElementById('btn-full-moon') as HTMLButtonElement;
const selectViewMode = document.getElementById('select-view-mode') as HTMLSelectElement;
const viewModeHint = document.getElementById('view-mode-hint') as HTMLElement;

const chkLow = document.getElementById('toggle-low') as HTMLInputElement;
const chkMid = document.getElementById('toggle-mid') as HTMLInputElement;
const chkHigh = document.getElementById('toggle-high') as HTMLInputElement;
const chkHero = document.getElementById('toggle-hero') as HTMLInputElement;
const chkTemporal = document.getElementById('toggle-temporal') as HTMLInputElement;
const chkShadow = document.getElementById('toggle-shadow') as HTMLInputElement;
const chkGlobalDrive = document.getElementById('toggle-global-drive') as HTMLInputElement;
const chkGeometry = document.getElementById('toggle-geometry') as HTMLInputElement;

for (const preset of CLIMATE_PRESETS) {
  const opt = document.createElement('option');
  opt.value = preset.id;
  opt.textContent = preset.label;
  selectClimate.appendChild(opt);
}

let currentSettings: UnifiedCloudSettings = {
  ...defaultUnifiedCloudSettings,
  ...CLIMATE_PRESETS[0]!.patch,
};
let currentCamera: CameraSpec = { ...VIEWPOINTS.noon3200.camera };
let savedHeroWeight = 0.78;
let currentClimateId = 'standard3Layer';
let currentViewpointId: AuditViewpointId | null = 'noon3200';
let currentSunElevDeg = 66.0;
let currentFixedMoon = false;
let currentAuditState = {
  temporalEnabled: true,
  groundCloudShadowEnabled: true,
  viewMode: 'final' as UnifiedCloudAuditViewMode,
  geometryEnabled: false,
  windMode: '1x' as AuditWindMode,
  track: 'none' as AuditTrackId,
  trackPaused: false,
  trackProgress: 0,
};
const urlParams = new URLSearchParams(window.location.search);
const pipelineParam = urlParams.get('pipeline');
const activePipelineVersion: 'v1' | 'v2' | 'low3d' =
  pipelineParam === 'v2' ? 'v2' : pipelineParam === 'low3d' ? 'low3d' : 'v1';
const low3dDebugParam = urlParams.get('low3dDebug');
const activeLow3dDebug =
  low3dDebugParam === 'full' || low3dDebugParam === 'silhouette' || low3dDebugParam === 'slice'
    ? low3dDebugParam
    : undefined;
const low3dDetailParam = urlParams.get('low3dDetail');
const low3dDetailNum = low3dDetailParam === null ? Number.NaN : Number(low3dDetailParam);
const activeLow3dDetail = Number.isFinite(low3dDetailNum)
  ? Math.min(1, Math.max(0, low3dDetailNum))
  : undefined;
let currentResolutionMode: AuditResolutionMode = urlParams.get('res') === 'window' ? 'window' : '1440p';
const customParamW = Number(urlParams.get('width') ?? 0);
const customParamH = Number(urlParams.get('height') ?? 0);
let lockedWidth = Number.isFinite(customParamW) && customParamW >= 320 ? Math.round(customParamW) : 2560;
let lockedHeight = Number.isFinite(customParamH) && customParamH >= 240 ? Math.round(customParamH) : 1440;

let latestTiming: UnifiedCloudTimingSnapshot | undefined;
let latestFps = 60;
let latestWidth = 0;
let latestHeight = 0;
let latestErrorCount = 0;
let latestLiveResources = 0;
let latestSceneRendererReady = false;
const gpuErrors: string[] = [];

const worker = new Worker('/build/sceneWorker.js', { type: 'module' });
window.addEventListener('pagehide', () => {
  try {
    worker.postMessage({ type: 'destroy' });
    worker.terminate();
  } catch {
    // ignore teardown race during navigation
  }
});
let nextMsgId = 1;
const pendingAcks = new Map<number, (payload: Record<string, unknown>) => void>();

function rpc(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const id = nextMsgId++;
  return new Promise((resolve) => {
    pendingAcks.set(id, resolve);
    worker.postMessage({ ...payload, id });
  });
}

let resolveReady!: () => void;
const readyPromise = new Promise<void>((resolve) => {
  resolveReady = resolve;
});

function formatAlt(m: number): string {
  if (m >= 100000) {
    return `${(m / 1000).toFixed(0)} km`;
  }
  if (m >= 1000) {
    return `${(m / 1000).toFixed(2)} km`;
  }
  return `${Math.round(m)} m`;
}

function formatMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) {
    return '--';
  }
  return `${ms.toFixed(2)} ms`;
}

function updateButtonsActiveState(): void {
  document.querySelectorAll<HTMLButtonElement>('[data-viewpoint]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.viewpoint === currentViewpointId);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-track]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.track === currentAuditState.track);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-quality]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.quality === currentSettings.quality);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-shapestyle]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.shapestyle === currentSettings.cloudShapeStyle);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-wind]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.wind === currentAuditState.windMode);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-res-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.resMode === currentResolutionMode);
  });
  btnFullMoon.classList.toggle('active', currentFixedMoon);
  chkLow.checked = currentSettings.lowCloudEnabled;
  chkMid.checked = currentSettings.midCloudEnabled;
  chkHigh.checked = currentSettings.highCloudEnabled;
  chkHero.checked = currentSettings.vdbBlendWeight > 0.01;
  chkTemporal.checked = currentAuditState.temporalEnabled;
  chkShadow.checked = currentAuditState.groundCloudShadowEnabled;
  chkGlobalDrive.checked = currentSettings.globalClimateDrive;
  chkGeometry.checked = currentAuditState.geometryEnabled;
  selectViewMode.value = currentAuditState.viewMode;
  viewModeHint.textContent = VIEW_MODE_HINTS[currentAuditState.viewMode];

  const isHeat =
    currentAuditState.viewMode === 'historyRejection' || currentAuditState.viewMode === 'stepCost';
  hudHeatmapLegend.classList.toggle('hidden', !isHeat);
  if (currentAuditState.viewMode === 'stepCost') {
    hudLegendLo.textContent = '0 步 (跳过)';
    hudLegendHi.textContent = '100% maxSteps';
  } else if (currentAuditState.viewMode === 'historyRejection') {
    hudLegendLo.textContent = '稳定累积';
    hudLegendHi.textContent = '历史失效/拒绝';
  }
}

function renderHud(): void {
  const tierLabel = currentSettings.quality.toUpperCase();
  const pipeLabel = activePipelineVersion.toUpperCase();
  const modeLabel = currentAuditState.geometryEnabled
    ? latestSceneRendererReady
      ? 'Reverse-Z Scene'
      : 'Scene Loading…'
    : 'Standalone';
  hudModeBadge.textContent = `${pipeLabel} · ${modeLabel} · ${tierLabel}`;
  hudRes.textContent = latestWidth > 0 ? `${latestWidth}×${latestHeight}` : '--';
  hudFps.textContent = `${latestFps.toFixed(1)}`;
  hudAlt.textContent = formatAlt(currentCamera.altitude);
  hudSun.textContent = currentFixedMoon ? '满月 37.5°' : `${currentSunElevDeg.toFixed(1)}°`;

  if (latestTiming) {
    const cloudMs = latestTiming.cloudTotalMs ?? 0;
    const highMs = latestTiming.skyShellMs ?? 0;
    const compMs = currentAuditState.geometryEnabled
      ? (latestTiming.sceneLayerMs ?? 0) + (latestTiming.sceneOverMs ?? 0)
      : (latestTiming.compositeMs ?? 0);
    const totalMs = cloudMs + highMs + compMs;
    hudTCloud.textContent = formatMs(cloudMs);
    hudTHigh.textContent = formatMs(highMs);
    hudTComp.textContent = formatMs(compMs);
    hudTTotal.textContent = formatMs(totalMs);
  }

  if (latestErrorCount > 0) {
    hudErrorBadge.textContent = `ERR ${latestErrorCount}`;
    hudErrorBadge.className = 'badge badge-err';
  } else {
    hudErrorBadge.textContent = 'GPU OK';
    hudErrorBadge.className = 'badge badge-ok';
  }

  hudCamPose.textContent = `lon ${currentCamera.longitude.toFixed(3)} · lat ${currentCamera.latitude.toFixed(3)} · hdg ${currentCamera.headingDeg.toFixed(1)}° · pitch ${currentCamera.pitchDeg.toFixed(1)}°`;
  if (currentAuditState.track !== 'none') {
    const trackNames: Record<AuditTrackId, string> = {
      none: '',
      verticalFlyThrough: '垂直穿云',
      orbitAscent: '连续拉升至轨道',
      highSpeedYaw: '高速横飞 + 急偏航',
    };
    const pct = Math.round(currentAuditState.trackProgress * 100);
    hudTrackStatus.textContent = `轨迹运行：${trackNames[currentAuditState.track]} (${currentAuditState.trackPaused ? '已暂停' : `${pct}%`})`;
    trackProgressFill.style.width = `${pct}%`;
  } else {
    hudTrackStatus.textContent = '手动飞行 (左拖转向 / 滚轮升降 / WASD+QE)';
    trackProgressFill.style.width = '0%';
  }
}

worker.addEventListener('message', (ev: MessageEvent) => {
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') {
    return;
  }
  if (msg.id !== undefined && pendingAcks.has(msg.id)) {
    const fn = pendingAcks.get(msg.id)!;
    pendingAcks.delete(msg.id);
    fn(msg);
  }
  if (msg.type === 'ready') {
    currentSettings = msg.settings;
    currentCamera = msg.camera;
    latestWidth = msg.width;
    latestHeight = msg.height;
    latestLiveResources = msg.liveResources ?? 0;
    bootBanner.classList.add('hidden');
    updateButtonsActiveState();
    renderHud();
    resolveReady();
  } else if (msg.type === 'telemetry') {
    latestTiming = msg.timing;
    currentCamera = msg.camera;
    currentSunElevDeg = msg.sunElevDeg;
    latestWidth = msg.width;
    latestHeight = msg.height;
    latestErrorCount = msg.errorCount ?? 0;
    latestLiveResources = msg.liveResources ?? 0;
    if (typeof msg.fps === 'number' && Number.isFinite(msg.fps)) {
      latestFps = msg.fps;
    }
    if (typeof msg.sceneRendererReady === 'boolean') {
      latestSceneRendererReady = msg.sceneRendererReady;
    }
    if (msg.auditState) {
      currentAuditState = {
        temporalEnabled: msg.auditState.temporalEnabled,
        groundCloudShadowEnabled: msg.auditState.groundCloudShadowEnabled,
        viewMode: msg.auditState.viewMode,
        geometryEnabled: msg.auditState.geometryEnabled,
        windMode: msg.auditState.windMode,
        track: msg.auditState.track,
        trackPaused: msg.auditState.trackPaused,
        trackProgress: msg.auditState.trackProgress,
      };
      currentFixedMoon = Boolean(msg.auditState.fixedMoon);
    }
    renderHud();
  } else if (msg.type === 'gpuError' || msg.type === 'fatal') {
    console.error(`[cloudAudit ${msg.type}]`, msg.message);
    gpuErrors.push(String(msg.message));
    latestErrorCount = gpuErrors.length;
    if (msg.type === 'fatal') {
      bootBanner.textContent = `初始化失败: ${msg.message}`;
      bootBanner.classList.remove('hidden');
    }
    renderHud();
  }
});

worker.addEventListener('error', (ev: ErrorEvent) => {
  console.error('[cloudAudit workerError]', ev.message);
  gpuErrors.push(`workerError: ${ev.message}`);
  latestErrorCount = gpuErrors.length;
  renderHud();
});

// Canvas & Worker bootstrap (OffscreenCanvas exclusively owned by Scene Worker)
// Defaults to locked physical 2560x1440 (1440P) drawingBuffer regardless of browser window/DPI scaling.
function getPhysicalSize(): { width: number; height: number } {
  if (currentResolutionMode === '1440p') {
    return { width: lockedWidth, height: lockedHeight };
  }
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  return {
    width: Math.max(1, Math.round(window.innerWidth * dpr)),
    height: Math.max(1, Math.round(window.innerHeight * dpr)),
  };
}

function applyResolution(width: number, height: number): void {
  const w = Math.max(320, Math.min(4096, Math.round(width)));
  const h = Math.max(240, Math.min(2160, Math.round(height)));
  worker.postMessage({ type: 'resize', width: w, height: h });
  latestWidth = w;
  latestHeight = h;
  updateButtonsActiveState();
  renderHud();
}

function setResolutionMode(mode: AuditResolutionMode): void {
  currentResolutionMode = mode;
  if (mode === '1440p') {
    lockedWidth = 2560;
    lockedHeight = 1440;
  }
  const sz = getPhysicalSize();
  applyResolution(sz.width, sz.height);
}

const initSize = getPhysicalSize();
canvas.width = initSize.width;
canvas.height = initSize.height;
const offscreen = canvas.transferControlToOffscreen();
worker.postMessage(
  {
    type: 'init',
    canvas: offscreen,
    width: initSize.width,
    height: initSize.height,
    origin: window.location.origin,
    auditMode: true,
    pipelineVersion: activePipelineVersion,
    low3dDebug: activeLow3dDebug,
    low3dDetail: activeLow3dDetail,
    initialSettings: currentSettings,
    initialCamera: currentCamera,
    initialTimePreset: 'noon',
  },
  [offscreen]
);

window.addEventListener('resize', () => {
  if (currentResolutionMode === 'window') {
    const sz = getPhysicalSize();
    applyResolution(sz.width, sz.height);
  }
});

// 核心控制函数（UI 与 window.__cloudAudit 共享同一实现）
async function setViewpoint(id: AuditViewpointId): Promise<void> {
  const vp = VIEWPOINTS[id];
  if (!vp) {
    throw new Error(`Unknown viewpoint: ${id}`);
  }
  const targetCamera: CameraSpec = { ...vp.camera };
  currentViewpointId = id;
  currentCamera = targetCamera;
  currentAuditState.track = 'none';
  currentAuditState.trackPaused = false;
  currentAuditState.trackProgress = 0;

  // Dispatch track stop & camera teleport immediately using the local immutable targetCamera so
  // in-flight 160ms worker telemetry messages can NEVER overwrite the requested viewpoint pose.
  const tasks: Promise<unknown>[] = [
    rpc({ type: 'setAuditTrack', track: 'none', reset: true }),
    rpc({ type: 'setCamera', camera: targetCamera, cut: true }),
  ];

  if (vp.ensureGlobalCloud || vp.ensureGlobalDrive !== undefined) {
    const patch: Partial<UnifiedCloudSettings> = {
      ...(vp.ensureGlobalCloud ? { globalCloudEnabled: true, globalCloudBlend: 1.0 } : {}),
      ...(vp.ensureGlobalDrive !== undefined ? { globalClimateDrive: vp.ensureGlobalDrive } : {}),
    };
    tasks.push(
      rpc({
        type: 'setSettings',
        patch,
      }).then((res) => {
        if (res.settings) {
          currentSettings = res.settings as UnifiedCloudSettings;
        }
      })
    );
  }
  if (vp.sunElevDeg !== undefined) {
    currentFixedMoon = false;
    currentSunElevDeg = vp.sunElevDeg;
    rangeSunElev.value = String(vp.sunElevDeg);
    valSunElev.textContent = `${vp.sunElevDeg.toFixed(1)}°`;
    tasks.push(
      rpc({
        type: 'setSunElevation',
        elevationDeg: vp.sunElevDeg,
        azimuthDeg: vp.sunAzimuthDeg ?? 150,
      })
    );
  }
  if (vp.geometryEnabled !== undefined) {
    currentAuditState.geometryEnabled = vp.geometryEnabled;
    tasks.push(rpc({ type: 'setAuditState', geometryEnabled: vp.geometryEnabled }));
  }
  updateButtonsActiveState();
  renderHud();
  await Promise.all(tasks);
  currentCamera = targetCamera;
  updateButtonsActiveState();
  renderHud();
}

async function setTrack(track: AuditTrackId): Promise<void> {
  currentViewpointId = null;
  currentAuditState.track = track;
  currentAuditState.trackPaused = false;
  currentAuditState.trackProgress = 0;
  if (track === 'highSpeedYaw' && !currentAuditState.geometryEnabled) {
    currentAuditState.geometryEnabled = true;
    await rpc({ type: 'setAuditState', geometryEnabled: true });
  } else if (track === 'orbitAscent') {
    if (currentAuditState.geometryEnabled) {
      currentAuditState.geometryEnabled = false;
      await rpc({ type: 'setAuditState', geometryEnabled: false });
    }
    const res = await rpc({
      type: 'setSettings',
      patch: { globalCloudEnabled: true, globalCloudBlend: 1.0, globalClimateDrive: true },
    });
    if (res.settings) {
      currentSettings = res.settings as UnifiedCloudSettings;
    }
  }
  await rpc({ type: 'setAuditTrack', track, paused: false, reset: true });
  updateButtonsActiveState();
  renderHud();
}

async function pauseTrack(paused?: boolean): Promise<void> {
  const next = paused !== undefined ? paused : !currentAuditState.trackPaused;
  currentAuditState.trackPaused = next;
  await rpc({ type: 'setAuditTrack', track: currentAuditState.track, paused: next });
  renderHud();
}

async function resetTrack(): Promise<void> {
  currentAuditState.trackProgress = 0;
  await rpc({
    type: 'setAuditTrack',
    track: currentAuditState.track,
    paused: currentAuditState.trackPaused,
    reset: true,
  });
  renderHud();
}

async function setQuality(quality: UnifiedCloudQuality): Promise<void> {
  // Strictly in-place: NEVER resets camera!
  const res = await rpc({ type: 'setSettings', patch: { quality } });
  if (res.settings) {
    currentSettings = res.settings as UnifiedCloudSettings;
  }
  updateButtonsActiveState();
  renderHud();
}

async function setShapeStyle(cloudShapeStyle: UnifiedCloudShapeStyle): Promise<void> {
  const res = await rpc({ type: 'setSettings', patch: { cloudShapeStyle } });
  if (res.settings) {
    currentSettings = res.settings as UnifiedCloudSettings;
  }
  updateButtonsActiveState();
  renderHud();
}

async function setClimate(id: string): Promise<void> {
  const found = CLIMATE_PRESETS.find((p) => p.id === id);
  if (!found) {
    throw new Error(`Unknown climate preset: ${id}`);
  }
  currentClimateId = id;
  selectClimate.value = id;
  const res = await rpc({ type: 'setSettings', patch: found.patch });
  if (res.settings) {
    currentSettings = res.settings as UnifiedCloudSettings;
    if (currentSettings.vdbBlendWeight > 0.05) {
      savedHeroWeight = currentSettings.vdbBlendWeight;
    }
  }
  updateButtonsActiveState();
  renderHud();
}

async function setLayer(layer: AuditLayerName, enabled: boolean): Promise<void> {
  if (layer === 'low') {
    const res = await rpc({ type: 'setSettings', patch: { lowCloudEnabled: enabled } });
    if (res.settings) {
      currentSettings = res.settings as UnifiedCloudSettings;
    }
  } else if (layer === 'mid') {
    const res = await rpc({ type: 'setSettings', patch: { midCloudEnabled: enabled } });
    if (res.settings) {
      currentSettings = res.settings as UnifiedCloudSettings;
    }
  } else if (layer === 'high') {
    const res = await rpc({ type: 'setSettings', patch: { highCloudEnabled: enabled } });
    if (res.settings) {
      currentSettings = res.settings as UnifiedCloudSettings;
    }
  } else if (layer === 'hero') {
    const weight = enabled ? Math.max(0.72, savedHeroWeight) : 0.0;
    const res = await rpc({ type: 'setSettings', patch: { vdbBlendWeight: weight } });
    if (res.settings) {
      currentSettings = res.settings as UnifiedCloudSettings;
    }
  } else if (layer === 'temporal') {
    currentAuditState.temporalEnabled = enabled;
    await rpc({ type: 'setAuditState', temporalEnabled: enabled });
  } else if (layer === 'groundShadow') {
    currentAuditState.groundCloudShadowEnabled = enabled;
    await rpc({ type: 'setAuditState', groundCloudShadowEnabled: enabled });
  } else if (layer === 'globalDrive') {
    const res = await rpc({
      type: 'setSettings',
      patch: {
        globalClimateDrive: enabled,
        ...(enabled ? { globalCloudEnabled: true, globalCloudBlend: 1.0 } : {}),
      },
    });
    if (res.settings) {
      currentSettings = res.settings as UnifiedCloudSettings;
    }
  } else if (layer === 'geometry') {
    currentAuditState.geometryEnabled = enabled;
    await rpc({ type: 'setAuditState', geometryEnabled: enabled });
  }
  updateButtonsActiveState();
  renderHud();
}

async function setSunElevation(deg: number, azimuthDeg?: number): Promise<void> {
  const clamped = Math.max(-15, Math.min(90, deg));
  currentFixedMoon = false;
  currentSunElevDeg = clamped;
  rangeSunElev.value = String(clamped);
  valSunElev.textContent = `${clamped.toFixed(1)}°`;
  await rpc({
    type: 'setSunElevation',
    elevationDeg: clamped,
    ...(azimuthDeg !== undefined ? { azimuthDeg } : {}),
  });
  updateButtonsActiveState();
  renderHud();
}

async function setFullMoon(): Promise<void> {
  currentFixedMoon = true;
  valSunElev.textContent = '满月';
  await rpc({ type: 'setTime', preset: 'night' });
  updateButtonsActiveState();
  renderHud();
}

async function setWindMode(mode: AuditWindMode): Promise<void> {
  currentAuditState.windMode = mode;
  await rpc({ type: 'setAuditState', windMode: mode });
  updateButtonsActiveState();
  renderHud();
}

async function setViewMode(mode: UnifiedCloudAuditViewMode): Promise<void> {
  currentAuditState.viewMode = mode;
  await rpc({ type: 'setAuditState', viewMode: mode });
  updateButtonsActiveState();
  renderHud();
}

function setPanelVisible(visible: boolean): void {
  auditPanel.classList.toggle('hidden', !visible);
  btnTogglePanel.textContent = visible ? '隐藏面板 (H)' : '显示面板 (H)';
}

function setHudVisible(visible: boolean): void {
  perfHud.classList.toggle('hidden', !visible);
  btnToggleHud.textContent = visible ? '隐藏 HUD' : '显示 HUD';
}

// 绑定 DOM 事件
document.querySelectorAll<HTMLButtonElement>('[data-viewpoint]').forEach((btn) => {
  btn.addEventListener('click', () => {
    void setViewpoint(btn.dataset.viewpoint as AuditViewpointId);
  });
});

document.querySelectorAll<HTMLButtonElement>('[data-track]').forEach((btn) => {
  btn.addEventListener('click', () => {
    void setTrack(btn.dataset.track as AuditTrackId);
  });
});

document.getElementById('btn-track-pause')!.addEventListener('click', () => {
  void pauseTrack();
});
document.getElementById('btn-track-reset')!.addEventListener('click', () => {
  void resetTrack();
});
document.getElementById('btn-track-stop')!.addEventListener('click', () => {
  void setTrack('none');
});

document.querySelectorAll<HTMLButtonElement>('[data-quality]').forEach((btn) => {
  btn.addEventListener('click', () => {
    void setQuality(btn.dataset.quality as UnifiedCloudQuality);
  });
});

document.querySelectorAll<HTMLButtonElement>('[data-res-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    setResolutionMode(btn.dataset.resMode as AuditResolutionMode);
  });
});

chkLow.addEventListener('change', () => void setLayer('low', chkLow.checked));
chkMid.addEventListener('change', () => void setLayer('mid', chkMid.checked));
chkHigh.addEventListener('change', () => void setLayer('high', chkHigh.checked));
chkHero.addEventListener('change', () => void setLayer('hero', chkHero.checked));
chkTemporal.addEventListener('change', () => void setLayer('temporal', chkTemporal.checked));
chkShadow.addEventListener('change', () => void setLayer('groundShadow', chkShadow.checked));
chkGlobalDrive.addEventListener('change', () => void setLayer('globalDrive', chkGlobalDrive.checked));
chkGeometry.addEventListener('change', () => void setLayer('geometry', chkGeometry.checked));

selectClimate.addEventListener('change', () => void setClimate(selectClimate.value));
rangeSunElev.addEventListener('input', () => {
  const v = Number(rangeSunElev.value);
  valSunElev.textContent = `${v.toFixed(1)}°`;
  void setSunElevation(v);
});
btnFullMoon.addEventListener('click', () => void setFullMoon());

document.querySelectorAll<HTMLButtonElement>('[data-wind]').forEach((btn) => {
  btn.addEventListener('click', () => {
    void setWindMode(btn.dataset.wind as AuditWindMode);
  });
});

document.querySelectorAll<HTMLButtonElement>('[data-shapestyle]').forEach((btn) => {
  btn.addEventListener('click', () => {
    void setShapeStyle(btn.dataset.shapestyle as UnifiedCloudShapeStyle);
  });
});

selectViewMode.addEventListener('change', () => {
  void setViewMode(selectViewMode.value as UnifiedCloudAuditViewMode);
});

btnTogglePanel.addEventListener('click', () => {
  setPanelVisible(auditPanel.classList.contains('hidden'));
});
btnToggleHud.addEventListener('click', () => {
  setHudVisible(perfHud.classList.contains('hidden'));
});

// 鼠标自由拖拽 + 滚轮缩放/升降 + WASD/QE 键盘自由飞行
let dragActive = false;
let dragButton = 0;
let lastX = 0;
let lastY = 0;

function stopTrackForManualFlight(): void {
  if (currentAuditState.track !== 'none') {
    currentAuditState.track = 'none';
    currentAuditState.trackPaused = false;
    currentAuditState.trackProgress = 0;
    worker.postMessage({ type: 'setAuditTrack', track: 'none' });
    updateButtonsActiveState();
  }
  currentViewpointId = null;
}

canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('pointerdown', (e) => {
  dragActive = true;
  dragButton = e.button;
  lastX = e.clientX;
  lastY = e.clientY;
  canvas.setPointerCapture(e.pointerId);
});

canvas.addEventListener('pointermove', (e) => {
  if (!dragActive) {
    return;
  }
  const dx = e.clientX - lastX;
  const dy = e.clientY - lastY;
  lastX = e.clientX;
  lastY = e.clientY;
  stopTrackForManualFlight();

  if (dragButton === 2 || e.shiftKey) {
    // Pan horizontally along heading basis
    const scaleM = Math.max(40, currentCamera.altitude * 0.0022);
    const hdg = (currentCamera.headingDeg * Math.PI) / 180;
    const rightE = Math.cos(hdg);
    const rightN = -Math.sin(hdg);
    const fwdE = Math.sin(hdg);
    const fwdN = Math.cos(hdg);
    const dE = (-dx * rightE + dy * fwdE) * scaleM;
    const dN = (-dx * rightN + dy * fwdN) * scaleM;
    currentCamera.longitude +=
      dE / (111170 * Math.max(0.2, Math.cos((currentCamera.latitude * Math.PI) / 180)));
    currentCamera.latitude = Math.max(-85, Math.min(85, currentCamera.latitude + dN / 110577));
  } else {
    currentCamera.headingDeg = (currentCamera.headingDeg + dx * 0.22 + 360) % 360;
    currentCamera.pitchDeg = Math.max(-89, Math.min(89, currentCamera.pitchDeg - dy * 0.2));
  }
  worker.postMessage({ type: 'setCamera', camera: currentCamera, cut: false });
});

canvas.addEventListener('pointerup', () => {
  dragActive = false;
});

canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    stopTrackForManualFlight();
    const factor = Math.pow(1.0014, e.deltaY);
    currentCamera.altitude = Math.max(30, Math.min(20000000, currentCamera.altitude * factor));
    worker.postMessage({ type: 'setCamera', camera: currentCamera, cut: false });
  },
  { passive: false }
);

const pressedKeys = new Set<string>();
window.addEventListener('keydown', (e) => {
  const tag = (e.target as HTMLElement | null)?.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
    return;
  }
  const k = e.key.toLowerCase();
  if (k === 'h') {
    setPanelVisible(auditPanel.classList.contains('hidden'));
    return;
  }
  if (['w', 'a', 's', 'd', 'q', 'e', 'shift'].includes(k)) {
    pressedKeys.add(k);
  }
});
window.addEventListener('keyup', (e) => {
  pressedKeys.delete(e.key.toLowerCase());
});

let lastFlyMs = performance.now();
function flyLoop(now: number): void {
  const dt = Math.min(0.05, Math.max(0.001, (now - lastFlyMs) * 0.001));
  lastFlyMs = now;
  let f = 0;
  let r = 0;
  let u = 0;
  if (pressedKeys.has('w')) {
    f += 1;
  }
  if (pressedKeys.has('s')) {
    f -= 1;
  }
  if (pressedKeys.has('d')) {
    r += 1;
  }
  if (pressedKeys.has('a')) {
    r -= 1;
  }
  if (pressedKeys.has('e')) {
    u += 1;
  }
  if (pressedKeys.has('q')) {
    u -= 1;
  }
  if (f !== 0 || r !== 0 || u !== 0) {
    stopTrackForManualFlight();
    const speed = Math.max(180, currentCamera.altitude * 0.28) * (pressedKeys.has('shift') ? 3.5 : 1.0);
    const hdg = (currentCamera.headingDeg * Math.PI) / 180;
    const dE = (f * Math.sin(hdg) + r * Math.cos(hdg)) * speed * dt;
    const dN = (f * Math.cos(hdg) - r * Math.sin(hdg)) * speed * dt;
    currentCamera.longitude +=
      dE / (111170 * Math.max(0.2, Math.cos((currentCamera.latitude * Math.PI) / 180)));
    currentCamera.latitude = Math.max(-85, Math.min(85, currentCamera.latitude + dN / 110577));
    currentCamera.altitude = Math.max(30, Math.min(20000000, currentCamera.altitude + u * speed * 0.7 * dt));
    worker.postMessage({ type: 'setCamera', camera: currentCamera, cut: false });
  }
  window.requestAnimationFrame(flyLoop);
}
window.requestAnimationFrame(flyLoop);

// 暴露标准自动化审计钩子 window.__cloudAudit
const cloudAuditApi = {
  ready: () => readyPromise,
  waitFullReady: async (): Promise<void> => {
    await readyPromise;
    await rpc({ type: 'waitFullReady' });
  },
  listViewpoints: () => Object.keys(VIEWPOINTS) as AuditViewpointId[],
  listClimates: () => CLIMATE_PRESETS.map((p) => ({ id: p.id, label: p.label })),
  setViewpoint,
  setCamera: async (camera: Partial<CameraSpec>, cut = true): Promise<void> => {
    stopTrackForManualFlight();
    currentCamera = { ...currentCamera, ...camera };
    await rpc({ type: 'setCamera', camera: currentCamera, cut });
    renderHud();
  },
  setTrack,
  pauseTrack,
  resetTrack,
  setQuality,
  setShapeStyle,
  setResolutionMode: (mode: AuditResolutionMode): void => {
    setResolutionMode(mode);
  },
  setResolution: (width: number, height: number): void => {
    currentResolutionMode = '1440p';
    lockedWidth = Math.max(320, Math.min(4096, Math.round(width)));
    lockedHeight = Math.max(240, Math.min(2160, Math.round(height)));
    applyResolution(lockedWidth, lockedHeight);
  },
  setClimate,
  setLayer,
  setSunElevation,
  setFullMoon,
  setWindMode,
  setViewMode,
  setPanelVisible,
  setHudVisible,
  waitFrames: async (count = 20): Promise<number> => {
    const res = await rpc({ type: 'waitFrames', count });
    return Number(res.frameIndex ?? 0);
  },
  getMetrics: async () => {
    const res = await rpc({ type: 'inspect' });
    const timing = (res.timing as UnifiedCloudTimingSnapshot | undefined) ?? latestTiming;
    const geom = currentAuditState.geometryEnabled;
    const cloudMs = timing?.cloudTotalMs ?? 0;
    const highCloudMs = timing?.skyShellMs ?? 0;
    const compMs = timing
      ? geom
        ? (timing.sceneLayerMs ?? 0) + (timing.sceneOverMs ?? 0)
        : (timing.compositeMs ?? 0)
      : 0;
    return {
      width: Number(res.width ?? latestWidth),
      height: Number(res.height ?? latestHeight),
      fps: Number(res.fps ?? latestFps),
      quality: currentSettings.quality,
      climateId: currentClimateId,
      viewpointId: currentViewpointId,
      sunElevDeg: currentSunElevDeg,
      fixedMoon: currentFixedMoon,
      sceneRendererReady: Boolean(res.sceneRendererReady ?? latestSceneRendererReady),
      camera: (res.camera as CameraSpec | undefined) ?? currentCamera,
      auditState: (res.auditState as typeof currentAuditState | undefined) ?? currentAuditState,
      layers: {
        low: currentSettings.lowCloudEnabled,
        mid: currentSettings.midCloudEnabled,
        high: currentSettings.highCloudEnabled,
        hero: currentSettings.vdbBlendWeight > 0.01,
        temporal: currentAuditState.temporalEnabled,
        groundShadow: currentAuditState.groundCloudShadowEnabled,
        globalDrive: currentSettings.globalClimateDrive,
        geometry: currentAuditState.geometryEnabled,
      },
      gpuMs: {
        cloud: cloudMs,
        highCloud: highCloudMs,
        comp: compMs,
        total: cloudMs + highCloudMs + compMs,
        raw: timing,
      },
      liveResources: Number(res.liveResources ?? latestLiveResources),
      errors: (res.errors as string[] | undefined) ?? [...gpuErrors],
    };
  },
};

(window as unknown as { __cloudAudit: typeof cloudAuditApi }).__cloudAudit = cloudAuditApi;
