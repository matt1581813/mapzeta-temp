import {
  BoundingSphere,
  Cartesian3,
  Cartographic,
  DeveloperError,
  Ellipsoid,
  IntersectionTests,
  OrientedBoundingBox,
  Plane,
  Ray,
  Rectangle,
} from '@cesium/core';
import { createTerrainBoundingBox } from '../../../shared/terrain/createTerrainBoundingBox.js';

// Construction/query are synchronous within one Scene Worker. These temporaries never escape or survive an await.
const cartographic = new Cartographic();
const western = new Cartesian3();
const eastern = new Cartesian3();
const westVector = new Cartesian3();
const eastWest = new Cartesian3();
const surfaceNormal = new Cartesian3();
const vector = new Cartesian3();
const plane = new Plane(Cartesian3.UNIT_X, 0);
const ray = new Ray();

/** Original 3D geographic-region distance plus conservative OBB, prepared once for this immutable tile region. */
export class TileBoundingRegion {
  readonly rectangle: Rectangle;
  readonly minimumHeight: number;
  readonly maximumHeight: number;
  readonly boundingVolume: OrientedBoundingBox;
  readonly boundingSphere: BoundingSphere;
  private readonly _southwest = new Cartesian3();
  private readonly _northeast = new Cartesian3();
  private readonly _westNormal = new Cartesian3();
  private readonly _eastNormal = new Cartesian3();
  private readonly _southNormal = new Cartesian3();
  private readonly _northNormal = new Cartesian3();
  private readonly _axes: Float64Array | undefined;
  private readonly _rotational: boolean;

  /**
   * @param options Immutable radian rectangle, optional height range=0 and ellipsoid=WGS84.
   * @throws DeveloperError for missing/invalid new bounds or native construction errors.
   */
  constructor(options: {
    readonly rectangle: Rectangle;
    readonly minimumHeight?: number;
    readonly maximumHeight?: number;
    readonly ellipsoid?: Ellipsoid;
  }) {
    if (options === undefined || !(options.rectangle instanceof Rectangle)) {
      throw new DeveloperError('A tile rectangle is required.');
    }
    const minimum = options.minimumHeight ?? 0;
    const maximum = options.maximumHeight ?? 0;
    if (!Number.isFinite(minimum) || !Number.isFinite(maximum) || maximum < minimum) {
      throw new DeveloperError('Tile height range must be finite and ordered.');
    }
    this.rectangle = Object.freeze(Rectangle.clone(options.rectangle));
    this.minimumHeight = minimum;
    this.maximumHeight = maximum;
    const ellipsoid = options.ellipsoid ?? Ellipsoid.WGS84;
    this._rotational = ellipsoid.radii.x === ellipsoid.radii.y;
    if (this._rotational) {
      this._computePlanes(ellipsoid);
    }
    // Codex, 2026-10-28: the CPU fill producer shares these exact bounds without importing the Scene layer.
    this.boundingVolume = createTerrainBoundingBox(this.rectangle, minimum, maximum, ellipsoid);
    this.boundingSphere = BoundingSphere.fromOrientedBoundingBox(this.boundingVolume);
    const a = this.boundingVolume.halfAxes;
    const u = Math.sqrt(a[0]! * a[0]! + a[1]! * a[1]! + a[2]! * a[2]!);
    const v = Math.sqrt(a[3]! * a[3]! + a[4]! * a[4]! + a[5]! * a[5]!);
    const w = Math.sqrt(a[6]! * a[6]! + a[7]! * a[7]! + a[8]! * a[8]!);
    // Zero-area/degenerate boxes are real original test cases. Their native algorithm constructs missing axes; ordinary boxes prepare fixed axes once.
    this._axes =
      u > 0 && v > 0 && w > 0
        ? new Float64Array([
            a[0]! / u,
            a[1]! / u,
            a[2]! / u,
            u,
            a[3]! / v,
            a[4]! / v,
            a[5]! / v,
            v,
            a[6]! / w,
            a[7]! / w,
            a[8]! / w,
            w,
          ])
        : undefined;
  }

  /**
   * @internal
   * @param positionWC Prepared camera ECEF position.
   * @param positionCartographic Prepared camera geodetic position.
   * @returns Native closest conservative distance in metres; no frame snapshots or parameter recapture.
   */
  distanceToCamera(
    positionWC: Readonly<Cartesian3>,
    positionCartographic: Readonly<Cartographic> | undefined
  ): number {
    let squared = 0;
    // The original geographic-plane distance assumes a surface of revolution and a defined geodetic pose. Other already-valid inputs use their conservative box distance.
    if (this._rotational && positionCartographic !== undefined) {
      if (!Rectangle.contains(this.rectangle, positionCartographic)) {
        Cartesian3.subtract(positionWC, this._southwest, vector);
        const west = Cartesian3.dot(vector, this._westNormal);
        const south = Cartesian3.dot(vector, this._southNormal);
        Cartesian3.subtract(positionWC, this._northeast, vector);
        const east = Cartesian3.dot(vector, this._eastNormal);
        const north = Cartesian3.dot(vector, this._northNormal);
        if (west > 0) {
          squared += west * west;
        } else if (east > 0) {
          squared += east * east;
        }
        if (south > 0) {
          squared += south * south;
        } else if (north > 0) {
          squared += north * north;
        }
      }
      const height = positionCartographic.height;
      if (height > this.maximumHeight) {
        const above = height - this.maximumHeight;
        squared += above * above;
      } else if (height < this.minimumHeight) {
        const below = this.minimumHeight - height;
        squared += below * below;
      }
    }
    let boxSquared = 0;
    if (this._axes === undefined) {
      boxSquared = this.boundingVolume.distanceSquaredTo(positionWC);
    } else {
      const a = this._axes;
      const c = this.boundingVolume.center;
      const x = positionWC.x - c.x;
      const y = positionWC.y - c.y;
      const z = positionWC.z - c.z;
      for (let i = 0; i < 12; i += 4) {
        const projected = x * a[i]! + y * a[i + 1]! + z * a[i + 2]!;
        const half = a[i + 3]!;
        if (projected < -half) {
          const d = projected + half;
          boxSquared += d * d;
        } else if (projected > half) {
          const d = projected - half;
          boxSquared += d * d;
        }
      }
    }
    return Math.max(Math.sqrt(squared), Math.sqrt(boxSquared));
  }
  /**
   * @internal
   * @param input Prepared culling plane.
   * @returns Native OBB intersection category.
   */
  intersectPlane(input: Plane): number {
    return this.boundingVolume.intersectPlane(input);
  }

  /**
   * @private Preserve original corner/edge-plane construction, including hemisphere curvature and zero-width rectangles.
   */
  private _computePlanes(ellipsoid: Ellipsoid): void {
    const r = this.rectangle;
    ellipsoid.cartographicToCartesian(Rectangle.southwest(r, cartographic), this._southwest);
    ellipsoid.cartographicToCartesian(Rectangle.northeast(r, cartographic), this._northeast);
    cartographic.longitude = r.west;
    cartographic.latitude = (r.south + r.north) * 0.5;
    cartographic.height = 0;
    ellipsoid.cartographicToCartesian(cartographic, western);
    Cartesian3.cross(western, Cartesian3.UNIT_Z, vector);
    Cartesian3.normalize(vector, this._westNormal);
    cartographic.longitude = r.east;
    ellipsoid.cartographicToCartesian(cartographic, eastern);
    Cartesian3.cross(Cartesian3.UNIT_Z, eastern, vector);
    Cartesian3.normalize(vector, this._eastNormal);
    Cartesian3.subtract(western, eastern, westVector);
    if (Cartesian3.magnitude(westVector) === 0) {
      Cartesian3.clone(this._westNormal, westVector);
    }
    Cartesian3.normalize(westVector, eastWest);
    if (r.south > 0) {
      cartographic.longitude = (r.west + r.east) * 0.5;
      cartographic.latitude = r.south;
      ellipsoid.cartographicToCartesian(cartographic, ray.origin);
      Cartesian3.clone(eastWest, ray.direction);
      Plane.fromPointNormal(this._southwest, this._westNormal, plane);
      IntersectionTests.rayPlane(ray, plane, this._southwest);
      ellipsoid.geodeticSurfaceNormal(ray.origin, surfaceNormal);
    } else {
      ellipsoid.geodeticSurfaceNormalCartographic(Rectangle.southeast(r, cartographic), surfaceNormal);
    }
    Cartesian3.cross(surfaceNormal, westVector, vector);
    Cartesian3.normalize(vector, this._southNormal);
    if (r.north < 0) {
      cartographic.longitude = (r.west + r.east) * 0.5;
      cartographic.latitude = r.north;
      cartographic.height = 0;
      ellipsoid.cartographicToCartesian(cartographic, ray.origin);
      Cartesian3.negate(eastWest, ray.direction);
      Plane.fromPointNormal(this._northeast, this._eastNormal, plane);
      IntersectionTests.rayPlane(ray, plane, this._northeast);
      ellipsoid.geodeticSurfaceNormal(ray.origin, surfaceNormal);
    } else {
      ellipsoid.geodeticSurfaceNormalCartographic(Rectangle.northwest(r, cartographic), surfaceNormal);
    }
    Cartesian3.cross(westVector, surfaceNormal, vector);
    Cartesian3.normalize(vector, this._northNormal);
  }
}
