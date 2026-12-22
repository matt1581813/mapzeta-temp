import { Cartesian3, Matrix4, Transforms, Viewer } from '/mapzeta.js';

const params = new URLSearchParams(location.search);
let activeMode = params.get('mode') ?? 'dds-zstd';
let svtEnabled = params.get('svt') === '1';
let svtHeatmapOverlay = params.get('heatmap') !== '0';
let svtPaused = false;

const MODE_LABELS = {
  image: 'WebP RGBA8',
  dds: 'DDS 原生硬压 (BC7+BC5)',
  'dds-zstd': 'DDS + Zstd 超级压缩',
  'ktx2-raw': 'KTX2 Raw + Zstd 超压',
  'ktx2-basisu': 'KTX2 BasisU (UASTC→BC7/BC5)',
  'ktx2-basisu-bc1': 'KTX2 BasisU (UASTC→BC1)',
  'ntc-sample': 'NV NTC 实时神经 (INT8 MLP)',
  'jpeg-block': 'jpeg_textures (GPU 16×16 块缓存)',
};

const MATERIALS = [
  { key: 'brick', match: 'modular_factory_facade_brick', label: '砖墙 brick' },
  { key: 'doors', match: 'modular_factory_facade_brick_doors', label: '门厅 doors' },
  { key: 'garage', match: 'modular_factory_facade_garage', label: '车库 garage' },
  { key: 'trim_01', match: 'modular_factory_facade_trim_01', label: '檐口 trim_01' },
  { key: 'windows', match: 'modular_factory_facade_windows', label: '钢窗 windows' },
];

const modeLabelEl = document.querySelector('#modeLabel');
const geomStatsEl = document.querySelector('#geomStats');
const memStatsEl = document.querySelector('#memStats');
const fpsStatsEl = document.querySelector('#fpsStats');
const matRowsEl = document.querySelector('#matRows');
const statusEl = document.querySelector('#status');
const poseButtonsEl = document.querySelector('#poseButtons');
const svtPoolRow = document.querySelector('#svtPoolRow');
const svtTilesRow = document.querySelector('#svtTilesRow');
const svtPoolStatsEl = document.querySelector('#svtPoolStats');
const svtTilesStatsEl = document.querySelector('#svtTilesStats');
const svtCtrlSec = document.querySelector('#svtCtrlSec');
const svtControlsEl = document.querySelector('#svtControls');
const svtHeatmapBtn = document.querySelector('#svtHeatmapBtn');
const svtPauseBtn = document.querySelector('#svtPauseBtn');
const svtClearBtn = document.querySelector('#svtClearBtn');
const svtPageTableBox = document.querySelector('#svtPageTableBox');
const svtMinimapGrid = document.querySelector('#svtMinimapGrid');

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

const POSES = [
  { id: 'hero', label: '建筑全景', view: enuPose([23.5, 18.0, 12.2], [0.0, 0.0, 6.2]) },
  { id: 'mid', label: '立面中景', view: enuPose([15.5, 1.5, 5.8], [6.0, 1.5, 5.5]) },
  { id: 'close', label: '砖墙与钢窗 4K 特写', view: enuPose([8.4, 0.2, 7.4], [6.0, 0.2, 7.4]) },
];

function buildDescriptor(mode, useSvt) {
  const effectiveSvt = useSvt && mode !== 'ntc-sample';

  const overrides = MATERIALS.map(({ key, match }) => {
    if (effectiveSvt && mode === 'jpeg-block') {
      // Plan A: Progressive JPEG Mip Streaming into 16x16 MCU block-cache atlas!
      return {
        materialName: match,
        codec: 'jpeg-block',
        jpegMipUrls: [
          `/assets/gltf_codecs/jpeg_mips/${key}_m0.jpg`,
          `/assets/gltf_codecs/jpeg_mips/${key}_m1.jpg`,
          `/assets/gltf_codecs/jpeg_mips/${key}_m2.jpg`,
          `/assets/gltf_codecs/jpeg_mips/${key}_m3.jpg`,
          `/assets/gltf_codecs/jpeg_mips/${key}_m4.jpg`,
        ],
      };
    }

    if (effectiveSvt) {
      if (mode === 'image') {
        return {
          materialName: match,
          codec: 'svt',
          svtTileCodec: 'image',
          albedoUrl: `/assets/factory/mips/${key}_diff/mip3.webp`,
          armUrl: `/assets/factory/mips/${key}_arm/mip3.webp`,
          normalUrl: `/assets/factory/mips/${key}_nor/mip3.webp`,
          svtTileUrlTemplate: `/svt/webp/${key}_m{mip}_{x}_{y}.wbin`,
        };
      }
      if (mode === 'ktx2-raw') {
        return {
          materialName: match,
          codec: 'svt',
          svtTileCodec: 'ktx2-raw',
          albedoUrl: `/assets/gltf_codecs/ktx2_raw_512/${key}_diff.ktx2`,
          armUrl: `/assets/gltf_codecs/ktx2_raw_512/${key}_arm.ktx2`,
          normalUrl: `/assets/gltf_codecs/ktx2_raw_512/${key}_nor.ktx2`,
          svtTileUrlTemplate: `/svt/ktx2_raw/${key}_{role}_m{mip}_{x}_{y}.ktx2`,
        };
      }
      if (mode === 'ktx2-basisu' || mode === 'ktx2-basisu-bc1') {
        return {
          materialName: match,
          codec: 'svt',
          svtTileCodec: 'ktx2-basisu',
          albedoUrl: `/assets/gltf_codecs/ktx2_basisu/${key}_diff.ktx2`,
          armUrl: `/assets/gltf_codecs/ktx2_basisu/${key}_arm.ktx2`,
          normalUrl: `/assets/gltf_codecs/ktx2_basisu/${key}_nor.ktx2`,
          svtTileUrlTemplate: `/svt/ktx2_basisu/${key}_{role}_m{mip}_{x}_{y}.ktx2`,
        };
      }
      // dds or dds-zstd -> 4K BC7+BC5 136px tiles via Resource Worker Zstd!
      const isZst = mode === 'dds-zstd';
      return {
        materialName: match,
        codec: 'svt',
        svtTileCodec: isZst ? 'dds-zstd' : 'dds',
        albedoUrl: `/assets/gltf_codecs/dds_zstd_512/${key}_diff.dds.zst`,
        armUrl: `/assets/gltf_codecs/dds_zstd_512/${key}_arm.dds.zst`,
        normalUrl: `/assets/gltf_codecs/dds_zstd_512/${key}_nor.dds.zst`,
        svtTileUrlTemplate: isZst
          ? `/svt/dds_zstd/${key}_{role}_m{mip}_{x}_{y}.dds.zst`
          : `/svt/dds/${key}_{role}_m{mip}_{x}_{y}.dds`,
      };
    }

    // Whole-Mip modes (non-SVT)
    if (mode === 'image') {
      return {
        materialName: match,
        codec: 'image',
        albedoUrl: `/assets/factory/mips/${key}_diff/mip2.webp`,
        armUrl: `/assets/factory/mips/${key}_arm/mip2.webp`,
        normalUrl: `/assets/factory/mips/${key}_nor/mip2.webp`,
      };
    }
    if (mode === 'dds') {
      return {
        materialName: match,
        codec: 'dds',
        albedoUrl: `/assets/gltf_codecs/dds/${key}_diff.dds`,
        armUrl: `/assets/gltf_codecs/dds/${key}_arm.dds`,
        normalUrl: `/assets/gltf_codecs/dds/${key}_nor.dds`,
      };
    }
    if (mode === 'dds-zstd') {
      return {
        materialName: match,
        codec: 'dds',
        albedoUrl: `/assets/gltf_codecs/dds_zstd/${key}_diff.dds.zst`,
        armUrl: `/assets/gltf_codecs/dds_zstd/${key}_arm.dds.zst`,
        normalUrl: `/assets/gltf_codecs/dds_zstd/${key}_nor.dds.zst`,
      };
    }
    if (mode === 'ktx2-raw') {
      return {
        materialName: match,
        codec: 'ktx2',
        albedoUrl: `/assets/gltf_codecs/ktx2_raw/${key}_diff.ktx2`,
        armUrl: `/assets/gltf_codecs/ktx2_raw/${key}_arm.ktx2`,
        normalUrl: `/assets/gltf_codecs/ktx2_raw/${key}_nor.ktx2`,
      };
    }
    if (mode === 'ktx2-basisu' || mode === 'ktx2-basisu-bc1') {
      return {
        materialName: match,
        codec: 'ktx2',
        preferCompactBc1: mode === 'ktx2-basisu-bc1',
        albedoUrl: `/assets/gltf_codecs/ktx2_basisu/${key}_diff.ktx2`,
        armUrl: `/assets/gltf_codecs/ktx2_basisu/${key}_arm.ktx2`,
        normalUrl: `/assets/gltf_codecs/ktx2_basisu/${key}_nor.ktx2`,
      };
    }
    if (mode === 'ntc-sample') {
      return {
        materialName: match,
        codec: 'ntc-sample',
        ntcUrl: `/assets/factory/ntc/${key}.ntc`,
      };
    }
    if (mode === 'jpeg-block') {
      return {
        materialName: match,
        codec: 'jpeg-block',
        jpegMipUrls: [
          `/assets/gltf_codecs/jpeg_mips/${key}_m0.jpg`,
          `/assets/gltf_codecs/jpeg_mips/${key}_m1.jpg`,
          `/assets/gltf_codecs/jpeg_mips/${key}_m2.jpg`,
          `/assets/gltf_codecs/jpeg_mips/${key}_m3.jpg`,
          `/assets/gltf_codecs/jpeg_mips/${key}_m4.jpg`,
        ],
      };
    }
    return { materialName: match, codec: 'auto' };
  });

  // Reuse active windows override on windows_glass so it never pulls 256 MiB raw 4K JPGs.
  const winOverride = overrides.find((o) => o.materialName === 'modular_factory_facade_windows');
  if (winOverride) {
    overrides.push({
      ...winOverride,
      materialName: 'modular_factory_facade_windows_glass',
    });
  }

  const svtTileCodec =
    mode === 'image'
      ? 'image'
      : mode === 'ktx2-raw'
        ? 'ktx2-raw'
        : mode.startsWith('ktx2-basisu')
          ? 'ktx2-basisu'
          : mode === 'dds'
            ? 'dds'
            : 'dds-zstd';

  return {
    textureMode: effectiveSvt && mode !== 'jpeg-block'
      ? 'svt'
      : mode === 'dds-zstd'
        ? 'dds'
        : mode.startsWith('ktx2')
          ? 'ktx2'
          : mode,
    preferCompactBc1: mode === 'ktx2-basisu-bc1',
    ...(effectiveSvt
      ? {
          svt: {
            enabled: true,
            tileCodec: svtTileCodec,
            heatmapOverlay: svtHeatmapOverlay,
            paused: svtPaused,
          },
        }
      : {}),
    materialOverrides: overrides,
  };
}

function fmtBytes(b) {
  if (!Number.isFinite(b) || b <= 0) return '0 B';
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(b / 1024).toFixed(1)} KiB`;
}

function syncUiButtons() {
  const showSvtPanel = svtEnabled && activeMode !== 'ntc-sample' && activeMode !== 'jpeg-block';
  for (const btn of document.querySelectorAll('#residencyButtons button')) {
    btn.classList.toggle('active', (btn.dataset.svt === '1') === svtEnabled);
  }
  for (const btn of document.querySelectorAll('#modeButtons button')) {
    btn.classList.toggle('active', btn.dataset.mode === activeMode);
  }
  const prefix =
    svtEnabled && activeMode === 'jpeg-block'
      ? 'SVT 渐进流式 × '
      : showSvtPanel
        ? 'SVT 4K 局部块 × '
        : '整层 Mip × ';
  modeLabelEl.textContent = `${prefix}${MODE_LABELS[activeMode] ?? activeMode}`;

  svtPoolRow.style.display = showSvtPanel ? 'flex' : 'none';
  svtTilesRow.style.display = showSvtPanel ? 'flex' : 'none';
  svtCtrlSec.style.display = showSvtPanel ? 'block' : 'none';
  svtControlsEl.style.display = showSvtPanel ? 'flex' : 'none';
  svtPageTableBox.style.display = showSvtPanel ? 'block' : 'none';
  svtHeatmapBtn.classList.toggle('active', svtHeatmapOverlay);
  svtHeatmapBtn.textContent = svtHeatmapOverlay ? '热力框:开' : '热力框:关';
  svtPauseBtn.classList.toggle('active', svtPaused);
  svtPauseBtn.textContent = svtPaused ? '暂停下载:开' : '暂停下载:关';
}

const svtCanvases = new Map();
function ensureSvtMinimapCanvas(matName) {
  let ctx = svtCanvases.get(matName);
  if (ctx) return ctx;
  const info = MATERIALS.find((m) => m.match === matName);
  const cell = document.createElement('div');
  cell.className = 'pt-cell';
  const canvas = document.createElement('canvas');
  canvas.width = 32;
  canvas.height = 32;
  const lbl = document.createElement('div');
  lbl.className = 'lbl';
  lbl.textContent = info?.label ?? matName.replace(/^modular_factory_facade_/, '');
  cell.append(canvas, lbl);
  svtMinimapGrid.append(cell);
  ctx = canvas.getContext('2d');
  svtCanvases.set(matName, ctx);
  return ctx;
}

const TIER_COLORS = [
  [30, 41, 59], // 0: 512 fallback
  [59, 130, 246], // 1: 1K tile (blue)
  [245, 158, 11], // 2: 2K tile (amber)
  [34, 197, 94], // 3: 4K tile (green)
];

function renderSvtMinimaps(svt) {
  if (!svt || !Array.isArray(svt.materials)) return;
  for (const m of svt.materials) {
    const ctx = ensureSvtMinimapCanvas(m.name);
    const img = ctx.createImageData(32, 32);
    const px = img.data;
    const grid = m.grid32 ?? '';
    for (let i = 0; i < 1024; i++) {
      const code = Number(grid.charCodeAt(i) - 48) || 0;
      const tier = code & 3;
      const vis = (code & 4) !== 0;
      const col = TIER_COLORS[tier] ?? TIER_COLORS[0];
      const o = i * 4;
      if (vis) {
        px[o] = Math.min(255, col[0] + 75);
        px[o + 1] = Math.min(255, col[1] + 75);
        px[o + 2] = Math.min(255, col[2] + 75);
      } else {
        px[o] = col[0];
        px[o + 1] = col[1];
        px[o + 2] = col[2];
      }
      px[o + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
  }
}

const viewer = await Viewer.create(document.querySelector('#viewport'), {
  width: innerWidth,
  height: innerHeight,
  pixelRatio: devicePixelRatio,
  clearColor: [0.16, 0.24, 0.34, 1],
  globe: false,
  camera: { view: POSES[0].view },
  rendering: { targetFrameRate: 240 },
  hdrConfiguration: {
    enabled: true,
    pipeline: 'unreal',
    unreal: { exposure: { physicalCamera: false, compensation: 0 } },
  },
  antiAliasingConfiguration: { mode: 'taa' },
});

window.addEventListener('resize', () => {
  void viewer.resize(innerWidth, innerHeight, devicePixelRatio);
});

for (const p of POSES) {
  const b = document.createElement('button');
  b.textContent = p.label;
  b.dataset.pose = p.id;
  if (p.id === 'hero') b.classList.add('active');
  b.addEventListener('click', async () => {
    for (const other of poseButtonsEl.querySelectorAll('button')) {
      other.classList.toggle('active', other === b);
    }
    await viewer.camera.setView(p.view);
  });
  poseButtonsEl.appendChild(b);
}

let currentModel = null;
let loadSeq = 0;
let lastLoadMs;

async function loadMode(mode, useSvt = svtEnabled) {
  const seq = ++loadSeq;
  activeMode = mode;
  svtEnabled = useSvt && mode !== 'ntc-sample';
  svtCanvases.clear();
  svtMinimapGrid.innerHTML = '';
  syncUiButtons();
  statusEl.textContent = `正在加载普通 glTF (${modeLabelEl.textContent})…`;
  const t0 = performance.now();

  if (currentModel) {
    const old = currentModel;
    currentModel = null;
    await old.destroy();
  }
  if (seq !== loadSeq) return;

  const model = await viewer.scene.models.add({
    url: '/assets/factory/FactoryBuilding_4k.gltf',
    type: 'gltfPbr',
    gltfPbr: buildDescriptor(activeMode, svtEnabled),
    modelMatrix: enu,
    scale: 1,
    show: true,
  });
  await model.readyPromise;
  if (seq !== loadSeq) {
    await model.destroy();
    return;
  }
  currentModel = model;
  lastLoadMs = Math.round(performance.now() - t0);
  const diag = await refreshDiagnostics(lastLoadMs);
  statusEl.textContent = `已就绪 (${lastLoadMs} ms) · ${modeLabelEl.textContent}`;
  return { elapsedMs: lastLoadMs, diag };
}

async function refreshDiagnostics(loadMs = lastLoadMs) {
  const snap = await viewer.inspect();
  const g = snap?.gpu?.gltfPbr;
  if (!g) return null;
  geomStatsEl.textContent = `${g.drawCount} Draws · ${g.triangleCount.toLocaleString()} 三角`;
  memStatsEl.textContent = `${fmtBytes(g.totalGpuBytes)}${loadMs !== undefined ? ` · 首屏 ${loadMs} ms` : ''}`;

  if (g.svt) {
    const s = g.svt;
    svtPoolStatsEl.textContent = `${s.poolSlotsUsed}/${s.poolSlotsAllocated} 槽 (上限 ${s.poolSlotsMax} · ${s.poolAtlasDim}px · Bias +${s.vtMipBias.toFixed(2)})`;
    svtTilesStatsEl.textContent = `4K:${s.tiles4k} · 2K:${s.tiles2k} · 1K:${s.tiles1k} (上传 ${s.tileUploads})`;
    renderSvtMinimaps(s);
  }

  matRowsEl.innerHTML = '';
  for (const m of g.materials) {
    if (m.name.includes('glass')) continue;
    const shortName = m.name.replace(/^modular_factory_facade_/, '');
    const fmtStr = [m.albedoFormat ?? '—', m.armFormat ?? '—', m.normalFormat ?? '—']
      .map((s) =>
        s
          .replace('-rgba-unorm-srgb', ' sRGB')
          .replace('-rgba-unorm', '')
          .replace('-rg-unorm', '')
          .replace('rgba8unorm-srgb', 'rgba8 sRGB')
          .replace('rgba8unorm', 'rgba8')
          .replace('svt-', '')
      )
      .join(' / ');
    const svtMat = g.svt?.materials?.find((x) => x.name === m.name);
    const dimText = svtMat ? `${svtMat.gpuDemandedDimension}px 需` : `${m.width}px (${m.mipCount}m)`;
    const memText = svtMat
      ? `4K:${svtMat.tiles4k} 2K:${svtMat.tiles2k} 1K:${svtMat.tiles1k}`
      : fmtBytes(m.gpuBytes);
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${shortName}</td><td>${fmtStr}</td><td class="num">${dimText}</td><td class="num">${memText}</td>`;
    matRowsEl.appendChild(tr);
  }
  return g;
}

for (const btn of document.querySelectorAll('#residencyButtons button')) {
  btn.addEventListener('click', () => {
    const nextSvt = btn.dataset.svt === '1';
    if (nextSvt && activeMode === 'ntc-sample') {
      activeMode = 'dds-zstd';
    }
    void loadMode(activeMode, nextSvt);
  });
}

for (const btn of document.querySelectorAll('#modeButtons button')) {
  btn.addEventListener('click', () => {
    const nextMode = btn.dataset.mode;
    const nextSvt = nextMode === 'ntc-sample' ? false : svtEnabled;
    void loadMode(nextMode, nextSvt);
  });
}

svtHeatmapBtn.addEventListener('click', () => {
  svtHeatmapOverlay = !svtHeatmapOverlay;
  syncUiButtons();
  void viewer.configureGltfSvt({ heatmapOverlay: svtHeatmapOverlay });
});

svtPauseBtn.addEventListener('click', () => {
  svtPaused = !svtPaused;
  syncUiButtons();
  void viewer.configureGltfSvt({ paused: svtPaused });
});

svtClearBtn.addEventListener('click', () => {
  void viewer.configureGltfSvt({ clearPool: true });
});

// Live 350ms HUD & UV Page Table refresh while SVT or progressive JPEG is streaming!
let hudBusy = false;
setInterval(() => {
  if (hudBusy || !currentModel) return;
  if (!svtEnabled) return;
  hudBusy = true;
  refreshDiagnostics()
    .catch(() => {})
    .finally(() => {
      hudBusy = false;
    });
}, 350);

let frameCount = 0;
let lastFpsTime = performance.now();
function tickFps() {
  frameCount++;
  const now = performance.now();
  if (now - lastFpsTime >= 600) {
    const fps = (frameCount * 1000) / (now - lastFpsTime);
    fpsStatsEl.textContent = `${fps.toFixed(1)} FPS`;
    frameCount = 0;
    lastFpsTime = now;
  }
  requestAnimationFrame(tickFps);
}
requestAnimationFrame(tickFps);

window.__gltfCodecHarness = {
  viewer,
  loadMode,
  refreshDiagnostics,
  configureSvt: (opts) => viewer.configureGltfSvt(opts),
  setPose: async (id) => {
    const p = POSES.find((x) => x.id === id) ?? POSES[0];
    for (const btn of poseButtonsEl.querySelectorAll('button')) {
      btn.classList.toggle('active', btn.dataset.pose === p.id);
    }
    await viewer.camera.setView(p.view);
  },
};

syncUiButtons();
if (params.get('noAutoLoad') !== '1') {
  await loadMode(activeMode, svtEnabled);
}
