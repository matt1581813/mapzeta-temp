/**
 * Standalone lab renderer combining MapZeta's atmosphere with an AllWeatherJS-derived
 * low cloud field. The renderer owns the GPU targets and the timestamp readback ring.
 */

import {
  atmosphereQualities,
  resolveAtmosphereParameters,
} from '../../../../shared/environment/AtmosphereParameters.js';
import { atmosphereMediumCode } from '../../environment/atmosphere/AtmosphereShaderSource.js';
import transmittanceCode from '../../environment/atmosphere/shaders/transmittance.wgsl';
import multipleScatteringCode from '../../environment/atmosphere/shaders/multipleScattering.wgsl';
import atmoMediumCode from './shaders/cloudAtmoMedium.wgsl';
import skyIrradianceCode from './shaders/cloudSkyIrradiance.wgsl';

const cloudAtmosphereCode = atmosphereMediumCode + '\n' + atmoMediumCode;
import scatteringUtilsCode from '../../../gpu/shaderLibrary/scatteringUtils.wgsl';
import sourceIntegralCode from '../../../gpu/shaderLibrary/atmosphereSourceIntegral.wgsl';
import fullscreenUvVertexCode from '../../../gpu/shaderLibrary/fullscreenTriangleUvVertex.wgsl';
import { createCloudFieldCache, type CloudFieldCache } from './CloudFieldCache.js';
import noiseBakeCode from './shaders/cloudNoiseBake.wgsl';
import labAtmoCommonCode from './shaders/cloudLabCommon.wgsl';
import cloudFieldCoreCode from './shaders/cloudFieldCore.wgsl';
import atmoViewCode from './shaders/cloudLabAtmoView.wgsl';
import cloudMarchCoreCode from './shaders/cloudMarchCore.wgsl';
import labMarchEntryCode from './shaders/cloudLabMarch.wgsl';
import resolveCode from './shaders/cloudLabResolve.wgsl';
import compositeCode from './shaders/cloudLabComposite.wgsl';

const atmoCommonCode = labAtmoCommonCode + '\n' + cloudFieldCoreCode;
const marchCode = cloudMarchCoreCode + '\n' + labMarchEntryCode;
import {
  CLOUD_BLUE_NOISE_SIZE as LOCAL_CLOUD_BLUE_NOISE_SIZE,
  CLOUD_CURL_SIZE as LOCAL_CLOUD_CURL_SIZE,
  CLOUD_DETAIL_SIZE as LOCAL_CLOUD_DETAIL_SIZE,
  CLOUD_NOISE_SIZE as LOCAL_CLOUD_NOISE_SIZE,
  CLOUD_WEATHER_SIZE as LOCAL_CLOUD_WEATHER_SIZE,
  buildCloudBlueNoise64 as buildLocalBlueNoise64,
  buildCloudWeatherMap as buildLocalWeatherCoverageMap,
  cloudNoiseMipDims as localCloudNoiseMipDims,
} from '../../../../shared/volume/CloudNoise.js';
import {
  defaultCloudParameters as defaultLocalCloudSettings,
  type CloudParameters as LocalCloudSettings,
} from '../../../../shared/volume/Clouds.js';

export interface LocalCloudCameraFrame {
  readonly right: readonly [number, number, number];
  readonly up: readonly [number, number, number];
  readonly forward: readonly [number, number, number];
  readonly localUp: readonly [number, number, number];
  readonly localEast: readonly [number, number, number];
  readonly localNorth: readonly [number, number, number];
  readonly altitudeMetres: number;
  readonly fovYRad: number;
  /** World horizontal offset (metres) relative to anchor origin in Float64 (for drift/camera movement). */
  readonly anchorEastMetres: number;
  readonly anchorNorthMetres: number;
}

export interface LocalCloudLightFrame {
  readonly sunDirection: readonly [number, number, number];
  readonly sunColor: readonly [number, number, number];
  readonly sunIlluminanceLux: number;
  readonly moonDirection: readonly [number, number, number];
  readonly moonColor: readonly [number, number, number];
  readonly moonIlluminanceLux: number;
}

export interface LocalCloudTiming {
  readonly frameIndex: number;
  readonly atmoMs: number;
  readonly fieldMs: number;
  readonly cloudMarchMs: number;
  readonly resolveMs: number;
  readonly compositeMs: number;
  readonly totalMs: number;
}

export interface LocalCloudSubmitMeta {
  readonly frameIndex: number;
  readonly submitSeq: number;
  readonly checkerPhase: number;
  readonly cutApplied: boolean;
  readonly cutReason: string;
}

const UNIFORM_FLOATS = 112; // 28 x vec4f = 448 bytes
const UNIFORM_BYTES = UNIFORM_FLOATS * 4;

const QUERY_COUNT = 10;
const QUERY_BYTES = QUERY_COUNT * 8;

export class LocalCloudRenderer {
  readonly timestampsSupported: boolean;
  private readonly _device: GPUDevice;
  private readonly _format: GPUTextureFormat;
  private readonly _atmo = resolveAtmosphereParameters('standardEarth');
  private readonly _uniformData = new Float32Array(UNIFORM_FLOATS);
  private readonly _uniformBuf: GPUBuffer;
  private readonly _repeatSampler: GPUSampler;
  private readonly _clampSampler: GPUSampler;

  private readonly _transmittanceTex: GPUTexture;
  private readonly _atmoSmallLutTex: GPUTexture;
  private readonly _skyViewTex: GPUTexture;
  private readonly _aerialTex: GPUTexture;
  private readonly _cloudNoiseTex: GPUTexture;
  private readonly _detailNoiseTex: GPUTexture;
  private readonly _curlNoiseTex: GPUTexture;
  private readonly _blueNoiseTex: GPUTexture;
  private readonly _weatherMapTex: GPUTexture;

  private readonly _sharedGroup: GPUBindGroup;
  private readonly _atmoReadGroup: GPUBindGroup;
  private readonly _materialGroup: GPUBindGroup;
  private readonly _atmoOutGroup: GPUBindGroup;
  private readonly _field: CloudFieldCache;
  private _packedSettings: LocalCloudSettings | undefined;

  private readonly _skyViewPipe: GPUComputePipeline;
  private readonly _aerialPipe: GPUComputePipeline;
  private readonly _marchPipe: GPURenderPipeline;
  private readonly _resolvePipe: GPURenderPipeline;
  private readonly _compositePipe: GPURenderPipeline;
  private readonly _resolveGroupLayout: GPUBindGroupLayout;
  private readonly _compositeGroupLayout: GPUBindGroupLayout;

  private _width = 0;
  private _height = 0;
  private _marchColorTex: GPUTexture | undefined;
  private _marchDistTex: GPUTexture | undefined;
  private _marchColorView: GPUTextureView | undefined;
  private _marchDistView: GPUTextureView | undefined;
  private _historyTex: [GPUTexture, GPUTexture] | undefined;
  private _historyDistTex: [GPUTexture, GPUTexture] | undefined;
  private _historyViews: [GPUTextureView, GPUTextureView] | undefined;
  private _historyDistViews: [GPUTextureView, GPUTextureView] | undefined;
  private _resolveGroups: [GPUBindGroup, GPUBindGroup] | undefined;
  private _compositeGroups: [GPUBindGroup, GPUBindGroup] | undefined;

  private _querySet: GPUQuerySet | undefined;
  private _queryResolveBuf: GPUBuffer | undefined;
  private readonly _readSlots: GPUBuffer[] = [];
  private _latestTiming: LocalCloudTiming = {
    frameIndex: -1,
    atmoMs: 0,
    fieldMs: 0,
    cloudMarchMs: 0,
    resolveMs: 0,
    compositeMs: 0,
    totalMs: 0,
  };

  private _frameIndex = 0;
  private _submitSeq = 0;
  private _historyIdx = 0;
  private _cutPending = true;
  private _cutReason = 'init';
  private _lastSubmitMeta: LocalCloudSubmitMeta = {
    frameIndex: 0,
    submitSeq: 0,
    checkerPhase: 0,
    cutApplied: true,
    cutReason: 'init',
  };
  private _prevRight: [number, number, number, number] = [1, 0, 0, 1];
  private _prevUp: [number, number, number, number] = [0, 1, 0, 1];
  private _prevForward: [number, number, number] = [0, 0, -1];
  private _prevAnchorEastM = 0;
  private _prevAnchorNorthM = 0;
  private _prevAltM = 0;
  private _prevWindWorldEastM = 0;
  private _prevWindWorldNorthM = 0;
  private _destroyed = false;

  private constructor(
    device: GPUDevice,
    format: GPUTextureFormat,
    resources: {
      uniformBuf: GPUBuffer;
      repeatSampler: GPUSampler;
      clampSampler: GPUSampler;
      transmittanceTex: GPUTexture;
      atmoSmallLutTex: GPUTexture;
      skyViewTex: GPUTexture;
      aerialTex: GPUTexture;
      cloudNoiseTex: GPUTexture;
      detailNoiseTex: GPUTexture;
      curlNoiseTex: GPUTexture;
      blueNoiseTex: GPUTexture;
      weatherMapTex: GPUTexture;
      sharedGroup: GPUBindGroup;
      atmoReadGroup: GPUBindGroup;
      materialGroup: GPUBindGroup;
      atmoOutGroup: GPUBindGroup;
      field: CloudFieldCache;
      skyViewPipe: GPUComputePipeline;
      aerialPipe: GPUComputePipeline;
      marchPipe: GPURenderPipeline;
      resolvePipe: GPURenderPipeline;
      compositePipe: GPURenderPipeline;
      resolveGroupLayout: GPUBindGroupLayout;
      compositeGroupLayout: GPUBindGroupLayout;
    }
  ) {
    this._device = device;
    this._format = format;
    this.timestampsSupported = device.features.has('timestamp-query');
    this._uniformBuf = resources.uniformBuf;
    this._repeatSampler = resources.repeatSampler;
    this._clampSampler = resources.clampSampler;
    this._transmittanceTex = resources.transmittanceTex;
    this._atmoSmallLutTex = resources.atmoSmallLutTex;
    this._skyViewTex = resources.skyViewTex;
    this._aerialTex = resources.aerialTex;
    this._cloudNoiseTex = resources.cloudNoiseTex;
    this._detailNoiseTex = resources.detailNoiseTex;
    this._curlNoiseTex = resources.curlNoiseTex;
    this._blueNoiseTex = resources.blueNoiseTex;
    this._weatherMapTex = resources.weatherMapTex;
    this._sharedGroup = resources.sharedGroup;
    this._atmoReadGroup = resources.atmoReadGroup;
    this._materialGroup = resources.materialGroup;
    this._atmoOutGroup = resources.atmoOutGroup;
    this._field = resources.field;
    this._skyViewPipe = resources.skyViewPipe;
    this._aerialPipe = resources.aerialPipe;
    this._marchPipe = resources.marchPipe;
    this._resolvePipe = resources.resolvePipe;
    this._compositePipe = resources.compositePipe;
    this._resolveGroupLayout = resources.resolveGroupLayout;
    this._compositeGroupLayout = resources.compositeGroupLayout;

    if (this.timestampsSupported) {
      this._querySet = device.createQuerySet({ type: 'timestamp', count: QUERY_COUNT });
      this._queryResolveBuf = device.createBuffer({
        size: QUERY_BYTES,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      });
      // The queue orders resolve + copy. A mapped destination stays private until unmap.
      // Steps use the second ring so a warm-up submission cannot consume a capture slot.
      for (let i = 0; i < 8; i++) {
        this._readSlots.push(
          device.createBuffer({
            size: QUERY_BYTES,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
          })
        );
      }
    }
  }

  get latestTiming(): LocalCloudTiming {
    return this._latestTiming;
  }

  get lastSubmitMeta(): LocalCloudSubmitMeta {
    return this._lastSubmitMeta;
  }

  invalidateHistory(reason = 'manual'): void {
    this._cutPending = true;
    this._cutReason = reason;
  }

  /** Restores the linear radiance units of the last submitted RGBA16F pair. */
  get lutRadScale(): number {
    return this._uniformData[59]!;
  }

  /** Diagnostic specializations apply to the whole Lab session, including its history. */
  static async create(
    device: GPUDevice,
    format: GPUTextureFormat,
    audit?: {
      readonly probe: number;
      readonly substeps: 1 | 2 | 4;
      readonly skip: boolean;
      readonly history: boolean;
      readonly physicalT: boolean;
      readonly alternate: boolean;
      readonly wider: boolean;
    }
  ): Promise<LocalCloudRenderer> {
    const resolvedAtmo = resolveAtmosphereParameters('standardEarth');
    const std = atmosphereQualities.standard;

    const uniformBuf = device.createBuffer({
      label: 'lcUniforms',
      size: UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const repeatSampler = device.createSampler({
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      addressModeW: 'repeat',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
    });
    const clampSampler = device.createSampler({
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      addressModeW: 'clamp-to-edge',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
    });

    const transmittanceTex = device.createTexture({
      label: 'lcAtmoTransmittance',
      size: [std.transmittance[0], std.transmittance[1]],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const atmoSmallLutTex = device.createTexture({
      label: 'lcAtmoSmallLutArray',
      size: [std.multipleScattering[0], std.multipleScattering[1], 2],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const skyViewTex = device.createTexture({
      label: 'lcSkyView',
      size: [128, 64],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const aerialTex = device.createTexture({
      label: 'lcAerialPerspective',
      size: [32, 32, 32],
      dimension: '3d',
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });

    const macroMipDims = localCloudNoiseMipDims(LOCAL_CLOUD_NOISE_SIZE);
    const cloudNoiseTex = device.createTexture({
      label: 'lcMacroNoise128',
      size: [LOCAL_CLOUD_NOISE_SIZE, LOCAL_CLOUD_NOISE_SIZE, LOCAL_CLOUD_NOISE_SIZE],
      mipLevelCount: macroMipDims.length,
      dimension: '3d',
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const detailMipDims = localCloudNoiseMipDims(LOCAL_CLOUD_DETAIL_SIZE);
    const detailNoiseTex = device.createTexture({
      label: 'lcDetailNoise64',
      size: [LOCAL_CLOUD_DETAIL_SIZE, LOCAL_CLOUD_DETAIL_SIZE, LOCAL_CLOUD_DETAIL_SIZE],
      mipLevelCount: detailMipDims.length,
      dimension: '3d',
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const curlMipDims = localCloudNoiseMipDims(LOCAL_CLOUD_CURL_SIZE);
    const curlNoiseTex = device.createTexture({
      label: 'lcCurlNoise128',
      size: [LOCAL_CLOUD_CURL_SIZE, LOCAL_CLOUD_CURL_SIZE],
      mipLevelCount: curlMipDims.length,
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const blueNoiseTex = device.createTexture({
      label: 'lcBlueNoise64',
      size: [LOCAL_CLOUD_BLUE_NOISE_SIZE, LOCAL_CLOUD_BLUE_NOISE_SIZE],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const blueNoiseBytes = buildLocalBlueNoise64();
    device.queue.writeTexture(
      { texture: blueNoiseTex },
      blueNoiseBytes,
      { bytesPerRow: LOCAL_CLOUD_BLUE_NOISE_SIZE * 4, rowsPerImage: LOCAL_CLOUD_BLUE_NOISE_SIZE },
      [LOCAL_CLOUD_BLUE_NOISE_SIZE, LOCAL_CLOUD_BLUE_NOISE_SIZE]
    );
    const weatherMapTex = device.createTexture({
      label: 'lcSynopticWeather512',
      size: [LOCAL_CLOUD_WEATHER_SIZE, LOCAL_CLOUD_WEATHER_SIZE],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const weatherBytes = buildLocalWeatherCoverageMap();
    device.queue.writeTexture(
      { texture: weatherMapTex },
      weatherBytes,
      { bytesPerRow: LOCAL_CLOUD_WEATHER_SIZE * 4, rowsPerImage: LOCAL_CLOUD_WEATHER_SIZE },
      [LOCAL_CLOUD_WEATHER_SIZE, LOCAL_CLOUD_WEATHER_SIZE]
    );

    // 1. Bake MapZeta Hillaire atmosphere LUTs + dual 3D noise volumes (128^3 macro + 64^3 detail) + 128^2 2D curl noise.
    await Promise.all([
      bakeNativeAtmosphereLuts(device, resolvedAtmo, transmittanceTex, atmoSmallLutTex),
      bakeCloudNoiseVolumes(
        device,
        cloudNoiseTex,
        macroMipDims,
        detailNoiseTex,
        detailMipDims,
        curlNoiseTex,
        curlMipDims
      ),
    ]);

    // 2. Build runtime pipelines.
    const sharedLayout = device.createBindGroupLayout({
      label: 'lcSharedLayout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform', minBindingSize: UNIFORM_BYTES },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE | GPUShaderStage.FRAGMENT,
          sampler: { type: 'filtering' },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE | GPUShaderStage.FRAGMENT,
          sampler: { type: 'filtering' },
        },
      ],
    });
    const atmoReadLayout = device.createBindGroupLayout({
      label: 'lcAtmoReadLayout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'float', viewDimension: '2d' },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'float', viewDimension: '2d-array' },
        },
      ],
    });
    const materialLayout = device.createBindGroupLayout({
      label: 'lcMaterialLayout',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d' },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d-array' },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d' },
        },
        {
          binding: 3,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '3d' },
        },
        {
          binding: 4,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '3d' },
        },
        {
          binding: 5,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d' },
        },
        {
          binding: 6,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '3d' },
        },
        {
          binding: 7,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d' },
        },
        {
          binding: 8,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d' },
        },
        {
          binding: 9,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d' },
        },
        {
          binding: 10,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '3d' },
        },
        {
          binding: 11,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d' },
        },
        {
          binding: 12,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '3d' },
        },
        {
          binding: 14,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '3d' },
        },
        {
          binding: 15,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '3d' },
        },
      ],
    });
    const atmoOutLayout = device.createBindGroupLayout({
      label: 'lcAtmoOutLayout',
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
    const resolveGroupLayout = device.createBindGroupLayout({
      label: 'lcResolveGroupLayout',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
        {
          binding: 1,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
        {
          binding: 3,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
      ],
    });
    const compositeGroupLayout = device.createBindGroupLayout({
      label: 'lcCompositeGroupLayout',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
      ],
    });

    const commonPrefix = `${scatteringUtilsCode}\n${sourceIntegralCode}\n${atmoCommonCode}\n`;
    const vertexModule = device.createShaderModule({ label: 'lcVertex', code: fullscreenUvVertexCode });
    const atmoViewModule = device.createShaderModule({
      label: 'lcAtmoView',
      code: commonPrefix + atmoViewCode,
    });
    const marchModule = device.createShaderModule({
      label: 'lcMarch',
      code: commonPrefix + marchCode,
    });
    const resolveModule = device.createShaderModule({
      label: 'lcResolve',
      code: commonPrefix + resolveCode,
    });
    const compositeModule = device.createShaderModule({
      label: 'lcComposite',
      code: commonPrefix + compositeCode,
    });

    const atmoPipeLayout = device.createPipelineLayout({
      bindGroupLayouts: [sharedLayout, atmoReadLayout, atmoOutLayout],
    });
    const marchPipeLayout = device.createPipelineLayout({
      bindGroupLayouts: [sharedLayout, materialLayout],
    });
    const resolvePipeLayout = device.createPipelineLayout({
      // Resolve uses the shared uniform and four group-2 textures. Group 1 stays empty.
      bindGroupLayouts: [sharedLayout, null, resolveGroupLayout],
    });
    const compositePipeLayout = device.createPipelineLayout({
      bindGroupLayouts: [sharedLayout, materialLayout, compositeGroupLayout],
    });

    const [skyViewPipe, aerialPipe, marchPipe, resolvePipe, compositePipe] = await Promise.all([
      device.createComputePipelineAsync({
        label: 'lcSkyViewPipe',
        layout: atmoPipeLayout,
        compute: { module: atmoViewModule, entryPoint: 'lcSkyViewMain' },
      }),
      device.createComputePipelineAsync({
        label: 'lcAerialPipe',
        layout: atmoPipeLayout,
        compute: { module: atmoViewModule, entryPoint: 'lcAerialPerspectiveMain' },
      }),
      device.createRenderPipelineAsync({
        label: 'lcMarchPipe',
        layout: marchPipeLayout,
        vertex: { module: vertexModule, entryPoint: 'mzFullscreenUvVertexMain' },
        fragment: {
          module: marchModule,
          entryPoint: 'lcMarchFragmentMain',
          constants: {
            lcProbe: audit?.probe ?? 0,
            lcSubsteps: audit?.substeps ?? 1,
            lcSkip: audit?.skip === false ? 0 : 1,
            lcPattern: audit?.alternate ? 1 : 0,
            lcFilterScale: audit?.wider ? 1.35 : 1,
          },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      device.createRenderPipelineAsync({
        label: 'lcResolvePipe',
        layout: resolvePipeLayout,
        vertex: { module: vertexModule, entryPoint: 'mzFullscreenUvVertexMain' },
        fragment: {
          module: resolveModule,
          entryPoint: 'lcResolveFragmentMain',
          constants: { lcHistory: audit?.history === false ? 0 : 1 },
          targets: [{ format: 'rgba16float' }, { format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
      device.createRenderPipelineAsync({
        label: 'lcCompositePipe',
        layout: compositePipeLayout,
        vertex: { module: vertexModule, entryPoint: 'mzFullscreenUvVertexMain' },
        fragment: {
          module: compositeModule,
          entryPoint: 'lcCompositeFragmentMain',
          constants: {
            lcPhysicalT: audit?.physicalT ? 1 : 0,
            lcBackgroundOnly: audit?.probe === 7 ? 1 : 0,
          },
          targets: [{ format }],
        },
        primitive: { topology: 'triangle-list' },
      }),
    ]);

    const sharedGroup = device.createBindGroup({
      layout: sharedLayout,
      entries: [
        { binding: 0, resource: { buffer: uniformBuf } },
        { binding: 1, resource: repeatSampler },
        { binding: 2, resource: clampSampler },
      ],
    });
    const atmoReadGroup = device.createBindGroup({
      layout: atmoReadLayout,
      entries: [
        { binding: 0, resource: transmittanceTex.createView() },
        { binding: 1, resource: atmoSmallLutTex.createView({ dimension: '2d-array' }) },
      ],
    });
    const field = await createCloudFieldCache(
      device, commonPrefix, uniformBuf, repeatSampler, clampSampler, cloudNoiseTex, weatherMapTex, detailNoiseTex
    );
    const materialGroup = device.createBindGroup({
      layout: materialLayout,
      entries: [
        { binding: 0, resource: transmittanceTex.createView() },
        { binding: 1, resource: atmoSmallLutTex.createView({ dimension: '2d-array' }) },
        { binding: 2, resource: skyViewTex.createView() },
        { binding: 3, resource: aerialTex.createView({ dimension: '3d' }) },
        { binding: 4, resource: cloudNoiseTex.createView({ dimension: '3d' }) },
        { binding: 5, resource: weatherMapTex.createView() },
        { binding: 6, resource: detailNoiseTex.createView({ dimension: '3d' }) },
        { binding: 7, resource: curlNoiseTex.createView() },
        { binding: 8, resource: blueNoiseTex.createView() },
        { binding: 9, resource: field.columns },
        { binding: 10, resource: field.lighting },
        { binding: 11, resource: field.columnsFar },
        { binding: 12, resource: field.lightingFar },
        { binding: 14, resource: field.source },
        { binding: 15, resource: field.orders },
      ],
    });
    const atmoOutGroup = device.createBindGroup({
      layout: atmoOutLayout,
      entries: [
        { binding: 0, resource: skyViewTex.createView() },
        { binding: 1, resource: aerialTex.createView({ dimension: '3d' }) },
      ],
    });

    return new LocalCloudRenderer(device, format, {
      uniformBuf,
      repeatSampler,
      clampSampler,
      transmittanceTex,
      atmoSmallLutTex,
      skyViewTex,
      aerialTex,
      cloudNoiseTex,
      detailNoiseTex,
      curlNoiseTex,
      blueNoiseTex,
      weatherMapTex,
      sharedGroup,
      atmoReadGroup,
      materialGroup,
      atmoOutGroup,
      field,
      skyViewPipe,
      aerialPipe,
      marchPipe,
      resolvePipe,
      compositePipe,
      resolveGroupLayout,
      compositeGroupLayout,
    });
  }

  private _ensureTargets(width: number, height: number): void {
    if (this._width === width && this._height === height && this._marchColorTex) {
      return;
    }
    this._marchColorTex?.destroy();
    this._marchDistTex?.destroy();
    this._historyTex?.[0].destroy();
    this._historyTex?.[1].destroy();
    this._historyDistTex?.[0].destroy();
    this._historyDistTex?.[1].destroy();

    this._width = width;
    this._height = height;

    this._marchColorTex = this._device.createTexture({
      label: 'lcMarchColor',
      size: [width, height],
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    this._marchDistTex = this._device.createTexture({
      label: 'lcMarchDist',
      size: [width, height],
      format: 'r32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    const h0 = this._device.createTexture({
      label: 'lcHistory0',
      size: [width, height],
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    const h1 = this._device.createTexture({
      label: 'lcHistory1',
      size: [width, height],
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    const hd0 = this._device.createTexture({
      label: 'lcHistoryDist0',
      size: [width, height],
      format: 'r32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    const hd1 = this._device.createTexture({
      label: 'lcHistoryDist1',
      size: [width, height],
      format: 'r32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this._historyTex = [h0, h1];
    this._historyDistTex = [hd0, hd1];

    const hColorView = this._marchColorTex.createView();
    const hDistView = this._marchDistTex.createView();
    const h0View = h0.createView();
    const h1View = h1.createView();
    const hd0View = hd0.createView();
    const hd1View = hd1.createView();
    this._marchColorView = hColorView;
    this._marchDistView = hDistView;
    this._historyViews = [h0View, h1View];
    this._historyDistViews = [hd0View, hd1View];

    this._resolveGroups = [
      this._device.createBindGroup({
        layout: this._resolveGroupLayout,
        entries: [
          { binding: 0, resource: hColorView },
          { binding: 1, resource: hDistView },
          { binding: 2, resource: h1View },
          { binding: 3, resource: hd1View },
        ],
      }),
      this._device.createBindGroup({
        layout: this._resolveGroupLayout,
        entries: [
          { binding: 0, resource: hColorView },
          { binding: 1, resource: hDistView },
          { binding: 2, resource: h0View },
          { binding: 3, resource: hd0View },
        ],
      }),
    ];
    this._compositeGroups = [
      this._device.createBindGroup({
        layout: this._compositeGroupLayout,
        entries: [{ binding: 0, resource: h0View }],
      }),
      this._device.createBindGroup({
        layout: this._compositeGroupLayout,
        entries: [{ binding: 0, resource: h1View }],
      }),
    ];
    this._cutPending = true;
    this._cutReason = 'resize';
  }

  /** The returned query belongs to this submission. Interactive callers never wait for it. */
  render(
    targetView: GPUTexture | GPUTextureView,
    width: number,
    height: number,
    camera: LocalCloudCameraFrame,
    light: LocalCloudLightFrame,
    settings: LocalCloudSettings = defaultLocalCloudSettings,
    simTimeSec = 0,
    captureTiming = false,
    readback?: { readonly buffer: GPUBuffer; readonly bytesPerRow: number }
  ): Promise<LocalCloudTiming> | undefined {
    if (this._destroyed) {
      return;
    }
    this._ensureTargets(width, height);
    const aspect = width / Math.max(1, height);
    const tanHalfFovY = Math.tan(camera.fovYRad * 0.5);
    const tanHalfFovX = tanHalfFovY * aspect;

    const km = this._atmo.km;
    const muSun =
      light.sunDirection[0] * camera.localUp[0] +
      light.sunDirection[1] * camera.localUp[1] +
      light.sunDirection[2] * camera.localUp[2];
    const muMoon =
      light.moonDirection[0] * camera.localUp[0] +
      light.moonDirection[1] * camera.localUp[1] +
      light.moonDirection[2] * camera.localUp[2];
    const sunElevDeg = (Math.asin(Math.max(-1, Math.min(1, muSun))) * 180) / Math.PI;
    const moonElevDeg = (Math.asin(Math.max(-1, Math.min(1, muMoon))) * 180) / Math.PI;
    const twilightSunFactor = Math.max(0, Math.min(1, (sunElevDeg + 9.0) / 14.0));
    const dominantLux = Math.max(light.sunIlluminanceLux * twilightSunFactor, light.moonIlluminanceLux, 0.02);
    const lutRadScale = Math.max(0.04, dominantLux * 0.65);

    // Exact MapZeta calibrated monotonic auto-EV100 across day -> golden hour -> sunset -> dusk -> night.
    const lowMoonBoost =
      light.moonIlluminanceLux > 0
        ? 1.35 *
          Math.max(0, Math.min(1, (18.0 - moonElevDeg) / 14.0)) *
          Math.max(0, Math.min(1, (moonElevDeg + 2.0) / 4.0))
        : 0.0;
    const nightEv = Math.log2(Math.max(0.015, light.moonIlluminanceLux) / 0.2134) - 2.05 - lowMoonBoost;
    const evAnchors: readonly (readonly [number, number])[] = [
      [-12.0, nightEv],
      [-6.0, Math.max(nightEv + 1.5, 2.2)],
      [-2.0, 7.6],
      [1.2, 11.65],
      [6.0, 12.62],
      [18.0, 13.52],
      [36.0, 13.96],
      [55.0, 13.98],
      [90.0, 14.04],
    ];
    let ev100 = evAnchors[evAnchors.length - 1]![1];
    if (sunElevDeg <= evAnchors[0]![0]) {
      ev100 = evAnchors[0]![1];
    } else if (sunElevDeg < evAnchors[evAnchors.length - 1]![0]) {
      for (let i = 0; i < evAnchors.length - 1; i++) {
        const [e0, v0] = evAnchors[i]!;
        const [e1, v1] = evAnchors[i + 1]!;
        if (sunElevDeg >= e0 && sunElevDeg <= e1) {
          const u = (sunElevDeg - e0) / (e1 - e0);
          ev100 = v0 + (v1 - v0) * (u * u * (3.0 - 2.0 * u));
          break;
        }
      }
    }
    const exposureGain = 1.0 / (1.2 * Math.pow(2.0, ev100));
    const exposureBiasScale = Math.pow(2.0, settings.exposureBiasEv);
    const apMaxDistKm = Math.min(240.0, Math.max(175.0, camera.altitudeMetres * 0.004 + 175.0));

    // Continuous signed advection/anchor coordinates in AllWeatherJS reference metres (zero posMod wrap teleports;
    // GPU repeat samplers wrap each texture at its own native period seamlessly across 0 and arbitrary distances).
    const windRad = (settings.windAzimuthDeg * Math.PI) / 180;
    const invScale = 1.0 / Math.max(0.5, settings.horizontalScale);
    const windWorldEastM = Math.sin(windRad) * settings.windSpeedMetresPerSecond * simTimeSec;
    const windWorldNorthM = Math.cos(windRad) * settings.windSpeedMetresPerSecond * simTimeSec;
    const driftE = windWorldEastM * invScale;
    const driftN = windWorldNorthM * invScale;
    const anchorE = camera.anchorEastMetres * invScale;
    const anchorN = camera.anchorNorthMetres * invScale;
    const dEastM = this._cutPending
      ? 0
      : (camera.anchorEastMetres - this._prevAnchorEastM) + (windWorldEastM - this._prevWindWorldEastM);
    const dNorthM = this._cutPending
      ? 0
      : (camera.anchorNorthMetres - this._prevAnchorNorthM) + (windWorldNorthM - this._prevWindWorldNorthM);
    const dAltM = this._cutPending ? 0 : camera.altitudeMetres - this._prevAltM;
    const motionX = camera.localEast[0] * dEastM + camera.localUp[0] * dAltM + camera.localNorth[0] * dNorthM;
    const motionY = camera.localEast[1] * dEastM + camera.localUp[1] * dAltM + camera.localNorth[1] * dNorthM;
    const motionZ = camera.localEast[2] * dEastM + camera.localUp[2] * dAltM + camera.localNorth[2] * dNorthM;

    const d = this._uniformData;
    d.set([camera.right[0], camera.right[1], camera.right[2], tanHalfFovX], 0);
    d.set([camera.up[0], camera.up[1], camera.up[2], tanHalfFovY], 4);
    d.set([camera.forward[0], camera.forward[1], camera.forward[2], camera.altitudeMetres], 8);
    d.set([camera.localUp[0], camera.localUp[1], camera.localUp[2], this._frameIndex], 12);
    d.set([camera.localEast[0], camera.localEast[1], camera.localEast[2], simTimeSec], 16);
    const goldenRimStrength = settings.goldenRimStrength ?? defaultLocalCloudSettings.goldenRimStrength;
    const goldenRimWidth = settings.goldenRimWidth ?? defaultLocalCloudSettings.goldenRimWidth;
    d.set([camera.localNorth[0], camera.localNorth[1], camera.localNorth[2], goldenRimStrength], 20);
    d.set([width, height, 1 / width, 1 / height], 24);
    // Byte 112. Use the same spherical limb in the LUT, march, TAA and composite.
    const altitude = camera.altitudeMetres;
    const radius = km.bottomRadius * 1000;
    const tangent = Math.sqrt(altitude * (2 * radius + altitude));
    const historyScale = this._cutPending ? 1 : d[59]! / lutRadScale;
    d.set([-tangent / (radius + altitude), tangent, (2 * tanHalfFovY) / height, historyScale], 28);

    d.set(this._prevRight, 32);
    d.set(this._prevUp, 36);
    d.set([this._prevForward[0], this._prevForward[1], this._prevForward[2], this._cutPending ? 1 : 0], 40);

    d.set(
      [
        km.bottomRadius * 1000,
        (km.bottomRadius + km.atmosphereHeight) * 1000,
        km.rayleighScaleHeight * 1000,
        km.mieScaleHeight * 1000,
      ],
      44
    );
    d.set([km.rayleighScattering[0], km.rayleighScattering[1], km.rayleighScattering[2], km.mieAnisotropy], 48);
    d.set([km.mieScattering[0], km.mieScattering[1], km.mieScattering[2], apMaxDistKm], 52);
    d.set([km.mieExtinction[0], km.mieExtinction[1], km.mieExtinction[2], lutRadScale], 56);
    d.set(
      [km.absorptionExtinction[0], km.absorptionExtinction[1], km.absorptionExtinction[2], exposureGain],
      60
    );
    d.set([km.ozoneLowerHeight, km.ozonePeakHeight, km.ozoneUpperHeight, exposureBiasScale], 64);

    d.set([light.sunDirection[0], light.sunDirection[1], light.sunDirection[2], light.sunIlluminanceLux], 68);
    d.set([light.sunColor[0], light.sunColor[1], light.sunColor[2], 0.00465], 72);
    d.set([light.moonDirection[0], light.moonDirection[1], light.moonDirection[2], light.moonIlluminanceLux], 76);
    d.set([light.moonColor[0], light.moonColor[1], light.moonColor[2], 1.0], 80);
    d.set(settings.groundAlbedo, 84);

    d.set(
      [
        settings.baseAltitudeMetres,
        settings.layerDepthMetres,
        settings.horizontalScale,
        settings.extinctionScale,
      ],
      88
    );
    d.set([settings.coverage, settings.rainfall, settings.snowfall, settings.detailStrength], 92);
    d.set([driftE, 0, driftN, settings.marchSteps], 96);
    d.set([anchorE, anchorN, settings.lightSteps, settings.windSpeedMetresPerSecond], 100);
    d.set([motionX, motionY, motionZ, goldenRimWidth], 104);

    if (settings !== this._packedSettings) {
      const defaults = defaultLocalCloudSettings;
      d[87] = settings.weatherSeed ?? defaults.weatherSeed;
      d[108] = settings.frontStrength ?? defaults.frontStrength;
      d[109] = ((settings.frontAngleDeg ?? defaults.frontAngleDeg) * Math.PI) / 180;
      d[110] = settings.convectionIntensity ?? defaults.convectionIntensity;
      d[111] = settings.stratiformBias ?? defaults.stratiformBias;
      this._packedSettings = settings;
    }
    this._device.queue.writeBuffer(this._uniformBuf, 0, d);

    const enc = this._device.createCommandEncoder({ label: 'lcFrame' });
    const slot = this._readSlots[(captureTiming ? 4 : 0) + (this._frameIndex & 3)];
    const recordTs = slot?.mapState === 'unmapped';

    // 1. Native MapZeta atmosphere LUTs (skyView + aerialPerspective)
    {
      const pass = enc.beginComputePass({
        label: 'lcAtmoViewPass',
        ...(recordTs ? { timestampWrites: { querySet: this._querySet!, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } } : {}),
      });
      pass.setBindGroup(0, this._sharedGroup);
      pass.setBindGroup(1, this._atmoReadGroup);
      pass.setBindGroup(2, this._atmoOutGroup);
      pass.setPipeline(this._skyViewPipe);
      pass.dispatchWorkgroups(Math.ceil(128 / 8), Math.ceil(64 / 8));
      pass.setPipeline(this._aerialPipe);
      pass.dispatchWorkgroups(Math.ceil(32 / 8), Math.ceil(32 / 8));
      pass.end();
    }

    {
      const pass = enc.beginComputePass({
        label: 'lcFieldPass',
        ...(recordTs
          ? { timestampWrites: { querySet: this._querySet!, beginningOfPassWriteIndex: 8, endOfPassWriteIndex: 9 } }
          : {}),
      });
      this._field.encode(pass);
      pass.end();
    }

    // 2. One volume ray per output pixel
    {
      const pass = enc.beginRenderPass({
        label: 'lcCloudMarchPass',
        colorAttachments: [
          {
            view: this._marchColorView!,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          },
          {
            view: this._marchDistView!,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: -1, g: 0, b: 0, a: 0 },
          },
        ],
        ...(recordTs ? { timestampWrites: { querySet: this._querySet!, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 } } : {}),
      });
      pass.setPipeline(this._marchPipe);
      pass.setBindGroup(0, this._sharedGroup);
      pass.setBindGroup(1, this._materialGroup);
      pass.draw(3);
      pass.end();
    }

    // 3. Full-resolution temporal resolve with paired colour and distance history
    const dstIdx = this._historyIdx;
    {
      const pass = enc.beginRenderPass({
        label: 'lcResolvePass',
        colorAttachments: [
          {
            view: this._historyViews![dstIdx]!,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          },
          {
            view: this._historyDistViews![dstIdx]!,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: -1, g: 0, b: 0, a: 0 },
          },
        ],
        ...(recordTs ? { timestampWrites: { querySet: this._querySet!, beginningOfPassWriteIndex: 4, endOfPassWriteIndex: 5 } } : {}),
      });
      pass.setPipeline(this._resolvePipe);
      pass.setBindGroup(0, this._sharedGroup);
      pass.setBindGroup(2, this._resolveGroups![dstIdx]!);
      pass.draw(3);
      pass.end();
    }

    // 4. Final composite onto swapchain with MapZeta atmosphere + AgX tonemapping
    {
      const pass = enc.beginRenderPass({
        label: 'lcCompositePass',
        colorAttachments: [
          {
            view: targetView,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
          },
        ],
        ...(recordTs ? { timestampWrites: { querySet: this._querySet!, beginningOfPassWriteIndex: 6, endOfPassWriteIndex: 7 } } : {}),
      });
      pass.setPipeline(this._compositePipe);
      pass.setBindGroup(0, this._sharedGroup);
      pass.setBindGroup(1, this._materialGroup);
      pass.setBindGroup(2, this._compositeGroups![dstIdx]!);
      pass.draw(3);
      pass.end();
    }

    // A diagnostic step borrows its own MAP_READ destination until this submit.
    // March and Resolve are RGBA16F, distance is R32F with the same padded pitch.
    if (readback) {
      const { buffer, bytesPerRow } = readback;
      const plane = bytesPerRow * height;
      enc.copyTextureToBuffer({ texture: this._marchColorTex! }, { buffer, bytesPerRow }, [width, height]);
      enc.copyTextureToBuffer(
        { texture: this._historyTex![dstIdx]! }, { buffer, bytesPerRow, offset: plane }, [width, height]
      );
      enc.copyTextureToBuffer(
        { texture: this._marchDistTex! }, { buffer, bytesPerRow, offset: plane * 2 }, [width, height]
      );
    }

    if (recordTs) {
      enc.resolveQuerySet(this._querySet!, 0, QUERY_COUNT, this._queryResolveBuf!, 0);
      enc.copyBufferToBuffer(this._queryResolveBuf!, 0, slot!, 0, QUERY_BYTES);
    }

    this._device.queue.submit([enc.finish()]);
    const timing = recordTs ? this._readTiming(slot!, this._frameIndex) : undefined;

    this._submitSeq += 1;
    this._lastSubmitMeta = {
      frameIndex: this._frameIndex,
      submitSeq: this._submitSeq,
      checkerPhase: 0, // Retained for capture scripts. Every pixel is sampled.
      cutApplied: this._cutPending,
      cutReason: this._cutPending ? this._cutReason : 'none',
    };
    this._prevRight = [camera.right[0], camera.right[1], camera.right[2], tanHalfFovX];
    this._prevUp = [camera.up[0], camera.up[1], camera.up[2], tanHalfFovY];
    this._prevForward = [camera.forward[0], camera.forward[1], camera.forward[2]];
    this._prevAnchorEastM = camera.anchorEastMetres;
    this._prevAnchorNorthM = camera.anchorNorthMetres;
    this._prevAltM = camera.altitudeMetres;
    this._prevWindWorldEastM = windWorldEastM;
    this._prevWindWorldNorthM = windWorldNorthM;
    this._cutPending = false;
    this._cutReason = 'none';
    this._historyIdx ^= 1;
    this._frameIndex += 1;
    return timing;
  }

  private async _readTiming(buffer: GPUBuffer, frameIndex: number): Promise<LocalCloudTiming> {
    await buffer.mapAsync(GPUMapMode.READ);
    try {
      const ts = new BigUint64Array(buffer.getMappedRange());
      const elapsed = (i: number): number => Math.max(0, Number(ts[i + 1]! - ts[i]!) * 1e-6);
      const atmoMs = elapsed(0);
      const fieldMs = elapsed(8);
      const cloudMarchMs = elapsed(2);
      const resolveMs = elapsed(4);
      const compositeMs = elapsed(6);
      const result = {
        frameIndex,
        atmoMs,
        fieldMs,
        cloudMarchMs,
        resolveMs,
        compositeMs,
        totalMs: atmoMs + fieldMs + cloudMarchMs + resolveMs + compositeMs,
      };
      if (frameIndex > this._latestTiming.frameIndex) {
        this._latestTiming = result;
      }
      return result;
    } finally {
      buffer.unmap();
    }
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._marchColorTex?.destroy();
    this._marchDistTex?.destroy();
    this._historyTex?.[0].destroy();
    this._historyTex?.[1].destroy();
    this._historyDistTex?.[0].destroy();
    this._historyDistTex?.[1].destroy();
    this._transmittanceTex.destroy();
    this._atmoSmallLutTex.destroy();
    this._skyViewTex.destroy();
    this._aerialTex.destroy();
    this._cloudNoiseTex.destroy();
    this._detailNoiseTex.destroy();
    this._curlNoiseTex.destroy();
    this._blueNoiseTex.destroy();
    this._weatherMapTex.destroy();
    this._uniformBuf.destroy();
    this._querySet?.destroy();
    this._queryResolveBuf?.destroy();
    this._field.destroy();
    for (const slot of this._readSlots) {
      slot.destroy();
    }
  }
}

async function bakeCloudNoiseVolumes(
  dev: GPUDevice,
  macroTex: GPUTexture,
  macroMipDims: readonly number[],
  detailTex: GPUTexture,
  detailMipDims: readonly number[],
  curlTex: GPUTexture,
  curlMipDims: readonly number[]
): Promise<void> {
  const mod = dev.createShaderModule({ label: 'lcNoiseBakeMod', code: noiseBakeCode });
  const bake3dLayout = dev.createBindGroupLayout({
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' },
      },
    ],
  });
  const bakeCurlLayout = dev.createBindGroupLayout({
    entries: [
      {
        binding: 2,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' },
      },
    ],
  });
  const mip2dLayout = dev.createBindGroupLayout({
    entries: [
      {
        binding: 2,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' },
      },
      {
        binding: 3,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'float', viewDimension: '2d' },
      },
    ],
  });
  const mipLayout = dev.createBindGroupLayout({
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
    ],
  });
  const [macroPipe, detailPipe, curlPipe, mipPipe, mip2dPipe] = await Promise.all([
    dev.createComputePipelineAsync({
      layout: dev.createPipelineLayout({ bindGroupLayouts: [bake3dLayout] }),
      compute: { module: mod, entryPoint: 'lcBakeNoise128Main' },
    }),
    dev.createComputePipelineAsync({
      layout: dev.createPipelineLayout({ bindGroupLayouts: [bake3dLayout] }),
      compute: { module: mod, entryPoint: 'lcBakeDetail64Main' },
    }),
    dev.createComputePipelineAsync({
      layout: dev.createPipelineLayout({ bindGroupLayouts: [bakeCurlLayout] }),
      compute: { module: mod, entryPoint: 'lcBakeCurl128Main' },
    }),
    dev.createComputePipelineAsync({
      layout: dev.createPipelineLayout({ bindGroupLayouts: [mipLayout] }),
      compute: { module: mod, entryPoint: 'lcMipDownsample3dMain' },
    }),
    dev.createComputePipelineAsync({
      layout: dev.createPipelineLayout({ bindGroupLayouts: [mip2dLayout] }),
      compute: { module: mod, entryPoint: 'lcMipDownsample2dMain' },
    }),
  ]);

  const enc = dev.createCommandEncoder({ label: 'lcBakeCloudNoiseVolumes' });

  const bake3dWithMips = (
    tex: GPUTexture,
    dims: readonly number[],
    pipe: GPUComputePipeline,
    tag: string
  ): void => {
    const views = dims.map((_, level) =>
      tex.createView({ dimension: '3d', baseMipLevel: level, mipLevelCount: 1 })
    );
    {
      const pass = enc.beginComputePass({ label: `lcBake${tag}Base` });
      pass.setPipeline(pipe);
      pass.setBindGroup(0, dev.createBindGroup({ layout: bake3dLayout, entries: [{ binding: 0, resource: views[0]! }] }));
      const wg = Math.ceil(dims[0]! / 4);
      pass.dispatchWorkgroups(wg, wg, wg);
      pass.end();
    }
    for (let level = 1; level < dims.length; level++) {
      const dim = dims[level]!;
      const wg = Math.max(1, Math.ceil(dim / 4));
      const pass = enc.beginComputePass({ label: `lcBake${tag}Mip${level}` });
      pass.setPipeline(mipPipe);
      pass.setBindGroup(
        0,
        dev.createBindGroup({
          layout: mipLayout,
          entries: [
            { binding: 0, resource: views[level]! },
            { binding: 1, resource: views[level - 1]! },
          ],
        })
      );
      pass.dispatchWorkgroups(wg, wg, wg);
      pass.end();
    }
  };

  bake3dWithMips(macroTex, macroMipDims, macroPipe, 'Macro128');
  bake3dWithMips(detailTex, detailMipDims, detailPipe, 'Detail64');

  const curlViews = curlMipDims.map((_, level) =>
    curlTex.createView({ dimension: '2d', baseMipLevel: level, mipLevelCount: 1 })
  );
  {
    const pass = enc.beginComputePass({ label: 'lcBakeCurl128' });
    pass.setPipeline(curlPipe);
    pass.setBindGroup(
      0,
      dev.createBindGroup({
        layout: bakeCurlLayout,
        entries: [{ binding: 2, resource: curlViews[0]! }],
      })
    );
    const wg = Math.ceil(LOCAL_CLOUD_CURL_SIZE / 8);
    pass.dispatchWorkgroups(wg, wg, 1);
    pass.end();
  }
  for (let level = 1; level < curlMipDims.length; level++) {
    const dim = curlMipDims[level]!;
    const wg = Math.max(1, Math.ceil(dim / 8));
    const pass = enc.beginComputePass({ label: `lcBakeCurlMip${level}` });
    pass.setPipeline(mip2dPipe);
    pass.setBindGroup(
      0,
      dev.createBindGroup({
        layout: mip2dLayout,
        entries: [
          { binding: 2, resource: curlViews[level]! },
          { binding: 3, resource: curlViews[level - 1]! },
        ],
      })
    );
    pass.dispatchWorkgroups(wg, wg, 1);
    pass.end();
  }

  dev.queue.submit([enc.finish()]);
}

async function bakeNativeAtmosphereLuts(
  dev: GPUDevice,
  resolvedAtmo: ReturnType<typeof resolveAtmosphereParameters>,
  transmittanceTex: GPUTexture,
  atmoSmallLutTex: GPUTexture
): Promise<void> {
  const km = resolvedAtmo.km;
  const std = atmosphereQualities.standard;
  const msW = std.multipleScattering[0];
  const msH = std.multipleScattering[1];
  const skyIrrW = 32;
  const skyIrrH = 16;

  const slotStride = 512;
  const bakeBytes = new Float32Array((18 * slotStride) / 4);
  const fillBase = (slot: number, d0: number, d1: number, d2: number, d3: number): void => {
    const o = (slot * slotStride) / 4;
    bakeBytes.set(
      [km.bottomRadius, km.bottomRadius + km.atmosphereHeight, km.rayleighScaleHeight, km.mieScaleHeight],
      o + 0
    );
    bakeBytes.set([...km.rayleighScattering, km.mieAnisotropy], o + 4);
    bakeBytes.set([...km.mieScattering, 0], o + 8);
    bakeBytes.set([...km.mieExtinction, 0], o + 12);
    bakeBytes.set([...km.absorptionExtinction, 0], o + 16);
    bakeBytes.set([km.ozoneLowerHeight, km.ozonePeakHeight, km.ozoneUpperHeight, 0], o + 20);
    bakeBytes.set([...km.groundAlbedo, 0], o + 24);
    bakeBytes.set([0, 0, km.bottomRadius, 0], o + 28);
    bakeBytes.set([0.001, 0.001, 0.001, 1], o + 32);
    bakeBytes.set([0, 0, 1, 0], o + 36);
    bakeBytes.set([1, 0, 0, 0], o + 40);
    bakeBytes.set([0, 1, 0, 0], o + 44);
    bakeBytes.set([d0, d1, d2, d3], o + 68);
  };
  fillBase(0, 0, std.transmittance[1], std.transmittance[2], 0);
  fillBase(1, 0, std.multipleScattering[1], std.multipleScattering[2], std.multipleScattering[3]);
  for (let row = 0; row < 16; row++) {
    fillBase(2 + row, row, 0, 0, 0);
  }

  const bakeBuf = dev.createBuffer({
    label: 'lcAtmoBakeUniforms',
    size: bakeBytes.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  dev.queue.writeBuffer(bakeBuf, 0, bakeBytes);

  const msTex = dev.createTexture({
    label: 'lcAtmoMsTmp',
    size: [msW, msH],
    format: 'rgba16float',
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
  });
  const skyIrrTex = dev.createTexture({
    label: 'lcAtmoSkyIrrTmp',
    size: [skyIrrW, skyIrrH],
    format: 'rgba16float',
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
  });

  try {
    const emptyLayout = dev.createBindGroupLayout({ entries: [] });
    const uboLayout = dev.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 512 },
        },
      ],
    });
    const tMatLayout = dev.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
        },
      ],
    });
    const msMatLayout = dev.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
        },
      ],
    });
    const skyMatLayout = dev.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
        },
      ],
    });

    const tMod = dev.createShaderModule({ label: 'lcBakeT', code: atmosphereMediumCode + '\n' + transmittanceCode });
    const msMod = dev.createShaderModule({
      label: 'lcBakeMS',
      code: atmosphereMediumCode + '\n' + multipleScatteringCode,
    });
    const skyMod = dev.createShaderModule({
      label: 'lcBakeSkyIrr',
      code: cloudAtmosphereCode + '\n' + skyIrradianceCode,
    });

    const [tPipe, msPipe, skyPipe] = await Promise.all([
      dev.createComputePipelineAsync({
        layout: dev.createPipelineLayout({ bindGroupLayouts: [emptyLayout, uboLayout, tMatLayout] }),
        compute: { module: tMod, entryPoint: 'atmosphereComputeMain' },
      }),
      dev.createComputePipelineAsync({
        layout: dev.createPipelineLayout({ bindGroupLayouts: [emptyLayout, uboLayout, msMatLayout] }),
        compute: { module: msMod, entryPoint: 'atmosphereComputeMain' },
      }),
      dev.createComputePipelineAsync({
        layout: dev.createPipelineLayout({ bindGroupLayouts: [emptyLayout, uboLayout, skyMatLayout] }),
        compute: { module: skyMod, entryPoint: 'cloudSkyIrradianceMain' },
      }),
    ]);

    const emptyBg = dev.createBindGroup({ layout: emptyLayout, entries: [] });
    const uboBg = dev.createBindGroup({
      layout: uboLayout,
      entries: [{ binding: 0, resource: { buffer: bakeBuf, size: 512 } }],
    });
    const tView = transmittanceTex.createView();
    const msView = msTex.createView();
    const skyView = skyIrrTex.createView();

    const enc = dev.createCommandEncoder({ label: 'lcAtmoBake' });
    {
      const pass = enc.beginComputePass({ label: 'lcBakeTransmittance' });
      pass.setPipeline(tPipe);
      pass.setBindGroup(0, emptyBg);
      pass.setBindGroup(1, uboBg, [0]);
      pass.setBindGroup(2, dev.createBindGroup({ layout: tMatLayout, entries: [{ binding: 0, resource: tView }] }));
      pass.dispatchWorkgroups(Math.ceil(std.transmittance[0] / 8), Math.ceil(std.transmittance[1] / 8));
      pass.end();
    }
    {
      const pass = enc.beginComputePass({ label: 'lcBakeMultiScatter' });
      pass.setPipeline(msPipe);
      pass.setBindGroup(0, emptyBg);
      pass.setBindGroup(1, uboBg, [slotStride]);
      pass.setBindGroup(
        2,
        dev.createBindGroup({
          layout: msMatLayout,
          entries: [
            { binding: 0, resource: tView },
            { binding: 1, resource: msView },
          ],
        })
      );
      pass.dispatchWorkgroups(Math.ceil(msW / 8), Math.ceil(msH / 8));
      pass.end();
    }
    {
      const pass = enc.beginComputePass({ label: 'lcBakeSkyIrradiance' });
      pass.setPipeline(skyPipe);
      pass.setBindGroup(0, emptyBg);
      pass.setBindGroup(
        2,
        dev.createBindGroup({
          layout: skyMatLayout,
          entries: [
            { binding: 0, resource: tView },
            { binding: 1, resource: msView },
            { binding: 2, resource: skyView },
          ],
        })
      );
      for (let row = 0; row < 16; row++) {
        pass.setBindGroup(1, uboBg, [(2 + row) * slotStride]);
        pass.dispatchWorkgroups(4);
      }
      pass.end();
    }

    enc.copyTextureToTexture(
      { texture: msTex, origin: { x: 0, y: 0, z: 0 } },
      { texture: atmoSmallLutTex, origin: { x: 0, y: 0, z: 0 } },
      [msW, msH, 1]
    );
    enc.copyTextureToTexture(
      { texture: skyIrrTex, origin: { x: 0, y: 0, z: 0 } },
      { texture: atmoSmallLutTex, origin: { x: 0, y: 0, z: 1 } },
      [skyIrrW, skyIrrH, 1]
    );
    if (atmoSmallLutTex.height > skyIrrH) {
      enc.copyTextureToTexture(
        { texture: skyIrrTex, origin: { x: 0, y: skyIrrH - 1, z: 0 } },
        { texture: atmoSmallLutTex, origin: { x: 0, y: skyIrrH, z: 1 } },
        [skyIrrW, 1, 1]
      );
    }

    dev.queue.submit([enc.finish()]);
    void dev.queue.onSubmittedWorkDone().then(() => {
      msTex.destroy();
      skyIrrTex.destroy();
    });
  } finally {
    bakeBuf.destroy();
  }
}
