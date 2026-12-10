import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import { releaseCloudBindings } from './CloudPassResources.js';
import lighting from './shaders/cloudSeaLighting.wgsl';

const sunThreshold = Math.cos((0.5 * Math.PI) / 180);

/** Owns one periodic lighting field. The modeling view and sampler remain owned by the texture set. */
export class CloudSeaLightingPass {
  private _texture: GPUTexture | undefined;
  private _view: GPUTextureView | undefined;
  private _uniform: GPUBuffer | undefined;
  private _module: ShaderModuleHandle | undefined;
  private _pipeline: PipelineHandle<GPUComputePipeline> | undefined;
  private readonly _groups: BindGroupRecord[] = [];
  private readonly _values = new Float32Array(16);
  private readonly _previousSun = new Float64Array(3);
  private _cosLat = NaN;
  private _tile = NaN;
  private _thickness = NaN;
  private _density = NaN;
  private _sdfMin = NaN;
  private _sdfMax = NaN;
  private _revision = 0;
  private _encoded = 0;
  private _accepted = 0;
  readonly statistics = { dispatches: 0, acceptedDispatches: 0 };

  private constructor(private readonly _backend: WebGPUBackend) {}

  static async create(
    backend: WebGPUBackend,
    modeling: GPUTextureView,
    sampler: GPUSampler,
    signal?: AbortSignal
  ): Promise<CloudSeaLightingPass> {
    const owner = new CloudSeaLightingPass(backend);
    try {
      await owner._prepare(modeling, sampler, signal);
      return owner;
    } catch (error) {
      owner.destroy();
      throw error;
    }
  }

  get view(): GPUTextureView {
    return this._view!;
  }

  get isDirty(): boolean {
    return this._revision !== this._accepted;
  }

  /** Compare against the last captured lighting geometry so subthreshold changes can accumulate. */
  capture(
    sunLocal: ArrayLike<number>,
    cosLat: number,
    tileMetresEq: number,
    thicknessMetres: number,
    densityScale: number,
    sdfMinMetres: number,
    sdfMaxMetres: number,
    modelingDims: readonly [number, number, number]
  ): boolean {
    const s = this._previousSun;
    const v = this._values;
    if (
      this._revision !== 0 &&
      s[0]! * sunLocal[0]! + s[1]! * sunLocal[1]! + s[2]! * sunLocal[2]! >= sunThreshold &&
      Math.abs(this._cosLat - cosLat) <= 0.02 &&
      this._tile === tileMetresEq &&
      this._thickness === thicknessMetres &&
      this._density === densityScale &&
      this._sdfMin === sdfMinMetres &&
      this._sdfMax === sdfMaxMetres &&
      v[12] === modelingDims[0] &&
      v[13] === modelingDims[1] &&
      v[14] === modelingDims[2]
    ) {
      return this.isDirty;
    }
    for (let i = 0; i < 3; i++) {
      s[i] = sunLocal[i]!;
      v[i] = s[i]!;
      v[12 + i] = modelingDims[i]!;
    }
    this._cosLat = cosLat;
    this._tile = tileMetresEq;
    this._thickness = thicknessMetres;
    this._density = densityScale;
    this._sdfMin = sdfMinMetres;
    this._sdfMax = sdfMaxMetres;
    v[3] = densityScale;
    v[4] = 1 / (tileMetresEq * cosLat);
    v[5] = v[4];
    v[6] = 1 / thicknessMetres;
    v[8] = 0.019;
    v[9] = 0.011;
    v[10] = sdfMinMetres;
    v[11] = sdfMaxMetres - sdfMinMetres;
    v[15] = cosLat;
    this._backend.device.queue.writeBuffer(this._uniform!, 0, v);
    this._revision++;
    return true;
  }

  encode(encoder: GPUCommandEncoder): void {
    if (!this.isDirty || this._encoded !== 0) {
      return;
    }
    const pass = encoder.beginComputePass({ label: 'Cloud regional sea 3D lighting' });
    try {
      pass.setPipeline(this._pipeline!.pipeline!);
      pass.setBindGroup(0, this._groups[0]!.bindGroup!);
      pass.dispatchWorkgroups(64, 64, 8);
    } finally {
      pass.end();
    }
    this._encoded = this._revision;
    this.statistics.dispatches++;
  }

  /** Advance the published revision only for a submitted dispatch. Rejection leaves work pending. */
  settle(accepted: boolean): void {
    if (accepted && this._encoded !== 0) {
      this._accepted = this._encoded;
      this.statistics.acceptedDispatches++;
    }
    this._encoded = 0;
  }

  destroy(): void {
    const b = this._backend;
    releaseCloudBindings(b, this._groups);
    if (this._pipeline) {
      b.pipelineCompiler.release(this._pipeline);
      this._pipeline = undefined;
    }
    if (this._module) {
      b.shaderCompiler.release(this._module);
      this._module = undefined;
    }
    if (!b.destroyed) {
      if (this._uniform) {
        b.releaseBufferResource(this._uniform);
      }
      if (this._texture) {
        b.releaseTextureResource(this._texture);
      }
    }
    this._uniform = undefined;
    this._texture = undefined;
    this._view = undefined;
  }

  private async _prepare(modeling: GPUTextureView, sampler: GPUSampler, signal?: AbortSignal): Promise<void> {
    const b = this._backend;
    signal?.throwIfAborted();
    const source = await createShaderSource({
      id: 'mapzeta/cloud/regionalSeaLighting',
      stage: 'compute',
      code: lighting,
      entryPoints: ['cloudSeaLightingMain'],
    });
    this._module = await b.shaderCompiler.acquireModule({ source });
    signal?.throwIfAborted();
    const group = await b.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: 4, buffer: { type: 'uniform', minBindingSize: 64 } },
        { binding: 1, visibility: 4, texture: { sampleType: 'float', viewDimension: '3d' } },
        { binding: 2, visibility: 4, sampler: { type: 'filtering' } },
        {
          binding: 3,
          visibility: 4,
          storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' },
        },
      ],
    });
    const empty = await b.bindGroupLayouts.getOrCreate({ entries: [] });
    const layout = await b.pipelineLayouts.getOrCreate([group, empty, empty, empty]);
    signal?.throwIfAborted();
    this._pipeline = await b.pipelineCompiler.acquireCompute({
      layout,
      compute: { module: this._module, entryPoint: 'cloudSeaLightingMain' },
    });
    signal?.throwIfAborted();
    this._texture = b.createTextureResource({
      label: 'Cloud regional sea optical depths',
      size: [256, 256, 32],
      dimension: '3d',
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    this._view = b.createTextureView(this._texture, { dimension: '3d' });
    this._uniform = b.createBufferResource({
      label: 'Cloud regional sea lighting parameters',
      size: 64,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._groups.push(
      await b.bindGroups.getOrCreate({
        layout: group,
        bindings: [this._uniform, modeling, sampler, this._view].map((value, binding) => ({
          binding,
          resource: b.resources.get(value),
        })),
      })
    );
    signal?.throwIfAborted();
  }
}
