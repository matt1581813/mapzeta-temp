import {
  Cartesian3,
  Matrix4,
  Transforms,
  Viewer,
  deriveDestructionPhysics,
  deriveTornadoPhysicsFromWindSpeed,
  getTornadoEfRating,
} from '/mapzeta.js';

const EARTH_GRAVITY = 9.81;
const statusEl = document.querySelector('#status');
const fpsBadge = document.querySelector('#fpsBadge');
const gpuBadge = document.querySelector('#gpuBadge');
const frameSerialLabel = document.querySelector('#frameSerialLabel');
const gpuDetailLabel = document.querySelector('#gpuDetailLabel');
const drawOpaqueClustersEl = document.querySelector('#drawOpaqueClusters');
const drawOpaqueTrisEl = document.querySelector('#drawOpaqueTris');
const drawGlassClustersEl = document.querySelector('#drawGlassClusters');
const drawGlassTrisEl = document.querySelector('#drawGlassTris');
const activeMatLabel = document.querySelector('#activeMatLabel');
const pressureRatioEl = document.querySelector('#pressureRatio');
const pressureFillEl = document.querySelector('#pressureFill');
const pressureVerdictEl = document.querySelector('#pressureVerdict');
const statPeeledEl = document.querySelector('#statPeeled');
const statShardsEl = document.querySelector('#statShards');
const statStateEl = document.querySelector('#statState');
const derivedChipEl = document.querySelector('#derivedChip');
const windEfTagEl = document.querySelector('#windEfTag');

const pDensity = document.querySelector('#pDensity');
const vDensity = document.querySelector('#vDensity');
const pStrength = document.querySelector('#pStrength');
const vStrength = document.querySelector('#vStrength');
const pBrittleness = document.querySelector('#pBrittleness');
const vBrittleness = document.querySelector('#vBrittleness');
const pRestitution = document.querySelector('#pRestitution');
const vRestitution = document.querySelector('#vRestitution');
const pFriction = document.querySelector('#pFriction');
const vFriction = document.querySelector('#vFriction');
const pFracType = document.querySelector('#pFracType');
const pWindSpeed = document.querySelector('#pWindSpeed');
const vWindSpeed = document.querySelector('#vWindSpeed');
const pDetachRatio = document.querySelector('#pDetachRatio');
const vDetachRatio = document.querySelector('#vDetachRatio');
const pPosX = document.querySelector('#pPosX');
const vPosX = document.querySelector('#vPosX');
const pPosY = document.querySelector('#pPosY');
const vPosY = document.querySelector('#vPosY');
const pSpread = document.querySelector('#pSpread');
const vSpread = document.querySelector('#vSpread');
const pCoreR = document.querySelector('#pCoreR');
const vCoreR = document.querySelector('#vCoreR');
const pStreamOn = document.querySelector('#pStreamOn');

const btnTornado = document.querySelector('#btnTornado');
const btnClear = document.querySelector('#btnClear');
const btnResetMat = document.querySelector('#btnResetMat');
const btnResetVortex = document.querySelector('#btnResetVortex');
const btnBackFull = document.querySelector('#btnBackFull');
const presetButtons = Array.from(document.querySelectorAll('[data-glass-preset]'));
const efButtons = Array.from(document.querySelectorAll('[data-ef]'));
const gravityButtons = Array.from(document.querySelectorAll('[data-gravity]'));
const camButtons = Array.from(document.querySelectorAll('[data-cam]'));

const setStatus = (msg) => {
  statusEl.textContent = msg;
};

async function main() {
  const buildingOrigin = Cartesian3.fromDegrees(116.459, 39.912, 0);
  const originEcef = [buildingOrigin.x, buildingOrigin.y, buildingOrigin.z];
  const enu = Transforms.eastNorthUpToFixedFrame(buildingOrigin);
  const up = Matrix4.multiplyByPointAsVector(enu, Cartesian3.UNIT_Z, new Cartesian3());

  const makeView = (east, north, height, targetZ) => {
    const dest = Matrix4.multiplyByPoint(enu, new Cartesian3(east, north, height), new Cartesian3());
    const target = Matrix4.multiplyByPoint(enu, new Cartesian3(0, 0, targetZ), new Cartesian3());
    const direction = Cartesian3.normalize(
      Cartesian3.subtract(target, dest, new Cartesian3()),
      new Cartesian3()
    );
    return { destination: dest, orientation: { direction, up } };
  };

  const views = {
    overview: () => makeView(880, 880, 310, 255),
    mid: () => makeView(410, 410, 250, 235),
    ground: () => makeView(330, 300, 68, 42),
  };

  const viewer = await Viewer.create('stage', {
    width: innerWidth,
    height: innerHeight,
    pixelRatio: devicePixelRatio,
    clearColor: [0.06, 0.11, 0.2, 1],
    globe: { show: true, baseColor: [0.1, 0.13, 0.18, 1] },
    camera: { view: views.overview() },
    rendering: { targetFrameRate: 240, naniteIndicesPerVertex: 2 },
    hdrConfiguration: {
      enabled: true,
      pipeline: 'unreal',
      unreal: { exposure: { physicalCamera: false, compensation: 0 } },
    },
    antiAliasingConfiguration: { mode: 'taa' },
  });

  const materialsApi = viewer.scene.materialPhysics;
  const resp = await fetch('/manifest.json');
  if (!resp.ok) throw new Error(`模型清单读取失败 ${resp.status}`);
  const { models: manifestModels } = await resp.json();

  for (const { modelOptions, section } of manifestModels) {
    setStatus(`正在加载中国尊 ${section}（绑定普通玻璃物理参数）…`);
    const model = await viewer.scene.models.add({
      ...modelOptions,
      materialPhysics: {
        translucent: 'glass',
        opaque: 'reinforcedConcrete',
      },
    });
    await model.readyPromise;
  }

  let currentPreset = 'glass';
  let currentWindSpeed = 85;
  let currentGravityScale = 1.0;
  let activeSession = null;
  let orbitRaf = 0;
  let patchTimer = 0;

  await viewer.scene.destruction.setGravity(EARTH_GRAVITY * currentGravityScale);

  // Peak eyewall dynamic pressure q_eyewall = 0.5 * 1.225 * 1.7 * V^2 * 1.16 (kPa) matching massDestructionShader.ts.
  const computeEyewallPeakKpa = (windSpeed) => 0.00104125 * windSpeed * windSpeed * 1.16;

  const updatePhysicsDashboard = () => {
    const isUnbound = currentPreset === 'none';
    const snap = isUnbound ? undefined : materialsApi.get(currentPreset);
    const ef = getTornadoEfRating(currentWindSpeed);
    const windDerived = deriveTornadoPhysicsFromWindSpeed(currentWindSpeed, currentGravityScale);
    const qPeak = computeEyewallPeakKpa(currentWindSpeed);

    windEfTagEl.textContent = `${ef} · ${currentWindSpeed} m/s (${Math.round(currentWindSpeed * 3.6)} km/h)`;
    vWindSpeed.textContent = `${currentWindSpeed} m/s`;
    vDetachRatio.textContent = `${pDetachRatio.value}%`;
    vPosX.textContent = `${pPosX.value}m`;
    vPosY.textContent = `${pPosY.value}m`;
    vSpread.textContent = `${Number(pSpread.value).toFixed(1)}×`;
    vCoreR.textContent = `${pCoreR.value}m`;

    for (const btn of efButtons) {
      const targetV = Number(btn.dataset.ef);
      const on = Math.abs(targetV - currentWindSpeed) <= 3;
      btn.classList.toggle('active', on && ef !== 'EF5');
      btn.classList.toggle('active-ef5', on && ef === 'EF5');
    }
    for (const btn of presetButtons) {
      btn.classList.toggle('active', btn.dataset.glassPreset === currentPreset);
    }

    const inputsDisabled = isUnbound || !snap;
    for (const el of [pDensity, pStrength, pBrittleness, pRestitution, pFriction, pFracType]) {
      el.disabled = inputsDisabled;
    }

    if (isUnbound || !snap) {
      activeMatLabel.textContent = '玻璃材质：未配置（Opt-in 门控）';
      pressureRatioEl.textContent = `风压 ${qPeak.toFixed(1)} kPa / 未绑定`;
      pressureFillEl.style.width = '0%';
      pressureFillEl.style.backgroundColor = '#64798c';
      pressureVerdictEl.textContent = '模型未绑定物理材质：龙卷风不会剥离或破坏幕墙玻璃';
      derivedChipEl.textContent = 'Opt-in 模式：当前玻璃不参与物理交互，请任选上方三种玻璃预设重新绑定。';
      return;
    }

    const p = snap.properties;
    const derived = deriveDestructionPhysics(snap);
    const aeroMassFactor = Math.max(0.28, Math.min(2.4, Math.pow(2.5 / Math.max(derived.densityTons, 0.1), 0.55)));
    const yieldMin = p.strength * 0.78;
    const ratio = qPeak / Math.max(p.strength, 0.5);

    pDensity.value = String(p.density);
    vDensity.textContent = `${Math.round(p.density)} kg/m³`;
    pStrength.value = String(p.strength);
    vStrength.textContent = `${p.strength.toFixed(1)} kPa`;
    pBrittleness.value = String(p.brittleness);
    vBrittleness.textContent = p.brittleness.toFixed(2);
    pRestitution.value = String(p.restitution);
    vRestitution.textContent = p.restitution.toFixed(2);
    pFriction.value = String(p.friction);
    vFriction.textContent = p.friction.toFixed(2);
    pFracType.value = p.fractureType;

    activeMatLabel.textContent = `玻璃材质：${snap.label}`;
    pressureRatioEl.textContent = `眼壁风压 ${qPeak.toFixed(1)} / 强度 ${p.strength.toFixed(1)} kPa`;
    pressureFillEl.style.width = `${Math.min(100, Math.round(ratio * 58))}%`;

    if (qPeak <= yieldMin) {
      pressureFillEl.style.backgroundColor = '#40c98d';
      pressureVerdictEl.textContent = `安全抗风 · 峰值风压低于屈服下限 (${yieldMin.toFixed(1)} kPa)，玻璃完好`;
    } else if (qPeak <= p.strength * 1.15) {
      pressureFillEl.style.backgroundColor = '#f0b849';
      pressureVerdictEl.textContent = `临界破损 · 仅最强风眼壁核心带局部破裂剥离 (过载 ${ratio.toFixed(2)}×)`;
    } else {
      pressureFillEl.style.backgroundColor = '#f15b76';
      pressureVerdictEl.textContent = `严重过载 (${ratio.toFixed(2)}×) · 沿风柱猛烈剥离并按「${p.fractureType}」裂解`;
    }

    derivedChipEl.innerHTML =
      `临界风速 <b>${derived.criticalWindSpeedMps} m/s</b> · ` +
      `单板碎裂 <b>${derived.gpuShardsPerPanel} 块</b> · ` +
      `整板残留 <b>${Math.round(derived.intactRemnantRatio * 100)}%</b><br/>` +
      `惯性风力倍率 <b>${aeroMassFactor.toFixed(2)}×</b> · ` +
      `空气阻力 <b>${derived.dragScale.toFixed(2)}×</b> · ` +
      `风柱扫速 <b>${windDerived.sweepSpeed} m/s</b>`;
  };

  const bindGlassPreset = async (presetId) => {
    currentPreset = presetId;
    const list = viewer.scene.models.list();
    if (presetId === 'none') {
      await Promise.all(list.map((m) => m.clearMaterialPhysics()));
      await materialsApi.clearBindings();
      if (activeSession && activeSession.active) {
        activeSession = null;
        btnTornado.textContent = '启动龙卷风';
        btnTornado.className = 'primary';
      }
      updatePhysicsDashboard();
      setStatus('已清空物理材质（Opt-in）：此时启动龙卷风将不剥离任何玻璃');
      return;
    }
    await Promise.all(
      list.map((m) =>
        m.setMaterialPhysics({
          translucent: presetId,
          opaque: 'reinforcedConcrete',
        })
      )
    );
    updatePhysicsDashboard();
    const label = materialsApi.get(presetId)?.label ?? presetId;
    setStatus(`全楼 9 段幕墙已绑定物理材质「${label}」，已实时同步 GPU MaterialTable`);
  };

  for (const btn of presetButtons) {
    btn.addEventListener('click', () => {
      void bindGlassPreset(btn.dataset.glassPreset).catch((err) => setStatus(`切换材质失败: ${err}`));
    });
  }

  const pushEditedGlassParams = () => {
    if (currentPreset === 'none') return;
    const properties = {
      density: Number(pDensity.value),
      strength: Number(pStrength.value),
      brittleness: Number(pBrittleness.value),
      restitution: Number(pRestitution.value),
      friction: Number(pFriction.value),
      fractureType: pFracType.value,
    };
    vDensity.textContent = `${Math.round(properties.density)} kg/m³`;
    vStrength.textContent = `${properties.strength.toFixed(1)} kPa`;
    vBrittleness.textContent = properties.brittleness.toFixed(2);
    vRestitution.textContent = properties.restitution.toFixed(2);
    vFriction.textContent = properties.friction.toFixed(2);
    clearTimeout(patchTimer);
    patchTimer = setTimeout(() => {
      void materialsApi
        .update(currentPreset, { properties })
        .then(() => {
          updatePhysicsDashboard();
        })
        .catch((err) => setStatus(`更新物理参数失败: ${err}`));
    }, 30);
  };

  for (const el of [pDensity, pStrength, pBrittleness, pRestitution, pFriction]) {
    el.addEventListener('input', pushEditedGlassParams);
  }
  pFracType.addEventListener('change', pushEditedGlassParams);

  btnResetMat.addEventListener('click', () => {
    if (currentPreset === 'none') return;
    void materialsApi
      .reset(currentPreset)
      .then(() => {
        updatePhysicsDashboard();
        setStatus(`已将「${materialsApi.get(currentPreset)?.label ?? currentPreset}」恢复标准物理参数`);
      })
      .catch((err) => setStatus(`恢复失败: ${err}`));
  });

  const pushWindPatch = () => {
    updatePhysicsDashboard();
    if (activeSession && activeSession.active) {
      void activeSession
        .update({
          windSpeed: currentWindSpeed,
          detachRatio: Number(pDetachRatio.value) / 100,
          gravityScale: currentGravityScale,
          centerOffset: [Number(pPosX.value), Number(pPosY.value)],
          funnelSpread: Number(pSpread.value),
          coreRadius: Number(pCoreR.value),
          streamlineEnabled: Boolean(pStreamOn.checked),
        })
        .catch(() => undefined);
    }
  };

  for (const btn of efButtons) {
    btn.addEventListener('click', () => {
      currentWindSpeed = Number(btn.dataset.ef);
      pWindSpeed.value = String(currentWindSpeed);
      pushWindPatch();
    });
  }
  pWindSpeed.addEventListener('input', () => {
    currentWindSpeed = Number(pWindSpeed.value);
    pushWindPatch();
  });
  for (const el of [pDetachRatio, pPosX, pPosY, pSpread, pCoreR]) {
    el.addEventListener('input', pushWindPatch);
  }
  pStreamOn.addEventListener('change', pushWindPatch);

  for (const btn of gravityButtons) {
    btn.addEventListener('click', () => {
      currentGravityScale = Number(btn.dataset.gravity);
      for (const b of gravityButtons) {
        b.classList.toggle('active', b === btn);
      }
      void viewer.scene.destruction.setGravity(EARTH_GRAVITY * currentGravityScale);
      pushWindPatch();
      setStatus(
        `重力已切换为 ${currentGravityScale.toFixed(1)}× (${(EARTH_GRAVITY * currentGravityScale).toFixed(2)} m/s²)`
      );
    });
  }

  btnResetVortex.addEventListener('click', () => {
    pPosX.value = '0';
    pPosY.value = '0';
    pSpread.value = '1.5';
    pCoreR.value = '44';
    pStreamOn.checked = true;
    pushWindPatch();
    setStatus('龙卷风中心已归位至中国尊正中');
  });

  const startOrToggleTornado = async () => {
    if (activeSession && activeSession.active && activeSession.windEnabled) {
      await activeSession.stopWind();
      btnTornado.textContent = '继续龙卷风';
      btnTornado.className = 'primary';
      setStatus('已关闭龙卷风力：空中玻璃正按真实密度、重力、弹性与摩擦自然坠落并休眠');
      return;
    }
    if (activeSession && activeSession.active && !activeSession.windEnabled) {
      await activeSession.update({ windEnabled: true, windSpeed: currentWindSpeed });
      btnTornado.textContent = '停止风力（看坠落）';
      btnTornado.className = 'danger';
      setStatus('龙卷风已重新开启，地面玻璃将再次被卷起');
      return;
    }

    try {
      const session = await viewer.scene.destruction.startMassDestruction({
        effect: 'tornado',
        granularity: 'feature',
        originEcef,
        target: {
          materialFilter: 'glass',
          scope: 'building',
          detachRatio: Number(pDetachRatio.value) / 100,
          heightRange: [0, 560],
        },
        detachment: {
          mode: 'progressive',
          stripRadius: 38,
          stripBandHeight: 82,
          detachJitter: 0.55,
        },
        physics: {
          windSpeed: currentWindSpeed,
          gravityScale: currentGravityScale,
          aeroDragScale: 1.0,
          centerOffset: [Number(pPosX.value), Number(pPosY.value)],
          funnelSpread: Number(pSpread.value),
          coreRadius: Number(pCoreR.value),
          orbitRadius: 20,
          vortexRadius: 380,
          buildingCoreRadius: 24,
          roofCeiling: 485,
          groundHeight: 0,
        },
        streamlines: {
          enabled: Boolean(pStreamOn.checked),
          count: 288,
          width: 0.95,
          opacity: 0.62,
          speedMin: 0,
          swirlTurns: 1.15,
        },
      });
      if (!session.active) {
        activeSession = null;
        setStatus('当前模型未绑定物理材质（Opt-in 门控），龙卷风未触发破坏');
        return;
      }
      activeSession = session;
      btnTornado.textContent = '停止风力（看坠落）';
      btnTornado.className = 'danger';
      const snap = materialsApi.get(currentPreset);
      setStatus(
        `龙卷风已启动 [${getTornadoEfRating(currentWindSpeed)} ${currentWindSpeed}m/s · ${snap?.label ?? currentPreset}] — 所有剥离、碎裂与飞行均由 6 项物理参数实时计算`
      );
    } catch (error) {
      setStatus(`龙卷风启动失败: ${String(error)}`);
    }
  };

  btnTornado.addEventListener('click', () => {
    void startOrToggleTornado();
  });

  btnClear.addEventListener('click', async () => {
    activeSession = null;
    btnTornado.textContent = '启动龙卷风';
    btnTornado.className = 'primary';
    await viewer.scene.destruction.clearAll();
    statPeeledEl.textContent = '0';
    statShardsEl.textContent = '0';
    statStateEl.textContent = '待命';
    setStatus('已复原 528m 中国尊全部幕墙玻璃');
  });

  btnBackFull.addEventListener('click', () => {
    location.href = '/';
  });

  const stopOrbit = () => {
    if (orbitRaf) {
      cancelAnimationFrame(orbitRaf);
      orbitRaf = 0;
    }
  };

  for (const btn of camButtons) {
    btn.addEventListener('click', () => {
      stopOrbit();
      for (const b of camButtons) b.classList.toggle('active', b === btn);
      const key = btn.dataset.cam;
      if (key === 'orbit') {
        const t0 = performance.now();
        const step = (now) => {
          const ang = Math.PI / 4 + ((now - t0) * 0.00018);
          const dist = 1120;
          void viewer.camera.setView({
            ...makeView(Math.cos(ang) * dist, Math.sin(ang) * dist, 305, 250),
            interactive: true,
          });
          orbitRaf = requestAnimationFrame(step);
        };
        orbitRaf = requestAnimationFrame(step);
        return;
      }
      const fn = views[key];
      if (fn) {
        void viewer.camera.setView(fn());
      }
    });
  }

  const pollTelemetry = async () => {
    try {
      const massSnap = await viewer.scene.destruction.inspectMassDestruction().catch(() => null);
      if (massSnap && massSnap.featureProgram) {
        const fp = massSnap.featureProgram;
        const intactPeeled = Math.max(0, fp.activeCount - (massSnap.windEnabled ? 9 : 0));
        const shatteredPanels = fp.gpuShatteredPanels ?? 0;
        const shards = fp.gpuActiveShards ?? 0;
        statPeeledEl.textContent = String(intactPeeled + shatteredPanels);
        statShardsEl.textContent = String(shards);
        statStateEl.textContent =
          fp.sleepState === 'sleeping'
            ? '已休眠'
            : massSnap.windEnabled
              ? '风柱作用中'
              : '自然坠落';
      } else {
        statPeeledEl.textContent = '0';
        statShardsEl.textContent = '0';
        statStateEl.textContent = '待命';
      }
    } catch {
      // Ignore teardown races.
    }
  };

  const numbers = new Intl.NumberFormat('zh-CN');
  let prevFrameSerial;
  let prevTimestamp;
  let inspectActive = true;
  const gpuTelemetry = new EventSource('/metrics/gpu');
  gpuTelemetry.onmessage = ({ data }) => {
    const value = JSON.parse(data);
    if (Number.isFinite(value)) {
      gpuBadge.textContent = `GPU ${value}%`;
      gpuDetailLabel.textContent = `GPU 0 整卡 ${value}%`;
    } else {
      gpuBadge.textContent = 'GPU N/A';
      gpuDetailLabel.textContent = 'GPU 0 整卡不可用';
    }
  };
  gpuTelemetry.onerror = () => {
    gpuBadge.textContent = 'GPU N/A';
    gpuDetailLabel.textContent = 'GPU 0 整卡不可用';
  };
  gpuTelemetry.addEventListener('unavailable', () => {
    gpuBadge.textContent = 'GPU N/A';
    gpuDetailLabel.textContent = 'GPU 0 整卡不可用';
    gpuTelemetry.close();
  });

  const sampleWorkerPerformance = async () => {
    if (!inspectActive) return;
    try {
      const snapshot = await viewer.inspect({ naniteDraws: true });
      if (!inspectActive) return;
      if (prevFrameSerial !== undefined) {
        const frames = snapshot.frameSerial - prevFrameSerial;
        const elapsed = snapshot.timestamp - prevTimestamp;
        if (elapsed > 0 || frames === 0) {
          const submitFps = frames === 0 ? 0 : (1000 * frames) / elapsed;
          fpsBadge.textContent = `提交 FPS ${submitFps.toFixed(1)}`;
          fpsBadge.classList.toggle('warn', submitFps >= 30 && submitFps < 60);
          fpsBadge.classList.toggle('low', submitFps < 30);
        }
      }
      prevFrameSerial = snapshot.frameSerial;
      prevTimestamp = snapshot.timestamp;
      const draws = snapshot.gpu?.naniteDraws;
      if (draws) {
        frameSerialLabel.textContent = `已提交帧 #${draws.frameSerial}`;
        drawOpaqueClustersEl.textContent = `${numbers.format(draws.opaqueDrawnClusters)} / ${numbers.format(draws.opaqueCandidateClusters)}`;
        drawOpaqueTrisEl.textContent = `${numbers.format(draws.opaqueDrawnTriangles)} / ${numbers.format(draws.opaqueCandidateTriangles)}`;
        drawGlassClustersEl.textContent = `${numbers.format(draws.glassDrawnClusters)} / ${numbers.format(draws.glassCandidateClusters)}`;
        drawGlassTrisEl.textContent = `${numbers.format(draws.glassDrawnTriangles)} / ${numbers.format(draws.glassCandidateTriangles)}`;
      }
    } catch {
      inspectActive = false;
    }
    if (inspectActive) {
      setTimeout(() => void sampleWorkerPerformance(), 750);
    }
  };
  setTimeout(() => void sampleWorkerPerformance(), 0);
  setInterval(() => void pollTelemetry(), 300);
  addEventListener('beforeunload', () => {
    inspectActive = false;
    gpuTelemetry.close();
  });

  materialsApi.onChange(() => updatePhysicsDashboard());
  updatePhysicsDashboard();
  setStatus('中国尊 9 段幕墙就绪 · 可选择三种玻璃或调节 6 项物理参数后点击「启动龙卷风」');

  const params = new URLSearchParams(location.search);
  const initMat = params.get('material');
  if (initMat && (initMat === 'none' || materialsApi.has(initMat))) {
    await bindGlassPreset(initMat);
  }
  const initWind = Number(params.get('wind'));
  if (Number.isFinite(initWind) && initWind >= 45 && initWind <= 135) {
    currentWindSpeed = Math.round(initWind);
    pWindSpeed.value = String(currentWindSpeed);
    updatePhysicsDashboard();
  }
  if (params.get('autostart') === '1') {
    await startOrToggleTornado();
  }

  addEventListener('resize', () => {
    void viewer.resize(innerWidth, innerHeight, devicePixelRatio);
  });
}

main().catch((err) => {
  setStatus(`初始化失败: ${String(err)}`);
  console.error(err);
});
