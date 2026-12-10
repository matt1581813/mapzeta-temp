import type { Ellipsoid } from '@cesium/core';
import type {
  TerrainFillInput,
  TerrainFillSource,
  TerrainMeshData,
} from '../../../shared/terrain/TerrainMeshData.js';
import type { QuadtreeTile, TileContent } from './QuadtreeTile.js';

/** Immutable mesh identity and its actual geographic owner; dirty reflects the owner's pending fill changes. */
export interface TerrainFillNeighbor<T extends TileContent> extends TerrainFillSource {
  readonly tile: QuadtreeTile<T>;
  readonly mesh: TerrainMeshData;
}
/** Terrain is a real publication, while a fill owns independent input dependencies and prepared geometry. */
export interface TerrainFillContent<T extends TerrainFillContent<T>> extends TileContent {
  terrainSource: TerrainFillNeighbor<T> | undefined;
  fill: TerrainFill<T> | undefined;
}
/** Scene preparation boundary: immediate CPU tests and asynchronous Resource work obey the same readiness condition. */
export interface TerrainFillPreparer<T extends TerrainFillContent<T>> {
  createFill(tile: QuadtreeTile<T>): TerrainFill<T>;
  /** Return false while preparation is pending; resume traversal only after the actual result is published. */
  prepareFill(fill: TerrainFill<T>): boolean;
}

/** Original ordered fill neighborhood with explicit CPU-output identity and publication revision. */
export class TerrainFill<T extends TerrainFillContent<T>> implements TerrainFillInput {
  generateNormals?: boolean;
  readonly west: TerrainFillNeighbor<T>[] = [];
  readonly south: TerrainFillNeighbor<T>[] = [];
  readonly east: TerrainFillNeighbor<T>[] = [];
  readonly north: TerrainFillNeighbor<T>[] = [];
  southwest: TerrainFillNeighbor<T> | undefined;
  southeast: TerrainFillNeighbor<T> | undefined;
  northwest: TerrainFillNeighbor<T> | undefined;
  northeast: TerrainFillNeighbor<T> | undefined;
  readonly ellipsoid: Ellipsoid;
  source: TerrainFillNeighbor<T> | undefined;
  changedThisFrame = true;
  visitedEpoch = -1;
  enqueuedEpoch = -1;
  revision = 1;

  /**
   * @param tile Stable owning quadtree identity.
   * @param maximumGeometricError Prepared level error.
   * @param minimumHeight Initial surface lower bound.
   * @param maximumHeight Initial surface upper bound.
   */
  constructor(
    readonly tile: QuadtreeTile<T>,
    readonly maximumGeometricError: number,
    readonly minimumHeight: number,
    readonly maximumHeight: number
  ) {
    this.ellipsoid = tile.tilingScheme.ellipsoid;
  }

  /**
   * @internal Mark a changed mesh dependency once it is actually replaced; stable neighbors do not invalidate the fill.
   * @returns No value.
   */
  markChanged(): void {
    this.changedThisFrame = true;
    this.revision++;
  }

  /**
   * Publish one CPU result only if its original dependency revision still owns the fill.
   * @param mesh Actual produced geometry, with no pending resource work hidden by this publication.
   * @param expectedRevision Captured before preparing the mesh.
   * @returns False for a late result after changed neighbors or retirement; the caller retains that unused result.
   */
  publish(mesh: TerrainMeshData, expectedRevision: number): boolean {
    // A real asynchronous result may outlive neighbor replacement/clear. This is a publication-state check, never frame-time parameter validation.
    if (expectedRevision !== this.revision) {
      return false;
    }
    this.source = new FillSource(this.tile, mesh);
    this.changedThisFrame = false;
    return true;
  }

  /** Release dependency references and invalidate already-started CPU results.
   * @returns No value; actual GPU resources belong to the Scene owner.
   */
  clear(): void {
    this.revision++;
    this.source = undefined;
    this.west.length = 0;
    this.south.length = 0;
    this.east.length = 0;
    this.north.length = 0;
    this.southwest = undefined;
    this.southeast = undefined;
    this.northwest = undefined;
    this.northeast = undefined;
    this.changedThisFrame = true;
  }
}

/** One immutable mesh record per prepared result, instead of rebuilding edge wrappers on each traversal. */
class FillSource<T extends TerrainFillContent<T>> implements TerrainFillNeighbor<T> {
  /**
   * @param tile Source identity, whose current fill is the original meshIsUsable owner.
   * @param mesh This exact result identity.
   */
  constructor(
    readonly tile: QuadtreeTile<T>,
    readonly mesh: TerrainMeshData
  ) {}
  /** Dirty source corners must be ignored even if an older mesh identity still exists in a neighbor edge. */
  get dirty(): boolean {
    return this.tile.data?.fill?.changedThisFrame ?? false;
  }
}
