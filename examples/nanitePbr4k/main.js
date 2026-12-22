import { Cartesian3, Matrix4, Transforms, Viewer } from '/mapzeta.js';

const params = new URLSearchParams(location.search);
const asset = params.get('asset') === 'camera' ? 'camera' : 'building';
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
let svtEnabled = rawSvt !== null ? rawSvt === '1' : rawMode === 'svt';
let autoSwitchedNote = '';
if (svtEnabled && codec === 'ntc-sample') {
  codec = 'ntc-decode';
  autoSwitchedNote = '（NTC 实时神经直采 Latent 网格不展开像素页池，已自动用 NTC 流式解码进 SVT 页池）';
}
const ntcMode = codec === 'ntc-sample' ? 'sample' : codec === 'ntc-decode' ? 'decode' : 'off';
let svtHeatmapOverlay = params.get('heatmap') !== '0';
let svtPaused = false;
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
const clearReplayBtn = document.querySelector('#clearReplayBtn');
const svtPageTableBox = document.querySelector('#svtPageTableBox');
const svtMinimapGrid = document.querySelector('#svtMinimapGrid');
const svtControlsEl = document.querySelector('#svtControls');
const svtHeatmapBtn = document.querySelector('#svtHeatmapBtn');
const svtPauseBtn = document.querySelector('#svtPauseBtn');
const svtClearPoolBtn = document.querySelector('#svtClearPoolBtn');
const svtPoolRow = document.querySelector('#svtPoolRow');
const svtTilesRow = document.querySelector('#svtTilesRow');
const svtPoolStatsEl = document.querySelector('#svtPoolStats');
const svtTilesStatsEl = document.querySelector('#svtTilesStats');
const dlMonitorBox = document.querySelector('#dlMonitorBox');
const dlToggleBtn = document.querySelector('#dlToggleBtn');
const dlLiveDot = document.querySelector('#dlLiveDot');
const dlKpiRamEl = document.querySelector('#dlKpiRam');
const dlKpiVramEl = document.querySelector('#dlKpiVram');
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

if (svtEnabled) {
  svtPageTableBox.style.display = 'block';
  svtControlsEl.style.display = 'flex';
  svtPoolRow.style.display = 'flex';
  svtTilesRow.style.display = 'flex';
  svtHeatmapBtn.classList.toggle('active', svtHeatmapOverlay);
  svtHeatmapBtn.textContent = svtHeatmapOverlay ? '热力框:开' : '热力框:关';
}

for (const btn of document.querySelectorAll('#residencyModes button')) {
  const isSvtBtn = btn.dataset.svt === '1';
  btn.classList.toggle('active', isSvtBtn === svtEnabled);
  btn.addEventListener('click', () => {
    const next = new URL(location.href);
    next.searchParams.delete('mode');
    next.searchParams.set('svt', isSvtBtn ? '1' : '0');
    next.searchParams.set('codec', isSvtBtn && codec === 'ntc-sample' ? 'ntc-decode' : codec);
    location.href = next.href;
  });
}

for (const btn of document.querySelectorAll('#codecModes button')) {
  btn.classList.toggle('active', btn.dataset.codec === codec);
  btn.addEventListener('click', () => {
    const nextCodec = btn.dataset.codec;
    const next = new URL(location.href);
    next.searchParams.delete('mode');
    next.searchParams.set('codec', nextCodec);
    next.searchParams.set('svt', nextCodec === 'ntc-sample' ? '0' : svtEnabled ? '1' : '0');
    location.href = next.href;
  });
}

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

// Fetch initial server throttle state so reloads preserve user-selected WAN profile.
fetch('/__throttle', { cache: 'no-store' })
  .then((r) => r.json())
  .then((d) => {
    currentMbps = d.mbps ?? 0;
    currentRtt = d.rttMs ?? 0;
    syncThrottleButtons();
  })
  .catch(() => syncThrottleButtons());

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
  const direction = Cartesian3.normalize(Cartesian3.subtract(target, destination, new Cartesian3()), new Cartesian3());
  return { destination, orientation: { direction, up } };
}

const ASSET_CONFIGS = {
  building: {
    title: 'MapZeta Nanite PBR 4K 建筑 · 真实纹素流式',
    gltfUrl: '/assets/factory/FactoryBuilding_4k.gltf',
    manifestUrl: '/assets/factory/pbr_manifest.json',
    scale: 1,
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

const cfg = ASSET_CONFIGS[asset];
titleEl.textContent = cfg.title;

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

for (const p of cfg.poses) {
  const b = document.createElement('button');
  b.dataset.pose = p.id;
  b.textContent = p.label;
  if (p.id === initialActivePoseId) b.classList.add('active');
  posesEl.append(b);
}

const poseMap = new Map(cfg.poses.map((p) => [p.id, p.view]));

async function main() {
  const viewer = await Viewer.create('stage', {
    width: innerWidth,
    height: innerHeight,
    pixelRatio: devicePixelRatio,
    clearColor: [0.16, 0.24, 0.34, 1],
    globe: showGlobe ? { show: true, baseColor: [0.14, 0.16, 0.19, 1] } : false,
    camera: { view: initialCameraView },
    rendering: { targetFrameRate: 240, naniteIndicesPerVertex: 2 },
    hdrConfiguration: {
      enabled: true,
      pipeline: 'unreal',
      unreal: { exposure: { physicalCamera: false, compensation: 0 } },
    },
    antiAliasingConfiguration: { mode: 'taa' },
    ...(enableCache
      ? {
          resourceCache: {
            applicationId: 'mapzeta-nanite-pbr-4k-demo-v2',
            partitionId: 'default',
            enabled: true,
            ttlMs: 86400000,
            maxBytes: 1 << 30,
            maxEntries: 65536,
            maxEntryBytes: 64 << 20,
          },
        }
      : {}),
  });

  const cachePolicy = enableCache
    ? await viewer.scene.resourceCache.createCachePolicy({
        id: cfg.policyId,
        category: 'model',
        authPartition: 'public',
        contentRevision: 'v6',
      })
    : undefined;

  clearReplayBtn.addEventListener('click', async () => {
    statusEl.textContent = '正在清空本地缓存并重播冷启动...';
    try {
      const snap = await viewer.inspect();
      const cam = snap?.camera ?? viewer.camera.getSnapshot();
      if (cam && Array.isArray(cam.position) && Array.isArray(cam.direction) && Array.isArray(cam.up)) {
        const activePoseBtn = document.querySelector('#poses button.active');
        let matchedPoseId = activePoseBtn?.dataset.pose ?? null;
        if (matchedPoseId) {
          const presetView = poseMap.get(matchedPoseId);
          const d = presetView?.destination;
          if (d) {
            const distSq =
              (cam.position[0] - d.x) ** 2 + (cam.position[1] - d.y) ** 2 + (cam.position[2] - d.z) ** 2;
            if (distSq > 1e-2) {
              matchedPoseId = null;
            }
          }
        }
        sessionStorage.setItem(
          PRESERVED_CAMERA_KEY,
          JSON.stringify({
            asset,
            poseId: matchedPoseId,
            position: cam.position,
            direction: cam.direction,
            up: cam.up,
          })
        );
      }
      if (enableCache) {
        await viewer.scene.resourceCache.clear();
      }
      await fetch('/__reset_stats', { cache: 'no-store' }).then((r) => r.text());
    } catch {
      // ignore
    }
    location.reload();
  });

  statusEl.textContent = `加载尾链 (${svtEnabled ? 'SVT' : '整层Mip'} × ${codec.toUpperCase()} / 流式=${streaming ? '开' : '关'})...`;
  const t0 = performance.now();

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

  // Start lightweight 250ms monitor polling immediately so cold-start & Clear+Replay downloads are visible live!
  const earlyMonitorTimer = setInterval(() => {
    if (hudInFlight) return;
    hudInFlight = true;
    viewer
      .inspect({ naniteDraws: true, naniteTextures: true })
      .then((snap) => {
        if (snap.gpu?.naniteTextures) {
          renderDownloadMonitor(snap.gpu.naniteTextures);
        }
      })
      .catch(() => {})
      .finally(() => {
        hudInFlight = false;
      });
  }, 250);

  const model = await viewer.scene.models.add({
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
      streaming,
      initialMaxDimension: 256,
      targetMaxDimension: 4096,
      lodBias: 0,
    },
  });

  await model.readyPromise;
  clearInterval(earlyMonitorTimer);
  const firstPaintMs = Math.round(performance.now() - t0);
  const codecNameCn =
    codec === 'bc7'
      ? 'BC7+BC5 硬压缩'
      : codec === 'rgba8'
        ? 'JPG/WebP RGBA8'
        : codec === 'ntc-decode'
          ? 'NV NTC 流式解码'
          : 'NV NTC 实时神经';
  statusEl.textContent = svtEnabled
    ? `SVT 虚拟纹理 × ${codecNameCn} 就绪 (${firstPaintMs} ms) · VisBuffer GPU 反馈按需更新 136px 物理页池${autoSwitchedNote}`
    : codec === 'ntc-sample'
      ? `整层 Latent × NV NTC 实时神经就绪 (${firstPaintMs} ms) · HTTP Range 仅下 ~2.6 MiB 尾链，直采 Latent 网格`
      : codec === 'ntc-decode'
        ? `整层 Mip × NV NTC 流式解码就绪 (${firstPaintMs} ms) · HTTP Range 仅下 ~2.6 MiB 尾链，拉近按需解码 4K`
        : `整层 Mip × ${codecNameCn} 就绪 (${firstPaintMs} ms) · 按真实 TexelFactor 渐进升降 256↔4K`;

  if (svtEnabled) {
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
  }

  async function setPose(name) {
    const view = poseMap.get(name);
    if (!view) return;
    for (const btn of document.querySelectorAll('#poses button')) {
      btn.classList.toggle('active', btn.dataset.pose === name);
    }
    await viewer.camera.setView(view);
  }

  for (const btn of document.querySelectorAll('#poses button')) {
    btn.addEventListener('click', () => {
      void setPose(btn.dataset.pose);
    });
  }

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

    // Combine Scene Worker JS heap + Main thread JS heap (where Chromium exposes performance.memory).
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
    const full4kBudgetBytes = Math.max(td.full4kDownloadBytes ?? 0, liveTransferredBytes);
    dlKpiDownEl.textContent = `${formatBytesCompact(liveTransferredBytes)} / ${formatBytesCompact(full4kBudgetBytes)}`;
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
      dlSpeedMainEl.textContent =
        dl.activeCount > 0 ? '连接响应中...' : '0.00 MB/s (空闲)';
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

    // Draw 6-second live speed sparkline (24 x 250ms buckets).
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
    let entry = svtCanvases.get(mat.name);
    if (!entry) {
      const card = document.createElement('div');
      card.className = 'svt-mm-card';
      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 64;
      const lbl = document.createElement('div');
      lbl.className = 'svt-mm-lbl';
      const shortName = mat.name.replace(cfg.stripPrefix, '');
      lbl.textContent = SVT_LABEL_CN[shortName] ?? shortName;
      card.append(canvas, lbl);
      svtMinimapGrid.append(card);
      const ctx = canvas.getContext('2d');
      const img = ctx.createImageData(64, 64);
      entry = { ctx, img };
      svtCanvases.set(mat.name, entry);
    }
    const { ctx, img } = entry;
    const d = img.data;
    const grid = mat.grid32;
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 32; x++) {
        const code = grid.charCodeAt(y * 32 + x) - 48;
        const tier = code & 3;
        const vis = (code & 4) !== 0;
        // Exact Camera SVT palette: 512=#222938, 1K=#3b82f6, 2K=#f59e0b, 4K=#22c55e
        let r = 34;
        let g = 41;
        let b = 56;
        if (tier === 1) {
          r = 59;
          g = 130;
          b = 246;
        } else if (tier === 2) {
          r = 245;
          g = 158;
          b = 11;
        } else if (tier === 3) {
          r = 34;
          g = 197;
          b = 94;
        }
        if (vis) {
          const boost = tier === 0 ? 48 : 65;
          r = Math.min(255, r + boost);
          g = Math.min(255, g + boost);
          b = Math.min(255, b + boost);
        }
        // Render 2x2 pixels per virtual tile; crisp white dot marks active >=1K visible tiles
        // and soft highlight marks visible 512px tail regions (matching Camera SVT minimap clarity).
        for (let py = 0; py < 2; py++) {
          for (let px = 0; px < 2; px++) {
            const idx = ((y * 2 + py) * 64 + (x * 2 + px)) * 4;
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
        const refWholeMb = td.svt?.poolFormat === 'bc7-bc5' ? 320 : 1280;
        const svtSavePct = Math.max(0, Math.round((1 - vramMb / refWholeMb) * 100));
        const svtAllocSlots = td.svt?.poolSlotsAllocated ?? td.arrayLayers;
        const svtAtlasDim = td.svt?.poolAtlasDim ?? td.arrayDimension;
        texMemEl.textContent =
          td.compressionMode === 'svt'
            ? svtAllocSlots === 0
              ? `页池 待机(0槽) + 512兜底 · ${vramMb.toFixed(1)} MiB (省 ${svtSavePct}%)`
              : `页池 3×${svtAtlasDim}² ${poolKind} · ${vramMb.toFixed(1)} MiB (省 ${svtSavePct}%)`
            : td.compressionMode === 'ntc-sample'
              ? `Latent ${td.arrayDimension}px × ${td.arrayLayers}层 · ${vramMb.toFixed(1)} MiB`
              : `${td.arrayDimension}px × ${td.arrayLayers}层 · ${vramMb.toFixed(1)} MiB`;
        texMemEl.className = vramMb <= 50 ? 'ok' : vramMb <= 165 ? 'cyan' : 'warn';
        if (td.svt) {
          const svt = td.svt;
          const pct4k =
            svt.totalVirtualTiles4k > 0
              ? ((svt.tiles4k / svt.totalVirtualTiles4k) * 100).toFixed(1)
              : '0.0';
          const allocCap = svt.poolSlotsAllocated ?? svt.poolSlotsMax;
          svtPoolStatsEl.textContent = `${svt.poolSlotsUsed}/${allocCap} 槽 (上限 ${svt.poolSlotsMax} · 热锁 ${svt.hotLockedSlots} · Bias +${svt.vtMipBias.toFixed(2)})`;
          svtPoolStatsEl.className = svt.poolSlotsUsed > svt.poolSlotsMax * 0.85 ? 'warn' : 'cyan';
          svtTilesStatsEl.textContent = `4K:${svt.tiles4k}/${svt.totalVirtualTiles4k} (${pct4k}%) · 2K:${svt.tiles2k} · 1K:${svt.tiles1k}`;
          svtTilesStatsEl.className = 'ok';
          for (const m of svt.materials) {
            paintSvtMinimap(m);
          }
        }
        renderDownloadMonitor(td);
        texPerfEl.textContent = `+${td.promotionCount} 晋升 / -${td.demotionCount} 降级 · ${fpsStr} FPS`;
        const dlMb = (td.downloadedBytes / 1048576).toFixed(2);
        let netCount = td.networkFetches;
        let hitCount = td.cachedHits;
        if (enableCache) {
          try {
            const cStats = await viewer.scene.resourceCache.getStats();
            netCount = cStats.misses;
            hitCount = cStats.hits;
          } catch {
            // ignore
          }
        }
        texNetEl.textContent = `${dlMb} MiB (网 ${netCount} / 缓存 ${hitCount})${
          td.activePromotions > 0 ? ' · 流式拉取中 ⟳' : ''
        }`;
        const nextRowsHtml = td.materials
          .map((m) => {
            const reqLabel = !m.visible ? '<span class="dim">视锥外</span>' : `${m.requiredTexels}px`;
            const resClass =
              m.residentDimension >= 4096 ? 'ok' : m.residentDimension >= 1024 ? 'cyan' : '';
            let stateHtml = '<span class="dim">常驻</span>';
            if (m.loading) {
              stateHtml = '<span class="warn">流式升级 ⟳</span>';
            } else if (m.residentDimension > m.targetDimension) {
              stateHtml =
                m.format === 'svt'
                  ? '<span class="cyan">池中缓存</span>'
                  : '<span class="cyan">待降级回收</span>';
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
  await refreshHud();

  window.addEventListener('resize', () => {
    void viewer.resize(innerWidth, innerHeight, devicePixelRatio);
  });
  window.addEventListener('beforeunload', () => clearInterval(timer));

  window.__nanitePbrDemo = {
    viewer,
    model,
    firstPaintMs,
    setPose,
    configureSvt: (opts) => viewer.configureNaniteSvt(opts),
    inspect: () => viewer.inspect({ naniteDraws: true, naniteTextures: true }),
    inspectCache: () => viewer.scene.resourceCache.getStats(),
  };
}

main().catch((err) => {
  statusEl.textContent = '启动失败: ' + String(err);
  console.error(err);
});
