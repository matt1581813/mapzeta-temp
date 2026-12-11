import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readNaniteInitialGeometryBytes,
  readNaniteIndicesPerVertex,
  readSceneCommand,
  readSceneMessage,
  readSceneReply,
  readSurfaceConfiguration,
  SCENE_PROTOCOL_VERSION,
} from '../../src/shared/protocol/SceneProtocol.js';
import { readResourceReady, RESOURCE_PROTOCOL_VERSION } from '../../src/shared/protocol/ResourceProtocol.js';
import { readWorkerTaskModules } from '../../src/shared/protocol/FrameTaskProtocol.js';

/** Received Clock fixture data; advancement is tested against the actual native implementation elsewhere. */
const clockState = {
  startTime: { dayNumber: 2460000, secondsOfDay: 0 },
  stopTime: { dayNumber: 2460001, secondsOfDay: 0 },
  currentTime: { dayNumber: 2460000, secondsOfDay: 0 },
  multiplier: 1,
  clockStep: 0,
  clockRange: 0,
  canAnimate: true,
  shouldAnimate: false,
  revision: 0,
  tickCount: 0,
  stopCount: 0,
};
const cameraState = {
  revision: 0,
  position: [1, 0, 0],
  direction: [-1, 0, 0],
  up: [0, 0, 1],
  right: [0, 1, 0],
  heading: 0,
  pitch: -Math.PI / 2,
  roll: 0,
  projection: { kind: 'perspective', fov: 1, near: 1, far: 1e9 },
  aspectRatio: 1,
  depthConvention: 'reverse-z-infinite-perspective',
};

/** Explicit operations can be admitted without a rendering loop or GPU mock. */
test('admits a valid resize command', () => {
  const value = {
    version: SCENE_PROTOCOL_VERSION,
    requestId: 2,
    type: 'resize',
    width: 640,
    height: 360,
    pixelRatio: 2,
  };
  assert.equal(readSceneCommand(value), value);
});
test('admits explicit camera motion and rejects malformed values at the message ingress', () => {
  const command = {
    version: SCENE_PROTOCOL_VERSION,
    requestId: 3,
    type: 'moveCamera',
    motion: { kind: 'forward', amount: 100 },
  };
  assert.deepEqual(readSceneCommand(command), command);
  assert.throws(() => readSceneCommand({ ...command, motion: { kind: 'forward', amount: NaN } }), TypeError);
  assert.throws(
    () =>
      readSceneCommand({
        ...command,
        motion: { kind: 'move', amount: 1, direction: { x: 0, y: 0, z: Infinity } },
      }),
    TypeError
  );
});

/** A protocol mismatch must be rejected at ingress. */
test('rejects malformed envelopes and unknown operations', () => {
  assert.throws(() => readSceneCommand(null), TypeError);
  assert.throws(() => readSceneCommand({ version: 1, requestId: 1, type: 'inspect' }), TypeError);
  assert.throws(() => readSceneCommand({ version: 2, requestId: 1, type: 'inspect' }), TypeError);
  assert.throws(() => readSceneCommand({ version: 3, requestId: 1, type: 'inspect' }), TypeError);
  assert.throws(() => readSceneCommand({ version: 4, requestId: 1, type: 'inspect' }), TypeError);
  assert.throws(() => readSceneCommand({ version: 5, requestId: 1, type: 'inspect' }), TypeError);
  assert.throws(
    () => readSceneCommand({ version: SCENE_PROTOCOL_VERSION, requestId: 1, type: 'executeString' }),
    TypeError
  );
  assert.throws(
    () => readSceneCommand({ version: SCENE_PROTOCOL_VERSION, requestId: NaN, type: 'inspect' }),
    RangeError
  );
});

/** Fractional pixel counts must not be silently truncated on the Worker side. */
test('rejects invalid physical dimensions', () => {
  assert.throws(
    () =>
      readSceneCommand({
        version: SCENE_PROTOCOL_VERSION,
        requestId: 1,
        type: 'resize',
        width: 2.5,
        height: 1,
      }),
    RangeError
  );
  assert.throws(
    () => readSurfaceConfiguration({ width: -1, height: 10, clearColor: [0, 0, 0, 1] }),
    RangeError
  );
  assert.throws(
    () =>
      readSceneCommand({
        version: SCENE_PROTOCOL_VERSION,
        requestId: 1,
        type: 'resize',
        width: 640,
        height: 360,
        pixelRatio: 0,
      }),
    RangeError
  );
  assert.throws(
    () => readSurfaceConfiguration({ width: 640, height: 360, pixelRatio: NaN, clearColor: [0, 0, 0, 1] }),
    RangeError
  );
});

/** Actual snapshot fields are checked at the receiving transport boundary. */
test('admits a snapshot and rejects a corrupted serial', () => {
  const snapshot = {
    running: true,
    frameSerial: 20,
    width: 10,
    height: 10,
    format: 'bgra8unorm',
    resourceConnected: true,
    timestamp: 100,
    targetFrameRate: 240,
    loadTimeRatio: 0.5,
    backgroundColor: [0, 0, 0, 1],
    frameTasks: { workerCount: 0, systemCount: 1, mainNotificationCount: 0 },
    clock: clockState,
    camera: cameraState,
  };
  assert.equal(readSceneReply({ type: 'result', requestId: 1, snapshot }).type, 'result');
  const lightning = {
    strikeId: 1,
    kind: 'ic',
    longitudeDegrees: 0,
    latitudeDegrees: 0,
    altitudeMetres: 2500,
    distanceToCameraMetres: 3430,
    thunderDelaySeconds: 10,
    peakPowerScale: 1,
  };
  const reply = readSceneReply({ type: 'result', requestId: 1, snapshot, lightning });
  assert.ok(reply.type === 'result');
  assert.deepEqual(reply.lightning, lightning);
  assert.throws(
    () =>
      readSceneReply({
        type: 'result',
        requestId: 1,
        snapshot,
        lightning: { ...lightning, thunderDelaySeconds: 2 },
      }),
    TypeError
  );
  assert.throws(
    () => readSceneReply({ type: 'result', requestId: 1, snapshot: { ...snapshot, frameSerial: -1 } }),
    TypeError
  );
  assert.throws(
    () =>
      readSceneReply({ type: 'result', requestId: 1, snapshot: { ...snapshot, loadTimeRatio: undefined } }),
    TypeError
  );
  assert.throws(
    () => readSceneReply({ type: 'result', requestId: 1, snapshot: { ...snapshot, loadTimeRatio: 1.1 } }),
    TypeError
  );
});

/** GPU faults are distinct from replies to individual API requests. */
test('admits explicit errors and faults', () => {
  assert.equal(readSceneReply({ type: 'error', requestId: 1, message: 'invalid size' }).type, 'error');
  assert.equal(readSceneReply({ type: 'fault', message: 'device lost' }).type, 'fault');
  assert.throws(() => readSceneReply({ type: 'fault', message: {} }), TypeError);
});

/** The resource handshake states connection readiness, not loading completion. */
test('requires the resource protocol version', () => {
  assert.equal(
    readResourceReady({ type: 'ready', version: RESOURCE_PROTOCOL_VERSION, maximumInFlight: 8 }).version,
    RESOURCE_PROTOCOL_VERSION
  );
  assert.throws(() => readResourceReady({ type: 'ready', version: 11, maximumInFlight: 8 }));
  assert.throws(() => readResourceReady({ type: 'ready', version: 10, maximumInFlight: 8 }));
  assert.throws(() => readResourceReady({ type: 'ready', version: 9, maximumInFlight: 8 }));
  assert.throws(() => readResourceReady({ type: 'ready', version: 7, maximumInFlight: 8 }));
  assert.throws(() => readResourceReady({ type: 'ready', version: 3, maximumInFlight: 8 }), TypeError);
  assert.throws(() => readResourceReady({ type: 'ready', version: 2, maximumInFlight: 8 }), TypeError);
  assert.throws(() => readResourceReady({ type: 'ready', version: 1 }), TypeError);
});

/** Task registrations are checked at the message ingress instead of inside their execution loop. */
test('admits valid task changes and rejects invalid wire registrations', () => {
  const command = {
    version: SCENE_PROTOCOL_VERSION,
    requestId: 1,
    type: 'addWorkerTask',
    id: 1,
    module: { moduleId: 'demo', version: '1', options: {} },
    once: false,
  };
  assert.equal(readSceneCommand(command), command);
  assert.throws(() => readSceneCommand({ ...command, id: 0 }), TypeError);
  assert.throws(
    () => readSceneCommand({ ...command, module: { moduleId: 'demo', version: '1' } }),
    TypeError
  );
  assert.throws(
    () =>
      readSceneCommand({
        version: SCENE_PROTOCOL_VERSION,
        requestId: 1,
        type: 'setMainFrameTasks',
        enabled: true,
        intervalFrames: 0,
      }),
    TypeError
  );
  assert.throws(
    () =>
      readWorkerTaskModules([
        { moduleId: 'a', version: '1', url: 'a.js' },
        { moduleId: 'a', version: '1', url: 'b.js' },
      ]),
    TypeError
  );
});

/** Low-rate signals carry no request ID and still have an explicitly validated received snapshot. */
test('admits completed-frame signals separately from request replies', () => {
  const snapshot = {
    running: true,
    frameSerial: 5,
    width: 10,
    height: 10,
    format: 'bgra8unorm',
    resourceConnected: true,
    timestamp: 10,
    targetFrameRate: 240,
    loadTimeRatio: 0.5,
    backgroundColor: [0, 0, 0, 1],
    frameTasks: { workerCount: 1, systemCount: 1, mainNotificationCount: 1 },
    clock: clockState,
    camera: cameraState,
  };
  assert.equal(readSceneReply({ type: 'frameTasks', snapshot }).type, 'frameTasks');
  assert.throws(
    () =>
      readSceneReply({
        type: 'frameTasks',
        snapshot: { ...snapshot, frameTasks: { ...snapshot.frameTasks, workerCount: -1 } },
      }),
    TypeError
  );
});
test('one-way camera input shares the Scene channel without an RPC identity or response', () => {
  const message = {
    version: SCENE_PROTOCOL_VERSION,
    type: 'cameraInput',
    input: { kind: 'wheel', position: { x: 10, y: 20 }, delta: 120, timestamp: 1000 },
  };
  assert.equal(readSceneMessage(message), message);
  assert.throws(() => readSceneCommand(message), TypeError);
  assert.throws(() => readSceneMessage({ ...message, version: 6 }), TypeError);
  assert.throws(() => readSceneMessage({ ...message, version: 7 }), TypeError);
  assert.throws(() => readSceneMessage({ ...message, input: { ...message.input, delta: NaN } }), TypeError);
});
test('rejects the former action input ABI and admits only boolean cursor interest transitions', () => {
  const message = {
    version: 8,
    type: 'cameraInput',
    input: { kind: 'dragStart', position: { x: 10, y: 20 }, timestamp: 1000 },
  };
  assert.throws(() => readSceneMessage(message), TypeError);
  for (const trackCursor of [true, false]) {
    assert.deepEqual(readSceneReply({ type: 'cameraInputInterest', trackCursor }), {
      type: 'cameraInputInterest',
      trackCursor,
    });
  }
  for (const trackCursor of [undefined, 1, 'true', null]) {
    assert.throws(() => readSceneReply({ type: 'cameraInputInterest', trackCursor }), TypeError);
  }
});
test('requires matching tilt-capable Scene endpoints while retaining the physical pointer contract', () => {
  const message = {
    version: SCENE_PROTOCOL_VERSION,
    type: 'cameraInput',
    input: { kind: 'pointerDown', button: 1, modifiers: 0, position: { x: 10, y: 20 }, timestamp: 1000 },
  };
  assert.equal(readSceneMessage(message), message);
  assert.throws(() => readSceneMessage({ ...message, version: 9 }), TypeError);
});
test('requires touch-capable endpoints and keeps touch packets one-way', () => {
  const message = {
    version: SCENE_PROTOCOL_VERSION,
    type: 'cameraInput',
    input: { kind: 'touchDown', id: 1, position: { x: 100, y: 200 }, modifiers: 0, timestamp: 1000 },
  };
  assert.equal(readSceneMessage(message), message);
  assert.throws(() => readSceneMessage({ ...message, version: 10 }), TypeError);
  assert.throws(() => readSceneCommand(message), TypeError);
});

test('admits a byte budget for initial Nanite residency at Viewer and Worker ingress', () => {
  assert.equal(readNaniteInitialGeometryBytes(48 * 1024 ** 2), 48 * 1024 ** 2);
  for (const bytes of [0, 1.5, NaN, 512 * 1024 ** 2 + 1]) {
    assert.throws(() => readNaniteInitialGeometryBytes(bytes), RangeError);
  }
});

test('admits the two shared Nanite geometry BANK layouts at initialization', () => {
  assert.equal(readNaniteIndicesPerVertex(2), 2);
  assert.equal(readNaniteIndicesPerVertex(3), 3);
  for (const ratio of [0, 2.5, 4, '2']) {
    assert.throws(() => readNaniteIndicesPerVertex(ratio), RangeError);
  }
});
