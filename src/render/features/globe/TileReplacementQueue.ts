import type { QuadtreeTile, TileContent } from './QuadtreeTile.js';

/** Original intrusive Cesium tile LRU: current-frame demand is protected even when it exceeds the soft cache target. */
export class TileReplacementQueue<T extends TileContent = TileContent> {
  head: QuadtreeTile<T> | undefined;
  tail: QuadtreeTile<T> | undefined;
  count = 0;
  private _beforeFrame: QuadtreeTile<T> | undefined;
  /**
   * @internal
   * @returns No value; retain the boundary before new visited/rendered demand is marked.
   */
  markStartOfRenderFrame(): void {
    this._beforeFrame = this.head;
  }
  /**
   * @internal
   * @param tile Actual visited identity.
   * @returns No value; move its existing links instead of allocating queue entries.
   */
  markTileRendered(tile: QuadtreeTile<T>): void {
    const head = this.head;
    if (head === tile) {
      if (tile === this._beforeFrame) {
        this._beforeFrame = tile.replacementNext;
      }
      return;
    }
    this.count++;
    if (head === undefined) {
      tile.replacementPrevious = undefined;
      tile.replacementNext = undefined;
      this.head = tile;
      this.tail = tile;
      return;
    }
    if (tile.replacementPrevious !== undefined || tile.replacementNext !== undefined) {
      this._remove(tile);
    }
    tile.replacementPrevious = undefined;
    tile.replacementNext = head;
    head.replacementPrevious = tile;
    this.head = tile;
  }
  /**
   * @internal
   * @param maximumTiles Prepared nonnegative soft target.
   * @returns No value; real loading eligibility and the frame boundary govern retirement.
   * @throws Actual resource cleanup failure.
   */
  trimTiles(maximumTiles: number): void {
    let tile = this.tail;
    let continueTrimming = true;
    while (
      continueTrimming &&
      this._beforeFrame !== undefined &&
      this.count > maximumTiles &&
      tile !== undefined
    ) {
      continueTrimming = tile !== this._beforeFrame;
      const previous = tile.replacementPrevious;
      if (tile.eligibleForUnloading) {
        tile.freeResources();
        this._remove(tile);
      }
      tile = previous;
    }
  }
  /**
   * @returns No value; Scene teardown frees all linked owners and clears the frame boundary.
   * @throws Actual resource retirement failure.
   */
  clear(): void {
    while (this.head !== undefined) {
      const tile = this.head;
      tile.freeResources();
      this._remove(tile);
    }
    this._beforeFrame = undefined;
  }
  /**
   * @private Remove only a proven member. Updating the old-frame marker is part of the native intrusive-list algorithm.
   */
  private _remove(tile: QuadtreeTile<T>): void {
    const previous = tile.replacementPrevious;
    const next = tile.replacementNext;
    if (tile === this._beforeFrame) {
      this._beforeFrame = next;
    }
    if (tile === this.head) {
      this.head = next;
    } else {
      previous!.replacementNext = next;
    }
    if (tile === this.tail) {
      this.tail = previous;
    } else {
      next!.replacementPrevious = previous;
    }
    tile.replacementPrevious = undefined;
    tile.replacementNext = undefined;
    this.count--;
  }
}
