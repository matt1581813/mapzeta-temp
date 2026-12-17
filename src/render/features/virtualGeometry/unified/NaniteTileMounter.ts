import { Matrix3, Matrix4 } from '@cesium/core';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import type { MeshoptGpuDecoder } from '../../../gpu/codecs/MeshoptGpuDecoder.js';
import type { UniformPageSet } from '../../../gpu/UniformPageSet.js';
import type { ResourceClient } from '../../../resources/ResourceClient.js';
import type { NativeGeometryData } from '../../../../shared/nanite/NativeGeometry.js';
import type { NativeLodDirectory } from '../../../../shared/nanite/NativeLodDirectory.js';
import type { DecodedFeatureBounds } from '../../../../shared/nanite/NativeStream.js';
import type { ModelViewUniforms } from '../../model/ModelViewUniforms.js';
import { StaticModelProgram } from '../../model/StaticModelProgram.js';
import { NativeRootPrimitive } from '../NativeRootPrimitive.js';
import type { ResolveMztt } from '../mztt/MzttPick.js';
import type { MzttDetailCandidate } from '../mztt/readTilePlacement.js';
import type { ResidentTile } from '../mztt/TileGpuResidency.js';
import type { NaniteFeatureTransformPass } from './NaniteFeatureTransformPass.js';
import type {
  NaniteBatchInstallItem,
  NaniteBatchInstallTransaction,
  NanitePagePool,
  NanitePoolPageOwner,
  ReservedPage,
  ResidentPageHandle,
} from './NanitePagePool.js';
import {
  buildBootstrapRootDirectory,
  computeQuantizedClusterBoxes,
  type NaniteInstanceHandle,
  type NaniteResourceHandle,
  type NaniteSceneTable,
} from './NaniteSceneTable.js';
import type {
  NaniteStyleController,
  StyleMutationOutcome,
  StyleResidentPageInfo,
} from './NaniteStyleController.js';
import type { NaniteSourceStagingRing } from './streaming/NaniteSourceStagingRing.js';
import {
  MAX_DETAIL_BATCH_BYTES,
  MAX_ROOT_BATCH_PAGES,
  buildMeshoptInputs,
  type MountedBootInstance,
  type MountedTile,
  type UnifiedFineEntry,
  type UnifiedMountTileOptions,
} from './streaming/NaniteStreamingTypes.js';

export interface NaniteTileMountHost {
  readonly backend: WebGPUBackend;
  readonly resources: ResourceClient;
  readonly pool: NanitePagePool;
  readonly scene: NaniteSceneTable;
  readonly styles: NaniteStyleController;
  readonly viewUniforms: ModelViewUniforms;
  readonly staging: NaniteSourceStagingRing;
  readonly tiles: Set<MountedTile>;
  readonly instanceMeta: Map<number, { readonly component: number; readonly resolve: ResolveMztt }>;
  isClosed(): boolean;
  isExplodeOrCustomActive(): boolean;
  getTransformPass(): NaniteFeatureTransformPass | undefined;
  getDecoder(): Promise<MeshoptGpuDecoder>;
  getOrCreatePlacementPages(): UniformPageSet;
  getOrCreateGlassProgram(): Promise<StaticModelProgram>;
  getOrCreateSurfaceProgram(): Promise<StaticModelProgram>;
  adjustVisibleGlassCount(delta: number): void;
  evictOldestOutsideEntry(): boolean;
  handleDetailPageEvicted(entry: UnifiedFineEntry, pageIndex: number): void;
  releaseFineGpu(entry: UnifiedFineEntry, restoreBoot: boolean): void;
  recordPickSlots(pageIndex: number, clusterSlots: Uint32Array): void;
  clearPickSlots(clusterSlots: Uint32Array): void;
  triggerBurst(nowMs: number): void;
  markReselectAndFeedback(): void;
  applyStyleMutationOutcome(outcome: StyleMutationOutcome): void;
}

const _tmpMat3 = new Matrix3();

function _uploadRawBuffer(
  backend: WebGPUBackend,
  bytes: ArrayBuffer,
  usage: GPUBufferUsageFlags,
  tracker: GPUBuffer[]
): GPUBuffer {
  const buffer = backend.createBufferResource({
    size: bytes.byteLength,
    usage,
    mappedAtCreation: true,
  });
  tracker.push(buffer);
  new Uint8Array(buffer.getMappedRange()).set(new Uint8Array(bytes));
  buffer.unmap();
  return buffer;
}

export function applyPrecomputedBoundsToResource(
  scene: NaniteSceneTable,
  transformPass: NaniteFeatureTransformPass | undefined,
  tile: MountedTile,
  geometry: number,
  resource: NaniteResourceHandle,
  isFine: boolean,
  directory?: NativeLodDirectory
): void {
  const gh = tile.geomMaxHalfByGeom?.get(geometry);
  if (gh !== undefined) {
    scene.setResourceExplodeGeomHalf(resource, gh[0], gh[1], gh[2]);
  }
  if (isFine) {
    const nb = tile.nodeCentroidByGeom?.get(geometry);
    if (nb !== undefined && nb.words.length === resource.nodeCount * 4 * 3) {
      scene.setResourceNodeCentroidBounds(resource, nb.quantHeader, nb.words);
    }
    if (
      tile.transformActive &&
      tile.modelId !== undefined &&
      directory !== undefined &&
      transformPass !== undefined &&
      transformPass.hasTile(tile.modelId)
    ) {
      const refit = tile.refitByGeom?.get(geometry);
      const fineEntriesForGeom = tile.fineEntriesByGeom.get(geometry);
      const isSinglePlacement =
        fineEntriesForGeom !== undefined &&
        fineEntriesForGeom.length === 1 &&
        fineEntriesForGeom[0]!.placements.length <= 1;
      if (isSinglePlacement && refit !== undefined && refit.childCount === resource.nodeCount * 4) {
        const dynSlotBase = scene.allocateResourceDynNodeBounds(resource);
        scene.activateResourceDynNodeBounds(resource);
        const rootsInfo = scene.getResourceRootsInfo(resource);
        transformPass.registerTileRefitResource(tile.modelId, {
          resourceSlot: resource.resourceSlot,
          dynSlotBase,
          nodeBaseWord: scene.getResourceNodeBase(resource),
          leafMetaWords: refit.leafMetaWords,
          firstEdge: refit.firstEdge,
          directory,
          rootsWordRel: rootsInfo.rootsWordRel,
          rootCount: rootsInfo.rootCount,
        });
      }
    }
  }
}

export function syncTileRefitRegistration(
  scene: NaniteSceneTable,
  transformPass: NaniteFeatureTransformPass | undefined,
  tile: MountedTile,
  active: boolean,
  markReselectAndFeedback: () => void
): void {
  if (tile.modelId === undefined) {
    return;
  }
  if (active) {
    if (
      tile.refitByGeom === undefined ||
      tile.refitEdgeWords === undefined ||
      tile.refitEdgeWidthBytes === undefined ||
      transformPass === undefined ||
      !transformPass.hasTile(tile.modelId)
    ) {
      return;
    }
    transformPass.setTileRefitEdges(tile.modelId, tile.refitEdgeWords, tile.refitEdgeWidthBytes);
    for (let i = 0; i < tile.fineEntries.length; i++) {
      const fe = tile.fineEntries[i]!;
      if (
        !fe.retired &&
        fe.placements.length <= 1 &&
        fe.resource !== undefined &&
        fe.directory !== undefined
      ) {
        const refit = tile.refitByGeom.get(fe.geometry);
        if (refit !== undefined && refit.childCount === fe.resource.nodeCount * 4) {
          const dynSlotBase = scene.allocateResourceDynNodeBounds(fe.resource);
          scene.activateResourceDynNodeBounds(fe.resource);
          const rootsInfo = scene.getResourceRootsInfo(fe.resource);
          transformPass.registerTileRefitResource(tile.modelId, {
            resourceSlot: fe.resource.resourceSlot,
            dynSlotBase,
            nodeBaseWord: scene.getResourceNodeBase(fe.resource),
            leafMetaWords: refit.leafMetaWords,
            firstEdge: refit.firstEdge,
            directory: fe.directory,
            rootsWordRel: rootsInfo.rootsWordRel,
            rootCount: rootsInfo.rootCount,
          });
        }
      }
    }
    markReselectAndFeedback();
  } else {
    for (let i = 0; i < tile.fineEntries.length; i++) {
      const fe = tile.fineEntries[i]!;
      if (!fe.retired && fe.resource !== undefined) {
        scene.deactivateResourceDynNodeBounds(fe.resource);
      }
    }
  }
}

export function applyPrecomputedBoundsToTile(
  scene: NaniteSceneTable,
  transformPass: NaniteFeatureTransformPass | undefined,
  tile: MountedTile,
  bounds: DecodedFeatureBounds,
  markReselectAndFeedback: () => void
): void {
  if (bounds.geomMaxHalfWords !== undefined && bounds.geomMaxHalfWords.length >= 4) {
    const w = bounds.geomMaxHalfWords;
    const f = new Float32Array(w.buffer, w.byteOffset, w.length);
    const map = new Map<number, readonly [number, number, number]>();
    for (let i = 0; i + 3 < w.length; i += 4) {
      map.set(w[i]!, [f[i + 1]!, f[i + 2]!, f[i + 3]!]);
    }
    tile.geomMaxHalfByGeom = map;
  }
  if (
    bounds.hasNodeBounds &&
    bounds.nodeGeoms !== undefined &&
    bounds.nodeQuantHeader !== undefined &&
    bounds.nodeCentroidWords !== undefined
  ) {
    const map = new Map<number, { readonly quantHeader: Float32Array; readonly words: Uint32Array }>();
    const quantHeader = bounds.nodeQuantHeader;
    const allWords = bounds.nodeCentroidWords;
    for (let i = 0; i < bounds.nodeGeoms.length; i++) {
      const g = bounds.nodeGeoms[i]!;
      const start = g.startRecord * 3;
      const end = start + g.childCount * 3;
      if (end <= allWords.length) {
        map.set(g.geometry, { quantHeader, words: allWords.subarray(start, end) });
      }
    }
    tile.nodeCentroidByGeom = map;
  }
  if (
    bounds.hasNodeRefit &&
    bounds.refitGeoms !== undefined &&
    bounds.refitLeafMetaWords !== undefined &&
    bounds.refitEdgeWords !== undefined &&
    bounds.refitEdgeWidthBytes !== undefined
  ) {
    const map = new Map<
      number,
      { readonly childCount: number; readonly leafMetaWords: Uint32Array; readonly firstEdge: number }
    >();
    const allMeta = bounds.refitLeafMetaWords;
    for (let i = 0; i < bounds.refitGeoms.length; i++) {
      const g = bounds.refitGeoms[i]!;
      const end = g.firstLeaf + g.leafCount;
      if (end <= allMeta.length) {
        map.set(g.geometry, {
          childCount: g.childCount,
          leafMetaWords: allMeta.subarray(g.firstLeaf, end),
          firstEdge: g.firstEdge,
        });
      }
    }
    tile.refitByGeom = map;
    tile.refitEdgeWords = bounds.refitEdgeWords;
    tile.refitEdgeWidthBytes = bounds.refitEdgeWidthBytes;
  }
  for (const [geom, res] of tile.bootResByGeom) {
    applyPrecomputedBoundsToResource(scene, transformPass, tile, geom, res, false);
  }
  for (let i = 0; i < tile.fineEntries.length; i++) {
    const fe = tile.fineEntries[i]!;
    if (!fe.retired && fe.resource !== undefined) {
      applyPrecomputedBoundsToResource(scene, transformPass, tile, fe.geometry, fe.resource, true, fe.directory);
    }
  }
  if (tile.transformActive) {
    syncTileRefitRegistration(scene, transformPass, tile, true, markReselectAndFeedback);
  }
  markReselectAndFeedback();
}

/**
 * Mount a prepared MZTT tile into the unified Nanite runtime, installing bootstrap pages,
 * creating scene instances and indexed glass fallbacks, and registering MZFT style/refit hooks.
 */
export async function mountNaniteTile(
  host: NaniteTileMountHost,
  options: UnifiedMountTileOptions
): Promise<ResidentTile> {
  if (host.isClosed()) {
    throw new Error('NaniteUnifiedRuntime is destroyed.');
  }
  const {
    modelId,
    featureDescriptor,
    prepared,
    request,
    catalog,
    components,
    detailCandidates,
    pickResolve,
    loader,
    signal,
    prepareIndexedGlass,
  } = options;
  signal.throwIfAborted();

  const bootResources: NaniteResourceHandle[] = [];
  const bootPages: ResidentPageHandle[] = [];
  const bootPageByGeom = new Map<number, ResidentPageHandle>();
  const bootInstances: MountedBootInstance[] = [];
  const indexedGlass: NativeRootPrimitive[] = [];
  const glassBuffers: GPUBuffer[] = [];

  const cleanupLocal = () => {
    for (const item of bootInstances) {
      host.instanceMeta.delete(item.handle.instanceId);
      host.scene.removeInstance(item.handle);
      if (item.blend) {
        host.adjustVisibleGlassCount(-1);
      }
    }
    for (const handle of bootPages) {
      host.clearPickSlots(handle.clusterSlots);
      host.pool.releasePage(handle, true);
    }
    for (const res of bootResources) {
      host.scene.unregisterResource(res);
    }
    for (const prim of indexedGlass) {
      prim.destroy();
    }
    for (const buf of glassBuffers) {
      host.backend.releaseBufferResource(buf);
    }
  };

  try {
    const uniqueNativeGeoms: number[] = [];
    const uniqueGlassGeoms: number[] = [];
    const seenGeom = new Set<number>();
    for (const comp of components) {
      if (seenGeom.has(comp.geometry)) {
        continue;
      }
      seenGeom.add(comp.geometry);
      const geom = prepared.geometries[comp.geometry]!;
      if (geom.kind === 'native') {
        uniqueNativeGeoms.push(comp.geometry);
      } else {
        uniqueGlassGeoms.push(comp.geometry);
      }
    }

    const geomResource = new Map<number, NaniteResourceHandle>();
    const bootOwner: NanitePoolPageOwner = { onPageEvicted() {} };

    const align = host.backend.device.limits.minStorageBufferOffsetAlignment;
    const alignBytes = (bytes: number) => Math.ceil(bytes / align) * align;

    interface PendingBootGeom {
      readonly geomIndex: number;
      readonly data: NativeGeometryData;
      readonly boxes: Float32Array<ArrayBuffer>;
      readonly directory: NativeLodDirectory<Uint32Array>;
      readonly paddedSize: number;
    }

    const pendingBoots: PendingBootGeom[] = [];
    for (const geomIndex of uniqueNativeGeoms) {
      signal.throwIfAborted();
      const geom = prepared.geometries[geomIndex]!;
      if (geom.kind !== 'native') {
        continue;
      }
      const boxes = computeQuantizedClusterBoxes(geom.data);
      const directory = buildBootstrapRootDirectory(geom.data, `${request.url}#boot${geomIndex}`, boxes);
      if (directory === undefined) {
        continue;
      }
      pendingBoots.push({
        geomIndex,
        data: geom.data,
        boxes,
        directory,
        paddedSize: Math.max(4, Math.ceil(geom.data.source.byteLength / 4) * 4),
      });
    }

    let cursor = 0;
    while (cursor < pendingBoots.length) {
      signal.throwIfAborted();
      const batch: PendingBootGeom[] = [];
      let batchBytes = 0;
      const firstEncoded = pendingBoots[cursor]!.data.encoding !== undefined;
      while (cursor < pendingBoots.length && batch.length < MAX_ROOT_BATCH_PAGES) {
        const item = pendingBoots[cursor]!;
        if ((item.data.encoding !== undefined) !== firstEncoded) {
          break;
        }
        const alignedStep = alignBytes(item.paddedSize);
        if (batch.length > 0 && batchBytes + alignedStep > MAX_DETAIL_BATCH_BYTES) {
          break;
        }
        batch.push(item);
        batchBytes += alignedStep;
        cursor++;
      }

      const reservedList: ReservedPage[] = [];
      let decodedBatch: Awaited<ReturnType<MeshoptGpuDecoder['decodeBlocks']>> | undefined;
      let stagingBacking: ManagedBufferBacking | undefined;
      let accepted = false;
      let tx: NaniteBatchInstallTransaction | undefined;

      try {
        let sourceBuffer: GPUBuffer;
        const ranges: { offset: number; size: number }[] = [];

        if (firstEncoded) {
          const decoder = await host.getDecoder();
          signal.throwIfAborted();
          decodedBatch = await decoder.decodeBlocks(
            batch.map((item) => buildMeshoptInputs(item.data)),
            signal
          );
          sourceBuffer = decodedBatch.buffer;
          for (const r of decodedBatch.ranges) {
            ranges.push(r);
          }
        } else {
          let offset = 0;
          for (const item of batch) {
            const aligned = alignBytes(offset);
            ranges.push({ offset: aligned, size: item.paddedSize });
            offset = aligned + item.paddedSize;
          }
          const staged = host.staging.stageBytes(offset, 'nanite unified bootstrap staging', (dst) => {
            for (let i = 0; i < batch.length; i++) {
              dst.set(new Uint8Array(batch[i]!.data.source), ranges[i]!.offset);
            }
          });
          if (staged === undefined) {
            throw new RangeError('Bootstrap staging rejected');
          }
          stagingBacking = staged.transient;
          sourceBuffer = staged.buffer;
        }

        for (let i = 0; i < batch.length; i++) {
          const item = batch[i]!;
          let reserved = host.pool.planAndReservePage(bootOwner, i, item.data, 0, {
            clusterBounds: item.boxes,
            cullMode: 0,
            blend: false,
          });
          if (reserved === undefined && host.evictOldestOutsideEntry()) {
            reserved = host.pool.planAndReservePage(bootOwner, i, item.data, 0, {
              clusterBounds: item.boxes,
              cullMode: 0,
              blend: false,
            });
          }
          if (reserved === undefined) {
            throw new RangeError('Unified Nanite page pool exhausted during bootstrap installation.');
          }
          reservedList.push(reserved);
        }

        const installItems: NaniteBatchInstallItem[] = [];
        for (let i = 0; i < batch.length; i++) {
          installItems.push({
            reserved: reservedList[i]!,
            sourceBinding: { buffer: sourceBuffer, offset: ranges[i]!.offset, size: ranges[i]!.size },
            rawParameters: batch[i]!.data.parameters,
          });
        }
        const encoder = host.backend.createTextureWorkEncoder();
        tx = host.pool.encodeInstallBatch(encoder, installItems);
        host.backend.submitTextureWork(encoder);
        accepted = true;
      } finally {
        const handles = tx !== undefined ? tx.settle(accepted) : [];
        for (const handle of handles) {
          if (handle !== undefined) {
            const item = batch[handle.pageKey]!;
            bootPages.push(handle);
            const res = host.scene.registerResource(item.directory);
            bootResources.push(res);
            host.scene.setPageResidency(res, 0, handle.clusterSlots);
            host.recordPickSlots(0, handle.clusterSlots);
            bootPageByGeom.set(item.geomIndex, handle);
            geomResource.set(item.geomIndex, res);
          }
        }
        if (tx === undefined) {
          for (const reserved of reservedList) {
            host.pool.releaseReservation(reserved);
          }
        }
        decodedBatch?.release();
        if (stagingBacking !== undefined) {
          host.backend.buffers!.releaseBacking(stagingBacking);
        }
      }
    }

    const rawMeshes = new Map<
      number,
      { readonly positions: GPUBuffer; readonly indices: GPUBuffer; readonly indexCount: number }
    >();
    for (const geomIndex of uniqueGlassGeoms) {
      const geom = prepared.geometries[geomIndex]!;
      if (geom.kind !== 'glass') {
        continue;
      }
      const pos = _uploadRawBuffer(
        host.backend,
        geom.positions,
        GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE,
        glassBuffers
      );
      const idx = _uploadRawBuffer(
        host.backend,
        geom.indices,
        GPUBufferUsage.INDEX | GPUBufferUsage.STORAGE,
        glassBuffers
      );
      rawMeshes.set(geomIndex, { positions: pos, indices: idx, indexCount: geom.indices.byteLength / 4 });
    }

    const compToDetail = new Map<number, MzttDetailCandidate>();
    for (const c of detailCandidates) {
      compToDetail.set(c.index, c);
    }

    const fineByRow = new Map<number, UnifiedFineEntry>();
    const fineEntries: UnifiedFineEntry[] = [];
    const fineEntriesByGeom = new Map<number, UnifiedFineEntry[]>();
    const mounted: MountedTile = {
      modelId,
      request,
      catalog,
      featureDescriptor,
      components,
      pickResolve,
      loader,
      bootResources,
      bootResByGeom: geomResource,
      bootPages,
      bootPageByGeom,
      bootInstances,
      fineEntries,
      fineByRow,
      fineEntriesByGeom,
      openGroups: new Map(),
      lastFineGroupMs: undefined,
      visible: true,
      destroyed: false,
      transformActive: false,
    };

    const ensureFineEntry = (row: number, geometry: number): UnifiedFineEntry => {
      let existing = fineByRow.get(row);
      if (existing === undefined) {
        existing = {
          tile: mounted,
          row,
          geometry,
          placements: [],
          pageOwner: {
            onPageEvicted: (pageIndex) => host.handleDetailPageEvicted(existing!, pageIndex),
          },
          score: 0,
          openPriority: 0,
          singleOpen: false,
          pages: [],
          wantedMask: new Uint32Array(2),
          usedMask: new Uint32Array(2),
          pagePriority: new Uint32Array(0),
          queuedPages: new Set(),
          inflightPages: new Set(),
          evictedUntilMs: new Map(),
          retired: false,
        };
        fineByRow.set(row, existing);
        fineEntries.push(existing);
        let geomList = fineEntriesByGeom.get(geometry);
        if (geomList === undefined) {
          geomList = [];
          fineEntriesByGeom.set(geometry, geomList);
        }
        geomList.push(existing);
      }
      return existing;
    };

    for (let compIdx = 0; compIdx < components.length; compIdx++) {
      signal.throwIfAborted();
      const comp = components[compIdx]!;
      const geom = prepared.geometries[comp.geometry]!;
      if (geom.kind === 'glass') {
        const placementPages = host.getOrCreatePlacementPages();
        const program = comp.blend
          ? await host.getOrCreateGlassProgram()
          : await host.getOrCreateSurfaceProgram();
        const prim = await NativeRootPrimitive.create(
          host.backend,
          rawMeshes.get(comp.geometry)!,
          comp.matrix,
          comp.color,
          comp.doubleSided,
          comp.blend,
          placementPages,
          host.viewUniforms,
          program
        );
        indexedGlass.push(prim);
        if (prepareIndexedGlass !== undefined) {
          await prepareIndexedGlass(prim, signal);
        }
        continue;
      }

      const res = geomResource.get(comp.geometry);
      if (res === undefined) {
        continue;
      }
      const det = Matrix3.determinant(Matrix4.getMatrix3(comp.matrix, _tmpMat3));
      const cullMode: 0 | 1 | 2 = comp.doubleSided ? 2 : det < 0 ? 1 : 0;
      const color: readonly [number, number, number, number] = [
        comp.color[0] ?? 1,
        comp.color[1] ?? 1,
        comp.color[2] ?? 1,
        comp.color[3] ?? 1,
      ];
      const inst = host.scene.addInstance(res, {
        modelMatrix: comp.matrix,
        color,
        cullMode,
        blend: comp.blend,
        visible: true,
      });
      if (comp.blend) {
        host.adjustVisibleGlassCount(1);
      }
      host.instanceMeta.set(inst.instanceId, { component: compIdx, resolve: pickResolve });

      const detailCand = compToDetail.get(compIdx);
      let fineEntry: UnifiedFineEntry | undefined;
      if (detailCand !== undefined && catalog !== undefined) {
        fineEntry = ensureFineEntry(detailCand.row, comp.geometry);
        fineEntry.placements.push({
          component: compIdx,
          bootInst: inst,
          modelMatrix: comp.matrix,
          color,
          cullMode,
          blend: comp.blend,
          bounds: detailCand.bounds,
          error: detailCand.error,
        });
      }
      bootInstances.push({
        component: compIdx,
        geometry: comp.geometry,
        modelMatrix: comp.matrix,
        handle: inst,
        blend: comp.blend,
        alpha: color[3],
        fineEntry,
      });
    }

    signal.throwIfAborted();
    host.tiles.add(mounted);
    if (modelId !== undefined) {
      host.styles.registerTile({
        modelId,
        featureDescriptor,
        components: bootInstances.map((item) => ({
          component: item.component,
          geometry: item.geometry,
          modelMatrix: item.modelMatrix,
          baseBlend: item.blend,
          baseAlpha: item.alpha,
          getActiveInstance: () =>
            item.fineEntry?.placements.find((p) => p.bootInst === item.handle)?.fineInst ?? item.handle,
          getLocalBoundRadius: () => {
            const fineInst = item.fineEntry?.placements.find((p) => p.bootInst === item.handle)?.fineInst;
            const bootR = host.scene.getResourceLocalMaxRadius(item.handle.resource);
            const fineR =
              fineInst !== undefined ? host.scene.getResourceLocalMaxRadius(fineInst.resource) : 0;
            return Math.max(bootR, fineR);
          },
        })),
        isVisible: () => mounted.visible,
        onPrecomputedBoundsReady: (bounds: DecodedFeatureBounds) => {
          if (host.isClosed() || mounted.destroyed) {
            return;
          }
          applyPrecomputedBoundsToTile(
            host.scene,
            host.getTransformPass(),
            mounted,
            bounds,
            () => host.markReselectAndFeedback()
          );
        },
        onTransformActivationChanged: (active: boolean, bounds: DecodedFeatureBounds | undefined) => {
          if (host.isClosed() || mounted.destroyed) {
            return;
          }
          mounted.transformActive = active;
          if (active) {
            if (bounds !== undefined && mounted.refitByGeom === undefined && bounds.hasNodeRefit) {
              applyPrecomputedBoundsToTile(
                host.scene,
                host.getTransformPass(),
                mounted,
                bounds,
                () => host.markReselectAndFeedback()
              );
            }
            syncTileRefitRegistration(
              host.scene,
              host.getTransformPass(),
              mounted,
              true,
              () => host.markReselectAndFeedback()
            );
          } else {
            syncTileRefitRegistration(
              host.scene,
              host.getTransformPass(),
              mounted,
              false,
              () => host.markReselectAndFeedback()
            );
          }
        },
        getResidentPagesForGeometry: (geom: number) => {
          const pages: StyleResidentPageInfo[] = [];
          const geomFineEntries = mounted.fineEntriesByGeom.get(geom);
          // Optimization 3: skip hidden boot page once all placements of this geometry have switched to fine instances.
          let anyBootPlacementActive = false;
          if (geomFineEntries === undefined || geomFineEntries.length === 0) {
            anyBootPlacementActive = true;
          } else {
            for (let f = 0; f < geomFineEntries.length && !anyBootPlacementActive; f++) {
              const fe = geomFineEntries[f]!;
              if (fe.retired || fe.resource === undefined) {
                anyBootPlacementActive = true;
                break;
              }
              for (let p = 0; p < fe.placements.length; p++) {
                if (fe.placements[p]!.fineInst === undefined) {
                  anyBootPlacementActive = true;
                  break;
                }
              }
            }
          }
          const boot = anyBootPlacementActive ? mounted.bootPageByGeom.get(geom) : undefined;
          if (boot !== undefined) {
            pages.push({
              isFine: false,
              geometry: geom,
              pageIndex: 0,
              clusterSlots: boot.clusterSlots,
              handle: boot,
            });
          }
          if (geomFineEntries !== undefined) {
            for (let f = 0; f < geomFineEntries.length; f++) {
              const fe = geomFineEntries[f]!;
              if (fe.retired) {
                continue;
              }
              for (let p = 0; p < fe.pages.length; p++) {
                const resPage = fe.pages[p];
                if (resPage !== undefined) {
                  pages.push({
                    isFine: true,
                    geometry: geom,
                    pageIndex: p,
                    clusterSlots: resPage.handle.clusterSlots,
                    handle: resPage.handle,
                  });
                }
              }
            }
          }
          return pages;
        },
      });
      if (host.isExplodeOrCustomActive()) {
        void host.styles.reconcileTileExplode(modelId).then((out) => {
          if (!host.isClosed() && !mounted.destroyed) {
            host.applyStyleMutationOutcome(out);
          }
        });
      }
    }
    host.triggerBurst(performance.now());
    host.markReselectAndFeedback();

    const hasClusteredGlass = components.some(
      (c) => c.blend && prepared.geometries[c.geometry]!.kind === 'native'
    );

    return {
      unified: true,
      placements: [[]],
      glass: indexedGlass,
      clusteredGlass: hasClusteredGlass,
      setVisible: (visible: boolean) => {
        if (mounted.destroyed || mounted.visible === visible) {
          return;
        }
        mounted.visible = visible;
        for (const item of mounted.bootInstances) {
          const fineInst = item.fineEntry?.placements.find((p) => p.bootInst === item.handle)?.fineInst;
          const target = fineInst ?? item.handle;
          host.scene.setInstanceVisible(target, visible);
          if (item.blend) {
            host.adjustVisibleGlassCount(visible ? 1 : -1);
          }
        }
        if (mounted.modelId !== undefined) {
          host.styles.syncTileVisibility(mounted.modelId);
        }
        host.markReselectAndFeedback();
      },
      destroy: () => unmountNaniteTile(host, mounted, indexedGlass, glassBuffers),
    };
  } catch (error) {
    cleanupLocal();
    throw error;
  }
}

export async function unmountNaniteTile(
  host: NaniteTileMountHost,
  tile: MountedTile,
  indexedGlass: readonly NativeRootPrimitive[],
  glassBuffers: readonly GPUBuffer[]
): Promise<void> {
  tile.destroyed = true;
  host.tiles.delete(tile);
  if (tile.modelId !== undefined) {
    host.styles.unregisterTile(tile.modelId);
  }
  for (const controller of tile.openGroups.keys()) {
    controller.abort();
  }
  for (const entry of tile.fineEntries) {
    entry.opening?.abort();
  }
  await Promise.allSettled([...tile.openGroups.values()]);

  const keysToClose: string[] = [];
  for (const entry of tile.fineEntries) {
    if (entry.key !== undefined && entry.resource !== undefined) {
      keysToClose.push(entry.key);
    }
    host.releaseFineGpu(entry, false);
  }
  for (const item of tile.bootInstances) {
    host.instanceMeta.delete(item.handle.instanceId);
    host.scene.removeInstance(item.handle);
    if (item.blend && tile.visible) {
      host.adjustVisibleGlassCount(-1);
    }
  }
  for (const handle of tile.bootPages) {
    host.clearPickSlots(handle.clusterSlots);
    host.pool.releasePage(handle, true);
  }
  for (const res of tile.bootResources) {
    host.scene.unregisterResource(res);
  }
  for (const prim of indexedGlass) {
    prim.destroy();
  }
  for (const buf of glassBuffers) {
    host.backend.releaseBufferResource(buf);
  }
  if (keysToClose.length > 0 && host.resources.active) {
    await host.resources.requestNativeStream({ action: 'closeMany', keys: keysToClose }).promise;
  }
  if (tile.visible) {
    host.markReselectAndFeedback();
  }
}
