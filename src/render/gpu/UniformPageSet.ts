/** One authoritative device/resource owner; uniform pages never combine an independent registry and backend. */
export interface UniformPageOwner {
  readonly deviceGeneration: number;
  readonly destroyed: boolean;
  readonly device: {
    readonly limits: {
      readonly minUniformBufferOffsetAlignment: number;
      readonly maxUniformBufferBindingSize: number;
      readonly maxBufferSize: number;
    };
    readonly queue: {
      /** Native immediate-copy upload, using byte offsets because staging is Uint8Array. */
      writeBuffer(
        buffer: GPUBuffer,
        offset: number,
        data: Uint8Array<ArrayBuffer>,
        dataOffset: number,
        size: number
      ): void;
    };
  };
  /** Allocate and register one actual uniform buffer with this owner. */
  createUniformBuffer(size: number, label: string): GPUBuffer;
  /** Retire this owner's native buffer after encoder settlement. */
  releaseUniformBuffer(buffer: GPUBuffer): void;
  /** Create a stable single-binding group on this same device. */
  createUniformBindGroup(
    layout: GPUBindGroupLayout,
    buffer: GPUBuffer,
    binding: number,
    size: number,
    label: string
  ): GPUBindGroup;
}

/** Stable native address; another in-frame value must acquire a different address. */
export interface UniformPageSlot {
  readonly buffer: GPUBuffer;
  readonly reference: GPUBuffer;
  readonly bindGroup: GPUBindGroup | undefined;
  readonly offset: number;
}
/** Configuration admitted once, before any page/binding allocation. */
export interface UniformPageOptions {
  readonly owner: UniformPageOwner;
  readonly layout?: GPUBindGroupLayout;
  readonly blockSize: number;
  readonly label: string;
  readonly binding?: number;
  readonly pageSlots?: number;
  /** Default keeps adjacent dirty runs separate;span may reupload clean CPU-mirrored bytes between dirty endpoints.
   * Use span for bounded,CPU-owned read-only uniform pages where native call reduction outweighs the extra copied bytes.
   */
  readonly uploadMode?: 'adjacent' | 'span';
}
/** Synchronous consumer proof; callers revoke active before leaving their certified range. */
export interface UniformUseScope {
  readonly active: boolean;
  readonly owner: UniformPageOwner;
}
/** Internal admitted record, held by a consumer rather than looked up for each draw. */
export interface UniformSlotUse {
  readonly owner: UniformPageSet;
  readonly slot: UniformPageSlot;
  live: boolean;
  initialized: boolean;
  usedFrame: number;
  usedScope: UniformUseScope | undefined;
}
interface SlotState extends UniformSlotUse {
  readonly page: Page;
  readonly index: number;
  revision: number;
  uploaded: number;
  queued: boolean;
}
interface Page {
  readonly buffer: GPUBuffer;
  readonly bindGroup: GPUBindGroup | undefined;
  readonly staging: Uint8Array<ArrayBuffer>;
  readonly free: number[];
  readonly dirty: SlotState[];
  cursor: number;
  live: number;
  queued: boolean;
}

/**
 * Stable aligned uniform pages adapted from the accepted WebGPUUniformPageSet.
 * Native uploads, binding creation and destruction stay on the existing GPU Backend.
 */
export class UniformPageSet {
  private readonly _owner: UniformPageOwner;
  private readonly _layout: GPUBindGroupLayout | undefined;
  private readonly _label: string;
  private readonly _binding: number;
  private readonly _blockSize: number;
  private readonly _stride: number;
  private readonly _pageSlots: number;
  private readonly _spanUploads: boolean;
  private readonly _generation: number;
  private readonly _pages = new Set<Page>();
  private readonly _availablePages = new Set<Page>();
  private readonly _slots = new Map<UniformPageSlot, SlotState>();
  private readonly _retired = new Set<SlotState>();
  private readonly _dirtyPages: Page[] = [];
  private readonly _flushResult = { calls: 0, bytes: 0 };
  private _nextPage = 0;
  private _active = false;
  private _frame = 0;
  private _destroyed = false;
  private _retiring = false;
  private _useScope: UniformUseScope | undefined;

  /**
   * @param options Owner, optional single-binding layout, fixed block bytes and page capacity.
   * @throws Error for unsupported registration-time limits.
   */
  constructor(options: UniformPageOptions) {
    const owner = options.owner;
    const limits = owner.device.limits;
    const blockSize = options.blockSize;
    const binding = options.binding ?? 0;
    const pageSlots = options.pageSlots ?? 1024;
    const alignment = limits.minUniformBufferOffsetAlignment;
    if (
      !Number.isSafeInteger(blockSize) ||
      blockSize <= 0 ||
      blockSize % 4 !== 0 ||
      blockSize > limits.maxUniformBufferBindingSize ||
      !Number.isSafeInteger(pageSlots) ||
      pageSlots <= 0 ||
      !Number.isSafeInteger(binding) ||
      binding < 0 ||
      !Number.isSafeInteger(alignment) ||
      alignment <= 0
    ) {
      throw new RangeError('Invalid uniform page size, alignment or binding.');
    }
    if (typeof options.label !== 'string' || options.label.length === 0) {
      throw new TypeError('Uniform pages require an owner label.');
    }
    if (
      options.uploadMode !== undefined &&
      options.uploadMode !== 'adjacent' &&
      options.uploadMode !== 'span'
    ) {
      throw new RangeError('Invalid uniform upload mode.');
    }
    this._owner = owner;
    this._layout = options.layout;
    this._label = options.label;
    this._binding = binding;
    this._blockSize = blockSize;
    this._stride = Math.ceil(blockSize / alignment) * alignment;
    this._pageSlots = Math.min(pageSlots, Math.floor(limits.maxBufferSize / this._stride));
    this._spanUploads = options.uploadMode === 'span';
    if (!Number.isSafeInteger(this._pageSlots) || this._pageSlots < 1) {
      throw new RangeError('Uniform page exceeds device buffer capacity.');
    }
    this._generation = owner.deviceGeneration;
  }

  /** Current native pages, for explicit resource inspection and tests. */
  get pageCount(): number {
    return this._pages.size;
  }
  /** Current logical live slots, excluding addresses awaiting physical recycling. */
  get slotCount(): number {
    return this._slots.size;
  }
  /** Actual owner identity for once-only combined-binding admission; not a per-frame snapshot. */
  get owner(): UniformPageOwner {
    return this._owner;
  }
  /** Fixed packed bytes admitted at construction, independent of dynamic-offset padding. */
  get blockSize(): number {
    return this._blockSize;
  }

  /** Open one submission transaction.
   * @throws Error for stale ownership or an overlapping frame.
   */
  beginFrame(): void {
    this._assertActive();
    if (this._active) {
      throw new Error('Uniform page frame is already active.');
    }
    this._active = true;
    this._useScope = undefined;
    this._frame++;
  }

  /**
   * @returns A stable address, allocated outside or inside a frame.
   * @throws Error for stale ownership or failed native allocation/binding.
   */
  allocate(): UniformPageSlot {
    this._assertActive();
    const page = this._availablePages.values().next().value ?? this._createPage();
    const index = page.free.length > 0 ? page.free.pop()! : page.cursor++;
    const slot: UniformPageSlot = Object.freeze({
      buffer: page.buffer,
      reference: page.buffer,
      bindGroup: page.bindGroup,
      offset: index * this._stride,
    });
    this._slots.set(slot, {
      owner: this,
      slot,
      live: true,
      page,
      index,
      initialized: false,
      usedFrame: -1,
      usedScope: undefined,
      revision: 0,
      uploaded: -1,
      queued: false,
    });
    page.live++;
    if (page.free.length === 0 && page.cursor === this._pageSlots) {
      this._availablePages.delete(page);
    }
    return slot;
  }

  /**
   * @param slot Live address.
   * @param bytes Complete packed block copied before return.
   * @returns Whether bytes changed.
   * @throws Error for wrong size, stale identity or in-frame overwrite.
   */
  write(slot: UniformPageSlot, bytes: Uint8Array): boolean {
    const state = this._getSlot(slot);
    if (!this._active) {
      throw new Error('Uniform writes require an active frame.');
    }
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== this._blockSize) {
      throw new RangeError('Uniform write must contain exactly one packed block.');
    }
    return this._writeSlotBytes(state, bytes);
  }

  /**
   * @param slot Live address.
   * @param bytes Private non-transferred fixed storage, retained for this consumer.
   * @returns Stable write-and-freeze operation, with shape admitted once.
   * @throws Error for invalid admission or later real lifetime/overwrite failures.
   */
  prepareWriteAndUse(slot: UniformPageSlot, bytes: Uint8Array): () => boolean {
    const state = this._getSlot(slot);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== this._blockSize) {
      throw new RangeError('Uniform write must contain exactly one packed block.');
    }
    /** The byte shape is stable; retirement, device generation and frame settlement can still change. */
    return (): boolean => {
      this._assertActive();
      if (!state.live || !this._active) {
        throw new Error('Uniform write requires a live slot and active frame.');
      }
      const changed = this._writeSlotBytes(state, bytes);
      state.usedFrame = this._frame;
      return changed;
    };
  }

  /**
   * @param slot Initialized address to freeze for the current encoder.
   * @throws Error if inactive, foreign or uninitialized.
   */
  markUsed(slot: UniformPageSlot): void {
    const state = this._getSlot(slot);
    if (!this._active || !state.initialized) {
      throw new Error('Encoding requires an active frame and initialized uniform slot.');
    }
    state.usedFrame = this._frame;
  }

  /**
   * @param slot Stable address admitted once for a consumer.
   * @returns Existing owner-held use state.
   * @throws Error for foreign/retired identity.
   */
  prepareUse(slot: UniformPageSlot): UniformSlotUse {
    return this._getSlot(slot);
  }

  /**
   * Register an admitted address and, when supplied, certify its synchronous owner range.
   * Modification: Codex, 2026-10-28; share slot lifetime registration with the consumer reuse path.
   * @param use Admitted state carrying its page owner, logical address and lifetime.
   * @param scope Optional synchronous proof with the actual native owner and active flag.
   * @returns No value; freezes the slot for this transaction and publishes only a successful owner proof.
   * @throws Error for actual ownership, generation, retirement or transaction failure.
   */
  markPreparedUsed(use: UniformSlotUse, scope?: UniformUseScope): void {
    const certified = scope?.active === true && scope.owner === this._owner;
    if (!certified || this._useScope !== scope) {
      this._assertActive();
    }
    this._markPreparedUse(use, certified ? scope : undefined);
    if (certified) {
      this._useScope = scope;
    }
  }

  /**
   * Reuse a consumer's already admitted value without a slot lookup or duplicate owner proof.
   * @param use Owner-held logical slot state retained by its consumer.
   * @param scope Optional private synchronous range; revoke active before awaiting or calling user code.
   * @returns No value; registers use in the current encoder transaction.
   * @throws Error when the proof is absent/invalid and the owner is stale, or when the slot/transaction retired.
   */
  reusePrepared(use: UniformSlotUse, scope?: UniformUseScope): void {
    if (scope?.active === true && scope.owner === this._owner && this._useScope === scope) {
      // Certification removes only repeated device/owner admission. A slot can retire independently;
      // its live flag and current transaction still protect an encoder from recycled addresses.
      this._markPreparedUse(use, scope);
    } else {
      this.markPreparedUsed(use, scope);
    }
  }

  /**
   * @param slot Live address.
   * @returns Whether this transaction already encoded it.
   * @throws Error for an inactive transaction or stale address.
   */
  isUsedThisFrame(slot: UniformPageSlot): boolean {
    const state = this._getSlot(slot);
    if (!this._active) {
      throw new Error('Uniform snapshot selection requires an active frame.');
    }
    return state.usedFrame === this._frame;
  }

  /** Upload changed CPU-owned records using the strategy admitted at page creation.
   * Modification:Codex,2026-11-01;bounded surface pages can span sparse dirty slots while retaining default adjacent-run behavior.
   * @returns Reused upload counters;copy them only when retaining diagnostics.
   * @throws Error for inactive ownership/frame or native upload failure;uploaded revisions publish only after the native copy succeeds.
   */
  flush(): { calls: number; bytes: number } {
    this._assertActive(true);
    if (!this._active) {
      throw new Error('Uniform flush requires an active frame.');
    }
    const result = this._flushResult;
    result.calls = 0;
    result.bytes = 0;
    for (const page of this._dirtyPages) {
      const dirty = page.dirty;
      dirty.sort(_compareSlotIndex);
      for (let i = 0; i < dirty.length; i++) {
        if (dirty[i]!.uploaded === dirty[i]!.revision) {
          continue;
        }
        const first = i;
        if (this._spanUploads) {
          // Uniform buffers are GPU-read-only and staging retains every live slot. Reuploading the clean gap
          // preserves those values;no address moves or additional resource lifetime is introduced.
          i = dirty.length - 1;
          while (dirty[i]!.uploaded === dirty[i]!.revision) {
            i--;
          }
        } else {
          while (
            i + 1 < dirty.length &&
            dirty[i + 1]!.index === dirty[i]!.index + 1 &&
            dirty[i + 1]!.uploaded !== dirty[i + 1]!.revision
          ) {
            i++;
          }
        }
        const offset = dirty[first]!.index * this._stride;
        const length = dirty[i]!.index * this._stride + this._blockSize - offset;
        this._owner.device.queue.writeBuffer(page.buffer, offset, page.staging, offset, length);
        result.calls++;
        result.bytes += length;
        for (let j = first; j <= i; j++) {
          dirty[j]!.uploaded = dirty[j]!.revision;
        }
      }
    }
    return result;
  }

  /**
   * @param submitted Whether the caller actually submitted the encoder. Settle once; an abort conservatively reuploads dirty bytes.
   * @throws Error if no frame is active.
   */
  endFrame(submitted: boolean): void {
    if (!this._active) {
      throw new Error('No uniform page frame to settle.');
    }
    let keptPages = 0;
    for (let p = 0; p < this._dirtyPages.length; p++) {
      const page = this._dirtyPages[p]!;
      const dirty = page.dirty;
      let kept = 0;
      for (let i = 0; i < dirty.length; i++) {
        const state = dirty[i]!;
        if (submitted && state.uploaded === state.revision) {
          state.queued = false;
        } else {
          state.uploaded = -1;
          dirty[kept++] = state;
        }
      }
      dirty.length = kept;
      if (kept === 0) {
        page.queued = false;
      } else {
        this._dirtyPages[keptPages++] = page;
      }
    }
    this._dirtyPages.length = keptPages;
    this._active = false;
    this._useScope = undefined;
    for (const state of this._retired) {
      this._recycle(state);
    }
    this._retired.clear();
  }

  /**
   * @param slot Retire its identity now; physical address reuse waits until the active encoder settles.
   * @throws Error for a foreign/retired slot.
   */
  release(slot: UniformPageSlot): void {
    const state = this._getSlot(slot);
    state.live = false;
    this._slots.delete(slot);
    if (this._active) {
      this._retired.add(state);
    } else {
      this._recycle(state);
    }
  }

  /** Stop admitting new consumers while permitting existing pending uploads.
   * @throws Error for stale ownership.
   */
  retire(): void {
    this._assertActive(true);
    this._retiring = true;
    this._useScope = undefined;
  }

  /** Release all native pages after settlement.
   * @throws Error if an encoder still references active-frame values.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    if (this._active) {
      throw new Error('Settle the uniform page frame before destroying its owner.');
    }
    for (const page of this._pages) {
      if (!this._owner.destroyed) {
        this._owner.releaseUniformBuffer(page.buffer);
      }
    }
    this._pages.clear();
    this._slots.clear();
    this._dirtyPages.length = 0;
    this._availablePages.clear();
    this._retired.clear();
    this._useScope = undefined;
    this._destroyed = true;
  }

  /**
   * @private Compare admitted bytes and retain every value already referenced by this encoder.
   */
  private _writeSlotBytes(state: SlotState, bytes: Uint8Array): boolean {
    const staging = state.page.staging;
    let changed = !state.initialized;
    for (let i = 0; !changed && i < bytes.length; i++) {
      changed = staging[state.slot.offset + i] !== bytes[i];
    }
    if (!changed) {
      return false;
    }
    if (state.usedFrame === this._frame) {
      throw new Error('An encoded uniform slot requires a separate value snapshot.');
    }
    staging.set(bytes, state.slot.offset);
    state.initialized = true;
    state.revision++;
    this._queueDirty(state);
    return true;
  }

  /**
   * @private Register actual slot/transaction lifetime, shared by first admission and certified reuse.
   */
  private _markPreparedUse(use: UniformSlotUse, scope: UniformUseScope | undefined): void {
    if (use.owner !== this || !use.live) {
      throw new Error('Uniform slot is retired or belongs to another owner.');
    }
    if (!this._active || !use.initialized) {
      throw new Error('Encoding requires an active frame and initialized uniform slot.');
    }
    use.usedFrame = this._frame;
    use.usedScope = scope;
  }

  /**
   * @private A prepared byte layout cannot change; actual owner/device retirement still revokes it immediately.
   */
  private _assertActive(allowRetiring = false): void {
    if (
      this._destroyed ||
      (this._retiring && !allowRetiring) ||
      this._owner.destroyed ||
      this._owner.deviceGeneration !== this._generation
    ) {
      throw new Error('Uniform page owner is destroyed or stale.');
    }
  }

  /**
   * @private Admit the caller's logical identity at allocation/configuration APIs, not in a bound writer.
   */
  private _getSlot(slot: UniformPageSlot): SlotState {
    this._assertActive();
    const state = this._slots.get(slot);
    if (state === undefined) {
      throw new Error('Uniform slot is retired or belongs to another owner.');
    }
    return state;
  }

  /**
   * @private Allocate one page on this same owner, unwinding a buffer if native group creation throws.
   */
  private _createPage(): Page {
    const size = this._stride * this._pageSlots;
    const staging = new Uint8Array(size);
    const buffer = this._owner.createUniformBuffer(size, `${this._label}.page.${this._nextPage++}`);
    try {
      const bindGroup =
        this._layout === undefined
          ? undefined
          : this._owner.createUniformBindGroup(
              this._layout,
              buffer,
              this._binding,
              this._blockSize,
              this._label
            );
      const page: Page = {
        buffer,
        bindGroup,
        staging,
        free: [],
        cursor: 0,
        live: 0,
        dirty: [],
        queued: false,
      };
      this._pages.add(page);
      this._availablePages.add(page);
      return page;
    } catch (error) {
      this._owner.releaseUniformBuffer(buffer);
      throw error;
    }
  }

  /**
   * @private Queue changed slots/pages once using retained arrays, without add/clear Set churn each frame.
   */
  private _queueDirty(state: SlotState): void {
    if (!state.queued) {
      state.queued = true;
      state.page.dirty.push(state);
    }
    if (!state.page.queued) {
      state.page.queued = true;
      this._dirtyPages.push(state.page);
    }
  }

  /**
   * @private Recycle only after settlement; a last logical address releases its page immediately.
   */
  private _recycle(state: SlotState): void {
    const page = state.page;
    if (state.queued) {
      state.queued = false;
      page.dirty.splice(page.dirty.indexOf(state), 1);
      if (page.dirty.length === 0) {
        page.queued = false;
        this._dirtyPages.splice(this._dirtyPages.indexOf(page), 1);
      }
    }
    page.free.push(state.index);
    page.live--;
    if (page.live === 0) {
      if (!this._owner.destroyed) {
        this._owner.releaseUniformBuffer(page.buffer);
      }
      this._pages.delete(page);
      this._availablePages.delete(page);
    } else {
      this._availablePages.add(page);
    }
  }
}

/**
 * @private Sort only dirty slots, by their immutable page index.
 */
function _compareSlotIndex(a: SlotState, b: SlotState): number {
  return a.index - b.index;
}
