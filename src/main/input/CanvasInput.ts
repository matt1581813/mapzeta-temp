import type { CameraInput } from '../../shared/protocol/CameraInputProtocol.js';

interface NativeTouchRecord {
  point: { id: number; x: number; y: number };
  pending: boolean;
}

/** Existing Scene channel; native postMessage clones the reused packet before sendCameraInput returns. */
export interface CameraInputSink {
  sendCameraInput(input: CameraInput): void;
}

/** Native DOM input owner. rAF exists only while a packet is pending; all camera arithmetic belongs to the Worker. */
export class CanvasInput {
  private readonly _window: Window;
  private readonly _document: Document;
  private readonly _packet = { kind: 'wheel' as const, position: { x: 0, y: 0 }, delta: 0, timestamp: 0 };
  private _wheelPending = false;
  private _dragPending = false;
  private _pointerId: number | undefined;
  private _pointerX = 0;
  private _pointerY = 0;
  private _trackCursor = false;
  private _cursorTime = 0;
  private _cursorModifiers = 0;
  private _sentX = 0;
  private _sentY = 0;
  private readonly _dragStart = {
    kind: 'pointerDown' as const,
    button: 0 as 0 | 1 | 2,
    modifiers: 0,
    position: { x: 0, y: 0 },
    timestamp: 0,
  };
  private readonly _dragMove = {
    kind: 'pointerMove' as const,
    modifiers: 0,
    startPosition: { x: 0, y: 0 },
    endPosition: { x: 0, y: 0 },
    timestamp: 0,
  };
  private readonly _dragEnd = { kind: 'pointerUp' as const, button: 0 as 0 | 1 | 2, timestamp: 0 };
  private readonly _touches = new Map<number, NativeTouchRecord>();
  private readonly _touchStart = {
    kind: 'touchDown' as const,
    id: 0,
    modifiers: 0,
    position: { x: 0, y: 0 },
    timestamp: 0,
  };
  private readonly _touchMove = {
    kind: 'touchMove' as const,
    points: [] as { id: number; x: number; y: number }[],
    modifiers: 0,
    timestamp: 0,
  };
  private readonly _touchEnd = { kind: 'touchUp' as const, id: 0, modifiers: 0, timestamp: 0 };
  private _request: number | undefined;
  private _lastFlush: number | undefined;
  private _enabled = true;
  /**
   * @param canvas Actual input canvas.
   * @param sink Active one-way Scene transport.
   */
  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly sink: CameraInputSink
  ) {
    this._document = canvas.ownerDocument;
    this._window = this._document.defaultView!;
    canvas.addEventListener('wheel', this._onWheel, { passive: false });
    this._window.addEventListener('blur', this._onReset);
    this._document.addEventListener('visibilitychange', this._onVisibility);
    canvas.addEventListener('pointerdown', this._onPointerDown);
    this._document.addEventListener('pointermove', this._onPointerMove);
    this._document.addEventListener('pointerup', this._onPointerUp);
    this._document.addEventListener('pointercancel', this._onPointerUp);
    canvas.addEventListener('contextmenu', this._onContextMenu);
  }
  /**
   * @returns No value; cancel pending callbacks and detach listeners before the Scene transport closes.
   */
  destroy(): void {
    this._cancel();
    this.canvas.removeEventListener('wheel', this._onWheel);
    this.canvas.removeEventListener('pointerdown', this._onPointerDown);
    this.canvas.removeEventListener('contextmenu', this._onContextMenu);
    this._document.removeEventListener('pointermove', this._onPointerMove);
    this._document.removeEventListener('pointerup', this._onPointerUp);
    this._document.removeEventListener('pointercancel', this._onPointerUp);
    this._window.removeEventListener('blur', this._onReset);
    this._document.removeEventListener('visibilitychange', this._onVisibility);
  }
  /**
   * @internal
   * @param enabled Actual acknowledged render-loop state.
   * @returns No value; a pause drops pending input before a later resume can consume it.
   */
  setEnabled(enabled: boolean): void {
    this._enabled = enabled;
    if (!enabled) {
      this._onReset();
    }
  }
  /**
   * @internal
   * @param enabled Actual Worker wheel-interest transition.
   * @returns No value; catch up only a cursor changed during delivery of the subscription, without an idle loop or main-side inertia formula.
   */
  setCursorTracking(enabled: boolean): void {
    this._trackCursor = enabled;
    if (enabled) {
      if (
        this._pointerId === undefined &&
        (this._pointerX !== this._sentX || this._pointerY !== this._sentY)
      ) {
        const packet = this._dragMove;
        packet.startPosition.x = packet.endPosition.x = this._pointerX;
        packet.startPosition.y = packet.endPosition.y = this._pointerY;
        packet.modifiers = this._cursorModifiers;
        packet.timestamp = this._cursorTime;
        this._dragPending = true;
        if (this._request === undefined) {
          this._request = this._window.requestAnimationFrame(this._flush);
        }
      }
    } else if (this._pointerId === undefined) {
      this._dragPending = false;
      if (!this._wheelPending && this._touchMove.points.length === 0 && this._request !== undefined) {
        this._window.cancelAnimationFrame(this._request);
        this._request = undefined;
      }
    }
  }
  /**
   * @private Preserve original wheel units/modifiers and retain only the last event in a consumer turn.
   */
  private readonly _onWheel = (event: WheelEvent): void => {
    if (!this._enabled || event.shiftKey || event.ctrlKey || event.altKey) {
      return;
    }
    event.preventDefault();
    const rect = this.canvas.getBoundingClientRect();
    const packet = this._packet;
    packet.position.x = event.clientX - rect.left;
    packet.position.y = event.clientY - rect.top;
    packet.delta = -event.deltaY * (event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 120 : 1);
    packet.timestamp = this._window.performance.timeOrigin + event.timeStamp;
    this._pointerX = packet.position.x;
    this._pointerY = packet.position.y;
    this._cursorTime = packet.timestamp;
    this._cursorModifiers = 0;
    this._wheelPending = true;
    if (this._request === undefined) {
      this._request = this._window.requestAnimationFrame(this._flush);
    }
  };
  /**
   * @private Preserve native contact/button boundaries; only real movement is cadence-coalesced.
   */
  private readonly _onPointerDown = (event: PointerEvent): void => {
    if (!this._enabled) {
      return;
    }
    if (event.pointerType === 'touch') {
      this._onTouchDown(event);
      return;
    }
    if (event.pointerType !== 'mouse' || (event.button !== 0 && event.button !== 1 && event.button !== 2)) {
      return;
    }
    this._flushTouch();
    this._flushDrag();
    event.preventDefault();
    this.canvas.setPointerCapture(event.pointerId);
    const rect = this.canvas.getBoundingClientRect();
    const packet = this._dragStart;
    packet.button = event.button;
    packet.modifiers = _modifiers(event);
    packet.position.x = this._pointerX = event.clientX - rect.left;
    packet.position.y = this._pointerY = event.clientY - rect.top;
    packet.timestamp = this._window.performance.timeOrigin + event.timeStamp;
    this._pointerId = event.pointerId;
    this.sink.sendCameraInput(packet);
  };
  /**
   * @private The original aggregator preserves the first movement start and the final end in one consumption turn.
   */
  private readonly _onPointerMove = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') {
      this._onTouchMove(event);
      return;
    }
    if (
      event.pointerType !== 'mouse' ||
      (this._pointerId !== undefined && this._pointerId !== event.pointerId) ||
      (this._pointerId === undefined && event.target !== this.canvas)
    ) {
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const modifiers = _modifiers(event);
    const packet = this._dragMove;
    const timestamp = this._window.performance.timeOrigin + event.timeStamp;
    this._cursorTime = timestamp;
    this._cursorModifiers = modifiers;
    if (this._pointerId === undefined && !this._trackCursor) {
      this._pointerX = x;
      this._pointerY = y;
      return;
    }
    // Modifier transfer is a real input boundary. Preserve the earlier segment before coalescing a segment with a different modifier into the same reused packet.
    if (this._dragPending && packet.modifiers !== modifiers) {
      this._flushDrag();
    }
    event.preventDefault();
    if (!this._dragPending) {
      packet.startPosition.x = this._pointerX;
      packet.startPosition.y = this._pointerY;
      packet.modifiers = modifiers;
      packet.timestamp = timestamp;
      this._dragPending = true;
    }
    packet.endPosition.x = x;
    packet.endPosition.y = y;
    if (this._request === undefined) {
      this._request = this._window.requestAnimationFrame(this._flush);
    }
    this._pointerX = x;
    this._pointerY = y;
  };
  /**
   * @private Release cannot overtake the final pending movement. The extra boundary send is per gesture, without a request or response.
   */
  private readonly _onPointerUp = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') {
      this._onTouchUp(event);
      return;
    }
    if (
      this._pointerId !== event.pointerId ||
      (event.button !== 0 && event.button !== 1 && event.button !== 2)
    ) {
      return;
    }
    this._flushDrag();
    this._pointerId = undefined;
    this._dragEnd.button = event.button;
    this._dragEnd.timestamp = this._window.performance.timeOrigin + event.timeStamp;
    this.sink.sendCameraInput(this._dragEnd);
    if (!this._wheelPending && this._touchMove.points.length === 0 && this._request !== undefined) {
      this._window.cancelAnimationFrame(this._request);
      this._request = undefined;
    }
  };
  /**
   * @private Own only DOM capture and raw coordinates; down cannot overtake prior pending contact movement.
   */
  private _onTouchDown(event: PointerEvent): void {
    this._flushTouch();
    this._flushDrag();
    event.preventDefault();
    this.canvas.setPointerCapture(event.pointerId);
    const rect = this.canvas.getBoundingClientRect();
    const packet = this._touchStart;
    packet.id = event.pointerId;
    packet.modifiers = _modifiers(event);
    packet.position.x = event.clientX - rect.left;
    packet.position.y = event.clientY - rect.top;
    packet.timestamp = this._window.performance.timeOrigin + event.timeStamp;
    this._touches.set(packet.id, {
      point: { id: packet.id, x: packet.position.x, y: packet.position.y },
      pending: false,
    });
    this.sink.sendCameraInput(packet);
  }
  /**
   * @private Keep one reusable changed-point entry per held native pointer; all distance/centroid/angle calculations remain in the Worker.
   */
  private _onTouchMove(event: PointerEvent): void {
    const record = this._touches.get(event.pointerId);
    if (record === undefined) {
      return;
    }
    event.preventDefault();
    const rect = this.canvas.getBoundingClientRect();
    const packet = this._touchMove;
    const modifiers = _modifiers(event);
    if (packet.points.length !== 0 && packet.modifiers !== modifiers) {
      this._flushTouch();
    }
    if (packet.points.length === 0) {
      packet.modifiers = modifiers;
      packet.timestamp = this._window.performance.timeOrigin + event.timeStamp;
    }
    record.point.x = event.clientX - rect.left;
    record.point.y = event.clientY - rect.top;
    if (!record.pending) {
      record.pending = true;
      packet.points.push(record.point);
    }
    if (this._request === undefined) {
      this._request = this._window.requestAnimationFrame(this._flush);
    }
  }
  /**
   * @private Native up/cancel closes an owned contact after its final movement, without a request/reply or idle rAF.
   */
  private _onTouchUp(event: PointerEvent): void {
    if (!this._touches.has(event.pointerId)) {
      return;
    }
    this._flushTouch();
    this._touches.delete(event.pointerId);
    const packet = this._touchEnd;
    packet.id = event.pointerId;
    packet.modifiers = _modifiers(event);
    packet.timestamp = this._window.performance.timeOrigin + event.timeStamp;
    this.sink.sendCameraInput(packet);
    if (!this._wheelPending && !this._dragPending && this._request !== undefined) {
      this._window.cancelAnimationFrame(this._request);
      this._request = undefined;
    }
  }
  /**
   * @private Bound main-thread traffic to the existing 60 Hz reference cadence without timers or idle callbacks.
   */
  private readonly _flush = (timestamp: number): void => {
    this._request = undefined;
    if (this._lastFlush !== undefined && timestamp - this._lastFlush < 1000 / 60) {
      this._request = this._window.requestAnimationFrame(this._flush);
      return;
    }
    this._lastFlush = timestamp;
    if (this._wheelPending) {
      this._wheelPending = false;
      this.sink.sendCameraInput(this._packet);
      this._sentX = this._packet.position.x;
      this._sentY = this._packet.position.y;
    }
    this._flushDrag();
    this._flushTouch();
  };
  /**
   * @private Reused both at cadence consumption and the actual release boundary; no pending pointer delta can survive its gesture.
   */
  private _flushDrag(): void {
    if (!this._dragPending) {
      return;
    }
    this._dragPending = false;
    this.sink.sendCameraInput(this._dragMove);
    this._sentX = this._dragMove.endPosition.x;
    this._sentY = this._dragMove.endPosition.y;
  }
  /**
   * @private postMessage clones before return; clear only dirty membership, keeping the same point objects and packet array for the next movement.
   */
  private _flushTouch(): void {
    const points = this._touchMove.points;
    if (points.length === 0) {
      return;
    }
    this.sink.sendCameraInput(this._touchMove);
    for (let i = 0; i < points.length; i++) {
      this._touches.get(points[i]!.id)!.pending = false;
    }
    points.length = 0;
  }
  /**
   * @private Original Cesium canvas semantics suppress the browser menu so it cannot consume a right-drag gesture.
   */
  private readonly _onContextMenu = (event: Event): void => {
    event.preventDefault();
  };
  /**
   * @private Blur is an explicit cancellation boundary, independent of rendering cadence.
   */
  private readonly _onReset = (): void => {
    this._cancel();
    this.sink.sendCameraInput({ kind: 'reset' });
  };
  /**
   * @private Only actual hiding cancels input; returning to visible does not restart an old gesture.
   */
  private readonly _onVisibility = (): void => {
    if (this._document.hidden) {
      this._onReset();
    }
  };
  /**
   * @private Drop retained input work without posting on a disposed transport.
   */
  private _cancel(): void {
    if (this._request !== undefined) {
      this._window.cancelAnimationFrame(this._request);
    }
    this._request = undefined;
    this._lastFlush = undefined;
    this._wheelPending = false;
    this._dragPending = false;
    this._pointerId = undefined;
    this._trackCursor = false;
    this._touches.clear();
    this._touchMove.points.length = 0;
  }
}
/**
 * @private Native event capture only; action mapping and modifier transfer belong to the Worker.
 */
function _modifiers(event: MouseEvent): number {
  return (event.shiftKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.altKey ? 4 : 0);
}
