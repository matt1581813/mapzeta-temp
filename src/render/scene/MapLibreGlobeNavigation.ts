// Desktop globe gestures adapted from MapLibre GL JS, Copyright (c) 2023, MapLibre contributors.
// Source: src/ui/handler/mouse.ts and src/geo/projection/globe_utils.ts. See docs/licenses/maplibre.txt.
import {
  Cartesian2,
  Cartesian3,
  Cartographic,
  Ellipsoid,
  FixedFrameTransforms,
  Math as CesiumMath,
  Matrix3,
  Matrix4,
  Quaternion,
} from '@cesium/core';
import type { CameraControllerConfiguration } from '../../shared/protocol/CameraInputProtocol.js';
import type { Camera } from './Camera.js';

/** Applies map-center gestures to the existing ECEF camera, including its current free-camera orientation. */
export class MapLibreGlobeNavigation {
  private readonly _pixel = new Cartesian2();
  private readonly _pivot = new Cartesian3();
  private readonly _location = new Cartographic();
  private readonly _frame = new Matrix4();
  private readonly _inverse = new Matrix4();
  private readonly _position = new Cartesian3();
  private readonly _direction = new Cartesian3();
  private readonly _right = new Cartesian3();
  private readonly _up = new Cartesian3();
  private readonly _rotation = new Matrix3();
  private readonly _q = new Quaternion();

  constructor(
    private readonly camera: Camera,
    private readonly ellipsoid: Ellipsoid,
    private readonly pick: (point: Readonly<Cartesian2>, result: Cartesian3) => Cartesian3 | undefined
  ) {}

  private _begin(turn: boolean): void {
    const c = this.camera;
    Cartesian2.fromElements(c.cssWidth / 2, c.cssHeight / 2, this._pixel);
    if (
      !this.pick(this._pixel, this._pivot) &&
      !c.ellipsoidForInput(this._pixel, this.ellipsoid, this._pivot)
    ) {
      // A weather camera can look above the horizon. Turn in place there; pan relative to the ground below.
      if (turn) {
        Cartesian3.clone(c.positionWC, this._pivot);
      } else {
        this.ellipsoid.scaleToGeodeticSurface(c.positionWC, this._pivot);
      }
    }
    FixedFrameTransforms.eastNorthUpToFixedFrame(this._pivot, this.ellipsoid, this._frame);
    Matrix4.inverseTransformation(this._frame, this._inverse);
    Matrix4.multiplyByPoint(this._inverse, c.positionWC, this._position);
    Matrix4.multiplyByPointAsVector(this._inverse, c.directionWC, this._direction);
    Matrix4.multiplyByPointAsVector(this._inverse, c.upWC, this._up);
    Matrix4.multiplyByPointAsVector(this._inverse, c.rightWC, this._right);
  }

  /** Move the map center in its local east/north frame while keeping range, bearing and pitch. */
  pan(from: Cartesian2, to: Cartesian2): void {
    this._begin(false);
    const center = this.ellipsoid.cartesianToCartographic(this._pivot, this._location)!;
    this.camera.pixelDimensionsForInput(Cartesian3.magnitude(this._position), this._pixel);
    const dx = (to.x - from.x) * this._pixel.x;
    const dy = (to.y - from.y) * this._pixel.y;
    const bearing = Math.atan2(-this._right.y, this._right.x);
    const radius = this.ellipsoid.maximumRadius;
    const cosLat = Math.cos(center.latitude);
    // MapLibre blends its polar speed clamp between normalized globe zoom 7 and 3.
    const zoom = Math.log2((2 * Math.PI * radius) / (512 * this._pixel.x));
    const blend = CesiumMath.clamp((7 - zoom) / 4, 0, 1);
    const maxLat = CesiumMath.toRadians(85.051129);
    const longitudeScale = (1 - blend) / Math.max(Math.cos(maxLat), cosLat) + blend / Math.max(0.5, cosLat);
    center.longitude -= ((dx * Math.cos(bearing) - dy * Math.sin(bearing)) * longitudeScale) / radius;
    center.latitude = CesiumMath.clamp(
      center.latitude + (dx * Math.sin(bearing) + dy * Math.cos(bearing)) / radius,
      Math.min(-maxLat, center.latitude),
      Math.max(maxLat, center.latitude)
    );
    this.ellipsoid.cartographicToCartesian(center, this._pivot);
    FixedFrameTransforms.eastNorthUpToFixedFrame(this._pivot, this.ellipsoid, this._frame);
    this._commit();
  }

  /** Right drag and Ctrl-left drag rotate about the viewport center, with independent bearing/pitch gates. */
  turn(from: Cartesian2, to: Cartesian2, config: CameraControllerConfiguration): void {
    this._begin(true);
    if (config.enableRotate && from.x !== to.x) {
      const y = to.y - this.camera.cssHeight / 2;
      const x0 = from.x - this.camera.cssWidth / 2;
      const x1 = to.x - this.camera.cssWidth / 2;
      const delta =
        Math.abs(from.y - this.camera.cssHeight / 2) > 100
          ? Math.atan2((x1 - x0) * y, x0 * x1 + y * y)
          : CesiumMath.toRadians((to.x - from.x) * 0.8) * (y < 0 ? -1 : 1);
      this._rotate(Cartesian3.UNIT_Z, -delta);
    }
    if (config.enableTilt && from.y !== to.y) {
      let delta = CesiumMath.toRadians((from.y - to.y) * 0.5);
      if (config.maximumTiltAngle !== null) {
        const pitch = CesiumMath.acosClamped(-this._direction.z);
        delta = CesiumMath.clamp(delta, -pitch, Math.max(0, config.maximumTiltAngle - pitch));
      }
      this._rotate(this._right, delta);
    }
    this._commit();
  }

  private _rotate(axis: Cartesian3, angle: number): void {
    Quaternion.fromAxisAngle(axis, angle, this._q);
    Matrix3.fromQuaternion(this._q, this._rotation);
    for (const v of this._vectors) {
      Matrix3.multiplyByVector(this._rotation, v, v);
    }
  }
  private readonly _vectors = [this._position, this._direction, this._up, this._right];

  private _commit(): void {
    Matrix4.multiplyByPoint(this._frame, this._position, this._position);
    Matrix4.multiplyByPointAsVector(this._frame, this._direction, this._direction);
    Matrix4.multiplyByPointAsVector(this._frame, this._up, this._up);
    Matrix4.multiplyByPointAsVector(this._frame, this._right, this._right);
    this.camera.poseForInput(this._position, this._direction, this._up, this._right);
  }
}
