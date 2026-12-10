/** Fixed diagnostic columns; all times use the actual Scene performance.now origin. */
export const modelGapColumns = [
  'rafArgument',
  'callbackEnter',
  'pipelineEnter',
  'submitEnter',
  'submitReturn',
  'serialAfter',
  'pipelineExit',
  'requestEnter',
  'requestReturn',
  'callbackExit',
  'serialBefore',
] as const;

/** Bounded numeric observation only; never schedules, submits or retains GPU objects. */
export class ModelGapRecorder {
  readonly capacity = 8192;
  readonly columns = modelGapColumns.length;
  readonly values = new Float64Array(this.capacity * this.columns);
  base = -1;
  total = 0;
  recording = true;
  armed = false;
  start = 0;
  deadline = 0;
  ended = 0;
  accepted = 0;
  callbacks = 0;
  maximumInterval = 0;
  triggerIndex = -1;
  previousSubmit = 0;
  eventPrevious = 0;
  eventNext = 0;
  eventSerial = 0;
  outcome: 'event' | 'deadline' | 'interrupted' | undefined;
  private _following = 0;

  /** Admit one host-owned measurement window.
   * @param now Same-realm start.
   * @param durationMs Maximum measured duration, at most55seconds.
   * @returns No value.
   * @throws On reentry or invalid external settings.
   */
  arm(now: number, durationMs: number): void {
    if (this.armed || !this.recording) {
      throw new Error('The single capture cannot be rearmed.');
    }
    if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > 55000) {
      throw new RangeError('Capture duration must be within55seconds.');
    }
    this.armed = true;
    this.start = now;
    this.deadline = now + durationMs;
    this.previousSubmit = 0;
  }

  /** Open one actual callback row.
   * @param argument Native rAF argument.
   * @param entered Actual callback entry.
   * @param serial Backend serial before the callback.
   * @returns Current numeric row offset.
   */
  begin(argument: number, entered: number, serial: number): number {
    const b = (this.total % this.capacity) * this.columns;
    this.base = b;
    this.total++;
    const v = this.values;
    v[b] = argument;
    v[b + 1] = entered;
    v[b + 2] = 0;
    v[b + 3] = 0;
    v[b + 4] = 0;
    v[b + 5] = serial;
    v[b + 6] = 0;
    v[b + 7] = 0;
    v[b + 8] = 0;
    v[b + 9] = 0;
    v[b + 10] = serial;
    return b;
  }

  /** Complete one real callback and inspect only successful serial advancement.
   * @param ended Actual callback exit.
   * @param serial Current Backend serial.
   * @returns 1 for first event,2 for final stop,0 otherwise.
   */
  end(ended: number, serial: number): 0 | 1 | 2 {
    const b = this.base;
    const v = this.values;
    v[b + 9] = ended;
    v[b + 5] = serial;
    this.base = -1;
    if (!this.armed) {
      return 0;
    }
    this.callbacks++;
    if (this.triggerIndex >= 0) {
      if (--this._following === 0) {
        this.stop(ended, 'event');
        return 2;
      }
      return 0;
    }
    if (serial !== v[b + 10]) {
      this.accepted++;
      const next = v[b + 3]!;
      if (this.previousSubmit !== 0) {
        const interval = next - this.previousSubmit;
        this.maximumInterval = Math.max(this.maximumInterval, interval);
        if (interval >= 25) {
          this.triggerIndex = this.total - 1;
          this.eventPrevious = this.previousSubmit;
          this.eventNext = next;
          this.eventSerial = serial;
          this._following = 2;
          return 1;
        }
      }
      this.previousSubmit = next;
    }
    if (ended >= this.deadline) {
      this.stop(ended, 'deadline');
      return 2;
    }
    return 0;
  }

  /** Stop at a real completion/error boundary without changing render ownership.
   * @param now Actual stop time.
   * @param outcome Explicit reason.
   * @returns No value; the original stop stays immutable.
   */
  stop(now: number, outcome: 'event' | 'deadline' | 'interrupted'): void {
    if (!this.recording) {
      return;
    }
    this.recording = false;
    this.armed = false;
    this.ended = now;
    this.outcome = outcome;
  }

  /** Export only at the host boundary.
   * @returns Chronological retained rows,counts,window/event times and test-only storage size.
   * @throws While recording is active.
   */
  snapshot() {
    if (this.recording) {
      throw new Error('Stop the recorder before export.');
    }
    const count = Math.min(this.total, this.capacity);
    const first = this.total - count;
    const rows: number[][] = [];
    for (let index = first; index < this.total; index++) {
      const base = (index % this.capacity) * this.columns;
      rows.push(Array.from(this.values.subarray(base, base + this.columns)));
    }
    return {
      columns: modelGapColumns,
      capacity: this.capacity,
      numericBytes: this.values.byteLength,
      totalCallbacks: this.total,
      firstRetainedIndex: first,
      overwrittenCallbacks: first,
      measuredCallbacks: this.callbacks,
      acceptedThroughTrigger: this.accepted,
      maximumIntervalMs: this.maximumInterval,
      start: this.start,
      ended: this.ended,
      outcome: this.outcome,
      event:
        this.triggerIndex < 0
          ? null
          : {
              index: this.triggerIndex,
              serial: this.eventSerial,
              previousMs: this.eventPrevious,
              nextMs: this.eventNext,
              intervalMs: this.eventNext - this.eventPrevious,
            },
      rows,
    };
  }
}
