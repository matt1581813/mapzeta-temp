import { Cartesian3, Matrix4 } from '@cesium/core';
import type { Camera } from '../../scene/Camera.js';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import type { IndexedDraw } from '../../gpu/IndexedDraw.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { ResourceClient } from '../../resources/ResourceClient.js';
import type {
  NativePreparedPageRoutes,
  NativeStreamRequest,
  NativeStreamResult,
} from '../../../shared/nanite/NativeStream.js';
import type { ResourceOperation } from '../../resources/ResourceClient.js';
import { readNativePreparedRoots } from '../../../shared/nanite/NativePreparedRoots.js';
import type {
  NativePreparedRootBatch,
  NativePreparedRoots,
} from '../../../shared/nanite/NativePreparedRoots.js';
import { prepareNativeStorageFromRequirements } from './prepareNativeStorage.js';
import { nativeLodClusterCount } from '../../../shared/nanite/NativeLodDirectory.js';
import type { NativeLodDirectory } from '../../../shared/nanite/NativeLodDirectory.js';
import type { MeshoptGeometryRequest } from '../../../shared/data/MeshoptGeometry.js';
import { NativeGeometryPool } from './NativeGeometryPool.js';
import type { NativeGeometryStorageOptions } from './NativeGeometryPool.js';
import { NativeGeometryBank } from './NativeGeometryBank.js';
import type { NativePageInstallationProgram } from './NativeGeometryBank.js';
import type { NaniteLoaderGroup } from '../../resources/NaniteLoaderGroup.js';
import { NativeDetailBatch } from './NativeDetailBatch.js';
import { readNativePreparedGlass } from '../../../shared/nanite/NativePreparedGlass.js';
import { NativeGeometrySet } from './NativeGeometrySet.js';
import { NativeRootPrimitive } from './NativeRootPrimitive.js';
import type { UniformPageSet } from '../../gpu/UniformPageSet.js';
import { ModelViewUniforms } from '../model/ModelViewUniforms.js';
import { StaticModelProgram } from '../model/StaticModelProgram.js';
import { NativeGpuLodBatch } from './NativeGpuLodBatch.js';
import type { NativeGpuLodProgram } from './NativeGpuLodBatch.js';
import { NativeGpuDrawCompactor } from './NativeGpuDrawCompactor.js';
import { NativeGpuClusterRaster } from './NativeGpuClusterRaster.js';
import { NativeGpuLodFeedback } from './NativeGpuLodFeedback.js';
import type { SceneGeometryWork } from '../../pipeline/contracts/SceneGeometryWork.js';
import { MeshoptGpuDecoder } from '../../gpu/codecs/MeshoptGpuDecoder.js';
import type { DecodedMeshoptGpuBlock } from '../../gpu/codecs/MeshoptGpuDecoder.js';
import type { MeshoptGpuRequest } from '../../../shared/data/MeshoptGpuData.js';
import { NativeLodPublication } from './NativeLodPublication.js';
import type { NativeLoadingMember, NativeLoadingMode } from './NativeLodPublication.js';
import { NativeSharedGpuResidency } from './NativeSharedGpuResidency.js';
import type { NativeInstanceDemand } from './NativeSharedGpuResidency.js';
import type { SurfaceColorFormat } from '../../pipeline/contracts/SurfaceColor.js';
import type { TemporalGeometry } from '../temporalReconstruction/TemporalGeometry.js';

/** Scene-owned transform, material and publication group for one placement. */
export interface NativeModelPlacement extends NativeLoadingMember {
  readonly id: string;
  readonly matrix: Matrix4;
  readonly color: readonly number[];
  readonly doubleSided: boolean;
}

interface NativeGeometryPlacement extends NativeModelPlacement {
  /** Additional placements share the asset's transport and storage. Groups default to the primary group. */
  readonly instances?: readonly NativeModelPlacement[];
}

/** Exactly one input per directory SHA. GPU LOD supports independent selection of its placements. */
export interface NativeModelInput extends NativeGeometryPlacement {
  readonly open: Extract<NativeStreamRequest, { action: 'open' }>;
  /** Optional finite future-view hint,decoded/installed through normal Resource scheduling. */
  readonly preloadPages?: readonly number[];
}
/** Ordinary meshopt glass retains its own geometry path and joins the same ordered surface submission. */
export interface NativeGlassInput extends NativeGeometryPlacement {
  readonly request: MeshoptGeometryRequest;
  readonly gpu?: { readonly positions: MeshoptGpuRequest; readonly indices: MeshoptGpuRequest };
}

/** The public package omits the legacy JSON directory and repeated stream descriptors. */
export interface PreparedNativeModelInput extends NativeGeometryPlacement {
  readonly key: string;
  readonly pageCount: number;
}

type GlassIdentity = {
  readonly positions: { readonly byteLength: number };
  readonly indices: { readonly byteLength: number };
};

export interface PreparedNativeGlassInput extends NativeGeometryPlacement {
  readonly identity: GlassIdentity;
}

type NativeInput = NativeModelInput | PreparedNativeModelInput;
type GlassInput = NativeGlassInput | PreparedNativeGlassInput;

interface PlacementLayout {
  readonly placements: readonly NativeModelPlacement[];
  /** The final entry is the end of the last asset's placement range. */
  readonly first: readonly number[];
}

function _placementLayout(inputs: readonly NativeGeometryPlacement[]): PlacementLayout {
  const placements: NativeModelPlacement[] = [];
  const first: number[] = [];
  for (const input of inputs) {
    first.push(placements.length);
    placements.push(input);
    if (input.instances !== undefined) {
      for (const instance of input.instances) {
        placements.push(
          instance.loadingGroup === undefined && input.loadingGroup !== undefined
            ? { ...instance, loadingGroup: input.loadingGroup }
            : instance
        );
      }
    }
  }
  first.push(placements.length);
  return { placements, first };
}

export interface NativeGlassDraw {
  readonly draw: IndexedDraw;
  distanceSquared: number;
}

interface Glass extends NativeGlassDraw {
  readonly id: string;
  readonly primitive: NativeRootPrimitive;
  readonly center: Cartesian3;
  readonly radius: number;
}

interface NativeRow {
  readonly placement: NativeModelPlacement;
  readonly inputIndex: number;
  readonly geometryIndex: number;
  readonly bank: NativeGeometryBank;
  readonly set: NativeGeometrySet;
  readonly primitive: NativeRootPrimitive;
  readonly shared?: {
    readonly residency: NativeSharedGpuResidency;
    readonly demand: NativeInstanceDemand;
    readonly ready: () => boolean;
  };
}

export interface NativeModelCollectionOptions {
  /** Viewer-owned detail scheduler; the collection publishes after its own roots are installed. */
  readonly loader?: NaniteLoaderGroup;
  readonly gpuLod?: boolean;
  /** lodReady stages a whole group on a completed GPU LOD snapshot. Default uses progressive LOD. */
  readonly loadingMode?: NativeLoadingMode;
  /** Copy the packager's startup descriptor. Its presence selects prepared loading automatically. */
  readonly preparedRoots?: NativePreparedRoots;
  /** Optional authoritative camera for warming real view demand as each loading group finishes its roots. */
  readonly startupCamera?: Camera;
  /** For prepared lodReady loads, bind the pending collection to the existing Scene frame provider.
   * The caller borrows it for frame preparation until create resolves. Undefined revokes the borrow.
   */
  readonly publishStartup?: (collection: NativeModelCollection | undefined) => void;
  /** The Viewer combines visible model owners into the shared Scene encoder. */
  readonly externalGeometryWork?: boolean;
  /** Complete prepared groups may use direct cluster rasterization when they fit the granted windows. */
  readonly clusterRaster?: boolean;
  /** Cancels prepared downloads and prevents further root adoption after the handle is removed. */
  readonly signal?: AbortSignal;
}

/** Scene-only native geometry and ordinary glass owner. Physical buffer grouping stays behind its logical storage options. */
export class NativeModelCollection implements SceneGeometryWork {
  private readonly _sets: NativeRow[] = [];
  private readonly _assets: NativeGeometrySet[] = [];
  private readonly _instances: NativeRootPrimitive[] = [];
  private readonly _sharedResidency: NativeSharedGpuResidency[] = [];
  private readonly _glass: Glass[] = [];
  private _glassAssets = 0;
  private readonly _buffers: GPUBuffer[] = [];
  private readonly _unadoptedBanks = new Set<NativeGeometryBank>();
  private readonly _unadoptedKeys = new Set<string>();
  private readonly _draws: IndexedDraw[] = [];
  private _pool: NativeGeometryPool | undefined;
  private _placementPages: UniformPageSet | undefined;
  private _viewUniforms: ModelViewUniforms | undefined;
  private _opaqueProgram: StaticModelProgram | undefined;
  private _glassProgram: StaticModelProgram | undefined;
  private _installationProgram: NativePageInstallationProgram | undefined;
  private _lastGlassView = -1;
  private _closing: Promise<void> | undefined;
  private readonly _gpuSelections: { selection: NativeGpuLodBatch; componentIds: readonly number[] }[] = [];
  private _gpuSelectionProgram: NativeGpuLodProgram | undefined;
  private _gpuSelectionPending = false;
  private _gpuCompact: NativeGpuDrawCompactor | undefined;
  private _gpuRaster: NativeGpuClusterRaster | undefined;
  private _gpuFeedback: NativeGpuLodFeedback | undefined;
  private readonly _gpuDraws: (readonly IndexedDraw[])[] = [];
  private _gpuDecoder: MeshoptGpuDecoder | undefined;
  private _detailBatch: NativeDetailBatch | undefined;
  private readonly _gpuGlass: DecodedMeshoptGpuBlock[] = [];
  private readonly _temporalOwners = new Set<TemporalGeometry>();

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _client: ResourceClient,
    private readonly _nativeLayout: PlacementLayout,
    private readonly _glassLayout: PlacementLayout,
    private readonly _publication: NativeLodPublication<NativeRow, Glass> | undefined,
    private readonly _deferPreload: boolean,
    private readonly _batchedClose: boolean,
    private readonly _loader?: NaniteLoaderGroup
  ) {}

  /** Prepare bounded real content before publication. No new Scene,device,frame loop or queue submitter is introduced.
   * @param backend Existing sole GPU owner with its Manager already initialized.
   * @param client Existing direct Resource channel,configured by its owner for the intended catalog scale.
   * @param resources Admitted native catalogs and static ECEF matrices/materials.
   * @param glass Admitted ordinary meshopt geometry with source-unit-to-ECEF matrices.
   * @param storage Logical resident budget/page capacity;no physical buffer or BANK dimensions.
   * @returns Prepared root coverage for every resource and all ordinary glass;fine demand begins on normal Scene frames.
   * @throws Actual Resource/native preparation failure after retiring all partially owned content.
   */
  static async create(
    backend: WebGPUBackend,
    client: ResourceClient,
    resources: readonly NativeInput[],
    glass: readonly GlassInput[],
    storage: NativeGeometryStorageOptions,
    options: NativeModelCollectionOptions = {}
  ): Promise<NativeModelCollection> {
    const loadingMode = options.loadingMode ?? 'progressive';
    if (loadingMode !== 'progressive' && (loadingMode !== 'lodReady' || options.gpuLod !== true)) {
      throw new TypeError('Native lodReady loading requires GPU LOD.');
    }
    const nativeLayout = _placementLayout(resources);
    const glassLayout = _placementLayout(glass);
    const hasInstances = nativeLayout.placements.length !== resources.length;
    if (hasInstances && options.gpuLod !== true) {
      throw new TypeError('Shared native geometry requires GPU LOD.');
    }
    const publication =
      loadingMode === 'lodReady'
        ? new NativeLodPublication<NativeRow, Glass>(nativeLayout.placements, glassLayout.placements)
        : undefined;
    const prepared =
      options.preparedRoots === undefined
        ? undefined
        : readNativePreparedRoots(options.preparedRoots, resources.length, glass.length);
    const compactInputs = resources.some((input) => 'key' in input);
    if (prepared === undefined && compactInputs) {
      throw new Error('Nanite manifest requires a prepared binary catalog.');
    }
    if (prepared?.glassBatches === undefined && glass.some((input) => 'identity' in input)) {
      throw new Error('Nanite manifest requires prepared glass packets.');
    }
    const preparedGpu = prepared !== undefined && options.gpuLod === true;
    const publishStartup = options.publishStartup;
    const groupedStartup = preparedGpu && publication !== undefined && publishStartup !== undefined;
    const clusterRaster = preparedGpu && publication === undefined && options.clusterRaster === true;
    const owner = new NativeModelCollection(
      backend,
      client,
      nativeLayout,
      glassLayout,
      publication,
      preparedGpu,
      compactInputs,
      options.loader
    );
    let glassWork: Promise<[PromiseSettledResult<void>]> | undefined;
    let rootWork: Promise<[PromiseSettledResult<void>]> | undefined;
    let gpuStartup: Promise<[PromiseSettledResult<void>]> | undefined;
    const cancellation = options.signal === undefined ? undefined : new AbortController();
    const signal =
      cancellation === undefined ? undefined : AbortSignal.any([options.signal!, cancellation.signal]);
    try {
      signal?.throwIfAborted();
      const directories: NativeLodDirectory[] = [];
      const openedKeys: string[] = [];
      const topologies: (Uint32Array | undefined)[] = [];
      if (prepared === undefined) {
        for (const input of resources) {
          const { open } = input as NativeModelInput;
          const opened = await client.requestNativeStream(open).promise;
          if (opened.kind !== 'opened') {
            throw new Error('Expected a native model directory.');
          }
          owner._unadoptedKeys.add(opened.key);
          openedKeys.push(opened.key);
          directories.push(opened.directory);
        }
        owner._pool = NativeGeometryPool.createManaged(
          backend,
          directories,
          storage,
          hasInstances ? resources.map((row) => 1 + (row.instances?.length ?? 0)) : undefined
        );
      } else {
        const plan = prepareNativeStorageFromRequirements(prepared.storage, storage, backend.device.limits);
        owner._pool = NativeGeometryPool.create(
          backend,
          plan.vertices,
          plan.indices,
          plan.maximumPages,
          plan.banks
        );
      }
      if (preparedGpu && !clusterRaster) {
        // Selection and readback are per placement. Geometry storage and wire batches are per asset.
        const additional = resources.reduce(
          (sum, row) =>
            sum + (row.instances?.length ?? 0) * ('key' in row ? row.pageCount : row.open.geometry.pageCount),
          0
        );
        gpuStartup = Promise.allSettled([
          owner._prepareGpuStartup(nativeLayout.placements.length, prepared.storage.pages + additional),
        ] as const);
      }
      const programs = owner._preparePrograms(
        compactInputs ||
          resources.some((row) => 'open' in row && row.open.geometry.gpuPages !== undefined) ||
          glass.some((row) => 'request' in row && row.gpu !== undefined),
        glass.length !== 0,
        prepared !== undefined
      );
      if (prepared !== undefined) {
        rootWork = Promise.allSettled([
          owner._installPreparedRoots(
            prepared,
            resources,
            topologies,
            programs,
            groupedStartup ? gpuStartup : undefined,
            preparedGpu ? undefined : options.startupCamera,
            publishStartup,
            compactInputs,
            signal
          ),
        ] as const);
      }
      await programs;
      signal?.throwIfAborted();
      if (prepared?.glassBatches !== undefined) {
        glassWork = Promise.allSettled([
          owner._loadPreparedGlass(prepared.glassBatches, glass, signal),
        ] as const);
      }
      if (prepared === undefined) {
        for (let index = 0; index < resources.length; index++) {
          const input = resources[index]! as NativeModelInput;
          const directory = directories[index]!;
          const key = openedKeys[index]!;
          const bank = await owner._createRootBank(index, key, directory);
          const root = await client.requestNativeStream({
            action: 'page',
            key,
            pageIndex: 0,
            url: input.open.geometry.root.url,
          }).promise;
          if (root.kind !== 'page') {
            throw new Error('Expected a native model root.');
          }
          await bank.install(root);
          await owner._adoptInstalledRoot(index, input, bank);
        }
      } else {
        const [result] = await rootWork!;
        if (result.status === 'rejected') {
          throw result.reason;
        }
        if (!owner._loader) {
          owner._detailBatch?.finishRootAdmission();
        }
      }
      if (glassWork === undefined) {
        for (let index = 0; index < glass.length; index++) {
          await owner._loadGlass(index, glass[index]! as NativeGlassInput);
        }
      }
      signal?.throwIfAborted();
      if (options.gpuLod === true && !groupedStartup) {
        if (gpuStartup !== undefined) {
          const [outcome] = await gpuStartup;
          if (outcome.status === 'rejected') {
            throw outcome.reason;
          }
        }
        await owner._registerGpuGroup(owner._sets, resources, topologies, clusterRaster);
      }
      if (glassWork !== undefined) {
        const [outcome] = await glassWork;
        if (outcome.status === 'rejected') {
          throw outcome.reason;
        }
      }
      if (options.gpuLod === true && !groupedStartup && options.externalGeometryWork !== true) {
        backend.setGeometryWork(owner);
      }
      return owner;
    } catch (error) {
      cancellation?.abort(error);
      await rootWork;
      await glassWork;
      await gpuStartup;
      try {
        if (groupedStartup && owner._gpuSelections.length !== 0) {
          publishStartup(undefined);
        }
      } finally {
        await owner.destroy();
      }
      throw error;
    }
  }

  /** Prepare one selection program and shared draw/feedback outputs alongside root reads. */
  private async _prepareGpuStartup(components: number, requestWords: number): Promise<void> {
    const backend = this._backend;
    const [selection, compact] = await Promise.allSettled([
      NativeGpuLodBatch.prepareProgram(backend),
      NativeGpuDrawCompactor.createWithCapacity(backend, this._pool!.banks, components),
    ]);
    if (selection.status === 'fulfilled') {
      this._gpuSelectionProgram = selection.value;
    }
    if (compact.status === 'fulfilled') {
      this._gpuCompact = compact.value;
    }
    if (selection.status === 'rejected') {
      throw selection.reason;
    }
    if (compact.status === 'rejected') {
      throw compact.reason;
    }
    this._gpuFeedback = NativeGpuLodFeedback.createWithCapacity(
      backend,
      compact.value,
      components,
      requestWords,
      this._flushSharedDemand
    );
  }

  /** Register only complete root sets. Draws and GPU feedback use the stable placement ordinals. */
  private async _registerGpuGroup(
    rows: readonly NativeRow[],
    resources: readonly NativeInput[],
    topologies: readonly (Uint32Array | undefined)[],
    clusterRaster = false
  ): Promise<void> {
    if (clusterRaster) {
      await this._prepareClusterRaster(rows);
    }
    const componentIds = rows.map(({ inputIndex }) => inputIndex);
    const selection = await NativeGpuLodBatch.create(
      this._backend,
      rows.map(({ placement, inputIndex, geometryIndex, bank, set }) => ({
        directory: bank.directory,
        modelMatrix: placement.matrix,
        options: { maximumPixelsPerEdge: 1, hysteresis: 0.1 },
        installedRoot: bank.borrowPageAddress(0)!,
        // The set's prepared spheres contain the primary transform. Only the baked topology
        // may be borrowed by other placements, whose bounds must be computed from their own pose.
        ...(this._deferPreload && inputIndex === this._nativeLayout.first[geometryIndex]
          ? { geometryPreparation: set.lod.borrowPreparedData() }
          : {}),
        ...(topologies[geometryIndex] === undefined ? {} : { topology: topologies[geometryIndex] }),
      })),
      this._gpuSelectionProgram
    );
    const consumers: ((pages: Uint32Array, triangles: number) => void)[] = [];
    try {
      const raster = this._gpuRaster;
      if (raster === undefined && this._gpuCompact === undefined) {
        this._gpuCompact = await NativeGpuDrawCompactor.createWithCapacity(
          this._backend,
          this._pool!.banks,
          this._nativeLayout.placements.length
        );
      }
      const draws = raster ?? this._gpuCompact!;
      await draws.addSelection(selection, componentIds);
      for (const [local, row] of rows.entries()) {
        const { inputIndex, geometryIndex, bank, set, primitive, shared } = row;
        const publishPage = (page: number, ready: boolean): void => {
          if (raster === undefined) {
            primitive.invalidateGeometry();
          }
          if (ready) {
            const address = bank.borrowPageAddress(page)!;
            selection.setPageAddress(local, page, address.indexBase);
            draws.setPageBank(inputIndex, page, address.bank);
          } else {
            draws.setPageBank(inputIndex, page, 0xffffffff);
          }
          selection.setPageReady(local, page, ready);
        };
        if (shared === undefined) {
          set.attachGpuSelection(publishPage, true);
        } else {
          shared.residency.attach(publishPage);
        }
        if (raster === undefined) {
          this._gpuDraws[inputIndex] = this._gpuCompact!.createDraws(inputIndex, primitive.borrowBaseDraw());
        } else {
          raster.setPlacement(inputIndex, primitive.borrowClusterPlacement());
        }
        const resource = resources[geometryIndex]!;
        let preload =
          this._deferPreload && inputIndex === this._nativeLayout.first[geometryIndex] && 'open' in resource
            ? resource.preloadPages
            : undefined;
        consumers.push((pages, triangles) => {
          if (shared === undefined) {
            set.applyGpuDemand(pages, triangles);
          } else {
            shared.residency.replace(shared.demand, pages, triangles);
          }
          // Let the first real GPU selection establish root-only hysteresis before explicit preloads.
          if (preload !== undefined) {
            set.preloadPages(preload);
            preload = undefined;
          }
        });
        this._publication?.adoptNative(inputIndex, row);
      }
      raster?.uploadPlacements();
      if (this._gpuFeedback === undefined) {
        this._gpuFeedback = NativeGpuLodFeedback.create(
          this._backend,
          selection,
          draws,
          consumers,
          this._flushSharedDemand
        );
      } else {
        this._gpuFeedback.addSelection(selection, componentIds, consumers);
      }
    } catch (error) {
      selection.destroy();
      throw error;
    }
    this._gpuSelections.push({ selection, componentIds });
  }

  /** The admitted directories give the maximum reference count, including independent shared placements. */
  private async _prepareClusterRaster(rows: readonly NativeRow[]): Promise<void> {
    let clusters = 0;
    for (const { bank } of rows) {
      for (const page of bank.directory.pages) {
        clusters += nativeLodClusterCount(page.clusters);
      }
    }
    const backend = this._backend;
    if (!NativeGpuClusterRaster.supports(backend.device, rows.length, clusters)) {
      return;
    }
    const [selection, raster] = await Promise.allSettled([
      NativeGpuLodBatch.prepareProgram(backend, 'cluster-list'),
      NativeGpuClusterRaster.create(backend, this._pool!.banks, rows.length, clusters),
    ] as const);
    if (selection.status === 'fulfilled') {
      this._gpuSelectionProgram = selection.value;
    }
    if (raster.status === 'fulfilled') {
      this._gpuRaster = raster.value;
    }
    if (selection.status === 'rejected') {
      throw selection.reason;
    }
    if (raster.status === 'rejected') {
      throw raster.reason;
    }
    raster.value.attachView(this._viewUniforms!);
  }

  private readonly _flushSharedDemand = (): void => {
    for (const residency of this._sharedResidency) {
      residency.flush();
    }
  };

  /** Start independent device preparation alongside the first bounded Resource reads. */
  private async _preparePrograms(meshopt: boolean, glass: boolean, prepared: boolean): Promise<void> {
    const jobs = [this._prepareSurfacePrograms(glass)];
    if (meshopt) {
      jobs.push(
        this._loader
          ? this._loader.prepare().then(({ decoder, batch }) => {
              this._gpuDecoder = decoder;
              this._detailBatch = batch;
            })
          : MeshoptGpuDecoder.create(this._backend).then((decoder) => {
              this._gpuDecoder = decoder;
              if (prepared) {
                this._detailBatch = new NativeDetailBatch(this._backend, this._client, decoder, true);
              }
            })
      );
    }
    if (prepared) {
      jobs.push(
        NativeGeometryBank.prepareInstallationProgram(this._backend, this._pool!.banks.length > 1).then(
          (program) => {
            this._installationProgram = program;
          }
        )
      );
    }
    for (const outcome of await Promise.allSettled(jobs)) {
      if (outcome.status === 'rejected') {
        throw outcome.reason;
      }
    }
  }

  private async _prepareSurfacePrograms(glass: boolean): Promise<void> {
    const backend = this._backend;
    const view = await ModelViewUniforms.create(backend);
    this._viewUniforms = view;
    // One bounded span per dirty physical buffer replaces per-model placement uploads.
    this._placementPages = backend.createUniformPageSet({
      blockSize: 48,
      pageSlots: 256,
      uploadMode: 'span',
      label: 'native collection placement',
    });
    if (!glass) {
      this._opaqueProgram = await StaticModelProgram.create(backend, false, view.layout);
      return;
    }
    const [opaque, blended] = await Promise.allSettled([
      StaticModelProgram.create(backend, false, view.layout),
      StaticModelProgram.create(backend, true, view.layout),
    ]);
    if (opaque.status === 'fulfilled') {
      this._opaqueProgram = opaque.value;
    }
    if (blended.status === 'fulfilled') {
      this._glassProgram = blended.value;
    }
    if (opaque.status === 'rejected') {
      throw opaque.reason;
    }
    if (blended.status === 'rejected') {
      throw blended.reason;
    }
  }
  private async _loadGlass(index: number, input: NativeGlassInput): Promise<void> {
    let positions: GPUBuffer;
    let indices: GPUBuffer;
    let indexCount: number;
    let minimum: readonly number[];
    let maximum: readonly number[];
    if (input.gpu !== undefined) {
      const geometry = await this._client.loadMeshoptGpuGeometry({ original: input.request, ...input.gpu })
        .promise;
      const positionBlock = await this._gpuDecoder!.decodeChunks(
        geometry.positionEncoding.chunks.map((chunk) => ({
          source: new Uint8Array(geometry.positions, chunk.byteOffset, chunk.storedByteLength),
          mode: geometry.positionEncoding.mode,
          stride: geometry.positionEncoding.stride,
          byteLength: chunk.byteLength,
          paddedByteLength: chunk.paddedByteLength,
        }))
      );
      this._gpuGlass.push(positionBlock);
      const indexBlock = await this._gpuDecoder!.decodeChunks(
        geometry.indexEncoding.chunks.map((chunk) => ({
          source: new Uint8Array(geometry.indices, chunk.byteOffset, chunk.storedByteLength),
          mode: geometry.indexEncoding.mode,
          stride: geometry.indexEncoding.stride,
          byteLength: chunk.byteLength,
          paddedByteLength: chunk.paddedByteLength,
        }))
      );
      this._gpuGlass.push(indexBlock);
      positions = positionBlock.buffer;
      indices = indexBlock.buffer;
      indexCount = geometry.indexEncoding.byteLength / 4;
      minimum = geometry.minimum;
      maximum = geometry.maximum;
    } else {
      const geometry = await this._client.loadMeshoptGeometry(input.request).promise;
      positions = this._backend.createBufferResource({
        label: 'ordinary glass positions',
        size: geometry.positions.byteLength,
        usage: GPUBufferUsage.VERTEX,
        mappedAtCreation: true,
      });
      this._buffers.push(positions);
      new Float32Array(positions.getMappedRange()).set(geometry.positions);
      positions.unmap();
      indices = this._backend.createBufferResource({
        label: 'ordinary glass indices',
        size: geometry.indices.byteLength,
        usage: GPUBufferUsage.INDEX,
        mappedAtCreation: true,
      });
      this._buffers.push(indices);
      new Uint32Array(indices.getMappedRange()).set(geometry.indices);
      indices.unmap();
      indexCount = geometry.indices.length;
      minimum = geometry.minimum;
      maximum = geometry.maximum;
    }
    await this._adoptGlassAsset(index, positions, indices, indexCount, minimum, maximum);
  }

  private async _adoptGlassAsset(
    asset: number,
    positions: GPUBuffer,
    indices: GPUBuffer,
    indexCount: number,
    minimum: ArrayLike<number>,
    maximum: ArrayLike<number>
  ): Promise<void> {
    const { first, placements } = this._glassLayout;
    for (let index = first[asset]!; index < first[asset + 1]!; index++) {
      await this._adoptGlass(index, placements[index]!, positions, indices, indexCount, minimum, maximum);
    }
    this._glassAssets++;
  }

  private async _adoptGlass(
    index: number,
    input: NativeModelPlacement,
    positions: GPUBuffer,
    indices: GPUBuffer,
    indexCount: number,
    minimum: ArrayLike<number>,
    maximum: ArrayLike<number>
  ): Promise<void> {
    const primitive = await NativeRootPrimitive.create(
      this._backend,
      { positions, indices, indexCount },
      input.matrix,
      input.color,
      input.doubleSided,
      true,
      this._placementPages,
      this._viewUniforms,
      this._glassProgram
    );
    const center = Matrix4.multiplyByPoint(
      input.matrix,
      new Cartesian3(
        (minimum[0]! + maximum[0]!) * 0.5,
        (minimum[1]! + maximum[1]!) * 0.5,
        (minimum[2]! + maximum[2]!) * 0.5
      ),
      new Cartesian3()
    );
    const scale = Math.max(
      Math.hypot(input.matrix[0]!, input.matrix[1]!, input.matrix[2]!),
      Math.hypot(input.matrix[4]!, input.matrix[5]!, input.matrix[6]!),
      Math.hypot(input.matrix[8]!, input.matrix[9]!, input.matrix[10]!)
    );
    const radius =
      Math.hypot(maximum[0]! - minimum[0]!, maximum[1]! - minimum[1]!, maximum[2]! - minimum[2]!) *
      0.5 *
      scale;
    const row = {
      id: input.id,
      primitive,
      draw: primitive.borrowBaseDraw(),
      center,
      radius,
      distanceSquared: 0,
    };
    this._glass.push(row);
    this._publication?.adoptGlass(index, row);
  }

  /** Read one decoded glass packet at a time while the independent root packets are being installed. */
  private async _loadPreparedGlass(
    batches: readonly NativePreparedRootBatch[],
    glass: readonly GlassInput[],
    signal: AbortSignal | undefined
  ): Promise<void> {
    for (const batch of batches) {
      const result = await this._readStartup(
        {
          action: 'readPreparedBlock',
          block: batch.block,
        },
        signal
      );
      if (result.kind !== 'preparedBlock') {
        throw new Error('Resource did not transfer the prepared glass packet.');
      }
      const rows = readNativePreparedGlass(result.bytes, batch);
      for (const [offset, row] of rows.entries()) {
        const index = batch.first + offset;
        signal?.throwIfAborted();
        const input = glass[index]!;
        const identity = 'identity' in input ? input.identity : input.request;
        if (
          row.positions.byteLength !== identity.positions.byteLength ||
          row.indices.byteLength !== identity.indices.byteLength
        ) {
          throw new Error('Prepared glass geometry differs from the collection.');
        }
        const positions = this._backend.createBufferResource({
          label: 'prepared glass positions',
          size: row.positions.byteLength,
          usage: GPUBufferUsage.VERTEX,
          mappedAtCreation: true,
        });
        this._buffers.push(positions);
        new Float32Array(positions.getMappedRange()).set(row.positions);
        positions.unmap();
        const indices = this._backend.createBufferResource({
          label: 'prepared glass indices',
          size: row.indices.byteLength,
          usage: GPUBufferUsage.INDEX,
          mappedAtCreation: true,
        });
        this._buffers.push(indices);
        new Uint32Array(indices.getMappedRange()).set(row.indices);
        indices.unmap();
        await this._adoptGlassAsset(index, positions, indices, row.indices.length, row.minimum, row.maximum);
      }
    }
  }

  private async _createRootBank(
    index: number,
    key: string,
    directory: NativeLodDirectory
  ): Promise<NativeGeometryBank> {
    const { first } = this._nativeLayout;
    const bank = await NativeGeometryBank.create(
      this._backend,
      key,
      directory,
      directory.vertexCount * 24 + directory.indexCount * 4,
      this._pool,
      this._gpuDecoder,
      this._installationProgram,
      first[index + 1]! - first[index]!
    );
    this._unadoptedBanks.add(bank);
    return bank;
  }

  private async _adoptInstalledRoot(
    geometryIndex: number,
    input: NativeInput,
    bank: NativeGeometryBank,
    routing?: NativePreparedPageRoutes
  ): Promise<void> {
    const catalog = 'open' in input ? input.open.geometry : routing!;
    const set = await NativeGeometrySet.create(
      this._backend,
      this._client,
      bank,
      catalog,
      input.matrix,
      input.color,
      input.doubleSided,
      { maximumPixelsPerEdge: 1, hysteresis: 0.1 },
      this._placementPages,
      this._viewUniforms,
      this._opaqueProgram,
      'urls' in catalog || catalog.gpuPages !== undefined ? this._detailBatch : undefined
    );
    this._assets.push(set);
    this._unadoptedBanks.delete(bank);
    this._unadoptedKeys.delete(bank.key);
    const { first, placements } = this._nativeLayout;
    const beginning = first[geometryIndex]!;
    const end = first[geometryIndex + 1]!;
    const residency = end - beginning > 1 ? new NativeSharedGpuResidency(bank, set) : undefined;
    if (residency !== undefined) {
      this._sharedResidency.push(residency);
    }
    for (let inputIndex = beginning; inputIndex < end; inputIndex++) {
      const placement = placements[inputIndex]!;
      let primitive = set.borrowPlacement();
      if (inputIndex !== beginning) {
        primitive = await NativeRootPrimitive.create(
          this._backend,
          { positions: bank.positions, indices: bank.indices, indexCount: bank.directory.indexCount },
          placement.matrix,
          placement.color,
          placement.doubleSided,
          false,
          this._placementPages,
          this._viewUniforms,
          this._opaqueProgram
        );
        this._instances.push(primitive);
      }
      const row = { placement, inputIndex, geometryIndex, bank, set, primitive };
      if (residency === undefined) {
        this._sets.push(row);
      } else {
        const demand = residency.createDemand();
        this._sets.push({ ...row, shared: { residency, demand, ready: () => residency.ready(demand) } });
      }
    }
    if (!this._deferPreload && 'open' in input && input.preloadPages !== undefined) {
      set.preloadPages(input.preloadPages);
    }
  }

  /** Read at most three upcoming packets; install each in manifest order on the owning Scene. */
  private async _installPreparedRoots(
    prepared: NativePreparedRoots,
    resources: readonly NativeInput[],
    topologies: (Uint32Array | undefined)[],
    programs: Promise<void>,
    gpuStartup: Promise<[PromiseSettledResult<void>]> | undefined,
    camera: Camera | undefined,
    publishStartup: NativeModelCollectionOptions['publishStartup'],
    withRouting: boolean,
    signal: AbortSignal | undefined
  ): Promise<void> {
    const groups = new Map<string | undefined, { remaining: number; rows: NativeRow[] }>();
    const { first, placements } = this._nativeLayout;
    if (camera !== undefined || gpuStartup !== undefined) {
      for (const { loadingGroup } of placements) {
        let group = groups.get(loadingGroup);
        if (group === undefined) {
          group = { remaining: 0, rows: [] };
          groups.set(loadingGroup, group);
        }
        group.remaining++;
      }
    }
    // Wait for the mount receipt even during cancellation: only its actual owner can release it.
    const mount = () =>
      this._client.requestNativeStream({
        action: 'mountPreparedRoots',
        catalog: prepared.catalog,
      }).promise;
    const mounted = await (this._loader ? this._loader.reads.run(signal, mount) : mount());
    if (mounted.kind !== 'preparedCatalog') {
      throw new Error('Resource did not mount its native root catalog.');
    }
    const { key } = mounted;
    const pending: Promise<[PromiseSettledResult<NativeStreamResult>]>[] = [];
    const start = (batch: NativePreparedRootBatch): void => {
      const opened = this._readStartup(
        { action: 'openPreparedRoots', key, batch, ...(withRouting ? { withRouting: true } : {}) },
        signal
      );
      pending.push(Promise.allSettled([opened] as const));
    };
    let keep = false;
    try {
      signal?.throwIfAborted();
      if (mounted.count !== resources.length) {
        throw new Error('Native prepared catalog coverage differs from the Scene.');
      }
      let next = 0;
      while (next < Math.min(3, prepared.batches.length)) {
        start(prepared.batches[next++]!);
      }
      await programs;
      for (const batch of prepared.batches) {
        const [outcome] = await pending.shift()!;
        signal?.throwIfAborted();
        if (outcome.status === 'rejected') {
          throw outcome.reason;
        }
        const opened = outcome.value;
        if (opened.kind !== 'preparedRoots' || opened.key !== key || opened.rows.length !== batch.count) {
          throw new Error('Resource returned an incomplete prepared root batch.');
        }
        if (next < prepared.batches.length) {
          start(prepared.batches[next++]!);
        }
        const roots = [];
        for (const [offset, { directory, root, topology, routing }] of opened.rows.entries()) {
          const index = batch.first + offset;
          const input = resources[index]!;
          if (
            'key' in input
              ? input.pageCount !== directory.pages.length || routing === undefined
              : root.key !== input.open.directory.url
          ) {
            throw new Error('Native prepared root differs from the Scene resource.');
          }
          topologies[index] = topology;
          roots.push({ bank: await this._createRootBank(index, root.key, directory), root, routing });
        }
        await NativeGeometryBank.installRootBatch(this._backend, roots);
        for (const [offset, { bank, routing }] of roots.entries()) {
          signal?.throwIfAborted();
          const index = batch.first + offset;
          const input = resources[index]!;
          await this._adoptInstalledRoot(index, input, bank, routing);
          for (let ordinal = first[index]!; ordinal < first[index + 1]!; ordinal++) {
            const row = this._sets[ordinal]!;
            const group = groups.get(row.placement.loadingGroup);
            if (group === undefined) {
              continue;
            }
            group.rows.push(row);
            if (--group.remaining === 0) {
              if (gpuStartup !== undefined) {
                const [outcome] = await gpuStartup;
                if (outcome.status === 'rejected') {
                  throw outcome.reason;
                }
                await this._registerGpuGroup(group.rows, resources, topologies);
                if (this._gpuSelections.length === 1) {
                  publishStartup!(this);
                  // Frame preparation already owns the collection when the encoder first sees it.
                  this._backend.setGeometryWork(this);
                }
              } else {
                const volume = camera!.frustum.computeCullingVolume(
                  camera!.positionWC,
                  camera!.directionWC,
                  camera!.upWC
                );
                for (const { set } of group.rows) {
                  set.prepareStartupDemand(camera!, volume);
                }
              }
            }
          }
        }
      }
      keep = true;
    } finally {
      // Pending jobs may still own directory entries after an installation failure.
      await Promise.all(pending);
      if (this._client.active) {
        await this._client.requestNativeStream({ action: 'releasePreparedRoots', key, keep }).promise;
      }
    }
  }

  private async _readStartup(
    request: NativeStreamRequest,
    signal: AbortSignal | undefined
  ): Promise<NativeStreamResult> {
    signal?.throwIfAborted();
    const read = async () => {
      const operation: ResourceOperation<NativeStreamResult> = this._client.requestNativeStream(request);
      signal?.addEventListener('abort', operation.cancel, { once: true });
      try {
        return await operation.promise;
      } finally {
        signal?.removeEventListener('abort', operation.cancel);
      }
    };
    return this._loader ? this._loader.reads.run(signal, read) : read();
  }

  async prepareColorFormat(format: SurfaceColorFormat): Promise<void> {
    await Promise.all([
      this._gpuRaster === undefined ? this._opaqueProgram!.prepareColorFormat(format) : undefined,
      this._glassProgram?.prepareColorFormat(format),
    ]);
  }

  adoptColorFormat(format: SurfaceColorFormat, scale: number): void {
    if (this._gpuRaster === undefined) {
      for (const row of this._sets) {
        row.primitive.adoptColorFormat(format, scale);
        this._gpuCompact?.refreshSurface(row.inputIndex);
      }
    } else {
      this._gpuRaster.setColorScale(scale);
    }
    for (const row of this._glass) {
      row.primitive.adoptColorFormat(format, scale);
    }
  }

  async prepareTemporal(owner: TemporalGeometry): Promise<void> {
    this._temporalOwners.add(owner);
    await Promise.all([
      this._gpuRaster === undefined ? this._opaqueProgram!.prepareTemporal(owner.uniforms.layout) : undefined,
      this._glassProgram?.prepareTemporal(owner.uniforms.layout),
    ]);
    if (this._gpuRaster !== undefined) {
      return;
    }
    for (const row of this._sets) {
      if (!this._temporalOwners.has(owner)) {
        return;
      }
      await row.primitive.prepareTemporal(owner);
    }
  }

  adoptTemporal(owner: TemporalGeometry | undefined): void {
    if (this._gpuRaster === undefined) {
      for (const row of this._sets) {
        row.primitive.adoptTemporal(owner);
        this._gpuCompact?.refreshSurface(row.inputIndex);
      }
    }
    for (const row of this._glass) {
      row.primitive.adoptTemporal(owner);
    }
  }

  releaseTemporal(owner: TemporalGeometry): void {
    this._temporalOwners.delete(owner);
    if (this._gpuRaster === undefined) {
      for (const row of this._sets) {
        row.primitive.releaseTemporal(owner);
        this._gpuCompact?.refreshSurface(row.inputIndex);
      }
    }
    for (const row of this._glass) {
      row.primitive.releaseTemporal(owner);
    }
  }

  get drawableCount(): number {
    return this._sets.length + this._glass.length;
  }

  /** Borrow one ordered surface list;opaque native ranges precede distance-sorted,depth-read-only ordinary glass. */
  prepareFrame(
    camera: Camera,
    view: FrameView = camera.frameView,
    sharedGlass?: NativeGlassDraw[] | false
  ): readonly IndexedDraw[] {
    this._viewUniforms!.prepareFrame(view);
    if (this._gpuFeedback?.failure !== undefined) {
      throw this._gpuFeedback.failure;
    }
    let selectionPending = false;
    for (const { selection } of this._gpuSelections) {
      selection.prepareFrame(camera, this._backend.height);
      selectionPending ||= selection.needsEncode;
    }
    this._gpuSelectionPending = selectionPending;
    const publication = this._publication;
    if (publication !== undefined && !publication.complete) {
      const feedback = this._gpuFeedback!;
      const snapshot = feedback.pending || selectionPending ? 0 : feedback.snapshots;
      if (publication.stage(snapshot)) {
        this._lastGlassView = -1;
      }
    }
    // GPU opaque selection owns its own view. Borrow CPU planes only if a consumer needs them.
    const volume =
      this._gpuSelections.length === 0 || sharedGlass !== false
        ? camera.frustum.computeCullingVolume(camera.positionWC, camera.directionWC, camera.upWC)
        : undefined;
    let count = 0;
    if (this._gpuRaster === undefined) {
      const natives = publication?.nativeDraws ?? this._sets;
      for (const row of natives) {
        let draws: readonly IndexedDraw[];
        if (this._gpuSelections.length === 0) {
          draws = row.set.prepareFrame(camera, view, volume);
        } else {
          row.primitive.prepareFrame(camera, view);
          draws = this._gpuDraws[row.inputIndex]!;
        }
        for (const draw of draws) {
          this._draws[count++] = draw;
        }
      }
    }
    if (sharedGlass === false) {
      this._draws.length = count;
      return this._draws;
    }
    const glass = publication?.glassDraws ?? this._glass;
    if (sharedGlass !== undefined || view.viewRevision !== this._lastGlassView) {
      this._lastGlassView = view.viewRevision;
      for (const row of glass) {
        row.distanceSquared = Cartesian3.distanceSquared(row.center, camera.positionWC);
      }
      // Stable insertion sort of the small ordinary component list;no new per-view arrays or comparator closures.
      for (let index = 1; sharedGlass === undefined && index < glass.length; index++) {
        const row = glass[index]!;
        let target = index;
        while (target > 0 && glass[target - 1]!.distanceSquared < row.distanceSquared) {
          glass[target] = glass[target - 1]!;
          target--;
        }
        glass[target] = row;
      }
    }
    for (const row of glass) {
      let visible = true;
      for (const plane of volume!.planes) {
        if (
          plane.x * row.center.x + plane.y * row.center.y + plane.z * row.center.z + plane.w <
          -row.radius
        ) {
          visible = false;
          break;
        }
      }
      if (visible) {
        if (sharedGlass !== undefined) {
          sharedGlass.push(row);
        } else {
          this._draws[count++] = row.draw;
        }
      }
    }
    this._draws.length = count;
    return this._draws;
  }
  /** Scalar readiness for a phase boundary;normal frame preparation already owns every real demand update. */
  get ready(): boolean {
    if (this._publication !== undefined && !this._publication.complete) {
      return false;
    }
    if (this._gpuSelections.length !== 0) {
      return (
        this._gpuFeedback!.snapshots !== 0 &&
        !this._gpuFeedback!.pending &&
        this._assets.every((set) => set.gpuReady)
      );
    }
    return this._sets.every(
      (row) => row.set.lod.selectionPasses !== 0 && row.set.lod.requestCount === 0 && !row.set.preloadPending
    );
  }
  /** Explicit detached diagnostics;not a render-loop polling protocol. */
  inspect() {
    return {
      resources: this._sets.length,
      geometryResources: this._assets.length,
      glass: this._glass.length,
      glassGeometryResources: this._glassAssets,
      glassOrder: (this._publication?.glassDraws ?? this._glass).map((row) => row.id),
      capacityBytes: this._pool?.capacityBytes,
      physicalBanks: this._pool?.banks.length,
      commands: this._draws.length + (this._gpuRaster?.drawCount ?? 0),
      lodMode: this._gpuSelections.length === 0 ? 'cpu' : 'gpu',
      gpu: this._inspectGpuSelections(),
      compactEncodes: this._gpuCompact?.encodes ?? this._gpuRaster?.encodes,
      feedbackSnapshots: this._gpuFeedback?.snapshots,
      loadingGroups: this._publication?.inspect(),
      sets: this._sets.map((row) => {
        const state = row.set.inspect();
        if (row.shared !== undefined) {
          state.triangles = row.shared.demand.triangles;
        }
        return {
          id: row.placement.id,
          geometryIndex: row.geometryIndex,
          state,
          residency: row.bank.inspectResidency(),
        };
      }),
    };
  }
  private _inspectGpuSelections() {
    const snapshot = this._gpuSelections[0]?.selection.inspect();
    if (snapshot === undefined || this._gpuSelections.length === 1) {
      return snapshot;
    }
    const components: typeof snapshot.components = [];
    for (const [i, { selection, componentIds }] of this._gpuSelections.entries()) {
      const group = i === 0 ? snapshot : selection.inspect();
      for (const [local, state] of group.components.entries()) {
        components[componentIds[local]!] = state;
      }
      if (i !== 0) {
        snapshot.banks += group.banks;
        snapshot.selectionPasses += group.selectionPasses;
        snapshot.selectionWorkgroups += group.selectionWorkgroups;
        snapshot.viewUploads += group.viewUploads;
        snapshot.stateUploads += group.stateUploads;
      }
    }
    return { ...snapshot, components };
  }

  /** Retire only this collection's content;the caller removes its frame provider before awaiting this boundary. */
  destroy(): Promise<void> {
    this._closing ??= this._dispose();
    return this._closing;
  }

  /** Selection and its draw preparation precede the original surface pass on the same encoder. */
  encode(encoder: GPUCommandEncoder): void {
    if (this._gpuSelectionPending) {
      for (const { selection } of this._gpuSelections) {
        selection.encode(encoder);
      }
      if (this._gpuRaster === undefined) {
        this._gpuCompact!.encode(encoder);
      } else {
        this._gpuRaster.encode(encoder);
      }
      this._gpuFeedback!.request();
    }
    this._gpuRaster?.prepareView(this._viewUniforms!);
    this._gpuFeedback!.encode(encoder);
  }

  encodeSurface(
    pass: GPURenderPassEncoder,
    colorFormat: GPUTextureFormat,
    temporal: TemporalGeometry | undefined
  ): void {
    this._gpuRaster?.encodeSurface(pass, colorFormat, temporal);
  }

  settle(submitted: boolean): void {
    this._gpuRaster?.settle(submitted);
    this._gpuFeedback!.settle(submitted);
    if (this._publication?.settle(submitted)) {
      this._lastGlassView = -1;
    }
  }
  private async _dispose(): Promise<void> {
    this._draws.length = 0;
    this._temporalOwners.clear();
    this._backend.clearGeometryWork(this);
    for (const primitive of this._instances) {
      primitive.destroy();
    }
    const jobs = this._assets.map((set) => set.destroy(!this._batchedClose));
    if (!this._loader && this._detailBatch !== undefined) {
      jobs.push(this._detailBatch.close());
    }
    if (this._gpuFeedback !== undefined) {
      jobs.push(this._gpuFeedback.destroy());
    }
    const settled = await Promise.allSettled(jobs);
    this._gpuDraws.length = 0;
    this._gpuRaster?.destroy();
    this._gpuCompact?.destroy();
    for (const { selection } of this._gpuSelections) {
      selection.destroy();
    }
    this._gpuSelections.length = 0;
    this._gpuSelectionProgram?.destroy();
    for (const bank of this._unadoptedBanks) {
      bank.destroy();
    }
    this._installationProgram?.destroy();
    for (const row of this._glass) {
      row.primitive.destroy();
    }
    if (this._placementPages !== undefined) {
      this._backend.releaseUniformPageSet(this._placementPages);
    }
    this._glassProgram?.destroy();
    this._opaqueProgram?.destroy();
    this._viewUniforms?.destroy();
    for (const buffer of this._buffers) {
      this._backend.releaseBufferResource(buffer);
    }
    for (const block of this._gpuGlass) {
      block.release();
    }
    if (!this._loader) {
      await this._gpuDecoder?.destroy();
    }
    this._pool?.destroy();
    for (const key of this._unadoptedKeys) {
      if (this._client.active) {
        await this._client.requestNativeStream({ action: 'close', key }).promise;
      }
    }
    if (this._batchedClose && this._client.active && this._assets.length !== 0) {
      // Release the collection's stream entries through one native credit after Scene installs have retired.
      await this._client.requestNativeStream({
        action: 'closeMany',
        keys: this._assets.map((set) => set.streamKey),
      }).promise;
    }
    const failed = settled.filter((row): row is PromiseRejectedResult => row.status === 'rejected');
    if (failed.length !== 0) {
      throw new AggregateError(
        failed.map((row) => row.reason),
        'Native collection resource close failed after GPU cleanup.'
      );
    }
  }
}
