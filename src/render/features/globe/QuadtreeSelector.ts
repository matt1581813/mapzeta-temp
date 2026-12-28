import { Cartographic, DeveloperError, Rectangle } from '@cesium/core';
import { QuadtreeTile, TileLoadState, TileSelection } from './QuadtreeTile.js';
import type { TileContent } from './QuadtreeTile.js';
import type { TilingScheme } from '../../../shared/tiling/TilingScheme.js';

/** Values prepared once by the Scene view owner; selection does not clone camera state or read a snapshot per tile. */
export interface SelectionFrame {
  frameNumber: number;
  cameraPositionCartographic: Cartographic | undefined;
  cameraReferenceOriginCartographic?: Cartographic;
}
/** Actual content/visibility boundary. Methods are fixed by the Scene provider; this is not a Worker RPC or user callback poll. */
export interface SelectionProvider<T extends TileContent> {
  readonly tilingScheme: TilingScheme;
  computeVisibility(tile: QuadtreeTile<T>, frame: SelectionFrame): boolean;
  computeScreenSpaceError(tile: QuadtreeTile<T>, frame: SelectionFrame): number;
  canRefine(tile: QuadtreeTile<T>): boolean;
  hasDrawableContent(tile: QuadtreeTile<T>): boolean;
  /** Optional composed-content publication gate; missing imagery must not mark already-complete terrain as needing a reload. */
  hasReadyReplacementContent?(tile: QuadtreeTile<T>): boolean;
  canRenderWithoutLosingDetail(tile: QuadtreeTile<T>): boolean;
  computeLoadPriority(tile: QuadtreeTile<T>, frame: SelectionFrame): number;
  markVisited(tile: QuadtreeTile<T>): void;
}
interface Details {
  allRenderable: boolean;
  allDrawable: boolean;
  anyPrevious: boolean;
  hasSkippedPrevious: boolean;
  waiting: number;
}
const childOrders: readonly (readonly number[])[] = [
  [2, 3, 0, 1],
  [0, 2, 1, 3],
  [3, 2, 1, 0],
  [1, 0, 3, 2],
];

/** Original Cesium 3D traversal and WebGPU drawable-coverage fallback, with prepared typed inputs and retained output storage. */
export class QuadtreeSelector<T extends TileContent> {
  readonly roots: QuadtreeTile<T>[];
  readonly rendered: QuadtreeTile<T>[] = [];
  /** Coherent intended cover prepared behind the actual ancestor draw list; no unready child is promoted by this list. */
  readonly preparationCoverage: QuadtreeTile<T>[] = [];
  preparationRevision = 0;
  /** Desired coarser composed content, prepared while finer descendants still provide the actual cover. Not part of the nonoverlapping fill cover. */
  readonly contentRequired: QuadtreeTile<T>[] = [];
  private readonly _previousPreparation: QuadtreeTile<T>[] = [];
  readonly high: QuadtreeTile<T>[] = [];
  readonly medium: QuadtreeTile<T>[] = [];
  readonly low: QuadtreeTile<T>[] = [];
  /** Pending original height-update demand; its consumer clears entries after actual processing. */
  readonly heightRequired: QuadtreeTile<T>[] = [];
  private readonly _provider: SelectionProvider<T>;
  private readonly _rootDetails: Details[];
  private readonly _quads: Details[][] = [];
  private readonly _replacementReady: (tile: QuadtreeTile<T>) => boolean;
  private readonly _coarseningReady: (tile: QuadtreeTile<T>) => boolean;
  private _maximumScreenSpaceError: number;
  private _loadingDescendantLimit: number;
  private _preloadAncestors: boolean;
  private _preloadSiblings: boolean;
  private _lastFrame = -1;
  private _frame!: SelectionFrame;
  private readonly _center = new Cartographic();

  /**
   * @param provider Actual Scene content owner.
   * @param options Positive SSE=2, descendant limit=20, preloadAncestors=true, preloadSiblings=false.
   * @throws TypeError/DeveloperError for invalid new configuration or missing provider.
   */
  constructor(
    provider: SelectionProvider<T>,
    options: {
      readonly maximumScreenSpaceError?: number;
      readonly loadingDescendantLimit?: number;
      readonly preloadAncestors?: boolean;
      readonly preloadSiblings?: boolean;
    } = {}
  ) {
    if (provider === undefined) {
      throw new DeveloperError('tileProvider is required.');
    }
    const sse = options.maximumScreenSpaceError ?? 2;
    const limit = options.loadingDescendantLimit ?? 20;
    const ancestors = options.preloadAncestors ?? true;
    const siblings = options.preloadSiblings ?? false;
    if (
      !Number.isFinite(sse) ||
      sse <= 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 0 ||
      typeof ancestors !== 'boolean' ||
      typeof siblings !== 'boolean'
    ) {
      throw new TypeError('Invalid quadtree selection configuration.');
    }
    this._provider = provider;
    this._replacementReady =
      provider.hasReadyReplacementContent === undefined
        ? _alwaysReady
        : provider.hasReadyReplacementContent.bind(provider);
    this._coarseningReady =
      provider.hasReadyReplacementContent === undefined
        ? _alwaysReady
        : provider.canRenderWithoutLosingDetail.bind(provider);
    this._maximumScreenSpaceError = sse;
    this._loadingDescendantLimit = limit;
    this._preloadAncestors = ancestors;
    this._preloadSiblings = siblings;
    this.roots = QuadtreeTile.createLevelZeroTiles<T>(provider.tilingScheme);
    this._rootDetails = this.roots.map(_details);
  }
  /**
   * @internal
   * @param frame Prepared current view and native-style selection ordinal.
   * @returns Retained render list; provider exceptions propagate without a fabricated successful selection.
   */
  select(frame: SelectionFrame): readonly QuadtreeTile<T>[] {
    this._frame = frame;
    this.rendered.length = 0;
    this.preparationCoverage.length = 0;
    this.contentRequired.length = 0;
    this.high.length = 0;
    this.medium.length = 0;
    this.low.length = 0;
    this.roots.sort(this._compareRoots);
    for (let i = 0; i < this.roots.length; i++) {
      const tile = this.roots[i]!;
      this._provider.markVisited(tile);
      if (!tile.renderable) {
        this._queue(this.high, tile);
      } else {
        this._visitIfVisible(tile, false, this._rootDetails[i]!);
      }
    }
    this._lastFrame = frame.frameNumber;
    this._updatePreparationRevision();
    return this.rendered;
  }
  /**
   * @internal
   * @param value Positive target already admitted at Globe configuration ingress.
   * @returns No value; later selections consume the updated scalar directly.
   */
  setMaximumScreenSpaceError(value: number): void {
    this._maximumScreenSpaceError = value;
  }
  /**
   * @internal Update Cesium-aligned low-priority ancestor preloading without recreating the quadtree.
   */
  setPreloadAncestors(value: boolean): void {
    this._preloadAncestors = value;
  }
  /**
   * @internal Update Cesium-aligned low-priority sibling preloading without recreating the quadtree.
   */
  setPreloadSiblings(value: boolean): void {
    this._preloadSiblings = value;
  }
  /**
   * @internal Update Cesium-aligned loading descendant ceiling without recreating the quadtree.
   */
  setLoadingDescendantLimit(value: number): void {
    this._loadingDescendantLimit = value;
  }

  /**
   * @private Root order uses the original geodetic center distance, with one reusable center scratch.
   */
  private readonly _compareRoots = (a: QuadtreeTile<T>, b: QuadtreeTile<T>): number => {
    const p = this._frame.cameraPositionCartographic;
    if (p === undefined) {
      return 0;
    }
    Rectangle.center(a.rectangle, this._center);
    const ax = this._center.longitude - p.longitude;
    const ay = this._center.latitude - p.latitude;
    Rectangle.center(b.rectangle, this._center);
    const bx = this._center.longitude - p.longitude;
    const by = this._center.latitude - p.latitude;
    return ax * ax + ay * ay - bx * bx - by * by;
  };
  /**
   * @private Each actual load demand retains its original queue priority and provider-defined spatial priority.
   */
  private _queue(queue: QuadtreeTile<T>[], tile: QuadtreeTile<T>): void {
    if (!tile.needsLoading) {
      return;
    }
    tile.loadPriority = this._provider.computeLoadPriority(tile, this._frame);
    queue.push(tile);
  }
  /**
   * @private DONE native data can lose its GPU publication. Re-enter bounded loading and use the same ancestor fallback.
   */
  private _drawable(tile: QuadtreeTile<T>): boolean {
    const drawable = this._provider.hasDrawableContent(tile);
    if (!drawable && tile.state === TileLoadState.DONE) {
      tile.state = TileLoadState.LOADING;
      this._queue(this.medium, tile);
    }
    return drawable;
  }
  /**
   * @private Reuse output details while preserving the distinction between data renderability and actual published coverage.
   */
  private _describe(tile: QuadtreeTile<T>, previous: TileSelection, result: Details): void {
    result.allRenderable = tile.renderable;
    result.allDrawable = this._drawable(tile) && this._replacementReady(tile);
    result.anyPrevious = previous === TileSelection.RENDERED;
    result.hasSkippedPrevious = false;
    result.waiting = tile.renderable ? 0 : 1;
  }
  /**
   * @private A selected new tile carries height-update demand; previously selected coverage does not enqueue it every frame.
   */
  private _render(
    tile: QuadtreeTile<T>,
    previous: TileSelection,
    result: Details,
    updateHeight = true
  ): void {
    this.rendered.push(tile);
    this.preparationCoverage.push(tile);
    this._describe(tile, previous, result);
    tile.lastSelectionFrame = this._frame.frameNumber;
    tile.lastSelection = TileSelection.RENDERED;
    if (updateHeight && !result.anyPrevious) {
      this.heightRequired.push(tile);
    }
  }
  /**
   * @private Visibility rejection removes coverage but can retain camera-needed terrain or configured preloads.
   */
  private _visitIfVisible(tile: QuadtreeTile<T>, ancestorMeetsSse: boolean, result: Details): void {
    if (this._provider.computeVisibility(tile, this._frame)) {
      this._visit(tile, ancestorMeetsSse, result);
      return;
    }
    this._provider.markVisited(tile);
    result.allRenderable = true;
    result.allDrawable = true;
    result.anyPrevious = false;
    result.hasSkippedPrevious = false;
    result.waiting = 0;
    const p = this._frame.cameraPositionCartographic;
    const origin = this._frame.cameraReferenceOriginCartographic;
    const needed =
      (p !== undefined && Rectangle.contains(tile.rectangle, p)) ||
      (origin !== undefined && Rectangle.contains(tile.rectangle, origin));
    if (needed) {
      if (!tile.renderable) {
        this._queue(this.medium, tile);
      }
      const previous = tile.lastSelectionFrame === this._lastFrame ? tile.lastSelection : TileSelection.NONE;
      if (previous !== TileSelection.CULLED_BUT_NEEDED && previous !== TileSelection.RENDERED) {
        this.heightRequired.push(tile);
      }
      tile.lastSelection = TileSelection.CULLED_BUT_NEEDED;
    } else {
      if (this._preloadSiblings || tile.level === 0) {
        this._queue(this.low, tile);
      }
      tile.lastSelection = TileSelection.CULLED;
    }
    tile.lastSelectionFrame = this._frame.frameNumber;
  }
  /**
   * @private Traverse a visible subtree. Recursion advances one depth and stops at SSE or actual provider availability.
   */
  private _visit(tile: QuadtreeTile<T>, ancestorMeetsSse: boolean, result: Details): void {
    this._provider.markVisited(tile);
    const meetsSse =
      this._provider.computeScreenSpaceError(tile, this._frame) < this._maximumScreenSpaceError;
    const previous = tile.lastSelectionFrame === this._lastFrame ? tile.lastSelection : TileSelection.NONE;
    if (meetsSse || ancestorMeetsSse) {
      // DONE belongs to terrain here. A composed provider must also finish its desired imagery before replacing detailed children.
      const original = previous & 3;
      const renderable =
        original === TileSelection.RENDERED ||
        original === TileSelection.CULLED ||
        previous === TileSelection.NONE ||
        (tile.state === TileLoadState.DONE && this._coarseningReady(tile)) ||
        this._provider.canRenderWithoutLosingDetail(tile);
      if (renderable) {
        if (meetsSse) {
          this._queue(this.medium, tile);
        }
        this._render(tile, previous, result);
        return;
      }
      ancestorMeetsSse = true;
      if (meetsSse) {
        this._queue(this.high, tile);
        this.contentRequired.push(tile);
      }
    }
    if (!this._provider.canRefine(tile)) {
      this._render(tile, previous, result, false);
      this._queue(this.high, tile);
      return;
    }
    const children = tile.children;
    if (
      children[0]!.upsampledFromParent &&
      children[1]!.upsampledFromParent &&
      children[2]!.upsampledFromParent &&
      children[3]!.upsampledFromParent
    ) {
      this._render(tile, previous, result);
      this._queue(this.medium, tile);
      for (const child of children) {
        this._provider.markVisited(child);
      }
      return;
    }
    tile.lastSelectionFrame = this._frame.frameNumber;
    tile.lastSelection = TileSelection.REFINED;
    const first = this.rendered.length;
    const preparation = this.preparationCoverage.length;
    const content = this.contentRequired.length;
    const low = this.low.length;
    const medium = this.medium.length;
    const high = this.high.length;
    const height = this.heightRequired.length;
    this._visitChildren(children, ancestorMeetsSse, result);
    if (first === this.rendered.length) {
      return;
    }
    let queued = false;
    const ancestorDrawable = this._provider.hasDrawableContent(tile) && this._replacementReady(tile);
    const canFallbackToAncestor = !result.anyPrevious || (ancestorDrawable && !result.hasSkippedPrevious);
    if ((!result.allRenderable && !result.anyPrevious) || (!result.allDrawable && canFallbackToAncestor)) {
      // Published siblings cannot cover a missing new fill. Remove the entire descendant selection before adding one ancestor.
      for (let i = first; i < this.rendered.length; i++) {
        let descendant: QuadtreeTile<T> | undefined = this.rendered[i]!;
        while (descendant !== undefined && descendant !== tile && (descendant.lastSelection & 4) === 0) {
          descendant.lastSelection |= 4;
          descendant = descendant.parent;
        }
      }
      this.rendered.length = first;
      this.heightRequired.length = height;
      this.rendered.push(tile);
      tile.lastSelection = TileSelection.RENDERED;
      const wasRendered = previous === TileSelection.RENDERED;
      if (!result.anyPrevious && !wasRendered && result.waiting > this._loadingDescendantLimit) {
        this.low.length = low;
        this.medium.length = medium;
        this.high.length = high;
        this.preparationCoverage.length = preparation;
        this.contentRequired.length = content;
        this.preparationCoverage.push(tile);
        this._queue(this.medium, tile);
        result.waiting = tile.renderable ? 0 : 1;
        queued = true;
      }
      result.allRenderable = tile.renderable;
      result.allDrawable = this._drawable(tile) && this._replacementReady(tile);
      result.anyPrevious = wasRendered;
      result.hasSkippedPrevious = false;
      if (!wasRendered) {
        this.heightRequired.push(tile);
      }
    } else if (!result.allDrawable) {
      // Preserve already-rendered high-res descendants when intermediate ancestors were skipped (unloaded),
      // so a newly entering edge tile cannot cascade rollback all the way back to Level 0.
      result.allRenderable = true;
      result.allDrawable = true;
      result.hasSkippedPrevious = true;
    }
    if (this._preloadAncestors && !queued) {
      this._queue(this.low, tile);
    }
  }
  /**
   * @private Compare stable tile identities without snapshots/keys; unchanged covers do not restart asynchronous preparation.
   */
  private _updatePreparationRevision(): void {
    const current = this.preparationCoverage;
    const previous = this._previousPreparation;
    let changed = current.length !== previous.length;
    for (let i = 0; i < current.length; i++) {
      if (previous[i] !== current[i]) {
        previous[i] = current[i]!;
        changed = true;
      }
    }
    previous.length = current.length;
    if (changed) {
      this.preparationRevision++;
    }
  }
  /**
   * @private Four retained per-depth summaries combine exact native SW/SE/NW/NE near-to-far visitation.
   */
  private _visitChildren(
    children: readonly QuadtreeTile<T>[],
    ancestorMeetsSse: boolean,
    result: Details
  ): void {
    const southwest = children[2]!;
    const p = this._frame.cameraPositionCartographic;
    const quadrant =
      p === undefined
        ? 0
        : p.longitude < southwest.rectangle.east
          ? p.latitude < southwest.rectangle.north
            ? 0
            : 1
          : p.latitude < southwest.rectangle.north
            ? 2
            : 3;
    const order = childOrders[quadrant]!;
    let summaries = this._quads[southwest.level];
    if (summaries === undefined) {
      summaries = [_details(), _details(), _details(), _details()];
      this._quads[southwest.level] = summaries;
    }
    for (const index of order) {
      this._visitIfVisible(children[index]!, ancestorMeetsSse, summaries[index]!);
    }
    result.allRenderable = true;
    result.allDrawable = true;
    result.anyPrevious = false;
    result.hasSkippedPrevious = false;
    result.waiting = 0;
    for (let index = 0; index < summaries.length; index++) {
      const child = summaries[index]!;
      result.allRenderable &&= child.allRenderable;
      result.allDrawable &&= child.allDrawable;
      result.anyPrevious ||= child.anyPrevious;
      if (
        child.hasSkippedPrevious ||
        (child.anyPrevious &&
          children[index]!.lastSelection === TileSelection.REFINED &&
          !this._provider.hasDrawableContent(children[index]!))
      ) {
        result.hasSkippedPrevious = true;
      }
      result.waiting += child.waiting;
    }
  }
}
/**
 * @private Allocate traversal storage only when a real root/depth first appears, never on unchanged frames.
 */
function _details(): Details {
  return {
    allRenderable: true,
    allDrawable: true,
    anyPrevious: false,
    hasSkippedPrevious: false,
    waiting: 0,
  };
}
/**
 * @private Geometry-only providers have no second composed-content publication boundary.
 */
function _alwaysReady(): boolean {
  return true;
}
