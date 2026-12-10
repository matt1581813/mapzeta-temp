/**
 * Diagnostic-only port of the original Backend CPU timing payload/publication contract.
 * Copyright 2011-2026 CesiumJS Contributors;Apache-2.0 notice:docs/licenses/legacyCesiumFork.txt.
 * Frozen original source/assertions:artifacts/migration/cpuFrameDiagnostics/reference/.
 * Ordinary product bundles never import this module.
 */

/** Prepared diagnostic stage names;producers pass existing literals,no dynamic key construction. */
export type CpuFrameStage =
  'sceneCommandPrepare' | 'sceneBatchPrepare' | 'commandEncodeBeforeSubmit' | 'queueSubmitCall';
/** Four fixed duration/source fields;null explicitly means unobserved or conflicting identity. */
export interface CpuFrameFields {
  sceneCommandPrepare: number | null;
  sceneBatchPrepare: number | null;
  commandEncodeBeforeSubmit: number | null;
  queueSubmitCall: number | null;
}
interface CpuPayload {
  enabled: boolean;
  sourceFrameNumber: number | null;
  sourceSet: boolean;
  readonly stageMilliseconds: CpuFrameFields;
  readonly stageSourceFrameNumbers: CpuFrameFields;
}
interface FrameRecord {
  frames: number;
  queueSubmits: number;
  submissionSerial: number;
  readonly cpu: CpuPayload;
}
/** Detached public timing data;native submission serial is distinct from a Scene source that may repeat after an accepted error. */
export interface CpuFrameSnapshot {
  frames: number;
  queueSubmits: number;
  submissionSerial: number;
  cpu: {
    enabled: boolean;
    sourceFrameNumber: number | null;
    stageMilliseconds: CpuFrameFields;
    stageSourceFrameNumbers: CpuFrameFields;
  };
}
const stages: readonly CpuFrameStage[] = [
  'sceneCommandPrepare',
  'sceneBatchPrepare',
  'commandEncodeBeforeSubmit',
  'queueSubmitCall',
];

/** Fixed two-record CPU timing publication with a separate pre-frame pending payload.
 * The owner does not read a clock,touch GPU objects or create a Promise. Diagnostic producers supply actual elapsed CPU milliseconds.
 */
export class CpuFrameDiagnostics {
  private _current: FrameRecord = { frames: 0, queueSubmits: 0, submissionSerial: 0, cpu: _payload() };
  private _last: FrameRecord = { frames: 0, queueSubmits: 0, submissionSerial: 0, cpu: _payload() };
  private readonly _pending = _payload();
  private _enabled = false;
  private _active = false;

  /** Configure a new diagnostic generation at its explicit receiving boundary.
   * @param enabled Explicit opt-in;ordinary rendering does not instantiate this owner.
   * @returns No value;clear all published/pending data while retaining every container identity.
   * @throws TypeError for a non-boolean external mode.
   */
  setEnabled(enabled: boolean): void {
    if (typeof enabled !== 'boolean') {
      throw new TypeError('CPU diagnostic enabled must be boolean');
    }
    this._enabled = enabled;
    this._active = false;
    _resetRecord(this._current, enabled, null);
    _resetRecord(this._last, enabled, null);
    _resetCpu(this._pending, enabled, null);
  }

  /**
   * @internal Begin actual encoding with the trusted current Scene source;carry pending preparation without allocating a new frame record.
   */
  beginFrame(source: number | null): void {
    if (!this._enabled) {
      return;
    }
    this._active = true;
    const current = this._current.cpu;
    const pending = this._pending;
    _resetRecord(this._current, true, source);
    for (let index = 0; index < 4; index++) {
      const stage = stages[index]!;
      const duration = pending.stageMilliseconds[stage];
      if (duration !== null) {
        current.stageMilliseconds[stage] = duration;
        current.stageSourceFrameNumbers[stage] = pending.stageSourceFrameNumbers[stage];
      }
    }
    if (pending.sourceSet) {
      if (!current.sourceSet) {
        current.sourceFrameNumber = pending.sourceFrameNumber;
        current.sourceSet = true;
      } else if (current.sourceFrameNumber !== pending.sourceFrameNumber) {
        current.sourceFrameNumber = null;
      }
    }
    _resetCpu(pending, true, null);
  }

  /** Record an already typed internal producer's CPU stage;no per-frame parameter checks or normalization.
   * @param stage Prepared literal field owned by this producer.
   * @param duration Actual nonnegative elapsed CPU milliseconds from that native monotonic clock boundary.
   * @param source Explicit Scene source or null;conflicting identities stay null rather than being guessed.
   * @returns No value;accumulate into current/pending fixed fields.
   * @internal
   */
  recordStage(stage: CpuFrameStage, duration: number, source: number | null): void {
    if (!this._enabled) {
      return;
    }
    const target = this._active ? this._current.cpu : this._pending;
    const previous = target.stageMilliseconds[stage];
    if (previous === null) {
      target.stageMilliseconds[stage] = duration;
      target.stageSourceFrameNumbers[stage] = source;
    } else {
      target.stageMilliseconds[stage] = previous + duration;
      if (target.stageSourceFrameNumbers[stage] !== source) {
        target.stageSourceFrameNumbers[stage] = null;
      }
    }
    if (!target.sourceSet) {
      target.sourceFrameNumber = source;
      target.sourceSet = true;
    } else if (target.sourceFrameNumber !== source) {
      target.sourceFrameNumber = null;
    }
  }

  /** Publish immediately after actual native queue acceptance;the previous last record becomes free storage.
   * @param submissionSerial Actual accepted-submit identity supplied by the Scene-local queue boundary.
   * @returns No value;disabled/cancelled diagnostic work has no publication.
   * @internal
   */
  commitFrame(submissionSerial: number): void {
    if (!this._active) {
      return;
    }
    this._current.frames = 1;
    this._current.queueSubmits = 1;
    this._current.submissionSerial = submissionSerial;
    const previous = this._last;
    this._last = this._current;
    this._current = previous;
    this._active = false;
  }

  /** Discard failed preparation/encoding without changing last accepted data,including after an already accepted observer error. */
  abortFrame(): void {
    this._active = false;
    _resetRecord(this._current, this._enabled, null);
    _resetCpu(this._pending, this._enabled, null);
  }

  /** Read one detached snapshot at an explicit diagnostic/export boundary.
   * @returns The last accepted record and copied four-stage duration/source dictionaries;mutating it cannot alter a later frame.
   */
  snapshot(): CpuFrameSnapshot {
    const last = this._last;
    const cpu = last.cpu;
    return {
      frames: last.frames,
      queueSubmits: last.queueSubmits,
      submissionSerial: last.submissionSerial,
      cpu: {
        enabled: cpu.enabled,
        sourceFrameNumber: cpu.sourceFrameNumber,
        stageMilliseconds: { ...cpu.stageMilliseconds },
        stageSourceFrameNumbers: { ...cpu.stageSourceFrameNumbers },
      },
    };
  }
}

/**
 * @private Allocate only the three constructor-owned fixed payloads,never a per-frame payload.
 */
function _payload(): CpuPayload {
  return {
    enabled: false,
    sourceFrameNumber: null,
    sourceSet: false,
    stageMilliseconds: {
      sceneCommandPrepare: null,
      sceneBatchPrepare: null,
      commandEncodeBeforeSubmit: null,
      queueSubmitCall: null,
    },
    stageSourceFrameNumbers: {
      sceneCommandPrepare: null,
      sceneBatchPrepare: null,
      commandEncodeBeforeSubmit: null,
      queueSubmitCall: null,
    },
  };
}
/**
 * @private Clear fixed fields and actual source identity without changing dictionary/container ownership.
 */
function _resetCpu(cpu: CpuPayload, enabled: boolean, source: number | null): void {
  cpu.enabled = enabled;
  cpu.sourceFrameNumber = source;
  cpu.sourceSet = source !== null;
  const durations = cpu.stageMilliseconds;
  const sources = cpu.stageSourceFrameNumbers;
  durations.sceneCommandPrepare = null;
  durations.sceneBatchPrepare = null;
  durations.commandEncodeBeforeSubmit = null;
  durations.queueSubmitCall = null;
  sources.sceneCommandPrepare = null;
  sources.sceneBatchPrepare = null;
  sources.commandEncodeBeforeSubmit = null;
  sources.queueSubmitCall = null;
}
/**
 * @private Reset every owned scalar when the free frame record is recycled.
 */
function _resetRecord(record: FrameRecord, enabled: boolean, source: number | null): void {
  record.frames = 0;
  record.queueSubmits = 0;
  record.submissionSerial = 0;
  _resetCpu(record.cpu, enabled, source);
}
