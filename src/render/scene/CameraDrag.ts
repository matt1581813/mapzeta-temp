// Fixed-ECEF spin3D/pan3D/rotate3D/look3D/strafe adapted from Cesium (Apache-2.0).
// Frozen source, original specs and independent numerical cases: artifacts/migration/cameraDrag/reference.
import {
  Cartesian2,
  Cartesian3,
  Cartographic,
  Ellipsoid,
  IntersectionTests,
  Math as CesiumMath,
  OrthographicFrustum,
  Plane,
  Ray,
} from '@cesium/core';
import type { CameraControllerConfiguration } from '../../shared/protocol/CameraInputProtocol.js';
import type { Camera } from './Camera.js';

type PickPosition = (position: Readonly<Cartesian2>, result: Cartesian3) => Cartesian3 | undefined;

/** Original primary-drag navigation arithmetic; gesture ownership is shared with other inputs through CameraGestureState. */
export class CameraDrag {
  private readonly _start = new Cartesian2();
  private _mode: 'pan' | 'rotate' | 'strafe' = 'pan';
  private _looking = false;
  private _underground = false;
  private _groundHeight: number | undefined;
  private readonly _rotateMouse = new Cartesian2(-1, -1);
  private readonly _rotateStart = new Cartesian3();
  private readonly _panEllipsoid = new Ellipsoid();
  private readonly _radii = new Cartesian3();
  private readonly _cartographic = new Cartographic();
  private readonly _lookUp = new Cartesian3();
  private readonly _normal = new Cartesian3();
  private readonly _mousePoint = new Cartesian3();
  private readonly _ray = new Ray();
  private readonly _strafeStart = new Cartesian3();
  private readonly _strafeEnd = new Cartesian2();
  private readonly _strafeRay = new Ray();
  private readonly _plane = new Plane(Cartesian3.UNIT_X, 0);
  private readonly _intersection = new Cartesian3();
  private readonly _position = new Cartesian3();
  private readonly _direction = new Cartesian3();
  private readonly _panLastMouse = new Cartesian2();
  private readonly _panLastWorld = new Cartesian3();
  private readonly _p0 = new Cartesian3();
  private readonly _p1 = new Cartesian3();
  private readonly _a = new Cartesian3();
  private readonly _b = new Cartesian3();
  private readonly _axis = new Cartesian3();
  private readonly _pixels = new Cartesian2();
  private readonly _rightMove = new Cartesian3();
  private readonly _upMove = new Cartesian3();
  private readonly _forwardMove = new Cartesian3();
  private readonly _lookFrom = new Cartesian2();
  private readonly _lookTo = new Cartesian2();
  private readonly _lookRay0 = new Ray();
  private readonly _lookRay1 = new Ray();
  private readonly _negativeAxis = new Cartesian3();
  private readonly _tangent = new Cartesian3();
  private readonly _radius: number;
  private readonly _rotateFactor: number;

  /**
   * @param camera Actual pose.
   * @param ellipsoid Immutable Scene geodetic reference.
   * @param configuration Admitted full config.
   * @param hasSurface Actual globe ownership.
   * @param pick Actual nearest depth/terrain query.
   */
  constructor(
    private readonly camera: Camera,
    private readonly ellipsoid: Ellipsoid,
    private _configuration: CameraControllerConfiguration,
    private _hasSurface: boolean,
    private readonly pick: PickPosition
  ) {
    this._radius = ellipsoid.maximumRadius;
    this._rotateFactor = 1 / this._radius;
  }
  /**
   * @internal
   * @param configuration Newly admitted configuration.
   * @returns No value; the shared gesture owner applies capability changes once.
   */
  configure(configuration: CameraControllerConfiguration): void {
    this._configuration = configuration;
  }
  /**
   * @internal
   * @param present Actual new surface ownership after the controller has cancelled old work.
   * @returns No value.
   */
  setSurface(present: boolean): void {
    this._hasSurface = present;
  }
  /**
   * @internal
   * @returns No value; cancelled input cannot preserve a live pointer or old navigation anchor.
   */
  reset(): void {
    this._rotateMouse.x = -1;
  }
  /**
   * @internal
   * @param start Original stored gesture start.
   * @param from Current movement start.
   * @param to Movement end.
   * @param inertia Whether this is the native inertial half-movement.
   * @param underground Prepared Scene state.
   * @param groundHeight Actual available height.
   * @returns No value; consume already prepared state without rebuilding an input object.
   */
  apply(
    start: Readonly<Cartesian2>,
    from: Cartesian2,
    to: Cartesian2,
    inertia: boolean,
    underground: boolean,
    groundHeight: number | undefined
  ): void {
    Cartesian2.clone(start, this._start);
    this._underground = underground;
    this._groundHeight = groundHeight;
    this._spin(from, to, inertia);
  }
  /** Original spin/tilt share the looking flag while retaining their independent gesture centers. */
  get lookingForInput(): boolean {
    return this._looking;
  }
  set lookingForInput(value: boolean) {
    this._looking = value;
  }
  /**
   * @internal
   * @param from Actual look start.
   * @param to Actual end.
   * @param axis Original geodetic axis for spin/tilt fallback; omitted for free Shift look.
   * @returns No value; callers keep their own gesture/inertia state.
   */
  lookForInput(from: Cartesian2, to: Cartesian2, axis?: Cartesian3): void {
    this._look(from, to, axis);
  }

  /**
   * @private Original primary 3D drag routing; this Camera exposes neither tracking transforms nor a constrained-axis API.
   */
  private _spin(from: Cartesian2, to: Cartesian2, inertia: boolean): void {
    const camera = this.camera;
    const ellipsoid = this.ellipsoid;
    ellipsoid.geodeticSurfaceNormal(camera.positionWC, this._lookUp);
    if (Cartesian2.equals(this._start, this._rotateMouse)) {
      if (this._looking) {
        this._look(from, to, this._lookUp);
      } else if (this._mode === 'rotate') {
        this._rotate(from, to);
      } else if (this._mode === 'strafe') {
        this._strafeEnd.x += to.x - from.x;
        this._strafeEnd.y += to.y - from.y;
        this._strafe(this._strafeEnd);
      } else {
        const magnitude = Cartesian3.magnitude(this._rotateStart);
        if (Cartesian3.magnitude(camera.positionWC) < magnitude) {
          return;
        }
        this._radii.x = this._radii.y = this._radii.z = magnitude;
        Ellipsoid.fromCartesian3(this._radii, this._panEllipsoid);
        this._pan(from, to, this._panEllipsoid, inertia);
      }
      return;
    }
    this._mode = 'pan';
    this._looking = false;
    const height = ellipsoid.cartesianToCartographic(camera.positionWC, this._cartographic)!.height;
    if (this._hasSurface && height < this._configuration.minimumPickingTerrainHeight) {
      const point = this.pick(from, this._mousePoint);
      if (point !== undefined) {
        const ray = camera.pickRayForInput(from, this._ray);
        let strafing = this._underground;
        if (strafing) {
          let distance = Cartesian3.distance(ray.origin, point);
          if (distance > 10000) {
            distance = Math.abs((this._groundHeight ?? 0) - height);
          }
          Ray.getPoint(ray, distance, point);
        } else {
          ellipsoid.geodeticSurfaceNormal(point, this._normal);
          strafing =
            Math.abs(Cartesian3.dot(ray.direction, this._normal)) < 0.05 ||
            Cartesian3.magnitude(camera.positionWC) < Cartesian3.magnitude(point);
        }
        if (strafing) {
          Cartesian2.clone(this._start, this._strafeEnd);
          Cartesian3.clone(point, this._strafeStart);
          this._mode = 'strafe';
          this._strafe(to);
        } else {
          const magnitude = Cartesian3.magnitude(point);
          this._radii.x = this._radii.y = this._radii.z = magnitude;
          Ellipsoid.fromCartesian3(this._radii, this._panEllipsoid);
          this._pan(from, to, this._panEllipsoid, inertia);
          Cartesian3.clone(point, this._rotateStart);
        }
      } else {
        this._looking = true;
        this._look(from, to, this._lookUp);
      }
    } else if (camera.ellipsoidForInput(from, ellipsoid, this._mousePoint) !== undefined) {
      this._pan(from, to, ellipsoid, inertia);
      Cartesian3.clone(this._mousePoint, this._rotateStart);
    } else if (height > this._configuration.minimumTrackBallHeight) {
      this._mode = 'rotate';
      this._rotate(from, to);
    } else {
      this._looking = true;
      this._look(from, to, this._lookUp);
    }
    Cartesian2.clone(this._start, this._rotateMouse);
  }
  /**
   * @private Original tangent-plane translation. Direct strafe changes no orthographic width; its next real zoom/setView owns that adjustment.
   */
  private _strafe(end: Cartesian2): void {
    const camera = this.camera;
    const ray = camera.pickRayForInput(end, this._strafeRay);
    Plane.fromPointNormal(this._strafeStart, camera.directionWC, this._plane);
    if (IntersectionTests.rayPlane(ray, this._plane, this._intersection) === undefined) {
      return;
    }
    Cartesian3.subtract(this._strafeStart, this._intersection, this._direction);
    Cartesian3.add(camera.positionWC, this._direction, this._position);
    camera.positionForInput(this._position, false);
  }
  /**
   * @private Original unconstrained trackball rate and one-sided movement-ratio clamp.
   */
  private _rotate(from: Cartesian2, to: Cartesian2): void {
    const camera = this.camera;
    const rate = CesiumMath.clamp(
      this._rotateFactor * (Cartesian3.magnitude(camera.positionWC) - this._radius),
      1 / 5000,
      1.77
    );
    const maximum = this._configuration.maximumMovementRatio;
    const phi = rate * Math.min((from.x - to.x) / camera.cssWidth, maximum) * Math.PI * 2;
    const theta = rate * Math.min((from.y - to.y) / camera.cssHeight, maximum) * Math.PI;
    camera.rotateForInput(camera.upWC, -phi);
    camera.rotateForInput(camera.rightWC, -theta);
  }
  /**
   * @private Original pan on the picked-radius sphere or mathematical ellipsoid; all points remain world ECEF under the admitted identity transform.
   */
  private _pan(from: Cartesian2, to: Cartesian2, ellipsoid: Ellipsoid, inertia: boolean): void {
    const camera = this.camera;
    const height = ellipsoid.cartesianToCartographic(camera.positionWC, this._cartographic)!.height;
    let p0: Cartesian3 | undefined;
    let p1: Cartesian3 | undefined;
    if (!inertia && height < this._configuration.minimumPickingTerrainHeight) {
      p0 = Cartesian3.clone(this._panLastWorld, this._p0);
      if (!this._hasSurface && !Cartesian2.equalsEpsilon(from, this._panLastMouse)) {
        p0 = this.pick(from, this._p0);
      }
      if (!this._hasSurface && p0 !== undefined) {
        Cartesian3.subtract(p0, camera.positionWC, this._a);
        Cartesian3.multiplyByScalar(camera.directionWC, Cartesian3.dot(camera.directionWC, this._a), this._a);
        camera.pixelDimensionsForInput(Cartesian3.magnitude(this._a), this._pixels);
        const dx = to.x - from.x;
        const dy = to.y - from.y;
        Cartesian3.multiplyByScalar(camera.rightWC, dx * this._pixels.x, this._rightMove);
        Cartesian3.normalize(camera.positionWC, this._normal);
        const end = camera.pickRayForInput(to, this._ray).direction;
        Cartesian3.subtract(end, Cartesian3.projectVector(end, camera.rightWC, this._b), this._b);
        const angle = Cartesian3.angleBetween(this._b, camera.directionWC);
        const forward = camera.frustum instanceof OrthographicFrustum ? 1 : Math.max(Math.tan(angle), 0.1);
        const dot = Math.abs(Cartesian3.dot(camera.directionWC, this._normal));
        const magnitude = ((-dy * this._pixels.y * 2) / Math.sqrt(forward)) * (1 - dot);
        Cartesian3.multiplyByScalar(end, magnitude, this._forwardMove);
        const upDot = Math.abs(Cartesian3.dot(camera.upWC, this._normal));
        Cartesian3.multiplyByScalar(camera.upWC, -dy * (1 - upDot) * this._pixels.y, this._upMove);
        p1 = Cartesian3.add(p0, this._rightMove, this._p1);
        Cartesian3.add(p1, this._forwardMove, p1);
        Cartesian3.add(p1, this._upMove, p1);
        Cartesian3.clone(p1, this._panLastWorld);
        Cartesian2.clone(to, this._panLastMouse);
      }
    }
    if (p0 === undefined || p1 === undefined) {
      p0 = camera.ellipsoidForInput(from, ellipsoid, this._p0);
      p1 = camera.ellipsoidForInput(to, ellipsoid, this._p1);
    }
    if (p0 === undefined || p1 === undefined) {
      this._mode = 'rotate';
      this._rotate(from, to);
      return;
    }
    Cartesian3.normalize(p0, p0);
    Cartesian3.normalize(p1, p1);
    const dot = Cartesian3.dot(p0, p1);
    // Avoid Float64 1 - cos(theta) catastrophic cancellation near theta -> 0 (which dropped <10cm / <6px drags on Earth).
    Cartesian3.subtract(p1, p0, this._b);
    Cartesian3.cross(p0, this._b, this._axis);
    const sinAngle = Cartesian3.magnitude(this._axis);
    if (sinAngle > CesiumMath.EPSILON14) {
      camera.rotateForInput(this._axis, Math.atan2(sinAngle, dot));
    }
  }
  /**
   * @private Original horizon-look axes and pole constraints. No new guessed clamping epsilon is introduced.
   */
  private _look(from: Cartesian2, to: Cartesian2, axis?: Cartesian3): void {
    const camera = this.camera;
    this._lookFrom.x = from.x;
    this._lookFrom.y = 0;
    this._lookTo.x = to.x;
    this._lookTo.y = 0;
    let angle = this._lookAngle();
    angle = from.x > to.x ? -angle : angle;
    camera.lookForInput(axis ?? camera.upWC, -angle);
    this._lookFrom.x = 0;
    this._lookFrom.y = from.y;
    this._lookTo.x = 0;
    this._lookTo.y = to.y;
    angle = this._lookAngle();
    angle = from.y > to.y ? -angle : angle;
    if (axis === undefined) {
      camera.lookForInput(camera.rightWC, -angle);
      return;
    }
    Cartesian3.negate(axis, this._negativeAxis);
    const direction = camera.directionWC;
    const north = Cartesian3.equalsEpsilon(direction, axis, CesiumMath.EPSILON2);
    const south = Cartesian3.equalsEpsilon(direction, this._negativeAxis, CesiumMath.EPSILON2);
    if (!north && !south) {
      let limit = CesiumMath.acosClamped(Cartesian3.dot(direction, axis));
      if (angle > 0 && angle > limit) {
        angle = limit - CesiumMath.EPSILON4;
      }
      limit = CesiumMath.acosClamped(Cartesian3.dot(direction, this._negativeAxis));
      if (angle < 0 && -angle > limit) {
        angle = -limit + CesiumMath.EPSILON4;
      }
      Cartesian3.cross(axis, direction, this._tangent);
      camera.lookForInput(this._tangent, angle);
    } else if ((north && angle < 0) || (south && angle > 0)) {
      camera.lookForInput(camera.rightWC, -angle);
    }
  }
  /**
   * @private Shared horizontal/vertical native look-ray angle, including orthographic origin semantics.
   */
  private _lookAngle(): number {
    const camera = this.camera;
    const ray0 = camera.pickRayForInput(this._lookFrom, this._lookRay0);
    const ray1 = camera.pickRayForInput(this._lookTo, this._lookRay1);
    let a = ray0.direction;
    let b = ray1.direction;
    if (camera.frustum instanceof OrthographicFrustum) {
      a = ray0.origin;
      b = ray1.origin;
      Cartesian3.add(camera.directionWC, a, a);
      Cartesian3.add(camera.directionWC, b, b);
      Cartesian3.subtract(a, camera.positionWC, a);
      Cartesian3.subtract(b, camera.positionWC, b);
      Cartesian3.normalize(a, a);
      Cartesian3.normalize(b, b);
    }
    const dot = Cartesian3.dot(a, b);
    Cartesian3.subtract(b, a, this._b);
    Cartesian3.cross(a, this._b, this._axis);
    return Math.atan2(Cartesian3.magnitude(this._axis), dot);
  }
}
