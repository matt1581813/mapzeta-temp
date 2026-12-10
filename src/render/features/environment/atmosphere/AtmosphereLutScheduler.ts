// Medium-only submission ledger adapted from accepted Cesium (Apache-2.0).
import type { ResolvedAtmosphere } from '../../../../shared/environment/AtmosphereTypes.js';

export interface AtmosphereMediumCandidateData {
  readonly resolved: ResolvedAtmosphere;
  readonly reusedTransmittance: boolean;
}
export interface AtmosphereMediumGeneration<T extends AtmosphereMediumCandidateData> {
  readonly resources: T;
  readonly resolved: ResolvedAtmosphere;
  readonly generation: number;
  transmittanceRow: number;
  multipleScatteringRow: number;
}
/** A synchronous frame loan. The next planFrame overwrites the two retained records. */
export interface AtmosphereMediumChunk {
  kind: 'transmittance' | 'multipleScattering';
  row: number;
  rows: number;
  generation: number;
}
interface Settlement<T extends AtmosphereMediumCandidateData> {
  retired: AtmosphereMediumGeneration<T> | undefined;
  completed: AtmosphereMediumGeneration<T> | undefined;
  stale: boolean;
}

/** Medium progress depends only on accepted submissions and actual medium settings, never Camera/Clock/exposure. */
export default class AtmosphereLutScheduler<
  T extends AtmosphereMediumCandidateData = AtmosphereMediumCandidateData,
> {
  active: AtmosphereMediumGeneration<T> | undefined;
  candidate: AtmosphereMediumGeneration<T> | undefined;
  desired: ResolvedAtmosphere | undefined;
  generation = 0;
  readonly statistics = {
    mediumRequests: 0,
    acceptedChunks: 0,
    discardedChunks: 0,
    completedMedium: 0,
    staleMedium: 0,
  };
  private _frameOpen = false;
  private _frameCandidate: AtmosphereMediumGeneration<T> | undefined;
  private readonly _chunks: AtmosphereMediumChunk[] = [];
  private readonly _slots: readonly [AtmosphereMediumChunk, AtmosphereMediumChunk] = [
    { kind: 'transmittance', row: 0, rows: 0, generation: 0 },
    { kind: 'transmittance', row: 0, rows: 0, generation: 0 },
  ];
  private readonly _settlement: Settlement<T> = { retired: undefined, completed: undefined, stale: false };

  /** Borrow only during the synchronous planned frame; retained records are overwritten by the next plan. */
  get currentChunks(): readonly AtmosphereMediumChunk[] {
    return this._chunks;
  }

  /**
   * @param desired Configuration-owned immutable physics/quality/color.
   * @returns Whether medium dependencies changed; no key is produced here.
   */
  setDesired(desired: ResolvedAtmosphere): boolean {
    const changed = this.desired?.mediumKey !== desired.mediumKey;
    this.desired = desired;
    if (changed) {
      this.statistics.mediumRequests++;
    }
    return changed;
  }
  /** Whether one new prepared candidate is needed. An in-progress candidate cannot be duplicated. */
  get needsCandidate(): boolean {
    return (
      this.desired?.enabled === true &&
      this.candidate === undefined &&
      this.active?.resolved.mediumKey !== this.desired.mediumKey
    );
  }
  /**
   * @param resources Complete native preparation, still containing unpublished pixels.
   * @returns No value; retains one medium generation only.
   * @throws Error for overlapping generation or unsettled frame.
   */
  beginCandidate(resources: T): void {
    if (this.candidate !== undefined || this._frameOpen) {
      throw new Error('An atmosphere medium candidate is already active.');
    }
    this.candidate = {
      resources,
      resolved: resources.resolved,
      generation: ++this.generation,
      transmittanceRow: resources.reusedTransmittance ? resources.resolved.quality.transmittance[1] : 0,
      multipleScatteringRow: 0,
    };
  }
  /** Plan at most two disjoint same-kind chunks against the existing Scene load budget.
   * @param admit Original preparation-slot admission callback, called at most twice.
   * @returns Reused synchronous chunk array; committed cursors are unchanged until endFrame(true).
   * @throws Error if the previous frame has not settled.
   */
  planFrame(admit: () => boolean): readonly AtmosphereMediumChunk[] {
    if (this._frameOpen) {
      throw new Error('Atmosphere frame ledger is already open.');
    }
    this._chunks.length = 0;
    const candidate = this.candidate;
    if (candidate !== undefined && this.desired?.enabled) {
      const transmittance = candidate.resolved.quality.transmittance;
      const multiple = candidate.resolved.quality.multipleScattering;
      const kind = candidate.transmittanceRow < transmittance[1] ? 'transmittance' : 'multipleScattering';
      const maximum = kind === 'transmittance' ? transmittance[1] : multiple[1];
      const count = kind === 'transmittance' ? 8 : 4;
      let row = kind === 'transmittance' ? candidate.transmittanceRow : candidate.multipleScatteringRow;
      for (let index = 0; index < 2 && row < maximum && admit(); index++) {
        const rows = Math.min(count, maximum - row);
        const chunk = this._slots[index]!;
        chunk.kind = kind;
        chunk.row = row;
        chunk.rows = rows;
        chunk.generation = candidate.generation;
        this._chunks.push(chunk);
        row += rows;
      }
    }
    this._frameCandidate = candidate;
    this._frameOpen = true;
    return this._chunks;
  }
  /** Settle only chunks that the real native submission accepted.
   * @param submitted Actual encoding plus Backend serial outcome, never a desired/attempted frame.
   * @returns Reused synchronous settlement with completed/stale/retired generation ownership.
   */
  endFrame(submitted: boolean): Settlement<T> {
    const result = this._settlement;
    result.retired = undefined;
    result.completed = undefined;
    result.stale = false;
    if (!this._frameOpen) {
      return result;
    }
    this._frameOpen = false;
    const candidate = this._frameCandidate;
    this._frameCandidate = undefined;
    if (!submitted) {
      this.statistics.discardedChunks += this._chunks.length;
      return result;
    }
    this.statistics.acceptedChunks += this._chunks.length;
    if (candidate === undefined || candidate !== this.candidate) {
      return result;
    }
    for (const chunk of this._chunks) {
      if (chunk.kind === 'transmittance') {
        candidate.transmittanceRow = chunk.row + chunk.rows;
      } else {
        candidate.multipleScatteringRow = chunk.row + chunk.rows;
      }
    }
    if (candidate.multipleScatteringRow === candidate.resolved.quality.multipleScattering[1]) {
      this.candidate = undefined;
      result.completed = candidate;
      result.stale = !this.desired?.enabled || candidate.resolved.mediumKey !== this.desired.mediumKey;
      if (result.stale) {
        this.statistics.staleMedium++;
      } else {
        result.retired = this.active;
        this.active = candidate;
        this.statistics.completedMedium++;
      }
    }
    return result;
  }
  /**
   * @returns Cancelled candidate for its real owner to retire; no active generation is touched.
   * @throws Error while an encoder still owns planned candidate work.
   */
  cancelCandidate(): AtmosphereMediumGeneration<T> | undefined {
    if (this._frameOpen) {
      throw new Error('Cannot cancel an atmosphere candidate inside an unsettled frame.');
    }
    const candidate = this.candidate;
    this.candidate = undefined;
    return candidate;
  }
}
