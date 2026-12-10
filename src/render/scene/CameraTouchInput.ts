// Touch transitions and pinch distance/angle aggregation adapted from Cesium (Apache-2.0).
// Frozen original PointerEvent path and full numerical evidence: artifacts/migration/cameraTouch/reference.
import { Cartesian2 } from '@cesium/core';
import type { TouchInput } from '../../shared/protocol/CameraInputProtocol.js';
import type { CameraPointerInput } from './CameraPointerInput.js';
import type { CameraGestureMovement } from './CameraGestureState.js';

interface ActiveTouch {
  id: number;
  x: number;
  y: number;
  index: number;
}
/** Borrowed for one synchronous control turn; pinch has no native last-movement inertia. */
export interface CameraPinchMovement {
  readonly distance: CameraGestureMovement;
  readonly angleAndHeight: CameraGestureMovement;
}

/** Worker-owned original contact transitions and pinch math; main supplies only native point facts. */
export class CameraTouchInput {
  private readonly _byId = new Map<number, ActiveTouch>();
  private readonly _points: ActiveTouch[] = [];
  private _enabled = true;
  private _singleDown = false;
  private _pinching = false;
  private _pinchModifiers = 0;
  private _pending = false;
  private _previousAngle = 0;
  private readonly _start = new Cartesian2();
  private readonly _previousFirst = new Cartesian2();
  private readonly _previousSecond = new Cartesian2();
  private readonly _movement = {
    distance: { startPosition: new Cartesian2(), endPosition: new Cartesian2(), inertia: false },
    angleAndHeight: { startPosition: new Cartesian2(), endPosition: new Cartesian2(), inertia: false },
  };
  private readonly _singleStart = {
    kind: 'pointerDown' as const,
    button: 0 as const,
    modifiers: 0,
    position: new Cartesian2(),
    timestamp: 0,
  };
  private readonly _singleMove = {
    kind: 'pointerMove' as const,
    modifiers: 0,
    startPosition: new Cartesian2(),
    endPosition: new Cartesian2(),
    timestamp: 0,
  };
  /**
   * @param pointer Actual shared left-button/modifier owner.
   * @param cursor Original current mouse position, updated by single-touch movement but not pinch.
   * @param width Actual CSS width owned by Camera, read only when angle movement exists.
   */
  constructor(
    private readonly pointer: CameraPointerInput,
    private readonly cursor: Cartesian2,
    private readonly width: { readonly cssWidth: number }
  ) {}
  /** Native pinch gesture midpoint; remains stable through the gesture, separate from current mouse/wheel cursor. */
  get startPosition(): Readonly<Cartesian2> {
    return this._start;
  }
  /**
   * @internal
   * @param enabled Admitted input capability.
   * @returns No value; disabling cancels owned contacts at that boundary.
   */
  setEnabled(enabled: boolean): void {
    this._enabled = enabled;
    if (!enabled) {
      this.reset();
    }
  }
  /**
   * @internal
   * @param input Admitted cloned contact facts.
   * @returns No value; contacts allocate only on a real start, not per move/frame.
   */
  receive(input: TouchInput): void {
    if (!this._enabled) {
      return;
    }
    if (input.kind === 'touchMove') {
      this._move(input);
      return;
    }
    if (input.kind === 'touchDown') {
      let point = this._byId.get(input.id);
      if (point === undefined) {
        point = { id: input.id, x: input.position.x, y: input.position.y, index: this._points.length };
        this._points.push(point);
        this._byId.set(input.id, point);
      } else {
        point.x = input.position.x;
        point.y = input.position.y;
      }
    } else {
      const point = this._byId.get(input.id);
      if (point === undefined) {
        return;
      }
      this._byId.delete(input.id);
      this._points.splice(point.index, 1);
      for (let i = point.index; i < this._points.length; i++) {
        this._points[i]!.index = i;
      }
    }
    this._transition(input.modifiers, input.timestamp);
  }
  /**
   * @internal
   * @returns The retained direct movement once per control turn, or undefined; no synthetic release inertia is introduced.
   */
  consume(): CameraPinchMovement | undefined {
    if (!this._pending) {
      return undefined;
    }
    this._pending = false;
    return this._movement;
  }
  /**
   * @internal
   * @returns No value; pause/reset/disposal prevents late contact messages from reviving an old gesture.
   */
  reset(): void {
    this._byId.clear();
    this._points.length = 0;
    this._singleDown = false;
    this._pinching = false;
    this._pending = false;
  }
  /**
   * @private Reproduce original fireTouchEvents, including keeping pinch active until all fingers are released.
   */
  private _transition(modifiers: number, timestamp: number): void {
    const count = this._points.length;
    if (count !== 1 && this._singleDown) {
      this._singleDown = false;
      this.pointer.releaseLeft(timestamp);
    }
    if (count === 0 && this._pinching) {
      this._pinching = false;
    }
    if (count === 1 && !this._pinching) {
      this._singleDown = true;
      const point = this._points[0]!;
      const packet = this._singleStart;
      packet.position.x = point.x;
      packet.position.y = point.y;
      packet.modifiers = modifiers;
      packet.timestamp = timestamp;
      this.pointer.receive(packet);
    }
    if (count === 2 && !this._pinching) {
      this._pinching = true;
      this._pinchModifiers = modifiers;
      const first = this._points[0]!;
      const second = this._points[1]!;
      this._start.x = first.x + (second.x - first.x) * 0.5;
      this._start.y = first.y + (second.y - first.y) * 0.5;
    }
  }
  /**
   * @private Compute only actual movement. Unknown IDs after a real reset/up have no owner, matching native PointerEvent handling.
   */
  private _move(input: Extract<TouchInput, { kind: 'touchMove' }>): void {
    const count = this._points.length;
    if (count === 0) {
      return;
    }
    const first = this._points[0]!;
    Cartesian2.fromElements(first.x, first.y, this._previousFirst);
    if (count === 2) {
      const second = this._points[1]!;
      Cartesian2.fromElements(second.x, second.y, this._previousSecond);
    }
    let moved = false;
    for (let i = 0; i < input.points.length; i++) {
      const changed = input.points[i]!;
      const point = this._byId.get(changed.id);
      if (point !== undefined) {
        point.x = changed.x;
        point.y = changed.y;
        moved = true;
      }
    }
    if (!moved) {
      return;
    }
    if (count === 1 && this._singleDown) {
      const packet = this._singleMove;
      Cartesian2.clone(this._previousFirst, packet.startPosition);
      Cartesian2.fromElements(first.x, first.y, packet.endPosition);
      Cartesian2.clone(packet.endPosition, this.cursor);
      packet.modifiers = input.modifiers;
      packet.timestamp = input.timestamp;
      this.pointer.receive(packet);
    } else if (count === 2 && this._pinching && this._pinchModifiers === 0 && input.modifiers === 0) {
      const second = this._points[1]!;
      const dx = second.x - first.x;
      const dy = second.y - first.y;
      const distance = this._movement.distance;
      const angleHeight = this._movement.angleAndHeight;
      if (!this._pending) {
        const previousX = this._previousSecond.x - this._previousFirst.x;
        const previousY = this._previousSecond.y - this._previousFirst.y;
        distance.startPosition.x = 0;
        distance.startPosition.y = Math.sqrt(previousX * previousX + previousY * previousY) * 0.25;
        this._previousAngle = Math.atan2(previousY, previousX);
        angleHeight.startPosition.x = (-this._previousAngle * this.width.cssWidth) / 12;
        angleHeight.startPosition.y = (this._previousFirst.y + this._previousSecond.y) * 0.125;
        this._pending = true;
      }
      distance.endPosition.x = 0;
      distance.endPosition.y = Math.sqrt(dx * dx + dy * dy) * 0.25;
      let angle = Math.atan2(dy, dx);
      while (angle >= this._previousAngle + Math.PI) {
        angle -= Math.PI * 2;
      }
      while (angle < this._previousAngle - Math.PI) {
        angle += Math.PI * 2;
      }
      angleHeight.endPosition.x = (-angle * this.width.cssWidth) / 12;
      angleHeight.endPosition.y = (first.y + second.y) * 0.125;
    }
  }
}
