import { Cartesian2, Math as CesiumMath } from '@cesium/core';
import type { WindowPosition } from '../../shared/protocol/CameraProtocol.js';

/** Borrowed only for the current synchronous control call; containers are reused on the next consume. */
export interface CameraGestureMovement {
  readonly startPosition: Cartesian2;
  readonly endPosition: Cartesian2;
  readonly inertia: boolean;
}

/** Native current/previous movement and press/release semantics, shared by actual rotate/right-zoom/wheel/look consumers. */
export class CameraGestureState {
  private _enabled = true;
  private _down = false;
  private _pending = false;
  private _lastValid = false;
  private _pressTime = 0;
  private _releaseTime: number | undefined;
  private readonly _start = new Cartesian2();
  private readonly _lastFrom = new Cartesian2();
  private readonly _lastTo = new Cartesian2();
  private readonly _current = {
    startPosition: new Cartesian2(),
    endPosition: new Cartesian2(),
    inertia: false,
  };
  private readonly _inertial = {
    startPosition: new Cartesian2(),
    endPosition: new Cartesian2(),
    inertia: true,
  };
  /** Original per-button/modifier gesture start; modifier transfer retains its previously recorded value. */
  get startPosition(): Readonly<Cartesian2> {
    return this._start;
  }
  /**
   * @internal
   * @param enabled Admitted capability state.
   * @returns No value; an explicit disable cancels owned input.
   */
  setEnabled(enabled: boolean): void {
    this._enabled = enabled;
    if (!enabled) {
      this.reset();
    }
  }
  /**
   * @internal
   * @param position Admitted actual button-down CSS point.
   * @param timestamp Absolute monotonic event time.
   * @returns No value.
   */
  begin(position: WindowPosition, timestamp: number): void {
    Cartesian2.fromElements(position.x, position.y, this._start);
    this.transfer(timestamp);
  }
  /**
   * @internal
   * @param timestamp Actual modifier-transfer time.
   * @returns No value; original refreshMouseDownStatus changes press/valid/down without replacing the stored gesture start.
   */
  transfer(timestamp: number): void {
    if (!this._enabled) {
      return;
    }
    this._down = true;
    this._pressTime = timestamp;
    this._releaseTime = undefined;
    this._lastValid = false;
  }
  /**
   * @internal
   * @param from First raw movement start.
   * @param to Current final end.
   * @returns No value; action ownership can have been revoked while the physical mouse is still held.
   */
  move(from: WindowPosition, to: WindowPosition): void {
    if (!this._down) {
      return;
    }
    if (!this._pending) {
      Cartesian2.clone(this._current.startPosition, this._lastFrom);
      Cartesian2.clone(this._current.endPosition, this._lastTo);
      this._lastValid = true;
      Cartesian2.fromElements(from.x, from.y, this._current.startPosition);
      this._pending = true;
    }
    Cartesian2.fromElements(to.x, to.y, this._current.endPosition);
  }
  /**
   * @internal
   * @param timestamp Actual physical button-up time, also refreshing inactive modifier channels as in the original aggregator.
   * @returns No value.
   */
  release(timestamp: number): void {
    this._down = false;
    this._releaseTime = timestamp;
  }
  /**
   * @internal
   * @param position Native wheel cursor.
   * @param arcLength Converted original 7.5-degree wheel arc.
   * @param timestamp Absolute event time.
   * @returns No value; wheel's last movement is its latest value, unlike pointer movement.
   */
  receiveWheel(position: WindowPosition, arcLength: number, timestamp: number): void {
    if (!this._enabled) {
      return;
    }
    Cartesian2.fromElements(position.x, position.y, this._start);
    Cartesian2.fromElements(0, 0, this._current.startPosition);
    Cartesian2.fromElements(0, arcLength, this._current.endPosition);
    Cartesian2.clone(this._current.startPosition, this._lastFrom);
    Cartesian2.clone(this._current.endPosition, this._lastTo);
    this._lastValid = true;
    this._pending = true;
    this._down = false;
    this._pressTime = this._releaseTime = timestamp;
  }
  /**
   * @internal
   * @param timestamp Absolute control time.
   * @param coefficient Prepared inertia coefficient.
   * @param allowInertia Shared action-group state.
   * @returns A retained direct/inertial movement, or undefined; no Date/snapshot/result allocation or missed-turn replay.
   */
  consume(timestamp: number, coefficient: number, allowInertia: boolean): CameraGestureMovement | undefined {
    if (this._pending) {
      this._pending = false;
      return this._current;
    }
    const release = this._releaseTime;
    if (
      !allowInertia ||
      this._down ||
      !this._lastValid ||
      coefficient === 1 ||
      release === undefined ||
      (release - this._pressTime) / 1000 >= 0.4 ||
      Cartesian2.equalsEpsilon(this._lastFrom, this._lastTo, CesiumMath.EPSILON14)
    ) {
      return undefined;
    }
    const elapsed = (timestamp - release) / 1000;
    const decay = elapsed < 0 ? 0 : Math.exp(-(1 - coefficient) * 25 * elapsed);
    const result = this._inertial;
    Cartesian2.clone(this._lastFrom, result.startPosition);
    result.endPosition.x = this._lastFrom.x + (this._lastTo.x - this._lastFrom.x) * 0.5 * decay;
    result.endPosition.y = this._lastFrom.y + (this._lastTo.y - this._lastFrom.y) * 0.5 * decay;
    return Cartesian2.distance(result.startPosition, result.endPosition) < 0.5 ? undefined : result;
  }
  /**
   * @internal
   * @param coefficient Newly admitted inertia coefficient.
   * @returns The native half-movement's 0.5-pixel expiry, prepared only at wheel/config changes for cursor-interest lifetime.
   */
  inertiaDeadline(coefficient: number): number | undefined {
    const release = this._releaseTime;
    if (
      !this._enabled ||
      !this._lastValid ||
      this._down ||
      coefficient === 1 ||
      release === undefined ||
      (release - this._pressTime) / 1000 >= 0.4
    ) {
      return undefined;
    }
    const length = Cartesian2.distance(this._lastFrom, this._lastTo) * 0.5;
    return length < 0.5 ? undefined : release + (Math.log(length / 0.5) / ((1 - coefficient) * 25)) * 1000;
  }
  /**
   * @internal
   * @returns No value; revoke pending movement, physical ownership and old inertia data together.
   */
  reset(): void {
    this._down = false;
    this._pending = false;
    this._lastValid = false;
    this._releaseTime = undefined;
  }
}
