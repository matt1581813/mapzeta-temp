import type { UnifiedCloudSettings } from '../../../../../shared/volume/UnifiedClouds.js';
import fullscreenTriangleUvVertexCode from '../../../../gpu/shaderLibrary/fullscreenTriangleUvVertex.wgsl';
import scatteringUtilsCode from '../../../../gpu/shaderLibrary/scatteringUtils.wgsl';
import atmosphereSourceIntegralCode from '../../../../gpu/shaderLibrary/atmosphereSourceIntegral.wgsl';
import sceneDepthReconstructionCode from '../../../../gpu/shaderLibrary/sceneDepthReconstruction.wgsl';
import vertexCode from '../shaders/unifiedCloudVertex.wgsl';
import commonCode from '../shaders/unifiedCloudCommon.wgsl';
import atmoLutCode from '../shaders/unifiedCloudAtmoLut.wgsl';
import globalWeatherCode from '../shaders/unifiedCloudGlobalWeather.wgsl';
import weatherCode from '../shaders/unifiedCloudWeather.wgsl';
import fieldCode from '../shaders/unifiedCloudField.wgsl';
import msMlpCode from '../shaders/unifiedCloudMsMlp.wgsl';
import lightGridCode from '../shaders/unifiedCloudLightGrid.wgsl';
import lightingCode from '../shaders/unifiedCloudLighting.wgsl';
import teacherCode from '../shaders/unifiedCloudTeacher.wgsl';
import marchCode from '../shaders/unifiedCloudMarch.wgsl';
import resolveCode from '../shaders/unifiedCloudResolve.wgsl';
import atmosphereViewCode from '../shaders/unifiedCloudAtmosphereView.wgsl';
import highCloudCode from '../shaders/unifiedCloudHigh.wgsl';
import globalPlanetCode from '../shaders/unifiedCloudGlobalPlanet.wgsl';
import compositeCode from '../shaders/unifiedCloudComposite.wgsl';
import sceneCompositeCode from '../shaders/unifiedCloudSceneComposite.wgsl';
import sceneOverCode from '../shaders/unifiedCloudSceneOver.wgsl';
import bloomCode from '../shaders/unifiedCloudBloom.wgsl';
import v2CommonCode from '../shaders/unifiedCloudV2Common.wgsl';
import v2FieldBakeCode from '../shaders/unifiedCloudV2FieldBake.wgsl';
import v2BrickReduceCode from '../shaders/unifiedCloudV2BrickReduce.wgsl';
import v2LightBakeCode from '../shaders/unifiedCloudV2LightBake.wgsl';
import v2MarchDepthStubCode from '../shaders/unifiedCloudV2MarchDepthStub.wgsl';
import v2MarchSceneDepthCode from '../shaders/unifiedCloudV2MarchSceneDepth.wgsl';
import v2MarchCode from '../shaders/unifiedCloudV2March.wgsl';
import {
  V2_PARAMS_BYTES,
  type CloudVolumeCacheLayouts,
  type CloudVolumeCachePipelines,
} from '../cache/CloudVolumeCache.js';
import type { CloudTargetPoolLayouts } from '../targets/CloudRenderTargetPool.js';
import {
  HIGH_SLAB_FADE_METRES,
  PHASE_LUT_BYTES,
  UNIFORM_BYTES,
  UNIFORM_SYNOPTIC_OFFSET,
  buildCompositeConstants,
  type CompositeSpecialization,
} from './CloudFrameStatePacker.js';

export const MARCH_MAT_BINDINGS = new Set([0, 2, 3, 4, 5, 6, 7, 8, 11, 12, 13]);
export const LIGHT_GRID_MAT_BINDINGS = new Set([0, 2, 3, 4, 6, 7, 8, 12, 13]);
export const TEACHER_MAT_BINDINGS = new Set([0, 2, 3, 4, 6, 7, 8, 10, 11, 12, 13]);
export const COMPOSITE_MAT_BINDINGS = new Set([0, 2, 4, 7, 8, 10, 11, 12, 13]);
export const PREPASS_MAT_BINDINGS = new Set([0, 7, 8, 10, 11, 12, 13]);

/**
 * Sampled-texture slot budget locked in Phase 1 (out of WebGPU default 16 per stage).
 * Storage buffers (`ucStbnBuf` at @binding(5)) consume 0 sampled-texture slots.
 */
export const CLOUD_PHASE1_SLOT_BUDGET = {
  atmoCompute: { group1Textures: 2, group2Textures: 0, totalSampledTextures: 2 },
  lightGrid: { group1Textures: 9, group2Textures: 0, totalSampledTextures: 9 },
  march: { group1Textures: 10, group2Textures: 1, totalSampledTextures: 11 },
  teacher: { group1Textures: 11, group2Textures: 1, totalSampledTextures: 12 },
  composite: { group1Textures: 9, group2Textures: 3, totalSampledTextures: 12 },
  sceneCompositePrepass: { group1Textures: 7, group2Textures: 6, totalSampledTextures: 13 },
} as const;

/**
 * Sampled-texture slot budget locked in Phase 2 (aligned with docs/sceneWindCloudAlignment.md):
 *   - Standalone ucMarchV2: 8 (@group(1)) + 1 (@group(2) aerial) = 9 / 16 (7 free slots)
 *   - Scene ucMarchV2:      8 (@group(1)) + 2 (@group(2) aerial + sceneDepth) = 10 / 16 (6 free slots)
 *   - Static march pipeline variants: 3 per mode (<= 6 total, down from 20 in v1)
 */
export const CLOUD_PHASE2_SLOT_BUDGET = {
  marchV2Standalone: { group1Textures: 8, group2Textures: 1, totalSampledTextures: 9 },
  marchV2Scene: { group1Textures: 8, group2Textures: 2, totalSampledTextures: 10 },
  v2StaticMarchVariantsPerMode: 3,
  v2StaticMarchVariantsTotal: 6,
} as const;

export type CloudPipelineVersion = 'v1' | 'v2';

type MarchVariantKey =
  | 'dayVdb'
  | 'dayVdbNoHigh'
  | 'dayVdbGlobal'
  | 'dayVdbGlobalPannus'
  | 'dayAnalytic'
  | 'dayGlobal'
  | 'dayGlobalNoPannus'
  | 'dayDrivenDeck'
  | 'dayDrivenDeckNoPannus'
  | 'dayDrivenDeckNoHigh'
  | 'dayDrivenDeckNoPannusNoHigh'
  | 'dayHighAltGlobal'
  | 'dayHighAltDrivenDeck'
  | 'dayHumilisGlobal'
  | 'dayHumilisAnalyticNoHigh'
  | 'lowAnalytic'
  | 'lowGlobal'
  | 'lowDrivenDeck'
  | 'night'
  | 'lowNight';

interface MarchVariantSpec {
  readonly key: MarchVariantKey;
  readonly label: string;
  readonly constants: Record<string, number>;
}

const MARCH_TARGETS: readonly GPUColorTargetState[] = [{ format: 'rgba16float' }, { format: 'r32float' }];
const RESOLVE_TARGETS: readonly GPUColorTargetState[] = [
  { format: 'rgba16float' },
  { format: 'r32float' },
  { format: 'rg8unorm' },
];
const SKY_SHELL_TARGETS: readonly GPUColorTargetState[] = [
  { format: 'rgba16float' },
  { format: 'rgba16float' },
];
const RGBA16F_TARGET: readonly GPUColorTargetState[] = [{ format: 'rgba16float' }];
const RGBA32F_TARGET: readonly GPUColorTargetState[] = [{ format: 'rgba32float' }];

const MARCH_VARIANT_SPECS: readonly MarchVariantSpec[] = [
  {
    key: 'dayVdb',
    label: 'ucMarchDayVdbPipeline',
    constants: {
      UC_ENABLE_VDB: 1,
      UC_ENABLE_GLOBAL_DRIVE: 0,
      UC_ENABLE_LUNAR: 0,
      UC_ENABLE_PANNUS: 0,
      UC_ENABLE_FINE_SHADOW: 0,
      UC_LOW_ALT_MARCH: 1,
    },
  },
  {
    key: 'dayVdbNoHigh',
    label: 'ucMarchDayVdbNoHighPipeline',
    constants: {
      UC_ENABLE_VDB: 1,
      UC_ENABLE_HIGH: 0,
      UC_ENABLE_GLOBAL_DRIVE: 0,
      UC_ENABLE_LUNAR: 0,
      UC_ENABLE_PANNUS: 0,
      UC_ENABLE_FINE_SHADOW: 0,
      UC_LOW_ALT_MARCH: 1,
    },
  },
  {
    key: 'dayVdbGlobal',
    label: 'ucMarchDayVdbGlobalPipeline',
    constants: {
      UC_ENABLE_VDB: 1,
      UC_ENABLE_GLOBAL_DRIVE: 1,
      UC_ENABLE_LUNAR: 0,
      UC_ENABLE_PANNUS: 0,
      UC_ENABLE_FINE_SHADOW: 0,
      UC_LOW_ALT_MARCH: 1,
    },
  },
  {
    key: 'dayVdbGlobalPannus',
    label: 'ucMarchDayVdbGlobalPannusPipeline',
    constants: {
      UC_ENABLE_VDB: 1,
      UC_ENABLE_GLOBAL_DRIVE: 1,
      UC_ENABLE_LUNAR: 0,
      UC_ENABLE_PANNUS: 1,
      UC_ENABLE_FINE_SHADOW: 0,
      UC_LOW_ALT_MARCH: 1,
    },
  },
  {
    key: 'dayAnalytic',
    label: 'ucMarchDayAnalyticPipeline',
    constants: {
      UC_ENABLE_VDB: 0,
      UC_ENABLE_GLOBAL_DRIVE: 0,
      UC_ENABLE_LUNAR: 0,
      UC_ENABLE_FINE_SHADOW: 0,
    },
  },
  {
    key: 'dayGlobal',
    label: 'ucMarchDayGlobalPipeline',
    constants: {
      UC_ENABLE_VDB: 0,
      UC_ENABLE_GLOBAL_DRIVE: 1,
      UC_ENABLE_LUNAR: 0,
      UC_ENABLE_PANNUS: 1,
      UC_ENABLE_FINE_SHADOW: 0,
    },
  },
  {
    key: 'dayGlobalNoPannus',
    label: 'ucMarchDayGlobalNoPannusPipeline',
    constants: {
      UC_ENABLE_VDB: 0,
      UC_ENABLE_GLOBAL_DRIVE: 1,
      UC_ENABLE_LUNAR: 0,
      UC_ENABLE_PANNUS: 0,
      UC_ENABLE_FINE_SHADOW: 0,
    },
  },
  {
    key: 'dayDrivenDeck',
    label: 'ucMarchDayDrivenDeckPipeline',
    constants: {
      UC_ENABLE_VDB: 0,
      UC_ENABLE_GLOBAL_DRIVE: 1,
      UC_ENABLE_LUNAR: 0,
      UC_ENABLE_PANNUS: 1,
      UC_ENABLE_FINE_SHADOW: 0,
      UC_DRIVEN_DECK: 1,
      UC_LOW_ALT_MARCH: 1,
    },
  },
  {
    key: 'dayDrivenDeckNoPannus',
    label: 'ucMarchDayDrivenDeckNoPannusPipeline',
    constants: {
      UC_ENABLE_VDB: 0,
      UC_ENABLE_GLOBAL_DRIVE: 1,
      UC_ENABLE_LUNAR: 0,
      UC_ENABLE_PANNUS: 0,
      UC_ENABLE_FINE_SHADOW: 0,
      UC_DRIVEN_DECK: 1,
      UC_LOW_ALT_MARCH: 1,
    },
  },
  {
    key: 'dayDrivenDeckNoHigh',
    label: 'ucMarchDayDrivenDeckNoHighPipeline',
    constants: {
      UC_ENABLE_VDB: 0,
      UC_ENABLE_HIGH: 0,
      UC_ENABLE_GLOBAL_DRIVE: 1,
      UC_ENABLE_LUNAR: 0,
      UC_ENABLE_PANNUS: 1,
      UC_ENABLE_FINE_SHADOW: 0,
      UC_DRIVEN_DECK: 1,
      UC_LOW_ALT_MARCH: 1,
    },
  },
  {
    key: 'dayDrivenDeckNoPannusNoHigh',
    label: 'ucMarchDayDrivenDeckNoPannusNoHighPipeline',
    constants: {
      UC_ENABLE_VDB: 0,
      UC_ENABLE_HIGH: 0,
      UC_ENABLE_GLOBAL_DRIVE: 1,
      UC_ENABLE_LUNAR: 0,
      UC_ENABLE_PANNUS: 0,
      UC_ENABLE_FINE_SHADOW: 0,
      UC_DRIVEN_DECK: 1,
      UC_LOW_ALT_MARCH: 1,
    },
  },
  {
    key: 'dayHighAltGlobal',
    label: 'ucMarchDayHighAltGlobalPipeline',
    constants: {
      UC_ENABLE_VDB: 0,
      UC_ENABLE_GLOBAL_DRIVE: 1,
      UC_ENABLE_LUNAR: 0,
      UC_ENABLE_PANNUS: 0,
      UC_ENABLE_FINE_SHADOW: 0,
      UC_HIGH_ALT_MARCH: 1,
    },
  },
  {
    key: 'dayHighAltDrivenDeck',
    label: 'ucMarchDayHighAltDrivenDeckPipeline',
    constants: {
      UC_ENABLE_VDB: 0,
      UC_ENABLE_GLOBAL_DRIVE: 1,
      UC_ENABLE_LUNAR: 0,
      UC_ENABLE_PANNUS: 0,
      UC_ENABLE_FINE_SHADOW: 0,
      UC_DRIVEN_DECK: 1,
      UC_HIGH_ALT_MARCH: 1,
    },
  },
  {
    key: 'dayHumilisGlobal',
    label: 'ucMarchDayHumilisGlobalPipeline',
    constants: {
      UC_ENABLE_VDB: 0,
      UC_ENABLE_GLOBAL_DRIVE: 1,
      UC_ENABLE_LUNAR: 0,
      UC_ENABLE_PANNUS: 0,
      UC_ENABLE_FINE_SHADOW: 0,
      UC_LOW_ALT_MARCH: 1,
      UC_HUMILIS_ONLY: 1,
    },
  },
  {
    key: 'dayHumilisAnalyticNoHigh',
    label: 'ucMarchDayHumilisAnalyticNoHighPipeline',
    constants: {
      UC_ENABLE_VDB: 0,
      UC_ENABLE_HIGH: 0,
      UC_ENABLE_GLOBAL_DRIVE: 0,
      UC_ENABLE_LUNAR: 0,
      UC_ENABLE_PANNUS: 0,
      UC_ENABLE_FINE_SHADOW: 0,
      UC_LOW_ALT_MARCH: 1,
      UC_HUMILIS_ONLY: 1,
    },
  },
  {
    key: 'lowAnalytic',
    label: 'ucMarchLowAnalyticPipeline',
    constants: {
      UC_ENABLE_VDB: 0,
      UC_ENABLE_HIGH: 0,
      UC_ENABLE_GLOBAL_DRIVE: 0,
      UC_ENABLE_LUNAR: 0,
      UC_LOW_TIER: 1,
      UC_ENABLE_FINE_SHADOW: 0,
    },
  },
  {
    key: 'lowGlobal',
    label: 'ucMarchLowGlobalPipeline',
    constants: {
      UC_ENABLE_VDB: 0,
      UC_ENABLE_HIGH: 0,
      UC_ENABLE_GLOBAL_DRIVE: 1,
      UC_ENABLE_LUNAR: 0,
      UC_LOW_TIER: 1,
      UC_ENABLE_FINE_SHADOW: 0,
    },
  },
  {
    key: 'lowDrivenDeck',
    label: 'ucMarchLowDrivenDeckPipeline',
    constants: {
      UC_ENABLE_VDB: 0,
      UC_ENABLE_HIGH: 0,
      UC_ENABLE_GLOBAL_DRIVE: 1,
      UC_ENABLE_LUNAR: 0,
      UC_LOW_TIER: 1,
      UC_ENABLE_FINE_SHADOW: 0,
      UC_DRIVEN_DECK: 1,
      UC_LOW_ALT_MARCH: 1,
    },
  },
  {
    key: 'night',
    label: 'ucMarchNightPipeline',
    constants: {
      UC_ENABLE_VDB: 0,
      UC_ENABLE_SUN: 0,
      UC_ENABLE_LUNAR: 1,
      UC_ENABLE_FINE_SHADOW: 0,
    },
  },
  {
    key: 'lowNight',
    label: 'ucMarchLowNightPipeline',
    constants: {
      UC_ENABLE_VDB: 0,
      UC_ENABLE_SUN: 0,
      UC_ENABLE_LUNAR: 1,
      UC_LOW_TIER: 1,
      UC_ENABLE_FINE_SHADOW: 0,
    },
  },
];

function texEntry(
  binding: number,
  visibility: GPUShaderStageFlags,
  sampleType: GPUTextureSampleType = 'float',
  viewDimension: GPUTextureViewDimension = '2d'
): GPUBindGroupLayoutEntry {
  return {
    binding,
    visibility,
    texture: { sampleType, viewDimension },
  };
}

function fragTexEntry(
  binding: number,
  sampleType: GPUTextureSampleType = 'float',
  viewDimension: GPUTextureViewDimension = '2d'
): GPUBindGroupLayoutEntry {
  return texEntry(binding, GPUShaderStage.FRAGMENT, sampleType, viewDimension);
}

function computeTexEntry(
  binding: number,
  sampleType: GPUTextureSampleType = 'float',
  viewDimension: GPUTextureViewDimension = '2d'
): GPUBindGroupLayoutEntry {
  return texEntry(binding, GPUShaderStage.COMPUTE, sampleType, viewDimension);
}

function fragReadOnlyStorageEntry(binding: number, minBindingSize?: number): GPUBindGroupLayoutEntry {
  return {
    binding,
    visibility: GPUShaderStage.FRAGMENT,
    buffer: {
      type: 'read-only-storage',
      ...(minBindingSize !== undefined ? { minBindingSize } : {}),
    },
  };
}

function createFsPipeline(
  dev: GPUDevice,
  label: string,
  layout: GPUPipelineLayout,
  vertexModule: GPUShaderModule,
  vertexEntryPoint: string,
  fragmentModule: GPUShaderModule,
  fragmentEntryPoint: string,
  targets: readonly GPUColorTargetState[],
  constants?: Record<string, number>
): Promise<GPURenderPipeline> {
  return dev.createRenderPipelineAsync({
    label,
    layout,
    vertex: { module: vertexModule, entryPoint: vertexEntryPoint },
    fragment: {
      module: fragmentModule,
      entryPoint: fragmentEntryPoint,
      ...(constants ? { constants } : {}),
      targets: [...targets],
    },
    primitive: { topology: 'triangle-list' },
  });
}

export interface CloudPipelineCreateArgs {
  readonly device: GPUDevice;
  readonly presentationFormat: GPUTextureFormat;
  readonly enableSceneIntegration: boolean;
  readonly preferVdb: boolean;
  readonly startupCompSpec: CompositeSpecialization;
  readonly pipelineVersion?: CloudPipelineVersion | undefined;
}

/**
 * Owns all WebGPU BindGroupLayouts, ShaderModules, specialized render/compute pipelines,
 * lazy Teacher & secondary warmup tasks, and branchless runtime pipeline selection.
 */
export class CloudPipelineLibrary {
  readonly sceneIntegration: boolean;
  readonly pipelineVersion: CloudPipelineVersion;
  readonly vertexModule: GPUShaderModule;
  readonly bloomVertexModule: GPUShaderModule;

  readonly sharedLayout: GPUBindGroupLayout;
  readonly emptyGroupLayout: GPUBindGroupLayout;
  readonly mipLayout: GPUBindGroupLayout;
  readonly marchMaterialLayout: GPUBindGroupLayout;
  readonly lightGridMaterialLayout: GPUBindGroupLayout;
  readonly teacherMaterialLayout: GPUBindGroupLayout;
  readonly compositeMaterialLayout: GPUBindGroupLayout;
  readonly compositePrepassMaterialLayout: GPUBindGroupLayout;
  readonly atmoComputeMatLayout: GPUBindGroupLayout;
  readonly atmoComputeOutLayout: GPUBindGroupLayout;
  readonly v2CacheLayouts: CloudVolumeCacheLayouts;
  readonly v2MarchMaterialLayout: GPUBindGroupLayout;
  readonly v2MarchPassLayout: GPUBindGroupLayout;
  readonly targetPoolLayouts: CloudTargetPoolLayouts;

  skyViewPipeline!: GPUComputePipeline;
  aerialPipeline!: GPUComputePipeline;
  lightGridPipeline!: GPUComputePipeline;
  v2CachePipelines: CloudVolumeCachePipelines | undefined;
  bloomPrefilterPipeline: GPURenderPipeline | undefined;
  bloomDownPipeline: GPURenderPipeline | undefined;
  bloomUpPipeline: GPURenderPipeline | undefined;
  presentPipeline: GPURenderPipeline | undefined;
  compositePrepassPipeline: GPURenderPipeline | undefined;
  sceneCompositePipeline: GPURenderPipeline | undefined;
  sceneOverPipeline: GPURenderPipeline | undefined;

  private readonly _device: GPUDevice;
  private readonly _presentationFormat: GPUTextureFormat;
  private readonly _compositeSpec: CompositeSpecialization;
  private readonly _marchModule: GPUShaderModule | undefined;
  private readonly _marchPipeLayout: GPUPipelineLayout;
  private readonly _lightGridMod: GPUShaderModule | undefined;
  private readonly _lightGridPipeLayout: GPUPipelineLayout;
  private readonly _teacherPipeLayout: GPUPipelineLayout;
  private readonly _v2FieldBakeMod: GPUShaderModule | undefined;
  private readonly _v2FieldBakePipeLayout: GPUPipelineLayout;
  private readonly _v2BrickMod: GPUShaderModule | undefined;
  private readonly _v2BrickPipeLayout: GPUPipelineLayout;
  private readonly _v2LightBakeMod: GPUShaderModule | undefined;
  private readonly _v2LightBakePipeLayout: GPUPipelineLayout;
  private readonly _v2MarchMod: GPUShaderModule | undefined;
  private readonly _v2MarchPipeLayout: GPUPipelineLayout;
  private readonly _compositeModule: GPUShaderModule | undefined;
  private readonly _compositePipeLayout: GPUPipelineLayout | undefined;
  private readonly _compositePrepassPipeLayout: GPUPipelineLayout | undefined;
  private readonly _bloomMod: GPUShaderModule | undefined;
  private readonly _bloomPipeLayout: GPUPipelineLayout | undefined;
  private readonly _presentPipeLayout: GPUPipelineLayout | undefined;
  private readonly _atmoViewMod: GPUShaderModule;
  private readonly _atmoPipeLayout: GPUPipelineLayout;
  private readonly _resolveMod: GPUShaderModule;
  private readonly _resolvePipeLayout: GPUPipelineLayout;
  private readonly _sceneCompositeMod: GPUShaderModule | undefined;
  private readonly _sceneCompositePipeLayout: GPUPipelineLayout | undefined;
  private readonly _sceneCompositePrepassPipeLayout: GPUPipelineLayout | undefined;
  private readonly _sceneOverMod: GPUShaderModule | undefined;
  private readonly _sceneOverPipeLayout: GPUPipelineLayout | undefined;

  private _marchPipeline: GPURenderPipeline | undefined;
  private _marchPipelineNoVdb: GPURenderPipeline | undefined;
  private readonly _marchVariants = new Map<MarchVariantKey, GPURenderPipeline>();
  private _marchWarmupPromise: Promise<void> | undefined;
  private _marchVariantsWarmupPromise: Promise<void> | undefined;

  private _v2MarchHighDayPipeline: GPURenderPipeline | undefined;
  private _v2MarchLowDayPipeline: GPURenderPipeline | undefined;
  private _v2MarchNightPipeline: GPURenderPipeline | undefined;

  private _resolvePipeline!: GPURenderPipeline;
  private _resolveStationaryPipeline: GPURenderPipeline | undefined;
  private _resolveMovingPipeline: GPURenderPipeline | undefined;

  private _teacherPipeline: GPURenderPipeline | undefined;
  private _teacherCompilePromise: Promise<void> | undefined;

  private _compositeStartupPipeline: GPURenderPipeline | undefined;
  private _compositeFullPipeline: GPURenderPipeline | undefined;
  private _compositeFullWarmupPromise: Promise<void> | undefined;
  private _skyShellPipeline: GPURenderPipeline | undefined;
  private _skyShellNoSlabPipeline: GPURenderPipeline | undefined;
  private _skyShellDayNoSlabPipeline: GPURenderPipeline | undefined;

  private _sceneSkyShellPipeline: GPURenderPipeline | undefined;
  private _sceneSkyShellNoSlabPipeline: GPURenderPipeline | undefined;
  private _sceneSkyShellDayNoSlabPipeline: GPURenderPipeline | undefined;
  private _sceneCompositePrepassPipeline: GPURenderPipeline | undefined;
  private _sceneCompositePrepassLowAltPipeline: GPURenderPipeline | undefined;
  private _sceneCompositePrepassOrbitOnlyPipeline: GPURenderPipeline | undefined;
  private _destroyed = false;

  constructor(args: CloudPipelineCreateArgs) {
    const dev = args.device;
    this._device = dev;
    this._presentationFormat = args.presentationFormat;
    this.sceneIntegration = args.enableSceneIntegration;
    this.pipelineVersion = args.pipelineVersion ?? 'v2';
    this._compositeSpec = args.startupCompSpec;

    this.vertexModule = dev.createShaderModule({ label: 'ucVertex', code: vertexCode });
    this.bloomVertexModule = dev.createShaderModule({
      label: 'ucBloomVertex',
      code: fullscreenTriangleUvVertexCode,
    });

    this.mipLayout = dev.createBindGroupLayout({
      label: 'ucMipLayout',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        fragTexEntry(1),
      ],
    });
    this.sharedLayout = dev.createBindGroupLayout({
      label: 'ucSharedLayout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE,
          buffer: { type: 'uniform', minBindingSize: UNIFORM_BYTES },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE,
          sampler: { type: 'filtering' },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE,
          sampler: { type: 'filtering' },
        },
        {
          binding: 3,
          visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE,
          buffer: { type: 'uniform', minBindingSize: PHASE_LUT_BYTES },
        },
      ],
    });
    this.emptyGroupLayout = dev.createBindGroupLayout({ label: 'ucEmptyLayout', entries: [] });

    const fragMaterialCatalog: readonly GPUBindGroupLayoutEntry[] = [
      fragTexEntry(0, 'float', '2d-array'),
      fragTexEntry(2, 'float', '3d'),
      fragTexEntry(3, 'float', '3d'),
      fragTexEntry(4, 'float', '3d'),
      fragReadOnlyStorageEntry(5),
      fragTexEntry(6, 'float', '3d'),
      fragTexEntry(7, 'float', '2d'),
      fragTexEntry(8, 'float', '2d-array'),
      fragTexEntry(10, 'float', '2d'),
      fragTexEntry(11, 'float', '3d'),
      fragTexEntry(12, 'float', '2d-array'),
      fragTexEntry(13, 'float', '2d-array'),
    ];
    const computeMaterialCatalog: readonly GPUBindGroupLayoutEntry[] = [
      computeTexEntry(0, 'float', '2d-array'),
      computeTexEntry(2, 'float', '3d'),
      computeTexEntry(3, 'float', '3d'),
      computeTexEntry(4, 'float', '3d'),
      computeTexEntry(6, 'float', '3d'),
      computeTexEntry(7, 'float', '2d'),
      computeTexEntry(8, 'float', '2d-array'),
      computeTexEntry(12, 'float', '2d-array'),
      computeTexEntry(13, 'float', '2d-array'),
    ];
    this.marchMaterialLayout = dev.createBindGroupLayout({
      label: 'ucMarchMaterialLayout',
      entries: fragMaterialCatalog.filter((e) => MARCH_MAT_BINDINGS.has(e.binding)),
    });
    this.lightGridMaterialLayout = dev.createBindGroupLayout({
      label: 'ucLightGridMaterialLayout',
      entries: computeMaterialCatalog.filter((e) => LIGHT_GRID_MAT_BINDINGS.has(e.binding)),
    });
    this.teacherMaterialLayout = dev.createBindGroupLayout({
      label: 'ucTeacherMaterialLayout',
      entries: fragMaterialCatalog.filter((e) => TEACHER_MAT_BINDINGS.has(e.binding)),
    });
    this.compositeMaterialLayout = dev.createBindGroupLayout({
      label: 'ucCompositeMaterialLayout',
      entries: fragMaterialCatalog.filter((e) => COMPOSITE_MAT_BINDINGS.has(e.binding)),
    });
    this.compositePrepassMaterialLayout = dev.createBindGroupLayout({
      label: 'ucCompositePrepassMaterialLayout',
      entries: fragMaterialCatalog.filter((e) => PREPASS_MAT_BINDINGS.has(e.binding)),
    });

    this.atmoComputeMatLayout = dev.createBindGroupLayout({
      label: 'ucAtmoComputeMatLayout',
      entries: [computeTexEntry(7, 'float', '2d'), computeTexEntry(8, 'float', '2d-array')],
    });
    this.atmoComputeOutLayout = dev.createBindGroupLayout({
      label: 'ucAtmoComputeOutLayout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' },
        },
      ],
    });

    const v2FieldBakeOutLayout = dev.createBindGroupLayout({
      label: 'ucV2FieldBakeOutLayout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: V2_PARAMS_BYTES },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' },
        },
      ],
    });
    const v2BrickOutLayout = dev.createBindGroupLayout({
      label: 'ucV2BrickOutLayout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: V2_PARAMS_BYTES },
        },
        computeTexEntry(1, 'float', '3d'),
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    });
    const v2LightBakeOutLayout = dev.createBindGroupLayout({
      label: 'ucV2LightBakeOutLayout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: V2_PARAMS_BYTES },
        },
        computeTexEntry(1, 'float', '3d'),
        computeTexEntry(2, 'float', '3d'),
        computeTexEntry(3, 'float', '3d'),
        {
          binding: 4,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' },
        },
      ],
    });
    this.v2CacheLayouts = {
      v2FieldBakeOutLayout,
      v2BrickOutLayout,
      v2LightBakeOutLayout,
    };

    // Cloud v2 March Group 1: EXACTLY 8 sampled textures + 2 read-only storage buffers + 1 UBO.
    this.v2MarchMaterialLayout = dev.createBindGroupLayout({
      label: 'ucV2MarchMaterialLayout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform', minBindingSize: V2_PARAMS_BYTES },
        },
        fragReadOnlyStorageEntry(1),
        fragReadOnlyStorageEntry(2),
        fragTexEntry(3, 'float', '3d'),
        fragTexEntry(4, 'float', '3d'),
        fragTexEntry(5, 'float', '2d'),
        fragTexEntry(6, 'float', '3d'),
        fragTexEntry(7, 'float', '3d'),
        fragTexEntry(8, 'float', '3d'),
        fragTexEntry(9, 'float', '2d'),
        fragTexEntry(10, 'float', '2d-array'),
      ],
    });
    // Cloud v2 March Group 2: 1 sampled texture (standalone -> 9/16 total) or 2 (scene depth -> 10/16 total).
    this.v2MarchPassLayout = dev.createBindGroupLayout({
      label: this.sceneIntegration ? 'ucV2MarchScenePassLayout' : 'ucV2MarchPassLayout',
      entries: this.sceneIntegration
        ? [fragTexEntry(0, 'float', '3d'), fragTexEntry(1, 'depth', '2d')]
        : [fragTexEntry(0, 'float', '3d')],
    });

    const lightGridReadLayout = dev.createBindGroupLayout({
      label: 'ucLightGridReadLayout',
      entries: [fragTexEntry(0, 'float', '3d')],
    });
    const lightGridWriteLayout = dev.createBindGroupLayout({
      label: 'ucLightGridWriteLayout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' },
        },
      ],
    });
    const resolveLayout = dev.createBindGroupLayout({
      label: 'ucResolveLayout',
      entries: [
        fragTexEntry(0, 'float'),
        fragTexEntry(1, 'unfilterable-float'),
        fragTexEntry(2, 'float'),
        fragTexEntry(3, 'unfilterable-float'),
        fragTexEntry(4, 'float'),
      ],
    });
    const teacherLayout = dev.createBindGroupLayout({
      label: 'ucTeacherLayout',
      entries: [fragTexEntry(0, 'unfilterable-float')],
    });

    let compositeLayout: GPUBindGroupLayout | undefined;
    let compositePrepassLayout: GPUBindGroupLayout | undefined;
    let bloomSrcLayout: GPUBindGroupLayout | undefined;
    let presentLayout: GPUBindGroupLayout | undefined;
    let sceneCompositeLayout: GPUBindGroupLayout | undefined;
    let sceneCompositePrepassLayout: GPUBindGroupLayout | undefined;
    let sceneOverLayout: GPUBindGroupLayout | undefined;

    if (!this.sceneIntegration) {
      compositeLayout = dev.createBindGroupLayout({
        label: 'ucCompositeLayout',
        entries: [
          fragTexEntry(0, 'unfilterable-float'),
          fragTexEntry(1, 'unfilterable-float'),
          fragTexEntry(2, 'unfilterable-float'),
        ],
      });
      compositePrepassLayout = dev.createBindGroupLayout({
        label: 'ucCompositePrepassLayout',
        entries: [
          fragTexEntry(0, 'unfilterable-float'),
          fragTexEntry(1, 'unfilterable-float'),
          fragTexEntry(2, 'unfilterable-float'),
          fragTexEntry(4, 'float'),
          fragTexEntry(5, 'float'),
        ],
      });
      bloomSrcLayout = dev.createBindGroupLayout({
        label: 'ucBloomSrcLayout',
        entries: [fragTexEntry(0, 'float')],
      });
      presentLayout = dev.createBindGroupLayout({
        label: 'ucPresentLayout',
        entries: [fragTexEntry(0, 'unfilterable-float'), fragTexEntry(1, 'float')],
      });
    } else {
      sceneCompositeLayout = dev.createBindGroupLayout({
        label: 'ucSceneCompositeLayout',
        entries: [
          fragTexEntry(0, 'unfilterable-float'),
          fragTexEntry(1, 'unfilterable-float'),
          fragTexEntry(3, 'depth'),
        ],
      });
      sceneCompositePrepassLayout = dev.createBindGroupLayout({
        label: 'ucSceneCompositePrepassLayout',
        entries: [
          fragTexEntry(0, 'unfilterable-float'),
          fragTexEntry(1, 'unfilterable-float'),
          fragTexEntry(3, 'depth'),
          fragTexEntry(4, 'float'),
          fragTexEntry(5, 'float'),
          fragTexEntry(6, 'unfilterable-float'),
        ],
      });
      sceneOverLayout = dev.createBindGroupLayout({
        label: 'ucSceneOverLayout',
        entries: [fragTexEntry(0, 'unfilterable-float'), fragTexEntry(1, 'unfilterable-float')],
      });
    }

    this.targetPoolLayouts = {
      lightGridReadLayout,
      lightGridWriteLayout,
      resolveLayout,
      teacherLayout,
      compositeLayout,
      compositePrepassLayout,
      sceneCompositeLayout,
      sceneCompositePrepassLayout,
      sceneOverLayout,
      bloomSrcLayout,
      presentLayout,
    };

    this._atmoViewMod = dev.createShaderModule({
      label: 'ucAtmoView',
      code: [
        scatteringUtilsCode,
        atmosphereSourceIntegralCode,
        commonCode,
        atmoLutCode,
        atmosphereViewCode,
      ].join('\n'),
    });
    if (this.pipelineVersion === 'v1') {
      this._marchModule = dev.createShaderModule({
        label: 'ucMarch',
        code: [
          scatteringUtilsCode,
          atmosphereSourceIntegralCode,
          commonCode,
          atmoLutCode,
          globalWeatherCode,
          weatherCode,
          fieldCode,
          lightingCode,
          marchCode,
        ].join('\n'),
      });
      this._lightGridMod = dev.createShaderModule({
        label: 'ucLightGrid',
        code: [
          scatteringUtilsCode,
          atmosphereSourceIntegralCode,
          commonCode,
          atmoLutCode,
          globalWeatherCode,
          weatherCode,
          fieldCode,
          msMlpCode,
          lightGridCode,
        ].join('\n'),
      });
    } else {
      this._v2FieldBakeMod = dev.createShaderModule({
        label: 'ucV2FieldBake',
        code: [
          scatteringUtilsCode,
          atmosphereSourceIntegralCode,
          commonCode,
          atmoLutCode,
          globalWeatherCode,
          weatherCode,
          fieldCode,
          v2CommonCode,
          v2FieldBakeCode,
        ].join('\n'),
      });
      this._v2BrickMod = dev.createShaderModule({
        label: 'ucV2BrickReduce',
        code: [scatteringUtilsCode, commonCode, v2CommonCode, v2BrickReduceCode].join('\n'),
      });
      this._v2LightBakeMod = dev.createShaderModule({
        label: 'ucV2LightBake',
        code: [
          scatteringUtilsCode,
          atmosphereSourceIntegralCode,
          commonCode,
          atmoLutCode,
          globalWeatherCode,
          weatherCode,
          v2CommonCode,
          v2LightBakeCode,
        ].join('\n'),
      });
      this._v2MarchMod = dev.createShaderModule({
        label: this.sceneIntegration ? 'ucV2MarchScene' : 'ucV2March',
        code: this.sceneIntegration
          ? [
              scatteringUtilsCode,
              atmosphereSourceIntegralCode,
              sceneDepthReconstructionCode,
              commonCode,
              v2CommonCode,
              v2MarchSceneDepthCode,
              v2MarchCode,
            ].join('\n')
          : [
              scatteringUtilsCode,
              atmosphereSourceIntegralCode,
              commonCode,
              v2CommonCode,
              v2MarchDepthStubCode,
              v2MarchCode,
            ].join('\n'),
      });
    }
    this._resolveMod = dev.createShaderModule({
      label: 'ucResolve',
      code: [scatteringUtilsCode, commonCode, resolveCode].join('\n'),
    });

    this._atmoPipeLayout = dev.createPipelineLayout({
      label: 'ucAtmoPipeLayout',
      bindGroupLayouts: [this.sharedLayout, this.atmoComputeMatLayout, this.atmoComputeOutLayout],
    });
    this._lightGridPipeLayout = dev.createPipelineLayout({
      label: 'ucLightGridPipeLayout',
      bindGroupLayouts: [this.sharedLayout, this.lightGridMaterialLayout, lightGridWriteLayout],
    });
    this._marchPipeLayout = dev.createPipelineLayout({
      label: 'ucMarchPipeLayout',
      bindGroupLayouts: [this.sharedLayout, this.marchMaterialLayout, lightGridReadLayout],
    });
    this._teacherPipeLayout = dev.createPipelineLayout({
      label: 'ucTeacherPipeLayout',
      bindGroupLayouts: [this.sharedLayout, this.teacherMaterialLayout, teacherLayout],
    });
    this._v2FieldBakePipeLayout = dev.createPipelineLayout({
      label: 'ucV2FieldBakePipeLayout',
      bindGroupLayouts: [this.sharedLayout, this.lightGridMaterialLayout, v2FieldBakeOutLayout],
    });
    this._v2BrickPipeLayout = dev.createPipelineLayout({
      label: 'ucV2BrickPipeLayout',
      bindGroupLayouts: [this.sharedLayout, this.lightGridMaterialLayout, v2BrickOutLayout],
    });
    this._v2LightBakePipeLayout = dev.createPipelineLayout({
      label: 'ucV2LightBakePipeLayout',
      bindGroupLayouts: [this.sharedLayout, this.lightGridMaterialLayout, v2LightBakeOutLayout],
    });
    this._v2MarchPipeLayout = dev.createPipelineLayout({
      label: 'ucV2MarchPipeLayout',
      bindGroupLayouts: [this.sharedLayout, this.v2MarchMaterialLayout, this.v2MarchPassLayout],
    });
    this._resolvePipeLayout = dev.createPipelineLayout({
      label: 'ucResolvePipeLayout',
      bindGroupLayouts: [this.sharedLayout, this.emptyGroupLayout, resolveLayout],
    });

    if (!this.sceneIntegration) {
      this._compositeModule = dev.createShaderModule({
        label: 'ucComposite',
        code: [
          scatteringUtilsCode,
          atmosphereSourceIntegralCode,
          commonCode,
          atmoLutCode,
          globalWeatherCode,
          weatherCode,
          highCloudCode,
          globalPlanetCode,
          compositeCode,
        ].join('\n'),
      });
      this._bloomMod = dev.createShaderModule({
        label: 'ucBloom',
        code: [scatteringUtilsCode, commonCode, bloomCode].join('\n'),
      });
      this._compositePipeLayout = dev.createPipelineLayout({
        label: 'ucCompositePipeLayout',
        bindGroupLayouts: [this.sharedLayout, this.compositeMaterialLayout, compositeLayout!],
      });
      this._compositePrepassPipeLayout = dev.createPipelineLayout({
        label: 'ucCompositePrepassPipeLayout',
        bindGroupLayouts: [this.sharedLayout, this.compositePrepassMaterialLayout, compositePrepassLayout!],
      });
      this._bloomPipeLayout = dev.createPipelineLayout({
        label: 'ucBloomPipeLayout',
        bindGroupLayouts: [this.sharedLayout, this.emptyGroupLayout, bloomSrcLayout!],
      });
      this._presentPipeLayout = dev.createPipelineLayout({
        label: 'ucPresentPipeLayout',
        bindGroupLayouts: [this.sharedLayout, this.emptyGroupLayout, presentLayout!],
      });
    } else {
      this._sceneCompositeMod = dev.createShaderModule({
        label: 'ucSceneComposite',
        code: [
          scatteringUtilsCode,
          atmosphereSourceIntegralCode,
          sceneDepthReconstructionCode,
          commonCode,
          atmoLutCode,
          globalWeatherCode,
          weatherCode,
          highCloudCode,
          globalPlanetCode,
          compositeCode,
          sceneCompositeCode,
        ].join('\n'),
      });
      this._sceneOverMod = dev.createShaderModule({ label: 'ucSceneOver', code: sceneOverCode });
      this._sceneCompositePipeLayout = dev.createPipelineLayout({
        label: 'ucSceneCompositePipeLayout',
        bindGroupLayouts: [this.sharedLayout, this.compositeMaterialLayout, sceneCompositeLayout!],
      });
      this._sceneCompositePrepassPipeLayout = dev.createPipelineLayout({
        label: 'ucSceneCompositePrepassPipeLayout',
        bindGroupLayouts: [
          this.sharedLayout,
          this.compositePrepassMaterialLayout,
          sceneCompositePrepassLayout!,
        ],
      });
      this._sceneOverPipeLayout = dev.createPipelineLayout({
        label: 'ucSceneOverPipeLayout',
        bindGroupLayouts: [this.emptyGroupLayout, this.emptyGroupLayout, sceneOverLayout!],
      });
    }
  }

  get hasScenePrepass(): boolean {
    return this._sceneSkyShellPipeline !== undefined && this._sceneCompositePrepassPipeline !== undefined;
  }

  async compileInitialPipelines(preferVdb: boolean): Promise<void> {
    const dev = this._device;
    const isStartupCompFull = this._compositeSpec.enableHigh && this._compositeSpec.enableNearSlab;

    const isV2 = this.pipelineVersion === 'v2';

    const corePromise = Promise.all([
      dev.createComputePipelineAsync({
        label: 'ucSkyViewPipeline',
        layout: this._atmoPipeLayout,
        compute: { module: this._atmoViewMod, entryPoint: 'ucSkyViewMain' },
      }),
      dev.createComputePipelineAsync({
        label: 'ucAerialPipeline',
        layout: this._atmoPipeLayout,
        compute: { module: this._atmoViewMod, entryPoint: 'ucAerialPerspectiveMain' },
      }),
      createFsPipeline(
        dev,
        'ucResolvePipeline',
        this._resolvePipeLayout,
        this.vertexModule,
        'ucVertexMain',
        this._resolveMod,
        'ucResolveFragmentMain',
        RESOLVE_TARGETS
      ),
      createFsPipeline(
        dev,
        'ucResolveStationaryPipeline',
        this._resolvePipeLayout,
        this.vertexModule,
        'ucVertexMain',
        this._resolveMod,
        'ucResolveFragmentMain',
        RESOLVE_TARGETS,
        { UC_RESOLVE_STATIONARY_ONLY: 1 }
      ),
      createFsPipeline(
        dev,
        'ucResolveMovingPipeline',
        this._resolvePipeLayout,
        this.vertexModule,
        'ucVertexMain',
        this._resolveMod,
        'ucResolveFragmentMain',
        RESOLVE_TARGETS,
        { UC_RESOLVE_MOVING_ONLY: 1 }
      ),
    ]);

    const startupVariantKeys: readonly MarchVariantKey[] = preferVdb
      ? ['dayVdb', 'dayVdbGlobal', 'dayAnalytic']
      : ['dayAnalytic', 'dayGlobalNoPannus', 'dayHumilisAnalyticNoHigh'];
    const startupVariantSpecs = isV2
      ? []
      : MARCH_VARIANT_SPECS.filter((s) => startupVariantKeys.includes(s.key));

    const v1MarchPromise = !isV2
      ? Promise.all([
          dev.createComputePipelineAsync({
            label: 'ucLightGridPipeline',
            layout: this._lightGridPipeLayout,
            compute: { module: this._lightGridMod!, entryPoint: 'ucLightGridMain' },
          }),
          createFsPipeline(
            dev,
            preferVdb ? 'ucMarchPipeline' : 'ucMarchPipelineNoVdb',
            this._marchPipeLayout,
            this.vertexModule,
            'ucVertexMain',
            this._marchModule!,
            'ucMarchFragmentMain',
            MARCH_TARGETS,
            { UC_ENABLE_VDB: preferVdb ? 1 : 0 }
          ),
          ...startupVariantSpecs.map((spec) =>
            createFsPipeline(
              dev,
              spec.label,
              this._marchPipeLayout,
              this.vertexModule,
              'ucVertexMain',
              this._marchModule!,
              'ucMarchFragmentMain',
              MARCH_TARGETS,
              spec.constants
            )
          ),
        ])
      : Promise.resolve(undefined);

    const v2Promise = isV2
      ? Promise.all([
          dev.createComputePipelineAsync({
            label: 'ucV2ColumnBakePipeline',
            layout: this._v2FieldBakePipeLayout,
            compute: { module: this._v2FieldBakeMod!, entryPoint: 'ucV2ColumnBakeMain' },
          }),
          dev.createComputePipelineAsync({
            label: 'ucV2FieldBakePipeline',
            layout: this._v2FieldBakePipeLayout,
            compute: { module: this._v2FieldBakeMod!, entryPoint: 'ucV2FieldBakeMain' },
          }),
          dev.createComputePipelineAsync({
            label: 'ucV2BrickReducePipeline',
            layout: this._v2BrickPipeLayout,
            compute: { module: this._v2BrickMod!, entryPoint: 'ucV2BrickReduceMain' },
          }),
          dev.createComputePipelineAsync({
            label: 'ucV2BrickDilatePipeline',
            layout: this._v2BrickPipeLayout,
            compute: { module: this._v2BrickMod!, entryPoint: 'ucV2BrickDilateMain' },
          }),
          dev.createComputePipelineAsync({
            label: 'ucV2LightBakePipeline',
            layout: this._v2LightBakePipeLayout,
            compute: { module: this._v2LightBakeMod!, entryPoint: 'ucV2LightBakeMain' },
          }),
          createFsPipeline(
            dev,
            'ucV2MarchHighDayPipeline',
            this._v2MarchPipeLayout,
            this.vertexModule,
            'ucVertexMain',
            this._v2MarchMod!,
            'ucV2MarchFragmentMain',
            MARCH_TARGETS,
            { UC_V2_LOW_TIER: 0, UC_V2_ENABLE_LUNAR: 0 }
          ),
          createFsPipeline(
            dev,
            'ucV2MarchLowDayPipeline',
            this._v2MarchPipeLayout,
            this.vertexModule,
            'ucVertexMain',
            this._v2MarchMod!,
            'ucV2MarchFragmentMain',
            MARCH_TARGETS,
            { UC_V2_LOW_TIER: 1, UC_V2_ENABLE_LUNAR: 0 }
          ),
          createFsPipeline(
            dev,
            'ucV2MarchNightPipeline',
            this._v2MarchPipeLayout,
            this.vertexModule,
            'ucVertexMain',
            this._v2MarchMod!,
            'ucV2MarchFragmentMain',
            MARCH_TARGETS,
            { UC_V2_LOW_TIER: 0, UC_V2_ENABLE_LUNAR: 1 }
          ),
        ])
      : Promise.resolve(undefined);

    const standalonePromise = !this.sceneIntegration
      ? Promise.all([
          createFsPipeline(
            dev,
            isStartupCompFull ? 'ucCompositePipeline' : 'ucCompositeStartupPipeline',
            this._compositePipeLayout!,
            this.vertexModule,
            'ucVertexMain',
            this._compositeModule!,
            'ucCompositeFragmentMain',
            RGBA16F_TARGET,
            buildCompositeConstants(this._compositeSpec)
          ),
          createFsPipeline(
            dev,
            'ucSkyShellPipeline',
            this._compositePipeLayout!,
            this.bloomVertexModule,
            'mzFullscreenUvVertexMain',
            this._compositeModule!,
            'ucSkyShellFragmentMain',
            SKY_SHELL_TARGETS,
            { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 1 }
          ),
          createFsPipeline(
            dev,
            'ucSkyShellNoSlabPipeline',
            this._compositePipeLayout!,
            this.bloomVertexModule,
            'mzFullscreenUvVertexMain',
            this._compositeModule!,
            'ucSkyShellFragmentMain',
            SKY_SHELL_TARGETS,
            { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 0 }
          ),
          createFsPipeline(
            dev,
            'ucSkyShellDayNoSlabPipeline',
            this._compositePipeLayout!,
            this.bloomVertexModule,
            'mzFullscreenUvVertexMain',
            this._compositeModule!,
            'ucSkyShellFragmentMain',
            SKY_SHELL_TARGETS,
            { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 0, UC_ENABLE_LUNAR: 0 }
          ),
          createFsPipeline(
            dev,
            'ucCompositePrepassPipeline',
            this._compositePrepassPipeLayout!,
            this.vertexModule,
            'ucVertexMain',
            this._compositeModule!,
            'ucCompositePrepassMain',
            RGBA16F_TARGET,
            { UC_ENABLE_HIGH: 1 }
          ),
          createFsPipeline(
            dev,
            'ucBloomPrefilterPipeline',
            this._bloomPipeLayout!,
            this.bloomVertexModule,
            'mzFullscreenUvVertexMain',
            this._bloomMod!,
            'ucBloomPrefilterMain',
            RGBA16F_TARGET
          ),
          createFsPipeline(
            dev,
            'ucBloomDownPipeline',
            this._bloomPipeLayout!,
            this.bloomVertexModule,
            'mzFullscreenUvVertexMain',
            this._bloomMod!,
            'ucBloomDownMain',
            RGBA16F_TARGET
          ),
          createFsPipeline(
            dev,
            'ucBloomUpPipeline',
            this._bloomPipeLayout!,
            this.bloomVertexModule,
            'mzFullscreenUvVertexMain',
            this._bloomMod!,
            'ucBloomUpMain',
            [
              {
                format: 'rgba16float',
                blend: {
                  color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
                  alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
                },
              },
            ]
          ),
          createFsPipeline(
            dev,
            'ucPresentPipeline',
            this._presentPipeLayout!,
            this.bloomVertexModule,
            'mzFullscreenUvVertexMain',
            this._bloomMod!,
            'ucPresentFragmentMain',
            [{ format: this._presentationFormat }]
          ),
        ])
      : Promise.resolve(undefined);

    const scenePromise = this.sceneIntegration
      ? Promise.all([
          createFsPipeline(
            dev,
            'ucSceneCompositePipeline',
            this._sceneCompositePipeLayout!,
            this.vertexModule,
            'ucVertexMain',
            this._sceneCompositeMod!,
            'ucSceneCompositeFragmentMain',
            RGBA16F_TARGET,
            { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 1 }
          ),
          createFsPipeline(
            dev,
            'ucSceneSkyShellPipeline',
            this._sceneCompositePipeLayout!,
            this.bloomVertexModule,
            'mzFullscreenUvVertexMain',
            this._sceneCompositeMod!,
            'ucSceneSkyShellFragmentMain',
            SKY_SHELL_TARGETS,
            { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 1 }
          ),
          createFsPipeline(
            dev,
            'ucSceneSkyShellNoSlabPipeline',
            this._sceneCompositePipeLayout!,
            this.bloomVertexModule,
            'mzFullscreenUvVertexMain',
            this._sceneCompositeMod!,
            'ucSceneSkyShellFragmentMain',
            SKY_SHELL_TARGETS,
            { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 0 }
          ),
          createFsPipeline(
            dev,
            'ucSceneSkyShellDayNoSlabPipeline',
            this._sceneCompositePipeLayout!,
            this.bloomVertexModule,
            'mzFullscreenUvVertexMain',
            this._sceneCompositeMod!,
            'ucSceneSkyShellFragmentMain',
            SKY_SHELL_TARGETS,
            { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 0, UC_ENABLE_LUNAR: 0 }
          ),
          createFsPipeline(
            dev,
            'ucSceneCompositeOverPrepassPipeline',
            this._sceneCompositePrepassPipeLayout!,
            this.vertexModule,
            'ucVertexMain',
            this._sceneCompositeMod!,
            'ucSceneCompositeOverPrepassMain',
            RGBA32F_TARGET,
            { UC_ENABLE_HIGH: 1, UC_ENABLE_ORBITAL_COMPOSITE: 1 }
          ),
          createFsPipeline(
            dev,
            'ucSceneCompositeOverPrepassLowAltPipeline',
            this._sceneCompositePrepassPipeLayout!,
            this.vertexModule,
            'ucVertexMain',
            this._sceneCompositeMod!,
            'ucSceneCompositeOverPrepassMain',
            RGBA32F_TARGET,
            { UC_ENABLE_HIGH: 1, UC_ENABLE_ORBITAL_COMPOSITE: 0 }
          ),
          createFsPipeline(
            dev,
            'ucSceneCompositeOverPrepassOrbitOnlyPipeline',
            this._sceneCompositePrepassPipeLayout!,
            this.vertexModule,
            'ucVertexMain',
            this._sceneCompositeMod!,
            'ucSceneCompositeOverPrepassMain',
            RGBA32F_TARGET,
            { UC_ENABLE_HIGH: 0, UC_ENABLE_ORBITAL_COMPOSITE: 1, UC_ORBIT_ONLY_COMPOSITE: 1 }
          ),
          createFsPipeline(
            dev,
            'ucSceneOverPipeline',
            this._sceneOverPipeLayout!,
            this.bloomVertexModule,
            'mzFullscreenUvVertexMain',
            this._sceneOverMod!,
            'ucSceneOverFragmentMain',
            RGBA32F_TARGET
          ),
        ])
      : Promise.resolve(undefined);

    const [core, v1March, v2Bundle, standalone, scene] = await Promise.all([
      corePromise,
      v1MarchPromise,
      v2Promise,
      standalonePromise,
      scenePromise,
    ]);
    if (this._destroyed) {
      return;
    }

    const [skyP, airP, resolveP, resolveStationaryP, resolveMovingP] = core;
    this.skyViewPipeline = skyP;
    this.aerialPipeline = airP;
    this._resolvePipeline = resolveP;
    this._resolveStationaryPipeline = resolveStationaryP;
    this._resolveMovingPipeline = resolveMovingP;

    if (v1March) {
      const [lightGridP, startupMarchP, ...marchVariants] = v1March;
      this.lightGridPipeline = lightGridP as GPUComputePipeline;
      if (preferVdb) {
        this._marchPipeline = startupMarchP as GPURenderPipeline;
      } else {
        this._marchPipelineNoVdb = startupMarchP as GPURenderPipeline;
      }
      for (let i = 0; i < startupVariantSpecs.length; i++) {
        this._marchVariants.set(startupVariantSpecs[i]!.key, marchVariants[i] as GPURenderPipeline);
      }
    }

    if (v2Bundle) {
      const [colP, fldP, brkRedP, brkDilP, lgtP, mHiDayP, mLoDayP, mNightP] = v2Bundle;
      this.v2CachePipelines = {
        v2ColumnBakePipeline: colP,
        v2FieldBakePipeline: fldP,
        v2BrickReducePipeline: brkRedP,
        v2BrickDilatePipeline: brkDilP,
        v2LightBakePipeline: lgtP,
      };
      this._v2MarchHighDayPipeline = mHiDayP;
      this._v2MarchLowDayPipeline = mLoDayP;
      this._v2MarchNightPipeline = mNightP;
    }

    if (standalone) {
      const [
        startupCompP,
        skyShellP,
        skyShellNoSlabP,
        skyShellDayNoSlabP,
        compPrepassP,
        bloomPreP,
        bloomDownP,
        bloomUpP,
        presentP,
      ] = standalone;
      this._compositeStartupPipeline = startupCompP;
      if (isStartupCompFull) {
        this._compositeFullPipeline = startupCompP;
      }
      this._skyShellPipeline = skyShellP;
      this._skyShellNoSlabPipeline = skyShellNoSlabP;
      this._skyShellDayNoSlabPipeline = skyShellDayNoSlabP;
      this.compositePrepassPipeline = compPrepassP;
      this.bloomPrefilterPipeline = bloomPreP;
      this.bloomDownPipeline = bloomDownP;
      this.bloomUpPipeline = bloomUpP;
      this.presentPipeline = presentP;
    }

    if (scene) {
      const [
        sceneCompP,
        sceneSkyShellP,
        sceneSkyShellNoSlabP,
        sceneSkyShellDayNoSlabP,
        sceneCompPrepassP,
        sceneCompPrepassLowAltP,
        sceneCompPrepassOrbitOnlyP,
        sceneOverP,
      ] = scene;
      this.sceneCompositePipeline = sceneCompP;
      this._sceneSkyShellPipeline = sceneSkyShellP;
      this._sceneSkyShellNoSlabPipeline = sceneSkyShellNoSlabP;
      this._sceneSkyShellDayNoSlabPipeline = sceneSkyShellDayNoSlabP;
      this._sceneCompositePrepassPipeline = sceneCompPrepassP;
      this._sceneCompositePrepassLowAltPipeline = sceneCompPrepassLowAltP;
      this._sceneCompositePrepassOrbitOnlyPipeline = sceneCompPrepassOrbitOnlyP;
      this.sceneOverPipeline = sceneOverP;
    }

    this._startBackgroundWarmup(preferVdb, startupVariantKeys);
  }

  matchesStartupComposite(
    wantAnyShell: boolean,
    cameraHeightMetres: number,
    midAltMetres: number | undefined,
    highAltMetres: number | undefined
  ): boolean {
    if (!wantAnyShell) {
      return true;
    }
    const spec = this._compositeSpec;
    if (!spec.enableHigh) {
      return false;
    }
    if (
      !spec.enableNearSlab &&
      ((midAltMetres !== undefined && Math.abs(cameraHeightMetres - midAltMetres) < HIGH_SLAB_FADE_METRES) ||
        (highAltMetres !== undefined && Math.abs(cameraHeightMetres - highAltMetres) < HIGH_SLAB_FADE_METRES))
    ) {
      return false;
    }
    return true;
  }

  resolveCompositePipeline(
    wantAnyShell: boolean,
    cameraHeightMetres: number,
    midAltMetres: number | undefined,
    highAltMetres: number | undefined,
    isTeacher: boolean
  ): {
    readonly activeCompositePipeline: GPURenderPipeline | undefined;
    readonly pipelineReadyForShells: boolean;
  } {
    const matches = this.matchesStartupComposite(
      wantAnyShell,
      cameraHeightMetres,
      midAltMetres,
      highAltMetres
    );
    const activeCompositePipeline = this.sceneIntegration
      ? undefined
      : matches
        ? this._compositeStartupPipeline
        : (this._compositeFullPipeline ?? this._compositeStartupPipeline);
    const pipelineReadyForShells =
      this.sceneIntegration || !isTeacher || matches || this._compositeFullPipeline !== undefined;
    return { activeCompositePipeline, pipelineReadyForShells };
  }

  async ensureVariantsReady(
    settings: UnifiedCloudSettings,
    cameraHeightMetres: number,
    hasVdbAtlas: boolean
  ): Promise<void> {
    if (this._destroyed) {
      return;
    }
    const pending: Promise<void>[] = [];
    if (settings.enabled && settings.lowCloudEnabled) {
      const needVdb = hasVdbAtlas && settings.vdbBlendWeight > 0.001;
      if (
        ((needVdb && !this._marchPipeline) || (!needVdb && !this._marchPipelineNoVdb)) &&
        this._marchWarmupPromise
      ) {
        pending.push(this._marchWarmupPromise);
      }
      if (this._marchVariantsWarmupPromise) {
        pending.push(this._marchVariantsWarmupPromise);
      }
    }
    const wantAnyShell = settings.enabled && (settings.midCloudEnabled || settings.highCloudEnabled);
    if (wantAnyShell) {
      const matches = this.matchesStartupComposite(
        true,
        cameraHeightMetres,
        settings.midCloudEnabled ? settings.midCloudAltitudeMetres : undefined,
        settings.highCloudEnabled ? settings.highCirrusAltitudeMetres : undefined
      );
      if (!matches && !this._compositeFullPipeline && this._compositeFullWarmupPromise) {
        pending.push(this._compositeFullWarmupPromise);
      }
    }
    if (pending.length > 0) {
      await Promise.all(pending);
    }
  }

  ensureTeacherPipeline(): GPURenderPipeline | undefined {
    if (this._teacherPipeline) {
      return this._teacherPipeline;
    }
    if (!this._teacherCompilePromise && !this._destroyed) {
      const teacherMod = this._device.createShaderModule({
        label: 'ucTeacher',
        code: [
          scatteringUtilsCode,
          atmosphereSourceIntegralCode,
          commonCode,
          atmoLutCode,
          globalWeatherCode,
          weatherCode,
          fieldCode,
          teacherCode,
        ].join('\n'),
      });
      this._teacherCompilePromise = createFsPipeline(
        this._device,
        'ucTeacherPipeline',
        this._teacherPipeLayout,
        this.vertexModule,
        'ucVertexMain',
        teacherMod,
        'ucTeacherFragmentMain',
        RGBA32F_TARGET
      )
        .then((pipeline) => {
          if (!this._destroyed) {
            this._teacherPipeline = pipeline;
          }
          this._teacherCompilePromise = undefined;
        })
        .catch((error: unknown) => {
          this._teacherCompilePromise = undefined;
          console.error('Failed to compile lazy UnifiedCloud teacher pipeline:', error);
        });
    }
    return undefined;
  }

  selectV2MarchPipeline(uniformData: Float32Array): GPURenderPipeline {
    const sunActive = uniformData[91]! > 0.0;
    const lunarActive = uniformData[99]! > 0.0;
    const isLowTier = uniformData[159]! < 16.0;
    if (!sunActive && lunarActive) {
      return this._v2MarchNightPipeline!;
    }
    return isLowTier ? this._v2MarchLowDayPipeline! : this._v2MarchHighDayPipeline!;
  }

  selectMarchPipeline(
    uniformData: Float32Array,
    hasVdbAtlas: boolean,
    pannusPossible: boolean
  ): GPURenderPipeline {
    const v = this._marchVariants;
    const useVdb = hasVdbAtlas && uniformData[141]! > 0.001;
    const sunActive = uniformData[91]! > 0.0;
    const lunarActive = uniformData[99]! > 0.0;
    const isLowTier = uniformData[159]! < 16.0;
    const fineShadowActive = uniformData[158]! > 0.5;
    const anyHighSunShell = uniformData[217]! > 0.5 && uniformData[219]! > 0.5;
    const synopticActive = uniformData[UNIFORM_SYNOPTIC_OFFSET + 15]! > 0.5;
    const globalDriveActive =
      uniformData[256]! > 0.5 &&
      (uniformData[258]! > 0.5 ||
        synopticActive ||
        (uniformData[257]! > 0.005 && uniformData[71]! >= 10000.0));
    const drivenDeck = uniformData[256]! > 0.5 && uniformData[258]! > 0.5 && uniformData[220]! >= 2.5;
    const lowAltMarch = uniformData[71]! < 6000.0;
    const drivenDeckLow = drivenDeck && lowAltMarch;
    const highAltGlobalMarch =
      uniformData[256]! > 0.5 &&
      uniformData[257]! > 0.01 &&
      uniformData[71]! >= 24000.0 &&
      uniformData[71]! > uniformData[129]! + 200.0;
    const humilisLow = uniformData[220]! < 0.5 && lowAltMarch && !pannusPossible;
    const fallbackNoVdb = this._marchPipelineNoVdb ?? this._marchPipeline!;
    const fallbackVdb = this._marchPipeline ?? this._marchPipelineNoVdb!;

    if (useVdb) {
      if (!lunarActive && !fineShadowActive && lowAltMarch) {
        if (globalDriveActive) {
          return pannusPossible
            ? (v.get('dayVdbGlobalPannus') ?? fallbackVdb)
            : (v.get('dayVdbGlobal') ?? fallbackVdb);
        }
        return !anyHighSunShell
          ? (v.get('dayVdbNoHigh') ?? v.get('dayVdb') ?? fallbackVdb)
          : (v.get('dayVdb') ?? fallbackVdb);
      }
      return fallbackVdb;
    }
    if (fineShadowActive) {
      return fallbackNoVdb;
    }
    if (!lunarActive && isLowTier) {
      return drivenDeckLow
        ? (v.get('lowDrivenDeck') ?? v.get('lowGlobal') ?? v.get('dayGlobalNoPannus') ?? fallbackNoVdb)
        : globalDriveActive
          ? (v.get('lowGlobal') ?? v.get('dayGlobalNoPannus') ?? fallbackNoVdb)
          : (v.get('lowAnalytic') ?? v.get('dayAnalytic') ?? fallbackNoVdb);
    }
    if (!lunarActive) {
      if (drivenDeckLow) {
        if (pannusPossible) {
          return anyHighSunShell
            ? (v.get('dayDrivenDeck') ?? v.get('dayGlobal') ?? fallbackNoVdb)
            : (v.get('dayDrivenDeckNoHigh') ?? v.get('dayDrivenDeck') ?? v.get('dayGlobal') ?? fallbackNoVdb);
        }
        return anyHighSunShell
          ? (v.get('dayDrivenDeckNoPannus') ??
              v.get('dayGlobalNoPannus') ??
              v.get('dayGlobal') ??
              fallbackNoVdb)
          : (v.get('dayDrivenDeckNoPannusNoHigh') ??
              v.get('dayDrivenDeckNoPannus') ??
              v.get('dayGlobalNoPannus') ??
              v.get('dayGlobal') ??
              fallbackNoVdb);
      }
      if (highAltGlobalMarch && globalDriveActive) {
        return drivenDeck
          ? (v.get('dayHighAltDrivenDeck') ??
              v.get('dayHighAltGlobal') ??
              v.get('dayGlobalNoPannus') ??
              v.get('dayGlobal') ??
              fallbackNoVdb)
          : (v.get('dayHighAltGlobal') ?? v.get('dayGlobalNoPannus') ?? v.get('dayGlobal') ?? fallbackNoVdb);
      }
      if (humilisLow) {
        return globalDriveActive
          ? (v.get('dayHumilisGlobal') ?? v.get('dayGlobalNoPannus') ?? v.get('dayGlobal') ?? fallbackNoVdb)
          : !anyHighSunShell
            ? (v.get('dayHumilisAnalyticNoHigh') ?? v.get('dayAnalytic') ?? fallbackNoVdb)
            : (v.get('dayAnalytic') ?? fallbackNoVdb);
      }
      return globalDriveActive
        ? pannusPossible
          ? (v.get('dayGlobal') ?? fallbackNoVdb)
          : (v.get('dayGlobalNoPannus') ?? v.get('dayGlobal') ?? fallbackNoVdb)
        : (v.get('dayAnalytic') ?? fallbackNoVdb);
    }
    if (!sunActive && isLowTier) {
      return v.get('lowNight') ?? v.get('night') ?? fallbackNoVdb;
    }
    if (!sunActive) {
      return v.get('night') ?? fallbackNoVdb;
    }
    return fallbackNoVdb;
  }

  selectResolvePipeline(uniformData: Float32Array): GPURenderPipeline {
    const resolveStride = Math.round(uniformData[146]!);
    const resolveHistValid = uniformData[148]! > 0.5;
    const resolveMoved = uniformData[87]! > 0.5;
    return resolveStride === 1
      ? this._resolvePipeline
      : resolveHistValid && !resolveMoved
        ? (this._resolveStationaryPipeline ?? this._resolvePipeline)
        : (this._resolveMovingPipeline ?? this._resolvePipeline);
  }

  selectLabSkyShellPipeline(nearSlabActive: boolean, lunarActive: boolean): GPURenderPipeline {
    const noSlab = !lunarActive ? this._skyShellDayNoSlabPipeline! : this._skyShellNoSlabPipeline!;
    return nearSlabActive ? this._skyShellPipeline! : noSlab;
  }

  selectSceneSkyShellPipeline(nearSlabActive: boolean, lunarActive: boolean): GPURenderPipeline {
    const noSlab = !lunarActive
      ? (this._sceneSkyShellDayNoSlabPipeline ?? this._sceneSkyShellNoSlabPipeline)
      : this._sceneSkyShellNoSlabPipeline;
    return nearSlabActive ? this._sceneSkyShellPipeline! : (noSlab ?? this._sceneSkyShellPipeline!);
  }

  selectScenePrepassPipeline(cameraHeightMetres: number, uniformData: Float32Array): GPURenderPipeline {
    const orbitOnly = cameraHeightMetres >= 66500.0 && uniformData[256]! > 0.5 && uniformData[257]! > 0.01;
    if (orbitOnly) {
      return this._sceneCompositePrepassOrbitOnlyPipeline ?? this._sceneCompositePrepassPipeline!;
    }
    return cameraHeightMetres < 14000.0
      ? (this._sceneCompositePrepassLowAltPipeline ?? this._sceneCompositePrepassPipeline!)
      : this._sceneCompositePrepassPipeline!;
  }

  destroy(): void {
    this._destroyed = true;
    this._marchVariants.clear();
    this._marchPipeline = undefined;
    this._marchPipelineNoVdb = undefined;
    this._marchWarmupPromise = undefined;
    this._marchVariantsWarmupPromise = undefined;
    this.v2CachePipelines = undefined;
    this._v2MarchHighDayPipeline = undefined;
    this._v2MarchLowDayPipeline = undefined;
    this._v2MarchNightPipeline = undefined;
    this._resolveStationaryPipeline = undefined;
    this._resolveMovingPipeline = undefined;
    this._teacherPipeline = undefined;
    this._teacherCompilePromise = undefined;
    this._compositeStartupPipeline = undefined;
    this._compositeFullPipeline = undefined;
    this._compositeFullWarmupPromise = undefined;
    this._skyShellPipeline = undefined;
    this._skyShellNoSlabPipeline = undefined;
    this._skyShellDayNoSlabPipeline = undefined;
    this.compositePrepassPipeline = undefined;
    this.bloomPrefilterPipeline = undefined;
    this.bloomDownPipeline = undefined;
    this.bloomUpPipeline = undefined;
    this.presentPipeline = undefined;
    this.sceneCompositePipeline = undefined;
    this._sceneSkyShellPipeline = undefined;
    this._sceneSkyShellNoSlabPipeline = undefined;
    this._sceneSkyShellDayNoSlabPipeline = undefined;
    this._sceneCompositePrepassPipeline = undefined;
    this._sceneCompositePrepassLowAltPipeline = undefined;
    this._sceneCompositePrepassOrbitOnlyPipeline = undefined;
    this.sceneOverPipeline = undefined;
  }

  private _startBackgroundWarmup(
    startupUsedVdb: boolean,
    compiledVariantKeys: readonly MarchVariantKey[]
  ): void {
    if (this._destroyed) {
      return;
    }
    if (this.pipelineVersion === 'v1' && this._marchModule) {
      const secondaryVdb = !startupUsedVdb;
      this._marchWarmupPromise = createFsPipeline(
        this._device,
        secondaryVdb ? 'ucMarchPipeline' : 'ucMarchPipelineNoVdb',
        this._marchPipeLayout,
        this.vertexModule,
        'ucVertexMain',
        this._marchModule,
        'ucMarchFragmentMain',
        MARCH_TARGETS,
        { UC_ENABLE_VDB: secondaryVdb ? 1 : 0 }
      )
        .then((pipeline) => {
          if (!this._destroyed) {
            if (secondaryVdb) {
              this._marchPipeline = pipeline;
            } else {
              this._marchPipelineNoVdb = pipeline;
            }
          }
          this._marchWarmupPromise = undefined;
        })
        .catch((error: unknown) => {
          this._marchWarmupPromise = undefined;
          console.error('Failed to warm secondary UnifiedCloud march pipeline:', error);
        });

      const deferredSpecs = MARCH_VARIANT_SPECS.filter((s) => !compiledVariantKeys.includes(s.key));
      if (deferredSpecs.length > 0) {
        this._marchVariantsWarmupPromise = Promise.all(
          deferredSpecs.map((spec) =>
            createFsPipeline(
              this._device,
              spec.label,
              this._marchPipeLayout,
              this.vertexModule,
              'ucVertexMain',
              this._marchModule!,
              'ucMarchFragmentMain',
              MARCH_TARGETS,
              spec.constants
            ).then((pipeline) => {
              if (!this._destroyed) {
                this._marchVariants.set(spec.key, pipeline);
              }
            })
          )
        )
          .then(() => {
            this._marchVariantsWarmupPromise = undefined;
          })
          .catch((error: unknown) => {
            this._marchVariantsWarmupPromise = undefined;
            console.error('Failed to warm deferred UnifiedCloud march variants:', error);
          });
      }
    }

    if (
      !this.sceneIntegration &&
      !this._compositeFullPipeline &&
      this._compositeModule &&
      this._compositePipeLayout
    ) {
      this._compositeFullWarmupPromise = createFsPipeline(
        this._device,
        'ucCompositePipeline',
        this._compositePipeLayout,
        this.vertexModule,
        'ucVertexMain',
        this._compositeModule,
        'ucCompositeFragmentMain',
        RGBA16F_TARGET,
        { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 1 }
      )
        .then((pipeline) => {
          if (!this._destroyed) {
            this._compositeFullPipeline = pipeline;
          }
          this._compositeFullWarmupPromise = undefined;
        })
        .catch((error: unknown) => {
          this._compositeFullWarmupPromise = undefined;
          console.error('Failed to warm generic UnifiedCloud composite pipeline:', error);
        });
    }
  }
}
