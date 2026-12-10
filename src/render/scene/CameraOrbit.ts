// Local tilt orbit and vertical-axis constraints adapted from Cesium Camera/rotate3D (Apache-2.0).
// Frozen original and full-control-turn references: artifacts/migration/cameraTilt/reference.
import { Cartesian2, Cartesian3, Math as CesiumMath, Matrix3, Matrix4, Quaternion } from '@cesium/core';
import type { CameraControllerConfiguration } from '../../shared/protocol/CameraInputProtocol.js';
import type { Camera } from './Camera.js';

/** Internal local ENU orbit workspace, reused by ellipsoid and the two terrain tilt centers. No public Camera reference-frame API is implied. */
export class CameraOrbit {
  private readonly _transform = new Matrix4();
  private readonly _inverse = new Matrix4();
  private readonly _position = new Cartesian3();
  private readonly _direction = new Cartesian3();
  private readonly _up = new Cartesian3();
  private readonly _right = new Cartesian3();
  private readonly _worldPosition = new Cartesian3();
  private readonly _worldDirection = new Cartesian3();
  private readonly _worldUp = new Cartesian3();
  private readonly _worldRight = new Cartesian3();
  private readonly _normal = new Cartesian3();
  private readonly _axis = new Cartesian3();
  private readonly _original = new Cartesian3();
  private readonly _negativeZ = new Cartesian3(0, 0, -1);
  private readonly _quaternion = new Quaternion();
  private readonly _rotation = new Matrix3();
  private _adjustWidth = false;
  /**
   * @param camera Authoritative ECEF pose owner; every local orbit ends by publishing to this owner.
   */
  constructor(private readonly camera: Camera) {}
  /**
   * @internal
   * @param transform Actual east/north/up transform about a picked center.
   * @returns No value; borrow the current world pose into stable local storage.
   */
  begin(transform: Matrix4): void {
    Matrix4.clone(transform, this._transform);
    Matrix4.inverseTransformation(transform, this._inverse);
    Matrix4.multiplyByPoint(this._inverse, this.camera.positionWC, this._position);
    Matrix4.multiplyByPointAsVector(this._inverse, this.camera.directionWC, this._direction);
    Matrix4.multiplyByPointAsVector(this._inverse, this.camera.upWC, this._up);
    Cartesian3.cross(this._direction, this._up, this._right);
    Cartesian3.normalize(this._direction, this._direction);
    Cartesian3.normalize(this._up, this._up);
    Cartesian3.normalize(this._right, this._right);
    this._adjustWidth = this.camera.positionCartographic!.height >= 150000;
  }
  /**
   * @internal
   * @param from Original first movement point.
   * @param to Original final point.
   * @param configuration Prepared native ratios/angle cap.
   * @param constrained Whether this orbit uses local +Z.
   * @param verticalOnly Original terrain vertical orbit.
   * @param horizontalOnly Original terrain horizontal orbit.
   * @returns No value; modify only the retained local pose.
   */
  rotate(
    from: Cartesian2,
    to: Cartesian2,
    configuration: CameraControllerConfiguration,
    constrained: boolean,
    verticalOnly = false,
    horizontalOnly = false
  ): void {
    const rate = CesiumMath.clamp(Cartesian3.magnitude(this._position) - 1, 1 / 5000, 1.77);
    const phi =
      rate *
      Math.min((from.x - to.x) / this.camera.cssWidth, configuration.maximumMovementRatio) *
      Math.PI *
      2;
    let theta =
      rate * Math.min((from.y - to.y) / this.camera.cssHeight, configuration.maximumMovementRatio) * Math.PI;
    if (constrained && configuration.maximumTiltAngle !== null) {
      const tilt = Math.PI - Math.acos(this._direction.z) + theta;
      if (tilt > configuration.maximumTiltAngle) {
        theta -= tilt - configuration.maximumTiltAngle;
      }
    }
    if (!verticalOnly) {
      this._rotate(constrained ? Cartesian3.UNIT_Z : this._up, -phi);
    }
    if (!horizontalOnly) {
      this._vertical(-theta, constrained);
    }
  }
  /**
   * @internal
   * @param originalWorld Original pre-collision pose point.
   * @returns No value; preserve the native pivot radius and rotate the basis after an actual terrain correction.
   */
  correctAfterCollision(originalWorld: Cartesian3): void {
    Matrix4.multiplyByPoint(this._inverse, originalWorld, this._original);
    const squared = Cartesian3.magnitudeSquared(this._original);
    if (Cartesian3.magnitudeSquared(this._position) > squared) {
      Cartesian3.normalize(this._position, this._position);
      Cartesian3.multiplyByScalar(this._position, Math.sqrt(squared), this._position);
    }
    const angle = Cartesian3.angleBetween(this._original, this._position);
    Cartesian3.cross(this._original, this._position, this._axis);
    Cartesian3.normalize(this._axis, this._axis);
    Quaternion.fromAxisAngle(this._axis, angle, this._quaternion);
    Matrix3.fromQuaternion(this._quaternion, this._rotation);
    Matrix3.multiplyByVector(this._rotation, this._direction, this._direction);
    Matrix3.multiplyByVector(this._rotation, this._up, this._up);
    Cartesian3.cross(this._direction, this._up, this._right);
    Cartesian3.cross(this._right, this._direction, this._up);
  }
  /**
   * @internal
   * @param adjustWidth False when restoring after direct collision writes; native transform restoration itself does not adjust width.
   * @returns No value; publish one complete ECEF result without exposing a local camera to Scene consumers.
   */
  commit(adjustWidth = true): void {
    Matrix4.multiplyByPoint(this._transform, this._position, this._worldPosition);
    Matrix4.multiplyByPointAsVector(this._transform, this._direction, this._worldDirection);
    Matrix4.multiplyByPointAsVector(this._transform, this._up, this._worldUp);
    Cartesian3.cross(this._worldDirection, this._worldUp, this._worldRight);
    this.camera.poseForInput(
      this._worldPosition,
      this._worldDirection,
      this._worldUp,
      this._worldRight,
      adjustWidth && this._adjustWidth ? Cartesian3.magnitude(this._position) : undefined
    );
  }
  /**
   * @private Original Camera.rotateVertical pole tests and angle clamps; these are geometric motion semantics, not parameter revalidation.
   */
  private _vertical(angle: number, constrained: boolean): void {
    if (constrained && !Cartesian3.equalsEpsilon(this._position, Cartesian3.ZERO, CesiumMath.EPSILON2)) {
      Cartesian3.normalize(this._position, this._normal);
      const north = Cartesian3.equalsEpsilon(this._normal, Cartesian3.UNIT_Z, CesiumMath.EPSILON2);
      const south = Cartesian3.equalsEpsilon(this._normal, this._negativeZ, CesiumMath.EPSILON2);
      if (!north && !south) {
        let limit = CesiumMath.acosClamped(this._normal.z);
        if (angle > 0 && angle > limit) {
          angle = limit - CesiumMath.EPSILON4;
        }
        limit = CesiumMath.acosClamped(-this._normal.z);
        if (angle < 0 && -angle > limit) {
          angle = -limit + CesiumMath.EPSILON4;
        }
        Cartesian3.cross(Cartesian3.UNIT_Z, this._normal, this._axis);
        this._rotate(this._axis, angle);
      } else if ((north && angle < 0) || (south && angle > 0)) {
        this._rotate(this._right, angle);
      }
    } else {
      this._rotate(this._right, angle);
    }
  }
  /**
   * @private Original one-shot numeric Camera.rotate; all CPU containers remain owned by this orbit.
   */
  private _rotate(axis: Cartesian3, angle: number): void {
    Quaternion.fromAxisAngle(axis, -angle, this._quaternion);
    Matrix3.fromQuaternion(this._quaternion, this._rotation);
    Matrix3.multiplyByVector(this._rotation, this._position, this._position);
    Matrix3.multiplyByVector(this._rotation, this._direction, this._direction);
    Matrix3.multiplyByVector(this._rotation, this._up, this._up);
    Cartesian3.cross(this._direction, this._up, this._right);
    Cartesian3.cross(this._right, this._direction, this._up);
  }
}
