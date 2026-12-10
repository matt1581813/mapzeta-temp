import type { ResourceClient, ResourceOperation } from './ResourceClient.js';
import { readFetchRequest } from '../../shared/data/ResourceRequest.js';
import type { EllipsoidTileRequest } from '../../shared/data/EllipsoidTile.js';
import { planTerrainRgbTile } from '../../shared/terrain/TerrainRgb.js';
import type {
  TerrainRgbConfiguration,
  TerrainRgbMesh,
  TerrainRgbPreparationRequest,
} from '../../shared/terrain/TerrainRgb.js';

interface Load {
  readonly id: number;
  readonly resolve: (mesh: TerrainRgbMesh) => void;
  readonly reject: (reason: unknown) => void;
  current: ResourceOperation<unknown> | undefined;
  priority: number;
}
let nextSource = 1;
/** Scene-side source owner. Fetches use existing server admission; decoding/meshing runs only in Resource Worker. */
export class TerrainRgbSourceLoader {
  private readonly _loads = new Map<number, Load>();
  private readonly _blobs = new Map<string, Blob>();
  private _bytes = 0;
  private _nextId = 1;
  private readonly _sourceId = nextSource++;
  private _closed = false;
  /**
   * @param resources Existing direct channel and publication budget.
   * @param source Immutable creation-time source configuration.
   */
  constructor(
    private readonly resources: ResourceClient,
    private readonly source: TerrainRgbConfiguration
  ) {}
  /** Load one tile with bounded sequential dependencies and shared in-flight HTTP identities.
   * @param tile Prepared geographic address/radii.
   * @param priority Existing spatial priority.
   * @returns Cancellable source operation; no GPU objects or frame scheduling are owned here.
   * @throws Error if this source has retired.
   */
  load(tile: EllipsoidTileRequest, priority: number): ResourceOperation<TerrainRgbMesh> {
    if (this._closed) {
      throw new Error('Terrain-RGB source retired.');
    }
    const id = this._nextId++;
    let resolve!: (mesh: TerrainRgbMesh) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<TerrainRgbMesh>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    const load: Load = { id, resolve, reject, current: undefined, priority };
    this._loads.set(id, load);
    void this._run(load, tile);
    return {
      id,
      promise,
      cancel: () => this._cancel(id),
      setPriority: (value: number) => {
        if (load.priority !== value) {
          load.priority = value;
          load.current?.setPriority(value);
        }
      },
    };
  }
  /**
   * @returns No value; cancellation rejects callers now while native tails keep the original ResourceClient credits.
   */
  destroy(): void {
    this._closed = true;
    for (const id of this._loads.keys()) {
      this._cancel(id);
    }
    this._blobs.clear();
    this._bytes = 0;
  }
  /**
   * @private Fetch complete PNG dependencies before admitting a CPU job; one-credit resource channels cannot deadlock.
   */
  private async _run(load: Load, tile: EllipsoidTileRequest): Promise<void> {
    try {
      const plan = planTerrainRgbTile(tile, this.source);
      const tiles: TerrainRgbPreparationRequest['tiles'][number][] = [];
      for (const address of plan.tiles) {
        const y = this.source.scheme === 'xyz' ? address.y : 2 ** plan.sourceLevel - address.y - 1;
        const url = this.source.url
          .replaceAll('{z}', String(plan.sourceLevel))
          .replaceAll('{x}', String(address.x))
          .replaceAll('{y}', String(y));
        const key = `terrainRgb:${this._sourceId}:${url}`;
        let blob = this._blobs.get(key);
        if (blob === undefined) {
          const request = this.resources.resolveRequest(readFetchRequest({ url, responseType: 'blob' }));
          const operation = this.resources.fetchPrepared(request, key, load.priority, undefined);
          load.current = operation;
          blob = (await operation.promise) as Blob;
          if (!this._loads.has(load.id)) {
            return;
          }
          if (blob.size > 8 * 1024 * 1024) {
            throw new Error('Terrain-RGB PNG exceeds 8 MiB.');
          }
          while (this._bytes + blob.size > 16 * 1024 * 1024 && this._blobs.size !== 0) {
            const oldest = this._blobs.keys().next().value!;
            this._bytes -= this._blobs.get(oldest)!.size;
            this._blobs.delete(oldest);
          }
          const previous = this._blobs.get(key);
          if (previous !== undefined) {
            this._bytes -= previous.size;
          }
          this._blobs.set(key, blob);
          this._bytes += blob.size;
        } else {
          this._blobs.delete(key);
          this._blobs.set(key, blob);
        }
        tiles.push({ ...address, key, blob });
      }
      if (!this._loads.has(load.id)) {
        return;
      }
      const operation = this.resources.requestTerrainRgb(
        { ...tile, source: this.source, plan, tiles },
        load.priority
      );
      load.current = operation;
      const mesh = await operation.promise;
      if (this._loads.delete(load.id)) {
        load.resolve(mesh);
      }
    } catch (error) {
      if (this._loads.delete(load.id)) {
        load.reject(error);
      }
    } finally {
      load.current = undefined;
    }
  }
  /**
   * @private The owner map distinguishes real cancellation from late completion without an extra RPC or timer.
   */
  private _cancel(id: number): void {
    const load = this._loads.get(id);
    if (load === undefined) {
      return;
    }
    this._loads.delete(id);
    load.current?.cancel();
    load.reject(new DOMException('Terrain-RGB loading aborted.', 'AbortError'));
  }
}
