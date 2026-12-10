import { Cartesian3, Matrix4, Transforms, Viewer } from '/mapzeta.js';
import { attachDrawHud } from './hud.js';

const status = document.querySelector('#status');
async function main() {
  const enu = Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(116.459, 39.912, 0));
  const center = new Cartesian3(0, 0, 263.7249688720703);
  const target = Matrix4.multiplyByPoint(enu, center, new Cartesian3());
  const up = Matrix4.multiplyByPointAsVector(enu, Cartesian3.UNIT_Z, new Cartesian3());
  function pose(distance, angle) {
    const local = Cartesian3.add(
      center,
      new Cartesian3(distance * Math.cos(angle), distance * Math.sin(angle), 0),
      new Cartesian3()
    );
    const destination = Matrix4.multiplyByPoint(enu, local, new Cartesian3());
    const direction = Cartesian3.normalize(
      Cartesian3.subtract(target, destination, new Cartesian3()),
      new Cartesian3()
    );
    return { destination, orientation: { direction, up } };
  }
  const viewer = await Viewer.create('stage', {
    width: innerWidth,
    height: innerHeight,
    pixelRatio: devicePixelRatio,
    globe: false,
    camera: { view: pose(1200, Math.PI / 4) },
    rendering: { targetFrameRate: 240 },
    hdrConfiguration: { enabled: true, pipeline: 'unreal' },
    antiAliasingConfiguration: { mode: 'taa' },
  });
  const hud = attachDrawHud(viewer, document.body);
  const response = await fetch('/manifest.json');
  if (!response.ok) throw Error('模型清单读取失败 ' + response.status);
  const { models } = await response.json();
  for (const { modelOptions, section } of models) {
    status.textContent = '加载 ' + section;
    const model = await viewer.scene.models.add(modelOptions);
    await model.readyPromise;
  }
  status.textContent = '点击构件查看来源';
  let selection = 0;
  viewer.canvas.addEventListener('click', async (event) => {
    const current = ++selection;
    const rect = viewer.canvas.getBoundingClientRect();
    try {
      const hit = await viewer.scene.pick({ x: event.clientX - rect.left, y: event.clientY - rect.top });
      if (current !== selection) return;
      status.textContent = hit
        ? [
            '模型 ' + hit.modelId,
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
  const buttons = document.querySelectorAll('button[data-mode]');
  function setMode(mode) {
    cancelAnimationFrame(animation);
    for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
    if (mode === 'still') {
      return;
    }
    const start = performance.now();
    function move(t) {
      const wave = Math.sin(((t - start) * 2 * Math.PI) / 6000);
      viewer.camera.setView({
        ...pose(
          distance * (mode === 'zoom' ? 1 + 0.23 * wave : 1),
          Math.PI / 4 + (mode === 'orbit' ? 0.32 * wave : 0)
        ),
        interactive: true,
      });
      animation = requestAnimationFrame(move);
    }
    move(start);
  }
  for (const button of buttons) button.addEventListener('click', () => setMode(button.dataset.mode));
  await viewer.camera.setView(pose(distance, Math.PI / 4));
  window.addEventListener(
    'pagehide',
    () => {
      cancelAnimationFrame(animation);
      hud.destroy();
      void viewer.destroy();
    },
    { once: true }
  );
}
main().catch((error) => {
  status.textContent = String(error);
});
