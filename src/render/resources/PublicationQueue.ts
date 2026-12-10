/** Configuration is admitted once; clock/scheduler hooks are native Worker seams, not per-result user callbacks. */
export interface PublicationQueueOptions {
  readonly maxOperations?: number;
  readonly maxPending?: number;
  readonly minimumFrameLeadMs?: number;
  readonly starvationGuarantee?: false | Partial<StarvationGuarantee>;
  readonly now?: () => number;
  /** Schedule a future event-loop turn, returning a non-undefined cancellation handle. Never invoke synchronously. */
  readonly schedule?: (callback: () => void, delay: number) => unknown;
  readonly cancel?: (handle: unknown) => void;
}
/** Small FIFO-head progress grant; actual synchronous time, including outliers, is charged to the bucket. */
export interface StarvationGuarantee {
  readonly frames: number;
  readonly maximumEstimatedCostMs: number;
  readonly timeShare: number;
  readonly bucketMs: number;
}
interface Failure {
  readonly name: string;
  readonly message: string;
}
interface Publication {
  readonly key: string;
  readonly commit: () => void;
  readonly cancel?: ((error: unknown) => void) | undefined;
  readonly estimatedCostMs: number;
  readonly stage: string;
  next: Publication | undefined;
}
interface Diagnostics {
  readonly pending: number;
  readonly running: boolean;
  readonly frameActive: boolean;
  readonly framePending: boolean;
  readonly frameDeadline: number | undefined;
  readonly minimumFrameLeadMs: number;
  readonly completed: number;
  readonly failed: number;
  readonly deferredByFrame: number;
  readonly deferredByDeadline: number;
  readonly lastCommitDurationMs: number;
  readonly lastError: Failure | undefined;
  readonly rejected: number;
  readonly lastStage: string | undefined;
  readonly maxPending: number;
  readonly starvedFrames: number;
  readonly guaranteedGrants: number;
  readonly guaranteedSynchronousMs: number;
  readonly guaranteedSynchronousMaxMs: number;
  readonly guaranteeShareDebtMs: number;
  readonly guaranteeDeniedByShare: number;
  readonly cancelFailed: number;
  readonly lastCancelError: Failure | undefined;
}
const optionFields = new Set([
  'maxOperations',
  'maxPending',
  'minimumFrameLeadMs',
  'starvationGuarantee',
  'now',
  'schedule',
  'cancel',
]);
const publicationFields = new Set(['key', 'commit', 'cancel', 'estimatedCostMs', 'stage']);
const guaranteeFields = new Set(['frames', 'maximumEstimatedCostMs', 'timeShare', 'bucketMs']);

/**
 * Settle completed resource results on bounded event-loop turns outside the authoritative Scene frame.
 * Network/decode work, GPU preparation, frame admission and rendering stay with their own real owners.
 * A synchronous commit cannot be preempted; only a completed autonomous frame may grant one starved head.
 */
export class PublicationQueue {
  private readonly _now: () => number;
  private readonly _schedule: (callback: () => void, delay: number) => unknown;
  private readonly _cancel: (handle: unknown) => void;
  private readonly _closeScheduler: (() => void) | undefined;
  private readonly _maxOperations: number;
  private readonly _maxPending: number;
  private readonly _minimumFrameLeadMs: number;
  private readonly _starvation: StarvationGuarantee | undefined;
  private readonly _entries = new Map<string, Publication>();
  private readonly _drainers = new Set<() => void>();
  private _head: Publication | undefined;
  private _tail: Publication | undefined;
  private _pending = 0;
  private _nextIdentity = 1;
  private _scheduled: unknown = undefined;
  private _running = false;
  private _frameActive = false;
  private _framePending = false;
  private _frameDeadline: number | undefined;
  private _destroyed = false;
  private _completed = 0;
  private _failed = 0;
  private _deferredByFrame = 0;
  private _deferredByDeadline = 0;
  private _lastCommitDurationMs = 0;
  private _lastError: Failure | undefined;
  private _rejected = 0;
  private _lastStage: string | undefined;
  private _starvedFrames = 0;
  private _guaranteeTokens: number;
  private _guaranteeRefillAt: number | undefined;
  private _guaranteedGrants = 0;
  private _guaranteedSynchronousMs = 0;
  private _guaranteedSynchronousMaxMs = 0;
  private _guaranteeDeniedByShare = 0;
  private _cancelFailed = 0;
  private _lastCancelError: Failure | undefined;

  /**
   * Admit queue budgets, progress settings and native event-loop hooks once.
   * 修改信息：Codex，2026-11-02 — restore immediate same-Worker continuation without changing protected delays or work budgets.
   * @param options maxOperations=1, maxPending=256, minimumFrameLeadMs=0.75; guarantee defaults to four frames, 0.75ms units, 5% share and 1.5ms bucket.
   * @throws TypeError for malformed settings, unsupported fields or non-function native hooks.
   */
  constructor(options: unknown = {}) {
    const raw = _capture(options, optionFields, 'PublicationQueue');
    this._maxOperations = _positiveInteger(raw.maxOperations ?? 1, 'maxOperations');
    this._maxPending = _positiveInteger(raw.maxPending ?? 256, 'maxPending');
    this._minimumFrameLeadMs = _nonnegative(raw.minimumFrameLeadMs ?? 0.75, 'minimumFrameLeadMs');
    for (const name of ['now', 'schedule', 'cancel'] as const) {
      if (raw[name] !== undefined && typeof raw[name] !== 'function') {
        throw new TypeError(`PublicationQueue.${name} must be a function.`);
      }
    }
    this._now = raw.now === undefined ? _nativeNow : (raw.now as () => number);
    if (raw.starvationGuarantee === false) {
      this._starvation = undefined;
    } else {
      const input =
        raw.starvationGuarantee === undefined
          ? {}
          : _capture(raw.starvationGuarantee, guaranteeFields, 'starvationGuarantee');
      this._starvation = Object.freeze({
        frames: _positiveInteger(input.frames ?? 4, 'starvationGuarantee.frames'),
        maximumEstimatedCostMs: _nonnegative(
          input.maximumEstimatedCostMs ?? 0.75,
          'starvationGuarantee.maximumEstimatedCostMs'
        ),
        timeShare: _nonnegative(input.timeShare ?? 0.05, 'starvationGuarantee.timeShare'),
        bucketMs: _nonnegative(input.bucketMs ?? 1.5, 'starvationGuarantee.bucketMs'),
      });
    }
    this._guaranteeTokens = this._starvation?.bucketMs ?? 0;
    if (raw.schedule === undefined && raw.cancel === undefined) {
      const scheduler = new NativePublicationScheduler();
      this._schedule = scheduler.schedule;
      this._cancel = scheduler.cancel;
      this._closeScheduler = scheduler.close;
    } else {
      this._schedule =
        raw.schedule === undefined
          ? _nativeSchedule
          : (raw.schedule as (callback: () => void, delay: number) => unknown);
      this._cancel = raw.cancel === undefined ? _nativeCancel : (raw.cancel as (handle: unknown) => void);
      this._closeScheduler = undefined;
    }
  }

  /** Detached explicit diagnostics only; no snapshot is made to drive a frame or publication. */
  get diagnostics(): Diagnostics {
    return {
      pending: this._pending,
      running: this._running,
      frameActive: this._frameActive,
      framePending: this._framePending,
      frameDeadline: this._frameDeadline,
      minimumFrameLeadMs: this._minimumFrameLeadMs,
      completed: this._completed,
      failed: this._failed,
      deferredByFrame: this._deferredByFrame,
      deferredByDeadline: this._deferredByDeadline,
      lastCommitDurationMs: this._lastCommitDurationMs,
      lastError: this._lastError,
      rejected: this._rejected,
      lastStage: this._lastStage,
      maxPending: this._maxPending,
      starvedFrames: this._starvedFrames,
      guaranteedGrants: this._guaranteedGrants,
      guaranteedSynchronousMs: this._guaranteedSynchronousMs,
      guaranteedSynchronousMaxMs: this._guaranteedSynchronousMaxMs,
      guaranteeShareDebtMs: Math.max(0, -this._guaranteeTokens),
      guaranteeDeniedByShare: this._guaranteeDeniedByShare,
      cancelFailed: this._cancelFailed,
      lastCancelError: this._lastCancelError,
    };
  }

  /**
   * @internal Begin the actual Scene frame; native callback cancellation protects publication ownership.
   * @returns No value.
   */
  beginFrame(): void {
    if (this._destroyed) {
      return;
    }
    this._frameActive = true;
    this._cancelScheduled();
  }
  /**
   * @internal
   * @param completed True only after autonomous render/submit and state commit return normally.
   * @returns No value; grants at most one proven-starved head, then schedules a bounded event-loop turn.
   * @throws Error from native clock/scheduling.
   */
  endFrame(completed = false): void {
    if (this._destroyed) {
      return;
    }
    this._frameActive = false;
    if (completed && !this._framePending && this._scheduled === undefined && this._noteStarvation()) {
      this._pump(true);
      return;
    }
    this._schedulePump();
  }
  /**
   * @internal
   * @param pending Engine-owned render callback state, already known by the scheduler.
   * @returns No value; no boolean/type normalization.
   */
  setFramePending(pending: boolean): void {
    if (this._destroyed) {
      return;
    }
    this._framePending = pending;
    if (pending) {
      this._cancelScheduled();
    } else {
      this._schedulePump();
    }
  }
  /**
   * @internal
   * @param timestamp Next frame prediction from the existing private scheduler, or undefined on pause/manual rendering.
   * @returns No value; no frame parameter revalidation or synthetic frame.
   */
  setFrameDeadline(timestamp: number | undefined): void {
    if (this._destroyed) {
      return;
    }
    this._frameDeadline = timestamp;
    if (!this._frameActive && !this._framePending) {
      this._cancelScheduled(false);
      this._schedulePump();
    }
  }

  /**
   * Admit one new synchronous resource settlement, without replacing a duplicate owner's result.
   * @param publication Own data fields {key?,commit,cancel?,estimatedCostMs?,stage?}; commit/cancel are short synchronous owner operations.
   * @returns true if accepted, false for a duplicate, undefined when full/destroyed; rejected input remains caller-owned.
   * @throws TypeError for malformed new result data or native scheduling failures.
   */
  enqueue(publication: unknown): boolean | undefined {
    if (this._destroyed) {
      return undefined;
    }
    const raw = _capture(publication, publicationFields, 'publication');
    if (typeof raw.commit !== 'function' || (raw.cancel !== undefined && typeof raw.cancel !== 'function')) {
      throw new TypeError('publication commit/cancel must be synchronous functions.');
    }
    if (raw.key !== undefined && typeof raw.key !== 'string') {
      throw new TypeError('publication.key must be a string.');
    }
    if (raw.stage !== undefined && typeof raw.stage !== 'string') {
      throw new TypeError('publication.stage must be a string.');
    }
    const estimatedCostMs = _nonnegative(raw.estimatedCostMs ?? 0.15, 'publication.estimatedCostMs');
    const key = raw.key ?? `publication/${this._nextIdentity++}`;
    if (this._entries.has(key)) {
      return false;
    }
    if (this._pending >= this._maxPending) {
      this._rejected++;
      return undefined;
    }
    const entry: Publication = {
      key,
      commit: raw.commit as () => void,
      cancel: raw.cancel as ((error: unknown) => void) | undefined,
      estimatedCostMs,
      stage: (raw.stage as string | undefined) ?? 'resource-publication',
      next: undefined,
    };
    this._entries.set(key, entry);
    if (this._tail === undefined) {
      this._head = entry;
    } else {
      this._tail.next = entry;
    }
    this._tail = entry;
    this._pending++;
    this._schedulePump();
    return true;
  }

  /**
   * @returns Completion after the queue drains or closes; does not force held work or add polling timers.
   */
  async drain(): Promise<void> {
    if (this._destroyed || (this._pending === 0 && !this._running)) {
      return;
    }
    await new Promise<void>((resolve) => {
      this._drainers.add(resolve);
    });
  }
  /**
   * @param error Optional teardown reason delivered once to queued owners.
   * @returns No value; running synchronous work is not preempted, every other owner is cancelled.
   */
  destroy(error?: unknown): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._frameActive = false;
    this._framePending = false;
    this._frameDeadline = undefined;
    this._cancelScheduled();
    this._closeScheduler?.();
    let entry = this._head;
    this._head = undefined;
    this._tail = undefined;
    this._pending = 0;
    this._entries.clear();
    const reason = error ?? new Error('Resource publication queue was destroyed.');
    while (entry !== undefined) {
      const next = entry.next;
      entry.next = undefined;
      this._cancelOwner(entry, reason);
      entry = next;
    }
    this._notifyDrainers();
  }

  /**
   * @private Stable native turn callback; scheduling turns never allocate another wrapper closure.
   */
  private readonly _onTimer = (): void => {
    this._scheduled = undefined;
    this._pump(false);
  };
  /**
   * @private Cancel the actual scheduled native callback; frame deferrals are counted only on frame-driven cancellation.
   */
  private _cancelScheduled(countFrameDeferral = true): void {
    if (this._scheduled === undefined) {
      return;
    }
    this._cancel(this._scheduled);
    this._scheduled = undefined;
    if (countFrameDeferral) {
      this._deferredByFrame++;
    }
  }
  /**
   * @private Request a result turn only while the current frame budget permits; expired predictions never create a polling loop.
   */
  private _schedulePump(): void {
    if (
      this._destroyed ||
      this._frameActive ||
      this._framePending ||
      this._running ||
      this._scheduled !== undefined ||
      this._head === undefined
    ) {
      return;
    }
    const delay = this._pumpDelay();
    if (delay !== undefined) {
      this._scheduled = this._schedule(this._onTimer, delay);
    }
  }
  /**
   * @private An expired deadline is an admission limit, never evidence that the renderer delivered another frame.
   */
  private _pumpDelay(): number | undefined {
    if (this._frameDeadline === undefined || this._head === undefined) {
      return 0;
    }
    const remaining = this._frameDeadline - this._now();
    if (remaining <= 0) {
      return undefined;
    }
    return remaining >= this._head.estimatedCostMs + this._minimumFrameLeadMs
      ? 0
      : remaining + this._minimumFrameLeadMs;
  }
  /**
   * @private Settle FIFO heads with original deadlines and per-turn limit; only the first entry can spend a completed-frame grant.
   */
  private _pump(starvationGrant: boolean): void {
    if (this._destroyed || this._frameActive || this._framePending) {
      this._schedulePump();
      return;
    }
    let operations = 0;
    let grant = starvationGrant;
    while (
      operations < this._maxOperations &&
      !this._destroyed &&
      !this._frameActive &&
      !this._framePending
    ) {
      const entry = this._head;
      if (entry === undefined) {
        break;
      }
      const remaining = this._frameDeadline === undefined ? undefined : this._frameDeadline - this._now();
      let guaranteed = false;
      if (
        remaining !== undefined &&
        (remaining <= 0 || remaining < entry.estimatedCostMs + this._minimumFrameLeadMs)
      ) {
        if (
          grant &&
          this._starvation !== undefined &&
          entry.estimatedCostMs <= this._starvation.maximumEstimatedCostMs
        ) {
          guaranteed = true;
        } else {
          this._deferredByDeadline++;
          break;
        }
      }
      grant = false;
      this._head = entry.next;
      if (this._head === undefined) {
        this._tail = undefined;
      }
      entry.next = undefined;
      this._pending--;
      this._running = true;
      const started = this._now();
      try {
        entry.commit();
        this._completed++;
      } catch (error) {
        this._failed++;
        this._lastError = _failure(error);
        this._cancelOwner(entry, error);
      } finally {
        this._entries.delete(entry.key);
        this._running = false;
        this._lastCommitDurationMs = Math.max(0, this._now() - started);
        this._lastStage = entry.stage;
        this._starvedFrames = 0;
        if (guaranteed) {
          this._guaranteedGrants++;
          this._guaranteedSynchronousMs += this._lastCommitDurationMs;
          this._guaranteedSynchronousMaxMs = Math.max(
            this._guaranteedSynchronousMaxMs,
            this._lastCommitDurationMs
          );
          this._guaranteeTokens -= this._lastCommitDurationMs;
        }
      }
      operations++;
    }
    this._notifyDrainers();
    this._schedulePump();
  }
  /**
   * @private Count only completed frames whose live prediction rejects this exact FIFO head; large heads are never bypassed.
   */
  private _noteStarvation(): boolean {
    const settings = this._starvation;
    if (settings === undefined || this._running) {
      return false;
    }
    const entry = this._head;
    if (entry === undefined || this._frameDeadline === undefined) {
      this._starvedFrames = 0;
      return false;
    }
    const now = this._now();
    const remaining = this._frameDeadline - now;
    if (remaining >= entry.estimatedCostMs + this._minimumFrameLeadMs) {
      return false;
    }
    this._starvedFrames++;
    if (this._starvedFrames < settings.frames || entry.estimatedCostMs > settings.maximumEstimatedCostMs) {
      return false;
    }
    if (this._guaranteeRefillAt !== undefined) {
      this._guaranteeTokens = Math.min(
        settings.bucketMs,
        this._guaranteeTokens + Math.max(0, now - this._guaranteeRefillAt) * settings.timeShare
      );
    }
    this._guaranteeRefillAt = now;
    if (this._guaranteeTokens < entry.estimatedCostMs) {
      this._guaranteeDeniedByShare++;
      return false;
    }
    return true;
  }
  /**
   * @private Continue real owner cleanup even when one cancellation fails; retain that actual failure instead of swallowing it.
   */
  private _cancelOwner(entry: Publication, error: unknown): void {
    try {
      entry.cancel?.(error);
    } catch (cancelError) {
      this._cancelFailed++;
      this._lastCancelError = _failure(cancelError);
    }
  }
  /**
   * @private Settle drain observers from actual completion/teardown events, without another scheduler or timer.
   */
  private _notifyDrainers(): void {
    if (!this._destroyed && (this._pending !== 0 || this._running)) {
      return;
    }
    for (const resolve of this._drainers) {
      resolve();
    }
    this._drainers.clear();
  }
}

interface MessageTurn {
  readonly kind: 'message';
  readonly id: number;
  readonly callback: () => void;
}
interface TimerTurn {
  readonly kind: 'timer';
  readonly timer: ReturnType<typeof setTimeout>;
}
type NativeTurn = MessageTurn | TimerTurn;
interface HostPublicationPort extends MessagePort {
  ref(): void;
  unref(): void;
}

/**
 * Own the queue's single native continuation. Immediate tasks use the accepted legacy staging mechanism;
 * positive frame-protection delays remain timers. This channel never crosses a Worker boundary or renders.
 * Source: legacy SceneWebGPULoadStagingQueue.createDefaultScheduler, 2026-10-14.
 */
class NativePublicationScheduler {
  private readonly _channel = new MessageChannel();
  private readonly _hostPort: HostPublicationPort | undefined;
  private _nextMessage = 0;
  private _pending: MessageTurn | undefined;

  /**
   * @returns One idle native channel. Node capability is captured once, after its message listener is attached.
   */
  constructor() {
    this._channel.port1.onmessage = this._onMessage;
    const port = this._channel.port1;
    this._hostPort = 'unref' in port ? (port as HostPublicationPort) : undefined;
    if (this._hostPort !== undefined) {
      this._hostPort.unref();
      (this._channel.port2 as HostPublicationPort).unref();
    }
  }

  /**
   * @param callback Queue-owned stable receiver.
   * @param delay Already admitted delay in milliseconds.
   * @returns Matching cancellation identity; never calls the receiver synchronously.
   * @throws Native scheduling errors.
   */
  readonly schedule = (callback: () => void, delay: number): NativeTurn => {
    if (delay > 0) {
      return { kind: 'timer', timer: setTimeout(callback, delay) };
    }
    const turn: MessageTurn = { kind: 'message', id: ++this._nextMessage, callback };
    this._pending = turn;
    // Pending Node work must complete before process exit; idle queues must not keep CPU tools alive.
    this._hostPort?.ref();
    this._channel.port2.postMessage(turn.id);
    return turn;
  };

  /**
   * @param handle Identity issued by this scheduler.
   * @returns No value; queued port messages remain harmless after their owner is cancelled.
   */
  readonly cancel = (handle: unknown): void => {
    const turn = handle as NativeTurn;
    if (turn.kind === 'timer') {
      clearTimeout(turn.timer);
    } else if (this._pending === turn) {
      this._pending = undefined;
      this._hostPort?.unref();
    }
  };

  /**
   * @returns No value; PublicationQueue cancels its outstanding handle before closing both owned ports.
   */
  readonly close = (): void => {
    this._pending = undefined;
    this._channel.port1.onmessage = null;
    this._channel.port1.close();
    this._channel.port2.close();
  };

  /**
   * @private Dispatch only the live token; an old cancelled message cannot consume a later frame's fresh continuation.
   */
  private readonly _onMessage = (event: MessageEvent<number>): void => {
    const turn = this._pending;
    if (turn === undefined || event.data !== turn.id) {
      return;
    }
    this._pending = undefined;
    this._hostPort?.unref();
    turn.callback();
  };
}

/**
 * @private Capture new option/result data once without invoking executable accessors.
 */
function _capture(value: unknown, fields: ReadonlySet<string>, path: string): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== 'object' ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) ||
    Object.getOwnPropertySymbols(value).length !== 0
  ) {
    throw new TypeError(`${path} must be plain data.`);
  }
  const result: Record<string, unknown> = {};
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!fields.has(name) || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
      throw new TypeError(`${path}.${name} must be a supported data field.`);
    }
    result[name] = descriptor.value as unknown;
  }
  return result;
}
/**
 * @private Admit an external construction-time capacity/count once.
 */
function _positiveInteger(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${path} must be a positive safe integer.`);
  }
  return value;
}
/**
 * @private Admit a new configuration/result estimate at its receiving boundary.
 */
function _nonnegative(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${path} must be finite and nonnegative.`);
  }
  return value;
}
/**
 * @private Error snapshots are allocated only after a real failure.
 */
function _failure(error: unknown): Failure {
  return Object.freeze(
    error instanceof Error
      ? { name: error.name, message: error.message }
      : { name: 'Error', message: String(error) }
  );
}
/**
 * @private Native monotonic clock; callers do not inject a newly unchecked clock per frame.
 */
function _nativeNow(): number {
  return performance.now();
}
/**
 * @private Native publication turn, preserving the protected delay. This timer never emits a render frame.
 */
function _nativeSchedule(callback: () => void, delay: number): ReturnType<typeof setTimeout> {
  return setTimeout(callback, delay);
}
/**
 * @private Cancel the opaque handle returned by the matching native timer hook.
 */
function _nativeCancel(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}
