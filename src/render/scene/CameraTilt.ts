// 3D ellipsoid/terrain tilt and underground pivot adapted from Cesium (Apache-2.0).
// Frozen original and complete native event/control-turn evidence: artifacts/migration/cameraTilt/reference.
import {
  Cartesian2,
  Cartesian3,
  Cartographic,
  Ellipsoid,
  FixedFrameTransforms,
  IntersectionTests,
  Math as CesiumMath,
  Matrix4,
  Ray,
} from '@cesium/core';
import type { CameraControllerConfiguration } from '../../shared/protocol/CameraInputProtocol.js';
import type { Camera } from './Camera.js';
import type { CameraDrag } from './CameraDrag.js';
import { CameraOrbit } from './CameraOrbit.js';

/** Original surface-centered tilt arithmetic; input histories and inertia are owned by the shared controller. */
export class CameraTilt {
  private readonly _mouse = new Cartesian2(-1, -1);
  private readonly _center = new Cartesian3();
  private _onEllipsoid = false;
  private readonly _window = new Cartesian2();
  private readonly _ray = new Ray();
  private readonly _picked = new Cartesian3();
  private readonly _verticalCenter = new Cartesian3();
  private readonly _pickedOffset = new Cartesian3();
  private readonly _originalPosition = new Cartesian3();
  private readonly _cartographic = new Cartographic();
  private readonly _lookUp = new Cartesian3();
  private readonly _tangent = new Cartesian3();
  private readonly _radii = new Cartesian3();
  private readonly _sphere = new Ellipsoid();
  private readonly _transform = new Matrix4();
  private readonly _verticalTransform = new Matrix4();
  private readonly _orbit: CameraOrbit;
  /**
   * @param camera Authoritative ECEF pose.
   * @param ellipsoid Scene geodetic reference.
   * @param drag Shared original looking flag/look math.
   * @param configuration Admitted controller settings.
   * @param pick Actual depth/terrain query.
   * @param adjustHeight Actual controller collision action, also marking its once-per-turn completion.
   */
  constructor(
    private readonly camera: Camera,
    private readonly ellipsoid: Ellipsoid,
    private readonly drag: CameraDrag,
    private _configuration: CameraControllerConfiguration,
    private readonly pick: (point: Readonly<Cartesian2>, result: Cartesian3) => Cartesian3 | undefined,
    private readonly adjustHeight: () => void
  ) {
    this._orbit = new CameraOrbit(camera);
  }
  /**
   * @internal
   * @param configuration Newly admitted settings.
   * @returns No value; no per-frame config validation.
   */
  configure(configuration: CameraControllerConfiguration): void {
    this._configuration = configuration;
  }
  /**
   * @internal
   * @returns No value; no old pivot remains current after an explicit cancellation/surface change.
   */
  reset(): void {
    this._mouse.x = -1;
    this._onEllipsoid = false;
  }
  /**
   * @internal
   * @param start Native gesture start.
   * @param from Current movement start.
   * @param to Current movement end.
   * @param underground Actual prepared Scene classification.
   * @param groundHeight Actual available height.
   * @returns No value; reproduce the original high/low tilt and collision paths.
   */
  apply(
    start: Readonly<Cartesian2>,
    from: Cartesian2,
    to: Cartesian2,
    underground: boolean,
    groundHeight: number | undefined
  ): void {
    if (!Cartesian2.equals(start, this._mouse)) {
      this._onEllipsoid = false;
      this.drag.lookingForInput = false;
    }
    if (this.drag.lookingForInput) {
      this._look(from, to);
      return;
    }
    const height = this.ellipsoid.cartesianToCartographic(this.camera.positionWC, this._cartographic)!.height;
    if (this._onEllipsoid || height > this._configuration.minimumCollisionTerrainHeight) {
      this._onEllipsoid = true;
      this._ellipsoidTilt(start, from, to, height);
    } else {
      this._terrainTilt(start, from, to, underground, groundHeight, height);
    }
  }
  /**
   * @private Original high-altitude center ray, grazing fallback and surface ENU pivot.
   */
  private _ellipsoidTilt(
    start: Readonly<Cartesian2>,
    from: Cartesian2,
    to: Cartesian2,
    height: number
  ): void {
    const c = this._configuration;
    if (height - c.minimumZoomDistance * 0.25 - 1 < CesiumMath.EPSILON3 && to.y - from.y < 0) {
      return;
    }
    this._window.x = this.camera.cssWidth / 2;
    this._window.y = this.camera.cssHeight / 2;
    const ray = this.camera.pickRayForInput(this._window, this._ray);
    const interval = IntersectionTests.rayEllipsoid(ray, this.ellipsoid);
    if (interval !== undefined) {
      Ray.getPoint(ray, interval.start, this._picked);
    } else if (height > c.minimumTrackBallHeight) {
      const grazing = IntersectionTests.grazingAltitudeLocation(ray, this.ellipsoid);
      if (grazing === undefined) {
        return;
      }
      this.ellipsoid.cartesianToCartographic(grazing, this._cartographic)!.height = 0;
      this.ellipsoid.cartographicToCartesian(this._cartographic, this._picked);
    } else {
      this.drag.lookingForInput = true;
      this._look(from, to);
      Cartesian2.clone(start, this._mouse);
      return;
    }
    FixedFrameTransforms.eastNorthUpToFixedFrame(this._picked, this.ellipsoid, this._transform);
    this._orbit.begin(this._transform);
    this._orbit.rotate(from, to, c, true);
    this._orbit.commit();
  }
  /**
   * @private Original picked terrain pivot, separate vertical center, underground radius limit and once-per-turn collision response.
   */
  private _terrainTilt(
    start: Readonly<Cartesian2>,
    from: Cartesian2,
    to: Cartesian2,
    underground: boolean,
    groundHeight: number | undefined,
    height: number
  ): void {
    if (Cartesian2.equals(start, this._mouse)) {
      Cartesian3.clone(this._center, this._picked);
    } else {
      let ray: Ray | undefined;
      if (this.pick(start, this._picked) === undefined) {
        ray = this.camera.pickRayForInput(start, this._ray);
        const hit = IntersectionTests.rayEllipsoid(ray, this.ellipsoid);
        if (hit === undefined) {
          if (height <= this._configuration.minimumTrackBallHeight) {
            this.drag.lookingForInput = true;
            this._look(from, to);
            Cartesian2.clone(start, this._mouse);
          }
          return;
        }
        Ray.getPoint(ray, hit.start, this._picked);
      }
      if (underground) {
        ray ??= this.camera.pickRayForInput(start, this._ray);
        let distance = Cartesian3.distance(ray.origin, this._picked);
        const surfaceDistance = Math.abs((groundHeight ?? 0) - height);
        const maximum = CesiumMath.clamp(surfaceDistance * 5, 2000, 10000);
        if (distance > maximum) {
          distance = Math.max(Math.min(distance, surfaceDistance / 5), 100);
        }
        Ray.getPoint(ray, distance, this._picked);
      }
      Cartesian2.clone(start, this._mouse);
      Cartesian3.clone(this._picked, this._center);
    }
    this._window.x = this.camera.cssWidth / 2;
    this._window.y = this._mouse.y;
    const ray = this.camera.pickRayForInput(this._window, this._ray);
    const magnitude = Cartesian3.magnitude(this._picked);
    Cartesian3.fromElements(magnitude, magnitude, magnitude, this._radii);
    Ellipsoid.fromCartesian3(this._radii, this._sphere);
    const hit = IntersectionTests.rayEllipsoid(ray, this._sphere);
    const pickDistance = Cartesian3.distance(ray.origin, this._picked);
    const hitDistance =
      hit === undefined ? -1 : Cartesian3.magnitude(ray.origin) > magnitude ? hit.start : hit.stop;
    // When looking horizontally/upward at tall structures (skyscrapers/cliffs), the concentric sphere
    // intersection either misses or exits kilometers away; fall back to the picked depth along the center ray.
    if (hit !== undefined && hitDistance > 0 && hitDistance <= Math.max(pickDistance * 2.5, pickDistance + 1000)) {
      Ray.getPoint(ray, hitDistance, this._verticalCenter);
      FixedFrameTransforms.eastNorthUpToFixedFrame(this._verticalCenter, this._sphere, this._verticalTransform);
    } else {
      Cartesian3.subtract(this._picked, ray.origin, this._pickedOffset);
      const along = Cartesian3.dot(this._pickedOffset, ray.direction);
      if (along > 0) {
        Ray.getPoint(ray, along, this._verticalCenter);
      } else {
        Cartesian3.clone(this._picked, this._verticalCenter);
      }
      FixedFrameTransforms.eastNorthUpToFixedFrame(this._verticalCenter, this.ellipsoid, this._verticalTransform);
    }
    FixedFrameTransforms.eastNorthUpToFixedFrame(this._picked, this.ellipsoid, this._transform);
    Cartesian3.cross(this._verticalCenter, this.camera.positionWC, this._tangent);
    const dot = Cartesian3.dot(this.camera.rightWC, this._tangent);
    const delta = from.y - to.y;
    const constrained = !(dot < 0 && ((underground && delta < 0) || (!underground && delta > 0)));
    this._orbit.begin(this._verticalTransform);
    this._orbit.rotate(from, to, this._configuration, constrained, true, false);
    this._orbit.commit();
    this._orbit.begin(this._transform);
    this._orbit.rotate(from, to, this._configuration, constrained, false, true);
    this._orbit.commit();
    Cartesian3.clone(this.camera.positionWC, this._originalPosition);
    if (this._configuration.enableCollisionDetection) {
      this.adjustHeight();
    }
    if (!Cartesian3.equals(this.camera.positionWC, this._originalPosition)) {
      this._orbit.begin(this._verticalTransform);
      this._orbit.correctAfterCollision(this._originalPosition);
      this._orbit.commit(false);
    }
  }
  /**
   * @private Share original look3D with primary drag; unlike free Shift look, tilt fallback uses geodetic up.
   */
  private _look(from: Cartesian2, to: Cartesian2): void {
    this.ellipsoid.geodeticSurfaceNormal(this.camera.positionWC, this._lookUp);
    this.drag.lookForInput(from, to, this._lookUp);
  }
}
