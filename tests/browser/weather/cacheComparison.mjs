// Native diagnostic invoked after the timing windows. Both modes use identical earth-fixed sample positions.
const probeCount = 40 * 40 * 20;
let realtimePredictions;
self.compareSolarCache = async (quality) => {
  let gpu;
  const deadline = performance.now() + 90000;
  while (performance.now() < deadline) {
    gpu = runtime._environment._current?.clouds?.pass?.weatherGpu;
    if (
      gpu?.quality === quality &&
      !gpu.schedule.densityDirty &&
      gpu.schedule.slicesRemaining === 0 &&
      !gpu.system.loading
    ) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  if (gpu?.quality !== quality || gpu.schedule.densityDirty || gpu.schedule.slicesRemaining) {
    throw Error('Solar cache did not settle');
  }
  const device = proof.device;
  const realtime = quality === 'realtime';
  const images = [
    [0, gpu._clouds.samplers[0], 'wrap'],
    [1, gpu._sampler, 'clamp'],
    [2, gpu.volumes.slots[0].view, '3d'],
    [3, gpu.volumes.slots[1].view, '3d'],
    [4, gpu.densityView, '3d'],
    [5, gpu.volumes.noiseView, '3d'],
    [7, gpu._clouds.globalMapView, '2d'],
    [17, gpu._clouds.cycloneVolumeView, '3d'],
  ];
  if (realtime) {
    images.push([6, gpu._sky, '3d'], [18, gpu._sun, '3d']);
  }
  const layouts = images.map(([binding, , kind]) => ({
    binding,
    visibility: GPUShaderStage.COMPUTE,
    ...(kind === 'wrap' || kind === 'clamp'
      ? { sampler: { type: 'filtering' } }
      : { texture: { sampleType: 'float', viewDimension: kind } }),
  }));
  const imageLayout = device.createBindGroupLayout({ entries: layouts });
  const imagesGroup = device.createBindGroup({
    layout: imageLayout,
    entries: images.map(([binding, resource]) => ({ binding, resource })),
  });
  const outLayout = device.createBindGroupLayout({
    entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }],
  });
  const size = probeCount * 48;
  const result = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const readback = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  try {
    const outGroup = device.createBindGroup({
      layout: outLayout,
      entries: [{ binding: 0, resource: { buffer: result } }],
    });
    const module = device.createShaderModule({
      label: 'Matched solar and sky positions',
      code: self.solarProbeSources[quality],
    });
    const pipeline = await device.createComputePipelineAsync({
      compute: { module, entryPoint: 'samplePredictions' },
      layout: device.createPipelineLayout({
        bindGroupLayouts: [gpu.state.layout.layout, outLayout, imageLayout],
      }),
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, gpu.state.group.bindGroup);
    pass.setBindGroup(1, outGroup);
    pass.setBindGroup(2, imagesGroup);
    pass.dispatchWorkgroups(Math.ceil(probeCount / 64));
    pass.end();
    encoder.copyBufferToBuffer(result, 0, readback, 0, size);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const data = new Float32Array(readback.getMappedRange().slice(0));
    readback.unmap();
    if (realtime) {
      realtimePredictions = data;
      return;
    }
    const channels = Array.from({ length: 11 }, () => ({ absolute: [], sum: 0, squared: 0 }));
    let occupied = 0;
    for (let i = 0; i < data.length; i += 12) {
      if (data[i + 3] <= 0.00001) {
        continue;
      }
      occupied++;
      for (let c = 0; c < 11; c++) {
        const lane = c < 3 ? c : c + 1;
        const d = realtimePredictions[i + lane] - data[i + lane];
        const ch = channels[c];
        ch.absolute.push(Math.abs(d));
        ch.sum += d;
        ch.squared += d * d;
      }
    }
    if (!occupied) {
      throw Error('No occupied matched samples');
    }
    const statistics = channels.map(({ absolute, sum, squared }) => {
      absolute.sort((a, b) => a - b);
      return {
        mae: absolute.reduce((a, b) => a + b, 0) / occupied,
        bias: sum / occupied,
        rmse: Math.sqrt(squared / occupied),
        p95: absolute[Math.ceil(0.95 * occupied) - 1],
      };
    });
    return {
      positions: probeCount,
      occupied,
      sky: statistics.slice(0, 3),
      solar: statistics.slice(3, 7),
      solarWithMicroShadow: statistics.slice(7),
      sunElevationDegrees: (Math.asin(gpu._values[6]) * 180) / Math.PI,
    };
  } finally {
    result.destroy();
    readback.destroy();
  }
};
