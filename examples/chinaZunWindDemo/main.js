import {
  Cartesian3,
  Matrix4,
  Transforms,
  Viewer,
  getTornadoEfRating,
} from '/mapzeta.js';

const EARTH_GRAVITY = 9.81;

const statusEl = document.querySelector('#status');
const fpsBadge = document.querySelector('#fpsBadge');
const gpuBadge = document.querySelector('#gpuBadge');
const windModePill = document.querySelector('#windModePill');
const windStateSub = document.querySelector('#windStateSub');
const statCfdSlice = document.querySelector('#statCfdSlice');
const statDispatches = document.querySelector('#statDispatches');
const statInnerOrigin = document.querySelector('#statInnerOrigin');
const statPeeled = document.querySelector('#statPeeled');
const statShards = document.querySelector('#statShards');
const statDestructState = document.querySelector('#statDestructState');
const legendRangeText = document.querySelector('#legendRangeText');
const tickLow = document.querySelector('#tickLow');
const tickMid = document.querySelector('#tickMid');
const tickHigh = document.querySelector('#tickHigh');
const modeHint = document.querySelector('#modeHint');
const vortexEfBadge = document.querySelector('#vortexEfBadge');
const lblSliceOffset = document.querySelector('#lblSliceOffset');

const modeButtons = Array.from(document.querySelectorAll('[data-wind-mode]'));
const vortexEfButtons = Array.from(document.querySelectorAll('[data-vortex-ef]'));
const sliceAxisButtons = Array.from(document.querySelectorAll('[data-slice-axis]'));
const camButtons = Array.from(document.querySelectorAll('[data-cam]'));

const chkStreetObstacles = document.querySelector('#chkStreetObstacles');
const rAmbientSpeed = document.querySelector('#rAmbientSpeed');
const vAmbientSpeed = document.querySelector('#vAmbientSpeed');
const rHeading = document.querySelector('#rHeading');
const vHeading = document.querySelector('#vHeading');
const rGust = document.querySelector('#rGust');
const vGust = document.querySelector('#vGust');
const chkVortex = document.querySelector('#chkVortex');
const rVortexSpeed = document.querySelector('#rVortexSpeed');
const vVortexSpeed = document.querySelector('#vVortexSpeed');
const rCenterX = document.querySelector('#rCenterX');
const vCenterX = document.querySelector('#vCenterX');
const rCenterY = document.querySelector('#rCenterY');
const vCenterY = document.querySelector('#vCenterY');
const rCoreRadius = document.querySelector('#rCoreRadius');
const vCoreRadius = document.querySelector('#vCoreRadius');

const chkSlice = document.querySelector('#chkSlice');
const rSliceOffset = document.querySelector('#rSliceOffset');
const vSliceOffset = document.querySelector('#vSliceOffset');
const rSliceOpacity = document.querySelector('#rSliceOpacity');
const vSliceOpacity = document.querySelector('#vSliceOpacity');

const chkStreamlines = document.querySelector('#chkStreamlines');
const rStreamCount = document.querySelector('#rStreamCount');
const vStreamCount = document.querySelector('#vStreamCount');
const rStreamWidth = document.querySelector('#rStreamWidth');
const vStreamWidth = document.querySelector('#vStreamWidth');
const rMinSpeed = document.querySelector('#rMinSpeed');
const vMinSpeed = document.querySelector('#vMinSpeed');
const rMaxSpeed = document.querySelector('#rMaxSpeed');
const vMaxSpeed = document.querySelector('#vMaxSpeed');

const selGlassPreset = document.querySelector('#selGlassPreset');
const btnToggleDestruction = document.querySelector('#btnToggleDestruction');
const btnClearDestruction = document.querySelector('#btnClearDestruction');
const btnResetWindPos = document.querySelector('#btnResetWindPos');
const btnResetTrails = document.querySelector('#btnResetTrails');
const btnNavMain = document.querySelector('#btnNavMain');
const btnNavTornado = document.querySelector('#btnNavTornado');

const setStatus = (msg) => {
  statusEl.textContent = msg;
};

function headingCompass(deg) {
  const dirs = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'];
  const idx = Math.round((((deg % 360) + 360) % 360) / 45) % 8;
  return `${Math.round(deg)}° (${dirs[idx]})`;
}

// 528m China Zun stepped OBBs matching the real tapered tower geometry (+ optional neighboring street canyon buildings).
function buildObstacles(includeStreetBuildings) {
  const list = [
    // China Zun base (0..110m)
    { centerEnuM: [0, 0, 55], halfExtentsM: [38, 38, 55], yawRad: 0 },
    // China Zun waist (105..425m)
    { centerEnuM: [0, 0, 265], halfExtentsM: [28, 28, 160], yawRad: 0 },
    // China Zun crown (424..528m)
    { centerEnuM: [0, 0, 476], halfExtentsM: [34, 34, 52], yawRad: 0 },
  ];
  if (includeStreetBuildings) {
    // North neighbor forming a ~20m Venturi street canyon with China Zun
    list.push({ centerEnuM: [0, 86, 80], halfExtentsM: [34, 28, 80], yawRad: 0 });
    // Low 15m west podium (demonstrates open-air flow restoration above z=15m in urban-2d)
    list.push({ centerEnuM: [-115, 0, 7.5], halfExtentsM: [30, 36, 7.5], yawRad: 0 });
  }
  return list;
}

async function main() {
  const buildingOrigin = Cartesian3.fromDegrees(116.459, 39.912, 0);
  const originEcef = [buildingOrigin.x, buildingOrigin.y, buildingOrigin.z];
  const enu = Transforms.eastNorthUpToFixedFrame(buildingOrigin);
  const up = Matrix4.multiplyByPointAsVector(enu, Cartesian3.UNIT_Z, new Cartesian3());

  const makeView = (east, north, height, targetX, targetY, targetZ) => {
    const dest = Matrix4.multiplyByPoint(enu, new Cartesian3(east, north, height), new Cartesian3());
    const target = Matrix4.multiplyByPoint(enu, new Cartesian3(targetX, targetY, targetZ), new Cartesian3());
    const direction = Cartesian3.normalize(
      Cartesian3.subtract(target, dest, new Cartesian3()),
      new Cartesian3()
    );
    return { destination: dest, orientation: { direction, up } };
  };

  const views = {
    overview: () => makeView(760, -760, 340, 0, 0, 240),
    topdown: () => makeView(40, -240, 920, 0, 10, 40),
    side: () => makeView(35, -1040, 315, 25, 0, 275),
    ground: () => makeView(-280, -240, 62, 0, 20, 45),
  };

  const params = new URLSearchParams(location.search);
  const initialMode =
    params.get('mode') === 'urban-2d' || params.get('mode') === 'off'
      ? params.get('mode')
      : 'disaster-clipmap-3d';

  const state = {
    mode: initialMode,
    includeStreetBuildings: params.get('street') !== '0',
    ambientSpeed: Number(params.get('ambient') ?? (initialMode === 'urban-2d' ? 22 : 28)),
    headingDeg: Number(params.get('heading') ?? 90),
    gustMps: 3,
    vortexEnabled: params.get('vortex') !== '0' && initialMode !== 'urban-2d',
    vortexSpeed: Number(params.get('vortexSpeed') ?? 85),
    centerX: Number(params.get('cx') ?? 0),
    centerY: Number(params.get('cy') ?? 0),
    coreRadius: 44,
    sliceEnabled: params.get('slice') !== '0',
    sliceAxis: params.get('axis') === 'xz' || params.get('axis') === 'yz' ? params.get('axis') : 'xy',
    sliceOffset: Number(params.get('offset') ?? (params.get('axis') === 'xz' ? 0 : 22)),
    sliceOpacity: 0.62,
    streamlinesEnabled: params.get('streamlines') !== '0',
    streamlineCount: 2048,
    streamlineWidth: 1.1,
    minSpeedMps: initialMode === 'urban-2d' ? 4 : 8,
    maxSpeedMps: initialMode === 'urban-2d' ? 45 : 88,
    glassPreset: 'glass',
  };

  const viewer = await Viewer.create('stage', {
    width: innerWidth,
    height: innerHeight,
    pixelRatio: devicePixelRatio,
    clearColor: [0.05, 0.09, 0.16, 1],
    globe: { show: true, baseColor: [0.09, 0.12, 0.17, 1] },
    camera: { view: views.overview() },
    rendering: { targetFrameRate: 240, naniteIndicesPerVertex: 2 },
    hdrConfiguration: {
      enabled: true,
      pipeline: 'unreal',
      unreal: { exposure: { physicalCamera: false, compensation: 0 } },
    },
    antiAliasingConfiguration: { mode: 'taa' },
  });

  await viewer.scene.destruction.setGravity(EARTH_GRAVITY);

  const resp = await fetch('/manifest.json');
  if (!resp.ok) throw new Error(`模型清单读取失败 ${resp.status}`);
  const { models: manifestModels } = await resp.json();

  for (const { modelOptions, section } of manifestModels) {
    setStatus(`正在加载中国尊 ${section}（9 段完整 Nanite MZTT + 玻璃物理参数）…`);
    const model = await viewer.scene.models.add({
      ...modelOptions,
      materialPhysics: {
        translucent: state.glassPreset,
        opaque: 'reinforcedConcrete',
      },
    });
    await model.readyPromise;
  }

  let activeSession = null;
  let windPushTimer = 0;

  const syncUiFromState = () => {
    for (const btn of modeButtons) {
      const m = btn.dataset.windMode;
      btn.classList.toggle('active', m === state.mode && m !== 'disaster-clipmap-3d');
      btn.classList.toggle('active-disaster', m === state.mode && m === 'disaster-clipmap-3d');
    }
    for (const btn of vortexEfButtons) {
      btn.classList.toggle('active', state.vortexEnabled && Math.abs(Number(btn.dataset.vortexEf) - state.vortexSpeed) <= 3);
    }
    for (const btn of sliceAxisButtons) {
      btn.classList.toggle('active', btn.dataset.sliceAxis === state.sliceAxis);
    }

    chkStreetObstacles.checked = state.includeStreetBuildings;
    rAmbientSpeed.value = String(state.ambientSpeed);
    vAmbientSpeed.textContent = `${state.ambientSpeed} m/s`;
    rHeading.value = String(state.headingDeg);
    vHeading.textContent = headingCompass(state.headingDeg);
    rGust.value = String(state.gustMps);
    vGust.textContent = `${state.gustMps} m/s`;

    chkVortex.checked = state.vortexEnabled;
    rVortexSpeed.value = String(state.vortexSpeed);
    vVortexSpeed.textContent = `${state.vortexSpeed} m/s`;
    vortexEfBadge.textContent = state.vortexEnabled
      ? `${getTornadoEfRating(state.vortexSpeed)} · ${state.vortexSpeed} m/s`
      : '涡旋已关';
    rCenterX.value = String(state.centerX);
    vCenterX.textContent = `${state.centerX} m`;
    rCenterY.value = String(state.centerY);
    vCenterY.textContent = `${state.centerY} m`;
    rCoreRadius.value = String(state.coreRadius);
    vCoreRadius.textContent = `${state.coreRadius} m`;

    chkSlice.checked = state.sliceEnabled;
    if (state.sliceAxis === 'xy') {
      lblSliceOffset.textContent = '切片高度 Z';
      rSliceOffset.min = '2';
      rSliceOffset.max = '580';
    } else if (state.sliceAxis === 'xz') {
      lblSliceOffset.textContent = '北向偏移 Y';
      rSliceOffset.min = '-240';
      rSliceOffset.max = '240';
    } else {
      lblSliceOffset.textContent = '东向偏移 X';
      rSliceOffset.min = '-240';
      rSliceOffset.max = '240';
    }
    rSliceOffset.value = String(state.sliceOffset);
    vSliceOffset.textContent = `${state.sliceOffset} m`;
    rSliceOpacity.value = String(state.sliceOpacity);
    vSliceOpacity.textContent = `${Math.round(state.sliceOpacity * 100)}%`;

    chkStreamlines.checked = state.streamlinesEnabled;
    rStreamCount.value = String(state.streamlineCount);
    vStreamCount.textContent = `${state.streamlineCount} 条`;
    rStreamWidth.value = String(state.streamlineWidth);
    vStreamWidth.textContent = `${state.streamlineWidth.toFixed(1)} m`;
    rMinSpeed.value = String(state.minSpeedMps);
    vMinSpeed.textContent = `${state.minSpeedMps} m/s`;
    rMaxSpeed.value = String(state.maxSpeedMps);
    vMaxSpeed.textContent = `${state.maxSpeedMps} m/s`;

    const mid = Math.round(0.5 * (state.minSpeedMps + state.maxSpeedMps));
    legendRangeText.textContent = `${state.minSpeedMps} m/s → ${state.maxSpeedMps} m/s`;
    tickLow.textContent = `低速 ${state.minSpeedMps} m/s (青绿)`;
    tickMid.textContent = `中速 ${mid} m/s (金黄)`;
    tickHigh.textContent = `强风 ${state.maxSpeedMps} m/s (炽红)`;

    if (state.mode === 'off') {
      modeHint.textContent = 'Off 模式：0 显存占用、0 CFD Dispatch；所有 3D 显存已自动释放。';
    } else if (state.mode === 'urban-2d') {
      modeHint.textContent =
        'urban-2d：256×256×1 (4m 精度, 1024m 域)，收敛后自动休眠至 0 dispatch；调节 Z 高度可观察 15m 裙房顶部开阔风恢复与峡管加速。';
    } else {
      modeHint.textContent =
        'disaster-clipmap-3d：L0 64×64×80 (4×4×8m, 640m高) + L1 64×64×48 (16m, 768m高)，8 帧分片实时绕流；退出自动回收 ~45 MiB 显存。';
    }
  };

  const buildWindConfig = () => {
    const enabled = state.mode !== 'off';
    const isClipmap = state.mode === 'disaster-clipmap-3d';
    return {
      enabled,
      qualityTier: state.mode,
      anchorEcef: originEcef,
      focusEnuM: [state.centerX, state.centerY, 0],
      domainExtentM: isClipmap ? [1024, 1024, 768] : [1024, 1024, 512],
      groundOffsetM: 0,
      customWind: {
        enabled: state.ambientSpeed > 0,
        speedMps: state.ambientSpeed,
        headingDegrees: state.headingDeg,
        referenceHeightM: 10,
        ablPowerAlpha: 0.14,
        gustAmplitudeMps: state.gustMps,
        gustWavelengthM: 65,
      },
      localVortex: {
        enabled: state.vortexEnabled,
        kind: 'tornado',
        centerEnuM: [state.centerX, state.centerY, 0],
        peakTangentialMps: state.vortexEnabled ? state.vortexSpeed : 0,
        coreRadiusM: state.coreRadius,
        outerRadiusM: Math.max(240, state.coreRadius * 5.8),
        ceilingHeightM: 600,
        inflowMps: state.vortexEnabled ? Math.round(state.vortexSpeed * 0.22) : 0,
        updraftMps: state.vortexEnabled ? Math.round(state.vortexSpeed * 0.28) : 0,
        spinSign: 1,
      },
      obstacles: buildObstacles(state.includeStreetBuildings),
      visualization: {
        sliceEnabled: enabled && state.sliceEnabled,
        sliceAxis: state.sliceAxis,
        sliceOffsetM: state.sliceOffset,
        sliceOpacity: state.sliceOpacity,
        streamlinesEnabled: enabled && state.streamlinesEnabled,
        streamlineCount: state.streamlineCount,
        streamlineWidthM: state.streamlineWidth,
        minSpeedMps: state.minSpeedMps,
        maxSpeedMps: Math.max(state.minSpeedMps + 5, state.maxSpeedMps),
      },
    };
  };

  const applyWindSnapshotToHud = (snap) => {
    if (!snap) return;
    if (!snap.enabled || snap.qualityTier === 'off') {
      windModePill.textContent = 'Off (0 GPU)';
      windModePill.className = 'mode-pill';
      windStateSub.textContent = '已释放求解器显存';
      statCfdSlice.textContent = '关闭';
      statDispatches.textContent = '0';
      return;
    }
    if (snap.qualityTier === 'urban-2d') {
      windModePill.textContent = snap.solverSleeping ? 'urban-2d · 已休眠' : 'urban-2d · 求解中';
      windModePill.className = snap.solverSleeping ? 'mode-pill sleep' : 'mode-pill';
      windStateSub.textContent = `256² @ 4m · 障碍 ${snap.obstacleCount} · BG ${snap.bindGroupCreates}`;
      statCfdSlice.textContent = snap.solverSleeping ? '稳态休眠' : snap.solverReady ? '收敛中' : '编译中';
    } else {
      windModePill.textContent = 'disaster-clipmap-3d';
      windModePill.className = 'mode-pill disaster';
      windStateSub.textContent = `L0 64²×80 + L1 64²×48 · BG ${snap.bindGroupCreates}`;
      statCfdSlice.textContent = snap.solverReady ? `Slice ${snap.clipmapSliceIndex}/8` : '编译中';
    }
    statDispatches.textContent = String(snap.lastFrameDispatches);
    statInnerOrigin.textContent = `(${Math.round(snap.innerOriginEnuM[0])}, ${Math.round(snap.innerOriginEnuM[1])})`;
  };

  const pushWindNow = async (resetTrails = false) => {
    syncUiFromState();
    try {
      const snap = await viewer.scene.wind.configure(buildWindConfig());
      applyWindSnapshotToHud(snap);
      if (resetTrails && state.mode !== 'off' && state.streamlinesEnabled) {
        await viewer.scene.wind.resetStreamlines();
      }
      if (activeSession && activeSession.active) {
        const effSpeed = state.vortexEnabled ? state.vortexSpeed : Math.max(45, state.ambientSpeed * 1.4);
        await activeSession
          .update({
            windSpeed: effSpeed,
            centerOffset: [state.centerX, state.centerY],
            coreRadius: state.coreRadius,
            streamlineEnabled: false,
          })
          .catch(() => undefined);
      }
    } catch (err) {
      setStatus(`更新风场失败: ${String(err)}`);
    }
  };

  const scheduleWindPush = (resetTrails = false) => {
    syncUiFromState();
    clearTimeout(windPushTimer);
    windPushTimer = setTimeout(() => {
      void pushWindNow(resetTrails);
    }, 25);
  };

  // Mode buttons
  for (const btn of modeButtons) {
    btn.addEventListener('click', () => {
      const next = btn.dataset.windMode;
      state.mode = next;
      if (next === 'urban-2d') {
        state.vortexEnabled = false;
        state.sliceAxis = 'xy';
        state.sliceOffset = 10;
        state.minSpeedMps = 4;
        state.maxSpeedMps = 45;
        setStatus('已切换至「常态街区 urban-2d」：3D 显存自动回收，收敛后自动休眠至 0 dispatch');
      } else if (next === 'disaster-clipmap-3d') {
        state.vortexEnabled = true;
        state.minSpeedMps = 8;
        state.maxSpeedMps = 88;
        setStatus('已切换至「灾害双层 3D Clipmap」：L0 (640m 高) + L1 (768m 高) 8 帧分片实时绕流 528m 中国尊');
      } else {
        setStatus('风场已关闭：0 显存占用、0 CFD 调度');
      }
      void pushWindNow(true);
    });
  }

  chkStreetObstacles.addEventListener('change', () => {
    state.includeStreetBuildings = chkStreetObstacles.checked;
    void pushWindNow(true);
    setStatus(
      state.includeStreetBuildings
        ? '已开启中国尊 + 北侧 160m 邻楼（狭管效应）+ 西侧 15m 裙房障碍物'
        : '已切换为纯 528m 中国尊单体绕流障碍物'
    );
  });

  rAmbientSpeed.addEventListener('input', () => {
    state.ambientSpeed = Number(rAmbientSpeed.value);
    scheduleWindPush(false);
  });
  rHeading.addEventListener('input', () => {
    state.headingDeg = Number(rHeading.value);
    scheduleWindPush(false);
  });
  rGust.addEventListener('input', () => {
    state.gustMps = Number(rGust.value);
    scheduleWindPush(false);
  });

  chkVortex.addEventListener('change', () => {
    state.vortexEnabled = chkVortex.checked;
    void pushWindNow(true);
  });
  for (const btn of vortexEfButtons) {
    btn.addEventListener('click', () => {
      state.vortexEnabled = true;
      state.vortexSpeed = Number(btn.dataset.vortexEf);
      state.maxSpeedMps = Math.max(state.minSpeedMps + 15, Math.round(state.vortexSpeed * 1.05));
      void pushWindNow(false);
    });
  }
  rVortexSpeed.addEventListener('input', () => {
    state.vortexSpeed = Number(rVortexSpeed.value);
    scheduleWindPush(false);
  });
  rCenterX.addEventListener('input', () => {
    state.centerX = Number(rCenterX.value);
    scheduleWindPush(false);
  });
  rCenterY.addEventListener('input', () => {
    state.centerY = Number(rCenterY.value);
    scheduleWindPush(false);
  });
  rCoreRadius.addEventListener('input', () => {
    state.coreRadius = Number(rCoreRadius.value);
    scheduleWindPush(false);
  });
  btnResetWindPos.addEventListener('click', () => {
    state.centerX = 0;
    state.centerY = 0;
    void pushWindNow(true);
    setStatus('涡旋与 L0 细网格焦点已归位至中国尊中心 (0, 0)');
  });

  // Slice controls
  chkSlice.addEventListener('change', () => {
    state.sliceEnabled = chkSlice.checked;
    void pushWindNow(false);
  });
  for (const btn of sliceAxisButtons) {
    btn.addEventListener('click', () => {
      state.sliceAxis = btn.dataset.sliceAxis;
      state.sliceOffset = state.sliceAxis === 'xy' ? 22 : 0;
      void pushWindNow(false);
    });
  }
  rSliceOffset.addEventListener('input', () => {
    state.sliceOffset = Number(rSliceOffset.value);
    scheduleWindPush(false);
  });
  rSliceOpacity.addEventListener('input', () => {
    state.sliceOpacity = Number(rSliceOpacity.value);
    scheduleWindPush(false);
  });

  // Streamline controls
  chkStreamlines.addEventListener('change', () => {
    state.streamlinesEnabled = chkStreamlines.checked;
    void pushWindNow(true);
  });
  rStreamCount.addEventListener('input', () => {
    state.streamlineCount = Number(rStreamCount.value);
    scheduleWindPush(true);
  });
  rStreamWidth.addEventListener('input', () => {
    state.streamlineWidth = Number(rStreamWidth.value);
    scheduleWindPush(false);
  });
  rMinSpeed.addEventListener('input', () => {
    state.minSpeedMps = Number(rMinSpeed.value);
    if (state.maxSpeedMps <= state.minSpeedMps + 5) {
      state.maxSpeedMps = state.minSpeedMps + 10;
    }
    scheduleWindPush(false);
  });
  rMaxSpeed.addEventListener('input', () => {
    state.maxSpeedMps = Math.max(state.minSpeedMps + 5, Number(rMaxSpeed.value));
    scheduleWindPush(false);
  });
  btnResetTrails.addEventListener('click', () => {
    void viewer.scene.wind.resetStreamlines();
    setStatus('已重置 3D 风场流线粒子尾迹');
  });

  // Glass preset & destruction linkage
  selGlassPreset.addEventListener('change', async () => {
    state.glassPreset = selGlassPreset.value;
    const list = viewer.scene.models.list();
    await Promise.all(
      list.map((m) =>
        m.setMaterialPhysics({
          translucent: state.glassPreset,
          opaque: 'reinforcedConcrete',
        })
      )
    );
    setStatus(`全楼 9 段幕墙物理材质已切换为「${selGlassPreset.selectedOptions[0]?.textContent ?? state.glassPreset}」`);
  });

  btnToggleDestruction.addEventListener('click', async () => {
    if (activeSession && activeSession.active && activeSession.windEnabled) {
      await activeSession.stopWind();
      btnToggleDestruction.textContent = '继续风力破坏';
      btnToggleDestruction.className = 'primary';
      setStatus('已暂停剥离风力：碎裂玻璃正受重力与 CFD 环境尾流影响自然坠落');
      return;
    }
    if (activeSession && activeSession.active && !activeSession.windEnabled) {
      await activeSession.update({
        windEnabled: true,
        windSpeed: state.vortexEnabled ? state.vortexSpeed : Math.max(55, state.ambientSpeed * 1.5),
        streamlineEnabled: false,
      });
      btnToggleDestruction.textContent = '暂停剥离风力';
      btnToggleDestruction.className = 'danger';
      setStatus('已恢复幕墙剥离风力，碎片持续采样 @group(1) SceneWindHub 3D 绕流场');
      return;
    }

    // Auto-escalate to disaster-clipmap-3d when triggering destruction if currently off
    if (state.mode === 'off') {
      state.mode = 'disaster-clipmap-3d';
      state.vortexEnabled = true;
      await pushWindNow(true);
    }

    try {
      const windSpeed = state.vortexEnabled ? state.vortexSpeed : Math.max(68, state.ambientSpeed * 1.5);
      const session = await viewer.scene.destruction.startMassDestruction({
        effect: 'tornado',
        granularity: 'feature',
        originEcef,
        target: {
          materialFilter: 'glass',
          scope: 'building',
          detachRatio: 0.72,
          heightRange: [0, 560],
        },
        detachment: {
          mode: 'progressive',
          stripRadius: 38,
          stripBandHeight: 82,
          detachJitter: 0.55,
        },
        physics: {
          windSpeed,
          gravityScale: 1.0,
          aeroDragScale: 1.0,
          centerOffset: [state.centerX, state.centerY],
          funnelSpread: 1.45,
          coreRadius: state.coreRadius,
          orbitRadius: 20,
          vortexRadius: 380,
          buildingCoreRadius: 24,
          roofCeiling: 485,
          groundHeight: 0,
        },
        // Use authoritative SceneWindHub WindStreamlinePass instead of legacy analytical tornado ribbons
        streamlines: {
          enabled: false,
        },
      });
      activeSession = session;
      btnToggleDestruction.textContent = '暂停剥离风力';
      btnToggleDestruction.className = 'danger';
      setStatus(`幕墙破坏已与 SceneWindHub 联动启动（GpuShatterPass @group(1) 实时读取 3D CFD 绕流）`);
    } catch (error) {
      setStatus(`幕墙破坏启动失败: ${String(error)}`);
    }
  });

  btnClearDestruction.addEventListener('click', async () => {
    activeSession = null;
    btnToggleDestruction.textContent = '联动启动幕墙破坏';
    btnToggleDestruction.className = 'primary';
    await viewer.scene.destruction.clearAll();
    statPeeled.textContent = '0';
    statShards.textContent = '0';
    statDestructState.textContent = '待命';
    setStatus('已复原 528m 中国尊全部幕墙玻璃');
  });

  // Camera buttons
  for (const btn of camButtons) {
    btn.addEventListener('click', () => {
      for (const b of camButtons) b.classList.toggle('active', b === btn);
      const fn = views[btn.dataset.cam];
      if (fn) {
        void viewer.camera.setView(fn());
      }
    });
  }

  btnNavMain.addEventListener('click', () => {
    location.href = '/';
  });
  btnNavTornado.addEventListener('click', () => {
    location.href = '/glass-tornado';
  });

  // Whole-card GPU telemetry stream
  const gpuTelemetry = new EventSource('/metrics/gpu');
  gpuTelemetry.onmessage = ({ data }) => {
    const value = JSON.parse(data);
    gpuBadge.textContent = Number.isFinite(value) ? `GPU ${value}%` : 'GPU N/A';
  };
  gpuTelemetry.onerror = () => {
    gpuBadge.textContent = 'GPU N/A';
  };
  gpuTelemetry.addEventListener('unavailable', () => {
    gpuBadge.textContent = 'GPU N/A';
    gpuTelemetry.close();
  });

  // Low-frequency Worker telemetry polling (zero per-frame IPC)
  let prevSerial;
  let prevTime;
  let alive = true;
  const pollPerf = async () => {
    if (!alive) return;
    try {
      const [snap, windSnap, massSnap] = await Promise.all([
        viewer.inspect(),
        viewer.scene.wind.inspect().catch(() => null),
        viewer.scene.destruction.inspectMassDestruction().catch(() => null),
      ]);
      if (!alive) return;
      if (prevSerial !== undefined) {
        const frames = snap.frameSerial - prevSerial;
        const dt = snap.timestamp - prevTime;
        if (dt > 0 || frames === 0) {
          const fps = frames === 0 ? 0 : (1000 * frames) / dt;
          fpsBadge.textContent = `FPS ${fps.toFixed(1)}`;
          fpsBadge.classList.toggle('warn', fps >= 30 && fps < 60);
          fpsBadge.classList.toggle('low', fps < 30);
        }
      }
      prevSerial = snap.frameSerial;
      prevTime = snap.timestamp;
      if (windSnap) applyWindSnapshotToHud(windSnap);
      if (massSnap && massSnap.featureProgram) {
        const fp = massSnap.featureProgram;
        const intactPeeled = Math.max(0, fp.activeCount - (massSnap.windEnabled ? 9 : 0));
        statPeeled.textContent = String(intactPeeled + (fp.gpuShatteredPanels ?? 0));
        statShards.textContent = String(fp.gpuActiveShards ?? 0);
        statDestructState.textContent =
          fp.sleepState === 'sleeping' ? '已休眠' : massSnap.windEnabled ? 'CFD 吹飞中' : '坠落中';
      } else {
        statPeeled.textContent = '0';
        statShards.textContent = '0';
        statDestructState.textContent = '待命';
      }
    } catch {
      alive = false;
    }
    if (alive) {
      setTimeout(() => void pollPerf(), 500);
    }
  };

  addEventListener('beforeunload', () => {
    alive = false;
    gpuTelemetry.close();
  });
  addEventListener('resize', () => {
    void viewer.resize(innerWidth, innerHeight, devicePixelRatio);
  });

  // Expose lightweight debug hook for verification scripts
  window.__mapzetaWindDemo = {
    viewer,
    state,
    setMode: async (m) => {
      state.mode = m;
      await pushWindNow(true);
    },
    setView: async (key) => {
      const fn = views[key];
      if (fn) await viewer.camera.setView(fn());
    },
    triggerDestruction: () => btnToggleDestruction.click(),
    applyConfig: () => pushWindNow(true),
  };

  // Start initial wind configuration
  await pushWindNow(true);
  const initCam = params.get('cam');
  if (initCam && views[initCam]) {
    await viewer.camera.setView(views[initCam]());
    for (const b of camButtons) b.classList.toggle('active', b.dataset.cam === initCam);
  }
  if (params.get('autostart') === '1') {
    btnToggleDestruction.click();
  }
  setStatus('中国尊 528m 双模风场就绪 · 可实时切换 2D/3D CFD、拖动切片高度、调绿→红流线色阶或联动破坏幕墙');
  setTimeout(() => void pollPerf(), 250);
}

main().catch((err) => {
  setStatus(`初始化失败: ${String(err)}`);
  console.error(err);
});
