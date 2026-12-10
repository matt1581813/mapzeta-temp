// Ported from the user-accepted Scene/FrameTaskQueue.js in the local Cesium fork.
// Source SHA256: 62497e54a5e497a27f9eda31cfe821fccbf98e644849231cf197373d8dc08905.
// Timing, ordering, retirement and storage behavior are preserved; this is a TypeScript adaptation.

const baseFrameMilliseconds = 1000 / 60;

/** A previously constructed synchronous task; it must not retain a frame GPU encoder or await. */
export interface FrameTask<TContext> {
  /** Consume the current monotonic timestamp and the owning thread's existing context. */
  execute(timestamp: number, context: TContext): void;
}

/** Registration-owned storage; inactive entries release their task before compaction. */
interface TaskEntry<TContext> {
  readonly id: number;
  task: FrameTask<TContext> | undefined;
  readonly once: boolean;
  active: boolean;
}

/**
 * CPU task storage driven by the owner's existing clock.
 * Registration bounds storage; this class creates no timer, GPU queue or frame snapshots.
 */
export default class FrameTaskQueue<TContext = unknown> {
  private readonly _entries: TaskEntry<TContext>[] = [];
  private _count = 0;
  private _running = false;
  private _compactNeeded = false;
  private _period = 0;
  private _origin: number | undefined;
  private _nextPeriod = 0;
  private _prelude: FrameTask<TContext> | undefined;

  /**
   * Configure deadlines in 60 Hz reference frames.
   * @param intervalFrames Zero runs on every invocation; one is 60 Hz; five is 12 Hz.
   * @throws TypeError for an invalid registration-time interval.
   */
  constructor(intervalFrames: number) {
    this.setIntervalFrames(intervalFrames);
  }

  /** Return active registrations, excluding already consumed one-shot commands. */
  get count(): number {
    return this._count;
  }

  /**
   * @internal
   * @param task Engine-owned work sharing this queue's cadence, outside the public registration namespace.
   * @returns No value; replacing a live prelude preserves its timing phase.
   */
  setPrelude(task: FrameTask<TContext> | undefined): void {
    if (this._prelude === undefined && this._count === 0) {
      this._origin = undefined;
      this._nextPeriod = 0;
    }
    this._prelude = task;
  }

  /**
   * Change timing at an explicit configuration boundary.
   * @param intervalFrames Nonnegative integer count of reference frames.
   * @returns Nothing; the next actual run establishes a new clock origin.
   * @throws TypeError for an invalid interval.
   */
  setIntervalFrames(intervalFrames: number): void {
    if (!Number.isSafeInteger(intervalFrames) || intervalFrames < 0) {
      throw new TypeError('Frame task interval must be a nonnegative integer.');
    }
    this._period = intervalFrames * baseFrameMilliseconds;
    this._origin = undefined;
    this._nextPeriod = 0;
  }

  /**
   * Register a constructed task without cloning its data.
   * @param id Positive identity scoped to this queue's owner.
   * @param task Synchronous operation consuming the current timestamp and context.
   * @param once Whether to consume the command before its first invocation.
   * @returns Nothing; additions during a run wait for the next run.
   * @throws TypeError or Error for invalid or duplicate live registrations.
   */
  add(id: number, task: FrameTask<TContext>, once = false): void {
    if (
      !Number.isSafeInteger(id) ||
      id < 1 ||
      typeof task?.execute !== 'function' ||
      typeof once !== 'boolean'
    ) {
      throw new TypeError('Frame task requires an identity, execute method and once flag.');
    }
    for (let i = 0; i < this._entries.length; i++) {
      const entry = this._entries[i]!;
      if (entry.active && entry.id === id) {
        throw new Error('Frame task identity is already registered.');
      }
    }
    if (this._count === 0 && this._prelude === undefined) {
      this._origin = undefined;
      this._nextPeriod = 0;
    }
    this._entries.push({ id, task, once, active: true });
    this._count++;
  }

  /**
   * Cancel a command or future executions of a permanent task.
   * @param id Owner-scoped registration identity.
   * @returns Whether an active registration was removed.
   */
  remove(id: number): boolean {
    for (let i = 0; i < this._entries.length; i++) {
      const entry = this._entries[i]!;
      if (entry.active && entry.id === id) {
        entry.active = false;
        entry.task = undefined;
        this._count--;
        this._compactNeeded = true;
        if (!this._running) {
          this._compact();
        }
        return true;
      }
    }
    return false;
  }

  /**
   * Execute due tasks once without replaying elapsed periods.
   * @param timestamp Existing monotonic frame timestamp in milliseconds, owned by the caller.
   * @param context Existing authoritative Scene or main-thread facade; never cloned here.
   * @returns Whether a due, nonempty queue was executed.
   * @throws A task error, propagated to its owner after retirement bookkeeping is settled.
   */
  run(timestamp: number, context: TContext): boolean {
    if (this._count === 0 && this._prelude === undefined) {
      return false;
    }
    if (this._origin === undefined) {
      this._origin = timestamp;
    }
    if (this._period > 0) {
      // Preserve the accepted integer-period comparison. The tolerance addresses only binary
      // representation at exact 60 Hz boundaries; it is not a catch-up or frame-clamping policy.
      const period = Math.floor((timestamp - this._origin) / this._period + 1e-9);
      if (period < this._nextPeriod) {
        return false;
      }
      this._nextPeriod = period + 1;
    }
    this._running = true;
    const count = this._entries.length;
    try {
      this._prelude?.execute(timestamp, context);
      for (let i = 0; i < count; i++) {
        const entry = this._entries[i]!;
        if (!entry.active) {
          continue;
        }
        // Admission and active->inactive transitions establish that an active entry has a task.
        const task = entry.task!;
        if (entry.once) {
          entry.active = false;
          entry.task = undefined;
          this._count--;
          this._compactNeeded = true;
        }
        task.execute(timestamp, context);
      }
    } finally {
      // User tasks can throw or mutate registrations; always settle this owner's iteration state.
      this._running = false;
      if (this._compactNeeded) {
        this._compact();
      }
    }
    return true;
  }

  /** Release all callback references, including when invoked by a currently executing task. */
  clear(): void {
    this._prelude = undefined;
    for (let i = 0; i < this._entries.length; i++) {
      const entry = this._entries[i]!;
      entry.active = false;
      entry.task = undefined;
    }
    this._count = 0;
    this._compactNeeded = true;
    if (!this._running) {
      this._compact();
    }
  }

  /**
   * @private Compact retired registrations in the same backing array, without allocating a replacement.
   */
  private _compact(): void {
    let write = 0;
    for (let read = 0; read < this._entries.length; read++) {
      const entry = this._entries[read]!;
      if (entry.active) {
        this._entries[write++] = entry;
      }
    }
    this._entries.length = write;
    this._compactNeeded = false;
  }
}
