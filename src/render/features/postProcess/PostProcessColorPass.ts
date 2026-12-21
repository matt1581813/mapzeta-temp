// Prepared native color-pass ownership adapted from accepted Cesium (Apache-2.0).
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import type { BindGroupRecord } from '../../gpu/shaders/BindGroupCache.js';
import { UniformPacker } from '../../gpu/uniforms/UniformPacker.js';
import type { PreparedUniformWriter } from '../../gpu/uniforms/createPreparedUniformWriter.js';
import type { UniformPageSet, UniformPageSlot } from '../../gpu/UniformPageSet.js';

/** Fixed preparation inputs; values use private stable vectors/matrices, never external live configuration. */
export type PostProcessUniformType =
  string | { readonly kind: 'array'; readonly elementType: string; readonly length: number };
export interface PostProcessColorPassOptions<TUniformType = string> {
  readonly shaderId: string;
  readonly label: string;
  readonly code: string;
  readonly colorFormat: GPUTextureFormat;
  /** Fixed auxiliary output format for consumers such as temporal raw-depth history; absent keeps one color attachment. */
  readonly secondaryColorFormat?: GPUTextureFormat;
  /** Optional final presentation attachment for a temporal resolve retaining its two original history outputs. */
  readonly tertiaryColorFormat?: GPUTextureFormat;
  /** Fixed fourth signal-statistics attachment; absent preserves existing one-to-three-target consumers. */
  readonly fourthColorFormat?: GPUTextureFormat;
  readonly uniforms: { readonly members: readonly { readonly name: string; readonly type: TUniformType }[] };
  readonly values: Readonly<Record<string, unknown>>;
  /** Optional same-frame depth input, bound after the color sources; admitted by its actual owner. */
  readonly depthView?: GPUTextureView | undefined;
  readonly sourceViews: readonly GPUTextureView[];
  /** Optional borrowed linear sampler for the filterable first color input, bound after all images. */
  readonly firstSourceSampler?: GPUSampler | undefined;
  readonly signal?: AbortSignal | undefined;
}
type Attachment = Omit<GPURenderPassColorAttachment, 'view'> & {
  view: GPURenderPassColorAttachment['view'] | undefined;
};

/** Shared native preparation/encoding/retirement boundary. Concrete display/composition consumers own parameter meaning and target lifetimes. */
export class PostProcessColorPass {
  private readonly _generation: number;
  private readonly _modules: ShaderModuleHandle[] = [];
  private readonly _packer: UniformPacker;
  private _pipeline: PipelineHandle<GPURenderPipeline> | undefined;
  private _material: BindGroupRecord | undefined;
  private _empty: GPUBindGroup | undefined;
  private _pages: UniformPageSet | undefined;
  private _slot: UniformPageSlot | undefined;
  private _writer: PreparedUniformWriter | undefined;
  private _write: (() => boolean) | undefined;
  private readonly _offsets = new Uint32Array(1);
  private _pending: Promise<void> | undefined;
  private _ready = false;
  private _destroyed = false;
  private readonly _attachment: Attachment = {
    view: undefined,
    loadOp: 'clear',
    storeOp: 'store',
    clearValue: { r: 0, g: 0, b: 0, a: 0 },
  };
  private readonly _secondary: Attachment | undefined;
  private readonly _tertiary: Attachment | undefined;
  private readonly _fourth: Attachment | undefined;
  private readonly _pass: GPURenderPassDescriptor;
  /**
   * @param backend Sole Scene native owner.
   * @param options Fixed program/format/inputs and privately owned stable parameter storage.
   */
  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _options: PostProcessColorPassOptions<PostProcessUniformType>
  ) {
    this._generation = _backend.deviceGeneration;
    this._packer = new UniformPacker(_options.uniforms);
    const attachments = [this._attachment as GPURenderPassColorAttachment];
    if (_options.secondaryColorFormat !== undefined) {
      this._secondary = {
        view: undefined,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      };
      attachments.push(this._secondary as GPURenderPassColorAttachment);
    }
    if (_options.tertiaryColorFormat !== undefined) {
      this._tertiary = {
        view: undefined,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      };
      attachments.push(this._tertiary as GPURenderPassColorAttachment);
    }
    if (_options.fourthColorFormat !== undefined) {
      this._fourth = {
        view: undefined,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      };
      attachments.push(this._fourth as GPURenderPassColorAttachment);
    }
    this._pass = { label: _options.label, colorAttachments: attachments };
  }
  /**
   * @returns One shared complete preparation Promise, without a submit.
   * @throws Synchronously after retirement, or rejects on actual native/cancellation failure and retires partial ownership.
   */
  prepare(): Promise<void> {
    this._check();
    this._pending ??= this._prepare().catch((error) => {
      this.destroy();
      throw error;
    });
    return this._pending;
  }
  /** Encode a prepared color command; changed parameters select a new address only when the current transaction already used the old one.
   * @param encoder Original active Scene encoder.
   * Modification:Codex,2026-11-01;use the native attachment union for output only;sampled sourceViews remain explicit GPUTextureViews.
   * @param output Current distinct native output attachment,borrowed only for this synchronous call and never used as a sampled input.
   * @param changed Concrete owner proved a real parameter mutation; stable values only mark the existing address used.
   * Modification:Codex,2026-11-09;allow a third real MRT destination so TAA history and final display share a native pass.
   * @param secondaryOutput Actual second destination for programs prepared with secondaryColorFormat; borrowed only during encoding.
   * @param tertiaryOutput Actual final canvas attachment for a prepared temporal/display MRT;cleared from the descriptor on every exit.
   * @param fourthOutput Actual fixed statistics target; its borrowed view is also cleared on every exit.
   * @returns No value;stable frames create no descriptors/resources/arrays.Unchanged parameters skip uploads;temporal consumers pack their current raster values.
   * @throws Unprepared/retired owner or actual native uniform/pass error; caller's existing FrameTransaction settles discard.
   */
  protected encodePrepared(
    encoder: GPUCommandEncoder,
    output: GPURenderPassColorAttachment['view'],
    changed: boolean,
    secondaryOutput?: GPUTextureView,
    tertiaryOutput?: GPURenderPassColorAttachment['view'],
    fourthOutput?: GPUTextureView,
    timestampWrites?: GPURenderPassTimestampWrites
  ): void {
    if (!this._ready || this._destroyed) {
      throw new Error(
        this._destroyed
          ? 'Post-process color pass is destroyed or stale.'
          : 'Post-process color pass is not prepared.'
      );
    }
    const pages = this._pages!;
    if (changed) {
      if (pages.isUsedThisFrame(this._slot!)) {
        const previous = this._slot!;
        this._slot = pages.allocate();
        pages.release(previous);
        this._write = pages.prepareWriteAndUse(this._slot, this._writer!.bytes);
        this._offsets[0] = this._slot.offset;
      }
      this._writer!.write();
      this._write!();
    } else {
      pages.markUsed(this._slot!);
    }
    // Modification: Codex,2026-10-31 — encode temporal color/depth together without a second pass or retained output lease.
    this._attachment.view = output;
    if (this._secondary !== undefined) {
      this._secondary.view = secondaryOutput;
    }
    if (this._tertiary !== undefined) {
      this._tertiary.view = tertiaryOutput;
    }
    if (this._fourth !== undefined) {
      this._fourth.view = fourthOutput;
    }
    if (timestampWrites !== undefined) {
      this._pass.timestampWrites = timestampWrites;
    } else {
      delete this._pass.timestampWrites;
    }
    try {
      const pass = encoder.beginRenderPass(this._pass);
      try {
        pass.setPipeline(this._pipeline!.pipeline!);
        pass.setBindGroup(0, this._empty!);
        pass.setBindGroup(1, this._slot!.bindGroup!, this._offsets);
        pass.setBindGroup(2, this._material!.bindGroup!);
        pass.setBindGroup(3, this._empty!);
        pass.draw(3);
      } finally {
        pass.end();
      }
    } finally {
      delete this._pass.timestampWrites;
      this._attachment.view = undefined;
      if (this._secondary !== undefined) {
        this._secondary.view = undefined;
      }
      if (this._tertiary !== undefined) {
        this._tertiary.view = undefined;
      }
      if (this._fourth !== undefined) {
        this._fourth.view = undefined;
      }
    }
  }
  /**
   * @returns No value; release native consumers/pages before borrowed parents, including acquisitions arriving after an earlier cancellation.
   */
  destroy(): void {
    this._destroyed = true;
    this._ready = false;
    this._attachment.view = undefined;
    if (this._secondary !== undefined) {
      this._secondary.view = undefined;
    }
    if (this._tertiary !== undefined) {
      this._tertiary.view = undefined;
    }
    if (this._fourth !== undefined) {
      this._fourth.view = undefined;
    }
    this._empty = undefined;
    if (this._material !== undefined) {
      const group = this._material;
      this._material = undefined;
      this._backend.bindGroups.release(group);
      if (this._backend.bindGroups.getReferenceCount(group.key) === 0) {
        this._backend.bindGroups.invalidate(group.key);
      }
    }
    if (this._pages !== undefined) {
      if (!this._backend.destroyed) {
        this._backend.releaseUniformPageSet(this._pages);
      }
      this._pages = undefined;
    }
    this._slot = undefined;
    this._writer = undefined;
    this._write = undefined;
    if (this._pipeline !== undefined) {
      this._backend.pipelineCompiler.release(this._pipeline);
      this._pipeline = undefined;
    }
    for (const module of this._modules) {
      this._backend.shaderCompiler.release(module);
    }
    this._modules.length = 0;
  }
  /**
   * @private Prepare the original four-group ABI using existing caches and one private reusable parameter byte buffer.
   */
  private async _prepare(): Promise<void> {
    const backend = this._backend;
    const options = this._options;
    for (const stage of ['vertex', 'fragment'] as const) {
      const entry = stage === 'vertex' ? 'displayVertexMain' : 'displayFragmentMain';
      const source = await createShaderSource({
        id: options.shaderId + '/' + stage,
        stage,
        code: options.code,
        entryPoints: [entry],
      });
      this._check();
      this._modules.push(await backend.shaderCompiler.acquireModule({ source }));
      this._check();
    }
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    this._check();
    const size = this._packer.getLayout().blockSize;
    const uniform = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: size },
        },
      ],
    });
    this._check();
    const entries: GPUBindGroupLayoutEntry[] = options.sourceViews.map((_, binding) => ({
      binding,
      visibility: GPUShaderStage.FRAGMENT,
      texture: {
        sampleType: binding === 0 && options.firstSourceSampler ? 'float' : 'unfilterable-float',
        viewDimension: '2d',
      },
    }));
    if (options.depthView !== undefined) {
      entries.push({
        binding: options.sourceViews.length,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'depth', viewDimension: '2d' },
      });
    }
    const samplerBinding = entries.length;
    if (options.firstSourceSampler) {
      entries.push({
        binding: samplerBinding,
        visibility: GPUShaderStage.FRAGMENT,
        sampler: { type: 'filtering' },
      });
    }
    const material = await backend.bindGroupLayouts.getOrCreate({ entries });
    this._check();
    const layout = await backend.pipelineLayouts.getOrCreate([empty, uniform, material, empty]);
    this._check();
    this._pipeline = await backend.pipelineCompiler.acquireRender({
      layout,
      vertex: { module: this._modules[0], entryPoint: 'displayVertexMain' },
      fragment: {
        module: this._modules[1],
        entryPoint: 'displayFragmentMain',
        targets:
          options.fourthColorFormat !== undefined
            ? [
                { format: options.colorFormat },
                { format: options.secondaryColorFormat! },
                { format: options.tertiaryColorFormat! },
                { format: options.fourthColorFormat },
              ]
            : options.tertiaryColorFormat !== undefined
              ? [
                  { format: options.colorFormat },
                  { format: options.secondaryColorFormat! },
                  { format: options.tertiaryColorFormat },
                ]
              : options.secondaryColorFormat === undefined
                ? [{ format: options.colorFormat }]
                : [{ format: options.colorFormat }, { format: options.secondaryColorFormat }],
      },
      primitive: { topology: 'triangle-list' },
    });
    this._check();
    this._empty = await backend.createBindGroup({ layout: empty.layout, entries: [] });
    this._check();
    const bindings = options.sourceViews.map((view, binding) => ({
      binding,
      resource: backend.resources.get(view),
    }));
    if (options.depthView !== undefined) {
      bindings.push({
        binding: options.sourceViews.length,
        resource: backend.resources.get(options.depthView),
      });
    }
    if (options.firstSourceSampler) {
      bindings.push({ binding: samplerBinding, resource: backend.resources.get(options.firstSourceSampler) });
    }
    this._material = await backend.bindGroups.getOrCreate({ layout: material, bindings });
    this._check();
    this._pages = backend.createUniformPageSet({
      layout: uniform.layout,
      blockSize: size,
      pageSlots: 16,
      label: options.label + ' parameters',
    });
    this._slot = this._pages.allocate();
    this._writer = this._packer.createPreparedWriter(options.values);
    this._write = this._pages.prepareWriteAndUse(this._slot, this._writer.bytes);
    this._offsets[0] = this._slot.offset;
    this._ready = true;
  }
  /**
   * @private Awaited acquisitions can cross real cancellation/device/owner retirement; stable encoding does not repeat these preparation checks.
   */
  private _check(): void {
    if (this._destroyed || this._backend.destroyed || this._backend.deviceGeneration !== this._generation) {
      throw new Error('Post-process color pass is destroyed or stale.');
    }
    if (this._options.signal?.aborted) {
      throw new DOMException('Post-process color pass preparation cancelled.', 'AbortError');
    }
  }
}
