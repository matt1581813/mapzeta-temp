import type { ModelCacheIdentity } from '../../../cache/IndexedBlobStore.js';
import type { BlobCacheBinding, ResourceBlobCache } from '../../../cache/ResourceBlobCache.js';
import { fetchBoundedBlob } from '../../../transport/fetchBoundedBlob.js';
import { readCacheIdentifier } from '../../../../shared/data/CacheConfiguration.js';
import { readMzttByteLength } from '../../../../shared/nanite/MzttTile.js';
import type { CacheFetchRequest } from '../../../../shared/data/CacheData.js';
import { MeshoptDecoder } from '../../../codecs/meshopt/meshopt_decoder.mjs';
import { runWorkerCpu } from '../../../scheduler/workerCpuBudget.js';
import { residentLodDirectory } from './residentLodDirectory.js';
import { MZTT_CACHE_ABI, prepareTile } from './prepareTile.js';
import type { PreparedTile } from './prepareTile.js';
import { MAXIMUM_TILE_BYTES, sectionCount, sectionWord, Slot } from './tileBootstrap.js';

export interface TileCacheOptions {
  readonly revision: string;
  readonly indexBytes: number;
  readonly resourceBytes: number;
  /** One registered policy, backed by the existing permission partition, for both pools. */
  readonly persistence?: { readonly cache: ResourceBlobCache; readonly sourceId: string };
}

export interface TilePacket {
  readonly url: string;
  readonly byteLength: number;
}

/** Page and mip identity plus its independently verifiable encoded bytes. */
export interface TileResource extends TilePacket {
  readonly kind: 'geometry' | 'texture';
  readonly page: number;
  readonly mip?: number;
  readonly range?: { readonly offset: number; readonly total: number };
}

type ResourceKind = TileResource['kind'] | 'fine-index';
interface BinaryPart {
  readonly url: string;
  readonly byteLength: number;
  readonly identity?: string;
  readonly range?: TileResource['range'];
}

interface TileBlock {
  readonly id: string;
  readonly model?: ModelCacheIdentity | undefined;
  readonly registrationVersion?: string;
  /** Queued stream reads belong to the source version that supplied their byte offsets. */
  readonly signal?: AbortSignal;
}

class MemoryPool<T extends { readonly byteLength: number }> {
  private readonly _entries = new Map<string, T>();
  private readonly _pending = new Map<string, Promise<T>>();
  private _bytes = 0;
  private _memoryHits = 0;
  private _storageHits = 0;
  private _storageBytes = 0;
  private _networkLoads = 0;
  private _networkBytes = 0;
  private _evictions = 0;

  constructor(private readonly _limit: number) {}

  get stats() {
    return {
      entries: this._entries.size,
      bytes: this._bytes,
      memoryHits: this._memoryHits,
      storageHits: this._storageHits,
      storageBytes: this._storageBytes,
      networkLoads: this._networkLoads,
      networkBytes: this._networkBytes,
      evictions: this._evictions,
    };
  }

  load(key: string, load: () => Promise<T>, signal: AbortSignal): Promise<T> {
    const value = this._entries.get(key);
    if (value !== undefined) {
      this._memoryHits++;
      this._entries.delete(key);
      this._entries.set(key, value);
      return Promise.resolve(value);
    }
    const pending = this._pending.get(key);
    if (pending !== undefined) {
      return pending;
    }

    const job = load()
      .then((result) => {
        signal.throwIfAborted();
        if (result.byteLength <= this._limit) {
          while (this._bytes + result.byteLength > this._limit) {
            const [victim, bytes] = this._entries.entries().next().value!;
            this._entries.delete(victim);
            this._bytes -= bytes.byteLength;
            this._evictions++;
          }
          this._entries.set(key, result);
          this._bytes += result.byteLength;
        }
        return result;
      })
      .finally(() => {
        if (this._pending.get(key) === job) {
          this._pending.delete(key);
        }
      });
    this._pending.set(key, job);
    return job;
  }

  recordRead(hit: boolean, bytes: number): void {
    if (hit) {
      this._storageHits++;
      this._storageBytes += bytes;
    } else {
      this._networkLoads++;
      this._networkBytes += bytes;
    }
  }

  clear(sourceId?: string): void {
    if (sourceId !== undefined) {
      // _load serializes the source as the first element of every pool key.
      const prefix = '[' + JSON.stringify(sourceId) + ',';
      for (const [key, entry] of this._entries) {
        if (key.startsWith(prefix)) {
          this._entries.delete(key);
          this._bytes -= entry.byteLength;
        }
      }
      for (const key of this._pending.keys()) {
        if (key.startsWith(prefix)) {
          this._pending.delete(key);
        }
      }
      return;
    }
    this._entries.clear();
    this._pending.clear();
    this._bytes = 0;
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** Resource Worker CPU caches. Entries never own GPU handles and are borrowed read-only. */
export class TileCache {
  private readonly _revision: string;
  private readonly _index: MemoryPool<PreparedTile>;
  private readonly _resources: MemoryPool<ArrayBuffer>;
  private readonly _binding: BlobCacheBinding | undefined;
  private readonly _unsubscribe: (() => void) | undefined;
  private readonly _admittedTiles = new WeakMap<
    PreparedTile,
    { url: string; model: ModelCacheIdentity | undefined; signal: AbortSignal }
  >();
  private readonly _catalogModels = new WeakMap<ArrayBuffer, ModelCacheIdentity>();
  private _generation = new AbortController();
  private readonly _sources = new Map<string, AbortController>();

  constructor(options: TileCacheOptions) {
    this._revision = readCacheIdentifier(options.revision, 'MZTT content revision');
    this._index = new MemoryPool(_budget(options.indexBytes));
    this._resources = new MemoryPool(_budget(options.resourceBytes));
    const persistence = options.persistence;
    if (persistence !== undefined) {
      const { cache, sourceId } = persistence;
      this._binding = cache.createSourceBinding(sourceId);
      this._unsubscribe = cache.invalidated.addEventListener((invalidated?: string) => {
        this.clear(invalidated);
      });
    }
  }

  get stats() {
    return { index: this._index.stats, resources: this._resources.stats };
  }

  loadTile(packet: TilePacket, binding = this._binding): Promise<PreparedTile> {
    const part = {
      url: packet.url,
      byteLength: readMzttByteLength(packet.byteLength),
      identity: 'url-and-length',
    };
    return this._load(
      this._index,
      part,
      'bootstrap',
      0,
      undefined,
      async (bytes, signal, model) => {
        const tile = await prepareTile(bytes, signal);
        signal.throwIfAborted();
        this._admittedTiles.set(tile, { url: part.url, model, signal });
        return tile;
      },
      binding,
      { id: 'root', registrationVersion: JSON.stringify([MZTT_CACHE_ABI, this._revision, part.byteLength]) }
    );
  }

  /** Read an independently encoded geometry page or texture mip. The format's decoder can use the borrowed bytes. */
  loadResource(resource: TileResource, binding = this._binding): Promise<ArrayBuffer> {
    const part = _part(resource);
    return this._load(
      this._resources,
      part,
      resource.kind,
      resource.page,
      resource.mip,
      (bytes) => bytes,
      binding
    );
  }

  /** GPU meshopt metadata and body can share a Range. Its cache identity covers both validated sub-blocks. */
  readGeometryRange(
    range: {
      readonly url: string;
      readonly byteLength: number;
      readonly offset: number;
      readonly total: number;
    },
    identity: string,
    verify: (bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal) => Promise<void>,
    binding?: BlobCacheBinding,
    block?: TileBlock
  ): Promise<ArrayBuffer> {
    return this._load(
      this._resources,
      {
        url: range.url,
        byteLength: range.byteLength,
        range: { offset: range.offset, total: range.total },
        identity,
      },
      'geometry',
      0,
      undefined,
      async (bytes, signal) => {
        await verify(new Uint8Array(bytes), signal);
        return bytes;
      },
      binding,
      block
    );
  }

  /** Resolve an MZTT geometry's external directory entry from the admitted numeric metadata. */
  loadFineIndex(tile: PreparedTile, row: number, binding = this._binding): Promise<ArrayBuffer> {
    // A retained caller reference must not issue new Range work after its cache generation was invalidated.
    const owner = this._tileOwner(tile);
    const words = new Uint32Array(tile.metadata);
    if (!Number.isInteger(row) || row < 0 || row >= sectionCount(words, Slot.fineIndex)) {
      throw new RangeError('MZTT fine index row out of range.');
    }
    const record = sectionWord(words, Slot.fineIndex) + row * 20;
    const pack = sectionWord(words, Slot.pack) + words[record]! * 12;
    const uri = sectionWord(words, Slot.uri) * 4 + words[pack]!;
    const text = new Uint8Array(tile.metadata, uri, words[pack + 1]!);
    const base = new URL(owner.url);
    const url = new URL(utf8.decode(text), base);
    if (url.origin !== base.origin) {
      throw new TypeError('MZTT detail pack must have the same origin as the tile.');
    }
    const part: BinaryPart = {
      url: url.href,
      byteLength: words[record + 2]!,
      range: { offset: words[record + 1]!, total: words[pack + 2]! },
    };
    const decodedLength = words[record + 3]!;
    return this._load(
      this._resources,
      part,
      'fine-index',
      row,
      undefined,
      async (bytes, active) => {
        await MeshoptDecoder.ready;
        return await runWorkerCpu(() => {
          active.throwIfAborted();
          const output = new Uint8Array(decodedLength);
          MeshoptDecoder.decodeVertexBuffer(output, decodedLength / 4, 4, new Uint8Array(bytes));
          residentLodDirectory(output.buffer);
          return output.buffer;
        }, 2);
      },
      binding,
      { model: owner.model, id: 'index/' + row }
    );
  }

  async loadRouteCatalog(tile: PreparedTile, catalog: TilePacket, binding?: BlobCacheBinding) {
    const owner = this._tileOwner(tile);
    const part = _part({ ...catalog, kind: 'geometry', page: 0 });
    const model = owner.model;
    const standard = new URL('routes.mzct', owner.url).href === catalog.url;
    const block =
      standard || model === undefined
        ? { id: 'catalog', model }
        : { id: 'catalog', registrationVersion: model.id + '/catalog/' + part.byteLength };
    const bytes = await this._load(
      this._resources,
      part,
      'geometry',
      0,
      undefined,
      (data, _signal, identity) => {
        if (identity !== undefined) {
          this._catalogModels.set(data, identity);
        }
        return data;
      },
      binding,
      block
    );
    return { bytes, model: this._catalogModels.get(bytes), signal: owner.signal };
  }

  /** A policy invalidation aborts stale work and releases both decoded generations together. */
  clear(sourceId?: string): void {
    if (sourceId === undefined) {
      this._generation.abort();
      this._generation = new AbortController();
      for (const source of this._sources.values()) {
        source.abort();
      }
      this._sources.clear();
    } else {
      const source = this._sources.get(sourceId);
      if (source === undefined) {
        return;
      }
      source.abort();
      this._sources.delete(sourceId);
    }
    this._index.clear(sourceId);
    this._resources.clear(sourceId);
  }

  destroy(): void {
    this._unsubscribe?.();
    this.clear();
    this._generation.abort();
  }

  private _tileOwner(tile: PreparedTile) {
    const owner = this._admittedTiles.get(tile);
    if (owner === undefined || owner.signal.aborted) {
      throw new Error('MZTT tile belongs to an expired cache generation.');
    }
    return owner;
  }

  private _sourceSignal(binding?: BlobCacheBinding): AbortSignal {
    if (binding === undefined || this._generation.signal.aborted) {
      return this._generation.signal;
    }
    let source = this._sources.get(binding.sourceId);
    if (source === undefined) {
      source = new AbortController();
      this._sources.set(binding.sourceId, source);
    }
    return source.signal;
  }

  private _load<T extends { readonly byteLength: number }>(
    pool: MemoryPool<T>,
    part: BinaryPart,
    kind: ResourceKind | 'bootstrap',
    page: number,
    mip: number | undefined,
    prepare: (bytes: ArrayBuffer, signal: AbortSignal, model?: ModelCacheIdentity) => T | Promise<T>,
    binding = this._binding,
    block?: TileBlock
  ): Promise<T> {
    const signal = block?.signal ?? this._sourceSignal(binding);
    signal.throwIfAborted();
    const variant = JSON.stringify([
      MZTT_CACHE_ABI,
      this._revision,
      kind,
      page,
      mip,
      part.range?.offset,
      part.range?.total,
      part.byteLength,
      part.identity,
    ]);
    const url = new URL(part.url);
    url.hash = '';
    const key = JSON.stringify([
      binding?.sourceId,
      url.href,
      variant,
      block?.model?.id,
      block?.registrationVersion,
      block?.id,
    ]);
    return pool.load(
      key,
      async () => {
        const request: CacheFetchRequest = {
          url: url.href,
          method: 'GET',
          credentials: 'same-origin',
          responseType: 'blob',
          headers: undefined,
          body: undefined,
          signal,
          overrideMimeType: undefined,
          cache: 'no-cache',
          includeResponseMetadata: false,
        };
        const model =
          block?.registrationVersion === undefined
            ? block?.model
            : await binding?.registerModel(url.href, block.registrationVersion);
        const expected = {
          ...(model === undefined || block === undefined ? {} : { modelBlock: { model, id: block.id } }),
          variant,
          byteLength: part.byteLength,
          ...(part.range === undefined ? {} : { range: part.range }),
        };
        const { body, hit } =
          binding === undefined
            ? { body: (await fetchBoundedBlob(request, expected)).body, hit: false }
            : await binding.requestBoundedBytes(request, expected);
        try {
          const byteLength = body instanceof ArrayBuffer ? body.byteLength : body.size;
          pool.recordRead(hit, byteLength);
          if (byteLength !== part.byteLength) {
            throw new RangeError('MZTT encoded length mismatch.');
          }
          const bytes = body instanceof ArrayBuffer ? body : await body.arrayBuffer();
          const ready = await prepare(bytes, signal, model);
          signal.throwIfAborted();
          if (binding !== undefined) {
            if (!hit || model === undefined) {
              if (!(await binding.current(body))) {
                throw new Error('MZTT cache receipt was invalidated.');
              }
            }
            signal.throwIfAborted();
            if (!hit && model !== undefined) {
              await binding.acceptModel(body);
            } else {
              binding.accept(body);
            }
          }
          return ready;
        } finally {
          binding?.release(body);
        }
      },
      signal
    );
  }
}

function _budget(bytes: number): number {
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new RangeError('Invalid MZTT cache byte budget.');
  }
  return bytes;
}

function _part(resource: TileResource): BinaryPart {
  const { url, byteLength, range } = resource;
  if (
    !Number.isSafeInteger(byteLength) ||
    byteLength <= 0 ||
    byteLength > MAXIMUM_TILE_BYTES ||
    (range !== undefined &&
      (!Number.isSafeInteger(range.offset) ||
        range.offset < 0 ||
        !Number.isSafeInteger(range.total) ||
        byteLength > range.total - range.offset))
  ) {
    throw new TypeError('Invalid MZTT binary descriptor.');
  }
  return {
    url,
    byteLength,
    ...(range === undefined ? {} : { range }),
  };
}
