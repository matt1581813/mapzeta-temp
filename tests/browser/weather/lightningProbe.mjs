// Appended to the isolated real Worker only. COPY_SRC allows recording the actual submitted canvas.
const configureCanvas = GPUCanvasContext.prototype.configure;
GPUCanvasContext.prototype.configure = function (cfg) {
  return configureCanvas.call(this, {
    ...cfg,
    usage: (cfg.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.COPY_SRC,
  });
};
let filmTexture;
const obtainFilm = GPUCanvasContext.prototype.getCurrentTexture;
GPUCanvasContext.prototype.getCurrentTexture = function (...args) {
  filmTexture = obtainFilm.apply(this, args);
  return filmTexture;
};
let shot;
self.setLightningSeconds = (s) => {
  runtime._scene.clock.currentTime.secondsOfDay = s;
};
const finishLightning = GPUCommandEncoder.prototype.finish;
GPUCommandEncoder.prototype.finish = function (...args) {
  if (shot && filmTexture) {
    const { buffer, pitch, width, height } = shot;
    this.copyTextureToBuffer({ texture: filmTexture }, { buffer, bytesPerRow: pitch }, [width, height]);
    shot = null;
  }
  filmTexture = undefined;
  return finishLightning.apply(this, args);
};
function shotBuffer() {
  const width = proof.width,
    height = proof.height,
    pitch = Math.ceil((width * 4) / 256) * 256;
  return {
    width,
    height,
    pitch,
    format: runtime._backend.format,
    buffer: proof.device.createBuffer({
      size: pitch * height,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    }),
  };
}
async function shotPng(s) {
  const { buffer, width, height, pitch, format } = s;
  try {
    await buffer.mapAsync(GPUMapMode.READ);
    const raw = new Uint8Array(buffer.getMappedRange());
    const image = new ImageData(width, height);
    for (let y = 0; y < height; y++)
      image.data.set(raw.subarray(y * pitch, y * pitch + 4 * width), y * width * 4);
    if (format === 'bgra8unorm')
      for (let i = 0; i < image.data.length; i += 4) {
        const b = image.data[i];
        image.data[i] = image.data[i + 2];
        image.data[i + 2] = b;
      }
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext('2d').putImageData(image, 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    const reader = new FileReaderSync();
    return reader.readAsDataURL(blob).split(',')[1];
  } finally {
    buffer.destroy();
  }
}
self.lightningState = () => {
  const sys = runtime._environment.weather;
  const lightning = runtime._environment._current.hdr._lightning;
  return {
    renderQuality: lightning?._weather.quality,
    targets: lightning?._textures.map((t) => [t.label, t.width, t.height, t.depthOrArrayLayers]),
    frame: lightning && Array.from(lightning._frame.slice(64)),
    nodes: sys.lightning.activeNodes,
    channels: sys.lightning.activeChannels,
    pulse: sys.lightning.pulse,
    seconds: sys.elapsedSeconds,
    quality: sys.configuration.quality,
  };
};
self.captureLightningFilm = async () => {
  const target = shotBuffer();
  shot = target;
  await captureWindow(1);
  return shotPng(target);
};
// Re-run the same native camera, jitter, weather and clock trajectory from invalidated histories.
// Histories stay enabled through the 96-frame warmup and the three measured submissions.
self.lightningSequence = async ({ request, withStrike, secondsOfDay }) => {
  const scene = runtime._scene,
    env = runtime._environment;
  const hdr = env._current.hdr;
  const cloud = hdr._cloudTemporal.history,
    geom = hdr.options.temporal.geometry;
  const frames = [shotBuffer(), shotBuffer(), shotBuffer()];
  const states = [];
  const pulses = [];
  const advance = env.weather.advanceLightning;
  const original = scene.prepareFrame;
  const backend = runtime._backend;
  const prepareView = backend.prepareFrameView;
  // The ordinary cloud shadow checks the Sun every eighth accepted submission.
  // Pad with real frames so any time-dependent shadow update lands on the same image in each arm.
  const lead = (8 - (backend.frameSubmissionSerial % 8)) % 8;
  let n = -lead;
  // FramePipeline passes its native callback time separately to geometry. The history's
  // previousTimestamp and the display's current timestamp must use the same test clock.
  backend.prepareFrameView = function (view) {
    return prepareView.call(this, view, scene.timestamp);
  };
  env.weather.advanceLightning = function (...args) {
    advance.apply(this, args);
    if (n >= 97 && n <= 99) {
      pulses.push([this.lightning.activeNodes, this.lightning.activeChannels, this.lightning.pulse]);
    }
  };
  scene.prepareFrame = function () {
    // TAA weights depend on render delta as well as camera jitter and the Scene clock.
    // Give both arms the same 60 Hz timestamps. Every image still comes from a real submission.
    original.call(this, 10000 + (n * 1000) / 60);
    if (n === 0) {
      cloud.invalidate('paired pulse control');
      cloud._phase = 0;
      geom.history.invalidate('paired pulse control');
    }
    this.clock.currentTime.secondsOfDay =
      secondsOfDay + (n < 96 ? 0 : n === 96 ? 0.003 : n === 97 ? 0.07 : 0.086);
    if (n === 96 && withStrike) env.weather.triggerLightning(request, this.camera.frameView.positionWC);
    if (n >= 96 && n < 99) {
      shot = frames[n - 96];
      states.push({
        phase: cloud.phase,
        jitter: geom.jitter.index,
        renderTimestamp: this.timestamp,
        previousTimestamp: geom.history.previousTimestamp,
        shadowPhase: backend.frameSubmissionSerial % 8,
      });
    }
    n++;
  };
  try {
    const measured = await captureWindow(lead + 99);
    return {
      png: await Promise.all(frames.map(shotPng)),
      states,
      pulses,
      counts: measured.counts,
      rows: measured.rows.slice(-3),
    };
  } finally {
    scene.prepareFrame = original;
    backend.prepareFrameView = prepareView;
    env.weather.advanceLightning = advance;
  }
};

self.measureReturnStrokes = async ({ seconds, request }) => {
  const scene = runtime._scene,
    env = runtime._environment,
    original = scene.prepareFrame;
  const timeline = [];
  let n = 0;
  const advance = env.weather.advanceLightning;
  env.weather.advanceLightning = function (...args) {
    advance.apply(this, args);
    if (timeline.length < 64)
      timeline.push([this.lightning.activeNodes, this.lightning.activeChannels, this.lightning.pulse]);
  };
  scene.prepareFrame = function (timestamp) {
    original.call(this, timestamp);
    if (n === 0) env.triggerLightning({ ...request, strokes: 4 });
    this.clock.currentTime.secondsOfDay = seconds + n++ / 240;
  };
  try {
    return { window: await captureWindow(64), timeline };
  } finally {
    scene.prepareFrame = original;
    env.weather.advanceLightning = advance;
  }
};
