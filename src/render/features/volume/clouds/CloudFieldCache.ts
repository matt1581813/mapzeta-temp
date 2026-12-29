import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import { resolveCloudShaderTier, type CloudQualityProfile } from '../../../../shared/volume/Clouds.js';
import runtimeFieldCode from './shaders/cloudFieldCache.wgsl';

// The m2 module used the same reduction tail in both entry points.
const mipTail = '  if (all(lid < vec3u(2u))) {';
const legacyTail = runtimeFieldCode.slice(
  runtimeFieldCode.indexOf(mipTail),
  runtimeFieldCode.indexOf('// Runtime-tier (Ultra/High/Med/Low)')
);
const fieldCode = runtimeFieldCode.slice(0, runtimeFieldCode.lastIndexOf(mipTail)) + legacyTail.trimEnd() + '\n';

const LAB_GRID_SIZE = 256;
const LAB_NEAR_SLICES = 32;
const LAB_FAR_SLICES = 24;
const LAB_SLICES = LAB_NEAR_SLICES + LAB_FAR_SLICES;
const MACRO_GRID_SIZE = 256;
const MACRO_SLICES_PER_CASCADE = 32;
const MACRO_TOTAL_SLICES = MACRO_SLICES_PER_CASCADE * 2;
const MACRO_MIP_LEVELS = 4;
const MAX_DRIFT_BEFORE_BURST_METRES = 4500;
const FIELD_REFRESH_DRIFT_METRES = 250;
const FIELD_REFRESH_WIND_METRES = 12;

function fieldUniformsNeedRefresh(next: Float32Array, prev: Float32Array): boolean {
  // Wind advection drift in horizontal metres (cloudFlow.xz)
  if (Math.hypot(next[96]! - prev[96]!, next[98]! - prev[98]!) >= FIELD_REFRESH_WIND_METRES) {
    return true;
  }
  // Local ENU curvature basis drift (camera moved significantly across ellipsoid)
  for (let i = 12; i <= 14; i++) {
    if (Math.abs(next[i]! - prev[i]!) >= 1e-4) {
      return true;
    }
  }
  for (let i = 16; i <= 18; i++) {
    if (Math.abs(next[i]! - prev[i]!) >= 1e-4) {
      return true;
    }
  }
  for (let i = 20; i <= 22; i++) {
    if (Math.abs(next[i]! - prev[i]!) >= 1e-4) {
      return true;
    }
  }
  // Sun / Moon direction & illuminance (skip direction dot when source is inactive / zero-vector)
  if (next[71] !== prev[71]) {
    return true;
  }
  if (next[71]! > 0) {
    const sunDot = next[68]! * prev[68]! + next[69]! * prev[69]! + next[70]! * prev[70]!;
    if (sunDot < 0.99999) {
      return true;
    }
  }
  if (next[79] !== prev[79]) {
    return true;
  }
  if (next[79]! > 0) {
    const moonDot = next[76]! * prev[76]! + next[77]! * prev[77]! + next[78]! * prev[78]!;
    if (moonDot < 0.99999) {
      return true;
    }
  }
  // Planet/atmosphere medium (skip [55] mieScatter.w = apMaxDistKm which varies with camera altitude
  // and is unused by cloudFieldCache) + cloud geometry/weather/seed/organization/lightSteps
  for (let i = 44; i <= 54; i++) {
    if (next[i] !== prev[i]) {
      return true;
    }
  }
  for (let i = 56; i <= 58; i++) {
    if (next[i] !== prev[i]) {
      return true;
    }
  }
  for (let i = 60; i <= 62; i++) {
    if (next[i] !== prev[i]) {
      return true;
    }
  }
  for (let i = 64; i <= 66; i++) {
    if (next[i] !== prev[i]) {
      return true;
    }
  }
  for (let i = 84; i <= 95; i++) {
    if (next[i] !== prev[i]) {
      return true;
    }
  }
  if (next[102] !== prev[102]) {
    return true;
  }
  for (let i = 108; i <= 111; i++) {
    if (next[i] !== prev[i]) {
      return true;
    }
  }
  return false;
}

function wgslFract(x: number): number {
  return x - Math.floor(x);
}

/** Views borrowed until destroy. `columns` is a 2-layer 2D array (0=near, 1=far); `lighting/source/orders` are Z-packed 3D atlases. */
export interface CloudFieldCache {
  readonly columns: GPUTextureView;
  readonly lighting: GPUTextureView;
  readonly source: GPUTextureView;
  readonly orders: GPUTextureView;
  encode(pass: GPUComputePassEncoder): void;
  destroy(): void;
}

/** Frozen Float64 build metadata for one completed `ManagedCloudFieldCache` generation. */
export interface CloudFieldGenerationMeta {
  readonly anchorWorldEastM: number;
  readonly anchorWorldNorthM: number;
  readonly nearOriginX: number;
  readonly nearOriginY: number;
  readonly farOriginX: number;
  readonly farOriginY: number;
  readonly superFarOriginX: number;
  readonly superFarOriginY: number;
  readonly macroNearOriginX: number;
  readonly macroNearOriginY: number;
  readonly macroMidOriginX: number;
  readonly macroMidOriginY: number;
  readonly gridSize: number;
  readonly nearPitch: number;
  readonly farPitch: number;
  readonly superFarPitch: number;
  readonly macroNearPitch: number;
  readonly macroMidPitch: number;
  readonly generationSerial: number;
}

/** Per-frame input describing current cloud world anchor and whether a full burst rebuild is required. */
export interface CloudFieldFrameCapture {
  readonly cloudUniforms: Float32Array;
  readonly anchorWorldEastM: number;
  readonly anchorWorldNorthM: number;
  readonly forceBurst: boolean;
}

/** One complete readable generation of the merged two-cascade volumetric cloud field cache. */
export interface CloudFieldGenerationViews {
  readonly columns: GPUTextureView;
  readonly lighting: GPUTextureView;
  readonly source: GPUTextureView;
  readonly orders: GPUTextureView;
  readonly macroField: GPUTextureView;
}

/**
 * Scene Worker managed two-cascade field cache supporting both single-frame `reference` builds
 * and dependency-ordered, Z-sliced, double-buffered time-sliced builds (`high`/`medium`/`low`).
 */
export interface ManagedCloudFieldCache {
  readonly generations: readonly [CloudFieldGenerationViews, CloudFieldGenerationViews];
  readonly gridSize: number;
  readonly nearSlices: number;
  readonly farSlices: number;
  readonly activeFrontIndex: 0 | 1;
  readonly frontMeta: CloudFieldGenerationMeta;
  /** True when this frame actually staged a burst or time-sliced cache update pass. */
  readonly hasWork: boolean;
  /** True when Mip 1..3 of `macroField` must be reduced in a separate compute pass after `encode()`. */
  readonly hasPyramidWork: boolean;
  /** Prepare build slice or burst snapshot before encoding; never mutates committed front state. */
  captureFrame(input: CloudFieldFrameCapture): void;
  /** Encode either the current time-slice or a 1-frame burst rebuild into the active compute pass. */
  encode(pass: GPUComputePassEncoder): void;
  /** Encode single-dispatch 3-level 3D Max-Mass Pyramid build in its own disjoint-subresource compute pass. */
  encodePyramid(pass: GPUComputePassEncoder): void;
  /** Advance slice cursor or atomically publish completed back generation strictly on accepted submit. */
  settleFrame(accepted: boolean): void;
  /** Force next frame to run a full burst rebuild (e.g. teleport, content edit, solar/lunar handover). */
  invalidate(): void;
  destroy(): void;
}

function buildGenerationMeta(
  anchorWorldEastM: number,
  anchorWorldNorthM: number,
  gridSize: number,
  generationSerial: number
): CloudFieldGenerationMeta {
  const nearPitch = 13000 / gridSize;
  const farPitch = 84000 / gridSize;
  const superFarPitch = 260000 / gridSize;
  const half = 0.5 * (gridSize - 1);
  const macroNearPitch = 20480 / MACRO_GRID_SIZE;
  const macroMidPitch = 73728 / MACRO_GRID_SIZE;
  const macroHalf = 0.5 * (MACRO_GRID_SIZE - 1);
  return {
    anchorWorldEastM,
    anchorWorldNorthM,
    nearOriginX: half + wgslFract(anchorWorldEastM / nearPitch + 0.5),
    nearOriginY: half + wgslFract(anchorWorldNorthM / nearPitch + 0.5),
    farOriginX: half + wgslFract(anchorWorldEastM / farPitch + 0.5),
    farOriginY: half + wgslFract(anchorWorldNorthM / farPitch + 0.5),
    superFarOriginX: half + wgslFract(anchorWorldEastM / superFarPitch + 0.5),
    superFarOriginY: half + wgslFract(anchorWorldNorthM / superFarPitch + 0.5),
    macroNearOriginX: macroHalf + wgslFract(anchorWorldEastM / macroNearPitch + 0.5),
    macroNearOriginY: macroHalf + wgslFract(anchorWorldNorthM / macroNearPitch + 0.5),
    macroMidOriginX: macroHalf + wgslFract(anchorWorldEastM / macroMidPitch + 0.5),
    macroMidOriginY: macroHalf + wgslFract(anchorWorldNorthM / macroMidPitch + 0.5),
    gridSize,
    nearPitch,
    farPitch,
    superFarPitch,
    macroNearPitch,
    macroMidPitch,
    generationSerial,
  };
}

/** Standalone lab field cache using merged 2D-array columns and Z-atlas lighting. */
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
  const module = device.createShaderModule({ label: 'lcField', code: prefix + '\n' + fieldCode });
  const constants = {
    lcGridSize: LAB_GRID_SIZE,
    lcNearCount: LAB_NEAR_SLICES,
    lcFarCount: LAB_FAR_SLICES,
  };
  const pipeline = (entryPoint: string): Promise<GPUComputePipeline> =>
    device.createComputePipelineAsync({
      label: entryPoint,
      layout: 'auto',
      compute: { module, entryPoint, constants },
    });
  const [build, light, scatter] = await Promise.all([
    pipeline('lcBuildColumns'),
    pipeline('lcBuildLighting'),
    pipeline('lcScatter'),
  ]);
  const textures: GPUTexture[] = [];
  const makeColumns = (label: string): GPUTextureView => {
    const texture = device.createTexture({
      label,
      size: [LAB_GRID_SIZE, LAB_GRID_SIZE, 3],
      dimension: '2d',
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    textures.push(texture);
    return texture.createView({ dimension: '2d-array' });
  };
  const makeVol = (label: string, slices: number): GPUTextureView => {
    const texture = device.createTexture({
      label,
      size: [LAB_GRID_SIZE, LAB_GRID_SIZE, slices],
      dimension: '3d',
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    textures.push(texture);
    return texture.createView({ dimension: '3d' });
  };
  const columns = makeColumns('lcColumnsAtlas');
  const profile = makeVol('lcProfile', LAB_NEAR_SLICES);
  const lighting = makeVol('lcLightingAtlas', LAB_SLICES);
  const seed = makeVol('lcOddSource', LAB_SLICES);
  const odd = makeVol('lcOddOrders', LAB_SLICES);
  const source = makeVol('lcEvenSource', LAB_SLICES);
  const orders = makeVol('lcEvenOrders', LAB_SLICES);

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
  const first = step(
    build,
    [params, wrap],
    field,
    [
      { binding: 0, resource: columns },
      { binding: 1, resource: profile },
    ],
    1
  );
  const oddOutputs = [
    { binding: 5, resource: seed },
    { binding: 6, resource: odd },
  ];
  const direct = step(
    light,
    [params, wrap, linear],
    [...field, { binding: 9, resource: columns }, { binding: 13, resource: profile }],
    [{ binding: 2, resource: lighting }, ...oddOutputs],
    LAB_SLICES
  );
  const evenStep = step(
    scatter,
    [params, linear],
    [
      { binding: 14, resource: seed },
      { binding: 15, resource: odd },
    ],
    [
      { binding: 5, resource: source },
      { binding: 6, resource: orders },
    ],
    LAB_SLICES
  );
  const oddStep = step(
    scatter,
    [params, linear],
    [
      { binding: 14, resource: source },
      { binding: 15, resource: orders },
    ],
    oddOutputs,
    LAB_SLICES
  );
  const steps = [first, direct, evenStep, oddStep, evenStep];
  return {
    columns,
    lighting,
    source,
    orders,
    encode(pass) {
      for (const stage of steps) {
        pass.setPipeline(stage.pipe);
        pass.setBindGroup(0, stage.groups[0]!);
        pass.setBindGroup(1, stage.groups[1]!);
        pass.setBindGroup(2, stage.groups[2]!);
        pass.dispatchWorkgroups(LAB_GRID_SIZE / 8, LAB_GRID_SIZE / 8, stage.slices);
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
 * Uses merged 2D-array columns + Z-atlas lighting (freeing 2 sampled texture slots and 1 storage slot),
 * explicit BindGroupLayouts, shared scratch buffers, and dependency-ordered Z-sliced double buffering.
 */
export async function createManagedCloudFieldCache(
  backend: WebGPUBackend,
  prefix: string,
  profileConfig: CloudQualityProfile,
  liveUniform: GPUBuffer,
  repeat: GPUSampler,
  clamp: GPUSampler,
  noiseView: GPUTextureView,
  weatherView: GPUTextureView,
  detailView: GPUTextureView,
  growthSlicesView: GPUTextureView,
  signal?: AbortSignal
): Promise<ManagedCloudFieldCache> {
  signal?.throwIfAborted();
  const gridSize = profileConfig.fieldGridSize;
  const nearSlices = profileConfig.fieldNearSlices;
  const farSlices = profileConfig.fieldFarSlices;
  const totalSlices = nearSlices + farSlices;
  const timeSliced = profileConfig.fieldTimeSliced;
  const tierIndex = resolveCloudShaderTier(profileConfig.quality);
  const useMacroCache = tierIndex > 0;
  const lightingChunks =
    timeSliced && tierIndex === 1
      ? Math.max(totalSlices, profileConfig.fieldLightingChunks)
      : Math.max(1, profileConfig.fieldLightingChunks);
  const workgroupsXY = gridSize / 8;
  const colChunks = timeSliced && tierIndex === 1 ? 16 : 1;
  const colChunkWorkgroupsY = Math.ceil(workgroupsXY / colChunks);
  const colChunkRows = colChunkWorkgroupsY * 8;
  const macroWorkgroupsXY = MACRO_GRID_SIZE / 8;
  const macroChunks = useMacroCache ? (timeSliced ? (tierIndex === 1 ? 16 : 8) : 1) : 0;
  const macroChunkWorkgroupsY = macroChunks > 0 ? Math.ceil(macroWorkgroupsXY / macroChunks) : 0;
  const macroChunkRows = macroChunkWorkgroupsY * 8;
  const chunkSlices = Math.ceil(totalSlices / lightingChunks);
  const scatterChunks = timeSliced && tierIndex === 1 ? 9 : 1;
  const scatterChunkSlices = Math.ceil(totalSlices / scatterChunks);

  const textures: GPUTexture[] = [];
  const groups: BindGroupRecord[] = [];
  const pipelines: PipelineHandle<GPUComputePipeline>[] = [];
  let module: ShaderModuleHandle | undefined;
  let buildUniformBuf: GPUBuffer | undefined;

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
      if (buildUniformBuf !== undefined) {
        backend.releaseBufferResource(buildUniformBuf);
      }
    }
    textures.length = 0;
    buildUniformBuf = undefined;
  };

  try {
    const code = prefix + '\n' + (useMacroCache ? runtimeFieldCode : fieldCode);
    const pyramidEntry = tierIndex === 0 ? 'lcBuildMacroPyramid' : 'lcBuildMacroPyramidRuntime';
    const source = await createShaderSource({
      id: `mapzeta/clouds/fieldCache/g${gridSize}_n${nearSlices}_f${farSlices}_t${tierIndex}_${tierIndex === 0 ? 'm2' : 'm4'}`,
      stage: 'compute',
      code,
      entryPoints: [
        'lcBuildColumns',
        'lcBuildLighting',
        'lcScatter',
        'lcBuildMacroVolume',
        pyramidEntry,
      ],
    });
    module = await backend.shaderCompiler.acquireModule({ source });
    signal?.throwIfAborted();

    const CS = GPUShaderStage.COMPUTE;
    const uboEntry: GPUBindGroupLayoutEntry = { binding: 0, visibility: CS, buffer: { type: 'uniform' } };
    const wrapEntry: GPUBindGroupLayoutEntry = { binding: 1, visibility: CS, sampler: { type: 'filtering' } };
    const clampEntry: GPUBindGroupLayoutEntry = {
      binding: 2,
      visibility: CS,
      sampler: { type: 'filtering' },
    };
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
    const tex2dArray = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: CS,
      texture: { sampleType: 'float', viewDimension: '2d-array' },
    });
    const stor2dArray = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: CS,
      storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d-array' },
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
      macroG2,
      pyramidG1,
      pyramidG2,
      lightG0,
      lightG1,
      lightG2,
      scatterG0,
      scatterG1,
      scatterG2,
    ] = await Promise.all([
      backend.bindGroupLayouts.getOrCreate({ entries: [] }),
      backend.bindGroupLayouts.getOrCreate({ entries: [uboEntry, wrapEntry] }),
      backend.bindGroupLayouts.getOrCreate({ entries: [tex3d(4), tex2d(5), tex3d(6), tex2dArray(11)] }),
      backend.bindGroupLayouts.getOrCreate({ entries: [stor2dArray(0), stor3d(1)] }),
      backend.bindGroupLayouts.getOrCreate({ entries: [stor3d(3)] }),
      backend.bindGroupLayouts.getOrCreate({ entries: [tex3d(12)] }),
      backend.bindGroupLayouts.getOrCreate({ entries: [stor3d(7), stor3d(8), stor3d(9)] }),
      backend.bindGroupLayouts.getOrCreate({ entries: [uboEntry, wrapEntry, clampEntry] }),
      backend.bindGroupLayouts.getOrCreate({
        entries: [tex3d(4), tex2d(5), tex3d(6), tex2dArray(9), tex2dArray(11), tex3d(13)],
      }),
      backend.bindGroupLayouts.getOrCreate({ entries: [stor3d(2), stor3d(5), stor3d(6)] }),
      backend.bindGroupLayouts.getOrCreate({ entries: [uboEntry, clampEntry] }),
      backend.bindGroupLayouts.getOrCreate({ entries: [tex3d(14), tex3d(15)] }),
      backend.bindGroupLayouts.getOrCreate({ entries: [stor3d(5), stor3d(6)] }),
    ]);
    signal?.throwIfAborted();

    const gridConstants = {
      lcGridSize: gridSize,
      lcNearCount: nearSlices,
      lcFarCount: farSlices,
    };
    const buildConstants = {
      ...gridConstants,
      lcTier: tierIndex,
    };
    const makePipe = async (
      entryPoint: string,
      layouts: readonly [BindGroupLayoutRecord, BindGroupLayoutRecord, BindGroupLayoutRecord],
      constants: Record<string, number>
    ): Promise<GPUComputePipeline> => {
      const pl = await backend.pipelineLayouts.getOrCreate([layouts[0], layouts[1], layouts[2], emptyLayout]);
      const handle = await backend.pipelineCompiler.acquireCompute({
        layout: pl,
        compute: { module: module!, entryPoint, constants },
      });
      pipelines.push(handle);
      return handle.pipeline!;
    };

    const [buildPipe, macroPipe, pyramidPipe, lightPipe, scatterPipe] = await Promise.all([
      makePipe('lcBuildColumns', [buildG0, buildG1, buildG2], buildConstants),
      makePipe('lcBuildMacroVolume', [buildG0, buildG1, macroG2], buildConstants),
      makePipe(pyramidEntry, [emptyLayout, pyramidG1, pyramidG2], {}),
      makePipe('lcBuildLighting', [lightG0, lightG1, lightG2], buildConstants),
      makePipe('lcScatter', [scatterG0, scatterG1, scatterG2], buildConstants),
    ]);
    signal?.throwIfAborted();

    const makeColumns = (label: string): GPUTextureView => {
      const texture = backend.createTextureResource({
        label,
        size: [gridSize, gridSize, 3],
        dimension: '2d',
        format: 'rgba16float',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      });
      textures.push(texture);
      return backend.createTextureView(texture, { dimension: '2d-array' });
    };
    const makeVol = (label: string, slices: number): GPUTextureView => {
      const texture = backend.createTextureResource({
        label,
        size: [gridSize, gridSize, slices],
        dimension: '3d',
        format: 'rgba16float',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      });
      textures.push(texture);
      return backend.createTextureView(texture, { dimension: '3d' });
    };

    // Shared scratch buffers (profile + odd ping-pong pair) never read directly by March.
    const profileTex = makeVol('MapZeta cloud field profile', nearSlices);
    const scratchSource = makeVol('MapZeta cloud field scratch source', totalSlices);
    const scratchOrders = makeVol('MapZeta cloud field scratch orders', totalSlices);

    interface InternalGenViews {
      readonly publicViews: CloudFieldGenerationViews;
      readonly macroMip0View: GPUTextureView;
      readonly macroMip1View: GPUTextureView;
      readonly macroMip2View: GPUTextureView;
      readonly macroMip3View: GPUTextureView;
    }

    const allocGen = (tag: string): InternalGenViews => {
      const macroTex = backend.createTextureResource({
        label: `MapZeta cloud field ${tag} macro 3D pyramid`,
        size: useMacroCache ? [MACRO_GRID_SIZE, MACRO_GRID_SIZE, MACRO_TOTAL_SLICES] : [4, 4, 4],
        mipLevelCount: useMacroCache ? MACRO_MIP_LEVELS : 1,
        dimension: '3d',
        format: 'rgba16float',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      });
      textures.push(macroTex);
      const macroFullView = backend.createTextureView(macroTex, {
        dimension: '3d',
        baseMipLevel: 0,
        mipLevelCount: useMacroCache ? MACRO_MIP_LEVELS : 1,
      });
      const mipView = (level: number): GPUTextureView =>
        backend.createTextureView(macroTex, {
          dimension: '3d',
          baseMipLevel: useMacroCache ? level : 0,
          mipLevelCount: 1,
        });
      return {
        publicViews: {
          columns: makeColumns(`MapZeta cloud field ${tag} columns`),
          lighting: makeVol(`MapZeta cloud field ${tag} lighting`, totalSlices),
          source: makeVol(`MapZeta cloud field ${tag} source`, totalSlices),
          orders: makeVol(`MapZeta cloud field ${tag} orders`, totalSlices),
          macroField: macroFullView,
        },
        macroMip0View: mipView(0),
        macroMip1View: mipView(1),
        macroMip2View: mipView(2),
        macroMip3View: mipView(3),
      };
    };

    const gen0 = allocGen('gen0');
    const gen1 = timeSliced ? allocGen('gen1') : gen0;
    const generations: readonly [CloudFieldGenerationViews, CloudFieldGenerationViews] = [
      gen0.publicViews,
      gen1.publicViews,
    ];

    // Time-sliced mode freezes F0 build uniforms in its own uniform buffer so live camera/wind edits never shear in-flight slices.
    if (timeSliced) {
      buildUniformBuf = backend.createBufferResource({
        label: 'MapZeta cloud field frozen build uniforms',
        size: 112 * 4,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
    }
    const cacheUniformBuf = buildUniformBuf ?? liveUniform;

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

    interface GenBindSet {
      readonly buildOut: GPUBindGroup;
      readonly macroOut: GPUBindGroup;
      readonly pyramidIn: GPUBindGroup;
      readonly pyramidOut: GPUBindGroup;
      readonly lightIn: GPUBindGroup;
      readonly lightOut: GPUBindGroup;
      readonly scatterOut: GPUBindGroup;
      readonly scatterBackIn: GPUBindGroup;
    }

    const bindGen = async (ig: InternalGenViews): Promise<GenBindSet> => {
      const g = ig.publicViews;
      const [buildOut, macroOut, pyramidIn, pyramidOut, lightIn, lightOut, scatterOut, scatterBackIn] =
        await Promise.all([
          bind(buildG2, [
            [0, g.columns],
            [1, profileTex],
          ]),
          bind(macroG2, [[3, ig.macroMip0View]]),
          bind(pyramidG1, [[12, ig.macroMip0View]]),
          bind(pyramidG2, [
            [7, ig.macroMip1View],
            [8, ig.macroMip2View],
            [9, ig.macroMip3View],
          ]),
          bind(lightG1, [
            [4, noiseView],
            [5, weatherView],
            [6, detailView],
            [9, g.columns],
            [11, growthSlicesView],
            [13, profileTex],
          ]),
          bind(lightG2, [
            [2, g.lighting],
            [5, scratchSource],
            [6, scratchOrders],
          ]),
          bind(scatterG2, [
            [5, g.source],
            [6, g.orders],
          ]),
          bind(scatterG1, [
            [14, g.source],
            [15, g.orders],
          ]),
        ]);
      return { buildOut, macroOut, pyramidIn, pyramidOut, lightIn, lightOut, scatterOut, scatterBackIn };
    };

    const [emptyG, b0, b1, l0, s0, sScratchIn, sScratchOut, set0] = await Promise.all([
      bind(emptyLayout, []),
      bind(buildG0, [
        [0, cacheUniformBuf],
        [1, repeat],
      ]),
      bind(buildG1, [
        [4, noiseView],
        [5, weatherView],
        [6, detailView],
        [11, growthSlicesView],
      ]),
      bind(lightG0, [
        [0, cacheUniformBuf],
        [1, repeat],
        [2, clamp],
      ]),
      bind(scatterG0, [
        [0, cacheUniformBuf],
        [2, clamp],
      ]),
      bind(scatterG1, [
        [14, scratchSource],
        [15, scratchOrders],
      ]),
      bind(scatterG2, [
        [5, scratchSource],
        [6, scratchOrders],
      ]),
      bindGen(gen0),
    ]);
    const set1 = timeSliced ? await bindGen(gen1) : set0;
    const genSets: readonly [GenBindSet, GenBindSet] = [set0, set1];
    signal?.throwIfAborted();

    const frozenCopy = new Float32Array(112);
    const frontUniformSnapshot = new Float32Array(112);
    const zOffsetWrite = new Float32Array(1);
    const totalSliceSteps = colChunks + macroChunks + lightingChunks + 3 * scatterChunks;

    let frontIdx: 0 | 1 = 0;
    let frontValid = false;
    let genSerial = 0;
    let frontMeta: CloudFieldGenerationMeta = buildGenerationMeta(0, 0, gridSize, 0);
    let backMeta: CloudFieldGenerationMeta = frontMeta;
    let stepCursor = 0;
    let burstStaged = false;
    let burstMeta: CloudFieldGenerationMeta = frontMeta;
    let sliceStaged = false;
    let sliceTargetGen: 0 | 1 = 0;
    let sliceStepIndex = 0;
    let pyramidStaged = false;
    let pyramidTargetGen: 0 | 1 = 0;
    let gen1Prewarmed = !timeSliced;

    const dispatchStage = (
      pass: GPUComputePassEncoder,
      pipe: GPUComputePipeline,
      g0: GPUBindGroup,
      g1: GPUBindGroup,
      g2: GPUBindGroup,
      slices: number,
      wgY: number = workgroupsXY
    ): void => {
      pass.setPipeline(pipe);
      pass.setBindGroup(0, g0);
      pass.setBindGroup(1, g1);
      pass.setBindGroup(2, g2);
      pass.dispatchWorkgroups(workgroupsXY, wgY, slices);
    };

    return {
      generations,
      gridSize,
      nearSlices,
      farSlices,
      get activeFrontIndex(): 0 | 1 {
        return frontIdx;
      },
      get frontMeta(): CloudFieldGenerationMeta {
        return burstStaged ? burstMeta : frontMeta;
      },
      get hasWork(): boolean {
        return burstStaged || sliceStaged;
      },
      get hasPyramidWork(): boolean {
        return pyramidStaged;
      },
      invalidate(): void {
        frontValid = false;
        stepCursor = 0;
      },
      captureFrame(input: CloudFieldFrameCapture): void {
        burstStaged = false;
        sliceStaged = false;
        pyramidStaged = false;

        if (!timeSliced) {
          // Reference synchronous mode: liveUniform already has ozoneExtinction.w = 0, rebuild gen0 every frame.
          frontIdx = 0;
          frontMeta = buildGenerationMeta(
            input.anchorWorldEastM,
            input.anchorWorldNorthM,
            gridSize,
            genSerial + 1
          );
          burstStaged = true;
          burstMeta = frontMeta;
          pyramidStaged = useMacroCache;
          pyramidTargetGen = 0;
          return;
        }

        const driftM = frontValid
          ? Math.hypot(
              input.anchorWorldEastM - frontMeta.anchorWorldEastM,
              input.anchorWorldNorthM - frontMeta.anchorWorldNorthM
            )
          : Infinity;
        const needBurst = !frontValid || input.forceBurst || driftM > MAX_DRIFT_BEFORE_BURST_METRES;

        if (needBurst) {
          frozenCopy.set(input.cloudUniforms);
          frozenCopy[63] = 0; // zOffset = 0 for full burst
          backend.device.queue.writeBuffer(cacheUniformBuf, 0, frozenCopy);
          burstMeta = buildGenerationMeta(
            input.anchorWorldEastM,
            input.anchorWorldNorthM,
            gridSize,
            genSerial + 1
          );
          // Synchronous burst writes directly into frontIdx before march; frontMeta getter exposes burstMeta until settleFrame.
          burstStaged = true;
          pyramidStaged = useMacroCache;
          pyramidTargetGen = frontIdx;
          return;
        }

        // Steady-state Z-sliced double-buffered build into back = 1 - frontIdx.
        // Skip starting a new 8-frame rebuild when the published front generation is still valid
        // (pure camera rotation, static scene, or sub-40m drift already compensated by lcActiveFieldShift).
        if (
          stepCursor === 0 &&
          driftM < FIELD_REFRESH_DRIFT_METRES &&
          !fieldUniformsNeedRefresh(input.cloudUniforms, frontUniformSnapshot)
        ) {
          return;
        }
        const backIdx: 0 | 1 = frontIdx === 0 ? 1 : 0;
        sliceTargetGen = backIdx;
        sliceStepIndex = stepCursor;
        if (stepCursor === 0) {
          frozenCopy.set(input.cloudUniforms);
          frozenCopy[63] = 0;
          backend.device.queue.writeBuffer(cacheUniformBuf, 0, frozenCopy);
          backMeta = buildGenerationMeta(
            input.anchorWorldEastM,
            input.anchorWorldNorthM,
            gridSize,
            genSerial + 1
          );
        } else if (stepCursor < colChunks) {
          zOffsetWrite[0] = stepCursor * colChunkRows;
          backend.device.queue.writeBuffer(cacheUniformBuf, 63 * 4, zOffsetWrite);
        } else if (stepCursor < colChunks + macroChunks) {
          const macroIdx = stepCursor - colChunks;
          zOffsetWrite[0] = macroIdx * macroChunkRows;
          backend.device.queue.writeBuffer(cacheUniformBuf, 63 * 4, zOffsetWrite);
        } else if (stepCursor < colChunks + macroChunks + lightingChunks) {
          const chunkIdx = stepCursor - colChunks - macroChunks;
          zOffsetWrite[0] = chunkIdx * chunkSlices;
          backend.device.queue.writeBuffer(cacheUniformBuf, 63 * 4, zOffsetWrite);
        } else {
          const scatterSub = (stepCursor - colChunks - macroChunks - lightingChunks) % scatterChunks;
          zOffsetWrite[0] = scatterSub * scatterChunkSlices;
          backend.device.queue.writeBuffer(cacheUniformBuf, 63 * 4, zOffsetWrite);
        }
        sliceStaged = true;
        if (useMacroCache && stepCursor + 1 >= totalSliceSteps) {
          pyramidStaged = true;
          pyramidTargetGen = backIdx;
        }
      },
      encode(pass: GPUComputePassEncoder): void {
        if (burstStaged) {
          if (!gen1Prewarmed) {
            gen1Prewarmed = true;
            const backSet = genSets[frontIdx === 0 ? 1 : 0];
            pass.setPipeline(buildPipe);
            pass.setBindGroup(0, b0);
            pass.setBindGroup(1, b1);
            pass.setBindGroup(2, backSet.buildOut);
            pass.dispatchWorkgroups(1, 1, 1);
            if (useMacroCache) {
              pass.setPipeline(macroPipe);
              pass.setBindGroup(0, b0);
              pass.setBindGroup(1, b1);
              pass.setBindGroup(2, backSet.macroOut);
              pass.dispatchWorkgroups(1, 1, 1);
            }
            pass.setPipeline(lightPipe);
            pass.setBindGroup(0, l0);
            pass.setBindGroup(1, backSet.lightIn);
            pass.setBindGroup(2, backSet.lightOut);
            pass.dispatchWorkgroups(1, 1, 1);
            pass.setPipeline(scatterPipe);
            pass.setBindGroup(0, s0);
            pass.setBindGroup(1, sScratchIn);
            pass.setBindGroup(2, backSet.scatterOut);
            pass.dispatchWorkgroups(1, 1, 1);
          }
          const set = genSets[frontIdx];
          dispatchStage(pass, buildPipe, b0, b1, set.buildOut, 1);
          if (useMacroCache) {
            pass.setPipeline(macroPipe);
            pass.setBindGroup(0, b0);
            pass.setBindGroup(1, b1);
            pass.setBindGroup(2, set.macroOut);
            pass.dispatchWorkgroups(macroWorkgroupsXY, macroWorkgroupsXY, 1);
          }
          dispatchStage(pass, lightPipe, l0, set.lightIn, set.lightOut, totalSlices);
          dispatchStage(pass, scatterPipe, s0, sScratchIn, set.scatterOut, totalSlices);
          dispatchStage(pass, scatterPipe, s0, set.scatterBackIn, sScratchOut, totalSlices);
          dispatchStage(pass, scatterPipe, s0, sScratchIn, set.scatterOut, totalSlices);
          return;
        }
        if (!sliceStaged) {
          return;
        }
        const set = genSets[sliceTargetGen];
        if (sliceStepIndex < colChunks) {
          const yStartWg = sliceStepIndex * colChunkWorkgroupsY;
          const wgY = Math.max(0, Math.min(colChunkWorkgroupsY, workgroupsXY - yStartWg));
          if (wgY > 0) {
            dispatchStage(pass, buildPipe, b0, b1, set.buildOut, 1, wgY);
          }
        } else if (sliceStepIndex < colChunks + macroChunks) {
          const macroIdx = sliceStepIndex - colChunks;
          const yStartWg = macroIdx * macroChunkWorkgroupsY;
          const wgY = Math.max(0, Math.min(macroChunkWorkgroupsY, macroWorkgroupsXY - yStartWg));
          if (wgY > 0) {
            pass.setPipeline(macroPipe);
            pass.setBindGroup(0, b0);
            pass.setBindGroup(1, b1);
            pass.setBindGroup(2, set.macroOut);
            pass.dispatchWorkgroups(macroWorkgroupsXY, wgY, 1);
          }
        } else if (sliceStepIndex < colChunks + macroChunks + lightingChunks) {
          const chunkIdx = sliceStepIndex - colChunks - macroChunks;
          const zStart = chunkIdx * chunkSlices;
          const count = Math.max(0, Math.min(chunkSlices, totalSlices - zStart));
          if (count > 0) {
            dispatchStage(pass, lightPipe, l0, set.lightIn, set.lightOut, count);
          }
        } else {
          const rel = sliceStepIndex - colChunks - macroChunks - lightingChunks;
          const scatterIdx = Math.floor(rel / scatterChunks); // 0, 1, 2
          const scatterSub = rel % scatterChunks;
          const zStart = scatterSub * scatterChunkSlices;
          const count = Math.max(0, Math.min(scatterChunkSlices, totalSlices - zStart));
          if (count > 0) {
            if (scatterIdx === 0) {
              dispatchStage(pass, scatterPipe, s0, sScratchIn, set.scatterOut, count);
            } else if (scatterIdx === 1) {
              dispatchStage(pass, scatterPipe, s0, set.scatterBackIn, sScratchOut, count);
            } else {
              dispatchStage(pass, scatterPipe, s0, sScratchIn, set.scatterOut, count);
            }
          }
        }
      },
      encodePyramid(pass: GPUComputePassEncoder): void {
        if (!pyramidStaged || !useMacroCache) {
          return;
        }
        const set = genSets[pyramidTargetGen];
        pass.setPipeline(pyramidPipe);
        pass.setBindGroup(0, emptyG);
        pass.setBindGroup(1, set.pyramidIn);
        pass.setBindGroup(2, set.pyramidOut);
        pass.dispatchWorkgroups(MACRO_GRID_SIZE / 8, MACRO_GRID_SIZE / 8, MACRO_TOTAL_SLICES / 8);
      },
      settleFrame(accepted: boolean): void {
        const wasBurst = burstStaged;
        const wasSlice = sliceStaged;
        burstStaged = false;
        sliceStaged = false;
        pyramidStaged = false;
        if (!accepted) {
          return;
        }
        if (wasBurst) {
          frontValid = true;
          genSerial = burstMeta.generationSerial;
          frontMeta = burstMeta;
          frontUniformSnapshot.set(frozenCopy);
          stepCursor = 0;
          return;
        }
        if (wasSlice) {
          if (stepCursor + 1 >= totalSliceSteps) {
            // Atomically publish completed back generation as new front!
            frontIdx = sliceTargetGen;
            genSerial = backMeta.generationSerial;
            frontMeta = backMeta;
            frontUniformSnapshot.set(frozenCopy);
            stepCursor = 0;
          } else {
            stepCursor++;
          }
        }
      },
      destroy: cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
