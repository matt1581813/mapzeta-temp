import { estimateTerrainRgbGeometricError } from '../../../shared/terrain/TerrainRgb.js';
import { estimateQuantizedMeshGeometricError } from '../../../shared/terrain/QuantizedMesh.js';
import type { TerrainSourceConfiguration } from '../../../shared/terrain/QuantizedMesh.js';
import { computeTileInitialHeightBounds } from '../../../shared/terrain/ApproximateTerrainHeights.js';
import { Cartesian3, Matrix4 } from '@cesium/core';
import type { EllipsoidTileRequest } from '../../../shared/data/EllipsoidTile.js';
import type { IndexedDraw } from '../../gpu/IndexedDraw.js';
import type { ResourceOperation } from '../../resources/ResourceClient.js';
import type { TerrainMeshData } from '../../../shared/terrain/TerrainMeshData.js';
import type { QuadtreeTile } from './QuadtreeTile.js';
import type { TerrainFill, TerrainFillContent, TerrainFillNeighbor } from './TerrainFill.js';
import type { GlobeSurface } from './GlobeSurface.js';
import { TileBoundingRegion } from './TileBoundingRegion.js';
import type { TileSurfacePublication } from './TileSurfacePublication.js';
import { TemporalTileState } from '../temporalReconstruction/TemporalSurfaceState.js';

/** Stable draw values and the exact view revision used to write them; a newly published tile always gets its first MVP. */
export interface EllipsoidSurfaceDraw {
  readonly command: IndexedDraw;
  readonly world: Matrix4;
  readonly mvp: Matrix4;
  readonly values: {
    readonly mvp: Float64Array<ArrayBuffer>;
    readonly color: number[];
    readonly center: number[];
    readonly anchorHigh: number[];
    readonly anchorLow: number[];
    readonly cameraHigh: number[];
    readonly cameraLow: number[];
  };
  viewRevision: number;
  projectionRevision: number;
  projectionSource?: Matrix4;
}

/** One actual tile's bounds, CPU request and published GPU ownership. Culling metadata alone never implies refinable terrain. */
export class EllipsoidSurfaceTile implements TerrainFillContent<EllipsoidSurfaceTile> {
  /** One resource-free conservative flag shared by the actual terrain and all ordered imagery batches. */
  readonly temporalState = new TemporalTileState();
  bounds: TileBoundingRegion;
  rawMinimumHeight = 0;
  rawMaximumHeight = 0;
  rawSkirtHeight = 0;
  readonly request: EllipsoidTileRequest;
  readonly geometricError: number;
  horizonPoint: Cartesian3 | undefined;
  terrainReady = false;
  loading = false;
  cancelled = false;
  queueFrame = -1;
  retryFrame = 0;
  loadFailures = 0;
  operation: ResourceOperation<unknown> | undefined;
  sourceOperation: ResourceOperation<unknown> | undefined;
  publication: TileSurfacePublication | undefined;
  terrainPreparation: TileSurfacePublication | undefined;
  fillPreparation: TileSurfacePublication | undefined;
  fillOperation: ResourceOperation<unknown> | undefined;
  fillLoading = false;
  fillCancelled = false;
  fillRetryFrame = 0;
  fillDemandRevision = -1;
  /** Actual CPU geometry for neighboring fills. These references retire with the tile's GPU/cache ownership. */
  terrainSource: TerrainFillNeighbor<EllipsoidSurfaceTile> | undefined;
  fill: TerrainFill<EllipsoidSurfaceTile> | undefined;

  /**
   * @param owner Sole surface GPU/lifecycle owner.
   * @param tile Original stable geographic identity.
   * @param radii Admitted globe radii shared with Resource Worker jobs.
   */
  constructor(
    private readonly owner: GlobeSurface,
    readonly tile: QuadtreeTile<EllipsoidSurfaceTile>,
    radii: readonly [number, number, number],
    source?: TerrainSourceConfiguration
  ) {
    const initialBounds =
      source === undefined
        ? undefined
        : computeTileInitialHeightBounds(
            tile.level,
            tile.x,
            tile.y,
            tile.rectangle,
            tile.tilingScheme.ellipsoid,
            source.kind === 'terrainRgb' ? source.bounds : [-180, -90, 180, 90],
            source.heightRange
          );
    if (initialBounds !== undefined) {
      this.rawMinimumHeight = initialBounds.minimumHeight;
      this.rawMaximumHeight = initialBounds.maximumHeight;
    }
    this.bounds = new TileBoundingRegion({
      rectangle: tile.rectangle,
      ellipsoid: tile.tilingScheme.ellipsoid,
      ...(initialBounds === undefined ? {} : initialBounds),
    });
    this.request = { x: tile.x, y: tile.y, level: tile.level, radii };
    this.geometricError =
      source === undefined
        ? (tile.tilingScheme.ellipsoid.maximumRadius * 2 * Math.PI * 0.25) / (64 * 2) / 2 ** tile.level
        : source.kind === 'quantizedMesh'
          ? estimateQuantizedMeshGeometricError(tile.tilingScheme.ellipsoid.maximumRadius, tile.level)
          : estimateTerrainRgbGeometricError(
              tile.tilingScheme.ellipsoid.maximumRadius,
              source.gridSize,
              tile.level
            );
  }
  /** In-flight binding/native tails must retire before LRU reuses this data identity. */
  get eligibleForUnloading(): boolean {
    return !this.loading && !this.fillLoading;
  }
  /** Only an atomically committed publication contributes commands to ordinary terrain drawing. */
  get draw(): EllipsoidSurfaceDraw | undefined {
    return this.publication?.draw;
  }
  /** The height/pick consumer reads only actual committed geometry, including retained culled cache entries. */
  get renderedMesh(): TerrainMeshData | undefined {
    return this.publication === undefined
      ? undefined
      : this.publication.kind === 'terrain'
        ? this.terrainSource!.mesh
        : this.fill!.source!.mesh;
  }
  /**
   * @returns No value; delegate cancellation, binding/slot/buffer release to their real shared owner.
   */
  freeResources(): void {
    this.owner.retireTile(this);
  }
}
