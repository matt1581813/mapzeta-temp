import {
  Cartesian2,
  Cartesian3,
  Cartographic,
  Ellipsoid,
  Rectangle,
  WebMercatorProjection,
} from '@cesium/core';
import type { TilingScheme } from './TilingScheme.js';
import type { TilingSchemeDescriptor } from './TilingSchemeDescriptor.js';

/** EPSG:3857 tiling adapted from the frozen Cesium WebMercatorTilingScheme (Apache-2.0). */
export class WebMercatorTilingScheme implements TilingScheme {
  readonly ellipsoid: Ellipsoid;
  readonly rectangle: Rectangle;
  readonly projection: WebMercatorProjection;
  private readonly _rootX: number;
  private readonly _rootY: number;
  private readonly _southwest: Cartesian2;
  private readonly _northeast: Cartesian2;
  private readonly _sw = new Cartesian3();
  private readonly _ne = new Cartesian3();
  private readonly _cartographic = new Cartographic();
  /** Immutable exact native extent, avoiding projection round-trip loss when this source crosses a Worker boundary. */
  readonly configuration: TilingSchemeDescriptor;

  /**
   * @param options Ellipsoid, positive root counts (default 1×1), and optional paired native metre corners.
   * @throws TypeError for invalid new dimensions or an incomplete corner pair. Modification: Codex, 2026-11-10; retain exact native source bounds for cross-Worker reconstruction.
   */
  constructor(
    options: {
      readonly ellipsoid?: Ellipsoid;
      readonly numberOfLevelZeroTilesX?: number;
      readonly numberOfLevelZeroTilesY?: number;
      readonly rectangleSouthwestInMeters?: Cartesian2;
      readonly rectangleNortheastInMeters?: Cartesian2;
    } = {}
  ) {
    this.ellipsoid = options.ellipsoid ?? Ellipsoid.WGS84;
    this.projection = new WebMercatorProjection(this.ellipsoid);
    this._rootX = options.numberOfLevelZeroTilesX ?? 1;
    this._rootY = options.numberOfLevelZeroTilesY ?? 1;
    if (
      !Number.isSafeInteger(this._rootX) ||
      this._rootX < 1 ||
      !Number.isSafeInteger(this._rootY) ||
      this._rootY < 1
    ) {
      throw new TypeError('Mercator root counts must be positive integers.');
    }
    const extent = this.ellipsoid.maximumRadius * Math.PI;
    if (
      (options.rectangleSouthwestInMeters === undefined) !==
      (options.rectangleNortheastInMeters === undefined)
    ) {
      throw new TypeError('Mercator native rectangle requires both southwest and northeast corners.');
    }
    if (
      options.rectangleSouthwestInMeters !== undefined &&
      options.rectangleNortheastInMeters !== undefined
    ) {
      this._southwest = Cartesian2.clone(options.rectangleSouthwestInMeters);
      this._northeast = Cartesian2.clone(options.rectangleNortheastInMeters);
    } else {
      this._southwest = new Cartesian2(-extent, -extent);
      this._northeast = new Cartesian2(extent, extent);
    }
    if (
      !Number.isFinite(this._southwest.x) ||
      !Number.isFinite(this._southwest.y) ||
      !Number.isFinite(this._northeast.x) ||
      !Number.isFinite(this._northeast.y) ||
      this._northeast.x <= this._southwest.x ||
      this._northeast.y <= this._southwest.y
    ) {
      throw new TypeError('Mercator metre rectangle must have finite positive extent.');
    }
    const sw = this.projection.unproject(new Cartesian3(this._southwest.x, this._southwest.y, 0));
    const ne = this.projection.unproject(new Cartesian3(this._northeast.x, this._northeast.y, 0));
    this.rectangle = Object.freeze(new Rectangle(sw.longitude, sw.latitude, ne.longitude, ne.latitude));
    const r = this.ellipsoid.radii;
    this.configuration = Object.freeze({
      kind: 'web-mercator',
      radii: Object.freeze([r.x, r.y, r.z]) as readonly [number, number, number],
      numberOfLevelZeroTilesX: this._rootX,
      numberOfLevelZeroTilesY: this._rootY,
      rectangleSouthwestInMeters: Object.freeze([this._southwest.x, this._southwest.y]) as readonly [
        number,
        number,
      ],
      rectangleNortheastInMeters: Object.freeze([this._northeast.x, this._northeast.y]) as readonly [
        number,
        number,
      ],
    });
  }
  /**
   * @internal
   * @param level Admitted tile depth.
   * @returns Horizontal tile count without signed bit shifts.
   */
  getNumberOfXTilesAtLevel(level: number): number {
    return this._rootX * 2 ** level;
  }
  /**
   * @internal
   * @param level Admitted tile depth.
   * @returns Vertical tile count.
   */
  getNumberOfYTilesAtLevel(level: number): number {
    return this._rootY * 2 ** level;
  }
  /**
   * @internal
   * @param rectangle Radian input.
   * @param result Optional reusable native output.
   * @returns Projected metre rectangle, including input/output aliasing.
   */
  rectangleToNativeRectangle(rectangle: Rectangle, result = new Rectangle()): Rectangle {
    this.projection.project(Rectangle.southwest(rectangle, this._cartographic), this._sw);
    this.projection.project(Rectangle.northeast(rectangle, this._cartographic), this._ne);
    result.west = this._sw.x;
    result.south = this._sw.y;
    result.east = this._ne.x;
    result.north = this._ne.y;
    return result;
  }
  /**
   * @internal
   * @param x Horizontal index.
   * @param y North-to-south index.
   * @param level Tile depth.
   * @param result Reusable output.
   * @returns Tile extent in metres.
   */
  tileXYToNativeRectangle(x: number, y: number, level: number, result = new Rectangle()): Rectangle {
    const width = (this._northeast.x - this._southwest.x) / this.getNumberOfXTilesAtLevel(level);
    const height = (this._northeast.y - this._southwest.y) / this.getNumberOfYTilesAtLevel(level);
    result.west = this._southwest.x + x * width;
    result.east = this._southwest.x + (x + 1) * width;
    result.north = this._northeast.y - y * height;
    result.south = this._northeast.y - (y + 1) * height;
    return result;
  }
  /**
   * @internal
   * @param x Horizontal index.
   * @param y North-to-south index.
   * @param level Tile depth.
   * @param result Reusable output.
   * @returns Geodetic radians.
   */
  tileXYToRectangle(x: number, y: number, level: number, result = new Rectangle()): Rectangle {
    this.tileXYToNativeRectangle(x, y, level, result);
    Cartesian3.fromElements(result.west, result.south, 0, this._sw);
    Cartesian3.fromElements(result.east, result.north, 0, this._ne);
    this.projection.unproject(this._sw, this._cartographic);
    result.west = this._cartographic.longitude;
    result.south = this._cartographic.latitude;
    this.projection.unproject(this._ne, this._cartographic);
    result.east = this._cartographic.longitude;
    result.north = this._cartographic.latitude;
    return result;
  }
  /**
   * @internal
   * @param position Geodetic point.
   * @param level Tile depth.
   * @param result Reusable output.
   * @returns Containing tile, or undefined outside the projected region.
   */
  positionToTileXY(position: Cartographic, level: number, result?: Cartesian2): Cartesian2 | undefined {
    if (!Rectangle.contains(this.rectangle, position)) {
      return undefined;
    }
    const nx = this.getNumberOfXTilesAtLevel(level);
    const ny = this.getNumberOfYTilesAtLevel(level);
    const p = this.projection.project(position, this._sw);
    const output = result ?? new Cartesian2();
    output.x = Math.min(
      nx - 1,
      Math.trunc((p.x - this._southwest.x) / ((this._northeast.x - this._southwest.x) / nx)) + 0
    );
    output.y = Math.min(
      ny - 1,
      Math.trunc((this._northeast.y - p.y) / ((this._northeast.y - this._southwest.y) / ny)) + 0
    );
    return output;
  }
}
