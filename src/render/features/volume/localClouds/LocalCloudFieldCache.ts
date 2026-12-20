import fieldCode from './shaders/localCloudFieldCache.wgsl';

const GRID_SIZE = 256;
const NEAR_SLICES = 32;
const FAR_SLICES = 24;
const SLICES = NEAR_SLICES + FAR_SLICES;

/** Views are borrowed until destroy. Both order atlases store near slices before far slices. */
export interface LocalCloudFieldCache {
  readonly columns: GPUTextureView;
  readonly lighting: GPUTextureView;
  readonly columnsFar: GPUTextureView;
  readonly lightingFar: GPUTextureView;
  readonly source: GPUTextureView;
  readonly orders: GPUTextureView;
  encode(pass: GPUComputePassEncoder): void;
  destroy(): void;
}

/** Owns the two cascades and both transport pairs. Input textures and samplers remain renderer-owned. */
export async function createLocalCloudFieldCache(
  device: GPUDevice,
  prefix: string,
  uniform: GPUBuffer,
  repeat: GPUSampler,
  clamp: GPUSampler,
  noise: GPUTexture,
  weather: GPUTexture,
  detail: GPUTexture
): Promise<LocalCloudFieldCache> {
  const module = device.createShaderModule({ label: 'lcField', code: prefix + fieldCode });
  const pipeline = (entryPoint: string): Promise<GPUComputePipeline> =>
    device.createComputePipelineAsync({ label: entryPoint, layout: 'auto', compute: { module, entryPoint } });
  const [build, light, scatter] = await Promise.all([
    pipeline('lcBuildColumns'),
    pipeline('lcBuildLighting'),
    pipeline('lcScatter'),
  ]);
  const textures: GPUTexture[] = [];
  const grid = (label: string, slices = 1): GPUTextureView => {
    const texture = device.createTexture({
      label,
      size: [GRID_SIZE, GRID_SIZE, slices],
      dimension: slices === 1 ? '2d' : '3d',
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    textures.push(texture);
    return texture.createView();
  };
  const columns = grid('lcColumns');
  const columnsFar = grid('lcColumnsFar');
  const profile = grid('lcProfile', NEAR_SLICES);
  const lighting = grid('lcLighting', NEAR_SLICES);
  const lightingFar = grid('lcLightingFar', FAR_SLICES);
  const seed = grid('lcOddSource', SLICES);
  const odd = grid('lcOddOrders', SLICES);
  const source = grid('lcEvenSource', SLICES);
  const orders = grid('lcEvenOrders', SLICES);

  const params = { binding: 0, resource: { buffer: uniform } };
  const wrap = { binding: 1, resource: repeat };
  const linear = { binding: 2, resource: clamp };
  const field = [
    { binding: 4, resource: noise.createView() },
    { binding: 5, resource: weather.createView() },
    { binding: 6, resource: detail.createView() },
  ];
  const step = (
    pipe: GPUComputePipeline,
    shared: GPUBindGroupEntry[],
    inputs: GPUBindGroupEntry[],
    outputs: GPUBindGroupEntry[],
    slices: number
  ) => {
    const groups = [shared, inputs, outputs].map((entries, index) =>
      device.createBindGroup({ layout: pipe.getBindGroupLayout(index), entries })
    );
    return { pipe, groups, slices };
  };
  const first = step(build, [params, wrap], field, [
    { binding: 0, resource: columns },
    { binding: 1, resource: profile },
    { binding: 3, resource: columnsFar },
  ], 1);
  const oddOutputs = [{ binding: 5, resource: seed }, { binding: 6, resource: odd }];
  const direct = step(light, [params, wrap, linear], [
    ...field,
    { binding: 9, resource: columns },
    { binding: 11, resource: columnsFar },
    { binding: 13, resource: profile },
  ], [
    { binding: 2, resource: lighting },
    { binding: 4, resource: lightingFar },
    ...oddOutputs,
  ], SLICES);
  const evenStep = step(scatter, [params, linear], [
    { binding: 14, resource: seed },
    { binding: 15, resource: odd },
  ], [
    { binding: 5, resource: source },
    { binding: 6, resource: orders },
  ], SLICES);
  const oddStep = step(scatter, [params, linear], [
    { binding: 14, resource: source },
    { binding: 15, resource: orders },
  ], oddOutputs, SLICES);
  // Dispatch boundaries separate writes from filtered reads in the same compute pass.
  const steps = [first, direct, evenStep, oddStep, evenStep];
  return {
    columns,
    lighting,
    columnsFar,
    lightingFar,
    source,
    orders,
    encode(pass) {
      for (const stage of steps) {
        pass.setPipeline(stage.pipe);
        pass.setBindGroup(0, stage.groups[0]!);
        pass.setBindGroup(1, stage.groups[1]!);
        pass.setBindGroup(2, stage.groups[2]!);
        pass.dispatchWorkgroups(GRID_SIZE / 8, GRID_SIZE / 8, stage.slices);
      }
    },
    destroy() {
      for (const texture of textures) {
        texture.destroy();
      }
    },
  };
}
