import { readNativeStreamRequest } from '../../shared/nanite/NativeStream.js';
import type { MzttFineRequest, MzttReadRequest, PreparedMzttTile } from '../../shared/nanite/MzttTile.js';
import { readMeshoptGeometryRequest } from '../../shared/data/MeshoptGeometry.js';
import type { MeshoptGeometryData } from '../../shared/data/MeshoptGeometry.js';
import { readMeshoptGpuGeometryRequest } from '../../shared/data/MeshoptGpuGeometry.js';
import type { MeshoptGpuGeometryData } from '../../shared/data/MeshoptGpuGeometry.js';
import type { NativeStreamRequest, NativeStreamResult } from '../../shared/nanite/NativeStream.js';
import { readNativeGeometryRequest } from '../../shared/nanite/NativeGeometry.js';
import type { NativeGeometryData } from '../../shared/nanite/NativeGeometry.js';
import { readNativeRootRequest } from '../../shared/nanite/NativeRoot.js';
import type { NativeRootData } from '../../shared/nanite/NativeRoot.js';
import { PublicationQueue } from './PublicationQueue.js';
import {
  captureResourceFields,
  readFetchOperation,
  readImageRequest,
  readLocalDecodeOptions,
  ResourceRequestError,
  sameBlobTransport as _sameBlobRequest,
} from '../../shared/data/ResourceRequest.js';
import type {
  BitmapOptions,
  FetchRequest,
  ResponseMetadata,
  ResourceRetryPolicy,
} from '../../shared/data/ResourceRequest.js';
import { readResourceReply, RESOURCE_PROTOCOL_VERSION } from '../../shared/protocol/ResourceProtocol.js';
import type { ResourceFailure, ResourceReply } from '../../shared/protocol/ResourceProtocol.js';
import { parseXml } from '../../shared/data/parseXml.js';
import { CacheClient } from './CacheClient.js';
import { readCacheResult } from '../../shared/protocol/CacheProtocol.js';
import type { CacheCommand, CacheNotice } from '../../shared/protocol/CacheProtocol.js';
import { collectRigidBodyCommandTransferables } from '../../shared/protocol/RigidBodyProtocol.js';
import type { RigidBodyCommand, RigidBodyEvent } from '../../shared/protocol/RigidBodyProtocol.js';
import type { CacheBorrowedResult, CacheFetchRequest } from '../../shared/data/CacheData.js';
import { readResourceEnvironment, resolveResourceUrl } from '../../shared/data/ResourceAddress.js';
import type { ResourceEnvironment } from '../../shared/data/ResourceAddress.js';
import { ServerRequestAdmission } from './ServerRequestAdmission.js';
import type { ServerRequestGroup } from './ServerRequestAdmission.js';
import { readRequestPriority, minimumRequestPriority } from '../../shared/data/readRequestPriority.js';
import { ResourceAdmissionError } from '../../shared/data/ResourceAdmissionError.js';
import { readModelPreparationRequest } from '../../shared/data/ModelPreparation.js';
import type { ModelPreparationRequest, ModelPreparationResult } from '../../shared/data/ModelPreparation.js';
import type { TerrainRgbPreparationRequest, TerrainRgbMesh } from '../../shared/terrain/TerrainRgb.js';
import { readEllipsoidTileRequest } from '../../shared/data/EllipsoidTile.js';
import type { EllipsoidTileRequest, EllipsoidTileData } from '../../shared/data/EllipsoidTile.js';
import { captureTerrainFillRequest } from '../../shared/data/TerrainFillRequest.js';
import type { TerrainFillInput, TerrainMeshData } from '../../shared/terrain/TerrainMeshData.js';
import {
  ENCODED_IMAGE_OPACITY_HEADER_BYTES,
  isEncodedImageOpaque,
} from '../../shared/data/encodedImageOpacity.js';
import { readWeatherExchangeRequest } from '../../shared/wind/WeatherExchangeProtocol.js';
import type {
  WeatherExchangeDecodeRequest,
  WeatherExchangeEndpoint,
} from '../../shared/wind/WeatherExchangeProtocol.js';
import {
  readCloudAssetsRequest,
  type CloudAssetsRequest,
  type CloudAssetsResult,
} from '../../shared/volume/CloudNoise.js';
import {
  readDecodedTextureRequest,
  type DecodedTexturePayload,
  type DecodedTextureRequest,
} from '../../shared/textures/DecodedTexturePayload.js';
import {
  readIndexedJpegBatchRequest,
  type IndexedJpegBatchRequest,
  type IndexedJpegBatchResult,
} from '../../shared/textures/jpeg/jpegIndexer.js';
import {
  readMznStreamRequest,
  type MznStreamRequest,
  type MznStreamResult,
} from '../../shared/nanite/MznProtocol.js';

/** Native direct-channel capability. Main-thread startup already validates/transfers the actual MessagePort. */
export interface ResourcePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(value: unknown, transfer?: Transferable[]): void;
  start(): void;
  close(): void;
}
/** One caller-owned operation; cancel rejects immediately while native credits wait for real completion. setPriority changes waiting native work only. */
export interface ResourceOperation<T> {
  readonly id: number;
  readonly promise: Promise<T>;
  cancel(): void;
  setPriority(priority: number): void;
}
/** Scene-local GPU preparation; it uses the existing publication budget and never crosses the child port. */
export interface ScenePreparation {
  readonly execute: () => void;
  readonly estimatedCostMs?: number;
}
type Phase =
  'new' | 'waitingPublication' | 'waitingRemote' | 'remote' | 'local' | 'retry' | 'publication' | 'settled';
interface Pending {
  readonly id: number;
  readonly kind:
    | 'fetch'
    | 'image'
    | 'decode'
    | 'cache'
    | 'model'
    | 'ellipsoid'
    | 'terrainFill'
    | 'terrainRgb'
    | 'nativeRoot'
    | 'nativeGeometry'
    | 'nativeStream'
    | 'mzttTile'
    | 'mzttFine'
    | 'meshoptGeometry'
    | 'meshoptGpuGeometry'
    | 'weatherExchange'
    | 'cloudAssets'
    | 'decodeTexture'
    | 'indexJpeg'
    | 'mzn'
    | 'preparation';
  readonly options: unknown;
  readonly bitmap: BitmapOptions | undefined;
  readonly blob: Blob | ImageBitmap | undefined;
  readonly request: FetchRequest | undefined;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: () => void;
  readonly counted: boolean;
  cloneOwner: SharedImageEntry | undefined;
  phase: Phase;
  cancelled: boolean;
  publicationSlot: boolean;
  result: unknown;
  error: unknown;
  success: boolean;
  previous: Pending | undefined;
  next: Pending | undefined;
  readonly server: ServerRequestGroup<Pending> | undefined;
  readonly control: boolean;
  priority: number;
  admissionIndex: number;
  worstIndex: number;
  readonly retry: ResourceRetryPolicy | undefined;
  retryCount: number;
  attemptId: number;
  onReceive: (() => void) | undefined;
  onProgress: ((loadedBytes: number, totalBytes: number) => void) | undefined;
}
/** One actual in-flight Blob fetch; neither this record nor its result is a completed-data cache. */
interface SharedBlobEntry {
  readonly key: string;
  readonly request: FetchRequest;
  readonly retry: ResourceRetryPolicy | undefined;
  readonly operation: ResourceOperation<unknown>;
  readonly subscribers: Set<SharedBlobSubscriber>;
  priority: number;
  settled: boolean;
}
/** Each caller keeps its own Promise and cancellation, without owning the canonical request's AbortSignal. */
interface SharedBlobSubscriber {
  readonly id: number;
  readonly entry: SharedBlobEntry;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: () => void;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
  priority: number;
}
/** Canonical images live until every queued/native clone has stopped reading them; clone jobs still use normal admission/publication. */
interface SharedImageEntry {
  readonly key: string;
  readonly kind: 'image' | 'decode';
  readonly request: FetchRequest | undefined;
  readonly bitmap: BitmapOptions;
  readonly retry: ResourceRetryPolicy | undefined;
  readonly operation: ResourceOperation<unknown>;
  readonly subscribers: Set<SharedImageSubscriber>;
  state: 'pending' | 'ready' | 'failed';
  canonical: ImageBitmap | undefined;
  pins: number;
  priority: number;
}
/** Subscriber identity never escapes into native wire ids; clone is independently cancellable after canonical publication. */
interface SharedImageSubscriber {
  readonly id: number;
  readonly entry: SharedImageEntry;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: () => void;
  readonly resolve: (value: ImageBitmap) => void;
  readonly reject: (reason: unknown) => void;
  clone: ResourceOperation<unknown> | undefined;
  priority: number;
}
const clientFields = new Set(['publication', 'maximumRequests', 'environment', 'scheduling']);
const preparationFields = new Set(['execute', 'estimatedCostMs']);

/** Scene-local request owner: a bounded direct channel, local decoding, publication, and explicit cancellation. */
export class ResourceClient {
  readonly publications: PublicationQueue;
  private readonly _port: ResourcePort;
  private readonly _maximumRequests: number;
  private readonly _admissionLimit: number;
  private readonly _environment: ResourceEnvironment | undefined;
  private readonly _serverAdmission: ServerRequestAdmission<Pending>;
  private readonly _pending = new Map<number, Pending>();
  private readonly _ready: Promise<void>;
  private readonly _remoteOwners = new Map<number, Pending>();
  private readonly _sharedBlobs = new Map<string, Set<SharedBlobEntry>>();
  private readonly _sharedSubscribers = new Map<number, SharedBlobSubscriber>();
  private readonly _sharedImages = new Map<string, Set<SharedImageEntry>>();
  /** Delivered bitmaps whose encoded header proved alpha 255 everywhere. Weak, so closing/dropping a bitmap needs no bookkeeping. */
  private readonly _opaqueImages = new WeakSet<ImageBitmap>();
  private readonly _sharedImageSubscribers = new Map<number, SharedImageSubscriber>();
  private _ownedRequests = 0;
  private _sharedEntryCount = 0;
  private _resolveReady: (() => void) | undefined;
  private _rejectReady: ((error: unknown) => void) | undefined;
  private _state: 'connecting' | 'ready' | 'closed' = 'connecting';
  private _nextId = 1;
  private _remoteLimit = 0;
  private _remoteInFlight = 0;
  private _localInFlight = 0;
  private _published = 0;
  private _sentRequests = 0;
  private _publicationHead: Pending | undefined;
  private _publicationTail: Pending | undefined;
  private _failure: string | undefined;
  private _cache: CacheClient | undefined;
  private _rigidBodyListener: ((event: RigidBodyEvent) => void) | undefined;

  /**
   * @private Capture local queue configuration once; neither native capability nor callback shape is checked per frame.
   */
  private constructor(port: ResourcePort, options: unknown) {
    const raw = captureResourceFields(options, clientFields, 'resource client');
    const maximum = raw.maximumRequests ?? 4096;
    if (typeof maximum !== 'number' || !Number.isSafeInteger(maximum) || maximum < 1) {
      throw new TypeError('maximumRequests must be a positive safe integer.');
    }
    this._port = port;
    this._maximumRequests = maximum;
    this._environment = raw.environment === undefined ? undefined : readResourceEnvironment(raw.environment);
    this._serverAdmission = new ServerRequestAdmission(raw.scheduling ?? {});
    this.publications = new PublicationQueue(raw.publication ?? {});
    this._admissionLimit = this.publications.diagnostics.maxPending;
    this._ready = new Promise((resolve, reject) => {
      this._resolveReady = resolve;
      this._rejectReady = reject;
    });
    port.onmessage = this._onMessage;
    port.onmessageerror = this._onMessageError;
    port.start();
  }
  /**
   * @param port Actual dedicated Scene/resource port.
   * @param options Optional publication settings, maximumRequests=4096 and explicit page environment for relative resources.
   * @returns Ready client after version/capacity handshake.
   * @throws Actual initialization/configuration/channel error.
   */
  static async connect(port: ResourcePort, options: unknown = {}): Promise<ResourceClient> {
    const client = new ResourceClient(port, options);
    await client._ready;
    return client;
  }
  /** Whether this direct channel still owns a ready Resource Worker. */
  get active(): boolean {
    return this._state === 'ready';
  }
  /** Stable logical request capacity; cache byte owners apply it to their separate pending/consumption ledger. */
  get maximumRequests(): number {
    return this._maximumRequests;
  }
  /**
   * @internal Native capacity is fixed by the actual Resource Worker handshake, not inferred from detached diagnostics.
   */
  get maximumNativeRequests(): number {
    return this._remoteLimit;
  }
  /**
   * @internal New terrain work needs one native, publication and logical credit; already-admitted tails retain their credits until actual completion.
   */
  get availablePreparationRequests(): number {
    return Math.max(
      0,
      Math.min(
        this._remoteLimit - this._remoteInFlight,
        this._admissionLimit - this._published,
        this._maximumRequests - this._ownedRequests
      )
    );
  }
  /** One stable frozen environment, owned by this connection; no global state survives another owner's disposal. */
  get environment(): ResourceEnvironment | undefined {
    return this._environment;
  }
  /**
   * @internal
   * @param request Already-captured Fetch fields and optional cache shareKey.
   * @returns Absolute-address request, reusing the prepared object when the URL is already canonical.
   * @throws Native TypeError for invalid/unbased relative URL.
   */
  resolveRequest(request: CacheFetchRequest): CacheFetchRequest {
    const url = resolveResourceUrl(request.url, this._environment);
    return url === request.url ? request : Object.freeze({ ...request, url });
  }
  /**
   * @internal
   * @param url Module URL already admitted at its creation boundary.
   * @returns Absolute URL from the same page environment as resource requests, without fabricating Fetch fields.
   * @throws Native URL error for an invalid/unbased address.
   */
  resolveModuleUrl(url: string): string {
    return resolveResourceUrl(url, this._environment);
  }
  /** Explicit detached diagnostics; never built to drive rendering or a per-frame message. */
  get diagnostics() {
    const waitingPublishedIds: number[] = [];
    for (let item = this._publicationHead; item !== undefined; item = item.next) {
      waitingPublishedIds.push(item.id);
    }
    return {
      pending: this._pending.size,
      admissionLimit: this._admissionLimit,
      admissionOutstanding: this._published,
      waitingPublishedIds,
      remoteInFlight: this._remoteInFlight,
      localInFlight: this._localInFlight,
      sentRequests: this._sentRequests,
      maximumRequests: this._maximumRequests,
      ownedRequests: this._ownedRequests,
      sharedSubscribers: this._sharedSubscribers.size + this._sharedImageSubscribers.size,
      sharedEntries: this._sharedEntryCount,
      failure: this._failure,
      serverAdmission: this._serverAdmission.diagnostics,
    };
  }
  /**
   * Apply server/waiting policy and settle displaced owners before admitting new work.
   * Modification: Codex, 2026-10-28; preserve explicit shrink semantics and drain publication refills iteratively.
   * @param options maximumRequestsPerServer, requestsByServer and maximumQueuedRequests patch; omission preserves current settings.
   * @returns No value; actual shrink victims reject with retryable queue-resized admission errors.
   * @throws TypeError for invalid settings, or Error for a closed connection.
   */
  configureScheduling(options: unknown): void {
    if (!this.active) {
      throw new Error('Resource client is not active.');
    }
    const removed = this._serverAdmission.configure(options);
    if (removed !== undefined) {
      for (const item of removed) {
        this._dropAdmission(item, 'queue-resized');
      }
    }
    this._drain();
  }
  /**
   * @internal
   * @param key Prepared host:port value.
   * @param desired Planned request count, default one.
   * @returns Whether actual native host capacity is available; content owners supply admitted numeric values.
   */
  serverHasOpenSlots(key: string, desired = 1): boolean {
    return this._serverAdmission.hasOpenSlots(key, desired);
  }
  /**
   * @internal Test actual queued-or-immediate native admission before creating a content operation.
   * @param serverKey Prepared canonical host:port,or undefined for a local URI;URL parsing belongs to request preparation.
   * @returns Whether existing waiting room or actual native/host credit can admit this new request;zero waiting capacity still allows immediate work.
   */
  canAdmitNativeRequest(serverKey: string | undefined): boolean {
    return (
      this._serverAdmission.hasWaitingRoom ||
      (this._remoteInFlight < this._remoteLimit &&
        (serverKey === undefined || this._serverAdmission.hasOpenSlots(serverKey)))
    );
  }

  /**
   * @param options New applicationId/partitionId namespace.
   * @returns One ready child-native cache facade after real storage open.
   * @throws Duplicate ownership, input, capacity or actual child-open failure.
   */
  async openCache(options: unknown): Promise<CacheClient> {
    if (this._cache !== undefined && !this._cache.closed) {
      throw new Error('Resource channel already owns a cache connection.');
    }
    const cache = new CacheClient(this, options);
    this._cache = cache;
    try {
      await cache.ready;
      return cache;
    } catch (error) {
      if (this._cache === cache) {
        this._cache = undefined;
      }
      throw error;
    }
  }
  /**
   * @internal
   * @param command Prepared cache operation from the facade; raw child ingress is checked by the native receiving endpoint.
   * @returns Existing bounded logical/native operation.
   * @throws Closed ownership/capacity failure.
   */
  requestCache(command: Exclude<CacheCommand, { action: 'request' }>): ResourceOperation<unknown> {
    return this._enqueue('cache', command, undefined, undefined, undefined, undefined);
  }
  /**
   * @internal
   * @param command Prepared native Blob request; CacheByteClient already reserves every logical subscriber through consumption.
   * @param request Prepared absolute transport used for server admission, not a new captured configuration.
   * @param priority Checked best live subscriber priority.
   * @returns Bounded native operation without double-counting its shared canonical.
   * @throws Native channel/capacity failure.
   */
  requestCachedBlob(
    command: Extract<CacheCommand, { action: 'request' }>,
    request: FetchRequest,
    priority: number,
    onProgress?: (loadedBytes: number, totalBytes: number) => void
  ): ResourceOperation<unknown> {
    return this._enqueue(
      'cache',
      command,
      undefined,
      undefined,
      request,
      undefined,
      priority,
      false,
      undefined,
      undefined,
      undefined,
      onProgress
    );
  }
  /**
   * @internal
   * @param id Actual native or shared-subscriber operation identity.
   * @param priority Scalar already admitted by its owning API.
   * @returns No value; settled/native work is never replayed and stable equal values do no heap work. Modification: Codex, 2026-10-28; content owners can update shared child demand without rechecking their prepared scalar.
   */
  setPreparedPriority(id: number, priority: number): void {
    const item = this._pending.get(id);
    if (item === undefined) {
      this._setSharedBlobPriority(id, priority);
      this._setSharedImagePriority(id, priority);
      return;
    }
    if (item.priority === priority) {
      return;
    }
    item.priority = priority;
    if (item.phase === 'waitingRemote') {
      this._serverAdmission.update(item);
    }
  }
  /**
   * @internal
   * @param notice Single lifetime transition; has no reply/Promise.
   * @returns No value; a failed native post closes the existing channel with its actual cause.
   */
  notifyCache(notice: CacheNotice): void {
    if (!this.active) {
      return;
    }
    try {
      this._port.postMessage({ ...notice, version: RESOURCE_PROTOCOL_VERSION });
    } catch (error) {
      this._close(error, false);
    }
  }

  /**
   * @internal Register the single Scene Worker consumer for direct-port rigid-body step events.
   */
  setRigidBodyListener(listener: ((event: RigidBodyEvent) => void) | undefined): void {
    this._rigidBodyListener = listener;
  }

  /**
   * @internal Send a zero-copy rigid-body command directly to Resource Worker without consuming asset quotas.
   */
  sendRigidBodyCommand(command: RigidBodyCommand): boolean {
    if (!this.active) {
      return false;
    }
    try {
      const transfer = collectRigidBodyCommandTransferables(command);
      this._port.postMessage({ ...command, version: RESOURCE_PROTOCOL_VERSION }, transfer);
      return true;
    } catch (error) {
      this._close(error, false);
      return false;
    }
  }

  /**
   * Request actual remote data, optionally sharing one body-free GET Blob operation by explicit content identity.
   * Modification: Codex, 2026-10-28; independent subscriber ownership replaces duplicate keyed network work.
   * Modification: Codex, 2026-10-28; explicit numeric priority replaces automatic callback polling and is resolved before native transfer.
   * Modification: Codex, 2026-10-28; optional finite retries retain one logical owner and create distinct native attempt identities.
   * @param options New Fetch configuration/local AbortSignal, optional shareKey, retryAttempts=0 and Scene-local retryCallback; sharing also requires equal transport and retry policy.
   * @param priority Optional finite initial priority, lower first; applies to actual waiting native work, not already-running work.
   * @returns Caller-owned operation. XML remains receiver-local; each shared Blob/metadata result has an independent wrapper.
   * @throws Error for closed ownership/capacity or invalid new configuration.
   */
  fetch(
    options: unknown,
    priority?: number,
    onProgress?: (loadedBytes: number, totalBytes: number) => void
  ): ResourceOperation<unknown> {
    const value = readRequestPriority(priority);
    const prepared = readFetchOperation(options);
    const request = this.resolveRequest(prepared.request);
    return this.fetchPrepared(request, prepared.shareKey, value, prepared.retry, onProgress);
  }
  /**
   * @internal
   * @param request Already-admitted immutable absolute Fetch data.
   * @param shareKey Checked source/content identity.
   * @param priority Prepared finite scalar.
   * @param retry Prepared local policy.
   * @param onProgress Optional throttled byte-progress listener for streaming downloads.
   * @returns Existing native/shared operation without repeating input capture.
   * @throws Actual ownership/capacity/native failures.
   */
  fetchPrepared(
    request: FetchRequest,
    shareKey: string | undefined,
    priority: number,
    retry: ResourceRetryPolicy | undefined,
    onProgress?: (loadedBytes: number, totalBytes: number) => void
  ): ResourceOperation<unknown> {
    if (shareKey !== undefined && !request.signal?.aborted) {
      return this._acquireSharedBlob(shareKey, request, priority, retry);
    }
    return this._enqueue(
      'fetch',
      _wireRequest(request),
      undefined,
      undefined,
      request,
      request.signal,
      priority,
      true,
      undefined,
      retry,
      undefined,
      onProgress
    );
  }
  /**
   * @param options New immutable source Blob and indexed external Blob inputs.
   * @param priority Optional finite waiting priority.
   * @returns Bounded native preparation result, settled through normal publication.
   * @throws Invalid new inputs, closed owner or actual native preparation error.
   */
  prepareModel(options: unknown, priority?: number): ResourceOperation<ModelPreparationResult> {
    return this.requestModelPreparation(readModelPreparationRequest(options), readRequestPriority(priority));
  }
  /**
   * @internal
   * @param options Source-owner-prepared immutable Blob inputs and owned stable buffer array.
   * @param priority Checked scalar from the source owner.
   * @returns Normal bounded CPU/native/publication operation.
   * @throws Actual connection/capacity/preparation failure.
   */
  requestModelPreparation(
    options: ModelPreparationRequest,
    priority: number
  ): ResourceOperation<ModelPreparationResult> {
    return this._enqueue(
      'model',
      options,
      undefined,
      undefined,
      undefined,
      undefined,
      priority
    ) as ResourceOperation<ModelPreparationResult>;
  }
  /** Fetch/decode one manifest-identified native root in Resource Worker, using normal bounded admission.
   * @param options Absolute URL, encoded/decoded sizes, SHA256 and CRC32 from the accepted v3 package.
   * @returns Cancellable direct-port operation; binary buffers never travel through main.
   * @throws Invalid descriptor, closed owner or actual network/codec/profile failure.
   */
  loadNativeRoot(options: unknown): ResourceOperation<NativeRootData> {
    const input = readNativeRootRequest(options);
    const request = readFetchOperation({ url: input.url, responseType: 'arraybuffer' }).request;
    return this._enqueue(
      'nativeRoot',
      input,
      undefined,
      undefined,
      request,
      undefined,
      0
    ) as ResourceOperation<NativeRootData>;
  }
  /** Fetch/decode a finite native page closure in Resource Worker, retaining existing native/server/publication limits.
   * @param options Root/detail range identities, dependency order, pageCount and a fixed native root/full cut.
   * @returns Cancellable direct-port operation, with no asset payload sent through main.
   * @throws Invalid closure, ownership/capacity or actual Resource execution errors.
   */
  loadNativeGeometry(options: unknown): ResourceOperation<NativeGeometryData> {
    const input = readNativeGeometryRequest(options);
    const request = readFetchOperation({ url: input.root.url, responseType: 'arraybuffer' }).request;
    return this._enqueue(
      'nativeGeometry',
      input,
      undefined,
      undefined,
      request,
      undefined,
      0
    ) as ResourceOperation<NativeGeometryData>;
  }
  /** Decode ordinary vertex/index meshopt streams in Resource through the original bounded server/publication queues.
   * @param options Content-identified position-stride12/indexSequence-stride4 descriptors.
   * @returns Cancellable owned geometry;no main-thread or Scene CPU decoder.
   * @throws Input,capacity,transport,codec or geometry error.
   */
  loadMeshoptGeometry(options: unknown): ResourceOperation<MeshoptGeometryData> {
    const input = readMeshoptGeometryRequest(options);
    const request = readFetchOperation({ url: input.positions.url, responseType: 'arraybuffer' }).request;
    return this._enqueue(
      'meshoptGeometry',
      input,
      undefined,
      undefined,
      request,
      undefined,
      0
    ) as ResourceOperation<MeshoptGeometryData>;
  }
  /** CPU metadata/encoded geometry transfer only; the sole Scene GPU codec owns subsequent decoding. */
  loadMeshoptGpuGeometry(options: unknown): ResourceOperation<MeshoptGpuGeometryData> {
    const input = readMeshoptGpuGeometryRequest(options);
    const request = readFetchOperation({
      url: input.positions.source.url,
      responseType: 'arraybuffer',
    }).request;
    return this._enqueue(
      'meshoptGpuGeometry',
      input,
      undefined,
      undefined,
      request,
      undefined,
      0
    ) as ResourceOperation<MeshoptGpuGeometryData>;
  }
  /** Request directory metadata or one native page through existing admission/publication/server limits.
   * @param options Open descriptor, single page with known content key and URL, or explicit close.
   * @returns Cancellable direct-port result; the owner must close the known key even if open is cancelled.
   * @throws Invalid input, existing capacity/channel failure or actual Resource error.
   */
  requestNativeStream(options: unknown): ResourceOperation<NativeStreamResult> {
    const input = readNativeStreamRequest(options);
    const url =
      input.action === 'open'
        ? input.directory.url
        : input.action === 'page' ||
            input.action === 'pickFeature' ||
            input.action === 'resolveFeatureTargets' ||
            input.action === 'readFeaturePages'
          ? input.url
          : input.action === 'mountPreparedRoots'
            ? input.catalog.url
            : input.action === 'openPreparedRoots'
              ? input.batch.block.url
              : input.action === 'preparePages'
                ? input.pages[0]!.url
                : input.action === 'readPreparedBlock'
                  ? input.block.url
                  : undefined;
    const request =
      url === undefined ? undefined : readFetchOperation({ url, responseType: 'arraybuffer' }).request;
    return this._enqueue(
      'nativeStream',
      input,
      undefined,
      undefined,
      request,
      undefined,
      0
    ) as ResourceOperation<NativeStreamResult>;
  }

  requestMzttTile(input: MzttReadRequest, signal: AbortSignal): ResourceOperation<PreparedMzttTile> {
    const request = readFetchOperation({ url: input.url, responseType: 'arraybuffer' }).request;
    return this._enqueue(
      'mzttTile',
      input,
      undefined,
      undefined,
      request,
      signal,
      0
    ) as ResourceOperation<PreparedMzttTile>;
  }

  requestMzttFine(
    input: MzttFineRequest,
    signal: AbortSignal,
    onReceive?: () => void
  ): ResourceOperation<NativeStreamResult> {
    const request = readFetchOperation({ url: input.tile.url, responseType: 'arraybuffer' }).request;
    return this._enqueue(
      'mzttFine',
      input,
      undefined,
      undefined,
      request,
      signal,
      0,
      true,
      undefined,
      undefined,
      onReceive
    ) as ResourceOperation<NativeStreamResult>;
  }
  /**
   * @param options New geographic tile x/y/level and optional ellipsoid radii.
   * @returns Bounded CPU preparation/publication operation.
   * @throws Input, capacity or native worker failure.
   */
  prepareEllipsoidTile(options: unknown): ResourceOperation<EllipsoidTileData> {
    return this.requestEllipsoidTile(readEllipsoidTileRequest(options));
  }
  /**
   * @internal
   * @param options Address/radii already admitted by the tile owner.
   * @param priority Prepared numeric spatial priority, default zero.
   * @returns Existing bounded native/publication work, without another per-tile capture.
   * @throws Actual ownership/preparation failure. Modification: Codex, 2026-10-28; real quadtree demand supplies native queue priority.
   */
  requestEllipsoidTile(options: EllipsoidTileRequest, priority = 0): ResourceOperation<EllipsoidTileData> {
    return this._enqueue(
      'ellipsoid',
      options,
      undefined,
      undefined,
      undefined,
      undefined,
      priority
    ) as ResourceOperation<EllipsoidTileData>;
  }
  /**
   * @internal
   * @param options Admitted finite DEM Blobs and mesh settings.
   * @param priority Existing spatial priority.
   * @returns Actual CPU preparation under existing native/publication credits.
   * @throws Native preparation or channel errors.
   */
  requestTerrainRgb(
    options: TerrainRgbPreparationRequest,
    priority: number
  ): ResourceOperation<TerrainRgbMesh> {
    return this._enqueue(
      'terrainRgb',
      options,
      undefined,
      undefined,
      undefined,
      undefined,
      priority
    ) as ResourceOperation<TerrainRgbMesh>;
  }
  /**
   * @internal
   * @param input Changed, owner-admitted neighborhood; source arrays remain with the Scene.
   * @param priority Prepared spatial priority.
   * @returns Owned native CPU result under the same publication budget.
   * @throws Existing capacity/channel/preparation errors.
   */
  requestTerrainFill(input: TerrainFillInput, priority = 0): ResourceOperation<TerrainMeshData> {
    return this._enqueue(
      'terrainFill',
      captureTerrainFillRequest(input),
      undefined,
      undefined,
      undefined,
      undefined,
      priority
    ) as ResourceOperation<TerrainMeshData>;
  }
  /**
   * Fetch and decode one `MZWX v1` global or regional weather package in Resource Worker,
   * or clear Resource Worker's bounded I-frame delta cache.
   */
  decodeWeatherExchange(
    options: WeatherExchangeDecodeRequest,
    signal?: AbortSignal,
    priority = 0
  ): ResourceOperation<WeatherExchangeEndpoint> {
    const validated = readWeatherExchangeRequest(options);
    const resolvedUrl =
      validated.url === undefined ? undefined : resolveResourceUrl(validated.url, this._environment);
    const resolvedDeltaBaseUrl =
      validated.deltaBaseUrl === undefined
        ? undefined
        : resolveResourceUrl(validated.deltaBaseUrl, this._environment);
    const wireOptions: WeatherExchangeDecodeRequest = Object.freeze({
      ...validated,
      url: resolvedUrl,
      deltaBaseUrl: resolvedDeltaBaseUrl,
    });
    const request =
      resolvedUrl === undefined
        ? undefined
        : readFetchOperation({ url: resolvedUrl, responseType: 'arraybuffer' }).request;
    return this._enqueue(
      'weatherExchange',
      wireOptions,
      undefined,
      undefined,
      request,
      signal,
      readRequestPriority(priority)
    ) as ResourceOperation<WeatherExchangeEndpoint>;
  }
  /**
   * Generate volumetric cloud procedural CPU lookup tables (512^2 weather map & 64^2 blue noise)
   * in Resource Worker without stalling the Scene Worker frame loop.
   */
  generateCloudAssets(
    options: Partial<CloudAssetsRequest> = {},
    signal?: AbortSignal,
    priority = 0
  ): ResourceOperation<CloudAssetsResult> {
    const validated = readCloudAssetsRequest(options);
    return this._enqueue(
      'cloudAssets',
      validated,
      undefined,
      undefined,
      undefined,
      signal,
      readRequestPriority(priority)
    ) as ResourceOperation<CloudAssetsResult>;
  }
  /**
   * Fetch/decode DDS, Zstd-supercompressed DDS, KTX2 Raw, or KTX2 BasisU (UASTC/ETC1S) in Resource Worker,
   * returning a GPU-ready DecodedTexturePayload via zero-copy Transferables.
   */
  decodeTexture(
    options: DecodedTextureRequest,
    signal?: AbortSignal,
    priority = 0
  ): ResourceOperation<DecodedTexturePayload> {
    const validated = readDecodedTextureRequest(options);
    const resolvedUrl =
      validated.url === undefined ? undefined : resolveResourceUrl(validated.url, this._environment);
    const wireOptions: DecodedTextureRequest = Object.freeze({
      ...validated,
      ...(resolvedUrl === undefined ? {} : { url: resolvedUrl }),
    });
    const request =
      resolvedUrl === undefined
        ? undefined
        : readFetchOperation({ url: resolvedUrl, responseType: 'arraybuffer' }).request;
    return this._enqueue(
      'decodeTexture',
      wireOptions,
      undefined,
      undefined,
      request,
      signal,
      readRequestPriority(priority)
    ) as ResourceOperation<DecodedTexturePayload>;
  }
  /**
   * Fetch and CPU-index a baseline JPEG mip chain into GPU MCU offsets off-thread in Resource Worker,
   * returning zero-copy Transferable IndexedJpegMip arrays.
   */
  indexJpeg(
    options: IndexedJpegBatchRequest,
    signal?: AbortSignal,
    priority = 0
  ): ResourceOperation<IndexedJpegBatchResult> {
    const validated = readIndexedJpegBatchRequest(options);
    const resolvedUrls =
      validated.urls === undefined
        ? undefined
        : Object.freeze(validated.urls.map((u) => resolveResourceUrl(u, this._environment)));
    const wireOptions: IndexedJpegBatchRequest = Object.freeze({
      ...(resolvedUrls === undefined ? {} : { urls: resolvedUrls }),
      ...(validated.bytesList === undefined ? {} : { bytesList: validated.bytesList }),
    });
    const request =
      resolvedUrls === undefined || resolvedUrls.length === 0
        ? undefined
        : readFetchOperation({ url: resolvedUrls[0]!, responseType: 'arraybuffer' }).request;
    return this._enqueue(
      'indexJpeg',
      wireOptions,
      undefined,
      undefined,
      request,
      signal,
      readRequestPriority(priority)
    ) as ResourceOperation<IndexedJpegBatchResult>;
  }
  /**
   * Execute an `MZN v1` streaming operation (`openAsset`, `fetchPages`, or `closeAsset`) off-thread
   * in Resource Worker with OPFS per-page caching, HTTP 206 Range coalescing, and 16 KiB ChunkBank pre-packing.
   */
  mzn(options: MznStreamRequest, signal?: AbortSignal, priority = 0): ResourceOperation<MznStreamResult> {
    const validated = readMznStreamRequest(options);
    const wireOptions: MznStreamRequest =
      validated.action === 'openAsset'
        ? Object.freeze({
            ...validated,
            manifestUrl: resolveResourceUrl(validated.manifestUrl, this._environment),
          })
        : Object.freeze({ ...validated });
    const request =
      wireOptions.action === 'openAsset'
        ? readFetchOperation({ url: wireOptions.manifestUrl, responseType: 'arraybuffer' }).request
        : undefined;
    return this._enqueue(
      'mzn',
      wireOptions,
      undefined,
      undefined,
      request,
      signal,
      readRequestPriority(priority)
    ) as ResourceOperation<MznStreamResult>;
  }
  /**
   * Schedule one synchronous GPU preparation under the existing bounded result budget, outside active frames.
   * @param options Stable execute callback and optional finite nonnegative cost estimate in milliseconds.
   * @returns Cancellable local operation; cancellation retains its reserved slot until the real queue settles it.
   * @throws TypeError for malformed new work or Error for closed/full ownership; execute failures reject the Promise.
   */
  schedulePreparation(options: ScenePreparation): ResourceOperation<void> {
    const raw = captureResourceFields(options, preparationFields, 'Scene preparation');
    const cost = raw.estimatedCostMs ?? 0.15;
    if (typeof raw.execute !== 'function' || typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) {
      throw new TypeError('Scene preparation requires execute and a finite nonnegative estimatedCostMs.');
    }
    return this._enqueue(
      'preparation',
      { execute: raw.execute, estimatedCostMs: cost },
      undefined,
      undefined,
      undefined,
      undefined
    ) as ResourceOperation<void>;
  }
  /**
   * Request an owned image through bounded native execution and publication.
   * Modification: Codex, 2026-10-28; optional shareKey shares download/decode while returning independent native clones.
   * Modification: Codex, 2026-10-28; shared native work consumes the best live subscriber's priority, without changing publication FIFO.
   * Modification: Codex, 2026-10-28; network/decoder retries readmit the same bounded image owner under a new native identity.
   * @param options New URL/Fetch fields, decode flags, local AbortSignal, optional shareKey, retryAttempts and receiver-local retryCallback.
   * @param priority Optional finite initial native-request priority; image publication remains the existing FIFO/deadline boundary.
   * @returns One caller-owned ImageBitmap. Shared transport also requires equal request fields and all decoder flags.
   * @throws Error for invalid configuration, closed ownership, full capacity or actual native failures.
   */
  image(options: unknown, priority?: number): ResourceOperation<ImageBitmap> {
    const value = readRequestPriority(priority);
    const prepared = readImageRequest(options);
    const request = this.resolveRequest(prepared.request);
    return this.imagePrepared(request, prepared.bitmap, prepared.shareKey, value, prepared.retry);
  }
  /**
   * @internal
   * Admit an image using a source owner's already captured transport/flags and absolute tile URL.
   * Modification: Codex, 2026-10-29; URL imagery sources capture stable headers/decode/retry data once, rather than recapturing it for every tile.
   * @param request Prepared absolute request; source creation or public image ingress owns its validation.
   * @param bitmap Prepared immutable decoder flags.
   * @param shareKey Content identity; request and decoder/retry compatibility are still checked by the existing shared owner.
   * @param priority Already admitted waiting priority.
   * @param retry Optional prepared Scene-local finite retry policy.
   * @returns Existing independently cancellable native/shared image operation, without another Worker or publication queue.
   * @throws Actual closed/capacity/admission failures.
   */
  imagePrepared(
    request: FetchRequest,
    bitmap: BitmapOptions,
    shareKey: string | undefined,
    priority: number,
    retry?: ResourceRetryPolicy
  ): ResourceOperation<ImageBitmap> {
    if (shareKey !== undefined && !request.signal?.aborted) {
      return this._acquireSharedImage(
        shareKey,
        'image',
        bitmap,
        undefined,
        request,
        request.signal,
        priority,
        retry
      );
    }
    return this._enqueue(
      'image',
      { request: _wireRequest(request), bitmap },
      undefined,
      undefined,
      request,
      request.signal,
      priority,
      true,
      undefined,
      retry
    ) as ResourceOperation<ImageBitmap>;
  }
  /**
   * Decode a receiver-local immutable Blob with the same admission/publication ownership as remote image work.
   * Modification: Codex, 2026-10-28; a content-revision shareKey can share one local decode without any child request.
   * @param blob Receiver-owned immutable encoded image; equal explicit keys assert equal source/content revision even for different Blob wrappers.
   * @param options New decode flags, local AbortSignal and optional shareKey.
   * @returns An owned ImageBitmap; keyed callers receive independent clones of one canonical decode.
   * @throws Error for invalid data, closed ownership, full capacity or native decode failure.
   */
  decodeImage(blob: Blob, options: unknown = {}): ResourceOperation<ImageBitmap> {
    if (!(blob instanceof Blob)) {
      throw new TypeError('Image decoding requires a Blob.');
    }
    const prepared = readLocalDecodeOptions(options);
    if (prepared.shareKey !== undefined && !prepared.signal?.aborted) {
      return this._acquireSharedImage(
        prepared.shareKey,
        'decode',
        prepared.bitmap,
        blob,
        undefined,
        prepared.signal
      );
    }
    return this._enqueue(
      'decode',
      undefined,
      prepared.bitmap,
      blob,
      undefined,
      prepared.signal
    ) as ResourceOperation<ImageBitmap>;
  }
  /**
   * @param image A bitmap delivered by this client, before its owner closes it.
   * @returns Whether its encoded header proved every pixel has alpha 255; false means unknown.
   */
  isOpaqueImage(image: ImageBitmap): boolean {
    return this._opaqueImages.has(image);
  }
  /**
   * Decode a native borrowed Blob using flags already captured by the actual imagery source.
   * @internal
   * @param blob Native bytes admitted at the resource reply boundary.
   * @param bitmap Immutable source-owned decoder configuration.
   * @param signal Current source image cancellation lifetime.
   * @param shareKey Optional real byte-receipt generation, never a cached validity result.
   * @param priority Already admitted demand priority.
   * @returns Same bounded scheduled decode/clone operation as the public decoder, preserving actual native completion ownership.
   * @throws Actual closed/capacity/decoder failure without recapturing stable settings.
   */
  decodeImagePrepared(
    blob: Blob,
    bitmap: BitmapOptions,
    signal: AbortSignal | undefined,
    shareKey: string | undefined,
    priority: number
  ): ResourceOperation<ImageBitmap> {
    if (shareKey !== undefined && !signal?.aborted) {
      return this._acquireSharedImage(shareKey, 'decode', bitmap, blob, undefined, signal, priority);
    }
    return this._enqueue(
      'decode',
      undefined,
      bitmap,
      blob,
      undefined,
      signal,
      priority
    ) as ResourceOperation<ImageBitmap>;
  }
  /**
   * @internal Begin actual Scene work; no frame-parameter validation.
   */
  beginFrame(): void {
    this.publications.beginFrame();
  }
  /**
   * @internal
   * @param completed True only after normal autonomous frame completion.
   * @returns No value.
   */
  endFrame(completed = false): void {
    this.publications.endFrame(completed);
  }
  /**
   * @internal
   * @param pending Actual queued render-consumer state, not the mere existence of a future browser rAF.
   * @returns No value.
   */
  setFramePending(pending: boolean): void {
    this.publications.setFramePending(pending);
  }
  /**
   * @internal
   * @param timestamp Existing private scheduler's prediction, or undefined on pause/manual rendering.
   * @returns No value.
   */
  setFrameDeadline(timestamp: number | undefined): void {
    this.publications.setFrameDeadline(timestamp);
  }
  /**
   * @param reason Optional caller teardown error.
   * @returns No value; rejects owners and asks the real Resource Worker to stop once.
   */
  destroy(reason?: unknown): void {
    this._close(reason ?? new Error('Resource client was destroyed.'));
  }

  /**
   * New requests allocate one record/Promise and at most one abort registration; stable frames allocate none.
   * Modification: Codex, 2026-10-28; shared canonical/clone jobs consume bounded native admission without double-charging caller ownership.
   * @private
   * @param kind Actual Fetch, remote image or local decode operation.
   * @param options Prepared clone-safe child packet; absent for local decode.
   * @param bitmap Prepared native decode settings; absent for Fetch/remote image.
   * @param blob Immutable Blob/native image source for local decode/clone, otherwise absent.
   * @param request Prepared Fetch representation for receiver-local XML/metadata handling.
   * @param signal This operation owner's local abort signal, never sent over the port.
   * @param priority Already-admitted initial waiting-work priority; no parser or callback is run by native admission.
   * @param counted Whether this record represents a logical caller; a shared canonical job has separately counted subscribers.
   * @param cloneOwner Optional canonical owner pinned until this queued/native clone stops reading its source.
   * @param retry Prepared local policy for fetch/image; absent on cache commands, local decode and clone work.
   * @returns One independently cancellable operation, bound to its real native completion.
   * @throws Error for closed ownership or a full logical caller budget.
   */
  private _enqueue(
    kind: Pending['kind'],
    options: unknown,
    bitmap: BitmapOptions | undefined,
    blob: Blob | ImageBitmap | undefined,
    request: FetchRequest | undefined,
    signal: AbortSignal | undefined,
    priority = 0,
    counted = true,
    cloneOwner: SharedImageEntry | undefined = undefined,
    retry: ResourceRetryPolicy | undefined = undefined,
    onReceive: (() => void) | undefined = undefined,
    onProgress: ((loadedBytes: number, totalBytes: number) => void) | undefined = undefined
  ): ResourceOperation<unknown> {
    this._assertCapacity(counted);
    const id = this._nextId++;
    let resolve!: (value: unknown) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<unknown>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    /** Operation cancellation retains only the client/id, never the result's image/body. */
    const cancel = (): void => this._cancel(id);
    /** New user values are checked at this handle boundary; the scheduler consumes prepared fields only. */
    const setPriority = (value: number): void => this.setPreparedPriority(id, readRequestPriority(value));
    const item: Pending = {
      id,
      kind,
      options,
      bitmap,
      blob,
      request,
      resolve,
      reject,
      signal,
      onAbort: cancel,
      counted,
      cloneOwner,
      phase: 'new',
      cancelled: false,
      publicationSlot: false,
      result: undefined,
      error: undefined,
      success: true,
      previous: undefined,
      next: undefined,
      server:
        kind === 'decode' || kind === 'preparation'
          ? undefined
          : this._serverAdmission.reference(request?.url),
      control:
        (kind === 'cache' && (options as CacheCommand).action !== 'request') ||
        (kind === 'nativeStream' && _nativeStreamControl(options as NativeStreamRequest)) ||
        (kind === 'weatherExchange' && (options as WeatherExchangeDecodeRequest).action === 'clearCache'),
      priority,
      admissionIndex: -1,
      worstIndex: -1,
      retry,
      retryCount: 0,
      attemptId: id,
      onReceive,
      onProgress,
    };
    this._pending.set(id, item);
    if (counted) {
      this._ownedRequests++;
    }
    if (cloneOwner !== undefined) {
      cloneOwner.pins++;
    }
    if (signal?.aborted) {
      this._cancel(id);
      return Object.freeze({ id, promise, cancel, setPriority });
    }
    signal?.addEventListener('abort', cancel, { once: true });
    if (
      kind === 'image' ||
      kind === 'decode' ||
      kind === 'model' ||
      kind === 'ellipsoid' ||
      kind === 'terrainFill' ||
      kind === 'terrainRgb' ||
      kind === 'nativeRoot' ||
      kind === 'nativeGeometry' ||
      kind === 'nativeStream' ||
      kind === 'mzttTile' ||
      kind === 'mzttFine' ||
      kind === 'meshoptGeometry' ||
      kind === 'meshoptGpuGeometry' ||
      kind === 'preparation'
    ) {
      if (this._published >= this._admissionLimit) {
        this._queue(item, 'waitingPublication');
      } else {
        item.publicationSlot = true;
        this._published++;
        this._start(item);
      }
    } else {
      this._start(item);
    }
    this._drain();
    return Object.freeze({ id, promise, cancel, setPriority });
  }
  /**
   * @private Logical ownership is bounded here. Native tails keep their actual remote/publication slots; counting those records again would reject joins and already-admitted clones.
   */
  private _assertCapacity(logical: boolean): void {
    if (!this.active) {
      throw new Error('Resource client is not active.');
    }
    if (logical && this._ownedRequests >= this._maximumRequests) {
      const error = new Error('Resource client request capacity is full.');
      error.name = 'ResourceCapacityError';
      throw error;
    }
  }
  /**
   * @private Only explicit, equal in-flight Blob work joins; this preparation path never runs from a stable frame.
   */
  private _acquireSharedBlob(
    key: string,
    request: FetchRequest,
    priority: number,
    retry: ResourceRetryPolicy | undefined
  ): ResourceOperation<unknown> {
    this._assertCapacity(true);
    let group = this._sharedBlobs.get(key);
    let entry: SharedBlobEntry | undefined;
    if (group !== undefined) {
      for (const candidate of group) {
        if (_sameBlobRequest(candidate.request, request) && _sameRetry(candidate.retry, retry)) {
          entry = candidate;
          break;
        }
      }
    }
    if (entry === undefined) {
      const canonical = Object.freeze({ ...request, signal: undefined });
      const operation = this._enqueue(
        'fetch',
        _wireRequest(canonical),
        undefined,
        undefined,
        canonical,
        undefined,
        priority,
        false,
        undefined,
        retry
      );
      entry = { key, request: canonical, retry, operation, subscribers: new Set(), priority, settled: false };
      if (group === undefined) {
        group = new Set();
        this._sharedBlobs.set(key, group);
      }
      group.add(entry);
      this._sharedEntryCount++;
      const owner = entry;
      // Source completion is always observed, including after every caller has cancelled.
      void operation.promise.then(
        (value) => this._deliverSharedBlob(owner, value),
        (error) => this._rejectSharedBlob(owner, error)
      );
    }
    const id = this._nextId++;
    let resolve!: (value: unknown) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<unknown>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    /** A returned operation retains only client/id, not the canonical body or subscriber record. */
    const cancel = (): void => this._cancelSharedBlob(id);
    /** A logical subscriber changes only its own demand; the canonical uses the best remaining one. */
    const setPriority = (value: number): void => this._setSharedBlobPriority(id, readRequestPriority(value));
    const subscriber: SharedBlobSubscriber = {
      id,
      entry,
      signal: request.signal,
      onAbort: cancel,
      resolve,
      reject,
      priority,
    };
    entry.subscribers.add(subscriber);
    this._sharedSubscribers.set(id, subscriber);
    this._ownedRequests++;
    request.signal?.addEventListener('abort', cancel, { once: true });
    if (priority < entry.priority) {
      entry.priority = priority;
      this.setPreparedPriority(entry.operation.id, priority);
    }
    return Object.freeze({ id, promise, cancel, setPriority });
  }
  /**
   * @private Canonical completion ends sharing before resolving any callers, so new work cannot reuse completed data as an implicit cache.
   */
  private _deliverSharedBlob(entry: SharedBlobEntry, value: unknown): void {
    entry.settled = true;
    this._forgetSharedBlob(entry);
    for (const subscriber of entry.subscribers) {
      this._releaseSharedSubscriber(subscriber);
      try {
        subscriber.resolve(_cloneSharedBlob(value, entry.request.includeResponseMetadata));
      } catch (error) {
        subscriber.reject(error);
      }
    }
  }
  /**
   * @private Failure belongs to every remaining caller; a removed entry cannot poison a later request with the same identity.
   */
  private _rejectSharedBlob(entry: SharedBlobEntry, error: unknown): void {
    entry.settled = true;
    this._forgetSharedBlob(entry);
    for (const subscriber of entry.subscribers) {
      this._releaseSharedSubscriber(subscriber);
      subscriber.reject(error);
    }
  }
  /**
   * @private Remove this exact generation only; a cancelled old operation may finish after a fresh equal-key operation starts.
   */
  private _forgetSharedBlob(entry: SharedBlobEntry): void {
    const group = this._sharedBlobs.get(entry.key);
    if (group?.delete(entry)) {
      this._sharedEntryCount--;
      if (group.size === 0) {
        this._sharedBlobs.delete(entry.key);
      }
    }
  }
  /**
   * @private Cancellation leaves the canonical native operation alive until its last actual subscriber leaves.
   */
  private _cancelSharedBlob(id: number): void {
    const subscriber = this._sharedSubscribers.get(id);
    if (subscriber === undefined) {
      return;
    }
    const entry = subscriber.entry;
    this._releaseSharedSubscriber(subscriber);
    subscriber.reject(new DOMException('Resource operation was aborted.', 'AbortError'));
    if (entry.subscribers.size === 0) {
      this._forgetSharedBlob(entry);
      entry.operation.cancel();
    }
  }
  /**
   * @private Each logical subscriber releases its own count and listener exactly once, without changing native credits.
   */
  private _releaseSharedSubscriber(subscriber: SharedBlobSubscriber): void {
    subscriber.signal?.removeEventListener('abort', subscriber.onAbort);
    const entry = subscriber.entry;
    entry.subscribers.delete(subscriber);
    this._sharedSubscribers.delete(subscriber.id);
    this._ownedRequests--;
    if (!entry.settled && entry.subscribers.size > 0 && subscriber.priority === entry.priority) {
      entry.priority = minimumRequestPriority(entry.subscribers, entry.priority);
      this.setPreparedPriority(entry.operation.id, entry.priority);
    }
  }
  /**
   * @private Only changed logical demand repairs the canonical waiting key; completed/native work is not restarted.
   */
  private _setSharedBlobPriority(id: number, priority: number): void {
    const subscriber = this._sharedSubscribers.get(id);
    if (subscriber === undefined || subscriber.priority === priority) {
      return;
    }
    const entry = subscriber.entry;
    const previous = subscriber.priority;
    subscriber.priority = priority;
    if (priority < entry.priority) {
      entry.priority = priority;
    } else if (previous === entry.priority) {
      entry.priority = minimumRequestPriority(entry.subscribers, entry.priority);
    }
    this.setPreparedPriority(entry.operation.id, entry.priority);
  }
  /**
   * @private Share only one live canonical for an explicit content identity, operation and exact decoder/request configuration.
   */
  private _acquireSharedImage(
    key: string,
    kind: 'image' | 'decode',
    bitmap: BitmapOptions,
    blob: Blob | undefined,
    request: FetchRequest | undefined,
    signal: AbortSignal | undefined,
    priority = 0,
    retry: ResourceRetryPolicy | undefined = undefined
  ): ResourceOperation<ImageBitmap> {
    this._assertCapacity(true);
    let group = this._sharedImages.get(key);
    let entry: SharedImageEntry | undefined;
    if (group !== undefined) {
      for (const candidate of group) {
        if (
          candidate.kind === kind &&
          _sameBitmapOptions(candidate.bitmap, bitmap) &&
          _sameRetry(candidate.retry, retry) &&
          (kind === 'decode' || _sameBlobRequest(candidate.request!, request!))
        ) {
          entry = candidate;
          break;
        }
      }
    }
    if (entry === undefined) {
      const canonicalRequest =
        request === undefined ? undefined : Object.freeze({ ...request, signal: undefined });
      const operation =
        kind === 'image'
          ? this._enqueue(
              'image',
              { request: _wireRequest(canonicalRequest!), bitmap },
              undefined,
              undefined,
              canonicalRequest,
              undefined,
              priority,
              false,
              undefined,
              retry
            )
          : this._enqueue('decode', undefined, bitmap, blob, undefined, undefined, priority, false);
      entry = {
        key,
        kind,
        request: canonicalRequest,
        bitmap,
        retry,
        operation,
        subscribers: new Set(),
        state: 'pending',
        canonical: undefined,
        pins: 0,
        priority,
      };
      if (group === undefined) {
        group = new Set();
        this._sharedImages.set(key, group);
      }
      group.add(entry);
      this._sharedEntryCount++;
      const owner = entry;
      // Always observe native/publication completion, even if the last subscriber already cancelled.
      void operation.promise.then(
        (value) => this._receiveSharedImage(owner, value as ImageBitmap),
        (error) => this._failSharedImage(owner, error)
      );
    }
    const id = this._nextId++;
    let resolve!: (image: ImageBitmap) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<ImageBitmap>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    /** Cancellation retains client/id only, never a canonical or delivered image. */
    const cancel = (): void => this._cancelSharedImage(id);
    /** The handle retains client/id only; no native canonical image is kept alive by a settled priority callback. */
    const setPriority = (value: number): void => this._setSharedImagePriority(id, readRequestPriority(value));
    const subscriber: SharedImageSubscriber = {
      id,
      entry,
      signal,
      onAbort: cancel,
      resolve,
      reject,
      clone: undefined,
      priority,
    };
    entry.subscribers.add(subscriber);
    this._sharedImageSubscribers.set(id, subscriber);
    this._ownedRequests++;
    signal?.addEventListener('abort', cancel, { once: true });
    if (entry.state === 'ready') {
      this._startSharedClone(subscriber);
    }
    if (entry.state === 'pending' && priority < entry.priority) {
      entry.priority = priority;
      this.setPreparedPriority(entry.operation.id, priority);
    }
    return Object.freeze({ id, promise, cancel, setPriority });
  }
  /**
   * @private A late canonical may already have lost every owner or the entire Scene; it still has one real close obligation.
   */
  private _receiveSharedImage(entry: SharedImageEntry, image: ImageBitmap): void {
    if (entry.state === 'failed' || entry.subscribers.size === 0) {
      image.close();
      this._forgetSharedImage(entry);
      return;
    }
    entry.state = 'ready';
    entry.canonical = image;
    for (const subscriber of entry.subscribers) {
      this._startSharedClone(subscriber);
    }
  }
  /**
   * @private Native cloning consumes the same bounded local admission/publication queue, rather than launching one unbounded fan-out batch.
   */
  private _startSharedClone(subscriber: SharedImageSubscriber): void {
    try {
      const clone = this._enqueue(
        'decode',
        undefined,
        undefined,
        subscriber.entry.canonical,
        undefined,
        undefined,
        subscriber.priority,
        false,
        subscriber.entry
      );
      subscriber.clone = clone;
      // Delivery observes both success and rejection, including cancellation while native cloning is still active.
      void clone.promise.then(
        (value) => this._deliverSharedImage(subscriber, value as ImageBitmap),
        (error) => this._rejectSharedImageSubscriber(subscriber, error)
      );
    } catch (error) {
      this._rejectSharedImageSubscriber(subscriber, error);
    }
  }
  /**
   * @private A resolved native clone can still arrive after caller cancellation but before its Promise continuation runs.
   */
  private _deliverSharedImage(subscriber: SharedImageSubscriber, image: ImageBitmap): void {
    if (this._sharedImageSubscribers.get(subscriber.id) !== subscriber) {
      image.close();
      return;
    }
    this._releaseSharedImageSubscriber(subscriber);
    subscriber.resolve(image);
  }
  /**
   * @private Clone failure affects that subscriber alone; all other native clone owners retain their lifetimes.
   */
  private _rejectSharedImageSubscriber(subscriber: SharedImageSubscriber, error: unknown): void {
    if (this._sharedImageSubscribers.get(subscriber.id) !== subscriber) {
      return;
    }
    this._releaseSharedImageSubscriber(subscriber);
    subscriber.reject(error);
  }
  /**
   * @private Canonical failure/Scene destruction rejects all current callers, with queued/native clone cleanup owned by their actual records.
   */
  private _failSharedImage(entry: SharedImageEntry, error: unknown): void {
    entry.state = 'failed';
    this._forgetSharedImage(entry);
    for (const subscriber of entry.subscribers) {
      this._rejectSharedImageSubscriber(subscriber, error);
    }
    this._closeUnusedCanonical(entry);
  }
  /**
   * @private Only the exact live generation is removed; old cancelled work must not delete a newer equal-key request.
   */
  private _forgetSharedImage(entry: SharedImageEntry): void {
    const group = this._sharedImages.get(entry.key);
    if (group?.delete(entry)) {
      this._sharedEntryCount--;
      if (group.size === 0) {
        this._sharedImages.delete(entry.key);
      }
    }
  }
  /**
   * @private A subscriber owns its clone cancellation; canonical source cancellation occurs only after the final caller leaves.
   */
  private _cancelSharedImage(id: number): void {
    const subscriber = this._sharedImageSubscribers.get(id);
    if (subscriber === undefined) {
      return;
    }
    this._releaseSharedImageSubscriber(subscriber);
    subscriber.reject(new DOMException('Resource operation was aborted.', 'AbortError'));
    subscriber.clone?.cancel();
  }
  /**
   * @private Release logical ownership now; native clone pins independently prevent premature canonical closure.
   */
  private _releaseSharedImageSubscriber(subscriber: SharedImageSubscriber): void {
    subscriber.signal?.removeEventListener('abort', subscriber.onAbort);
    this._sharedImageSubscribers.delete(subscriber.id);
    this._ownedRequests--;
    const entry = subscriber.entry;
    entry.subscribers.delete(subscriber);
    if (entry.subscribers.size === 0) {
      this._forgetSharedImage(entry);
      if (entry.state === 'pending') {
        entry.operation.cancel();
      }
      this._closeUnusedCanonical(entry);
    } else if (entry.state === 'pending' && subscriber.priority === entry.priority) {
      entry.priority = minimumRequestPriority(entry.subscribers, entry.priority);
      this.setPreparedPriority(entry.operation.id, entry.priority);
    }
  }
  /**
   * @private A subscriber can update a pending canonical and its already-admitted clone metadata without a native RPC.
   */
  private _setSharedImagePriority(id: number, priority: number): void {
    const subscriber = this._sharedImageSubscribers.get(id);
    if (subscriber === undefined || subscriber.priority === priority) {
      return;
    }
    const entry = subscriber.entry;
    const previous = subscriber.priority;
    subscriber.priority = priority;
    if (subscriber.clone !== undefined) {
      this.setPreparedPriority(subscriber.clone.id, priority);
    }
    if (entry.state !== 'pending') {
      return;
    }
    if (priority < entry.priority) {
      entry.priority = priority;
    } else if (previous === entry.priority) {
      entry.priority = minimumRequestPriority(entry.subscribers, entry.priority);
    }
    this.setPreparedPriority(entry.operation.id, entry.priority);
  }
  /**
   * @private Closing is legal only after logical callers and all queued/native source readers are gone.
   */
  private _closeUnusedCanonical(entry: SharedImageEntry): void {
    if (entry.subscribers.size === 0 && entry.pins === 0 && entry.canonical !== undefined) {
      entry.canonical.close();
      entry.canonical = undefined;
    }
  }
  /**
   * @private Actual decode completion or removal before starting releases a pin; requesting cancellation never substitutes for either event.
   */
  private _retireClone(item: Pending): void {
    const entry = item.cloneOwner;
    if (entry === undefined) {
      return;
    }
    item.cloneOwner = undefined;
    entry.pins--;
    this._closeUnusedCanonical(entry);
  }
  /**
   * @private An admitted publication job may still wait for real native network capacity. Local decode uses no channel slot.
   */
  private _start(item: Pending): void {
    if (item.kind === 'preparation') {
      this._publishResult(item);
      return;
    }
    if (item.kind === 'decode') {
      item.phase = 'local';
      this._localInFlight++;
      void this._decode(item);
      return;
    }
    this._queue(item, 'waitingRemote');
  }
  /**
   * @private Each actual attempt has one distinct native identity; a failed post retires its credit and closes the channel. Modification: Codex, 2026-10-28; logical handles survive retries without reusing wire ids.
   */
  private _send(item: Pending): void {
    item.phase = 'remote';
    this._remoteOwners.set(item.attemptId, item);
    this._remoteInFlight++;
    try {
      this._port.postMessage({
        type: 'request',
        version: RESOURCE_PROTOCOL_VERSION,
        id: item.attemptId,
        operation: item.kind,
        options: item.options,
      });
      this._sentRequests++;
    } catch (error) {
      this._remoteOwners.delete(item.attemptId);
      this._remoteInFlight--;
      this._serverAdmission.complete(item);
      this._close(error, false);
    }
  }
  /**
   * @private Native createImageBitmap cannot be cancelled; its actual completion owns late-image cleanup and credit release.
   */
  private async _decode(item: Pending): Promise<void> {
    let value: ImageBitmap | undefined;
    let error: unknown;
    let success = true;
    // The header read runs beside native decode so the opacity proof never delays the decoded image.
    try {
      const source = item.blob!;
      const header =
        source instanceof Blob
          ? source.slice(0, ENCODED_IMAGE_OPACITY_HEADER_BYTES).arrayBuffer()
          : undefined;
      value = await createImageBitmap(source, item.bitmap!);
      if (
        header === undefined
          ? this._opaqueImages.has(source as ImageBitmap)
          : isEncodedImageOpaque(new Uint8Array(await header))
      ) {
        this._opaqueImages.add(value);
      }
    } catch (failure) {
      success = false;
      error = failure;
    } finally {
      this._localInFlight--;
      this._retireClone(item);
    }
    if (this._state === 'closed') {
      value?.close();
      return;
    }
    try {
      this._complete(item, success, value, error);
    } catch (failure) {
      this._close(failure);
    }
  }
  /**
   * @private Receive actual completion; only failed executions enter the optional local retry policy. Modification: Codex, 2026-10-28; policy awaits retain logical/image ownership but no completed native credit.
   */
  private _complete(item: Pending, success: boolean, value: unknown, error: unknown): void {
    item.success = success;
    item.result = value;
    item.error = error;
    if (item.cancelled) {
      if (success && item.kind === 'cache') {
        const command = item.options as CacheCommand;
        if (command.action === 'request' && (value as CacheBorrowedResult).tracked) {
          this.notifyCache({
            type: 'cacheNotice',
            notice: 'release',
            cacheId: command.cacheId,
            requestId: item.id,
            sourceId: command.sourceId,
            cancelled: true,
          });
        }
      }
      this._closeImage(item);
      this._finish(item);
      return;
    }
    if (item.kind === 'fetch' && success && item.request!.responseType === 'document') {
      try {
        item.result = _xmlResult(value, item.request!);
      } catch (failure) {
        item.success = false;
        item.error = failure;
      }
    }
    if (
      !item.success &&
      item.retry !== undefined &&
      item.retryCount < item.retry.retryAttempts &&
      !(item.error instanceof Error && item.error.name === 'AbortError')
    ) {
      item.phase = 'retry';
      void this._retry(item, item.retry);
      this._drain();
      return;
    }
    this._publishResult(item);
  }
  /**
   * @private Await a genuine application decision. Cancellation/teardown can settle this owner during the await, so phase is rechecked at that actual lifetime boundary.
   */
  private async _retry(item: Pending, policy: ResourceRetryPolicy): Promise<void> {
    let approved = false;
    try {
      const context = Object.freeze({
        url: item.request!.url,
        retryCount: item.retryCount,
        retryAttempts: policy.retryAttempts,
      });
      const decision = await policy.retryCallback(context, item.error);
      if (typeof decision !== 'boolean') {
        throw new TypeError('retryCallback must return a boolean decision.');
      }
      item.retryCount++;
      approved = decision;
    } catch (error) {
      if (item.phase !== 'retry') {
        return;
      }
      item.error = error;
    }
    if (item.phase !== 'retry') {
      return;
    }
    // This asynchronous continuation is outside the native receiver's error boundary. Native publication failure must still close its real owner.
    try {
      if (approved) {
        item.result = undefined;
        item.error = undefined;
        item.success = true;
        item.attemptId = this._nextId++;
        this._start(item);
        this._drain();
      } else {
        this._publishResult(item);
      }
    } catch (error) {
      this._close(error);
    }
  }
  /**
   * @private Final fetch/cache, prepared detail page batches, and mzttFine directory reads settle directly; image/decode/model results remain under the FIFO/deadline publication contract.
   */
  private _publishResult(item: Pending): void {
    const isPreparedPages =
      item.kind === 'nativeStream' &&
      ((item.options as NativeStreamRequest).action === 'preparePages' ||
        (item.options as NativeStreamRequest).action === 'pickFeature');
    if (
      item.kind === 'fetch' ||
      item.kind === 'cache' ||
      item.kind === 'weatherExchange' ||
      item.kind === 'cloudAssets' ||
      item.kind === 'decodeTexture' ||
      item.kind === 'indexJpeg' ||
      isPreparedPages ||
      item.kind === 'mzttFine'
    ) {
      this._finish(item);
      return;
    }
    item.phase = 'publication';
    const preparation =
      item.kind === 'preparation' ? (item.options as Required<ScenePreparation>) : undefined;
    const admitted = this.publications.enqueue({
      key: `resource/${item.id}`,
      estimatedCostMs: preparation?.estimatedCostMs ?? 0.15,
      /** Cancel can precede actual queue execution; stale GPU work must never run. Queue cancellation owns exception settlement. */
      commit: () => {
        if (!item.cancelled) {
          preparation?.execute();
        }
        this._finish(item);
      },
      /** Teardown keeps native bitmap ownership explicit and cleans every pending owner. */
      cancel: (reason: unknown) => {
        this._closeImage(item);
        item.success = false;
        item.error = reason;
        this._finish(item);
      },
    });
    if (admitted !== true) {
      this._closeImage(item);
      this._close(new Error('Resource publication admission invariant failed.'));
    } else {
      this._drain();
    }
  }
  /**
   * @private Cancel waiting work locally, but keep real in-flight/publication credits until their actual completion.
   */
  private _cancel(id: number): void {
    const item = this._pending.get(id);
    if (item === undefined || item.cancelled) {
      return;
    }
    item.cancelled = true;
    item.reject(new DOMException('Resource operation was aborted.', 'AbortError'));
    if (item.phase === 'waitingPublication' || item.phase === 'waitingRemote') {
      this._unqueue(item);
      this._finish(item);
    } else if (item.phase === 'new' || item.phase === 'retry') {
      this._finish(item);
    } else if (item.phase === 'publication') {
      this._closeImage(item);
    } else if (item.phase === 'remote') {
      try {
        this._port.postMessage({ type: 'cancel', version: RESOURCE_PROTOCOL_VERSION, id: item.attemptId });
      } catch (error) {
        this._close(error, false);
      }
    }
  }
  /**
   * @private Release a completed logical owner once; policy removal defers admission to the caller's iterative drain. Modification: Codex, 2026-10-28; avoid recursive drop/refill chains.
   */
  private _finish(item: Pending, admit = true): void {
    if (item.phase === 'settled') {
      return;
    }
    this._pending.delete(item.id);
    item.phase = 'settled';
    item.onReceive = undefined;
    item.signal?.removeEventListener('abort', item.onAbort);
    if (item.counted) {
      this._ownedRequests--;
    }
    this._retireClone(item);
    if (item.server !== undefined) {
      this._serverAdmission.retire(item);
    }
    if (item.publicationSlot) {
      item.publicationSlot = false;
      this._published--;
    }
    if (!item.cancelled) {
      if (item.success) {
        item.resolve(item.result);
      } else {
        item.reject(item.error);
      }
    }
    item.result = undefined;
    if (admit) {
      this._drain();
    }
  }
  /**
   * @private The scheduler already removed this unsent owner; no child CANCEL, native credit, bitmap or cache lease exists.
   */
  private _dropAdmission(item: Pending, reason: ResourceAdmissionError['reason']): void {
    item.phase = 'new';
    item.success = false;
    item.error = new ResourceAdmissionError(reason);
    this._finish(item, false);
  }
  /**
   * @private Dispatch first so an executable host bypasses waiting capacity. Refills may create more waiting work; iterate until no ownership changes, rather than recursing through finish/start.
   */
  private _drain(): void {
    while (this.active) {
      const remote = this._admitRemote();
      const trimmed = this._trimRemote();
      const published = this._admitPublished();
      if (!remote && !trimmed && !published) {
        return;
      }
    }
  }
  /**
   * @private Evict only excess unsent business owners. A freed image admission slot is refilled by the outer loop.
   */
  private _trimRemote(): boolean {
    let changed = false;
    let item: Pending | undefined;
    while ((item = this._serverAdmission.takeExcess()) !== undefined) {
      changed = true;
      this._dropAdmission(item, 'priority-capacity');
    }
    return changed;
  }
  /**
   * @private FIFO published admission counts child/local work plus held results together, preventing result-queue overflow.
   */
  private _admitPublished(): boolean {
    let changed = false;
    while (this.active && this._published < this._admissionLimit && this._publicationHead !== undefined) {
      const item = this._publicationHead;
      this._unqueue(item);
      item.publicationSlot = true;
      this._published++;
      this._start(item);
      changed = true;
    }
    return changed;
  }
  /**
   * @private Native credits are released only after real RESULT delivery, never merely because cancel was requested. Ready hosts rotate without scanning saturated host queues.
   */
  private _admitRemote(): boolean {
    let changed = false;
    while (this.active && this._remoteInFlight < this._remoteLimit) {
      const item = this._serverAdmission.take();
      if (item === undefined) {
        break;
      }
      this._send(item);
      changed = true;
    }
    return changed;
  }
  /**
   * @private Each request owns one removable queue node, avoiding cancellation scans and stale-node histories.
   */
  private _queue(item: Pending, phase: 'waitingPublication' | 'waitingRemote'): void {
    item.phase = phase;
    if (phase === 'waitingRemote') {
      this._serverAdmission.enqueue(item);
      return;
    }
    const tail = this._publicationTail;
    item.previous = tail;
    item.next = undefined;
    if (tail === undefined) {
      this._publicationHead = item;
    } else {
      tail.next = item;
    }
    this._publicationTail = item;
  }
  /**
   * @private Remove an actually queued record in constant work; phase itself proves which owner list contains it.
   */
  private _unqueue(item: Pending): void {
    if (item.phase === 'waitingRemote') {
      this._serverAdmission.remove(item);
    } else {
      if (item.previous !== undefined) {
        item.previous.next = item.next;
      }
      if (item.next !== undefined) {
        item.next.previous = item.previous;
      }
      if (this._publicationHead === item) {
        this._publicationHead = item.next;
      }
      if (this._publicationTail === item) {
        this._publicationTail = item.previous;
      }
      item.next = undefined;
      item.previous = undefined;
    }
    item.phase = 'new';
  }
  /**
   * @private Known native image results are closed directly, without arbitrary duck-typed cleanup calls on JSON data.
   */
  private _closeImage(item: Pending): void {
    if ((item.kind === 'image' || item.kind === 'decode') && item.result !== undefined) {
      (item.result as ImageBitmap).close();
      item.result = undefined;
    }
  }

  /**
   * @private One retained native receiver; malformed envelopes or post/clone failures cannot leave pending owners hanging.
   */
  private readonly _onMessage = (event: MessageEvent<unknown>): void => {
    try {
      const reply = readResourceReply(event.data);
      if (reply.type === 'ready') {
        if (this._state !== 'connecting') {
          throw new Error('Resource ready arrived outside initialization.');
        }
        this._remoteLimit = reply.maximumInFlight;
        this._state = 'ready';
        this._resolveReady!();
        this._resolveReady = undefined;
        this._rejectReady = undefined;
        return;
      }
      if (reply.type === 'fault') {
        this._close(_error(reply.error), false);
        return;
      }
      if (reply.type === 'cacheEvent') {
        if (this._cache?.id === reply.cacheId) {
          this._cache.receive(reply);
        }
        return;
      }
      if (reply.type === 'rigidBodyEvent') {
        this._rigidBodyListener?.(reply);
        return;
      }
      if (reply.type === 'progress') {
        const item = this._remoteOwners.get(reply.id);
        if (item !== undefined && !item.cancelled) {
          item.onProgress?.(reply.loadedBytes, reply.totalBytes);
        }
        return;
      }
      this._receive(reply);
    } catch (error) {
      this._close(error);
    }
  };
  /**
   * @private A native structural-clone failure is a channel failure, not a successful empty result.
   */
  private readonly _onMessageError = (): void =>
    this._close(new Error('Resource channel message could not be decoded.'));
  /**
   * @private RESULT kind/id binds to a current native operation; duplicate/late bitmap deliveries retain no orphan ownership.
   */
  private _receive(reply: Extract<ResourceReply, { type: 'result' }>): void {
    const item = this._remoteOwners.get(reply.id);
    if (item === undefined) {
      if (reply.operation === 'image' && reply.success) {
        (reply.result as ImageBitmap).close();
      }
      return;
    }
    this._remoteOwners.delete(reply.id);
    this._remoteInFlight--;
    this._serverAdmission.complete(item);
    const onReceive = item.onReceive;
    item.onReceive = undefined;
    item.onProgress = undefined;
    onReceive?.();
    if (reply.operation !== item.kind) {
      if (reply.operation === 'image' && reply.success) {
        (reply.result as ImageBitmap).close();
      }
      this._close(new Error('Resource result operation does not match its owner.'));
      return;
    }
    if (reply.success && reply.opaque === true) {
      this._opaqueImages.add(reply.result as ImageBitmap);
    }
    const value = reply.success
      ? item.kind === 'cache'
        ? readCacheResult(item.options as CacheCommand, item.id, reply.result)
        : reply.result
      : undefined;
    this._complete(item, reply.success, value, reply.success ? undefined : _error(reply.error));
  }
  /**
   * @private Stop publication/admission before cancelling owners; no new native work is admitted during teardown.
   */
  private _close(reason: unknown, notify = true): void {
    if (this._state === 'closed') {
      return;
    }
    this._state = 'closed';
    this._failure = reason instanceof Error ? reason.message : String(reason);
    this._rejectReady?.(reason);
    this._resolveReady = undefined;
    this._rejectReady = undefined;
    if (notify) {
      try {
        this._port.postMessage({ type: 'destroy', version: RESOURCE_PROTOCOL_VERSION });
      } catch (postError) {
        this._failure = postError instanceof Error ? postError.message : String(postError);
      }
    }
    this.publications.destroy(reason);
    for (const item of this._pending.values()) {
      item.signal?.removeEventListener('abort', item.onAbort);
      this._closeImage(item);
      if (!item.cancelled) {
        item.reject(reason);
      }
      if (item.counted) {
        this._ownedRequests--;
      }
      if (item.phase !== 'local') {
        this._retireClone(item);
      }
      if (item.server !== undefined) {
        this._serverAdmission.retire(item);
      }
      item.phase = 'settled';
      item.onReceive = undefined;
      item.next = undefined;
      item.previous = undefined;
    }
    this._pending.clear();
    this._remoteOwners.clear();
    // Codex, 2026-10-28: closing the channel discards its remote owner table, so its matching count must also clear.
    // This does not release credits on an active connection: ordinary cancel still waits for the actual native RESULT.
    this._remoteInFlight = 0;
    this._publicationHead = undefined;
    this._publicationTail = undefined;
    this._serverAdmission.destroy();
    this._published = 0;
    this._port.onmessage = null;
    this._port.onmessageerror = null;
    this._port.close();
    this._cache?.close(reason);
    this._rigidBodyListener = undefined;
    for (const group of this._sharedBlobs.values()) {
      for (const entry of group) {
        this._rejectSharedBlob(entry, reason);
      }
    }
    for (const group of this._sharedImages.values()) {
      for (const entry of group) {
        this._failSharedImage(entry, reason);
      }
    }
  }
}

/**
 * @private Decoder flags are already prepared native scalars; compare them directly without string keys or revalidation.
 */
function _sameBitmapOptions(a: BitmapOptions, b: BitmapOptions): boolean {
  return (
    a.imageOrientation === b.imageOrientation &&
    a.premultiplyAlpha === b.premultiplyAlpha &&
    a.colorSpaceConversion === b.colorSpaceConversion
  );
}
/**
 * @private Differing callback identities or budgets represent independent demand; equivalent explicit policies may share one in-flight retry sequence.
 */
function _sameRetry(a: ResourceRetryPolicy | undefined, b: ResourceRetryPolicy | undefined): boolean {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      a.retryAttempts === b.retryAttempts &&
      a.retryCallback === b.retryCallback)
  );
}
/**
 * @private Blob slicing creates independent cheap wrappers; metadata and its mutable received header map are also caller-owned.
 */
function _cloneSharedBlob(value: unknown, metadata: boolean): unknown {
  if (metadata) {
    const envelope = value as ResponseMetadata<Blob | undefined>;
    return {
      body: envelope.body?.slice(0, envelope.body.size, envelope.body.type),
      status: envelope.status,
      headers: { ...envelope.headers },
    };
  }
  const blob = value as Blob | undefined;
  return blob?.slice(0, blob.size, blob.type);
}

/**
 * @private Stream teardown must keep its native credit when the waiting download queue is full.
 */
function _nativeStreamControl(request: NativeStreamRequest): boolean {
  return (
    request.action === 'close' || request.action === 'closeMany' || request.action === 'releasePreparedRoots'
  );
}

/**
 * @private Snapshot clone-safe wire data once; local AbortSignal and mutable byte-body aliases never enter the child packet.
 */
function _wireRequest(request: FetchRequest): unknown {
  const { signal: _, ...fields } = request;
  let body: Blob | string | null | undefined;
  if (
    request.body === undefined ||
    request.body === null ||
    typeof request.body === 'string' ||
    request.body instanceof Blob
  ) {
    body = request.body;
  } else if (request.body instanceof ArrayBuffer) {
    body = new Blob([request.body]);
  } else if (ArrayBuffer.isView(request.body) && request.body.buffer instanceof ArrayBuffer) {
    body = new Blob([new Uint8Array(request.body.buffer, request.body.byteOffset, request.body.byteLength)]);
  } else {
    throw new TypeError('Worker request bodies must be strings, Blobs or ordinary byte buffers.');
  }
  return Object.freeze({
    ...fields,
    body,
    responseType: request.responseType === 'document' ? 'text' : request.responseType,
  });
}
/**
 * @private Native error facts are recreated locally; no Error/DOM implementation prototype crosses the channel.
 */
function _error(failure: ResourceFailure): Error {
  const error =
    failure.name === 'ResourceRequestError'
      ? new ResourceRequestError(failure.statusCode, failure.response, failure.responseHeaders)
      : new Error(failure.message);
  error.name = failure.name;
  error.message = failure.message;
  if (failure.stack !== undefined) {
    error.stack = failure.stack;
  }
  return error;
}
/**
 * @private Only text crosses for XML; parse into this Scene's approved DOM without re-reading caller options.
 */
function _xmlResult(value: unknown, request: FetchRequest): unknown {
  if (request.method === 'HEAD' || request.method === 'OPTIONS' || value === undefined) {
    return value;
  }
  if (request.includeResponseMetadata) {
    const envelope = value as ResponseMetadata;
    if (envelope.body === undefined) {
      return envelope;
    }
    if (typeof envelope.body !== 'string') {
      throw new TypeError('Resource XML metadata body must be text.');
    }
    return { ...envelope, body: parseXml(envelope.body, request.overrideMimeType) };
  }
  if (typeof value !== 'string') {
    throw new TypeError('Resource XML result must be text.');
  }
  return parseXml(value, request.overrideMimeType);
}
