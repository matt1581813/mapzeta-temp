import { Math as CesiumMath } from '@cesium/core';
import { TileSelection } from './QuadtreeTile.js';
import type { QuadtreeTile } from './QuadtreeTile.js';
import type {
  TerrainFill,
  TerrainFillContent,
  TerrainFillNeighbor,
  TerrainFillPreparer,
} from './TerrainFill.js';

// Adapted from frozen Cesium TerrainFillMesh.updateFillTiles (Apache-2.0).
enum Edge {
  WEST,
  SOUTH,
  EAST,
  NORTH,
  NORTHWEST,
  NORTHEAST,
  SOUTHWEST,
  SOUTHEAST,
}
let nextTraversalEpoch = 0;

/** Original breadth-first neighbor propagation, resumable at the actual CPU preparation boundary. */
export class TerrainFillPropagation<T extends TerrainFillContent<T>> {
  private readonly _queue: QuadtreeTile<T>[] = [];
  private readonly _destinations: QuadtreeTile<T>[] = [];
  private readonly _edges: Edge[] = [];
  private _epoch = -1;
  private _queueIndex = 0;
  private _visitIndex = 0;
  private _source: QuadtreeTile<T> | undefined;

  /**
   * @param roots Actual current tree roots.
   * @param preparer Scene-owned creation and native CPU preparation boundary.
   */
  constructor(
    private readonly roots: readonly QuadtreeTile<T>[],
    private readonly preparer: TerrainFillPreparer<T>
  ) {}

  /**
   * Start propagation for one authoritative selected set, preserving all existing fill neighborhoods.
   * @param rendered Actual published/prospective rendered coverage after selection; flags belong to frameNumber.
   * @param frameNumber Completed Scene selection ordinal used to capture the visited tree; traversal markers use their independent epoch.
   * @returns No value; preparation/publication remains the caller's owned lifecycle.
   */
  begin(rendered: readonly QuadtreeTile<T>[], frameNumber: number): void {
    this.reset();
    this._epoch = ++nextTraversalEpoch;
    // Actual Scene selection continues while Resource work is pending. Preserve its completed classification with two tile scalars, not per-frame snapshot objects or map entries.
    for (const root of this.roots) {
      this._captureSelection(root, frameNumber);
    }
    for (const tile of rendered) {
      if (tile.data!.terrainSource !== undefined) {
        this._queue.push(tile);
      }
    }
  }
  /**
   * Prepare an actual intended leaf cover while Scene keeps drawing ready ancestors.
   * @param coverage Selector-owned coherent, nonoverlapping visible preparation cover.
   * @returns No value; only private fill classification changes, never the normal selection flags.
   */
  beginCoverage(coverage: readonly QuadtreeTile<T>[]): void {
    this.reset();
    this._epoch = ++nextTraversalEpoch;
    for (const tile of coverage) {
      tile.fillSelectionEpoch = this._epoch;
      tile.fillSelection = TileSelection.RENDERED;
      for (
        let parent = tile.parent;
        parent !== undefined && parent.fillSelectionEpoch !== this._epoch;
        parent = parent.parent
      ) {
        parent.fillSelectionEpoch = this._epoch;
        parent.fillSelection = TileSelection.REFINED;
      }
      if (tile.data!.terrainSource !== undefined) {
        this._queue.push(tile);
      }
    }
  }

  /**
   * Propagate in the original order until complete or a changed fill needs its actual CPU result.
   * @returns False while preparation is pending. Call again from completion; it does not schedule timers or poll a Worker.
   * @throws Actual preparation failure; incomplete propagation is never reported as successful.
   */
  advance(): boolean {
    while (this._source !== undefined || this._queueIndex < this._queue.length) {
      if (this._source === undefined) {
        this._source = this._queue[this._queueIndex++]!;
        this._collectNeighbors(this._source);
      }
      const sourceTile = this._source;
      while (this._visitIndex < this._destinations.length) {
        const destination = this._destinations[this._visitIndex]!;
        const edge = this._edges[this._visitIndex]!;
        const content = destination.data!;
        let fill = content.fill;
        if (fill === undefined) {
          fill = content.fill = this.preparer.createFill(destination);
        } else if (fill.visitedEpoch === this._epoch) {
          this._visitIndex++;
          continue;
        }
        // A native publication can restart this traversal while a fill is still preparing. Only its matching publish clears dirty state; enqueueing must not make an absent/stale mesh usable.
        if (fill.enqueuedEpoch !== this._epoch) {
          fill.enqueuedEpoch = this._epoch;
          this._queue.push(destination);
        }

        const sourceContent = sourceTile.data!;
        const sourceFill = sourceContent.fill;
        let source: TerrainFillNeighbor<T>;
        if (sourceFill !== undefined) {
          // Mark at the original first outgoing propagation, not when merely dequeuing a terminal fill.
          sourceFill.visitedEpoch = this._epoch;
          if (sourceFill.changedThisFrame && !this.preparer.prepareFill(sourceFill)) {
            return false;
          }
          source = sourceFill.source!;
        } else {
          source = sourceContent.terrainSource!;
        }
        _propagate(fill, source, edge);
        this._visitIndex++;
      }
      this._source = undefined;
      this._destinations.length = 0;
      this._edges.length = 0;
      this._visitIndex = 0;
    }
    this._queue.length = 0;
    this._queueIndex = 0;
    return true;
  }

  /** Clear traversal references on changed selection or owner destruction.
   * @returns No value; pending CPU cancellation is the actual preparer's responsibility.
   */
  reset(): void {
    this._queue.length = 0;
    this._queueIndex = 0;
    this._destinations.length = 0;
    this._edges.length = 0;
    this._visitIndex = 0;
    this._source = undefined;
  }

  /**
   * @private Capture only the completed visited tree. Recursion follows actual refinements and stops at rendered/culled/unvisited coverage.
   */
  private _captureSelection(tile: QuadtreeTile<T>, frameNumber: number): void {
    tile.fillSelectionEpoch = this._epoch;
    tile.fillSelection = tile.lastSelectionFrame === frameNumber ? tile.lastSelection : TileSelection.NONE;
    if ((tile.fillSelection & 3) === TileSelection.REFINED) {
      for (const child of tile.children) {
        this._captureSelection(child, frameNumber);
      }
    }
  }

  /**
   * @private Original W/S/E/N then NW/NE/SW/SE order; collection has no publication or dirty-state effects.
   */
  private _collectNeighbors(tile: QuadtreeTile<T>): void {
    const west = tile.findTileToWest(this.roots)!;
    const south = tile.findTileToSouth(this.roots);
    const east = tile.findTileToEast(this.roots)!;
    const north = tile.findTileToNorth(this.roots);
    this._collect(west, Edge.EAST, false);
    this._collect(south, Edge.NORTH, false);
    this._collect(east, Edge.WEST, false);
    this._collect(north, Edge.SOUTH, false);
    this._collect(west.findTileToNorth(this.roots), Edge.SOUTHEAST, false);
    this._collect(east.findTileToNorth(this.roots), Edge.SOUTHWEST, false);
    this._collect(west.findTileToSouth(this.roots), Edge.NORTHEAST, false);
    this._collect(east.findTileToSouth(this.roots), Edge.NORTHWEST, false);
  }

  /**
   * @private Walk only the boundary-adjacent children; upward fallback decreases level, then downOnly recursion follows selected descendants.
   */
  private _collect(start: QuadtreeTile<T> | undefined, edge: Edge, downOnly: boolean): void {
    if (start === undefined) {
      return;
    } // Geographic north/south pole has no neighbor.
    let tile: QuadtreeTile<T> | undefined = start;
    while (
      tile !== undefined &&
      (tile.fillSelectionEpoch !== this._epoch ||
        tile.fillSelection === TileSelection.NONE ||
        (tile.fillSelection & 4) !== 0 ||
        (tile.fillSelection & 3) === TileSelection.CULLED)
    ) {
      if (downOnly) {
        return;
      }
      const parent: QuadtreeTile<T> | undefined = tile.parent;
      if (edge >= Edge.NORTHWEST && parent !== undefined) {
        switch (edge) {
          case Edge.NORTHWEST:
            tile = tile === parent.northwestChild ? parent : undefined;
            break;
          case Edge.NORTHEAST:
            tile = tile === parent.northeastChild ? parent : undefined;
            break;
          case Edge.SOUTHWEST:
            tile = tile === parent.southwestChild ? parent : undefined;
            break;
          case Edge.SOUTHEAST:
            tile = tile === parent.southeastChild ? parent : undefined;
            break;
        }
      } else {
        tile = parent;
      }
    }
    if (tile === undefined) {
      return;
    }
    if (tile.fillSelection === TileSelection.RENDERED) {
      if (tile.data!.terrainSource !== undefined) {
        return;
      }
      this._destinations.push(tile);
      this._edges.push(edge);
      return;
    }
    // A start absent from the captured visited tree cannot contain a selected descendant; avoid constructing children outside this selection epoch.
    if (
      start.fillSelectionEpoch !== this._epoch ||
      start.fillSelection === TileSelection.NONE ||
      (start.fillSelection & 3) === TileSelection.CULLED
    ) {
      return;
    }
    // Preserve the original use of start's children after an upward fallback.
    switch (edge) {
      case Edge.WEST:
        this._collect(start.northwestChild, edge, true);
        this._collect(start.southwestChild, edge, true);
        break;
      case Edge.EAST:
        this._collect(start.southeastChild, edge, true);
        this._collect(start.northeastChild, edge, true);
        break;
      case Edge.SOUTH:
        this._collect(start.southwestChild, edge, true);
        this._collect(start.southeastChild, edge, true);
        break;
      case Edge.NORTH:
        this._collect(start.northeastChild, edge, true);
        this._collect(start.northwestChild, edge, true);
        break;
      case Edge.NORTHWEST:
        this._collect(start.northwestChild, edge, true);
        break;
      case Edge.NORTHEAST:
        this._collect(start.northeastChild, edge, true);
        break;
      case Edge.SOUTHWEST:
        this._collect(start.southwestChild, edge, true);
        break;
      case Edge.SOUTHEAST:
        this._collect(start.southeastChild, edge, true);
        break;
    }
  }
}

/**
 * @private Copy one exact source identity into the original ordered edge/corner, invalidating only on changed mesh inputs.
 */
function _propagate<T extends TerrainFillContent<T>>(
  fill: TerrainFill<T>,
  source: TerrainFillNeighbor<T>,
  edge: Edge
): void {
  let neighbors: TerrainFillNeighbor<T>[];
  switch (edge) {
    case Edge.WEST:
      neighbors = fill.west;
      break;
    case Edge.SOUTH:
      neighbors = fill.south;
      break;
    case Edge.EAST:
      neighbors = fill.east;
      break;
    case Edge.NORTH:
      neighbors = fill.north;
      break;
    case Edge.NORTHWEST:
      if (fill.northwest?.mesh !== source.mesh) {
        fill.markChanged();
      }
      fill.northwest = source;
      return;
    case Edge.NORTHEAST:
      if (fill.northeast?.mesh !== source.mesh) {
        fill.markChanged();
      }
      fill.northeast = source;
      return;
    case Edge.SOUTHWEST:
      if (fill.southwest?.mesh !== source.mesh) {
        fill.markChanged();
      }
      fill.southwest = source;
      return;
    case Edge.SOUTHEAST:
      if (fill.southeast?.mesh !== source.mesh) {
        fill.markChanged();
      }
      fill.southeast = source;
      return;
  }
  if (source.tile.level <= fill.tile.level) {
    if (neighbors[0]?.mesh !== source.mesh || neighbors.length !== 1) {
      fill.markChanged();
    }
    neighbors[0] = source;
    neighbors.length = 1;
    return;
  }
  const sourceRectangle = source.tile.rectangle;
  const destination = fill.tile.rectangle;
  let start = 0;
  let end = 0;
  // One more-detailed neighbor replaces only its interval. These are coverage comparisons, not parameter validation.
  switch (edge) {
    case Edge.WEST: {
      const epsilon = (destination.north - destination.south) * CesiumMath.EPSILON5;
      while (
        start < neighbors.length &&
        !CesiumMath.greaterThan(sourceRectangle.north, neighbors[start]!.tile.rectangle.south, epsilon)
      ) {
        start++;
      }
      end = start;
      while (
        end < neighbors.length &&
        !CesiumMath.greaterThanOrEquals(sourceRectangle.south, neighbors[end]!.tile.rectangle.north, epsilon)
      ) {
        end++;
      }
      break;
    }
    case Edge.SOUTH: {
      const epsilon = (destination.east - destination.west) * CesiumMath.EPSILON5;
      while (
        start < neighbors.length &&
        !CesiumMath.lessThan(sourceRectangle.west, neighbors[start]!.tile.rectangle.east, epsilon)
      ) {
        start++;
      }
      end = start;
      while (
        end < neighbors.length &&
        !CesiumMath.lessThanOrEquals(sourceRectangle.east, neighbors[end]!.tile.rectangle.west, epsilon)
      ) {
        end++;
      }
      break;
    }
    case Edge.EAST: {
      const epsilon = (destination.north - destination.south) * CesiumMath.EPSILON5;
      while (
        start < neighbors.length &&
        !CesiumMath.lessThan(sourceRectangle.south, neighbors[start]!.tile.rectangle.north, epsilon)
      ) {
        start++;
      }
      end = start;
      while (
        end < neighbors.length &&
        !CesiumMath.lessThanOrEquals(sourceRectangle.north, neighbors[end]!.tile.rectangle.south, epsilon)
      ) {
        end++;
      }
      break;
    }
    case Edge.NORTH: {
      const epsilon = (destination.east - destination.west) * CesiumMath.EPSILON5;
      while (
        start < neighbors.length &&
        !CesiumMath.greaterThan(sourceRectangle.east, neighbors[start]!.tile.rectangle.west, epsilon)
      ) {
        start++;
      }
      end = start;
      while (
        end < neighbors.length &&
        !CesiumMath.greaterThanOrEquals(sourceRectangle.west, neighbors[end]!.tile.rectangle.east, epsilon)
      ) {
        end++;
      }
      break;
    }
  }
  if (end - start === 1) {
    if (neighbors[start]!.mesh !== source.mesh) {
      fill.markChanged();
    }
    neighbors[start] = source;
  } else {
    fill.markChanged();
    neighbors.splice(start, end - start, source);
  }
}
