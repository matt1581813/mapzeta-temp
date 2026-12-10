import {
  Cartesian2,
  Cartesian3,
  Cartesian4,
  Cartographic,
  Ellipsoid,
  FixedFrameTransforms,
  HeadingPitchRoll,
  IntersectionTests,
  Math as CesiumMath,
  Matrix3,
  Matrix4,
  OrthographicFrustum,
  PerspectiveFrustum,
  Quaternion,
  Ray,
} from '@cesium/core';
import {
  readCameraConfiguration,
  readCameraProjection,
  readCameraView,
  readWindowPosition,
} from '../../shared/protocol/CameraProtocol.js';
import type {
  CameraConfiguration,
  CameraMotion,
  CameraProjection,
  CameraSnapshot,
  CameraView,
  Vector3Data,
  WindowPosition,
  WorkerCamera,
} from '../../shared/protocol/CameraProtocol.js';
import { ViewDepthState } from './ViewDepthState.js';
import type { MainViewDepthConvention, ViewDepthSnapshot } from './ViewDepthState.js';
import type { FrameView } from '../pipeline/contracts/FrameView.js';
import { encodePositionHighLow } from '../gpu/coordinates/encodePositionHighLow.js';

/** Mutable matrices owned by one Camera; stable frames and draws read the same prepared containers. */
export type CameraFrameView = FrameView;
/** Available rendered-ground query; the Scene installs/removes its actual globe, with no renderer import into camera mathematics. */
export interface CameraSurfacePicker {
  pick(ray: Ray, result: Cartesian3, cullBackFaces?: boolean): Cartesian3 | undefined;
}

/**
 * Worker-owned 3D pose, rays and direct movement, adapted from accepted Cesium behavior.
 * CameraController owns native pointer/wheel input and inertia; depth picking, flight, rectangles and public non-ECEF transforms remain migration work.
 */
export class Camera implements WorkerCamera {
  readonly ellipsoid: Ellipsoid;
  private readonly _position = new Cartesian3();
  private readonly _direction = new Cartesian3();
  private readonly _up = new Cartesian3();
  private readonly _right = new Cartesian3();
  private readonly _nextPosition = new Cartesian3();
  private readonly _nextDirection = new Cartesian3();
  private readonly _nextUp = new Cartesian3();
  private readonly _nextRight = new Cartesian3();
  private readonly _localTransform = new Matrix4();
  private readonly _inverseLocal = new Matrix4();
  private readonly _quaternion = new Quaternion();
  private readonly _rotation = new Matrix3();
  private readonly _hpr = new HeadingPitchRoll();
  private readonly _localDirection = new Cartesian3();
  private readonly _localUp = new Cartesian3();
  private readonly _localRight = new Cartesian3();
  private readonly _cartographic = new Cartographic();
  private readonly _scratchView = new Matrix4();
  private readonly _windowClip = new Cartesian4();
  private readonly _pickRay = new Ray();
  private readonly _pickCenter = new Cartesian3();
  private readonly _pickX = new Cartesian3();
  private readonly _pickY = new Cartesian3();
  private readonly _groundPoint = new Cartesian3();
  private _surfacePicker: CameraSurfacePicker | undefined;
  private _pixelRatio = 1;
  private readonly _depth = new ViewDepthState();
  private readonly _viewport: { x: number; y: number; width: number; height: number };
  private _frustum: PerspectiveFrustum | OrthographicFrustum | undefined;
  private _revision = 0;
  private _navigationRevision = -1;

  /** True while the current pose is the last one produced by interactive navigation. */
  get isNavigationView(): boolean {
    return this._navigationRevision === this._revision;
  }

  markNavigationView(): void {
    this._navigationRevision = this._revision;
  }
  private _positionRevision = 0;
  private _encodedPositionRevision = -1;
  private _viewDirty = true;
  private _combinedDirty = true;
  private _viewportDirty = false;
  private _hprDirty = true;
  private _heading = 0;
  private _pitch = 0;
  private _roll = 0;
  private readonly _frameView = {
    positionWC: this._position,
    positionHigh: [0, 0, 0, 0],
    positionLow: [0, 0, 0, 0],
    viewMatrix: new Matrix4(),
    inverseViewMatrix: new Matrix4(),
    relativeViewMatrix: new Matrix4(),
    projection: Matrix4.clone(Matrix4.IDENTITY),
    inverseProjection: Matrix4.clone(Matrix4.IDENTITY),
    viewProjection: new Matrix4(),
    relativeViewProjection: new Matrix4(),
    inverseViewProjection: new Matrix4(),
    depthConvention: 'reverse-z-infinite-perspective' as MainViewDepthConvention,
    projectionRevision: 0,
    viewRevision: 0,
  };

  /**
   * @param width Admitted physical viewport width.
   * @param height Admitted height.
   * @param configuration External initial view/projection.
   * @param ellipsoid Immutable Scene geodetic reference, default WGS84.
   * @throws Error for invalid configuration.
   */
  constructor(
    width: number,
    height: number,
    configuration: CameraConfiguration = {},
    ellipsoid = Ellipsoid.WGS84
  ) {
    this.ellipsoid = ellipsoid;
    this._viewport = { x: 0, y: 0, width, height };
    const admitted = readCameraConfiguration(configuration);
    this._setView(admitted.view ?? { destination: Cartesian3.fromDegrees(0, 0, 2e7) });
    this._setProjection(admitted.projection ?? { kind: 'perspective', fov: Math.PI / 3, near: 1, far: 5e8 });
    this.update();
  }

  /** Authoritative ECEF position storage; writes use setView, not frame-time mutation detection. */
  get positionWC(): Readonly<Cartesian3> {
    return this._position;
  }
  /** Geographic consumers invalidate on actual position changes, not orientation/projection/viewport changes. */
  get positionRevision(): number {
    return this._positionRevision;
  }
  /** Unit world-space look vector. */
  get directionWC(): Readonly<Cartesian3> {
    return this._direction;
  }
  /** Unit world-space up vector. */
  get upWC(): Readonly<Cartesian3> {
    return this._up;
  }
  /** Unit world-space right vector. */
  get rightWC(): Readonly<Cartesian3> {
    return this._right;
  }
  /** Native Scene-ellipsoid cartographic conversion with reused result storage; undefined at the ellipsoid center. */
  get positionCartographic(): Cartographic | undefined {
    return this.ellipsoid.cartesianToCartographic(this._position, this._cartographic);
  }
  /** Geographic heading in the original Cesium convention. */
  get heading(): number {
    this._updateHpr();
    return this._heading;
  }
  /** Geographic pitch in radians. */
  get pitch(): number {
    this._updateHpr();
    return this._pitch;
  }
  /** Geographic roll in radians. */
  get roll(): number {
    this._updateHpr();
    return this._roll;
  }
  /** Existing matrices for the current authoritative view; no snapshot is captured here. */
  get frameView(): CameraFrameView {
    this.update();
    return this._frameView;
  }
  /**
   * @internal Actual prepared frustum for Scene culling/SSE. Its owner changes it only through projection/resize, not per-tile snapshots.
   */
  get frustum(): PerspectiveFrustum | OrthographicFrustum {
    return this._frustum!;
  }
  /** Current viewport in CSS pixels; controller input remains independent of drawing scale. */
  get cssWidth(): number {
    return this._viewport.width / this._pixelRatio;
  }
  /** Actual admitted physical/CSS scale, used when a failed coupled resize restores its previous viewport. */
  get pixelRatio(): number {
    return this._pixelRatio;
  }
  get cssHeight(): number {
    return this._viewport.height / this._pixelRatio;
  }

  /**
   * @param view External 3D pose.
   * @throws Error before publishing invalid destination or direction/up data.
   */
  setView(view: CameraView): void {
    this._setView(readCameraView(view));
    this._navigationRevision = view.interactive ? this._revision : -1;
  }
  /**
   * @param projection External projection configuration.
   * @throws Error before replacing a failed projection.
   */
  setProjection(projection: CameraProjection): void {
    this._setProjection(readCameraProjection(projection));
  }

  /**
   * @internal
   * @param picker Actual Scene-owned rendered surface, or undefined after its removal.
   * @returns No value; no pending query/closure outlives the owner.
   */
  setSurfacePicker(picker: CameraSurfacePicker | undefined): void {
    this._surfacePicker = picker;
  }
  /**
   * @param position New CSS pixel coordinate.
   * @param result Optional reusable ray.
   * @returns The native 3D pick ray; this Camera always has a positive admitted viewport.
   * @throws TypeError for invalid new screen coordinates.
   */
  getPickRay(position: WindowPosition, result = new Ray()): Ray {
    return this._getPickRay(readWindowPosition(position), result);
  }
  /**
   * @param position New CSS pixel coordinate.
   * @param ellipsoid Actual mathematical ellipsoid, default WGS84.
   * @param result Optional reusable point, unchanged on miss.
   * @returns Native first positive ellipsoid intersection, or undefined.
   * @throws TypeError for invalid new screen/ellipsoid input.
   */
  pickEllipsoid(
    position: WindowPosition,
    ellipsoid = Ellipsoid.WGS84,
    result?: Cartesian3
  ): Cartesian3 | undefined {
    const point = readWindowPosition(position);
    if (!(ellipsoid instanceof Ellipsoid)) {
      throw new TypeError('An Ellipsoid is required for ellipsoid picking.');
    }
    return this._pickEllipsoid(point, ellipsoid, result);
  }
  /**
   * @param direction New world-space displacement direction; its scale is preserved.
   * @param amount Metres along that direction.
   * @returns No value; orientation and retained matrix containers stay unchanged.
   * @throws TypeError for invalid external movement, or native orthographic preparation failure before publication.
   */
  move(direction: Vector3Data, amount: number): void {
    if (
      direction === null ||
      typeof direction !== 'object' ||
      !Number.isFinite(direction.x) ||
      !Number.isFinite(direction.y) ||
      !Number.isFinite(direction.z)
    ) {
      throw new TypeError('Camera movement requires a finite direction.');
    }
    _movementAmount(amount);
    this._move(direction, amount);
  }
  /**
   * @param amount Forward metres, default 100000.
   * @returns No value; applies the original 3D direction.
   * @throws TypeError for invalid external amount.
   */
  moveForward(amount = 100000): void {
    _movementAmount(amount);
    this._move(this._direction, amount);
  }
  /**
   * @param amount Backward metres, default 100000.
   * @returns No value.
   * @throws TypeError for invalid external amount.
   */
  moveBackward(amount = 100000): void {
    _movementAmount(amount);
    this._move(this._direction, -amount);
  }
  /**
   * @param amount Upward metres, default 100000.
   * @returns No value.
   * @throws TypeError for invalid external amount.
   */
  moveUp(amount = 100000): void {
    _movementAmount(amount);
    this._move(this._up, amount);
  }
  /**
   * @param amount Downward metres, default 100000.
   * @returns No value.
   * @throws TypeError for invalid external amount.
   */
  moveDown(amount = 100000): void {
    _movementAmount(amount);
    this._move(this._up, -amount);
  }
  /**
   * @param amount Rightward metres, default 100000.
   * @returns No value.
   * @throws TypeError for invalid external amount.
   */
  moveRight(amount = 100000): void {
    _movementAmount(amount);
    this._move(this._right, amount);
  }
  /**
   * @param amount Leftward metres, default 100000.
   * @returns No value.
   * @throws TypeError for invalid external amount.
   */
  moveLeft(amount = 100000): void {
    _movementAmount(amount);
    this._move(this._right, -amount);
  }
  /**
   * @param amount View-direction metres, default 100000.
   * @returns No value; original 3D zoom translates, rather than changing FOV.
   * @throws TypeError for invalid external amount.
   */
  zoomIn(amount = 100000): void {
    _movementAmount(amount);
    this._move(this._direction, amount);
  }
  /**
   * @param amount Opposite-view-direction metres, default 100000.
   * @returns No value.
   * @throws TypeError for invalid external amount.
   */
  zoomOut(amount = 100000): void {
    _movementAmount(amount);
    this._move(this._direction, -amount);
  }
  /**
   * @internal
   * @param motion Already admitted message/controller operation.
   * @returns No value; direct arithmetic performs no repeated parameter checks.
   */
  applyMotion(motion: CameraMotion): void {
    switch (motion.kind) {
      case 'move':
        this._move(motion.direction, motion.amount);
        break;
      case 'forward':
      case 'zoomIn':
        this._move(this._direction, motion.amount);
        break;
      case 'backward':
      case 'zoomOut':
        this._move(this._direction, -motion.amount);
        break;
      case 'up':
        this._move(this._up, motion.amount);
        break;
      case 'down':
        this._move(this._up, -motion.amount);
        break;
      case 'right':
        this._move(this._right, motion.amount);
        break;
      case 'left':
        this._move(this._right, -motion.amount);
        break;
    }
  }

  /**
   * @internal
   * @param point Already admitted CSS input.
   * @param result Retained controller ray.
   * @returns Ray without repeating the public screen-coordinate checks.
   */
  pickRayForInput(point: WindowPosition, result: Ray): Ray {
    return this._getPickRay(point, result);
  }
  /**
   * @internal
   * @param direction Prepared navigation vector.
   * @param amount Calculated metres.
   * @returns No value; no public-entry revalidation.
   */
  moveForInput(direction: Readonly<Cartesian3>, amount: number): void {
    this._move(direction, amount);
  }
  /**
   * @internal
   * @param position Prepared position result.
   * @param adjustOrthographic True for zoom semantics; false preserves the original direct-write strafe/collision width.
   * @returns No value; preserve the camera basis.
   */
  positionForInput(position: Readonly<Cartesian3>, adjustOrthographic = true): void {
    Cartesian3.clone(position, this._nextPosition);
    Cartesian3.clone(this._direction, this._nextDirection);
    Cartesian3.clone(this._up, this._nextUp);
    Cartesian3.clone(this._right, this._nextRight);
    this._publishPose(adjustOrthographic);
  }
  /**
   * @internal Publish an already prepared local-orbit result in ECEF.
   * @param position New world point.
   * @param direction Unit world direction.
   * @param up Unit world up.
   * @param right Unit world right.
   * @param orthographicWidth Native nonidentity-transform orbit distance when its high-altitude rotate policy changes width; otherwise preserve it.
   * @returns No value; no public validation or temporary view/snapshot object.
   */
  poseForInput(
    position: Cartesian3,
    direction: Cartesian3,
    up: Cartesian3,
    right: Cartesian3,
    orthographicWidth?: number
  ): void {
    Cartesian3.clone(position, this._nextPosition);
    Cartesian3.clone(direction, this._nextDirection);
    Cartesian3.clone(up, this._nextUp);
    Cartesian3.clone(right, this._nextRight);
    const frustum = this._frustum;
    if (
      orthographicWidth !== undefined &&
      frustum instanceof OrthographicFrustum &&
      orthographicWidth !== frustum.width
    ) {
      Matrix4.computeView(position, direction, up, right, this._scratchView);
      this._publishProjection(
        new OrthographicFrustum({
          width: orthographicWidth,
          aspectRatio: this._viewport.width / this._viewport.height,
          near: frustum.near,
          far: frustum.far,
        }),
        this._scratchView
      );
    }
    this._publishPose(false);
  }
  /**
   * @internal
   * @param point Prepared CSS position.
   * @param ellipsoid Actual pan surface.
   * @param result Retained destination.
   * @returns Original native intersection without public-entry revalidation.
   */
  ellipsoidForInput(point: WindowPosition, ellipsoid: Ellipsoid, result: Cartesian3): Cartesian3 | undefined {
    return this._pickEllipsoid(point, ellipsoid, result);
  }
  /**
   * @internal
   * @param distance Actual depth distance.
   * @param result Retained output.
   * @returns Native CSS pixel dimensions using the admitted physical viewport and scale.
   */
  pixelDimensionsForInput(distance: number, result: Cartesian2): Cartesian2 {
    return this._frustum!.getPixelDimensions(
      this._viewport.width,
      this._viewport.height,
      distance,
      this._pixelRatio,
      result
    );
  }
  /**
   * @internal
   * @param axis Prepared look axis.
   * @param angle Original signed look angle.
   * @returns No value; rotate only the basis, preserving position and orthographic width.
   */
  lookForInput(axis: Cartesian3, angle: number): void {
    Quaternion.fromAxisAngle(axis, -angle, this._quaternion);
    Matrix3.fromQuaternion(this._quaternion, this._rotation);
    Cartesian3.clone(this._position, this._nextPosition);
    Matrix3.multiplyByVector(this._rotation, this._direction, this._nextDirection);
    Matrix3.multiplyByVector(this._rotation, this._up, this._nextUp);
    Matrix3.multiplyByVector(this._rotation, this._right, this._nextRight);
    this._publishPose(false);
  }
  /**
   * @internal
   * @param position Prepared zoom destination.
   * @param heading Saved geographic heading.
   * @param pitch Saved pitch.
   * @param roll Saved roll.
   * @returns No value; restores the original zoom HPR without constructing a view descriptor.
   */
  hprForInput(position: Readonly<Cartesian3>, heading: number, pitch: number, roll: number): void {
    Cartesian3.clone(position, this._nextPosition);
    this._prepareHpr(heading, pitch, roll);
    Cartesian3.cross(this._nextDirection, this._nextUp, this._nextRight);
    Cartesian3.normalize(this._nextRight, this._nextRight);
    Cartesian3.cross(this._nextRight, this._nextDirection, this._nextUp);
    Cartesian3.normalize(this._nextUp, this._nextUp);
    this._publishPose();
  }
  /**
   * @internal
   * @param axis Proven nonzero zoom rotation axis.
   * @param angle Original negative-camera rotation convention.
   * @returns No value; a low-altitude rotate preserves native orthographic width until the following zoom.
   */
  rotateForInput(axis: Cartesian3, angle: number): void {
    Quaternion.fromAxisAngle(axis, -angle, this._quaternion);
    Matrix3.fromQuaternion(this._quaternion, this._rotation);
    Matrix3.multiplyByVector(this._rotation, this._position, this._nextPosition);
    Matrix3.multiplyByVector(this._rotation, this._direction, this._nextDirection);
    Matrix3.multiplyByVector(this._rotation, this._up, this._nextUp);
    Cartesian3.cross(this._nextDirection, this._nextUp, this._nextRight);
    Cartesian3.cross(this._nextRight, this._nextDirection, this._nextUp);
    const adjust = (this.positionCartographic?.height ?? 0) >= 150000;
    this._publishPose(adjust);
  }
  /**
   * @internal
   * @param position Prepared world anchor.
   * @param result Retained CSS destination.
   * @returns Original finite CPU projection or undefined behind a perspective camera.
   */
  windowForInput(position: Cartesian3, result: Cartesian2): Cartesian2 | undefined {
    this.update();
    const clip = this._windowClip;
    Cartesian4.fromElements(position.x, position.y, position.z, 1, clip);
    Matrix4.multiplyByVector(this._frameView.viewMatrix, clip, clip);
    if (clip.z > 0 && this._frustum instanceof PerspectiveFrustum) {
      return undefined;
    }
    Matrix4.multiplyByVector(this._frustum!.projectionMatrix, clip, clip);
    result.x = (clip.x / clip.w + 1) * 0.5 * this.cssWidth;
    result.y = (1 - clip.y / clip.w) * 0.5 * this.cssHeight;
    return result;
  }

  /**
   * @internal
   * @param width Admitted physical width.
   * @param height Admitted height.
   * @param pixelRatio Admitted physical/CSS scale, retained when omitted. Update only at the explicit surface-change boundary.
   */
  resize(width: number, height: number, pixelRatio = this._pixelRatio): void {
    if (width === this._viewport.width && height === this._viewport.height) {
      if (pixelRatio !== this._pixelRatio) {
        this._pixelRatio = pixelRatio;
        this._revision++;
      }
      return;
    }
    this.update();
    const current = this._frustum!;
    // Native optional fields are definite here: this owner publishes only successfully prepared frustums.
    const candidate =
      current instanceof PerspectiveFrustum
        ? new PerspectiveFrustum({
            fov: current.fov!,
            aspectRatio: width / height,
            near: current.near,
            far: current.far,
          })
        : new OrthographicFrustum({
            width: current.width!,
            aspectRatio: width / height,
            near: current.near,
            far: current.far,
          });
    const viewport = { x: 0, y: 0, width, height };
    this._publishProjection(candidate, this._frameView.viewMatrix, viewport);
    this._viewport.width = width;
    this._viewport.height = height;
    this._viewportDirty = true;
    this._pixelRatio = pixelRatio;
    this._revision++;
  }

  /** Update only dirty pose/projection matrices; stable frames perform no validation, cloning or serialization. */
  update(): void {
    const view = this._frameView;
    if (this._encodedPositionRevision !== this._positionRevision) {
      encodePositionHighLow(
        this._position.x,
        this._position.y,
        this._position.z,
        view.positionHigh,
        view.positionLow
      );
      this._encodedPositionRevision = this._positionRevision;
    }
    if (this._viewDirty) {
      Matrix4.computeView(this._position, this._direction, this._up, this._right, this._scratchView);
      if (!Matrix4.equals(view.viewMatrix, this._scratchView)) {
        Matrix4.clone(this._scratchView, view.viewMatrix);
        Matrix4.inverseTransformation(view.viewMatrix, view.inverseViewMatrix);
        Matrix4.setTranslation(view.viewMatrix, Cartesian3.ZERO, view.relativeViewMatrix);
        view.viewRevision++;
        this._combinedDirty = true;
      }
      this._viewDirty = false;
    }
    if (this._viewportDirty) {
      view.viewRevision++;
      this._viewportDirty = false;
    }
    if (this._combinedDirty) {
      Matrix4.multiply(view.projection, view.viewMatrix, view.viewProjection);
      Matrix4.multiply(view.projection, view.relativeViewMatrix, view.relativeViewProjection);
      // The analytic inverse projection also works at planetary orthographic scales.
      Matrix4.multiply(view.inverseViewMatrix, view.inverseProjection, view.inverseViewProjection);
      this._combinedDirty = false;
    }
  }

  /**
   * @returns Immutable current view only when an asynchronous consumer explicitly needs to retain one.
   */
  captureDepthSnapshot(): ViewDepthSnapshot {
    this.update();
    return this._depth.prepare({
      frustum: this._frustum!,
      viewMatrix: this._frameView.viewMatrix,
      viewport: this._viewport,
    });
  }

  /**
   * @returns Low-rate public numerical state, without cloning or exporting frame matrices.
   */
  snapshot(): CameraSnapshot {
    this.update();
    this._updateHpr();
    const f = this._frustum!;
    const projection: CameraProjection =
      f instanceof PerspectiveFrustum
        ? { kind: 'perspective', fov: f.fov!, near: f.near, far: f.far }
        : { kind: 'orthographic', width: f.width!, near: f.near, far: f.far };
    return {
      revision: this._revision,
      position: [this._position.x, this._position.y, this._position.z],
      direction: [this._direction.x, this._direction.y, this._direction.z],
      up: [this._up.x, this._up.y, this._up.z],
      right: [this._right.x, this._right.y, this._right.z],
      heading: this._heading,
      pitch: this._pitch,
      roll: this._roll,
      projection,
      aspectRatio: this._viewport.width / this._viewport.height,
      depthConvention: this._frameView.depthConvention,
    };
  }

  /**
   * @private Construct the next basis in retained scratch before publishing pose or orthographic width.
   */
  private _setView(view: CameraView): void {
    const destination = view.destination;
    if (destination === undefined) {
      Cartesian3.clone(this._position, this._nextPosition);
    } else {
      Cartesian3.fromElements(destination.x, destination.y, destination.z, this._nextPosition);
    }
    const orientation = view.orientation;
    if (orientation !== undefined && 'direction' in orientation) {
      Cartesian3.fromElements(
        orientation.direction.x,
        orientation.direction.y,
        orientation.direction.z,
        this._nextDirection
      );
      Cartesian3.fromElements(orientation.up.x, orientation.up.y, orientation.up.z, this._nextUp);
      const directionLength = Cartesian3.magnitude(this._nextDirection);
      const upLength = Cartesian3.magnitude(this._nextUp);
      if (
        !(directionLength > 0) ||
        !Number.isFinite(directionLength) ||
        !(upLength > 0) ||
        !Number.isFinite(upLength)
      ) {
        throw new TypeError('Camera direction/up must have nonzero finite length');
      }
      Cartesian3.divideByScalar(this._nextDirection, directionLength, this._nextDirection);
      Cartesian3.divideByScalar(this._nextUp, upLength, this._nextUp);
    } else {
      this._prepareHpr(orientation?.heading ?? 0, orientation?.pitch ?? -Math.PI / 2, orientation?.roll ?? 0);
    }
    Cartesian3.cross(this._nextDirection, this._nextUp, this._nextRight);
    if (!(Cartesian3.magnitudeSquared(this._nextRight) > 0)) {
      throw new TypeError('Camera direction and up must be independent');
    }
    Cartesian3.normalize(this._nextRight, this._nextRight);
    Cartesian3.cross(this._nextRight, this._nextDirection, this._nextUp);
    Cartesian3.normalize(this._nextUp, this._nextUp);
    this._publishPose();
  }

  /**
   * @private Shared numeric HPR preparation; both callers own admitted radians and a prepared candidate destination.
   */
  private _prepareHpr(heading: number, pitch: number, roll: number): void {
    FixedFrameTransforms.eastNorthUpToFixedFrame(this._nextPosition, this.ellipsoid, this._localTransform);
    this._hpr.heading = heading - Math.PI / 2;
    this._hpr.pitch = pitch;
    this._hpr.roll = roll;
    Quaternion.fromHeadingPitchRoll(this._hpr, this._quaternion);
    Matrix3.fromQuaternion(this._quaternion, this._rotation);
    Matrix3.getColumn(this._rotation, 0, this._nextDirection);
    Matrix3.getColumn(this._rotation, 2, this._nextUp);
    Matrix4.multiplyByPointAsVector(this._localTransform, this._nextDirection, this._nextDirection);
    Matrix4.multiplyByPointAsVector(this._localTransform, this._nextUp, this._nextUp);
    Cartesian3.normalize(this._nextDirection, this._nextDirection);
    Cartesian3.normalize(this._nextUp, this._nextUp);
  }
  /**
   * @private Publish a complete prepared pose, after actual native projection preparation has succeeded.
   */
  private _publishPose(adjustOrthographic = true): void {
    if (adjustOrthographic) {
      this._adjustOrthographic(this._nextPosition, this._nextDirection, this._nextUp, this._nextRight);
    }
    if (!Cartesian3.equals(this._nextPosition, this._position)) {
      this._positionRevision++;
    }
    Cartesian3.clone(this._nextPosition, this._position);
    Cartesian3.clone(this._nextDirection, this._direction);
    Cartesian3.clone(this._nextUp, this._up);
    Cartesian3.clone(this._nextRight, this._right);
    this._revision++;
    this._viewDirty = true;
    this._hprDirty = true;
  }

  /**
   * @private Translate retained pose, preparing a coupled orthographic width before changing the authoritative position.
   */
  private _move(direction: Vector3Data, amount: number): void {
    Cartesian3.fromElements(
      this._position.x + direction.x * amount,
      this._position.y + direction.y * amount,
      this._position.z + direction.z * amount,
      this._nextPosition
    );
    this._adjustOrthographic(this._nextPosition, this._direction, this._up, this._right);
    if (!Cartesian3.equals(this._nextPosition, this._position)) {
      this._positionRevision++;
    }
    Cartesian3.clone(this._nextPosition, this._position);
    this._revision++;
    this._viewDirty = true;
    this._hprDirty = true;
  }
  /**
   * @private Native 3D center-ground distance, with the existing no-hit ellipsoid-height fallback; candidate pose is not published on preparation failure.
   */
  private _adjustOrthographic(
    position: Cartesian3,
    direction: Cartesian3,
    up: Cartesian3,
    right: Cartesian3
  ): void {
    const frustum = this._frustum;
    if (!(frustum instanceof OrthographicFrustum)) {
      return;
    }
    // Both admitted symmetric frustums have a center ray exactly at this pose; no snapshot or projection inversion is needed.
    Cartesian3.clone(position, this._pickRay.origin);
    Cartesian3.clone(direction, this._pickRay.direction);
    const ground = this._surfacePicker?.pick(this._pickRay, this._groundPoint, true);
    const cartographic =
      ground === undefined ? this.ellipsoid.cartesianToCartographic(position, this._cartographic) : undefined;
    const width =
      ground === undefined ? Math.max(cartographic?.height ?? 0, 0) : Cartesian3.distance(position, ground);
    if (width <= 0) {
      throw new TypeError('Orthographic camera requires positive ground distance or ellipsoid height.');
    }
    if (width !== frustum.width) {
      Matrix4.computeView(position, direction, up, right, this._scratchView);
      const candidate = new OrthographicFrustum({
        width,
        aspectRatio: this._viewport.width / this._viewport.height,
        near: frustum.near,
        far: frustum.far,
      });
      this._publishProjection(candidate, this._scratchView);
    }
  }
  /**
   * @private Preserve original CPU-frustum screen-ray mathematics; input and viewport were admitted at their own ingress.
   */
  private _getPickRay(position: WindowPosition, result: Ray): Ray {
    const width = this._viewport.width / this._pixelRatio;
    const height = this._viewport.height / this._pixelRatio;
    const frustum = this._frustum!;
    const x = (2 / width) * position.x - 1;
    const y = (2 / height) * (height - position.y) - 1;
    Cartesian3.clone(this._position, result.origin);
    if (frustum instanceof PerspectiveFrustum) {
      const tanPhi = Math.tan(frustum.fovy! * 0.5);
      const tanTheta = frustum.aspectRatio! * tanPhi;
      const near = frustum.near;
      Cartesian3.multiplyByScalar(this._direction, near, this._pickCenter);
      Cartesian3.add(this._position, this._pickCenter, this._pickCenter);
      Cartesian3.multiplyByScalar(this._right, x * near * tanTheta, this._pickX);
      Cartesian3.multiplyByScalar(this._up, y * near * tanPhi, this._pickY);
      Cartesian3.add(this._pickCenter, this._pickX, result.direction);
      Cartesian3.add(result.direction, this._pickY, result.direction);
      Cartesian3.subtract(result.direction, this._position, result.direction);
      Cartesian3.normalize(result.direction, result.direction);
    } else {
      const spanX = frustum.width!;
      const spanY = spanX / frustum.aspectRatio!;
      Cartesian3.multiplyByScalar(this._right, x * spanX * 0.5, this._pickX);
      Cartesian3.add(this._pickX, result.origin, result.origin);
      Cartesian3.multiplyByScalar(this._up, y * spanY * 0.5, this._pickY);
      Cartesian3.add(this._pickY, result.origin, result.origin);
      Cartesian3.clone(this._direction, result.direction);
    }
    return result;
  }
  /**
   * @private Both public and prepared controller callers use the same original ray/interval rule.
   */
  private _pickEllipsoid(
    position: WindowPosition,
    ellipsoid: Ellipsoid,
    result?: Cartesian3
  ): Cartesian3 | undefined {
    const ray = this._getPickRay(position, this._pickRay);
    const interval = IntersectionTests.rayEllipsoid(ray, ellipsoid);
    return interval === undefined
      ? undefined
      : Ray.getPoint(ray, interval.start > 0 ? interval.start : interval.stop, result);
  }

  /**
   * @private Native frustums are created only on explicit projection changes; failure keeps the old owner.
   */
  private _setProjection(projection: CameraProjection): void {
    this.update();
    const aspectRatio = this._viewport.width / this._viewport.height;
    const candidate =
      projection.kind === 'perspective'
        ? new PerspectiveFrustum({
            fov: projection.fov,
            aspectRatio,
            near: projection.near,
            far: projection.far,
          })
        : new OrthographicFrustum({
            width: projection.width,
            aspectRatio,
            near: projection.near,
            far: projection.far,
          });
    this._publishProjection(candidate);
    this._revision++;
  }

  /**
   * @private Publish a prepared native frustum after projection/inverse generation succeeds, outside the frame path.
   */
  private _publishProjection(
    frustum: PerspectiveFrustum | OrthographicFrustum,
    viewMatrix = this._frameView.viewMatrix,
    viewport = this._viewport
  ): void {
    const prepared = this._depth.prepare({ frustum, viewMatrix, viewport });
    this._frustum = frustum;
    if (this._frameView.projectionRevision !== prepared.projectionRevision) {
      Matrix4.clone(prepared.projection, this._frameView.projection);
      Matrix4.clone(prepared.inverseProjection, this._frameView.inverseProjection);
      this._frameView.projectionRevision = prepared.projectionRevision;
      this._combinedDirty = true;
    }
    this._frameView.depthConvention = prepared.convention;
  }

  /**
   * @private Calculate original 3D HPR lazily in stable local-axis storage; getters never change the pose.
   */
  private _updateHpr(): void {
    if (!this._hprDirty) {
      return;
    }
    FixedFrameTransforms.eastNorthUpToFixedFrame(this._position, this.ellipsoid, this._localTransform);
    Matrix4.inverseTransformation(this._localTransform, this._inverseLocal);
    Matrix4.multiplyByPointAsVector(this._inverseLocal, this._direction, this._localDirection);
    Matrix4.multiplyByPointAsVector(this._inverseLocal, this._up, this._localUp);
    Cartesian3.normalize(this._localDirection, this._localDirection);
    Cartesian3.normalize(this._localUp, this._localUp);
    Cartesian3.cross(this._localDirection, this._localUp, this._localRight);
    Cartesian3.normalize(this._localRight, this._localRight);
    const vertical = CesiumMath.equalsEpsilon(Math.abs(this._localDirection.z), 1, CesiumMath.EPSILON3);
    const heading = vertical
      ? Math.atan2(this._localUp.y, this._localUp.x) - Math.PI / 2
      : Math.atan2(this._localDirection.y, this._localDirection.x) - Math.PI / 2;
    this._heading = CesiumMath.TWO_PI - CesiumMath.zeroToTwoPi(heading);
    this._pitch = Math.PI / 2 - CesiumMath.acosClamped(this._localDirection.z);
    this._roll = vertical
      ? 0
      : CesiumMath.zeroToTwoPi(Math.atan2(-this._localRight.z, this._localUp.z) + CesiumMath.TWO_PI);
    this._hprDirty = false;
  }
}
/**
 * @private Validate an explicit user-task movement amount once; internal admitted motion does not call this function.
 */
function _movementAmount(value: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError('Camera movement amount must be finite.');
  }
}
