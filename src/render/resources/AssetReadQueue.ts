/** Scene-local admission shared by a loader's manifests, root/index reads and detail batches. */
export class AssetReadQueue {
  private _active = 0;
  private readonly _waiting = new Set<() => void>();

  constructor(readonly slots: number) {}

  get active(): number {
    return this._active;
  }
  get waiting(): number {
    return this._waiting.size;
  }

  /** Acquire one slot and return an idempotent release callback for staged handoffs. */
  async acquire(signal: AbortSignal | undefined): Promise<() => void> {
    signal?.throwIfAborted();
    if (this._active < this.slots) {
      this._active++;
    } else {
      await new Promise<void>((resolve, reject) => {
        const admit = () => {
          signal?.removeEventListener('abort', cancel);
          resolve();
        };
        const cancel = () => {
          this._waiting.delete(admit);
          reject(signal!.reason);
        };
        this._waiting.add(admit);
        signal?.addEventListener('abort', cancel, { once: true });
      });
    }
    let released = false;
    const release = (): void => {
      if (released) {
        return;
      }
      released = true;
      const next = this._waiting.values().next();
      if (next.done) {
        this._active--;
      } else {
        this._waiting.delete(next.value);
        next.value();
      }
    };
    if (signal?.aborted) {
      // A handed-off slot can be revoked before the waiting continuation starts.
      release();
      signal.throwIfAborted();
    }
    return release;
  }

  /** The caller owns cancellation of a started operation; this queue owns cancellation before dispatch. */
  async run<T>(signal: AbortSignal | undefined, start: () => Promise<T>): Promise<T> {
    const release = await this.acquire(signal);
    try {
      return await start();
    } finally {
      release();
    }
  }
}
