import { Cartesian3, Matrix4, Transforms, Viewer } from '/mapzeta.js';

const params = new URLSearchParams(location.search);
const rawAsset = params.get('asset');
let asset = rawAsset === 'camera' || rawAsset === 'building' || rawAsset === 'fort8k' ? rawAsset : 'fort8k';
const rawMode = params.get('mode');
const rawCodec = params.get('codec');
const rawSvt = params.get('svt');

// Orthogonal dimensions: Residency (Whole-Mip vs SVT Local-Tile) x Codec (bc7 / rgba8 / ntc-decode / ntc-sample).
// Backward-compatible with legacy ?mode=svt|bc7|rgba8|ntc-decode|ntc-sample URLs.
let codec =
  rawCodec === 'bc7' || rawCodec === 'rgba8' || rawCodec === 'ntc-decode' || rawCodec === 'ntc-sample'
    ? rawCodec
    : rawMode === 'rgba8' || rawMode === 'ntc-decode' || rawMode === 'ntc-sample'
      ? rawMode
      : 'bc7';
let svtEnabled =
  rawSvt !== null ? rawSvt === '1' : rawMode !== null ? rawMode === 'svt' : asset === 'fort8k';
let autoSwitchedNote = '';
if (svtEnabled && codec === 'ntc-sample') {
  codec = 'ntc-decode';
  autoSwitchedNote = '（NTC 实时神经直采 Latent 网格不展开像素页池，已自动用 NTC 流式解码进 SVT 页池）';
}
let ntcMode = codec === 'ntc-sample' ? 'sample' : codec === 'ntc-decode' ? 'decode' : 'off';
let svtHeatmapOverlay = params.get('heatmap') !== '0';
let svtPaused = false;
const svtTailDim = params.get('tail') === '128' ? 128 : 256;
const streaming = params.get('streaming') !== '0';
const enableCache = params.get('cache') !== '0';
const showGlobe = params.get('globe') !== '0';

const titleEl = document.querySelector('#title');
const statusEl = document.querySelector('#status');
const texModeEl = document.querySelector('#texMode');
const texMemEl = document.querySelector('#texMem');
const texPerfEl = document.querySelector('#texPerf');
const texNetEl = document.querySelector('#texNet');
const drawStatsEl = document.querySelector('#drawStats');
const matRowsEl = document.querySelector('#matRows');
const posesEl = document.querySelector('#poses');
const posesSectionLabelEl = document.querySelector('#posesSectionLabel');
const clearReplayBtn = document.querySelector('#clearReplayBtn');
const svtPageTableBox = document.querySelector('#svtPageTableBox');
const svtPageTableTitleEl = document.querySelector('#svtPageTableTitle');
const svtLegendTailEl = document.querySelector('#svtLegendTail');
const svtLegend256El = document.querySelector('#svtLegend256');
const svtLegend8kEl = document.querySelector('#svtLegend8k');
const svtMinimapGrid = document.querySelector('#svtMinimapGrid');
const svtControlsEl = document.querySelector('#svtControls');
const svtHeatmapBtn = document.querySelector('#svtHeatmapBtn');
const svtPauseBtn = document.querySelector('#svtPauseBtn');
const svtClearPoolBtn = document.querySelector('#svtClearPoolBtn');
const svtPoolRow = document.querySelector('#svtPoolRow');
const svtTilesRow = document.querySelector('#svtTilesRow');
const svtTilesLabelEl = document.querySelector('#svtTilesLabel');
const svtPoolStatsEl = document.querySelector('#svtPoolStats');
const svtTilesStatsEl = document.querySelector('#svtTilesStats');
const dlMonitorBox = document.querySelector('#dlMonitorBox');
const dlToggleBtn = document.querySelector('#dlToggleBtn');
const dlLiveDot = document.querySelector('#dlLiveDot');
const dlKpiRamEl = document.querySelector('#dlKpiRam');
const dlKpiVramEl = document.querySelector('#dlKpiVram');
const dlKpiDownLabelEl = document.querySelector('#dlKpiDownLabel');
const dlKpiDownEl = document.querySelector('#dlKpiDown');
const dlKpiSpeedEl = document.querySelector('#dlKpiSpeed');
const dlSpeedMainEl = document.querySelector('#dlSpeedMain');
const dlSpeedSubEl = document.querySelector('#dlSpeedSub');
const dlSparkCanvas = document.querySelector('#dlSparkCanvas');
const dlActiveCountEl = document.querySelector('#dlActiveCount');
const dlInFlightListEl = document.querySelector('#dlInFlightList');
const dlTotalSummaryEl = document.querySelector('#dlTotalSummary');
const dlRecentListEl = document.querySelector('#dlRecentList');

dlToggleBtn.addEventListener('click', () => {
  const collapsed = dlMonitorBox.classList.toggle('collapsed');
  dlToggleBtn.textContent = collapsed ? '展开' : '收起';
});

// Beijing CBD ENU anchor on WGS84 ellipsoid (+X East, +Y North, +Z Up).
const origin = Cartesian3.fromDegrees(116.459, 39.912, 0);
const enu = Transforms.eastNorthUpToFixedFrame(origin);

function enuPose(eyeLocal, targetLocal) {
  const destination = Matrix4.multiplyByPoint(
    enu,
    new Cartesian3(eyeLocal[0], eyeLocal[1], eyeLocal[2]),
    new Cartesian3()
  );
  const target = Matrix4.multiplyByPoint(
    enu,
    new Cartesian3(targetLocal[0], targetLocal[1], targetLocal[2]),
    new Cartesian3()
  );
  const up = Matrix4.multiplyByPointAsVector(enu, Cartesian3.UNIT_Z, new Cartesian3());
  const direction = Cartesian3.normalize(
    Cartesian3.subtract(target, destination, new Cartesian3()),
    new Cartesian3()
  );
  return { destination, orientation: { direction, up } };
}

const ASSET_CONFIGS = {
  fort8k: {
    title: 'MapZeta Nanite PBR 8K 殖民古堡 · 真实纹素流式',
    gltfUrl: '/assets/fort8k/FortCastle_8k.gltf',
    manifestUrl: '/assets/fort8k/pbr_manifest.json',
    scale: 1,
    maxDim: 8192,
    wholeBc7Mb: 768,
    wholeRgba8Mb: 3072,
    policyId: 'fort-castle-8k-v1',
    stripPrefix: 'modular_fort_01_',
    poses: [
      { id: 'hero', label: '古堡全景', view: enuPose([48.0, 52.0, 26.0], [-4.0, -2.0, 5.2]) },
      { id: 'gate', label: '拱门城楼中景', view: enuPose([3.5, 29.0, 6.2], [0.0, 16.5, 4.4]) },
      { id: 'stone8k', label: '拱门石砌 8K 特写', view: enuPose([1.45, 19.35, 3.8], [0.85, 18.0, 3.8]) },
      { id: 'plaster8k', label: '石膏拱廊 8K 特写', view: enuPose([1.0, 7.15, 3.0], [0.3, 5.5, 2.95]) },
      { id: 'tower8k', label: '角楼望塔 8K 特写', view: enuPose([24.4, 24.4, 12.0], [22.1, 22.1, 11.7]) },
    ],
  },
  building: {
    title: 'MapZeta Nanite PBR 4K 建筑 · 真实纹素流式',
    gltfUrl: '/assets/factory/FactoryBuilding_4k.gltf',
    manifestUrl: '/assets/factory/pbr_manifest.json',
    scale: 1,
    maxDim: 4096,
    wholeBc7Mb: 320,
    wholeRgba8Mb: 1280,
    policyId: 'factory-building-4k-v2',
    stripPrefix: 'modular_factory_facade_',
    poses: [
      { id: 'hero', label: '建筑全景', view: enuPose([23.5, 18.0, 12.2], [0.0, 0.0, 6.2]) },
      { id: 'mid', label: '立面中景', view: enuPose([16.5, 1.5, 5.8], [6.0, 1.5, 5.5]) },
      { id: 'garage', label: '车库近景', view: enuPose([9.5, -1.5, 1.8], [6.0, -1.5, 1.4]) },
      { id: 'macro', label: '车库微距 4K', view: enuPose([6.82, -1.5, 1.35], [6.0, -1.5, 1.35]) },
      { id: 'windows', label: '钢窗特写 4K', view: enuPose([7.2, 1.5, 8.0], [6.0, 1.5, 8.2]) },
      { id: 'cornice', label: '顶层檐口 4K', view: enuPose([8.2, 1.5, 12.4], [6.0, 1.5, 12.0]) },
    ],
  },
  camera: {
    title: 'MapZeta Nanite PBR 4K · Leica Camera_01',
    gltfUrl: '/assets/camera01/Camera_01.gltf',
    manifestUrl: '/assets/camera01/pbr_manifest.json',
    scale: 100,
    maxDim: 4096,
    wholeBc7Mb: 192,
    wholeRgba8Mb: 768,
    policyId: 'camera01-pbr-v2',
    stripPrefix: 'Camera_01_',
    poses: [
      { id: 'hero', label: '全景 Hero', view: enuPose([34, 22, 16], [1.5, 0, 5.2]) },
      { id: 'lens', label: '镜头刻度', view: enuPose([11.5, 2.6, 5.4], [4.0, 0.0, 4.6]) },
      { id: 'body', label: '机身刻字', view: enuPose([8.8, 7.8, 11.4], [0.5, 2.2, 6.8]) },
      { id: 'strap', label: '皮革法线', view: enuPose([11.2, -13.0, 5.8], [0.5, -8.0, 2.8]) },
    ],
  },
};

let cfg = ASSET_CONFIGS[asset];
let poseMap = new Map(cfg.poses.map((p) => [p.id, p.view]));

function syncModeUi() {
  const is8k = cfg.maxDim >= 8192;
  titleEl.textContent = cfg.title;
  posesSectionLabelEl.textContent = is8k
    ? `测试机位（滚轮自由推拉可实时看 ${svtTailDim} → 8K 局部块按需加载）`
    : `测试机位（滚轮自由推拉可实时看 ${svtTailDim} → 4K 升降与显存回收）`;
  ntcMode = codec === 'ntc-sample' ? 'sample' : codec === 'ntc-decode' ? 'decode' : 'off';
  svtPageTableBox.style.display = svtEnabled ? 'block' : 'none';
  svtPageTableTitleEl.textContent = is8k
    ? 'UV 虚拟页表实时状态 (64×64 = 8K)'
    : 'UV 虚拟页表实时状态 (32×32 = 4K)';
  svtLegendTailEl.innerHTML = `<i class="svt-dot" style="background: #262d3d"></i>${svtTailDim}`;
  svtLegend256El.style.display = svtTailDim === 128 ? 'inline' : 'none';
  svtLegend8kEl.style.display = is8k ? 'inline' : 'none';
  const tailSuffix = svtTailDim === 128 ? '/512/256' : '/512';
  svtTilesLabelEl.textContent = is8k
    ? `已就绪局部块 (8K/4K/2K/1K${tailSuffix})`
    : `已就绪局部块 (4K/2K/1K${tailSuffix})`;
  dlKpiDownLabelEl.textContent = is8k ? '实时已下 / 全量 8K' : '实时已下 / 全量 4K';
  svtControlsEl.style.display = svtEnabled ? 'flex' : 'none';
  svtPoolRow.style.display = svtEnabled ? 'flex' : 'none';
  svtTilesRow.style.display = svtEnabled ? 'flex' : 'none';
  svtHeatmapBtn.classList.toggle('active', svtHeatmapOverlay);
  svtHeatmapBtn.textContent = svtHeatmapOverlay ? '热力框:开' : '热力框:关';
  svtPauseBtn.classList.toggle('active', svtPaused);
  svtPauseBtn.textContent = svtPaused ? '暂停下载:开' : '暂停下载:关';
  for (const btn of document.querySelectorAll('#assetModes button')) {
    btn.classList.toggle('active', btn.dataset.asset === asset);
  }
  for (const btn of document.querySelectorAll('#residencyModes button')) {
    btn.classList.toggle('active', (btn.dataset.svt === '1') === svtEnabled);
  }
  for (const btn of document.querySelectorAll('#codecModes button')) {
    btn.classList.toggle('active', btn.dataset.codec === codec);
  }
  const next = new URL(location.href);
  next.searchParams.delete('mode');
  next.searchParams.set('asset', asset);
  next.searchParams.set('svt', svtEnabled ? '1' : '0');
  next.searchParams.set('codec', codec);
  history.replaceState(null, '', next.href);
}
syncModeUi();

let currentMbps = 0;
let currentRtt = 0;

function syncThrottleButtons() {
  for (const btn of document.querySelectorAll('#bwButtons button')) {
    btn.classList.toggle('active', Number(btn.dataset.mbps) === currentMbps);
  }
  for (const btn of document.querySelectorAll('#rttButtons button[data-rtt]')) {
    btn.classList.toggle('active', Number(btn.dataset.rtt) === currentRtt);
  }
}

async function applyThrottle(mbps, rtt) {
  currentMbps = mbps;
  currentRtt = rtt;
  syncThrottleButtons();
  try {
    const res = await fetch(`/__throttle?set=1&mbps=${mbps}&rtt=${rtt}`, { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      currentMbps = data.mbps;
      currentRtt = data.rttMs;
      syncThrottleButtons();
    }
  } catch {
    // ignore
  }
}

for (const btn of document.querySelectorAll('#bwButtons button')) {
  btn.addEventListener('click', () => {
    void applyThrottle(Number(btn.dataset.mbps), currentRtt);
  });
}
for (const btn of document.querySelectorAll('#rttButtons button[data-rtt]')) {
  btn.addEventListener('click', () => {
    void applyThrottle(currentMbps, Number(btn.dataset.rtt));
  });
}

fetch('/__throttle', { cache: 'no-store' })
  .then((r) => r.json())
  .then((d) => {
    currentMbps = d.mbps ?? 0;
    currentRtt = d.rttMs ?? 0;
    syncThrottleButtons();
  })
  .catch(() => syncThrottleButtons());

const PRESERVED_CAMERA_KEY = 'mapzeta.nanitePbr4k.replayCamera';

function consumePreservedReplayCamera(expectedAsset) {
  try {
    const raw = sessionStorage.getItem(PRESERVED_CAMERA_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(PRESERVED_CAMERA_KEY);
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      parsed.asset !== expectedAsset ||
      !Array.isArray(parsed.position) ||
      !Array.isArray(parsed.direction) ||
      !Array.isArray(parsed.up) ||
      parsed.position.length !== 3 ||
      parsed.direction.length !== 3 ||
      parsed.up.length !== 3
    ) {
      return null;
    }
    const nums = [...parsed.position, ...parsed.direction, ...parsed.up];
    if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n))) {
      return null;
    }
    return {
      poseId: typeof parsed.poseId === 'string' ? parsed.poseId : null,
      view: {
        destination: { x: parsed.position[0], y: parsed.position[1], z: parsed.position[2] },
        orientation: {
          direction: { x: parsed.direction[0], y: parsed.direction[1], z: parsed.direction[2] },
          up: { x: parsed.up[0], y: parsed.up[1], z: parsed.up[2] },
        },
      },
    };
  } catch {
    return null;
  }
}

const preservedReplay = consumePreservedReplayCamera(asset);
const initialCameraView = preservedReplay?.view ?? cfg.poses[0].view;
const initialActivePoseId = preservedReplay ? preservedReplay.poseId : cfg.poses[0].id;

async function main() {
  const viewer = await Viewer.create('stage', {
    width: innerWidth,
    height: innerHeight,
    pixelRatio: devicePixelRatio,
    clearColor: [0.16, 0.24, 0.34, 1],
    globe: showGlobe ? { show: true, baseColor: [0.14, 0.16, 0.19, 1] } : false,
    camera: {
      view: initialCameraView,
      projection: { kind: 'perspective', fov: Math.PI / 3, near: 0.1, far: 5e8 },
    },
    cameraController: {
      minimumZoomRate: 1,
      minimumZoomDistance: 0.25,
    },
    rendering: { targetFrameRate: 240, naniteIndicesPerVertex: 2 },
    hdrConfiguration: {
      enabled: true,
      pipeline: 'unreal',
      unreal: { exposure: { physicalCamera: false, compensation: 0 } },
    },
    antiAliasingConfiguration: { mode: params.get('taa') === '0' ? 'off' : 'taa' },
    ...(enableCache
      ? {
          resourceCache: {
            applicationId: 'mapzeta-nanite-pbr-4k-demo-v2',
            partitionId: 'default',
            enabled: true,
            ttlMs: 86400000,
            maxBytes: 1 << 30,
            maxEntries: 65536,
            maxEntryBytes: 96 << 20,
          },
        }
      : {}),
  });

  const policyCache = new Map();
  async function getCachePolicyForCurrentAsset() {
    if (!enableCache) return undefined;
    let p = policyCache.get(cfg.policyId);
    if (!p) {
      p = await viewer.scene.resourceCache.createCachePolicy({
        id: cfg.policyId,
        category: 'model',
        authPartition: 'public',
        contentRevision: 'v7',
      });
      policyCache.set(cfg.policyId, p);
    }
    return p;
  }

  let currentModel = null;
  let firstPaintMs = 0;
  let reloadSeq = 0;
  let prevFrame;
  let prevTime;
  const fmt = new Intl.NumberFormat('zh-CN');
  let hudInFlight = false;
  let lastMatRowsHtml = '';
  const svtCanvases = new Map();
  let lastInFlightHtml = '';
  let lastRecentHtml = '';
  const dlSparkCtx = dlSparkCanvas.getContext('2d');
  let peakMainHeapBytes = 0;
  let cacheBaselineMisses = 0;
  let cacheBaselineHits = 0;

  async function setPose(name) {
    const view = poseMap.get(name);
    if (!view) return;
    for (const btn of document.querySelectorAll('#poses button')) {
      btn.classList.toggle('active', btn.dataset.pose === name);
    }
    await viewer.camera.setView(view);
  }

  function rebuildPoseButtons(activeId) {
    poseMap = new Map(cfg.poses.map((p) => [p.id, p.view]));
    posesEl.innerHTML = '';
    for (const p of cfg.poses) {
      const b = document.createElement('button');
      b.dataset.pose = p.id;
      b.textContent = p.label;
      if (p.id === activeId) b.classList.add('active');
      b.addEventListener('click', () => {
        void setPose(p.id);
      });
      posesEl.append(b);
    }
  }
  rebuildPoseButtons(initialActivePoseId);

  function resetSvtMinimapPixels() {
    for (const { ctx, img } of svtCanvases.values()) {
      const d = img.data;
      for (let i = 0; i < d.length; i += 4) {
        d[i] = 34;
        d[i + 1] = 41;
        d[i + 2] = 56;
        d[i + 3] = 255;
      }
      ctx.putImageData(img, 0, 0);
    }
  }

  async function reloadModel({ clearCache = false, clearMinimaps = false } = {}) {
    const seq = ++reloadSeq;
    syncModeUi();
    clearReplayBtn.disabled = true;
    try {
      if (currentModel !== null) {
        const old = currentModel;
        currentModel = null;
        await old.destroy();
      }
      if (seq !== reloadSeq) return;

      if (clearMinimaps) {
        svtCanvases.clear();
        svtMinimapGrid.innerHTML = '';
      }

      if (clearCache) {
        statusEl.textContent = '清空纹理缓存并原地重播（零刷页 / 保持视角与 UI）...';
        await Promise.all([
          enableCache ? viewer.scene.resourceCache.clear().catch(() => {}) : Promise.resolve(),
          fetch('/__reset_stats', { cache: 'no-store' })
            .then((r) => r.text())
            .catch(() => {}),
        ]);
      } else {
        statusEl.textContent = `原地切换加载 (${cfg.maxDim >= 8192 ? '8K' : '4K'} · ${svtEnabled ? 'SVT' : '整层Mip'} × ${codec.toUpperCase()})...`;
      }
      if (seq !== reloadSeq) return;

      peakMainHeapBytes = 0;
      lastMatRowsHtml = '';
      lastInFlightHtml = '';
      lastRecentHtml = '';
      if (enableCache) {
        try {
          const cStats = await viewer.scene.resourceCache.getStats();
          cacheBaselineMisses = cStats.misses;
          cacheBaselineHits = cStats.hits;
        } catch {
          // ignore
        }
      }
      resetSvtMinimapPixels();
      const cachePolicy = await getCachePolicyForCurrentAsset();
      if (seq !== reloadSeq) return;
      const t0 = performance.now();

      const nextModel = await viewer.scene.models.add({
        type: 'nanitePbr',
        url: cfg.gltfUrl,
        modelMatrix: enu,
        scale: cfg.scale,
        ...(cachePolicy === undefined ? {} : { cache: cachePolicy }),
        nanitePbr: {
          textureManifestUrl: cfg.manifestUrl,
          preferCompressedTextures: codec === 'bc7',
          ntcMode,
          svtEnabled,
          svtHeatmapOverlay,
          svtTailDimension: svtTailDim,
          streaming,
          initialMaxDimension: 256,
          targetMaxDimension: cfg.maxDim,
          lodBias: 0,
        },
      });
      if (seq !== reloadSeq) {
        await nextModel.destroy();
        return;
      }
      currentModel = nextModel;

      try {
        await nextModel.readyPromise;
      } catch (err) {
        if (seq !== reloadSeq) return;
        throw err;
      }
      if (seq !== reloadSeq) {
        return;
      }

      firstPaintMs = Math.round(performance.now() - t0);
      const resLabel = cfg.maxDim >= 8192 ? '8K' : '4K';
      const codecNameCn =
        codec === 'bc7'
          ? 'BC7+BC5 硬压缩'
          : codec === 'rgba8'
            ? 'JPG/WebP RGBA8'
            : codec === 'ntc-decode'
              ? 'NV NTC 流式解码'
              : 'NV NTC 实时神经';
      statusEl.textContent = svtEnabled
        ? `SVT ${resLabel} 虚拟纹理 × ${codecNameCn} 就绪 (${firstPaintMs} ms) · VisBuffer GPU 反馈按需更新 136px 物理页池${autoSwitchedNote}`
        : codec === 'ntc-sample'
          ? `整层 Latent × NV NTC 实时神经就绪 (${firstPaintMs} ms) · HTTP Range 按需流式直采 Latent 网格`
          : codec === 'ntc-decode'
            ? `整层 Mip × NV NTC 流式解码就绪 (${firstPaintMs} ms) · 拉近按需解码 ${resLabel}`
            : `整层 Mip × ${codecNameCn} 就绪 (${firstPaintMs} ms) · 按真实 TexelFactor 渐进升降 256↔${resLabel}`;
      if (window.__nanitePbrDemo) {
        window.__nanitePbrDemo.model = currentModel;
        window.__nanitePbrDemo.firstPaintMs = firstPaintMs;
      }
      void refreshHud();
    } finally {
      if (seq === reloadSeq) {
        clearReplayBtn.disabled = false;
      }
    }
  }

  async function switchAsset(nextAsset) {
    if (!ASSET_CONFIGS[nextAsset] || nextAsset === asset) return;
    asset = nextAsset;
    cfg = ASSET_CONFIGS[asset];
    rebuildPoseButtons(cfg.poses[0].id);
    await viewer.camera.setView(cfg.poses[0].view);
    await reloadModel({ clearCache: false, clearMinimaps: true });
  }

  for (const btn of document.querySelectorAll('#assetModes button')) {
    btn.addEventListener('click', () => {
      void switchAsset(btn.dataset.asset);
    });
  }

  // Bind all controls ONCE — zero page reloads on Clear+Replay, Asset, Residency, or Codec switch!
  clearReplayBtn.addEventListener('click', () => {
    void reloadModel({ clearCache: true });
  });

  for (const btn of document.querySelectorAll('#residencyModes button')) {
    const isSvtBtn = btn.dataset.svt === '1';
    btn.addEventListener('click', () => {
      if (isSvtBtn === svtEnabled) return;
      svtEnabled = isSvtBtn;
      autoSwitchedNote = '';
      if (svtEnabled && codec === 'ntc-sample') {
        codec = 'ntc-decode';
        autoSwitchedNote = '（NTC 实时神经直采 Latent 网格不展开像素页池，已自动用 NTC 流式解码进 SVT 页池）';
      }
      void reloadModel({ clearCache: false });
    });
  }

  for (const btn of document.querySelectorAll('#codecModes button')) {
    btn.addEventListener('click', () => {
      const nextCodec = btn.dataset.codec;
      const nextSvt = nextCodec === 'ntc-sample' ? false : svtEnabled;
      if (nextCodec === codec && nextSvt === svtEnabled) return;
      codec = nextCodec;
      svtEnabled = nextSvt;
      autoSwitchedNote = '';
      void reloadModel({ clearCache: false });
    });
  }

  svtHeatmapBtn.addEventListener('click', () => {
    svtHeatmapOverlay = !svtHeatmapOverlay;
    svtHeatmapBtn.classList.toggle('active', svtHeatmapOverlay);
    svtHeatmapBtn.textContent = svtHeatmapOverlay ? '热力框:开' : '热力框:关';
    void viewer.configureNaniteSvt({ heatmapOverlay: svtHeatmapOverlay });
  });
  svtPauseBtn.addEventListener('click', () => {
    svtPaused = !svtPaused;
    svtPauseBtn.classList.toggle('active', svtPaused);
    svtPauseBtn.textContent = svtPaused ? '暂停下载:开' : '暂停下载:关';
    void viewer.configureNaniteSvt({ paused: svtPaused });
  });
  svtClearPoolBtn.addEventListener('click', () => {
    void viewer.configureNaniteSvt({ clearPool: true });
  });

  function formatBytesCompact(b) {
    if (b >= 1048576) return `${(b / 1048576).toFixed(2)} MiB`;
    if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${b} B`;
  }

  function renderDownloadMonitor(td) {
    const dl = td.downloads;
    if (!dl) return;
    const netMBps = dl.currentNetworkBytesPerSec / 1048576;
    const netMbps = (dl.currentNetworkBytesPerSec * 8) / 1_000_000;
    const cacheMBps = dl.currentCacheBytesPerSec / 1048576;
    const peakMBps = dl.peakNetworkBytesPerSec / 1048576;
    const busy = dl.activeCount > 0 || netMBps > 0.01 || cacheMBps > 0.01;

    const mainHeap = performance.memory?.usedJSHeapSize ?? 0;
    if (mainHeap > peakMainHeapBytes) peakMainHeapBytes = mainHeap;
    const curRamBytes = (td.cpuMemoryBytes ?? 0) + mainHeap;
    const peakRamBytes = Math.max(curRamBytes, (td.peakCpuMemoryBytes ?? 0) + peakMainHeapBytes);
    dlKpiRamEl.textContent =
      curRamBytes > 0
        ? `${(curRamBytes / 1048576).toFixed(1)} / ${(peakRamBytes / 1048576).toFixed(1)} MiB`
        : '浏览器未开放 Heap';

    const curVramMb = td.gpuTextureBytes / 1048576;
    const peakVramMb = Math.max(curVramMb, (td.peakGpuTextureBytes ?? td.gpuTextureBytes) / 1048576);
    dlKpiVramEl.textContent = `${curVramMb.toFixed(1)} / ${peakVramMb.toFixed(1)} MiB`;
    dlKpiVramEl.className = `dl-kpi-val ${curVramMb <= 50 ? 'ok' : curVramMb <= 185 ? 'cyan' : 'warn'}`;

    const liveTransferredBytes = dl.totalNetworkBytes + dl.totalCacheBytes;
    const fullBudgetBytes = Math.max(td.full4kDownloadBytes ?? 0, liveTransferredBytes);
    dlKpiDownEl.textContent = `${formatBytesCompact(liveTransferredBytes)} / ${formatBytesCompact(fullBudgetBytes)}`;
    dlKpiDownEl.className = `dl-kpi-val ${dl.activeCount > 0 ? 'warn' : 'cyan'}`;

    dlKpiSpeedEl.textContent = `${netMBps.toFixed(2)} / ${peakMBps.toFixed(2)} MB/s`;
    dlKpiSpeedEl.className = `dl-kpi-val ${netMBps > 0.01 ? 'ok' : 'dim'}`;

    dlLiveDot.classList.toggle('active', busy);
    if (netMBps > 0.005) {
      dlSpeedMainEl.textContent = `${netMBps.toFixed(2)} MB/s (${netMbps.toFixed(1)} Mbps)`;
      dlSpeedMainEl.style.color = '#4ade80';
    } else if (cacheMBps > 0.005) {
      dlSpeedMainEl.textContent = `OPFS ${cacheMBps.toFixed(1)} MB/s`;
      dlSpeedMainEl.style.color = '#38bdf8';
    } else {
      dlSpeedMainEl.textContent = dl.activeCount > 0 ? '连接响应中...' : '0.00 MB/s (空闲)';
      dlSpeedMainEl.style.color = dl.activeCount > 0 ? '#fbbf24' : '#64748b';
    }
    dlSpeedSubEl.textContent = `已完成 ${dl.totalCompleted} 项`;
    if (dl.activeCount > 0 && dl.activeExpectedBytes > 0) {
      dlActiveCountEl.textContent = `${dl.activeCount} 并发 · ${formatBytesCompact(dl.activeReceivedBytes ?? 0)} / ${formatBytesCompact(dl.activeExpectedBytes)}`;
    } else {
      dlActiveCountEl.textContent = `${dl.activeCount} 个并发`;
    }
    dlActiveCountEl.className = dl.activeCount > 0 ? 'warn' : 'dim';
    dlTotalSummaryEl.textContent = `网 ${(dl.totalNetworkBytes / 1048576).toFixed(2)} MiB · 缓存 ${(
      dl.totalCacheBytes / 1048576
    ).toFixed(2)} MiB`;

    if (dlSparkCtx) {
      const w = dlSparkCanvas.width;
      const h = dlSparkCanvas.height;
      dlSparkCtx.clearRect(0, 0, w, h);
      const hist = dl.speedHistoryMBps;
      let maxV = 1.0;
      for (let i = 0; i < hist.length; i++) {
        if (hist[i] > maxV) maxV = hist[i];
      }
      const stepX = w / Math.max(1, hist.length);
      dlSparkCtx.fillStyle = 'rgba(56, 189, 248, 0.28)';
      for (let i = 0; i < hist.length; i++) {
        const bh = Math.max(hist[i] > 0 ? 2 : 0, (hist[i] / maxV) * (h - 6));
        dlSparkCtx.fillRect(i * stepX + 1, h - bh, Math.max(2, stepX - 2), bh);
      }
      dlSparkCtx.beginPath();
      for (let i = 0; i < hist.length; i++) {
        const x = i * stepX + stepX * 0.5;
        const y = h - 2 - (hist[i] / maxV) * (h - 6);
        if (i === 0) dlSparkCtx.moveTo(x, y);
        else dlSparkCtx.lineTo(x, y);
      }
      dlSparkCtx.strokeStyle = '#4ade80';
      dlSparkCtx.lineWidth = 1.5;
      dlSparkCtx.stroke();
      dlSparkCtx.fillStyle = 'rgba(148, 163, 184, 0.85)';
      dlSparkCtx.font = '9px system-ui, sans-serif';
      dlSparkCtx.textAlign = 'right';
      dlSparkCtx.fillText(`${maxV.toFixed(1)} MB/s`, w - 4, 10);
    }

    const inFlightHtml =
      dl.inFlight.length === 0
        ? '<div class="dl-empty">当前无正在进行的纹理下载</div>'
        : dl.inFlight
            .slice(0, 8)
            .map((item) => {
              const recv = item.receivedBytes ?? 0;
              let sizePart = '';
              if (item.expectedBytes > 0 && recv > 0) {
                const pct = Math.min(100, Math.round((recv / item.expectedBytes) * 100));
                sizePart = `${formatBytesCompact(recv)}/${formatBytesCompact(item.expectedBytes)} (${pct}%) · `;
              } else if (item.expectedBytes > 0) {
                sizePart = `${formatBytesCompact(item.expectedBytes)} · `;
              } else if (recv > 0) {
                sizePart = `${formatBytesCompact(recv)} · `;
              }
              const timePart =
                item.elapsedMs >= 1000
                  ? `${(item.elapsedMs / 1000).toFixed(1)}s`
                  : `${item.elapsedMs}ms`;
              return `<div class="dl-item inflight"><span class="dl-name"><span class="dl-tag run">下载中</span>${item.label}</span><span class="dl-meta">${sizePart}${timePart}</span></div>`;
            })
            .join('');
    if (inFlightHtml !== lastInFlightHtml) {
      dlInFlightListEl.innerHTML = inFlightHtml;
      lastInFlightHtml = inFlightHtml;
    }

    const recentHtml =
      dl.recent.length === 0
        ? '<div class="dl-empty">等待纹理传输记录...</div>'
        : dl.recent
            .slice(0, 10)
            .map((item) => {
              const tagCls = item.fromCache ? 'cache' : 'net';
              const tagTxt = item.fromCache ? 'OPFS' : '网络';
              const itemMBps =
                item.durationMs > 0 && item.bytes > 0
                  ? `${(item.bytes / 1048576 / (item.durationMs / 1000)).toFixed(1)}M/s`
                  : '';
              const meta = item.ok
                ? `${formatBytesCompact(item.bytes)} · ${item.durationMs}ms${itemMBps ? ` · ${itemMBps}` : ''}`
                : '取消/失败';
              return `<div class="dl-item"><span class="dl-name"><span class="dl-tag ${tagCls}">${tagTxt}</span>${item.label}</span><span class="dl-meta">${meta}</span></div>`;
            })
            .join('');
    if (recentHtml !== lastRecentHtml) {
      dlRecentListEl.innerHTML = recentHtml;
      lastRecentHtml = recentHtml;
    }
  }

  const SVT_LABEL_CN = {
    wall_1: '古堡石墙 wall',
    trim_1: '雕刻石檐 trim',
    plaster_1: '剥落石膏 plaster',
    brick: '砖墙 brick',
    garage: '车库 garage',
    brick_doors: '门厅 doors',
    windows: '钢窗 windows',
    trim_01: '檐口 trim_01',
    body: '机身 body',
    lens_body: '镜头 lens',
    strap: '皮带 strap',
  };

  function paintSvtMinimap(mat) {
    const use64 = typeof mat.grid64 === 'string' && mat.grid64.length === 4096;
    const gridDim = use64 ? 64 : 32;
    const canvasDim = gridDim * 2; // 128x128 for 8K (2x2px/tile), 64x64 for 4K
    let entry = svtCanvases.get(mat.name);
    if (!entry || entry.gridDim !== gridDim) {
      const card = document.createElement('div');
      card.className = 'svt-mm-card';
      const canvas = document.createElement('canvas');
      canvas.width = canvasDim;
      canvas.height = canvasDim;
      const lbl = document.createElement('div');
      lbl.className = 'svt-mm-lbl';
      const shortName = mat.name.replace(cfg.stripPrefix, '');
      lbl.textContent = SVT_LABEL_CN[shortName] ?? shortName;
      card.append(canvas, lbl);
      svtMinimapGrid.append(card);
      const ctx = canvas.getContext('2d');
      const img = ctx.createImageData(canvasDim, canvasDim);
      entry = { ctx, img, gridDim, canvasDim };
      svtCanvases.set(mat.name, entry);
    }
    const { ctx, img } = entry;
    const d = img.data;
    const grid = use64 ? mat.grid64 : mat.grid32;
    for (let y = 0; y < gridDim; y++) {
      for (let x = 0; x < gridDim; x++) {
        const code = grid.charCodeAt(y * gridDim + x) - 48;
        const tier = code & 7;
        const vis = (code & 8) !== 0;
        // Unified semantic palette: 0=tail(#222938), 1=256(#ec4899), 2=512(#06b6d4), 3=1K(#3b82f6), 4=2K(#f59e0b), 5=4K(#22c55e), 6=8K(#a855f7)
        let r = 34;
        let g = 41;
        let b = 56;
        if (tier === 1) {
          r = 236;
          g = 72;
          b = 153;
        } else if (tier === 2) {
          r = 6;
          g = 182;
          b = 212;
        } else if (tier === 3) {
          r = 59;
          g = 130;
          b = 246;
        } else if (tier === 4) {
          r = 245;
          g = 158;
          b = 11;
        } else if (tier === 5) {
          r = 34;
          g = 197;
          b = 94;
        } else if (tier === 6) {
          r = 168;
          g = 85;
          b = 247;
        }
        if (vis) {
          const boost = tier === 0 ? 48 : 65;
          r = Math.min(255, r + boost);
          g = Math.min(255, g + boost);
          b = Math.min(255, b + boost);
        }
        for (let py = 0; py < 2; py++) {
          for (let px = 0; px < 2; px++) {
            const idx = ((y * 2 + py) * canvasDim + (x * 2 + px)) * 4;
            const isDot = vis && px === 1 && py === 1 && tier > 0;
            d[idx] = isDot ? 255 : r;
            d[idx + 1] = isDot ? 255 : g;
            d[idx + 2] = isDot ? 255 : b;
            d[idx + 3] = 255;
          }
        }
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  async function refreshHud() {
    if (hudInFlight) return;
    hudInFlight = true;
    try {
      const snap = await viewer.inspect({ naniteDraws: true, naniteTextures: true });
      let cacheStatsSnap = null;
      if (enableCache) {
        try {
          cacheStatsSnap = await viewer.scene.resourceCache.getStats();
        } catch {
          // ignore
        }
      }
      let fpsStr = '—';
      if (prevFrame !== undefined) {
        const dt = snap.timestamp - prevTime;
        const df = snap.frameSerial - prevFrame;
        if (dt > 0) fpsStr = ((df * 1000) / dt).toFixed(1);
      }
      prevFrame = snap.frameSerial;
      prevTime = snap.timestamp;

      const td = snap.gpu?.naniteTextures;
      if (td) {
        const svtSrcLabels = {
          'bc7-bc5': 'SVT 虚拟纹理 × BC7+BC5 硬压缩',
          rgba8: 'SVT 虚拟纹理 × JPG/WebP RGBA8',
          'ntc-decode': 'SVT 虚拟纹理 × NV NTC 流式解码',
        };
        const modeLabels = {
          svt: svtSrcLabels[td.svt?.sourceFormat] ?? 'SVT 局部 Tile 虚拟纹理',
          'bc7-bc5': '整层 Mip × BC7+BC5 硬压缩',
          rgba8: '整层 Mip × JPG/WebP RGBA8',
          'ntc-sample': '整层 Latent × NV NTC 实时神经 (DP4a)',
          'ntc-decode': '整层 Mip × NV NTC 流式解码 (Compute)',
        };
        texModeEl.textContent = modeLabels[td.compressionMode] ?? td.compressionMode;
        texModeEl.className =
          td.compressionMode === 'svt' ||
          td.compressionMode === 'bc7-bc5' ||
          td.compressionMode === 'ntc-sample'
            ? 'ok'
            : td.compressionMode === 'ntc-decode'
              ? 'cyan'
              : 'warn';
        const vramMb = td.gpuTextureBytes / 1048576;
        const poolKind = td.svt?.poolFormat === 'bc7-bc5' ? 'BC' : 'RGBA8';
        const refWholeMb = td.svt?.poolFormat === 'bc7-bc5' ? cfg.wholeBc7Mb : cfg.wholeRgba8Mb;
        const svtSavePct = Math.max(0, Math.round((1 - vramMb / refWholeMb) * 100));
        const svtAllocSlots = td.svt?.poolSlotsAllocated ?? td.arrayLayers;
        const svtAtlasDim = td.svt?.poolAtlasDim ?? td.arrayDimension;
        const svtTailLabel = td.svt?.tailDimension ?? svtTailDim;
        texMemEl.textContent =
          td.compressionMode === 'svt'
            ? svtAllocSlots === 0
              ? `页池 待机(0槽) + ${svtTailLabel}兜底 · ${vramMb.toFixed(1)} MiB (省 ${svtSavePct}%)`
              : `页池 3×${svtAtlasDim}² ${poolKind} · ${vramMb.toFixed(1)} MiB (省 ${svtSavePct}%)`
            : td.compressionMode === 'ntc-sample'
              ? `Latent ${td.arrayDimension}px × ${td.arrayLayers}层 · ${vramMb.toFixed(1)} MiB`
              : `${td.arrayDimension}px × ${td.arrayLayers}层 · ${vramMb.toFixed(1)} MiB`;
        texMemEl.className = vramMb <= 50 ? 'ok' : vramMb <= 165 ? 'cyan' : 'warn';
        if (td.svt) {
          const svt = td.svt;
          const is8kSvt = (svt.virtualDimension ?? 4096) >= 8192;
          const allocCap = svt.poolSlotsAllocated ?? svt.poolSlotsMax;
          const t256Str = svt.tiles256 !== undefined ? ` · 256:${svt.tiles256}` : '';
          svtPoolStatsEl.textContent = `${svt.poolSlotsUsed}/${allocCap} 槽 (上限 ${svt.poolSlotsMax} · 热锁 ${svt.hotLockedSlots} · Bias +${svt.vtMipBias.toFixed(2)})`;
          svtPoolStatsEl.className = svt.poolSlotsUsed > svt.poolSlotsMax * 0.85 ? 'warn' : 'cyan';
          if (is8kSvt) {
            const total8k = svt.totalVirtualTiles8k ?? 12288;
            const tiles8k = svt.tiles8k ?? 0;
            const pct8k = total8k > 0 ? ((tiles8k / total8k) * 100).toFixed(2) : '0.00';
            svtTilesStatsEl.textContent = `8K:${tiles8k}/${total8k} (${pct8k}%) · 4K:${svt.tiles4k} · 2K:${svt.tiles2k} · 1K:${svt.tiles1k} · 512:${svt.tiles512 ?? 0}${t256Str}`;
            svtTilesStatsEl.className = tiles8k > 0 ? 'purple' : 'ok';
          } else {
            const pct4k =
              svt.totalVirtualTiles4k > 0
                ? ((svt.tiles4k / svt.totalVirtualTiles4k) * 100).toFixed(1)
                : '0.0';
            svtTilesStatsEl.textContent = `4K:${svt.tiles4k}/${svt.totalVirtualTiles4k} (${pct4k}%) · 2K:${svt.tiles2k} · 1K:${svt.tiles1k} · 512:${svt.tiles512 ?? 0}${t256Str}`;
            svtTilesStatsEl.className = 'ok';
          }
          for (const m of svt.materials) {
            paintSvtMinimap(m);
          }
        }
        renderDownloadMonitor(td);
        texPerfEl.textContent = `+${td.promotionCount} 晋升 / -${td.demotionCount} 降级 · ${fpsStr} FPS`;
        const dlMb = (td.downloadedBytes / 1048576).toFixed(2);
        let netCount = td.networkFetches;
        let hitCount = td.cachedHits;
        if (cacheStatsSnap) {
          netCount = Math.max(0, cacheStatsSnap.misses - cacheBaselineMisses);
          hitCount = Math.max(0, cacheStatsSnap.hits - cacheBaselineHits);
        }
        texNetEl.textContent = `${dlMb} MiB (网 ${netCount} / 缓存 ${hitCount})${
          td.activePromotions > 0 ? ' · 流式拉取中 ⟳' : ''
        }`;
        const nextRowsHtml = td.materials
          .map((m) => {
            const reqLabel = !m.visible ? '<span class="dim">视锥外</span>' : `${m.requiredTexels}px`;
            const resClass =
              m.residentDimension >= 8192
                ? 'purple'
                : m.residentDimension >= 4096
                  ? 'ok'
                  : m.residentDimension >= 1024
                    ? 'cyan'
                    : '';
            let stateHtml = '<span class="dim">常驻</span>';
            if (m.loading) {
              stateHtml = '<span class="warn">流式升级 ⟳</span>';
            } else if (m.residentDimension > m.targetDimension) {
              stateHtml =
                m.format === 'svt'
                  ? '<span class="cyan">池中缓存</span>'
                  : '<span class="cyan">待降级回收</span>';
            } else if (m.residentDimension >= 8192) {
              stateHtml = '<span class="purple">8K 就绪</span>';
            } else if (m.residentDimension >= 4096) {
              stateHtml = '<span class="ok">4K 就绪</span>';
            }
            return `<tr><td>${m.name.replace(cfg.stripPrefix, '')}</td><td>${reqLabel}</td><td><span class="${resClass}">${
              m.residentDimension
            }px</span> → ${m.targetDimension}px</td><td>${stateHtml}</td></tr>`;
          })
          .join('');
        if (nextRowsHtml !== lastMatRowsHtml) {
          matRowsEl.innerHTML = nextRowsHtml;
          lastMatRowsHtml = nextRowsHtml;
        }
      }
      const d = snap.gpu?.naniteDraws;
      if (d) {
        drawStatsEl.textContent = `不透明 ${fmt.format(d.opaqueDrawnClusters)}簇/${fmt.format(
          d.opaqueDrawnTriangles
        )}面 · 玻璃 ${fmt.format(d.glassDrawnTriangles)}面`;
      }
    } catch {
      // ignore during unload
    } finally {
      hudInFlight = false;
    }
  }

  const timer = setInterval(refreshHud, 250);
  window.addEventListener('resize', () => {
    void viewer.resize(innerWidth, innerHeight, devicePixelRatio);
  });
  window.addEventListener('beforeunload', () => clearInterval(timer));

  await reloadModel({ clearCache: false });

  window.__nanitePbrDemo = {
    viewer,
    model: currentModel,
    firstPaintMs,
    setPose,
    switchAsset,
    reloadModel,
    configureSvt: (opts) => viewer.configureNaniteSvt(opts),
    inspect: () => viewer.inspect({ naniteDraws: true, naniteTextures: true }),
    inspectCache: () => viewer.scene.resourceCache.getStats(),
  };
}

main().catch((err) => {
  statusEl.textContent = '启动失败: ' + String(err);
  console.error(err);
});
