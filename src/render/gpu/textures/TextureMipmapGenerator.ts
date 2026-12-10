// Native color mipmap preparation/lifecycle adapted from Cesium (Apache-2.0).
// Accepted source and original CPU/hardware specs: artifacts/migration/textureMipmaps/reference.
import type { WebGPUBackend } from '../WebGPUBackend.js';
import { createShaderSource } from '../shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../shaders/ShaderModuleHandle.js';
import type { BindGroupLayoutRecord } from '../shaders/BindGroupLayoutCache.js';
import type { PipelineLayoutRecord } from '../shaders/PipelineLayoutCache.js';
import type { BindGroupRecord } from '../shaders/BindGroupCache.js';
import type { PipelineHandle } from '../shaders/PipelineHandle.js';
import code from './shaders/mipmap.wgsl';

/** Native color formats preserve WebGPU sRGB decode/encode; alpha is averaged linearly. */
// Codex,2026-11-05:rgba16float is filterable and renderable in core WebGPU;linear imagery composites need it.
const supportedFormats = new Set<GPUTextureFormat>([
  'rgba8unorm',
  'rgba8unorm-srgb',
  'bgra8unorm',
  'bgra8unorm-srgb',
  'rgba16float',
]);
const triangle = new Float32Array([-1, -1, 3, -1, -1, 3]);
/** reusable:the receipt may be encoded again after each regeneration of the same texture, keeping its bindings until release (pooled render targets). */
export interface MipmapOptions {
  readonly texture: GPUTexture;
  readonly signal?: AbortSignal;
  readonly reusable?: boolean;
}
/** Opaque preparation receipt; the generator retains native pass/binding ownership until release. */
export interface PreparedMipmaps {
  readonly mipLevelCount: number;
  readonly passCount: number;
}
interface StaticResources {
  modules: ShaderModuleHandle[];
  material: BindGroupLayoutRecord;
  layout: PipelineLayoutRecord;
  empty: GPUBindGroup;
  vertices: GPUBuffer;
  sampler: GPUSampler;
}
interface Template {
  promise: Promise<PipelineHandle<GPURenderPipeline>> | undefined;
  handle: PipelineHandle<GPURenderPipeline> | undefined;
}
interface MipmapPass {
  descriptor: GPURenderPassDescriptor;
  binding: BindGroupRecord;
}
interface PreparedState {
  texture: GPUTexture;
  signal: AbortSignal | undefined;
  passes: MipmapPass[];
  bindings: BindGroupRecord[];
  pipeline: PipelineHandle<GPURenderPipeline> | undefined;
  encoded: boolean;
  readonly reusable: boolean;
}

/** Existing Backend's one-shot mipmap service. Stable render frames do not prepare resources, copy descriptors or create native views. */
export class TextureMipmapGenerator {
  private readonly _generation: number;
  private _destroyed = false;
  private _static: StaticResources | undefined;
  private _setup: Promise<void> | undefined;
  private readonly _templates = new Map<GPUTextureFormat, Template>();
  private readonly _prepared = new Map<PreparedMipmaps, PreparedState>();
  /**
   * @param backend Sole Scene GPU/device/resource/compiler owner. No second device, queue, registry or scheduler is created.
   */
  constructor(readonly backend: WebGPUBackend) {
    this._generation = backend.deviceGeneration;
  }
  /**
   * @param options Same-owner native 2D, single-sample, one-layer color texture and optional local cancellation.
   * @returns One owned prepared handle, with zero passes for a one-level texture.
   * @throws Error for unsupported inputs, native preparation failure, cancellation or retired ownership.
   */
  async prepare(options: MipmapOptions): Promise<PreparedMipmaps> {
    const { texture, signal } = options;
    const reusable = options.reusable === true;
    if (signal !== undefined && !(signal instanceof AbortSignal)) {
      throw new TypeError('Mipmap signal must be an AbortSignal.');
    }
    this._check(texture, signal);
    this._metadata(texture);
    const state: PreparedState = {
      texture,
      signal,
      passes: [],
      bindings: [],
      pipeline: undefined,
      encoded: false,
      reusable,
    };
    try {
      if (texture.mipLevelCount > 1) {
        await this._ensureStatic();
        this._check(texture, signal);
        state.pipeline = await this._pipeline(texture.format);
        this._check(texture, signal);
        const resources = this._static!;
        for (let level = 1; level < texture.mipLevelCount; level++) {
          const source = this.backend.getTextureMipView(texture, level - 1);
          const output = this.backend.getTextureMipView(texture, level);
          const binding = await this.backend.bindGroups.getOrCreate({
            layout: resources.material,
            bindings: [
              { binding: 0, resource: this.backend.resources.get(resources.sampler) },
              { binding: 1, resource: this.backend.resources.get(source) },
            ],
          });
          state.bindings.push(binding);
          this._check(texture, signal);
          state.passes.push({
            descriptor: {
              colorAttachments: [
                { view: output, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' },
              ],
            },
            binding,
          });
        }
      }
      const prepared = Object.freeze({
        mipLevelCount: texture.mipLevelCount,
        passCount: state.passes.length,
      });
      this._prepared.set(prepared, state);
      return prepared;
    } catch (error) {
      this._releaseBindings(state);
      throw error;
    }
  }
  /**
   * @param prepared Actual owned receipt.
   * @param encoder Existing frame or Backend auxiliary encoder.
   * @returns No value; encode once (or once per regeneration for a reusable receipt) without finish/submit, metadata recapture, hashing or new binding/view creation.
   * @throws Error for released/foreign/encoded/cancelled or resource/device-retired work.
   */
  encode(prepared: PreparedMipmaps, encoder: GPUCommandEncoder): void {
    const state = this._prepared.get(prepared);
    if (state === undefined) {
      throw new Error('Mipmap preparation is released or foreign.');
    }
    this._check(state.texture, state.signal);
    if (state.encoded && !state.reusable) {
      throw new Error('Mipmap preparation was already encoded.');
    }
    state.encoded = true;
    if (state.passes.length === 0) {
      return;
    }
    const pipeline = state.pipeline!.pipeline;
    if (pipeline === undefined) {
      throw new Error('Mipmap pipeline was retired.');
    }
    const resources = this._static!;
    for (const item of state.passes) {
      const binding = item.binding.bindGroup;
      if (binding === undefined) {
        throw new Error('Mipmap texture binding was retired.');
      }
      const pass = encoder.beginRenderPass(item.descriptor);
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, resources.empty);
      pass.setBindGroup(1, resources.empty);
      pass.setBindGroup(2, binding);
      pass.setBindGroup(3, resources.empty);
      pass.setVertexBuffer(0, resources.vertices);
      pass.draw(3);
      pass.end();
    }
  }
  /**
   * @param options Native source and optional local signal.
   * @returns Accepted auxiliary submission summary; this does not wait for GPU completion or mark imagery ready.
   * @throws Native/preparation failure; callers inside an active Scene frame use prepare/encode instead.
   */
  async generate(options: MipmapOptions): Promise<PreparedMipmaps & { readonly submitted: boolean }> {
    if (this.backend.frameActive) {
      throw new Error('Mipmap generate cannot run inside an active Scene frame; use prepare/encode.');
    }
    const prepared = await this.prepare(options);
    try {
      if (prepared.passCount === 0) {
        return Object.freeze({ ...prepared, submitted: false });
      }
      const encoder = this.backend.createTextureWorkEncoder();
      this.encode(prepared, encoder);
      this.backend.submitTextureWork(encoder);
      return Object.freeze({ ...prepared, submitted: true });
    } finally {
      this.release(prepared);
    }
  }
  /**
   * @param prepared Actual receipt or a duplicate release.
   * @returns Whether it released owned temporary bindings; the caller texture and parent-owned views remain live.
   */
  release(prepared: PreparedMipmaps): boolean {
    const state = this._prepared.get(prepared);
    if (state === undefined) {
      return false;
    }
    this._prepared.delete(prepared);
    this._releaseBindings(state);
    return true;
  }
  /**
   * @returns Whether this generator's lifetime has closed.
   */
  isDestroyed(): boolean {
    return this._destroyed;
  }
  /**
   * @returns No value; close native leases before Backend device retirement. Pending setup/templates release their late results instead of publishing.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const prepared of this._prepared.keys()) {
      this.release(prepared);
    }
    for (const template of this._templates.values()) {
      if (template.handle !== undefined) {
        this.backend.pipelineCompiler.release(template.handle);
      }
    }
    this._templates.clear();
    const resources = this._static;
    this._static = undefined;
    if (resources !== undefined) {
      for (const module of resources.modules) {
        this.backend.shaderCompiler.release(module);
      }
      if (!this.backend.destroyed) {
        this.backend.releaseSamplerResource(resources.sampler);
        this.backend.releaseBufferResource(resources.vertices);
      }
    }
  }
  /**
   * @private Native metadata is admitted once at prepare; all mip/pass encoding consumes this fixed texture layout.
   */
  private _metadata(texture: GPUTexture): void {
    if (!supportedFormats.has(texture.format)) {
      throw new TypeError(`Unsupported mipmap color format: ${texture.format}`);
    }
    if (texture.dimension !== '2d' || texture.sampleCount !== 1 || texture.depthOrArrayLayers !== 1) {
      throw new TypeError('Mipmaps require a 2D single-sample, one-layer texture.');
    }
    if (
      texture.width < 1 ||
      texture.height < 1 ||
      texture.mipLevelCount < 1 ||
      texture.mipLevelCount > 1 + Math.floor(Math.log2(Math.max(texture.width, texture.height)))
    ) {
      throw new TypeError('Invalid native mipmap dimensions/levels.');
    }
    if (
      (texture.usage & (GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT)) !==
      (GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT)
    ) {
      throw new TypeError('Mipmap texture requires TEXTURE_BINDING and RENDER_ATTACHMENT usage.');
    }
  }
  /**
   * @private Actual cancellation/device/parent transitions can occur at native awaits; no stable parameter is revalidated in the frame loop.
   */
  private _check(texture: GPUTexture, signal: AbortSignal | undefined): void {
    this._active();
    if (signal?.aborted) {
      throw new DOMException('Texture mipmap work was aborted.', 'AbortError');
    }
    if (!this.backend.hasTextureResource(texture)) {
      throw new Error('Mipmap texture is retired or foreign to this Backend.');
    }
  }
  /**
   * @private Generator/backend generations are independently mutable lifetimes, including after actual asynchronous native work.
   */
  private _active(): void {
    if (this._destroyed || this.backend.destroyed || this.backend.deviceGeneration !== this._generation) {
      throw new Error('Texture mipmap generator is destroyed or its device generation retired.');
    }
  }
  /**
   * @private One shared async setup, never a per-mip/module/format rebuild.
   */
  private async _ensureStatic(): Promise<void> {
    if (this._static !== undefined) {
      return;
    }
    if (this._setup === undefined) {
      this._setup = this._initialize();
    }
    const operation = this._setup;
    try {
      await operation;
      this._active();
    } finally {
      if (this._setup === operation) {
        this._setup = undefined;
      }
    }
  }
  /**
   * @private Prepare the exact original WGSL/fullscreen triangle and fixed four-group ABI through existing native caches.
   */
  private async _initialize(): Promise<void> {
    const modules: ShaderModuleHandle[] = [];
    let vertices: GPUBuffer | undefined;
    let sampler: GPUSampler | undefined;
    try {
      const vertex = await createShaderSource({
        id: 'texture.mipmap.vertex',
        stage: 'vertex',
        code,
        entryPoints: ['textureMipmapVertexMain'],
      });
      this._active();
      modules.push(await this.backend.shaderCompiler.acquireModule({ source: vertex }));
      this._active();
      const fragment = await createShaderSource({
        id: 'texture.mipmap.fragment',
        stage: 'fragment',
        code,
        entryPoints: ['textureMipmapFragmentMain'],
      });
      this._active();
      modules.push(await this.backend.shaderCompiler.acquireModule({ source: fragment }));
      this._active();
      const empty = await this.backend.bindGroupLayouts.getOrCreate({ entries: [] });
      this._active();
      const material = await this.backend.bindGroupLayouts.getOrCreate({
        entries: [
          { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
          {
            binding: 1,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'float', viewDimension: '2d', multisampled: false },
          },
        ],
      });
      this._active();
      const layout = await this.backend.pipelineLayouts.getOrCreate([empty, empty, material, empty]);
      this._active();
      const emptyGroup = await this.backend.createBindGroup({ layout: empty.layout, entries: [] });
      this._active();
      vertices = this.backend.createBufferResource({
        size: triangle.byteLength,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      this.backend.device.queue.writeBuffer(vertices, 0, triangle);
      sampler = this.backend.createSamplerResource({
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
        addressModeW: 'clamp-to-edge',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'nearest',
      });
      this._static = { modules, material, layout, empty: emptyGroup, vertices, sampler };
    } catch (error) {
      for (const module of modules) {
        this.backend.shaderCompiler.release(module);
      }
      if (!this.backend.destroyed) {
        if (sampler !== undefined) {
          this.backend.releaseSamplerResource(sampler);
        }
        if (vertices !== undefined) {
          this.backend.releaseBufferResource(vertices);
        }
      }
      throw error;
    }
  }
  /**
   * @private A format has one prepared pipeline; the caller texture, mip index and mutable frame state never enter shader identity.
   */
  private async _pipeline(format: GPUTextureFormat): Promise<PipelineHandle<GPURenderPipeline>> {
    let template = this._templates.get(format);
    if (template === undefined) {
      template = { promise: undefined, handle: undefined };
      this._templates.set(format, template);
      template.promise = this._compilePipeline(format, template);
    }
    return await template.promise!;
  }
  /**
   * @private Late native pipelines retain their own temporary module borrows; release a result if the generator closed while awaiting it.
   */
  private async _compilePipeline(
    format: GPUTextureFormat,
    template: Template
  ): Promise<PipelineHandle<GPURenderPipeline>> {
    const resources = this._static!;
    let handle: PipelineHandle<GPURenderPipeline> | undefined;
    try {
      handle = await this.backend.pipelineCompiler.acquireRender({
        layout: resources.layout,
        vertex: {
          module: resources.modules[0],
          entryPoint: 'textureMipmapVertexMain',
          buffers: [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] }],
        },
        fragment: {
          module: resources.modules[1],
          entryPoint: 'textureMipmapFragmentMain',
          targets: [{ format }],
        },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
      });
      this._active();
      template.handle = handle;
      return handle;
    } catch (error) {
      if (handle !== undefined) {
        this.backend.pipelineCompiler.release(handle);
      }
      throw error;
    }
  }
  /**
   * @private Match accepted temporary-bind-group retirement while keeping the Backend-owned source views reusable until parent retirement.
   */
  private _releaseBindings(state: PreparedState): void {
    for (const binding of state.bindings) {
      this.backend.bindGroups.release(binding);
      if (this.backend.bindGroups.getReferenceCount(binding.key) === 0) {
        this.backend.bindGroups.invalidate(binding.key);
      }
    }
    state.bindings.length = 0;
    state.passes.length = 0;
  }
}
