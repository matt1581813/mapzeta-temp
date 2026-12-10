/** Immutable arguments actually recorded by the native render encoder,not desired CPU bindings. */
export interface NativeGroupFact {
  readonly group: GPUBindGroup;
  readonly offsets: readonly number[];
}
export interface NativeBufferFact {
  readonly buffer: GPUBuffer;
  readonly offset: number;
  readonly size: number | undefined;
}
export interface NativeDrawFact {
  readonly pipeline: GPURenderPipeline | undefined;
  readonly groups: readonly (NativeGroupFact | undefined)[];
  readonly vertices: readonly (NativeBufferFact | undefined)[];
  readonly indices: (NativeBufferFact & { format: GPUIndexFormat }) | undefined;
  readonly indexed: boolean;
  readonly count: number;
  readonly instances: number;
  readonly first: number;
  readonly baseVertex: number;
  readonly firstInstance: number;
}
export interface NativeViewFact {
  readonly texture: GPUTexture;
  readonly descriptor: GPUTextureViewDescriptor;
}
export interface NativeFrameFacts {
  readonly before: number;
  readonly after: number;
  readonly draws: readonly NativeDrawFact[];
  readonly bundleCalls: number;
  readonly directDraws: number;
}
interface EncoderState {
  pipeline: GPURenderPipeline | undefined;
  groups: (NativeGroupFact | undefined)[];
  vertices: (NativeBufferFact | undefined)[];
  indices: NativeDrawFact['indices'];
  draws: NativeDrawFact[];
}

/** Test-only native recording observer. Cold WeakMaps follow native owners;only an explicitly armed frame collects execution.
 * No Scene ownership,frame scheduling,submit or command semantics are changed. Finished bundle facts are never inferred from the product cache.
 */
export class NativeDrawFacts {
  private readonly _views = new WeakMap<GPUTextureView, NativeViewFact>();
  private readonly _groups = new WeakMap<GPUBindGroup, readonly GPUBindGroupEntry[]>();
  private readonly _samplers = new WeakMap<GPUSampler, GPUSamplerDescriptor>();
  private readonly _recordings = new WeakMap<GPURenderBundleEncoder, EncoderState>();
  private readonly _bundles = new WeakMap<GPURenderBundle, readonly NativeDrawFact[]>();
  private _passes = new WeakMap<GPURenderPassEncoder, EncoderState>();
  private readonly _ids = new WeakMap<object, number>();
  private _nextId = 1;
  private _waiting:
    { resolve: (frame: NativeFrameFacts) => void; reject: (error: unknown) => void } | undefined;
  private _active = false;
  private _draws: NativeDrawFact[] = [];
  private _bundleCalls = 0;
  private _directDraws = 0;
  private _failure: unknown;
  private _closed = false;
  private readonly _native = {
    view: GPUTexture.prototype.createView,
    sampler: GPUDevice.prototype.createSampler,
    group: GPUDevice.prototype.createBindGroup,
    bundle: GPUDevice.prototype.createRenderBundleEncoder,
    bundlePipeline: GPURenderBundleEncoder.prototype.setPipeline,
    bundleGroup: GPURenderBundleEncoder.prototype.setBindGroup,
    bundleVertex: GPURenderBundleEncoder.prototype.setVertexBuffer,
    bundleIndex: GPURenderBundleEncoder.prototype.setIndexBuffer,
    bundleDraw: GPURenderBundleEncoder.prototype.draw,
    bundleIndexed: GPURenderBundleEncoder.prototype.drawIndexed,
    bundleFinish: GPURenderBundleEncoder.prototype.finish,
    pass: GPUCommandEncoder.prototype.beginRenderPass,
    passPipeline: GPURenderPassEncoder.prototype.setPipeline,
    passGroup: GPURenderPassEncoder.prototype.setBindGroup,
    passVertex: GPURenderPassEncoder.prototype.setVertexBuffer,
    passIndex: GPURenderPassEncoder.prototype.setIndexBuffer,
    passDraw: GPURenderPassEncoder.prototype.draw,
    passIndexed: GPURenderPassEncoder.prototype.drawIndexed,
    bundles: GPURenderPassEncoder.prototype.executeBundles,
  };

  /** Install before actual Scene initialization so even a cached bundle has original native recording facts.
   * @throws Native installation failure;the diagnostic entry owns restoration on shutdown.
   */
  constructor() {
    this._install();
  }
  /**
   * @returns Whether the next actual Scene frame has been requested explicitly.
   */
  get pending(): boolean {
    return this._waiting !== undefined;
  }
  /**
   * @param value Real native owner.
   * @returns Diagnostic identity valid within this run only;not a cross-stage content key.
   */
  identity(value: object): number {
    let id = this._ids.get(value);
    if (id === undefined) {
      id = this._nextId++;
      this._ids.set(value, id);
    }
    return id;
  }
  /**
   * @param view Actual binding resource.
   * @returns Its original native creation arguments.
   * @throws Missing native observation.
   */
  view(view: GPUTextureView): NativeViewFact {
    const fact = this._views.get(view);
    if (fact === undefined) {
      throw new Error('Actual native texture view has no creation facts');
    }
    return fact;
  }
  /**
   * @param group Actual executed native group.
   * @returns Creation-time resource/offset snapshots.
   * @throws Missing native observation.
   */
  entries(group: GPUBindGroup): readonly GPUBindGroupEntry[] {
    const fact = this._groups.get(group);
    if (fact === undefined) {
      throw new Error('Actual native group has no creation facts');
    }
    return fact;
  }
  /**
   * @param sampler Actual bound sampler.
   * @returns Explicit fields originally supplied to native creation;no guessed defaults.
   * @throws Missing observation.
   */
  sampler(sampler: GPUSampler): GPUSamplerDescriptor {
    const fact = this._samplers.get(sampler);
    if (fact === undefined) {
      throw new Error('Actual native sampler has no creation facts');
    }
    return fact;
  }
  /**
   * @returns Facts after one real future Scene render/submit.
   * @throws Overlap or retired observer;native failures reject the pending capture.
   */
  arm(): Promise<NativeFrameFacts> {
    if (this._closed || this._waiting !== undefined) {
      throw new Error('Native frame observer is closed or already armed');
    }
    return new Promise((resolve, reject) => {
      this._waiting = { resolve, reject };
    });
  }
  /**
   * @returns No value;called only for the one explicitly armed Scene frame.
   */
  beginFrame(): void {
    this._active = true;
    this._draws = [];
    this._passes = new WeakMap();
    this._bundleCalls = 0;
    this._directDraws = 0;
    this._failure = undefined;
  }
  /**
   * @param before Previous accepted serial.
   * @param after Current accepted serial.
   * @param error Actual original frame failure,if any.
   * @returns No value;detaches the native facts before settling the explicit capture.
   */
  endFrame(before: number, after: number, error?: unknown): void {
    this._active = false;
    const waiting = this._waiting!;
    this._waiting = undefined;
    const failure = error ?? this._failure;
    if (failure !== undefined) {
      waiting.reject(failure);
    } else {
      waiting.resolve({
        before,
        after,
        draws: this._draws,
        bundleCalls: this._bundleCalls,
        directDraws: this._directDraws,
      });
    }
    this._draws = [];
  }
  /** Restore only this diagnostic's native methods before ordinary Scene retirement.
   * @returns No value;any pending explicit capture rejects. Does not destroy borrowed native resources.
   */
  destroy(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    this._waiting?.reject(new Error('Native facts observer closed'));
    this._waiting = undefined;
    this._active = false;
    this._draws = [];
    const n = this._native;
    GPUTexture.prototype.createView = n.view;
    GPUDevice.prototype.createSampler = n.sampler;
    GPUDevice.prototype.createBindGroup = n.group;
    GPUDevice.prototype.createRenderBundleEncoder = n.bundle;
    GPURenderBundleEncoder.prototype.setPipeline = n.bundlePipeline;
    GPURenderBundleEncoder.prototype.setBindGroup = n.bundleGroup;
    GPURenderBundleEncoder.prototype.setVertexBuffer = n.bundleVertex;
    GPURenderBundleEncoder.prototype.setIndexBuffer = n.bundleIndex;
    GPURenderBundleEncoder.prototype.draw = n.bundleDraw;
    GPURenderBundleEncoder.prototype.drawIndexed = n.bundleIndexed;
    GPURenderBundleEncoder.prototype.finish = n.bundleFinish;
    GPUCommandEncoder.prototype.beginRenderPass = n.pass;
    GPURenderPassEncoder.prototype.setPipeline = n.passPipeline;
    GPURenderPassEncoder.prototype.setBindGroup = n.passGroup;
    GPURenderPassEncoder.prototype.setVertexBuffer = n.passVertex;
    GPURenderPassEncoder.prototype.setIndexBuffer = n.passIndex;
    GPURenderPassEncoder.prototype.draw = n.passDraw;
    GPURenderPassEncoder.prototype.drawIndexed = n.passIndexed;
    GPURenderPassEncoder.prototype.executeBundles = n.bundles;
  }
  /**
   * @private Install explicit native API forwarding once. Dictionary/array snapshots occur on resource creation or armed execution only.
   */
  private _install(): void {
    const owner = this;
    const n = this._native;
    /** Retain the actual parent/range at native view creation. */
    GPUTexture.prototype.createView = function (descriptor?: GPUTextureViewDescriptor) {
      const view = n.view.call(this, descriptor);
      owner._views.set(view, { texture: this, descriptor: { ...descriptor } });
      return view;
    };
    /** Preserve only explicit native sampler arguments. */
    GPUDevice.prototype.createSampler = function (descriptor?: GPUSamplerDescriptor) {
      const sampler = n.sampler.call(this, descriptor);
      owner._samplers.set(sampler, { ...descriptor });
      return sampler;
    };
    /** Capture immutable binding entries before their caller-owned dictionaries can be reused. */
    GPUDevice.prototype.createBindGroup = function (descriptor: GPUBindGroupDescriptor) {
      const entries = Array.from(descriptor.entries, (entry) => ({
        binding: entry.binding,
        resource: _resource(entry.resource),
      }));
      const group = n.group.call(this, { ...descriptor, entries });
      owner._groups.set(group, entries);
      return group;
    };
    /** Allocate cold native recording state;finished encoders are not reused. */
    GPUDevice.prototype.createRenderBundleEncoder = function (descriptor: GPURenderBundleEncoderDescriptor) {
      const encoder = n.bundle.call(this, descriptor);
      owner._recordings.set(encoder, _state());
      return encoder;
    };
    /** Record actual pipeline arguments. */
    GPURenderBundleEncoder.prototype.setPipeline = function (pipeline: GPURenderPipeline) {
      n.bundlePipeline.call(this, pipeline);
      owner._recordings.get(this)!.pipeline = pipeline;
    };
    /** Preserve WebIDL overload selection and copy only the actually consumed offsets. */
    GPURenderBundleEncoder.prototype.setBindGroup = function (
      index: number,
      group: GPUBindGroup | null | undefined,
      offsets?: Iterable<number> | Uint32Array,
      start?: number,
      length?: number
    ) {
      if (start === undefined) {
        (
          n.bundleGroup as (
            this: GPURenderBundleEncoder,
            index: number,
            group: GPUBindGroup | null | undefined,
            offsets?: Iterable<number>
          ) => undefined
        ).call(this, index, group, offsets);
      } else {
        n.bundleGroup.call(this, index, group, offsets as Uint32Array, start, length!);
      }
      owner._recordings.get(this)!.groups[index] = _group(group, offsets, start, length);
    };
    /** Record vertex range ownership exactly as encoded. */
    GPURenderBundleEncoder.prototype.setVertexBuffer = function (
      slot: number,
      buffer: GPUBuffer | null | undefined,
      offset?: number,
      size?: number
    ) {
      n.bundleVertex.call(this, slot, buffer, offset, size);
      owner._recordings.get(this)!.vertices[slot] =
        buffer == null ? undefined : { buffer, offset: offset ?? 0, size };
    };
    /** Record index range ownership exactly as encoded. */
    GPURenderBundleEncoder.prototype.setIndexBuffer = function (
      buffer: GPUBuffer,
      format: GPUIndexFormat,
      offset?: number,
      size?: number
    ) {
      n.bundleIndex.call(this, buffer, format, offset, size);
      owner._recordings.get(this)!.indices = { buffer, format, offset: offset ?? 0, size };
    };
    /** Copy immutable arguments at the native indexed draw,not at bundle replay. */
    GPURenderBundleEncoder.prototype.drawIndexed = function (
      count: number,
      instances?: number,
      first?: number,
      base?: number,
      firstInstance?: number
    ) {
      n.bundleIndexed.call(this, count, instances, first, base, firstInstance);
      const state = owner._recordings.get(this)!;
      state.draws.push(_draw(state, true, count, instances, first, base, firstInstance));
    };
    /** Keep nonindexed native draws visible instead of silently discarding them. */
    GPURenderBundleEncoder.prototype.draw = function (
      count: number,
      instances?: number,
      first?: number,
      firstInstance?: number
    ) {
      n.bundleDraw.call(this, count, instances, first, firstInstance);
      const state = owner._recordings.get(this)!;
      state.draws.push(_draw(state, false, count, instances, first, 0, firstInstance));
    };
    /** Associate the actual finished bundle with its recorded draw arguments. */
    GPURenderBundleEncoder.prototype.finish = function (descriptor?: GPURenderBundleDescriptor) {
      const bundle = n.bundleFinish.call(this, descriptor);
      owner._bundles.set(bundle, owner._recordings.get(this)!.draws);
      owner._recordings.delete(this);
      return bundle;
    };
    /** Direct-pass state exists only while the explicit frame is armed. */
    GPUCommandEncoder.prototype.beginRenderPass = function (descriptor: GPURenderPassDescriptor) {
      const pass = n.pass.call(this, descriptor);
      if (owner._active) {
        owner._passes.set(pass, _state());
      }
      return pass;
    };
    /** Preserve direct pipeline calls without idle-frame snapshots. */
    GPURenderPassEncoder.prototype.setPipeline = function (pipeline: GPURenderPipeline) {
      n.passPipeline.call(this, pipeline);
      if (owner._active) {
        owner._passes.get(this)!.pipeline = pipeline;
      }
    };
    /** Preserve direct binding calls and the actual dynamic offset subset. */
    GPURenderPassEncoder.prototype.setBindGroup = function (
      index: number,
      group: GPUBindGroup | null | undefined,
      offsets?: Iterable<number> | Uint32Array,
      start?: number,
      length?: number
    ) {
      if (start === undefined) {
        (
          n.passGroup as (
            this: GPURenderPassEncoder,
            index: number,
            group: GPUBindGroup | null | undefined,
            offsets?: Iterable<number>
          ) => undefined
        ).call(this, index, group, offsets);
      } else {
        n.passGroup.call(this, index, group, offsets as Uint32Array, start, length!);
      }
      if (owner._active) {
        owner._passes.get(this)!.groups[index] = _group(group, offsets, start, length);
      }
    };
    /** Preserve direct vertex ranges on the armed frame. */
    GPURenderPassEncoder.prototype.setVertexBuffer = function (
      slot: number,
      buffer: GPUBuffer | null | undefined,
      offset?: number,
      size?: number
    ) {
      n.passVertex.call(this, slot, buffer, offset, size);
      if (owner._active) {
        owner._passes.get(this)!.vertices[slot] =
          buffer == null ? undefined : { buffer, offset: offset ?? 0, size };
      }
    };
    /** Preserve direct index ranges on the armed frame. */
    GPURenderPassEncoder.prototype.setIndexBuffer = function (
      buffer: GPUBuffer,
      format: GPUIndexFormat,
      offset?: number,
      size?: number
    ) {
      n.passIndex.call(this, buffer, format, offset, size);
      if (owner._active) {
        owner._passes.get(this)!.indices = { buffer, format, offset: offset ?? 0, size };
      }
    };
    /** Record only actual direct indexed execution,including its original order. */
    GPURenderPassEncoder.prototype.drawIndexed = function (
      count: number,
      instances?: number,
      first?: number,
      base?: number,
      firstInstance?: number
    ) {
      n.passIndexed.call(this, count, instances, first, base, firstInstance);
      if (owner._active) {
        owner._draws.push(
          _draw(owner._passes.get(this)!, true, count, instances, first, base, firstInstance)
        );
        owner._directDraws++;
      }
    };
    /** Record actual direct nonindexed execution too. */
    GPURenderPassEncoder.prototype.draw = function (
      count: number,
      instances?: number,
      first?: number,
      firstInstance?: number
    ) {
      n.passDraw.call(this, count, instances, first, firstInstance);
      if (owner._active) {
        owner._draws.push(_draw(owner._passes.get(this)!, false, count, instances, first, 0, firstInstance));
        owner._directDraws++;
      }
    };
    /** Expand the actual executed native bundles;missing cold facts fail instead of falling back to desired product commands. */
    GPURenderPassEncoder.prototype.executeBundles = function (bundles: Iterable<GPURenderBundle>) {
      if (!owner._active) {
        n.bundles.call(this, bundles);
        return;
      }
      const actual = Array.from(bundles);
      n.bundles.call(this, actual);
      owner._bundleCalls++;
      for (const bundle of actual) {
        const draws = owner._bundles.get(bundle);
        if (draws === undefined) {
          owner._failure = new Error('Executed native bundle has no original recording facts');
          continue;
        }
        for (const draw of draws) {
          owner._draws.push(draw);
        }
      }
      owner._passes.set(this, _state());
    };
  }
}

/**
 * @private Snapshot only mutable buffer-binding dictionaries;native view/sampler identities must stay native.
 */
function _resource(resource: GPUBindingResource): GPUBindingResource {
  if ('buffer' in resource) {
    return {
      buffer: resource.buffer,
      ...(resource.offset === undefined ? {} : { offset: resource.offset }),
      ...(resource.size === undefined ? {} : { size: resource.size }),
    };
  }
  return resource;
}
/**
 * @private Cold encoder state whose draw snapshots detach all mutable lists.
 */
function _state(): EncoderState {
  return { pipeline: undefined, groups: [], vertices: [], indices: undefined, draws: [] };
}
/**
 * @private Decode the native dynamic-offset overload once at the original command call.
 */
function _group(
  group: GPUBindGroup | null | undefined,
  offsets: Iterable<number> | Uint32Array | undefined,
  start: number | undefined,
  length: number | undefined
): NativeGroupFact | undefined {
  return group == null
    ? undefined
    : {
        group,
        offsets:
          offsets === undefined
            ? []
            : start === undefined
              ? Array.from(offsets)
              : Array.from((offsets as Uint32Array).subarray(start, start + length!)),
      };
}
/**
 * @private Capture actual native draw state,keeping creation-time offsets instead of live mutable CPU commands.
 */
function _draw(
  state: EncoderState,
  indexed: boolean,
  count: number,
  instances: number | undefined,
  first: number | undefined,
  base: number | undefined,
  firstInstance: number | undefined
): NativeDrawFact {
  return {
    pipeline: state.pipeline,
    groups: state.groups.slice(),
    vertices: state.vertices.slice(),
    indices: state.indices,
    indexed,
    count,
    instances: instances ?? 1,
    first: first ?? 0,
    baseVertex: base ?? 0,
    firstInstance: firstInstance ?? 0,
  };
}
