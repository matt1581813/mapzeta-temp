// Native solar/lunar background resources adapted from accepted Cesium (Apache-2.0).
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import type { UniformPageSet, UniformPageSlot } from '../../../gpu/UniformPageSet.js';
import { UniformPacker } from '../../../gpu/uniforms/UniformPacker.js';
import type { PreparedUniformWriter } from '../../../gpu/uniforms/createPreparedUniformWriter.js';
import type { SolarViewValues } from './SolarViewState.js';
import type { LunarViewValues } from './LunarViewState.js';
import sunCode from './shaders/sun.wgsl';
import moonCode from './shaders/moon.wgsl';

export interface CelestialBodyOptions {
  readonly kind: 'sun' | 'moon';
  readonly format: 'rgba16float' | 'rgba8unorm';
  readonly texture?: { readonly view: GPUTextureView; readonly sampler: GPUSampler };
  readonly signal?: AbortSignal;
}
/** One fixed parameter address. Distinct same-frame A/B/A views have distinct retained slots, never repeated writes to one GPU address. */
export interface PreparedCelestialView {
  readonly slot: UniformPageSlot;
  readonly offsets: Uint32Array<ArrayBuffer>;
  readonly writer: PreparedUniformWriter;
  readonly write: () => boolean;
  dirty: boolean;
}
export interface CelestialTarget {
  readonly colorView: GPUTextureView;
  readonly depthView: GPUTextureView;
  readonly clearBeforeDraw?: boolean;
}
const sunMembers = [
  'rayRight',
  'rayUp',
  'rayForward',
  'observerScaled',
  'inverseRadii',
  'directionCosRadius',
  'radianceScale',
] as const;
const moonMembers = [
  'rayRight',
  'rayUp',
  'rayForward',
  'observerScaled',
  'inverseRadii',
  'moonOrigin',
  'moonRight',
  'moonUp',
  'moonForward',
  'lightDirection',
  'lightColor',
  'geodeticScale',
] as const;

/** Prepared physical disk program/parameter pages on the original Scene Backend. No device, target texture, frame driver or submit is owned here. */
export class CelestialBodyResources {
  private readonly _backend: WebGPUBackend;
  private readonly _generation: number;
  private readonly _kind: 'sun' | 'moon';
  private readonly _format: 'rgba16float' | 'rgba8unorm';
  private readonly _texture: CelestialBodyOptions['texture'];
  private readonly _signal: AbortSignal | undefined;
  private _destroyed = false;
  private _pending: Promise<void> | undefined;
  private readonly _modules: ShaderModuleHandle[] = [];
  private _pipeline: PipelineHandle<GPURenderPipeline> | undefined;
  private _material: BindGroupRecord | undefined;
  private _empty: GPUBindGroup | undefined;
  private _pages: UniformPageSet | undefined;
  private readonly _packer: UniformPacker;
  private readonly _color: GPURenderPassColorAttachment;
  private readonly _depth: GPURenderPassDepthStencilAttachment;
  private readonly _pass: GPURenderPassDescriptor;
  /**
   * @param backend Existing sole Scene GPU owner.
   * @param options Fixed body/format and optional same-device lunar texture borrow; caller retains parents until this consumer retires.
   */
  constructor(backend: WebGPUBackend, options: CelestialBodyOptions) {
    this._backend = backend;
    this._generation = backend.deviceGeneration;
    this._kind = options.kind;
    this._format = options.format;
    this._texture = options.texture;
    this._signal = options.signal;
    this._packer = new UniformPacker({
      members: (options.kind === 'sun' ? sunMembers : moonMembers).map((name) => ({
        name,
        type: 'vec4<f32>',
      })),
    });
    this._color = {
      view: undefined as unknown as GPUTextureView,
      clearValue: { r: 0, g: 0, b: 0, a: 0 },
      loadOp: 'clear',
      storeOp: 'store',
    };
    this._depth = { view: undefined as unknown as GPUTextureView, depthReadOnly: true };
    this._pass = {
      label: 'Celestial ' + options.kind + ' disk',
      colorAttachments: [this._color],
      depthStencilAttachment: this._depth,
    };
  }
  /** Share the real preparation Promise; repeated calls never create another pipeline/pages owner.
   * @returns Same ready/rejected Promise for this native owner.
   * @throws Error synchronously for an already retired owner; native/cancellation errors reject and clean partial resources.
   */
  prepare(): Promise<void> {
    this._check();
    this._pending ??= this._prepare().catch((error) => {
      this.destroy();
      throw error;
    });
    return this._pending;
  }
  /** Allocate a retained numeric binding outside drawing, admitting data/shape once with the prepared writer.
   * @param values Actual solar/lunar numeric owner workspace or an immutable explicit capture. Its array identities must remain unchanged.
   * @returns Fixed uniform address and writer; mutable sources call markChanged after real data revisions.
   * @throws Error for unprepared/retired resources or invalid new uniform shape at this boundary.
   */
  prepareView(values: SolarViewValues | LunarViewValues): PreparedCelestialView {
    this._check();
    if (this._pages === undefined) {
      throw new Error('Prepare celestial resources before binding a view.');
    }
    const writer = this._packer.createPreparedWriter(values);
    const slot = this._pages.allocate();
    return {
      slot,
      offsets: new Uint32Array([slot.offset]),
      writer,
      write: this._pages.prepareWriteAndUse(slot, writer.bytes),
      dirty: true,
    };
  }
  /**
   * @internal
   * @param view This consumer's retained view binding.
   * @returns No value; actual dependency changes mark its prepared source dirty without recapturing values.
   */
  markChanged(view: PreparedCelestialView): void {
    view.dirty = true;
  }
  /** Encode one real background body into existing color/depth attachments, preserving depth and its opaque dark-side semantics.
   * @param encoder Caller-owned original Scene encoder.
   * @param target Actual matching attachments; default retains color, clearBeforeDraw clears transparent black.
   * @param view Retained fixed parameter address for this actual encoded view.
   * @returns No value; stable values only mark their page used. No allocation, validation, lookup, finish or submit.
   */
  encode(encoder: GPUCommandEncoder, target: CelestialTarget, view: PreparedCelestialView): void {
    if (view.dirty) {
      view.writer.write();
      view.write();
      view.dirty = false;
    } else {
      this._pages!.markUsed(view.slot);
    }
    this._color.view = target.colorView;
    this._color.loadOp = target.clearBeforeDraw === true ? 'clear' : 'load';
    this._depth.view = target.depthView;
    const pass = encoder.beginRenderPass(this._pass);
    try {
      pass.setPipeline(this._pipeline!.pipeline!);
      pass.setBindGroup(0, this._empty!);
      pass.setBindGroup(1, view.slot.bindGroup!, view.offsets);
      pass.setBindGroup(2, this._material?.bindGroup ?? this._empty!);
      pass.setBindGroup(3, this._empty!);
      pass.draw(3);
    } finally {
      pass.end();
    }
  }
  /**
   * @returns Authoritative actual112/192-byte layout used by the real writer/pages/native program.
   */
  get uniformLayout() {
    return this._packer.getLayout();
  }
  /** Retire owned handles/pages; repeating after a late asynchronous acquisition also cleans that newly acquired handle.
   * @returns No value; caller-owned texture/target/depth/device stay borrowed, active-frame storage retires through the original transaction.
   */
  destroy(): void {
    this._destroyed = true;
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
    this._empty = undefined;
  }
  /**
   * @private Fixed shader/layout/pipeline and lunar resource bindings prepare only once, outside frame execution.
   */
  private async _prepare(): Promise<void> {
    const backend = this._backend;
    const kind = this._kind;
    const code = kind === 'sun' ? sunCode : moonCode;
    const vertex = kind + 'VertexMain';
    const fragment = kind + 'FragmentMain';
    for (const stage of ['vertex', 'fragment'] as const) {
      const source = await createShaderSource({
        id: 'mapzeta/celestial/' + kind + '/' + stage,
        stage,
        code,
        entryPoints: [stage === 'vertex' ? vertex : fragment],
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
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: this.uniformLayout.blockSize },
        },
      ],
    });
    this._check();
    const material =
      kind === 'sun'
        ? empty
        : await backend.bindGroupLayouts.getOrCreate({
            entries: [
              {
                binding: 0,
                visibility: GPUShaderStage.FRAGMENT,
                texture: { sampleType: 'float', viewDimension: '2d' },
              },
              { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
            ],
          });
    this._check();
    const layout = await backend.pipelineLayouts.getOrCreate([empty, uniform, material, empty]);
    this._check();
    this._pipeline = await backend.pipelineCompiler.acquireRender({
      layout,
      vertex: { module: this._modules[0], entryPoint: vertex },
      fragment: { module: this._modules[1], entryPoint: fragment, targets: [{ format: this._format }] },
      primitive: { topology: 'triangle-list' },
      depthStencil: { format: 'depth32float', depthWriteEnabled: false, depthCompare: 'greater-equal' },
    });
    this._check();
    this._empty = await backend.createBindGroup({ layout: empty.layout, entries: [] });
    this._check();
    if (kind === 'moon') {
      const texture = this._texture!;
      this._material = await backend.bindGroups.getOrCreate({
        layout: material,
        bindings: [
          { binding: 0, resource: backend.resources.get(texture.view) },
          { binding: 1, resource: backend.resources.get(texture.sampler) },
        ],
      });
      this._check();
    }
    this._pages = backend.createUniformPageSet({
      layout: uniform.layout,
      blockSize: this.uniformLayout.blockSize,
      pageSlots: 16,
      label: 'Celestial ' + kind + ' view uniforms',
    });
  }
  /**
   * @private Native asynchronous work may complete after cancellation or device retirement; no late result becomes a valid draw.
   */
  private _check(): void {
    if (this._destroyed || this._backend.destroyed || this._backend.deviceGeneration !== this._generation) {
      throw new Error('Celestial body resource owner is retired.');
    }
    if (this._signal?.aborted) {
      throw new DOMException('Celestial body preparation cancelled.', 'AbortError');
    }
  }
}
