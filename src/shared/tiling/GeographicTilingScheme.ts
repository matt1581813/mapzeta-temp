import { Cartesian2, Cartographic, Ellipsoid, GeographicProjection, Rectangle } from '@cesium/core';
import type { TilingScheme } from './TilingScheme.js';
import type { TilingSchemeDescriptor } from './TilingSchemeDescriptor.js';

/** Engine-owned geographic tiling. Algorithms follow the frozen Cesium GeographicTilingScheme; radians internally, degrees natively. */
export class GeographicTilingScheme implements TilingScheme {
  readonly ellipsoid: Ellipsoid;
  readonly rectangle: Rectangle;
  readonly projection: GeographicProjection;
  private readonly _rootX: number;
  private readonly _rootY: number;
  /** Immutable source identity captured once, including custom geographic bounds and root counts. */
  readonly configuration: TilingSchemeDescriptor;

  /**
   * @param options Optional ellipsoid/region and root counts, default WGS84/global/2×1.
   * @throws TypeError for invalid new root/region configuration. Modification: Codex, 2026-11-10; retain one immutable complete descriptor for source transfer.
   */
  constructor(
    options: {
      readonly ellipsoid?: Ellipsoid;
      readonly rectangle?: Rectangle;
      readonly numberOfLevelZeroTilesX?: number;
      readonly numberOfLevelZeroTilesY?: number;
    } = {}
  ) {
    const x = options.numberOfLevelZeroTilesX ?? 2;
    const y = options.numberOfLevelZeroTilesY ?? 1;
    const rectangle = options.rectangle ?? Rectangle.MAX_VALUE;
    if (!Number.isSafeInteger(x) || x < 1 || !Number.isSafeInteger(y) || y < 1) {
      throw new TypeError('Geographic root tile counts must be positive integers.');
    }
    if (
      !(rectangle instanceof Rectangle) ||
      !Number.isFinite(rectangle.west) ||
      !Number.isFinite(rectangle.east) ||
      !Number.isFinite(rectangle.south) ||
      !Number.isFinite(rectangle.north) ||
      Math.abs(rectangle.west) > Math.PI ||
      Math.abs(rectangle.east) > Math.PI ||
      Math.abs(rectangle.south) > Math.PI / 2 ||
      Math.abs(rectangle.north) > Math.PI / 2 ||
      rectangle.width <= 0 ||
      rectangle.height <= 0
    ) {
      throw new TypeError('Geographic rectangle must have valid radian coordinates and positive area.');
    }
    this._rootX = x;
    this._rootY = y;
    this.ellipsoid = options.ellipsoid ?? Ellipsoid.WGS84;
    this.projection = new GeographicProjection(this.ellipsoid);
    this.rectangle = Object.freeze(Rectangle.clone(rectangle));
    const r = this.ellipsoid.radii;
    this.configuration = Object.freeze({
      kind: 'geographic',
      radii: Object.freeze([r.x, r.y, r.z]) as readonly [number, number, number],
      numberOfLevelZeroTilesX: x,
      numberOfLevelZeroTilesY: y,
      rectangle: Object.freeze([
        rectangle.west,
        rectangle.south,
        rectangle.east,
        rectangle.north,
      ]) as readonly [number, number, number, number],
    });
  }
  /**
   * @internal
   * @param level Admitted quadtree depth.
   * @returns Number of horizontal tiles, without 32-bit shift truncation.
   */
  getNumberOfXTilesAtLevel(level: number): number {
    return this._rootX * 2 ** level;
  }
  /**
   * @internal
   * @param level Admitted quadtree depth.
   * @returns Number of vertical tiles.
   */
  getNumberOfYTilesAtLevel(level: number): number {
    return this._rootY * 2 ** level;
  }
  /**
   * @internal
   * @param x Admitted horizontal index.
   * @param y Admitted north-to-south index.
   * @param level Tile depth.
   * @param result Optional reusable output.
   * @returns Tile extent in radians.
   */
  tileXYToRectangle(x: number, y: number, level: number, result = new Rectangle()): Rectangle {
    const r = this.rectangle;
    const w = r.width / this.getNumberOfXTilesAtLevel(level);
    const h = r.height / this.getNumberOfYTilesAtLevel(level);
    result.west = x * w + r.west;
    result.east = (x + 1) * w + r.west;
    result.north = r.north - y * h;
    result.south = r.north - (y + 1) * h;
    return result;
  }
  /**
   * @internal
   * @param rectangle Radian region.
   * @param result Optional reusable native region.
   * @returns Degree coordinates, including when input and result are identical.
   */
  rectangleToNativeRectangle(rectangle: Rectangle, result = new Rectangle()): Rectangle {
    result.west = (rectangle.west * 180) / Math.PI;
    result.south = (rectangle.south * 180) / Math.PI;
    result.east = (rectangle.east * 180) / Math.PI;
    result.north = (rectangle.north * 180) / Math.PI;
    return result;
  }
  /**
   * @internal
   * @param x Horizontal index.
   * @param y North-to-south index.
   * @param level Tile depth.
   * @param result Optional reusable output.
   * @returns Native degree extent.
   */
  tileXYToNativeRectangle(x: number, y: number, level: number, result = new Rectangle()): Rectangle {
    return this.rectangleToNativeRectangle(this.tileXYToRectangle(x, y, level, result), result);
  }
  /**
   * @internal
   * @param position Prepared geodetic point.
   * @param level Tile depth.
   * @param result Optional reusable coordinate.
   * @returns Containing tile, or undefined outside this scheme.
   */
  positionToTileXY(position: Cartographic, level: number, result?: Cartesian2): Cartesian2 | undefined {
    const r = this.rectangle;
    if (!Rectangle.contains(r, position)) {
      return undefined;
    }
    const nx = this.getNumberOfXTilesAtLevel(level);
    const ny = this.getNumberOfYTilesAtLevel(level);
    const longitude = r.east < r.west ? position.longitude + 2 * Math.PI : position.longitude;
    const output = result ?? new Cartesian2();
    output.x = Math.min(nx - 1, Math.trunc((longitude - r.west) / (r.width / nx)) + 0);
    output.y = Math.min(ny - 1, Math.trunc((r.north - position.latitude) / (r.height / ny)) + 0);
    return output;
  }
}
