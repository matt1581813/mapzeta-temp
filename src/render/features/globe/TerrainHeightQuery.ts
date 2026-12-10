// Adapted from Cesium Globe.getHeight (Apache-2.0); frozen source identity is recorded in cameraInput provenance.
import { Cartesian3, Cartographic, Ellipsoid, Math as CesiumMath, Ray, Rectangle } from '@cesium/core';
import { intersectTerrainMesh } from '../../../shared/terrain/intersectTerrainMesh.js';
import type { TerrainMeshData } from '../../../shared/terrain/TerrainMeshData.js';
import type { QuadtreeTile, TileContent } from './QuadtreeTile.js';

/** A published mesh can remain queryable in the tile cache after leaving the current draw set. */
export interface TerrainHeightContent extends TileContent {
  readonly renderedMesh: TerrainMeshData | undefined;
}

/** Existing-tree height lookup; it neither requests terrain nor pins or builds a second tile tree. */
export class TerrainHeightQuery<T extends TerrainHeightContent> {
  private readonly _ray = new Ray();
  private readonly _surface = new Cartesian3();
  private readonly _intersection = new Cartesian3();
  private readonly _cartographic = new Cartographic();
  private readonly _rotational: boolean;
  /**
   * @param roots Actual stable root identities, including cached culled tiles.
   * @param ellipsoid Prepared surface ellipsoid, whose shape does not change during this owner's lifetime.
   */
  constructor(
    private readonly roots: readonly QuadtreeTile<T>[],
    private readonly ellipsoid: Ellipsoid
  ) {
    this._rotational = CesiumMath.equalsEpsilon(ellipsoid.radii.x, ellipsoid.radii.y, CesiumMath.EPSILON15);
  }

  /**
   * @internal
   * @param position Admitted geographic point; its input height is ignored, as in Globe.getHeight.
   * @returns Real triangle height from the deepest existing published mesh, or undefined for missing terrain/a miss.
   */
  getHeight(position: Readonly<Cartographic>): number | undefined {
    let tile: QuadtreeTile<T> | undefined;
    for (const root of this.roots) {
      if (Rectangle.contains(root.rectangle, position)) {
        tile = root;
        break;
      }
    }
    if (tile === undefined) {
      return undefined;
    }
    let selected = tile;
    while (tile !== undefined) {
      tile = tile.findExistingChild(position);
      if (tile?.data?.renderedMesh !== undefined) {
        selected = tile;
      }
    }
    const mesh = selected.data?.renderedMesh;
    if (mesh === undefined) {
      return undefined;
    }
    const ellipsoid = this.ellipsoid;
    const ray = this._ray;
    const surface = Cartesian3.fromRadians(
      position.longitude,
      position.latitude,
      0,
      ellipsoid,
      this._surface
    );
    ellipsoid.geodeticSurfaceNormal(surface, ray.direction);
    if (this._rotational) {
      if (ellipsoid.getSurfaceNormalIntersectionWithZAxis(surface, 11500, ray.origin) === undefined) {
        const depth = Math.abs(Math.min(mesh.minimumHeight, -11500)) + 1;
        Cartesian3.multiplyByScalar(ray.direction, depth, this._intersection);
        Cartesian3.subtract(surface, this._intersection, ray.origin);
      }
    } else {
      // The core Z-axis method requires x=y. An already-admitted triaxial ellipsoid instead uses the exact midpoint of its normal chord: t=(p·A·n)/(n·A·n), A=diag(1/r²).
      const inverse = ellipsoid.oneOverRadiiSquared;
      const n = ray.direction;
      const t =
        (surface.x * inverse.x * n.x + surface.y * inverse.y * n.y + surface.z * inverse.z * n.z) /
        (n.x * inverse.x * n.x + n.y * inverse.y * n.y + n.z * inverse.z * n.z);
      Cartesian3.multiplyByScalar(n, t, this._intersection);
      Cartesian3.subtract(surface, this._intersection, ray.origin);
    }
    const distance = intersectTerrainMesh(ray, mesh, false);
    if (distance === undefined) {
      return undefined;
    }
    Ray.getPoint(ray, distance, this._intersection);
    return ellipsoid.cartesianToCartographic(this._intersection, this._cartographic)!.height;
  }
}
