import { NativePageStore } from './loaders/nanite/NativePageStore.js';
import { TileCache } from './loaders/nanite/mztt/TileCache.js';
import { readMzttFineRequest, readMzttRequest } from '../shared/nanite/MzttTile.js';
import type { MzttFineRequest, MzttFineRow, MzttReadRequest } from '../shared/nanite/MzttTile.js';
import { NativeRootCatalog } from './loaders/nanite/NativeRootCatalog.js';
import { sectionWord, Slot } from './loaders/nanite/mztt/tileBootstrap.js';
import type { NativePageStoreOptions } from './loaders/nanite/NativePageStore.js';
import { readMeshoptGeometryRequest } from '../shared/data/MeshoptGeometry.js';
import type { MeshoptGeometryRequest } from '../shared/data/MeshoptGeometry.js';
import type { ModelGeometryData } from '../shared/data/ModelAsset.js';
import { loadMeshoptGeometry } from './loaders/loadMeshoptGeometry.js';
import { loadMeshoptGpuGeometry } from './loaders/loadMeshoptGpuGeometry.js';
import { readMeshoptGpuGeometryRequest } from '../shared/data/MeshoptGpuGeometry.js';
import type { MeshoptGpuGeometryRequest, MeshoptGpuGeometryData } from '../shared/data/MeshoptGpuGeometry.js';
import { readNativeStreamRequest } from '../shared/nanite/NativeStream.js';
import type { NativeStreamRequest, NativeStreamReply } from '../shared/nanite/NativeStream.js';
import { collectFracturePackageTransferables } from '../shared/protocol/FeatureFractureProtocol.js';
import { loadNativeGeometry } from './loaders/nanite/loadNativeGeometry.js';
import { readNativeGeometryRequest } from '../shared/nanite/NativeGeometry.js';
import type { NativeGeometryRequest, NativeGeometryData } from '../shared/nanite/NativeGeometry.js';
import { loadNativeRoot } from './loaders/nanite/loadNativeRoot.js';
import { readNativeRootRequest } from '../shared/nanite/NativeRoot.js';
import type { NativeRootData, NativeRootRequest } from '../shared/nanite/NativeRoot.js';
import { createTerrainMeshNormals } from './loaders/terrain/createTerrainMeshNormals.js';
import { TerrainRgbMeshLoader } from './loaders/terrain/TerrainRgbMeshLoader.js';
import { readTerrainRgbPreparation } from '../shared/terrain/TerrainRgb.js';
import type { TerrainRgbPreparationRequest } from '../shared/terrain/TerrainRgb.js';
import {
  readResourceCommand,
  readResourceInitialize,
  RESOURCE_PROTOCOL_VERSION,
  DEFAULT_RESOURCE_MAXIMUM_IN_FLIGHT,
} from '../shared/protocol/ResourceProtocol.js';
import type { ResourceFailure, ResourceOperationKind } from '../shared/protocol/ResourceProtocol.js';
import {
  captureResourceFields,
  readBitmapOptions,
  readFetchRequest,
  ResourceRequestError,
} from '../shared/data/ResourceRequest.js';
import type { BitmapOptions, FetchRequest, ResponseMetadata } from '../shared/data/ResourceRequest.js';
import { executeFetchRequest, type FetchProgressCallback } from './transport/FetchTransport.js';
import { CacheService } from './cache/CacheService.js';
import { readCacheCommand } from '../shared/protocol/CacheProtocol.js';
import type { CacheCommand, CacheNotification } from '../shared/protocol/CacheProtocol.js';
import { collectRigidBodyEventTransferables } from '../shared/protocol/RigidBodyProtocol.js';
import type { RigidBodyEvent } from '../shared/protocol/RigidBodyProtocol.js';
import { RigidBodySessionManager } from './rigidBody/RigidBodyWorld.js';
import { GltfAsset } from './loaders/GltfAsset.js';
import { readModelPreparationRequest } from '../shared/data/ModelPreparation.js';
import type {
  ModelPreparationRequest,
  ModelPreparationResult,
  ModelBufferDependency,
} from '../shared/data/ModelPreparation.js';
import { readEllipsoidTileRequest } from '../shared/data/EllipsoidTile.js';
import type { EllipsoidTileRequest, EllipsoidTileData } from '../shared/data/EllipsoidTile.js';
import { createEllipsoidTerrainMesh } from './loaders/createEllipsoidTerrainMesh.js';
import { readTerrainFillRequest } from '../shared/data/TerrainFillRequest.js';
import { createTerrainFillMesh } from '../shared/terrain/createTerrainFillMesh.js';
import type { TerrainFillInput, TerrainMeshData } from '../shared/terrain/TerrainMeshData.js';
import {
  ENCODED_IMAGE_OPACITY_HEADER_BYTES,
  isEncodedImageOpaque,
} from '../shared/data/encodedImageOpacity.js';
import {
  collectWeatherExchangeTransferables,
  readWeatherExchangeRequest,
} from '../shared/wind/WeatherExchangeProtocol.js';
import type {
  WeatherExchangeDecodeRequest,
  WeatherExchangeEndpoint,
} from '../shared/wind/WeatherExchangeProtocol.js';
import { WeatherExchangeLoader } from './loaders/wind/WeatherExchangeLoader.js';
import {
  collectCloudAssetsTransferables,
  readCloudAssetsRequest,
  type CloudAssetsRequest,
  type CloudAssetsResult,
} from '../shared/volume/CloudNoise.js';
import { CloudAssetsLoader } from './loaders/CloudAssetsLoader.js';
import {
  collectDecodedTextureTransferables,
  readDecodedTextureRequest,
  type DecodedTexturePayload,
  type DecodedTextureRequest,
} from '../shared/textures/DecodedTexturePayload.js';
import { decodeTextureBytes } from './loaders/textures/decodeTextureBytes.js';
import {
  collectIndexedJpegBatchTransferables,
  indexJpegTexture,
  readIndexedJpegBatchRequest,
  type IndexedJpegBatchRequest,
  type IndexedJpegBatchResult,
} from '../shared/textures/jpeg/jpegIndexer.js';
import {
  collectMznStreamTransferables,
  readMznStreamRequest,
  type MznStreamRequest,
  type MznStreamResult,
} from '../shared/nanite/MznProtocol.js';
import { MznAssetStore } from './loaders/nanite/mzn/MznAssetStore.js';

/** Native Worker lifetime/error boundary; no renderer or main-thread resource implementation is substituted. */
export interface ResourceWorkerHost {
  close(): void;
  reportError(error: unknown): void;
}
interface FetchJob {
  readonly id: number;
  readonly operation: 'fetch' | 'image';
  readonly request: FetchRequest;
  readonly bitmap: BitmapOptions | undefined;
  readonly controller: AbortController;
}
interface CacheJob {
  readonly id: number;
  readonly operation: 'cache';
  readonly command: CacheCommand;
  readonly controller: AbortController;
}
interface ModelJob {
  readonly id: number;
  readonly operation: 'model';
  readonly options: ModelPreparationRequest;
  readonly controller: AbortController;
}
interface EllipsoidJob {
  readonly id: number;
  readonly operation: 'ellipsoid';
  readonly options: EllipsoidTileRequest;
  readonly controller: AbortController;
}
interface TerrainFillJob {
  readonly id: number;
  readonly operation: 'terrainFill';
  readonly options: TerrainFillInput;
  readonly controller: AbortController;
}
interface TerrainRgbJob {
  readonly id: number;
  readonly operation: 'terrainRgb';
  readonly options: TerrainRgbPreparationRequest;
  readonly controller: AbortController;
}
interface NativeRootJob {
  readonly id: number;
  readonly operation: 'nativeRoot';
  readonly options: NativeRootRequest;
  readonly controller: AbortController;
}
interface NativeGeometryJob {
  readonly id: number;
  readonly operation: 'nativeGeometry';
  readonly options: NativeGeometryRequest;
  readonly controller: AbortController;
}
interface NativeStreamJob {
  readonly id: number;
  readonly operation: 'nativeStream';
  readonly options: NativeStreamRequest;
  readonly controller: AbortController;
}
interface MeshoptGeometryJob {
  readonly id: number;
  readonly operation: 'meshoptGeometry';
  readonly options: MeshoptGeometryRequest;
  readonly controller: AbortController;
}
interface MeshoptGpuGeometryJob {
  readonly id: number;
  readonly operation: 'meshoptGpuGeometry';
  readonly options: MeshoptGpuGeometryRequest;
  readonly controller: AbortController;
}
interface MzttJob {
  readonly id: number;
  readonly operation: 'mzttTile';
  readonly options: MzttReadRequest;
  readonly controller: AbortController;
}
interface WeatherExchangeJob {
  readonly id: number;
  readonly operation: 'weatherExchange';
  readonly options: WeatherExchangeDecodeRequest;
  readonly controller: AbortController;
}
interface CloudAssetsJob {
  readonly id: number;
  readonly operation: 'cloudAssets';
  readonly options: CloudAssetsRequest;
  readonly controller: AbortController;
}
interface DecodeTextureJob {
  readonly id: number;
  readonly operation: 'decodeTexture';
  readonly options: DecodedTextureRequest;
  readonly controller: AbortController;
}
interface IndexJpegJob {
  readonly id: number;
  readonly operation: 'indexJpeg';
  readonly options: IndexedJpegBatchRequest;
  readonly controller: AbortController;
}
interface MznJob {
  readonly id: number;
  readonly operation: 'mzn';
  readonly options: MznStreamRequest;
  readonly controller: AbortController;
}
type Job =
  | MzttJob
  | WeatherExchangeJob
  | CloudAssetsJob
  | DecodeTextureJob
  | IndexJpegJob
  | MznJob
  | {
      readonly id: number;
      readonly operation: 'mzttFine';
      readonly options: MzttFineRequest;
      readonly controller: AbortController;
    }
  | MeshoptGpuGeometryJob
  | MeshoptGeometryJob
  | NativeStreamJob
  | NativeGeometryJob
  | NativeRootJob
  | FetchJob
  | CacheJob
  | ModelJob
  | EllipsoidJob
  | TerrainFillJob
  | TerrainRgbJob;
const imageFields = new Set(['request', 'bitmap']);

/** Resource Worker's bounded HTTP/image/cache/model execution endpoint, with one direct Scene-owned port. */
export class ResourceWorkerRuntime {
  private readonly _scope: ResourceWorkerHost;
  private _port: MessagePort | undefined;
  private _maximumInFlight: number = DEFAULT_RESOURCE_MAXIMUM_IN_FLIGHT;
  private _destroyed = false;
  private readonly _jobs = new Map<number, Job>();
  private _cache: CacheService | undefined;
  private readonly _tiles = new TileCache({
    revision: 'viewer-mztt-1',
    // Retain prepared roots and decoded fine geometry across nine-segment refinement without
    // evicting earlier tiles when the largest tile opens. Smaller scenes use only what they open.
    indexBytes: 128 * 1024 * 1024,
    resourceBytes: 128 * 1024 * 1024,
  });
  private readonly _mzttRoutes = new WeakMap<ArrayBuffer, NativeRootCatalog>();
  private readonly _terrainRgb = new TerrainRgbMeshLoader();
  private readonly _weatherExchange = new WeatherExchangeLoader();
  private readonly _cloudAssets = new CloudAssetsLoader();
  private readonly _mznAssets = new MznAssetStore();
  private readonly _nativePages: NativePageStore;
  private readonly _rigidBody: RigidBodySessionManager;

  /**
   * @param scope Actual Resource Worker close/reportError capability, fixed once at startup.
   */
  constructor(scope: ResourceWorkerHost, nativeMetadata: NativePageStoreOptions = {}) {
    this._nativePages = new NativePageStore(nativeMetadata);
    this._scope = scope;
    this._rigidBody = new RigidBodySessionManager((event) => this.sendRigidBodyEvent(event));
  }

  /**
   * Accept the one-time port transfer and acknowledge directly to Scene Worker.
   * @param value Startup message from the main thread.
   * @returns Nothing; the resource channel emits one ready acknowledgement.
   * @throws Error if the message is invalid or ownership is initialized twice.
   */
  initialize(value: unknown): void {
    const message = readResourceInitialize(value);
    if (this._port !== undefined || this._destroyed) {
      throw new Error('Resource Worker already owns a connection');
    }
    this._maximumInFlight = message.maximumInFlight ?? DEFAULT_RESOURCE_MAXIMUM_IN_FLIGHT;
    this._port = message.port;
    this._port.onmessage = this._onMessage;
    this._port.onmessageerror = this._onMessageError;
    this._port.postMessage({
      type: 'ready',
      version: RESOURCE_PROTOCOL_VERSION,
      maximumInFlight: this._maximumInFlight,
    });
    this._port.start();
  }

  /** Explicit native execution diagnostics, not a per-result/per-frame RPC. */
  get diagnostics() {
    return { inFlight: this._jobs.size, maximumInFlight: this._maximumInFlight, destroyed: this._destroyed };
  }
  /** Explicit native metadata lifetime inspection; not a frame-loop query or automatic notification. */
  get nativePageDiagnostics() {
    return this._nativePages.diagnostics;
  }
  /**
   * @returns No value; aborts actual native work before closing this owner, without fabricating completion.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const job of this._jobs.values()) {
      job.controller.abort();
    }
    this._cache?.destroy();
    this._cache = undefined;
    this._tiles.destroy();
    this._terrainRgb.destroy();
    this._weatherExchange.clear();
    this._mznAssets.clear();
    this._nativePages.destroy();
    this._rigidBody.destroy();
    if (this._port !== undefined) {
      this._port.onmessage = null;
      this._port.onmessageerror = null;
      this._port.close();
    }
    this._scope.close();
  }

  /**
   * @internal
   * @param event Committed cache facts from this native owner.
   * @returns No value; fatal native send errors close the existing channel.
   */
  sendCacheEvent(event: CacheNotification): void {
    if (this._destroyed) {
      return;
    }
    if (event.event === 'invalidated') {
      this._tiles.clear(event.sourceId);
    }
    try {
      this._port!.postMessage({ ...event, version: RESOURCE_PROTOCOL_VERSION });
    } catch (error) {
      this._fail(error);
    }
  }

  /**
   * @internal Transfer zero-copy rigid-body simulation results directly to Scene Worker.
   */
  sendRigidBodyEvent(event: RigidBodyEvent): void {
    if (this._destroyed || this._port === undefined) {
      return;
    }
    try {
      const transfer = collectRigidBodyEventTransferables(event);
      this._port.postMessage({ ...event, version: RESOURCE_PROTOCOL_VERSION }, transfer);
    } catch (error) {
      this._fail(error);
    }
  }

  /**
   * @private Admit only the fixed protocol and actual request fields at the receiving port boundary.
   */
  private readonly _onMessage = (event: MessageEvent<unknown>): void => {
    try {
      const command = readResourceCommand(event.data);
      if (command.type === 'destroy') {
        this.destroy();
        return;
      }
      if (this._destroyed) {
        return;
      }
      if (command.type === 'cacheNotice') {
        if (this._cache?.id === command.cacheId) {
          this._cache.notify(command);
        }
        return;
      }
      if (command.type === 'rigidBodyCommand') {
        this._rigidBody.handleCommand(command);
        return;
      }
      if (command.type === 'cancel') {
        this._jobs.get(command.id)?.controller.abort();
        return;
      }
      if (this._jobs.has(command.id)) {
        throw new TypeError('Duplicate active resource request id.');
      }
      if (this._jobs.size >= this._maximumInFlight) {
        this._postFailure(command.id, command.operation, {
          name: 'ResourceCapacityError',
          message: 'Resource Worker native request capacity is full.',
        });
        return;
      }
      const controller = new AbortController();
      let job: Job;
      try {
        if (command.operation === 'cache') {
          job = {
            id: command.id,
            operation: 'cache',
            command: readCacheCommand(command.options),
            controller,
          };
        } else if (command.operation === 'mzttTile') {
          job = {
            id: command.id,
            operation: 'mzttTile',
            options: readMzttRequest(command.options),
            controller,
          };
        } else if (command.operation === 'mzttFine') {
          job = {
            id: command.id,
            operation: 'mzttFine',
            options: readMzttFineRequest(command.options),
            controller,
          };
        } else if (command.operation === 'meshoptGpuGeometry') {
          job = {
            id: command.id,
            operation: 'meshoptGpuGeometry',
            options: readMeshoptGpuGeometryRequest(command.options),
            controller,
          };
        } else if (command.operation === 'meshoptGeometry') {
          job = {
            id: command.id,
            operation: 'meshoptGeometry',
            options: readMeshoptGeometryRequest(command.options),
            controller,
          };
        } else if (command.operation === 'nativeStream') {
          job = {
            id: command.id,
            operation: 'nativeStream',
            options: readNativeStreamRequest(command.options),
            controller,
          };
        } else if (command.operation === 'nativeGeometry') {
          job = {
            id: command.id,
            operation: 'nativeGeometry',
            options: readNativeGeometryRequest(command.options),
            controller,
          };
        } else if (command.operation === 'nativeRoot') {
          job = {
            id: command.id,
            operation: 'nativeRoot',
            options: readNativeRootRequest(command.options),
            controller,
          };
        } else if (command.operation === 'model') {
          job = {
            id: command.id,
            operation: 'model',
            options: readModelPreparationRequest(command.options),
            controller,
          };
        } else if (command.operation === 'ellipsoid') {
          job = {
            id: command.id,
            operation: 'ellipsoid',
            options: readEllipsoidTileRequest(command.options),
            controller,
          };
        } else if (command.operation === 'terrainRgb') {
          job = {
            id: command.id,
            operation: 'terrainRgb',
            options: readTerrainRgbPreparation(command.options),
            controller,
          };
        } else if (command.operation === 'terrainFill') {
          job = {
            id: command.id,
            operation: 'terrainFill',
            options: readTerrainFillRequest(command.options),
            controller,
          };
        } else if (command.operation === 'weatherExchange') {
          job = {
            id: command.id,
            operation: 'weatherExchange',
            options: readWeatherExchangeRequest(command.options),
            controller,
          };
        } else if (command.operation === 'cloudAssets') {
          job = {
            id: command.id,
            operation: 'cloudAssets',
            options: readCloudAssetsRequest(command.options),
            controller,
          };
        } else if (command.operation === 'decodeTexture') {
          job = {
            id: command.id,
            operation: 'decodeTexture',
            options: readDecodedTextureRequest(command.options),
            controller,
          };
        } else if (command.operation === 'indexJpeg') {
          job = {
            id: command.id,
            operation: 'indexJpeg',
            options: readIndexedJpegBatchRequest(command.options),
            controller,
          };
        } else if (command.operation === 'mzn') {
          job = {
            id: command.id,
            operation: 'mzn',
            options: readMznStreamRequest(command.options),
            controller,
          };
        } else {
          let request: FetchRequest;
          let bitmap: BitmapOptions | undefined;
          if (command.operation === 'image') {
            const options = captureResourceFields(command.options, imageFields, 'image work');
            request = readFetchRequest(options.request);
            bitmap = readBitmapOptions(options.bitmap);
            if (request.responseType !== 'blob' || request.includeResponseMetadata) {
              throw new TypeError('Image work must request a raw Blob.');
            }
          } else {
            request = readFetchRequest(command.options);
            bitmap = undefined;
          }
          if (request.signal !== undefined || request.responseType === 'document') {
            throw new TypeError('Signals and XML DOMs cannot cross the Resource Worker protocol.');
          }
          const body = request.body;
          if (
            body !== undefined &&
            body !== null &&
            typeof body !== 'string' &&
            !(body instanceof Blob) &&
            !(body instanceof ArrayBuffer) &&
            !ArrayBuffer.isView(body)
          ) {
            throw new TypeError('Resource request body is not clone-safe bytes.');
          }
          job = {
            id: command.id,
            operation: command.operation,
            request: { ...request, signal: controller.signal },
            bitmap,
            controller,
          };
        }
      } catch (error) {
        this._postFailure(command.id, command.operation, _failure(error));
        return;
      }
      this._jobs.set(job.id, job);
      void this._execute(job);
    } catch (error) {
      this._fail(error);
    }
  };
  /**
   * @private Native structured-clone failure closes the real connection and all its owned requests.
   */
  private readonly _onMessageError = (): void =>
    this._fail(new Error('Resource command message could not be decoded.'));
  /**
   * @private Native completion owns its controller slot, result transfer and any late image; cancelling a Promise alone does not free this work.
   */
  private async _execute(job: Job): Promise<void> {
    let value: unknown;
    let success = true;
    let error: ResourceFailure | undefined;
    let opaque = false;
    try {
      if (job.operation === 'mzttTile') {
        const policy = job.options.policyId;
        const binding = policy === undefined ? undefined : this._cache?.tileBinding(policy);
        value = await this._tiles.loadTile(job.options, binding);
      } else if (job.operation === 'mzttFine') {
        value = await this._openMzttGroup(job.options, job.controller.signal);
      } else if (job.operation === 'meshoptGpuGeometry') {
        value = await loadMeshoptGpuGeometry(job.options, job.controller.signal);
      } else if (job.operation === 'meshoptGeometry') {
        value = await loadMeshoptGeometry(job.options, job.controller.signal);
      } else if (job.operation === 'nativeStream') {
        value = await this._nativePages.execute(job.options, job.controller.signal);
      } else if (job.operation === 'nativeGeometry') {
        value = await loadNativeGeometry(job.options, job.controller.signal);
      } else if (job.operation === 'nativeRoot') {
        value = await loadNativeRoot(job.options, job.controller.signal);
      } else if (job.operation === 'terrainRgb') {
        value = await this._terrainRgb.prepare(job.options, job.controller.signal);
      } else if (job.operation === 'model') {
        value = await this._prepareModel(job);
      } else if (job.operation === 'ellipsoid') {
        value = createEllipsoidTerrainMesh(job.options);
      } else if (job.operation === 'terrainFill') {
        const mesh = createTerrainFillMesh(job.options);
        value = job.options.generateNormals
          ? { ...mesh, normals: createTerrainMeshNormals(mesh, job.options.ellipsoid) }
          : mesh;
      } else if (job.operation === 'cache') {
        const onProgress: FetchProgressCallback | undefined =
          job.command.action === 'request'
            ? (loadedBytes, totalBytes) => {
                if (!this._destroyed && !job.controller.signal.aborted) {
                  this._port?.postMessage({
                    type: 'progress',
                    version: RESOURCE_PROTOCOL_VERSION,
                    id: job.id,
                    loadedBytes,
                    totalBytes,
                  });
                }
              }
            : undefined;
        value = await this._executeCache(job, onProgress);
      } else if (job.operation === 'weatherExchange') {
        value = await this._weatherExchange.execute(job.options, job.controller.signal);
      } else if (job.operation === 'cloudAssets') {
        value = this._cloudAssets.execute(job.options, job.controller.signal);
      } else if (job.operation === 'decodeTexture') {
        let sourceBytes: ArrayBuffer;
        if (job.options.bytes !== undefined) {
          sourceBytes = job.options.bytes;
        } else {
          const req = readFetchRequest({ url: job.options.url!, responseType: 'arraybuffer' });
          const fetched = await executeFetchRequest({ ...req, signal: job.controller.signal });
          sourceBytes = fetched as ArrayBuffer;
        }
        value = await decodeTextureBytes(sourceBytes, {
          caps: job.options.caps,
          ...(job.options.usage === undefined ? {} : { usage: job.options.usage }),
          ...(job.options.srgbHint === undefined ? {} : { srgbHint: job.options.srgbHint }),
          ...(job.options.preferCompactBc1 === undefined
            ? {}
            : { preferCompactBc1: job.options.preferCompactBc1 }),
          ...(job.options.maxDecompressedBytes === undefined
            ? {}
            : { maxDecompressedBytes: job.options.maxDecompressedBytes }),
          signal: job.controller.signal,
        });
      } else if (job.operation === 'indexJpeg') {
        const buffers: readonly ArrayBuffer[] =
          job.options.bytesList !== undefined
            ? job.options.bytesList
            : await Promise.all(
                job.options.urls!.map(async (url) => {
                  const req = readFetchRequest({ url, responseType: 'arraybuffer' });
                  const fetched = await executeFetchRequest({ ...req, signal: job.controller.signal });
                  return fetched as ArrayBuffer;
                })
              );
        job.controller.signal.throwIfAborted();
        const mips = buffers.map((b) => indexJpegTexture(b));
        mips.sort((a, b) => b.width - a.width);
        value = { mips } satisfies IndexedJpegBatchResult;
      } else if (job.operation === 'mzn') {
        value = await this._mznAssets.execute(
          job.options,
          (sourceId) => {
            try {
              return this._cache !== undefined && !this._cache.closed
                ? this._cache.tileBinding(sourceId)
                : undefined;
            } catch {
              return undefined;
            }
          },
          job.controller.signal
        );
      } else {
        const onProgress: FetchProgressCallback | undefined =
          job.operation === 'fetch'
            ? (loadedBytes, totalBytes) => {
                if (!this._destroyed && !job.controller.signal.aborted) {
                  this._port?.postMessage({
                    type: 'progress',
                    version: RESOURCE_PROTOCOL_VERSION,
                    id: job.id,
                    loadedBytes,
                    totalBytes,
                  });
                }
              }
            : undefined;
        value = await executeFetchRequest(job.request, onProgress);
      }
      if (job.operation === 'image') {
        if (job.controller.signal.aborted || this._destroyed) {
          throw new DOMException('Resource operation was aborted.', 'AbortError');
        }
        // The encoded header is read here, where the Blob already lives, so per-tile opacity rides on the existing result message.
        const blob = value as Blob;
        opaque = isEncodedImageOpaque(
          new Uint8Array(await blob.slice(0, ENCODED_IMAGE_OPACITY_HEADER_BYTES).arrayBuffer())
        );
        value = await createImageBitmap(blob, job.bitmap!);
      }
    } catch (failure) {
      success = false;
      error = _failure(failure);
    }
    try {
      if (this._destroyed || job.controller.signal.aborted) {
        if (job.operation === 'mzttFine' && success) {
          this._nativePages.close(job.options.key);
          for (const row of job.options.additional ?? []) {
            this._nativePages.close(row.key);
          }
        }
        if (job.operation === 'image' && success) {
          (value as ImageBitmap).close();
        }
        if (this._destroyed) {
          return;
        }
        this._postFailure(job.id, job.operation, {
          name: 'AbortError',
          message: 'Resource operation was aborted.',
        });
        return;
      }
      if (!success) {
        this._postFailure(job.id, job.operation, error!);
        return;
      }
      const body =
        (job.operation === 'fetch' || job.operation === 'image') && job.request.includeResponseMetadata
          ? (value as ResponseMetadata).body
          : value;
      const stream =
        job.operation === 'nativeStream' || job.operation === 'mzttFine'
          ? (value as NativeStreamReply)
          : undefined;
      const transfer: Transferable[] =
        stream?.kind === 'preparedBlock'
          ? [stream.bytes]
          : stream?.kind === 'fracturePackage'
            ? collectFracturePackageTransferables(stream.package)
            : stream?.kind === 'featurePages'
              ? stream.pages.flatMap((page) => (page.bytes === undefined ? [] : [page.bytes]))
              : stream?.kind === 'featureBounds'
                ? [
                    ...(stream.bounds.featureBoundsWords === undefined
                      ? []
                      : [stream.bounds.featureBoundsWords.buffer]),
                    ...(stream.bounds.featureIds === undefined ? [] : [stream.bounds.featureIds.buffer]),
                    ...(stream.bounds.geomMaxHalfWords === undefined
                      ? []
                      : [stream.bounds.geomMaxHalfWords.buffer]),
                    ...(stream.bounds.nodeQuantHeader === undefined
                      ? []
                      : [stream.bounds.nodeQuantHeader.buffer]),
                    ...(stream.bounds.nodeCentroidWords === undefined
                      ? []
                      : [stream.bounds.nodeCentroidWords.buffer]),
                    ...(stream.bounds.refitLeafMetaWords === undefined
                      ? []
                      : [stream.bounds.refitLeafMetaWords.buffer]),
                    ...(stream.bounds.refitEdgeWords === undefined
                      ? []
                      : [stream.bounds.refitEdgeWords.buffer]),
                  ]
                : stream?.kind === 'preparedRoots'
                  ? stream.rows.flatMap(({ directory, root, topology, routing }) => {
                      const buffers = [directory, root.data.source, root.data.parameters.buffer];
                      if (topology !== undefined) {
                        buffers.push(topology.buffer);
                      }
                      if (routing !== undefined) {
                        buffers.push(routing.bytes.buffer);
                      }
                      return buffers;
                    })
                  : stream?.kind === 'preparedPages'
                    ? stream.rows.flatMap((row) =>
                        row.kind === 'page' ? [row.data.source, row.data.parameters.buffer] : []
                      )
                    : job.operation === 'meshoptGpuGeometry'
                      ? [
                          (value as MeshoptGpuGeometryData).positions,
                          (value as MeshoptGpuGeometryData).indices,
                        ]
                      : job.operation === 'meshoptGeometry'
                        ? [
                            (value as ModelGeometryData).positions.buffer,
                            (value as ModelGeometryData).indices.buffer,
                          ]
                        : stream?.kind === 'page'
                          ? [stream.data.source, stream.data.parameters.buffer]
                          : job.operation === 'nativeGeometry'
                            ? [
                                (value as NativeGeometryData).source,
                                (value as NativeGeometryData).parameters.buffer,
                              ]
                            : job.operation === 'nativeRoot'
                              ? [
                                  (value as NativeRootData).source,
                                  (value as NativeRootData).parameters.buffer,
                                ]
                              : job.operation === 'model'
                                ? _modelTransfers(value as ModelPreparationResult)
                                : job.operation === 'ellipsoid'
                                  ? _ellipsoidTransfers(value as EllipsoidTileData)
                                  : job.operation === 'terrainFill' || job.operation === 'terrainRgb'
                                    ? _fillTransfers(value as TerrainMeshData)
                                    : job.operation === 'weatherExchange'
                                      ? collectWeatherExchangeTransferables(value as WeatherExchangeEndpoint)
                                      : job.operation === 'cloudAssets'
                                        ? collectCloudAssetsTransferables(value as CloudAssetsResult)
                                        : job.operation === 'decodeTexture'
                                          ? collectDecodedTextureTransferables(value as DecodedTexturePayload)
                                          : job.operation === 'indexJpeg'
                                            ? collectIndexedJpegBatchTransferables(
                                                value as IndexedJpegBatchResult
                                              )
                                            : job.operation === 'mzn'
                                              ? collectMznStreamTransferables(value as MznStreamResult)
                                              : job.operation === 'image'
                                                ? [value as ImageBitmap]
                                                : body instanceof ArrayBuffer
                                                  ? [body]
                                                  : [];
      try {
        this._port!.postMessage(
          job.operation === 'image'
            ? {
                type: 'result',
                version: RESOURCE_PROTOCOL_VERSION,
                id: job.id,
                operation: job.operation,
                success: true,
                result: value,
                opaque,
              }
            : {
                type: 'result',
                version: RESOURCE_PROTOCOL_VERSION,
                id: job.id,
                operation: job.operation,
                success: true,
                result: value,
              },
          transfer
        );
      } catch (postError) {
        if (job.operation === 'image') {
          (value as ImageBitmap).close();
        }
        this._fail(postError);
      }
    } catch (postError) {
      this._fail(postError);
    } finally {
      this._jobs.delete(job.id);
    }
  }
  /**
   * @private Open one or more fine detail components sharing the tile bootstrap and route catalog.
   */
  private async _openMzttGroup(
    request: MzttFineRequest,
    signal: AbortSignal
  ): Promise<Extract<NativeStreamReply, { kind: 'preparedRoots' }>> {
    const { tile, catalog } = request;
    const binding = tile.policyId === undefined ? undefined : this._cache?.tileBinding(tile.policyId);
    const ready = await this._tiles.loadTile(tile, binding);
    signal.throwIfAborted();
    const {
      bytes,
      model,
      signal: catalogLifetime,
    } = await this._tiles.loadRouteCatalog(ready, catalog, binding);
    signal.throwIfAborted();
    catalogLifetime.throwIfAborted();
    let routes = this._mzttRoutes.get(bytes);
    if (routes === undefined) {
      routes = new NativeRootCatalog(bytes, new URL(catalog.url).origin, catalog.url);
      this._mzttRoutes.set(bytes, routes);
    }
    const words = new Uint32Array(ready.metadata);
    const fineBase = sectionWord(words, Slot.fineIndex);
    const entries: readonly MzttFineRow[] =
      request.additional !== undefined && request.additional.length > 0
        ? [{ row: request.row, key: request.key }, ...request.additional]
        : [{ row: request.row, key: request.key }];
    const openRow = async ({ row, key }: MzttFineRow) => {
      const directory = await this._tiles.loadFineIndex(ready, row, binding);
      signal.throwIfAborted();
      catalogLifetime.throwIfAborted();
      const ordinal = words[fineBase + row * 20 + 4]!;
      const geometry = ready.geometries[ordinal]!;
      if (geometry.kind !== 'native') {
        throw new Error('MZTT fine index must reference native geometry.');
      }
      return await this._nativePages.openMzttDetail(
        key,
        routes.read(ordinal),
        directory,
        geometry.data,
        signal,
        (range, identity, verify, page) =>
          this._tiles.readGeometryRange(range, identity, verify, binding, {
            model,
            signal: catalogLifetime,
            id: 'geometry/' + ordinal + '/' + page,
          })
      );
    };
    if (entries.length === 1) {
      return await openRow(entries[0]!);
    }
    const replies = await Promise.allSettled(entries.map(openRow));
    const failure = replies.find((reply) => reply.status === 'rejected');
    if (failure !== undefined) {
      for (const reply of replies) {
        if (reply.status === 'fulfilled') {
          this._nativePages.close(reply.value.key);
        }
      }
      throw failure.reason;
    }
    return {
      kind: 'preparedRoots',
      key: request.key,
      rows: replies.flatMap((reply) => (reply.status === 'fulfilled' ? reply.value.rows : [])),
    };
  }

  private _postFailure(id: number, operation: ResourceOperationKind, error: ResourceFailure): void {
    const transfer = error.response instanceof ArrayBuffer ? [error.response] : [];
    this._port!.postMessage(
      { type: 'result', version: RESOURCE_PROTOCOL_VERSION, id, operation, success: false, error },
      transfer
    );
  }
  /**
   * @private Keep CPU preparation finite and network-free. Missing external work returns to the Scene scheduler without a held native job or opaque native lease.
   */
  private async _prepareModel(job: ModelJob): Promise<ModelPreparationResult> {
    const source = await job.options.source.arrayBuffer();
    job.controller.signal.throwIfAborted();
    const parsed = GltfAsset.parse(source);
    const dependencies: ModelBufferDependency[] = [];
    const provided = job.options.buffers ?? [];
    for (const index of parsed.requiredBuffers) {
      const uri = parsed.bufferUris[index];
      if (uri !== undefined && !uri.startsWith('data:') && provided[index] === undefined) {
        dependencies.push({ index, uri });
      }
    }
    if (dependencies.length !== 0) {
      return { kind: 'dependencies', dependencies };
    }
    const buffers: (ArrayBuffer | undefined)[] = [];
    const decoded = new Map<Blob, ArrayBuffer>();
    for (const index of parsed.requiredBuffers) {
      const blob = provided[index];
      if (blob === undefined) {
        continue;
      }
      let bytes = decoded.get(blob);
      if (bytes === undefined) {
        bytes = await blob.arrayBuffer();
        job.controller.signal.throwIfAborted();
        decoded.set(blob, bytes);
      }
      buffers[index] = bytes;
    }
    return { kind: 'asset', asset: parsed.prepare(buffers) };
  }
  /**
   * @private Cache open/retirement is an explicit ownership transition; failed old initialization cannot clear a replacement service.
   */
  private async _executeCache(job: CacheJob, onProgress?: FetchProgressCallback): Promise<unknown> {
    const command = job.command;
    if (command.action === 'initialize') {
      if (this._cache !== undefined) {
        throw new Error('Resource channel already owns a cache connection.');
      }
      const cache = new CacheService(job.id, command.options, this);
      this._cache = cache;
      try {
        const stats = await cache.initialize();
        job.controller.signal.throwIfAborted();
        return { cacheId: cache.id, stats };
      } catch (error) {
        cache.destroy();
        if (this._cache === cache) {
          this._cache = undefined;
        }
        throw error;
      }
    }
    const cache = this._cache;
    if (cache === undefined || cache.id !== command.cacheId) {
      throw new Error('Resource cache connection is unknown or retired.');
    }
    if (command.action === 'destroy') {
      await cache.execute(job.id, command, job.controller);
      this._cache = undefined;
      this._tiles.clear();
      return undefined;
    }
    return await cache.execute(job.id, command, job.controller, onProgress);
  }
  /**
   * @private Preserve fatal connection failures before teardown; a failed fault post goes through the native Worker error channel.
   */
  private _fail(error: unknown): void {
    if (this._destroyed) {
      return;
    }
    try {
      this._port?.postMessage({ type: 'fault', version: RESOURCE_PROTOCOL_VERSION, error: _failure(error) });
    } catch (postError) {
      this._scope.reportError(postError);
    } finally {
      this.destroy();
    }
  }
}

/**
 * @private Capture only native error facts, never arbitrary callbacks, error prototypes or GPU ownership.
 */
function _failure(error: unknown): ResourceFailure {
  if (error instanceof ResourceRequestError) {
    return {
      name: error.name,
      message: error.message,
      ...(typeof error.stack === 'string' ? { stack: error.stack } : {}),
      ...(error.statusCode === undefined ? {} : { statusCode: error.statusCode }),
      ...(error.response === undefined ? {} : { response: error.response }),
      ...(error.responseHeaders === undefined ? {} : { responseHeaders: error.responseHeaders }),
    };
  }
  return error instanceof Error
    ? {
        name: error.name,
        message: error.message,
        ...(typeof error.stack === 'string' ? { stack: error.stack } : {}),
      }
    : { name: 'Error', message: String(error) };
}
/**
 * @private Transfer each prepared numeric allocation once even when mesh primitives share accessors; dependency metadata owns no buffers or GPU objects.
 */
function _modelTransfers(result: ModelPreparationResult): ArrayBuffer[] {
  if (result.kind !== 'asset') {
    return [];
  }
  const buffers = new Set<ArrayBuffer>();
  for (const geometry of result.asset.geometries) {
    buffers.add(geometry.positions.buffer);
    buffers.add(geometry.indices.buffer);
    if (geometry.featureIds) {
      buffers.add(geometry.featureIds.buffer);
    }
    for (const column of geometry.propertyTable?.columns ?? []) {
      buffers.add(column.values.buffer);
      if (column.offsets) {
        buffers.add(column.offsets.buffer);
      }
    }
  }
  for (const draw of result.asset.draws) {
    buffers.add(draw.matrix.buffer);
  }
  return [...buffers];
}
/**
 * @private Fill producer owns distinct channel allocations; transferring them retires its CPU result without another release RPC.
 */
function _fillTransfers(mesh: TerrainMeshData): ArrayBuffer[] {
  const buffers = [
    mesh.vertices.buffer,
    mesh.heights.buffer,
    mesh.indices.buffer,
    mesh.edges.west.buffer,
    mesh.edges.south.buffer,
    mesh.edges.east.buffer,
    mesh.edges.north.buffer,
  ];
  if (mesh.webMercatorT !== undefined) {
    buffers.push(mesh.webMercatorT.buffer);
  }
  if (mesh.normals !== undefined) {
    buffers.push(mesh.normals.buffer);
  }
  return buffers;
}
/**
 * @private Transfer owned final geometry/source channels; reusable double-position scratch stays with Resource Worker.
 */
function _ellipsoidTransfers(mesh: EllipsoidTileData): ArrayBuffer[] {
  return [mesh.vertices.buffer, mesh.heights.buffer, mesh.webMercatorT.buffer];
}
