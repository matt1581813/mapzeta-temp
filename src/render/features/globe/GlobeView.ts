import { Cartesian3, Cartographic, Ellipsoid, EllipsoidalOccluder, OrthographicFrustum } from '@cesium/core';
import type { CullingVolume } from '@cesium/core';
import type { Camera } from '../../scene/Camera.js';
import type { TileBoundingRegion } from './TileBoundingRegion.js';

/** Prepared 3D selection view. Native projection/pose revisions replace per-tile camera snapshots and parameter recapture. */
export class GlobeView {
  frameNumber = 0;
  private readonly _cartographic = new Cartographic();
  cameraPositionCartographic: Cartographic | undefined = this._cartographic;
  cullingVolume!: CullingVolume;
  private readonly _ellipsoid: Ellipsoid;
  private readonly _occluder: EllipsoidalOccluder;
  private readonly _position = new Cartesian3();
  private readonly _direction = new Cartesian3();
  private _viewRevision = -1;
  private _projectionRevision = -1;
  private _width = 0;
  private _height = 0;
  private _pixelRatio = 0;
  private _orthographic = false;
  private _errorScale = 0;

  /**
   * @param ellipsoid Actual immutable globe geometry identity; not the main Camera's optional WGS84 inspection conversion.
   */
  constructor(ellipsoid: Ellipsoid) {
    this._ellipsoid = ellipsoid;
    this._occluder = new EllipsoidalOccluder(ellipsoid);
  }

  /**
   * Prepare one native selection ordinal and only the changed view-dependent math.
   * @param camera Authoritative Scene pose/frustum, after frame tasks.
   * @param width Physical drawing-buffer width.
   * @param height Physical drawing-buffer height.
   * @param pixelRatio Admitted drawing scale retained by the surface owner.
   * @returns No value; stable culling planes, cartographic and projection scale are consumed by all tiles.
   */
  prepare(camera: Camera, width: number, height: number, pixelRatio: number): void {
    this.frameNumber++;
    const view = camera.frameView;
    if (
      view.viewRevision === this._viewRevision &&
      view.projectionRevision === this._projectionRevision &&
      width === this._width &&
      height === this._height &&
      pixelRatio === this._pixelRatio
    ) {
      return;
    }
    Cartesian3.clone(camera.positionWC, this._position);
    Cartesian3.clone(camera.directionWC, this._direction);
    // A center pose is admitted by Camera with explicit direction/up. Native conversion has no geodetic solution there; do not retain the preceding view's height.
    this.cameraPositionCartographic = this._ellipsoid.cartesianToCartographic(
      this._position,
      this._cartographic
    );
    this._occluder.cameraPosition = this._position;
    const frustum = camera.frustum;
    this.cullingVolume = frustum.computeCullingVolume(this._position, this._direction, camera.upWC);
    this._orthographic = frustum instanceof OrthographicFrustum;
    this._errorScale =
      frustum instanceof OrthographicFrustum
        ? Math.max(width, height) /
          Math.max(frustum.width!, frustum.width! / frustum.aspectRatio!) /
          pixelRatio
        : height / frustum.sseDenominator / pixelRatio;
    this._viewRevision = view.viewRevision;
    this._projectionRevision = view.projectionRevision;
    this._width = width;
    this._height = height;
    this._pixelRatio = pixelRatio;
  }
  /**
   * @param region Prepared original geographic/OBB bounds.
   * @returns Distance in metres, including camera height and closest box face.
   */
  distance(region: TileBoundingRegion): number {
    return region.distanceToCamera(this._position, this.cameraPositionCartographic);
  }
  /**
   * @param error Level geometric error in metres.
   * @param distance Current closest distance.
   * @returns Original CSS-pixel SSE; a surface-distance zero naturally requires refinement.
   */
  screenSpaceError(error: number, distance: number): number {
    return this._orthographic ? error * this._errorScale : (error * this._errorScale) / distance;
  }
  /**
   * @param point Original mesh's scaled-space horizon point, undefined when a finite enclosing point does not exist.
   * @returns Native perspective occlusion; orthographic/underground views preserve the original skip.
   */
  horizonVisible(point: Cartesian3 | undefined): boolean {
    return (
      point === undefined ||
      this._orthographic ||
      this.cameraPositionCartographic === undefined ||
      this.cameraPositionCartographic.height < 0 ||
      this._occluder.isScaledSpacePointVisible(point)
    );
  }
  /**
   * @param center Prepared original box center.
   * @param distance Current closest tile distance.
   * @returns Original angle-weighted native load priority.
   */
  loadPriority(center: Cartesian3, distance: number): number {
    const x = center.x - this._position.x;
    const y = center.y - this._position.y;
    const z = center.z - this._position.z;
    const magnitude = Math.sqrt(x * x + y * y + z * z);
    return magnitude < 1e-5
      ? 0
      : (1 - (x * this._direction.x + y * this._direction.y + z * this._direction.z) / magnitude) * distance;
  }
}
