import weatherField from '../../weather/shaders/weatherField.wgsl';
import weatherShadow from '../../weather/shaders/weatherShadow.wgsl';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import { planetCloudShadowCode, selectCloudFieldShaders } from './CloudShaderSource.js';
import { cloudShadowProducerPacker, type CloudShadowCoordinates } from './CloudShadowCoordinates.js';
import { releaseCloudBindings, shouldPreparePlanetParcel, type CloudPassResources } from './CloudPassResources.js';
import geometry from './shaders/cloudSceneGeometry.wgsl';
import intersections from './shaders/cloudRayIntersections.wgsl';
import entry from './shaders/cloudShadowCompute.wgsl';

/** One bounded real3D atlas and one compute program. No sampled atlas binding
 * enters the producer layout;static unreachable library declarations add none.
 */
export class CloudShadowPass {
  private _texture: GPUTexture | undefined;
  private _view: GPUTextureView | undefined;
  private _producer: GPUBuffer | undefined;
  private _module: ShaderModuleHandle | undefined;
  private _pipeline: PipelineHandle<GPUComputePipeline> | undefined;
  private _planetModule: ShaderModuleHandle | undefined;
  private _planetPipeline: PipelineHandle<GPUComputePipeline> | undefined;
  private _empty: GPUBindGroup | undefined;
  private _parcelImages?: BindGroupRecord;
  private _materialImages?: BindGroupRecord;
  private _frameGroup?: BindGroupRecord;
  private readonly _groups: BindGroupRecord[] = [];
  private _destroyed = false;
  private _mask = -1;
  private _cascadeMask = -1;
  private _layerCount = 0;
  private _revision = -1;
  private constructor(
    private readonly _resources: CloudPassResources,
    readonly coordinates: CloudShadowCoordinates
  ) {}
  static async create(
    resources: CloudPassResources,
    coordinates: CloudShadowCoordinates,
    signal?: AbortSignal
  ): Promise<CloudShadowPass> {
    const owner = new CloudShadowPass(resources, coordinates);
    try {
      await owner._prepare(signal);
      return owner;
    } catch (error) {
      owner.destroy();
      throw error;
    }
  }
  get texture(): GPUTexture {
    return this._texture!;
  }
  get view(): GPUTextureView {
    return this._view!;
  }
  /** Upload real geometry/mask changes before the original Scene submission. */
  capture(mask: number, cascadeMask: number): void {
    if (
      this._revision === this.coordinates.producerRevision &&
      this._mask === mask &&
      this._cascadeMask === cascadeMask
    ) {
      return;
    }
    // Up to eight 3-bit layer indices fit exactly in the existing f32 uniform lane.
    const count = this.coordinates.configuration.cascadeCount;
    let layers = 0;
    this._layerCount = 0;
    for (let source = 0; source < 2; source++) {
      if (!(mask & (1 << source))) {
        continue;
      }
      for (let cascade = 0; cascade < count; cascade++) {
        if (cascadeMask & (1 << (4 * source + cascade))) {
          layers |= (source * count + cascade) << (3 * this._layerCount);
          this._layerCount++;
        }
      }
    }
    this.coordinates.producer.dispatch[2] = mask;
    this.coordinates.producer.dispatch[3] = layers;
    this.coordinates.producerWriter.write();
    this._resources.backend.device.queue.writeBuffer(
      this._producer!,
      0,
      this.coordinates.producerWriter.bytes
    );
    this._revision = this.coordinates.producerRevision;
    this._mask = mask;
    this._cascadeMask = cascadeMask;
  }
  /** Exactly one physical pass for all dirty source/cascade slices. */
  encode(encoder: GPUCommandEncoder): void {
    const pass = encoder.beginComputePass({ label: 'Cloud BSM source/cascades' });
    try {
      const planet = this._planetPipeline && this._resources.isPlanetCloudActive();
      pass.setPipeline((planet ? this._planetPipeline : this._pipeline)!.pipeline!);
      pass.setBindGroup(0, this._empty!);
      pass.setBindGroup(1, this._resources.shadowNumbers.bindGroup!);
      pass.setBindGroup(2, (planet ? this._parcelImages : this._materialImages)!.bindGroup!);
      pass.setBindGroup(3, this._frameGroup!.bindGroup!);
      const c = this.coordinates.configuration;
      pass.dispatchWorkgroups(Math.ceil(c.resolution / 8), Math.ceil(c.resolution / 8), this._layerCount);
    } finally {
      pass.end();
    }
  }
  /** Late native acquisitions are released even after an earlier cancellation. */
  destroy(): void {
    this._destroyed = true;
    const b = this._resources.backend;
    releaseCloudBindings(b, this._groups);
    if (this._pipeline) {
      b.pipelineCompiler.release(this._pipeline);
      this._pipeline = undefined;
    }
    if (this._planetPipeline) {
      b.pipelineCompiler.release(this._planetPipeline);
      this._planetPipeline = undefined;
    }
    if (this._planetModule) {
      b.shaderCompiler.release(this._planetModule);
      this._planetModule = undefined;
    }
    if (this._module) {
      b.shaderCompiler.release(this._module);
      this._module = undefined;
    }
    if (!b.destroyed) {
      if (this._producer) {
        b.releaseBufferResource(this._producer);
      }
      if (this._texture) {
        b.releaseTextureResource(this._texture);
      }
    }
    this._producer = undefined;
    this._texture = undefined;
    this._view = undefined;
    this._empty = undefined;
  }
  private _check(signal?: AbortSignal): void {
    this._resources.check(signal);
    if (this._destroyed) {
      throw new Error('Cloud shadow preparation retired.');
    }
  }
  private async _prepare(signal?: AbortSignal): Promise<void> {
    const r = this._resources;
    const b = r.backend;
    this._check(signal);
    const regionalSea = r.weather === undefined && r.textures.hasRegionalSea;
    const cyclone = r.textures.hasCycloneVolume;
    const field = selectCloudFieldShaders(regionalSea, cyclone);
    if (r.planetOnly !== true) {
      const source = await createShaderSource({
        id: 'mapzeta/cloud/shadow/' + (r.weather ? 'weather' : field.id),
        stage: 'compute',
        code: r.weather
          ? [weatherField, weatherShadow].join('\n')
          : [field.shadow, intersections, geometry, entry].join('\n'),
        entryPoints: ['cloudShadowMain'],
      });
      this._check(signal);
      this._module = await b.shaderCompiler.acquireModule({ source });
      this._check(signal);
    }
    const empty = await b.bindGroupLayouts.getOrCreate({ entries: [] });
    this._check(signal);
    const entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: 4, sampler: { type: 'filtering' } },
      { binding: 1, visibility: 4, sampler: { type: 'non-filtering' } },
    ];
    for (let i = 0; i < 5; i++) {
      entries.push({
        binding: i + 2,
        visibility: 4,
        texture: { sampleType: 'float', viewDimension: i < 2 ? '2d' : '3d' },
      });
    }
    entries.push(
      {
        binding: 11,
        visibility: 4,
        storageTexture: { access: 'write-only', format: 'rgba32float', viewDimension: '3d' },
      },
      { binding: 14, visibility: 4, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 15, visibility: 4, sampler: { type: 'filtering' } },
      { binding: 16, visibility: 4, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 17, visibility: 4, texture: { sampleType: 'float', viewDimension: '3d' } }
    );
    if (regionalSea) {
      entries.push(
        { binding: 18, visibility: 4, texture: { sampleType: 'float', viewDimension: '3d' } },
        { binding: 19, visibility: 4, sampler: { type: 'filtering' } }
      );
    }
    // 云影图沿用本代云的密度场。正式单通道模式只编译 planet-parcel 的云影生产管线。
    const images = r.planetOnly === true ? undefined : await b.bindGroupLayouts.getOrCreate({ entries });
    this._check(signal);
    const frame = await b.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: 4, buffer: { type: 'uniform', minBindingSize: 144 } },
        { binding: 1, visibility: 4, buffer: { type: 'uniform', minBindingSize: 640 } },
        {
          binding: 2,
          visibility: 4,
          buffer: { type: 'uniform', minBindingSize: cloudShadowProducerPacker.getLayout().blockSize },
        },
      ],
    });
    this._check(signal);
    if (images) {
      const layout = await b.pipelineLayouts.getOrCreate([
        r.weather?.state.layout ?? empty,
        r.numbersLayout,
        images,
        frame,
      ]);
      this._check(signal);
      this._pipeline = await b.pipelineCompiler.acquireCompute({
        layout,
        compute: { module: this._module!, entryPoint: 'cloudShadowMain' },
      });
      this._check(signal);
    }
    const parcelEntries = entries.filter((e) => [0, 2, 4, 5, 6, 11, 14, 15, 17].includes(e.binding));
    const parcelImages =
      shouldPreparePlanetParcel(r)
        ? await b.bindGroupLayouts.getOrCreate({ entries: parcelEntries })
        : undefined;
    if (parcelImages) {
      const source = await createShaderSource({
        id: 'mapzeta/cloud/shadow/planet-parcel',
        stage: 'compute',
        code: [planetCloudShadowCode, geometry, entry].join('\n'),
        entryPoints: ['cloudShadowMain'],
      });
      this._check(signal);
      this._planetModule = await b.shaderCompiler.acquireModule({ source });
      this._check(signal);
      const parcelLayout = await b.pipelineLayouts.getOrCreate([empty, r.numbersLayout, parcelImages, frame]);
      this._check(signal);
      this._planetPipeline = await b.pipelineCompiler.acquireCompute({
        layout: parcelLayout,
        compute: { module: this._planetModule, entryPoint: 'cloudShadowMain' },
      });
      this._check(signal);
    }
    this._empty =
      r.weather?.state.group.bindGroup ?? (await b.createBindGroup({ layout: empty.layout, entries: [] }));
    this._check(signal);
    const c = this.coordinates.configuration;
    if (
      c.resolution > b.device.limits.maxTextureDimension3D ||
      c.cascadeCount * 2 > b.device.limits.maxTextureDimension3D
    ) {
      throw new RangeError('Cloud BSM extent exceeds the actual device3D limit.');
    }
    this._texture = b.createTextureResource({
      label: 'Cloud BSM RGBA32 source/cascades',
      size: [c.resolution, c.resolution, c.cascadeCount * 2],
      dimension: '3d',
      format: 'rgba32float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    this._view = b.createTextureView(this._texture, { dimension: '3d' });
    this._producer = b.createBufferResource({
      label: 'Cloud BSM paired texel projection',
      size: cloudShadowProducerPacker.getLayout().blockSize,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const material = [...r.textures.samplers.slice(0, 2), ...r.textures.views.slice(0, 5)];
    if (r.weather) {
      material[4] = r.weather.densityView;
    }
    const bindings = material.map((value, binding) => ({ binding, resource: b.resources.get(value) }));
    bindings.push(
      { binding: 11, resource: b.resources.get(this._view) },
      { binding: 14, resource: b.resources.get(r.textures.globalMapView) },
      { binding: 15, resource: b.resources.get(r.textures.globalMapSampler) },
      { binding: 16, resource: b.resources.get(r.textures.highAltDetailView) },
      { binding: 17, resource: b.resources.get(r.textures.cycloneVolumeView) }
    );
    if (regionalSea) {
      bindings.push(
        { binding: 18, resource: b.resources.get(r.textures.regionalSeaModelingView) },
        { binding: 19, resource: b.resources.get(r.textures.regionalSeaSampler) }
      );
    }
    if (images) {
      this._materialImages = await b.bindGroups.getOrCreate({ layout: images, bindings });
      this._groups.push(this._materialImages);
    }
    this._check(signal);
    this._frameGroup = await b.bindGroups.getOrCreate({
      layout: frame,
      bindings: [r.coordinates, r.shadow, this._producer].map((buffer, binding) => ({
        binding,
        resource: b.resources.get(buffer),
      })),
    });
    this._groups.push(this._frameGroup);
    this._check(signal);
    if (parcelImages) {
      bindings[4] = { binding: 4, resource: b.resources.get(r.textures.planetParcelView!) };
      this._parcelImages = await b.bindGroups.getOrCreate({
        layout: parcelImages,
        bindings: bindings
          .filter((item) => parcelEntries.some((e) => e.binding === item.binding))
          .map((item) =>
            item.binding === 17 ? { binding: 17, resource: b.resources.get(r.textures.views[2]!) } : item
          ),
      });
      this._groups.push(this._parcelImages);
      this._check(signal);
    }
  }
}
