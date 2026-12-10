// Original supported AA configuration (Cesium,Apache-2.0);reference:temporalIntegration/reference/manifest.json.
import { captureResourceFields } from '../data/ResourceRequest.js';

/** Current-frame and rejection controls,admitted only at public/configuration boundaries. */
export interface AntiAliasingSnapshot {
  readonly mode: 'off' | 'taa';
  /** Current-color fraction at60Hz;actual accepted-frame time compensates other rates. */
  readonly currentFrameWeight: number;
  /** Positive YCoCg standard-deviation extent for history variance clipping. */
  readonly historyClampGamma: number;
  /** Relative view-space depth tolerance in[0,.1]. */
  readonly depthRelativeTolerance: number;
  /** Minimum previous-depth tolerance in metres,in[0,100]. */
  readonly depthAbsoluteTolerance: number;
}
/** Public patch;omitted fields retain the current/default values. */
export type AntiAliasingOptions = Partial<AntiAliasingSnapshot>;
const defaults: AntiAliasingSnapshot = Object.freeze({
  mode: 'off',
  currentFrameWeight: 0.04,
  historyClampGamma: 1.25,
  depthRelativeTolerance: 0.01,
  depthAbsoluteTolerance: 0.05,
});
const fields = new Set([
  'mode',
  'currentFrameWeight',
  'historyClampGamma',
  'depthRelativeTolerance',
  'depthAbsoluteTolerance',
]);

/** Immutable clone-safe AA controls;this owner allocates no GPU resources and performs no frame-time validation. */
export class AntiAliasingConfiguration {
  revision = 0;
  private _snapshot: AntiAliasingSnapshot;
  /**
   * @param value Initial external patch against native defaults.
   * @throws TypeError/RangeError for unsupported data.
   */
  constructor(value: unknown = {}) {
    this._snapshot = AntiAliasingConfiguration.normalize(value);
  }
  /**
   * @param value External complete/partial named data.
   * @param previous Already admitted patch base.
   * @returns Complete immutable settings.
   * @throws TypeError/RangeError before mutation for unsupported data.
   */
  static normalize(value: unknown = {}, previous: AntiAliasingSnapshot = defaults): AntiAliasingSnapshot {
    const raw = captureResourceFields(value, fields, 'antiAliasingConfiguration');
    for (const field of Object.keys(raw)) {
      if (raw[field] === undefined) {
        throw new TypeError('Undefined antiAliasingConfiguration.' + field);
      }
    }
    const mode = raw.mode === undefined ? previous.mode : raw.mode;
    if (mode !== 'off' && mode !== 'taa') {
      throw new TypeError('AA mode is not implemented.');
    }
    return Object.freeze({
      mode,
      currentFrameWeight: _scalar(
        raw.currentFrameWeight === undefined ? previous.currentFrameWeight : raw.currentFrameWeight,
        0,
        1,
        true,
        'currentFrameWeight'
      ),
      historyClampGamma: _scalar(
        raw.historyClampGamma === undefined ? previous.historyClampGamma : raw.historyClampGamma,
        0,
        10,
        true,
        'historyClampGamma'
      ),
      depthRelativeTolerance: _scalar(
        raw.depthRelativeTolerance === undefined
          ? previous.depthRelativeTolerance
          : raw.depthRelativeTolerance,
        0,
        0.1,
        false,
        'depthRelativeTolerance'
      ),
      depthAbsoluteTolerance: _scalar(
        raw.depthAbsoluteTolerance === undefined
          ? previous.depthAbsoluteTolerance
          : raw.depthAbsoluteTolerance,
        0,
        100,
        false,
        'depthAbsoluteTolerance'
      ),
    });
  }
  /**
   * @returns Same owned immutable values,without allocation.
   */
  getSnapshot(): AntiAliasingSnapshot {
    return this._snapshot;
  }
  /**
   * @param value Newly received patch.
   * @returns Whether an admitted revision changed.
   * @throws Original boundary validation error before mutation.
   */
  update(value: unknown): boolean {
    return this.adopt(AntiAliasingConfiguration.normalize(value, this._snapshot));
  }
  /**
   * @param next Already admitted immutable snapshot.
   * @returns Whether values changed;no-op roots preserve identity.
   */
  adopt(next: AntiAliasingSnapshot): boolean {
    if (AntiAliasingConfiguration.equals(this._snapshot, next)) {
      return false;
    }
    this._snapshot = next;
    this.revision++;
    return true;
  }
  /**
   * @param left Admitted immutable values.
   * @param right Admitted immutable values.
   * @returns Exact equality at configuration mutation,not frame execution.
   */
  static equals(left: AntiAliasingSnapshot, right: AntiAliasingSnapshot): boolean {
    return (
      left === right ||
      (left.mode === right.mode &&
        left.currentFrameWeight === right.currentFrameWeight &&
        left.historyClampGamma === right.historyClampGamma &&
        left.depthRelativeTolerance === right.depthRelativeTolerance &&
        left.depthAbsoluteTolerance === right.depthAbsoluteTolerance)
    );
  }
}
/**
 * @private Admit an original finite-f32 scalar once,with its original inclusive/exclusive bounds.
 */
function _scalar(value: unknown, low: number, high: number, strict: boolean, name: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(Math.fround(value)) ||
    (strict ? value <= low : value < low) ||
    value > high
  ) {
    throw new RangeError('Invalid antiAliasingConfiguration.' + name);
  }
  return value;
}
