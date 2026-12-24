/** Stable, clone-safe controller configuration; metres, dimensionless ratios and original Cesium defaults. */
export interface CameraControllerConfiguration {
  /** Desktop globe navigation. Changing styles cancels the current gesture without changing the view. */
  readonly navigationMode: 'cesium' | 'maplibre';
  /** Enable native camera input; explicit camera methods remain available. */
  readonly enableInputs: boolean;
  /** Enable right-drag/wheel zoom and their shared inertia state. */
  readonly enableZoom: boolean;
  /** Enable primary left-drag pan, trackball rotation and its near-surface look/strafe behavior. */
  readonly enableRotate: boolean;
  /** Enable explicit Shift-left orientation look; primary-drag sky look remains part of enableRotate. */
  readonly enableLook: boolean;
  /** Enable middle/Ctrl drag surface-centered tilt; tilt inertia uses inertiaSpin. */
  readonly enableTilt: boolean;
  /** Maximum original local-axis tilt in radians; null preserves the native unbounded setting. */
  readonly maximumTiltAngle: number | null;
  /** Constrain camera motion against actual available terrain heights. */
  readonly enableCollisionDetection: boolean;
  /** Original exponential inertia coefficient, [0,1]; 1 disables inertia. */
  readonly inertiaZoom: number;
  /** Original short-drag inertia coefficient in [0,1]; 1 disables it. */
  readonly inertiaSpin: number;
  /** Scale applied to distance above the zoom limit. */
  readonly zoomFactor: number;
  /** Minimum zoom rate floor in metres per unit movement ratio; lower values enable fine close-range model zoom. */
  readonly minimumZoomRate: number;
  /** Maximum positive window-height fraction consumed by one zoom update. */
  readonly maximumMovementRatio: number;
  /** Minimum approach distance in metres, including original slope weighting. */
  readonly minimumZoomDistance: number;
  /** Maximum retreat distance in metres; null means unbounded. */
  readonly maximumZoomDistance: number | null;
  /** Ellipsoid altitude below which new zoom gestures pick actual terrain/depth. */
  readonly minimumPickingTerrainHeight: number;
  /** Previous anchor distance below which inertia still requires a collision pick. */
  readonly minimumPickingTerrainDistanceWithInertia: number;
  /** Camera ellipsoid altitude below which actual ground-height correction is applied. */
  readonly minimumCollisionTerrainHeight: number;
  /** Above this ellipsoid altitude a drag starting off the globe uses trackball rotation instead of look. */
  readonly minimumTrackBallHeight: number;
}
export type CameraControllerPatch = Partial<CameraControllerConfiguration>;
/** Event payloads are one-way, without an RPC identity, acknowledgement or full Scene mirror. */
interface InputPosition {
  readonly x: number;
  readonly y: number;
}
/** Native physical mouse facts; action selection is Worker-owned. Modifiers are Shift=1, Ctrl=2, Alt=4. */
export type PointerInput =
  | {
      readonly kind: 'pointerDown';
      readonly button: 0 | 1 | 2;
      readonly modifiers: number;
      readonly position: InputPosition;
      readonly timestamp: number;
    }
  | {
      readonly kind: 'pointerMove';
      readonly modifiers: number;
      readonly startPosition: InputPosition;
      readonly endPosition: InputPosition;
      readonly timestamp: number;
    }
  | { readonly kind: 'pointerUp'; readonly button: 0 | 1 | 2; readonly timestamp: number };
/** Native touch identity/coordinates; point storage is reused by main and cloned at the existing Scene transport boundary. */
export interface TouchPoint extends InputPosition {
  readonly id: number;
}
export type TouchInput =
  | {
      readonly kind: 'touchDown';
      readonly id: number;
      readonly position: InputPosition;
      readonly modifiers: number;
      readonly timestamp: number;
    }
  | {
      readonly kind: 'touchMove';
      readonly points: readonly TouchPoint[];
      readonly modifiers: number;
      readonly timestamp: number;
    }
  | { readonly kind: 'touchUp'; readonly id: number; readonly modifiers: number; readonly timestamp: number };
export type CameraInput =
  | {
      readonly kind: 'wheel';
      readonly position: InputPosition;
      readonly delta: number;
      readonly timestamp: number;
    }
  | { readonly kind: 'reset' }
  | PointerInput
  | TouchInput;
const defaults: CameraControllerConfiguration = Object.freeze({
  navigationMode: 'cesium',
  enableInputs: true,
  enableZoom: true,
  enableRotate: true,
  enableLook: true,
  enableTilt: true,
  maximumTiltAngle: null,
  enableCollisionDetection: true,
  inertiaZoom: 0.8,
  inertiaSpin: 0.9,
  zoomFactor: 5,
  minimumZoomRate: 20,
  maximumMovementRatio: 0.1,
  minimumZoomDistance: 1,
  maximumZoomDistance: null,
  minimumPickingTerrainHeight: 150000,
  minimumPickingTerrainDistanceWithInertia: 4000,
  minimumCollisionTerrainHeight: 15000,
  minimumTrackBallHeight: 7500000,
});

/**
 * @param value New external fields.
 * @param previous Previously admitted configuration, or WGS84 defaults.
 * @returns Frozen owned configuration; explicit infinity is represented as null.
 * @throws TypeError for invalid fields/ranges or crossed limits.
 */
export function readCameraControllerConfiguration(
  value: unknown,
  previous: CameraControllerConfiguration = defaults
): CameraControllerConfiguration {
  const result = { ...previous, ...readCameraControllerPatch(value) };
  if (result.maximumZoomDistance !== null && result.maximumZoomDistance < result.minimumZoomDistance) {
    throw new TypeError('Maximum zoom distance must not be less than its minimum.');
  }
  return Object.freeze(result);
}
/**
 * @param value New external partial configuration.
 * @returns Captured patch retaining omitted fields.
 * @throws TypeError for unknown fields or invalid new values.
 */
export function readCameraControllerPatch(value: unknown): CameraControllerPatch {
  const record = _record(value);
  const result: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(record)) {
    if (!Object.hasOwn(defaults, key)) {
      throw new TypeError(`Unsupported camera controller field: ${key}`);
    }
    if (key === 'navigationMode') {
      if (field !== 'cesium' && field !== 'maplibre') {
        throw new TypeError('navigationMode must be cesium or maplibre.');
      }
    } else if (
      key === 'enableInputs' ||
      key === 'enableZoom' ||
      key === 'enableRotate' ||
      key === 'enableLook' ||
      key === 'enableTilt' ||
      key === 'enableCollisionDetection'
    ) {
      if (typeof field !== 'boolean') {
        throw new TypeError(`${key} must be boolean.`);
      }
    } else if (key === 'maximumTiltAngle' && field === null) {
      result[key] = null;
      continue;
    } else if (key === 'maximumZoomDistance' && (field === null || field === Infinity)) {
      result[key] = null;
      continue;
    } else {
      if (typeof field !== 'number' || !Number.isFinite(field) || field < 0) {
        throw new TypeError(`${key} must be finite and nonnegative.`);
      }
      if ((key === 'inertiaZoom' || key === 'inertiaSpin') && field > 1) {
        throw new TypeError('Camera inertia must be in [0, 1].');
      }
      if (key === 'maximumTiltAngle' && field > Math.PI) {
        throw new TypeError('Maximum tilt angle must be in [0, pi] or null.');
      }
      if (
        (key === 'zoomFactor' || key === 'minimumZoomRate' || key === 'maximumMovementRatio') &&
        field === 0
      ) {
        throw new TypeError(`${key} must be positive.`);
      }
      if (key === 'minimumZoomRate' && field > 5906376272000) {
        throw new TypeError('minimumZoomRate must not exceed 5906376272000.');
      }
    }
    result[key] = field;
  }
  return Object.freeze(result) as CameraControllerPatch;
}
/**
 * @param value Structured-cloned event from main.
 * @returns Admitted payload, reused directly by the Worker without a second clone.
 * @throws TypeError for unsupported/nonfinite external input.
 */
export function readCameraInput(value: unknown): CameraInput {
  const record = _record(value);
  if (record.kind === 'reset') {
    return value as CameraInput;
  }
  switch (record.kind) {
    case 'wheel':
      _inputPosition(record.position);
      _finite(record.delta);
      _timestamp(record.timestamp);
      break;
    case 'pointerDown':
      _inputPosition(record.position);
      _button(record.button);
      _modifiers(record.modifiers);
      _timestamp(record.timestamp);
      break;
    case 'pointerMove':
      _inputPosition(record.startPosition);
      _inputPosition(record.endPosition);
      _modifiers(record.modifiers);
      _timestamp(record.timestamp);
      break;
    case 'pointerUp':
      _button(record.button);
      _timestamp(record.timestamp);
      break;
    case 'touchDown':
      _touchId(record.id);
      _inputPosition(record.position);
      _modifiers(record.modifiers);
      _timestamp(record.timestamp);
      break;
    case 'touchMove':
      if (!Array.isArray(record.points) || record.points.length === 0) {
        throw new TypeError('Touch movement requires changed points.');
      }
      for (const point of record.points) {
        const touch = _record(point);
        _touchId(touch.id);
        _inputPosition(touch);
      }
      _modifiers(record.modifiers);
      _timestamp(record.timestamp);
      break;
    case 'touchUp':
      _touchId(record.id);
      _modifiers(record.modifiers);
      _timestamp(record.timestamp);
      break;
    default:
      throw new TypeError('Unsupported camera input.');
  }
  return value as CameraInput;
}
/**
 * @private New input coordinates are checked at the one receiving boundary, without allocating a validation array.
 */
function _inputPosition(value: unknown): void {
  const point = _record(value);
  _finite(point.x);
  _finite(point.y);
}
/**
 * @private Incoming event times share a native monotonic origin.
 */
function _timestamp(value: unknown): void {
  _finite(value);
  if ((value as number) < 0) {
    throw new TypeError('Camera input timestamp must be nonnegative.');
  }
}
/**
 * @private No coercion of external input into valid movement.
 */
function _finite(value: unknown): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError('Camera input values must be finite.');
  }
}
/**
 * @private Only native mouse buttons supported by the input contract enter the Worker.
 */
function _button(value: unknown): void {
  if (value !== 0 && value !== 1 && value !== 2) {
    throw new TypeError('Unsupported pointer button.');
  }
}
/**
 * @private Native pointer identifiers are integral identities, not application resource IDs or array indexes.
 */
function _touchId(value: unknown): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new TypeError('Invalid touch pointer identity.');
  }
}
/**
 * @private Admit compact modifier facts once; there are no sorted modifier arrays or string keys in internal control work.
 */
function _modifiers(value: unknown): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 7) {
    throw new TypeError('Invalid pointer modifiers.');
  }
}
/**
 * @private Only external descriptors are inspected; prepared control updates do not call this function.
 */
function _record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Expected camera input descriptor.');
  }
  return value as Record<string, unknown>;
}
