import assert from 'node:assert/strict';
import { it } from 'node:test';
import { CanvasInput } from '../../src/main/input/CanvasInput.js';
import type { CameraInput } from '../../src/shared/protocol/CameraInputProtocol.js';

/** Only DOM, native input timestamps and browser rAF are controlled; CanvasInput itself is the production implementation. */
function fixture() {
  let next = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  const window = new EventTarget();
  const document = new EventTarget();
  const canvas = new EventTarget();
  const sent: CameraInput[] = [];
  const raw: CameraInput[] = [];
  const rawPoints: unknown[][] = [];
  const captured: number[] = [];
  Object.assign(window, {
    performance: { timeOrigin: 1000000 },
    requestAnimationFrame(callback: FrameRequestCallback) {
      const id = next++;
      callbacks.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id: number) {
      callbacks.delete(id);
    },
  });
  Object.assign(document, { defaultView: window, hidden: false });
  Object.assign(canvas, {
    ownerDocument: document,
    getBoundingClientRect() {
      return { left: 40, top: 30 };
    },
    setPointerCapture(id: number) {
      captured.push(id);
    },
  });
  const input = new CanvasInput(canvas as HTMLCanvasElement, {
    sendCameraInput(value) {
      raw.push(value);
      if (value.kind === 'touchMove') {
        rawPoints.push([...value.points]);
      }
      sent.push(structuredClone(value));
    },
  });
  return {
    input,
    window,
    document,
    canvas,
    sent,
    raw,
    rawPoints,
    captured,
    callbacks,
    frame(time: number) {
      const current = [...callbacks.values()];
      callbacks.clear();
      for (const callback of current) {
        callback(time);
      }
    },
    wheel(deltaY: number, deltaMode = 0, modifiers: Record<string, boolean> = {}) {
      const event = new Event('wheel', { cancelable: true });
      Object.defineProperties(event, {
        deltaY: { value: deltaY },
        deltaMode: { value: deltaMode },
        clientX: { value: 140 },
        clientY: { value: 90 },
        timeStamp: { value: 100 },
        shiftKey: { value: modifiers.shiftKey ?? false },
        ctrlKey: { value: modifiers.ctrlKey ?? false },
        altKey: { value: modifiers.altKey ?? false },
        metaKey: { value: modifiers.metaKey ?? false },
      });
      canvas.dispatchEvent(event);
      return event;
    },
  };
}
it('wheel coalescing retains the last delta, CSS-local cursor and absolute monotonic timestamp', () => {
  const f = fixture();
  f.wheel(10);
  const event = f.wheel(-20);
  assert.equal(event.defaultPrevented, true);
  assert.equal(f.sent.length, 0);
  assert.equal(f.callbacks.size, 1);
  f.frame(0);
  assert.deepEqual(f.sent, [{ kind: 'wheel', position: { x: 100, y: 60 }, delta: 20, timestamp: 1000100 }]);
  assert.equal(f.callbacks.size, 0);
  f.input.destroy();
});
it('native wheel units retain original pixel/line/page conversion', () => {
  const f = fixture();
  for (const [mode, delta] of [
    [0, -2],
    [1, -80],
    [2, -240],
  ]) {
    f.wheel(2, mode);
    f.frame(mode! * 20);
    assert.equal((f.sent.at(-1) as { delta: number }).delta, delta);
  }
  f.input.destroy();
});
it('input-only rAF coalescing sends at most 60 Hz and never creates an idle loop', () => {
  const f = fixture();
  f.wheel(1);
  f.frame(0);
  f.wheel(2);
  for (const time of [4, 8, 12, 16]) {
    f.frame(time);
  }
  assert.equal(f.sent.length, 1);
  f.frame(17);
  assert.equal(f.sent.length, 2);
  assert.equal(f.callbacks.size, 0);
  f.input.destroy();
});
it('original Shift/Ctrl/Alt modifiers are ignored while Meta does not change wheel mapping', () => {
  const f = fixture();
  for (const key of ['shiftKey', 'ctrlKey', 'altKey']) {
    f.wheel(1, 0, { [key]: true });
  }
  assert.equal(f.callbacks.size, 0);
  f.wheel(1, 0, { metaKey: true });
  f.frame(0);
  assert.equal(f.sent.length, 1);
  f.input.destroy();
});
it('blur and document hiding cancel pending packets and reset inertia without waiting for a frame', () => {
  const f = fixture();
  f.wheel(1);
  f.window.dispatchEvent(new Event('blur'));
  assert.equal(f.callbacks.size, 0);
  assert.deepEqual(f.sent, [{ kind: 'reset' }]);
  f.wheel(1);
  Object.assign(f.document, { hidden: true });
  f.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(f.callbacks.size, 0);
  assert.deepEqual(f.sent.at(-1), { kind: 'reset' });
  f.input.destroy();
});
it('destroy detaches native listeners and cancels pending input', () => {
  const f = fixture();
  f.wheel(1);
  f.input.destroy();
  f.wheel(2);
  f.window.dispatchEvent(new Event('blur'));
  assert.equal(f.callbacks.size, 0);
  assert.equal(f.sent.length, 0);
});

/** Emit only the native DOM boundary; no camera aggregation algorithm is reproduced here. */
function pointer(
  f: ReturnType<typeof fixture>,
  kind: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
  x: number,
  y: number,
  options: {
    id?: number;
    button?: number;
    type?: string;
    shift?: boolean;
    ctrl?: boolean;
    onCanvas?: boolean;
  } = {}
): void {
  const event = new Event(kind, { cancelable: true });
  Object.defineProperties(event, {
    pointerId: { value: options.id ?? 1 },
    pointerType: { value: options.type ?? 'mouse' },
    button: { value: options.button ?? 0 },
    clientX: { value: x },
    clientY: { value: y },
    timeStamp: { value: 100 },
    shiftKey: { value: options.shift ?? false },
    ctrlKey: { value: options.ctrl ?? false },
    altKey: { value: false },
    ...(options.onCanvas ? { target: { value: f.canvas } } : {}),
  });
  (kind === 'pointerdown' ? f.canvas : f.document).dispatchEvent(event);
}
it('left-drag controls are ordered and pending moves retain the first start and final end', () => {
  const f = fixture();
  pointer(f, 'pointerdown', 140, 90);
  pointer(f, 'pointermove', 145, 90);
  pointer(f, 'pointermove', 150, 100);
  assert.deepEqual(f.sent, [
    { kind: 'pointerDown', button: 0, modifiers: 0, position: { x: 100, y: 60 }, timestamp: 1000100 },
  ]);
  assert.equal(f.callbacks.size, 1);
  f.frame(0);
  assert.deepEqual(f.sent.at(-1), {
    kind: 'pointerMove',
    modifiers: 0,
    timestamp: 1000100,
    startPosition: { x: 100, y: 60 },
    endPosition: { x: 110, y: 70 },
  });
  pointer(f, 'pointerup', 150, 100);
  assert.deepEqual(f.sent.at(-1), { kind: 'pointerUp', button: 0, timestamp: 1000100 });
  assert.equal(f.callbacks.size, 0);
  f.input.destroy();
});
it('releasing a drag flushes its last real pending movement before release without an idle callback', () => {
  const f = fixture();
  pointer(f, 'pointerdown', 140, 90);
  pointer(f, 'pointermove', 150, 100);
  pointer(f, 'pointerup', 150, 100);
  assert.deepEqual(
    f.sent.map((s) => s.kind),
    ['pointerDown', 'pointerMove', 'pointerUp']
  );
  assert.equal(f.callbacks.size, 0);
  f.input.destroy();
});
it('pointer moves share the existing pending-only 60 Hz cadence', () => {
  const f = fixture();
  pointer(f, 'pointerdown', 140, 90);
  pointer(f, 'pointermove', 145, 95);
  f.frame(0);
  pointer(f, 'pointermove', 150, 100);
  for (const time of [4, 8, 12, 16]) {
    f.frame(time);
  }
  assert.equal(f.sent.filter((s) => s.kind === 'pointerMove').length, 1);
  f.frame(17);
  assert.equal(f.sent.filter((s) => s.kind === 'pointerMove').length, 2);
  f.input.destroy();
});
it('other mouse pointers, unsupported buttons and pen cannot steal an active left mouse gesture', () => {
  const f = fixture();
  pointer(f, 'pointerdown', 140, 90, { button: 3 });
  pointer(f, 'pointerdown', 140, 90, { type: 'pen' });
  assert.equal(f.sent.length, 0);
  pointer(f, 'pointerdown', 140, 90);
  pointer(f, 'pointermove', 150, 100, { id: 2 });
  pointer(f, 'pointerup', 150, 100, { id: 2 });
  assert.equal(f.callbacks.size, 0);
  pointer(f, 'pointermove', 150, 100);
  f.frame(0);
  assert.equal(f.sent.at(-1)!.kind, 'pointerMove');
  f.input.destroy();
});
it('drag release cannot discard an independently pending wheel packet', () => {
  const f = fixture();
  pointer(f, 'pointerdown', 140, 90);
  pointer(f, 'pointermove', 150, 100);
  f.wheel(2);
  pointer(f, 'pointerup', 150, 100);
  assert.deepEqual(
    f.sent.map((s) => s.kind),
    ['pointerDown', 'pointerMove', 'pointerUp']
  );
  assert.equal(f.callbacks.size, 1);
  f.frame(0);
  assert.equal(f.sent.at(-1)!.kind, 'wheel');
  assert.equal(f.callbacks.size, 0);
  f.input.destroy();
});
it('blur and explicit pause revoke the active pointer as well as its pending movement', () => {
  const f = fixture();
  pointer(f, 'pointerdown', 140, 90);
  pointer(f, 'pointermove', 150, 100);
  f.window.dispatchEvent(new Event('blur'));
  pointer(f, 'pointerup', 150, 100);
  assert.deepEqual(
    f.sent.map((s) => s.kind),
    ['pointerDown', 'reset']
  );
  assert.equal(f.callbacks.size, 0);
  f.input.setEnabled(false);
  const before = f.sent.length;
  pointer(f, 'pointerdown', 140, 90);
  pointer(f, 'pointermove', 150, 100);
  assert.equal(f.sent.length, before);
  f.input.destroy();
});
it('destroy removes document pointer listeners and cannot post to a closed Scene', () => {
  const f = fixture();
  pointer(f, 'pointerdown', 140, 90);
  pointer(f, 'pointermove', 150, 100);
  f.input.destroy();
  pointer(f, 'pointermove', 160, 110);
  pointer(f, 'pointerup', 160, 110);
  assert.deepEqual(
    f.sent.map((s) => s.kind),
    ['pointerDown']
  );
  assert.equal(f.callbacks.size, 0);
});
it('native pointer capture and cancel retain the original pointer-up route', () => {
  const f = fixture();
  pointer(f, 'pointerdown', 140, 90);
  assert.deepEqual(f.captured, [1]);
  pointer(f, 'pointermove', 150, 100);
  pointer(f, 'pointercancel', 150, 100);
  assert.deepEqual(
    f.sent.map((s) => s.kind),
    ['pointerDown', 'pointerMove', 'pointerUp']
  );
  assert.equal(f.callbacks.size, 0);
  f.input.destroy();
});
it('hover is local until requested, then catches up once and shares the pending cadence', () => {
  const f = fixture();
  pointer(f, 'pointermove', 140, 90, { onCanvas: true });
  assert.equal(f.sent.length, 0);
  assert.equal(f.callbacks.size, 0);
  f.input.setCursorTracking(true);
  assert.equal(f.callbacks.size, 1);
  f.frame(0);
  assert.deepEqual(f.sent, [
    {
      kind: 'pointerMove',
      modifiers: 0,
      startPosition: { x: 100, y: 60 },
      endPosition: { x: 100, y: 60 },
      timestamp: 1000100,
    },
  ]);
  f.input.setCursorTracking(true);
  assert.equal(f.callbacks.size, 0);
  pointer(f, 'pointermove', 150, 100, { onCanvas: true });
  f.frame(4);
  assert.equal(f.sent.length, 1);
  f.frame(17);
  assert.equal(f.sent.length, 2);
  assert.equal(f.callbacks.size, 0);
  pointer(f, 'pointermove', 170, 110, { onCanvas: true });
  f.input.setCursorTracking(false);
  assert.equal(f.callbacks.size, 0);
  f.frame(40);
  assert.equal(f.sent.length, 2);
  f.input.destroy();
});
it('cursor cancellation preserves independent wheel and held-drag work', () => {
  const f = fixture();
  f.input.setCursorTracking(true);
  pointer(f, 'pointermove', 140, 90, { onCanvas: true });
  f.wheel(2);
  f.input.setCursorTracking(false);
  assert.equal(f.callbacks.size, 1);
  f.frame(0);
  assert.deepEqual(
    f.sent.map((s) => s.kind),
    ['wheel']
  );
  pointer(f, 'pointerdown', 140, 90);
  pointer(f, 'pointermove', 150, 100);
  f.input.setCursorTracking(false);
  f.frame(20);
  assert.deepEqual(
    f.sent.map((s) => s.kind),
    ['wheel', 'pointerDown', 'pointerMove']
  );
  f.input.destroy();
});
it('pointer down flushes an earlier hover before starting the real gesture', () => {
  const f = fixture();
  f.input.setCursorTracking(true);
  pointer(f, 'pointermove', 140, 90, { onCanvas: true });
  pointer(f, 'pointerdown', 150, 100, { button: 2 });
  assert.deepEqual(
    f.sent.map((s) => s.kind),
    ['pointerMove', 'pointerDown']
  );
  assert.equal((f.sent[1] as { button: number }).button, 2);
  f.input.destroy();
  assert.equal(f.callbacks.size, 0);
});
it('modifier changes preserve each preceding movement segment before coalescing', () => {
  const f = fixture();
  pointer(f, 'pointerdown', 140, 90);
  pointer(f, 'pointermove', 150, 100);
  pointer(f, 'pointermove', 160, 110, { shift: true });
  assert.deepEqual(
    f.sent.map((s) => s.kind),
    ['pointerDown', 'pointerMove']
  );
  assert.equal((f.sent[1] as { modifiers: number }).modifiers, 0);
  f.frame(0);
  assert.equal((f.sent[2] as { modifiers: number }).modifiers, 1);
  f.input.destroy();
});
it('middle and Ctrl-left/right forward native physical facts instead of main-thread camera actions', () => {
  const f = fixture();
  for (const button of [1, 0, 2] as const) {
    pointer(f, 'pointerdown', 140, 90, { button, ctrl: button !== 1 });
    pointer(f, 'pointermove', 150, 80, { button, ctrl: button !== 1 });
    pointer(f, 'pointerup', 150, 80, { button });
    const start = f.sent.at(-3);
    const move = f.sent.at(-2);
    assert.equal(start!.kind, 'pointerDown');
    assert.equal(move!.kind, 'pointerMove');
    assert.equal((start as { button: number }).button, button);
    assert.equal((start as { modifiers: number }).modifiers, button === 1 ? 0 : 2);
    assert.equal((move as { modifiers: number }).modifiers, button === 1 ? 0 : 2);
  }
  assert.equal(f.callbacks.size, 0);
  f.input.destroy();
});
it('touch movement coalesces final changed-point facts without calculating camera gestures in main', () => {
  const f = fixture();
  pointer(f, 'pointerdown', 140, 90, { id: 1, type: 'touch' });
  pointer(f, 'pointerdown', 240, 90, { id: 2, type: 'touch' });
  pointer(f, 'pointermove', 130, 100, { id: 1, type: 'touch' });
  pointer(f, 'pointermove', 120, 110, { id: 1, type: 'touch' });
  pointer(f, 'pointermove', 260, 120, { id: 2, type: 'touch' });
  assert.equal(f.sent.length, 2);
  assert.equal(f.callbacks.size, 1);
  f.frame(0);
  assert.deepEqual(f.sent.at(-1), {
    kind: 'touchMove',
    points: [
      { id: 1, x: 80, y: 80 },
      { id: 2, x: 220, y: 90 },
    ],
    modifiers: 0,
    timestamp: 1000100,
  });
  assert.deepEqual(f.captured, [1, 2]);
  assert.equal(f.callbacks.size, 0);
  f.input.destroy();
});
it('touch packet, array and point storage are reused across movement turns while delivered values stay cloned', () => {
  const f = fixture();
  pointer(f, 'pointerdown', 140, 90, { id: 1, type: 'touch' });
  pointer(f, 'pointermove', 150, 100, { id: 1, type: 'touch' });
  f.frame(0);
  const packet = f.raw.at(-1);
  assert.ok(packet?.kind === 'touchMove');
  const array = packet.points;
  const point = f.rawPoints[0]![0];
  pointer(f, 'pointermove', 160, 110, { id: 1, type: 'touch' });
  f.frame(20);
  assert.equal(f.raw.at(-1), packet);
  assert.equal(packet.points, array);
  assert.equal(f.rawPoints[1]![0], point);
  const first = f.sent[1];
  const second = f.sent[2];
  assert.ok(first?.kind === 'touchMove' && second?.kind === 'touchMove');
  assert.equal(first.points[0]!.x, 110);
  assert.equal(second.points[0]!.x, 120);
  pointer(f, 'pointermove', 170, 120, { id: 1, type: 'touch' });
  assert.equal(packet.points[0], point);
  f.input.destroy();
});
it('touch starts and up/cancel boundaries flush final movement in real FIFO order', () => {
  const f = fixture();
  pointer(f, 'pointerdown', 140, 90, { id: 1, type: 'touch' });
  pointer(f, 'pointermove', 150, 100, { id: 1, type: 'touch' });
  pointer(f, 'pointerdown', 240, 90, { id: 2, type: 'touch' });
  assert.deepEqual(
    f.sent.map((s) => s.kind),
    ['touchDown', 'touchMove', 'touchDown']
  );
  pointer(f, 'pointermove', 250, 100, { id: 2, type: 'touch' });
  pointer(f, 'pointercancel', 250, 100, { id: 2, type: 'touch' });
  assert.deepEqual(
    f.sent.slice(-2).map((s) => s.kind),
    ['touchMove', 'touchUp']
  );
  assert.equal(f.callbacks.size, 0);
  f.input.destroy();
});
it('touch modifier boundaries preserve earlier raw movement before the next modifier segment', () => {
  const f = fixture();
  pointer(f, 'pointerdown', 140, 90, { id: 1, type: 'touch' });
  pointer(f, 'pointermove', 150, 100, { id: 1, type: 'touch' });
  pointer(f, 'pointermove', 160, 110, { id: 1, type: 'touch', shift: true });
  assert.equal(f.sent.at(-1)!.kind, 'touchMove');
  assert.equal((f.sent.at(-1) as { modifiers: number }).modifiers, 0);
  f.frame(0);
  assert.equal((f.sent.at(-1) as { modifiers: number }).modifiers, 1);
  f.input.destroy();
});
it('ending hover interest does not discard pending touch and native reset revokes late contact events', () => {
  const f = fixture();
  pointer(f, 'pointerdown', 140, 90, { id: 1, type: 'touch' });
  pointer(f, 'pointermove', 150, 100, { id: 1, type: 'touch' });
  f.input.setCursorTracking(false);
  assert.equal(f.callbacks.size, 1);
  f.frame(0);
  assert.equal(f.sent.at(-1)!.kind, 'touchMove');
  pointer(f, 'pointermove', 160, 110, { id: 1, type: 'touch' });
  f.window.dispatchEvent(new Event('blur'));
  assert.equal(f.callbacks.size, 0);
  const length = f.sent.length;
  pointer(f, 'pointermove', 170, 120, { id: 1, type: 'touch' });
  pointer(f, 'pointerup', 170, 120, { id: 1, type: 'touch' });
  assert.equal(f.sent.length, length);
  f.input.destroy();
});
it('touch teardown removes active contact listeners and pending callbacks', () => {
  const f = fixture();
  pointer(f, 'pointerdown', 140, 90, { id: 1, type: 'touch' });
  pointer(f, 'pointermove', 150, 100, { id: 1, type: 'touch' });
  f.input.destroy();
  const length = f.sent.length;
  pointer(f, 'pointermove', 160, 110, { id: 1, type: 'touch' });
  pointer(f, 'pointerup', 160, 110, { id: 1, type: 'touch' });
  assert.equal(f.sent.length, length);
  assert.equal(f.callbacks.size, 0);
});
