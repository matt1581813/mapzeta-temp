import fieldCode from './shaders/localCloudFieldCache.wgsl';

const GRID_SIZE = 256;
const NEAR_SLICES = 32;
const FAR_SLICES = 24;

/** The lab renderer borrows the four sampled views until it destroys this cache. */
export interface LocalCloudFieldCache {
  readonly columns: GPUTextureView;
  readonly lighting: GPUTextureView;
  readonly columnsFar: GPUTextureView;
  readonly lightingFar: GPUTextureView;
  encode(pass: GPUComputePassEncoder): void;
  destroy(): void;
}

/** Prepare both cascades and their shared density/optical-depth scratch volume once. */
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
  const grid = (label: string, slices = 1): GPUTexture =>
    device.createTexture({
      label,
      size: [GRID_SIZE, GRID_SIZE, slices],
      dimension: slices === 1 ? '2d' : '3d',
      format: 'rgba16float',
      usage,
    });
  const columnTex = grid('lcColumns');
  const farColumnTex = grid('lcColumnsFar');
  const profileTex = grid('lcProfile', NEAR_SLICES);
  const lightTex = grid('lcLighting', NEAR_SLICES);
  const farLightTex = grid('lcLightingFar', FAR_SLICES);
  const columns = columnTex.createView();
  const columnsFar = farColumnTex.createView();
  const profile = profileTex.createView();
  const lighting = lightTex.createView();
  const lightingFar = farLightTex.createView();

  // Entry-point-specific auto layouts keep reads and writes in separate dispatches.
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
    { binding: 3, resource: columnsFar },
  ]);
  const lightParams = group(light, 0, [params, { binding: 2, resource: clamp }]);
  const lightInputs = group(light, 1, [
    { binding: 9, resource: columns },
    { binding: 11, resource: columnsFar },
    { binding: 13, resource: profile },
  ]);
  const lightOutputs = group(light, 2, [
    { binding: 2, resource: lighting },
    { binding: 4, resource: lightingFar },
  ]);

  return {
    columns,
    lighting,
    columnsFar,
    lightingFar,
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
      pass.dispatchWorkgroups(GRID_SIZE / 8, GRID_SIZE / 8, 2);
    },
    destroy() {
      profileTex.destroy();
      lightTex.destroy();
      farLightTex.destroy();
      columnTex.destroy();
      farColumnTex.destroy();
    },
  };
}
