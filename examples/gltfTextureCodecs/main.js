import { Cartesian3, Matrix4, Transforms, Viewer } from '/mapzeta.js';

const params = new URLSearchParams(location.search);
let activeMode = params.get('mode') ?? 'ktx2-basisu';

const MODE_LABELS = {
  image: 'WebP RGBA8 + GPU Mipmap',
  dds: 'DDS 原生硬压 (BC7 sRGB + BC7 ARM + BC5 法线)',
  'dds-zstd': 'DDS + Zstd 超级压缩 (.dds.zst → Resource Worker 解压)',
  'ktx2-raw': 'KTX2 Raw + Zstd 超级压缩 (BC7 + BC5 零转码)',
  'ktx2-basisu': 'KTX2 BasisU (UASTC+Zstd → WASM 转码 BC7/BC5)',
  'ktx2-basisu-bc1': 'KTX2 BasisU (UASTC+Zstd → WASM 转码 BC1 紧凑)',
  'ntc-decode': 'NV NTC 神经纹理 (GPU Compute 解码进标准 2D 纹理)',
  'ntc-sample': 'NV NTC 神经纹理 (片元实时 INT8 MLP 推理直采)',
  'jpeg-block': 'jpeg_textures (GPU 按需 16×16 MCU 块缓存解码)',
};

const MATERIALS = [
  { key: 'brick', match: 'modular_factory_facade_brick' },
  { key: 'doors', match: 'modular_factory_facade_brick_doors' },
  { key: 'garage', match: 'modular_factory_facade_garage' },
  { key: 'trim_01', match: 'modular_factory_facade_trim_01' },
  { key: 'windows', match: 'modular_factory_facade_windows' },
];

const modeLabelEl = document.querySelector('#modeLabel');
const geomStatsEl = document.querySelector('#geomStats');
const memStatsEl = document.querySelector('#memStats');
const fpsStatsEl = document.querySelector('#fpsStats');
const matRowsEl = document.querySelector('#matRows');
const statusEl = document.querySelector('#status');
const poseButtonsEl = document.querySelector('#poseButtons');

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
  { id: 'close', label: '砖墙与钢窗近景', view: enuPose([9.2, 1.2, 6.5], [6.0, 1.2, 6.5]) },
];

function buildDescriptor(mode) {
  const overrides = MATERIALS.map(({ key, match }) => {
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
    if (mode === 'ntc-decode' || mode === 'ntc-sample') {
      return {
        materialName: match,
        codec: mode,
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

  // Also override windows_glass with the active codec's windows textures so it never pulls 256 MiB raw 4K JPGs.
  const winOverride = overrides.find((o) => o.materialName === 'modular_factory_facade_windows');
  if (winOverride) {
    overrides.push({
      ...winOverride,
      materialName: 'modular_factory_facade_windows_glass',
    });
  }

  return {
    textureMode: mode === 'dds-zstd' ? 'dds' : mode.startsWith('ktx2') ? 'ktx2' : mode,
    preferCompactBc1: mode === 'ktx2-basisu-bc1',
    materialOverrides: overrides,
  };
}

function fmtBytes(b) {
  if (!Number.isFinite(b) || b <= 0) return '0 B';
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(b / 1024).toFixed(1)} KiB`;
}

function syncModeButtons() {
  for (const btn of document.querySelectorAll('#modeButtons button')) {
    btn.classList.toggle('active', btn.dataset.mode === activeMode);
  }
  modeLabelEl.textContent = MODE_LABELS[activeMode] ?? activeMode;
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

async function loadMode(mode) {
  const seq = ++loadSeq;
  activeMode = mode;
  syncModeButtons();
  statusEl.textContent = `正在加载普通 glTF (${MODE_LABELS[mode] ?? mode})…`;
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
    gltfPbr: buildDescriptor(mode),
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
  const elapsedMs = Math.round(performance.now() - t0);
  const diag = await refreshDiagnostics(elapsedMs);
  statusEl.textContent = `已就绪 (${elapsedMs} ms) · ${MODE_LABELS[mode] ?? mode}`;
  return { elapsedMs, diag };
}

async function refreshDiagnostics(loadMs) {
  const snap = await viewer.inspect();
  const g = snap?.gpu?.gltfPbr;
  if (!g) return null;
  geomStatsEl.textContent = `${g.drawCount} Draws · ${g.triangleCount.toLocaleString()} 三角`;
  memStatsEl.textContent = `${fmtBytes(g.totalGpuBytes)}${loadMs !== undefined ? ` · 加载 ${loadMs} ms` : ''}`;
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
      )
      .join(' / ');
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${shortName}</td><td>${fmtStr}</td><td class="num">${m.width}px (${m.mipCount}m)</td><td class="num">${fmtBytes(m.gpuBytes)}</td>`;
    matRowsEl.appendChild(tr);
  }
  return g;
}

for (const btn of document.querySelectorAll('#modeButtons button')) {
  btn.addEventListener('click', () => {
    void loadMode(btn.dataset.mode);
  });
}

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
  setPose: async (id) => {
    const p = POSES.find((x) => x.id === id) ?? POSES[0];
    await viewer.camera.setView(p.view);
  },
};

syncModeButtons();
if (params.get('noAutoLoad') !== '1') {
  await loadMode(activeMode);
}
