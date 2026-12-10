import type {
  Cartesian2,
  Cartographic,
  Ellipsoid,
  GeographicProjection,
  Rectangle,
  WebMercatorProjection,
} from '@cesium/core';

/** Typed internal map-projection contract replacing the legacy runtime abstract-class conformance check. */
export interface TilingScheme {
  readonly ellipsoid: Ellipsoid;
  readonly rectangle: Rectangle;
  readonly projection: GeographicProjection | WebMercatorProjection;
  getNumberOfXTilesAtLevel(level: number): number;
  getNumberOfYTilesAtLevel(level: number): number;
  tileXYToRectangle(x: number, y: number, level: number, result?: Rectangle): Rectangle;
  tileXYToNativeRectangle(x: number, y: number, level: number, result?: Rectangle): Rectangle;
  rectangleToNativeRectangle(rectangle: Rectangle, result?: Rectangle): Rectangle;
  positionToTileXY(position: Cartographic, level: number, result?: Cartesian2): Cartesian2 | undefined;
}
