// Appended only to the isolated verification worker. The production runtime owns every frame and submit.
const proof = {
  device: null,
  adapter: null,
  errors: [],
  allocations: {},
  frames: 0,
  submits: 0,
  presentationFrames: 0,
  presentationViews: 0,
};
self.weatherProof = proof;
const classes = {
  'FlashVolumePass incident field': 'flashIncident',
  'FlashVolumePass ray integration': 'flashRay',
  'FlashVolumePass bilateral upsample': 'flashUpsample',
  LightningChannelPass: 'lightningChannels',
  WeatherDensityContextPass: 'density',
  WeatherLightingCachePass: 'lighting',
  'Cloud BSM source/cascades': 'shadow',
  'Weather distant depth composition': 'distant',
  'Weather distant ray integration': 'distant',
  'Cloud hdr-before-temporal': 'view',
  'Cloud temporal target-ray repair': 'repair',
  'Cloud temporal resolve': 'resolve',
  'Weather temporal composition': 'composition',
  'MapZeta atmosphere medium': 'medium',
  'MapZeta atmosphere current view': 'sharedAtmosphereView',
  'Forward opaque surface and motion': 'sharedSurface',
  'TAA resolve and true raster-depth history + Cesium HDR display transform and output encoding':
    'sharedDisplay',
};
const allocationKeys = [
  'createBuffer',
  'createTexture',
  'createSampler',
  'createBindGroup',
  'createBindGroupLayout',
  'createPipelineLayout',
  'createShaderModule',
  'createRenderPipeline',
  'createRenderPipelineAsync',
  'createComputePipeline',
  'createComputePipelineAsync',
  'createRenderBundleEncoder',
];
for (const name of allocationKeys) {
  const original = GPUDevice.prototype[name];
  proof.allocations[name] = 0;
  GPUDevice.prototype[name] = function (...args) {
    proof.allocations[name]++;
    return original.apply(this, args);
  };
}
const fragmentLayouts = new WeakMap();
const peakBindings = { textures: 0, uniforms: 0 };
const createLayout = GPUDevice.prototype.createBindGroupLayout;
GPUDevice.prototype.createBindGroupLayout = function (desc) {
  const layout = createLayout.call(this, desc);
  const entries = desc.entries.filter((entry) => (entry.visibility & GPUShaderStage.FRAGMENT) !== 0);
  fragmentLayouts.set(layout, {
    textures: entries.filter((entry) => entry.texture).length,
    uniforms: entries.filter((entry) => entry.buffer && (entry.buffer.type ?? 'uniform') === 'uniform')
      .length,
  });
  return layout;
};
const createPipelineLayout = GPUDevice.prototype.createPipelineLayout;
GPUDevice.prototype.createPipelineLayout = function (desc) {
  const layout = createPipelineLayout.call(this, desc);
  for (const kind of Object.keys(peakBindings)) {
    const count = desc.bindGroupLayouts.reduce(
      (n, group) => n + (fragmentLayouts.get(group)?.[kind] ?? 0),
      0
    );
    peakBindings[kind] = Math.max(peakBindings[kind], count);
  }
  return layout;
};
const renderViews = GPUTexture.prototype.createView;
proof.allocations.textureViews = 0;
const presentations = new WeakSet();
const swapViews = new WeakSet();
const displayEncoders = new WeakSet();
const displayCommands = new WeakSet();
const getCurrentTexture = GPUCanvasContext.prototype.getCurrentTexture;
GPUCanvasContext.prototype.getCurrentTexture = function (...args) {
  const texture = getCurrentTexture.apply(this, args);
  proof.presentationFrames++;
  presentations.add(texture);
  proof.width = texture.width;
  proof.height = texture.height;
  return texture;
};
GPUTexture.prototype.createView = function (...args) {
  const view = renderViews.apply(this, args);
  if (presentations.has(this)) {
    proof.presentationViews++;
    swapViews.add(view);
  } else {
    proof.allocations.textureViews++;
  }
  return view;
};
const requestDevice = GPUAdapter.prototype.requestDevice;
GPUAdapter.prototype.requestDevice = async function (desc = {}) {
  if (!this.features.has('timestamp-query')) {
    throw new Error('Native timestamp-query unavailable');
  }
  const d = await requestDevice.call(this, {
    ...desc,
    requiredFeatures: [...new Set([...(desc.requiredFeatures ?? []), 'timestamp-query'])],
  });
  proof.adapter = Object.fromEntries(
    ['vendor', 'architecture', 'device', 'description'].map((k) => [k, this.info[k]])
  );
  d.addEventListener('uncapturederror', (e) => proof.errors.push(e.error.message));
  proof.device = d;
  return d;
};
const maxQueries = 2048;
let pool;
let resolveBuffer;
let readback;
let active;
function prepareProof() {
  const d = proof.device;
  pool = d.createQuerySet({ type: 'timestamp', count: maxQueries });
  resolveBuffer = d.createBuffer({
    size: maxQueries * 8,
    usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
  });
  readback = d.createBuffer({
    // Resolve in submission order to disjoint byte ranges. The first map occurs after
    // the entire measurement, including the asynchronously loaded transition target.
    size: 2 * 1024 * 1024,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
}
self.captureWindow = (
  frames,
  moving = false,
  transition = false,
  profileAllPasses = false,
  presentedOnly = false
) => {
  if (!pool) {
    prepareProof();
  }
  const b = runtime._backend;
  const sys = runtime._environment.weather;
  const before = { ...proof.allocations };
  const geo = runtime._scene.camera.positionCartographic;
  const startPosition = runtime._scene.camera.frameView.positionWC;
  const originalPose = { x: startPosition.x, y: startPosition.y, z: startPosition.z };
  const orientation = {
    direction: { ...runtime._scene.camera.directionWC },
    up: { ...runtime._scene.camera.upWC },
  };
  const originalTime = runtime._scene.clock.currentTime.clone();
  const origPrepare = runtime._scene.prepareFrame;
  let step = 0;
  if (moving) {
    runtime._scene.prepareFrame = function (timestamp) {
      origPrepare.call(this, timestamp);
      this.camera.setView({
        destination: { x: originalPose.x, y: originalPose.y + ++step * 250, z: originalPose.z },
        orientation,
      });
      this.clock.currentTime.secondsOfDay = originalTime.secondsOfDay + step * 75;
    };
  }
  return new Promise((resolve, reject) => {
    active = {
      frames,
      frame: 0,
      query: 0,
      copiedQueries: 0,
      transition,
      profileAllPasses,
      presentedOnly,
      initialRevision: sys.revision,
      transitionStartFrame: -1,
      completeFrames: 0,
      entries: [],
      progress: [],
      before,
      startSubmits: proof.submits,
      startPresentations: proof.presentationFrames,
      startViews: proof.presentationViews,
      resolve,
      reject,
      cleanup: () => {
        if (moving) {
          runtime._scene.prepareFrame = origPrepare;
          runtime._scene.clock.currentTime = originalTime;
          runtime._scene.camera.setView({ destination: originalPose, orientation });
        }
      },
      size: [b.width, b.height],
      preset: sys.configuration.preset,
      quality: sys.configuration.quality,
      altitude: geo.height,
    };
  });
};
for (const name of ['beginComputePass', 'beginRenderPass']) {
  const original = GPUCommandEncoder.prototype[name];
  GPUCommandEncoder.prototype[name] = function (desc = {}) {
    if (
      active?.presentedOnly &&
      desc.colorAttachments?.some((a) => a && (presentations.has(a.view) || swapViews.has(a.view)))
    ) {
      displayEncoders.add(this);
    }
    const key = classes[desc.label] ?? (active?.profileAllPasses ? 'sharedOther' : undefined);
    if (active && key) {
      const i = active.query;
      if (i + 2 > maxQueries) {
        throw new Error('Weather proof query capacity exceeded');
      }
      active.query += 2;
      active.entries.push([active.frame, key, active.copiedQueries + i]);
      desc = {
        ...desc,
        timestampWrites: { querySet: pool, beginningOfPassWriteIndex: i, endOfPassWriteIndex: i + 1 },
      };
    }
    return original.call(this, desc);
  };
}
const finish = GPUCommandEncoder.prototype.finish;
GPUCommandEncoder.prototype.finish = function (...args) {
  if (active) {
    const w = active;
    if (w.transition) {
      const env = runtime._environment;
      const weather = env.weather;
      if (weather.revision !== w.initialRevision) {
        if (w.transitionStartFrame < 0) {
          w.transitionStartFrame = w.frame;
        }
        const cache = env._current?.clouds?.pass?.weatherGpu?.schedule;
        if (
          weather.transitionProgress === 1 &&
          !weather.loading &&
          cache &&
          !cache.densityDirty &&
          cache.slicesRemaining === 0
        ) {
          w.completeFrames++;
          if (w.completeFrames === 2) {
            w.frames = w.frame + 1;
          }
        }
      }
    }
    if (
      (!w.presentedOnly || displayEncoders.has(this)) &&
      ((w.frame + 1) % (w.profileAllPasses ? 16 : 64) === 0 || w.frame + 1 === w.frames) &&
      w.query > 0
    ) {
      this.resolveQuerySet(pool, 0, w.query, resolveBuffer, 0);
      this.copyBufferToBuffer(resolveBuffer, 0, readback, w.copiedQueries * 8, w.query * 8);
      w.copiedQueries += w.query;
      w.query = 0;
    }
  }
  const command = finish.apply(this, args);
  if (displayEncoders.has(this)) displayCommands.add(command);
  return command;
};
const submit = GPUQueue.prototype.submit;
GPUQueue.prototype.submit = function (...args) {
  const result = submit.apply(this, args);
  proof.submits++;
  // Tile uploads can submit between draws on a descending flight; only the swapchain command ends a visible frame.
  if (active?.presentedOnly && !args[0].some((command) => displayCommands.has(command))) return result;
  if (active) {
    const weather = runtime._environment.weather;
    const gpu = runtime._environment._current?.clouds?.pass?.weatherGpu;
    active.progress.push([weather.transitionProgress, weather.blendWeight, gpu?._styles[24] ?? 0]);
  }
  if (active && ++active.frame === active.frames) {
    const w = active;
    active = undefined;
    const increments = Object.fromEntries(
      Object.keys(w.before).map((k) => [k, proof.allocations[k] - w.before[k]])
    );
    const submits = proof.submits - w.startSubmits;
    const presentationFrames = proof.presentationFrames - w.startPresentations;
    const presentationViews = proof.presentationViews - w.startViews;
    w.cleanup();
    (async () => {
      let data;
      if (w.copiedQueries) {
        await readback.mapAsync(GPUMapMode.READ, 0, w.copiedQueries * 8);
        data = new BigUint64Array(readback.getMappedRange(0, w.copiedQueries * 8).slice(0));
        readback.unmap();
      }
      const rows = Array.from({ length: w.frames }, () => ({
        flashIncident: 0,
        flashRay: 0,
        flashUpsample: 0,
        lightningChannels: 0,
        medium: 0,
        density: 0,
        lighting: 0,
        shadow: 0,
        distant: 0,
        view: 0,
        resolve: 0,
        repair: 0,
        composition: 0,
        sharedAtmosphereView: 0,
        sharedSurface: 0,
        sharedDisplay: 0,
        ...(w.profileAllPasses && { sharedOther: 0, gpuSpan: 0 }),
        total: 0,
      }));
      const counts = {};
      let firstFrame = -1;
      let firstTimestamp;
      for (const [frame, key, i] of w.entries) {
        const ms = Number(data[i + 1] - data[i]) / 1e6;
        rows[frame][key] += ms;
        if (w.profileAllPasses) {
          if (firstFrame !== frame) {
            firstFrame = frame;
            firstTimestamp = data[i];
          }
          rows[frame].gpuSpan = Number(data[i + 1] - firstTimestamp) / 1e6;
        }
        // The surface, view LUT and display also run in clear controls. A medium rebuild
        // in these settled windows is triggered by the weather transition and is charged.
        if (!key.startsWith('shared')) {
          rows[frame].total += ms;
        }
        counts[key] = (counts[key] ?? 0) + 1;
      }
      for (const row of rows) {
        row.flashVolume = row.flashIncident + row.flashRay + row.flashUpsample;
        row.weatherAndDisplay = row.total + row.sharedDisplay;
      }
      const mean = Object.fromEntries(
        Object.keys(rows[0]).map((k) => [k, rows.reduce((v, r) => v + r[k], 0) / w.frames])
      );
      const sorted = rows.map((r) => r.total).sort((a, b) => a - b);
      const passes = Object.fromEntries(
        Object.keys(mean).map((key) => {
          const values = rows.map((r) => r[key]).sort((a, b) => a - b);
          return [
            key,
            {
              mean: mean[key],
              p50: values[Math.ceil(w.frames * 0.5) - 1],
              p95: values[Math.ceil(w.frames * 0.95) - 1],
              max: values.at(-1),
            },
          ];
        })
      );
      w.resolve({
        passes,
        progress: w.progress,
        ...(w.transition && {
          transitionStartFrame: w.transitionStartFrame,
          completeFrames: w.completeFrames,
        }),
        frames: w.frames,
        submits,
        presentationFrames,
        presentationViews,
        allocations: increments,
        counts,
        mean,
        p95: sorted[Math.ceil(w.frames * 0.95) - 1],
        max: sorted.at(-1),
        drawingBuffer: [proof.width, proof.height],
        preset: w.preset,
        quality: w.quality,
        cameraAltitudeMetres: w.altitude,
        rows,
      });
    })().catch(w.reject);
  }
  return result;
};
const slotIds = new WeakMap();
let nextSlotId = 1;
self.proofState = () => {
  const env = runtime._environment;
  const gpu = env?._current?.clouds?.pass?.weatherGpu;
  const history = env?._current?.hdr?._cloudTemporal?.output;
  const volumes = env?._clouds._volumes;
  const slots =
    volumes?.slots.map((slot) => {
      if (!slotIds.has(slot.texture)) {
        slotIds.set(slot.texture, nextSlotId++);
      }
      return {
        id: slotIds.get(slot.texture),
        style: slot.meta?.style ?? null,
        bytes: slot.texture.width * slot.texture.height * slot.texture.depthOrArrayLayers * 4,
      };
    }) ?? [];
  return {
    adapter: proof.adapter,
    fragmentBindings: peakBindings,
    enabledFeatures: [...proof.device.features],
    history: history && {
      color: history.color.texture.format,
      front: history.front.texture.format,
      moments: history.moments.texture.format,
    },
    errors: proof.errors,
    width: proof.width,
    height: proof.height,
    submits: proof.submits,
    env: env?.snapshot().status,
    weather: env?.weatherSnapshot(),
    gpu: gpu?.lightingDispatches,
    slots,
    mix: gpu?._styles[24],
    cyclone: gpu?._clouds.hasCycloneVolume ?? false,
    noiseResident: !!volumes?._noise,
    wetness: env?.weather.surfaceWetness,
  };
};

// Inspect the published full history behind a real opaque box between frames, outside timing windows.
self.readWeatherOcclusion = async (target) => {
  const h = runtime._environment._current.hdr._cloudTemporal.history;
  const frame = h.frames[h.readIndex];
  const side = 32;
  const pitch = 256;
  let px = h.width / 2,
    py = h.height / 2;
  if (target) {
    const m = runtime._scene.camera.frameView.viewProjection;
    const clip = [0, 1, 3].map(
      (i) => m[i] * target.x + m[4 + i] * target.y + m[8 + i] * target.z + m[12 + i]
    );
    px = (0.5 + (0.5 * clip[0]) / clip[2]) * h.width;
    py = (0.5 - (0.5 * clip[1]) / clip[2]) * h.height;
  }
  const x = Math.floor((px - side / 2) / 4) * 4,
    y = Math.floor((py - side / 2) / 4) * 4;
  const plane = side * pitch;
  const device = proof.device;
  const buffer = device.createBuffer({
    size: 2 * plane + (side / 4) * pitch,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    const encoder = device.createCommandEncoder();
    for (const [texture, offset, scale] of [
      [frame.complete.texture, 0, 1],
      [frame.moments.texture, plane, 1],
      [h.current.truncatedLimit.texture, 2 * plane, 4],
    ]) {
      encoder.copyTextureToBuffer(
        { texture, origin: [x / scale, y / scale] },
        { buffer, offset, bytesPerRow: pitch },
        [side / scale, side / scale]
      );
    }
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const values = new DataView(buffer.getMappedRange());
    let nonzeroMetadata = 0;
    let nonzeroMoments = 0;
    let nearest = Infinity;
    let farthest = -Infinity;
    for (let row = 0; row < side; row++) {
      for (let col = 0; col < side; col++) {
        if (values.getUint16(row * pitch + 2 * col, true) !== 0) nonzeroMetadata++;
        const moment = plane + row * pitch + 8 * col;
        if (values.getFloat32(moment, true) !== 0 || values.getFloat32(moment + 4, true) !== 0) {
          nonzeroMoments++;
        }
      }
    }
    for (let row = 0; row < side / 4; row++) {
      for (let col = 0; col < side / 4; col++) {
        const limit = values.getFloat32(2 * plane + row * pitch + 4 * col, true);
        nearest = Math.min(nearest, limit);
        farthest = Math.max(farthest, limit);
      }
    }
    return { x, y, side, pixels: side * side, nonzeroMetadata, nonzeroMoments, nearest, farthest };
  } finally {
    buffer.destroy();
  }
};
const destroy = GPUDevice.prototype.destroy;
GPUDevice.prototype.destroy = function (...args) {
  pool?.destroy();
  readback?.destroy();
  resolveBuffer?.destroy();
  const b = runtime._backend;
  console.info(
    'WEATHER_FINAL ' +
      JSON.stringify({
        buffers: b.bufferCount,
        textures: b.textureCount,
        bindings: b.bindGroups.getStats(),
        samplers: b._samplers.size,
        shaderModules: b.shaderCompiler.getStats?.(),
        pipelines: b.pipelineCompiler.getStats?.(),
        errors: proof.errors,
      })
  );
  return destroy.apply(this, args);
};
