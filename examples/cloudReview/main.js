import { Viewer, JulianDate } from '/review/dist/mapzeta.js';
import { captureReview } from '/review/capture.js';

const ui = {
  controls: document.getElementById('controls'), status: document.getElementById('status'),
  error: document.getElementById('error'), summary: document.getElementById('summary'),
  elevation: document.getElementById('elevation'), azimuth: document.getElementById('azimuth'),
  coverage: document.getElementById('coverage'), haze: document.getElementById('haze'),
  quality: document.getElementById('quality'), hdr: document.getElementById('hdr'),
  illuminance: document.getElementById('illuminance'), clouds: document.getElementById('clouds'),
};
const assets = {
  weather: '/dist/assets/local_weather.png', turbulence: '/dist/assets/turbulence.png',
  shape: '/dist/assets/shape.bin', detail: '/dist/assets/shape_detail.bin', stbn: '/dist/assets/stbn.bin',
};
let viewer;
let positionLabel = '云底';

// At longitude/latitude zero, local up/east/north correspond to ECEF X/Y/Z.
// Directional light accepts emission direction, so negate the toward-light vector.
function _environment() {
  const elevation = Number(ui.elevation.value) * Math.PI / 180;
  const azimuth = Number(ui.azimuth.value) * Math.PI / 180;
  const haze = Number(ui.haze.value);
  const scatter = 0.000003996 * haze;
  const extinction = 0.00000444 * haze;
  return {
    atmosphere: { enabled: true, quality: ui.quality.value, parameters: {
      mieScattering: [scatter, scatter, scatter], mieExtinction: [extinction, extinction, extinction],
    } },
    naturalLighting: { exposureEV100: 15, moonEnabled: false },
    light: { kind: 'directional', direction: [-Math.sin(elevation), -Math.cos(elevation) * Math.sin(azimuth), -Math.cos(elevation) * Math.cos(azimuth)], illuminanceLux: Number(ui.illuminance.value) },
    sky: true, sunBloom: false,
    clouds: { enabled: ui.clouds.checked, coverage: Number(ui.coverage.value), assets },
  };
}

function _labels() {
  document.getElementById('elevationValue').textContent = ui.elevation.value + '°';
  document.getElementById('azimuthValue').textContent = ui.azimuth.value + '°';
  document.getElementById('coverageValue').textContent = Math.round(Number(ui.coverage.value) * 100) + '%';
}

function _failure(error) {
  ui.error.textContent = error.message ?? String(error);
  ui.status.textContent = '出现错误，请保留此页面以便定位。';
}

function _state(event) {
  const state = event.detail;
  if (state.status === 'failed') { _failure(new Error(state.error)); return; }
  ui.status.textContent = state.status === 'ready' ? '画面已就绪，可以切换光照和视角。' : '正在准备云／大气资源…';
  _summary();
}

function _summary() {
  const canvas = document.querySelector('#viewer canvas');
  ui.summary.textContent = positionLabel + ' · ' + ui.hdr.value.toUpperCase() + ' HDR · TAA · ' + ui.quality.value.toUpperCase() + ' 大气 · ' + (canvas ? canvas.width + ' × ' + canvas.height : '准备画布');
}

async function _applyEnvironment() {
  _labels();
  ui.error.textContent = '';
  ui.status.textContent = '正在应用光照／大气配置…';
  try { await viewer.scene.configureEnvironment(_environment()); } catch (error) { _failure(error); }
}

async function _pose(height, pitch, label) {
  positionLabel = label;
  try {
    await viewer.camera.setView({ destination: { x: 6378137 + height, y: 0, z: 0 }, orientation: {
      direction: { x: Math.sin(pitch), y: Math.cos(pitch), z: 0 }, up: { x: 1, y: 0, z: 0 },
    } });
    await viewer.scene.resetAntiAliasingHistory();
    _summary();
  } catch (error) { _failure(error); }
}

async function _lighting(elevation, azimuth) {
  ui.elevation.value = String(elevation);
  ui.azimuth.value = String(azimuth);
  await _applyEnvironment();
}

function _panel(hidden) {
  document.getElementById('panel').hidden = hidden;
  document.getElementById('restore').style.display = hidden ? 'block' : 'none';
}

async function main() {
  const query = new URLSearchParams(location.search);
  const capture = query.has('capture');
  let scenario;
  if (capture || query.has('case')) {
    const scenarios = await (await fetch('/review/scenarios.json')).json();
    const name = query.get('case') ?? 'below';
    if (!Object.hasOwn(scenarios, name) || (capture && name !== 'below' && name !== 'above')) {
      throw new Error('Unknown review scenario');
    }
    scenario = scenarios[name];
    ui.elevation.value = String(scenario.sunElevationDegrees);
    ui.azimuth.value = String(scenario.sunAzimuthDegrees);
    ui.coverage.value = String(scenario.coverage);
    positionLabel = scenario.label;
    _labels();
  }
  const time = JulianDate.fromIso8601('2025-01-01T07:00:00Z');
  viewer = await Viewer.create('viewer', {
    workerTaskModules: capture ? [{ moduleId: 'cloud-review-motion', version: '1', url: '/review/workerMotion.js' }] : [],
    // A named review case uses the monitor's physical extent even when browser
    // chrome reduces the CSS viewport. Never mistake CSS size for render size.
    width: scenario ? scenario.width / devicePixelRatio : window.innerWidth,
    height: scenario ? scenario.height / devicePixelRatio : window.innerHeight, pixelRatio: devicePixelRatio,
    // The interactive camera can reach orbit. Use the scene's globe LOD and planetary viewing distance.
    globe: { enableLighting: true, baseColor: [.4, .48, .32, 1] },
    camera: {
      view: scenario?.view ?? (scenario
        ? { destination: { x: 6378137 + scenario.heightMeters, y: 0, z: 0 }, orientation: {
          direction: { x: Math.sin(scenario.pitchRadians), y: Math.cos(scenario.pitchRadians), z: 0 }, up: { x: 1, y: 0, z: 0 },
        } }
        : { destination: { x: 6378537, y: 0, z: 0 }, orientation: { direction: { x: .18, y: .9837, z: 0 }, up: { x: 1, y: 0, z: 0 } } }) },
    rendering: { targetFrameRate: 240 },
    clock: { currentTime: { dayNumber: time.dayNumber, secondsOfDay: time.secondsOfDay }, shouldAnimate: false },
    environment: _environment(),
    hdrConfiguration: { enabled: true, pipeline: 'cesium', cesium: { gamma: 2.2, exposure: 1, tonemapper: 'REINHARD' }, unreal: { exposure: { mode: 'manual', fStop: 16, shutterSpeed: 128, iso: 100, lensAttenuation: .65, compensation: 0 } } },
    antiAliasingConfiguration: { mode: 'taa' },
  });
  window.cloudReviewViewer = viewer;
  viewer.addEventListener('environmentState', _state);
  viewer.addEventListener('hdrState', _state);
  viewer.addEventListener('error', _failure);
  viewer.addEventListener('environmenterror', _failure);
  viewer.addEventListener('hdrerror', _failure);
  ui.controls.disabled = false;
  _state({ detail: viewer.scene.getSnapshot().environment });
  document.getElementById('below').onclick = () => _pose(400, .18, '云底');
  document.getElementById('inside').onclick = () => _pose(1600, -.12, '云内');
  document.getElementById('above').onclick = () => _pose(3800, -.3, '云上');
  document.getElementById('noon').onclick = () => _lighting(65, 270);
  document.getElementById('backlight').onclick = () => _lighting(15, 90);
  document.getElementById('sunset').onclick = () => _lighting(3, 90);
  for (const input of [ui.elevation, ui.azimuth, ui.coverage]) input.oninput = _labels;
  for (const input of [ui.elevation, ui.azimuth, ui.coverage, ui.illuminance, ui.haze, ui.quality, ui.clouds]) input.onchange = _applyEnvironment;
  ui.hdr.onchange = async () => {
    try { await viewer.scene.updateHdrConfiguration({ enabled: true, pipeline: ui.hdr.value }); _summary(); }
    catch (error) { _failure(error); }
  };
  document.getElementById('fullscreen').onclick = () => document.documentElement.requestFullscreen().catch(_failure);
  document.getElementById('hide').onclick = () => _panel(true);
  document.getElementById('restore').onclick = () => _panel(false);
  window.addEventListener('keydown', event => {
    if (event.key.toLowerCase() === 'h' && event.target === document.body) _panel(!document.getElementById('panel').hidden);
  });
  window.addEventListener('resize', async () => {
    if (scenario) return;
    try { await viewer.resize(window.innerWidth, window.innerHeight, window.devicePixelRatio); _summary(); }
    catch (error) { _failure(error); }
  });
  if (capture) {
    ui.controls.disabled = true;
    try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Visual preparation deadline')), 60000);
      const check = () => {
        const state = viewer.scene.getSnapshot();
        if (state.environment?.status === 'ready' && state.hdr?.status === 'ready' && state.antiAliasing?.status === 'ready') {
          clearTimeout(timeout);
          for (const name of ['environmentState', 'hdrState', 'antiAliasingState']) viewer.removeEventListener(name, check);
          resolve();
        }
      };
      for (const name of ['environmentState', 'hdrState', 'antiAliasingState']) viewer.addEventListener(name, check);
      check();
    });
    await captureReview(viewer, _environment(), scenario);
    } finally { await viewer.destroy(); }
  }
}

main().catch(_failure);
