import {
  EarthOrientationParameters,
  Iau2006XysData,
  IcrfFixedTransforms,
  Matrix3,
  computeTemeToPseudoFixedMatrix,
} from '@cesium/core';
import type { AstronomyJsonLoader, JulianDate } from '@cesium/core';
import { readEarthOrientationConfiguration } from '../../shared/astronomy/EarthOrientationConfiguration.js';
import type {
  EarthOrientationConfiguration,
  EarthOrientationSnapshot,
} from '../../shared/astronomy/EarthOrientationConfiguration.js';

interface DataRecord {
  readonly revision: number;
  readonly xys: Iau2006XysData;
  readonly transforms: IcrfFixedTransforms;
  readonly controller: AbortController;
  eop: EarthOrientationParameters;
  eopReady: boolean;
  loading: boolean;
}

/** One Scene-owned mathematical provider with bounded current/pending datasets and execution-side IO. No GPU or frame scheduling is owned here. */
export class SceneEarthOrientation {
  private _requested = readEarthOrientationConfiguration({});
  private _revision = 0;
  private _activeRevision: number | undefined;
  private _current: DataRecord | undefined;
  private _pending: DataRecord | undefined;
  private _closed = false;
  private _error: unknown;
  private readonly _matrix = new Matrix3();
  private readonly _candidate = new Matrix3();
  private _day = NaN;
  private _second = NaN;
  private _stateEpoch = 0;
  private _computedEpoch = -1;
  private _quality: EarthOrientationSnapshot['quality'] = 'approximate';
  private _reference: EarthOrientationSnapshot['referenceFrame'] = 'teme-pseudo-fixed';
  private _coverage: EarthOrientationSnapshot['eopCoverage'];
  private _unavailable = false;
  private _announcedRevision = -1;
  private _announcedActive: number | undefined;
  private _announcedStatus: EarthOrientationSnapshot['status'] | undefined;
  private _announcedQuality: EarthOrientationSnapshot['quality'] | undefined;
  private _announcedCoverage: EarthOrientationSnapshot['eopCoverage'];
  private _announcedError: unknown;

  /**
   * @param loader Actual Scene ResourceClient JSON capability; the provider owns its dataset requests,not the shared connection.
   * @param onState Optional actual semantic state notification,never a per-frame snapshot.
   */
  constructor(
    private readonly _loader: AstronomyJsonLoader,
    private readonly _onState?: (state: EarthOrientationSnapshot) => void
  ) {}

  /** Replace reference-frame data without discarding a still-valid active provider during native preparation.
   * @param input External complete configuration admitted here,once per real command.
   * @param time Current admitted Scene TAI date; preload targets its real interpolation window.
   * @returns Current requested/active calculation state; data readiness remains asynchronous.
   * @throws Invalid external configuration or a real closed-owner admission error.
   */
  configure(input: unknown, time: JulianDate): EarthOrientationSnapshot {
    if (this._closed) {
      throw new Error('Scene Earth orientation is destroyed.');
    }
    const next = readEarthOrientationConfiguration(input);
    const previous = this._requested;
    if (
      this._error === undefined &&
      next.mode === previous.mode &&
      next.eopUrl === previous.eopUrl &&
      next.xysFileUrlTemplate === previous.xysFileUrlTemplate &&
      next.addNewLeapSeconds === previous.addNewLeapSeconds
    ) {
      return this.snapshot();
    }
    this._retire(this._pending);
    this._pending = undefined;
    this._requested = next;
    this._revision++;
    this._stateEpoch++;
    this._error = undefined;
    if (next.mode === 'approximate') {
      this._retire(this._current);
      this._current = undefined;
    } else {
      const eop = new EarthOrientationParameters();
      const xys = new Iau2006XysData({ xysFileUrlTemplate: next.xysFileUrlTemplate! }, this._loader);
      const record: DataRecord = {
        revision: this._revision,
        xys,
        eop,
        transforms: new IcrfFixedTransforms({ iau2006XysData: xys, earthOrientationParameters: eop }),
        controller: new AbortController(),
        eopReady: next.eopUrl === undefined,
        loading: false,
      };
      this._pending = record;
      if (next.eopUrl !== undefined) {
        void this._loadEop(record, next);
      }
      this._loadWindow(record, time);
    }
    this.updateFrame(time);
    return this.snapshot();
  }

  /** Update only after the real Scene Clock/data identity changes; admitted dates and configuration are never revalidated.
   * @param time Current Scene TAI date.
   * @returns No value; stable dates retain every matrix,workspace and output identity.
   * @internal
   */
  updateFrame(time: JulianDate): void {
    if (
      this._day === time.dayNumber &&
      this._second === time.secondsOfDay &&
      this._computedEpoch === this._stateEpoch
    ) {
      return;
    }
    this._day = time.dayNumber;
    this._second = time.secondsOfDay;
    this._computedEpoch = this._stateEpoch;
    this._unavailable = false;
    let adopted = false;
    const pending = this._pending;
    if (pending !== undefined) {
      this._unavailable = !pending.xys.containsDate(time.dayNumber, time.secondsOfDay + 32.184);
      if (
        pending.eopReady &&
        pending.transforms.computeFrameIcrfToFixedMatrix(time, this._candidate) !== undefined
      ) {
        const old = this._current;
        this._current = pending;
        this._pending = undefined;
        this._retire(old);
        Matrix3.clone(this._candidate, this._matrix);
        adopted = true;
      }
      // The initial XYS window is already owned while EOP loads. Only a real missing transform after EOP readiness needs a new window.
      else if (pending.eopReady && !this._unavailable) {
        this._loadWindow(pending, time);
      }
    }
    const current = this._current;
    let available = adopted;
    if (current !== undefined && !adopted) {
      available = current.transforms.computeFrameIcrfToFixedMatrix(time, this._matrix) !== undefined;
      if (!available) {
        const inRange = current.xys.containsDate(time.dayNumber, time.secondsOfDay + 32.184);
        this._unavailable ||= !inRange;
        if (inRange) {
          this._loadWindow(current, time);
        }
      }
    }
    if (available) {
      this._reference = 'icrf-fixed';
      this._coverage = current!.eop.coverageAt(time);
      this._quality =
        this._coverage === 'inside'
          ? 'observed-eop'
          : this._coverage === 'none'
            ? 'zero-eop'
            : 'eop-out-of-range';
      this._activeRevision = current!.revision;
    } else {
      computeTemeToPseudoFixedMatrix(time, this._matrix);
      this._reference = 'teme-pseudo-fixed';
      this._quality = this._unavailable ? 'xys-out-of-range' : 'approximate';
      this._coverage = undefined;
      this._activeRevision =
        current?.revision ?? (this._requested.mode === 'approximate' ? this._revision : undefined);
    }
    this._announce();
  }

  /** Borrow this Scene's actual frame transform into caller-owned storage,including the explicitly labelled display fallback.
   * @param time Actual Scene date.
   * @param result Existing CPU Matrix3 destination.
   * @returns The same result; this internal display function is not a strict satellite precision query.
   * @internal
   */
  computeForFrame(time: JulianDate, result: Matrix3): Matrix3 {
    this.updateFrame(time);
    return Matrix3.clone(this._matrix, result);
  }
  /**
   * @returns Explicit configuration/data/reference facts; called only by API replies,inspection or actual semantic notifications.
   */
  snapshot(): EarthOrientationSnapshot {
    return {
      revision: this._revision,
      requested: this._requested,
      activeRevision: this._activeRevision,
      status: this._status(),
      quality: this._quality,
      referenceFrame: this._reference,
      eopCoverage: this._coverage,
      error:
        this._error === undefined
          ? undefined
          : this._error instanceof Error
            ? this._error.message
            : String(this._error),
    };
  }
  /** Cancel only this provider's two bounded dataset owners; native tails cannot adopt after retirement.
   * @returns No value.
   */
  destroy(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    this._retire(this._pending);
    this._retire(this._current);
    this._pending = undefined;
    this._current = undefined;
  }

  /**
   * @private Admit a real EOP response only while its configuration still owns it; replacement can occur during actual IO.
   */
  private async _loadEop(record: DataRecord, configuration: EarthOrientationConfiguration): Promise<void> {
    try {
      const raw = await this._loader.loadJson(configuration.eopUrl!, record.controller.signal);
      if (!this._live(record)) {
        return;
      }
      const eop = new EarthOrientationParameters({
        data: raw,
        addNewLeapSeconds: configuration.addNewLeapSeconds,
      });
      record.eop = eop;
      record.transforms.earthOrientationParameters = eop;
      record.eopReady = true;
      this._stateEpoch++;
    } catch (error) {
      this._fail(record, error);
    }
  }
  /**
   * @private One awaited missing window owns notifications/error propagation; outside-table dates never make requests or Promise loops.
   */
  private _loadWindow(record: DataRecord, time: JulianDate): void {
    if (
      record.loading ||
      record.xys.error !== undefined ||
      !record.xys.containsDate(time.dayNumber, time.secondsOfDay + 32.184)
    ) {
      return;
    }
    record.loading = true;
    void record.xys
      .preload(time.dayNumber, time.secondsOfDay + 32.184, time.dayNumber, time.secondsOfDay + 32.184)
      .then(
        () => {
          record.loading = false;
          if (this._live(record)) {
            this._stateEpoch++;
          }
        },
        (error) => {
          record.loading = false;
          this._fail(record, error);
        }
      );
  }
  /**
   * @private Record ownership is checked only at actual native completion/failure; closed or replaced requests cannot publish.
   */
  private _live(record: DataRecord): boolean {
    return !this._closed && (this._pending === record || this._current === record);
  }
  /**
   * @private Failed replacement retains the old active dataset; repeating the public configure command is the explicit retry.
   */
  private _fail(record: DataRecord, error: unknown): void {
    if (!this._live(record)) {
      return;
    }
    if (this._pending === record) {
      this._pending = undefined;
      this._retire(record);
    }
    this._error = error;
    this._stateEpoch++;
    this._announce();
  }
  /**
   * @private Pure semantic state; ready describes mathematical availability rather than native presentation.
   */
  private _status(): EarthOrientationSnapshot['status'] {
    if (this._error !== undefined) {
      return 'failed';
    }
    if (this._requested.mode === 'approximate') {
      return 'approximate';
    }
    if (this._unavailable) {
      return 'unavailable';
    }
    return this._pending === undefined && this._reference === 'icrf-fixed' ? 'ready' : 'preparing';
  }
  /**
   * @private Emit only real configuration/readiness/coverage/error transitions; stable or merely ticking frames allocate no snapshot.
   */
  private _announce(): void {
    const status = this._status();
    if (
      this._announcedRevision === this._revision &&
      this._announcedActive === this._activeRevision &&
      this._announcedStatus === status &&
      this._announcedQuality === this._quality &&
      this._announcedCoverage === this._coverage &&
      this._announcedError === this._error
    ) {
      return;
    }
    this._announcedRevision = this._revision;
    this._announcedActive = this._activeRevision;
    this._announcedStatus = status;
    this._announcedQuality = this._quality;
    this._announcedCoverage = this._coverage;
    this._announcedError = this._error;
    this._onState?.(this.snapshot());
  }
  /**
   * @private Dataset retirement owns its native cancellation; it never destroys the shared ResourceClient connection.
   */
  private _retire(record: DataRecord | undefined): void {
    if (record === undefined) {
      return;
    }
    record.controller.abort();
    record.xys.destroy();
  }
}
