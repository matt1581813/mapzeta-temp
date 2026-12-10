import type { PointerInput } from '../../shared/protocol/CameraInputProtocol.js';
import type { CameraGestureState } from './CameraGestureState.js';

/** Native mouse button/modifier routing without the original per-event string keys, sorted arrays or map scans. */
export class CameraPointerInput {
  navigationMode: 'cesium' | 'maplibre' = 'cesium';
  private _leftDown = false;
  private _rightDown = false;
  private _middleDown = false;
  private _leftModifiers = 0;
  private _rightModifiers = 0;
  private _middleModifiers = 0;
  /**
   * @param rotate Default left channel.
   * @param zoom Default right channel.
   * @param look Shift-left channel.
   * @param middle Default middle tilt.
   * @param ctrlLeft Ctrl-left tilt.
   * @param ctrlRight Ctrl-right tilt.
   */
  constructor(
    private readonly rotate: CameraGestureState,
    private readonly zoom: CameraGestureState,
    private readonly look: CameraGestureState,
    private readonly middle: CameraGestureState,
    private readonly ctrlLeft: CameraGestureState,
    private readonly ctrlRight: CameraGestureState
  ) {}
  /**
   * @internal
   * @param input Admitted physical pointer data.
   * @returns No value; all camera action selection remains in the Scene Worker.
   */
  receive(input: PointerInput): void {
    if (input.kind === 'pointerDown') {
      if (input.button === 0) {
        this._leftDown = true;
        this._leftModifiers = input.modifiers;
        this._left(input.modifiers)?.begin(input.position, input.timestamp);
      } else if (input.button === 2) {
        this._rightDown = true;
        this._rightModifiers = input.modifiers;
        this._right(input.modifiers)?.begin(input.position, input.timestamp);
      } else {
        if (this.navigationMode === 'maplibre') {
          return;
        }
        this._middleDown = true;
        this._middleModifiers = input.modifiers;
        if (input.modifiers === 0) {
          this.middle.begin(input.position, input.timestamp);
        }
      }
      return;
    }
    if (input.kind === 'pointerUp') {
      // Native handleMouseUp cancels all held button channels, and LEFT_UP refreshes every modifier's release time, including an earlier rotate→look transition.
      this.releaseLeft(input.timestamp);
      if (this._rightDown) {
        this.zoom.release(input.timestamp);
        this.ctrlRight.release(input.timestamp);
      }
      if (this._middleDown) {
        this.middle.release(input.timestamp);
      }
      this._rightDown = false;
      this._middleDown = false;
      return;
    }
    if (this._leftDown) {
      if (input.modifiers !== this._leftModifiers) {
        this._left(this._leftModifiers)?.release(input.timestamp);
        this._left(input.modifiers)?.transfer(input.timestamp);
        this._leftModifiers = input.modifiers;
      }
      this._left(input.modifiers)?.move(input.startPosition, input.endPosition);
    }
    if (this._rightDown) {
      if (input.modifiers !== this._rightModifiers) {
        this._right(this._rightModifiers)?.release(input.timestamp);
        this._right(input.modifiers)?.transfer(input.timestamp);
        this._rightModifiers = input.modifiers;
      }
      this._right(input.modifiers)?.move(input.startPosition, input.endPosition);
    }
    if (this._middleDown) {
      if (input.modifiers !== this._middleModifiers) {
        if (this._middleModifiers === 0) {
          this.middle.release(input.timestamp);
        }
        if (input.modifiers === 0) {
          this.middle.transfer(input.timestamp);
        }
        this._middleModifiers = input.modifiers;
      }
      if (input.modifiers === 0) {
        this.middle.move(input.startPosition, input.endPosition);
      }
    }
  }
  /**
   * @internal
   * @returns No value; explicit cancellation revokes physical state before subsequent move packets arrive.
   */
  reset(): void {
    this._leftDown = false;
    this._rightDown = false;
    this._middleDown = false;
  }
  /**
   * @internal
   * @param timestamp Original LEFT_UP time.
   * @returns No value; touch-to-pinch transition releases only LEFT channels, unlike a physical mouse-up that releases all held buttons.
   */
  releaseLeft(timestamp: number): void {
    if (this._leftDown) {
      this.rotate.release(timestamp);
      this.look.release(timestamp);
      this.ctrlLeft.release(timestamp);
    }
    this._leftDown = false;
  }
  /**
   * @private Wire modifiers are Shift=1, Ctrl=2, Alt=4; only actual native default actions are routed.
   */
  private _left(modifiers: number): CameraGestureState | undefined {
    if (this.navigationMode === 'maplibre') {
      return modifiers === 0 ? this.rotate : modifiers === 2 ? this.ctrlLeft : undefined;
    }
    return modifiers === 0
      ? this.rotate
      : modifiers === 1
        ? this.look
        : modifiers === 2
          ? this.ctrlLeft
          : undefined;
  }
  /**
   * @private Right drag has independent ordinary-zoom and Ctrl-tilt histories.
   */
  private _right(modifiers: number): CameraGestureState | undefined {
    if (this.navigationMode === 'maplibre') {
      return modifiers === 0 ? this.ctrlRight : undefined;
    }
    return modifiers === 0 ? this.zoom : modifiers === 2 ? this.ctrlRight : undefined;
  }
}
