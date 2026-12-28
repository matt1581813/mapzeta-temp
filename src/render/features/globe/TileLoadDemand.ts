import { TileSelection } from './QuadtreeTile.js';
import type { QuadtreeTile, TileContent } from './QuadtreeTile.js';

/** Selection-owned arrays. The optional low-priority list is compacted in place after reconciliation. */
export interface LoadDemandLists<T extends TileContent> {
  readonly rendered: QuadtreeTile<T>[];
  readonly high: QuadtreeTile<T>[];
  readonly medium: QuadtreeTile<T>[];
  readonly low: QuadtreeTile<T>[];
  readonly heightRequired: QuadtreeTile<T>[];
}
/** A demand change cancels unfinished work; it is not an instruction to evict ready cached geometry. */
export type TileDiscardReason = 'outside-demand-region' | 'obsolete-lod' | 'owner-destroyed';

// Shared stamps avoid equal epochs when independent trees are reconciled in an interleaved Scene turn.
let nextEpoch = 0;

/** Original incremental quadtree demand, separated from the GPU/terrain owner's cancellation and LRU retirement. */
export class TileLoadDemand<T extends TileContent> {
  readonly members = new Set<QuadtreeTile<T>>();
  suspended = false;
  /** Retain culled low-priority preloads (used when `preloadSiblings` is enabled). */
  preserveCulledLow = false;
  departedTiles = 0;
  private readonly _lists: LoadDemandLists<T>;
  private readonly _cancel: (tile: QuadtreeTile<T>, reason: TileDiscardReason) => void;
  private readonly _departed: QuadtreeTile<T>[] = [];
  private _ready = false;
  private _destroyed = false;

  /**
   * Retain the actual selector lists and the content owner's fixed cancellation entry.
   * @param lists Render, high/medium/low load and pending height lists; their identities remain stable.
   * @param cancel Called only after the complete new membership is published, including all required ancestors.
   */
  constructor(lists: LoadDemandLists<T>, cancel: (tile: QuadtreeTile<T>, reason: TileDiscardReason) => void) {
    this._lists = lists;
    this._cancel = cancel;
  }

  /**
   * @param tile Owner of unfinished preparation.
   * @returns Actual discard reason, or undefined while demanded or selection is not authoritative.
   */
  discardReason(tile: QuadtreeTile<T>): TileDiscardReason | undefined {
    if (this._destroyed) {
      return 'owner-destroyed';
    }
    if (!this._ready || this.suspended || this.members.has(tile)) {
      return undefined;
    }
    return tile.lastSelection === TileSelection.CULLED ? 'outside-demand-region' : 'obsolete-lod';
  }

  /**
   * Publish completed selection demand, then cancel only departed unfinished work.
   * @returns No value; unchanged frames stamp existing tiles without mutating Set membership or allocating a replacement set.
   * @throws Actual cancellation errors, after releasing this operation's scratch references.
   */
  update(): void {
    if (this.suspended) {
      return;
    }
    const epoch = ++nextEpoch;
    const lists = this._lists;
    this._mark(lists.rendered, epoch, false);
    this._mark(lists.high, epoch, false);
    this._mark(lists.medium, epoch, false);
    this._mark(lists.low, epoch, !this.preserveCulledLow);
    this._mark(lists.heightRequired, epoch, false);
    // A culled preload may still be required as another member's ancestor. Prune only after all five sources are marked.
    let kept = 0;
    for (let i = 0; i < lists.low.length; i++) {
      const tile = lists.low[i]!;
      if (tile.demandEpoch === epoch) {
        lists.low[kept++] = tile;
      }
    }
    lists.low.length = kept;
    for (const tile of this.members) {
      if (tile.demandEpoch !== epoch) {
        this.members.delete(tile);
        this._departed.push(tile);
      }
    }
    this._ready = true;
    if (this._departed.length === 0) {
      return;
    }
    try {
      for (let i = 0; i < this._departed.length; i++) {
        const tile = this._departed[i]!;
        this.departedTiles++;
        this._cancel(
          tile,
          tile.lastSelection === TileSelection.CULLED ? 'outside-demand-region' : 'obsolete-lod'
        );
      }
    } finally {
      this._departed.length = 0;
    }
  }

  /**
   * @returns No value; publish destruction before cancelling retained work. Ready GPU/CPU content remains the actual owner's responsibility.
   * @throws Actual cancellation failure after clearing scratch.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const tile of this.members) {
      this._departed.push(tile);
    }
    this.members.clear();
    try {
      for (let i = 0; i < this._departed.length; i++) {
        this._cancel(this._departed[i]!, 'owner-destroyed');
      }
    } finally {
      this._departed.length = 0;
    }
  }

  /**
   * @private Mark each demanded parent chain up to its root or an already marked ancestor. Existing members are stamped without re-adding them.
   */
  private _mark(list: readonly QuadtreeTile<T>[], epoch: number, skipCulled: boolean): void {
    for (let i = 0; i < list.length; i++) {
      const tile = list[i]!;
      if (skipCulled && tile.level > 0 && tile.lastSelection === TileSelection.CULLED) {
        continue;
      }
      for (
        let dependency: QuadtreeTile<T> | undefined = tile;
        dependency !== undefined && dependency.demandEpoch !== epoch;
        dependency = dependency.parent
      ) {
        dependency.demandEpoch = epoch;
        if (!this.members.has(dependency)) {
          this.members.add(dependency);
        }
      }
    }
  }
}
