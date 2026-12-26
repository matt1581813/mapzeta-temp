import { Cartesian3, Matrix4, Transforms, Viewer } from '/mapzeta.js';
import { attachDrawHud } from './hud.js';
import { attachStylePanel } from './stylePanel.js';

const status = document.querySelector('#status');
async function main() {
  const buildingOrigin = Cartesian3.fromDegrees(116.459, 39.912, 0);
  const enu = Transforms.eastNorthUpToFixedFrame(buildingOrigin);
  const center = new Cartesian3(0, 0, 263.7249688720703);
  const target = Matrix4.multiplyByPoint(enu, center, new Cartesian3());
  const lowerCenter = new Cartesian3(0, 0, 117);
  const lowerTarget = Matrix4.multiplyByPoint(enu, lowerCenter, new Cartesian3());
  const up = Matrix4.multiplyByPointAsVector(enu, Cartesian3.UNIT_Z, new Cartesian3());
  function pose(distance, angle, lowerSide = false) {
    const local = Cartesian3.add(
      lowerSide ? lowerCenter : center,
      new Cartesian3(distance * Math.cos(angle), distance * Math.sin(angle), lowerSide ? 8 : 0),
      new Cartesian3()
    );
    const destination = Matrix4.multiplyByPoint(enu, local, new Cartesian3());
    const direction = Cartesian3.normalize(
      Cartesian3.subtract(lowerSide ? lowerTarget : target, destination, new Cartesian3()),
      new Cartesian3()
    );
    return { destination, orientation: { direction, up } };
  }
  const params = new URLSearchParams(location.search);
  const showGlobe = params.get('globe') !== '0';
  const enableCache = params.get('cache') !== '0';
  const viewer = await Viewer.create('stage', {
    width: innerWidth,
    height: innerHeight,
    pixelRatio: devicePixelRatio,
    clearColor: [0.09, 0.16, 0.28, 1],
    globe: showGlobe ? { show: true, baseColor: [0.12, 0.15, 0.2, 1] } : false,
    camera: { view: pose(1200, Math.PI / 4) },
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
            applicationId: 'mapzeta-china-zun-demo',
            partitionId: 'default',
            enabled: true,
            ttlMs: 86400000,
            maxBytes: 1 << 30,
            maxEntries: 65536,
            maxEntryBytes: 32 << 20,
          },
        }
      : {}),
  });
  const modelCachePolicy = enableCache
    ? await viewer.scene.resourceCache.createCachePolicy({
        id: 'china-zun-9',
        category: 'model',
        authPartition: 'public',
        contentRevision: 'v1',
      })
    : undefined;
  const hud = attachDrawHud(viewer, document.body);
  const stylePanel = attachStylePanel(
    viewer,
    document.body,
    (message) => {
      status.textContent = message;
    },
    { originEcef: [buildingOrigin.x, buildingOrigin.y, buildingOrigin.z] }
  );
  const response = await fetch('/manifest.json');
  if (!response.ok) throw Error('模型清单读取失败 ' + response.status);
  const { models } = await response.json();
  let loadedCount = 0;
  status.textContent = `加载 0/${models.length} 段中国尊`;
  await Promise.all(
    models.map(async ({ modelOptions, section }) => {
      const model = await viewer.scene.models.add({
        ...modelOptions,
        ...(modelCachePolicy === undefined ? {} : { cache: modelCachePolicy }),
        materialPhysics: {
          translucent: 'glass',
          opaque: 'reinforcedConcrete',
        },
      });
      await model.readyPromise;
      loadedCount++;
      status.textContent = `加载 ${section} (${loadedCount}/${models.length})`;
    })
  );
  status.textContent = '点击构件查看来源';
  let selection = 0;
  let pointerDown;
  viewer.canvas.addEventListener('pointerdown', (event) => {
    pointerDown = { x: event.clientX, y: event.clientY };
  });
  viewer.canvas.addEventListener('click', async (event) => {
    if (pointerDown && Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y) > 5) {
      return;
    }
    const current = ++selection;
    const rect = viewer.canvas.getBoundingClientRect();
    try {
      if (stylePanel.isFractureMode()) {
        const u = (event.clientX - rect.left) / Math.max(1, rect.width);
        const v = (event.clientY - rect.top) / Math.max(1, rect.height);
        await stylePanel.handleFractureClick(u, v);
        return;
      }
      const hit = await viewer.scene.pick({ x: event.clientX - rect.left, y: event.clientY - rect.top });
      if (current !== selection) return;
      if (hit && hit.kind === 'fracture') {
        status.textContent = [
          '碎片 #' + hit.pieceId,
          'Lv.' + hit.fractureLevel,
          hit.surfaceKind === 'interior' ? '内断面' : '外表面',
          '模型 ' + hit.modelId,
          hit.featureId === undefined ? undefined : '原 Feature ' + hit.featureId,
        ]
          .filter(Boolean)
          .join(' · ');
        return;
      }
      stylePanel.setPickedHit(hit);
      status.textContent = hit
        ? [
            '模型 ' + hit.modelId,
            hit.component === undefined ? undefined : '构件 ' + hit.component,
            hit.featureId === undefined ? undefined : 'Feature ID ' + hit.featureId,
            hit.sourceMesh === undefined ? undefined : 'Mesh ' + hit.sourceMesh,
            hit.sourcePrimitive === undefined ? '几何 ' + hit.geometry : 'primitive ' + hit.sourcePrimitive,
          ]
            .filter(Boolean)
            .join(' · ')
        : '未点中构件';
    } catch (error) {
      if (current === selection) status.textContent = String(error);
    }
  });
  const distance = 585.68;
  let animation = 0;
  let timer = 0;
  let lastPose;
  let motionRevision = 0;
  const buttons = document.querySelectorAll('button[data-mode]');
  function setMode(selected) {
    const mode = selected.dataset.mode;
    const revision = ++motionRevision;
    cancelAnimationFrame(animation);
    clearTimeout(timer);
    const baseline = mode === 'orbit' || mode === 'zoom';
    hud.setLabel(selected.textContent + (baseline ? ' · 相机 20 Hz' : ''));
    for (const button of buttons) button.setAttribute('aria-pressed', String(button === selected));
    if (mode === 'still') {
      if (lastPose)
        void viewer.camera.setView(lastPose).catch((error) => {
          status.textContent = String(error);
        });
      lastPose = undefined;
      return;
    }
    const start = performance.now();
    async function move(t) {
      const step = Math.round((t - start) / 50);
      const wave = Math.sin((2 * Math.PI * step) / 120);
      let radius = distance;
      let angle = Math.PI / 4;
      if (mode === 'orbit') angle += 0.32 * wave;
      if (mode === 'rotate') angle += ((t - start) * 2 * Math.PI) / 12000;
      if (mode === 'zoom') radius *= 1 + 0.23 * wave;
      if (mode === 'near') {
        angle = (151 * Math.PI) / 180;
        radius -= ((distance - 169) * (1 - Math.cos(((t - start) * 2 * Math.PI) / 6000))) / 2;
      }
      lastPose = pose(radius, angle, mode === 'near');
      try {
        await viewer.camera.setView({ ...lastPose, interactive: true });
      } catch (error) {
        if (motionRevision === revision) status.textContent = String(error);
        return;
      }
      if (motionRevision !== revision) return;
      if (baseline) {
        const next = Math.max(step + 1, Math.ceil((performance.now() - start) / 50));
        timer = setTimeout(
          () => void move(start + next * 50),
          Math.max(0, start + next * 50 - performance.now())
        );
      } else {
        animation = requestAnimationFrame(move);
      }
    }
    void move(start);
  }
  for (const button of buttons) button.addEventListener('click', () => setMode(button));
  const globeBtn = document.querySelector('#toggle-globe');
  if (globeBtn) {
    let globeVisible = showGlobe;
    globeBtn.setAttribute('aria-pressed', String(globeVisible));
    if (!showGlobe) {
      globeBtn.hidden = true;
    } else {
      globeBtn.addEventListener('click', () => {
        globeVisible = !globeVisible;
        globeBtn.setAttribute('aria-pressed', String(globeVisible));
        void viewer.scene.globe.configure({ show: globeVisible }).catch((error) => {
          status.textContent = String(error);
        });
      });
    }
  }
  await viewer.camera.setView(pose(distance, Math.PI / 4));
  hud.setLabel('静止');
  window.addEventListener(
    'pagehide',
    () => {
      cancelAnimationFrame(animation);
      clearTimeout(timer);
      motionRevision++;
      hud.destroy();
      stylePanel.destroy();
      void viewer.destroy();
    },
    { once: true }
  );
}
main().catch((error) => {
  status.textContent = String(error);
});
