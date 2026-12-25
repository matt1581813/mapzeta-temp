import type {
  CacheCategory,
  BlobCacheControl,
  BlobCacheSource,
  BlobCacheSourceRegistration,
  BlobCacheTicket,
  BlobCacheWrite,
  BlobCacheInvalidation,
  BlobCacheInvalidationResult,
} from '../../shared/data/CacheData.js';
// Pure cache data now belongs to shared; retain these type exports for existing storage consumers.
export type {
  BlobCacheControl,
  BlobCacheSource,
  BlobCacheSourceRegistration,
  BlobCacheTicket,
  BlobCacheWrite,
  BlobCacheInvalidation,
  BlobCacheInvalidationResult,
} from '../../shared/data/CacheData.js';

/** Stored metadata has no Blob allocation; bodies live either in IDB bodies or an OPFS pack file. */
interface Metadata extends BlobCacheTicket, Omit<BlobCacheWrite, 'blob'> {
  size: number;
  /** Absent on entries written before categories; those count only against global limits. */
  category?: CacheCategory;
  /** Present when immutable model-block bytes reside in the partition OPFS pack file. */
  packFile?: string;
  packOffset?: number;
}

interface StoredUsage {
  entries: number;
  bytes: number;
  categories: Partial<Record<CacheCategory, number>>;
}

function account(usage: StoredUsage, row: Metadata, direction: 1 | -1): void {
  usage.entries += direction;
  usage.bytes += direction * row.size;
  if (row.category !== undefined) {
    usage.categories[row.category] = (usage.categories[row.category] ?? 0) + direction * row.size;
  }
}

// Schema 3 stored one numeric epoch per key. Preserve it as the starting value for every source.
type KeyEpochs = number | { base: number; bySource: Map<string, number> };
function keyEpoch(value: KeyEpochs | undefined, sourceId: string): number {
  return typeof value === 'number' ? value : (value?.bySource.get(sourceId) ?? value?.base ?? 0);
}
type StoreTicket = BlobCacheTicket & { readonly fallbackBlock?: string };

/** An enabled read returns a fresh ticket even when no matching/fresh Blob exists. */
export type BlobCacheRead =
  | { enabled: false }
  | {
      enabled: true;
      ticket: StoreTicket;
      ttlMs: number;
      entry?: Metadata & { blob: Blob | undefined };
      fresh?: boolean;
    };

/** Internal zero-copy model-block read variant that may deliver an ArrayBuffer directly from OPFS. */
export type BlobCacheBytesRead =
  | { enabled: false }
  | {
      enabled: true;
      ticket: StoreTicket;
      ttlMs: number;
      entry?: Metadata & { blob: Blob | ArrayBuffer | undefined };
      fresh?: boolean;
    };

function readTicket(
  sourceId: string,
  key: string,
  control: BlobCacheControl,
  source: BlobCacheSource,
  epoch: number
): BlobCacheTicket {
  return {
    sourceId,
    key,
    controlEpoch: control.epoch,
    sourceEpoch: source.epoch,
    policyEpoch: source.policyEpoch ?? 0,
    keyEpoch: epoch,
  };
}

interface ValidityCheck {
  ticket: StoreTicket;
  resolve: (value: boolean) => void;
  reject: (reason: unknown) => void;
}

export interface ModelCacheIdentity {
  readonly sourceId: string;
  readonly id: string;
  readonly legacyPaths: boolean;
}
type ControlPatch = Partial<
  Pick<BlobCacheControl, 'enabled' | 'ttlMs' | 'maxBytes' | 'maxEntries' | 'maxEntryBytes' | 'categories'>
>;
type SourcePatch = Partial<Pick<BlobCacheSource, 'enabled' | 'ttlMs'>>;

/** Idle coalesce delay before committing deferred access-time updates in one transaction. */
const deferredTouchDelayMs = 1500;
const FENCED_SCHEMA_VERSION = 6;
const IDB_ONLY_SCHEMA_VERSION = 7;
const REVISION_KEY = 'mztt-body-revision';
const IDB_ONLY_MODE_KEY = 'mztt-idb-only-mode';
const PARTITION_PACK_FILE = 'partition.pack';
const REVISION_FILE = 'revision.bin';
const MAXIMUM_SNAPSHOT_MODELS = 16;
const MAXIMUM_SNAPSHOT_ROWS_PER_MODEL = 65536;
const MAXIMUM_SNAPSHOT_TOTAL_ROWS = 65536;
const MODEL_READ_BATCH_LIMIT = 32;
const MODEL_PUT_BATCH_LIMIT = 32;
const MODEL_PUT_BATCH_MAX_BYTES = 8 * 1024 * 1024;
const EXCLUSIVE_HANDLE_RETRY_COUNT = 6;
const EXCLUSIVE_HANDLE_RETRY_DELAY_MS = 20;

type OpfsAccessMode = 'unknown' | 'shared-unsafe' | 'exclusive-scoped' | 'unavailable';

export interface BlobCacheBatchPutItem {
  readonly ticket: StoreTicket;
  readonly entry: BlobCacheWrite;
  readonly signal?: AbortSignal;
}

interface PendingModelPut {
  readonly ticket: StoreTicket;
  readonly entry: BlobCacheWrite;
  readonly signal: AbortSignal | undefined;
  readonly resolve: (value: boolean) => void;
  readonly reject: (reason: unknown) => void;
}

interface DeferredTouchBatch {
  readonly keys: Map<string, number>;
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (reason: unknown) => void;
}

interface SyncPackHandle {
  readonly mode?: string;
  getSize(): number;
  read(buffer: ArrayBufferView, options?: { readonly at?: number }): number;
  write(buffer: ArrayBufferView, options?: { readonly at?: number }): number;
  flush(): void;
  truncate(newSize: number): void;
  close(): void;
}

interface SyncCapableFileHandle {
  readonly createSyncAccessHandle?: (options?: { readonly mode?: string }) => Promise<SyncPackHandle>;
}

interface IdbRecordEntry<T> {
  readonly primaryKey: string;
  readonly value: T;
}

interface RangeReadableObjectStore extends IDBObjectStore {
  getAllRecords?: <T>(options: {
    readonly query?: IDBKeyRange;
    readonly count?: number;
  }) => IDBRequest<IdbRecordEntry<T>[]>;
}

interface PackHandleSlot {
  handle: SyncPackHandle | undefined;
  fallback: string | undefined;
  ready: Promise<SyncPackHandle | undefined>;
}

interface RevisionFileHandle {
  readonly handle: SyncPackHandle;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly view: DataView<ArrayBuffer>;
}

interface ModelAddressSnapshot {
  readonly source: BlobCacheSource | undefined;
  readonly epochs: Map<string, KeyEpochs>;
  readonly rows: Map<string, Metadata>;
}

interface RevisionAddressTable {
  revision: number;
  policy?: BlobCacheControl;
  totalRows: number;
  readonly models: Map<string, ModelAddressSnapshot | 'overflow'>;
}

interface PendingModelRead {
  readonly sourceId: string;
  readonly key: string;
  readonly now: number;
  readonly preferArrayBuffer: boolean;
  readonly resolve: (value: BlobCacheBytesRead) => void;
  readonly reject: (reason: unknown) => void;
}

interface PackWriteLocation {
  readonly file: string;
  readonly offset: number;
}

function isExclusiveFallbackError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TypeError' || error.name === 'NotSupportedError');
}

function isTransientExclusiveLockError(error: unknown): boolean {
  return error instanceof Error && error.name === 'NoModificationAllowedError';
}

async function openExclusiveSyncHandleWithRetry(file: SyncCapableFileHandle): Promise<SyncPackHandle> {
  for (let attempt = 0; attempt < EXCLUSIVE_HANDLE_RETRY_COUNT; attempt++) {
    try {
      return await file.createSyncAccessHandle!();
    } catch (error: unknown) {
      if (!isTransientExclusiveLockError(error) || attempt === EXCLUSIVE_HANDLE_RETRY_COUNT - 1) {
        throw error;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, EXCLUSIVE_HANDLE_RETRY_DELAY_MS));
    }
  }
  throw new Error('Failed to open exclusive OPFS sync access handle.');
}

function createAbortError(message: string): Error {
  return typeof DOMException === 'function' ? new DOMException(message, 'AbortError') : new Error(message);
}

function isOpfsIoUnavailable(error: unknown): boolean {
  return (
    error instanceof Error &&
    [
      'TypeError',
      'InvalidStateError',
      'NoModificationAllowedError',
      'NotAllowedError',
      'SecurityError',
      'NotSupportedError',
    ].includes(error.name)
  );
}

function readRevisionValue(file: RevisionFileHandle): number {
  return file.handle.read(file.bytes, { at: 0 }) === 8 ? Number(file.view.getBigUint64(0, true)) : 0;
}

function publishRevisionValue(file: RevisionFileHandle, value: number): void {
  file.view.setBigUint64(0, BigInt(value), true);
  if (file.handle.write(file.bytes, { at: 0 }) !== 8) {
    throw new Error('Incomplete OPFS revision write.');
  }
  file.handle.flush();
}

function opfsSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.storage?.getDirectory === 'function' &&
    typeof FileSystemFileHandle !== 'undefined' &&
    typeof (FileSystemFileHandle.prototype as SyncCapableFileHandle).createSyncAccessHandle === 'function' &&
    typeof navigator.locks !== 'undefined'
  );
}

/**
 * Native resource-side transactional Blob storage with OPFS revision-fenced fast reads for model blocks.
 * IndexedDB owns the only authoritative index, policy, usage and eviction state; OPFS holds packed
 * immutable model-block payloads under shared/exclusive Web Locks and a durable revision fence.
 */
export class IndexedBlobStore {
  private readonly _name: string;
  private _opening: Promise<IDBDatabase> | undefined;
  private _database: IDBDatabase | undefined;
  private _closed = false;
  private _closing = false;
  private readonly _pendingChecks: ValidityCheck[] = [];
  private _checking = false;
  // Serialize local Blob/access writes only. Fresh validity reads and invalidation remain independent transactions.
  private _putTail: Promise<boolean | void> | undefined;
  private _touchBatch: DeferredTouchBatch | undefined;
  private _touchTimer: ReturnType<typeof setTimeout> | undefined;
  private _fenceSchema: typeof FENCED_SCHEMA_VERSION | typeof IDB_ONLY_SCHEMA_VERSION | undefined;
  private _packDir: Promise<FileSystemDirectoryHandle> | undefined;
  private _packStreams: Map<string, PackHandleSlot> | undefined;
  private _packClosed = false;
  private _packHasHoles = false;
  private _packReplaced = false;
  private _opfsMode: OpfsAccessMode = 'unknown';
  private _opfsProbe: Promise<Exclude<OpfsAccessMode, 'unknown'>> | undefined;
  private _revisionOpening: Promise<RevisionFileHandle | undefined> | undefined;
  private _revisionFile: RevisionFileHandle | undefined;
  private _addressSnapshot: RevisionAddressTable | undefined;
  private readonly _pendingModelReads: PendingModelRead[] = [];
  private _modelReadFlushQueued = false;
  private readonly _pendingModelPuts: PendingModelPut[] = [];
  private _modelPutDrainScheduled = false;

  /**
   * @param options Prepared hashed application/permission partition database name, never credentials or raw source URLs.
   */
  constructor(options: { readonly name: string }) {
    this._name = options.name;
  }
  /**
   * @returns Disabled first-use policy: one day, 1 GiB, 65536 entries, 32 MiB per body and no category budgets.
   */
  static defaults(): BlobCacheControl {
    return {
      enabled: false,
      epoch: 0,
      ttlMs: 86400000,
      maxBytes: 1073741824,
      maxEntries: 65536,
      maxEntryBytes: 33554432,
      categories: {},
    };
  }
  /**
   * @private Records written before maxEntryBytes/categories existed lack those fields; defaults fill only what is missing.
   */
  private static _control(stored: BlobCacheControl | undefined): BlobCacheControl {
    return stored === undefined ? IndexedBlobStore.defaults() : { ...IndexedBlobStore.defaults(), ...stored };
  }

  private _isIdbOnly(): boolean {
    return this._fenceSchema === IDB_ONLY_SCHEMA_VERSION;
  }

  private get _lockName(): string {
    return `mztt-pack-allocator/${this._name}`;
  }

  private _packDirectory(): Promise<FileSystemDirectoryHandle> {
    return (this._packDir ??= navigator.storage
      .getDirectory()
      .then((root) =>
        root.getDirectoryHandle(encodeURIComponent(`mztt-packed-${this._name}`), { create: true })
      ));
  }

  /**
   * @private Probe whether OPFS supports multi-connection readwrite-unsafe handles or standard exclusive sync handles.
   */
  private async _ensureOpfsMode(): Promise<Exclude<OpfsAccessMode, 'unknown'>> {
    if (this._opfsMode !== 'unknown') {
      return this._opfsMode;
    }
    if (!opfsSupported() || this._packClosed || this._fenceSchema === IDB_ONLY_SCHEMA_VERSION) {
      this._opfsMode = 'unavailable';
      return 'unavailable';
    }
    if (this._opfsProbe !== undefined) {
      return await this._opfsProbe;
    }
    const probe = (async (): Promise<Exclude<OpfsAccessMode, 'unknown'>> => {
      try {
        const dir = await this._packDirectory();
        const file = (await dir.getFileHandle(REVISION_FILE, {
          create: true,
        })) as unknown as SyncCapableFileHandle;
        if (typeof file.createSyncAccessHandle !== 'function') {
          this._opfsMode = 'unavailable';
          return 'unavailable';
        }
        try {
          const handle = await file.createSyncAccessHandle({ mode: 'readwrite-unsafe' });
          if (this._packClosed || this._fenceSchema === IDB_ONLY_SCHEMA_VERSION) {
            handle.close();
            this._opfsMode = 'unavailable';
            return 'unavailable';
          }
          if (handle.mode === 'readwrite-unsafe') {
            const bytes = new Uint8Array(8);
            this._revisionFile = { handle, bytes, view: new DataView(bytes.buffer) };
            this._revisionOpening = Promise.resolve(this._revisionFile);
            this._opfsMode = 'shared-unsafe';
            return 'shared-unsafe';
          }
          // Safari 15.2+, Firefox 111+, and Chromium 108-120 ignore the mode option and return an exclusive handle.
          handle.close();
          this._opfsMode = 'exclusive-scoped';
          return 'exclusive-scoped';
        } catch (error: unknown) {
          if (isExclusiveFallbackError(error)) {
            const tryExclusive = async (): Promise<Exclude<OpfsAccessMode, 'unknown'>> => {
              const probeFile = (await dir.getFileHandle('mode-probe.bin', {
                create: true,
              })) as unknown as SyncCapableFileHandle;
              const handle = await openExclusiveSyncHandleWithRetry(probeFile);
              handle.close();
              return this._packClosed || this._isIdbOnly() ? 'unavailable' : 'exclusive-scoped';
            };
            try {
              // Dedicated probe lock + scratch file avoids AB-BA deadlock with callers already holding this._lockName.
              this._opfsMode = await navigator.locks.request(
                `${this._lockName}:probe`,
                { mode: 'exclusive' },
                tryExclusive
              );
              return this._opfsMode;
            } catch (exclusiveError: unknown) {
              if (isOpfsIoUnavailable(exclusiveError)) {
                this._opfsMode = 'unavailable';
                return 'unavailable';
              }
              throw exclusiveError;
            }
          }
          if (isOpfsIoUnavailable(error)) {
            this._opfsMode = 'unavailable';
            return 'unavailable';
          }
          throw error;
        }
      } catch (error: unknown) {
        if (isOpfsIoUnavailable(error)) {
          this._opfsMode = 'unavailable';
          return 'unavailable';
        }
        throw error;
      }
    })();
    this._opfsProbe = probe;
    try {
      return await probe;
    } finally {
      if (this._opfsProbe === probe) {
        this._opfsProbe = undefined;
      }
    }
  }

  /**
   * @private Acquire either the persistent shared-unsafe revision handle or a lock-scoped exclusive handle.
   */
  private async _acquireRevisionAccess(): Promise<
    { readonly file: RevisionFileHandle; readonly release: () => void } | undefined
  > {
    const mode = await this._ensureOpfsMode();
    if (mode === 'unavailable' || this._packClosed || this._fenceSchema === IDB_ONLY_SCHEMA_VERSION) {
      return undefined;
    }
    if (mode === 'shared-unsafe') {
      const file = await this._revisionHandle();
      return file === undefined ? undefined : { file, release: () => {} };
    }
    try {
      const fileHandle = (await (
        await this._packDirectory()
      ).getFileHandle(REVISION_FILE, {
        create: true,
      })) as unknown as SyncCapableFileHandle;
      const handle = await openExclusiveSyncHandleWithRetry(fileHandle);
      if (this._packClosed || this._isIdbOnly()) {
        handle.close();
        return undefined;
      }
      const bytes = new Uint8Array(8);
      const file: RevisionFileHandle = { handle, bytes, view: new DataView(bytes.buffer) };
      let released = false;
      return {
        file,
        release: () => {
          if (!released) {
            released = true;
            handle.close();
          }
        },
      };
    } catch (error: unknown) {
      if (isOpfsIoUnavailable(error)) {
        return undefined;
      }
      throw error;
    }
  }

  /**
   * @private Acquire either a persistent shared-unsafe pack handle or a lock-scoped exclusive pack handle.
   */
  private async _acquirePackAccess(
    fileName = PARTITION_PACK_FILE
  ): Promise<{ readonly handle: SyncPackHandle; readonly release: () => void } | undefined> {
    const mode = await this._ensureOpfsMode();
    if (mode === 'unavailable' || this._packClosed || this._fenceSchema === IDB_ONLY_SCHEMA_VERSION) {
      return undefined;
    }
    if (mode === 'shared-unsafe') {
      const slot = this._getPackSlot(fileName);
      const handle = slot === undefined ? undefined : await slot.ready;
      return handle === undefined ? undefined : { handle, release: () => {} };
    }
    try {
      const fileHandle = (await (
        await this._packDirectory()
      ).getFileHandle(fileName, {
        create: true,
      })) as unknown as SyncCapableFileHandle;
      const handle = await openExclusiveSyncHandleWithRetry(fileHandle);
      if (this._packClosed || this._isIdbOnly()) {
        handle.close();
        return undefined;
      }
      let released = false;
      return {
        handle,
        release: () => {
          if (!released) {
            released = true;
            handle.close();
          }
        },
      };
    } catch (error: unknown) {
      if (isOpfsIoUnavailable(error)) {
        return undefined;
      }
      throw error;
    }
  }

  private _getPackSlot(fileName = PARTITION_PACK_FILE): PackHandleSlot | undefined {
    if (
      !opfsSupported() ||
      this._packClosed ||
      this._fenceSchema === IDB_ONLY_SCHEMA_VERSION ||
      this._opfsMode === 'exclusive-scoped' ||
      this._opfsMode === 'unavailable'
    ) {
      return undefined;
    }
    const map = (this._packStreams ??= new Map());
    const cached = map.get(fileName);
    if (cached !== undefined) {
      return cached;
    }
    const slot: PackHandleSlot = {
      handle: undefined,
      fallback: undefined,
      ready: Promise.resolve(undefined),
    };
    slot.ready = (async () => {
      try {
        const mode = await this._ensureOpfsMode();
        if (mode !== 'shared-unsafe' || this._packClosed || this._isIdbOnly()) {
          return undefined;
        }
        const file = (await (
          await this._packDirectory()
        ).getFileHandle(fileName, {
          create: true,
        })) as unknown as SyncCapableFileHandle;
        const handle = await file.createSyncAccessHandle!({ mode: 'readwrite-unsafe' });
        if (this._packClosed || this._isIdbOnly() || handle.mode !== 'readwrite-unsafe') {
          handle.close();
          return undefined;
        }
        slot.handle = handle;
        return handle;
      } catch (error: unknown) {
        if (isOpfsIoUnavailable(error)) {
          slot.fallback = (error as Error).name;
          return undefined;
        }
        throw error;
      }
    })();
    map.set(fileName, slot);
    return slot;
  }

  private _revisionHandle(): Promise<RevisionFileHandle | undefined> | undefined {
    if (
      !opfsSupported() ||
      this._packClosed ||
      this._fenceSchema === IDB_ONLY_SCHEMA_VERSION ||
      this._opfsMode === 'exclusive-scoped' ||
      this._opfsMode === 'unavailable'
    ) {
      return undefined;
    }
    return (this._revisionOpening ??= (async () => {
      try {
        const mode = await this._ensureOpfsMode();
        if (mode !== 'shared-unsafe' || this._packClosed || this._isIdbOnly()) {
          return undefined;
        }
        if (this._revisionFile !== undefined) {
          return this._revisionFile;
        }
        const file = (await (
          await this._packDirectory()
        ).getFileHandle(REVISION_FILE, {
          create: true,
        })) as unknown as SyncCapableFileHandle;
        if (typeof file.createSyncAccessHandle !== 'function') {
          return undefined;
        }
        const handle = await file.createSyncAccessHandle({ mode: 'readwrite-unsafe' });
        if (handle.mode !== 'readwrite-unsafe' || this._packClosed || this._isIdbOnly()) {
          handle.close();
          return undefined;
        }
        const bytes = new Uint8Array(8);
        const revision: RevisionFileHandle = { handle, bytes, view: new DataView(bytes.buffer) };
        this._revisionFile = revision;
        return revision;
      } catch (error: unknown) {
        if (!isOpfsIoUnavailable(error)) {
          throw error;
        }
        return undefined;
      }
    })());
  }

  private _closePackHandles(): void {
    this._opfsProbe = undefined;
    if (this._revisionFile !== undefined) {
      this._revisionFile.handle.close();
      this._revisionFile = undefined;
    }
    this._revisionOpening = undefined;
    if (this._packStreams !== undefined) {
      for (const slot of this._packStreams.values()) {
        if (slot.handle !== undefined) {
          slot.handle.close();
          slot.handle = undefined;
        }
      }
      this._packStreams.clear();
    }
  }

  /**
   * @private Open once; close is a lifetime transition and cannot silently recreate a connection.
   */
  private async _open(allowClosing = false): Promise<IDBDatabase> {
    if (this._closed || (!allowClosing && this._closing)) {
      throw new Error('Persistent cache store is closed.');
    }
    if (this._opening === undefined) {
      this._opening = this._openWithFenceFallback();
    }
    return await this._opening;
  }

  private async _openWithFenceFallback(): Promise<IDBDatabase> {
    try {
      return await this._openDatabase(this._fenceSchema ?? FENCED_SCHEMA_VERSION, false);
    } catch (error: unknown) {
      if (
        !(error instanceof Error) ||
        error.name !== 'VersionError' ||
        this._fenceSchema === IDB_ONLY_SCHEMA_VERSION
      ) {
        throw error;
      }
      return await this._tryAdoptIdbOnlySchema(error);
    }
  }

  /**
   * @private Adopt v7 only when a mixed-capability MapZeta writer persisted IDB_ONLY_MODE_KEY;
   * reject unknown future versions with the original VersionError without altering stored data.
   */
  private async _tryAdoptIdbOnlySchema(originalError: Error): Promise<IDBDatabase> {
    let candidate: IDBDatabase;
    try {
      candidate = await new Promise<IDBDatabase>((resolve, reject) => {
        let settled = false;
        let upgraded = false;
        const request = indexedDB.open(this._name, IDB_ONLY_SCHEMA_VERSION);
        request.onupgradeneeded = () => {
          upgraded = true;
          request.transaction?.abort();
        };
        request.onblocked = () => {
          settled = true;
          reject(originalError);
        };
        request.onerror = () => {
          settled = true;
          reject(originalError);
        };
        request.onsuccess = () => {
          const db = request.result;
          if (settled || upgraded || this._closed) {
            db.close();
            reject(originalError);
            return;
          }
          settled = true;
          resolve(db);
        };
      });
    } catch {
      throw originalError;
    }

    let isIdbOnly = false;
    try {
      isIdbOnly = await new Promise<boolean>((resolve, reject) => {
        const tx = candidate.transaction(['control'], 'readonly');
        const request = tx.objectStore('control').get(IDB_ONLY_MODE_KEY);
        request.onsuccess = () => resolve(request.result === true);
        tx.onerror = () => reject(tx.error ?? originalError);
        tx.onabort = () => reject(tx.error ?? originalError);
      });
    } catch {
      candidate.close();
      throw originalError;
    }

    if (!isIdbOnly || this._closed) {
      candidate.close();
      throw originalError;
    }
    this._fenceSchema = IDB_ONLY_SCHEMA_VERSION;
    this._opfsMode = 'unavailable';
    this._addressSnapshot = undefined;
    this._closePackHandles();
    this._database = candidate;
    candidate.onversionchange = () => {
      this._addressSnapshot = undefined;
      candidate.close();
      this._database = undefined;
      this._opening = undefined;
    };
    return candidate;
  }

  private async _useIdbOnly(): Promise<void> {
    if (this._fenceSchema === IDB_ONLY_SCHEMA_VERSION) {
      return;
    }
    // An IDB version bump to v7 with an explicit marker fences every live v6 reader, even when
    // this writer has neither OPFS sync access handles nor Web Locks.
    this._fenceSchema = IDB_ONLY_SCHEMA_VERSION;
    this._opfsMode = 'unavailable';
    this._addressSnapshot = undefined;
    this._closePackHandles();
    this._database?.close();
    this._database = undefined;
    this._opening = this._openDatabase(IDB_ONLY_SCHEMA_VERSION, true);
    await this._opening;
  }

  /**
   * @private Native blocked/version/error callbacks are the actual database boundary; late success still owns a close.
   */
  private async _openDatabase(
    version: number = this._fenceSchema ?? FENCED_SCHEMA_VERSION,
    markIdbOnly = false
  ): Promise<IDBDatabase> {
    return await new Promise<IDBDatabase>((resolve, reject) => {
      let settled = false;
      const request = indexedDB.open(this._name, version);
      request.onupgradeneeded = (event) => {
        const db = request.result;
        if (event.oldVersion === 0) {
          db.createObjectStore('control');
          db.createObjectStore('sources');
          db.createObjectStore('keys');
          db.createObjectStore('metadata', { keyPath: 'key' }).createIndex('source', 'sourceId');
          db.createObjectStore('bodies');
        }
        if (event.oldVersion < 2) {
          const paths = db.createObjectStore('paths', { keyPath: ['sourceId', 'path'] });
          paths.createIndex('id', 'id', { unique: true });
        }
        // Existing metadata is counted lazily on the first write. Upgrading never opens Blob bodies.
        if (event.oldVersion < 3) {
          db.createObjectStore('usage');
        }
        if (markIdbOnly && request.transaction !== null) {
          request.transaction.objectStore('control').put(true, IDB_ONLY_MODE_KEY);
        }
      };
      request.onblocked = () => {
        settled = true;
        reject(new Error('Persistent cache database upgrade is blocked.'));
      };
      request.onerror = () => {
        settled = true;
        reject(request.error);
      };
      request.onsuccess = () => {
        const db = request.result;
        if (settled || this._closed) {
          db.close();
          reject(new Error('Persistent cache open retired.'));
          return;
        }
        this._database = db;
        db.onversionchange = () => {
          this._addressSnapshot = undefined;
          db.close();
          this._database = undefined;
          this._opening = undefined;
        };
        settled = true;
        resolve(db);
      };
    });
  }

  /**
   * @private Execute one raw native IDB transaction without acquiring the OPFS allocator lock.
   */
  private async _rawTransaction<T>(
    names: string[],
    mode: IDBTransactionMode,
    action: (tx: IDBTransaction, done: (value: T) => void) => void,
    signal?: AbortSignal,
    allowClosing = false
  ): Promise<T> {
    const db = await this._open(allowClosing);
    signal?.throwIfAborted();
    return await new Promise<T>((resolve, reject) => {
      const tx =
        mode === 'readwrite' && names.includes('control') && typeof db.version === 'number'
          ? db.transaction(names, mode, { durability: 'strict' })
          : db.transaction(names, mode);
      let result: T;
      const abort = (): void => {
        try {
          tx.abort();
        } catch (error) {
          // IndexedDB can finish committing before oncomplete removes this listener.
          // Its terminal event still owns the write result.
          if (!(error instanceof DOMException && error.name === 'InvalidStateError')) {
            throw error;
          }
        }
      };
      signal?.addEventListener('abort', abort, { once: true });
      tx.oncomplete = () => {
        signal?.removeEventListener('abort', abort);
        resolve(result);
      };
      tx.onabort = () => {
        signal?.removeEventListener('abort', abort);
        reject(tx.error ?? new Error('Persistent cache transaction aborted.'));
      };
      // The terminal abort owns rejection; a bubbled request error must not settle this transaction twice.
      tx.onerror = () => {};
      try {
        action(tx, (value) => {
          result = value;
        });
      } catch (error) {
        tx.abort();
        reject(error);
      }
    });
  }

  /**
   * @private Advance the shared revision fence around every mutating transaction (excluding access-time touches).
   */
  private async _writeUnderAllocator<T>(
    names: string[],
    mode: IDBTransactionMode,
    action: (tx: IDBTransaction, done: (value: T) => void) => void,
    signal?: AbortSignal,
    allowClosing = false,
    existingRevision?: RevisionFileHandle,
    onCommittedRevision?: (revision: number) => void
  ): Promise<T> {
    const db = await this._open(allowClosing);
    const hasNumericVersion = typeof db.version === 'number';
    let acquiredRevision: { readonly file: RevisionFileHandle; readonly release: () => void } | undefined;
    const file =
      existingRevision !== undefined
        ? existingRevision
        : db.version === FENCED_SCHEMA_VERSION
          ? (acquiredRevision = await this._acquireRevisionAccess())?.file
          : undefined;
    try {
      if (file !== undefined) {
        if (existingRevision === undefined) {
          publishRevisionValue(file, 0);
        }
      } else if (db.version === FENCED_SCHEMA_VERSION) {
        await this._useIdbOnly();
      }
      let revision = 0;
      const scope = names.includes('control') ? names : [...names, 'control'];
      const value = await this._rawTransaction<T>(
        scope,
        mode,
        (tx, done) => {
          if (hasNumericVersion) {
            const control = tx.objectStore('control');
            const request = control.get(REVISION_KEY) as IDBRequest<number | undefined>;
            request.onsuccess = () => {
              revision = (request.result ?? 0) + 1;
              control.put(revision, REVISION_KEY);
            };
          }
          action(tx, done);
        },
        signal,
        allowClosing
      );
      if (file !== undefined && !this._packClosed) {
        publishRevisionValue(file, revision);
      }
      if (revision > 0) {
        onCommittedRevision?.(revision);
      }
      return value;
    } finally {
      acquiredRevision?.release();
    }
  }

  /**
   * Schedule synchronous native IDB requests in one transaction; network work never enters the transaction.
   * @private
   */
  private async _transaction<T>(
    names: string[],
    mode: IDBTransactionMode,
    action: (tx: IDBTransaction, done: (value: T) => void) => void,
    signal?: AbortSignal,
    allowClosing = false
  ): Promise<T> {
    // Readonly transactions and metadata-only access-time updates never change policy, epochs or pack offsets.
    if (mode !== 'readwrite' || (names.length === 1 && names[0] === 'metadata')) {
      return await this._rawTransaction(names, mode, action, signal, allowClosing);
    }
    const write = () => this._writeUnderAllocator(names, mode, action, signal, allowClosing);
    if (typeof navigator !== 'undefined' && navigator.locks !== undefined) {
      return await navigator.locks.request(this._lockName, { mode: 'exclusive' }, write);
    }
    return await write();
  }

  /**
   * @returns Committed global policy, or disabled first-use defaults; no image bytes are read.
   * @throws Actual storage failure.
   */
  async control(): Promise<BlobCacheControl> {
    return await this._transaction<BlobCacheControl>(['control'], 'readonly', (tx, done) => {
      const request = tx.objectStore('control').get('global') as IDBRequest<BlobCacheControl | undefined>;
      request.onsuccess = () => done(IndexedBlobStore._control(request.result));
    });
  }
  /**
   * @param patch Already-admitted global settings.
   * @returns Atomically updated policy/epoch; TTL reduction permanently clamps inherited expiries.
   * @throws Native transaction failure.
   */
  async configure(patch: ControlPatch): Promise<BlobCacheControl> {
    return await this._transaction<BlobCacheControl>(
      ['control', 'sources', 'metadata'],
      'readwrite',
      (tx, done) => {
        const store = tx.objectStore('control');
        const request = store.get('global') as IDBRequest<BlobCacheControl | undefined>;
        request.onsuccess = () => {
          const old = IndexedBlobStore._control(request.result);
          const value = { ...old, ...patch, epoch: old.epoch + 1 };
          store.put(value, 'global');
          if (patch.ttlMs !== undefined) {
            this._clampExpiry(tx, undefined, value.ttlMs);
          }
          done(value);
        };
      }
    );
  }
  /**
   * @param source Prepared registration.
   * @returns Committed source/policy generation; changed content revision advances source epoch.
   * @throws Storage/permission identity conflict.
   */
  async register(source: BlobCacheSourceRegistration): Promise<BlobCacheSource> {
    return await this._transaction<BlobCacheSource>(['sources', 'metadata'], 'readwrite', (tx, done) => {
      const store = tx.objectStore('sources');
      const request = store.get(source.sourceId) as IDBRequest<BlobCacheSource | undefined>;
      request.onsuccess = () => {
        const old = request.result;
        if (old !== undefined && old.authPartition !== source.authPartition) {
          tx.abort();
          return;
        }
        const changed = old !== undefined && old.contentRevision !== source.contentRevision;
        const value: BlobCacheSource = {
          ...old,
          ...source,
          epoch: (old?.epoch ?? 0) + (changed ? 1 : 0),
          policyEpoch: (old?.policyEpoch ?? 0) + 1,
        };
        store.put(value, source.sourceId);
        if (source.ttlMs !== undefined) {
          this._clampExpiry(tx, source.sourceId, source.ttlMs);
        }
        done(value);
      };
    });
  }
  /**
   * @param id Registered source identity.
   * @returns Committed source or undefined, without network/provider state.
   * @throws Native storage error.
   */
  async source(id: string): Promise<BlobCacheSource | undefined> {
    return await this._transaction<BlobCacheSource | undefined>(['sources'], 'readonly', (tx, done) => {
      const request = tx.objectStore('sources').get(id) as IDBRequest<BlobCacheSource | undefined>;
      request.onsuccess = () => done(request.result);
    });
  }
  /**
   * @param sourceId Registered source.
   * @param patch Already-admitted source policy.
   * @returns Updated policy generation without changing content identity.
   * @throws Missing source/native transaction error.
   */
  async configureSource(sourceId: string, patch: SourcePatch): Promise<BlobCacheSource> {
    return await this._transaction<BlobCacheSource>(['sources', 'metadata'], 'readwrite', (tx, done) => {
      const store = tx.objectStore('sources');
      const request = store.get(sourceId) as IDBRequest<BlobCacheSource | undefined>;
      request.onsuccess = () => {
        const source = request.result;
        if (source === undefined) {
          tx.abort();
          return;
        }
        const updated = { ...source, ...patch, policyEpoch: (source.policyEpoch ?? 0) + 1 };
        store.put(updated, sourceId);
        if (patch.ttlMs !== undefined) {
          this._clampExpiry(tx, sourceId, patch.ttlMs);
        }
        done(updated);
      };
    });
  }
  /**
   * @private Clamp persisted expiry inside the policy transaction so later TTL extension cannot resurrect already-expired data.
   */
  private _clampExpiry(tx: IDBTransaction, sourceId: string | undefined, ttlMs: number): void {
    const metadata = tx.objectStore('metadata');
    const request =
      sourceId === undefined
        ? metadata.openCursor()
        : metadata.index('source').openCursor(IDBKeyRange.only(sourceId));
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor === null) {
        return;
      }
      const entry = cursor.value as Metadata;
      if (sourceId !== undefined) {
        entry.expiresAt = Math.min(entry.expiresAt, entry.validatedAt + ttlMs);
        cursor.update(entry);
        cursor.continue();
        return;
      }
      const source = tx.objectStore('sources').get(entry.sourceId) as IDBRequest<BlobCacheSource | undefined>;
      source.onsuccess = () => {
        if (source.result?.ttlMs === undefined) {
          entry.expiresAt = Math.min(entry.expiresAt, entry.validatedAt + ttlMs);
          cursor.update(entry);
        }
        cursor.continue();
      };
    };
  }

  /**
   * Read bytes and every validity fence from one coherent native snapshot.
   */
  async readPath(sourceId: string, path: string, now: number): Promise<BlobCacheRead> {
    const address = [sourceId, path];
    // A hit only reads the address index. The write transaction serializes first registration across Workers.
    const existing = await this._transaction<string | undefined>(['paths'], 'readonly', (tx, done) => {
      const found = tx.objectStore('paths').get(address);
      found.onsuccess = () => done(found.result?.id);
    });
    if (existing !== undefined) {
      return this.read(sourceId, existing, now);
    }
    const registration = await this._transaction<BlobCacheRead | string>(
      ['control', 'sources', 'paths'],
      'readwrite',
      (tx, done) => {
        const control = tx.objectStore('control').get('global');
        const source = tx.objectStore('sources').get(sourceId);
        const paths = tx.objectStore('paths');
        const found = paths.get(address);
        found.onsuccess = () => {
          const policy = IndexedBlobStore._control(control.result);
          const definition: BlobCacheSource | undefined = source.result;
          if (!policy.enabled || !definition?.enabled) {
            return done({ enabled: false });
          }
          if (found.result !== undefined) {
            // A different connection registered the path after the probe and may already have stored bytes.
            return done(found.result.id);
          }
          const id = crypto.randomUUID();
          paths.add({ sourceId, path, id });
          // This identity is first published at commit. Its initial key epoch is zero.
          done({
            enabled: true,
            ticket: readTicket(sourceId, id, policy, definition, 0),
            ttlMs: definition.ttlMs ?? policy.ttlMs,
          });
        };
      }
    );
    return typeof registration === 'string' ? this.read(sourceId, registration, now) : registration;
  }

  async registerModel(
    sourceId: string,
    path: string,
    version: string
  ): Promise<ModelCacheIdentity | undefined> {
    const registration = 'model:' + JSON.stringify([version, path]);
    const address = [sourceId, registration];
    const recorded = await this._transaction<ModelCacheIdentity | undefined>(
      ['paths'],
      'readonly',
      (tx, done) => {
        const request = tx.objectStore('paths').get(address);
        request.onsuccess = () => done(request.result);
      }
    );
    if (recorded !== undefined) {
      if (!recorded.legacyPaths) {
        await this._getPackSlot(PARTITION_PACK_FILE)?.ready;
      }
      return recorded;
    }
    // Hash only the model namespace at registration. No model payload or block participates.
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(JSON.stringify([sourceId, registration]))
    );
    const id =
      'mz:' + Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, '0')).join('');
    const model = await this._transaction<ModelCacheIdentity | undefined>(
      ['control', 'sources', 'paths'],
      'readwrite',
      (tx, done) => {
        const control = tx.objectStore('control').get('global');
        const source = tx.objectStore('sources').get(sourceId);
        const paths = tx.objectStore('paths');
        // Old public block addresses start with a JSON array. New model records start with "model:".
        const legacy = paths.getKey(IDBKeyRange.bound([sourceId, '['], [sourceId, ']'], false, true));
        legacy.onsuccess = () => {
          if (!control.result?.enabled || !source.result?.enabled) {
            done(undefined);
            return;
          }
          const record = { sourceId, path: registration, id, legacyPaths: legacy.result !== undefined };
          paths.put(record);
          done(record);
        };
      }
    );
    if (model !== undefined && !model.legacyPaths) {
      await this._getPackSlot(PARTITION_PACK_FILE)?.ready;
    }
    return model;
  }

  readModelBlock(
    sourceId: string,
    model: ModelCacheIdentity,
    block: string,
    legacyPath: string,
    now: number,
    preferArrayBuffer?: false
  ): Promise<BlobCacheRead>;
  readModelBlock(
    sourceId: string,
    model: ModelCacheIdentity,
    block: string,
    legacyPath: string,
    now: number,
    preferArrayBuffer: true
  ): Promise<BlobCacheBytesRead>;
  async readModelBlock(
    sourceId: string,
    model: ModelCacheIdentity,
    block: string,
    legacyPath: string,
    now: number,
    preferArrayBuffer = false
  ): Promise<BlobCacheBytesRead> {
    const key = model.id + '/' + block;
    const slot = this._getPackSlot(PARTITION_PACK_FILE);
    if (slot !== undefined && slot.handle === undefined && slot.fallback === undefined) {
      await slot.ready;
    }
    if (!model.legacyPaths) {
      return await this._enqueueModelRead(sourceId, key, now, preferArrayBuffer);
    }
    return await this._transaction<BlobCacheBytesRead>(
      ['control', 'sources', 'keys', 'metadata', 'bodies', 'paths'],
      'readonly',
      (tx, done) => {
        this._readEntry(
          tx,
          sourceId,
          key,
          now,
          (direct) => {
            if (!direct.enabled || direct.entry !== undefined || direct.ticket.keyEpoch !== 0) {
              done(direct);
              return;
            }
            const path = tx.objectStore('paths').get([sourceId, legacyPath]);
            path.onsuccess = () => {
              if (!path.result) {
                done(direct);
                return;
              }
              this._readEntry(
                tx,
                sourceId,
                path.result.id,
                now,
                (old) => {
                  if (old.enabled && old.fresh) {
                    done({ ...old, ticket: { ...old.ticket, fallbackBlock: key } });
                  } else {
                    done(direct);
                  }
                },
                preferArrayBuffer
              );
            };
          },
          preferArrayBuffer
        );
      }
    );
  }

  read(sourceId: string, key: string, now: number, preferArrayBuffer?: false): Promise<BlobCacheRead>;
  read(sourceId: string, key: string, now: number, preferArrayBuffer: true): Promise<BlobCacheBytesRead>;
  read(sourceId: string, key: string, now: number, preferArrayBuffer = false): Promise<BlobCacheBytesRead> {
    if (key.startsWith('mz:')) {
      const slot = this._getPackSlot(PARTITION_PACK_FILE);
      if (slot !== undefined && slot.handle === undefined && slot.fallback === undefined) {
        return slot.ready.then(() => this._enqueueModelRead(sourceId, key, now, preferArrayBuffer));
      }
      return this._enqueueModelRead(sourceId, key, now, preferArrayBuffer);
    }
    return this._transaction<BlobCacheBytesRead>(
      ['control', 'sources', 'keys', 'metadata', 'bodies'],
      'readonly',
      (tx, done) => this._readEntry(tx, sourceId, key, now, done, preferArrayBuffer)
    );
  }

  private _enqueueModelRead(
    sourceId: string,
    key: string,
    now: number,
    preferArrayBuffer: boolean
  ): Promise<BlobCacheBytesRead> {
    return new Promise<BlobCacheBytesRead>((resolve, reject) => {
      this._pendingModelReads.push({ sourceId, key, now, preferArrayBuffer, resolve, reject });
      if (!this._modelReadFlushQueued) {
        this._modelReadFlushQueued = true;
        queueMicrotask(() => {
          this._modelReadFlushQueued = false;
          while (this._pendingModelReads.length > 0) {
            const batch = this._pendingModelReads.splice(0, MODEL_READ_BATCH_LIMIT);
            void this._readRevisionBatch(batch);
          }
        });
      }
    });
  }

  private _deliverModelEntry(
    waiting: readonly PendingModelRead[],
    policy: BlobCacheControl,
    definition: BlobCacheSource | undefined,
    epoch: KeyEpochs | undefined,
    row: Metadata | undefined,
    bodies?: IDBObjectStore,
    scopedPackHandles?: ReadonlyMap<string, SyncPackHandle>
  ): void {
    try {
      const first = waiting[0]!;
      if (!policy.enabled || !definition?.enabled) {
        for (const item of waiting) {
          item.resolve({ enabled: false });
        }
        return;
      }
      const ticket = readTicket(
        first.sourceId,
        first.key,
        policy,
        definition,
        keyEpoch(epoch, first.sourceId)
      );
      const ttlMs = definition.ttlMs ?? policy.ttlMs;
      const miss: BlobCacheBytesRead = { enabled: true, ticket, ttlMs };
      if (
        row === undefined ||
        row.sourceId !== first.sourceId ||
        row.sourceEpoch !== definition.epoch ||
        row.keyEpoch !== ticket.keyEpoch ||
        ttlMs === 0
      ) {
        for (const item of waiting) {
          item.resolve(miss);
        }
        return;
      }
      const expiresAt = Math.min(row.expiresAt, row.validatedAt + ttlMs);
      if (row.packFile === undefined) {
        if (bodies === undefined) {
          for (const item of waiting) {
            item.resolve(miss);
          }
          return;
        }
        const request = bodies.get(first.key) as IDBRequest<Blob | undefined>;
        request.onsuccess = () => {
          const body = request.result;
          for (const item of waiting) {
            item.resolve({
              ...miss,
              entry: { ...row, blob: body },
              fresh: body instanceof Blob && item.now >= row.validatedAt && item.now < expiresAt,
            });
          }
        };
        return;
      }
      for (const item of waiting) {
        if (item.now < row.validatedAt || item.now >= expiresAt) {
          item.resolve(miss);
          continue;
        }
        const handle = scopedPackHandles?.get(row.packFile) ?? this._packStreams?.get(row.packFile)?.handle;
        if (handle === undefined) {
          void this._readPackedWithoutSync(item, { ...miss, entry: row }).then(item.resolve, item.reject);
          continue;
        }
        const bytes = new Uint8Array(row.size);
        const readCount = handle.read(bytes, { at: row.packOffset ?? 0 });
        if (readCount !== row.size) {
          item.resolve(miss);
          continue;
        }
        item.resolve({
          ...miss,
          fresh: true,
          entry: { ...row, blob: item.preferArrayBuffer ? bytes.buffer : new Blob([bytes]) },
        });
      }
    } catch (error: unknown) {
      for (const item of waiting) {
        item.reject(error);
      }
    }
  }

  private async _readPackedWithoutSync(
    item: PendingModelRead,
    state: {
      readonly enabled: true;
      readonly ticket: StoreTicket;
      readonly ttlMs: number;
      readonly entry: Metadata;
    }
  ): Promise<BlobCacheBytesRead> {
    const { entry } = state;
    if (
      typeof navigator === 'undefined' ||
      typeof navigator.storage?.getDirectory !== 'function' ||
      navigator.locks === undefined ||
      entry.packFile === undefined
    ) {
      return { enabled: true, ticket: state.ticket, ttlMs: state.ttlMs };
    }
    const fileHandle = await (await this._packDirectory()).getFileHandle(entry.packFile);
    const offset = entry.packOffset ?? 0;
    const sliced = (await fileHandle.getFile()).slice(offset, offset + entry.size);
    if (sliced.size !== entry.size || !(await this.current(state.ticket))) {
      return { ...state, entry: { ...entry, blob: undefined }, fresh: false };
    }
    const materialized = await sliced.arrayBuffer();
    return {
      ...state,
      fresh: true,
      entry: { ...entry, blob: item.preferArrayBuffer ? materialized : new Blob([materialized]) },
    };
  }

  private _scheduleRangeReads(
    tx: IDBTransaction,
    batch: readonly PendingModelRead[],
    resolveEntry: (
      waiting: readonly PendingModelRead[],
      definition: BlobCacheSource | undefined,
      epoch: KeyEpochs | undefined,
      row: Metadata | undefined
    ) => void,
    rejectEntry: (waiting: readonly PendingModelRead[], error: unknown) => void
  ): void {
    const sourceStore = tx.objectStore('sources');
    const keys = tx.objectStore('keys') as RangeReadableObjectStore;
    const meta = tx.objectStore('metadata');
    const sources = new Map<string, IDBRequest<BlobCacheSource | undefined>>();
    const groups = new Map<string, Map<string, PendingModelRead[]>>();
    for (const item of batch) {
      if (!sources.has(item.sourceId)) {
        sources.set(item.sourceId, sourceStore.get(item.sourceId));
      }
      const firstSlash = item.key.indexOf('/');
      const secondSlash = item.key.indexOf('/', firstSlash + 1);
      const prefix = secondSlash >= 0 ? item.key.slice(0, secondSlash) : item.key;
      let group = groups.get(prefix);
      if (group === undefined) {
        group = new Map();
        groups.set(prefix, group);
      }
      const prior = group.get(item.key);
      if (prior !== undefined) {
        prior.push(item);
      } else {
        group.set(item.key, [item]);
      }
    }
    const readExact = (waiters: readonly PendingModelRead[]): void => {
      const item = waiters[0]!;
      const epoch = keys.get(item.key) as IDBRequest<KeyEpochs | undefined>;
      const row = meta.get(item.key) as IDBRequest<Metadata | undefined>;
      row.onsuccess = () => {
        try {
          resolveEntry(waiters, sources.get(item.sourceId)!.result, epoch.result, row.result);
        } catch (error: unknown) {
          rejectEntry(waiters, error);
        }
      };
    };
    for (const group of groups.values()) {
      if (group.size < 2 || typeof keys.getAllRecords !== 'function') {
        for (const waiters of group.values()) {
          readExact(waiters);
        }
        continue;
      }
      const ids = [...group.keys()].sort();
      const query = IDBKeyRange.bound(ids[0]!, ids[ids.length - 1]!);
      const count = Math.min(96, Math.max(12, ids.length * 3));
      const fences = keys.getAllRecords<KeyEpochs>({ query, count });
      const rows = meta.getAll(query, count) as IDBRequest<Metadata[]>;
      rows.onsuccess = () => {
        try {
          const epochMap = new Map(fences.result.map((record) => [record.primaryKey, record.value]));
          const byKey = new Map(rows.result.map((row) => [row.key, row]));
          const lastFence =
            fences.result.length === count ? fences.result[fences.result.length - 1]!.primaryKey : null;
          const lastRow = rows.result.length === count ? rows.result[rows.result.length - 1]!.key : null;
          for (const [key, waiters] of group) {
            if ((lastFence !== null && key > lastFence) || (lastRow !== null && key > lastRow)) {
              readExact(waiters);
            } else {
              resolveEntry(
                waiters,
                sources.get(waiters[0]!.sourceId)!.result,
                epochMap.get(key),
                byKey.get(key)
              );
            }
          }
        } catch (error: unknown) {
          for (const waiters of group.values()) {
            rejectEntry(waiters, error);
          }
        }
      };
    }
  }

  private _scheduleSnapshotReads(
    tx: IDBTransaction,
    batch: readonly PendingModelRead[],
    controlRequest: IDBRequest<BlobCacheControl | undefined>,
    resolveEntry: (
      waiting: readonly PendingModelRead[],
      definition: BlobCacheSource | undefined,
      epoch: KeyEpochs | undefined,
      row: Metadata | undefined
    ) => void,
    rejectEntry: (waiting: readonly PendingModelRead[], error: unknown) => void
  ): void {
    const fences = tx.objectStore('keys') as RangeReadableObjectStore;
    const meta = tx.objectStore('metadata');
    const sources = tx.objectStore('sources');
    const revisionRequest = tx.objectStore('control').get(REVISION_KEY) as IDBRequest<number | undefined>;
    const groups = new Map<string, PendingModelRead[]>();
    for (const item of batch) {
      const slash = item.key.indexOf('/');
      const model = slash >= 0 ? item.key.slice(0, slash) : item.key;
      let list = groups.get(model);
      if (list === undefined) {
        list = [];
        groups.set(model, list);
      }
      list.push(item);
    }
    const finish = (list: readonly PendingModelRead[], snapshot: ModelAddressSnapshot): void => {
      for (const item of list) {
        resolveEntry([item], snapshot.source, snapshot.epochs.get(item.key), snapshot.rows.get(item.key));
      }
    };
    revisionRequest.onsuccess = () => {
      const revision = revisionRequest.result ?? 0;
      let table = this._addressSnapshot;
      if (table === undefined || table.revision !== revision) {
        table = { revision, totalRows: 0, models: new Map() };
        this._addressSnapshot = table;
      }
      table.policy = IndexedBlobStore._control(controlRequest.result);
      for (const [model, list] of groups) {
        const known = table.models.get(model);
        if (known !== undefined && known !== 'overflow') {
          finish(list, known);
          continue;
        }
        if (known === 'overflow' || typeof fences.getAllRecords !== 'function') {
          this._scheduleRangeReads(tx, list, resolveEntry, rejectEntry);
          continue;
        }
        const base = model + '/';
        const query = IDBKeyRange.bound(base, base + '\uffff');
        const source = sources.get(list[0]!.sourceId) as IDBRequest<BlobCacheSource | undefined>;
        const epochs = fences.getAllRecords<KeyEpochs>({ query, count: MAXIMUM_SNAPSHOT_ROWS_PER_MODEL + 1 });
        const rows = meta.getAll(query, MAXIMUM_SNAPSHOT_ROWS_PER_MODEL + 1) as IDBRequest<Metadata[]>;
        rows.onsuccess = () => {
          try {
            if (
              epochs.result.length > MAXIMUM_SNAPSHOT_ROWS_PER_MODEL ||
              rows.result.length > MAXIMUM_SNAPSHOT_ROWS_PER_MODEL
            ) {
              table.models.set(model, 'overflow');
              this._scheduleRangeReads(tx, list, resolveEntry, rejectEntry);
              return;
            }
            const incomingRows = rows.result.length;
            while (
              table.models.size > 0 &&
              (table.models.size >= MAXIMUM_SNAPSHOT_MODELS ||
                table.totalRows + incomingRows > MAXIMUM_SNAPSHOT_TOTAL_ROWS)
            ) {
              const oldestKey = table.models.keys().next().value!;
              if (oldestKey === model) {
                break;
              }
              const oldest = table.models.get(oldestKey);
              table.models.delete(oldestKey);
              if (oldest !== undefined && oldest !== 'overflow') {
                table.totalRows = Math.max(0, table.totalRows - oldest.rows.size);
              }
            }
            const snapshot: ModelAddressSnapshot = {
              source: source.result,
              epochs: new Map(epochs.result.map((record) => [record.primaryKey, record.value])),
              rows: new Map(rows.result.map((row) => [row.key, row])),
            };
            const prior = table.models.get(model);
            if (prior !== undefined && prior !== 'overflow') {
              table.totalRows = Math.max(0, table.totalRows - prior.rows.size);
            }
            table.models.set(model, snapshot);
            table.totalRows += snapshot.rows.size;
            finish(list, snapshot);
          } catch (error: unknown) {
            rejectEntry(list, error);
          }
        };
      }
    };
  }

  private async _authoritativeModelReadBatch(
    batch: readonly PendingModelRead[],
    metadataFirst = false,
    scopedPackHandles?: ReadonlyMap<string, SyncPackHandle>
  ): Promise<void> {
    const idbItems: PendingModelRead[] = [];
    try {
      await this._transaction<void>(
        metadataFirst
          ? ['control', 'sources', 'keys', 'metadata']
          : ['control', 'sources', 'keys', 'metadata', 'bodies'],
        'readonly',
        (tx, done) => {
          const controlRequest = tx.objectStore('control').get('global') as IDBRequest<
            BlobCacheControl | undefined
          >;
          const bodies = metadataFirst ? undefined : tx.objectStore('bodies');
          const resolveEntry = (
            waiting: readonly PendingModelRead[],
            definition: BlobCacheSource | undefined,
            epoch: KeyEpochs | undefined,
            row: Metadata | undefined
          ) => {
            if (metadataFirst && row !== undefined && row.packFile === undefined) {
              idbItems.push(...waiting);
              return;
            }
            this._deliverModelEntry(
              waiting,
              IndexedBlobStore._control(controlRequest.result),
              definition,
              epoch,
              row,
              bodies,
              scopedPackHandles
            );
          };
          const rejectEntry = (waiting: readonly PendingModelRead[], error: unknown) => {
            for (const item of waiting) {
              item.reject(error);
            }
          };
          this._scheduleSnapshotReads(tx, batch, controlRequest, resolveEntry, rejectEntry);
          done(undefined);
        }
      );
      if (idbItems.length > 0) {
        // Re-enter the full transaction under the same allocator lease for mixed/migrated IDB rows.
        await this._authoritativeModelReadBatch(idbItems, false, scopedPackHandles);
      }
    } catch (error: unknown) {
      for (const item of batch) {
        item.reject(error);
      }
    }
  }

  private async _readRevisionBatch(batch: readonly PendingModelRead[]): Promise<void> {
    try {
      const db = await this._open();
      const opfsMode = db.version === FENCED_SCHEMA_VERSION ? await this._ensureOpfsMode() : 'unavailable';
      const sharedFile = opfsMode === 'shared-unsafe' ? await this._revisionHandle() : undefined;
      let dirty = false;

      const runRead = async (
        file: RevisionFileHandle | undefined,
        scopedPackHandles: ReadonlyMap<string, SyncPackHandle> | undefined
      ): Promise<void> => {
        const table = this._addressSnapshot;
        if (
          file !== undefined &&
          this._fenceSchema !== IDB_ONLY_SCHEMA_VERSION &&
          table?.policy !== undefined
        ) {
          const revision = readRevisionValue(file);
          dirty = revision === 0;
          if (revision > 0 && revision === table.revision) {
            const matched: [PendingModelRead, ModelAddressSnapshot, Metadata][] = [];
            for (const item of batch) {
              const slash = item.key.indexOf('/');
              const model = table.models.get(slash >= 0 ? item.key.slice(0, slash) : item.key);
              if (model === undefined || model === 'overflow') {
                break;
              }
              const row = model.rows.get(item.key);
              const handle =
                row?.packFile === undefined
                  ? undefined
                  : (scopedPackHandles?.get(row.packFile) ?? this._packStreams?.get(row.packFile)?.handle);
              if (
                row?.packFile === undefined ||
                model.source?.sourceId !== item.sourceId ||
                handle === undefined
              ) {
                break;
              }
              matched.push([item, model, row]);
            }
            if (matched.length === batch.length) {
              for (const [item, model, row] of matched) {
                this._deliverModelEntry(
                  [item],
                  table.policy,
                  model.source,
                  model.epochs.get(item.key),
                  row,
                  undefined,
                  scopedPackHandles
                );
              }
              return;
            }
          }
        }
        // Hold the allocator lease until every slow/fallback body in this batch is materialized.
        let remaining = batch.length;
        await new Promise<void>((resolve, reject) => {
          const wrapped: PendingModelRead[] = batch.map((item) => ({
            ...item,
            resolve(value) {
              Promise.resolve(value).then(
                (settled) => {
                  item.resolve(settled);
                  if (--remaining === 0) {
                    resolve();
                  }
                },
                (error: unknown) => {
                  item.reject(error);
                  reject(error);
                }
              );
            },
            reject(error) {
              item.reject(error);
              reject(error);
            },
          }));
          this._authoritativeModelReadBatch(
            wrapped,
            file !== undefined &&
              this._fenceSchema !== IDB_ONLY_SCHEMA_VERSION &&
              typeof navigator !== 'undefined' &&
              navigator.locks !== undefined,
            scopedPackHandles
          ).catch(reject);
        });
      };

      if (typeof navigator !== 'undefined' && navigator.locks !== undefined) {
        if (opfsMode === 'exclusive-scoped') {
          // Exclusive-only OPFS (Safari/Firefox/Chromium 108-120): open one sync handle pair per batch inside the lock.
          await navigator.locks.request(this._lockName, { mode: 'exclusive' }, async () => {
            const revAccess = await this._acquireRevisionAccess();
            const packAccess = await this._acquirePackAccess(PARTITION_PACK_FILE);
            const scoped = new Map<string, SyncPackHandle>();
            if (packAccess !== undefined) {
              scoped.set(PARTITION_PACK_FILE, packAccess.handle);
            }
            try {
              await runRead(revAccess?.file, scoped.size > 0 ? scoped : undefined);
              if (
                dirty &&
                !this._packClosed &&
                this._fenceSchema !== IDB_ONLY_SCHEMA_VERSION &&
                revAccess !== undefined &&
                readRevisionValue(revAccess.file) === 0
              ) {
                const revision = await this._rawTransaction<number>(['control'], 'readonly', (tx, done) => {
                  const request = tx.objectStore('control').get(REVISION_KEY) as IDBRequest<
                    number | undefined
                  >;
                  request.onsuccess = () => done(request.result ?? 0);
                });
                if (revision > 0 && !this._packClosed) {
                  publishRevisionValue(revAccess.file, revision);
                }
                dirty = false;
              }
            } finally {
              packAccess?.release();
              revAccess?.release();
            }
          });
        } else {
          await navigator.locks.request(this._lockName, { mode: 'shared' }, () =>
            runRead(sharedFile, undefined)
          );
        }
      } else {
        await runRead(sharedFile, undefined);
      }

      if (
        dirty &&
        !this._packClosed &&
        this._fenceSchema !== IDB_ONLY_SCHEMA_VERSION &&
        sharedFile !== undefined &&
        typeof navigator !== 'undefined' &&
        navigator.locks !== undefined
      ) {
        await navigator.locks.request(this._lockName, { mode: 'exclusive' }, async () => {
          if (
            this._packClosed ||
            this._fenceSchema === IDB_ONLY_SCHEMA_VERSION ||
            readRevisionValue(sharedFile) !== 0
          ) {
            return;
          }
          const revision = await this._rawTransaction<number>(['control'], 'readonly', (tx, done) => {
            const request = tx.objectStore('control').get(REVISION_KEY) as IDBRequest<number | undefined>;
            request.onsuccess = () => done(request.result ?? 0);
          });
          if (revision > 0 && !this._packClosed) {
            publishRevisionValue(sharedFile, revision);
          }
        });
      }
    } catch (error: unknown) {
      for (const item of batch) {
        item.reject(error);
      }
    }
  }

  private _readEntry(
    tx: IDBTransaction,
    sourceId: string,
    key: string,
    now: number,
    done: (value: BlobCacheBytesRead) => void,
    preferArrayBuffer = false
  ): void {
    const controlRequest = tx.objectStore('control').get('global') as IDBRequest<
      BlobCacheControl | undefined
    >;
    const sourceRequest = tx.objectStore('sources').get(sourceId) as IDBRequest<BlobCacheSource | undefined>;
    const keyRequest = tx.objectStore('keys').get(key) as IDBRequest<KeyEpochs | undefined>;
    const metadataRequest = tx.objectStore('metadata').get(key) as IDBRequest<Metadata | undefined>;
    const bodyRequest = tx.objectStore('bodies').get(key) as IDBRequest<Blob | undefined>;
    let remaining = 5;
    /** Join parallel native reads; speculative bytes cannot escape disabled/stale-identity/zero-TTL state. */
    const ready = (): void => {
      if (--remaining !== 0) {
        return;
      }
      const control = IndexedBlobStore._control(controlRequest.result);
      const source = sourceRequest.result;
      if (!control.enabled || !source?.enabled) {
        done({ enabled: false });
        return;
      }
      const ticket = readTicket(sourceId, key, control, source, keyEpoch(keyRequest.result, sourceId));
      const entry = metadataRequest.result;
      const ttl = source.ttlMs ?? control.ttlMs;
      if (
        entry === undefined ||
        entry.sourceId !== sourceId ||
        entry.sourceEpoch !== source.epoch ||
        entry.keyEpoch !== ticket.keyEpoch ||
        ttl === 0
      ) {
        done({ enabled: true, ticket, ttlMs: ttl });
        return;
      }
      const fresh = now >= entry.validatedAt && now < Math.min(entry.expiresAt, entry.validatedAt + ttl);
      if (entry.packFile !== undefined) {
        const handle = this._packStreams?.get(entry.packFile)?.handle;
        if (handle !== undefined && fresh) {
          const bytes = new Uint8Array(entry.size);
          if (handle.read(bytes, { at: entry.packOffset ?? 0 }) === entry.size) {
            done({
              enabled: true,
              ticket,
              ttlMs: ttl,
              entry: { ...entry, blob: preferArrayBuffer ? bytes.buffer : new Blob([bytes]) },
              fresh: true,
            });
            return;
          }
        }
        done({ enabled: true, ticket, ttlMs: ttl, entry: { ...entry, blob: undefined }, fresh: false });
        return;
      }
      done({
        enabled: true,
        ticket,
        ttlMs: ttl,
        entry: { ...entry, blob: bodyRequest.result },
        fresh: fresh && bodyRequest.result instanceof Blob,
      });
    };
    controlRequest.onsuccess = ready;
    sourceRequest.onsuccess = ready;
    keyRequest.onsuccess = ready;
    metadataRequest.onsuccess = ready;
    bodyRequest.onsuccess = ready;
  }
  /**
   * @private Read all write fences concurrently inside the caller's atomic transaction; finish only after every request completes.
   */
  private _check(
    tx: IDBTransaction,
    ticket: StoreTicket,
    finish: (valid: boolean, control: BlobCacheControl, source: BlobCacheSource | undefined) => void
  ): void {
    const control = tx.objectStore('control').get('global') as IDBRequest<BlobCacheControl | undefined>;
    const source = tx.objectStore('sources').get(ticket.sourceId) as IDBRequest<BlobCacheSource | undefined>;
    const key = tx.objectStore('keys').get(ticket.key) as IDBRequest<KeyEpochs | undefined>;
    const fallback =
      ticket.fallbackBlock === undefined ? undefined : tx.objectStore('keys').get(ticket.fallbackBlock);
    let remaining = fallback === undefined ? 3 : 4;
    /** Native callback fan-in retains this transaction's generation proof, never an earlier batch's result. */
    const ready = (): void => {
      if (--remaining !== 0) {
        return;
      }
      const policy = IndexedBlobStore._control(control.result);
      const definition = source.result;
      finish(
        Boolean(
          policy.enabled &&
          policy.epoch === ticket.controlEpoch &&
          definition?.enabled &&
          definition.epoch === ticket.sourceEpoch &&
          (definition.policyEpoch ?? 0) === ticket.policyEpoch &&
          keyEpoch(key.result, ticket.sourceId) === ticket.keyEpoch &&
          keyEpoch(fallback?.result, ticket.sourceId) === 0
        ),
        policy,
        definition
      );
    };
    control.onsuccess = ready;
    source.onsuccess = ready;
    key.onsuccess = ready;
    if (fallback !== undefined) {
      fallback.onsuccess = ready;
    }
  }
  /**
   * @param ticket Captured generation proof.
   * @returns Fresh transactional validity; simultaneous queued checks share the next transaction only.
   * @throws Actual storage failure.
   */
  async current(ticket: StoreTicket): Promise<boolean> {
    return await new Promise<boolean>((resolve, reject) => {
      this._pendingChecks.push({ ticket, resolve, reject });
      if (!this._checking) {
        this._checking = true;
        void this._drainChecks();
      }
    });
  }
  /**
   * @private Drain batches using a new transaction for each cohort, allowing intervening invalidation to fence subsequent readers.
   */
  private async _drainChecks(): Promise<void> {
    try {
      while (this._pendingChecks.length > 0) {
        const batch = this._pendingChecks.splice(0);
        try {
          const values = await this._transaction<boolean[]>(
            ['control', 'sources', 'keys'],
            'readonly',
            (tx, done) => this._checkBatch(tx, batch, done)
          );
          for (let index = 0; index < batch.length; index++) {
            batch[index]!.resolve(values[index]!);
          }
        } catch (error) {
          for (const check of batch) {
            check.reject(error);
          }
        }
      }
    } finally {
      this._checking = false;
    }
  }
  /**
   * @private Share only simultaneous native fence reads; ordered booleans are computed after all reads in this current snapshot complete.
   */
  private _checkBatch(tx: IDBTransaction, batch: ValidityCheck[], done: (values: boolean[]) => void): void {
    const control = tx.objectStore('control').get('global') as IDBRequest<BlobCacheControl | undefined>;
    const sources = new Map<string, IDBRequest<BlobCacheSource | undefined>>();
    const keys = new Map<string, IDBRequest<KeyEpochs | undefined>>();
    for (const { ticket } of batch) {
      if (!sources.has(ticket.sourceId)) {
        sources.set(ticket.sourceId, tx.objectStore('sources').get(ticket.sourceId));
      }
      if (!keys.has(ticket.key)) {
        keys.set(ticket.key, tx.objectStore('keys').get(ticket.key));
      }
      if (ticket.fallbackBlock !== undefined && !keys.has(ticket.fallbackBlock)) {
        keys.set(ticket.fallbackBlock, tx.objectStore('keys').get(ticket.fallbackBlock));
      }
    }
    let remaining = 1 + sources.size + keys.size;
    /** Native completions may arrive out of order; none can publish a partially-read validity result. */
    const ready = (): void => {
      if (--remaining !== 0) {
        return;
      }
      const policy = IndexedBlobStore._control(control.result);
      done(
        batch.map(({ ticket }) => {
          const source = sources.get(ticket.sourceId)!.result;
          return Boolean(
            policy.enabled &&
            policy.epoch === ticket.controlEpoch &&
            source?.enabled &&
            source.epoch === ticket.sourceEpoch &&
            (source.policyEpoch ?? 0) === ticket.policyEpoch &&
            keyEpoch(keys.get(ticket.key)!.result, ticket.sourceId) === ticket.keyEpoch &&
            (ticket.fallbackBlock === undefined ||
              keyEpoch(keys.get(ticket.fallbackBlock)!.result, ticket.sourceId) === 0)
          );
        })
      );
    };
    control.onsuccess = ready;
    for (const request of sources.values()) {
      request.onsuccess = ready;
    }
    for (const request of keys.values()) {
      request.onsuccess = ready;
    }
  }

  /**
   * @private Recompute live OPFS pack ranges under the allocator lock and truncate freed trailing space.
   */
  private async _refreshFreeSpace(
    existingHandles?: ReadonlyMap<string, SyncPackHandle>
  ): Promise<Map<string, [number, number][]>> {
    const rows = await this._rawTransaction<Metadata[]>(['metadata'], 'readonly', (tx, done) => {
      const request = tx.objectStore('metadata').getAll() as IDBRequest<Metadata[]>;
      request.onsuccess = () => done(request.result);
    });
    const ranges = new Map<string, [number, number][]>();
    for (const row of rows) {
      if (row.packFile !== undefined) {
        let list = ranges.get(row.packFile);
        if (list === undefined) {
          list = [];
          ranges.set(row.packFile, list);
        }
        list.push([row.packOffset ?? 0, row.size]);
      }
    }
    const mode = await this._ensureOpfsMode();
    if (mode === 'unavailable') {
      return ranges;
    }
    const fileNames = new Set<string>([PARTITION_PACK_FILE, ...ranges.keys()]);
    if (this._packStreams !== undefined) {
      for (const name of this._packStreams.keys()) {
        fileNames.add(name);
      }
    }
    for (const name of fileNames) {
      const existing = existingHandles?.get(name);
      const acquired = existing !== undefined ? undefined : await this._acquirePackAccess(name);
      const handle = existing ?? acquired?.handle;
      try {
        if (handle === undefined) {
          continue;
        }
        const list = (ranges.get(name) ?? []).sort((a, b) => a[0] - b[0]);
        let end = 0;
        let hasGap = false;
        for (const [offset, size] of list) {
          const aligned = Math.ceil(end / 64) * 64;
          if (offset > aligned) {
            hasGap = true;
          }
          end = offset + size;
        }
        if (handle.getSize() > end) {
          handle.truncate(end);
        }
        if (hasGap) {
          this._packHasHoles = true;
        }
      } finally {
        acquired?.release();
      }
    }
    return ranges;
  }

  /**
   * @private Write-through update for the in-memory address snapshot after a local commit advances revision by 1.
   */
  private _applySnapshotMutation(
    committedRevision: number,
    policy: BlobCacheControl | undefined,
    storedRows: readonly Metadata[],
    evictedRows: readonly Metadata[]
  ): void {
    const table = this._addressSnapshot;
    if (table === undefined || table.revision !== committedRevision - 1) {
      return;
    }
    if (policy !== undefined) {
      table.policy = policy;
    }
    for (const victim of evictedRows) {
      const slash = victim.key.indexOf('/');
      const modelKey = slash >= 0 ? victim.key.slice(0, slash) : victim.key;
      const snap = table.models.get(modelKey);
      if (snap !== undefined && snap !== 'overflow' && snap.rows.delete(victim.key)) {
        table.totalRows = Math.max(0, table.totalRows - 1);
      }
    }
    for (const row of storedRows) {
      const slash = row.key.indexOf('/');
      const modelKey = slash >= 0 ? row.key.slice(0, slash) : row.key;
      const snap = table.models.get(modelKey);
      if (snap === undefined || snap === 'overflow') {
        continue;
      }
      const had = snap.rows.has(row.key);
      if (!had && snap.rows.size >= MAXIMUM_SNAPSHOT_ROWS_PER_MODEL) {
        table.totalRows = Math.max(0, table.totalRows - snap.rows.size);
        table.models.set(modelKey, 'overflow');
        continue;
      }
      snap.rows.set(row.key, row);
      if (!had) {
        table.totalRows++;
      }
    }
    table.revision = committedRevision;
  }

  /**
   * @param ticket Original generations.
   * @param entry Accepted immutable Blob/HTTP facts.
   * @param signal Write-only cancellation.
   * @returns Whether the atomic generations/budget permit storage.
   * @throws Native storage/abort failure.
   */
  async put(ticket: StoreTicket, entry: BlobCacheWrite, signal?: AbortSignal): Promise<boolean> {
    if (ticket.key.startsWith('mz:')) {
      return await this._enqueueModelPut(ticket, entry, signal);
    }
    const operation = this._putAfter(this._putTail, ticket, entry, signal);
    this._putTail = operation;
    try {
      return await operation;
    } finally {
      if (this._putTail === operation) {
        this._putTail = undefined;
      }
    }
  }

  /**
   * Persist multiple entries in coalesced OPFS + IndexedDB batches (1 exclusive lock, 1 flush, 1 transaction per chunk).
   * @param items Ordered tickets and immutable Blob/HTTP facts to persist.
   * @returns Per-item admission booleans in input order; rejected/aborted items settle cleanly via individual errors.
   */
  async putBatch(items: readonly BlobCacheBatchPutItem[]): Promise<boolean[]> {
    if (items.length === 0) {
      return [];
    }
    return await Promise.all(items.map((item) => this.put(item.ticket, item.entry, item.signal)));
  }

  /**
   * @private Queue concurrent model-block writes so bursts coalesce into 1 OPFS flush and 1 IDB transaction.
   */
  private _enqueueModelPut(
    ticket: StoreTicket,
    entry: BlobCacheWrite,
    signal: AbortSignal | undefined
  ): Promise<boolean> {
    if (this._closed || this._closing) {
      return Promise.reject(new Error('Persistent cache store is closed.'));
    }
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? createAbortError('Persistent cache write aborted.'));
    }
    return new Promise<boolean>((resolve, reject) => {
      this._pendingModelPuts.push({ ticket, entry, signal, resolve, reject });
      if (!this._modelPutDrainScheduled) {
        this._modelPutDrainScheduled = true;
        const previous = this._putTail;
        const drain = this._drainModelPutsAfter(previous);
        this._putTail = drain;
        void drain.finally(() => {
          if (this._putTail === drain) {
            this._putTail = undefined;
          }
        });
      }
    });
  }

  private async _drainModelPutsAfter(previous: Promise<boolean | void> | undefined): Promise<void> {
    // Yield one microtask so synchronous bursts of concurrent put() calls coalesce into the first batch.
    await Promise.resolve();
    if (previous !== undefined) {
      try {
        await previous;
      } catch {
        /* Independent failed writes must not poison later model batches. */
      }
    }
    try {
      while (this._pendingModelPuts.length > 0) {
        const batch: PendingModelPut[] = [];
        let bytes = 0;
        while (this._pendingModelPuts.length > 0 && batch.length < MODEL_PUT_BATCH_LIMIT) {
          const next = this._pendingModelPuts[0]!;
          const nextBytes = next.entry.blob.size;
          if (batch.length > 0 && bytes + nextBytes > MODEL_PUT_BATCH_MAX_BYTES) {
            break;
          }
          batch.push(this._pendingModelPuts.shift()!);
          bytes += nextBytes;
        }
        if (batch.length === 1) {
          const single = batch[0]!;
          try {
            single.resolve(await this._putAfter(undefined, single.ticket, single.entry, single.signal));
          } catch (error: unknown) {
            single.reject(error);
          }
        } else if (batch.length > 1) {
          await this._putModelBatch(batch);
        }
      }
    } finally {
      this._modelPutDrainScheduled = false;
      if (this._pendingModelPuts.length > 0 && !this._closed && !this._closing) {
        const followUp = this._drainModelPutsAfter(undefined);
        this._putTail = followUp;
        void followUp.finally(() => {
          if (this._putTail === followUp) {
            this._putTail = undefined;
          }
        });
      }
    }
  }

  /**
   * @private Persist a coalesced batch of model blocks using a single allocator lock, single OPFS flush, and single IDB transaction.
   */
  private async _putModelBatch(batch: readonly PendingModelPut[]): Promise<void> {
    interface PreparedItem {
      readonly item: PendingModelPut;
      readonly body: Uint8Array;
      packLocation?: PackWriteLocation;
    }

    const prepared: PreparedItem[] = [];
    await Promise.all(
      batch.map(async (item) => {
        if (this._closed || this._closing) {
          item.reject(new Error('Persistent cache store is closed.'));
          return;
        }
        if (item.signal?.aborted) {
          item.reject(item.signal.reason ?? createAbortError('Persistent cache write aborted.'));
          return;
        }
        try {
          const body = new Uint8Array(await item.entry.blob.arrayBuffer());
          if (item.signal?.aborted) {
            item.reject(item.signal.reason ?? createAbortError('Persistent cache write aborted.'));
            return;
          }
          prepared.push({ item, body });
        } catch (error: unknown) {
          item.reject(error);
        }
      })
    );

    if (prepared.length === 0) {
      return;
    }
    // Preserve original caller ordering for deterministic replacement/eviction semantics.
    const order = new Map<PendingModelPut, number>();
    for (let i = 0; i < batch.length; i++) {
      order.set(batch[i]!, i);
    }
    prepared.sort((a, b) => order.get(a.item)! - order.get(b.item)!);

    if (prepared.length === 1) {
      const only = prepared[0]!.item;
      try {
        only.resolve(await this._putAfter(undefined, only.ticket, only.entry, only.signal));
      } catch (error: unknown) {
        only.reject(error);
      }
      return;
    }

    const runBatch = async (ownsAllocator: boolean): Promise<void> => {
      const active: PreparedItem[] = [];
      for (const p of prepared) {
        if (p.item.signal?.aborted) {
          p.item.reject(p.item.signal.reason ?? createAbortError('Persistent cache write aborted.'));
        } else {
          active.push(p);
        }
      }
      if (active.length === 0) {
        return;
      }

      const db = await this._open();
      const canUseOpfs =
        ownsAllocator &&
        !this._packClosed &&
        this._fenceSchema !== IDB_ONLY_SCHEMA_VERSION &&
        db.version === FENCED_SCHEMA_VERSION &&
        (await this._ensureOpfsMode()) !== 'unavailable';

      const packAccess = canUseOpfs ? await this._acquirePackAccess(PARTITION_PACK_FILE) : undefined;
      const revAccess = packAccess !== undefined ? await this._acquireRevisionAccess() : undefined;
      const packHandle = packAccess !== undefined && revAccess !== undefined ? packAccess.handle : undefined;
      const priorSize = packHandle !== undefined ? packHandle.getSize() : 0;
      let anyCommitted = false;
      let wroteAnyPackBytes = false;
      let wroteIntoHole = false;

      try {
        if (packHandle !== undefined && revAccess !== undefined) {
          publishRevisionValue(revAccess.file, 0);
          let regions: [number, number][] | undefined;
          if (this._packHasHoles) {
            this._packHasHoles = false;
            const existingMap = new Map<string, SyncPackHandle>([[PARTITION_PACK_FILE, packHandle]]);
            regions = (await this._refreshFreeSpace(existingMap)).get(PARTITION_PACK_FILE) ?? [];
            regions.sort((a, b) => a[0] - b[0]);
          }
          let tailCursor = packHandle.getSize();
          for (const p of active) {
            let at = Math.ceil(tailCursor / 64) * 64;
            if (regions !== undefined) {
              let end = 0;
              let placedInHole = false;
              for (let idx = 0; idx < regions.length; idx++) {
                const [start, size] = regions[idx]!;
                const candidate = Math.ceil(end / 64) * 64;
                if (candidate + p.body.length <= start) {
                  at = candidate;
                  regions.splice(idx, 0, [at, p.body.length]);
                  placedInHole = true;
                  wroteIntoHole = true;
                  break;
                }
                end = start + size;
              }
              if (!placedInHole) {
                at = Math.ceil(Math.max(tailCursor, end) / 64) * 64;
                regions.push([at, p.body.length]);
                tailCursor = at + p.body.length;
              }
            } else {
              tailCursor = at + p.body.length;
            }
            if (packHandle.write(p.body, { at }) !== p.body.length) {
              throw new Error('Incomplete OPFS batch body write.');
            }
            p.packLocation = { file: PARTITION_PACK_FILE, offset: at };
            wroteAnyPackBytes = true;
          }
          // One single fsync for the entire coalesced batch!
          packHandle.flush();
        }

        this._packReplaced = false;
        const batchResult = await this._putBatchInternal(active, ownsAllocator, revAccess?.file);
        anyCommitted = batchResult.committedCount > 0;

        for (let i = 0; i < active.length; i++) {
          const outcome = batchResult.outcomes[i]!;
          if (outcome.aborted) {
            active[i]!.item.reject(
              active[i]!.item.signal?.reason ?? createAbortError('Persistent cache write aborted.')
            );
          } else {
            active[i]!.item.resolve(outcome.stored);
          }
        }

        const needsReclaim =
          packHandle !== undefined &&
          (this._packReplaced || (wroteAnyPackBytes && batchResult.committedCount < active.length));
        if (needsReclaim) {
          const existingMap = new Map<string, SyncPackHandle>([[PARTITION_PACK_FILE, packHandle]]);
          await this._refreshFreeSpace(existingMap);
        }
      } catch (error: unknown) {
        for (const p of active) {
          p.item.reject(error);
        }
      } finally {
        if (
          !anyCommitted &&
          wroteAnyPackBytes &&
          !wroteIntoHole &&
          packHandle !== undefined &&
          !this._packClosed
        ) {
          try {
            packHandle.truncate(priorSize);
          } catch {
            /* Best-effort trailing pack cleanup after rolled-back batch. */
          }
        }
        packAccess?.release();
        revAccess?.release();
      }
    };

    if (typeof navigator !== 'undefined' && navigator.locks !== undefined) {
      await navigator.locks.request(this._lockName, { mode: 'exclusive' }, () => runBatch(true));
    } else {
      await runBatch(false);
    }
  }

  /**
   * @private Commit a coalesced batch of entries inside ONE readwrite transaction with per-item epoch and budget checks.
   */
  private async _putBatchInternal(
    items: readonly {
      readonly item: PendingModelPut;
      readonly packLocation?: PackWriteLocation;
    }[],
    ownsAllocator: boolean,
    existingRevision: RevisionFileHandle | undefined
  ): Promise<{
    readonly outcomes: readonly { readonly stored: boolean; readonly aborted: boolean }[];
    readonly committedCount: number;
  }> {
    let committedPolicy: BlobCacheControl | undefined;
    let committedRows: Metadata[] = [];
    let committedVictims: Metadata[] = [];

    const execute = <T>(
      names: string[],
      mode: IDBTransactionMode,
      action: (tx: IDBTransaction, done: (value: T) => void) => void
    ) =>
      ownsAllocator
        ? this._writeUnderAllocator<T>(
            names,
            mode,
            action,
            undefined,
            false,
            existingRevision,
            (revision) => {
              this._applySnapshotMutation(revision, committedPolicy, committedRows, committedVictims);
            }
          )
        : this._transaction<T>(names, mode, action);

    return await execute(
      ['control', 'sources', 'keys', 'metadata', 'bodies', 'usage'],
      'readwrite',
      (tx, done) => {
        const controlReq = tx.objectStore('control').get('global') as IDBRequest<
          BlobCacheControl | undefined
        >;
        const sourcesStore = tx.objectStore('sources');
        const keysStore = tx.objectStore('keys');
        const metadataStore = tx.objectStore('metadata');
        const bodiesStore = tx.objectStore('bodies');
        const totalsStore = tx.objectStore('usage');

        const sourceReqs = new Map<string, IDBRequest<BlobCacheSource | undefined>>();
        const keyReqs = new Map<string, IDBRequest<KeyEpochs | undefined>>();
        const priorReqs = new Map<string, IDBRequest<Metadata | undefined>>();
        const usageReq = totalsStore.get('global') as IDBRequest<StoredUsage | undefined>;

        for (const entry of items) {
          const { ticket } = entry.item;
          if (!sourceReqs.has(ticket.sourceId)) {
            sourceReqs.set(ticket.sourceId, sourcesStore.get(ticket.sourceId));
          }
          if (!keyReqs.has(ticket.key)) {
            keyReqs.set(ticket.key, keysStore.get(ticket.key));
          }
          if (ticket.fallbackBlock !== undefined && !keyReqs.has(ticket.fallbackBlock)) {
            keyReqs.set(ticket.fallbackBlock, keysStore.get(ticket.fallbackBlock));
          }
          if (!priorReqs.has(ticket.key)) {
            priorReqs.set(ticket.key, metadataStore.get(ticket.key));
          }
        }

        let remaining = 2 + sourceReqs.size + keyReqs.size + priorReqs.size;
        const onAllFetched = (): void => {
          if (--remaining !== 0) {
            return;
          }
          const control = IndexedBlobStore._control(controlReq.result);
          committedPolicy = control;

          const outcomes: { stored: boolean; aborted: boolean }[] = new Array(items.length);
          const acceptedIndices: number[] = [];
          const acceptedMeta: Metadata[] = [];
          const acceptedBlobs: Blob[] = [];

          for (let i = 0; i < items.length; i++) {
            const { item, packLocation } = items[i]!;
            if (item.signal?.aborted) {
              outcomes[i] = { stored: false, aborted: true };
              continue;
            }
            const { ticket, entry } = item;
            const source = sourceReqs.get(ticket.sourceId)!.result;
            const valid = Boolean(
              control.enabled &&
              control.epoch === ticket.controlEpoch &&
              source?.enabled &&
              source.epoch === ticket.sourceEpoch &&
              (source.policyEpoch ?? 0) === ticket.policyEpoch &&
              keyEpoch(keyReqs.get(ticket.key)!.result, ticket.sourceId) === ticket.keyEpoch &&
              (ticket.fallbackBlock === undefined ||
                keyEpoch(keyReqs.get(ticket.fallbackBlock)!.result, ticket.sourceId) === 0)
            );
            const size = entry.blob.size;
            const category = source?.category;
            const categoryLimit = category === undefined ? undefined : control.categories[category]?.maxBytes;
            if (
              !valid ||
              size > control.maxEntryBytes ||
              size > control.maxBytes ||
              control.maxEntries === 0 ||
              (categoryLimit !== undefined && size > categoryLimit)
            ) {
              outcomes[i] = { stored: false, aborted: false };
              continue;
            }
            const { blob, ...facts } = entry;
            const stored: Metadata = {
              ...facts,
              key: ticket.key,
              sourceId: ticket.sourceId,
              sourceEpoch: ticket.sourceEpoch,
              controlEpoch: ticket.controlEpoch,
              keyEpoch: ticket.keyEpoch,
              policyEpoch: ticket.policyEpoch,
              size,
              ...(category === undefined ? {} : { category }),
              ...(packLocation === undefined
                ? {}
                : { packFile: packLocation.file, packOffset: packLocation.offset }),
            };
            outcomes[i] = { stored: true, aborted: false };
            acceptedIndices.push(i);
            acceptedMeta.push(stored);
            acceptedBlobs.push(blob);
          }

          if (acceptedMeta.length === 0) {
            done({ outcomes, committedCount: 0 });
            return;
          }

          const finishCommit = (
            finalUsage: StoredUsage,
            finalRowsToWrite: ReadonlyMap<
              string,
              { meta: Metadata; blob: Blob; priorPack: string | undefined }
            >,
            victims: readonly Metadata[]
          ): void => {
            for (const victim of victims) {
              if (victim.packFile !== undefined) {
                this._packReplaced = true;
              }
              account(finalUsage, victim, -1);
              metadataStore.delete(victim.key);
              bodiesStore.delete(victim.key);
            }
            committedRows = [];
            committedVictims = [...victims];
            for (const { meta, blob, priorPack } of finalRowsToWrite.values()) {
              metadataStore.put(meta);
              committedRows.push(meta);
              if (meta.packFile === undefined) {
                bodiesStore.put(blob, meta.key);
              } else if (priorPack === undefined) {
                bodiesStore.delete(meta.key);
              }
            }
            totalsStore.put(finalUsage, 'global');
            done({ outcomes, committedCount: acceptedMeta.length });
          };

          // Fast path: usage counter is available and the entire accepted batch stays within all limits (0 getAll scans!).
          const existingUsage = usageReq.result;
          if (existingUsage !== undefined) {
            const simulatedUsage: StoredUsage = {
              entries: existingUsage.entries,
              bytes: existingUsage.bytes,
              categories: { ...existingUsage.categories },
            };
            const liveRows = new Map<string, { meta: Metadata; blob: Blob; priorPack: string | undefined }>();
            let replacedPack = false;
            for (let k = 0; k < acceptedMeta.length; k++) {
              const stored = acceptedMeta[k]!;
              const blob = acceptedBlobs[k]!;
              const prevInBatch = liveRows.get(stored.key);
              const prev = prevInBatch?.meta ?? priorReqs.get(stored.key)!.result;
              if (prev !== undefined) {
                if (prev.packFile !== undefined) {
                  replacedPack = true;
                }
                account(simulatedUsage, prev, -1);
              }
              account(simulatedUsage, stored, 1);
              liveRows.set(stored.key, { meta: stored, blob, priorPack: prev?.packFile });
            }
            let withinAllCategories = true;
            for (const [cat, limit] of Object.entries(control.categories)) {
              if (
                limit !== undefined &&
                (simulatedUsage.categories[cat as CacheCategory] ?? 0) > limit.maxBytes
              ) {
                withinAllCategories = false;
                break;
              }
            }
            if (
              withinAllCategories &&
              simulatedUsage.bytes <= control.maxBytes &&
              simulatedUsage.entries <= control.maxEntries
            ) {
              if (replacedPack) {
                this._packReplaced = true;
              }
              finishCommit(simulatedUsage, liveRows, []);
              return;
            }
          }

          // Slow path: over-budget or missing usage total -> load all metadata once and simulate exact per-item LRU eviction!
          const allReq = metadataStore.getAll() as IDBRequest<Metadata[]>;
          allReq.onsuccess = () => {
            const tableByKey = new Map<string, Metadata>();
            const actualUsage: StoredUsage = { entries: 0, bytes: 0, categories: {} };
            for (const row of allReq.result) {
              tableByKey.set(row.key, row);
              account(actualUsage, row, 1);
            }
            const evictedMap = new Map<string, Metadata>();
            const finalWrites = new Map<
              string,
              { meta: Metadata; blob: Blob; priorPack: string | undefined }
            >();

            for (let k = 0; k < acceptedMeta.length; k++) {
              const stored = acceptedMeta[k]!;
              const blob = acceptedBlobs[k]!;
              const priorRow = tableByKey.get(stored.key);
              if (priorRow !== undefined) {
                if (priorRow.packFile !== undefined) {
                  this._packReplaced = true;
                }
                account(actualUsage, priorRow, -1);
              }
              account(actualUsage, stored, 1);
              const categoryLimit =
                stored.category === undefined ? undefined : control.categories[stored.category]?.maxBytes;
              const victims = this._selectEvictionVictims(
                [...tableByKey.values()],
                stored.key,
                stored.size,
                stored.category,
                categoryLimit,
                control,
                stored.validatedAt
              );
              for (const victim of victims) {
                if (victim.packFile !== undefined) {
                  this._packReplaced = true;
                }
                tableByKey.delete(victim.key);
                finalWrites.delete(victim.key);
                evictedMap.set(victim.key, victim);
                account(actualUsage, victim, -1);
              }
              evictedMap.delete(stored.key);
              tableByKey.set(stored.key, stored);
              finalWrites.set(stored.key, { meta: stored, blob, priorPack: priorRow?.packFile });
            }

            // Account already reflects victims; commit deletions & final writes without double-decrementing actualUsage.
            for (const victim of evictedMap.values()) {
              metadataStore.delete(victim.key);
              bodiesStore.delete(victim.key);
            }
            committedRows = [];
            committedVictims = [...evictedMap.values()];
            for (const { meta, blob, priorPack } of finalWrites.values()) {
              metadataStore.put(meta);
              committedRows.push(meta);
              if (meta.packFile === undefined) {
                bodiesStore.put(blob, meta.key);
              } else if (priorPack === undefined) {
                bodiesStore.delete(meta.key);
              }
            }
            totalsStore.put(actualUsage, 'global');
            done({ outcomes, committedCount: acceptedIndices.length });
          };
        };

        controlReq.onsuccess = onAllFetched;
        usageReq.onsuccess = onAllFetched;
        for (const req of sourceReqs.values()) {
          req.onsuccess = onAllFetched;
        }
        for (const req of keyReqs.values()) {
          req.onsuccess = onAllFetched;
        }
        for (const req of priorReqs.values()) {
          req.onsuccess = onAllFetched;
        }
      }
    );
  }

  /**
   * @private Only a failed predecessor is recoverable here; the current write's own error still reaches its caller.
   */
  private async _putAfter(
    previous: Promise<boolean | void> | undefined,
    ticket: StoreTicket,
    entry: BlobCacheWrite,
    signal: AbortSignal | undefined
  ): Promise<boolean> {
    if (previous !== undefined) {
      try {
        await previous;
      } catch {
        /* Independent failed writes must not poison later admission. */
      }
    }
    signal?.throwIfAborted();
    if (!ticket.key.startsWith('mz:')) {
      return await this._putInternal(ticket, entry, signal, false);
    }
    const mode = await this._ensureOpfsMode();
    if (mode === 'unavailable' || this._fenceSchema === IDB_ONLY_SCHEMA_VERSION) {
      return await this._putInternal(ticket, entry, signal, false);
    }
    const body = new Uint8Array(await entry.blob.arrayBuffer());
    return await navigator.locks.request(this._lockName, { mode: 'exclusive' }, async () => {
      signal?.throwIfAborted();
      if (this._packClosed || this._fenceSchema === IDB_ONLY_SCHEMA_VERSION) {
        return await this._putInternal(ticket, entry, signal, true);
      }
      const packAccess = await this._acquirePackAccess(PARTITION_PACK_FILE);
      const revAccess = packAccess !== undefined ? await this._acquireRevisionAccess() : undefined;
      if (packAccess === undefined || revAccess === undefined) {
        packAccess?.release();
        revAccess?.release();
        return await this._putInternal(ticket, entry, signal, true);
      }
      const handle = packAccess.handle;
      const prior = handle.getSize();
      let at = Math.ceil(prior / 64) * 64;
      let committed = false;
      try {
        publishRevisionValue(revAccess.file, 0);
        if (this._packHasHoles) {
          this._packHasHoles = false;
          const existingMap = new Map<string, SyncPackHandle>([[PARTITION_PACK_FILE, handle]]);
          const regions = (await this._refreshFreeSpace(existingMap)).get(PARTITION_PACK_FILE) ?? [];
          let end = 0;
          for (const [start, size] of regions) {
            const candidate = Math.ceil(end / 64) * 64;
            if (candidate + body.length <= start) {
              at = candidate;
              break;
            }
            end = start + size;
          }
        }
        if (handle.write(body, { at }) !== body.length) {
          throw new Error('Incomplete OPFS body write.');
        }
        handle.flush();
        this._packReplaced = false;
        committed = await this._putInternal(
          ticket,
          entry,
          signal,
          true,
          {
            file: PARTITION_PACK_FILE,
            offset: at,
          },
          revAccess.file
        );
        if (committed && this._packReplaced) {
          const existingMap = new Map<string, SyncPackHandle>([[PARTITION_PACK_FILE, handle]]);
          await this._refreshFreeSpace(existingMap);
        }
        return committed;
      } finally {
        if (!committed && at >= prior && !this._packClosed) {
          handle.truncate(prior);
        }
        packAccess.release();
        revAccess.release();
      }
    });
  }

  private async _putInternal(
    ticket: StoreTicket,
    entry: BlobCacheWrite,
    signal: AbortSignal | undefined,
    ownsAllocator: boolean,
    packLocation?: PackWriteLocation,
    existingRevision?: RevisionFileHandle
  ): Promise<boolean> {
    let committedPolicy: BlobCacheControl | undefined;
    let committedRow: Metadata | undefined;
    let committedVictims: readonly Metadata[] = [];

    const execute = (
      names: string[],
      mode: IDBTransactionMode,
      action: (tx: IDBTransaction, done: (value: boolean) => void) => void
    ) =>
      ownsAllocator
        ? this._writeUnderAllocator<boolean>(
            names,
            mode,
            action,
            signal,
            false,
            existingRevision,
            (revision) => {
              if (committedRow !== undefined) {
                this._applySnapshotMutation(revision, committedPolicy, [committedRow], committedVictims);
              }
            }
          )
        : this._transaction<boolean>(names, mode, action, signal);

    return await execute(
      ['control', 'sources', 'keys', 'metadata', 'bodies', 'usage'],
      'readwrite',
      (tx, done) => {
        this._check(tx, ticket, (valid, control, source) => {
          const size = entry.blob.size;
          const category = source?.category;
          const categoryLimit = category === undefined ? undefined : control.categories[category]?.maxBytes;
          if (
            !valid ||
            size > control.maxEntryBytes ||
            size > control.maxBytes ||
            control.maxEntries === 0 ||
            (categoryLimit !== undefined && size > categoryLimit)
          ) {
            done(false);
            return;
          }
          const metadata = tx.objectStore('metadata');
          const bodies = tx.objectStore('bodies');
          const totals = tx.objectStore('usage');
          const { blob, ...facts } = entry;
          const stored: Metadata = {
            ...facts,
            key: ticket.key,
            sourceId: ticket.sourceId,
            sourceEpoch: ticket.sourceEpoch,
            controlEpoch: ticket.controlEpoch,
            keyEpoch: ticket.keyEpoch,
            policyEpoch: ticket.policyEpoch,
            size,
            ...(category === undefined ? {} : { category }),
            ...(packLocation === undefined
              ? {}
              : { packFile: packLocation.file, packOffset: packLocation.offset }),
          };
          const prior = metadata.get(ticket.key) as IDBRequest<Metadata | undefined>;
          const usage = totals.get('global') as IDBRequest<StoredUsage | undefined>;

          const commit = (count: StoredUsage, victims: readonly Metadata[]) => {
            for (const victim of victims) {
              if (victim.packFile !== undefined) {
                this._packReplaced = true;
              }
              account(count, victim, -1);
              metadata.delete(victim.key);
              bodies.delete(victim.key);
            }
            totals.put(count, 'global');
            metadata.put(stored);
            if (stored.packFile === undefined) {
              bodies.put(blob, ticket.key);
            } else if (prior.result !== undefined && prior.result.packFile === undefined) {
              bodies.delete(ticket.key);
            }
            committedPolicy = control;
            committedRow = stored;
            committedVictims = victims;
            done(true);
          };
          const includeReplacement = (count: StoredUsage) => {
            if (prior.result !== undefined) {
              if (prior.result.packFile !== undefined) {
                this._packReplaced = true;
              }
              account(count, prior.result, -1);
            }
            account(count, stored, 1);
          };
          usage.onsuccess = () => {
            // Requests in this transaction run in order, so the old value for this key is already available.
            const count = usage.result;
            if (count !== undefined) {
              includeReplacement(count);
              if (
                count.bytes <= control.maxBytes &&
                count.entries <= control.maxEntries &&
                (categoryLimit === undefined || count.categories[category!]! <= categoryLimit)
              ) {
                commit(count, []);
                return;
              }
            }
            const request = metadata.getAll() as IDBRequest<Metadata[]>;
            request.onsuccess = () => {
              const actual = count ?? { entries: 0, bytes: 0, categories: {} };
              if (count === undefined) {
                for (const row of request.result) {
                  account(actual, row, 1);
                }
                includeReplacement(actual);
              }
              commit(
                actual,
                this._selectEvictionVictims(
                  request.result,
                  ticket.key,
                  size,
                  category,
                  categoryLimit,
                  control,
                  entry.validatedAt
                )
              );
            };
          };
        });
      }
    );
  }

  /**
   * Replacement excludes its previous bytes; only over-budget snapshots allocate/sort expired-first stable LRU candidates.
   * A category budget evicts only same-category entries first; the global limits then evict from every category.
   * @private
   */
  private _selectEvictionVictims(
    values: Metadata[],
    key: string,
    size: number,
    category: CacheCategory | undefined,
    categoryLimit: number | undefined,
    control: Pick<BlobCacheControl, 'maxBytes' | 'maxEntries'>,
    now: number
  ): Metadata[] {
    let bytes = size;
    let count = 1;
    let categoryBytes = size;
    for (const value of values) {
      if (value.key !== key) {
        bytes += value.size;
        count++;
        if (value.category === category) {
          categoryBytes += value.size;
        }
      }
    }
    const categoryOver = categoryLimit !== undefined && categoryBytes > categoryLimit;
    if (!categoryOver && bytes <= control.maxBytes && count <= control.maxEntries) {
      return [];
    }
    const candidates = values.filter((value) => value.key !== key);
    candidates.sort(
      (a, b) => Number(b.expiresAt <= now) - Number(a.expiresAt <= now) || a.lastAccessAt - b.lastAccessAt
    );
    const victims: Metadata[] = [];
    const chosen = new Set<Metadata>();
    if (categoryOver) {
      for (const candidate of candidates) {
        if (categoryBytes <= categoryLimit) {
          break;
        }
        if (candidate.category !== category) {
          continue;
        }
        victims.push(candidate);
        chosen.add(candidate);
        categoryBytes -= candidate.size;
        bytes -= candidate.size;
        count--;
      }
    }
    for (const candidate of candidates) {
      if (bytes <= control.maxBytes && count <= control.maxEntries) {
        break;
      }
      if (chosen.has(candidate)) {
        continue;
      }
      victims.push(candidate);
      bytes -= candidate.size;
      count--;
    }
    return victims;
  }
  /**
   * Coalesce due access-time updates into one write transaction after an idle pause or on close.
   */
  touchDeferred(key: string, now: number): Promise<void> {
    if (this._closed || this._closing) {
      return Promise.reject(new Error('Persistent cache store is closed.'));
    }
    let batch = this._touchBatch;
    if (batch === undefined) {
      let resolve!: () => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<void>((done, fail) => {
        resolve = done;
        reject = fail;
      });
      batch = { keys: new Map<string, number>(), promise, resolve, reject };
      this._touchBatch = batch;
    }
    const previous = batch.keys.get(key);
    if (previous === undefined || now > previous) {
      batch.keys.set(key, now);
    }
    if (this._touchTimer !== undefined) {
      clearTimeout(this._touchTimer);
    }
    this._touchTimer = setTimeout(() => {
      void this._flushTouches();
    }, deferredTouchDelayMs);
    return batch.promise;
  }

  /**
   * Flush any queued deferred access-time updates before tearing down a worker owner.
   */
  async flushPendingTouches(): Promise<void> {
    if (this._closed || this._closing) {
      return;
    }
    const pending = this._flushTouches(false);
    if (pending !== undefined) {
      await pending;
    }
  }

  /**
   * @private Flush queued deferred access updates into one serialized metadata transaction.
   */
  private _flushTouches(allowClosing = false): Promise<void> | undefined {
    const batch = this._touchBatch;
    if (batch === undefined) {
      return undefined;
    }
    this._touchBatch = undefined;
    if (this._touchTimer !== undefined) {
      clearTimeout(this._touchTimer);
      this._touchTimer = undefined;
    }
    const operation = this._commitTouches(batch.keys, allowClosing);
    operation.then(batch.resolve, batch.reject);
    return operation;
  }

  /**
   * @private Chain a coalesced access-time update behind pending Blob writes without blocking reads.
   */
  private async _commitTouches(keys: ReadonlyMap<string, number>, allowClosing: boolean): Promise<void> {
    const operation = this._touchManyAfter(this._putTail, keys, allowClosing);
    this._putTail = operation;
    try {
      await operation;
    } finally {
      if (this._putTail === operation) {
        this._putTail = undefined;
      }
    }
  }

  /**
   * @private Commit all due coalesced access updates inside a single readwrite metadata transaction.
   */
  private async _touchManyAfter(
    previous: Promise<boolean | void> | undefined,
    keys: ReadonlyMap<string, number>,
    allowClosing: boolean
  ): Promise<void> {
    if (previous !== undefined) {
      try {
        await previous;
      } catch {
        /* The failed predecessor has its own caller; this operation remains independent. */
      }
    }
    await this._transaction<void>(
      ['metadata'],
      'readwrite',
      (tx) => {
        const store = tx.objectStore('metadata');
        for (const [key, now] of keys) {
          const request = store.get(key) as IDBRequest<Metadata | undefined>;
          request.onsuccess = () => {
            const entry = request.result;
            if (entry !== undefined && now - entry.lastAccessAt >= 60000) {
              entry.lastAccessAt = now;
              store.put(entry);
            }
          };
        }
      },
      undefined,
      allowClosing
    );
  }
  /**
   * @param key Stored request identity.
   * @param now Captured UTC access time.
   * @returns Completion of due access accounting, without extending expiry.
   */
  async touch(key: string, now: number): Promise<void> {
    const operation = this._touchAfter(this._putTail, key, now);
    this._putTail = operation;
    try {
      await operation;
    } finally {
      if (this._putTail === operation) {
        this._putTail = undefined;
      }
    }
  }
  /**
   * @private Access writes share Blob admission but not validation snapshots; predecessor failure cannot block an independent access update.
   */
  private async _touchAfter(
    previous: Promise<boolean | void> | undefined,
    key: string,
    now: number
  ): Promise<void> {
    if (previous !== undefined) {
      try {
        await previous;
      } catch {
        /* The failed predecessor has its own caller; this operation remains independent. */
      }
    }
    await this._transaction<void>(['metadata'], 'readwrite', (tx) => {
      const store = tx.objectStore('metadata');
      const request = store.get(key) as IDBRequest<Metadata | undefined>;
      request.onsuccess = () => {
        const entry = request.result;
        if (entry !== undefined && now - entry.lastAccessAt >= 60000) {
          entry.lastAccessAt = now;
          store.put(entry);
        }
      };
    });
  }
  /**
   * @param now Captured UTC expiry priority.
   * @returns At most 32 physically pruned entries after an actual quota failure.
   */
  async prune(now: number): Promise<number> {
    const run = async (ownsAllocator: boolean): Promise<number> => {
      let deletedPacked = false;
      const execute = (
        names: string[],
        mode: IDBTransactionMode,
        action: (tx: IDBTransaction, done: (value: number) => void) => void
      ) =>
        ownsAllocator
          ? this._writeUnderAllocator<number>(names, mode, action)
          : this._transaction<number>(names, mode, action);
      const count = await execute(['metadata', 'bodies', 'usage'], 'readwrite', (tx, done) => {
        const store = tx.objectStore('metadata');
        const request = store.getAll() as IDBRequest<Metadata[]>;
        request.onsuccess = () => {
          const victims = request.result
            .sort(
              (a, b) =>
                Number(b.expiresAt <= now) - Number(a.expiresAt <= now) || a.lastAccessAt - b.lastAccessAt
            )
            .slice(0, 32);
          for (const victim of victims) {
            if (victim.packFile !== undefined) {
              deletedPacked = true;
            }
            store.delete(victim.key);
            tx.objectStore('bodies').delete(victim.key);
          }
          if (victims.length) {
            tx.objectStore('usage').delete('global');
          }
          done(victims.length);
        };
      });
      if (deletedPacked && ownsAllocator) {
        await this._refreshFreeSpace();
      }
      return count;
    };
    if (opfsSupported() && this._fenceSchema !== IDB_ONLY_SCHEMA_VERSION) {
      return await navigator.locks.request(this._lockName, { mode: 'exclusive' }, () => run(true));
    }
    return await run(false);
  }
  /** Key revocation also fences pending writes for keys with no stored body yet. */
  private _invalidateKeys(
    tx: IDBTransaction,
    sourceId: string,
    requested: readonly string[],
    done: (result: BlobCacheInvalidationResult) => void,
    onDeletedPacked: () => void
  ): void {
    const targets = new Set(requested);
    let remaining = targets.size;
    if (remaining === 0) {
      done({ applied: true, deleted: 0, physicalComplete: true });
      return;
    }
    const keys = tx.objectStore('keys');
    const metadata = tx.objectStore('metadata');
    const bodies = tx.objectStore('bodies');
    const usage = tx.objectStore('usage');
    const totals = usage.get('global') as IDBRequest<StoredUsage | undefined>;
    let deleted = 0;
    for (const key of targets) {
      const previous = keys.get(key) as IDBRequest<KeyEpochs | undefined>;
      previous.onsuccess = () => {
        const prior = previous.result;
        const epochs =
          typeof prior === 'object' ? prior : { base: prior ?? 0, bySource: new Map<string, number>() };
        epochs.bySource.set(sourceId, keyEpoch(prior, sourceId) + 1);
        keys.put(epochs, key);
      };
      const row = metadata.get(key) as IDBRequest<Metadata | undefined>;
      row.onsuccess = () => {
        if (row.result?.sourceId === sourceId) {
          if (row.result.packFile !== undefined) {
            onDeletedPacked();
          }
          metadata.delete(key);
          bodies.delete(key);
          if (totals.result !== undefined) {
            account(totals.result, row.result, -1);
          }
          deleted++;
        }
        if (--remaining === 0) {
          if (deleted && totals.result !== undefined) {
            usage.put(totals.result, 'global');
          }
          done({ applied: true, deleted, physicalComplete: true });
        }
      };
    }
  }
  /**
   * @param scope Prepared source/key/revision scope; omitted means the whole partition.
   * @returns Atomically applied fence and physically removed count.
   */
  async invalidate(scope: BlobCacheInvalidation = {}): Promise<BlobCacheInvalidationResult> {
    const run = async (ownsAllocator: boolean): Promise<BlobCacheInvalidationResult> => {
      let deletedPacked = false;
      const execute = (
        names: string[],
        mode: IDBTransactionMode,
        action: (tx: IDBTransaction, done: (value: BlobCacheInvalidationResult) => void) => void
      ) =>
        ownsAllocator
          ? this._writeUnderAllocator<BlobCacheInvalidationResult>(names, mode, action)
          : this._transaction<BlobCacheInvalidationResult>(names, mode, action);
      const result = await execute(
        ['control', 'sources', 'keys', 'metadata', 'bodies', 'paths', 'usage'],
        'readwrite',
        (tx, done) => {
          /** Complete physical cleanup inside the same fence transaction, never exposing an invalidation-before-delete split. */
          const finish = (): void => {
            const paths = tx.objectStore('paths');
            if (scope.sourceId === undefined) {
              paths.clear();
            } else {
              paths.delete(IDBKeyRange.bound([scope.sourceId], [scope.sourceId, []]));
            }
            const metadata = tx.objectStore('metadata');
            const request =
              scope.sourceId === undefined
                ? metadata.openCursor()
                : metadata.index('source').openCursor(IDBKeyRange.only(scope.sourceId));
            let deleted = 0;
            request.onsuccess = () => {
              const cursor = request.result;
              if (cursor === null) {
                if (deleted) {
                  tx.objectStore('usage').delete('global');
                }
                done({ applied: true, deleted, physicalComplete: true });
                return;
              }
              const value = cursor.value as Metadata;
              if (value.packFile !== undefined) {
                deletedPacked = true;
              }
              tx.objectStore('bodies').delete(value.key);
              cursor.delete();
              deleted++;
              cursor.continue();
            };
          };
          if (scope.sourceId !== undefined) {
            const store = tx.objectStore('sources');
            const request = store.get(scope.sourceId) as IDBRequest<BlobCacheSource | undefined>;
            request.onsuccess = () => {
              const source = request.result;
              if (
                source === undefined ||
                (scope.expectedEpoch !== undefined && source.epoch !== scope.expectedEpoch)
              ) {
                done({ applied: false, deleted: 0 });
                return;
              }
              if (scope.keys !== undefined) {
                this._invalidateKeys(tx, source.sourceId, scope.keys, done, () => {
                  deletedPacked = true;
                });
                return;
              }
              source.epoch++;
              source.contentRevision = scope.revision ?? source.contentRevision;
              store.put(source, scope.sourceId);
              finish();
            };
          } else {
            const store = tx.objectStore('control');
            const request = store.get('global') as IDBRequest<BlobCacheControl | undefined>;
            request.onsuccess = () => {
              const control = IndexedBlobStore._control(request.result);
              control.epoch++;
              store.put(control, 'global');
              finish();
            };
          }
        }
      );
      if (deletedPacked && ownsAllocator) {
        await this._refreshFreeSpace();
      }
      return result;
    };
    if (opfsSupported() && this._fenceSchema !== IDB_ONLY_SCHEMA_VERSION) {
      return await navigator.locks.request(this._lockName, { mode: 'exclusive' }, () => run(true));
    }
    return await run(false);
  }
  /**
   * @param sourceId Optional policy/source scope read through the source index.
   * @returns Fresh logical byte/entry usage with one bulk metadata read and no Blob/cursor reads.
   */
  async stats(sourceId?: string): Promise<{ entries: number; bytes: number }> {
    return await this._transaction<{ entries: number; bytes: number }>(
      ['metadata'],
      'readonly',
      (tx, done) => {
        const store = tx.objectStore('metadata');
        const request = (
          sourceId === undefined ? store.getAll() : store.index('source').getAll(IDBKeyRange.only(sourceId))
        ) as IDBRequest<Metadata[]>;
        request.onsuccess = () => {
          let bytes = 0;
          for (const value of request.result) {
            bytes += value.size;
          }
          done({ entries: request.result.length, bytes });
        };
      }
    );
  }
  /**
   * @returns No value; closes OPFS handles and flushes deferred access updates before closing IndexedDB.
   */
  close(): void {
    if (this._closed || this._closing) {
      return;
    }
    this._packClosed = true;
    this._opfsMode = 'unavailable';
    this._addressSnapshot = undefined;
    this._closePackHandles();
    if (this._pendingModelPuts.length > 0) {
      const dropped = this._pendingModelPuts.splice(0);
      const closedError = new Error('Persistent cache store is closed.');
      for (const item of dropped) {
        item.reject(closedError);
      }
    }
    if (this._touchBatch === undefined) {
      this._closed = true;
      this._database?.close();
      return;
    }
    this._closing = true;
    if (this._database === undefined) {
      const batch = this._touchBatch;
      this._touchBatch = undefined;
      if (this._touchTimer !== undefined) {
        clearTimeout(this._touchTimer);
        this._touchTimer = undefined;
      }
      this._closed = true;
      batch.reject(new Error('Persistent cache store is closed.'));
      return;
    }
    const pending = this._flushTouches(true);
    const finish = (): void => {
      this._closed = true;
      this._database?.close();
    };
    if (pending !== undefined) {
      void pending.then(finish, finish);
    } else {
      finish();
    }
  }
}
