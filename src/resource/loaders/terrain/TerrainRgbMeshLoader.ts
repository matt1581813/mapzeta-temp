import { decodeTerrainRgbPng } from './decodeTerrainRgbPng.js';
import type { TerrainRgbPng } from './decodeTerrainRgbPng.js';
import { createTerrainRgbMesh } from './createTerrainRgbMesh.js';
import type {
  TerrainRgbPreparationRequest,
  TerrainRgbRaster,
  TerrainRgbMesh,
} from '../../../shared/terrain/TerrainRgb.js';

/** Resource-runtime-local decoded DEM cache. Ready storage is bounded to 64 MiB; pending work is bounded by native jobs. */
export class TerrainRgbMeshLoader {
  private readonly _ready = new Map<string, TerrainRgbPng>();
  private readonly _pending = new Map<string, Promise<TerrainRgbPng>>();
  private _bytes = 0;
  private _closed = false;
  /** Prepare a geographic tile using shared immutable decoded rasters.
   * @param request Admitted mesh work with private per-source cache keys and bounded Blob dependencies.
   * @param signal Actual job cancellation, checked after each asynchronous decode.
   * @returns Real relief geometry and globally evaluated ECEF normals.
   * @throws PNG/data errors or the original cancellation reason.
   */
  async prepare(request: TerrainRgbPreparationRequest, signal: AbortSignal): Promise<TerrainRgbMesh> {
    const rasters: TerrainRgbRaster[] = [];
    for (const tile of request.tiles) {
      signal.throwIfAborted();
      let raster = this._ready.get(tile.key);
      if (raster !== undefined) {
        this._ready.delete(tile.key);
        this._ready.set(tile.key, raster);
      } else {
        let pending = this._pending.get(tile.key);
        if (pending === undefined) {
          pending = this._decode(tile.key, tile.blob, request.source.tileSize);
          this._pending.set(tile.key, pending);
        }
        raster = await pending;
        signal.throwIfAborted();
      }
      rasters.push({ x: tile.x, y: tile.y, ...raster });
    }
    signal.throwIfAborted();
    return createTerrainRgbMesh(request, rasters);
  }
  /**
   * @returns No value; release cache ownership when this actual resource channel closes.
   */
  destroy(): void {
    this._closed = true;
    this._ready.clear();
    this._pending.clear();
    this._bytes = 0;
  }
  /**
   * @private A native decode may finish after channel teardown; it must not restore retired cache ownership.
   */
  private async _decode(key: string, blob: Blob, size: number): Promise<TerrainRgbPng> {
    try {
      const raster = await decodeTerrainRgbPng(blob, size);
      if (!this._closed) {
        while (this._bytes + raster.heights.byteLength > 64 * 1024 * 1024) {
          const oldest = this._ready.keys().next().value!;
          this._bytes -= this._ready.get(oldest)!.heights.byteLength;
          this._ready.delete(oldest);
        }
        this._ready.set(key, raster);
        this._bytes += raster.heights.byteLength;
      }
      return raster;
    } finally {
      this._pending.delete(key);
    }
  }
}
