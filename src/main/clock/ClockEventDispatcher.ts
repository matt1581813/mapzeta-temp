import type { ClockHandle } from '../ClockHandle.js';

/** Main-thread callback receives the stable public Clock;native per-render events stay in the Worker. */
export type ClockListener = (clock: ClockHandle) => void;
/** Subscription-only public surface;event publication belongs to the Clock owner. */
export interface ClockEvent {
  readonly numberOfListeners: number;
  addEventListener(listener: ClockListener, scope?: unknown): () => void;
  removeEventListener(listener: ClockListener, scope?: unknown): boolean;
}
interface Listener {
  readonly callback: ClockListener;
  readonly scope: unknown;
  active: boolean;
}

/**
 * @internal Typed Clock event ownership with stable dispatch storage and exception-safe listener retirement.
 */
export class ClockEventDispatcher implements ClockEvent {
  private readonly _listeners: Listener[] = [];
  private _count = 0;
  private _dispatching = false;
  private _compact = false;
  /**
   * @param _requireLive Clock lifetime boundary,called only at registration.
   * @param _interestChanged Existing main-queue subscription update after actual listener changes.
   */
  constructor(
    private readonly _requireLive: () => void,
    private readonly _interestChanged: () => void
  ) {}
  /** Number of distinct live callback/scope pairs,including pending additions. */
  get numberOfListeners(): number {
    return this._count;
  }
  /** Register once per callback/scope pair;new listeners never join an in-progress dispatch.
   * @param listener Main-local callback;no function crosses a Worker channel.
   * @param scope Optional callback this-value,retained without cloning.
   * @returns Idempotent removal callable after owner shutdown.
   * @throws Invalid callback or actual closed/faulted owner/queue registration error.
   */
  addEventListener(listener: ClockListener, scope?: unknown): () => void {
    this._requireLive();
    if (typeof listener !== 'function') {
      throw new TypeError('Clock events require a callback.');
    }
    let found = false;
    for (const entry of this._listeners) {
      if (entry.active && entry.callback === listener && entry.scope === scope) {
        found = true;
        break;
      }
    }
    if (!found) {
      this._listeners.push({ callback: listener, scope, active: true });
      this._count++;
      this._interestChanged();
    }
    return () => {
      this.removeEventListener(listener, scope);
    };
  }
  /**
   * @param listener Original callback identity.
   * @param scope Its original this-value.
   * @returns Whether a live pair was removed.
   * @throws Actual live queue-unsubscription failure.
   */
  removeEventListener(listener: ClockListener, scope?: unknown): boolean {
    for (let index = 0; index < this._listeners.length; index++) {
      const entry = this._listeners[index]!;
      if (entry.active && entry.callback === listener && entry.scope === scope) {
        entry.active = false;
        this._count--;
        if (this._dispatching) {
          this._compact = true;
        } else {
          this._listeners.splice(index, 1);
        }
        this._interestChanged();
        return true;
      }
    }
    return false;
  }
  /**
   * @internal Emit one already-confirmed low-rate feedback;manual tick receipts are asynchronous,so this owner never nests dispatch.
   * @param clock Stable live Clock handle supplied to its listeners.
   * @returns No value;removal/destruction during a callback revokes later entries in the same batch.
   * @throws Actual listener error after deferred removals are settled;the existing task owner reports asynchronous failures.
   */
  emit(clock: ClockHandle): void {
    this._dispatching = true;
    const end = this._listeners.length;
    try {
      for (let index = 0; index < end; index++) {
        const entry = this._listeners[index]!;
        if (entry.active) {
          entry.callback.call(entry.scope, clock);
        }
      }
    } finally {
      this._dispatching = false;
      if (this._compact) {
        let live = 0;
        for (const entry of this._listeners) {
          if (entry.active) {
            this._listeners[live++] = entry;
          }
        }
        this._listeners.length = live;
        this._compact = false;
      }
    }
  }
  /**
   * @internal Revoke callbacks during Viewer teardown without consulting a dying transport or allocating another dispatcher.
   */
  clear(): void {
    this._count = 0;
    if (this._dispatching) {
      for (const entry of this._listeners) {
        entry.active = false;
      }
      this._compact = true;
    } else {
      this._listeners.length = 0;
    }
  }
}
