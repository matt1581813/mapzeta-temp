import { Cartesian3, Matrix4, Transforms, Viewer } from '/mapzeta.js';

const CHINA_ZUN_SECTIONS = ['bottom', '01', '02', '03', '04', '05', '06', '07', 'top'];

// Beijing CBD ENU anchor on WGS84 ellipsoid (+X East, +Y North, +Z Up).
const origin = Cartesian3.fromDegrees(116.459, 39.912, 0);
const enu = Transforms.eastNorthUpToFixedFrame(origin);

function translatedEnu(dx, dy, dz = 0) {
  if (dx === 0 && dy === 0 && dz === 0) return enu;
  return Matrix4.multiplyByTranslation(enu, new Cartesian3(dx, dy, dz), new Matrix4());
}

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

function chinaZunOrbitPose(distance, angle, lowerSide = false) {
  const center = lowerSide ? [0, 0, 117] : [0, 0, 263.7249688720703];
  const eye = [
    center[0] + distance * Math.cos(angle),
    center[1] + distance * Math.sin(angle),
    center[2] + (lowerSide ? 8 : 0),
  ];
  return enuPose(eye, center);
}

const CHINA_ZUN_POSES = [
  { id: 'hero', label: '全景 Hero (585m)', view: chinaZunOrbitPose(585.68, Math.PI / 4, false) },
  { id: 'far', label: '远景粗模 (1200m)', view: chinaZunOrbitPose(1200, Math.PI / 4, false) },
  { id: 'near', label: '立面近景 (169m)', view: chinaZunOrbitPose(169, (151 * Math.PI) / 180, true) },
  {
    id: 'crown',
    label: '塔冠特写 (502m)',
    view: enuPose([165 * Math.cos(Math.PI / 4), 165 * Math.sin(Math.PI / 4), 502], [0, 0, 502]),
  },
  {
    id: 'lobby',
    label: '底部裙房',
    view: enuPose([140 * Math.cos(0.6), 140 * Math.sin(0.6), 44], [0, 0, 32]),
  },
];

const FORT8K_POSES = [
  { id: 'hero', label: '古堡全景', view: enuPose([48.0, 52.0, 26.0], [-4.0, -2.0, 5.2]) },
  { id: 'far', label: '远景粗模', view: enuPose([140.0, 155.0, 78.0], [-4.0, -2.0, 5.2]) },
  { id: 'gate', label: '拱门城楼中景', view: enuPose([3.5, 29.0, 6.2], [0.0, 16.5, 4.4]) },
  { id: 'stone8k', label: '拱门石砌 8K 特写', view: enuPose([1.45, 19.35, 3.8], [0.85, 18.0, 3.8]) },
  { id: 'plaster8k', label: '石膏拱廊 8K 特写', view: enuPose([1.0, 7.15, 3.0], [0.3, 5.5, 2.95]) },
  { id: 'tower8k', label: '角楼望塔 8K 特写', view: enuPose([24.4, 24.4, 12.0], [22.1, 22.1, 11.7]) },
];

function makeChinaZunGroupConfig(id, title, dirName, policyId) {
  return {
    id,
    kind: 'mznGroup',
    title,
    dirName,
    sections: CHINA_ZUN_SECTIONS.map((sec) => ({
      id: sec,
      label: sec,
      url: `/assets/mzn_bim/${dirName}/${sec}/china_zun_${sec}.mzn.json`,
    })),
    scale: 1,
    maxDim: 0,
    wholeBc7Mb: 0,
    wholeRgba8Mb: 0,
    policyId,
    stripPrefix: '',
    poses: CHINA_ZUN_POSES,
    orbitDistance: 585.68,
    orbitCenter: [0, 0, 263.7249688720703],
    footprintMeters: 160,
  };
}

const ASSET_CONFIGS = {
  chinazun_v6: makeChinaZunGroupConfig(
    'chinazun_v6',
    'MapZeta Nanite MZN v1 · 9段中国尊 v6 (通用保面积 + TriStrip)',
    'china_zun_zup_v6',
    'china-zun-zup-v6-mzn-v1'
  ),
  chinazun_v5: makeChinaZunGroupConfig(
    'chinazun_v5',
    'MapZeta Nanite MZN v1 · 9段中国尊 v5 (TriStrip + 共享根块)',
    'china_zun_zup_v5',
    'china-zun-zup-v5-mzn-v1'
  ),
  chinazun_v3: makeChinaZunGroupConfig(
    'chinazun_v3',
    'MapZeta Nanite MZN v1 · 9段中国尊 v3 (旧基线对比)',
    'china_zun_zup_v3',
    'china-zun-zup-v3-mzn-v1'
  ),
  fort8k: {
    id: 'fort8k',
    kind: 'nanitePbr',
    title: 'MapZeta Nanite PBR 8K 殖民古堡 · 几何×纹素联合流式',
    gltfUrl: '/assets/fort8k/FortCastle_8k.gltf',
    geometryStreamUrl: '/assets/mzn/fort8k/fort8k.mzn.json',
    geometryStreamUrl128: '/assets/mzn/fort8k_128k_discrete/fort8k_128k.mzn.json',
    manifestUrl: '/assets/fort8k/pbr_manifest.json',
    scale: 1,
    maxDim: 8192,
    wholeBc7Mb: 768,
    wholeRgba8Mb: 3072,
    policyId: 'fort-castle-8k-mzn-v1',
    stripPrefix: 'modular_fort_01_',
    poses: FORT8K_POSES,
    orbitDistance: 72,
    orbitCenter: [-4.0, -2.0, 5.2],
    footprintMeters: 75,
  },
  fort8k_hi: {
    id: 'fort8k_hi',
    kind: 'nanitePbr',
    title: 'MapZeta Nanite PBR 8K 高面古堡 (247K) · 几何×纹素联合流式',
    gltfUrl: '/assets/fort8k/FortCastle_8k.gltf',
    geometryStreamUrl: '/assets/mzn/fort8k_hi/fort8k_hi.mzn.json',
    manifestUrl: '/assets/fort8k/pbr_manifest.json',
    scale: 1,
    maxDim: 8192,
    wholeBc7Mb: 768,
    wholeRgba8Mb: 3072,
    policyId: 'fort-castle-8k-hi-mzn-v1',
    stripPrefix: 'modular_fort_01_',
    poses: FORT8K_POSES,
    orbitDistance: 72,
    orbitCenter: [-4.0, -2.0, 5.2],
    footprintMeters: 75,
  },
  building: {
    id: 'building',
    kind: 'nanitePbr',
    title: 'MapZeta Nanite PBR 4K 建筑 · 几何×纹素联合流式',
    gltfUrl: '/assets/factory/FactoryBuilding_4k.gltf',
    geometryStreamUrl: '/assets/mzn/building/building.mzn.json',
    manifestUrl: '/assets/factory/pbr_manifest.json',
    scale: 1,
    maxDim: 4096,
    wholeBc7Mb: 320,
    wholeRgba8Mb: 1280,
    policyId: 'factory-building-4k-mzn-v1',
    stripPrefix: 'modular_factory_facade_',
    poses: [
      { id: 'hero', label: '建筑全景', view: enuPose([23.5, 18.0, 12.2], [0.0, 0.0, 6.2]) },
      { id: 'far', label: '远景粗模', view: enuPose([110.0, 88.0, 52.0], [0.0, 0.0, 6.2]) },
      { id: 'mid', label: '立面中景', view: enuPose([16.5, 1.5, 5.8], [6.0, 1.5, 5.5]) },
      { id: 'garage', label: '车库近景', view: enuPose([9.5, -1.5, 1.8], [6.0, -1.5, 1.4]) },
      { id: 'macro', label: '车库微距 4K', view: enuPose([6.82, -1.5, 1.35], [6.0, -1.5, 1.35]) },
      { id: 'windows', label: '钢窗特写 4K', view: enuPose([7.2, 1.5, 8.0], [6.0, 1.5, 8.2]) },
      { id: 'cornice', label: '顶层檐口 4K', view: enuPose([8.2, 1.5, 12.4], [6.0, 1.5, 12.0]) },
    ],
    orbitDistance: 30,
    orbitCenter: [0.0, 0.0, 6.2],
    footprintMeters: 40,
  },
  camera: {
    id: 'camera',
    kind: 'nanitePbr',
    title: 'MapZeta Nanite PBR 4K · Leica Camera_01',
    gltfUrl: '/assets/camera01/Camera_01.gltf',
    geometryStreamUrl: '/assets/mzn/camera01/camera01.mzn.json',
    geometryStreamUrl128: '/assets/mzn/camera01_4uv/camera01_4uv.mzn.json',
    manifestUrl: '/assets/camera01/pbr_manifest.json',
    scale: 100,
    maxDim: 4096,
    wholeBc7Mb: 192,
    wholeRgba8Mb: 768,
    policyId: 'camera01-pbr-mzn-v1',
    stripPrefix: 'Camera_01_',
    poses: [
      { id: 'hero', label: '全景 Hero', view: enuPose([34, 22, 16], [1.5, 0, 5.2]) },
      { id: 'lens', label: '镜头刻度', view: enuPose([11.5, 2.6, 5.4], [4.0, 0.0, 4.6]) },
      { id: 'body', label: '机身刻字', view: enuPose([8.8, 7.8, 11.4], [0.5, 2.2, 6.8]) },
      { id: 'strap', label: '皮革法线', view: enuPose([11.2, -13.0, 5.8], [0.5, -8.0, 2.8]) },
    ],
    orbitDistance: 40,
    orbitCenter: [1.5, 0, 5.2],
    footprintMeters: 40,
  },
};

const params = new URLSearchParams(location.search);
const rawAsset = params.get('asset');
const initialAssetsList = (rawAsset ?? 'fort8k')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => Boolean(ASSET_CONFIGS[s]));
if (initialAssetsList.length === 0) {
  initialAssetsList.push('fort8k');
}
let selectedAssets = new Set(initialAssetsList);
let asset = initialAssetsList[0];
let multiGroupOverlay = params.get('multi') === '1' || selectedAssets.size > 1;

const rawSections = params.get('sections');
let selectedSections = new Set(
  rawSections
    ? rawSections
        .split(',')
        .map((s) => s.trim())
        .filter((s) => CHINA_ZUN_SECTIONS.includes(s))
    : CHINA_ZUN_SECTIONS
);
if (selectedSections.size === 0) {
  selectedSections = new Set(CHINA_ZUN_SECTIONS);
}

const rawCopies = Number(params.get('copies'));
let groupCopies = rawCopies === 2 || rawCopies === 4 ? rawCopies : 1;

const rawGeom = params.get('geom');
const rawPageKb = params.get('pagekb');
let geomMode =
  rawGeom === 'static' ? 'static' : rawGeom === 'stream128' || rawPageKb === '128' ? 'stream128' : 'stream';
const rawGvis = params.get('gvis');
let geomVisMode =
  rawGvis === 'clusters' || rawGvis === 'triangles' || rawGvis === 'lod' || rawGvis === 'pages'
    ? rawGvis
    : 'lit';
let geomWireframe = params.get('wire') === '1';
let geomStreamPaused = false;
let geomWindowVisible = params.get('gwin') !== '0';
const rawMode = params.get('mode');
const rawCodec = params.get('codec');
const rawSvt = params.get('svt');

// Orthogonal dimensions: Residency (Whole-Mip vs SVT Local-Tile) x Codec (bc7 / rgba8 / ntc-decode / ntc-sample).
let codec =
  rawCodec === 'bc7' || rawCodec === 'rgba8' || rawCodec === 'ntc-decode' || rawCodec === 'ntc-sample'
    ? rawCodec
    : rawMode === 'rgba8' || rawMode === 'ntc-decode' || rawMode === 'ntc-sample'
      ? rawMode
      : 'bc7';
let svtEnabled = rawSvt !== null ? rawSvt === '1' : rawMode !== null ? rawMode === 'svt' : true;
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
const perfSummaryEl = document.querySelector('#perfSummary');
const texModeEl = document.querySelector('#texMode');
const texMemEl = document.querySelector('#texMem');
const texPerfEl = document.querySelector('#texPerf');
const texNetEl = document.querySelector('#texNet');
const drawStatsEl = document.querySelector('#drawStats');
const geomStreamStatsEl = document.querySelector('#geomStreamStats');
const matRowsEl = document.querySelector('#matRows');
const posesEl = document.querySelector('#poses');
const posesSectionLabelEl = document.querySelector('#posesSectionLabel');
const clearReplayBtn = document.querySelector('#clearReplayBtn');
const multiGroupBtn = document.querySelector('#multiGroupBtn');
const assetModesEl = document.querySelector('#assetModes');
const mznGroupControlsEl = document.querySelector('#mznGroupControls');
const mznSelectedCountEl = document.querySelector('#mznSelectedCount');
const mznSectionPillsEl = document.querySelector('#mznSectionPills');
const svtPageTableBox = document.querySelector('#svtPageTableBox');
const svtBoxToggleBtn = document.querySelector('#svtBoxToggleBtn');
const svtPageTableTitleEl = document.querySelector('#svtPageTableTitle');
const geomWireBtn = document.querySelector('#geomWireBtn');
const geomPauseBtn = document.querySelector('#geomPauseBtn');
const geomEvictBtn = document.querySelector('#geomEvictBtn');
const geomWinBtn = document.querySelector('#geomWinBtn');
const geomDebugBox = document.querySelector('#geomDebugBox');
const gdToggleBtn = document.querySelector('#gdToggleBtn');
const gdLiveDot = document.querySelector('#gdLiveDot');
const gdTriLabelEl = document.querySelector('#gdTriLabel');
const gdTriPctEl = document.querySelector('#gdTriPct');
const gdTriBarEl = document.querySelector('#gdTriBar');
const gdKpiPoolEl = document.querySelector('#gdKpiPool');
const gdKpiPagesEl = document.querySelector('#gdKpiPages');
const gdKpiBytesEl = document.querySelector('#gdKpiBytes');
const gdKpiModeEl = document.querySelector('#gdKpiMode');
const gdLodLegendEl = document.querySelector('#gdLodLegend');
const gdPrimListEl = document.querySelector('#gdPrimList');
const gdTransferSummaryEl = document.querySelector('#gdTransferSummary');
const gdRecentListEl = document.querySelector('#gdRecentList');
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
gdToggleBtn.addEventListener('click', () => {
  const collapsed = geomDebugBox.classList.toggle('collapsed');
  gdToggleBtn.textContent = collapsed ? '展开' : '收起';
});
svtBoxToggleBtn.addEventListener('click', () => {
  const collapsed = svtPageTableBox.classList.toggle('collapsed');
  svtBoxToggleBtn.textContent = collapsed ? '展开' : '收起';
});

let cfg = ASSET_CONFIGS[asset];
let poseMap = new Map(cfg.poses.map((p) => [p.id, p.view]));

function getActiveConfigs() {
  const list = [];
  for (const id of selectedAssets) {
    if (ASSET_CONFIGS[id]) list.push(ASSET_CONFIGS[id]);
  }
  if (list.length === 0) list.push(ASSET_CONFIGS.fort8k);
  return list;
}

function hasAnyPbrAsset() {
  return getActiveConfigs().some((c) => c.kind === 'nanitePbr');
}

function hasAnyMznGroup() {
  return getActiveConfigs().some((c) => c.kind === 'mznGroup');
}

function getPrimaryPbrConfig() {
  return getActiveConfigs().find((c) => c.kind === 'nanitePbr') ?? ASSET_CONFIGS.fort8k;
}

function syncSectionPillsUi() {
  mznSelectedCountEl.textContent = `${selectedSections.size}/${CHINA_ZUN_SECTIONS.length} 段 × ${groupCopies}组`;
  for (const btn of mznSectionPillsEl.querySelectorAll('button')) {
    btn.classList.toggle('active', selectedSections.has(btn.dataset.sec));
  }
  const allSelected = selectedSections.size === CHINA_ZUN_SECTIONS.length;
  const lower3Selected =
    selectedSections.size === 3 &&
    selectedSections.has('bottom') &&
    selectedSections.has('01') &&
    selectedSections.has('02');
  const single01Selected = selectedSections.size === 1 && selectedSections.has('01');
  for (const btn of document.querySelectorAll('#mznSectionPresets button')) {
    const p = btn.dataset.secPreset;
    btn.classList.toggle(
      'active',
      (p === 'all' && allSelected) ||
        (p === 'lower3' && lower3Selected) ||
        (p === 'single01' && single01Selected)
    );
  }
  for (const btn of document.querySelectorAll('#mznCopyModes button')) {
    btn.classList.toggle('active', Number(btn.dataset.copies) === groupCopies);
  }
}

function syncModeUi() {
  const activeList = getActiveConfigs();
  const anyPbr = hasAnyPbrAsset();
  const anyMznGroup = hasAnyMznGroup();
  const pbrRef = getPrimaryPbrConfig();
  const is8k = pbrRef.maxDim >= 8192;

  titleEl.textContent =
    activeList.length > 1
      ? `MapZeta Nanite 多组同屏 (${activeList.map((c) => c.id).join(' + ')})`
      : cfg.title;
  posesSectionLabelEl.textContent =
    anyMznGroup && !anyPbr
      ? '测试机位（滚轮推拉可实时观察 9 段中国尊 13 级 LOD 分页按需流式）'
      : is8k
        ? `测试机位（滚轮自由推拉可实时看 ${svtTailDim} → 8K 局部块按需加载）`
        : `测试机位（滚轮自由推拉可实时看 ${svtTailDim} → 4K 升降与显存回收）`;

  // Toggle texture-only rows/blocks cleanly when running pure MZN BIM groups.
  for (const el of document.querySelectorAll('.tex-only-row, .tex-only-block')) {
    el.classList.toggle('tex-only-hidden', !anyPbr);
  }
  dlMonitorBox.style.display = anyPbr ? 'block' : 'none';

  mznGroupControlsEl.classList.toggle('visible', anyMznGroup);
  syncSectionPillsUi();

  multiGroupBtn.classList.toggle('active', multiGroupOverlay);
  multiGroupBtn.textContent = multiGroupOverlay ? '多组同屏:开' : '多组同屏:关';

  ntcMode = codec === 'ntc-sample' ? 'sample' : codec === 'ntc-decode' ? 'decode' : 'off';
  const showSvt = anyPbr && svtEnabled;
  svtPageTableBox.style.display = showSvt ? 'block' : 'none';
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
  svtControlsEl.style.display = showSvt ? 'flex' : 'none';
  svtPoolRow.style.display = showSvt ? 'flex' : 'none';
  svtTilesRow.style.display = showSvt ? 'flex' : 'none';
  svtHeatmapBtn.classList.toggle('active', svtHeatmapOverlay);
  svtHeatmapBtn.textContent = svtHeatmapOverlay ? '热力框:开' : '热力框:关';
  svtPauseBtn.classList.toggle('active', svtPaused);
  svtPauseBtn.textContent = svtPaused ? '暂停下载:开' : '暂停下载:关';

  for (const btn of assetModesEl.querySelectorAll('button')) {
    btn.classList.toggle('active', selectedAssets.has(btn.dataset.asset));
  }
  const staticGeomBtn = document.querySelector('#geomModes button[data-geom="static"]');
  if (staticGeomBtn) {
    staticGeomBtn.style.display = anyPbr ? '' : 'none';
  }
  for (const btn of document.querySelectorAll('#geomModes button')) {
    btn.classList.toggle('active', btn.dataset.geom === geomMode);
  }
  for (const btn of document.querySelectorAll('#geomVisModes button')) {
    btn.classList.toggle('active', btn.dataset.gvis === geomVisMode);
  }
  geomWireBtn.classList.toggle('active', geomWireframe);
  geomWireBtn.textContent = geomWireframe ? '线框:开' : '线框:关';
  geomPauseBtn.classList.toggle('active', geomStreamPaused);
  geomPauseBtn.textContent = geomStreamPaused ? '暂停几何:开' : '暂停几何:关';
  geomWinBtn.classList.toggle('active', geomWindowVisible);
  geomWinBtn.textContent = geomWindowVisible ? '几何监控窗:开' : '几何监控窗:关';
  geomDebugBox.style.display = geomWindowVisible ? 'block' : 'none';
  gdLodLegendEl.style.display = geomVisMode === 'lod' ? 'flex' : 'none';
  for (const btn of document.querySelectorAll('#residencyModes button')) {
    btn.classList.toggle('active', (btn.dataset.svt === '1') === svtEnabled);
  }
  for (const btn of document.querySelectorAll('#codecModes button')) {
    btn.classList.toggle('active', btn.dataset.codec === codec);
  }

  const next = new URL(location.href);
  next.searchParams.delete('mode');
  next.searchParams.set('asset', [...selectedAssets].join(','));
  if (multiGroupOverlay) next.searchParams.set('multi', '1');
  else next.searchParams.delete('multi');
  if (anyMznGroup) {
    if (selectedSections.size < CHINA_ZUN_SECTIONS.length) {
      next.searchParams.set('sections', CHINA_ZUN_SECTIONS.filter((s) => selectedSections.has(s)).join(','));
    } else {
      next.searchParams.delete('sections');
    }
    if (groupCopies > 1) next.searchParams.set('copies', String(groupCopies));
    else next.searchParams.delete('copies');
  } else {
    next.searchParams.delete('sections');
    next.searchParams.delete('copies');
  }
  next.searchParams.set('geom', geomMode);
  next.searchParams.set('gvis', geomVisMode);
  next.searchParams.set('wire', geomWireframe ? '1' : '0');
  next.searchParams.set('svt', svtEnabled ? '1' : '0');
  next.searchParams.set('codec', codec);
  history.replaceState(null, '', next.href);
}

// Build 9-section toggle pills once.
for (const sec of CHINA_ZUN_SECTIONS) {
  const b = document.createElement('button');
  b.className = 'sec-btn';
  b.dataset.sec = sec;
  b.textContent = sec;
  mznSectionPillsEl.append(b);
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
  // Dynamically discover any additional MZN BIM multi-section groups on disk (e.g. future v6).
  try {
    const grpRes = await fetch('/__mzn_groups', { cache: 'no-store' });
    if (grpRes.ok) {
      const { groups } = await grpRes.json();
      const knownDirs = new Set(
        Object.values(ASSET_CONFIGS)
          .filter((c) => c.kind === 'mznGroup')
          .map((c) => c.dirName)
      );
      for (const g of groups ?? []) {
        if (knownDirs.has(g.id)) continue;
        // Skip legacy y-up / unversioned folders unless needed; expose any newly added versioned group.
        if (!/v\d+$/i.test(g.id)) continue;
        const key = `mzn_${g.id}`;
        ASSET_CONFIGS[key] = {
          id: key,
          kind: 'mznGroup',
          title: `MapZeta Nanite MZN v1 · ${g.label}`,
          dirName: g.id,
          sections: g.sections,
          scale: 1,
          maxDim: 0,
          wholeBc7Mb: 0,
          wholeRgba8Mb: 0,
          policyId: `${g.id}-mzn-v1`,
          stripPrefix: '',
          poses: CHINA_ZUN_POSES,
          orbitDistance: 585.68,
          orbitCenter: [0, 0, 263.7249688720703],
          footprintMeters: 160,
        };
        const btn = document.createElement('button');
        btn.dataset.asset = key;
        btn.textContent = g.label;
        assetModesEl.prepend(btn);
      }
    }
  } catch {
    // ignore optional discovery
  }

  const viewer = await Viewer.create('stage', {
    width: innerWidth,
    height: innerHeight,
    pixelRatio: devicePixelRatio,
    clearColor: [0.11, 0.17, 0.27, 1],
    globe: showGlobe ? { show: true, baseColor: [0.13, 0.16, 0.2, 1] } : false,
    camera: {
      view: initialCameraView,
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
    antiAliasingConfiguration: { mode: params.get('taa') === '0' ? 'off' : 'taa' },
    ...(enableCache
      ? {
          resourceCache: {
            applicationId: 'mapzeta-nanite-pbr-4k-demo-v2',
            partitionId: 'default',
            enabled: true,
            ttlMs: 86400000,
            maxBytes: 2 * 1024 * 1024 * 1024,
            maxEntries: 65536,
            maxEntryBytes: 96 << 20,
          },
        }
      : {}),
  });

  const policyCache = new Map();
  function getCachePolicyForConfig(targetCfg) {
    if (!enableCache) return Promise.resolve(undefined);
    let p = policyCache.get(targetCfg.policyId);
    if (!p) {
      p = viewer.scene.resourceCache
        .createCachePolicy({
          id: targetCfg.policyId,
          category: 'model',
          authPartition: 'public',
          contentRevision: 'v9',
        })
        .catch((err) => {
          policyCache.delete(targetCfg.policyId);
          throw err;
        });
      policyCache.set(targetCfg.policyId, p);
    }
    return p;
  }

  let currentModels = [];
  let firstPaintMs = 0;
  let streamWatchStartMs = 0;
  let streamSettledMs = null;
  let streamSawInFlight = false;
  let reloadSeq = 0;
  let prevFrame;
  let prevTime;
  const fmt = new Intl.NumberFormat('zh-CN');
  let hudInFlight = false;
  let lastMatRowsHtml = '';
  const svtCanvases = new Map();
  let lastInFlightHtml = '';
  let lastRecentHtml = '';
  let lastGdPrimHtml = '';
  let lastGdRecentHtml = '';
  const dlSparkCtx = dlSparkCanvas.getContext('2d');
  let peakMainHeapBytes = 0;
  let cacheBaselineMisses = 0;
  let cacheBaselineHits = 0;

  let motionMode = 'still';
  let motionRevision = 0;
  let motionTimer = 0;

  function stopMotion() {
    motionRevision++;
    clearTimeout(motionTimer);
    motionMode = 'still';
    for (const btn of document.querySelectorAll('#motionModes button')) {
      btn.classList.toggle('active', btn.dataset.motion === 'still');
    }
  }

  function startMotion(mode) {
    stopMotion();
    if (mode !== 'orbit' && mode !== 'zoom') return;
    motionMode = mode;
    for (const btn of document.querySelectorAll('#motionModes button')) {
      btn.classList.toggle('active', btn.dataset.motion === mode);
    }
    const rev = motionRevision;
    const dist = cfg.orbitDistance ?? 72;
    const ctr = cfg.orbitCenter ?? [0, 0, 10];
    const start = performance.now();
    const tick = async () => {
      if (rev !== motionRevision) return;
      const elapsed = performance.now() - start;
      const step = Math.round(elapsed / 50);
      const wave = Math.sin((2 * Math.PI * step) / 120);
      const r = mode === 'zoom' ? dist * (1 + 0.25 * wave) : dist;
      const a = mode === 'orbit' ? Math.PI / 4 + 0.45 * wave : Math.PI / 4;
      const eye = [
        ctr[0] + r * Math.cos(a),
        ctr[1] + r * Math.sin(a),
        ctr[2] + (dist > 150 ? 0 : dist * 0.28),
      ];
      try {
        await viewer.camera.setView({ ...enuPose(eye, ctr), interactive: true });
      } catch {
        return;
      }
      if (rev !== motionRevision) return;
      const next = Math.max(step + 1, Math.ceil((performance.now() - start) / 50));
      motionTimer = setTimeout(() => void tick(), Math.max(0, start + next * 50 - performance.now()));
    };
    void tick();
  }

  for (const btn of document.querySelectorAll('#motionModes button')) {
    btn.addEventListener('click', () => startMotion(btn.dataset.motion));
  }

  async function setPose(name) {
    stopMotion();
    const view = poseMap.get(name);
    if (!view) return;
    for (const btn of document.querySelectorAll('#poses button')) {
      btn.classList.toggle('active', btn.dataset.pose === name);
    }
    streamWatchStartMs = performance.now();
    streamSettledMs = null;
    streamSawInFlight = false;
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

  let activeDestroyPromise = Promise.resolve();

  async function destroyActiveModels() {
    const prev = activeDestroyPromise;
    const run = prev.then(async () => {
      const oldList = currentModels;
      currentModels = [];
      if (oldList.length === 0) return;
      await Promise.all(oldList.map((m) => m.destroy().catch(() => {})));
    });
    activeDestroyPromise = run;
    await run;
  }

  function buildPlacementOffsets(count, spacing) {
    if (count <= 1) return [[0, 0]];
    if (count === 2)
      return [
        [-spacing * 0.5, 0],
        [spacing * 0.5, 0],
      ];
    const cols = Math.ceil(Math.sqrt(count));
    const rows = Math.ceil(count / cols);
    const out = [];
    for (let i = 0; i < count; i++) {
      const c = i % cols;
      const r = Math.floor(i / cols);
      out.push([(c - (cols - 1) * 0.5) * spacing, (r - (rows - 1) * 0.5) * spacing]);
    }
    return out;
  }

  async function reloadModel({ clearCache = false, clearMinimaps = false } = {}) {
    const seq = ++reloadSeq;
    syncModeUi();
    clearReplayBtn.disabled = true;
    try {
      await destroyActiveModels();
      if (seq !== reloadSeq) return;

      if (clearMinimaps) {
        svtCanvases.clear();
        svtMinimapGrid.innerHTML = '';
      }

      if (clearCache) {
        statusEl.textContent = '清空缓存并原地重播（零刷页 / 保持视角与 UI）...';
        await Promise.all([
          enableCache ? viewer.scene.resourceCache.clear().catch(() => {}) : Promise.resolve(),
          fetch('/__reset_stats', { cache: 'no-store' })
            .then((r) => r.text())
            .catch(() => {}),
        ]);
      } else {
        const activeList = getActiveConfigs();
        statusEl.textContent =
          activeList.length > 1
            ? `原地加载多组模型 (${activeList.map((c) => c.id).join(' + ')})...`
            : cfg.kind === 'mznGroup'
              ? `原地加载 ${cfg.dirName} (${selectedSections.size} 段 × ${groupCopies} 组)...`
              : `原地切换加载 (${cfg.maxDim >= 8192 ? '8K' : '4K'} · ${svtEnabled ? 'SVT' : '整层Mip'} × ${codec.toUpperCase()})...`;
      }
      if (seq !== reloadSeq) return;

      peakMainHeapBytes = 0;
      lastMatRowsHtml = '';
      lastInFlightHtml = '';
      lastRecentHtml = '';
      lastGdPrimHtml = '';
      lastGdRecentHtml = '';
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

      const activeList = getActiveConfigs();
      const coalesceTargetBytes = geomMode === 'stream128' ? 128 * 1024 : 256 * 1024;
      const spacing = activeList.some((c) => c.kind === 'mznGroup') ? 160 : 70;

      // Expand active model groups (and optional multi-copy grid for MZN groups) into concrete add specs.
      const groupSlots = [];
      for (const itemCfg of activeList) {
        const copies = itemCfg.kind === 'mznGroup' ? groupCopies : 1;
        for (let copyIdx = 0; copyIdx < copies; copyIdx++) {
          groupSlots.push({ itemCfg, copyIdx });
        }
      }
      const offsets = buildPlacementOffsets(groupSlots.length, spacing);

      const t0 = performance.now();
      streamWatchStartMs = t0;
      streamSettledMs = null;
      streamSawInFlight = false;

      const modelTasks = [];
      let completedSections = 0;
      let totalSectionCount = 0;

      for (let slotIdx = 0; slotIdx < groupSlots.length; slotIdx++) {
        const { itemCfg } = groupSlots[slotIdx];
        const [ox, oy] = offsets[slotIdx];
        const slotMatrix = translatedEnu(ox, oy, 0);
        const cachePolicy = await getCachePolicyForConfig(itemCfg);
        if (seq !== reloadSeq) return;

        if (itemCfg.kind === 'mznGroup') {
          const activeSecs = itemCfg.sections.filter((s) => selectedSections.has(s.id));
          totalSectionCount += activeSecs.length;
          for (const sec of activeSecs) {
            modelTasks.push(async () => {
              const m = await viewer.scene.models.add({
                type: 'mzn',
                url: sec.url,
                modelMatrix: slotMatrix,
                scale: itemCfg.scale,
                ...(cachePolicy === undefined ? {} : { cache: cachePolicy }),
                mzn: { coalesceTargetBytes },
                materialPhysics: { translucent: 'glass', opaque: 'reinforcedConcrete' },
              });
              if (seq !== reloadSeq) {
                await m.destroy().catch(() => {});
                return null;
              }
              currentModels.push(m);
              await m.readyPromise;
              completedSections++;
              if (seq === reloadSeq && totalSectionCount > 1) {
                statusEl.textContent = `加载进度 ${completedSections}/${totalSectionCount} 段 (${Math.round(performance.now() - t0)} ms)...`;
              }
              return m;
            });
          }
        } else {
          totalSectionCount += 1;
          const geomStreamUrl =
            geomMode === 'stream128'
              ? (itemCfg.geometryStreamUrl128 ?? itemCfg.geometryStreamUrl)
              : geomMode === 'stream'
                ? itemCfg.geometryStreamUrl
                : undefined;
          modelTasks.push(async () => {
            const m = await viewer.scene.models.add({
              type: 'nanitePbr',
              url: itemCfg.gltfUrl,
              modelMatrix: slotMatrix,
              scale: itemCfg.scale,
              ...(cachePolicy === undefined ? {} : { cache: cachePolicy }),
              nanitePbr: {
                textureManifestUrl: itemCfg.manifestUrl,
                ...(geomStreamUrl ? { geometryStreamUrl: geomStreamUrl, coalesceTargetBytes } : {}),
                preferCompressedTextures: codec === 'bc7',
                ntcMode,
                svtEnabled,
                svtHeatmapOverlay,
                svtTailDimension: svtTailDim,
                streaming,
                initialMaxDimension: 256,
                targetMaxDimension: itemCfg.maxDim,
                lodBias: 0,
              },
            });
            if (seq !== reloadSeq) {
              await m.destroy().catch(() => {});
              return null;
            }
            currentModels.push(m);
            await m.readyPromise;
            completedSections++;
            return m;
          });
        }
      }

      await Promise.all(modelTasks.map((fn) => fn()));
      if (seq !== reloadSeq) return;

      firstPaintMs = Math.round(performance.now() - t0);
      if (hasAnyMznGroup() && !hasAnyPbrAsset()) {
        statusEl.textContent = `MZN v1 多段挂载完成 (${firstPaintMs} ms · ${totalSectionCount} 个模型 · ${coalesceTargetBytes / 1024}K Range 聚合) · 点击任意构件可拾取`;
      } else if (activeList.length > 1) {
        statusEl.textContent = `多组模型同屏就绪 (${firstPaintMs} ms · ${totalSectionCount} 个模型实例)`;
      } else {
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
      }
      if (window.__nanitePbrDemo) {
        window.__nanitePbrDemo.model = currentModels[0] ?? null;
        window.__nanitePbrDemo.models = currentModels;
        window.__nanitePbrDemo.firstPaintMs = firstPaintMs;
      }
      if (geomVisMode !== 'lit' || geomWireframe || geomStreamPaused) {
        await viewer.configureNaniteGeometry({
          visMode: geomVisMode,
          wireframe: geomWireframe,
          streamPaused: geomStreamPaused,
        });
      }
      void refreshHud();
    } finally {
      if (seq === reloadSeq) {
        clearReplayBtn.disabled = false;
      }
    }
  }

  async function switchAsset(nextAsset, { keepCamera = false } = {}) {
    if (!ASSET_CONFIGS[nextAsset]) return;
    stopMotion();
    if (multiGroupOverlay) {
      if (selectedAssets.has(nextAsset)) {
        if (selectedAssets.size === 1) return;
        selectedAssets.delete(nextAsset);
        if (asset === nextAsset) {
          asset = [...selectedAssets][0];
        }
      } else {
        selectedAssets.add(nextAsset);
        asset = nextAsset;
      }
      cfg = ASSET_CONFIGS[asset];
      rebuildPoseButtons(cfg.poses[0].id);
      if (!keepCamera) {
        await viewer.camera.setView(cfg.poses[0].view);
      }
      await reloadModel({ clearCache: false, clearMinimaps: true });
      return;
    }

    if (nextAsset === asset && selectedAssets.size === 1) return;
    selectedAssets = new Set([nextAsset]);
    asset = nextAsset;
    cfg = ASSET_CONFIGS[asset];
    if (cfg.kind === 'mznGroup' && geomMode === 'static') {
      geomMode = 'stream';
    }
    rebuildPoseButtons(cfg.poses[0].id);
    if (!keepCamera) {
      await viewer.camera.setView(cfg.poses[0].view);
    }
    await reloadModel({ clearCache: false, clearMinimaps: true });
  }

  assetModesEl.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-asset]');
    if (!btn) return;
    void switchAsset(btn.dataset.asset);
  });

  multiGroupBtn.addEventListener('click', () => {
    multiGroupOverlay = !multiGroupOverlay;
    if (!multiGroupOverlay && selectedAssets.size > 1) {
      selectedAssets = new Set([asset]);
      void reloadModel({ clearCache: false, clearMinimaps: true });
    } else {
      syncModeUi();
    }
  });

  mznSectionPillsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-sec]');
    if (!btn) return;
    const sec = btn.dataset.sec;
    if (selectedSections.has(sec)) {
      if (selectedSections.size === 1) return;
      selectedSections.delete(sec);
    } else {
      selectedSections.add(sec);
    }
    void reloadModel({ clearCache: false });
  });

  for (const btn of document.querySelectorAll('#mznSectionPresets button')) {
    btn.addEventListener('click', () => {
      const p = btn.dataset.secPreset;
      if (p === 'all') selectedSections = new Set(CHINA_ZUN_SECTIONS);
      else if (p === 'lower3') selectedSections = new Set(['bottom', '01', '02']);
      else if (p === 'single01') selectedSections = new Set(['01']);
      void reloadModel({ clearCache: false });
    });
  }

  for (const btn of document.querySelectorAll('#mznCopyModes button')) {
    btn.addEventListener('click', () => {
      const nextCopies = Number(btn.dataset.copies);
      if (!nextCopies || nextCopies === groupCopies) return;
      groupCopies = nextCopies;
      void reloadModel({ clearCache: false });
    });
  }

  // Click-to-pick on canvas (helpful for multi-section BIM inspection).
  let pointerDown;
  let pickSeq = 0;
  viewer.canvas.addEventListener('pointerdown', (event) => {
    pointerDown = { x: event.clientX, y: event.clientY };
  });
  viewer.canvas.addEventListener('click', async (event) => {
    if (pointerDown && Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y) > 5) {
      return;
    }
    const seq = ++pickSeq;
    const rect = viewer.canvas.getBoundingClientRect();
    try {
      const hit = await viewer.scene.pick({ x: event.clientX - rect.left, y: event.clientY - rect.top });
      if (seq !== pickSeq || !hit) return;
      const parts = [
        `模型 ${hit.modelId}`,
        hit.component === undefined ? undefined : `构件 ${hit.component}`,
        hit.featureId === undefined ? undefined : `Feature ${hit.featureId}`,
        hit.sourceMesh === undefined ? undefined : `Mesh ${hit.sourceMesh}`,
      ].filter(Boolean);
      if (parts.length > 0) {
        statusEl.textContent = `拾取命中：${parts.join(' · ')}`;
      }
    } catch {
      // ignore pick errors during reload
    }
  });

  async function setGeomMode(nextMode) {
    if (
      (nextMode !== 'stream' && nextMode !== 'stream128' && nextMode !== 'static') ||
      nextMode === geomMode
    ) {
      return;
    }
    geomMode = nextMode;
    await reloadModel({ clearCache: false });
  }

  for (const btn of document.querySelectorAll('#geomModes button')) {
    btn.addEventListener('click', () => {
      void setGeomMode(btn.dataset.geom);
    });
  }

  async function applyGeometryDebug(opts = {}) {
    if (opts.visMode !== undefined) geomVisMode = opts.visMode;
    if (opts.wireframe !== undefined) geomWireframe = opts.wireframe;
    if (opts.streamPaused !== undefined) geomStreamPaused = opts.streamPaused;
    if (opts.evictDetailPages) {
      streamWatchStartMs = performance.now();
      streamSettledMs = null;
      streamSawInFlight = false;
    }
    syncModeUi();
    await viewer.configureNaniteGeometry({
      visMode: geomVisMode,
      wireframe: geomWireframe,
      streamPaused: geomStreamPaused,
      ...(opts.evictDetailPages ? { evictDetailPages: true } : {}),
    });
    void refreshHud();
  }

  for (const btn of document.querySelectorAll('#geomVisModes button')) {
    btn.addEventListener('click', () => {
      void applyGeometryDebug({ visMode: btn.dataset.gvis });
    });
  }
  geomWireBtn.addEventListener('click', () => {
    void applyGeometryDebug({ wireframe: !geomWireframe });
  });
  geomPauseBtn.addEventListener('click', () => {
    void applyGeometryDebug({ streamPaused: !geomStreamPaused });
  });
  geomEvictBtn.addEventListener('click', () => {
    void applyGeometryDebug({ evictDetailPages: true });
  });
  geomWinBtn.addEventListener('click', () => {
    geomWindowVisible = !geomWindowVisible;
    syncModeUi();
  });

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
                item.elapsedMs >= 1000 ? `${(item.elapsedMs / 1000).toFixed(1)}s` : `${item.elapsedMs}ms`;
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
    const pbrRef = getPrimaryPbrConfig();
    const use64 = typeof mat.grid64 === 'string' && mat.grid64.length === 4096;
    const gridDim = use64 ? 64 : 32;
    const canvasDim = gridDim * 2;
    let entry = svtCanvases.get(mat.name);
    if (!entry || entry.gridDim !== gridDim) {
      const card = document.createElement('div');
      card.className = 'svt-mm-card';
      const canvas = document.createElement('canvas');
      canvas.width = canvasDim;
      canvas.height = canvasDim;
      const lbl = document.createElement('div');
      lbl.className = 'svt-mm-lbl';
      const shortName = mat.name.replace(pbrRef.stripPrefix, '');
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

  function buildAggregatedGeometryPrimHtml(primitives, stripPrefix) {
    // Group large multi-model BIM scenes (> 32 meshes) by material name so DOM stays tiny and live.
    const byMat = new Map();
    const activePrims = [];
    for (const p of primitives) {
      const matName = (p.materialName || '默认材质').replace(stripPrefix, '');
      let rec = byMat.get(matName);
      if (!rec) {
        rec = { name: matName, meshes: 0, resDet: 0, totDet: 0, inFlight: 0, rootTris: 0, srcTris: 0 };
        byMat.set(matName, rec);
      }
      rec.meshes++;
      rec.resDet += Math.max(0, (p.residentCount ?? 1) - 1);
      rec.totDet += Math.max(0, (p.pageCount ?? 1) - 1);
      rec.rootTris += p.rootTriangles ?? 0;
      rec.srcTris += p.sourceTriangles ?? 0;
      let primInFlight = 0;
      for (let i = 0; i < p.pageStates.length; i++) {
        if (p.pageStates[i] === 1) primInFlight++;
      }
      rec.inFlight += primInFlight;
      if (primInFlight > 0 && activePrims.length < 6) {
        activePrims.push({ p, matName, primInFlight });
      }
    }
    const rows = [...byMat.values()].sort(
      (a, b) => b.resDet + b.inFlight - (a.resDet + a.inFlight) || b.totDet - a.totDet
    );
    let html = rows
      .map((r) => {
        const isGlass = r.name.includes('玻璃') || /glass/i.test(r.name);
        const pct = r.totDet > 0 ? Math.min(100, (r.resDet / r.totDet) * 100) : 100;
        const infPart = r.inFlight > 0 ? ` <span class="warn">· ${r.inFlight}⟳</span>` : '';
        return `<div class="gd-prim-row"><div class="gd-prim-head"><span>${r.name} <span class="dim">(${r.meshes}网)</span></span><span class="${isGlass ? 'purple' : 'cyan'}">细节 ${r.resDet}/${r.totDet} 页${infPart}</span></div><div class="gd-mat-bar"><div class="gd-mat-bar-fill${isGlass ? ' glass' : ''}" style="width:${Math.max(r.resDet > 0 ? 3 : 0, pct).toFixed(1)}%"></div></div></div>`;
      })
      .join('');
    if (activePrims.length > 0) {
      html += activePrims
        .map(
          ({ p, matName, primInFlight }) =>
            `<div class="dl-item inflight"><span class="dl-name"><span class="dl-tag run">拉页</span>${matName} (${p.key})</span><span class="dl-meta">${p.residentCount}/${p.pageCount} 页 · ${primInFlight}在途</span></div>`
        )
        .join('');
    }
    return html;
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

      const gs = snap.gpu?.naniteGeometryStream;
      if (gs) {
        if (gs.inFlightPages > 0) {
          streamSawInFlight = true;
          streamSettledMs = null;
        } else if (streamSawInFlight && streamSettledMs === null && streamWatchStartMs > 0) {
          streamSettledMs = Math.round(performance.now() - streamWatchStartMs);
        }
      }

      const settleStr =
        gs && gs.inFlightPages > 0
          ? `流式拉取中 (${gs.inFlightPages}页)`
          : streamSettledMs !== null
            ? `流式收敛 ${streamSettledMs} ms`
            : '就绪';
      perfSummaryEl.textContent = `${fpsStr} FPS · 挂载 ${firstPaintMs} ms · ${settleStr}`;
      perfSummaryEl.className = gs && gs.inFlightPages > 0 ? 'warn' : 'ok';

      const td = snap.gpu?.naniteTextures;
      const pbrRef = getPrimaryPbrConfig();
      if (td && hasAnyPbrAsset()) {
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
        const refWholeMb = td.svt?.poolFormat === 'bc7-bc5' ? pbrRef.wholeBc7Mb : pbrRef.wholeRgba8Mb;
        const svtSavePct = refWholeMb > 0 ? Math.max(0, Math.round((1 - vramMb / refWholeMb) * 100)) : 0;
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
            return `<tr><td>${m.name.replace(pbrRef.stripPrefix, '')}</td><td>${reqLabel}</td><td><span class="${resClass}">${
              m.residentDimension
            }px</span> → ${m.targetDimension}px</td><td>${stateHtml}</td></tr>`;
          })
          .join('');
        if (nextRowsHtml !== lastMatRowsHtml) {
          matRowsEl.innerHTML = nextRowsHtml;
          lastMatRowsHtml = nextRowsHtml;
        }
      }

      const GVIS_LABELS = {
        lit: '正常 PBR',
        clusters: 'Clusters 簇',
        triangles: 'Triangles 面',
        lod: 'LOD 热力',
        pages: 'Pages 分页',
      };
      const PAGE_STATE_LABEL = {
        0: '未下载',
        1: 'Range 下载中',
        2: '常驻热页 (当前可见)',
        3: '池中缓存 (冷页)',
        4: 'Page 0 常驻粗根',
        5: '淘汰冷却中',
      };
      const d = snap.gpu?.naniteDraws;
      if (d) {
        drawStatsEl.textContent = `不透明 ${fmt.format(d.opaqueDrawnClusters)}簇/${fmt.format(
          d.opaqueDrawnTriangles
        )}面 · 玻璃 ${fmt.format(d.glassDrawnClusters ?? 0)}簇/${fmt.format(d.glassDrawnTriangles)}面`;
      }
      if (gs && gs.streamingPrimitives > 0) {
        const dlPart = formatBytesCompact(gs.downloadedGeometryBytes);
        const totalPart = formatBytesCompact(gs.totalPageBytes);
        const inflightPart = gs.inFlightPages > 0 ? ` · 流式拉取 ${gs.inFlightPages}⟳` : '';
        const pausedPart = gs.streamPaused ? ' · 已暂停' : '';
        geomStreamStatsEl.textContent = `${gs.streamingModels ?? currentModels.length}模 · 常驻 ${gs.residentPages}/${gs.totalPages} 页 (${gs.maxLevels}级 · 根${gs.rootPages}) · 已下 ${dlPart}/${totalPart} · +${gs.pageLoads}/-${gs.pageEvictions}${inflightPart}${pausedPart}`;
        geomStreamStatsEl.className = gs.inFlightPages > 0 || gs.streamPaused ? 'warn' : 'cyan';
      } else {
        geomStreamStatsEl.textContent = '单页全量常驻 (静态 glTF 簇)';
        geomStreamStatsEl.className = 'dim';
      }

      if (gs && geomWindowVisible) {
        gdLiveDot.classList.toggle('active', gs.inFlightPages > 0);
        const drawnTris = (d?.opaqueDrawnTriangles ?? 0) + (d?.glassDrawnTriangles ?? 0);
        const srcTris = gs.sourceTriangles > 0 ? gs.sourceTriangles : drawnTris;
        const pct = srcTris > 0 ? Math.min(100, (drawnTris / srcTris) * 100) : 0;
        const savedPct = Math.max(0, 100 - pct);
        gdTriLabelEl.textContent =
          gs.sourceTriangles > 0
            ? `实绘 ${fmt.format(drawnTris)} / 全量 ${fmt.format(srcTris)} 面`
            : `实绘 ${fmt.format(drawnTris)} 面 (单页静态)`;
        gdTriPctEl.textContent = gs.sourceTriangles > 0 ? `缩减 ${savedPct.toFixed(1)}%` : '无多级裁剪';
        gdTriBarEl.style.width = `${Math.max(2, pct).toFixed(1)}%`;

        const poolUsedMb = (gs.poolUsedBytes / 1048576).toFixed(1);
        const poolBackMb = (gs.poolBackingBytes / 1048576).toFixed(1);
        gdKpiPoolEl.textContent = `${poolUsedMb}/${poolBackMb} MiB (${gs.poolUsedChunks}块)`;
        gdKpiPagesEl.textContent =
          gs.totalPages > 0 ? `${gs.residentPages}/${gs.totalPages} 页 · ${gs.maxLevels}级` : '静态单页';
        gdKpiBytesEl.textContent =
          gs.totalPageBytes > 0
            ? `${formatBytesCompact(gs.downloadedGeometryBytes)} / ${formatBytesCompact(gs.totalPageBytes)}`
            : '全量加载';
        const modeTxt = `${GVIS_LABELS[gs.visMode] ?? gs.visMode}${gs.wireframe ? '+线' : ''}`;
        gdKpiModeEl.textContent = `${modeTxt} · +${gs.pageLoads}/-${gs.pageEvictions}`;
        gdTransferSummaryEl.textContent = `网 ${gs.networkPageFetches} · 缓存 ${gs.cachedPageHits}${
          gs.inFlightPages > 0 ? ` · ${gs.inFlightPages}并发` : ''
        }`;

        const primHtml =
          gs.primitives.length === 0
            ? '<div class="dl-empty">当前为单页全量 glTF 簇模式（切换到“MZN v1 流式”可查看实时页表）</div>'
            : gs.primitives.length > 32
              ? buildAggregatedGeometryPrimHtml(gs.primitives, cfg.stripPrefix)
              : gs.primitives
                  .map((p) => {
                    const shortMat = p.materialName.replace(cfg.stripPrefix, '');
                    let cells = '';
                    for (let i = 0; i < p.pageStates.length; i++) {
                      const st = p.pageStates[i];
                      const pm = p.pageMeta[i];
                      const tip = pm
                        ? `${shortMat} (${p.key}) · Page #${pm.pageIndex} · LOD ${pm.lodMin}..${pm.lodMax} · ${pm.clusterCount}簇/${fmt.format(pm.triangleCount)}面 · ${formatBytesCompact(pm.byteLength)} · ${PAGE_STATE_LABEL[st] ?? ''}`
                        : `Page #${i}`;
                      cells += `<span class="gd-cell s${st}" title="${tip}"></span>`;
                    }
                    return `<div class="gd-prim-row"><div class="gd-prim-head"><span>${shortMat} <span class="dim">(${p.levelCount}级)</span></span><span class="cyan">${p.residentCount}/${p.pageCount} 页 · 根${fmt.format(p.rootTriangles)}→${fmt.format(p.sourceTriangles)}面</span></div><div class="gd-cells">${cells}</div></div>`;
                  })
                  .join('');
        if (primHtml !== lastGdPrimHtml) {
          gdPrimListEl.innerHTML = primHtml;
          lastGdPrimHtml = primHtml;
        }

        const gdRecHtml =
          gs.recentTransfers.length === 0
            ? '<div class="dl-empty">当前仅加载 Page 0 粗根（推近视角查看按需 Range 拉取）</div>'
            : gs.recentTransfers
                .slice(0, 8)
                .map((tr) => {
                  const tagCls = tr.fromCache ? 'cache' : 'net';
                  const tagTxt = tr.fromCache ? 'OPFS' : '网络';
                  const shortMat = tr.label.replace(cfg.stripPrefix, '');
                  const meta = tr.ok ? `${formatBytesCompact(tr.bytes)} · ${tr.durationMs}ms` : '失败/取消';
                  return `<div class="dl-item"><span class="dl-name"><span class="dl-tag ${tagCls}">${tagTxt}</span>${shortMat} P#${tr.pageIndex} (L${tr.lodMin}..${tr.lodMax})</span><span class="dl-meta">${meta}</span></div>`;
                })
                .join('');
        if (gdRecHtml !== lastGdRecentHtml) {
          gdRecentListEl.innerHTML = gdRecHtml;
          lastGdRecentHtml = gdRecHtml;
        }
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
  window.addEventListener('beforeunload', () => {
    stopMotion();
    clearInterval(timer);
  });

  await reloadModel({ clearCache: false });

  window.__nanitePbrDemo = {
    viewer,
    model: currentModels[0] ?? null,
    models: currentModels,
    firstPaintMs,
    setPose,
    switchAsset,
    setGeomMode,
    configureGeometry: applyGeometryDebug,
    reloadModel,
    setSections: async (list) => {
      selectedSections = new Set(list.filter((s) => CHINA_ZUN_SECTIONS.includes(s)));
      if (selectedSections.size === 0) selectedSections = new Set(CHINA_ZUN_SECTIONS);
      await reloadModel({ clearCache: false });
    },
    setCopies: async (n) => {
      groupCopies = n === 2 || n === 4 ? n : 1;
      await reloadModel({ clearCache: false });
    },
    toggleMultiOverlay: async (enabled) => {
      multiGroupOverlay = Boolean(enabled);
      if (!multiGroupOverlay && selectedAssets.size > 1) {
        selectedAssets = new Set([asset]);
        await reloadModel({ clearCache: false, clearMinimaps: true });
      } else {
        syncModeUi();
      }
    },
    configureSvt: (opts) => viewer.configureNaniteSvt(opts),
    inspect: () => viewer.inspect({ naniteDraws: true, naniteTextures: true }),
    inspectCache: () => viewer.scene.resourceCache.getStats(),
  };
}

main().catch((err) => {
  statusEl.textContent = '启动失败: ' + String(err);
  console.error(err);
});
