import { Cartesian3, Matrix4, Transforms, Viewer } from '/mapzeta.js';

const params = new URLSearchParams(location.search);
let activeAsset = params.get('asset') === 'factory' ? 'factory' : 'fort8k';
let activeMode = params.get('mode') ?? 'dds-zstd';
let svtEnabled = params.has('svt') ? params.get('svt') === '1' : activeAsset === 'fort8k';
let svtHeatmapOverlay = params.get('heatmap') !== '0';
let svtPaused = false;
const svtTailDim = params.get('tail') === '128' ? 128 : 256;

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

const ASSETS = {
  fort8k: {
    id: 'fort8k',
    title: 'MapZeta 普通 glTF PBR · 原生 8K 殖民石砌古堡 × SVT',
    gltfUrl: '/assets/fort8k/FortCastle_8k.gltf',
    virtualDimension: 8192,
    wholeBc7MiB: 768,
    wholeRgba8MiB: 3072,
    stripRegex: /^modular_fort_01_/,
    materials: [
      { key: 'wall', match: 'modular_fort_01_wall_1', label: '古堡石墙 wall' },
      { key: 'trim', match: 'modular_fort_01_trim_1', label: '雕刻石檐 trim' },
      { key: 'plaster', match: 'modular_fort_01_plaster_1', label: '剥落石膏 plaster' },
    ],
    poses: [
      { id: 'hero', label: '古堡全景', view: enuPose([48.0, 52.0, 26.0], [-4.0, -2.0, 5.2]) },
      { id: 'gate', label: '拱门城楼中景', view: enuPose([3.5, 29.0, 6.2], [0.0, 16.5, 4.4]) },
      { id: 'stone8k', label: '拱门石砌 8K 特写', view: enuPose([1.45, 19.35, 3.8], [0.85, 18.0, 3.8]) },
      { id: 'plaster8k', label: '石膏拱廊 8K 特写', view: enuPose([1.0, 7.15, 3.0], [0.3, 5.5, 2.95]) },
      { id: 'tower8k', label: '角楼望塔 8K 特写', view: enuPose([24.4, 24.4, 12.0], [22.1, 22.1, 11.7]) },
    ],
  },
  factory: {
    id: 'factory',
    title: 'MapZeta 普通 glTF PBR · 4K 砖石厂房 × SVT',
    gltfUrl: '/assets/factory/FactoryBuilding_4k.gltf',
    virtualDimension: 4096,
    wholeBc7MiB: 320,
    wholeRgba8MiB: 1280,
    stripRegex: /^modular_factory_facade_/,
    materials: [
      { key: 'brick', match: 'modular_factory_facade_brick', label: '砖墙 brick' },
      { key: 'doors', match: 'modular_factory_facade_brick_doors', label: '门厅 doors' },
      { key: 'garage', match: 'modular_factory_facade_garage', label: '车库 garage' },
      { key: 'trim_01', match: 'modular_factory_facade_trim_01', label: '檐口 trim_01' },
      { key: 'windows', match: 'modular_factory_facade_windows', label: '钢窗 windows' },
    ],
    poses: [
      { id: 'hero', label: '建筑全景', view: enuPose([23.5, 18.0, 12.2], [0.0, 0.0, 6.2]) },
      { id: 'mid', label: '立面中景', view: enuPose([15.5, 1.5, 5.8], [6.0, 1.5, 5.5]) },
      { id: 'close', label: '砖墙与钢窗 4K 特写', view: enuPose([8.4, 0.2, 7.4], [6.0, 0.2, 7.4]) },
    ],
  },
};

function getAssetCfg() {
  return ASSETS[activeAsset] ?? ASSETS.fort8k;
}

const hudTitleEl = document.querySelector('#hudTitle');
const modeLabelEl = document.querySelector('#modeLabel');
const geomStatsEl = document.querySelector('#geomStats');
const memStatsEl = document.querySelector('#memStats');
const fpsStatsEl = document.querySelector('#fpsStats');
const matRowsEl = document.querySelector('#matRows');
const statusEl = document.querySelector('#status');
const poseButtonsEl = document.querySelector('#poseButtons');
const svtPoolRow = document.querySelector('#svtPoolRow');
const svtTilesRow = document.querySelector('#svtTilesRow');
const svtTilesLabelEl = document.querySelector('#svtTilesLabel');
const svtPoolStatsEl = document.querySelector('#svtPoolStats');
const svtTilesStatsEl = document.querySelector('#svtTilesStats');
const svtCtrlSec = document.querySelector('#svtCtrlSec');
const svtControlsEl = document.querySelector('#svtControls');
const svtHeatmapBtn = document.querySelector('#svtHeatmapBtn');
const svtPauseBtn = document.querySelector('#svtPauseBtn');
const svtClearBtn = document.querySelector('#svtClearBtn');
const svtPageTableBox = document.querySelector('#svtPageTableBox');
const svtPageTableTitleEl = document.querySelector('#svtPageTableTitle');
const svtLegendTailEl = document.querySelector('#svtLegendTail');
const svtLegend256El = document.querySelector('#svtLegend256');
const svtLegend8kEl = document.querySelector('#svtLegend8k');
const svtMinimapGrid = document.querySelector('#svtMinimapGrid');

function buildDescriptor(mode, useSvt) {
  const cfg = getAssetCfg();
  const is8k = cfg.virtualDimension >= 8192;
  const effectiveSvt = useSvt && mode !== 'ntc-sample';

  const overrides = cfg.materials.map(({ key, match }) => {
    if (effectiveSvt && mode === 'jpeg-block') {
      const jPrefix = is8k ? '/assets/fort8k/encoded/jpeg_mips' : '/assets/gltf_codecs/jpeg_mips';
      return {
        materialName: match,
        codec: 'jpeg-block',
        jpegMipUrls: [
          `${jPrefix}/${key}_m0.jpg`,
          `${jPrefix}/${key}_m1.jpg`,
          `${jPrefix}/${key}_m2.jpg`,
          `${jPrefix}/${key}_m3.jpg`,
          `${jPrefix}/${key}_m4.jpg`,
        ],
      };
    }

    if (effectiveSvt) {
      const svtPrefix = is8k ? '/svt8k' : '/svt';
      const vDim = cfg.virtualDimension;
      if (mode === 'image') {
        return {
          materialName: match,
          codec: 'svt',
          svtTileCodec: 'image',
          svtVirtualDimension: vDim,
          albedoUrl: is8k
            ? `/assets/fort8k/encoded/mips/${key}_diff/mip5.webp`
            : `/assets/factory/mips/${key}_diff/mip4.webp`,
          armUrl: is8k
            ? `/assets/fort8k/encoded/mips/${key}_arm/mip5.webp`
            : `/assets/factory/mips/${key}_arm/mip4.webp`,
          normalUrl: is8k
            ? `/assets/fort8k/encoded/mips/${key}_nor/mip5.webp`
            : `/assets/factory/mips/${key}_nor/mip4.webp`,
          svtTileUrlTemplate: `${svtPrefix}/webp/${key}_m{mip}_{x}_{y}.wbin`,
        };
      }
      if (mode === 'ktx2-raw') {
        return {
          materialName: match,
          codec: 'svt',
          svtTileCodec: 'ktx2-raw',
          svtVirtualDimension: vDim,
          albedoUrl: is8k
            ? `/assets/fort8k/encoded/ktx2_raw/${key}_diff_256.ktx2`
            : `/assets/gltf_codecs/ktx2_raw_256/${key}_diff.ktx2`,
          armUrl: is8k
            ? `/assets/fort8k/encoded/ktx2_raw/${key}_arm_256.ktx2`
            : `/assets/gltf_codecs/ktx2_raw_256/${key}_arm.ktx2`,
          normalUrl: is8k
            ? `/assets/fort8k/encoded/ktx2_raw/${key}_nor_256.ktx2`
            : `/assets/gltf_codecs/ktx2_raw_256/${key}_nor.ktx2`,
          svtTileUrlTemplate: `${svtPrefix}/ktx2_raw/${key}_{role}_m{mip}_{x}_{y}.ktx2`,
        };
      }
      if (mode === 'ktx2-basisu' || mode === 'ktx2-basisu-bc1') {
        return {
          materialName: match,
          codec: 'svt',
          svtTileCodec: 'ktx2-basisu',
          svtVirtualDimension: vDim,
          albedoUrl: is8k
            ? `/assets/fort8k/encoded/ktx2_basisu/${key}_diff_256.ktx2`
            : `/assets/gltf_codecs/ktx2_basisu_256/${key}_diff.ktx2`,
          armUrl: is8k
            ? `/assets/fort8k/encoded/ktx2_basisu/${key}_arm_256.ktx2`
            : `/assets/gltf_codecs/ktx2_basisu_256/${key}_arm.ktx2`,
          normalUrl: is8k
            ? `/assets/fort8k/encoded/ktx2_basisu/${key}_nor_256.ktx2`
            : `/assets/gltf_codecs/ktx2_basisu_256/${key}_nor.ktx2`,
          svtTileUrlTemplate: `${svtPrefix}/ktx2_basisu/${key}_{role}_m{mip}_{x}_{y}.ktx2`,
        };
      }
      const isZst = mode === 'dds-zstd';
      return {
        materialName: match,
        codec: 'svt',
        svtTileCodec: isZst ? 'dds-zstd' : 'dds',
        svtVirtualDimension: vDim,
        albedoUrl: is8k
          ? `/assets/fort8k/encoded/dds_zstd/${key}_diff_256.dds.zst`
          : `/assets/gltf_codecs/dds_zstd_256/${key}_diff.dds.zst`,
        armUrl: is8k
          ? `/assets/fort8k/encoded/dds_zstd/${key}_arm_256.dds.zst`
          : `/assets/gltf_codecs/dds_zstd_256/${key}_arm.dds.zst`,
        normalUrl: is8k
          ? `/assets/fort8k/encoded/dds_zstd/${key}_nor_256.dds.zst`
          : `/assets/gltf_codecs/dds_zstd_256/${key}_nor.dds.zst`,
        svtTileUrlTemplate: isZst
          ? `${svtPrefix}/dds_zstd/${key}_{role}_m{mip}_{x}_{y}.dds.zst`
          : `${svtPrefix}/dds/${key}_{role}_m{mip}_{x}_{y}.dds`,
      };
    }

    // Whole-Mip modes (non-SVT): FortCastle uses true FULL 8K (8192x8192) for dramatic VRAM contrast!
    if (mode === 'image') {
      return {
        materialName: match,
        codec: 'image',
        albedoUrl: is8k
          ? `/assets/fort8k/encoded/mips/${key}_diff/mip0.webp`
          : `/assets/factory/mips/${key}_diff/mip2.webp`,
        armUrl: is8k
          ? `/assets/fort8k/encoded/mips/${key}_arm/mip0.webp`
          : `/assets/factory/mips/${key}_arm/mip2.webp`,
        normalUrl: is8k
          ? `/assets/fort8k/encoded/mips/${key}_nor/mip0.webp`
          : `/assets/factory/mips/${key}_nor/mip2.webp`,
      };
    }
    if (mode === 'dds') {
      return {
        materialName: match,
        codec: 'dds',
        albedoUrl: is8k
          ? `/assets/fort8k/encoded/dds/${key}_diff_8k_full.dds`
          : `/assets/gltf_codecs/dds/${key}_diff.dds`,
        armUrl: is8k
          ? `/assets/fort8k/encoded/dds/${key}_arm_8k_full.dds`
          : `/assets/gltf_codecs/dds/${key}_arm.dds`,
        normalUrl: is8k
          ? `/assets/fort8k/encoded/dds/${key}_nor_8k_full.dds`
          : `/assets/gltf_codecs/dds/${key}_nor.dds`,
      };
    }
    if (mode === 'dds-zstd') {
      return {
        materialName: match,
        codec: 'dds',
        albedoUrl: is8k
          ? `/assets/fort8k/encoded/dds_zstd/${key}_diff_8k_full.dds.zst`
          : `/assets/gltf_codecs/dds_zstd/${key}_diff.dds.zst`,
        armUrl: is8k
          ? `/assets/fort8k/encoded/dds_zstd/${key}_arm_8k_full.dds.zst`
          : `/assets/gltf_codecs/dds_zstd/${key}_arm.dds.zst`,
        normalUrl: is8k
          ? `/assets/fort8k/encoded/dds_zstd/${key}_nor_8k_full.dds.zst`
          : `/assets/gltf_codecs/dds_zstd/${key}_nor.dds.zst`,
      };
    }
    if (mode === 'ktx2-raw') {
      return {
        materialName: match,
        codec: 'ktx2',
        albedoUrl: is8k
          ? `/assets/fort8k/encoded/ktx2_raw/${key}_diff_8k_full.ktx2`
          : `/assets/gltf_codecs/ktx2_raw/${key}_diff.ktx2`,
        armUrl: is8k
          ? `/assets/fort8k/encoded/ktx2_raw/${key}_arm_8k_full.ktx2`
          : `/assets/gltf_codecs/ktx2_raw/${key}_arm.ktx2`,
        normalUrl: is8k
          ? `/assets/fort8k/encoded/ktx2_raw/${key}_nor_8k_full.ktx2`
          : `/assets/gltf_codecs/ktx2_raw/${key}_nor.ktx2`,
      };
    }
    if (mode === 'ktx2-basisu' || mode === 'ktx2-basisu-bc1') {
      return {
        materialName: match,
        codec: 'ktx2',
        preferCompactBc1: mode === 'ktx2-basisu-bc1',
        albedoUrl: is8k
          ? `/assets/fort8k/encoded/ktx2_basisu/${key}_diff_2k.ktx2`
          : `/assets/gltf_codecs/ktx2_basisu/${key}_diff.ktx2`,
        armUrl: is8k
          ? `/assets/fort8k/encoded/ktx2_basisu/${key}_arm_2k.ktx2`
          : `/assets/gltf_codecs/ktx2_basisu/${key}_arm.ktx2`,
        normalUrl: is8k
          ? `/assets/fort8k/encoded/ktx2_basisu/${key}_nor_2k.ktx2`
          : `/assets/gltf_codecs/ktx2_basisu/${key}_nor.ktx2`,
      };
    }
    if (mode === 'ntc-sample') {
      return {
        materialName: match,
        codec: 'ntc-sample',
        ntcUrl: is8k ? `/assets/fort8k/encoded/ntc/${key}.ntc` : `/assets/factory/ntc/${key}.ntc`,
      };
    }
    if (mode === 'jpeg-block') {
      const jPrefix = is8k ? '/assets/fort8k/encoded/jpeg_mips' : '/assets/gltf_codecs/jpeg_mips';
      return {
        materialName: match,
        codec: 'jpeg-block',
        jpegMipUrls: [
          `${jPrefix}/${key}_m0.jpg`,
          `${jPrefix}/${key}_m1.jpg`,
          `${jPrefix}/${key}_m2.jpg`,
          `${jPrefix}/${key}_m3.jpg`,
          `${jPrefix}/${key}_m4.jpg`,
        ],
      };
    }
    return { materialName: match, codec: 'auto' };
  });

  if (!is8k) {
    const winOverride = overrides.find((o) => o.materialName === 'modular_factory_facade_windows');
    if (winOverride) {
      overrides.push({
        ...winOverride,
        materialName: 'modular_factory_facade_windows_glass',
      });
    }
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
    textureMode:
      effectiveSvt && mode !== 'jpeg-block'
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
            virtualDimension: cfg.virtualDimension,
            tailDimension: svtTailDim,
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
  const cfg = getAssetCfg();
  const is8k = cfg.virtualDimension >= 8192;
  const showSvtPanel = svtEnabled && activeMode !== 'ntc-sample' && activeMode !== 'jpeg-block';
  hudTitleEl.textContent = cfg.title;

  for (const btn of document.querySelectorAll('#assetButtons button')) {
    btn.classList.toggle('active', btn.dataset.asset === activeAsset);
  }
  for (const btn of document.querySelectorAll('#residencyButtons button')) {
    btn.classList.toggle('active', (btn.dataset.svt === '1') === svtEnabled);
  }
  for (const btn of document.querySelectorAll('#modeButtons button')) {
    btn.classList.toggle('active', btn.dataset.mode === activeMode);
  }
  const resTag = is8k ? '8K' : '4K';
  const prefix =
    svtEnabled && activeMode === 'jpeg-block'
      ? 'SVT 渐进流式 × '
      : showSvtPanel
        ? `SVT ${resTag} 局部块 × `
        : `整层 ${resTag} Mip × `;
  modeLabelEl.textContent = `${prefix}${MODE_LABELS[activeMode] ?? activeMode}`;

  svtPoolRow.style.display = showSvtPanel ? 'flex' : 'none';
  svtTilesRow.style.display = showSvtPanel ? 'flex' : 'none';
  const tailSuffix = svtTailDim === 128 ? '/512/256' : '/512';
  svtTilesLabelEl.textContent = is8k
    ? `已就绪局部块 (8K/4K/2K/1K${tailSuffix})`
    : `已就绪局部块 (4K/2K/1K${tailSuffix})`;
  svtCtrlSec.style.display = showSvtPanel ? 'block' : 'none';
  svtControlsEl.style.display = showSvtPanel ? 'flex' : 'none';
  svtPageTableBox.style.display = showSvtPanel ? 'block' : 'none';
  svtPageTableTitleEl.textContent = is8k
    ? 'UV 虚拟页表实时状态 (64×64 = 8K)'
    : 'UV 虚拟页表实时状态 (32×32 = 4K)';
  svtLegendTailEl.innerHTML = `<i class="pt-dot" style="background: #1e293b"></i>${svtTailDim}`;
  svtLegend256El.style.display = svtTailDim === 128 ? 'inline' : 'none';
  svtLegend8kEl.style.display = is8k ? 'inline' : 'none';
  svtHeatmapBtn.classList.toggle('active', svtHeatmapOverlay);
  svtHeatmapBtn.textContent = svtHeatmapOverlay ? '热力框:开' : '热力框:关';
  svtPauseBtn.classList.toggle('active', svtPaused);
  svtPauseBtn.textContent = svtPaused ? '暂停下载:开' : '暂停下载:关';

  const nextUrl = new URL(location.href);
  nextUrl.searchParams.set('asset', activeAsset);
  nextUrl.searchParams.set('svt', svtEnabled ? '1' : '0');
  nextUrl.searchParams.set('mode', activeMode);
  history.replaceState(null, '', nextUrl.href);
}

const svtCanvases = new Map();
function ensureSvtMinimapCanvas(matName, gridDim) {
  let entry = svtCanvases.get(matName);
  if (entry && entry.dim === gridDim) return entry;
  const cfg = getAssetCfg();
  const info = cfg.materials.find((m) => m.match === matName);
  const cell = document.createElement('div');
  cell.className = 'pt-cell';
  const canvas = document.createElement('canvas');
  canvas.width = gridDim;
  canvas.height = gridDim;
  const lbl = document.createElement('div');
  lbl.className = 'lbl';
  lbl.textContent = info?.label ?? matName.replace(cfg.stripRegex, '');
  cell.append(canvas, lbl);
  svtMinimapGrid.append(cell);
  const ctx = canvas.getContext('2d');
  entry = { ctx, dim: gridDim, img: ctx.createImageData(gridDim, gridDim) };
  svtCanvases.set(matName, entry);
  return entry;
}

const TIER_COLORS = [
  [30, 41, 59], // 0: resident tail (256 or 128)
  [236, 72, 153], // 1: 256 tile (rose, active when tail=128)
  [6, 182, 212], // 2: 512 tile (cyan)
  [59, 130, 246], // 3: 1K tile (blue)
  [245, 158, 11], // 4: 2K tile (amber)
  [34, 197, 94], // 5: 4K tile (green)
  [168, 85, 247], // 6: 8K tile (purple)
];

function renderSvtMinimaps(svt) {
  if (!svt || !Array.isArray(svt.materials)) return;
  for (const m of svt.materials) {
    const use64 = typeof m.grid64 === 'string' && m.grid64.length === 4096;
    const gridDim = use64 ? 64 : 32;
    const { ctx, img } = ensureSvtMinimapCanvas(m.name, gridDim);
    const px = img.data;
    const grid = use64 ? m.grid64 : (m.grid32 ?? '');
    const count = gridDim * gridDim;
    for (let i = 0; i < count; i++) {
      const code = grid.charCodeAt(i) - 48 || 0;
      const tier = code & 7;
      const vis = (code & 8) !== 0;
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
  camera: {
    view: getAssetCfg().poses[0].view,
    projection: { kind: 'perspective', fov: Math.PI / 3, near: 0.1, far: 5e8 },
  },
  cameraController: {
    minimumZoomRate: 1,
    minimumZoomDistance: 0.25,
  },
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

function rebuildPoseButtons(activePoseId) {
  const cfg = getAssetCfg();
  poseButtonsEl.innerHTML = '';
  for (const p of cfg.poses) {
    const b = document.createElement('button');
    b.textContent = p.label;
    b.dataset.pose = p.id;
    if (p.id === activePoseId) b.classList.add('active');
    b.addEventListener('click', async () => {
      for (const other of poseButtonsEl.querySelectorAll('button')) {
        other.classList.toggle('active', other === b);
      }
      await viewer.camera.setView(p.view);
    });
    poseButtonsEl.appendChild(b);
  }
}
rebuildPoseButtons(getAssetCfg().poses[0].id);

let currentModel = null;
let loadSeq = 0;
let lastLoadMs;
let transitionChain = Promise.resolve();

async function loadMode(mode, useSvt = svtEnabled, nextAsset = activeAsset, resetCamera = false) {
  const seq = ++loadSeq;
  const assetChanged = nextAsset !== activeAsset;
  activeAsset = nextAsset;
  activeMode = mode;
  svtEnabled = useSvt && mode !== 'ntc-sample';
  svtCanvases.clear();
  svtMinimapGrid.innerHTML = '';
  if (assetChanged || resetCamera) {
    const cfg = getAssetCfg();
    rebuildPoseButtons(cfg.poses[0].id);
    await viewer.camera.setView(cfg.poses[0].view);
  }
  if (seq !== loadSeq) return;
  syncUiButtons();
  statusEl.textContent = `正在加载普通 glTF (${modeLabelEl.textContent})…`;
  const t0 = performance.now();

  // Serialize teardown + add so rapid clicks never mount two incompatible SVT models concurrently,
  // while leaving readyPromise outside the gate so newer clicks can immediately abort an in-flight load.
  let model = null;
  const step = transitionChain.then(async () => {
    if (currentModel) {
      const old = currentModel;
      currentModel = null;
      await old.destroy().catch(() => {});
    }
    if (seq !== loadSeq) return;

    const cfg = getAssetCfg();
    const added = await viewer.scene.models.add({
      url: cfg.gltfUrl,
      type: 'gltfPbr',
      gltfPbr: buildDescriptor(activeMode, svtEnabled),
      modelMatrix: enu,
      scale: 1,
      show: true,
    });
    if (seq !== loadSeq) {
      await added.destroy().catch(() => {});
      return;
    }
    currentModel = added;
    model = added;
  });
  transitionChain = step.catch(() => {});
  await step;
  if (!model || seq !== loadSeq) return;

  try {
    await model.readyPromise;
  } catch (err) {
    if (currentModel === model) {
      currentModel = null;
    }
    await model.destroy().catch(() => {});
    if (seq !== loadSeq) return;
    throw err;
  }
  if (seq !== loadSeq) {
    if (currentModel === model) {
      currentModel = null;
    }
    await model.destroy().catch(() => {});
    return;
  }
  lastLoadMs = Math.round(performance.now() - t0);
  const diag = await refreshDiagnostics(lastLoadMs);
  statusEl.textContent = `已就绪 (${lastLoadMs} ms) · ${modeLabelEl.textContent}`;
  return { elapsedMs: lastLoadMs, diag };
}

async function refreshDiagnostics(loadMs = lastLoadMs) {
  const snap = await viewer.inspect();
  const g = snap?.gpu?.gltfPbr;
  if (!g) return null;
  const cfg = getAssetCfg();
  const is8k = cfg.virtualDimension >= 8192;
  geomStatsEl.textContent = `${g.drawCount} Draws · ${g.triangleCount.toLocaleString()} 三角`;

  let saveNote = '';
  if (g.svt) {
    const refWhole = g.svt.poolFormat === 'bc7-bc5' ? cfg.wholeBc7MiB : cfg.wholeRgba8MiB;
    const vramMiB = g.totalGpuBytes / 1048576;
    const pct = Math.max(0, Math.round((1 - vramMiB / refWhole) * 100));
    saveNote = ` (省 ${pct}% vs 全量${is8k ? '8K' : '4K'} ${refWhole}MiB)`;
  }
  memStatsEl.textContent = `${fmtBytes(g.totalGpuBytes)}${saveNote}${loadMs !== undefined ? ` · ${loadMs}ms` : ''}`;

  if (g.svt) {
    const s = g.svt;
    const t256Str = s.tiles256 !== undefined ? ` · 256:${s.tiles256}` : '';
    svtPoolStatsEl.textContent = `${s.poolSlotsUsed}/${s.poolSlotsAllocated} 槽 (上限 ${s.poolSlotsMax} · ${s.poolAtlasDim}px · Bias +${s.vtMipBias.toFixed(2)})`;
    svtTilesStatsEl.textContent =
      (s.virtualDimension ?? 4096) >= 8192
        ? `8K:${s.tiles8k ?? 0} · 4K:${s.tiles4k} · 2K:${s.tiles2k} · 1K:${s.tiles1k} · 512:${s.tiles512 ?? 0}${t256Str} (上传 ${s.tileUploads})`
        : `4K:${s.tiles4k} · 2K:${s.tiles2k} · 1K:${s.tiles1k} · 512:${s.tiles512 ?? 0}${t256Str} (上传 ${s.tileUploads})`;
    renderSvtMinimaps(s);
  }

  matRowsEl.innerHTML = '';
  for (const m of g.materials) {
    if (m.name.includes('glass')) continue;
    const shortName = m.name.replace(cfg.stripRegex, '');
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
      ? (svtMat.virtualDimension ?? 4096) >= 8192
        ? `8K:${svtMat.tiles8k ?? 0} 4K:${svtMat.tiles4k} 2K:${svtMat.tiles2k}`
        : `4K:${svtMat.tiles4k} 2K:${svtMat.tiles2k} 1K:${svtMat.tiles1k}`
      : fmtBytes(m.gpuBytes);
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${shortName}</td><td>${fmtStr}</td><td class="num">${dimText}</td><td class="num">${memText}</td>`;
    matRowsEl.appendChild(tr);
  }
  return g;
}

for (const btn of document.querySelectorAll('#assetButtons button')) {
  btn.addEventListener('click', () => {
    const nextAsset = btn.dataset.asset;
    if (nextAsset === activeAsset) return;
    void loadMode(activeMode, svtEnabled, nextAsset, true);
  });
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
    const cfg = getAssetCfg();
    const p = cfg.poses.find((x) => x.id === id) ?? cfg.poses[0];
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
