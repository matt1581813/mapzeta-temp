// Original solar-only48-byte stages, adapted from accepted Cesium (Apache-2.0).
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import type { UniformPageSet, UniformPageSlot } from '../../../gpu/UniformPageSet.js';
import { UniformPacker } from '../../../gpu/uniforms/UniformPacker.js';
import type { PreparedUniformWriter } from '../../../gpu/uniforms/createPreparedUniformWriter.js';
import code from './shaders/sunBloom.wgsl';

export type SolarBloomStage = 'bright' | 'blur' | 'composite';
export interface SolarBloomValues {
  readonly extentDirection: readonly number[];
  readonly photometry: readonly number[];
  readonly region: readonly number[];
}
export interface SolarBloomOptions {
  readonly stage: SolarBloomStage;
  readonly colorFormat: 'rgba16float' | 'rgba32float';
  readonly source: GPUTextureView;
  readonly bloom: GPUTextureView;
  readonly signal?: AbortSignal | undefined;
}
export interface PreparedSolarBloomView {
  readonly slot: UniformPageSlot;
  readonly offsets: Uint32Array<ArrayBuffer>;
  readonly writer: PreparedUniformWriter;
  readonly write: () => boolean;
  dirty: boolean;
}
type BorrowedAttachment = Omit<GPURenderPassColorAttachment, 'view'> & { view: GPUTextureView | undefined };

/** Prepared original stage, fixed material identities and explicit stable parameter addresses. It owns no target, frame or submit loop. */
export class SunBloomResources {
  private readonly _generation: number;
  private readonly _fragment: string;
  private _destroyed = false;
  private _ready = false;
  private _pending: Promise<void> | undefined;
  private readonly _modules: ShaderModuleHandle[] = [];
  private _pipeline: PipelineHandle<GPURenderPipeline> | undefined;
  private _material: BindGroupRecord | undefined;
  private _pages: UniformPageSet | undefined;
  private _empty: GPUBindGroup | undefined;
  private readonly _packer = new UniformPacker({
    members: [
      { name: 'extentDirection', type: 'vec4<f32>' },
      { name: 'photometry', type: 'vec4<f32>' },
      { name: 'region', type: 'vec4<f32>' },
    ],
  });
  private readonly _attachment: BorrowedAttachment = {
    view: undefined,
    loadOp: 'clear',
    storeOp: 'store',
    clearValue: { r: 0, g: 0, b: 0, a: 0 },
  };
  private readonly _pass: GPURenderPassDescriptor;
  /**
   * @param backend Existing Scene GPU owner.
   * @param options Fixed actual source/bloom views, stage and admitted output format; parents outlive this consumer.
   */
  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _options: SolarBloomOptions
  ) {
    this._generation = _backend.deviceGeneration;
    this._fragment = _fragmentEntry(_options.stage);
    this._pass = {
      label: 'Solar bloom ' + _options.stage,
      colorAttachments: [this._attachment as GPURenderPassColorAttachment],
    };
  }
  /**
   * @returns One shared native preparation Promise.
   * @throws Synchronously after retirement; actual async/cancellation errors reject and retire partial acquisitions.
   */
  prepare(): Promise<void> {
    this._check();
    this._pending ??= this._prepare().catch((error) => {
      this.destroy();
      throw error;
    });
    return this._pending;
  }
  /**
   * @param values Stable private3vec4 storage with configuration-derived photometry and actual projected region.
   * @returns Fixed48-byte slot/writer admitted once.
   * @throws Unready/retired owner or invalid new uniform shape at this entry.
   */
  prepareView(values: SolarBloomValues): PreparedSolarBloomView {
    this._check();
    if (!this._ready) {
      throw new Error('Solar bloom pass is not prepared.');
    }
    const writer = this._packer.createPreparedWriter(values);
    const slot = this._pages!.allocate();
    return {
      slot,
      offsets: new Uint32Array([slot.offset]),
      writer,
      write: this._pages!.prepareWriteAndUse(slot, writer.bytes),
      dirty: true,
    };
  }
  /**
   * @param view Owned fixed source address.
   * @returns No value; actual configuration/view edits request a numeric rewrite once.
   */
  markChanged(view: PreparedSolarBloomView): void {
    view.dirty = true;
  }
  /**
   * @param encoder Original active Scene encoder.
   * @param output Actual distinct target.
   * @param view Fixed prepared parameter binding.
   * @returns No value; stable draws only mark the page used, with no descriptors/arrays/slot recreation or input checks.
   * @throws Original unready/destroyed state or native encoding failure, clearing the output borrow on every exit.
   */
  encode(
    encoder: GPUCommandEncoder,
    output: GPUTextureView,
    view: PreparedSolarBloomView,
    timestampWrites?: GPURenderPassTimestampWrites
  ): void {
    if (!this._ready || this._destroyed) {
      throw new Error(
        this._destroyed
          ? 'Solar bloom resources are destroyed or stale.'
          : 'Solar bloom pass is not prepared.'
      );
    }
    this._attachment.view = output;
    const passDesc = this._pass as { timestampWrites?: GPURenderPassTimestampWrites | undefined };
    try {
      if (view.dirty) {
        view.writer.write();
        view.write();
        view.dirty = false;
      } else {
        this._pages!.markUsed(view.slot);
      }
      passDesc.timestampWrites = timestampWrites;
      let pass: GPURenderPassEncoder;
      try {
        pass = encoder.beginRenderPass(this._pass);
      } finally {
        passDesc.timestampWrites = undefined;
      }
      try {
        pass.setPipeline(this._pipeline!.pipeline!);
        pass.setBindGroup(0, this._empty!);
        pass.setBindGroup(1, view.slot.bindGroup!, view.offsets);
        pass.setBindGroup(2, this._material!.bindGroup!);
        pass.setBindGroup(3, this._empty!);
        pass.draw(3);
      } finally {
        pass.end();
      }
    } finally {
      this._attachment.view = undefined;
    }
  }
  /**
   * @returns No value; release only owned pages/program/group, including a native result arriving after earlier cancellation.
   */
  destroy(): void {
    this._destroyed = true;
    this._ready = false;
    this._attachment.view = undefined;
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
   * @private Native compilation/material creation occurs only at preparation; original shader stages and48-byteABI stay fixed.
   */
  private async _prepare(): Promise<void> {
    const backend = this._backend;
    for (const stage of ['vertex', 'fragment'] as const) {
      const entry = stage === 'vertex' ? 'bloomVertexMain' : this._fragment;
      const source = await createShaderSource({
        id: 'mapzeta/sunBloom/' + stage + (stage === 'fragment' ? '/' + this._options.stage : ''),
        stage,
        code,
        entryPoints: [entry],
      });
      this._check();
      this._modules.push(await backend.shaderCompiler.acquireModule({ source }));
      this._check();
    }
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    this._check();
    const uniform = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 48 },
        },
      ],
    });
    this._check();
    const material = await backend.bindGroupLayouts.getOrCreate({
      entries: [0, 1].map((binding) => ({
        binding,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
      })),
    });
    this._check();
    const layout = await backend.pipelineLayouts.getOrCreate([empty, uniform, material, empty]);
    this._check();
    this._pipeline = await backend.pipelineCompiler.acquireRender({
      layout,
      vertex: { module: this._modules[0], entryPoint: 'bloomVertexMain' },
      fragment: {
        module: this._modules[1],
        entryPoint: this._fragment,
        targets: [{ format: this._options.colorFormat }],
      },
      primitive: { topology: 'triangle-list' },
    });
    this._check();
    this._empty = await backend.createBindGroup({ layout: empty.layout, entries: [] });
    this._check();
    this._material = await backend.bindGroups.getOrCreate({
      layout: material,
      bindings: [
        { binding: 0, resource: backend.resources.get(this._options.source) },
        { binding: 1, resource: backend.resources.get(this._options.bloom) },
      ],
    });
    this._check();
    this._pages = backend.createUniformPageSet({
      layout: uniform.layout,
      blockSize: 48,
      pageSlots: 16,
      label: 'Solar bloom ' + this._options.stage + ' parameters',
    });
    this._ready = true;
  }
  /**
   * @private Awaited native acquisition can cross cancellation/device retirement; stable frame parameters are not revalidated here.
   */
  private _check(): void {
    if (this._destroyed || this._backend.destroyed || this._backend.deviceGeneration !== this._generation) {
      throw new Error('Solar bloom resources are destroyed or stale.');
    }
    if (this._options.signal?.aborted) {
      throw new DOMException('Solar bloom preparation cancelled.', 'AbortError');
    }
  }
}
/**
 * @private Admit fixed stage names once at construction, retaining the original unknown-stage error boundary.
 */
function _fragmentEntry(stage: SolarBloomStage): string {
  if (stage === 'bright') {
    return 'bloomBrightMain';
  }
  if (stage === 'blur') {
    return 'bloomBlurMain';
  }
  if (stage === 'composite') {
    return 'bloomCompositeMain';
  }
  throw new TypeError('Unknown solar bloom stage.');
}
