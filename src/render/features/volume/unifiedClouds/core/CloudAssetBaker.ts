import { atmosphereMediumCode } from '../../../environment/atmosphere/AtmosphereShaderSource.js';
import transmittanceCode from '../../../environment/atmosphere/shaders/transmittance.wgsl';
import multipleScatteringCode from '../../../environment/atmosphere/shaders/multipleScattering.wgsl';
import { cloudAtmosphereCode } from '../../clouds/CloudAtmosphereInputs.js';
import skyIrradianceCode from '../../clouds/shaders/cloudSkyIrradiance.wgsl';
import {
  atmosphereQualities,
  type resolveAtmosphereParameters,
} from '../../../../../shared/environment/AtmosphereParameters.js';
import {
  buildProceduralHeroScaffold,
  HERO_ATLAS_DEPTH,
  HERO_ATLAS_HEIGHT,
  HERO_ATLAS_WIDTH,
  HERO_SCAFFOLD_DEPTH,
  HERO_SCAFFOLD_HEIGHT,
  HERO_SCAFFOLD_WIDTH,
} from '../buildProceduralHeroScaffold.js';
import mipBlitCode from '../shaders/unifiedCloudMipBlit.wgsl';
import detailBakeCode from '../shaders/unifiedCloudDetailBake.wgsl';
import detailCurlBakeCode from '../shaders/unifiedCloudDetailCurlBake.wgsl';
import heroBakeCode from '../shaders/unifiedCloudHeroBake.wgsl';
import nativeNoiseBakeCode from '../shaders/unifiedCloudNativeNoiseBake.wgsl';

export interface CloudBakePipelines {
  readonly mipPipe: GPURenderPipeline;
  readonly stretchBlitPipe: GPURenderPipeline;
  readonly detailBakeLayout: GPUBindGroupLayout;
  readonly detailBakePipe: GPUComputePipeline | undefined;
  readonly detailCurlBakePipe: GPUComputePipeline | undefined;
  readonly detailMipLayout: GPUBindGroupLayout;
  readonly detailMipPipe: GPUComputePipeline;
  readonly nativeBake3dLayout: GPUBindGroupLayout | undefined;
  readonly nativeDetailCurlLayout: GPUBindGroupLayout | undefined;
  readonly nativeDisp2dLayout: GPUBindGroupLayout | undefined;
  readonly nativeWeatherArrayLayout: GPUBindGroupLayout | undefined;
  readonly nativeGoncharShapePipe: GPUComputePipeline | undefined;
  readonly nativeTailfinShapePipe: GPUComputePipeline | undefined;
  readonly nativeDetailStage1Pipe: GPUComputePipeline | undefined;
  readonly nativeDetailCurlPipe: GPUComputePipeline | undefined;
  readonly nativeDisp2dPipe: GPUComputePipeline | undefined;
  readonly nativeWeatherArrayPipe: GPUComputePipeline | undefined;
  readonly low3dNoise128Pipe: GPUComputePipeline | undefined;
  readonly heroBakeDensityLayout: GPUBindGroupLayout | undefined;
  readonly heroBakeDensityPipe: GPUComputePipeline | undefined;
  readonly heroBakeAoLayout: GPUBindGroupLayout | undefined;
  readonly heroBakeAoPipe: GPUComputePipeline | undefined;
}

export interface CloudHeroBakePipelines {
  readonly heroBakeDensityLayout: GPUBindGroupLayout;
  readonly heroBakeDensityPipe: GPUComputePipeline;
  readonly heroBakeAoLayout: GPUBindGroupLayout;
  readonly heroBakeAoPipe: GPUComputePipeline;
}

export interface CloudBakePipelineOptions {
  readonly needV1DetailBake?: boolean;
  readonly needNativeBake?: boolean;
  readonly needLow3dNoiseBake?: boolean;
  readonly needHeroBake?: boolean;
}

export function createHeroBakePipelineTasks(dev: GPUDevice): Promise<CloudHeroBakePipelines> {
  const heroBakeModule = dev.createShaderModule({ label: 'ucHeroBake', code: heroBakeCode });
  const heroBakeDensityLayout = dev.createBindGroupLayout({
    label: 'ucHeroBakeDensityLayout',
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
      {
        binding: 2,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      {
        binding: 5,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' },
      },
    ],
  });
  const heroBakeAoLayout = dev.createBindGroupLayout({
    label: 'ucHeroBakeAoLayout',
    entries: [
      { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      {
        binding: 6,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
      {
        binding: 7,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' },
      },
    ],
  });
  const heroBakeDensityPipePromise = dev.createComputePipelineAsync({
    label: 'ucHeroBakeDensityPipeline',
    layout: dev.createPipelineLayout({ bindGroupLayouts: [heroBakeDensityLayout] }),
    compute: { module: heroBakeModule, entryPoint: 'ucHeroBakeDensityMain' },
  });
  const heroBakeAoPipePromise = dev.createComputePipelineAsync({
    label: 'ucHeroBakeAoPipeline',
    layout: dev.createPipelineLayout({ bindGroupLayouts: [heroBakeAoLayout] }),
    compute: { module: heroBakeModule, entryPoint: 'ucHeroBakeAoMain' },
  });
  return Promise.all([heroBakeDensityPipePromise, heroBakeAoPipePromise]).then(
    ([heroBakeDensityPipe, heroBakeAoPipe]) => ({
      heroBakeDensityLayout,
      heroBakeDensityPipe,
      heroBakeAoLayout,
      heroBakeAoPipe,
    })
  );
}

/**
 * Compile one-shot startup mip-generation and 3D volume bake pipelines in parallel.
 * Skips unused v1 detail-bake and procedural hero-bake shaders on v2 + external VDB startup.
 */
export function createBakePipelineTasks(
  dev: GPUDevice,
  vertexModule: GPUShaderModule,
  bloomVertexModule: GPUShaderModule,
  mipLayout: GPUBindGroupLayout,
  options?: CloudBakePipelineOptions
): Promise<CloudBakePipelines> {
  const needV1DetailBake = options?.needV1DetailBake === true;
  const needNativeBake = options?.needNativeBake !== false;
  const needLow3dNoiseBake = options?.needLow3dNoiseBake === true;
  const needHeroBake = options?.needHeroBake !== false;
  const mipModule = dev.createShaderModule({ label: 'ucMipBlit', code: mipBlitCode });
  const detailBakeModule = dev.createShaderModule({ label: 'ucDetailBake', code: detailBakeCode });
  const detailCurlBakeModule = !needNativeBake
    ? dev.createShaderModule({ label: 'ucDetailCurlBake', code: detailCurlBakeCode })
    : undefined;
  const nativeNoiseBakeModule =
    needNativeBake || needLow3dNoiseBake
      ? dev.createShaderModule({ label: 'ucNativeNoiseBake', code: nativeNoiseBakeCode })
      : undefined;

  const mipPipeLayout = dev.createPipelineLayout({ bindGroupLayouts: [mipLayout] });
  const mipPipePromise = dev.createRenderPipelineAsync({
    label: 'ucMipBlitPipeline',
    layout: mipPipeLayout,
    vertex: { module: vertexModule, entryPoint: 'ucVertexMain' },
    fragment: { module: mipModule, entryPoint: 'ucMipBlitMain', targets: [{ format: 'rgba8unorm' }] },
    primitive: { topology: 'triangle-list' },
  });
  const stretchBlitPipePromise = dev.createRenderPipelineAsync({
    label: 'ucStretchBlitPipeline',
    layout: mipPipeLayout,
    vertex: { module: bloomVertexModule, entryPoint: 'mzFullscreenUvVertexMain' },
    fragment: { module: mipModule, entryPoint: 'ucStretchBlitMain', targets: [{ format: 'rgba8unorm' }] },
    primitive: { topology: 'triangle-list' },
  });

  const detailBakeLayout = dev.createBindGroupLayout({
    label: 'ucDetailBakeLayout',
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      {
        binding: 2,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' },
      },
    ],
  });
  const detailMipLayout = dev.createBindGroupLayout({
    label: 'ucDetailMipLayout',
    entries: [
      {
        binding: 3,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: 'float', viewDimension: '3d' },
      },
      {
        binding: 4,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' },
      },
    ],
  });
  const detailBakePipeLayout = dev.createPipelineLayout({ bindGroupLayouts: [detailBakeLayout] });
  const detailBakePipePromise = needV1DetailBake
    ? dev.createComputePipelineAsync({
        label: 'ucDetailBakePipeline',
        layout: detailBakePipeLayout,
        compute: { module: detailBakeModule, entryPoint: 'ucBakeDetailVolumeMain' },
      })
    : Promise.resolve(undefined);
  const detailCurlBakePipePromise =
    detailCurlBakeModule !== undefined
      ? dev.createComputePipelineAsync({
          label: 'ucDetailCurlBakePipeline',
          layout: detailBakePipeLayout,
          compute: { module: detailCurlBakeModule, entryPoint: 'ucBakeDetailCurlVolumeMain' },
        })
      : Promise.resolve(undefined);
  const detailMipPipePromise = dev.createComputePipelineAsync({
    label: 'ucDetailMipPipeline',
    layout: dev.createPipelineLayout({ bindGroupLayouts: [detailMipLayout] }),
    compute: { module: detailBakeModule, entryPoint: 'ucDetailMipDownsampleMain' },
  });

  const nativeBake3dLayout =
    needNativeBake || needLow3dNoiseBake
      ? dev.createBindGroupLayout({
          label: 'ucNativeBake3dLayout',
          entries: [
            {
              binding: 0,
              visibility: GPUShaderStage.COMPUTE,
              storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' },
            },
          ],
        })
      : undefined;
  const nativeDetailCurlLayout = needNativeBake
    ? dev.createBindGroupLayout({
        label: 'ucNativeDetailCurlLayout',
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' },
          },
          {
            binding: 2,
            visibility: GPUShaderStage.COMPUTE,
            texture: { sampleType: 'float', viewDimension: '3d' },
          },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
        ],
      })
    : undefined;
  const nativeDisp2dLayout = needNativeBake
    ? dev.createBindGroupLayout({
        label: 'ucNativeDisp2dLayout',
        entries: [
          {
            binding: 5,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' },
          },
        ],
      })
    : undefined;
  const nativeWeatherArrayLayout = needNativeBake
    ? dev.createBindGroupLayout({
        label: 'ucNativeWeatherArrayLayout',
        entries: [
          {
            binding: 1,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d-array' },
          },
          {
            binding: 3,
            visibility: GPUShaderStage.COMPUTE,
            texture: { sampleType: 'float', viewDimension: '2d' },
          },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
        ],
      })
    : undefined;
  const native3dPipeLayout = nativeBake3dLayout
    ? dev.createPipelineLayout({ bindGroupLayouts: [nativeBake3dLayout] })
    : undefined;
  const nativeDetailCurlPipeLayout = nativeDetailCurlLayout
    ? dev.createPipelineLayout({ bindGroupLayouts: [nativeDetailCurlLayout] })
    : undefined;
  const nativeDisp2dPipeLayout = nativeDisp2dLayout
    ? dev.createPipelineLayout({ bindGroupLayouts: [nativeDisp2dLayout] })
    : undefined;
  const nativeWeatherArrayPipeLayout = nativeWeatherArrayLayout
    ? dev.createPipelineLayout({ bindGroupLayouts: [nativeWeatherArrayLayout] })
    : undefined;

  const nativeGoncharShapePipePromise =
    nativeNoiseBakeModule && native3dPipeLayout
      ? dev.createComputePipelineAsync({
          label: 'ucNativeGoncharShape96Pipeline',
          layout: native3dPipeLayout,
          compute: { module: nativeNoiseBakeModule, entryPoint: 'ucBakeNativeGoncharShape96Main' },
        })
      : Promise.resolve(undefined);
  const nativeTailfinShapePipePromise =
    nativeNoiseBakeModule && native3dPipeLayout
      ? dev.createComputePipelineAsync({
          label: 'ucNativeTailfinShape96Pipeline',
          layout: native3dPipeLayout,
          compute: { module: nativeNoiseBakeModule, entryPoint: 'ucBakeNativeTailfinShape96Main' },
        })
      : Promise.resolve(undefined);
  const nativeDetailStage1PipePromise =
    nativeNoiseBakeModule && native3dPipeLayout
      ? dev.createComputePipelineAsync({
          label: 'ucNativeDetailStage1Pipeline',
          layout: native3dPipeLayout,
          compute: { module: nativeNoiseBakeModule, entryPoint: 'ucBakeNativeDetailStage1Main' },
        })
      : Promise.resolve(undefined);
  const nativeDetailCurlPipePromise =
    nativeNoiseBakeModule && nativeDetailCurlPipeLayout
      ? dev.createComputePipelineAsync({
          label: 'ucNativeDetailCurl64Pipeline',
          layout: nativeDetailCurlPipeLayout,
          compute: { module: nativeNoiseBakeModule, entryPoint: 'ucBakeNativeDetailCurl64Main' },
        })
      : Promise.resolve(undefined);
  const nativeDisp2dPipePromise =
    nativeNoiseBakeModule && nativeDisp2dPipeLayout
      ? dev.createComputePipelineAsync({
          label: 'ucNativeDisp2dPipeline',
          layout: nativeDisp2dPipeLayout,
          compute: { module: nativeNoiseBakeModule, entryPoint: 'ucBakeNativeDisp2dMain' },
        })
      : Promise.resolve(undefined);
  const nativeWeatherArrayPipePromise =
    nativeNoiseBakeModule && nativeWeatherArrayPipeLayout
      ? dev.createComputePipelineAsync({
          label: 'ucNativeWeatherArrayPipeline',
          layout: nativeWeatherArrayPipeLayout,
          compute: { module: nativeNoiseBakeModule, entryPoint: 'ucBakeNativeWeatherArrayMain' },
        })
      : Promise.resolve(undefined);
  const low3dNoise128PipePromise =
    needLow3dNoiseBake && nativeNoiseBakeModule && native3dPipeLayout
      ? dev.createComputePipelineAsync({
          label: 'ucLow3dNoise128Pipeline',
          layout: native3dPipeLayout,
          compute: { module: nativeNoiseBakeModule, entryPoint: 'ucBakeLow3dNoise128Main' },
        })
      : Promise.resolve(undefined);

  const heroBakePromise = needHeroBake ? createHeroBakePipelineTasks(dev) : Promise.resolve(undefined);

  return Promise.all([
    mipPipePromise,
    stretchBlitPipePromise,
    detailBakePipePromise,
    detailCurlBakePipePromise,
    detailMipPipePromise,
    nativeGoncharShapePipePromise,
    nativeTailfinShapePipePromise,
    nativeDetailStage1PipePromise,
    nativeDetailCurlPipePromise,
    nativeDisp2dPipePromise,
    nativeWeatherArrayPipePromise,
    low3dNoise128PipePromise,
    heroBakePromise,
  ]).then(
    ([
      mipPipe,
      stretchBlitPipe,
      detailBakePipe,
      detailCurlBakePipe,
      detailMipPipe,
      nativeGoncharShapePipe,
      nativeTailfinShapePipe,
      nativeDetailStage1Pipe,
      nativeDetailCurlPipe,
      nativeDisp2dPipe,
      nativeWeatherArrayPipe,
      low3dNoise128Pipe,
      heroBake,
    ]) => ({
      mipPipe,
      stretchBlitPipe,
      detailBakeLayout,
      detailBakePipe,
      detailCurlBakePipe,
      detailMipLayout,
      detailMipPipe,
      nativeBake3dLayout,
      nativeDetailCurlLayout,
      nativeDisp2dLayout,
      nativeWeatherArrayLayout,
      nativeGoncharShapePipe,
      nativeTailfinShapePipe,
      nativeDetailStage1Pipe,
      nativeDetailCurlPipe,
      nativeDisp2dPipe,
      nativeWeatherArrayPipe,
      low3dNoise128Pipe,
      heroBakeDensityLayout: heroBake?.heroBakeDensityLayout,
      heroBakeDensityPipe: heroBake?.heroBakeDensityPipe,
      heroBakeAoLayout: heroBake?.heroBakeAoLayout,
      heroBakeAoPipe: heroBake?.heroBakeAoPipe,
    })
  );
}

/**
 * Bake the dedicated 128^3 RGBA8 tileable low3d volumetric detail texture on GPU
 * (R = convex inverted Perlin-Worley billow, G = fine convex micro-billow,
 *  B = curl-advected wispy Perlin fBm, A = fine wispy breakup) with 5 mip levels.
 */
export function bakeLow3dNoise128(
  dev: GPUDevice,
  trackTexture: (desc: GPUTextureDescriptor) => GPUTexture,
  bake: CloudBakePipelines
): GPUTexture {
  const dstTex = trackTexture({
    label: 'ucLow3dNoise128',
    size: [128, 128, 128],
    mipLevelCount: 5,
    dimension: '3d',
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });
  const mips = [0, 1, 2, 3, 4].map((level) =>
    dstTex.createView({ dimension: '3d', baseMipLevel: level, mipLevelCount: 1 })
  );
  const enc = dev.createCommandEncoder({ label: 'ucBakeLow3dNoise128' });
  const bakeGroup = dev.createBindGroup({
    layout: bake.nativeBake3dLayout!,
    entries: [{ binding: 0, resource: mips[0]! }],
  });
  const pass0 = enc.beginComputePass({ label: 'ucLow3dNoise128BakePass' });
  pass0.setPipeline(bake.low3dNoise128Pipe!);
  pass0.setBindGroup(0, bakeGroup);
  pass0.dispatchWorkgroups(32, 32, 32);
  pass0.end();

  for (let level = 1; level <= 4; level++) {
    const dim = 128 >> level;
    const wg = Math.max(1, dim >> 2);
    const mipGroup = dev.createBindGroup({
      layout: bake.detailMipLayout,
      entries: [
        { binding: 3, resource: mips[level - 1]! },
        { binding: 4, resource: mips[level]! },
      ],
    });
    const mipPass = enc.beginComputePass({ label: `ucLow3dNoise128Mip${level}` });
    mipPass.setPipeline(bake.detailMipPipe);
    mipPass.setBindGroup(0, mipGroup);
    mipPass.dispatchWorkgroups(wg, wg, wg);
    mipPass.end();
  }
  dev.queue.submit([enc.finish()]);
  return dstTex;
}

export function bakeDetailVolume64(
  dev: GPUDevice,
  trackTexture: (desc: GPUTextureDescriptor) => GPUTexture,
  repeatSampler: GPUSampler,
  rawDetail32: Uint8Array<ArrayBuffer>,
  bakeLayout: GPUBindGroupLayout,
  bakePipe: GPUComputePipeline,
  mipLayout: GPUBindGroupLayout,
  mipPipe: GPUComputePipeline
): GPUTexture {
  const srcTex = dev.createTexture({
    label: 'ucDetailSrc32Tmp',
    size: [32, 32, 32],
    dimension: '3d',
    format: 'r8unorm',
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
  });
  dev.queue.writeTexture(
    { texture: srcTex, mipLevel: 0 },
    rawDetail32,
    { bytesPerRow: 32, rowsPerImage: 32 },
    [32, 32, 32]
  );
  const dstTex = trackTexture({
    label: 'ucDetail',
    size: [64, 64, 64],
    mipLevelCount: 3,
    dimension: '3d',
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });
  const mip0View = dstTex.createView({ dimension: '3d', baseMipLevel: 0, mipLevelCount: 1 });
  const mip1View = dstTex.createView({ dimension: '3d', baseMipLevel: 1, mipLevelCount: 1 });
  const mip2View = dstTex.createView({ dimension: '3d', baseMipLevel: 2, mipLevelCount: 1 });
  const bakeGroup = dev.createBindGroup({
    layout: bakeLayout,
    entries: [
      { binding: 0, resource: srcTex.createView({ dimension: '3d' }) },
      { binding: 1, resource: repeatSampler },
      { binding: 2, resource: mip0View },
    ],
  });
  const mip1Group = dev.createBindGroup({
    layout: mipLayout,
    entries: [
      { binding: 3, resource: mip0View },
      { binding: 4, resource: mip1View },
    ],
  });
  const mip2Group = dev.createBindGroup({
    layout: mipLayout,
    entries: [
      { binding: 3, resource: mip1View },
      { binding: 4, resource: mip2View },
    ],
  });
  const enc = dev.createCommandEncoder({ label: 'ucBakeDetailVolume64' });
  const pass0 = enc.beginComputePass({ label: 'ucDetailBakePass' });
  pass0.setPipeline(bakePipe);
  pass0.setBindGroup(0, bakeGroup);
  pass0.dispatchWorkgroups(16, 16, 16);
  pass0.end();
  const pass1 = enc.beginComputePass({ label: 'ucDetailMip1Pass' });
  pass1.setPipeline(mipPipe);
  pass1.setBindGroup(0, mip1Group);
  pass1.dispatchWorkgroups(8, 8, 8);
  pass1.end();
  const pass2 = enc.beginComputePass({ label: 'ucDetailMip2Pass' });
  pass2.setPipeline(mipPipe);
  pass2.setBindGroup(0, mip2Group);
  pass2.dispatchWorkgroups(4, 4, 4);
  pass2.end();
  dev.queue.submit([enc.finish()]);
  void dev.queue.onSubmittedWorkDone().then(() => {
    srcTex.destroy();
  });
  return dstTex;
}

/**
 * Bake all native MapZeta volumetric cloud noise & synoptic weather textures strictly on GPU
 * (zero external three-geospatial noise/weather assets):
 *   - goncharShapeTex: 96^3 rgba8unorm (4 mips) exact clouds.gonchar.ai Perlin + linear inverted Worley volume
 *   - tailfinShapeTex: 96^3 rgba8unorm (4 mips) exact felixpy/tailfin Perlin-Worley macro volume
 *   - detailTex: 64^3 rgba8unorm (3 mips) exact Tailfin curl-advected billows (R) + discrete 3D curl (GBA)
 *   - localWeatherArrayTex: 512^2 x 3 rgba8unorm (10 mips: Slice 0 Tailfin weather, Slice 1 Gonchar 6-oct disp, Slice 2 Gonchar climate)
 */
export function bakeNativeCloudTextures(
  dev: GPUDevice,
  trackTexture: (desc: GPUTextureDescriptor) => GPUTexture,
  repeatSampler: GPUSampler,
  bake: CloudBakePipelines
): {
  readonly goncharShapeTex: GPUTexture;
  readonly tailfinShapeTex: GPUTexture;
  readonly detailTex: GPUTexture;
  readonly localWeatherArrayTex: GPUTexture;
} {
  const goncharShapeTex = trackTexture({
    label: 'ucNativeGoncharShape96',
    size: [96, 96, 96],
    mipLevelCount: 4,
    dimension: '3d',
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });
  const tailfinShapeTex = trackTexture({
    label: 'ucNativeTailfinShape96',
    size: [96, 96, 96],
    mipLevelCount: 4,
    dimension: '3d',
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });
  const detailStage1Tmp = dev.createTexture({
    label: 'ucNativeDetailStage1Tmp',
    size: [64, 64, 64],
    dimension: '3d',
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });
  const detailTex = trackTexture({
    label: 'ucNativeDetailCurl64',
    size: [64, 64, 64],
    mipLevelCount: 3,
    dimension: '3d',
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });
  const disp2dTmp = dev.createTexture({
    label: 'ucNativeDisp2dTmp',
    size: [512, 512, 1],
    dimension: '2d',
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });
  const localWeatherArrayTex = trackTexture({
    label: 'ucNativeLocalWeatherArray',
    size: [512, 512, 3],
    mipLevelCount: 10,
    dimension: '2d',
    format: 'rgba8unorm',
    usage:
      GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  });

  const goncharMips = [0, 1, 2, 3].map((level) =>
    goncharShapeTex.createView({ dimension: '3d', baseMipLevel: level, mipLevelCount: 1 })
  );
  const tailfinMips = [0, 1, 2, 3].map((level) =>
    tailfinShapeTex.createView({ dimension: '3d', baseMipLevel: level, mipLevelCount: 1 })
  );
  const detailMips = [0, 1, 2].map((level) =>
    detailTex.createView({ dimension: '3d', baseMipLevel: level, mipLevelCount: 1 })
  );
  const detailStage1View = detailStage1Tmp.createView({ dimension: '3d' });
  const disp2dView = disp2dTmp.createView({ dimension: '2d' });
  const weatherMip0View = localWeatherArrayTex.createView({
    dimension: '2d-array',
    baseArrayLayer: 0,
    arrayLayerCount: 3,
    baseMipLevel: 0,
    mipLevelCount: 1,
  });

  const goncharGroup = dev.createBindGroup({
    layout: bake.nativeBake3dLayout!,
    entries: [{ binding: 0, resource: goncharMips[0]! }],
  });
  const tailfinGroup = dev.createBindGroup({
    layout: bake.nativeBake3dLayout!,
    entries: [{ binding: 0, resource: tailfinMips[0]! }],
  });
  const detailStage1Group = dev.createBindGroup({
    layout: bake.nativeBake3dLayout!,
    entries: [{ binding: 0, resource: detailStage1View }],
  });
  const detailCurlGroup = dev.createBindGroup({
    layout: bake.nativeDetailCurlLayout!,
    entries: [
      { binding: 0, resource: detailMips[0]! },
      { binding: 2, resource: detailStage1View },
      { binding: 4, resource: repeatSampler },
    ],
  });
  const disp2dGroup = dev.createBindGroup({
    layout: bake.nativeDisp2dLayout!,
    entries: [{ binding: 5, resource: disp2dView }],
  });
  const weatherArrayGroup = dev.createBindGroup({
    layout: bake.nativeWeatherArrayLayout!,
    entries: [
      { binding: 1, resource: weatherMip0View },
      { binding: 3, resource: disp2dView },
      { binding: 4, resource: repeatSampler },
    ],
  });
  const makeMipGroup = (src: GPUTextureView, dst: GPUTextureView): GPUBindGroup =>
    dev.createBindGroup({
      layout: bake.detailMipLayout,
      entries: [
        { binding: 3, resource: src },
        { binding: 4, resource: dst },
      ],
    });

  const enc = dev.createCommandEncoder({ label: 'ucBakeNativeCloudTextures' });

  const passGonchar = enc.beginComputePass({ label: 'ucNativeGonchar96Pass' });
  passGonchar.setPipeline(bake.nativeGoncharShapePipe!);
  passGonchar.setBindGroup(0, goncharGroup);
  passGonchar.dispatchWorkgroups(24, 24, 24);
  passGonchar.end();
  for (const [lvl, wg] of [
    [1, 12],
    [2, 6],
    [3, 3],
  ] as const) {
    const p = enc.beginComputePass({ label: `ucNativeGoncharMip${lvl}Pass` });
    p.setPipeline(bake.detailMipPipe);
    p.setBindGroup(0, makeMipGroup(goncharMips[lvl - 1]!, goncharMips[lvl]!));
    p.dispatchWorkgroups(wg, wg, wg);
    p.end();
  }

  const passTailfin = enc.beginComputePass({ label: 'ucNativeTailfin96Pass' });
  passTailfin.setPipeline(bake.nativeTailfinShapePipe!);
  passTailfin.setBindGroup(0, tailfinGroup);
  passTailfin.dispatchWorkgroups(24, 24, 24);
  passTailfin.end();
  for (const [lvl, wg] of [
    [1, 12],
    [2, 6],
    [3, 3],
  ] as const) {
    const p = enc.beginComputePass({ label: `ucNativeTailfinMip${lvl}Pass` });
    p.setPipeline(bake.detailMipPipe);
    p.setBindGroup(0, makeMipGroup(tailfinMips[lvl - 1]!, tailfinMips[lvl]!));
    p.dispatchWorkgroups(wg, wg, wg);
    p.end();
  }

  const passDet1 = enc.beginComputePass({ label: 'ucNativeDetailStage1Pass' });
  passDet1.setPipeline(bake.nativeDetailStage1Pipe!);
  passDet1.setBindGroup(0, detailStage1Group);
  passDet1.dispatchWorkgroups(16, 16, 16);
  passDet1.end();
  const passDet2 = enc.beginComputePass({ label: 'ucNativeDetailCurl64Pass' });
  passDet2.setPipeline(bake.nativeDetailCurlPipe!);
  passDet2.setBindGroup(0, detailCurlGroup);
  passDet2.dispatchWorkgroups(16, 16, 16);
  passDet2.end();
  for (const [lvl, wg] of [
    [1, 8],
    [2, 4],
  ] as const) {
    const p = enc.beginComputePass({ label: `ucNativeDetailMip${lvl}Pass` });
    p.setPipeline(bake.detailMipPipe);
    p.setBindGroup(0, makeMipGroup(detailMips[lvl - 1]!, detailMips[lvl]!));
    p.dispatchWorkgroups(wg, wg, wg);
    p.end();
  }

  const passDisp = enc.beginComputePass({ label: 'ucNativeDisp2d512Pass' });
  passDisp.setPipeline(bake.nativeDisp2dPipe!);
  passDisp.setBindGroup(0, disp2dGroup);
  passDisp.dispatchWorkgroups(64, 64, 1);
  passDisp.end();

  const passWeather = enc.beginComputePass({ label: 'ucNativeWeatherArray512Pass' });
  passWeather.setPipeline(bake.nativeWeatherArrayPipe!);
  passWeather.setBindGroup(0, weatherArrayGroup);
  passWeather.dispatchWorkgroups(64, 64, 1);
  passWeather.end();

  dev.queue.submit([enc.finish()]);
  void dev.queue.onSubmittedWorkDone().then(() => {
    detailStage1Tmp.destroy();
    disp2dTmp.destroy();
  });
  return { goncharShapeTex, tailfinShapeTex, detailTex, localWeatherArrayTex };
}

/**
 * Bake the single-slot 64^3 rgba8unorm (4 mips, 1.14 MiB) Cloud v2 detail + divergence-free curl volume:
 * R = cauliflower detail fused with shape_detail.bin; GBA = discrete nabla x Psi curl.
 */
export function bakeDetailCurlVolume64(
  dev: GPUDevice,
  trackTexture: (desc: GPUTextureDescriptor) => GPUTexture,
  repeatSampler: GPUSampler,
  rawDetail32: Uint8Array<ArrayBuffer>,
  bakeLayout: GPUBindGroupLayout,
  bakePipe: GPUComputePipeline,
  mipLayout: GPUBindGroupLayout,
  mipPipe: GPUComputePipeline
): GPUTexture {
  const srcTex = dev.createTexture({
    label: 'ucDetailCurlSrc32Tmp',
    size: [32, 32, 32],
    dimension: '3d',
    format: 'r8unorm',
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
  });
  dev.queue.writeTexture(
    { texture: srcTex, mipLevel: 0 },
    rawDetail32,
    { bytesPerRow: 32, rowsPerImage: 32 },
    [32, 32, 32]
  );
  const dstTex = trackTexture({
    label: 'ucDetailCurl',
    size: [64, 64, 64],
    mipLevelCount: 4,
    dimension: '3d',
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });
  const mip0View = dstTex.createView({ dimension: '3d', baseMipLevel: 0, mipLevelCount: 1 });
  const mip1View = dstTex.createView({ dimension: '3d', baseMipLevel: 1, mipLevelCount: 1 });
  const mip2View = dstTex.createView({ dimension: '3d', baseMipLevel: 2, mipLevelCount: 1 });
  const mip3View = dstTex.createView({ dimension: '3d', baseMipLevel: 3, mipLevelCount: 1 });
  const bakeGroup = dev.createBindGroup({
    layout: bakeLayout,
    entries: [
      { binding: 0, resource: srcTex.createView({ dimension: '3d' }) },
      { binding: 1, resource: repeatSampler },
      { binding: 2, resource: mip0View },
    ],
  });
  const makeMipGroup = (src: GPUTextureView, dst: GPUTextureView): GPUBindGroup =>
    dev.createBindGroup({
      layout: mipLayout,
      entries: [
        { binding: 3, resource: src },
        { binding: 4, resource: dst },
      ],
    });
  const enc = dev.createCommandEncoder({ label: 'ucBakeDetailCurlVolume64' });
  const pass0 = enc.beginComputePass({ label: 'ucDetailCurlBakePass' });
  pass0.setPipeline(bakePipe);
  pass0.setBindGroup(0, bakeGroup);
  pass0.dispatchWorkgroups(16, 16, 16);
  pass0.end();
  const mipPasses: readonly [GPUTextureView, GPUTextureView, number, string][] = [
    [mip0View, mip1View, 8, 'ucDetailCurlMip1Pass'],
    [mip1View, mip2View, 4, 'ucDetailCurlMip2Pass'],
    [mip2View, mip3View, 2, 'ucDetailCurlMip3Pass'],
  ];
  for (const [src, dst, wg, label] of mipPasses) {
    const pass = enc.beginComputePass({ label });
    pass.setPipeline(mipPipe);
    pass.setBindGroup(0, makeMipGroup(src, dst));
    pass.dispatchWorkgroups(wg, wg, wg);
    pass.end();
  }
  dev.queue.submit([enc.finish()]);
  void dev.queue.onSubmittedWorkDone().then(() => {
    srcTex.destroy();
  });
  return dstTex;
}

export function bakeProceduralHeroAtlas(
  dev: GPUDevice,
  trackTexture: (desc: GPUTextureDescriptor) => GPUTexture,
  repeatSampler: GPUSampler,
  clampSampler: GPUSampler,
  shapeTex: GPUTexture,
  curlTex: GPUTexture,
  densityLayout: GPUBindGroupLayout,
  densityPipe: GPUComputePipeline,
  aoLayout: GPUBindGroupLayout,
  aoPipe: GPUComputePipeline
): GPUTexture {
  const scaffoldData = buildProceduralHeroScaffold();
  const scaffoldTex = dev.createTexture({
    label: 'ucHeroScaffoldTmp',
    size: [HERO_SCAFFOLD_WIDTH, HERO_SCAFFOLD_HEIGHT, HERO_SCAFFOLD_DEPTH],
    dimension: '3d',
    format: 'r8unorm',
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
  });
  dev.queue.writeTexture(
    { texture: scaffoldTex, mipLevel: 0 },
    scaffoldData,
    { bytesPerRow: HERO_SCAFFOLD_WIDTH, rowsPerImage: HERO_SCAFFOLD_HEIGHT },
    [HERO_SCAFFOLD_WIDTH, HERO_SCAFFOLD_HEIGHT, HERO_SCAFFOLD_DEPTH]
  );

  const densityTmpTex = dev.createTexture({
    label: 'ucHeroDensityTmp',
    size: [HERO_ATLAS_WIDTH, HERO_ATLAS_HEIGHT, HERO_ATLAS_DEPTH],
    dimension: '3d',
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });
  const atlasTex = trackTexture({
    label: 'ucVdbAtlas',
    size: [HERO_ATLAS_WIDTH, HERO_ATLAS_HEIGHT, HERO_ATLAS_DEPTH],
    dimension: '3d',
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });

  const densityTmpView = densityTmpTex.createView({ dimension: '3d' });
  const densityGroup = dev.createBindGroup({
    layout: densityLayout,
    entries: [
      { binding: 0, resource: scaffoldTex.createView({ dimension: '3d' }) },
      { binding: 1, resource: curlTex.createView({ dimension: '3d' }) },
      { binding: 2, resource: shapeTex.createView({ dimension: '3d' }) },
      { binding: 3, resource: repeatSampler },
      { binding: 4, resource: clampSampler },
      { binding: 5, resource: densityTmpView },
    ],
  });
  const aoGroup = dev.createBindGroup({
    layout: aoLayout,
    entries: [
      { binding: 4, resource: clampSampler },
      { binding: 6, resource: densityTmpView },
      { binding: 7, resource: atlasTex.createView({ dimension: '3d' }) },
    ],
  });

  const wgX = Math.ceil(HERO_ATLAS_WIDTH / 4);
  const wgY = Math.ceil(HERO_ATLAS_HEIGHT / 4);
  const wgZ = Math.ceil(HERO_ATLAS_DEPTH / 4);
  const enc = dev.createCommandEncoder({ label: 'ucBakeProceduralHeroAtlas' });
  const pass0 = enc.beginComputePass({ label: 'ucHeroBakeDensityPass' });
  pass0.setPipeline(densityPipe);
  pass0.setBindGroup(0, densityGroup);
  pass0.dispatchWorkgroups(wgX, wgY, wgZ);
  pass0.end();
  const pass1 = enc.beginComputePass({ label: 'ucHeroBakeAoPass' });
  pass1.setPipeline(aoPipe);
  pass1.setBindGroup(0, aoGroup);
  pass1.dispatchWorkgroups(wgX, wgY, wgZ);
  pass1.end();
  dev.queue.submit([enc.finish()]);
  void dev.queue.onSubmittedWorkDone().then(() => {
    scaffoldTex.destroy();
    densityTmpTex.destroy();
  });
  return atlasTex;
}

export function uploadVolume3D(
  dev: GPUDevice,
  trackTexture: (desc: GPUTextureDescriptor) => GPUTexture,
  data: Uint8Array<ArrayBuffer>,
  width: number,
  height: number,
  depth: number,
  format: 'r8unorm' | 'rg8unorm' | 'rgba8unorm',
  label: string,
  generateMips = false
): GPUTexture {
  const bpp = format === 'rgba8unorm' ? 4 : format === 'rg8unorm' ? 2 : 1;
  const minDim = Math.min(width, height, depth);
  const mipLevelCount = generateMips && minDim >= 16 ? Math.min(4, 1 + Math.floor(Math.log2(minDim))) : 1;
  const tex = trackTexture({
    label,
    size: [width, height, depth],
    mipLevelCount,
    dimension: '3d',
    format,
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
  });
  dev.queue.writeTexture(
    { texture: tex, mipLevel: 0 },
    data,
    { bytesPerRow: width * bpp, rowsPerImage: height },
    [width, height, depth]
  );
  if (mipLevelCount > 1) {
    let src = data;
    let sw = width;
    let sh = height;
    let sd = depth;
    for (let level = 1; level < mipLevelCount; level++) {
      const dw = Math.max(1, sw >> 1);
      const dh = Math.max(1, sh >> 1);
      const dd = Math.max(1, sd >> 1);
      const dst = new Uint8Array(dw * dh * dd * bpp) as Uint8Array<ArrayBuffer>;
      const sSlice = sw * sh;
      for (let z = 0; z < dd; z++) {
        const z0 = z * 2;
        const z1 = Math.min(sd - 1, z0 + 1);
        const dZOff = z * dw * dh;
        for (let y = 0; y < dh; y++) {
          const y0 = y * 2;
          const y1 = Math.min(sh - 1, y0 + 1);
          const dRow = (dZOff + y * dw) * bpp;
          for (let x = 0; x < dw; x++) {
            const x0 = x * 2;
            const x1 = Math.min(sw - 1, x0 + 1);
            const i000 = (z0 * sSlice + y0 * sw + x0) * bpp;
            const i100 = (z0 * sSlice + y0 * sw + x1) * bpp;
            const i010 = (z0 * sSlice + y1 * sw + x0) * bpp;
            const i110 = (z0 * sSlice + y1 * sw + x1) * bpp;
            const i001 = (z1 * sSlice + y0 * sw + x0) * bpp;
            const i101 = (z1 * sSlice + y0 * sw + x1) * bpp;
            const i011 = (z1 * sSlice + y1 * sw + x0) * bpp;
            const i111 = (z1 * sSlice + y1 * sw + x1) * bpp;
            const dIdx = dRow + x * bpp;
            for (let c = 0; c < bpp; c++) {
              dst[dIdx + c] =
                (src[i000 + c]! +
                  src[i100 + c]! +
                  src[i010 + c]! +
                  src[i110 + c]! +
                  src[i001 + c]! +
                  src[i101 + c]! +
                  src[i011 + c]! +
                  src[i111 + c]! +
                  4) >>
                3;
            }
          }
        }
      }
      dev.queue.writeTexture(
        { texture: tex, mipLevel: level },
        dst,
        { bytesPerRow: dw * bpp, rowsPerImage: dh },
        [dw, dh, dd]
      );
      src = dst;
      sw = dw;
      sh = dh;
      sd = dd;
    }
  }
  return tex;
}

export function uploadStbnStorageBuffer(
  dev: GPUDevice,
  trackBuffer: (desc: GPUBufferDescriptor) => GPUBuffer,
  data: Uint8Array<ArrayBuffer>,
  label = 'ucStbnBuffer'
): GPUBuffer {
  const alignedBytes = Math.max(4, (data.byteLength + 3) & ~3);
  const buf = trackBuffer({
    label,
    size: alignedBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  if (alignedBytes === data.byteLength) {
    dev.queue.writeBuffer(buf, 0, data);
  } else {
    const padded = new Uint8Array(alignedBytes);
    padded.set(data);
    dev.queue.writeBuffer(buf, 0, padded);
  }
  return buf;
}

export async function bakeAtmosphereLuts(
  dev: GPUDevice,
  resolvedAtmo: ReturnType<typeof resolveAtmosphereParameters>,
  transmittanceTex: GPUTexture,
  atmoSmallLutArrayTex: GPUTexture,
  isDestroyed: () => boolean
): Promise<void> {
  const km = resolvedAtmo.km;
  const std = atmosphereQualities.standard;
  const msWidth = std.multipleScattering[0];
  const msHeight = std.multipleScattering[1];
  const skyIrrWidth = 32;
  const skyIrrHeight = 16;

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
    label: 'ucAtmoBakeUniforms',
    size: bakeBytes.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  dev.queue.writeBuffer(bakeBuf, 0, bakeBytes);

  const multiScatterTex = dev.createTexture({
    label: 'ucAtmoMultiScatterTmp',
    size: [msWidth, msHeight],
    format: 'rgba16float',
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
  });
  const skyIrradianceTex = dev.createTexture({
    label: 'ucAtmoSkyIrradianceTmp',
    size: [skyIrrWidth, skyIrrHeight],
    format: 'rgba16float',
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
  });
  let submitted = false;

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
    const tMod = dev.createShaderModule({
      label: 'ucBakeT',
      code: atmosphereMediumCode + '\n' + transmittanceCode,
    });
    const msMod = dev.createShaderModule({
      label: 'ucBakeMS',
      code: atmosphereMediumCode + '\n' + multipleScatteringCode,
    });
    const skyMod = dev.createShaderModule({
      label: 'ucBakeSkyIrr',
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
    if (isDestroyed()) {
      return;
    }

    const emptyBg = dev.createBindGroup({ layout: emptyLayout, entries: [] });
    const uboBg = dev.createBindGroup({
      layout: uboLayout,
      entries: [{ binding: 0, resource: { buffer: bakeBuf, size: 512 } }],
    });
    const tView = transmittanceTex.createView();
    const msView = multiScatterTex.createView();
    const skyView = skyIrradianceTex.createView();

    const enc = dev.createCommandEncoder({ label: 'ucAtmoBake' });
    {
      const pass = enc.beginComputePass({ label: 'ucBakeTransmittance' });
      pass.setPipeline(tPipe);
      pass.setBindGroup(0, emptyBg);
      pass.setBindGroup(1, uboBg, [0]);
      pass.setBindGroup(
        2,
        dev.createBindGroup({ layout: tMatLayout, entries: [{ binding: 0, resource: tView }] })
      );
      pass.dispatchWorkgroups(Math.ceil(std.transmittance[0] / 8), Math.ceil(std.transmittance[1] / 8));
      pass.end();
    }
    {
      const pass = enc.beginComputePass({ label: 'ucBakeMultiScatter' });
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
      pass.dispatchWorkgroups(
        Math.ceil(std.multipleScattering[0] / 8),
        Math.ceil(std.multipleScattering[1] / 8)
      );
      pass.end();
    }
    {
      const pass = enc.beginComputePass({ label: 'ucBakeSkyIrradiance' });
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
      { texture: multiScatterTex, origin: { x: 0, y: 0, z: 0 } },
      { texture: atmoSmallLutArrayTex, origin: { x: 0, y: 0, z: 0 } },
      [msWidth, msHeight, 1]
    );
    enc.copyTextureToTexture(
      { texture: skyIrradianceTex, origin: { x: 0, y: 0, z: 0 } },
      { texture: atmoSmallLutArrayTex, origin: { x: 0, y: 0, z: 1 } },
      [skyIrrWidth, skyIrrHeight, 1]
    );
    // Duplicate top sky-irradiance row (15 -> 16) as a bilinear guard band inside the 32x32 slice.
    if (atmoSmallLutArrayTex.height > skyIrrHeight) {
      enc.copyTextureToTexture(
        { texture: skyIrradianceTex, origin: { x: 0, y: skyIrrHeight - 1, z: 0 } },
        { texture: atmoSmallLutArrayTex, origin: { x: 0, y: skyIrrHeight, z: 1 } },
        [skyIrrWidth, 1, 1]
      );
    }

    dev.queue.submit([enc.finish()]);
    submitted = true;
    void dev.queue.onSubmittedWorkDone().then(() => {
      multiScatterTex.destroy();
      skyIrradianceTex.destroy();
    });
  } finally {
    bakeBuf.destroy();
    if (!submitted) {
      multiScatterTex.destroy();
      skyIrradianceTex.destroy();
    }
  }
}
