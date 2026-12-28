import { BoundingSphere, Cartesian3, Matrix4 } from '@cesium/core';
import type { NormalizedFeatureTransformProgramOptions } from '../../../shared/protocol/FeatureTransformProgramProtocol.js';
import type { NormalizedModelExplodeOptions } from '../../../shared/protocol/ModelStyleProtocol.js';
import type { ModelCreateConfiguration, ModelSnapshot } from '../../../shared/protocol/ModelProtocol.js';
import type { ModelAssetData, ModelGeometryData } from '../../../shared/data/ModelAsset.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { UniformPageSlot } from '../../gpu/UniformPageSet.js';
import type { ResourceClient } from '../../resources/ResourceClient.js';
import type { ModelSourceLoader } from '../../resources/ModelSourceLoader.js';
import type { SceneResourceCache } from '../../resources/SceneResourceCache.js';
import { StaticModelProgram } from './StaticModelProgram.js';
import { ModelViewUniforms } from './ModelViewUniforms.js';
import type { SurfaceColorFormat } from '../../pipeline/contracts/SurfaceColor.js';
import type { TemporalGeometry, TemporalIndexedDraw } from '../temporalReconstruction/TemporalGeometry.js';
import { rigidTemporalMaterialPolicy } from '../../../shared/materials/TemporalMaterialPolicy.js';
import { readFetchOperation } from '../../../shared/data/ResourceRequest.js';
import {
  DEFAULT_TRANSIENT_RETRY_ATTEMPTS,
  DEFAULT_TRANSIENT_RETRY_POLICY,
  isTransientRequestError,
  sleepWithAbort,
  transientRetryDelayMs,
} from '../../../shared/data/RequestRetryPolicy.js';
import { NaniteUnifiedRuntime } from '../virtualGeometry/unified/NaniteUnifiedRuntime.js';
import { GltfPbrModelRuntime } from './GltfPbrModelRuntime.js';
import { parseGltfPbrAsset, unpackGltfPbrContainer } from '../../../shared/data/GltfPbrAsset.js';
import {
  buildCompactNanitePbrModel,
  unpackGltfContainer,
  type BuiltNanitePbrModel,
} from '../virtualGeometry/unified/textures/NanitePbrMeshBuilder.js';
import {
  readNanitePbrTextureManifest,
  type NanitePbrTextureManifest,
} from '../../../shared/nanite/NanitePbrMaterial.js';
import { parseMznRootBin } from '../../../shared/nanite/MznFormat.js';
import type { MznOpenAssetResult } from '../../../shared/nanite/MznProtocol.js';
import type { CacheBinding } from '../../resources/CacheByteClient.js';
import { encodePositionHighLow } from '../../gpu/coordinates/encodePositionHighLow.js';
import type { GltfStyleController } from './GltfStyleController.js';
import type { GltfFeatureTransformPass } from './GltfFeatureTransformPass.js';
import type { OutlineGroupRegistry } from './OutlineGroupRegistry.js';
import {
  GLTF_TO_LOCAL,
  createModelSnapshot,
  type GltfPbrInstance,
  type ModelDraw,
  type ModelInstance,
  type ModelPlacement,
  type NanitePbrInstance,
  type TemporalPreparation,
} from './ModelCollectionTypes.js';

/** Narrow host bridge from ModelCollection to ModelLoaderCoordinator (zero cycles). */
export interface ModelLoaderHost {
  readonly owner: object;
  readonly closed: boolean;
  readonly backend: WebGPUBackend;
  readonly resources: ResourceClient;
  readonly sources: ModelSourceLoader;
  readonly cache: SceneResourceCache | undefined;
  readonly instances: ReadonlyMap<number, ModelInstance>;
  readonly gltfStyles: GltfStyleController;
  readonly gltfTransformPass: GltfFeatureTransformPass | undefined;
  readonly outlineGroups: OutlineGroupRegistry;
  readonly temporalOwners: ReadonlySet<TemporalGeometry>;
  readonly colorFormat: SurfaceColorFormat;
  readonly colorScale: number;
  readonly hdrRequested: boolean;
  readonly temporal: TemporalGeometry | undefined;
  readonly customProgramOptions: NormalizedFeatureTransformProgramOptions | undefined;
  readonly explodeOptions: NormalizedModelExplodeOptions | undefined;
  readonly explodeOriginEcef: readonly [number, number, number];
  readonly explodeUpEcef: readonly [number, number, number];
  readonly explodeLayerScale: number;
  program: StaticModelProgram | undefined;
  programPromise: Promise<StaticModelProgram> | undefined;
  viewUniforms: ModelViewUniforms | undefined;
  viewPromise: Promise<ModelViewUniforms> | undefined;
  unified: NaniteUnifiedRuntime | undefined;
  unifiedPreparing: Promise<NaniteUnifiedRuntime> | undefined;
  gltfPbrRuntime: GltfPbrModelRuntime | undefined;
  gltfPbrRuntimePreparing: Promise<GltfPbrModelRuntime> | undefined;
  notify(snapshot: ModelSnapshot): void;
  onUnifiedRasterReady(prepareGlass: (targetFormat?: GPUTextureFormat) => Promise<void>): void;
  clearUnifiedRasterReady(): void;
  ensureGlassOit(withUnifiedGlass: boolean): Promise<void>;
  ensureGlassOitForPbr(targetFormat: GPUTextureFormat): Promise<import('../../gpu/shaders/BindGroupLayoutCache.js').BindGroupLayoutRecord | undefined>;
  registerGeometryWork(): void;
  bumpDrawsRevision(): void;
  markGltfStyleMutated(): void;
  clearCommands(): void;
  computeExplodeFrame(): void;
  refreshExplodeFrame(): void;
  syncUnifiedCustomProgram(runtime: NaniteUnifiedRuntime): Promise<void>;
  replayPendingStyleOps(entry: ModelInstance): Promise<void>;
  syncGltfTransforms(entry: ModelInstance, updateManual?: boolean): Promise<void>;
}

/**
 * Owns asynchronous glTF and unified MZTT Nanite loading, GPU buffer uploads, draw/temporal
 * preparation, transform placement, MZTT residency refresh/retirement, and resource release.
 */
export class ModelLoaderCoordinator {
  private readonly _nanitePbrMeshCache = new Map<
    string,
    { readonly cacheId: string | undefined; readonly model: BuiltNanitePbrModel }
  >();
  private _unsubscribeCacheInvalidated: (() => void) | undefined;

  constructor(private readonly _host: ModelLoaderHost) {
    this._unsubscribeCacheInvalidated = _host.cache?.invalidated?.addEventListener((id) => {
      this.clearNanitePbrMeshCache(id);
    });
  }

  /** Evict cached parsed Nanite PBR meshes (all entries when `cacheId` is omitted). */
  clearNanitePbrMeshCache(cacheId?: string): void {
    if (cacheId === undefined) {
      this._nanitePbrMeshCache.clear();
      return;
    }
    for (const [key, entry] of this._nanitePbrMeshCache) {
      if (entry.cacheId === cacheId) {
        this._nanitePbrMeshCache.delete(key);
      }
    }
  }

  /** Unsubscribe cache listeners and release retained parsed mesh caches on collection teardown. */
  destroy(): void {
    this._unsubscribeCacheInvalidated?.();
    this._unsubscribeCacheInvalidated = undefined;
    this._nanitePbrMeshCache.clear();
  }

  /**
   * Load a unified `MZN v1` streaming model or clusterized glTF/GLB PBR asset into
   * `NaniteUnifiedRuntime` with optional progressive PBR/SVT/NTC textures or `MZFT v3` BIM sidecar.
   */
  async loadNanitePbr(entry: ModelInstance, owner: NanitePbrInstance): Promise<void> {
    const host = this._host;
    const { source, type } = entry.configuration;
    const nanitePbr = type === 'mzn' ? (entry.configuration.mzn ?? {}) : entry.configuration.nanitePbr;
    const signal = owner.controller.signal;
    const cacheBinding: CacheBinding | undefined =
      source.cache !== undefined && host.cache !== undefined ? host.cache.binding(source.cache) : undefined;

    const fetchBuffer = async (url: string): Promise<ArrayBuffer> => {
      if (cacheBinding !== undefined) {
        let blob!: Blob;
        for (let attempt = 0; ; attempt++) {
          try {
            const op = cacheBinding.requestOperation({ url, signal }, 5);
            blob = await op.promise;
            break;
          } catch (error) {
            if (
              attempt >= DEFAULT_TRANSIENT_RETRY_ATTEMPTS ||
              signal.aborted ||
              !isTransientRequestError(error)
            ) {
              throw error;
            }
            if (!(await sleepWithAbort(transientRetryDelayMs(attempt), signal))) {
              throw error;
            }
          }
        }
        try {
          const buf = await blob.arrayBuffer();
          cacheBinding.accept(blob);
          return buf;
        } catch (error) {
          cacheBinding.reject(blob);
          throw error;
        } finally {
          cacheBinding.release(blob);
        }
      }
      const op = host.resources.fetch(
        {
          url,
          responseType: 'arraybuffer',
          signal,
          retryAttempts: DEFAULT_TRANSIENT_RETRY_POLICY.retryAttempts,
          retryCallback: DEFAULT_TRANSIENT_RETRY_POLICY.retryCallback,
        },
        5
      );
      const res = (await op.promise) as ArrayBuffer | Blob | { readonly blob: Blob };
      if (res instanceof ArrayBuffer) {
        return res;
      }
      const blob = res instanceof Blob ? res : res.blob;
      return await blob.arrayBuffer();
    };

    try {
      // Overlap NaniteUnifiedRuntime GPU pipeline initialization with glTF/manifest network fetches!
      const isHdr = host.colorFormat !== 'presentation' || host.hdrRequested;
      const hasTemporal = host.temporal !== undefined || host.temporalOwners.size > 0;
      const initialResolveVariant: 0 | 1 | 2 = isHdr ? (hasTemporal ? 2 : 1) : 0;
      const runtimePromise: Promise<NaniteUnifiedRuntime> =
        host.unified !== undefined
          ? Promise.resolve(host.unified)
          : (host.unifiedPreparing ??= NaniteUnifiedRuntime.create(
              host.backend,
              host.resources,
              host.outlineGroups,
              {
                onRasterReady: (prepareGlass) => host.onUnifiedRasterReady(prepareGlass),
                initialResolveVariant,
              }
            )
              .then((rt) => {
                host.clearUnifiedRasterReady();
                host.unified = rt;
                return rt;
              })
              .catch((error) => {
                host.clearUnifiedRasterReady();
                host.unifiedPreparing = undefined;
                throw error;
              }));

      const resolvedUrl = host.resources.resolveRequest(readFetchOperation({ url: source.url }).request).url;
      const manifestPromise: Promise<NanitePbrTextureManifest | undefined> =
        nanitePbr?.textureManifestUrl !== undefined
          ? (async () => {
              const manifestUrl = host.resources.resolveRequest(
                readFetchOperation({ url: nanitePbr.textureManifestUrl! }).request
              ).url;
              const manifestBytes = await fetchBuffer(manifestUrl);
              signal.throwIfAborted();
              const manifestJson: unknown = JSON.parse(
                new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)
              );
              return readNanitePbrTextureManifest(manifestJson, manifestUrl);
            })()
          : Promise.resolve(undefined);

      // Unified MZN v1 multi-level streaming geometry path: Resource Worker opens manifest + root.bin
      // (with OPFS cache reuse), verifies CRC-32 + MZDR, and pre-packs all Page 0 coarse roots off-thread.
      const mznManifestUrl =
        type === 'mzn'
          ? resolvedUrl
          : nanitePbr?.geometryStreamUrl !== undefined
            ? host.resources.resolveRequest(readFetchOperation({ url: nanitePbr.geometryStreamUrl }).request)
                .url
            : undefined;
      if (mznManifestUrl !== undefined) {
        const [openRes, resolvedManifest] = await Promise.all([
          host.resources.mzn(
            {
              action: 'openAsset',
              manifestUrl: mznManifestUrl,
              ...(source.cache === undefined ? {} : { cacheSourceId: source.cache }),
              ...(nanitePbr?.coalesceTargetBytes === undefined
                ? {}
                : { coalesceTargetBytes: nanitePbr.coalesceTargetBytes }),
            },
            signal,
            5
          ).promise as Promise<MznOpenAssetResult>,
          manifestPromise,
        ]);
        signal.throwIfAborted();
        if (host.instances.get(entry.id) !== entry) {
          void host.resources
            .mzn({ action: 'closeAsset', assetId: openRes.assetId })
            .promise.catch(() => undefined);
          return;
        }

        // Zero-copy TypedArray view parsing over rootBuffer (CRC-32 already verified in Resource Worker).
        const parsedRoot = parseMznRootBin(openRes.rootBuffer, false);
        const hasGlass =
          parsedRoot.meshes.some((m) => m.blend) ||
          openRes.manifest.materials.some((m) => m.alphaMode === 'BLEND');
        // Overlap NativeGlassOit and NaniteRasterPass.prepareGlass() with NaniteUnifiedRuntime.create().
        const glassPromise = hasGlass ? host.ensureGlassOit(true) : undefined;

        const [runtime] = await Promise.all([runtimePromise, glassPromise]);
        signal.throwIfAborted();
        if (host.instances.get(entry.id) !== entry) {
          void host.resources
            .mzn({ action: 'closeAsset', assetId: openRes.assetId })
            .promise.catch(() => undefined);
          return;
        }
        runtime.setColorScale(host.colorScale);

        const baseMatrix = Matrix4.fromArray(entry.configuration.modelMatrix as number[]);
        Matrix4.multiplyByUniformScale(baseMatrix, entry.configuration.scale, baseMatrix);
        if (openRes.manifest.coordinateSystem.upAxis === 'Y') {
          Matrix4.multiply(baseMatrix, GLTF_TO_LOCAL, baseMatrix);
        }

        const mounted = await runtime.mountMznModel({
          modelId: entry.id,
          assetId: openRes.assetId,
          manifestUrl: mznManifestUrl,
          mznManifest: openRes.manifest,
          parsedRoot,
          rootPages: openRes.rootPages,
          baseMatrix,
          descriptor: nanitePbr ?? {},
          ...(resolvedManifest === undefined ? {} : { manifest: resolvedManifest }),
          ...(cacheBinding === undefined ? {} : { cacheBinding }),
          visible: entry.configuration.show,
        });
        if (signal.aborted || host.instances.get(entry.id) !== entry) {
          mounted.destroy();
          return;
        }
        owner.mounted = mounted;
        entry.bounds = mounted.bounds;
        host.refreshExplodeFrame();
        if (host.customProgramOptions !== undefined) {
          await host.syncUnifiedCustomProgram(runtime);
        }
        await host.replayPendingStyleOps(entry);
        if (runtime.hasGlass) {
          await host.ensureGlassOit(true);
        }
        if (signal.aborted || host.instances.get(entry.id) !== entry) {
          return;
        }
        host.registerGeometryWork();
        host.bumpDrawsRevision();
        entry.status = 'ready';
        entry.revision++;
        host.notify(createModelSnapshot(entry));
        return;
      }

      const meshCacheKey = `${source.cache ?? ''}::${resolvedUrl}`;
      const cachedMesh = this._nanitePbrMeshCache.get(meshCacheKey);
      let built: BuiltNanitePbrModel;
      let manifest: NanitePbrTextureManifest | undefined;
      if (cachedMesh !== undefined) {
        // Refresh insertion order to preserve genuine LRU semantics.
        this._nanitePbrMeshCache.delete(meshCacheKey);
        this._nanitePbrMeshCache.set(meshCacheKey, cachedMesh);
        built = cachedMesh.model;
        manifest = await manifestPromise;
        signal.throwIfAborted();
      } else {
        const gltfBytes = await fetchBuffer(resolvedUrl);
        signal.throwIfAborted();

        const { json, bin, externalBufferUris } = unpackGltfContainer(gltfBytes);
        const [resolvedBuffers, resolvedManifest] = await Promise.all([
          Promise.all(
            externalBufferUris.map(async (uri, i) => {
              if (uri === undefined) {
                if (bin === undefined) {
                  throw new Error(`glTF buffer ${i} missing URI and GLB BIN chunk.`);
                }
                return bin;
              }
              const bufUrl = new URL(uri, resolvedUrl).href;
              const bytes = await fetchBuffer(bufUrl);
              signal.throwIfAborted();
              return new Uint8Array(bytes);
            })
          ),
          manifestPromise,
        ]);
        signal.throwIfAborted();

        built = buildCompactNanitePbrModel(json, resolvedBuffers, resolvedUrl);
        manifest = resolvedManifest;
        if (this._nanitePbrMeshCache.size >= 4) {
          const oldestKey = this._nanitePbrMeshCache.keys().next().value;
          if (oldestKey !== undefined) {
            this._nanitePbrMeshCache.delete(oldestKey);
          }
        }
        this._nanitePbrMeshCache.set(meshCacheKey, { cacheId: source.cache, model: built });
      }
      signal.throwIfAborted();
      if (host.instances.get(entry.id) !== entry) {
        return;
      }

      const runtime = await runtimePromise;
      signal.throwIfAborted();
      if (host.instances.get(entry.id) !== entry) {
        return;
      }
      runtime.setColorScale(host.colorScale);

      const hasGlass = built.primitives.some((p) => p.material.translucent);
      if (hasGlass) {
        await host.ensureGlassOit(true);
        signal.throwIfAborted();
      }

      const baseMatrix = Matrix4.fromArray(entry.configuration.modelMatrix as number[]);
      Matrix4.multiplyByUniformScale(baseMatrix, entry.configuration.scale, baseMatrix);
      Matrix4.multiply(baseMatrix, GLTF_TO_LOCAL, baseMatrix);

      const mounted = await runtime.mountPbrModel({
        modelId: entry.id,
        model: built,
        baseMatrix,
        descriptor: nanitePbr ?? {},
        ...(manifest === undefined ? {} : { manifest }),
        ...(cacheBinding === undefined ? {} : { cacheBinding }),
        visible: entry.configuration.show,
      });
      if (signal.aborted || host.instances.get(entry.id) !== entry) {
        mounted.destroy();
        return;
      }
      owner.mounted = mounted;
      entry.bounds = mounted.bounds;
      host.registerGeometryWork();
      host.bumpDrawsRevision();
      entry.status = 'ready';
      entry.revision++;
      host.notify(createModelSnapshot(entry));
    } catch (error) {
      if (!signal.aborted && host.instances.get(entry.id) === entry) {
        this.fail(entry, error);
      }
    }
  }

  async retireNanitePbr(owner: NanitePbrInstance): Promise<void> {
    owner.controller.abort();
    owner.mounted?.destroy();
    owner.mounted = undefined;
    await owner.work?.catch(() => undefined);
  }

  /**
   * Load an ordinary textured PBR glTF/GLB model through GltfPbrModelRuntime (no Nanite VisBuffer),
   * supporting WebP/JPG/PNG, DDS/DDS+Zstd, KTX2 Raw/BasisU, NV NTC (decode & sample), and jpeg_textures.
   */
  async loadGltfPbr(entry: ModelInstance, owner: GltfPbrInstance): Promise<void> {
    const host = this._host;
    const { source, gltfPbr } = entry.configuration;
    const signal = owner.controller.signal;
    const cacheBinding: CacheBinding | undefined =
      source.cache !== undefined && host.cache !== undefined ? host.cache.binding(source.cache) : undefined;

    const fetchBuffer = async (url: string): Promise<ArrayBuffer> => {
      if (cacheBinding !== undefined) {
        const op = cacheBinding.requestOperation({ url, signal }, 5);
        const blob = await op.promise;
        try {
          const buf = await blob.arrayBuffer();
          cacheBinding.accept(blob);
          return buf;
        } catch (error) {
          cacheBinding.reject(blob);
          throw error;
        } finally {
          cacheBinding.release(blob);
        }
      }
      const op = host.resources.fetch({ url, responseType: 'arraybuffer', signal }, 5);
      const res = (await op.promise) as ArrayBuffer | Blob | { readonly blob: Blob };
      if (res instanceof ArrayBuffer) {
        return res;
      }
      const blob = res instanceof Blob ? res : res.blob;
      return blob.arrayBuffer();
    };

    try {
      const runtimePromise: Promise<GltfPbrModelRuntime> =
        host.gltfPbrRuntime !== undefined
          ? Promise.resolve(host.gltfPbrRuntime)
          : (host.gltfPbrRuntimePreparing ??= GltfPbrModelRuntime.create(host.backend, host.resources)
              .then((rt) => {
                host.gltfPbrRuntime = rt;
                return rt;
              })
              .catch((err) => {
                host.gltfPbrRuntimePreparing = undefined;
                throw err;
              }));

      const resolvedUrl = host.resources.resolveRequest(readFetchOperation({ url: source.url }).request).url;
      const [runtime, glbBytes] = await Promise.all([runtimePromise, fetchBuffer(resolvedUrl)]);
      signal.throwIfAborted();

      const container = unpackGltfPbrContainer(glbBytes);
      const externalBuffers: (ArrayBuffer | undefined)[] = await Promise.all(
        container.externalBufferUris.map(async (uri) => {
          if (uri === undefined || uri.startsWith('data:')) {
            return undefined;
          }
          return fetchBuffer(new URL(uri, resolvedUrl).href);
        })
      );
      signal.throwIfAborted();

      const prepared = parseGltfPbrAsset(container, externalBuffers);
      const wantTemporal = host.temporal !== undefined || host.temporalOwners.size > 0;
      const wantHdr = host.hdrRequested || host.colorFormat === 'hdr';
      const activeFormat: GPUTextureFormat = wantHdr ? 'rgba16float' : host.backend.format;
      const hasTranslucentPbr = prepared.materials.some((m) => m.translucent);
      const [oitCollectLayout] = await Promise.all([
        hasTranslucentPbr ? host.ensureGlassOitForPbr(activeFormat) : Promise.resolve(undefined),
        runtime.prepareColorFormat(activeFormat, wantTemporal),
        host.backend.prepareOcclusion(),
      ]);
      signal.throwIfAborted();

      const mounted = await runtime.mountModel({
        modelId: entry.id,
        baseUrl: resolvedUrl,
        prepared,
        descriptor: gltfPbr ?? {},
        modelMatrix: entry.configuration.modelMatrix,
        scale: entry.configuration.scale,
        show: entry.configuration.show,
        cacheBinding,
        signal,
      });
      if (hasTranslucentPbr && oitCollectLayout !== undefined && !signal.aborted) {
        await runtime.prepareGlass(activeFormat, oitCollectLayout);
      }
      if (signal.aborted || host.instances.get(entry.id) !== entry) {
        mounted.destroy();
        return;
      }
      owner.mounted = mounted;
      entry.bounds = mounted.bounds;
      host.registerGeometryWork();
      host.bumpDrawsRevision();
      entry.status = 'ready';
      entry.revision++;
      host.notify(createModelSnapshot(entry));
    } catch (error) {
      if (!signal.aborted && host.instances.get(entry.id) === entry) {
        this.fail(entry, error);
      }
    }
  }

  async retireGltfPbr(owner: GltfPbrInstance): Promise<void> {
    owner.controller.abort();
    owner.mounted?.destroy();
    owner.mounted = undefined;
    await owner.work?.catch(() => undefined);
  }

  /** Fetch/CPU preparation are real resource jobs; each async return can cross explicit cancellation or Scene teardown. */
  async loadGltf(entry: ModelInstance): Promise<void> {
    const host = this._host;
    try {
      const { cache: policyId, cacheKey, httpCache, ...transport } = entry.configuration.source;
      const cache =
        policyId === undefined || host.cache === undefined
          ? undefined
          : { binding: host.cache.binding(policyId), cacheKey };
      const operation = host.sources.load(
        httpCache === undefined ? transport : { ...transport, cache: httpCache },
        undefined,
        cache
      );
      entry.current = operation;
      const asset = await operation.promise;
      if (host.instances.get(entry.id) !== entry) {
        return;
      }
      const program = await this._getProgram();
      if (host.instances.get(entry.id) !== entry) {
        return;
      }
      for (const geometry of asset.geometries) {
        await this._uploadGeometry(entry, geometry);
        if (host.instances.get(entry.id) !== entry) {
          return;
        }
      }
      await this._prepareDraws(entry, asset, program);
      if (host.instances.get(entry.id) !== entry) {
        return;
      }
      await host.backend.prepareOcclusion();
      if (host.instances.get(entry.id) !== entry) {
        return;
      }
      const n = entry.draws.length;
      if (n > 0) {
        const rows = new Float32Array(n * 8);
        const postRows = new Float32Array(n * 8);
        const words = new Uint32Array(rows.buffer);
        const postWords = new Uint32Array(postRows.buffer);
        const bounds = host.backend.createBufferResource({
          label: 'glTF primitive main screen bounds',
          size: rows.byteLength,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        entry.buffers.push(bounds);
        const postBounds = host.backend.createBufferResource({
          label: 'glTF primitive post screen bounds',
          size: postRows.byteLength,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        entry.buffers.push(postBounds);
        const args = host.backend.createBufferResource({
          label: 'glTF primitive two-pass indirect',
          size: n * 40,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC,
        });
        entry.buffers.push(args);
        entry.primitiveBatch = { bounds, postBounds, args, rows, postRows };
        for (let i = 0; i < n; i++) {
          const draw = entry.draws[i]!;
          const cmd = draw.command;
          const occ = {
            sphere: new BoundingSphere(),
            indirect: { buffer: args, offset: i * 20 },
            postIndirect: { buffer: args, offset: (n + i) * 20 },
          };
          draw.primitiveOcclusion = occ;
          cmd.primitiveOcclusion = occ;
          words[i * 8 + 5] = cmd.indexCount;
          postWords[i * 8 + 5] = cmd.indexCount;
        }
        host.registerGeometryWork();
      }
      this.placeGltf(entry, entry.configuration);
      const depth = host.resources.schedulePreparation({
        execute: () => host.backend.prepareIndexedDepth(host.owner),
      });
      entry.current = depth;
      await depth.promise;
      if (host.instances.get(entry.id) !== entry) {
        return;
      }
      entry.current = undefined;
      host.bumpDrawsRevision();
      entry.status = 'ready';
      host.refreshExplodeFrame();
      await host.replayPendingStyleOps(entry);
      if (host.instances.get(entry.id) !== entry) {
        return;
      }
      if (host.explodeOptions?.enabled || host.customProgramOptions?.enabled) {
        host.markGltfStyleMutated();
        await host.syncGltfTransforms(entry);
        if (host.instances.get(entry.id) !== entry) {
          return;
        }
      }
      entry.revision++;
      host.notify(createModelSnapshot(entry));
    } catch (error) {
      if (host.instances.get(entry.id) !== entry) {
        return;
      }
      entry.current = undefined;
      this.releaseGltf(entry);
      this.fail(entry, error);
    }
  }

  fail(entry: ModelInstance, error: unknown): void {
    entry.status = 'failed';
    entry.revision++;
    entry.error = Object.freeze({
      name: error instanceof Error ? error.name : 'Error',
      message: error instanceof Error ? error.message : String(error),
    });
    this._host.notify(createModelSnapshot(entry));
  }

  private async _getProgram(): Promise<StaticModelProgram> {
    const host = this._host;
    const loading = (host.viewPromise ??= ModelViewUniforms.create(host.backend));
    const view = await loading;
    // Last-model removal can revoke this pending View while its native preparation is still awaiting.
    if (host.closed || host.viewPromise !== loading) {
      view.destroy();
      throw new Error('Model View retired during preparation.');
    }
    host.viewUniforms = view;
    if (host.programPromise === undefined) {
      host.programPromise = this._createProgram(view);
    }
    return host.programPromise;
  }

  private async _createProgram(view: ModelViewUniforms): Promise<StaticModelProgram> {
    const host = this._host;
    const program = await StaticModelProgram.create(host.backend, false, view.layout);
    if (host.closed) {
      program.destroy();
      throw new Error('Model collection was destroyed during program preparation.');
    }
    host.program = program;
    await program.prepareColorFormat(host.hdrRequested ? 'hdr' : host.colorFormat);
    if (host.closed) {
      throw new Error('Model collection was destroyed during color preparation.');
    }
    return program;
  }

  /** Native mapped storage is copied in bounded 256 KiB jobs; six-byte uint16 triangle indices get eight-byte native allocation. */
  private async _uploadGeometry(entry: ModelInstance, data: ModelGeometryData): Promise<void> {
    const host = this._host;
    let positions!: GPUBuffer;
    let indices!: GPUBuffer;
    const allocation = host.resources.schedulePreparation({
      execute: () => {
        positions = host.backend.createBufferResource({
          size: Math.ceil(data.positions.byteLength / 4) * 4,
          usage: GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE,
          mappedAtCreation: true,
        });
        entry.buffers.push(positions);
        indices = host.backend.createBufferResource({
          size: Math.ceil(data.indices.byteLength / 4) * 4,
          usage: GPUBufferUsage.INDEX,
          mappedAtCreation: true,
        });
        entry.buffers.push(indices);
      },
    });
    entry.current = allocation;
    await allocation.promise;
    if (host.instances.get(entry.id) !== entry) {
      return;
    }
    for (const [buffer, source] of [
      [positions, data.positions],
      [indices, data.indices],
    ] as const) {
      const destination = new Uint8Array(buffer.getMappedRange());
      const bytes = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
      for (let offset = 0; offset < bytes.length; offset += 256 * 1024) {
        const start = offset;
        const end = Math.min(offset + 256 * 1024, bytes.length);
        const copy = host.resources.schedulePreparation({
          execute: () => destination.set(bytes.subarray(start, end), start),
        });
        entry.current = copy;
        await copy.promise;
        if (host.instances.get(entry.id) !== entry) {
          return;
        }
      }
      buffer.unmap();
    }
    entry.geometry.push({
      propertyTable: data.propertyTable,
      featureIds: data.featureIds,
      cpuPositions: data.positions,
      cpuIndices: data.indices,
      vertexCount: Math.floor(data.positions.length / 3),
      positions,
      indices,
      indexFormat: data.indices instanceof Uint16Array ? 'uint16' : 'uint32',
      indexCount: data.indices.length,
      bounds: BoundingSphere.fromCornerPoints(
        new Cartesian3(...data.minimum),
        new Cartesian3(...data.maximum)
      ),
    });
  }

  /** Each draw acquires stable numeric storage once. A cancelled await releases its late binding instead of publishing it. */
  private async _prepareDraws(
    entry: ModelInstance,
    asset: ModelAssetData,
    program: StaticModelProgram
  ): Promise<void> {
    const host = this._host;
    const view = host.viewUniforms!;
    entry.viewUniforms = view;
    const allocation = host.resources.schedulePreparation({
      execute: () => {
        entry.pages = host.backend.createUniformPageSet({
          blockSize: 48,
          pageSlots: Math.max(1, asset.draws.length),
          label: 'static model uniforms',
        });
      },
    });
    entry.current = allocation;
    await allocation.promise;
    if (host.instances.get(entry.id) !== entry) {
      return;
    }
    for (const data of asset.draws) {
      let slot!: UniformPageSlot;
      let projectionSlot!: UniformPageSlot;
      const allocateSlot = host.resources.schedulePreparation({
        execute: () => {
          slot = entry.pages!.allocate();
          projectionSlot = view.modelPages.allocate();
          entry.viewSlots.push(projectionSlot);
        },
      });
      entry.current = allocateSlot;
      await allocateSlot.promise;
      if (host.instances.get(entry.id) !== entry) {
        return;
      }
      const values = {
        anchorHigh: [0, 0, 0, 0],
        anchorLow: [0, 0, 0, 0],
        color: [
          data.color[0] * host.colorScale,
          data.color[1] * host.colorScale,
          data.color[2] * host.colorScale,
          data.color[3],
        ],
      };
      const geometry = entry.geometry[data.geometry]!;
      const uniformRevision = { value: 0 };
      const projectionValues = { mvp: new Float64Array(16) };
      const projectionRevision = { value: 0 };
      const bindings = await program.bindings.prepare({
        uniforms: {
          model: { pages: entry.pages, slot, values, revision: uniformRevision },
          modelProjection: {
            pages: view.modelPages,
            slot: projectionSlot,
            values: projectionValues,
            revision: projectionRevision,
          },
        },
      });
      if (host.instances.get(entry.id) !== entry) {
        program.bindings.release(bindings);
        return;
      }
      // Native material preparation may cross a real surface/storage adoption.
      // Refresh the retained vector at publication without replacing its identity.
      for (let channel = 0; channel < 3; channel++) {
        values.color[channel] = data.color[channel]! * host.colorScale;
      }
      const draw: ModelDraw = {
        data,
        geometry,
        slot,
        projectionSlot,
        projectionValues,
        projectionRevision,
        viewRevision: -1,
        world: new Matrix4(),
        linearWorld: new Matrix4(),
        instanceBindings: bindings,
        uniformRevision,
        mirrored: false,
        retired: false,
        materialToken: {},
        geometryToken: {},
        temporals: new Map(),
        values,
        command: {
          pipeline: program.pipeline(data.doubleSided, false, host.colorFormat),
          bindings: view.combine(bindings),
          positions: geometry.positions,
          get indices(): GPUBuffer {
            return draw.destructionIndices ?? geometry.indices;
          },
          indexFormat: geometry.indexFormat,
          indexCount: geometry.indexCount,
        },
      };
      entry.draws.push(draw);
      host.bumpDrawsRevision();
      for (const temporal of host.temporalOwners) {
        await this.prepareTemporalDraw(draw, temporal);
        if (host.instances.get(entry.id) !== entry) {
          return;
        }
      }
    }
  }

  /** Prepare complete worlds/bounds before publishing a changed external pose; all validation stays outside the frame. */
  placeGltf(entry: ModelInstance, configuration: ModelCreateConfiguration): void {
    const host = this._host;
    const base = Matrix4.fromArray(Array.from(configuration.modelMatrix));
    Matrix4.multiplyByUniformScale(base, configuration.scale, base);
    Matrix4.multiply(base, GLTF_TO_LOCAL, base);
    const placements: ModelPlacement[] = [];
    let bounds: BoundingSphere | undefined;
    for (const draw of entry.draws) {
      const world = Matrix4.multiply(base, Matrix4.fromArray(Array.from(draw.data.matrix)), new Matrix4());
      for (let i = 0; i < 16; i++) {
        if (!Number.isFinite(world[i])) {
          throw new RangeError('Model placement matrix overflowed.');
        }
      }
      const sphere = BoundingSphere.transform(draw.geometry.bounds, world, new BoundingSphere());
      // A node under a nonuniformly scaled parent can shear. Bound the largest singular value
      // by the largest absolute row sum of A^T A; a longest-column scale alone can underbound it.
      const dot = (i: number, j: number) =>
        world[i]! * world[j]! + world[i + 1]! * world[j + 1]! + world[i + 2]! * world[j + 2]!;
      const xy = Math.abs(dot(0, 4));
      const xz = Math.abs(dot(0, 8));
      const yz = Math.abs(dot(4, 8));
      sphere.radius =
        draw.geometry.bounds.radius *
        Math.sqrt(Math.max(dot(0, 0) + xy + xz, dot(4, 4) + xy + yz, dot(8, 8) + xz + yz));
      if (
        !Number.isFinite(sphere.radius) ||
        !Number.isFinite(sphere.center.x) ||
        !Number.isFinite(sphere.center.y) ||
        !Number.isFinite(sphere.center.z)
      ) {
        throw new RangeError('Model placement bounds overflowed.');
      }
      bounds =
        bounds === undefined ? BoundingSphere.clone(sphere) : BoundingSphere.union(bounds, sphere, bounds);
      const mirrored =
        world[0]! * (world[5]! * world[10]! - world[9]! * world[6]!) -
          world[4]! * (world[1]! * world[10]! - world[9]! * world[2]!) +
          world[8]! * (world[1]! * world[6]! - world[5]! * world[2]!) <
        0;
      placements.push({ world, mirrored, sphere });
    }
    for (let i = 0; i < entry.draws.length; i++) {
      const draw = entry.draws[i]!;
      const placement = placements[i]!;
      const occ = draw.primitiveOcclusion ?? draw.command.primitiveOcclusion;
      if (occ) {
        BoundingSphere.clone(placement.sphere, occ.sphere);
      }
      Matrix4.clone(placement.world, draw.world);
      Matrix4.setTranslation(placement.world, Cartesian3.ZERO, draw.linearWorld);
      draw.viewRevision = -1;
      encodePositionHighLow(
        placement.world[12]!,
        placement.world[13]!,
        placement.world[14]!,
        draw.values.anchorHigh,
        draw.values.anchorLow
      );
      draw.mirrored = placement.mirrored;
      draw.uniformRevision.value++;
      host.gltfStyles.syncDrawAnchors(draw);
      draw.command.pipeline = host.program!.pipeline(
        draw.data.doubleSided,
        placement.mirrored,
        host.colorFormat
      );
      for (const temporal of draw.temporals.values()) {
        if (temporal.record !== undefined) {
          temporal.record.pipeline = host.program!.temporalPipeline(
            draw.data.doubleSided,
            draw.mirrored,
            host.colorFormat
          );
        }
      }
    }
    entry.bounds = bounds;
  }

  /** Remove actual binding/resource ownership; the Backend's existing transaction handles any encoded borrows. */
  releaseGltf(entry: ModelInstance): void {
    const host = this._host;
    host.clearCommands();
    host.gltfTransformPass?.removeModel(entry.id);
    host.gltfStyles.removeModel(entry.id);
    for (const draw of entry.draws) {
      draw.retired = true;
      host.gltfStyles.releaseDrawResources(draw, entry.pages, host.program);
      for (const [owner, pending] of draw.temporals) {
        if (pending.record !== undefined) {
          owner.releaseDraw(pending.record);
        }
      }
      draw.temporals.clear();
      draw.command.temporal = undefined;
      host.program!.bindings.release(draw.instanceBindings);
    }
    if (entry.primitiveBatch?.ownedBuffers !== undefined) {
      for (const buf of entry.primitiveBatch.ownedBuffers) {
        host.backend.releaseBufferResource(buf);
      }
      entry.primitiveBatch.ownedBuffers.length = 0;
    }
    delete entry.primitiveBatch;
    entry.draws.length = 0;
    for (const slot of entry.viewSlots) {
      entry.viewUniforms!.modelPages.release(slot);
    }
    entry.viewSlots.length = 0;
    entry.viewUniforms = undefined;
    host.bumpDrawsRevision();
    if (entry.pages !== undefined) {
      host.backend.releaseUniformPageSet(entry.pages);
      entry.pages = undefined;
    }
    for (const buffer of entry.buffers) {
      host.backend.releaseBufferResource(buffer);
    }
    entry.buffers.length = 0;
    entry.geometry.length = 0;
    for (const other of host.instances.values()) {
      if (other !== entry && (other.draws.length !== 0 || other.status === 'loading')) {
        return;
      }
    }
    host.backend.releaseIndexedDepth(host.owner);
    host.viewUniforms?.destroy();
    host.viewUniforms = undefined;
    host.viewPromise = undefined;
  }

  /** Share one actual native preparation per draw/extent, including the real model-load and pending-resize callers. */
  prepareTemporalDraw(draw: ModelDraw, owner: TemporalGeometry): Promise<void> {
    let pending = draw.temporals.get(owner);
    if (pending === undefined) {
      pending = { promise: undefined as unknown as Promise<void>, record: undefined };
      draw.temporals.set(owner, pending);
      pending.promise = this._createTemporalDraw(draw, owner, pending);
    }
    return pending.promise;
  }

  private async _createTemporalDraw(
    draw: ModelDraw,
    owner: TemporalGeometry,
    pending: TemporalPreparation
  ): Promise<void> {
    const host = this._host;
    let record: TemporalIndexedDraw;
    try {
      await host.program!.prepareTemporal(owner.uniforms.layout);
      if (draw.retired || !host.temporalOwners.has(owner)) {
        return;
      }
      record = await owner.prepareDraw({
        pipeline: host.program!.temporalPipeline(draw.data.doubleSided, draw.mirrored, host.colorFormat),
        world: draw.world,
        policy: rigidTemporalMaterialPolicy,
        geometryToken: draw.geometryToken,
        materialToken: draw.materialToken,
      });
    } catch (error) {
      if (draw.retired || !host.temporalOwners.has(owner) || draw.temporals.get(owner) !== pending) {
        return;
      }
      throw error;
    }
    if (draw.retired || !host.temporalOwners.has(owner) || draw.temporals.get(owner) !== pending) {
      owner.releaseDraw(record);
      return;
    }
    record.pipeline = host.program!.temporalPipeline(draw.data.doubleSided, draw.mirrored, host.colorFormat);
    record.materialToken = draw.materialToken;
    pending.record = record;
    if (host.temporal === owner) {
      draw.command.temporal = record;
    }
  }
}
