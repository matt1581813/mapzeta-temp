export type BindingResourceKind = 'buffer' | 'texture-view' | 'sampler';
export type NativeBindingResource = GPUBuffer | GPUTextureView | GPUSampler;
/** Stable Worker-local identity; buffer capacity/usage are zero for non-buffer resources. No record crosses a Worker boundary. */
export interface GpuResourceReference<T extends NativeBindingResource = NativeBindingResource> {
  readonly id: number;
  readonly kind: BindingResourceKind;
  readonly deviceGeneration: number;
  readonly byteLength: number;
  readonly usage: number;
  readonly resource: T | undefined;
  readonly live: boolean;
}

/** Registry-created immutable metadata with native lifetime kept in private, mutable slots. */
class ResourceReference<T extends NativeBindingResource> implements GpuResourceReference<T> {
  readonly id: number;
  readonly kind: BindingResourceKind;
  readonly deviceGeneration: number;
  readonly byteLength: number;
  readonly usage: number;
  #resource: T | undefined;
  /**
   * @internal Only the registry constructs these records from a native factory's actual return value.
   */
  constructor(
    id: number,
    kind: BindingResourceKind,
    generation: number,
    resource: T,
    byteLength: number,
    usage: number
  ) {
    this.id = id;
    this.kind = kind;
    this.deviceGeneration = generation;
    this.#resource = resource;
    this.byteLength = byteLength;
    this.usage = usage;
    Object.freeze(this);
  }
  /** Native reference clears at logical retirement without changing the frozen identity metadata. */
  get resource(): T | undefined {
    return this.#resource;
  }
  /** Logical liveness, independent of native GPU execution completion. */
  get live(): boolean {
    return this.#resource !== undefined;
  }
  /**
   * @internal Backend/registry own retirement; this implementation class is not exported.
   */
  retire(): void {
    this.#resource = undefined;
  }
}

/** One Backend's native binding identities, with a single weak native lookup and explicit live ownership. Never creates/destroys GPU objects. */
export class GpuResourceRegistry {
  readonly deviceGeneration: number;
  private readonly _byNative = new WeakMap<NativeBindingResource, ResourceReference<NativeBindingResource>>();
  private readonly _live = new Set<ResourceReference<NativeBindingResource>>();
  private readonly _textures = new Map<GPUTexture, Set<ResourceReference<GPUTextureView>>>();
  private readonly _onRetire: ((reference: GpuResourceReference) => void) | undefined;
  private _nextId = 1;

  /**
   * @param deviceGeneration Actual Backend generation.
   * @param onRetire The Backend's one direct binding-cache retirement callback, not an event bus or user callback.
   */
  constructor(deviceGeneration: number, onRetire?: (reference: GpuResourceReference) => void) {
    this.deviceGeneration = deviceGeneration;
    this._onRetire = onRetire;
  }
  /** Live buffer/view/sampler identities; no growing history of retired metadata is retained here. */
  get resourceCount(): number {
    return this._live.size;
  }
  /** Registered native texture parents, including ones without child views. */
  get textureCount(): number {
    return this._textures.size;
  }
  /**
   * @internal
   * @param buffer Actual live-owner native creation result.
   * @param byteLength Prepared native buffer capacity.
   * @param usage Prepared native usage flags.
   * @returns One stable registered buffer identity; no repeated descriptor validation.
   */
  registerBuffer(buffer: GPUBuffer, byteLength: number, usage: number): GpuResourceReference<GPUBuffer> {
    return this._register(buffer, 'buffer', byteLength, usage);
  }
  /**
   * @internal
   * @param texture Native parent already accepted by this Backend's resource factory.
   * @returns No value; later default/subresource views belong to this parent.
   */
  registerTexture(texture: GPUTexture): void {
    this._textures.set(texture, new Set());
  }
  /**
   * @internal
   * @param texture Parent proven registered/live by the Backend view-creation entry.
   * @param view Actual native view creation result.
   * @returns Distinct stable view identity; equality of view descriptors does not invent native equality.
   */
  registerTextureView(texture: GPUTexture, view: GPUTextureView): GpuResourceReference<GPUTextureView> {
    const reference = this._register(view, 'texture-view', 0, 0);
    this._textures.get(texture)!.add(reference);
    return reference;
  }
  /**
   * @internal
   * @param sampler Actual live-owner native creation result.
   * @returns One stable sampler identity.
   */
  registerSampler(sampler: GPUSampler): GpuResourceReference<GPUSampler> {
    return this._register(sampler, 'sampler', 0, 0);
  }

  /**
   * @param native Candidate native resource at preparation.
   * @returns Existing owned identity, or undefined for foreign/retired native objects; no snapshot allocation.
   */
  get(native: NativeBindingResource): GpuResourceReference | undefined {
    return this._byNative.get(native);
  }
  /**
   * @param reference Unknown binding request identity.
   * @returns The same live factory-owned record; native compatibility remains actual bind-group validation.
   * @throws Error for copies, foreign owners and logical retirement.
   */
  resolve(reference: unknown): GpuResourceReference {
    if (!this._live.has(reference as ResourceReference<NativeBindingResource>)) {
      throw new Error('GPU binding resource is retired or foreign to this Backend.');
    }
    return reference as GpuResourceReference;
  }
  /**
   * @internal
   * @param native Buffer/sampler proven owned by its Backend release entry.
   * @returns No value; clears CPU/native identity without destroying an encoded resource.
   */
  retireResource(native: GPUBuffer | GPUSampler): void {
    const reference = this._byNative.get(native);
    // Device invalidation already revokes metadata; the Backend must still finish physical resource cleanup afterward.
    // This release-time state transition is not a repeated input/descriptor check in the frame loop.
    if (reference !== undefined) {
      this._retire(reference);
    }
  }
  /**
   * @internal
   * @param texture Parent proven live by Backend.releaseTextureResource.
   * @returns No value; all child view identities become immediately unusable by new preparations.
   */
  retireTexture(texture: GPUTexture): void {
    const views = this._textures.get(texture);
    // As above, an already revoked device leaves no view metadata for subsequent native-owner cleanup.
    if (views === undefined) {
      return;
    }
    for (const reference of views) {
      this._retire(reference);
    }
    this._textures.delete(texture);
  }
  /** Revoke every CPU/native reference at the actual Backend/device retirement boundary.
   * @returns No value; native destruction/encoder safety remain with Backend.
   */
  destroy(): void {
    for (const reference of this._live) {
      this._retire(reference);
    }
    this._textures.clear();
  }

  /**
   * @private Native factories supply already admitted capacity/usage; register one native identity, without building a nested memoization tree.
   */
  private _register<T extends NativeBindingResource>(
    native: T,
    kind: BindingResourceKind,
    byteLength: number,
    usage: number
  ): ResourceReference<T> {
    const reference = new ResourceReference(
      this._nextId++,
      kind,
      this.deviceGeneration,
      native,
      byteLength,
      usage
    );
    this._byNative.set(native, reference);
    this._live.add(reference);
    return reference;
  }
  /**
   * @private Revoke only a known live record; Backend release ownership has already been checked once.
   */
  private _retire(reference: ResourceReference<NativeBindingResource>): void {
    this._byNative.delete(reference.resource!);
    this._live.delete(reference);
    reference.retire();
    this._onRetire?.(reference);
  }
}
