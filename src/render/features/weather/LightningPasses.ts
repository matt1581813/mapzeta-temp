import { SCENE_COLOR_SCALE } from '../../../shared/color/SceneColorEncoding.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import type { BindGroupRecord } from '../../gpu/shaders/BindGroupCache.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import { releaseCloudBindings } from '../volume/clouds/CloudPassResources.js';
import type { WeatherGpuResources } from './WeatherGpuResources.js';
import { lightningRigBytes } from './LightningDirector.js';
import field from './shaders/weatherField.wgsl';
import sampling from './shaders/weatherContextSampling.wgsl';
import rig from './shaders/lightningRig.wgsl';
import features from './shaders/localFeatures.wgsl';
import student from './shaders/localStudent.wgsl';
import scattering from './shaders/flashScattering.wgsl';
import volume from './shaders/flashVolume.wgsl';
import flashRealtimeSource from './shaders/flashRealtimeSource.wgsl';
import channels from './shaders/lightningChannels.wgsl';

type NativeBinding = GPUBuffer | GPUTextureView | GPUSampler;
type Slot = [GPUBindGroupLayoutEntry, NativeBinding];
interface Group {
  layout: BindGroupLayoutRecord;
  group: GPUBindGroup;
}
interface Draw {
  pipeline: GPURenderPipeline;
  images: GPUBindGroup;
}
function sampled(
  binding: number,
  resource: GPUTextureView,
  dim: GPUTextureViewDimension = '2d',
  sampleType: GPUTextureSampleType = 'float'
): Slot {
  return [{ binding, visibility: 6, texture: { sampleType, viewDimension: dim } }, resource];
}

/** Extent-owned pulse targets. No history is read for emission; the published cloud front is a spatial guide only. */
export class LightningPasses {
  private readonly _frame = new Float32Array(76);
  private readonly _buffers: GPUBuffer[] = [];
  private readonly _textures: GPUTexture[] = [];
  private readonly _groups: BindGroupRecord[] = [];
  private readonly _modules: ShaderModuleHandle[] = [];
  private readonly _renderPipelines: PipelineHandle<GPURenderPipeline>[] = [];
  private _computePipeline: PipelineHandle<GPUComputePipeline> | undefined;
  private _uniforms!: Group;
  private _empty!: Group;
  private _incident!: GPUComputePipeline;
  private _incidentImages!: GPUBindGroup;
  private _volumes: Draw[] = [];
  private _upsamples: Draw[] = [];
  private _channel!: Draw;
  private _output!: GPUTextureView;
  private _volumePass!: GPURenderPassDescriptor;
  private _upPass!: GPURenderPassDescriptor;
  private _channelPass!: GPURenderPassDescriptor;
  private _channelAttachment!: GPURenderPassColorAttachment;
  private readonly _computePass = { label: 'FlashVolumePass incident field' };
  private readonly _reference: boolean;
  private readonly _grid: readonly [number, number, number];
  private _source = '';
  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _weather: WeatherGpuResources,
    private readonly _width: number,
    private readonly _height: number
  ) {
    this._reference = _weather.quality === 'reference';
    this._grid = [48, 48, 32];
  }
  get output(): GPUTextureView {
    return this._output;
  }
  private _texture(label: string, width: number, height: number, depth?: number): GPUTextureView {
    const dimension = depth === undefined ? '2d' : '3d';
    const usage =
      GPUTextureUsage.TEXTURE_BINDING |
      (depth === undefined ? GPUTextureUsage.RENDER_ATTACHMENT : GPUTextureUsage.STORAGE_BINDING);
    const t = this._backend.createTextureResource({
      label,
      dimension,
      size: [width, height, depth ?? 1],
      format: 'rgba16float',
      usage,
    });
    this._textures.push(t);
    return this._backend.createTextureView(t, { dimension });
  }
  private async _group(slots: Slot[]): Promise<Group> {
    const b = this._backend;
    const layout = await b.bindGroupLayouts.getOrCreate({ entries: slots.map(([entry]) => entry) });
    const record = await b.bindGroups.getOrCreate({
      layout,
      bindings: slots.map(([entry, r]) => ({ binding: entry.binding, resource: b.resources.get(r) })),
    });
    this._groups.push(record);
    return { layout, group: record.bindGroup! };
  }
  private async _module(
    stage: 'vertex' | 'fragment' | 'compute',
    entryPoint: string
  ): Promise<ShaderModuleHandle> {
    const source = await createShaderSource({
      id: 'mapzeta/weather/lightning/' + this._weather.quality + '/' + entryPoint,
      stage,
      code: this._source,
      entryPoints: [entryPoint],
    });
    const m = await this._backend.shaderCompiler.acquireModule({ source });
    this._modules.push(m);
    return m;
  }
  private async _draw(vertex: string, fragment: string, images: Group, add = false): Promise<Draw> {
    const b = this._backend;
    const layout = await b.pipelineLayouts.getOrCreate([
      this._uniforms.layout,
      this._empty.layout,
      images.layout,
      this._empty.layout,
    ]);
    const blend: GPUBlendComponent = { operation: 'add', srcFactor: 'one', dstFactor: 'one' };
    const pipeline = await b.pipelineCompiler.acquireRender({
      layout,
      vertex: { module: await this._module('vertex', vertex), entryPoint: vertex },
      fragment: {
        module: await this._module('fragment', fragment),
        entryPoint: fragment,
        targets: [{ format: 'rgba16float', ...(add ? { blend: { color: blend, alpha: blend } } : {}) }],
      },
      primitive: { topology: 'triangle-list' },
    });
    this._renderPipelines.push(pipeline);
    return { pipeline: pipeline.pipeline!, images: images.group };
  }
  async prepare(
    coverage: GPUTextureView,
    depth: GPUTextureView,
    fronts: readonly GPUTextureView[],
    signal: AbortSignal
  ): Promise<void> {
    const b = this._backend;
    const w = this._weather;
    const stride = 1 / w.pipeline.flashVolumeScale;
    this._source = [
      field,
      sampling,
      rig,
      features,
      student,
      scattering,
      'const FLASH_STEPS=' +
        (this._reference ? '64u' : '48u') +
        ';const CHANNEL_STEPS=' +
        (this._reference ? '48u' : '16u') +
        ';const FLASH_STRIDE=' +
        stride +
        '.;',
      volume,
      channels,
      this._reference
        ? 'fn sampleFlashSource(p:vec3f,rd:vec3f,m:vec3f,uv:vec3f)->vec3f{return volumeFlash(p,rd,m.xy,m.z)/max(1.e-10,dot(m,vec3f(1.)));}'
        : flashRealtimeSource,
    ].join('\n');
    for (const [label, size] of [
      ['LightningRigUniform', lightningRigBytes],
      ['Lightning projection and exposure', this._frame.byteLength],
    ] as const) {
      this._buffers.push(
        b.createBufferResource({ label, size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      );
    }
    const buffer = (binding: number, resource: GPUBuffer, visibility: number): Slot => [
      { binding, visibility, buffer: { type: 'uniform' } },
      resource,
    ];
    this._uniforms = await this._group([
      buffer(0, w.stateBuffer, 6),
      buffer(4, this._buffers[0]!, 7),
      buffer(5, w.localWeights, this._reference ? 2 : 6),
      buffer(6, this._buffers[1]!, 7),
    ]);
    this._empty = await this._group([]);
    const ctx: Slot[] = [
      [{ binding: 1, visibility: 6, sampler: { type: 'filtering' } }, w.linearSampler],
      sampled(4, w.densityView, '3d'),
      sampled(5, w.volumes.noiseView, '3d'),
    ];
    const scene: Slot[] = [
      sampled(12, coverage, '2d', 'unfilterable-float'),
      sampled(13, depth, '2d', 'depth'),
    ];
    let fieldView: GPUTextureView | undefined;
    if (!this._reference) {
      fieldView = this._texture('Lightning spatial incident radiance', ...this._grid);
      const compute = await this._group([
        ...ctx,
        [
          {
            binding: 20,
            visibility: 4,
            storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' },
          },
          fieldView,
        ],
      ]);
      this._incidentImages = compute.group;
      const layout = await b.pipelineLayouts.getOrCreate([
        this._uniforms.layout,
        this._empty.layout,
        compute.layout,
        this._empty.layout,
      ]);
      const pipeline = await b.pipelineCompiler.acquireCompute({
        layout,
        compute: { module: await this._module('compute', 'flashIncident'), entryPoint: 'flashIncident' },
      });
      this._computePipeline = pipeline;
      this._incident = pipeline.pipeline!;
    }
    this._output = this._texture('Lightning display emission', this._width, this._height);
    const low = this._reference
      ? this._output
      : this._texture(
          'FlashVolumePass quarter radiance and guide',
          Math.ceil(this._width / stride),
          Math.ceil(this._height / stride)
        );
    const attachment = (view: GPUTextureView): GPURenderPassColorAttachment => ({
      view,
      loadOp: 'clear',
      storeOp: 'store',
      clearValue: [0, 0, 0, 0],
    });
    this._volumePass = { label: 'FlashVolumePass ray integration', colorAttachments: [attachment(low)] };
    this._upPass = {
      label: 'FlashVolumePass bilateral upsample',
      colorAttachments: [attachment(this._output)],
    };
    this._channelAttachment = attachment(this._output);
    this._channelPass = { label: 'LightningChannelPass', colorAttachments: [this._channelAttachment] };
    signal.throwIfAborted();
    if (this._reference) {
      const images = await this._group([...ctx, ...scene]);
      this._volumes.push(await this._draw('flashScreen', 'flashReference', images));
    } else {
      for (const front of fronts) {
        const guide = sampled(9, front, '2d', 'unfilterable-float');
        const images = await this._group([...ctx, ...scene, sampled(8, fieldView!, '3d'), guide]);
        const up = await this._group([...scene, guide, sampled(10, low)]);
        this._volumes.push(await this._draw('flashScreen', 'flashVolume', images));
        this._upsamples.push(await this._draw('flashScreen', 'flashUpsample', up));
      }
    }
    this._channel = await this._draw(
      'channelVertex',
      'channelLight',
      await this._group([...ctx, ...scene]),
      true
    );
    this._source = '';
    signal.throwIfAborted();
  }
  private _capture(view: FrameView, exposure: number, jitterPixels?: Float64Array): void {
    const w = this._weather;
    const state = w.anchorState;
    const f = this._frame;
    const director = w.system.lightning;
    director.pack(state, w.system.material.rainCurtainScale);
    const camera = view.positionWC;
    for (let i = 0; i < 16; i++) {
      f[i] = view.projection[i]!;
      f[16 + i] = view.inverseProjection[i]!;
    }
    for (let chart = 0; chart < 3; chart++) {
      const k = 16 + 4 * chart;
      f[64 + chart] =
        (camera.x - state[28]! - state[32]!) * state[36]! * state[k]! +
        (camera.y - state[29]! - state[33]!) * state[37]! * state[k + 1]! +
        (camera.z - state[30]! - state[34]!) * state[38]! * state[k + 2]!;
      for (let eye = 0; eye < 3; eye++) {
        let forward = 0;
        let back = 0;
        for (let i = 0; i < 3; i++) {
          const rotation = state[k + i]! * view.inverseViewMatrix[4 * eye + i]!;
          forward += rotation * state[36 + i]!;
          back += rotation / state[36 + i]!;
        }
        f[32 + 4 * eye + chart] = forward;
        f[48 + 4 * chart + eye] = back;
      }
    }
    f[67] = Math.abs(
      (view.inverseProjection[10]! + view.inverseProjection[14]!) /
        (view.inverseProjection[11]! + view.inverseProjection[15]!)
    );
    f[68] = this._width;
    f[69] = this._height;
    f[70] = Number(view.depthConvention === 'reverse-z-finite-orthographic');
    f[71] = 2 / (this._height * view.projection[5]!);
    // Teacher radiances use its daylight-normalized exposure; convert once to the same physical scene units as its solar response.
    f[72] = SCENE_COLOR_SCALE * exposure * 21500;
    f[73] = w.system.material.wetMistScale;
    f[74] = jitterPixels?.[0] ?? 0;
    f[75] = jitterPixels?.[1] ?? 0;
    const queue = this._backend.device.queue;
    queue.writeBuffer(this._buffers[0]!, 0, director.uniform);
    queue.writeBuffer(this._buffers[1]!, 0, f);
  }
  private _render(
    encoder: GPUCommandEncoder,
    desc: GPURenderPassDescriptor,
    draw: Draw,
    vertices: number,
    instances: number
  ): void {
    const pass = encoder.beginRenderPass(desc);
    try {
      pass.setPipeline(draw.pipeline);
      pass.setBindGroup(0, this._uniforms.group);
      pass.setBindGroup(1, this._empty.group);
      pass.setBindGroup(2, draw.images);
      pass.setBindGroup(3, this._empty.group);
      pass.draw(vertices, instances);
    } finally {
      pass.end();
    }
  }
  encode(
    encoder: GPUCommandEncoder,
    view: FrameView,
    frontRole: number,
    exposure: number,
    jitterPixels?: Float64Array
  ): boolean {
    const { activeNodes, activeChannels } = this._weather.system.lightning;
    if (activeNodes === 0 && activeChannels === 0) {
      return false;
    }
    this._capture(view, exposure, jitterPixels);
    if (activeNodes) {
      if (!this._reference) {
        const pass = encoder.beginComputePass(this._computePass);
        try {
          pass.setPipeline(this._incident);
          pass.setBindGroup(0, this._uniforms.group);
          pass.setBindGroup(1, this._empty.group);
          pass.setBindGroup(2, this._incidentImages);
          pass.setBindGroup(3, this._empty.group);
          pass.dispatchWorkgroups(this._grid[0] / 4, this._grid[1] / 4, this._grid[2] / 4);
        } finally {
          pass.end();
        }
      }
      this._render(encoder, this._volumePass, this._volumes[this._reference ? 0 : frontRole]!, 3, 1);
      if (!this._reference) {
        this._render(encoder, this._upPass, this._upsamples[frontRole]!, 3, 1);
      }
    }
    if (activeChannels) {
      this._channelAttachment.loadOp = activeNodes ? 'load' : 'clear';
      this._render(encoder, this._channelPass, this._channel, 6, activeChannels);
    }
    return true;
  }
  destroy(): void {
    const b = this._backend;
    releaseCloudBindings(b, this._groups);
    for (const p of this._renderPipelines) {
      b.pipelineCompiler.release(p);
    }
    if (this._computePipeline) {
      b.pipelineCompiler.release(this._computePipeline);
    }
    for (const m of this._modules) {
      b.shaderCompiler.release(m);
    }
    if (!b.destroyed) {
      for (const t of this._textures) {
        b.releaseTextureResource(t);
      }
      for (const buffer of this._buffers) {
        b.releaseBufferResource(buffer);
      }
    }
  }
}
