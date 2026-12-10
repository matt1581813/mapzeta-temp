import { cloudAtmosphereSamplingCode } from './CloudAtmosphereInputs.js';
const weatherAtmosphereCode = cloudAtmosphereSamplingCode
  .replace('@group(1) @binding(0) var<uniform> atmosphere:', '@group(1) @binding(1) var<uniform> atmosphere:')
  .replace('@group(2) @binding(0) var cloudAirT:', '@group(2) @binding(14) var cloudAirT:')
  .replace('@group(2) @binding(1) var cloudAirMS:', '@group(2) @binding(16) var cloudAirMS:')
  .replace('@group(2) @binding(2) var cloudSkyIrradiance:', '@group(2) @binding(15) var cloudSkyIrradiance:');
import weatherField from '../../weather/shaders/weatherField.wgsl';
import distantWeather from '../../weather/shaders/weatherDistantView.wgsl';
import nearWeather from '../../weather/shaders/weatherNearView.wgsl';
import weatherRepair from '../../weather/shaders/weatherTemporalRepair.wgsl';
import weatherRayField from '../../weather/shaders/weatherRayField.wgsl';
import weatherView from '../../weather/shaders/weatherCloudView.wgsl';
import weatherSampling from '../../weather/shaders/weatherContextSampling.wgsl';
import cachedTargets from '../../weather/shaders/weatherCachedTargets.wgsl';
import { solarStudentShader } from '../../weather/WeatherLightingCachePass.js';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { SceneDepthSnapshot } from '../../../pipeline/contracts/SceneDepth.js';
import type { SceneColorSnapshot } from '../../../gpu/SceneColorTarget.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import { planetCloudViewCode, selectCloudFieldShaders } from './CloudShaderSource.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import { releaseCloudBindings, shouldPreparePlanetParcel, type CloudPassResources } from './CloudPassResources.js';
import depthCode from '../../../gpu/shaderLibrary/sceneDepthReconstruction.wgsl';
import intersections from './shaders/cloudRayIntersections.wgsl';
import geometry from './shaders/cloudSceneGeometry.wgsl';
import entry from './shaders/cloudView.wgsl';
import bayerEntry from './shaders/cloudBayerView.wgsl';
import repairEntry from './shaders/cloudTemporalRepair.wgsl';
import { cloudTemporalOffset, cloudTemporalNoiseSlice } from './CloudBayerSampling.js';
import { SCENE_COLOR_SCALE } from '../../../../shared/color/SceneColorEncoding.js';
import { CLOUD_MAX_RAY_DISTANCE } from './CloudRayLimits.js';

export interface CloudViewOptions {
  readonly source: SceneColorSnapshot;
  readonly coverage: SceneColorSnapshot;
  readonly depth: SceneDepthSnapshot;
  readonly signal?: AbortSignal;
  readonly distantWeather?: GPUTextureView;
  /** Private preparation choice. Layer mode borrows full-extent rgba32float color and r32float front outputs at encode. */
  readonly output?: 'composite' | 'layer';
  /** Private fixed preparation choice; temporal modes store unexposed cloud radiance. */
  readonly sampling?: 'full' | 'bayer' | 'repair' | 'distant';
}
type Attachment = Omit<GPURenderPassColorAttachment, 'view'> & { view: GPUTextureView | undefined };
export const WEATHER_RAY_PARTITIONS = 8;
export const WEATHER_ANGULAR_SIDE = 8;

export function weatherDistantStride(height: number): number {
  // Preserve the apparent cloud-lobe scale as the physical presentation size changes.
  return 4 * Math.max(2, Math.round(height / 240));
}

/** Extent-specific readers and photometry borrow Scene density, sky and shadows. */
export class CloudViewPass {
  readonly width: number;
  readonly height: number;
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly output: 'composite' | 'layer';
  readonly sampling: 'full' | 'bayer' | 'repair' | 'distant';
  private _samplingUniform: GPUBuffer | undefined;
  private readonly _samplingData = new Float32Array(8);
  private readonly _modules: ShaderModuleHandle[] = [];
  private readonly _groups: BindGroupRecord[] = [];
  private _frameGroup: BindGroupRecord | undefined;
  private _pipeline: PipelineHandle<GPURenderPipeline> | undefined;
  private _planetPipeline: PipelineHandle<GPURenderPipeline> | undefined;
  private readonly _planetModules: ShaderModuleHandle[] = [];
  private _planetImages: BindGroupRecord | undefined;
  private _legacyPipeline: PipelineHandle<GPURenderPipeline> | undefined;
  private readonly _legacyModules: ShaderModuleHandle[] = [];
  private _legacyImagesGroup: BindGroupRecord | undefined;
  private _uniform: GPUBuffer | undefined;
  private _empty: GPUBindGroup | undefined;
  private readonly _data = new Float32Array(40);
  private _dirty = true;
  private _view = -1;
  private _projection = -1;
  private _scale: number | undefined;
  private _destroyed = false;
  private readonly _attachment: Attachment = {
    view: undefined,
    loadOp: 'clear',
    storeOp: 'store',
    clearValue: { r: 0, g: 0, b: 0, a: 0 },
  };
  private readonly _frontAttachment: Attachment = {
    view: undefined,
    loadOp: 'clear',
    storeOp: 'store',
    clearValue: { r: -1, g: 0, b: 0, a: 0 },
  };
  private readonly _guideAttachment: Attachment = {
    view: undefined,
    loadOp: 'clear',
    storeOp: 'store',
    clearValue: { r: -1, g: 0, b: 0, a: 0 },
  };
  private readonly _momentsAttachment: Attachment | undefined;
  private readonly _pass: GPURenderPassDescriptor;
  private readonly _fragmentEntry: string;
  private constructor(
    private readonly _resources: CloudPassResources,
    readonly inputs: CloudViewOptions,
    private readonly _atlas: GPUTextureView,
    private readonly _frameActive: () => boolean
  ) {
    this.width = inputs.source.width;
    this.height = inputs.source.height;
    this.output = inputs.output ?? 'composite';
    this._data[32] = this.width;
    this._data[33] = this.height;
    this._data[39] = weatherDistantStride(this.height);
    this._data[35] = inputs.sampling === 'distant' ? WEATHER_RAY_PARTITIONS : CLOUD_MAX_RAY_DISTANCE;
    this.sampling = inputs.sampling ?? 'full';
    const scale =
      this.sampling === 'distant' ? weatherDistantStride(this.height) : this.sampling === 'bayer' ? 4 : 1;
    this.outputWidth = Math.ceil(this.width / scale);
    this.outputHeight =
      Math.ceil(this.height / scale) * (this.sampling === 'distant' ? WEATHER_RAY_PARTITIONS : 1);
    if (this.sampling === 'repair' && _resources.weather?.quality === 'realtime') {
      this._momentsAttachment = { view: undefined, loadOp: 'load', storeOp: 'store' };
    }
    this._fragmentEntry =
      this.sampling === 'distant'
        ? 'distantWeatherFragment'
        : inputs.distantWeather
          ? 'nearWeatherFragment'
          : this.sampling === 'bayer'
            ? 'cloudBayerLayerFragmentMain'
            : this.sampling === 'repair'
              ? this._momentsAttachment
                ? 'weatherRepairFragment'
                : 'cloudTemporalRepairFragmentMain'
              : this.output === 'layer'
                ? 'cloudLayerFragmentMain'
                : 'cloudFragmentMain';
    if (this.sampling !== 'full') {
      this._scale = SCENE_COLOR_SCALE;
      this._data[36] = SCENE_COLOR_SCALE;
    }
    if (this.sampling === 'repair') {
      // Only repaired target rays overwrite resolve; every discarded pixel keeps its prior signal.
      this._attachment.loadOp = this._frontAttachment.loadOp = this._guideAttachment.loadOp = 'load';
    }
    this._pass = {
      label:
        this.sampling === 'distant'
          ? 'Weather distant ray integration'
          : this.sampling === 'repair'
            ? 'Cloud temporal target-ray repair'
            : 'Cloud hdr-before-temporal',
      colorAttachments: (this.sampling === 'distant'
        ? [this._attachment, this._frontAttachment]
        : this._momentsAttachment
          ? [this._attachment, this._frontAttachment, this._guideAttachment, this._momentsAttachment]
          : this.sampling !== 'full'
            ? [this._attachment, this._frontAttachment, this._guideAttachment]
            : this.output === 'layer'
              ? [this._attachment, this._frontAttachment]
              : [this._attachment]) as GPURenderPassColorAttachment[],
    };
  }
  static async create(
    resources: CloudPassResources,
    inputs: CloudViewOptions,
    atlas: GPUTextureView,
    frameActive: () => boolean
  ): Promise<CloudViewPass> {
    const s = inputs.source;
    const c = inputs.coverage;
    const d = inputs.depth;
    const b = resources.backend;
    if (inputs.sampling !== undefined && inputs.sampling !== 'full' && inputs.output !== 'layer') {
      throw new TypeError('Cloud temporal sampling requires independent layer output.');
    }
    if (
      s.format !== 'rgba32float' ||
      s.width !== c.width ||
      s.height !== c.height ||
      s.width !== d.width ||
      s.height !== d.height ||
      s.deviceGeneration !== b.deviceGeneration ||
      c.deviceGeneration !== b.deviceGeneration ||
      d.deviceGeneration !== b.deviceGeneration
    ) {
      throw new TypeError(
        'Cloud View requires same-device,matching-extent FP32 commonHDR,opaque coverage and Reverse-Z depth.'
      );
    }
    const owner = new CloudViewPass(resources, inputs, atlas, frameActive);
    try {
      await owner._prepare();
      return owner;
    } catch (error) {
      owner.destroy();
      throw error;
    }
  }
  /** Configuration-boundary storage multiplier,already SCENE_COLOR_SCALE times
   * prepared exposure. A pending View cannot overwrite an old View's value.
   */
  setPreparedColorScale(multiplier: number): void {
    if (this.sampling !== 'full' && multiplier !== SCENE_COLOR_SCALE) {
      throw new RangeError('Private cloud history uses fixed SCENE_COLOR_SCALE.');
    }
    if (!Number.isFinite(multiplier) || multiplier < 0) {
      throw new RangeError('Cloud prepared color multiplier must be finite and nonnegative.');
    }
    if (this._frameActive()) {
      throw new Error('Cloud color scale changes belong between Scene transactions.');
    }
    if (this._scale === multiplier) {
      return;
    }
    this._scale = multiplier;
    this._data[36] = multiplier;
    this._dirty = true;
  }
  /** Upload the accepted-history owner's current phase before its prepared temporal pass.
   * @param phase Accepted-frame count, advancing only after actual submission.
   * @returns No value; writes the phase and raster displacement to the prepared sampling binding.
   * The private consumer holds a factory-prepared temporal token; its fixed mode is not rechecked per frame.
   */
  setTemporalPhase(phase: number, distantSlot = 0, gridSpacing = 1, jitter?: Float64Array): void {
    const offset = cloudTemporalOffset(phase);
    this._samplingData[0] = offset[0];
    this._samplingData[1] = offset[1];
    this._samplingData[2] = cloudTemporalNoiseSlice(phase);
    this._samplingData[3] = gridSpacing;
    this._samplingData[4] = (jitter?.[0] ?? 0) * this.width;
    this._samplingData[5] = (jitter?.[1] ?? 0) * this.height;
    if (this.sampling === 'distant') {
      const pitch = this._data[39]! / WEATHER_ANGULAR_SIDE;
      this._samplingData[0] = ((distantSlot % WEATHER_ANGULAR_SIDE) + 0.5) * pitch - 0.5;
      this._samplingData[1] = (Math.floor(distantSlot / WEATHER_ANGULAR_SIDE) + 0.5) * pitch - 0.5;
    }
    this._resources.backend.device.queue.writeBuffer(this._samplingUniform!, 0, this._samplingData);
  }
  /** Borrow caller-owned output views for this encoding only.
   * 修改信息：Codex，2026-11-13 — add a preparation-selected independent cloud MRT while retaining the default full composite.
   * @param encoder Existing Scene transaction encoder.
   * @param output Same-extent rgba32float composite or independent cloud color, as prepared.
   * @param view Current actual Camera frame loan.
   * @param front Same-extent r32float mapped-metre representative front, required by a layer token; absent on composite tokens.
   * @param guide Low r32float truncatedLimit for Bayer, or full rg8unorm complete/confidence for repair.
   * @param moments Full-resolution variance history to clear on repaired realtime weather rays.
   * @returns No value;both output loans clear on every native encoding exit.
   * @throws Error from retired/unscaled ownership or actual native encoding.
   */
  encode(
    encoder: GPUCommandEncoder,
    output: GPUTextureView,
    view: FrameView,
    front?: GPUTextureView,
    guide?: GPUTextureView,
    moments?: GPUTextureView
  ): void {
    if (this._destroyed || this._scale === undefined) {
      throw new Error('Cloud View is retired or has no prepared color scale.');
    }
    if (this._view !== view.viewRevision || this._projection !== view.projectionRevision) {
      for (let i = 0; i < 16; i++) {
        this._data[i] = view.inverseProjection[i]!;
        this._data[i + 16] = view.inverseViewMatrix[i]!;
      }
      this._data[28] = this._data[29] = this._data[30] = 0;
      this._data[34] = view.depthConvention === 'reverse-z-finite-orthographic' ? 1 : 0;
      const footprint = Math.max(
        (Math.abs(view.inverseProjection[0]!) * 2) / this.width,
        (Math.abs(view.inverseProjection[5]!) * 2) / this.height
      );
      this._data[37] = this._data[38] = footprint;
      this._view = view.viewRevision;
      this._projection = view.projectionRevision;
      this._dirty = true;
    }
    if (this._dirty) {
      this._resources.backend.device.queue.writeBuffer(this._uniform!, 0, this._data);
      this._dirty = false;
    }
    this._attachment.view = output;
    this._frontAttachment.view = front;
    this._guideAttachment.view = guide;
    if (this._momentsAttachment) {
      this._momentsAttachment.view = moments;
    }
    try {
      const pass = encoder.beginRenderPass(this._pass);
      try {
        const planet = this._planetPipeline && this._resources.isPlanetCloudActive();
        const legacy = this._legacyPipeline !== undefined && !this._resources.isRegionalSeaViewActive();
        pass.setPipeline(
          (planet ? this._planetPipeline : legacy ? this._legacyPipeline : this._pipeline)!.pipeline!
        );
        pass.setBindGroup(0, this._empty!);
        pass.setBindGroup(1, this._resources.normalNumbers.bindGroup!);
        pass.setBindGroup(
          2,
          (planet ? this._planetImages : legacy ? this._legacyImagesGroup : this._groups[0])!.bindGroup!
        );
        pass.setBindGroup(3, this._frameGroup!.bindGroup!);
        pass.draw(3);
      } finally {
        pass.end();
      }
    } finally {
      this._attachment.view = undefined;
      this._frontAttachment.view = undefined;
      this._guideAttachment.view = undefined;
      if (this._momentsAttachment) {
        this._momentsAttachment.view = undefined;
      }
    }
  }
  destroy(): void {
    this._destroyed = true;
    this._attachment.view = undefined;
    this._frontAttachment.view = undefined;
    this._guideAttachment.view = undefined;
    const b = this._resources.backend;
    releaseCloudBindings(b, this._groups);
    if (this._pipeline) {
      b.pipelineCompiler.release(this._pipeline);
      this._pipeline = undefined;
    }
    for (const module of this._modules) {
      b.shaderCompiler.release(module);
    }
    this._modules.length = 0;
    if (this._planetPipeline) {
      b.pipelineCompiler.release(this._planetPipeline);
      this._planetPipeline = undefined;
    }
    for (const module of this._planetModules) {
      b.shaderCompiler.release(module);
    }
    this._planetModules.length = 0;
    if (this._planetImages) {
      releaseCloudBindings(b, [this._planetImages]);
      this._planetImages = undefined;
    }
    if (this._legacyPipeline) {
      b.pipelineCompiler.release(this._legacyPipeline);
      this._legacyPipeline = undefined;
    }
    for (const module of this._legacyModules) {
      b.shaderCompiler.release(module);
    }
    this._legacyModules.length = 0;
    if (this._legacyImagesGroup !== undefined) {
      releaseCloudBindings(b, [this._legacyImagesGroup]);
      this._legacyImagesGroup = undefined;
    }
    if (this._uniform && !b.destroyed) {
      b.releaseBufferResource(this._uniform);
    }
    this._uniform = undefined;
    this._empty = undefined;
    if (this._samplingUniform && !b.destroyed) {
      b.releaseBufferResource(this._samplingUniform);
    }
    this._samplingUniform = undefined;
  }
  private _check(): void {
    this._resources.check(this.inputs.signal);
    if (this._destroyed) {
      throw new Error('Cloud View preparation retired.');
    }
  }
  private async _prepare(): Promise<void> {
    const r = this._resources;
    const b = r.backend;
    const empty = await b.bindGroupLayouts.getOrCreate({ entries: [] });
    this._check();
    const frameEntries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: 2, buffer: { type: 'uniform', minBindingSize: 144 } },
      { binding: 1, visibility: 2, buffer: { type: 'uniform', minBindingSize: 640 } },
      { binding: 2, visibility: 2, buffer: { type: 'uniform', minBindingSize: 160 } },
    ];
    if (this.sampling !== 'full') {
      frameEntries.push({
        binding: 3,
        visibility: 2,
        buffer: { type: 'uniform', minBindingSize: this._samplingData.byteLength },
      });
    }
    const frame = await b.bindGroupLayouts.getOrCreate({
      entries: r.weather ? frameEntries.filter((e) => e.binding !== 1) : frameEntries,
    });
    this._check();
    const regionalSea = r.textures.hasRegionalSea;
    // 同一张云图可切换单通道和 RGBA。新模式的主采样与补算都就绪后，环境才切换画面。
    if (r.planetOnly !== true) {
      this._pipeline = await this._prepareVariant(empty, frame, regionalSea, this._modules);
      this._check();
    }
    if (shouldPreparePlanetParcel(r)) {
      this._planetPipeline = await this._prepareVariant(empty, frame, false, this._planetModules);
      this._check();
    }
    if (r.planetOnly !== true && regionalSea && !r.weather) {
      this._legacyPipeline = await this._prepareVariant(empty, frame, false, this._legacyModules);
      this._check();
    }
    this._empty =
      r.weather?.state.group.bindGroup ?? (await b.createBindGroup({ layout: empty.layout, entries: [] }));
    this._check();
    this._uniform = b.createBufferResource({
      label: 'Cloud View projection/photometry',
      size: 160,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const frameBuffers = [r.coordinates, r.shadow, this._uniform];
    if (this.sampling !== 'full') {
      this._samplingUniform = b.createBufferResource({
        label: 'Cloud temporal sampling phase',
        size: this._samplingData.byteLength,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      frameBuffers.push(this._samplingUniform);
    }
    this._frameGroup = await b.bindGroups.getOrCreate({
      layout: frame,
      bindings: frameBuffers.flatMap((buffer, binding) =>
        r.weather && binding === 1 ? [] : [{ binding, resource: b.resources.get(buffer) }]
      ),
    });
    this._groups.push(this._frameGroup);
    this._check();
  }

  /** Each variant has fixed binding dimensions and a separate native program identity. */
  private async _prepareVariant(
    empty: BindGroupLayoutRecord,
    frame: BindGroupLayoutRecord,
    regionalSea: boolean,
    modules: ShaderModuleHandle[]
  ): Promise<PipelineHandle<GPURenderPipeline>> {
    const r = this._resources;
    const b = r.backend;
    const cyclone = r.textures.hasCycloneVolume;
    const planet = modules === this._planetModules;
    const field = selectCloudFieldShaders(regionalSea, cyclone);
    const variant = planet ? 'planet-parcel' : (r.weather?.quality ?? field.id);
    const neural =
      r.weather?.quality === 'reference'
        ? solarStudentShader +
          '\nfn weatherTargets(p:vec3f,h:f32,m:WeatherSample)->LightingTargets{return studentLightingTargets(p,h,m.medium);}'
        : weatherSampling + '\n' + cachedTargets;
    const code =
      r.weather === undefined
        ? [
            planet ? planetCloudViewCode : field.view,
            planet ? '' : intersections,
            geometry,
            depthCode,
            entry,
            this.sampling !== 'full' ? bayerEntry : '',
            this.sampling === 'repair' ? repairEntry : '',
          ].join('\n')
        : [
            weatherField,
            neural,
            depthCode,
            weatherAtmosphereCode,
            'const WEATHER_REFERENCE = ' + (r.weather.quality === 'reference') + ';',
            weatherRayField,
            weatherView,
            this.sampling !== 'full' ? bayerEntry : '',
            this.sampling === 'distant' || this.inputs.distantWeather ? distantWeather : '',
            this.inputs.distantWeather ? nearWeather : '',
            this.sampling === 'repair' ? (this._momentsAttachment ? weatherRepair : repairEntry) : '',
          ].join('\n');
    this._check();
    for (const stage of ['vertex', 'fragment'] as const) {
      const source = await createShaderSource({
        id: 'mapzeta/cloud/view/' + variant + '/' + stage,
        stage,
        code,
        entryPoints: [stage === 'vertex' ? 'cloudVertexMain' : this._fragmentEntry],
      });
      this._check();
      modules.push(await b.shaderCompiler.acquireModule({ source }));
      this._check();
    }
    let images: BindGroupLayoutRecord;
    let group: BindGroupRecord;
    if (r.weather !== undefined) {
      const prepared = await r.weather.viewImages(
        this.inputs.source.view,
        this.inputs.coverage.view,
        this.inputs.depth.view,
        r.atmosphere,
        this.inputs.distantWeather
      );
      images = prepared.layout;
      group = prepared.group;
    } else {
      const entries: GPUBindGroupLayoutEntry[] = [
        { binding: 0, visibility: 2, sampler: { type: 'filtering' } },
        { binding: 1, visibility: 2, sampler: { type: 'non-filtering' } },
      ];
      for (let binding = 2; binding <= 12; binding++) {
        entries.push({
          binding,
          visibility: 2,
          texture: {
            sampleType: binding >= 7 ? 'unfilterable-float' : 'float',
            viewDimension: (regionalSea && binding <= 3) || [4, 5, 6, 10].includes(binding) ? '3d' : '2d',
          },
        });
      }
      entries.push(
        { binding: 13, visibility: 2, texture: { sampleType: 'depth', viewDimension: '2d' } },
        { binding: 14, visibility: 2, texture: { sampleType: 'float', viewDimension: '2d' } },
        { binding: 15, visibility: 2, sampler: { type: 'filtering' } },
        { binding: 16, visibility: 2, texture: { sampleType: 'float', viewDimension: '2d' } },
        {
          binding: 17,
          visibility: 2,
          texture: { sampleType: 'float', viewDimension: regionalSea && !cyclone ? '2d' : '3d' },
        }
      );
      if (regionalSea) {
        entries.push(
          { binding: 18, visibility: 2, texture: { sampleType: 'float', viewDimension: '3d' } },
          { binding: 19, visibility: 2, sampler: { type: 'filtering' } }
        );
      }
      const imageEntries = planet
        ? entries.filter((e) => [0, 2, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 15, 17].includes(e.binding))
        : entries;
      images = await b.bindGroupLayouts.getOrCreate({ entries: imageEntries });
      this._check();
      const material = [
        ...r.textures.samplers.slice(0, 2),
        ...r.textures.views.slice(0, 5),
        r.atmosphere.transmittance,
        r.atmosphere.multipleScattering,
        r.atmosphere.skyIrradiance,
        this._atlas,
        this.inputs.source.view,
        this.inputs.coverage.view,
        this.inputs.depth.view,
        r.textures.globalMapView,
        r.textures.globalMapSampler,
        r.textures.highAltDetailView,
        planet ? r.textures.views[2]! : r.textures.cycloneVolumeView,
      ];
      if (regionalSea) {
        material[2] = r.textures.regionalSeaModelingView;
        material[3] = r.textures.regionalSeaDetailView;
        if (!cyclone) {
          material[17] = r.textures.regionalSeaCirrusView;
        }
        material.push(r.regionalSeaLightingView, r.textures.regionalSeaSampler);
      }
      if (planet) {
        material[4] = r.textures.planetParcelView!;
      }
      group = await b.bindGroups.getOrCreate({
        layout: images,
        bindings: imageEntries.map(({ binding }) => ({
          binding,
          resource: b.resources.get(material[binding]!),
        })),
      });
    }
    if (planet) {
      this._planetImages = group;
    } else if (!regionalSea && this._legacyModules === modules) {
      this._legacyImagesGroup = group;
    } else {
      this._groups.push(group);
    }
    this._check();
    const layout = await b.pipelineLayouts.getOrCreate([
      r.weather?.state.layout ?? empty,
      r.numbersLayout,
      images,
      frame,
    ]);
    this._check();
    const color = r.weather?.pipeline.cloudBufferFormat ?? 'rgba32float';
    return b.pipelineCompiler.acquireRender({
      layout,
      vertex: { module: modules[0], entryPoint: 'cloudVertexMain' },
      fragment: {
        module: modules[1],
        entryPoint: this._fragmentEntry,
        targets:
          this.sampling === 'distant'
            ? [{ format: 'rgba16float' }, { format: 'rgba16float' }]
            : this.sampling === 'bayer'
              ? [{ format: color }, { format: 'r32float' }, { format: 'r32float' }]
              : this._momentsAttachment
                ? [{ format: color }, { format: 'r32float' }, { format: 'rg8unorm' }, { format: 'rg32float' }]
                : this.sampling === 'repair'
                  ? [{ format: color }, { format: 'r32float' }, { format: 'rg8unorm' }]
                  : this.output === 'layer'
                    ? [{ format: color }, { format: 'r32float' }]
                    : [{ format: 'rgba32float' }],
      },
      primitive: { topology: 'triangle-list' },
    });
  }
}
