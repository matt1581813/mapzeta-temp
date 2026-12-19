import type {
  UnifiedCloudQuality,
  UnifiedCloudSettings,
} from '../../../../../shared/volume/UnifiedClouds.js';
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
import lightingCode from '../shaders/unifiedCloudLighting.wgsl';
import teacherCode from '../shaders/unifiedCloudTeacher.wgsl';
import marchCode from '../shaders/unifiedCloudMarch.wgsl';
import resolveCode from '../shaders/unifiedCloudResolve.wgsl';
import atmosphereViewCode from '../shaders/unifiedCloudAtmosphereView.wgsl';
import highCloudCode from '../shaders/unifiedCloudHigh.wgsl';
import globalPlanetCode from '../shaders/unifiedCloudGlobalPlanet.wgsl';
import compositeCode from '../shaders/unifiedCloudComposite.wgsl';
import compositeStartupCode from '../shaders/unifiedCloudCompositeStartup.wgsl';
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
import low3dCommonCode from '../shaders/unifiedCloudLow3DCommon.wgsl';
import low3dEnvBakeCode from '../shaders/unifiedCloudLow3DEnvBake.wgsl';
import low3dPlumeBakeCode from '../shaders/unifiedCloudLow3DPlumeBake.wgsl';
import low3dFieldBakeCode from '../shaders/unifiedCloudLow3DFieldBake.wgsl';
import low3dBrickReduceCode from '../shaders/unifiedCloudLow3DBrickReduce.wgsl';
import low3dLightBakeCode from '../shaders/unifiedCloudLow3DLightBake.wgsl';
import low3dMarchCode from '../shaders/unifiedCloudLow3DMarch.wgsl';
import {
  V2_PARAMS_BYTES,
  type CloudVolumeCacheLayouts,
  type CloudVolumeCachePipelines,
} from '../cache/CloudVolumeCache.js';
import type {
  LowCloudVolumeCacheLayouts,
  LowCloudVolumeCachePipelines,
} from '../cache/LowCloudVolumeCache.js';
import { LOW3D_PARAMS_BYTES, LOW3D_SKY_AMB_BYTES } from '../lowCloud/LowCloudContracts.js';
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
  march: { group1Textures: 10, group2Textures: 0, totalSampledTextures: 10 },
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

export type CloudPipelineVersion = 'v1' | 'v2' | 'low3d';

export { CLOUD_LOW3D_SLOT_BUDGET } from '../lowCloud/LowCloudContracts.js';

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
      UC_ENABLE_FINE_SHADOW: 1,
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
      UC_ENABLE_FINE_SHADOW: 1,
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
      UC_ENABLE_FINE_SHADOW: 1,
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
      UC_ENABLE_FINE_SHADOW: 1,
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
      UC_ENABLE_FINE_SHADOW: 1,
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
      UC_ENABLE_FINE_SHADOW: 1,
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
      UC_ENABLE_FINE_SHADOW: 1,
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
      UC_ENABLE_FINE_SHADOW: 1,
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
      UC_ENABLE_FINE_SHADOW: 1,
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
      UC_ENABLE_FINE_SHADOW: 1,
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
      UC_ENABLE_FINE_SHADOW: 1,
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
      UC_ENABLE_FINE_SHADOW: 1,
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
      UC_ENABLE_FINE_SHADOW: 1,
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
      UC_ENABLE_FINE_SHADOW: 1,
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

const MARCH_VARIANT_SPEC_MAP = new Map<MarchVariantKey, MarchVariantSpec>(
  MARCH_VARIANT_SPECS.map((spec) => [spec.key, spec])
);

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

function computeBufferEntry(binding: number, type: GPUBufferBindingType): GPUBindGroupLayoutEntry {
  return { binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } };
}

function computeStorageTexEntry(
  binding: number,
  format: GPUTextureFormat,
  viewDimension: GPUTextureViewDimension
): GPUBindGroupLayoutEntry {
  return {
    binding,
    visibility: GPUShaderStage.COMPUTE,
    storageTexture: { access: 'write-only', format, viewDimension },
  };
}

/**
 * `@group(1)` layouts of the low3d bake passes (low3d_sprint1_contract.md §3). Binding 0 is the
 * `Low3DParams` uniform addressed through a dynamic offset into the per-frame bake slot ring.
 */
function createLow3DCacheLayouts(dev: GPUDevice): LowCloudVolumeCacheLayouts {
  const params: GPUBindGroupLayoutEntry = {
    binding: 0,
    visibility: GPUShaderStage.COMPUTE,
    buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: LOW3D_PARAMS_BYTES },
  };
  return {
    envBakeLayout: dev.createBindGroupLayout({
      label: 'ucLow3dEnvBakeLayout',
      entries: [params, computeStorageTexEntry(1, 'rgba16float', '2d-array')],
    }),
    plumeBakeLayout: dev.createBindGroupLayout({
      label: 'ucLow3dPlumeBakeLayout',
      entries: [
        params,
        computeTexEntry(1, 'float', '2d-array'),
        computeBufferEntry(2, 'storage'),
        computeBufferEntry(3, 'storage'),
      ],
    }),
    fieldBakeLayout: dev.createBindGroupLayout({
      label: 'ucLow3dFieldBakeLayout',
      entries: [
        params,
        computeTexEntry(1, 'float', '2d-array'),
        computeBufferEntry(2, 'read-only-storage'),
        computeBufferEntry(3, 'read-only-storage'),
        computeStorageTexEntry(4, 'rgba8unorm', '3d'),
      ],
    }),
    brickReduceLayout: dev.createBindGroupLayout({
      label: 'ucLow3dBrickReduceLayout',
      entries: [params, computeTexEntry(1, 'float', '3d'), computeBufferEntry(2, 'storage')],
    }),
    lightBakeLayout: dev.createBindGroupLayout({
      label: 'ucLow3dLightBakeLayout',
      entries: [
        params,
        computeTexEntry(1, 'float', '3d'),
        computeBufferEntry(2, 'read-only-storage'),
        computeTexEntry(3, 'float', '2d'),
        computeTexEntry(4, 'float', '2d'),
        computeTexEntry(5, 'float', '2d-array'),
        computeStorageTexEntry(6, 'rgba16float', '3d'),
        computeBufferEntry(7, 'storage'),
      ],
    }),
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
  readonly initialQuality?: UnifiedCloudQuality | undefined;
  readonly initialCameraHeightMetres?: number | undefined;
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
  readonly low3dCacheLayouts: LowCloudVolumeCacheLayouts;
  /** `low3d` march `@group(1)`: 6 sampled textures + 3 read-only storage buffers + 1 UBO. */
  readonly low3dMarchMaterialLayout: GPUBindGroupLayout;
  readonly targetPoolLayouts: CloudTargetPoolLayouts;

  skyViewPipeline!: GPUComputePipeline;
  aerialPipeline!: GPUComputePipeline;
  lightGridPipeline: GPUComputePipeline | undefined;
  v2CachePipelines: CloudVolumeCachePipelines | undefined;
  low3dCachePipelines: LowCloudVolumeCachePipelines | undefined;
  bloomPrefilterPipeline: GPURenderPipeline | undefined;
  bloomDownPipeline: GPURenderPipeline | undefined;
  bloomUpPipeline: GPURenderPipeline | undefined;
  presentPipeline: GPURenderPipeline | undefined;
  compositePrepassPipeline: GPURenderPipeline | undefined;
  compositePrepassFastPipeline: GPURenderPipeline | undefined;
  sceneCompositePipeline: GPURenderPipeline | undefined;
  sceneOverPipeline: GPURenderPipeline | undefined;

  private readonly _device: GPUDevice;
  private readonly _presentationFormat: GPUTextureFormat;
  private readonly _compositeSpec: CompositeSpecialization;
  private readonly _initialQuality: UnifiedCloudQuality;
  private readonly _initialCameraHeightMetres: number;
  private readonly _marchModule: GPUShaderModule | undefined;
  private readonly _marchPipeLayout: GPUPipelineLayout;
  private readonly _teacherPipeLayout: GPUPipelineLayout;
  private readonly _v2ColumnBakeMod: GPUShaderModule | undefined;
  private readonly _v2FieldBakeMod: GPUShaderModule | undefined;
  private readonly _v2FieldBakePipeLayout: GPUPipelineLayout;
  private readonly _v2BrickMod: GPUShaderModule | undefined;
  private readonly _v2BrickPipeLayout: GPUPipelineLayout;
  private readonly _v2LightBakeMod: GPUShaderModule | undefined;
  private readonly _v2LightBakePipeLayout: GPUPipelineLayout;
  private readonly _v2MarchMod: GPUShaderModule | undefined;
  private readonly _v2MarchPipeLayout: GPUPipelineLayout;
  private readonly _low3dEnvBakeMod: GPUShaderModule | undefined;
  private readonly _low3dPlumeBakeMod: GPUShaderModule | undefined;
  private readonly _low3dFieldBakeMod: GPUShaderModule | undefined;
  private readonly _low3dBrickMod: GPUShaderModule | undefined;
  private readonly _low3dLightBakeMod: GPUShaderModule | undefined;
  private readonly _low3dMarchMod: GPUShaderModule | undefined;
  private readonly _low3dEnvBakePipeLayout: GPUPipelineLayout;
  private readonly _low3dPlumeBakePipeLayout: GPUPipelineLayout;
  private readonly _low3dFieldBakePipeLayout: GPUPipelineLayout;
  private readonly _low3dBrickPipeLayout: GPUPipelineLayout;
  private readonly _low3dLightBakePipeLayout: GPUPipelineLayout;
  private readonly _low3dMarchPipeLayout: GPUPipelineLayout;
  private readonly _compositeStartupMod: GPUShaderModule | undefined;
  private readonly _compositeModule: GPUShaderModule | undefined;
  private readonly _skyShellMod: GPUShaderModule | undefined;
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
  private readonly _sceneSkyShellMod: GPUShaderModule | undefined;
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

  private _low3dMarchHighDayPipeline: GPURenderPipeline | undefined;
  private _low3dMarchLowDayPipeline: GPURenderPipeline | undefined;
  private _low3dMarchNightPipeline: GPURenderPipeline | undefined;

  private _resolvePipeline: GPURenderPipeline | undefined;
  private _resolveStationaryPipeline: GPURenderPipeline | undefined;
  private _resolveMovingPipeline: GPURenderPipeline | undefined;

  private _teacherPipeline: GPURenderPipeline | undefined;
  private _teacherCompilePromise: Promise<void> | undefined;

  private _compositeStartupPipeline: GPURenderPipeline | undefined;
  private _compositeFullPipeline: GPURenderPipeline | undefined;
  private _compositeFullWarmupPromise: Promise<void> | undefined;
  private _sceneCompositeCompilePromise: Promise<void> | undefined;
  private readonly _lazyVariantPromises = new Map<string, Promise<void>>();
  private _fullRealtimeWarmupTimer: ReturnType<typeof setTimeout> | undefined;
  private _fullRealtimeWarmupPromise: Promise<void> | undefined;
  private _secondaryWarmupTimer: ReturnType<typeof setTimeout> | undefined;
  private _secondaryWarmupPromise: Promise<void> | undefined;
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
    this.pipelineVersion = args.pipelineVersion ?? 'v1';
    this._compositeSpec = args.startupCompSpec;
    this._initialQuality = args.initialQuality ?? 'high';
    this._initialCameraHeightMetres = args.initialCameraHeightMetres ?? 3000;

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

    this.low3dCacheLayouts = createLow3DCacheLayouts(dev);
    // low3d march Group 1 (contract §3.7): 6 sampled textures; Group 2 reuses v2MarchPassLayout 1:1.
    this.low3dMarchMaterialLayout = dev.createBindGroupLayout({
      label: 'ucLow3dMarchMaterialLayout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform', minBindingSize: LOW3D_PARAMS_BYTES },
        },
        fragReadOnlyStorageEntry(1),
        fragReadOnlyStorageEntry(2),
        fragReadOnlyStorageEntry(3, LOW3D_SKY_AMB_BYTES),
        fragTexEntry(4, 'float', '3d'),
        fragTexEntry(5, 'float', '3d'),
        fragTexEntry(6, 'float', '3d'),
        fragTexEntry(7, 'float', '3d'),
        fragTexEntry(8, 'float', '2d'),
        fragTexEntry(9, 'float', '2d-array'),
      ],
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
          fragTexEntry(7, 'float'),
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
          fragTexEntry(7, 'float'),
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
    } else if (this.pipelineVersion === 'v2') {
      const v2FieldBakeSource = [
        scatteringUtilsCode,
        atmosphereSourceIntegralCode,
        commonCode,
        atmoLutCode,
        globalWeatherCode,
        weatherCode,
        fieldCode,
        v2CommonCode,
        v2FieldBakeCode,
      ].join('\n');
      this._v2ColumnBakeMod = dev.createShaderModule({
        label: 'ucV2ColumnBake',
        code: v2FieldBakeSource,
      });
      this._v2FieldBakeMod = dev.createShaderModule({
        label: 'ucV2FieldBake',
        code: v2FieldBakeSource,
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
    } else {
      // low3d module chains are locked by low3d_sprint1_contract.md §3.
      const bakeChain = (code: string): string =>
        [scatteringUtilsCode, commonCode, low3dCommonCode, code].join('\n');
      this._low3dEnvBakeMod = dev.createShaderModule({
        label: 'ucLow3dEnvBake',
        code: bakeChain(low3dEnvBakeCode),
      });
      this._low3dPlumeBakeMod = dev.createShaderModule({
        label: 'ucLow3dPlumeBake',
        code: bakeChain(low3dPlumeBakeCode),
      });
      this._low3dFieldBakeMod = dev.createShaderModule({
        label: 'ucLow3dFieldBake',
        code: bakeChain(low3dFieldBakeCode),
      });
      this._low3dBrickMod = dev.createShaderModule({
        label: 'ucLow3dBrickReduce',
        code: bakeChain(low3dBrickReduceCode),
      });
      this._low3dLightBakeMod = dev.createShaderModule({
        label: 'ucLow3dLightBake',
        code: bakeChain(low3dLightBakeCode),
      });
      this._low3dMarchMod = dev.createShaderModule({
        label: this.sceneIntegration ? 'ucLow3dMarchScene' : 'ucLow3dMarch',
        code: this.sceneIntegration
          ? [
              scatteringUtilsCode,
              atmosphereSourceIntegralCode,
              sceneDepthReconstructionCode,
              commonCode,
              low3dCommonCode,
              v2MarchSceneDepthCode,
              low3dMarchCode,
            ].join('\n')
          : [
              scatteringUtilsCode,
              atmosphereSourceIntegralCode,
              commonCode,
              low3dCommonCode,
              v2MarchDepthStubCode,
              low3dMarchCode,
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
    // ucMarch no longer binds @group(2) ucLightGridTex (10/16 sampled textures, 6 free slots).
    this._marchPipeLayout = dev.createPipelineLayout({
      label: 'ucMarchPipeLayout',
      bindGroupLayouts: [this.sharedLayout, this.marchMaterialLayout],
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
    const low3dLayouts = this.low3dCacheLayouts;
    const low3dBakePipeLayout = (label: string, layout: GPUBindGroupLayout): GPUPipelineLayout =>
      dev.createPipelineLayout({ label, bindGroupLayouts: [this.sharedLayout, layout] });
    this._low3dEnvBakePipeLayout = low3dBakePipeLayout(
      'ucLow3dEnvBakePipeLayout',
      low3dLayouts.envBakeLayout
    );
    this._low3dPlumeBakePipeLayout = low3dBakePipeLayout(
      'ucLow3dPlumeBakePipeLayout',
      low3dLayouts.plumeBakeLayout
    );
    this._low3dFieldBakePipeLayout = low3dBakePipeLayout(
      'ucLow3dFieldBakePipeLayout',
      low3dLayouts.fieldBakeLayout
    );
    this._low3dBrickPipeLayout = low3dBakePipeLayout(
      'ucLow3dBrickPipeLayout',
      low3dLayouts.brickReduceLayout
    );
    this._low3dLightBakePipeLayout = low3dBakePipeLayout(
      'ucLow3dLightBakePipeLayout',
      low3dLayouts.lightBakeLayout
    );
    this._low3dMarchPipeLayout = dev.createPipelineLayout({
      label: 'ucLow3dMarchPipeLayout',
      bindGroupLayouts: [this.sharedLayout, this.low3dMarchMaterialLayout, this.v2MarchPassLayout],
    });
    this._resolvePipeLayout = dev.createPipelineLayout({
      label: 'ucResolvePipeLayout',
      bindGroupLayouts: [this.sharedLayout, this.emptyGroupLayout, resolveLayout],
    });

    if (!this.sceneIntegration) {
      this._compositeStartupMod = dev.createShaderModule({
        label: 'ucCompositeStartup',
        code: [
          scatteringUtilsCode,
          atmosphereSourceIntegralCode,
          commonCode,
          atmoLutCode,
          compositeStartupCode,
        ].join('\n'),
      });
      const compositeShaderCode = [
        scatteringUtilsCode,
        atmosphereSourceIntegralCode,
        commonCode,
        atmoLutCode,
        globalWeatherCode,
        weatherCode,
        highCloudCode,
        globalPlanetCode,
        compositeCode,
      ].join('\n');
      this._compositeModule = dev.createShaderModule({
        label: 'ucComposite',
        code: compositeShaderCode,
      });
      // Separate GPUShaderModule so Dawn/Vulkan compiles Stage-2 SkyShell and CompositePrepass in true parallel.
      this._skyShellMod = dev.createShaderModule({
        label: 'ucSkyShell',
        code: compositeShaderCode,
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
      const sceneCompositeShaderCode = [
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
      ].join('\n');
      this._sceneCompositeMod = dev.createShaderModule({
        label: 'ucSceneComposite',
        code: sceneCompositeShaderCode,
      });
      // Separate GPUShaderModule so Scene SkyShell and Scene CompositePrepass compile in true parallel.
      this._sceneSkyShellMod = dev.createShaderModule({
        label: 'ucSceneSkyShell',
        code: sceneCompositeShaderCode,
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

  get hasLabSkyShellPipeline(): boolean {
    return (
      (this._skyShellDayNoSlabPipeline ?? this._skyShellPipeline ?? this._skyShellNoSlabPipeline) !==
      undefined
    );
  }

  get hasScenePrepass(): boolean {
    return (
      (this._sceneSkyShellDayNoSlabPipeline ??
        this._sceneSkyShellPipeline ??
        this._sceneSkyShellNoSlabPipeline) !== undefined && this._sceneCompositePrepassPipeline !== undefined
    );
  }

  get isFullRealtimeReady(): boolean {
    if (this.sceneIntegration) {
      return this.hasScenePrepass;
    }
    return this.compositePrepassPipeline !== undefined && this.hasLabSkyShellPipeline;
  }

  async waitFullRealtimeReady(): Promise<void> {
    if (this._destroyed || this.isFullRealtimeReady) {
      return;
    }
    if (this._fullRealtimeWarmupPromise) {
      await this._fullRealtimeWarmupPromise;
    }
  }

  async compileInitialPipelines(preferVdb: boolean): Promise<void> {
    const dev = this._device;
    const isV2 = this.pipelineVersion === 'v2';
    const isLow3D = this.pipelineVersion === 'low3d';
    const startLowTier = this._initialQuality === 'low';
    const startNearSlab = this._compositeSpec.enableNearSlab;
    const startOrbital = this._initialCameraHeightMetres >= 14000;

    // Frame-1 critical-path pipelines ONLY: defer secondary resolve/march/skyShell variants to background
    // warmup and keep Teacher inline composite 100% lazy on-demand (cuts cold startup by >10x!).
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

    // Stage-1 critical path: compile ONLY ONE lean specialized ucMarch variant matching initial startup state
    // (single-light, no dead Lunar/Pannus/High-Voronoi/Global branches -> ~4-6x faster DXC/SPIR-V compile!),
    // while Stage-2B and selectMarchPipeline lazily warm full generic fallbacks & scene-specific variants.
    const stage1MarchKey: MarchVariantKey = startLowTier
      ? 'lowAnalytic'
      : startOrbital
        ? 'dayHighAltGlobal'
        : preferVdb
          ? 'dayVdbNoHigh'
          : 'dayAnalytic';
    const stage1MarchSpec = MARCH_VARIANT_SPEC_MAP.get(stage1MarchKey)!;
    const v1MarchPromise =
      this.pipelineVersion === 'v1'
        ? createFsPipeline(
            dev,
            stage1MarchSpec.label,
            this._marchPipeLayout,
            this.vertexModule,
            'ucVertexMain',
            this._marchModule!,
            'ucMarchFragmentMain',
            MARCH_TARGETS,
            stage1MarchSpec.constants
          )
        : Promise.resolve(undefined);

    const v2Promise = isV2
      ? Promise.all([
          dev.createComputePipelineAsync({
            label: 'ucV2ColumnBakePipeline',
            layout: this._v2FieldBakePipeLayout,
            compute: { module: this._v2ColumnBakeMod!, entryPoint: 'ucV2ColumnBakeMain' },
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
            startLowTier ? 'ucV2MarchLowDayPipeline' : 'ucV2MarchHighDayPipeline',
            this._v2MarchPipeLayout,
            this.vertexModule,
            'ucVertexMain',
            this._v2MarchMod!,
            'ucV2MarchFragmentMain',
            MARCH_TARGETS,
            { UC_V2_LOW_TIER: startLowTier ? 1 : 0, UC_V2_ENABLE_LUNAR: 0 }
          ),
        ])
      : Promise.resolve(undefined);

    const low3dPromise = isLow3D
      ? Promise.all([
          dev.createComputePipelineAsync({
            label: 'ucLow3dEnvBakePipeline',
            layout: this._low3dEnvBakePipeLayout,
            compute: { module: this._low3dEnvBakeMod!, entryPoint: 'ucLow3dEnvBakeMain' },
          }),
          dev.createComputePipelineAsync({
            label: 'ucLow3dPlumeBakePipeline',
            layout: this._low3dPlumeBakePipeLayout,
            compute: { module: this._low3dPlumeBakeMod!, entryPoint: 'ucLow3dPlumeBakeMain' },
          }),
          dev.createComputePipelineAsync({
            label: 'ucLow3dFieldBakePipeline',
            layout: this._low3dFieldBakePipeLayout,
            compute: { module: this._low3dFieldBakeMod!, entryPoint: 'ucLow3dFieldBakeMain' },
          }),
          dev.createComputePipelineAsync({
            label: 'ucLow3dBrickReducePipeline',
            layout: this._low3dBrickPipeLayout,
            compute: { module: this._low3dBrickMod!, entryPoint: 'ucLow3dBrickReduceMain' },
          }),
          dev.createComputePipelineAsync({
            label: 'ucLow3dSkyReducePipeline',
            layout: this._low3dLightBakePipeLayout,
            compute: { module: this._low3dLightBakeMod!, entryPoint: 'ucLow3dSkyReduceMain' },
          }),
          dev.createComputePipelineAsync({
            label: 'ucLow3dLightBakePipeline',
            layout: this._low3dLightBakePipeLayout,
            compute: { module: this._low3dLightBakeMod!, entryPoint: 'ucLow3dLightBakeMain' },
          }),
          this._createLow3DMarchPipeline(startLowTier ? 'lowDay' : 'highDay'),
        ])
      : Promise.resolve(undefined);

    const standalonePromise = !this.sceneIntegration
      ? Promise.all([
          // Stage-1 instant startup composite: for standard low/mid altitude (< 14 km) uses the ultra-light
          // ~950-line ucCompositeStartup module (~500 ms cold compile) instead of the 6,783-line full composite
          // module; orbital start (>= 14 km) compiles ucCompositePrepassMain without sky-shell reads so global
          // planetary clouds appear immediately on frame 1.
          startOrbital
            ? createFsPipeline(
                dev,
                'ucCompositePrepassFastPipeline',
                this._compositePrepassPipeLayout!,
                this.vertexModule,
                'ucVertexMain',
                this._compositeModule!,
                'ucCompositePrepassMain',
                RGBA16F_TARGET,
                { UC_ENABLE_HIGH: 0, UC_COMPOSITE_FAST_STARTUP: 0 }
              )
            : createFsPipeline(
                dev,
                'ucCompositePrepassFastPipeline',
                this._compositePrepassPipeLayout!,
                this.vertexModule,
                'ucVertexMain',
                this._compositeStartupMod!,
                'ucCompositeStartupMain',
                RGBA16F_TARGET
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
            'ucSceneSkyShellDayNoSlabPipeline',
            this._sceneCompositePipeLayout!,
            this.bloomVertexModule,
            'mzFullscreenUvVertexMain',
            this._sceneSkyShellMod!,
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

    const [core, v1March, v2Bundle, low3dBundle, standalone, scene] = await Promise.all([
      corePromise,
      v1MarchPromise,
      v2Promise,
      low3dPromise,
      standalonePromise,
      scenePromise,
    ]);
    if (this._destroyed) {
      return;
    }

    const [skyP, airP, resolveMovingP] = core;
    this.skyViewPipeline = skyP;
    this.aerialPipeline = airP;
    this._resolveMovingPipeline = resolveMovingP;

    if (v1March) {
      this._marchVariants.set(stage1MarchKey, v1March);
    }

    if (v2Bundle) {
      const [colP, fldP, brkRedP, brkDilP, lgtP, initialMarchP] = v2Bundle;
      this.v2CachePipelines = {
        v2ColumnBakePipeline: colP,
        v2FieldBakePipeline: fldP,
        v2BrickReducePipeline: brkRedP,
        v2BrickDilatePipeline: brkDilP,
        v2LightBakePipeline: lgtP,
      };
      if (startLowTier) {
        this._v2MarchLowDayPipeline = initialMarchP;
      } else {
        this._v2MarchHighDayPipeline = initialMarchP;
      }
    }

    if (low3dBundle) {
      const [envP, plumeP, fieldP, brickP, skyP, lightP, initialLow3dMarchP] = low3dBundle;
      this.low3dCachePipelines = {
        envBakePipeline: envP,
        plumeBakePipeline: plumeP,
        fieldBakePipeline: fieldP,
        brickReducePipeline: brickP,
        skyReducePipeline: skyP,
        lightBakePipeline: lightP,
      };
      if (startLowTier) {
        this._low3dMarchLowDayPipeline = initialLow3dMarchP;
      } else {
        this._low3dMarchHighDayPipeline = initialLow3dMarchP;
      }
    }

    if (standalone) {
      const [compPrepassFastP, bloomPreP, bloomDownP, bloomUpP, presentP] = standalone;
      this.compositePrepassFastPipeline = compPrepassFastP;
      this.bloomPrefilterPipeline = bloomPreP;
      this.bloomDownPipeline = bloomDownP;
      this.bloomUpPipeline = bloomUpP;
      this.presentPipeline = presentP;
    }

    if (scene) {
      const [sceneSkyShellDayNoSlabP, sceneCompPrepassP, sceneOverP] = scene;
      this._sceneSkyShellDayNoSlabPipeline = sceneSkyShellDayNoSlabP;
      this._sceneCompositePrepassPipeline = sceneCompPrepassP;
      this.sceneOverPipeline = sceneOverP;
    }

    this._startBackgroundWarmup(preferVdb, startNearSlab);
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
    if (!isTeacher) {
      // Real-time Standalone & Scene modes always render via Prepass + SkyShell, never the inline Teacher composite.
      return {
        activeCompositePipeline: this.compositePrepassPipeline ?? this.compositePrepassFastPipeline,
        pipelineReadyForShells: this.isFullRealtimeReady,
      };
    }
    if (this.sceneIntegration) {
      this._ensureLazySceneCompositePipeline();
      return {
        activeCompositePipeline: this.sceneCompositePipeline,
        pipelineReadyForShells: this.sceneCompositePipeline !== undefined,
      };
    }
    this._ensureLazyFullCompositePipeline();
    const matches = this.matchesStartupComposite(
      wantAnyShell,
      cameraHeightMetres,
      midAltMetres,
      highAltMetres
    );
    const activeCompositePipeline =
      this._compositeFullPipeline ?? (matches ? this._compositeStartupPipeline : undefined);
    return {
      activeCompositePipeline,
      pipelineReadyForShells: activeCompositePipeline !== undefined,
    };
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
    if (this._fullRealtimeWarmupPromise) {
      pending.push(this._fullRealtimeWarmupPromise);
    }
    if (this._secondaryWarmupPromise) {
      pending.push(this._secondaryWarmupPromise);
    }
    for (const p of this._lazyVariantPromises.values()) {
      pending.push(p);
    }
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
    if (settings.quality === 'reference') {
      if (!this.sceneIntegration) {
        this._ensureLazyFullCompositePipeline();
        if (this._compositeFullWarmupPromise) {
          pending.push(this._compositeFullWarmupPromise);
        }
      } else {
        this._ensureLazySceneCompositePipeline();
        if (this._sceneCompositeCompilePromise) {
          pending.push(this._sceneCompositeCompilePromise);
        }
      }
    }
    void cameraHeightMetres;
    if (pending.length > 0) {
      await Promise.all(pending);
    }
  }

  ensureTeacherPipeline(): GPURenderPipeline | undefined {
    if (!this.sceneIntegration) {
      this._ensureLazyFullCompositePipeline();
    } else {
      this._ensureLazySceneCompositePipeline();
    }
    if (this._teacherPipeline) {
      const compReady = this.sceneIntegration
        ? this.sceneCompositePipeline !== undefined
        : this._compositeFullPipeline !== undefined;
      return compReady ? this._teacherPipeline : undefined;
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
    const fallback =
      this._v2MarchHighDayPipeline ?? this._v2MarchLowDayPipeline ?? this._v2MarchNightPipeline!;
    const sunActive = uniformData[91]! > 0.0;
    const lunarActive = uniformData[99]! > 0.0;
    const isLowTier = uniformData[159]! < 16.0;
    if (!sunActive && lunarActive) {
      return this._v2MarchNightPipeline ?? fallback;
    }
    return isLowTier ? (this._v2MarchLowDayPipeline ?? fallback) : (this._v2MarchHighDayPipeline ?? fallback);
  }

  /** Select the warm low3d march variant (moon-only night / low tier / high tier day) with warm fallbacks. */
  selectLow3DMarchPipeline(uniformData: Float32Array): GPURenderPipeline {
    const fallback =
      this._low3dMarchHighDayPipeline ?? this._low3dMarchLowDayPipeline ?? this._low3dMarchNightPipeline!;
    const sunActive = uniformData[91]! > 0.0;
    const lunarActive = uniformData[99]! > 0.0;
    const isLowTier = uniformData[159]! < 16.0;
    if (!sunActive && lunarActive) {
      return this._low3dMarchNightPipeline ?? fallback;
    }
    return isLowTier
      ? (this._low3dMarchLowDayPipeline ?? fallback)
      : (this._low3dMarchHighDayPipeline ?? fallback);
  }

  private _createLow3DMarchPipeline(variant: 'highDay' | 'lowDay' | 'night'): Promise<GPURenderPipeline> {
    const label =
      variant === 'night'
        ? 'ucLow3dMarchNightPipeline'
        : variant === 'lowDay'
          ? 'ucLow3dMarchLowDayPipeline'
          : 'ucLow3dMarchHighDayPipeline';
    return createFsPipeline(
      this._device,
      label,
      this._low3dMarchPipeLayout,
      this.vertexModule,
      'ucVertexMain',
      this._low3dMarchMod!,
      'ucLow3dMarchFragmentMain',
      MARCH_TARGETS,
      { UC_LOW3D_LOW_TIER: variant === 'lowDay' ? 1 : 0, UC_LOW3D_ENABLE_LUNAR: variant === 'night' ? 1 : 0 }
    );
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
    const anyReadyVariant = v.values().next().value as GPURenderPipeline | undefined;
    const fallbackVdb =
      this._marchPipeline ??
      v.get('dayVdb') ??
      v.get('dayVdbNoHigh') ??
      this._marchPipelineNoVdb ??
      anyReadyVariant!;
    const fallbackNoVdb =
      this._marchPipelineNoVdb ??
      v.get('dayAnalytic') ??
      v.get('lowAnalytic') ??
      v.get('dayHighAltGlobal') ??
      fallbackVdb;
    const pickVariant = (key: MarchVariantKey, fallback: GPURenderPipeline): GPURenderPipeline => {
      const ready = v.get(key);
      if (ready) {
        return ready;
      }
      if (!this._fullRealtimeWarmupPromise) {
        this._ensureLazyMarchVariant(key);
      }
      return fallback;
    };

    if (useVdb) {
      if (!lunarActive && lowAltMarch) {
        if (globalDriveActive) {
          return pannusPossible
            ? pickVariant('dayVdbGlobalPannus', fallbackVdb)
            : pickVariant('dayVdbGlobal', fallbackVdb);
        }
        return !anyHighSunShell
          ? pickVariant('dayVdbNoHigh', v.get('dayVdb') ?? fallbackVdb)
          : pickVariant('dayVdb', fallbackVdb);
      }
      return fallbackVdb;
    }
    if (!lunarActive && isLowTier) {
      return drivenDeckLow
        ? pickVariant('lowDrivenDeck', v.get('lowGlobal') ?? fallbackNoVdb)
        : globalDriveActive
          ? pickVariant('lowGlobal', fallbackNoVdb)
          : pickVariant('lowAnalytic', fallbackNoVdb);
    }
    if (!lunarActive) {
      if (drivenDeckLow) {
        if (pannusPossible) {
          return anyHighSunShell
            ? pickVariant('dayDrivenDeck', v.get('dayGlobal') ?? fallbackNoVdb)
            : pickVariant('dayDrivenDeckNoHigh', v.get('dayDrivenDeck') ?? fallbackNoVdb);
        }
        return anyHighSunShell
          ? pickVariant('dayDrivenDeckNoPannus', v.get('dayGlobalNoPannus') ?? fallbackNoVdb)
          : pickVariant('dayDrivenDeckNoPannusNoHigh', v.get('dayDrivenDeckNoPannus') ?? fallbackNoVdb);
      }
      if (highAltGlobalMarch && globalDriveActive) {
        return drivenDeck
          ? pickVariant('dayHighAltDrivenDeck', v.get('dayHighAltGlobal') ?? fallbackNoVdb)
          : pickVariant('dayHighAltGlobal', fallbackNoVdb);
      }
      if (humilisLow) {
        return globalDriveActive
          ? pickVariant('dayHumilisGlobal', fallbackNoVdb)
          : !anyHighSunShell
            ? pickVariant('dayHumilisAnalyticNoHigh', v.get('dayAnalytic') ?? fallbackNoVdb)
            : pickVariant('dayAnalytic', fallbackNoVdb);
      }
      return globalDriveActive
        ? pannusPossible
          ? pickVariant('dayGlobal', fallbackNoVdb)
          : pickVariant('dayGlobalNoPannus', fallbackNoVdb)
        : pickVariant('dayAnalytic', fallbackNoVdb);
    }
    if (!sunActive && isLowTier) {
      return pickVariant('lowNight', v.get('night') ?? fallbackNoVdb);
    }
    if (!sunActive) {
      return pickVariant('night', fallbackNoVdb);
    }
    return fallbackNoVdb;
  }

  selectResolvePipeline(uniformData: Float32Array): GPURenderPipeline {
    const fallback = this._resolveMovingPipeline ?? this._resolvePipeline ?? this._resolveStationaryPipeline!;
    const resolveStride = Math.round(uniformData[146]!);
    const resolveHistValid = uniformData[148]! > 0.5;
    const resolveMoved = uniformData[87]! > 0.5;
    return resolveStride === 1
      ? (this._resolvePipeline ?? fallback)
      : resolveHistValid && !resolveMoved
        ? (this._resolveStationaryPipeline ?? fallback)
        : fallback;
  }

  selectLabSkyShellPipeline(nearSlabActive: boolean, lunarActive: boolean): GPURenderPipeline {
    const fallback =
      this._skyShellDayNoSlabPipeline ?? this._skyShellPipeline ?? this._skyShellNoSlabPipeline!;
    if (nearSlabActive) {
      if (!this._skyShellPipeline) {
        this._ensureLazySkyShellVariant('labNearSlab');
      }
      return this._skyShellPipeline ?? fallback;
    }
    if (!lunarActive) {
      if (!this._skyShellDayNoSlabPipeline) {
        this._ensureLazySkyShellVariant('labDayNoSlab');
      }
      return this._skyShellDayNoSlabPipeline ?? this._skyShellNoSlabPipeline ?? fallback;
    }
    if (!this._skyShellNoSlabPipeline) {
      this._ensureLazySkyShellVariant('labNightNoSlab');
    }
    return this._skyShellNoSlabPipeline ?? fallback;
  }

  selectSceneSkyShellPipeline(nearSlabActive: boolean, lunarActive: boolean): GPURenderPipeline {
    const fallback =
      this._sceneSkyShellDayNoSlabPipeline ??
      this._sceneSkyShellPipeline ??
      this._sceneSkyShellNoSlabPipeline!;
    if (nearSlabActive) {
      if (!this._sceneSkyShellPipeline) {
        this._ensureLazySkyShellVariant('sceneNearSlab');
      }
      return this._sceneSkyShellPipeline ?? fallback;
    }
    if (!lunarActive) {
      return this._sceneSkyShellDayNoSlabPipeline ?? this._sceneSkyShellNoSlabPipeline ?? fallback;
    }
    if (!this._sceneSkyShellNoSlabPipeline) {
      this._ensureLazySkyShellVariant('sceneNightNoSlab');
    }
    return this._sceneSkyShellNoSlabPipeline ?? fallback;
  }

  selectScenePrepassPipeline(cameraHeightMetres: number, uniformData: Float32Array): GPURenderPipeline {
    const orbitOnly = cameraHeightMetres >= 66500.0 && uniformData[256]! > 0.5 && uniformData[257]! > 0.01;
    if (orbitOnly) {
      if (!this._sceneCompositePrepassOrbitOnlyPipeline) {
        this._ensureLazySkyShellVariant('scenePrepassOrbitOnly');
      }
      return this._sceneCompositePrepassOrbitOnlyPipeline ?? this._sceneCompositePrepassPipeline!;
    }
    if (cameraHeightMetres < 14000.0) {
      if (!this._sceneCompositePrepassLowAltPipeline) {
        this._ensureLazySkyShellVariant('scenePrepassLowAlt');
      }
      return this._sceneCompositePrepassLowAltPipeline ?? this._sceneCompositePrepassPipeline!;
    }
    return this._sceneCompositePrepassPipeline!;
  }

  destroy(): void {
    this._destroyed = true;
    if (this._fullRealtimeWarmupTimer !== undefined) {
      clearTimeout(this._fullRealtimeWarmupTimer);
      this._fullRealtimeWarmupTimer = undefined;
    }
    this._fullRealtimeWarmupPromise = undefined;
    if (this._secondaryWarmupTimer !== undefined) {
      clearTimeout(this._secondaryWarmupTimer);
      this._secondaryWarmupTimer = undefined;
    }
    this._secondaryWarmupPromise = undefined;
    this._sceneCompositeCompilePromise = undefined;
    this._lazyVariantPromises.clear();
    this._marchVariants.clear();
    this._marchPipeline = undefined;
    this._marchPipelineNoVdb = undefined;
    this._marchWarmupPromise = undefined;
    this._marchVariantsWarmupPromise = undefined;
    this.v2CachePipelines = undefined;
    this._v2MarchHighDayPipeline = undefined;
    this._v2MarchLowDayPipeline = undefined;
    this._v2MarchNightPipeline = undefined;
    this.low3dCachePipelines = undefined;
    this._low3dMarchHighDayPipeline = undefined;
    this._low3dMarchLowDayPipeline = undefined;
    this._low3dMarchNightPipeline = undefined;
    this._resolvePipeline = undefined;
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
    this.compositePrepassFastPipeline = undefined;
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

  private _ensureLazySkyShellVariant(
    key:
      | 'labDayNoSlab'
      | 'labNearSlab'
      | 'labNightNoSlab'
      | 'sceneNearSlab'
      | 'sceneNightNoSlab'
      | 'scenePrepassLowAlt'
      | 'scenePrepassOrbitOnly'
  ): void {
    if (this._destroyed || this._lazyVariantPromises.has(key)) {
      return;
    }
    const dev = this._device;
    let task: Promise<void> | undefined;
    if (key === 'labDayNoSlab' && this._skyShellMod && this._compositePipeLayout) {
      task = createFsPipeline(
        dev,
        'ucSkyShellDayNoSlabPipeline',
        this._compositePipeLayout,
        this.bloomVertexModule,
        'mzFullscreenUvVertexMain',
        this._skyShellMod,
        'ucSkyShellFragmentMain',
        SKY_SHELL_TARGETS,
        { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 0, UC_ENABLE_LUNAR: 0 }
      ).then((p) => {
        if (!this._destroyed) {
          this._skyShellDayNoSlabPipeline = p;
        }
      });
    } else if (key === 'labNearSlab' && this._skyShellMod && this._compositePipeLayout) {
      task = createFsPipeline(
        dev,
        'ucSkyShellPipeline',
        this._compositePipeLayout,
        this.bloomVertexModule,
        'mzFullscreenUvVertexMain',
        this._skyShellMod,
        'ucSkyShellFragmentMain',
        SKY_SHELL_TARGETS,
        { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 1 }
      ).then((p) => {
        if (!this._destroyed) {
          this._skyShellPipeline = p;
        }
      });
    } else if (key === 'labNightNoSlab' && this._skyShellMod && this._compositePipeLayout) {
      task = createFsPipeline(
        dev,
        'ucSkyShellNoSlabPipeline',
        this._compositePipeLayout,
        this.bloomVertexModule,
        'mzFullscreenUvVertexMain',
        this._skyShellMod,
        'ucSkyShellFragmentMain',
        SKY_SHELL_TARGETS,
        { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 0 }
      ).then((p) => {
        if (!this._destroyed) {
          this._skyShellNoSlabPipeline = p;
        }
      });
    } else if (key === 'sceneNearSlab' && this._sceneSkyShellMod && this._sceneCompositePipeLayout) {
      task = createFsPipeline(
        dev,
        'ucSceneSkyShellPipeline',
        this._sceneCompositePipeLayout,
        this.bloomVertexModule,
        'mzFullscreenUvVertexMain',
        this._sceneSkyShellMod,
        'ucSceneSkyShellFragmentMain',
        SKY_SHELL_TARGETS,
        { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 1 }
      ).then((p) => {
        if (!this._destroyed) {
          this._sceneSkyShellPipeline = p;
        }
      });
    } else if (key === 'sceneNightNoSlab' && this._sceneSkyShellMod && this._sceneCompositePipeLayout) {
      task = createFsPipeline(
        dev,
        'ucSceneSkyShellNoSlabPipeline',
        this._sceneCompositePipeLayout,
        this.bloomVertexModule,
        'mzFullscreenUvVertexMain',
        this._sceneSkyShellMod,
        'ucSceneSkyShellFragmentMain',
        SKY_SHELL_TARGETS,
        { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 0 }
      ).then((p) => {
        if (!this._destroyed) {
          this._sceneSkyShellNoSlabPipeline = p;
        }
      });
    } else if (
      key === 'scenePrepassLowAlt' &&
      this._sceneCompositeMod &&
      this._sceneCompositePrepassPipeLayout
    ) {
      task = createFsPipeline(
        dev,
        'ucSceneCompositeOverPrepassLowAltPipeline',
        this._sceneCompositePrepassPipeLayout,
        this.vertexModule,
        'ucVertexMain',
        this._sceneCompositeMod,
        'ucSceneCompositeOverPrepassMain',
        RGBA32F_TARGET,
        { UC_ENABLE_HIGH: 1, UC_ENABLE_ORBITAL_COMPOSITE: 0 }
      ).then((p) => {
        if (!this._destroyed) {
          this._sceneCompositePrepassLowAltPipeline = p;
        }
      });
    } else if (
      key === 'scenePrepassOrbitOnly' &&
      this._sceneCompositeMod &&
      this._sceneCompositePrepassPipeLayout
    ) {
      task = createFsPipeline(
        dev,
        'ucSceneCompositeOverPrepassOrbitOnlyPipeline',
        this._sceneCompositePrepassPipeLayout,
        this.vertexModule,
        'ucVertexMain',
        this._sceneCompositeMod,
        'ucSceneCompositeOverPrepassMain',
        RGBA32F_TARGET,
        { UC_ENABLE_HIGH: 0, UC_ENABLE_ORBITAL_COMPOSITE: 1, UC_ORBIT_ONLY_COMPOSITE: 1 }
      ).then((p) => {
        if (!this._destroyed) {
          this._sceneCompositePrepassOrbitOnlyPipeline = p;
        }
      });
    }
    if (!task) {
      return;
    }
    const tracked = task
      .catch((error: unknown) => {
        console.error(`Failed to lazily compile UnifiedCloud variant (${key}):`, error);
      })
      .finally(() => {
        this._lazyVariantPromises.delete(key);
      });
    this._lazyVariantPromises.set(key, tracked);
  }

  private _ensureLazyFullCompositePipeline(): void {
    if (
      this._destroyed ||
      this.sceneIntegration ||
      this._compositeFullPipeline ||
      this._compositeFullWarmupPromise ||
      !this._compositeModule ||
      !this._compositePipeLayout
    ) {
      return;
    }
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
        console.error('Failed to compile lazy UnifiedCloud inline composite pipeline:', error);
      });
  }

  private _ensureLazySceneCompositePipeline(): void {
    if (
      this._destroyed ||
      !this.sceneIntegration ||
      this.sceneCompositePipeline ||
      this._sceneCompositeCompilePromise ||
      !this._sceneCompositeMod ||
      !this._sceneCompositePipeLayout
    ) {
      return;
    }
    this._sceneCompositeCompilePromise = createFsPipeline(
      this._device,
      'ucSceneCompositePipeline',
      this._sceneCompositePipeLayout,
      this.vertexModule,
      'ucVertexMain',
      this._sceneCompositeMod,
      'ucSceneCompositeFragmentMain',
      RGBA16F_TARGET,
      { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 1 }
    )
      .then((pipeline) => {
        if (!this._destroyed) {
          this.sceneCompositePipeline = pipeline;
        }
        this._sceneCompositeCompilePromise = undefined;
      })
      .catch((error: unknown) => {
        this._sceneCompositeCompilePromise = undefined;
        console.error('Failed to compile lazy UnifiedCloud scene composite pipeline:', error);
      });
  }

  private _ensureLazyMarchVariant(key: MarchVariantKey): void {
    const cacheKey = `march:${key}`;
    if (
      this._destroyed ||
      !this._marchModule ||
      this._marchVariants.has(key) ||
      this._lazyVariantPromises.has(cacheKey)
    ) {
      return;
    }
    const spec = MARCH_VARIANT_SPEC_MAP.get(key);
    if (!spec) {
      return;
    }
    const tracked = createFsPipeline(
      this._device,
      spec.label,
      this._marchPipeLayout,
      this.vertexModule,
      'ucVertexMain',
      this._marchModule,
      'ucMarchFragmentMain',
      MARCH_TARGETS,
      spec.constants
    )
      .then((pipeline) => {
        if (!this._destroyed) {
          this._marchVariants.set(key, pipeline);
        }
      })
      .catch((error: unknown) => {
        console.error(`Failed to lazily compile UnifiedCloud march variant (${key}):`, error);
      })
      .finally(() => {
        this._lazyVariantPromises.delete(cacheKey);
      });
    this._lazyVariantPromises.set(cacheKey, tracked);
  }

  private _startBackgroundWarmup(startupUsedVdb: boolean, startNearSlab: boolean): void {
    if (this._destroyed) {
      return;
    }

    // Stage 2A (Standalone only): immediately after Frame-1 presentation, compile full CompositePrepass
    // (ground shadows + orbital clouds) and primary SkyShell (mid/high curved shells) in TRUE PARALLEL
    // across two separate GPUShaderModules so Dawn/Vulkan does not serialize them.
    if (
      !this.sceneIntegration &&
      this._compositeModule &&
      this._skyShellMod &&
      this._compositePipeLayout &&
      this._compositePrepassPipeLayout &&
      (!this.compositePrepassPipeline || !this.hasLabSkyShellPipeline)
    ) {
      this._fullRealtimeWarmupPromise = new Promise<void>((resolve) => {
        this._fullRealtimeWarmupTimer = setTimeout(() => {
          this._fullRealtimeWarmupTimer = undefined;
          if (this._destroyed) {
            resolve();
            return;
          }
          const dev = this._device;
          const stage2aTasks: Promise<void>[] = [];
          if (!this.compositePrepassPipeline) {
            stage2aTasks.push(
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
              ).then((p) => {
                if (!this._destroyed) {
                  this.compositePrepassPipeline = p;
                }
              })
            );
          }
          if (!this.hasLabSkyShellPipeline) {
            stage2aTasks.push(
              createFsPipeline(
                dev,
                startNearSlab ? 'ucSkyShellPipeline' : 'ucSkyShellDayNoSlabPipeline',
                this._compositePipeLayout!,
                this.bloomVertexModule,
                'mzFullscreenUvVertexMain',
                this._skyShellMod!,
                'ucSkyShellFragmentMain',
                SKY_SHELL_TARGETS,
                startNearSlab
                  ? { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 1 }
                  : { UC_ENABLE_HIGH: 1, UC_ENABLE_HIGH_NEAR_SLAB: 0, UC_ENABLE_LUNAR: 0 }
              ).then((p) => {
                if (!this._destroyed) {
                  if (startNearSlab) {
                    this._skyShellPipeline = p;
                  } else {
                    this._skyShellDayNoSlabPipeline = p;
                  }
                }
              })
            );
          }
          void Promise.all(stage2aTasks)
            .catch((error: unknown) => {
              console.error('Failed to warm Stage-2A full UnifiedCloud pipelines:', error);
            })
            .finally(() => {
              this._fullRealtimeWarmupPromise = undefined;
              resolve();
            });
        }, 16);
      });
    }

    // Stage 2B: defer secondary runtime pipeline variants until after Stage 2A finishes so they never
    // compete for Dawn/Vulkan shader compiler threads with the primary full-feature pipelines.
    const stage2aGate = this._fullRealtimeWarmupPromise ?? Promise.resolve();
    const delayMs = this._fullRealtimeWarmupPromise ? 32 : 60;
    this._secondaryWarmupPromise = new Promise<void>((resolve) => {
      void stage2aGate.then(() => {
        if (this._destroyed) {
          resolve();
          return;
        }
        this._secondaryWarmupTimer = setTimeout(() => {
          this._secondaryWarmupTimer = undefined;
          if (this._destroyed) {
            resolve();
            return;
          }
          const dev = this._device;
          const tasks: Promise<void>[] = [];

          // Warm secondary Resolve variants (Stationary + full Reference).
          if (!this._resolveStationaryPipeline) {
            tasks.push(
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
              ).then((p) => {
                if (!this._destroyed) {
                  this._resolveStationaryPipeline = p;
                }
              })
            );
          }
          if (!this._resolvePipeline) {
            tasks.push(
              createFsPipeline(
                dev,
                'ucResolvePipeline',
                this._resolvePipeLayout,
                this.vertexModule,
                'ucVertexMain',
                this._resolveMod,
                'ucResolveFragmentMain',
                RESOLVE_TARGETS
              ).then((p) => {
                if (!this._destroyed) {
                  this._resolvePipeline = p;
                }
              })
            );
          }

          // Warm secondary V2 March variants (Low/High peer + Night).
          if (this.pipelineVersion === 'v2' && this._v2MarchMod) {
            if (!this._v2MarchHighDayPipeline) {
              tasks.push(
                createFsPipeline(
                  dev,
                  'ucV2MarchHighDayPipeline',
                  this._v2MarchPipeLayout,
                  this.vertexModule,
                  'ucVertexMain',
                  this._v2MarchMod,
                  'ucV2MarchFragmentMain',
                  MARCH_TARGETS,
                  { UC_V2_LOW_TIER: 0, UC_V2_ENABLE_LUNAR: 0 }
                ).then((p) => {
                  if (!this._destroyed) {
                    this._v2MarchHighDayPipeline = p;
                  }
                })
              );
            }
            if (!this._v2MarchLowDayPipeline) {
              tasks.push(
                createFsPipeline(
                  dev,
                  'ucV2MarchLowDayPipeline',
                  this._v2MarchPipeLayout,
                  this.vertexModule,
                  'ucVertexMain',
                  this._v2MarchMod,
                  'ucV2MarchFragmentMain',
                  MARCH_TARGETS,
                  { UC_V2_LOW_TIER: 1, UC_V2_ENABLE_LUNAR: 0 }
                ).then((p) => {
                  if (!this._destroyed) {
                    this._v2MarchLowDayPipeline = p;
                  }
                })
              );
            }
            if (!this._v2MarchNightPipeline) {
              tasks.push(
                createFsPipeline(
                  dev,
                  'ucV2MarchNightPipeline',
                  this._v2MarchPipeLayout,
                  this.vertexModule,
                  'ucVertexMain',
                  this._v2MarchMod,
                  'ucV2MarchFragmentMain',
                  MARCH_TARGETS,
                  { UC_V2_LOW_TIER: 0, UC_V2_ENABLE_LUNAR: 1 }
                ).then((p) => {
                  if (!this._destroyed) {
                    this._v2MarchNightPipeline = p;
                  }
                })
              );
            }
          }

          // Warm secondary low3d March variants (Low/High peer + Night).
          if (this.pipelineVersion === 'low3d' && this._low3dMarchMod) {
            const warmLow3D = (
              variant: 'highDay' | 'lowDay' | 'night',
              assign: (p: GPURenderPipeline) => void
            ): void => {
              tasks.push(
                this._createLow3DMarchPipeline(variant).then((p) => {
                  if (!this._destroyed) {
                    assign(p);
                  }
                })
              );
            };
            if (!this._low3dMarchHighDayPipeline) {
              warmLow3D('highDay', (p) => {
                this._low3dMarchHighDayPipeline = p;
              });
            }
            if (!this._low3dMarchLowDayPipeline) {
              warmLow3D('lowDay', (p) => {
                this._low3dMarchLowDayPipeline = p;
              });
            }
            if (!this._low3dMarchNightPipeline) {
              warmLow3D('night', (p) => {
                this._low3dMarchNightPipeline = p;
              });
            }
          }

          // Warm primary V1 march fallback strictly AFTER Stage-2A completes (never compete with Stage-2A!).
          // Individual specialized march variants compile lazily on demand in selectMarchPipeline.
          if (this.pipelineVersion === 'v1' && this._marchModule) {
            const needVdbFallback = startupUsedVdb && !this._marchPipeline;
            const needNoVdbFallback = !startupUsedVdb && !this._marchPipelineNoVdb;
            if (needVdbFallback || needNoVdbFallback) {
              const warmVdb = needVdbFallback;
              const fallbackTask = createFsPipeline(
                dev,
                warmVdb ? 'ucMarchPipeline' : 'ucMarchPipelineNoVdb',
                this._marchPipeLayout,
                this.vertexModule,
                'ucVertexMain',
                this._marchModule,
                'ucMarchFragmentMain',
                MARCH_TARGETS,
                { UC_ENABLE_VDB: warmVdb ? 1 : 0, UC_ENABLE_FINE_SHADOW: 1 }
              )
                .then((pipeline) => {
                  if (!this._destroyed) {
                    if (warmVdb) {
                      this._marchPipeline = pipeline;
                    } else {
                      this._marchPipelineNoVdb = pipeline;
                    }
                  }
                })
                .catch((error: unknown) => {
                  console.error('Failed to warm secondary UnifiedCloud march pipeline:', error);
                });
              this._marchWarmupPromise = fallbackTask.finally(() => {
                this._marchWarmupPromise = undefined;
              });
              tasks.push(this._marchWarmupPromise);
            }
          }

          // Heavy secondary SkyShell (NearSlab / Night) and Scene Prepass (LowAlt / OrbitOnly) variants are
          // compiled strictly on-demand in selectLabSkyShellPipeline / selectSceneSkyShellPipeline /
          // selectScenePrepassPipeline so idle page loads never saturate Dawn's global shader compiler pool.

          void Promise.all(tasks)
            .catch((error: unknown) => {
              console.error('Failed to warm secondary UnifiedCloud pipelines:', error);
            })
            .finally(() => {
              this._secondaryWarmupPromise = undefined;
              resolve();
            });
        }, delayMs);
      });
    });
  }
}
