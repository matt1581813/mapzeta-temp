import type { UniformPageSet, UniformPageSlot, UniformSlotUse, UniformUseScope } from './UniformPageSet.js';

interface ValueSnapshot {
  readonly slot: UniformPageSlot;
  readonly bytes: Uint8Array;
}

/**
 * Retain distinct uniform values used by one consumer in a submission transaction.
 * Adapted from the accepted GlobeSurfaceWebGPUUniformSnapshot acquire/reuse/destroy paths;
 * geometry and spatial packing remain with their future feature owners.
 */
export class UniformValueHistory {
  private readonly _pages: UniformPageSet;
  private readonly _snapshots: ValueSnapshot[] = [];
  private _current: UniformPageSlot | undefined;
  private _preparedUse: UniformSlotUse | undefined;
  private _destroyed = false;

  /**
   * Attach a consumer to its existing shared page owner; no GPU allocation occurs yet.
   * @param pages Already configured page set with a fixed block size and native device owner.
   * @throws Never; resources are admitted when the first value is acquired.
   */
  constructor(pages: UniformPageSet) {
    this._pages = pages;
  }

  /** Retained concurrent-value capacity; unchanged frames create no new snapshots. */
  get snapshotCount(): number {
    return this._snapshots.length;
  }

  /**
   * Select a stable address without overwriting an earlier draw's value in the same transaction.
   * @param bytes Complete packed block from the consumer's fixed storage, copied before return.
   * @returns Stable native address; equal values share an address and unreferenced history can be overwritten.
   * @throws Error or RangeError for a destroyed consumer, inactive/retired page owner or invalid block size.
   */
  acquire(bytes: Uint8Array): UniformPageSlot {
    if (this._destroyed) {
      throw new Error('Uniform value history is destroyed.');
    }
    let reusable: ValueSnapshot | undefined;
    for (const snapshot of this._snapshots) {
      // Even an equal-byte match must belong to a live submission transaction.
      const used = this._pages.isUsedThisFrame(snapshot.slot);
      if (_equal(snapshot.bytes, bytes)) {
        this._pages.markUsed(snapshot.slot);
        this._current = snapshot.slot;
        return snapshot.slot;
      }
      if (!used && reusable === undefined) {
        reusable = snapshot;
      }
    }
    if (reusable !== undefined) {
      // The page write rejects a wrong-size block before either retained byte copy changes.
      this._pages.write(reusable.slot, bytes);
      reusable.bytes.set(bytes);
      this._pages.markUsed(reusable.slot);
      this._current = reusable.slot;
      return reusable.slot;
    }
    const slot = this._pages.allocate();
    try {
      this._pages.write(slot, bytes);
      const snapshot: ValueSnapshot = { slot, bytes: bytes.slice() };
      this._pages.markUsed(slot);
      this._snapshots.push(snapshot);
      this._current = slot;
      return slot;
    } catch (error) {
      this._pages.release(slot);
      throw error;
    }
  }

  /**
   * Reuse the last accepted value when its feature proves that packing inputs have not changed.
   * @param scope Optional private synchronous proof with the native owner and active flag; never span user callbacks/await.
   * @returns Current native address, frozen for the active transaction without byte scans or uploads.
   * @throws Error for no live current value or an inactive/retired slot, page owner or submission transaction.
   */
  reuse(scope?: UniformUseScope): UniformPageSlot {
    if (this._destroyed || this._current === undefined) {
      throw new Error('Uniform value history has no live current value.');
    }
    const current = this._current;
    if (this._preparedUse?.slot !== current) {
      this._preparedUse = this._pages.prepareUse(current);
    }
    this._pages.reusePrepared(this._preparedUse, scope);
    return current;
  }

  /**
   * Retire this consumer's logical addresses without destroying the shared page owner.
   * @returns No value; native addresses are recycled only after any referencing encoder settles.
   * @throws Error if the page owner was destroyed or retired before its consumer.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    while (this._snapshots.length > 0) {
      this._pages.release(this._snapshots[this._snapshots.length - 1]!.slot);
      this._snapshots.pop();
    }
    this._destroyed = true;
    this._current = undefined;
    this._preparedUse = undefined;
  }
}

/**
 * @private Compare exact packed bytes, including padding and signed-zero bits, without coercion or tolerance.
 */
function _equal(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) {
    return false;
  }
  for (let i = 0; i < left.byteLength; i++) {
    if (left[i] !== right[i]) {
      return false;
    }
  }
  return true;
}
