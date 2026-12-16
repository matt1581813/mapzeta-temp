/**
 * Scene Worker destruction transaction.
 *
 * A token owns one asynchronous preparation request. A transaction owns the
 * synchronous mount and visibility changes made for one encoded frame.
 */
export interface DestructionCommitToken {
  readonly modelId: number;
  readonly targetKey: string;
  readonly globalEpoch: number;
  readonly modelEpoch: number;
  readonly identity: number;
}

export interface DestructionTransactionOps<T> {
  readonly token: DestructionCommitToken;

  /** Mount geometry without publishing a successful result to the caller. */
  mount(): T;

  /** Apply the independently owned destruction overlay synchronously. */
  applyMask(mounted: T): void;

  /** Restore all overlay changes, including recycled parent targets. */
  rollbackMask(mounted: T): void;

  /** Restore runtime ownership and discard the staged geometry writes. */
  rollbackMount(mounted: T): void;

  /** Retire transaction-only resources after an accepted submission. */
  commitMount?(mounted: T): void;
}

interface PendingDestructionCommit {
  readonly token: DestructionCommitToken;
  apply(): void;
  rollback(): void;
  accept(): void;
  cancel(): void;
  reject(error: unknown): void;
}

/**
 * Owns preparation epochs, duplicate suppression and frame settlement.
 *
 * All operations run on one Scene Worker. The frame boundary must never await
 * a transaction callback.
 */
export class DestructionCommitController {
  private _globalEpoch = 0;
  private _nextIdentity = 1;
  private _closed = false;

  private readonly _modelEpochs = new Map<number, number>();
  private readonly _inFlightKeys = new Set<string>();
  private readonly _owners = new Map<string, DestructionCommitToken>();

  private readonly _pending: PendingDestructionCommit[] = [];
  private readonly _activeFrameCommits: PendingDestructionCommit[] = [];

  get hasPending(): boolean {
    return this._pending.length !== 0;
  }

  get hasActiveFrameCommits(): boolean {
    return this._activeFrameCommits.length !== 0;
  }

  /**
   * Acquire exclusive preparation ownership of a model-scoped target.
   * A replacement request can reuse the same key after invalidation.
   */
  beginToken(modelId: number, targetKey: string): DestructionCommitToken | undefined {
    if (this._closed) {
      return undefined;
    }

    const key = `${modelId}:${targetKey}`;
    if (this._inFlightKeys.has(key)) {
      return undefined;
    }

    const token: DestructionCommitToken = {
      modelId,
      targetKey,
      globalEpoch: this._globalEpoch,
      modelEpoch: this._modelEpochs.get(modelId) ?? 0,
      identity: this._nextIdentity++,
    };

    this._inFlightKeys.add(key);
    this._owners.set(key, token);
    return token;
  }

  isTokenValid(token: DestructionCommitToken): boolean {
    return (
      !this._closed &&
      token.globalEpoch === this._globalEpoch &&
      token.modelEpoch === (this._modelEpochs.get(token.modelId) ?? 0) &&
      this._owners.get(`${token.modelId}:${token.targetKey}`) === token
    );
  }

  /**
   * A late finally block must not release the replacement request's key.
   */
  releaseToken(token: DestructionCommitToken): void {
    const key = `${token.modelId}:${token.targetKey}`;
    if (this._owners.get(key) !== token) {
      return;
    }

    this._owners.delete(key);
    this._inFlightKeys.delete(key);
  }

  /**
   * Revoke outstanding preparation and queued transactions.
   *
   * If invoked during an encoded transaction, unwind the complete transaction
   * stack so FIFO ownership dependencies remain ordered. Unaffected requests
   * retain their original order for the next frame.
   */
  invalidate(modelId?: number): void {
    if (modelId === undefined) {
      this._globalEpoch++;
      this._modelEpochs.clear();
      this._owners.clear();
      this._inFlightKeys.clear();
    } else {
      this._modelEpochs.set(modelId, (this._modelEpochs.get(modelId) ?? 0) + 1);

      for (const [key, token] of this._owners) {
        if (token.modelId === modelId) {
          this._owners.delete(key);
          this._inFlightKeys.delete(key);
        }
      }
    }

    let write = 0;
    for (let i = 0; i < this._pending.length; i++) {
      const entry = this._pending[i]!;
      if (!this.isTokenValid(entry.token)) {
        entry.cancel();
      } else {
        this._pending[write++] = entry;
      }
    }
    this._pending.length = write;

    for (let i = 0; i < this._activeFrameCommits.length; i++) {
      if (!this.isTokenValid(this._activeFrameCommits[i]!.token)) {
        this.settle(false);
        break;
      }
    }
  }

  /**
   * Queue a prepared transaction. Resolution is tied to actual frame
   * submission, cancellation or a synchronous transaction failure.
   */
  enqueue<T>(ops: DestructionTransactionOps<T>): Promise<T | null> {
    if (!this.isTokenValid(ops.token)) {
      return Promise.resolve(null);
    }

    return new Promise<T | null>((resolve, reject) => {
      let mounted: T;

      const entry: PendingDestructionCommit = {
        token: ops.token,

        apply: () => {
          mounted = ops.mount();

          try {
            ops.applyMask(mounted);
          } catch (error) {
            // The mask operation may have changed several recycled targets
            // before a later GPU allocation or style mutation failed.
            try {
              ops.rollbackMask(mounted);
            } finally {
              ops.rollbackMount(mounted);
            }
            throw error;
          }
        },

        rollback: () => {
          try {
            ops.rollbackMask(mounted);
          } finally {
            ops.rollbackMount(mounted);
          }
        },

        accept: () => {
          ops.commitMount?.(mounted);
          resolve(mounted);
        },

        cancel: () => resolve(null),
        reject,
      };

      this._pending.push(entry);
    });
  }

  /**
   * Called before geometry and style encoding. The empty path performs no
   * allocation and invokes no user callbacks.
   */
  applyPendingForFrame(): boolean {
    const count = this._pending.length;
    if (this._closed || count === 0) {
      return false;
    }

    let applied = false;

    for (let i = 0; i < count; i++) {
      const entry = this._pending[i]!;
      if (!this.isTokenValid(entry.token)) {
        entry.cancel();
        continue;
      }

      try {
        entry.apply();
        this._activeFrameCommits.push(entry);
        applied = true;
      } catch (error) {
        entry.reject(error);
      }
    }

    // A synchronous callback may have appended future work to the queue.
    const remaining = this._pending.length - count;
    for (let i = 0; i < remaining; i++) {
      this._pending[i] = this._pending[count + i]!;
    }
    this._pending.length = remaining;
    return applied;
  }

  /**
   * Accepted submissions publish their results in mount order.
   * Rejected submissions restore ownership in strict reverse mount order.
   */
  settle(submitted: boolean): void {
    const entries = this._activeFrameCommits;
    const count = entries.length;
    if (count === 0) {
      return;
    }

    if (submitted) {
      for (let i = 0; i < count; i++) {
        const entry = entries[i]!;
        try {
          entry.accept();
        } catch (error) {
          entry.reject(error);
        }
      }

      entries.length = 0;
      return;
    }

    let failed = false;
    let firstError: unknown;

    for (let i = count - 1; i >= 0; i--) {
      const entry = entries[i]!;
      try {
        entry.rollback();
      } catch (error) {
        entry.reject(error);
        this.releaseToken(entry.token);
        if (!failed) {
          failed = true;
          firstError = error;
        }
      }
    }

    // Put retries before requests that arrived after this frame started.
    const previousPending = this._pending.length;
    let retryCount = 0;
    for (let i = 0; i < count; i++) {
      const entry = entries[i]!;
      if (this.isTokenValid(entry.token)) {
        entries[retryCount++] = entry;
      } else {
        entry.cancel();
      }
    }

    if (retryCount !== 0) {
      for (let i = previousPending - 1; i >= 0; i--) {
        this._pending[i + retryCount] = this._pending[i]!;
      }
      for (let i = 0; i < retryCount; i++) {
        this._pending[i] = entries[i]!;
      }
    }

    entries.length = 0;

    if (failed) {
      throw firstError;
    }
  }

  destroy(): void {
    if (this._closed) {
      return;
    }

    this._closed = true;
    this.invalidate();
  }
}
