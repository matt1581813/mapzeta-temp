import fieldCode from './shaders/localCloudFieldCache.wgsl';

const GRID_SIZE = 128;
const SLICES = 10;

/** Persistent weather-cell grid and lighting volume owned by the lab renderer. */
export interface LocalCloudFieldCache {
  readonly columns: GPUTextureView;
  readonly lighting: GPUTextureView;
  encode(pass: GPUComputePassEncoder): void;
  destroy(): void;
}

/** Prepare both dispatches once. Only the density profile is private to the compute pass. */
export async function createLocalCloudFieldCache(
  device: GPUDevice,
  prefix: string,
  uniform: GPUBuffer,
  repeat: GPUSampler,
  clamp: GPUSampler,
  noise: GPUTexture,
  weather: GPUTexture
): Promise<LocalCloudFieldCache> {
  const module = device.createShaderModule({ label: 'lcField', code: prefix + fieldCode });
  const [build, light] = await Promise.all([
    device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'lcBuildColumns' } }),
    device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'lcBuildLighting' } }),
  ]);
  const usage = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING;
  const columnTex = device.createTexture({
    label: 'lcColumns',
    size: [GRID_SIZE, GRID_SIZE],
    format: 'rgba16float',
    usage,
  });
  const volume = (label: string): GPUTexture =>
    device.createTexture({
      label,
      size: [GRID_SIZE, GRID_SIZE, SLICES],
      dimension: '3d',
      format: 'rgba16float',
      usage,
    });
  const profileTex = volume('lcProfile');
  const lightTex = volume('lcLighting');
  const columns = columnTex.createView();
  const profile = profileTex.createView();
  const lighting = lightTex.createView();

  // Auto layouts are entry-point specific. Do not bind a sampled view in its writing dispatch.
  const group = (pipe: GPUComputePipeline, index: number, entries: GPUBindGroupEntry[]): GPUBindGroup =>
    device.createBindGroup({ layout: pipe.getBindGroupLayout(index), entries });
  const params = { binding: 0, resource: { buffer: uniform } };
  const buildParams = group(build, 0, [params, { binding: 1, resource: repeat }]);
  const buildInputs = group(build, 1, [
    { binding: 4, resource: noise.createView() },
    { binding: 5, resource: weather.createView() },
  ]);
  const buildOutputs = group(build, 2, [
    { binding: 0, resource: columns },
    { binding: 1, resource: profile },
  ]);
  const lightParams = group(light, 0, [params, { binding: 2, resource: clamp }]);
  const lightInputs = group(light, 1, [
    { binding: 9, resource: columns },
    { binding: 11, resource: profile },
  ]);
  const lightOutputs = group(light, 2, [{ binding: 2, resource: lighting }]);

  return {
    columns,
    lighting,
    encode(pass) {
      pass.setPipeline(build);
      pass.setBindGroup(0, buildParams);
      pass.setBindGroup(1, buildInputs);
      pass.setBindGroup(2, buildOutputs);
      pass.dispatchWorkgroups(GRID_SIZE / 8, GRID_SIZE / 8);
      pass.setPipeline(light);
      pass.setBindGroup(0, lightParams);
      pass.setBindGroup(1, lightInputs);
      pass.setBindGroup(2, lightOutputs);
      pass.dispatchWorkgroups(GRID_SIZE / 8, GRID_SIZE / 8);
    },
    destroy() {
      profileTex.destroy();
      lightTex.destroy();
      columnTex.destroy();
    },
  };
}
