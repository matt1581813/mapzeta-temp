// Prepared reprojection/lifecycle adapted from Cesium WebGPUImageryReprojection, Apache-2.0.
// Exact accepted sources and original CPU/hardware specs: artifacts/migration/imageryReprojection/reference.
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { TextureMipmapGenerator, PreparedMipmaps } from '../../gpu/textures/TextureMipmapGenerator.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';
import type { BindGroupRecord } from '../../gpu/shaders/BindGroupCache.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import { createImageryReprojectionMesh } from '../../../shared/imagery/createImageryReprojectionMesh.js';
import type {
  ImageryReprojectionMesh,
  ReprojectionRectangle,
} from '../../../shared/imagery/createImageryReprojectionMesh.js';
import legacyCode from './shaders/reprojectionLegacy.wgsl';
import linearCode from './shaders/reprojectionLinear.wgsl';

export type ImageryReprojectionColorProfile = 'legacy' | 'linear-lighting';
/** Caller textures stay caller-owned; the rectangle and native layout are consumed before asynchronous preparation. */
export interface ImageryReprojectionOptions {
  readonly sourceTexture: GPUTexture;
  readonly outputTexture: GPUTexture;
  readonly rectangle: ReprojectionRectangle;
  readonly signal?: AbortSignal;
}
/** Opaque one-shot receipt; passCount includes the mip0 reprojection and the shared output mip chain. */
export interface PreparedReprojection {
  readonly passCount: number;
}
interface StaticResources {
  modules: ShaderModuleHandle[];
  material: BindGroupLayoutRecord;
  rowsLayout: BindGroupLayoutRecord;
  pipeline: PipelineHandle<GPURenderPipeline>;
  empty: GPUBindGroup;
  positions: GPUBuffer;
  indices: GPUBuffer;
  sampler: GPUSampler;
}
interface PreparedState {
  source: GPUTexture;
  output: GPUTexture;
  signal: AbortSignal | undefined;
  rows: GPUBuffer | undefined;
  bindings: BindGroupRecord[];
  material: BindGroupRecord | undefined;
  rowBinding: BindGroupRecord | undefined;
  mips: PreparedMipmaps | undefined;
  pass: GPURenderPassDescriptor | undefined;
  encoded: boolean;
}

/** Scene-private resource preparation; encodes into the caller's actual frame/auxiliary encoder without creating another queue or frame loop. */
export class ImageryReprojection {
  readonly deviceGeneration: number;
  readonly colorProfile: ImageryReprojectionColorProfile;
  private readonly _backend: WebGPUBackend;
  private readonly _mipmaps: TextureMipmapGenerator;
  private readonly _prepared = new Map<PreparedReprojection, PreparedState>();
  private readonly _owned = new WeakSet<PreparedReprojection>();
  private _static: StaticResources | undefined;
  private _setup: Promise<void> | undefined;
  private readonly _waiters = new Set<{ signal: AbortSignal | undefined }>();
  private _destroyed = false;
  /**
   * @param options Same Backend/mipmap service and stable color profile (legacy by default).
   * @throws TypeError for mismatched owners or an unsupported profile.
   */
  constructor(options: {
    backend: WebGPUBackend;
    mipmaps: TextureMipmapGenerator;
    colorProfile?: ImageryReprojectionColorProfile;
  }) {
    if (options.mipmaps.backend !== options.backend) {
      throw new TypeError('Reprojection and mipmaps require the same Backend.');
    }
    const profile = options.colorProfile ?? 'legacy';
    if (profile !== 'legacy' && profile !== 'linear-lighting') {
      throw new TypeError('Unsupported imagery reprojection color profile.');
    }
    this._backend = options.backend;
    this._mipmaps = options.mipmaps;
    this.deviceGeneration = options.backend.deviceGeneration;
    this.colorProfile = profile;
  }
  /**
   * Prepare independent Mercator rows, bindings and output mips using shared static geometry/programs.
   * @param options Live same-owner matching native textures, geographic radians and optional local AbortSignal.
   * @returns One frozen owned receipt. Preparation uploads small buffers but creates/finishes/submits no encoder and publishes no imagery state.
   * @throws Error for invalid pairs/rectangles, cancellation, native compilation/binding failure or actual owner retirement.
   */
  async prepare(options: ImageryReprojectionOptions): Promise<PreparedReprojection> {
    const source = options.sourceTexture;
    const output = options.outputTexture;
    const signal = options.signal;
    if (signal !== undefined && !(signal instanceof AbortSignal)) {
      throw new TypeError('Reprojection signal must be an AbortSignal.');
    }
    this._check(source, output, signal);
    this._metadata(source, output);
    const mesh = createImageryReprojectionMesh(options.rectangle);
    await this._ensureStatic(mesh, signal);
    this._check(source, output, signal);
    const resources = this._static!;
    const state: PreparedState = {
      source,
      output,
      signal,
      rows: undefined,
      bindings: [],
      material: undefined,
      rowBinding: undefined,
      mips: undefined,
      pass: undefined,
      encoded: false,
    };
    try {
      state.rows = this._backend.createBufferResource({
        label: 'Imagery reprojection Mercator T',
        size: mesh.webMercatorT.byteLength,
        usage:
          GPUBufferUsage.VERTEX |
          GPUBufferUsage.COPY_DST |
          (this.colorProfile === 'linear-lighting' ? GPUBufferUsage.STORAGE : 0),
      });
      this._backend.device.queue.writeBuffer(state.rows, 0, mesh.webMercatorT);
      const sourceView = this._backend.getTextureMipView(source, 0);
      state.material = await this._backend.bindGroups.getOrCreate({
        layout: resources.material,
        bindings: [
          { binding: 0, resource: this._backend.resources.get(resources.sampler) },
          { binding: 1, resource: this._backend.resources.get(sourceView) },
        ],
      });
      state.bindings.push(state.material);
      this._check(source, output, signal);
      if (this.colorProfile === 'linear-lighting') {
        state.rowBinding = await this._backend.bindGroups.getOrCreate({
          layout: resources.rowsLayout,
          bindings: [
            {
              binding: 0,
              resource: this._backend.resources.get(state.rows),
              staticOffset: 0,
              staticSize: 512,
            },
          ],
        });
        state.bindings.push(state.rowBinding);
        this._check(source, output, signal);
      }
      state.mips = await this._mipmaps.prepare({
        texture: output,
        ...(signal === undefined ? {} : { signal }),
      });
      this._check(source, output, signal);
      state.pass = {
        colorAttachments: [
          {
            view: this._backend.getTextureMipView(output, 0),
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      };
      const prepared = Object.freeze({ passCount: 1 + state.mips.passCount });
      this._owned.add(prepared);
      this._prepared.set(prepared, state);
      return prepared;
    } catch (error) {
      this._releaseState(state);
      throw error;
    }
  }
  /**
   * @param prepared Live receipt from this owner.
   * @param encoder Caller-owned native encoder; submit before release outside a Backend frame transaction.
   * @returns No value; encode mip0 before the shared mip chain, without creating/finishing/submitting an encoder.
   * @throws Error for foreign/released/replayed/cancelled or retired resources; partial encoding consumes the receipt.
   */
  encode(prepared: PreparedReprojection, encoder: GPUCommandEncoder): void {
    if (!this._owned.has(prepared)) {
      throw new TypeError('Reprojection receipt is foreign, not owned by this adapter.');
    }
    const state = this._prepared.get(prepared);
    if (state === undefined) {
      throw new Error('Reprojection receipt is not live or was released.');
    }
    if (state.encoded) {
      throw new Error('Reprojection receipt was already encoded.');
    }
    this._check(state.source, state.output, state.signal);
    if (encoder === null || typeof encoder !== 'object' || typeof encoder.beginRenderPass !== 'function') {
      throw new TypeError('Reprojection requires a native command encoder.');
    }
    const resources = this._static!;
    const pipeline = resources.pipeline.pipeline;
    const material = state.material!.bindGroup;
    const rowBinding = state.rowBinding?.bindGroup;
    if (
      pipeline === undefined ||
      material === undefined ||
      (this.colorProfile === 'linear-lighting' && rowBinding === undefined)
    ) {
      throw new Error('Reprojection pipeline/binding was retired.');
    }
    state.encoded = true;
    const pass = encoder.beginRenderPass(state.pass!);
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, resources.empty);
    pass.setBindGroup(1, rowBinding ?? resources.empty);
    pass.setBindGroup(2, material);
    pass.setBindGroup(3, resources.empty);
    pass.setVertexBuffer(0, resources.positions);
    pass.setVertexBuffer(1, state.rows!);
    pass.setIndexBuffer(resources.indices, 'uint16');
    pass.drawIndexed(378);
    pass.end();
    this._mipmaps.encode(state.mips!, encoder);
  }
  /**
   * @param prepared This owner's receipt, including an already released one.
   * @returns Whether a live task's bindings/rows/mip lease were released; source/output remain caller-owned.
   * @throws TypeError for foreign handles.
   */
  release(prepared: PreparedReprojection): boolean {
    if (!this._owned.has(prepared)) {
      throw new TypeError('Reprojection release requires an owned receipt, not a foreign handle.');
    }
    const state = this._prepared.get(prepared);
    if (state === undefined) {
      return false;
    }
    this._prepared.delete(prepared);
    this._releaseState(state);
    return true;
  }
  /**
   * @returns Whether this owner explicitly closed; backend generation retirement is checked separately.
   */
  isDestroyed(): boolean {
    return this._destroyed;
  }
  /** Close per-task/static leases before the Backend; the shared mipmap service and caller textures remain caller-owned.
   * @returns No value; late native results release through the same owners.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const state of this._prepared.values()) {
      this._releaseState(state);
    }
    this._prepared.clear();
    const resources = this._static;
    this._static = undefined;
    if (resources !== undefined) {
      this._backend.pipelineCompiler.release(resources.pipeline);
      for (const module of resources.modules) {
        this._backend.shaderCompiler.release(module);
      }
      if (!this._backend.destroyed) {
        this._backend.releaseSamplerResource(resources.sampler);
        this._backend.releaseBufferResource(resources.positions);
        this._backend.releaseBufferResource(resources.indices);
      }
    }
    this._waiters.clear();
  }
  /**
   * @private Validate only the actual device/generator lifecycle, not stable texture metadata.
   */
  private _active(): void {
    if (
      this._destroyed ||
      this._backend.destroyed ||
      this._mipmaps.isDestroyed() ||
      this._backend.deviceGeneration !== this.deviceGeneration
    ) {
      throw new Error('Reprojection owner/device is destroyed or retired.');
    }
  }
  /**
   * @private A native await or later encode may observe cancellation or parent retirement. Abort takes precedence for that independently cancelled caller.
   */
  private _check(source: GPUTexture, output: GPUTexture, signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
      throw new DOMException('Imagery reprojection was aborted.', 'AbortError');
    }
    this._active();
    if (!this._backend.hasTextureResource(source) || !this._backend.hasTextureResource(output)) {
      throw new Error('Reprojection borrowed texture is retired or foreign.');
    }
  }
  /**
   * @private Capture native texture compatibility once at preparation. The same inputs are never re-normalized in encode or frame work.
   */
  private _metadata(source: GPUTexture, output: GPUTexture): void {
    const format = this.colorProfile === 'legacy' ? 'rgba8unorm' : 'rgba8unorm-srgb';
    if (source.format !== format || output.format !== format) {
      throw new TypeError('Reprojection source/output format must match its color profile.');
    }
    if (source === output || source.width !== output.width || source.height !== output.height) {
      throw new TypeError('Reprojection requires distinct matching source/output dimensions.');
    }
    if (
      source.dimension !== '2d' ||
      output.dimension !== '2d' ||
      source.depthOrArrayLayers !== 1 ||
      output.depthOrArrayLayers !== 1 ||
      source.sampleCount !== 1 ||
      output.sampleCount !== 1
    ) {
      throw new TypeError('Reprojection requires 2D single-layer single-sample textures.');
    }
    if (
      (source.usage & GPUTextureUsage.TEXTURE_BINDING) === 0 ||
      (output.usage & (GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT)) !==
        (GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT)
    ) {
      throw new TypeError(
        'Reprojection source needs sampling; output needs sampling and render attachment usage.'
      );
    }
    const maximumMipLevels = 1 + Math.floor(Math.log2(Math.max(output.width, output.height)));
    if (
      output.width < 1 ||
      output.height < 1 ||
      source.mipLevelCount < 1 ||
      source.mipLevelCount > maximumMipLevels ||
      output.mipLevelCount < 1 ||
      output.mipLevelCount > maximumMipLevels
    ) {
      throw new TypeError('Reprojection source/output requires legal native dimensions/mip levels.');
    }
  }
  /**
   * @private Independent callers contribute demand to one static operation; cancelling the first caller cannot cancel a surviving second caller.
   */
  private async _ensureStatic(mesh: ImageryReprojectionMesh, signal: AbortSignal | undefined): Promise<void> {
    if (this._static !== undefined) {
      return;
    }
    const waiter = { signal };
    this._waiters.add(waiter);
    let operation = this._setup;
    try {
      if (operation === undefined) {
        operation = this._initialize(mesh);
        this._setup = operation;
      }
      await operation;
    } finally {
      this._waiters.delete(waiter);
      if (this._setup === operation) {
        this._setup = undefined;
      }
    }
  }
  /**
   * @private Shared initialization ends only at owner loss or when every participating caller has actually cancelled.
   */
  private _needed(): void {
    this._active();
    for (const waiter of this._waiters) {
      if (!waiter.signal?.aborted) {
        return;
      }
    }
    throw new DOMException('Imagery reprojection was aborted.', 'AbortError');
  }
  /**
   * @private Prepare the original static WGSL/ABI/grid once. Late failures retire each actually acquired native lease, not unrelated resources.
   */
  private async _initialize(mesh: ImageryReprojectionMesh): Promise<void> {
    const backend = this._backend;
    const modules: ShaderModuleHandle[] = [];
    let pipeline: PipelineHandle<GPURenderPipeline> | undefined;
    let positions: GPUBuffer | undefined;
    let indices: GPUBuffer | undefined;
    let sampler: GPUSampler | undefined;
    try {
      const code = this.colorProfile === 'legacy' ? legacyCode : linearCode;
      for (const stage of ['vertex', 'fragment'] as const) {
        const source = await createShaderSource({
          id: `imagery.reprojection.${this.colorProfile}.${stage}`,
          stage,
          code,
          entryPoints: [
            stage === 'vertex' ? 'imageryReprojectionVertexMain' : 'imageryReprojectionFragmentMain',
          ],
        });
        this._needed();
        modules.push(await backend.shaderCompiler.acquireModule({ source }));
        this._needed();
      }
      const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
      this._needed();
      const rowsLayout =
        this.colorProfile === 'legacy'
          ? empty
          : await backend.bindGroupLayouts.getOrCreate({
              entries: [
                {
                  binding: 0,
                  visibility: GPUShaderStage.FRAGMENT,
                  buffer: { type: 'read-only-storage', hasDynamicOffset: false, minBindingSize: 512 },
                },
              ],
            });
      this._needed();
      const material = await backend.bindGroupLayouts.getOrCreate({
        entries: [
          { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
          {
            binding: 1,
            visibility: GPUShaderStage.FRAGMENT,
            texture: { sampleType: 'float', viewDimension: '2d', multisampled: false },
          },
        ],
      });
      this._needed();
      const layout = await backend.pipelineLayouts.getOrCreate([empty, rowsLayout, material, empty]);
      this._needed();
      pipeline = await backend.pipelineCompiler.acquireRender({
        layout,
        vertex: {
          module: modules[0],
          entryPoint: 'imageryReprojectionVertexMain',
          buffers: [
            { arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] },
            { arrayStride: 4, attributes: [{ shaderLocation: 1, offset: 0, format: 'float32' }] },
          ],
        },
        fragment: {
          module: modules[1],
          entryPoint: 'imageryReprojectionFragmentMain',
          targets: [{ format: this.colorProfile === 'legacy' ? 'rgba8unorm' : 'rgba8unorm-srgb' }],
        },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
      });
      this._needed();
      const emptyGroup = await backend.createBindGroup({ layout: empty.layout, entries: [] });
      this._needed();
      positions = backend.createBufferResource({
        label: 'Imagery reprojection positions',
        size: mesh.positions.byteLength,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      backend.device.queue.writeBuffer(positions, 0, mesh.positions);
      indices = backend.createBufferResource({
        label: 'Imagery reprojection indices',
        size: mesh.indices.byteLength,
        usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
      });
      backend.device.queue.writeBuffer(indices, 0, mesh.indices);
      sampler = backend.createSamplerResource({
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
        addressModeW: 'clamp-to-edge',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'nearest',
      });
      this._static = {
        modules,
        material,
        rowsLayout,
        pipeline,
        empty: emptyGroup,
        positions,
        indices,
        sampler,
      };
    } catch (error) {
      if (pipeline !== undefined) {
        backend.pipelineCompiler.release(pipeline);
      }
      for (const module of modules) {
        backend.shaderCompiler.release(module);
      }
      if (!backend.destroyed) {
        if (sampler !== undefined) {
          backend.releaseSamplerResource(sampler);
        }
        if (positions !== undefined) {
          backend.releaseBufferResource(positions);
        }
        if (indices !== undefined) {
          backend.releaseBufferResource(indices);
        }
      }
      throw error;
    }
  }
  /**
   * @private Drop only this task's actual leases. Parent mip views stay in the shared Backend until parent retirement; active frame borrows defer native buffer destruction.
   */
  private _releaseState(state: PreparedState): void {
    if (state.mips !== undefined) {
      this._mipmaps.release(state.mips);
      state.mips = undefined;
    }
    for (const binding of state.bindings) {
      this._backend.bindGroups.release(binding);
      if (this._backend.bindGroups.getReferenceCount(binding.key) === 0) {
        this._backend.bindGroups.invalidate(binding.key);
      }
    }
    state.bindings.length = 0;
    state.material = undefined;
    state.rowBinding = undefined;
    if (state.rows !== undefined) {
      if (!this._backend.destroyed) {
        this._backend.releaseBufferResource(state.rows);
      }
      state.rows = undefined;
    }
    state.pass = undefined;
  }
}
