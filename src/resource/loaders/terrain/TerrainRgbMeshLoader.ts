import { decodeTerrainRgbPng } from './decodeTerrainRgbPng.js';
import type { TerrainRgbPng } from './decodeTerrainRgbPng.js';
import { createTerrainRgbMesh } from './createTerrainRgbMesh.js';
import { getTerrainHeightEncodingKey } from '../../../shared/terrain/TerrainHeightEncoding.js';
import type { TerrainHeightEncoding } from '../../../shared/terrain/TerrainHeightEncoding.js';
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
   * @returns Real relief geometry, globally evaluated ECEF normals and optional bare-terrain height grid.
   * @throws PNG/data errors or the original cancellation reason.
   */
  async prepare(request: TerrainRgbPreparationRequest, signal: AbortSignal): Promise<TerrainRgbMesh> {
    const encoding = request.source.encoding;
    const encodingKey = getTerrainHeightEncodingKey(encoding);
    const rasters: TerrainRgbRaster[] = [];
    for (const tile of request.tiles) {
      signal.throwIfAborted();
      const cacheKey = `${tile.key}|${encodingKey}`;
      let raster = this._ready.get(cacheKey);
      if (raster !== undefined) {
        this._ready.delete(cacheKey);
        this._ready.set(cacheKey, raster);
      } else {
        let pending = this._pending.get(cacheKey);
        if (pending === undefined) {
          pending = this._decode(cacheKey, tile.blob, request.source.tileSize, encoding);
          this._pending.set(cacheKey, pending);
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
  private async _decode(
    key: string,
    blob: Blob,
    size: number,
    encoding: TerrainHeightEncoding
  ): Promise<TerrainRgbPng> {
    try {
      const raster = await decodeTerrainRgbPng(blob, size, encoding);
      if (!this._closed) {
        const entryBytes = raster.heights.byteLength + raster.relativeHeights.byteLength;
        while (this._bytes + entryBytes > 64 * 1024 * 1024 && this._ready.size > 0) {
          const oldest = this._ready.keys().next().value!;
          const evicted = this._ready.get(oldest)!;
          this._bytes -= evicted.heights.byteLength + evicted.relativeHeights.byteLength;
          this._ready.delete(oldest);
        }
        this._ready.set(key, raster);
        this._bytes += entryBytes;
      }
      return raster;
    } finally {
      this._pending.delete(key);
    }
  }
}
