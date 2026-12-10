import { DeveloperError, Rectangle } from '@cesium/core';
import type { Cartographic } from '@cesium/core';
import type { TilingScheme } from '../../../shared/tiling/TilingScheme.js';

/** Original stable loading-state values; native data completion and drawable publication are distinct. */
export enum TileLoadState {
  START = 0,
  LOADING = 1,
  DONE = 2,
  FAILED = 3,
}
/** Original selection flags, including ancestor fallback and camera-needed culling. */
export enum TileSelection {
  NONE = 0,
  CULLED = 1,
  RENDERED = 2,
  REFINED = 3,
  RENDERED_AND_KICKED = 6,
  REFINED_AND_KICKED = 7,
  CULLED_BUT_NEEDED = 9,
}
/** Owned tile payload; a loading tile can keep resources pinned until its real asynchronous tail retires. */
export interface TileContent {
  readonly eligibleForUnloading?: boolean;
  freeResources(): void;
}

/** Stable geographic identity, lazy children and native neighbor semantics. No position-cache tree is allocated for unused height callbacks. */
export class QuadtreeTile<T extends TileContent = TileContent> {
  readonly tilingScheme: TilingScheme;
  readonly x: number;
  readonly y: number;
  readonly level: number;
  readonly parent: QuadtreeTile<T> | undefined;
  readonly rectangle: Rectangle;
  data: T | undefined;
  state = TileLoadState.START;
  renderable = false;
  upsampledFromParent = false;
  distance = 0;
  loadPriority = 0;
  lastSelection = TileSelection.NONE;
  lastSelectionFrame = -1;
  demandEpoch = 0;
  generation = 0;
  /** Fill propagation can wait across real Scene frames; its selection classification belongs to a separate bounded traversal epoch. */
  fillSelectionEpoch = 0;
  fillSelection = TileSelection.NONE;
  replacementPrevious: QuadtreeTile<T> | undefined;
  replacementNext: QuadtreeTile<T> | undefined;
  private _southwest: QuadtreeTile<T> | undefined;
  private _southeast: QuadtreeTile<T> | undefined;
  private _northwest: QuadtreeTile<T> | undefined;
  private _northeast: QuadtreeTile<T> | undefined;
  private _children: readonly QuadtreeTile<T>[] | undefined;

  /**
   * @param options New tile address/scheme and optional owning parent.
   * @throws DeveloperError for absent or invalid creation fields.
   */
  constructor(options: {
    readonly x: number;
    readonly y: number;
    readonly level: number;
    readonly tilingScheme: TilingScheme;
    readonly parent?: QuadtreeTile<T>;
  }) {
    if (
      options === undefined ||
      !Number.isInteger(options.x) ||
      options.x < 0 ||
      !Number.isInteger(options.y) ||
      options.y < 0 ||
      !Number.isInteger(options.level) ||
      options.level < 0 ||
      options.tilingScheme === undefined
    ) {
      throw new DeveloperError('Tile requires nonnegative integer x/y/level and a tiling scheme.');
    }
    this.x = options.x;
    this.y = options.y;
    this.level = options.level;
    this.tilingScheme = options.tilingScheme;
    this.parent = options.parent;
    this.rectangle = this.tilingScheme.tileXYToRectangle(this.x, this.y, this.level);
  }
  /**
   * @param scheme Prepared projection/region.
   * @returns Native northwest→east→south ordered roots.
   * @throws DeveloperError without a scheme.
   */
  static createLevelZeroTiles<T extends TileContent = TileContent>(scheme: TilingScheme): QuadtreeTile<T>[] {
    if (scheme === undefined) {
      throw new DeveloperError('tilingScheme is required.');
    }
    const result: QuadtreeTile<T>[] = [];
    const nx = scheme.getNumberOfXTilesAtLevel(0);
    const ny = scheme.getNumberOfYTilesAtLevel(0);
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        result.push(new QuadtreeTile<T>({ tilingScheme: scheme, x, y, level: 0 }));
      }
    }
    return result;
  }
  /** One retained child identity, created only on actual tree demand. */
  get southwestChild(): QuadtreeTile<T> {
    return (this._southwest ??= this._child(0, 1));
  }
  /** One retained southeast child identity. */
  get southeastChild(): QuadtreeTile<T> {
    return (this._southeast ??= this._child(1, 1));
  }
  /** One retained northwest child identity. */
  get northwestChild(): QuadtreeTile<T> {
    return (this._northwest ??= this._child(0, 0));
  }
  /** One retained northeast child identity. */
  get northeastChild(): QuadtreeTile<T> {
    return (this._northeast ??= this._child(1, 0));
  }
  /** Reused native NW/NE/SW/SE storage; traversal order is chosen separately for the actual camera quadrant. */
  get children(): readonly QuadtreeTile<T>[] {
    return (this._children ??= [
      this.northwestChild,
      this.northeastChild,
      this.southwestChild,
      this.southeastChild,
    ]);
  }
  /**
   * @internal
   * @param position Prepared point in this tile.
   * @returns The original SW/SE/NW/NE height-query branch, without invoking lazy child getters.
   */
  findExistingChild(position: Readonly<Cartographic>): QuadtreeTile<T> | undefined {
    if (this._southwest !== undefined && Rectangle.contains(this._southwest.rectangle, position)) {
      return this._southwest;
    }
    if (this._southeast !== undefined && Rectangle.contains(this._southeast.rectangle, position)) {
      return this._southeast;
    }
    if (this._northwest !== undefined && Rectangle.contains(this._northwest.rectangle, position)) {
      return this._northwest;
    }
    return this._northeast;
  }
  /** Only START/LOADING enter the native load queues; FAILED requires explicit retry policy. */
  get needsLoading(): boolean {
    return this.state < TileLoadState.DONE;
  }
  /** Payload owners decide real in-flight retirement; untouched tiles can always be discarded. */
  get eligibleForUnloading(): boolean {
    return this.data?.eligibleForUnloading !== false;
  }
  /**
   * @param roots Existing root identities, in any current traversal order.
   * @param x Adjacent root x.
   * @param y Adjacent root y.
   * @returns Existing wrapped root, or undefined beyond a pole.
   */
  findLevelZeroTile(roots: readonly QuadtreeTile<T>[], x: number, y: number): QuadtreeTile<T> | undefined {
    const nx = this.tilingScheme.getNumberOfXTilesAtLevel(0);
    if (x < 0) {
      x += nx;
    } else if (x >= nx) {
      x -= nx;
    }
    if (y < 0 || y >= this.tilingScheme.getNumberOfYTilesAtLevel(0)) {
      return undefined;
    }
    for (let i = 0; i < roots.length; i++) {
      const tile = roots[i]!;
      if (tile.x === x && tile.y === y) {
        return tile;
      }
    }
    return undefined;
  }
  /**
   * @param roots Current real root identities.
   * @returns Same-level western neighbor; recurse only toward a shallower parent, then descend once.
   */
  findTileToWest(roots: readonly QuadtreeTile<T>[]): QuadtreeTile<T> | undefined {
    const p = this.parent;
    if (p === undefined) {
      return this.findLevelZeroTile(roots, this.x - 1, this.y);
    }
    if (this.x % 2 === 1) {
      return this.y % 2 === 1 ? p.southwestChild : p.northwestChild;
    }
    const n = p.findTileToWest(roots);
    return this.y % 2 === 1 ? n?.southeastChild : n?.northeastChild;
  }
  /**
   * @param roots Current roots.
   * @returns Eastern neighbor with antimeridian wrapping and bounded parent recursion.
   */
  findTileToEast(roots: readonly QuadtreeTile<T>[]): QuadtreeTile<T> | undefined {
    const p = this.parent;
    if (p === undefined) {
      return this.findLevelZeroTile(roots, this.x + 1, this.y);
    }
    if (this.x % 2 === 0) {
      return this.y % 2 === 1 ? p.southeastChild : p.northeastChild;
    }
    const n = p.findTileToEast(roots);
    return this.y % 2 === 1 ? n?.southwestChild : n?.northwestChild;
  }
  /**
   * @param roots Current roots.
   * @returns Southern neighbor, undefined beyond the south pole; parent recursion decreases level.
   */
  findTileToSouth(roots: readonly QuadtreeTile<T>[]): QuadtreeTile<T> | undefined {
    const p = this.parent;
    if (p === undefined) {
      return this.findLevelZeroTile(roots, this.x, this.y + 1);
    }
    if (this.y % 2 === 0) {
      return this.x % 2 === 0 ? p.southwestChild : p.southeastChild;
    }
    const n = p.findTileToSouth(roots);
    return this.x % 2 === 0 ? n?.northwestChild : n?.northeastChild;
  }
  /**
   * @param roots Current roots.
   * @returns Northern neighbor, undefined beyond the north pole; parent recursion decreases level.
   */
  findTileToNorth(roots: readonly QuadtreeTile<T>[]): QuadtreeTile<T> | undefined {
    const p = this.parent;
    if (p === undefined) {
      return this.findLevelZeroTile(roots, this.x, this.y - 1);
    }
    if (this.y % 2 === 1) {
      return this.x % 2 === 0 ? p.northwestChild : p.northeastChild;
    }
    const n = p.findTileToNorth(roots);
    return this.x % 2 === 0 ? n?.southwestChild : n?.southeastChild;
  }
  /**
   * @returns No value; release actual descendants without creating any, and invalidate outstanding publications by generation.
   * @throws Actual payload retirement failures.
   */
  freeResources(): void {
    this.generation++;
    this.state = TileLoadState.START;
    this.renderable = false;
    this.upsampledFromParent = false;
    this.data?.freeResources();
    this.data = undefined;
    this._southwest?.freeResources();
    this._southeast?.freeResources();
    this._northwest?.freeResources();
    this._northeast?.freeResources();
    this._southwest = undefined;
    this._southeast = undefined;
    this._northwest = undefined;
    this._northeast = undefined;
    this._children = undefined;
  }
  /**
   * @private Child addresses are derived once from this stable identity; no key string or position cache is created.
   */
  private _child(dx: number, dy: number): QuadtreeTile<T> {
    return new QuadtreeTile<T>({
      x: this.x * 2 + dx,
      y: this.y * 2 + dy,
      level: this.level + 1,
      tilingScheme: this.tilingScheme,
      parent: this,
    });
  }
}
