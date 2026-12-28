// 3D zoom/collision arithmetic adapted from Cesium ScreenSpaceCameraController (Apache-2.0).
// The frozen source and independent numerical oracle are retained under artifacts/migration/cameraInput/reference.
import { Cartesian2, Cartesian3, Cartographic, Ellipsoid, Math as CesiumMath, Ray } from '@cesium/core';
import { readCameraControllerConfiguration } from '../../shared/protocol/CameraInputProtocol.js';
import type {
  CameraControllerConfiguration,
  CameraControllerPatch,
  CameraInput,
} from '../../shared/protocol/CameraInputProtocol.js';
import type { Camera, CameraSurfacePicker } from './Camera.js';
import { SceneGroundState } from './SceneGroundState.js';
import { CameraDrag } from './CameraDrag.js';
import { CameraGestureState } from './CameraGestureState.js';
import { CameraPointerInput } from './CameraPointerInput.js';
import { MapLibreGlobeNavigation } from './MapLibreGlobeNavigation.js';
import { CameraTilt } from './CameraTilt.js';
import { CameraTouchInput } from './CameraTouchInput.js';
import type { CameraGestureMovement } from './CameraGestureState.js';

/** Optional real depth producer; no depth readback or substitute hit is created by the controller. */
export interface CameraDepthPicker {
  pick(position: Readonly<Cartesian2>, result: Cartesian3): Cartesian3 | undefined;
}
export interface CameraControllerOptions {
  readonly ellipsoid: Ellipsoid;
  readonly surface?: CameraSurfacePicker | undefined;
  readonly depthPicker?: CameraDepthPicker | undefined;
  readonly ground?: SceneGroundState;
  readonly configuration?: CameraControllerPatch;
  /** Actual transport owner; notify only when wheel inertia starts/stops needing hover cursor data. */
  readonly onCursorInterest?: (enabled: boolean) => void;
}

/** Worker-owned fixed-ECEF mouse/touch rotate/zoom/tilt/look controller; other Scene modes remain migration slices. */
export class CameraController {
  private _configuration: CameraControllerConfiguration;
  private readonly _ellipsoid: Ellipsoid;
  private readonly _ground: SceneGroundState;
  private _surface: CameraSurfacePicker | undefined;
  private readonly _depthPicker: CameraDepthPicker | undefined;
  private readonly _rotateGesture = new CameraGestureState();
  private readonly _rightGesture = new CameraGestureState();
  private readonly _wheelGesture = new CameraGestureState();
  private readonly _lookGesture = new CameraGestureState();
  private readonly _middleGesture = new CameraGestureState();
  private readonly _ctrlLeftGesture = new CameraGestureState();
  private readonly _ctrlRightGesture = new CameraGestureState();
  private readonly _pointerInput = new CameraPointerInput(
    this._rotateGesture,
    this._rightGesture,
    this._lookGesture,
    this._middleGesture,
    this._ctrlLeftGesture,
    this._ctrlRightGesture
  );
  private _spinInertia = false;
  private _zoomInertia = false;
  private _tiltInertia = false;
  private _collisionAdjusted = false;
  private readonly _touch: CameraTouchInput;
  private _pinchZoomEnabled = false;
  private _pinchTiltEnabled = false;
  private readonly _onCursorInterest: ((enabled: boolean) => void) | undefined;
  private _cursorInterest = false;
  private _cursorDeadline: number | undefined;
  private _controlTime = 0;
  private readonly _cursor = new Cartesian2();
  private readonly _zoomMouseStart = new Cartesian2(-1, -1);
  private readonly _anchor = new Cartesian3();
  private readonly _mousePosition = new Cartesian2();
  private _useAnchor = false;
  private _zoomingOnVector = false;
  private _zoomingUnderground = false;
  private _rotatingZoom = false;
  private _cameraUnderground = false;
  private _preIntersectionDistance = 0;
  private _lastGlobeHeight = 0;
  private readonly _drag: CameraDrag;
  private readonly _tilt: CameraTilt;
  private readonly _mapNavigation: MapLibreGlobeNavigation;
  private readonly _ray = new Ray();
  private readonly _pickRay = new Ray();
  private readonly _centerPixel = new Cartesian2();
  private readonly _windowPosition = new Cartesian2();
  private readonly _intersection = new Cartesian3();
  private readonly _groundPoint = new Cartesian3();
  private readonly _depthPoint = new Cartesian3();
  private readonly _unitPosition = new Cartesian3();
  private readonly _cameraNormal = new Cartesian3();
  private readonly _centerPosition = new Cartesian3();
  private readonly _positionNormal = new Cartesian3();
  private readonly _pickedNormal = new Cartesian3();
  private readonly _axis = new Cartesian3();
  private readonly _position = new Cartesian3();
  private readonly _targetNormal = new Cartesian3();
  private readonly _forward = new Cartesian3();
  private readonly _center = new Cartesian3();
  private readonly _toTarget = new Cartesian3();
  private readonly _toTargetNormal = new Cartesian3();
  private readonly _up = new Cartesian3();
  private readonly _right = new Cartesian3();
  private readonly _scratch = new Cartesian3();
  private readonly _scratch2 = new Cartesian3();
  private readonly _scratch3 = new Cartesian3();
  private readonly _pan = new Cartesian3();
  private readonly _centerMovement = new Cartesian3();
  private readonly _cartographic = new Cartographic();
  private readonly _previousDirection = new Cartesian3();

  /**
   * @param camera Authoritative pose.
   * @param options Actual surface/depth/ground owners and new controller configuration.
   * @throws TypeError for invalid configuration.
   */
  constructor(
    private readonly camera: Camera,
    options: CameraControllerOptions
  ) {
    this._ellipsoid = options.ellipsoid;
    this._surface = options.surface;
    this._depthPicker = options.depthPicker;
    this._ground = options.ground ?? new SceneGroundState(camera);
    this._onCursorInterest = options.onCursorInterest;
    const base = readCameraControllerConfiguration({});
    const radius = options.ellipsoid.minimumRadius;
    const defaults = Ellipsoid.WGS84.equals(options.ellipsoid)
      ? base
      : {
          ...base,
          minimumPickingTerrainHeight: radius * 0.025,
          minimumPickingTerrainDistanceWithInertia: radius * 0.00063,
          minimumCollisionTerrainHeight: radius * 0.0025,
          minimumTrackBallHeight: radius * 1.175,
        };
    this._configuration = readCameraControllerConfiguration(options.configuration ?? {}, defaults);
    this._drag = new CameraDrag(
      camera,
      this._ellipsoid,
      this._configuration,
      this._surface !== undefined,
      this._pickForDrag
    );
    this._tilt = new CameraTilt(
      camera,
      this._ellipsoid,
      this._drag,
      this._configuration,
      this._pickForDrag,
      this._adjustHeightForTilt
    );
    this._touch = new CameraTouchInput(this._pointerInput, this._mousePosition, camera);
    this._mapNavigation = new MapLibreGlobeNavigation(camera, this._ellipsoid, this._pickForDrag);
    this._prepareInputCapabilities();
  }
  /** Frozen current configuration; not included in per-frame snapshots. */
  get configuration(): CameraControllerConfiguration {
    return this._configuration;
  }
  /**
   * @param patch New external fields, validated against the current limits once.
   * @returns Applied configuration.
   * @throws TypeError before publishing invalid changes.
   */
  configure(patch: CameraControllerPatch): CameraControllerConfiguration {
    const configuration = readCameraControllerConfiguration(patch, this._configuration);
    if (configuration.navigationMode !== this._configuration.navigationMode) {
      this.reset();
      this._useAnchor = false;
      this._zoomMouseStart.x = -1;
    }
    this._configuration = configuration;
    this._drag.configure(this._configuration);
    this._tilt.configure(this._configuration);
    this._prepareInputCapabilities();
    return this._configuration;
  }
  /**
   * @internal
   * @param surface Actual picker after a Scene ownership change.
   * @returns No value; old anchors cannot outlive their surface.
   */
  setSurface(surface: CameraSurfacePicker | undefined): void {
    this._surface = surface;
    this.reset();
    this._drag.setSurface(surface !== undefined);
    this._useAnchor = false;
    this._zoomMouseStart.x = -1;
  }
  /**
   * @internal
   * @param input Already admitted one-way event.
   * @returns No value; one consumer turn retains the original aggregator's last wheel movement.
   */
  receiveInput(input: CameraInput): void {
    if (input.kind === 'reset') {
      this.reset();
      return;
    }
    if (input.kind === 'touchDown' || input.kind === 'touchMove' || input.kind === 'touchUp') {
      this._touch.receive(input);
      return;
    }
    if (input.kind !== 'wheel') {
      if (input.kind === 'pointerMove') {
        Cartesian2.fromElements(input.endPosition.x, input.endPosition.y, this._mousePosition);
      }
      this._pointerInput.receive(input);
      return;
    }
    Cartesian2.fromElements(input.position.x, input.position.y, this._mousePosition);
    this._wheelGesture.receiveWheel(input.position, 7.5 * CesiumMath.toRadians(input.delta), input.timestamp);
    this._prepareCursorInterest(Math.max(input.timestamp, this._controlTime));
  }
  /**
   * @internal
   * @returns No value; clear pending and inertial motion at blur, pause or disposal.
   */
  reset(): void {
    this._rotateGesture.reset();
    this._rightGesture.reset();
    this._wheelGesture.reset();
    this._lookGesture.reset();
    this._middleGesture.reset();
    this._ctrlLeftGesture.reset();
    this._ctrlRightGesture.reset();
    this._pointerInput.reset();
    this._touch.reset();
    this._spinInertia = false;
    this._zoomInertia = false;
    this._tiltInertia = false;
    this._cursorDeadline = undefined;
    this._setCursorInterest(false);
    this._drag.reset();
    this._tilt.reset();
  }
  /**
   * @internal
   * @param timestamp Current absolute monotonic milliseconds, compatible with the native event timestamp.
   * @returns No value; execute once on the shared 60 Hz queue, never replay missed turns.
   */
  update(timestamp: number): void {
    this._controlTime = timestamp;
    if (this._cursorInterest && timestamp > this._cursorDeadline!) {
      this._setCursorInterest(false);
    }
    this._collisionAdjusted = false;
    this._ground.update();
    const configuration = this._configuration;
    const previous = this.camera.positionRevision;
    Cartesian3.clone(this.camera.directionWC, this._previousDirection);
    this._cameraUnderground = this._surface !== undefined && this._ground.underground;
    // The ellipsoid center has no geodetic pose; no stale point may drive a zoom there.
    if (this._ground.cartographic === undefined) {
      this.reset();
      return;
    }
    const rotate = this._rotateGesture.consume(timestamp, configuration.inertiaSpin, this._spinInertia);
    if (rotate) {
      if (configuration.navigationMode === 'maplibre') {
        this._mapNavigation.pan(rotate.startPosition, rotate.endPosition);
      } else {
        this._drag.apply(
          this._rotateGesture.startPosition,
          rotate.startPosition,
          rotate.endPosition,
          rotate.inertia,
          this._cameraUnderground,
          this._ground.height
        );
      }
      if (!rotate.inertia) {
        this._spinInertia = true;
      }
    }
    // Original update3D orders RIGHT_DRAG before WHEEL and shares their zoom inertia state. Spin has no reverse zoom disabler.
    const right = this._rightGesture.consume(timestamp, configuration.inertiaZoom, this._zoomInertia);
    if (right) {
      this._applyZoomMovement(this._rightGesture, right);
    }
    const wheel = this._wheelGesture.consume(timestamp, configuration.inertiaZoom, this._zoomInertia);
    if (wheel) {
      this._applyZoomMovement(this._wheelGesture, wheel);
    }
    const pinch = this._touch.consume();
    if (pinch && this._pinchZoomEnabled) {
      this._applyZoomMovement(this._touch, pinch.distance);
    }
    const middle = this._middleGesture.consume(timestamp, configuration.inertiaSpin, this._tiltInertia);
    if (middle) {
      this._applyTiltMovement(this._middleGesture, middle);
    }
    if (pinch && this._pinchTiltEnabled) {
      this._applyTiltMovement(this._touch, pinch.angleAndHeight);
    }
    const ctrlLeft = this._ctrlLeftGesture.consume(timestamp, configuration.inertiaSpin, this._tiltInertia);
    if (ctrlLeft) {
      this._applyTiltMovement(this._ctrlLeftGesture, ctrlLeft);
    }
    const ctrlRight = this._ctrlRightGesture.consume(timestamp, configuration.inertiaSpin, this._tiltInertia);
    if (ctrlRight) {
      this._applyTiltMovement(this._ctrlRightGesture, ctrlRight);
    }
    const look = this._lookGesture.consume(timestamp, 1, false);
    if (look) {
      this._drag.lookForInput(look.startPosition, look.endPosition);
    }
    const positionChanged = previous !== this.camera.positionRevision;
    if (configuration.enableCollisionDetection && !this._collisionAdjusted) {
      this._adjustHeight(
        positionChanged || !Cartesian3.equals(this._previousDirection, this.camera.directionWC),
        positionChanged
      );
    }
    if (rotate || right || wheel || pinch || middle || ctrlLeft || ctrlRight || look) {
      this.camera.markNavigationView();
    }
  }
  /**
   * @returns No value; release all future input work before the owning Worker is retired.
   */
  destroy(): void {
    this.reset();
    this._surface = undefined;
    this._useAnchor = false;
  }
  /**
   * @private One retained receiver binds the actual nearest depth/terrain producer to the drag arithmetic.
   */
  private readonly _pickForDrag = (point: Readonly<Cartesian2>, result: Cartesian3): Cartesian3 | undefined =>
    this._pickPosition(point, result);
  /**
   * @private Prepare capability ownership only on construction/configuration, never revalidate stable settings on a control turn.
   */
  private _prepareInputCapabilities(): void {
    const c = this._configuration;
    this._pointerInput.navigationMode = c.navigationMode;
    this._rotateGesture.setEnabled(c.enableInputs && c.enableRotate);
    this._rightGesture.setEnabled(c.enableInputs && c.enableZoom);
    this._wheelGesture.setEnabled(c.enableInputs && c.enableZoom);
    this._lookGesture.setEnabled(c.enableInputs && c.enableLook);
    this._middleGesture.setEnabled(c.enableInputs && c.enableTilt);
    const turn = c.enableTilt || (c.navigationMode === 'maplibre' && c.enableRotate);
    this._ctrlLeftGesture.setEnabled(c.enableInputs && turn);
    this._ctrlRightGesture.setEnabled(c.enableInputs && turn);
    this._touch.setEnabled(c.enableInputs);
    this._pinchZoomEnabled = c.enableInputs && c.enableZoom;
    this._pinchTiltEnabled = c.enableInputs && c.enableTilt;
    if (!c.enableInputs) {
      this._pointerInput.reset();
    }
    if (!c.enableInputs || !c.enableRotate) {
      this._spinInertia = false;
      this._drag.reset();
    }
    if (!c.enableInputs || !c.enableTilt) {
      this._tiltInertia = false;
      this._tilt.reset();
    }
    if (!c.enableInputs || !c.enableZoom) {
      this._zoomInertia = false;
    }
    this._prepareCursorInterest(this._controlTime);
  }
  /**
   * @private Derive a bounded cursor subscription at the real wheel/config ingress, not through a per-frame configuration check or main-thread camera formula.
   */
  private _prepareCursorInterest(timestamp: number): void {
    this._cursorDeadline = this._wheelGesture.inertiaDeadline(this._configuration.inertiaZoom);
    this._setCursorInterest(this._cursorDeadline !== undefined && timestamp <= this._cursorDeadline);
  }
  /**
   * @private Two-way control is limited to actual interest transitions; active rendering itself posts nothing.
   */
  private _setCursorInterest(enabled: boolean): void {
    if (this._cursorInterest === enabled) {
      return;
    }
    this._cursorInterest = enabled;
    this._onCursorInterest?.(enabled);
  }
  /**
   * @private Raw right-drag pixels and converted wheel arcs share the original zoom action, while retaining their separate source movement histories.
   */
  private _applyZoomMovement(
    source: CameraGestureState | CameraTouchInput,
    movement: CameraGestureMovement
  ): void {
    Cartesian2.clone(
      source === this._wheelGesture ? this._mousePosition : source.startPosition,
      this._cursor
    );
    this._zoom(movement.endPosition.y - movement.startPosition.y, movement.inertia);
    if (!movement.inertia) {
      this._zoomInertia = true;
      this._spinInertia = false;
      this._tiltInertia = false;
    }
  }
  /**
   * @private Original tilt group shares inertiaSpin across its three mouse inputs and disables spin, without disabling zoom.
   */
  private _applyTiltMovement(
    source: CameraGestureState | CameraTouchInput,
    movement: CameraGestureMovement
  ): void {
    if (
      this._configuration.navigationMode === 'maplibre' &&
      (source === this._ctrlLeftGesture || source === this._ctrlRightGesture)
    ) {
      this._mapNavigation.turn(movement.startPosition, movement.endPosition, this._configuration);
    } else {
      this._tilt.apply(
        source.startPosition,
        movement.startPosition,
        movement.endPosition,
        this._cameraUnderground,
        this._ground.height
      );
    }
    if (!movement.inertia) {
      this._tiltInertia = true;
      this._spinInertia = false;
    }
  }
  /**
   * @private A terrain tilt adjusts height before correcting its basis. The ordinary final correction must not run a second time in the same control turn.
   */
  private readonly _adjustHeightForTilt = (): void => {
    this._collisionAdjusted = true;
    this._adjustHeight(true, true);
  };

  /**
   * @private Pick the nearest actual depth or rendered terrain hit with the original backface policy.
   */
  private _pickPosition(position: Readonly<Cartesian2>, result: Cartesian3): Cartesian3 | undefined {
    const depth = this._depthPicker?.pick(position, this._depthPoint);
    const surface = this._surface;
    if (surface === undefined) {
      return depth === undefined ? undefined : Cartesian3.clone(depth, result);
    }
    const ground = surface.pick(
      this.camera.pickRayForInput(position, this._pickRay),
      this._groundPoint,
      !this._cameraUnderground
    );
    const depthDistance = depth === undefined ? Infinity : Cartesian3.distance(depth, this.camera.positionWC);
    const groundDistance =
      ground === undefined ? Infinity : Cartesian3.distance(ground, this.camera.positionWC);
    const point = depthDistance < groundDistance ? depth : ground;
    return point === undefined ? undefined : Cartesian3.clone(point, result);
  }
  /**
   * @private Original zoom3D anchor selection and collision distance; this engine has only the admitted fixed-ECEF 3D transform.
   */
  private _zoom(delta: number, inertia: boolean): void {
    const camera = this.camera;
    const configuration = this._configuration;
    this._centerPixel.x = camera.cssWidth / 2;
    this._centerPixel.y = camera.cssHeight / 2;
    const ray = camera.pickRayForInput(this._cameraUnderground ? this._cursor : this._centerPixel, this._ray);
    const height = this._ellipsoid.cartesianToCartographic(camera.positionWC, this._cartographic)!.height;
    const needPick = inertia
      ? Math.abs(this._preIntersectionDistance) < configuration.minimumPickingTerrainDistanceWithInertia
      : height < configuration.minimumPickingTerrainHeight;
    const reuse = inertia && this._useAnchor && Cartesian2.equals(this._cursor, this._zoomMouseStart);
    let intersection: Cartesian3 | undefined;
    if (needPick) {
      intersection = reuse
        ? Cartesian3.clone(this._anchor, this._intersection)
        : this._pickPosition(this._cameraUnderground ? this._cursor : this._centerPixel, this._intersection);
    }
    let distance = intersection === undefined ? undefined : Cartesian3.distance(ray.origin, intersection);
    if (
      this._surface === undefined &&
      distance !== undefined &&
      Cartesian3.magnitude(camera.positionWC) < distance
    ) {
      intersection = undefined;
      distance = undefined;
    }
    if (intersection !== undefined) {
      this._useAnchor = true;
      Cartesian3.clone(intersection, this._anchor);
      Cartesian2.clone(this._cursor, this._zoomMouseStart);
    } else if (inertia && !reuse) {
      this._useAnchor = false;
    }
    if (distance !== undefined) {
      this._preIntersectionDistance = distance;
    }
    if (this._cameraUnderground) {
      const strength =
        Math.max(
          Math.abs(Cartesian3.dot(Cartesian3.normalize(ray.origin, this._unitPosition), ray.direction)),
          0.5
        ) * 2;
      const undergroundDistance = Math.abs((this._ground.height ?? 0) - height) * strength;
      distance = distance === undefined ? undergroundDistance : Math.min(distance, undergroundDistance);
    }
    distance ??= height;
    Cartesian3.normalize(camera.positionWC, this._unitPosition);
    this._handleZoom(
      delta,
      inertia,
      distance,
      Cartesian3.dot(this._unitPosition, camera.directionWC),
      intersection !== undefined,
      this._surface === undefined && intersection !== undefined
    );
  }
  /**
   * @private Original 3D handleZoom: limits, oblique pan/rotation and vector zoom, with all scratch retained by this controller.
   */
  private _handleZoom(
    delta: number,
    inertia: boolean,
    distanceMeasure: number,
    unitDot: number,
    preserveAnchor: boolean,
    reuseNavigationAnchor: boolean
  ): void {
    const configuration = this._configuration;
    const camera = this.camera;
    const percentage = CesiumMath.clamp(Math.abs(unitDot), 0.25, 1);
    const minimum = delta > 0 ? configuration.minimumZoomDistance * percentage : 0;
    const maximum = configuration.maximumZoomDistance ?? Infinity;
    const minimumRate = configuration.minimumZoomRate;
    const zoomRate = CesiumMath.clamp(
      configuration.zoomFactor * (distanceMeasure - minimum),
      minimumRate,
      5906376272000
    );
    const ratio = Math.min(delta / camera.cssHeight, configuration.maximumMovementRatio);
    let distance = zoomRate * ratio;
    const stopEpsilon = Math.min(1, minimumRate / 20);
    if (
      configuration.enableCollisionDetection ||
      configuration.minimumZoomDistance === 0 ||
      this._surface === undefined
    ) {
      if (distance > 0 && distanceMeasure <= minimum + stopEpsilon) {
        return;
      }
      if (distance < 0 && Math.abs(distanceMeasure - maximum) < stopEpsilon) {
        return;
      }
      if (distanceMeasure - distance < minimum) {
        distance = distanceMeasure - minimum - stopEpsilon;
      } else if (distanceMeasure - distance > maximum) {
        distance = distanceMeasure - maximum;
      }
    }
    const heading = camera.heading;
    const pitch = camera.pitch;
    const roll = camera.roll;
    const sameStart = inertia || Cartesian2.equals(this._cursor, this._zoomMouseStart);
    let zoomingOnVector = this._zoomingOnVector;
    let rotatingZoom = this._rotatingZoom;
    if (!sameStart) {
      Cartesian2.clone(this._cursor, this._zoomMouseStart);
      const picked =
        this._surface === undefined ? undefined : this._pickPosition(this._cursor, this._intersection);
      if (picked !== undefined) {
        this._useAnchor = true;
        Cartesian3.clone(picked, this._anchor);
      } else if (!preserveAnchor) {
        this._useAnchor = false;
      }
      zoomingOnVector = this._zoomingOnVector = false;
      rotatingZoom = this._rotatingZoom = false;
      this._zoomingUnderground = this._cameraUnderground;
    }
    if (!this._useAnchor) {
      camera.moveForInput(camera.directionWC, distance);
      return;
    }
    let zoomOnVector = false;
    if (camera.positionCartographic!.height < 2000000) {
      rotatingZoom = true;
    }
    if (!sameStart || rotatingZoom) {
      Cartesian3.normalize(camera.positionWC, this._cameraNormal);
      if (
        this._cameraUnderground ||
        this._zoomingUnderground ||
        (camera.positionCartographic!.height < 3000 &&
          Math.abs(Cartesian3.dot(camera.directionWC, this._cameraNormal)) < 0.6)
      ) {
        zoomOnVector = true;
      } else {
        const centerPosition = reuseNavigationAnchor
          ? Cartesian3.clone(this._anchor, this._centerPosition)
          : this._pickPosition(this._centerPixel, this._centerPosition);
        if (centerPosition === undefined) {
          zoomOnVector = true;
        } else if (camera.positionCartographic!.height < 1000000) {
          if (Cartesian3.dot(camera.directionWC, this._cameraNormal) >= -0.5) {
            zoomOnVector = true;
          } else {
            Cartesian3.clone(camera.positionWC, this._position);
            Cartesian3.normalize(this._anchor, this._targetNormal);
            if (Cartesian3.dot(this._targetNormal, this._cameraNormal) < 0) {
              return;
            }
            Cartesian3.clone(camera.directionWC, this._forward);
            Cartesian3.add(
              this._position,
              Cartesian3.multiplyByScalar(this._forward, 1000, this._scratch),
              this._center
            );
            Cartesian3.subtract(this._anchor, this._position, this._toTarget);
            Cartesian3.normalize(this._toTarget, this._toTargetNormal);
            const alphaDot = Cartesian3.dot(this._cameraNormal, this._toTargetNormal);
            if (alphaDot >= 0) {
              this._zoomMouseStart.x = -1;
              return;
            }
            const alpha = Math.acos(-alphaDot);
            const cameraDistance = Cartesian3.magnitude(this._position);
            const targetDistance = Cartesian3.magnitude(this._anchor);
            const remaining = cameraDistance - distance;
            const targetVectorDistance = Cartesian3.magnitude(this._toTarget);
            const gamma = Math.asin(
              CesiumMath.clamp((targetVectorDistance / targetDistance) * Math.sin(alpha), -1, 1)
            );
            const angle = Math.asin(CesiumMath.clamp((remaining / targetDistance) * Math.sin(alpha), -1, 1));
            const beta = gamma - angle + alpha;
            Cartesian3.normalize(this._position, this._up);
            Cartesian3.cross(this._toTargetNormal, this._up, this._right);
            Cartesian3.normalize(this._right, this._right);
            Cartesian3.normalize(Cartesian3.cross(this._up, this._right, this._scratch), this._forward);
            Cartesian3.multiplyByScalar(
              Cartesian3.normalize(this._center, this._scratch),
              Cartesian3.magnitude(this._center) - distance,
              this._center
            );
            Cartesian3.normalize(this._position, this._position);
            Cartesian3.multiplyByScalar(this._position, remaining, this._position);
            Cartesian3.multiplyByScalar(
              Cartesian3.add(
                Cartesian3.multiplyByScalar(this._up, Math.cos(beta) - 1, this._scratch2),
                Cartesian3.multiplyByScalar(this._forward, Math.sin(beta), this._scratch3),
                this._scratch
              ),
              remaining,
              this._pan
            );
            Cartesian3.add(this._position, this._pan, this._position);
            Cartesian3.normalize(this._center, this._up);
            Cartesian3.normalize(Cartesian3.cross(this._up, this._right, this._scratch), this._forward);
            Cartesian3.multiplyByScalar(
              Cartesian3.add(
                Cartesian3.multiplyByScalar(this._up, Math.cos(beta) - 1, this._scratch2),
                Cartesian3.multiplyByScalar(this._forward, Math.sin(beta), this._scratch3),
                this._scratch
              ),
              Cartesian3.magnitude(this._center),
              this._centerMovement
            );
            Cartesian3.add(this._center, this._centerMovement, this._center);
            // Native code temporarily writes a basis, then immediately restores the saved HPR. Publish that final pose atomically.
            camera.hprForInput(this._position, heading, pitch, roll);
            return;
          }
        } else {
          Cartesian3.normalize(centerPosition, this._positionNormal);
          Cartesian3.normalize(this._anchor, this._pickedNormal);
          const dot = Cartesian3.dot(this._pickedNormal, this._positionNormal);
          Cartesian3.subtract(this._positionNormal, this._pickedNormal, this._scratch);
          Cartesian3.cross(this._pickedNormal, this._scratch, this._axis);
          const sinAngle = Cartesian3.magnitude(this._axis);
          if (dot > 0 && sinAngle > 0) {
            const angle = Math.atan2(sinAngle, dot);
            const denominator =
              Math.abs(angle) > CesiumMath.toRadians(20)
                ? camera.positionCartographic!.height * 0.75
                : camera.positionCartographic!.height - distance;
            camera.rotateForInput(this._axis, (angle * distance) / denominator);
          }
        }
      }
      this._rotatingZoom = !zoomOnVector;
    }
    if ((!sameStart && zoomOnVector) || zoomingOnVector) {
      const projected = camera.windowForInput(this._anchor, this._windowPosition);
      const point =
        Cartesian2.equals(this._cursor, this._zoomMouseStart) && projected !== undefined
          ? projected
          : this._cursor;
      camera.moveForInput(camera.pickRayForInput(point, this._ray).direction, distance);
      this._zoomingOnVector = true;
    } else {
      camera.moveForInput(camera.directionWC, distance);
    }
    if (!this._cameraUnderground) {
      camera.hprForInput(camera.positionWC, heading, pitch, roll);
    }
  }
  /**
   * @private Original post-input terrain correction, including stable-height convergence while new tiles arrive.
   */
  private _adjustHeight(cameraChanged: boolean, positionChanged: boolean): void {
    const height = this._ground.height;
    const configuration = this._configuration;
    if (height === undefined) {
      return;
    }
    const point = positionChanged
      ? this._ellipsoid.cartesianToCartographic(this.camera.positionWC, this._cartographic)!
      : Cartographic.clone(this._ground.cartographic!, this._cartographic);
    const minimum = height + configuration.minimumZoomDistance;
    // Dynamically raise the collision check ceiling for vertically exaggerated peaks (>15 km).
    const collisionCeiling = Math.max(configuration.minimumCollisionTerrainHeight, minimum + 100);
    if (point.height >= collisionCeiling) {
      return;
    }
    const difference = height - this._lastGlobeHeight;
    const percent = difference / this._lastGlobeHeight;
    // Prevent catapulting a camera that is already roaming underground (e.g. entered through a clip cutout)
    // back to the surface when translating laterally under unclipped terrain.
    const roamingDeepUnderground = this._cameraUnderground && point.height < height - Math.max(50, configuration.minimumZoomDistance * 2);
    if (!roamingDeepUnderground && point.height < minimum && (cameraChanged || Math.abs(percent) <= 0.1)) {
      // Original terrain correction writes position only. Recomputing orthographic width here would turn a stationary terrain update into an unintended zoom.
      point.height = minimum;
      this._ellipsoid.cartographicToCartesian(point, this._position);
      this.camera.positionForInput(this._position, false);
    }
    if (cameraChanged || Math.abs(percent) <= 0.1) {
      this._lastGlobeHeight = height;
    } else {
      this._lastGlobeHeight += difference * 0.1;
    }
  }
}
