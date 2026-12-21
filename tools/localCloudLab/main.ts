import {
  defaultCloudParameters as defaultLocalCloudSettings,
  type CloudPresetId as LocalCloudPresetId,
  type CloudParameters as LocalCloudSettings,
} from '../../src/shared/volume/Clouds.js';
import type { LocalCloudTiming } from '../../src/render/features/volume/clouds/CloudLabRenderer.js';

let latestMetrics: LocalCloudTiming | null = null;
const stage = document.getElementById('stage') as HTMLCanvasElement;
const hud = document.getElementById('hud') as HTMLDivElement;
const panel = document.getElementById('panel') as HTMLDivElement;
const params = new URLSearchParams(location.search);
if (params.get('hud') === '0') {
  panel.classList.add('hidden');
}

const dpr = Math.min(2, window.devicePixelRatio || 1);
const initW = Math.max(1, Math.round(window.innerWidth * dpr));
const initH = Math.max(1, Math.round(window.innerHeight * dpr));
stage.width = initW;
stage.height = initH;

const worker = new Worker('/build/sceneWorker.js' + location.search, { type: 'module' });
const offscreen = stage.transferControlToOffscreen();

let nextId = 1;
const pending = new Map<number, {
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
}>();
let resolveReady!: (data: unknown) => void;
const readyPromise = new Promise<unknown>((r) => {
  resolveReady = r;
});

function callWorker(msg: Record<string, unknown>): Promise<unknown> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ ...msg, id });
  });
}

let curCamera = { altitude: 80, headingDeg: 150, pitchDeg: 18, fovDeg: 54, anchorEastMetres: 0, anchorNorthMetres: 0 };
let curSun = { elevationDeg: 36, azimuthDeg: 118 };
let curSettings: LocalCloudSettings = defaultLocalCloudSettings;

worker.addEventListener('message', (ev: MessageEvent) => {
  const m = ev.data;
  if (!m || typeof m !== 'object') {
    return;
  }
  if (m.type === 'ready') {
    resolveReady(m);
    hud.textContent = `LocalCloud | Native Atmo + AllWeatherJS | ${m.adapter} | startup ${m.startupMs.toFixed(0)}ms`;
  } else if (m.type === 'telemetry') {
    const t = m.timing;
    latestMetrics = t.frameIndex < 0 ? null : t;
    hud.textContent = t.frameIndex < 0
      ? 'LocalCloud | GPU timing unavailable'
      : `LocalCloud | ${m.width}×${m.height} | GPU #${t.frameIndex} | field ${t.fieldMs.toFixed(2)}ms · ` +
        `march ${t.cloudMarchMs.toFixed(2)}ms · atmo ${t.atmoMs.toFixed(2)}ms · total ${t.totalMs.toFixed(2)}ms`;
  } else if (m.type === 'gpuError' || m.type === 'fatal') {
    console.error('[LocalCloudLab]', m.message);
    hud.textContent = `ERROR: ${m.message}`;
  } else if (m.id !== undefined && pending.has(m.id)) {
    const request = pending.get(m.id)!;
    pending.delete(m.id);
    if (m.type === 'stepError') {
      request.reject(new Error(m.message));
      return;
    }
    if (m.meta && m.type === 'ack') {
      latestMetrics = m.timing;
      hud.textContent = m.timing
        ? `LocalCloud | GPU #${m.meta.frameIndex} | field ${m.timing.fieldMs.toFixed(2)}ms · ` +
          `march ${m.timing.cloudMarchMs.toFixed(2)}ms · total ${m.timing.totalMs.toFixed(2)}ms`
        : 'LocalCloud | timestamp-query unsupported';
    }
    request.resolve(m);
  }
});

worker.postMessage({ type: 'init', canvas: offscreen, width: initW, height: initH }, [offscreen]);

window.addEventListener('resize', () => {
  const w = Math.max(1, Math.round(window.innerWidth * dpr));
  const h = Math.max(1, Math.round(window.innerHeight * dpr));
  worker.postMessage({ type: 'resize', width: w, height: h });
});

// Drag to look around
let dragging = false;
let lastX = 0;
let lastY = 0;
stage.addEventListener('pointerdown', (e) => {
  dragging = true;
  lastX = e.clientX;
  lastY = e.clientY;
  stage.setPointerCapture(e.pointerId);
});
stage.addEventListener('pointermove', (e) => {
  if (!dragging) {
    return;
  }
  const dx = e.clientX - lastX;
  const dy = e.clientY - lastY;
  lastX = e.clientX;
  lastY = e.clientY;
  curCamera = {
    ...curCamera,
    headingDeg: (curCamera.headingDeg - dx * 0.22 + 360) % 360,
    pitchDeg: Math.max(-85, Math.min(85, curCamera.pitchDeg + dy * 0.22)),
  };
  worker.postMessage({ type: 'setCamera', camera: curCamera, cut: false });
});
stage.addEventListener('pointerup', () => {
  dragging = false;
});

// UI controls
const presetsEl = document.getElementById('presets')!;
(['fair', 'cloudBank', 'evening', 'weatherFront', 'congestus', 'overcast'] as LocalCloudPresetId[]).forEach((p) => {
  const btn = document.createElement('button');
  btn.textContent = p;
  btn.onclick = () => void callWorker({ type: 'setPreset', preset: p });
  presetsEl.appendChild(btn);
});
const timesEl = document.getElementById('times')!;
[
  { label: 'Noon 62°', elevationDeg: 62, azimuthDeg: 145 },
  { label: 'Morning 32°', elevationDeg: 32, azimuthDeg: 112 },
  { label: 'Golden 8°', elevationDeg: 8, azimuthDeg: 258 },
  { label: 'Sunset 3°', elevationDeg: 3, azimuthDeg: 150 },
].forEach((t) => {
  const btn = document.createElement('button');
  btn.textContent = t.label;
  btn.onclick = () => {
    curSun = { elevationDeg: t.elevationDeg, azimuthDeg: t.azimuthDeg };
    void callWorker({ type: 'setSun', sun: curSun });
  };
  timesEl.appendChild(btn);
});
const camsEl = document.getElementById('cameras')!;
[
  { label: 'Ground Up', altitude: 80, headingDeg: 150, pitchDeg: 18, fovDeg: 54 },
  { label: 'Flight 2.5km', altitude: 2500, headingDeg: 155, pitchDeg: -6, fovDeg: 54 },
  { label: 'Aerial 12km', altitude: 12000, headingDeg: 148, pitchDeg: -42, fovDeg: 58 },
].forEach((c) => {
  const btn = document.createElement('button');
  btn.textContent = c.label;
  btn.onclick = () => {
    curCamera = { ...curCamera, ...c };
    void callWorker({ type: 'setCamera', camera: curCamera, cut: true });
  };
  camsEl.appendChild(btn);
});

const bindSlider = (id: string, valId: string, fmt: (v: number) => string, onChange: (v: number) => void) => {
  const el = document.getElementById(id) as HTMLInputElement;
  const valEl = document.getElementById(valId)!;
  el.oninput = () => {
    const v = Number(el.value);
    valEl.textContent = fmt(v);
    onChange(v);
  };
};
bindSlider('sCov', 'vCov', (v) => v.toFixed(2), (v) => {
  curSettings = { ...curSettings, coverage: v };
  void callWorker({ type: 'setSettings', patch: { coverage: v } });
});
bindSlider('sBase', 'vBase', (v) => String(Math.round(v)), (v) => {
  curSettings = { ...curSettings, baseAltitudeMetres: v };
  void callWorker({ type: 'setSettings', patch: { baseAltitudeMetres: v } });
});
bindSlider('sDepth', 'vDepth', (v) => String(Math.round(v)), (v) => {
  curSettings = { ...curSettings, layerDepthMetres: v };
  void callWorker({ type: 'setSettings', patch: { layerDepthMetres: v } });
});
bindSlider('sScale', 'vScale', (v) => v.toFixed(1), (v) => {
  curSettings = { ...curSettings, horizontalScale: v };
  void callWorker({ type: 'setSettings', patch: { horizontalScale: v } });
});
bindSlider('sElev', 'vElev', (v) => `${Math.round(v)}°`, (v) => {
  curSun = { ...curSun, elevationDeg: v };
  void callWorker({ type: 'setSun', sun: curSun });
});
bindSlider('sEv', 'vEv', (v) => v.toFixed(1), (v) => {
  curSettings = { ...curSettings, exposureBiasEv: v };
  void callWorker({ type: 'setSettings', patch: { exposureBiasEv: v } });
});
bindSlider('sRimS', 'vRimS', (v) => v.toFixed(2), (v) => {
  curSettings = { ...curSettings, goldenRimStrength: v };
  void callWorker({ type: 'setSettings', patch: { goldenRimStrength: v } });
});
bindSlider('sRimW', 'vRimW', (v) => v.toFixed(2), (v) => {
  curSettings = { ...curSettings, goldenRimWidth: v };
  void callWorker({ type: 'setSettings', patch: { goldenRimWidth: v } });
});

declare global {
  interface Window {
    __localCloudLab: Window['localCloudLab'];
    localCloudLab: {
      getMetrics: () => LocalCloudTiming | null;
      ready: () => Promise<unknown>;
      setSettings: (patch: Partial<LocalCloudSettings>) => Promise<unknown>;
      setPreset: (preset: LocalCloudPresetId) => Promise<unknown>;
      setCamera: (camera: Partial<typeof curCamera>, cut?: boolean) => Promise<unknown>;
      setSun: (sun: Partial<typeof curSun>, cut?: boolean) => Promise<unknown>;
      setTimeSec: (timeSec: number, paused?: boolean, cut?: boolean) => Promise<unknown>;
      setManualStepMode: (enabled: boolean) => Promise<unknown>;
      /** With no arguments, hold the submitted frame and its timing until setManualStepMode(false). */
      stepFrame: (opts?: {
        hold?: boolean;
        /** Return March, Resolve and distance in cloud.data with a common padded row pitch. */
        readCloud?: boolean;
        camera?: Partial<typeof curCamera>;
        sun?: Partial<typeof curSun>;
        timeSec?: number;
        paused?: boolean;
        cut?: boolean;
        cutReason?: string;
      }) => Promise<unknown>;
      /** Stream a fixed-pose round trip. Leaves manual hold on the last inspected frame. */
      scanHeights: (preset: 'overcast' | 'cloudBank', fine?: boolean) => AsyncGenerator<unknown>;
      waitFrames: (count?: number) => Promise<unknown>;
      inspect: () => Promise<unknown>;
    };
  }
}

window.localCloudLab = {
  ready: () => readyPromise,
  setSettings: (patch) => callWorker({ type: 'setSettings', patch }),
  setPreset: (preset) => callWorker({ type: 'setPreset', preset }),
  setCamera: (camera, cut = true) => {
    curCamera = { ...curCamera, ...camera };
    return callWorker({ type: 'setCamera', camera: curCamera, cut });
  },
  setSun: (sun, cut = true) => {
    curSun = { ...curSun, ...sun };
    return callWorker({ type: 'setSun', sun: curSun, cut });
  },
  setTimeSec: (timeSec, paused = true, cut = false) => callWorker({ type: 'setTimeSec', timeSec, paused, cut }),
  setManualStepMode: (enabled) => callWorker({ type: 'setManualStepMode', enabled }),
  stepFrame: (opts = { hold: true }) => {
    if (opts.camera) curCamera = { ...curCamera, ...opts.camera };
    if (opts.sun) curSun = { ...curSun, ...opts.sun };
    return callWorker({ type: 'stepFrame', ...opts, camera: opts.camera ? curCamera : undefined, sun: opts.sun ? curSun : undefined });
  },
  async *scanHeights(preset, fine = false) {
    const lab = window.localCloudLab;
    await lab.setManualStepMode(true);
    await lab.setPreset(preset);
    const deck = preset === 'overcast';
    const top = deck ? 1750 : 2350;
    const bottom = deck ? 750 : 800;
    const step = fine ? 1 : 2;
    const span = (top - bottom) / step;
    const sun = { elevationDeg: 6.5, azimuthDeg: deck ? 158 : 245 };
    const camera = deck
      ? { headingDeg: 158, pitchDeg: 2.5, fovDeg: 55, anchorEastMetres: 80, anchorNorthMetres: -200 }
      : { headingDeg: 160, pitchDeg: -6, fovDeg: 54, anchorEastMetres: 90, anchorNorthMetres: -270 };
    for (let i = 0; i <= 2 * span; i++) {
      const altitude = bottom + Math.abs(span - i) * step;
      yield await lab.stepFrame({
        camera: { ...camera, altitude },
        sun,
        timeSec: deck ? 0.33 : 0.297,
        paused: true,
        cut: i === 0,
        hold: true,
        readCloud: true,
      });
    }
  },
  waitFrames: (count = 16) => callWorker({ type: 'waitFrames', count }),
  inspect: () => callWorker({ type: 'inspect' }),
  getMetrics: () => latestMetrics,
};
window.__localCloudLab = window.localCloudLab;
