import { reconcileTerrainNormalEdges } from '../../../shared/terrain/reconcileTerrainNormalEdges.js';
import type { TerrainNormalPatch } from '../../../shared/terrain/reconcileTerrainNormalEdges.js';
import type { EllipsoidSurfaceTile } from './EllipsoidSurfaceTile.js';
import type { QuadtreeTile } from './QuadtreeTile.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { TileSurfacePublication } from './TileSurfacePublication.js';

/** Same-Scene normal continuity owner. Stable frames only compare cover membership and actual publication identities; arrays and GPU buffers are retained. */
export class TerrainNormalSeams {
  private readonly _cover = new Map<QuadtreeTile<EllipsoidSurfaceTile>, TileSurfacePublication>();
  /**
   * @param backend Existing GPU resource/submission owner.
   */
  constructor(private readonly backend: WebGPUBackend) {}
  /** Prepare only changed actual covers and geometry publications.
   * @param tiles Actual drawn terrain/fill tiles, including retained ancestor cover.
   * @returns Whether real normal-buffer contents changed, requiring one temporal material invalidation.
   */
  update(tiles: readonly QuadtreeTile<EllipsoidSurfaceTile>[]): boolean {
    // Selection precedes demand/LRU reconciliation, which can retire a fill before draw collection.
    // Match GlobeSurface's actual drawable-publication contract; this is a lifecycle decision, not parameter validation.
    let count = 0;
    let same = true;
    for (const tile of tiles) {
      const publication = tile.data?.publication;
      if (publication === undefined) {
        continue;
      }
      count++;
      if (this._cover.get(tile) !== publication) {
        same = false;
      }
    }
    if (same && count === this._cover.size) {
      return false;
    }
    // Loading a hidden parent/sibling advances Globe's height revision but cannot change the drawn normals.
    // Retain actual publication identities instead, including a fill-to-real replacement of the same tile.
    this._cover.clear();
    const patches: TerrainNormalPatch[] = [];
    for (const tile of tiles) {
      const data = tile.data;
      const publication = data?.publication;
      if (publication === undefined) {
        continue;
      }
      const mesh = data!.renderedMesh!;
      this._cover.set(tile, publication);
      if (mesh.normals !== undefined && publication.normalWork !== undefined) {
        patches.push({
          x: tile.x,
          y: tile.y,
          level: tile.level,
          mesh: mesh as TerrainNormalPatch['mesh'],
          values: publication.normalWork,
        });
      }
    }
    reconcileTerrainNormalEdges(patches);
    let changed = false;
    for (const publication of this._cover.values()) {
      const work = publication.normalWork;
      const values = publication.normalValues;
      if (work === undefined || values === undefined) {
        continue;
      }
      let different = false;
      for (let i = 0; i < work.length; i++) {
        if (work[i] !== values[i]) {
          different = true;
          break;
        }
      }
      if (different) {
        this.backend.device.queue.writeBuffer(
          publication.normals!,
          0,
          work.buffer,
          work.byteOffset,
          work.byteLength
        );
        values.set(work);
        changed = true;
      }
    }
    return changed;
  }
  /**
   * @returns No value; drop tile references when the owning globe retires.
   */
  destroy(): void {
    this._cover.clear();
  }
}
