/// <reference lib="webworker" />
import {
  defaultCloudParameters as defaultLocalCloudSettings,
  cloudPresets as localCloudPresets,
  normalizeCloudParameters as normalizeLocalCloudSettings,
  type CloudPresetId as LocalCloudPresetId,
  type CloudParameters as LocalCloudSettings,
} from '../../src/shared/volume/Clouds.js';
import {
  LocalCloudRenderer,
  type LocalCloudCameraFrame,
  type LocalCloudLightFrame,
  type LocalCloudTiming,
} from '../../src/render/features/volume/clouds/CloudLabRenderer.js';

export interface LabCameraSpec {
  readonly altitude: number;
  readonly headingDeg: number;
  readonly pitchDeg: number;
  readonly fovDeg: number;
  readonly anchorEastMetres: number;
  readonly anchorNorthMetres: number;
}

export interface LabSunSpec {
  readonly elevationDeg: number;
  readonly azimuthDeg: number;
}

const DEG = Math.PI / 180;

let canvas: OffscreenCanvas | undefined;
let ctx: GPUCanvasContext | undefined;
let device: GPUDevice | undefined;
let renderer: LocalCloudRenderer | undefined;
let running = false;
let rafId = 0;
let frameSeq = 0;
let simTimeSec = 0;
let lastTickMs = 0;
let windPaused = false;
let manualStepMode = false;
let adapterDesc = '';
const errors: string[] = [];

interface PendingStepFrame {
  readonly id: number;
  readonly readCloud: boolean;
  readonly camera?: Partial<LabCameraSpec>;
  readonly sun?: Partial<LabSunSpec>;
  readonly timeSec?: number;
  readonly paused?: boolean;
  readonly cut?: boolean;
  readonly cutReason?: string;
}
const pendingSteps: PendingStepFrame[] = [];
let readingStep = false;

let settings: LocalCloudSettings = defaultLocalCloudSettings;
let camera: LabCameraSpec = {
  altitude: 80,
  headingDeg: 150,
  pitchDeg: 18,
  fovDeg: 54,
  anchorEastMetres: 0,
  anchorNorthMetres: 0,
};
let sun: LabSunSpec = { elevationDeg: 36, azimuthDeg: 118 };

function buildCameraFrame(c: LabCameraSpec): LocalCloudCameraFrame {
  // Local ENU tangent basis at observer on the standardEarth sphere: East=+X, North=+Y, Up=+Z.
  const hRad = c.headingDeg * DEG;
  const pRad = c.pitchDeg * DEG;
  const cp = Math.cos(pRad);
  const sp = Math.sin(pRad);
  const sh = Math.sin(hRad);
  const ch = Math.cos(hRad);
  // Forward in ENU: heading 0 = North (+Y), 90 = East (+X).
  const fx = sh * cp;
  const fy = ch * cp;
  const fz = sp;
  // Right = normalize(forward x Up) = (ch, -sh, 0)
  const rx = ch;
  const ry = -sh;
  const rz = 0;
  // CamUp = right x forward
  const ux = ry * fz - rz * fy;
  const uy = rz * fx - rx * fz;
  const uz = rx * fy - ry * fx;
  return {
    right: [rx, ry, rz],
    up: [ux, uy, uz],
    forward: [fx, fy, fz],
    localUp: [0, 0, 1],
    localEast: [1, 0, 0],
    localNorth: [0, 1, 0],
    altitudeMetres: Math.max(10, c.altitude),
    fovYRad: c.fovDeg * DEG,
    anchorEastMetres: c.anchorEastMetres,
    anchorNorthMetres: c.anchorNorthMetres,
  };
}

function buildLightFrame(s: LabSunSpec): LocalCloudLightFrame {
  const el = s.elevationDeg * DEG;
  const az = s.azimuthDeg * DEG;
  const ce = Math.cos(el);
  const sx = Math.sin(az) * ce;
  const sy = Math.cos(az) * ce;
  const sz = Math.sin(el);
  const sunUp = s.elevationDeg > -8;
  return {
    sunDirection: [sx, sy, sz],
    sunColor: [1.0, 0.99, 0.97],
    sunIlluminanceLux: sunUp ? 120000 : 0,
    moonDirection: [-sx, -sy, Math.max(0.25, -sz)],
    moonColor: [0.88, 0.93, 1.0],
    moonIlluminanceLux: sunUp ? 0 : 0.28,
  };
}

function timingError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  errors.push(message);
  self.postMessage({ type: 'gpuError', message });
  return message;
}

// Capture metadata before yielding. The interactive rAF chain does not depend on this promise.
async function replyToStep(
  id: number,
  owner: LocalCloudRenderer,
  query: Promise<LocalCloudTiming> | undefined,
  readback: { buffer: GPUBuffer; bytesPerRow: number } | undefined
): Promise<void> {
  const lutRadScale = owner.lutRadScale;
  const snapshot = {
    id,
    meta: owner.lastSubmitMeta,
    camera,
    sun,
    settings,
    simTimeSec,
    adapter: adapterDesc,
    width: canvas!.width,
    height: canvas!.height,
    manualStepMode,
  };
  try {
    const timing = query ? await query : null;
    if (owner.timestampsSupported && timing?.frameIndex !== snapshot.meta.frameIndex) {
      throw new Error('Timestamp missing for submitted frame ' + snapshot.meta.frameIndex);
    }
    const ack = { type: 'ack', ...snapshot, timing, timestampsSupported: owner.timestampsSupported };
    if (readback) {
      const { buffer, bytesPerRow } = readback;
      await buffer.mapAsync(GPUMapMode.READ);
      const data = buffer.getMappedRange().slice(0);
      buffer.unmap();
      self.postMessage({ ...ack, cloud: { data, bytesPerRow, lutRadScale } }, [data]);
    } else {
      self.postMessage(ack);
    }
  } catch (error) {
    self.postMessage({ type: 'stepError', id, message: timingError(error) });
  } finally {
    readback?.buffer.destroy();
    readingStep = false;
    if (manualStepMode && running && !rafId && pendingSteps.length > 0) {
      rafId = self.requestAnimationFrame(tick);
    }
  }
}

function tick(nowMs: number): void {
  rafId = 0;
  if (!running || !renderer || !ctx || !canvas || (manualStepMode && readingStep)) {
    return;
  }
  const step = readingStep ? undefined : pendingSteps.shift();
  if (step) {
    if (step.camera) {
      camera = {
        altitude: Number.isFinite(step.camera.altitude) ? step.camera.altitude! : camera.altitude,
        headingDeg: Number.isFinite(step.camera.headingDeg) ? step.camera.headingDeg! : camera.headingDeg,
        pitchDeg: Number.isFinite(step.camera.pitchDeg) ? step.camera.pitchDeg! : camera.pitchDeg,
        fovDeg: Number.isFinite(step.camera.fovDeg) ? step.camera.fovDeg! : camera.fovDeg,
        anchorEastMetres: Number.isFinite(step.camera.anchorEastMetres)
          ? step.camera.anchorEastMetres!
          : camera.anchorEastMetres,
        anchorNorthMetres: Number.isFinite(step.camera.anchorNorthMetres)
          ? step.camera.anchorNorthMetres!
          : camera.anchorNorthMetres,
      };
    }
    if (step.sun) {
      sun = {
        elevationDeg: Number.isFinite(step.sun.elevationDeg) ? step.sun.elevationDeg! : sun.elevationDeg,
        azimuthDeg: Number.isFinite(step.sun.azimuthDeg) ? step.sun.azimuthDeg! : sun.azimuthDeg,
      };
    }
    if (step.paused !== undefined) {
      windPaused = Boolean(step.paused);
    }
    if (Number.isFinite(step.timeSec)) {
      simTimeSec = step.timeSec!;
    }
    if (step.cut === true) {
      renderer.invalidateHistory(step.cutReason ?? 'stepFrame');
    }
  }
  const dt = lastTickMs > 0 ? Math.min(0.1, (nowMs - lastTickMs) * 0.001) : 0;
  lastTickMs = nowMs;
  if (!windPaused && !step) {
    simTimeSec += dt;
  }
  let readback: { buffer: GPUBuffer; bytesPerRow: number } | undefined;
  if (step?.readCloud) {
    const bytesPerRow = Math.ceil(canvas.width / 32) * 256;
    const buffer = device!.createBuffer({
      size: 3 * bytesPerRow * canvas.height,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    readback = { buffer, bytesPerRow };
  }
  const query = renderer.render(
    ctx.getCurrentTexture(),
    canvas.width,
    canvas.height,
    buildCameraFrame(camera),
    buildLightFrame(sun),
    settings,
    simTimeSec,
    step !== undefined,
    readback
  );
  frameSeq += 1;
  if (step) {
    readingStep = true;
    void replyToStep(step.id, renderer, query, readback);
  } else if (query) {
    void query.catch(timingError);
  }
  if (!manualStepMode && (frameSeq & 15) === 0) {
    self.postMessage({
      type: 'telemetry',
      timing: renderer.latestTiming,
      adapter: adapterDesc,
      settings,
      camera,
      sun,
      width: canvas.width,
      height: canvas.height,
    });
  }
  if (!manualStepMode) {
    rafId = self.requestAnimationFrame(tick);
  }
}

async function init(msg: { canvas: OffscreenCanvas; width: number; height: number }): Promise<void> {
  const t0 = performance.now();
  canvas = msg.canvas;
  canvas.width = Math.max(1, Math.round(msg.width));
  canvas.height = Math.max(1, Math.round(msg.height));

  if (!navigator.gpu) {
    throw new Error('WebGPU is not available in Worker.');
  }
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) {
    throw new Error('No WebGPU adapter available.');
  }
  adapterDesc = adapter.info?.description || adapter.info?.vendor || 'GPU';
  const requiredFeatures: GPUFeatureName[] = [];
  if (adapter.features.has('timestamp-query')) {
    requiredFeatures.push('timestamp-query');
  }
  device = await adapter.requestDevice({ requiredFeatures });
  device.addEventListener('uncapturederror', (ev) => {
    const text = (ev as GPUUncapturedErrorEvent).error.message;
    errors.push(text);
    self.postMessage({ type: 'gpuError', message: text });
  });

  const format = navigator.gpu.getPreferredCanvasFormat();
  ctx = canvas.getContext('webgpu') as GPUCanvasContext;
  ctx.configure({ device, format, alphaMode: 'opaque' });
  // lcProbe 0 = production, 1..4 = sun / higher orders / sky / ground,
  // 5 = tau, T, lifting and uncarved density, 6 = steps, km, exit code and skips,
  // 7 = transmitted background on the canvas. Modes 5 and 6 use raw March data.
  const params = new URLSearchParams(self.location.search);
  const mode = Number(params.get('lcProbe'));
  const probe = Number.isInteger(mode) && mode >= 0 && mode <= 7 ? mode : 0;
  const samples = params.get('lcSamples');
  renderer = await LocalCloudRenderer.create(device, format, {
    probe,
    substeps: samples === '4' ? 4 : samples === '2' ? 2 : 1,
    history: params.get('lcHistory') !== '0' && probe !== 5 && probe !== 6,
    skip: params.get('lcSkip') !== '0',
    physicalT: params.get('lcPhysicalT') === '1',
    alternate: params.get('lcPattern') === '1',
    wider: params.get('lcFilter') === 'wide',
  });

  running = true;
  lastTickMs = performance.now();
  self.postMessage({
    type: 'ready',
    startupMs: performance.now() - t0,
    adapter: adapterDesc,
    timestampsSupported: renderer.timestampsSupported,
  });
  rafId = self.requestAnimationFrame(tick);
}

self.addEventListener('message', (ev: MessageEvent) => {
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') {
    return;
  }
  switch (msg.type) {
    case 'init':
      void init(msg).catch((err: unknown) => {
        const text = err instanceof Error ? err.message : String(err);
        errors.push(text);
        self.postMessage({ type: 'fatal', message: text });
      });
      break;
    case 'resize':
      if (canvas) {
        canvas.width = Math.max(1, Math.round(msg.width));
        canvas.height = Math.max(1, Math.round(msg.height));
        renderer?.invalidateHistory();
      }
      break;
    case 'setSettings':
      settings = normalizeLocalCloudSettings(msg.patch, settings);
      renderer?.invalidateHistory();
      if (msg.id !== undefined) {
        self.postMessage({ type: 'ack', id: msg.id, settings });
      }
      break;
    case 'setPreset': {
      const p = localCloudPresets[msg.preset as LocalCloudPresetId];
      if (p) {
        settings = normalizeLocalCloudSettings(p, settings);
        renderer?.invalidateHistory();
      }
      if (msg.id !== undefined) {
        self.postMessage({ type: 'ack', id: msg.id, settings });
      }
      break;
    }
    case 'setCamera':
      camera = {
        altitude: Number.isFinite(msg.camera?.altitude) ? msg.camera.altitude : camera.altitude,
        headingDeg: Number.isFinite(msg.camera?.headingDeg) ? msg.camera.headingDeg : camera.headingDeg,
        pitchDeg: Number.isFinite(msg.camera?.pitchDeg) ? msg.camera.pitchDeg : camera.pitchDeg,
        fovDeg: Number.isFinite(msg.camera?.fovDeg) ? msg.camera.fovDeg : camera.fovDeg,
        anchorEastMetres: Number.isFinite(msg.camera?.anchorEastMetres)
          ? msg.camera.anchorEastMetres
          : camera.anchorEastMetres,
        anchorNorthMetres: Number.isFinite(msg.camera?.anchorNorthMetres)
          ? msg.camera.anchorNorthMetres
          : camera.anchorNorthMetres,
      };
      if (msg.cut !== false) {
        renderer?.invalidateHistory();
      }
      if (msg.id !== undefined) {
        self.postMessage({ type: 'ack', id: msg.id, camera });
      }
      break;
    case 'setSun':
      sun = {
        elevationDeg: Number.isFinite(msg.sun?.elevationDeg) ? msg.sun.elevationDeg : sun.elevationDeg,
        azimuthDeg: Number.isFinite(msg.sun?.azimuthDeg) ? msg.sun.azimuthDeg : sun.azimuthDeg,
      };
      if (msg.cut !== false) {
        renderer?.invalidateHistory();
      }
      if (msg.id !== undefined) {
        self.postMessage({ type: 'ack', id: msg.id, sun });
      }
      break;
    case 'setTimeSec':
      simTimeSec = Number.isFinite(msg.timeSec) ? msg.timeSec : simTimeSec;
      windPaused = Boolean(msg.paused);
      if (msg.cut === true) {
        renderer?.invalidateHistory();
      }
      if (msg.id !== undefined) {
        self.postMessage({ type: 'ack', id: msg.id });
      }
      break;
    case 'setManualStepMode':
      manualStepMode = Boolean(msg.enabled);
      if (!manualStepMode && running && !rafId) {
        rafId = self.requestAnimationFrame(tick);
      }
      if (msg.id !== undefined) {
        self.postMessage({ type: 'ack', id: msg.id, manualStepMode });
      }
      break;
    case 'stepFrame':
      // Hold and enqueue in one message so an already scheduled tick consumes the capture.
      if (msg.hold === true) {
        manualStepMode = true;
      }
      pendingSteps.push({
        id: msg.id,
        readCloud: msg.readCloud === true,
        camera: msg.camera,
        sun: msg.sun,
        timeSec: msg.timeSec,
        paused: msg.paused,
        cut: msg.cut,
        cutReason: msg.cutReason,
      });
      if (manualStepMode && running && !rafId && !readingStep) {
        rafId = self.requestAnimationFrame(tick);
      }
      break;
    case 'waitFrames': {
      const count = Math.max(1, Math.round(msg.count ?? 16));
      const target = frameSeq + count;
      const ackId = msg.id;
      const poll = (): void => {
        if (!running || frameSeq >= target) {
          self.postMessage({ type: 'ack', id: ackId, frameIndex: frameSeq });
        } else {
          if (manualStepMode && !rafId) {
            rafId = self.requestAnimationFrame(tick);
          }
          self.requestAnimationFrame(poll);
        }
      };
      if (manualStepMode && !rafId) {
        rafId = self.requestAnimationFrame(tick);
      }
      self.requestAnimationFrame(poll);
      break;
    }
    case 'inspect':
      self.postMessage({
        type: 'inspectResult',
        id: msg.id,
        adapter: adapterDesc,
        errors: [...errors],
        settings,
        camera,
        sun,
        width: canvas?.width ?? 0,
        height: canvas?.height ?? 0,
        meta: renderer?.lastSubmitMeta,
        timing: renderer?.latestTiming as LocalCloudTiming | undefined,
      });
      break;
    case 'destroy':
      running = false;
      if (rafId) {
        self.cancelAnimationFrame(rafId);
      }
      renderer?.destroy();
      device?.destroy();
      self.postMessage({ type: 'destroyed', id: msg.id });
      break;
  }
});
