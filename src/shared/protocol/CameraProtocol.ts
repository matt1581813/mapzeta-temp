import type { Cartesian3, Ellipsoid, Ray } from '@cesium/core';

/** Clone-safe ECEF coordinate or direction; Cartesian3 instances provide the same fields at API entry. */
export interface Vector3Data {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}
/** Top-left window coordinate in CSS pixels; physical drawing-buffer scale is applied by the authoritative Camera. */
export interface WindowPosition {
  readonly x: number;
  readonly y: number;
}
/** Explicit 3D translation, kept distinct from future screen-space zoom/inertia input. Amount is in metres. */
export type CameraMotion =
  | { readonly kind: 'move'; readonly direction: Vector3Data; readonly amount: number }
  | {
      readonly kind: 'forward' | 'backward' | 'up' | 'down' | 'right' | 'left' | 'zoomIn' | 'zoomOut';
      readonly amount: number;
    };
/** Geographic radians or explicit world-space direction/up, as in the accepted Cesium 3D setView behavior. */
export type CameraOrientation =
  | { readonly heading?: number; readonly pitch?: number; readonly roll?: number }
  | { readonly direction: Vector3Data; readonly up: Vector3Data };
/** An explicit 3D pose operation; omitted orientation uses down/north, omitted position keeps current ECEF. */
export interface CameraView {
  /** Marks an interactive camera sample for the Scene's occlusion history. */
  readonly interactive?: boolean;
  readonly destination?: Vector3Data;
  readonly orientation?: CameraOrientation;
}
/** Finite CPU bounds remain public even when the GPU perspective uses infinite-far Reverse-Z. */
export type CameraProjection =
  | { readonly kind: 'perspective'; readonly fov: number; readonly near: number; readonly far: number }
  | { readonly kind: 'orthographic'; readonly width: number; readonly near: number; readonly far: number };
/** Initial camera fields; no unknown Scene mode, rectangle or transform is silently accepted. */
export interface CameraConfiguration {
  readonly view?: CameraView;
  readonly projection?: CameraProjection;
}
/** Low-rate numerical mirror; full frame matrices stay inside Scene Worker. */
export interface CameraSnapshot {
  readonly revision: number;
  readonly position: readonly [number, number, number];
  readonly direction: readonly [number, number, number];
  readonly up: readonly [number, number, number];
  readonly right: readonly [number, number, number];
  readonly heading: number;
  readonly pitch: number;
  readonly roll: number;
  readonly projection: CameraProjection;
  readonly aspectRatio: number;
  readonly depthConvention: 'reverse-z-infinite-perspective' | 'reverse-z-finite-orthographic';
}
/** Worker application tasks use the same authoritative Camera through an explicit typed surface. */
export interface WorkerCamera {
  readonly positionWC: Readonly<Cartesian3>;
  readonly directionWC: Readonly<Cartesian3>;
  readonly upWC: Readonly<Cartesian3>;
  readonly rightWC: Readonly<Cartesian3>;
  /** Apply a validated 3D pose; no function or frame object crosses a thread boundary. */
  setView(view: CameraView): void;
  /** Prepare an actual native frustum and GPU projection at this configuration boundary. */
  setProjection(projection: CameraProjection): void;
  /** Compute native perspective/orthographic rays in the current CSS viewport, optionally reusing caller storage. */
  getPickRay(position: WindowPosition, result?: Ray): Ray;
  /** Pick the mathematical ellipsoid; rendered-terrain intersection remains with the real globe owner. */
  pickEllipsoid(position: WindowPosition, ellipsoid?: Ellipsoid, result?: Cartesian3): Cartesian3 | undefined;
  /** Translate without reorienting; an arbitrary supplied direction keeps its original scale. */
  move(direction: Vector3Data, amount: number): void;
  moveForward(amount?: number): void;
  moveBackward(amount?: number): void;
  moveUp(amount?: number): void;
  moveDown(amount?: number): void;
  moveRight(amount?: number): void;
  moveLeft(amount?: number): void;
  zoomIn(amount?: number): void;
  zoomOut(amount?: number): void;
}

const motionKinds = new Set(['forward', 'backward', 'up', 'down', 'right', 'left', 'zoomIn', 'zoomOut']);
/**
 * @param value New explicit motion at an API or receiving message boundary.
 * @returns Prepared operation; the frame/controller consumes it without repeating validation.
 * @throws TypeError for unknown operations, fields or nonfinite inputs.
 */
export function readCameraMotion(value: unknown): CameraMotion {
  const record = _record(value);
  _finite(record.amount);
  if (record.kind === 'move') {
    _vector(record.direction);
  } else if (typeof record.kind !== 'string' || !motionKinds.has(record.kind)) {
    throw new TypeError('Unsupported camera motion.');
  }
  for (const key of Object.keys(record)) {
    if (key !== 'kind' && key !== 'amount' && !(key === 'direction' && record.kind === 'move')) {
      throw new TypeError(`Unsupported camera motion field: ${key}`);
    }
  }
  return value as CameraMotion;
}
/**
 * @param value New CSS window position.
 * @returns The admitted point; no camera snapshot or coordinates array is made.
 * @throws TypeError for invalid window coordinates.
 */
export function readWindowPosition(value: unknown): WindowPosition {
  const record = _record(value);
  _finite(record.x);
  _finite(record.y);
  return value as WindowPosition;
}

/**
 * @param value External optional view/projection.
 * @returns Admitted initial data.
 * @throws TypeError for unsupported or invalid fields.
 */
export function readCameraConfiguration(value: unknown): CameraConfiguration {
  const record = _record(value);
  for (const key of Object.keys(record)) {
    if (key !== 'view' && key !== 'projection') {
      throw new TypeError(`Unsupported camera configuration field: ${key}`);
    }
  }
  if (record.view !== undefined) {
    readCameraView(record.view);
  }
  if (record.projection !== undefined) {
    readCameraProjection(record.projection);
  }
  return value as CameraConfiguration;
}

/**
 * @param value External 3D setView fields.
 * @returns Admitted data; basis independence is checked by its receiving Camera before publication.
 * @throws TypeError for malformed or unsupported pose data.
 */
export function readCameraView(value: unknown): CameraView {
  const record = _record(value);
  for (const key of Object.keys(record)) {
    if (key !== 'destination' && key !== 'orientation' && key !== 'interactive') {
      throw new TypeError(`Unsupported camera view field: ${key}`);
    }
  }
  if (record.destination !== undefined) {
    _vector(record.destination);
  }
  if (record.interactive !== undefined && typeof record.interactive !== 'boolean') {
    throw new TypeError('Camera interactive must be a boolean.');
  }
  if (record.orientation !== undefined) {
    const orientation = _record(record.orientation);
    if ('direction' in orientation || 'up' in orientation) {
      for (const key of Object.keys(orientation)) {
        if (key !== 'direction' && key !== 'up') {
          throw new TypeError('Camera orientation must use direction/up or HPR');
        }
      }
      _vector(orientation.direction);
      _vector(orientation.up);
    } else {
      for (const key of Object.keys(orientation)) {
        if (key !== 'heading' && key !== 'pitch' && key !== 'roll') {
          throw new TypeError(`Unsupported camera orientation field: ${key}`);
        }
      }
      if (orientation.heading !== undefined) {
        _finite(orientation.heading);
      }
      if (orientation.pitch !== undefined) {
        _finite(orientation.pitch);
      }
      if (orientation.roll !== undefined) {
        _finite(orientation.roll);
      }
    }
  }
  return value as CameraView;
}

/**
 * @param value Explicit finite native-frustum configuration.
 * @returns Admitted projection values.
 * @throws TypeError for invalid near/far, FOV, width or kind.
 */
export function readCameraProjection(value: unknown): CameraProjection {
  const record = _record(value);
  _finite(record.near);
  _finite(record.far);
  if ((record.near as number) <= 0 || (record.far as number) <= (record.near as number)) {
    throw new TypeError('Camera requires 0 < near < far');
  }
  for (const key of Object.keys(record)) {
    if (
      key !== 'kind' &&
      key !== 'near' &&
      key !== 'far' &&
      !(record.kind === 'perspective' && key === 'fov') &&
      !(record.kind === 'orthographic' && key === 'width')
    ) {
      throw new TypeError(`Unsupported projection field: ${key}`);
    }
  }
  if (record.kind === 'perspective') {
    _finite(record.fov);
    if ((record.fov as number) <= 0 || (record.fov as number) >= Math.PI) {
      throw new TypeError('Camera fov must be between zero and pi');
    }
  } else if (record.kind === 'orthographic') {
    _finite(record.width);
    if ((record.width as number) <= 0) {
      throw new TypeError('Orthographic width must be positive');
    }
  } else {
    throw new TypeError('Unsupported camera projection kind');
  }
  return value as CameraProjection;
}

/**
 * @param value Received numerical mirror.
 * @returns Admitted Camera state without reconstructing native classes.
 * @throws TypeError for malformed transport values.
 */
export function readCameraSnapshot(value: unknown): CameraSnapshot {
  const record = _record(value);
  if (typeof record.revision !== 'number' || !Number.isSafeInteger(record.revision) || record.revision < 0) {
    throw new TypeError('Invalid camera revision');
  }
  _tuple(record.position);
  _tuple(record.direction);
  _tuple(record.up);
  _tuple(record.right);
  _finite(record.heading);
  _finite(record.pitch);
  _finite(record.roll);
  _finite(record.aspectRatio);
  if ((record.aspectRatio as number) <= 0) {
    throw new TypeError('Invalid camera aspect ratio');
  }
  readCameraProjection(record.projection);
  if (
    record.depthConvention !== 'reverse-z-infinite-perspective' &&
    record.depthConvention !== 'reverse-z-finite-orthographic'
  ) {
    throw new TypeError('Invalid camera depth convention');
  }
  return value as CameraSnapshot;
}

/**
 * @private Decode only descriptor objects at external ingress.
 */
function _record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Expected camera descriptor');
  }
  return value as Record<string, unknown>;
}
/**
 * @private Finite vectors are validated at registration/configuration, never on each frame.
 */
function _vector(value: unknown): void {
  const record = _record(value);
  _finite(record.x);
  _finite(record.y);
  _finite(record.z);
}
/**
 * @private Match the fixed numerical wire layout.
 */
function _tuple(value: unknown): void {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError('Invalid camera vector tuple');
  }
  _finite(value[0]);
  _finite(value[1]);
  _finite(value[2]);
}
/**
 * @private Refuse nonfinite external camera values without coercing them to usable state.
 */
function _finite(value: unknown): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError('Camera values must be finite numbers');
  }
}
