import { Cartographic } from '@cesium/core';
import type { Rectangle } from '@cesium/core';
import type { TilingScheme } from '../tiling/TilingScheme.js';

/** Inclusive rectangular tile coordinate range at a single quadtree level. */
export interface TileAvailabilityRange {
  readonly startX: number;
  readonly startY: number;
  readonly endX: number;
  readonly endY: number;
}

/**
 * CesiumJS-aligned quadtree tile availability index stored in canonical XYZ coordinates (y=0 at north).
 * Supports both static `layer.json` availability pyramids and dynamic per-tile `metadata` subtree updates.
 */
export class TileAvailability {
  readonly tilingScheme: TilingScheme;
  readonly maximumLevel: number;
  private readonly _levels: TileAvailabilityRange[][];
  private readonly _cartographicScratch = new Cartographic();

  /**
   * @param tilingScheme Geographic or WebMercator tiling scheme defining per-level tile counts.
   * @param maximumLevel Maximum inclusive quadtree level tracked by this index (0..28).
   */
  constructor(tilingScheme: TilingScheme, maximumLevel: number) {
    if (!Number.isInteger(maximumLevel) || maximumLevel < 0 || maximumLevel > 28) {
      throw new RangeError('TileAvailability maximumLevel must be an integer in 0..28.');
    }
    this.tilingScheme = tilingScheme;
    this.maximumLevel = maximumLevel;
    this._levels = Array.from({ length: maximumLevel + 1 }, () => []);
  }

  /**
   * Mark an inclusive XYZ tile rectangle as available at `level`.
   */
  addAvailableTileRange(
    level: number,
    startX: number,
    startY: number,
    endX: number,
    endY: number
  ): void {
    if (level < 0 || level > this.maximumLevel) {
      return;
    }
    const maxX = this.tilingScheme.getNumberOfXTilesAtLevel(level) - 1;
    const maxY = this.tilingScheme.getNumberOfYTilesAtLevel(level) - 1;
    const sx = Math.max(0, Math.min(maxX, Math.trunc(startX)));
    const sy = Math.max(0, Math.min(maxY, Math.trunc(startY)));
    const ex = Math.max(0, Math.min(maxX, Math.trunc(endX)));
    const ey = Math.max(0, Math.min(maxY, Math.trunc(endY)));
    if (sx > ex || sy > ey) {
      return;
    }
    const list = this._levels[level]!;
    for (let i = 0; i < list.length; i++) {
      const existing = list[i]!;
      // Already fully covered by an existing range.
      if (existing.startX <= sx && existing.endX >= ex && existing.startY <= sy && existing.endY >= ey) {
        return;
      }
      // New range strictly subsumes an existing range: replace in place.
      if (sx <= existing.startX && ex >= existing.endX && sy <= existing.startY && ey >= existing.endY) {
        list[i] = { startX: sx, startY: sy, endX: ex, endY: ey };
        return;
      }
    }
    list.push({ startX: sx, startY: sy, endX: ex, endY: ey });
  }

  /**
   * Mark an inclusive TMS tile rectangle (`y=0` at south) as available at `level`, converting to XYZ internally.
   */
  addAvailableTmsTileRange(
    level: number,
    startX: number,
    tmsStartY: number,
    endX: number,
    tmsEndY: number
  ): void {
    if (level < 0 || level > this.maximumLevel) {
      return;
    }
    const ny = this.tilingScheme.getNumberOfYTilesAtLevel(level);
    const xyzStartY = ny - 1 - Math.trunc(tmsEndY);
    const xyzEndY = ny - 1 - Math.trunc(tmsStartY);
    this.addAvailableTileRange(level, startX, xyzStartY, endX, xyzEndY);
  }

  /**
   * Ingest Cesium `layer.json` (`baseLevel = 0`) or tile metadata extension (`baseLevel = tileLevel + 1`) availability tables.
   */
  addAvailableRangesFromMetadata(
    baseLevel: number,
    available: readonly (readonly TileAvailabilityRange[])[],
    isTms = true
  ): void {
    for (let offset = 0; offset < available.length; offset++) {
      const level = baseLevel + offset;
      if (level > this.maximumLevel) {
        break;
      }
      const ranges = available[offset];
      if (!Array.isArray(ranges)) {
        continue;
      }
      for (let i = 0; i < ranges.length; i++) {
        const range = ranges[i]!;
        if (isTms) {
          this.addAvailableTmsTileRange(level, range.startX, range.startY, range.endX, range.endY);
        } else {
          this.addAvailableTileRange(level, range.startX, range.startY, range.endX, range.endY);
        }
      }
    }
  }

  /** Diagnostic count of stored ranges at a given level. */
  getRangeCount(level: number): number {
    return level < 0 || level > this.maximumLevel ? 0 : this._levels[level]!.length;
  }

  /**
   * Return whether canonical XYZ tile `(level, x, y)` is present in this availability index.
   */
  isTileAvailable(level: number, x: number, y: number): boolean {
    if (level < 0 || level > this.maximumLevel) {
      return false;
    }
    const list = this._levels[level]!;
    for (let i = 0; i < list.length; i++) {
      const r = list[i]!;
      if (x >= r.startX && x <= r.endX && y >= r.startY && y <= r.endY) {
        return true;
      }
    }
    return false;
  }

  /**
   * Compute Cesium-compatible 4-bit child availability mask for XYZ tile `(level, x, y)`:
   * bit 0 (1) = SW, bit 1 (2) = SE, bit 2 (4) = NW, bit 3 (8) = NE.
   */
  computeChildMaskForTile(level: number, x: number, y: number): number {
    const childLevel = level + 1;
    if (childLevel > this.maximumLevel) {
      return 0;
    }
    const cx = x * 2;
    const cy = y * 2;
    let mask = 0;
    if (this.isTileAvailable(childLevel, cx, cy + 1)) {
      mask |= 1;
    }
    if (this.isTileAvailable(childLevel, cx + 1, cy + 1)) {
      mask |= 2;
    }
    if (this.isTileAvailable(childLevel, cx, cy)) {
      mask |= 4;
    }
    if (this.isTileAvailable(childLevel, cx + 1, cy)) {
      mask |= 8;
    }
    return mask;
  }

  /** Return true if at least one child of XYZ tile `(level, x, y)` is available. */
  hasAvailableChild(level: number, x: number, y: number): boolean {
    return this.computeChildMaskForTile(level, x, y) !== 0;
  }

  /**
   * Compute the highest available level covering the geographic position `(longitudeRad, latitudeRad)`, or `-1`.
   */
  computeMaximumLevelAtPosition(longitudeRad: number, latitudeRad: number): number {
    this._cartographicScratch.longitude = longitudeRad;
    this._cartographicScratch.latitude = latitudeRad;
    this._cartographicScratch.height = 0;
    for (let level = this.maximumLevel; level >= 0; level--) {
      if (this._levels[level]!.length === 0) {
        continue;
      }
      const xy = this.tilingScheme.positionToTileXY(this._cartographicScratch, level);
      if (xy !== undefined && this.isTileAvailable(level, xy.x, xy.y)) {
        return level;
      }
    }
    return -1;
  }

  /**
   * Compute the highest level where every tile intersecting `rectangle` is available (0 if only roots or none).
   */
  computeBestAvailableLevelOverRectangle(rectangle: Rectangle): number {
    const nw = new Cartographic(rectangle.west, rectangle.north, 0);
    const se = new Cartographic(rectangle.east, rectangle.south, 0);
    for (let level = this.maximumLevel; level >= 0; level--) {
      if (this._levels[level]!.length === 0) {
        continue;
      }
      const minXy = this.tilingScheme.positionToTileXY(nw, level);
      const maxXy = this.tilingScheme.positionToTileXY(se, level);
      if (minXy === undefined || maxXy === undefined) {
        continue;
      }
      const tileCount = (maxXy.x - minXy.x + 1) * (maxXy.y - minXy.y + 1);
      if (tileCount > 4096) {
        continue;
      }
      let allAvailable = true;
      for (let y = minXy.y; y <= maxXy.y && allAvailable; y++) {
        for (let x = minXy.x; x <= maxXy.x; x++) {
          if (!this.isTileAvailable(level, x, y)) {
            allAvailable = false;
            break;
          }
        }
      }
      if (allAvailable) {
        return level;
      }
    }
    return 0;
  }
}
