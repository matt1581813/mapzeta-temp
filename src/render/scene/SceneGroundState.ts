import { Cartographic, Ellipsoid } from '@cesium/core';
import type { Camera } from './Camera.js';

/** Actual Scene-owned source; publication/retirement and visibility changes advance heightRevision. */
export interface SceneGroundSurface {
  readonly ellipsoid: Ellipsoid;
  readonly show: boolean;
  readonly heightRevision: number;
  /**
   * @param position Prepared geodetic point.
   * @returns Navigation height in metres on this surface, or undefined while terrain is unavailable.
   */
  getCameraCollisionHeight(position: Readonly<Cartographic>): number | undefined;
}

/** Retained ground state for input and Scene consumers. No snapshot, string key or extra tile tree is created. */
export class SceneGroundState {
  private _surface: SceneGroundSurface | undefined;
  private _ellipsoid: Ellipsoid;
  private readonly _point = new Cartographic();
  private _cartographic: Cartographic | undefined;
  private _positionRevision = -1;
  private _surfaceRevision = -1;
  private _revision = 0;
  private _height: number | undefined;
  private _underground = false;
  /**
   * @param camera Authoritative Worker pose owner; only actual position changes invalidate geographic sampling.
   */
  constructor(private readonly camera: Camera) {
    this._ellipsoid = camera.ellipsoid;
  }
  /** Ellipsoid or terrain height used by the camera controller. Missing terrain stays undefined. */
  get height(): number | undefined {
    return this._height;
  }
  /** Ellipsoid height of the current camera, undefined at the center. */
  get cameraHeight(): number | undefined {
    return this._cartographic?.height;
  }
  /** Retained geodetic point, invalidated by actual motion or surface ownership changes. */
  get cartographic(): Readonly<Cartographic> | undefined {
    return this._cartographic;
  }
  /** Original fixed-ECEF 3D behavior requires an available ground height to classify the camera as underground. */
  get underground(): boolean {
    return this._underground;
  }
  /** State preparation identity, never incremented by unchanged-frame polling. */
  get revision(): number {
    return this._revision;
  }
  /**
   * @internal
   * @param surface Installed actual surface, or undefined after removal.
   * @returns No value; invalidate only at the ownership boundary.
   */
  setSurface(surface: SceneGroundSurface | undefined): void {
    this._surface = surface;
    this._ellipsoid = surface?.ellipsoid ?? this.camera.ellipsoid;
    this._positionRevision = -1;
    this._surfaceRevision = -1;
    this._height = undefined;
    this._cartographic = undefined;
    this._underground = false;
  }
  /**
   * @internal
   * @returns No value; stable frames only compare the two producing owners' scalar revisions.
   */
  update(): void {
    const surface = this._surface;
    const positionRevision = this.camera.positionRevision;
    const surfaceRevision = surface?.heightRevision ?? 0;
    if (positionRevision === this._positionRevision && surfaceRevision === this._surfaceRevision) {
      return;
    }
    this._cartographic = this._ellipsoid.cartesianToCartographic(this.camera.positionWC, this._point);
    this._height =
      this._cartographic !== undefined && surface?.show
        ? surface.getCameraCollisionHeight(this._cartographic)
        : undefined;
    const height = this._cartographic?.height;
    this._underground = height !== undefined && this._height !== undefined && height < this._height;
    this._positionRevision = positionRevision;
    this._surfaceRevision = surfaceRevision;
    this._revision++;
  }
}
