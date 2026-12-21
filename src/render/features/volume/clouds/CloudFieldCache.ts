import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import fieldCode from './shaders/cloudFieldCache.wgsl';

const GRID_SIZE = 256;
const NEAR_SLICES = 32;
const FAR_SLICES = 24;
const SLICES = NEAR_SLICES + FAR_SLICES;

/** Views are borrowed until destroy. Both order atlases store near slices before far slices. */
export interface CloudFieldCache {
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
export async function createCloudFieldCache(
  device: GPUDevice,
  prefix: string,
  uniform: GPUBuffer,
  repeat: GPUSampler,
  clamp: GPUSampler,
  noise: GPUTexture,
  weather: GPUTexture,
  detail: GPUTexture
): Promise<CloudFieldCache> {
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

/**
 * WebGPUBackend & ShaderSystem managed two-cascade field cache for the main Scene Worker.
 * Uses explicit BindGroupLayouts (no layout:'auto'), tracked textures, and safe retirement.
 */
export async function createManagedCloudFieldCache(
  backend: WebGPUBackend,
  prefix: string,
  uniform: GPUBuffer,
  repeat: GPUSampler,
  clamp: GPUSampler,
  noiseView: GPUTextureView,
  weatherView: GPUTextureView,
  detailView: GPUTextureView,
  signal?: AbortSignal
): Promise<CloudFieldCache> {
  signal?.throwIfAborted();
  const textures: GPUTexture[] = [];
  const groups: BindGroupRecord[] = [];
  const pipelines: PipelineHandle<GPUComputePipeline>[] = [];
  let module: ShaderModuleHandle | undefined;

  const cleanup = (): void => {
    for (const g of groups) {
      backend.bindGroups.release(g);
      if (backend.bindGroups.getReferenceCount(g.key) === 0) {
        backend.bindGroups.invalidate(g.key);
      }
    }
    groups.length = 0;
    for (const p of pipelines) {
      backend.pipelineCompiler.release(p);
    }
    pipelines.length = 0;
    if (module !== undefined) {
      backend.shaderCompiler.release(module);
      module = undefined;
    }
    if (!backend.destroyed) {
      for (const t of textures) {
        backend.releaseTextureResource(t);
      }
    }
    textures.length = 0;
  };

  try {
    const code = prefix + '\n' + fieldCode;
    const source = await createShaderSource({
      id: 'mapzeta/clouds/fieldCache',
      stage: 'compute',
      code,
      entryPoints: ['lcBuildColumns', 'lcBuildLighting', 'lcScatter'],
    });
    module = await backend.shaderCompiler.acquireModule({ source });
    signal?.throwIfAborted();

    const CS = GPUShaderStage.COMPUTE;
    const uboEntry: GPUBindGroupLayoutEntry = { binding: 0, visibility: CS, buffer: { type: 'uniform' } };
    const wrapEntry: GPUBindGroupLayoutEntry = { binding: 1, visibility: CS, sampler: { type: 'filtering' } };
    const clampEntry: GPUBindGroupLayoutEntry = { binding: 2, visibility: CS, sampler: { type: 'filtering' } };
    const tex3d = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: CS,
      texture: { sampleType: 'float', viewDimension: '3d' },
    });
    const tex2d = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: CS,
      texture: { sampleType: 'float', viewDimension: '2d' },
    });
    const stor2d = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: CS,
      storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
    });
    const stor3d = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: CS,
      storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' },
    });

    const [
      emptyLayout,
      buildG0,
      buildG1,
      buildG2,
      lightG0,
      lightG1,
      lightG2,
      scatterG0,
      scatterG1,
      scatterG2,
    ] = await Promise.all([
      backend.bindGroupLayouts.getOrCreate({ entries: [] }),
      backend.bindGroupLayouts.getOrCreate({ entries: [uboEntry, wrapEntry] }),
      backend.bindGroupLayouts.getOrCreate({ entries: [tex3d(4), tex2d(5), tex3d(6)] }),
      backend.bindGroupLayouts.getOrCreate({ entries: [stor2d(0), stor3d(1), stor2d(3)] }),
      backend.bindGroupLayouts.getOrCreate({ entries: [uboEntry, wrapEntry, clampEntry] }),
      backend.bindGroupLayouts.getOrCreate({
        entries: [tex3d(4), tex2d(5), tex3d(6), tex2d(9), tex2d(11), tex3d(13)],
      }),
      backend.bindGroupLayouts.getOrCreate({ entries: [stor3d(2), stor3d(4), stor3d(5), stor3d(6)] }),
      backend.bindGroupLayouts.getOrCreate({ entries: [uboEntry, clampEntry] }),
      backend.bindGroupLayouts.getOrCreate({ entries: [tex3d(14), tex3d(15)] }),
      backend.bindGroupLayouts.getOrCreate({ entries: [stor3d(5), stor3d(6)] }),
    ]);
    signal?.throwIfAborted();

    const makePipe = async (
      entryPoint: string,
      layouts: readonly [BindGroupLayoutRecord, BindGroupLayoutRecord, BindGroupLayoutRecord]
    ): Promise<GPUComputePipeline> => {
      const pl = await backend.pipelineLayouts.getOrCreate([layouts[0], layouts[1], layouts[2], emptyLayout]);
      const handle = await backend.pipelineCompiler.acquireCompute({
        layout: pl,
        compute: { module: module!, entryPoint },
      });
      pipelines.push(handle);
      return handle.pipeline!;
    };

    const [buildPipe, lightPipe, scatterPipe] = await Promise.all([
      makePipe('lcBuildColumns', [buildG0, buildG1, buildG2]),
      makePipe('lcBuildLighting', [lightG0, lightG1, lightG2]),
      makePipe('lcScatter', [scatterG0, scatterG1, scatterG2]),
    ]);
    signal?.throwIfAborted();

    const grid = (label: string, slices = 1): GPUTextureView => {
      const texture = backend.createTextureResource({
        label,
        size: [GRID_SIZE, GRID_SIZE, slices],
        dimension: slices === 1 ? '2d' : '3d',
        format: 'rgba16float',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      });
      textures.push(texture);
      return backend.createTextureView(texture, { dimension: slices === 1 ? '2d' : '3d' });
    };

    const columns = grid('MapZeta cloud columns near');
    const columnsFar = grid('MapZeta cloud columns far');
    const profile = grid('MapZeta cloud profile', NEAR_SLICES);
    const lighting = grid('MapZeta cloud lighting near', NEAR_SLICES);
    const lightingFar = grid('MapZeta cloud lighting far', FAR_SLICES);
    const seed = grid('MapZeta cloud odd source', SLICES);
    const odd = grid('MapZeta cloud odd orders', SLICES);
    const sourceView = grid('MapZeta cloud even source', SLICES);
    const orders = grid('MapZeta cloud even orders', SLICES);

    const bind = async (
      layout: BindGroupLayoutRecord,
      entries: readonly (readonly [number, GPUBuffer | GPUSampler | GPUTextureView])[]
    ): Promise<GPUBindGroup> => {
      const rec = await backend.bindGroups.getOrCreate({
        layout,
        bindings: entries.map(([binding, res]) => ({ binding, resource: backend.resources.get(res) })),
      });
      groups.push(rec);
      return rec.bindGroup!;
    };

    const [
      b0,
      b1,
      b2,
      l0,
      l1,
      l2,
      s0,
      sEvenIn,
      sEvenOut,
      sOddIn,
      sOddOut,
    ] = await Promise.all([
      bind(buildG0, [[0, uniform], [1, repeat]]),
      bind(buildG1, [[4, noiseView], [5, weatherView], [6, detailView]]),
      bind(buildG2, [[0, columns], [1, profile], [3, columnsFar]]),
      bind(lightG0, [[0, uniform], [1, repeat], [2, clamp]]),
      bind(lightG1, [
        [4, noiseView],
        [5, weatherView],
        [6, detailView],
        [9, columns],
        [11, columnsFar],
        [13, profile],
      ]),
      bind(lightG2, [[2, lighting], [4, lightingFar], [5, seed], [6, odd]]),
      bind(scatterG0, [[0, uniform], [2, clamp]]),
      bind(scatterG1, [[14, seed], [15, odd]]),
      bind(scatterG2, [[5, sourceView], [6, orders]]),
      bind(scatterG1, [[14, sourceView], [15, orders]]),
      bind(scatterG2, [[5, seed], [6, odd]]),
    ]);
    signal?.throwIfAborted();

    const stages = [
      { pipe: buildPipe, groups: [b0, b1, b2] as const, slices: 1 },
      { pipe: lightPipe, groups: [l0, l1, l2] as const, slices: SLICES },
      { pipe: scatterPipe, groups: [s0, sEvenIn, sEvenOut] as const, slices: SLICES },
      { pipe: scatterPipe, groups: [s0, sOddIn, sOddOut] as const, slices: SLICES },
      { pipe: scatterPipe, groups: [s0, sEvenIn, sEvenOut] as const, slices: SLICES },
    ];

    return {
      columns,
      lighting,
      columnsFar,
      lightingFar,
      source: sourceView,
      orders,
      encode(pass) {
        for (const stage of stages) {
          pass.setPipeline(stage.pipe);
          pass.setBindGroup(0, stage.groups[0]);
          pass.setBindGroup(1, stage.groups[1]);
          pass.setBindGroup(2, stage.groups[2]);
          pass.dispatchWorkgroups(GRID_SIZE / 8, GRID_SIZE / 8, stage.slices);
        }
      },
      destroy: cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
