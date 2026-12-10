// Terrain/imagery mapping adapted from Cesium ImageryLayer (Apache-2.0).
// Original source and independently executed numeric fixtures: artifacts/migration/imageryMapping/reference.
import { GeographicProjection, Rectangle, WebMercatorProjection } from '@cesium/core';
import type { TilingScheme } from '../../../shared/tiling/TilingScheme.js';

type Vector4 = readonly [number, number, number, number];
/** Already admitted source metadata; UrlTemplateImagerySource satisfies this contract directly. */
export interface ImageryMappingSource {
  readonly tilingScheme: TilingScheme;
  readonly rectangle: Rectangle;
  readonly tileWidth: number;
  readonly minimumLevel: number;
  readonly maximumLevel: number | undefined;
}
/** Prepared layer role/ranges. A changed role or rectangle replaces this mapper instead of invalidating it every frame. */
export interface ImageryMappingOptions {
  readonly base: boolean;
  readonly rectangle?: Rectangle | undefined;
  readonly minimumTerrainLevel?: number | undefined;
  readonly maximumTerrainLevel?: number | undefined;
}
/** Actual selected terrain identity and original geometric error, not a second screen-space LOD heuristic. */
export interface ImageryMappingTile {
  readonly rectangle: Rectangle;
  readonly level: number;
  readonly geometricError: number;
}
/** One source-tile association; coordinates remain in the original south-to-north terrain UV convention. */
export interface ImageryTileAssociation {
  readonly x: number;
  readonly y: number;
  readonly level: number;
  readonly rectangle: Vector4;
  readonly textureCoordinateRectangle: Vector4;
  readonly translationAndScale: Vector4;
  readonly useWebMercatorT: boolean;
}

/** Pure preparation math. It allocates only when a tile/layer mapping is actually created; stable draws retain its results. */
export class ImageryTileMapping {
  private readonly _bounds: Rectangle | undefined;
  private readonly _scheme: TilingScheme;
  private readonly _base: boolean;
  private readonly _minimumTerrainLevel: number | undefined;
  private readonly _maximumTerrainLevel: number | undefined;
  private readonly _minimumLevel: number;
  private readonly _maximumLevel: number | undefined;
  private readonly _spacingNumerator: number;
  private readonly _spacingDenominator: number;
  private readonly _geographic: boolean;

  /**
   * @internal
   * @param source Metadata already validated by its actual source owner.
   * @param options Layer configuration already admitted at its own boundary. No frame-time configuration normalization occurs here.
   */
  constructor(source: ImageryMappingSource, options: ImageryMappingOptions) {
    this._scheme = source.tilingScheme;
    this._bounds = Rectangle.intersection(source.rectangle, options.rectangle ?? Rectangle.MAX_VALUE);
    this._base = options.base;
    this._minimumTerrainLevel = options.minimumTerrainLevel;
    this._maximumTerrainLevel = options.maximumTerrainLevel;
    this._minimumLevel = source.minimumLevel;
    this._maximumLevel = source.maximumLevel;
    this._spacingNumerator = this._scheme.ellipsoid.maximumRadius * this._scheme.rectangle.width;
    this._spacingDenominator = source.tileWidth * this._scheme.getNumberOfXTilesAtLevel(0);
    this._geographic = this._scheme.projection instanceof GeographicProjection;
  }

  /**
   * Prepare the original source tile identities, coverage and texture transforms for a real terrain tile.
   * @param tile Terrain metadata owned by the existing quadtree; the caller retains its rectangle.
   * @returns Owned immutable associations in original column/row order, including base-edge stretching and polar reprojection selection.
   * @throws Actual unsupported tiling arithmetic errors; this internal path does not repeat source/configuration checks.
   */
  map(tile: ImageryMappingTile): readonly ImageryTileAssociation[] {
    if (
      this._bounds === undefined ||
      (this._minimumTerrainLevel !== undefined && tile.level < this._minimumTerrainLevel) ||
      (this._maximumTerrainLevel !== undefined && tile.level > this._maximumTerrainLevel)
    ) {
      return [];
    }
    const scheme = this._scheme;
    const bounds = Rectangle.clone(this._bounds);
    const terrain = Rectangle.clone(tile.rectangle);
    const base = this._base;
    let overlap = Rectangle.intersection(terrain, bounds);
    if (overlap === undefined) {
      if (!base) {
        return [];
      }
      // Base layers extend the closest source edge over uncovered terrain; overlays never invent that coverage.
      overlap = new Rectangle();
      if (terrain.south >= bounds.north) {
        overlap.north = overlap.south = bounds.north;
      } else if (terrain.north <= bounds.south) {
        overlap.north = overlap.south = bounds.south;
      } else {
        overlap.south = Math.max(terrain.south, bounds.south);
        overlap.north = Math.min(terrain.north, bounds.north);
      }
      if (terrain.west >= bounds.east) {
        overlap.west = overlap.east = bounds.east;
      } else if (terrain.east <= bounds.west) {
        overlap.west = overlap.east = bounds.west;
      } else {
        overlap.west = Math.max(terrain.west, bounds.west);
        overlap.east = Math.min(terrain.east, bounds.east);
      }
    }
    const latitude = overlap.south > 0 ? overlap.south : overlap.north < 0 ? overlap.north : 0;
    const latitudeFactor = this._geographic ? 1 : Math.cos(latitude);
    // Keep original multiplication/division order so values at a rounding threshold select the same source level.
    const spacing = (this._spacingNumerator * latitudeFactor) / this._spacingDenominator;
    let level = Math.max(0, Math.round(Math.log(spacing / tile.geometricError) / Math.log(2)) | 0);
    if (this._maximumLevel !== undefined && level > this._maximumLevel) {
      level = this._maximumLevel;
    }
    if (level < this._minimumLevel) {
      level = this._minimumLevel;
    }
    const northwest = scheme.positionToTileXY(Rectangle.northwest(overlap), level)!;
    const southeast = scheme.positionToTileXY(Rectangle.southeast(overlap), level)!;
    let closeX = terrain.width / 512;
    let closeY = terrain.height / 512;
    const northwestRectangle = scheme.tileXYToRectangle(northwest.x, northwest.y, level);
    const southeastRectangle = scheme.tileXYToRectangle(southeast.x, southeast.y, level);
    if (Math.abs(northwestRectangle.south - terrain.north) < closeY && northwest.y < southeast.y) {
      northwest.y++;
    }
    if (Math.abs(northwestRectangle.east - terrain.west) < closeX && northwest.x < southeast.x) {
      northwest.x++;
    }
    if (Math.abs(southeastRectangle.north - terrain.south) < closeY && southeast.y > northwest.y) {
      southeast.y--;
    }
    if (Math.abs(southeastRectangle.west - terrain.east) < closeX && southeast.x > northwest.x) {
      southeast.x--;
    }
    const useWebMercatorT =
      scheme.projection instanceof WebMercatorProjection &&
      terrain.north < WebMercatorProjection.MaximumLatitude &&
      terrain.south > -WebMercatorProjection.MaximumLatitude;
    let imageRectangle = scheme.tileXYToRectangle(northwest.x, northwest.y, level);
    let clipped = Rectangle.intersection(imageRectangle, bounds)!;
    if (useWebMercatorT) {
      scheme.rectangleToNativeRectangle(terrain, terrain);
      scheme.rectangleToNativeRectangle(clipped, clipped);
      scheme.rectangleToNativeRectangle(bounds, bounds);
      closeX = terrain.width / 512;
      closeY = terrain.height / 512;
    }
    let maxU = 0;
    let minV = 1;
    if (!base && Math.abs(clipped.west - terrain.west) >= closeX) {
      maxU = Math.min(1, (clipped.west - terrain.west) / terrain.width);
    }
    if (!base && Math.abs(clipped.north - terrain.north) >= closeY) {
      minV = Math.max(0, (clipped.north - terrain.south) / terrain.height);
    }
    const initialMinV = minV;
    const result: ImageryTileAssociation[] = [];
    for (let x = northwest.x; x <= southeast.x; x++) {
      const minU = maxU;
      imageRectangle = useWebMercatorT
        ? scheme.tileXYToNativeRectangle(x, northwest.y, level, imageRectangle)
        : scheme.tileXYToRectangle(x, northwest.y, level, imageRectangle);
      const column = Rectangle.simpleIntersection(imageRectangle, bounds, clipped);
      if (column === undefined) {
        continue;
      }
      maxU = Math.min(1, (column.east - terrain.west) / terrain.width);
      if (x === southeast.x && (base || Math.abs(column.east - terrain.east) < closeX)) {
        maxU = 1;
      }
      minV = initialMinV;
      for (let y = northwest.y; y <= southeast.y; y++) {
        const maxV = minV;
        imageRectangle = useWebMercatorT
          ? scheme.tileXYToNativeRectangle(x, y, level, imageRectangle)
          : scheme.tileXYToRectangle(x, y, level, imageRectangle);
        const row = Rectangle.simpleIntersection(imageRectangle, bounds, clipped);
        if (row === undefined) {
          continue;
        }
        minV = Math.max(0, (row.south - terrain.south) / terrain.height);
        if (y === southeast.y && (base || Math.abs(row.south - terrain.south) < closeY)) {
          minV = 0;
        }
        const geographic = scheme.tileXYToRectangle(x, y, level);
        result.push(
          Object.freeze({
            x,
            y,
            level,
            rectangle: _vector(geographic.west, geographic.south, geographic.east, geographic.north),
            textureCoordinateRectangle: _vector(minU, minV, maxU, maxV),
            translationAndScale: this.transform(tile.rectangle, geographic, useWebMercatorT),
            useWebMercatorT,
          })
        );
      }
    }
    return Object.freeze(result);
  }

  /**
   * @param terrain Original terrain coverage.
   * @param imagery Actual ready image/ancestor coverage.
   * @param mercator Existing association projection choice.
   * @returns Original UV translation XY and scale ZW, allocated once when publishing that ready association.
   */
  transform(terrain: Rectangle, imagery: Rectangle, mercator: boolean): Vector4 {
    if (mercator) {
      imagery = this._scheme.rectangleToNativeRectangle(imagery);
      terrain = this._scheme.rectangleToNativeRectangle(terrain);
    }
    const width = terrain.width;
    const height = terrain.height;
    const scaleX = width / imagery.width;
    const scaleY = height / imagery.height;
    return _vector(
      (scaleX * (terrain.west - imagery.west)) / width,
      (scaleY * (terrain.south - imagery.south)) / height,
      scaleX,
      scaleY
    );
  }

  /**
   * Prepare sampling data for an actual ready image without changing the desired association's geographic coverage.
   * @param terrain Existing terrain rectangle in radians.
   * @param target Original desired source association, including its UV-mask coordinate system.
   * @param readyRectangle Ready source/ancestor rectangle in radians.
   * @param useWebMercatorT Whether the ready pixels consume the mesh's native Mercator T rather than geographic V.
   * @returns Immutable draw mapping. Projection conversion happens once on image replacement, never per draw/frame.
   * @throws Actual projection arithmetic failure; internal source/projection contracts are already established.
   */
  mapReadyImage(
    terrain: Rectangle,
    target: ImageryTileAssociation,
    readyRectangle: Rectangle,
    useWebMercatorT: boolean
  ): Pick<ImageryTileAssociation, 'textureCoordinateRectangle' | 'translationAndScale' | 'useWebMercatorT'> {
    let mask = target.textureCoordinateRectangle;
    if (target.useWebMercatorT && !useWebMercatorT) {
      // The desired Mercator split remains the same latitude after switching to a reprojected ancestor.
      // Keeping its numeric T fraction as geographic V would introduce gaps/overlap at source-image boundaries.
      const southAngle = WebMercatorProjection.geodeticLatitudeToMercatorAngle(terrain.south);
      const span = WebMercatorProjection.geodeticLatitudeToMercatorAngle(terrain.north) - southAngle;
      const south =
        mask[1] === 0
          ? 0
          : mask[1] === 1
            ? 1
            : (WebMercatorProjection.mercatorAngleToGeodeticLatitude(southAngle + mask[1] * span) -
                terrain.south) /
              terrain.height;
      const north =
        mask[3] === 0
          ? 0
          : mask[3] === 1
            ? 1
            : (WebMercatorProjection.mercatorAngleToGeodeticLatitude(southAngle + mask[3] * span) -
                terrain.south) /
              terrain.height;
      mask = _vector(mask[0], south, mask[2], north);
    }
    return Object.freeze({
      textureCoordinateRectangle: mask,
      translationAndScale: this.transform(terrain, readyRectangle, useWebMercatorT),
      useWebMercatorT,
    });
  }
}

/** Original private mapping vectors are immutable; no cache key, brand tree or result snapshot is needed. */
function _vector(x: number, y: number, z: number, w: number): Vector4 {
  return Object.freeze([x, y, z, w]);
}
