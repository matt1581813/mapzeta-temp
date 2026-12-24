/**
 * Scene-Worker volumetric cloud environment owner.
 *
 * Responsibilities:
 * - Offloads CPU 512^2 synoptic weather map & 64^2 blue noise generation to Resource Worker
 *   and transfers raw RGBA8 ArrayBuffers over the dedicated MessagePort.
 * - Lazily allocates static 3D macro (128^3), 3D detail (64^3), and 2D curl (128^2) textures
 *   on WebGPUBackend and bakes them ONCE inside Scene Worker's sole GPUCommandEncoder.
 * - Borrows AtmosphereMedium's transmittance & multipleScattering LUTs directly (zero duplicate
 *   T/MS compute) and bakes the 32x16 skyIrradiance LUT ONCE per AtmosphereMedium generation
 *   inside Scene Worker's sole GPUCommandEncoder (zero per-frame atmosphere cost).
 * - Never calls queue.submit or requestAnimationFrame; settles bake completion strictly on accepted frames.
 */

import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ResourceClient, ResourceOperation } from '../../../resources/ResourceClient.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import type { AtmosphereMedium, AtmosphereMediumLease } from '../../environment/atmosphere/AtmosphereMedium.js';
import { atmosphereMediumCode } from '../../environment/atmosphere/AtmosphereShaderSource.js';
import {
  CLOUD_BLUE_NOISE_SIZE,
  CLOUD_CURL_SIZE,
  CLOUD_DETAIL_SIZE,
  CLOUD_NOISE_SIZE,
  CLOUD_WEATHER_SIZE,
  cloudNoiseMipDims,
  type CloudAssetsResult,
} from '../../../../shared/volume/CloudNoise.js';
import type { CloudConfiguration } from '../../../../shared/volume/Clouds.js';
import {
  CloudShellAtlasManager,
  type CloudShellSlotResolution,
} from './CloudShellAtlasManager.js';
import cloudAtmoMediumCode from './shaders/cloudAtmoMedium.wgsl';
import cloudSkyIrradianceCode from './shaders/cloudSkyIrradiance.wgsl';
import cloudNoiseBakeCode from './shaders/cloudNoiseBake.wgsl';

const SKY_IRR_WIDTH = 32;
const SKY_IRR_HEIGHT = 16;
const SKY_IRR_ROWS = 16;
const SKY_UBO_STRIDE = 512;

export interface CloudStaticResources {
  readonly repeatSampler: GPUSampler;
  readonly clampSampler: GPUSampler;
  readonly noiseView: GPUTextureView;
  readonly detailView: GPUTextureView;
  readonly curlView: GPUTextureView;
  readonly blueNoiseView: GPUTextureView;
  readonly weatherMapView: GPUTextureView;
  readonly growthSlicesView: GPUTextureView;
  readonly shellAtlasArrayView: GPUTextureView;
}

/** Reference-counted cloud generation aligned to one completed AtmosphereMedium generation. */
export interface CloudEnvironmentGeneration {
  readonly atmosphereGeneration: number;
  readonly mediumKey: string;
  readonly resources: CloudStaticResources;
  readonly transmittanceView: GPUTextureView;
  readonly skyIrradianceView: GPUTextureView;
  /** Ensure requested mid/high cloud atlases are streamed and resolve active array slots. */
  syncShellAtlases(configuration: CloudConfiguration): CloudShellSlotResolution;
  /** Internal lease reference counter managed by CloudEnvironment. */
  references: number;
}

interface NoiseBakeDispatch {
  readonly label: string;
  readonly pipeline: GPUComputePipeline;
  readonly group: GPUBindGroup;
  readonly wx: number;
  readonly wy: number;
  readonly wz: number;
}

interface SkyBakeRecord {
  readonly generation: number;
  readonly lease: AtmosphereMediumLease;
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly ubo: GPUBuffer;
  readonly uboGroup: BindGroupRecord;
  readonly matGroup: BindGroupRecord;
  readonly emptyGroup: BindGroupRecord;
  baked: boolean;
  encodedInFrame: boolean;
  references: number;
}

export class CloudEnvironment {
  private readonly _backend: WebGPUBackend;
  private readonly _resources: ResourceClient;
  private _destroyed = false;

  // Lazy static textures & samplers (allocated on first clouds.enabled)
  private _staticReady: Promise<CloudStaticResources> | undefined;
  private _staticResources: CloudStaticResources | undefined;
  private _staticTextures: GPUTexture[] = [];
  private _staticSamplers: GPUSampler[] = [];
  private _pendingAssetsOp: ResourceOperation<CloudAssetsResult> | undefined;
  private _shellAtlases: CloudShellAtlasManager | undefined;

  // One-time GPU noise bake state (runs once inside Scene Worker encoder, settled on accepted)
  private _noiseBakeDispatches: NoiseBakeDispatch[] = [];
  private _noiseBakeGroups: BindGroupRecord[] = [];
  private _noiseBakePipelines: PipelineHandle<GPUComputePipeline>[] = [];
  private _noiseBakeModule: ShaderModuleHandle | undefined;
  private _noiseBaked = false;
  private _noiseBakeEncodedInFrame = false;

  // Shared skyIrradiance baker pipeline (compiled once via ShaderSystem)
  private _skyPipeReady: Promise<void> | undefined;
  private _skyModule: ShaderModuleHandle | undefined;
  private _skyPipe: PipelineHandle<GPUComputePipeline> | undefined;
  private _skyEmptyLayout: Awaited<ReturnType<WebGPUBackend['bindGroupLayouts']['getOrCreate']>> | undefined;
  private _skyUboLayout: Awaited<ReturnType<WebGPUBackend['bindGroupLayouts']['getOrCreate']>> | undefined;
  private _skyMatLayout: Awaited<ReturnType<WebGPUBackend['bindGroupLayouts']['getOrCreate']>> | undefined;

  // Active & retained skyIrradiance records keyed by AtmosphereMedium generation
  private readonly _skyRecords = new Map<number, SkyBakeRecord>();
  private readonly _generations = new Map<CloudEnvironmentGeneration, { medium: AtmosphereMedium; sky: SkyBakeRecord }>();

  constructor(backend: WebGPUBackend, resources: ResourceClient) {
    this._backend = backend;
    this._resources = resources;
  }

  /**
   * Prepare static noise assets (via Resource Worker) and a skyIrradiance record for the
   * currently active AtmosphereMedium generation. No queue.submit occurs here.
   */
  async prepare(medium: AtmosphereMedium, signal: AbortSignal): Promise<CloudEnvironmentGeneration | undefined> {
    if (this._destroyed) {
      return undefined;
    }
    signal.throwIfAborted();
    const active = medium.scheduler.active;
    if (active === undefined) {
      return undefined;
    }
    const [resources] = await Promise.all([
      this._ensureStaticResources(signal),
      this._ensureSkyPipeline(signal),
    ]);
    signal.throwIfAborted();
    if (this._destroyed) {
      return undefined;
    }
    const lease = medium.retainCurrent();
    if (lease === undefined) {
      return undefined;
    }
    let sky = this._skyRecords.get(lease.generation);
    if (sky !== undefined) {
      // Reuse existing skyIrradiance record for this atmosphere generation; release duplicate lease.
      medium.releaseLease(lease);
      sky.references++;
    } else {
      try {
        sky = await this._createSkyBakeRecord(lease, signal);
        this._skyRecords.set(lease.generation, sky);
      } catch (error) {
        medium.releaseLease(lease);
        throw error;
      }
    }
    const generation: CloudEnvironmentGeneration = {
      atmosphereGeneration: sky.generation,
      mediumKey: sky.lease.resolved.mediumKey,
      resources,
      transmittanceView: sky.lease.transmittance.view,
      skyIrradianceView: sky.view,
      syncShellAtlases: (configuration) => this.syncShellAtlases(configuration),
      references: 1,
    };
    this._generations.set(generation, { medium, sky });
    return generation;
  }

  /** Request required mid/high cloud atlases via Resource Worker and return ready array slots. */
  syncShellAtlases(configuration: CloudConfiguration): CloudShellSlotResolution {
    if (this._destroyed || this._shellAtlases === undefined) {
      return { midReadySlot: undefined, highReadySlot: undefined };
    }
    return this._shellAtlases.syncForConfiguration(configuration);
  }

  retain(generation: CloudEnvironmentGeneration): void {
    const entry = this._generations.get(generation);
    if (entry !== undefined) {
      generation.references++;
      entry.sky.references++;
    }
  }

  release(generation: CloudEnvironmentGeneration): void {
    const entry = this._generations.get(generation);
    if (entry === undefined) {
      return;
    }
    generation.references--;
    entry.sky.references--;
    if (generation.references <= 0) {
      this._generations.delete(generation);
    }
    if (entry.sky.references <= 0) {
      this._skyRecords.delete(entry.sky.generation);
      this._destroySkyBakeRecord(entry.sky, entry.medium);
    }
  }

  /**
   * Encode any pending one-time static 3D noise bake or new-generation 32x16 skyIrradiance bake
   * directly into Scene Worker's sole GPUCommandEncoder. Stable frames encode ZERO work.
   */
  beginFrame(encoder: GPUCommandEncoder): void {
    if (this._destroyed) {
      return;
    }
    if (!this._noiseBaked && this._noiseBakeDispatches.length > 0) {
      for (const d of this._noiseBakeDispatches) {
        const pass = encoder.beginComputePass({ label: d.label });
        pass.setPipeline(d.pipeline);
        pass.setBindGroup(0, d.group);
        pass.dispatchWorkgroups(d.wx, d.wy, d.wz);
        pass.end();
      }
      this._noiseBakeEncodedInFrame = true;
    }
    this._shellAtlases?.beginFrame(encoder);
    if (this._skyPipe?.pipeline !== undefined) {
      for (const sky of this._skyRecords.values()) {
        if (!sky.baked) {
          const pass = encoder.beginComputePass({ label: `MapZeta cloud skyIrradiance gen${sky.generation}` });
          pass.setPipeline(this._skyPipe.pipeline);
          pass.setBindGroup(0, sky.emptyGroup.bindGroup!);
          pass.setBindGroup(2, sky.matGroup.bindGroup!);
          for (let row = 0; row < SKY_IRR_ROWS; row++) {
            pass.setBindGroup(1, sky.uboGroup.bindGroup!, [row * SKY_UBO_STRIDE]);
            pass.dispatchWorkgroups(4);
          }
          pass.end();
          sky.encodedInFrame = true;
        }
      }
    }
  }

  /** Settle one-time bake completions strictly after native queue.submit acceptance. */
  endFrame(accepted: boolean): void {
    if (this._noiseBakeEncodedInFrame) {
      this._noiseBakeEncodedInFrame = false;
      if (accepted) {
        this._noiseBaked = true;
        this._releaseNoiseBakePipelines();
      }
    }
    this._shellAtlases?.endFrame(accepted);
    for (const sky of this._skyRecords.values()) {
      if (sky.encodedInFrame) {
        sky.encodedInFrame = false;
        if (accepted) {
          sky.baked = true;
        }
      }
    }
  }

  cancelPending(): void {
    this._pendingAssetsOp?.cancel();
    this._pendingAssetsOp = undefined;
    this._shellAtlases?.cancelPending();
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this.cancelPending();
    this._shellAtlases?.destroy();
    this._shellAtlases = undefined;
    for (const [gen, entry] of this._generations) {
      this._skyRecords.delete(entry.sky.generation);
      this._destroySkyBakeRecord(entry.sky, entry.medium);
      this._generations.delete(gen);
    }
    this._releaseNoiseBakePipelines();
    if (this._skyPipe !== undefined) {
      this._backend.pipelineCompiler.release(this._skyPipe);
      this._skyPipe = undefined;
    }
    if (this._skyModule !== undefined) {
      this._backend.shaderCompiler.release(this._skyModule);
      this._skyModule = undefined;
    }
    if (!this._backend.destroyed) {
      for (const t of this._staticTextures) {
        this._backend.releaseTextureResource(t);
      }
      for (const s of this._staticSamplers) {
        this._backend.releaseSamplerResource(s);
      }
    }
    this._staticTextures = [];
    this._staticSamplers = [];
    this._staticResources = undefined;
    this._staticReady = undefined;
  }

  private _ensureStaticResources(signal: AbortSignal): Promise<CloudStaticResources> {
    if (this._staticResources !== undefined) {
      return Promise.resolve(this._staticResources);
    }
    this._staticReady ??= this._buildStaticResources().catch((error) => {
      this._staticReady = undefined;
      throw error;
    });
    return new Promise<CloudStaticResources>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason ?? new DOMException('Cloud preparation aborted.', 'AbortError'));
        return;
      }
      const onAbort = (): void => {
        reject(signal.reason ?? new DOMException('Cloud preparation aborted.', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this._staticReady!.then(
        (res) => {
          signal.removeEventListener('abort', onAbort);
          resolve(res);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
  }

  private async _buildStaticResources(): Promise<CloudStaticResources> {
    const b = this._backend;
    // Offload 512^2 weather map & 64^2 blue noise CPU generation to Resource Worker.
    const assetsOp = this._resources.generateCloudAssets({
      includeWeatherMap: true,
      includeBlueNoise: true,
    });
    this._pendingAssetsOp = assetsOp;
    let assets: CloudAssetsResult;
    try {
      assets = await assetsOp.promise;
    } finally {
      if (this._pendingAssetsOp === assetsOp) {
        this._pendingAssetsOp = undefined;
      }
    }
    if (this._destroyed) {
      throw new DOMException('Cloud environment destroyed.', 'AbortError');
    }

    try {
    const repeatSampler = b.createSamplerResource({
      label: 'MapZeta cloud repeat linear',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      addressModeW: 'repeat',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
    });
    const clampSampler = b.createSamplerResource({
      label: 'MapZeta cloud clamp linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      addressModeW: 'clamp-to-edge',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
    });
    this._staticSamplers.push(repeatSampler, clampSampler);

    const macroMipDims = cloudNoiseMipDims(CLOUD_NOISE_SIZE);
    const detailMipDims = cloudNoiseMipDims(CLOUD_DETAIL_SIZE);
    const curlMipDims = cloudNoiseMipDims(CLOUD_CURL_SIZE);
    const weatherMipDims = cloudNoiseMipDims(CLOUD_WEATHER_SIZE);

    const macroTex = b.createTextureResource({
      label: 'MapZeta cloud macro noise 128',
      size: [CLOUD_NOISE_SIZE, CLOUD_NOISE_SIZE, CLOUD_NOISE_SIZE],
      mipLevelCount: macroMipDims.length,
      dimension: '3d',
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const detailTex = b.createTextureResource({
      label: 'MapZeta cloud detail noise 64',
      size: [CLOUD_DETAIL_SIZE, CLOUD_DETAIL_SIZE, CLOUD_DETAIL_SIZE],
      mipLevelCount: detailMipDims.length,
      dimension: '3d',
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const curlTex = b.createTextureResource({
      label: 'MapZeta cloud curl noise 128',
      size: [CLOUD_CURL_SIZE, CLOUD_CURL_SIZE],
      mipLevelCount: curlMipDims.length,
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const blueNoiseTex = b.createTextureResource({
      label: 'MapZeta cloud blue noise 64',
      size: [CLOUD_BLUE_NOISE_SIZE, CLOUD_BLUE_NOISE_SIZE],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const weatherMapTex = b.createTextureResource({
      label: 'MapZeta cloud synoptic weather 512',
      size: [CLOUD_WEATHER_SIZE, CLOUD_WEATHER_SIZE],
      mipLevelCount: weatherMipDims.length,
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const growthSlicesTex = b.createTextureResource({
      label: 'MapZeta cloud growth 2D slices 128x3',
      size: [CLOUD_NOISE_SIZE, CLOUD_NOISE_SIZE, 3],
      dimension: '2d',
      mipLevelCount: macroMipDims.length,
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    this._staticTextures.push(macroTex, detailTex, curlTex, blueNoiseTex, weatherMapTex, growthSlicesTex);

    b.device.queue.writeTexture(
      { texture: blueNoiseTex },
      assets.blueNoise!,
      { bytesPerRow: CLOUD_BLUE_NOISE_SIZE * 4, rowsPerImage: CLOUD_BLUE_NOISE_SIZE },
      [CLOUD_BLUE_NOISE_SIZE, CLOUD_BLUE_NOISE_SIZE]
    );
    b.device.queue.writeTexture(
      { texture: weatherMapTex, mipLevel: 0 },
      assets.weatherMap!,
      { bytesPerRow: CLOUD_WEATHER_SIZE * 4, rowsPerImage: CLOUD_WEATHER_SIZE },
      [CLOUD_WEATHER_SIZE, CLOUD_WEATHER_SIZE]
    );

    // Prepare one-time GPU noise bake pipelines & dispatches (executed on first frame's encoder).
    const bakeSource = await createShaderSource({
      id: 'mapzeta/clouds/noiseBake',
      stage: 'compute',
      code: cloudNoiseBakeCode,
      entryPoints: [
        'lcBakeNoise128Main',
        'lcBakeDetail64Main',
        'lcBakeCurl128Main',
        'lcMipDownsample3dMain',
        'lcMipDownsample2dMain',
        'lcBakeGrowthSlicesMain',
      ],
    });
    this._noiseBakeModule = await b.shaderCompiler.acquireModule({ source: bakeSource });
    if (this._destroyed) {
      throw new DOMException('Cloud environment destroyed.', 'AbortError');
    }

    const CS = GPUShaderStage.COMPUTE;
    const [emptyLayout, bake3dLayout, bakeCurlLayout, mip3dLayout, mip2dLayout, growthSliceLayout] = await Promise.all([
      b.bindGroupLayouts.getOrCreate({ entries: [] }),
      b.bindGroupLayouts.getOrCreate({
        entries: [{ binding: 0, visibility: CS, storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' } }],
      }),
      b.bindGroupLayouts.getOrCreate({
        entries: [{ binding: 2, visibility: CS, storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' } }],
      }),
      b.bindGroupLayouts.getOrCreate({
        entries: [
          { binding: 0, visibility: CS, storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' } },
          { binding: 1, visibility: CS, texture: { sampleType: 'float', viewDimension: '3d' } },
        ],
      }),
      b.bindGroupLayouts.getOrCreate({
        entries: [
          { binding: 2, visibility: CS, storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' } },
          { binding: 3, visibility: CS, texture: { sampleType: 'float', viewDimension: '2d' } },
        ],
      }),
      b.bindGroupLayouts.getOrCreate({
        entries: [
          { binding: 1, visibility: CS, texture: { sampleType: 'float', viewDimension: '3d' } },
          { binding: 4, visibility: CS, storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d-array' } },
        ],
      }),
    ]);

    const makeBakePipe = async (
      entryPoint: string,
      layoutRec: typeof bake3dLayout
    ): Promise<GPUComputePipeline> => {
      const pl = await b.pipelineLayouts.getOrCreate([layoutRec, emptyLayout, emptyLayout, emptyLayout]);
      const handle = await b.pipelineCompiler.acquireCompute({
        layout: pl,
        compute: { module: this._noiseBakeModule!, entryPoint },
      });
      this._noiseBakePipelines.push(handle);
      return handle.pipeline!;
    };

    const [macroPipe, detailPipe, curlPipe, mip3dPipe, mip2dPipe, growthSlicePipe] = await Promise.all([
      makeBakePipe('lcBakeNoise128Main', bake3dLayout),
      makeBakePipe('lcBakeDetail64Main', bake3dLayout),
      makeBakePipe('lcBakeCurl128Main', bakeCurlLayout),
      makeBakePipe('lcMipDownsample3dMain', mip3dLayout),
      makeBakePipe('lcMipDownsample2dMain', mip2dLayout),
      makeBakePipe('lcBakeGrowthSlicesMain', growthSliceLayout),
    ]);
    if (this._destroyed) {
      throw new DOMException('Cloud environment destroyed.', 'AbortError');
    }

    const dispatches: NoiseBakeDispatch[] = [];
    const queue3d = async (
      tex: GPUTexture,
      dims: readonly number[],
      pipe: GPUComputePipeline,
      tag: string
    ): Promise<void> => {
      const views = dims.map((_, level) =>
        b.createTextureView(tex, { dimension: '3d', baseMipLevel: level, mipLevelCount: 1 })
      );
      const baseGroup = await b.bindGroups.getOrCreate({
        layout: bake3dLayout,
        bindings: [{ binding: 0, resource: b.resources.get(views[0]!) }],
      });
      this._noiseBakeGroups.push(baseGroup);
      const wg0 = Math.ceil(dims[0]! / 4);
      dispatches.push({ label: `MapZeta cloud bake ${tag} base`, pipeline: pipe, group: baseGroup.bindGroup!, wx: wg0, wy: wg0, wz: wg0 });
      for (let level = 1; level < dims.length; level++) {
        const mipGroup = await b.bindGroups.getOrCreate({
          layout: mip3dLayout,
          bindings: [
            { binding: 0, resource: b.resources.get(views[level]!) },
            { binding: 1, resource: b.resources.get(views[level - 1]!) },
          ],
        });
        this._noiseBakeGroups.push(mipGroup);
        const wg = Math.max(1, Math.ceil(dims[level]! / 4));
        dispatches.push({ label: `MapZeta cloud bake ${tag} mip${level}`, pipeline: mip3dPipe, group: mipGroup.bindGroup!, wx: wg, wy: wg, wz: wg });
      }
    };

    await queue3d(macroTex, macroMipDims, macroPipe, 'Macro128');
    const growthSlicesView = b.createTextureView(growthSlicesTex, { dimension: '2d-array' });
    for (let level = 0; level < macroMipDims.length; level++) {
      const macroMipView = b.createTextureView(macroTex, { dimension: '3d', baseMipLevel: level, mipLevelCount: 1 });
      const growthMipView = b.createTextureView(growthSlicesTex, { dimension: '2d-array', baseMipLevel: level, mipLevelCount: 1 });
      const growthGroup = await b.bindGroups.getOrCreate({
        layout: growthSliceLayout,
        bindings: [
          { binding: 1, resource: b.resources.get(macroMipView) },
          { binding: 4, resource: b.resources.get(growthMipView) },
        ],
      });
      this._noiseBakeGroups.push(growthGroup);
      const gwg = Math.max(1, Math.ceil(macroMipDims[level]! / 8));
      dispatches.push({
        label: `MapZeta cloud bake GrowthSlices mip${level}`,
        pipeline: growthSlicePipe,
        group: growthGroup.bindGroup!,
        wx: gwg,
        wy: gwg,
        wz: 3,
      });
    }
    await queue3d(detailTex, detailMipDims, detailPipe, 'Detail64');

    const curlViews = curlMipDims.map((_, level) =>
      b.createTextureView(curlTex, { dimension: '2d', baseMipLevel: level, mipLevelCount: 1 })
    );
    const curlBaseGroup = await b.bindGroups.getOrCreate({
      layout: bakeCurlLayout,
      bindings: [{ binding: 2, resource: b.resources.get(curlViews[0]!) }],
    });
    this._noiseBakeGroups.push(curlBaseGroup);
    const cwg0 = Math.ceil(CLOUD_CURL_SIZE / 8);
    dispatches.push({ label: 'MapZeta cloud bake Curl128 base', pipeline: curlPipe, group: curlBaseGroup.bindGroup!, wx: cwg0, wy: cwg0, wz: 1 });
    for (let level = 1; level < curlMipDims.length; level++) {
      const mipGroup = await b.bindGroups.getOrCreate({
        layout: mip2dLayout,
        bindings: [
          { binding: 2, resource: b.resources.get(curlViews[level]!) },
          { binding: 3, resource: b.resources.get(curlViews[level - 1]!) },
        ],
      });
      this._noiseBakeGroups.push(mipGroup);
      const wg = Math.max(1, Math.ceil(curlMipDims[level]! / 8));
      dispatches.push({ label: `MapZeta cloud bake Curl128 mip${level}`, pipeline: mip2dPipe, group: mipGroup.bindGroup!, wx: wg, wy: wg, wz: 1 });
    }
    const weatherViews = weatherMipDims.map((_, level) =>
      b.createTextureView(weatherMapTex, { dimension: '2d', baseMipLevel: level, mipLevelCount: 1 })
    );
    for (let level = 1; level < weatherMipDims.length; level++) {
      const mipGroup = await b.bindGroups.getOrCreate({
        layout: mip2dLayout,
        bindings: [
          { binding: 2, resource: b.resources.get(weatherViews[level]!) },
          { binding: 3, resource: b.resources.get(weatherViews[level - 1]!) },
        ],
      });
      this._noiseBakeGroups.push(mipGroup);
      const wg = Math.max(1, Math.ceil(weatherMipDims[level]! / 8));
      dispatches.push({ label: `MapZeta cloud bake Weather512 mip${level}`, pipeline: mip2dPipe, group: mipGroup.bindGroup!, wx: wg, wy: wg, wz: 1 });
    }
    if (this._destroyed) {
      throw new DOMException('Cloud environment destroyed.', 'AbortError');
    }
    this._noiseBakeDispatches = dispatches;
    this._shellAtlases ??= new CloudShellAtlasManager(b, this._resources);

    const result: CloudStaticResources = Object.freeze({
      repeatSampler,
      clampSampler,
      noiseView: b.createTextureView(macroTex, { dimension: '3d' }),
      detailView: b.createTextureView(detailTex, { dimension: '3d' }),
      curlView: b.createTextureView(curlTex, { dimension: '2d' }),
      blueNoiseView: b.createTextureView(blueNoiseTex, { dimension: '2d' }),
      weatherMapView: b.createTextureView(weatherMapTex, { dimension: '2d' }),
      growthSlicesView,
      shellAtlasArrayView: this._shellAtlases.arrayView,
    });
    this._staticResources = result;
    return result;
    } catch (error) {
      this._shellAtlases?.destroy();
      this._shellAtlases = undefined;
      this._releaseNoiseBakePipelines();
      if (!b.destroyed) {
        for (const t of this._staticTextures) {
          b.releaseTextureResource(t);
        }
        for (const s of this._staticSamplers) {
          b.releaseSamplerResource(s);
        }
      }
      this._staticTextures = [];
      this._staticSamplers = [];
      this._staticResources = undefined;
      throw error;
    }
  }

  private _ensureSkyPipeline(signal: AbortSignal): Promise<void> {
    if (this._skyPipe !== undefined) {
      return Promise.resolve();
    }
    this._skyPipeReady ??= this._buildSkyPipeline().catch((error) => {
      this._skyPipeReady = undefined;
      throw error;
    });
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason ?? new DOMException('Cloud preparation aborted.', 'AbortError'));
        return;
      }
      const onAbort = (): void => {
        reject(signal.reason ?? new DOMException('Cloud preparation aborted.', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this._skyPipeReady!.then(
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
  }

  private async _buildSkyPipeline(): Promise<void> {
    const b = this._backend;
    const CS = GPUShaderStage.COMPUTE;
    const [emptyLayout, uboLayout, matLayout] = await Promise.all([
      b.bindGroupLayouts.getOrCreate({ entries: [] }),
      b.bindGroupLayouts.getOrCreate({
        entries: [{ binding: 0, visibility: CS, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 512 } }],
      }),
      b.bindGroupLayouts.getOrCreate({
        entries: [
          { binding: 0, visibility: CS, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 1, visibility: CS, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 2, visibility: CS, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
        ],
      }),
    ]);
    const code = atmosphereMediumCode + '\n' + cloudAtmoMediumCode + '\n' + cloudSkyIrradianceCode;
    const source = await createShaderSource({
      id: 'mapzeta/clouds/skyIrradiance',
      stage: 'compute',
      code,
      entryPoints: ['cloudSkyIrradianceMain'],
    });
    const skyModule = await b.shaderCompiler.acquireModule({ source });
    if (this._destroyed) {
      b.shaderCompiler.release(skyModule);
      throw new DOMException('Cloud environment destroyed.', 'AbortError');
    }
    const pl = await b.pipelineLayouts.getOrCreate([emptyLayout, uboLayout, matLayout, emptyLayout]);
    const skyPipe = await b.pipelineCompiler.acquireCompute({
      layout: pl,
      compute: { module: skyModule, entryPoint: 'cloudSkyIrradianceMain' },
    });
    if (this._destroyed) {
      b.pipelineCompiler.release(skyPipe);
      b.shaderCompiler.release(skyModule);
      throw new DOMException('Cloud environment destroyed.', 'AbortError');
    }
    this._skyModule = skyModule;
    this._skyPipe = skyPipe;
    this._skyEmptyLayout = emptyLayout;
    this._skyUboLayout = uboLayout;
    this._skyMatLayout = matLayout;
  }

  private async _createSkyBakeRecord(lease: AtmosphereMediumLease, signal: AbortSignal): Promise<SkyBakeRecord> {
    const b = this._backend;
    const km = lease.resolved.km;
    const bytes = new Float32Array((SKY_IRR_ROWS * SKY_UBO_STRIDE) / 4);
    for (let row = 0; row < SKY_IRR_ROWS; row++) {
      const o = (row * SKY_UBO_STRIDE) / 4;
      bytes.set([km.bottomRadius, km.bottomRadius + km.atmosphereHeight, km.rayleighScaleHeight, km.mieScaleHeight], o + 0);
      bytes.set([...km.rayleighScattering, km.mieAnisotropy], o + 4);
      bytes.set([...km.mieScattering, 0], o + 8);
      bytes.set([...km.mieExtinction, 0], o + 12);
      bytes.set([...km.absorptionExtinction, 0], o + 16);
      bytes.set([km.ozoneLowerHeight, km.ozonePeakHeight, km.ozoneUpperHeight, 0], o + 20);
      bytes.set([...km.groundAlbedo, 0], o + 24);
      bytes.set([0, 0, km.bottomRadius, 0], o + 28);
      bytes.set([0.001, 0.001, 0.001, 1], o + 32);
      bytes.set([0, 0, 1, 0], o + 36);
      bytes.set([1, 0, 0, 0], o + 40);
      bytes.set([0, 1, 0, 0], o + 44);
      bytes.set([row, 0, 0, 0], o + 68);
    }

    const ubo = b.createBufferResource({
      label: `MapZeta cloud skyIrradiance uniforms gen${lease.generation}`,
      size: bytes.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    b.device.queue.writeBuffer(ubo, 0, bytes);

    const texture = b.createTextureResource({
      label: `MapZeta cloud skyIrradiance gen${lease.generation}`,
      size: [SKY_IRR_WIDTH, SKY_IRR_HEIGHT],
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    const view = b.createTextureView(texture, { dimension: '2d' });

    try {
      const [emptyGroup, uboGroup, matGroup] = await Promise.all([
        b.bindGroups.getOrCreate({ layout: this._skyEmptyLayout!, bindings: [] }),
        b.bindGroups.getOrCreate({
          layout: this._skyUboLayout!,
          bindings: [{ binding: 0, resource: b.resources.get(ubo), staticOffset: 0, staticSize: 512 }],
        }),
        b.bindGroups.getOrCreate({
          layout: this._skyMatLayout!,
          bindings: [
            { binding: 0, resource: b.resources.get(lease.transmittance.view) },
            { binding: 1, resource: b.resources.get(lease.multipleScattering.view) },
            { binding: 2, resource: b.resources.get(view) },
          ],
        }),
      ]);
      signal.throwIfAborted();
      return {
        generation: lease.generation,
        lease,
        texture,
        view,
        ubo,
        uboGroup,
        matGroup,
        emptyGroup,
        baked: false,
        encodedInFrame: false,
        references: 1,
      };
    } catch (error) {
      if (!b.destroyed) {
        b.releaseTextureResource(texture);
        b.releaseBufferResource(ubo);
      }
      throw error;
    }
  }

  private _destroySkyBakeRecord(sky: SkyBakeRecord, medium: AtmosphereMedium): void {
    const b = this._backend;
    for (const g of [sky.emptyGroup, sky.uboGroup, sky.matGroup]) {
      b.bindGroups.release(g);
      if (b.bindGroups.getReferenceCount(g.key) === 0) {
        b.bindGroups.invalidate(g.key);
      }
    }
    if (!b.destroyed) {
      b.releaseTextureResource(sky.texture);
      b.releaseBufferResource(sky.ubo);
    }
    medium.releaseLease(sky.lease);
  }

  private _releaseNoiseBakePipelines(): void {
    const b = this._backend;
    for (const g of this._noiseBakeGroups) {
      b.bindGroups.release(g);
      if (b.bindGroups.getReferenceCount(g.key) === 0) {
        b.bindGroups.invalidate(g.key);
      }
    }
    this._noiseBakeGroups = [];
    for (const p of this._noiseBakePipelines) {
      b.pipelineCompiler.release(p);
    }
    this._noiseBakePipelines = [];
    if (this._noiseBakeModule !== undefined) {
      b.shaderCompiler.release(this._noiseBakeModule);
      this._noiseBakeModule = undefined;
    }
    this._noiseBakeDispatches = [];
  }
}
