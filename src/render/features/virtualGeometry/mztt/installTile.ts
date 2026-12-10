import { snapshotPlacement, resolveSnapshot, type ResolveMztt } from './MzttPick.js';
import type { PickDraws } from '../../picking/PickPass.js';
import type { IndexedDraw } from '../../../gpu/IndexedDraw.js';
import type { Matrix4 } from '@cesium/core';
import type { NativeGeometryData } from '../../../../shared/nanite/NativeGeometry.js';
import type { MzttGeometry } from '../../../../shared/nanite/MzttTile.js';
import type { NativeLodDirectory } from '../../../../shared/nanite/NativeLodDirectory.js';
import type { NativeStreamPageResult } from '../../../../shared/nanite/NativeStream.js';
import type { UniformPageSet } from '../../../gpu/UniformPageSet.js';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import { ModelViewUniforms } from '../../model/ModelViewUniforms.js';
import { StaticModelProgram } from '../../model/StaticModelProgram.js';
import { NativeGeometryBank } from '../NativeGeometryBank.js';
import type { NaniteStreamingManager, NaniteRegistration } from '../NaniteStreamingManager.js';
import { NativeGeometryPool } from '../NativeGeometryPool.js';
import { NativeGpuClusterRaster } from '../NativeGpuClusterRaster.js';
import { NativeResidencyState } from '../NativeResidencyState.js';
import { NativeRootPrimitive } from '../NativeRootPrimitive.js';
import { nativeModelBufferManagerOptions, prepareNativeStorage } from '../prepareNativeStorage.js';
import { MzttGpuRootRaster } from './MzttGpuRootRaster.js';
import type { ResidentTile } from './TileGpuResidency.js';

export interface TileComponent {
  readonly geometry: number;
  readonly matrix: Matrix4;
  readonly color: readonly number[];
  readonly doubleSided: boolean;
  readonly blend: boolean;
}

/** Install immutable root geometry once. Placement consumers borrow the resulting buffers. */
export async function installTile(
  backend: WebGPUBackend,
  geometries: readonly MzttGeometry[],
  placements: readonly (readonly TileComponent[])[],
  signal: AbortSignal,
  clusterRaster = false,
  streaming?: NaniteStreamingManager
): Promise<ResidentTile> {
  const directories = geometries.map((geometry, index) =>
    geometry.kind === 'native' ? _rootDirectory(geometry.data, String(index)) : undefined
  );
  const rasterPlan =
    clusterRaster && placements.length === 1
      ? _prepareRasterPlan(backend, geometries, directories, placements[0]!)
      : undefined;
  const program = await NativeGeometryBank.prepareInstallationProgram(
    backend,
    (rasterPlan?.storage.banks ?? 0) > 1 || (streaming !== undefined && rasterPlan !== undefined)
  );
  const buffers: GPUBuffer[] = [];
  const banks: (NativeGeometryBank | undefined)[] = [];
  const draws: (NativeRootPrimitive | undefined)[][] = [];
  const glass: NativeRootPrimitive[] = [];
  const surfacePrograms: (StaticModelProgram | undefined)[] = [];
  let registration: NaniteRegistration | undefined;
  let pool: NativeGeometryPool | undefined;
  let raster: MzttGpuRootRaster | undefined;
  let view: ModelViewUniforms | undefined;
  let placementPages: UniformPageSet | undefined;
  function destroy(): void {
    raster?.destroy();
    for (const group of draws) {
      for (const primitive of group) {
        primitive?.destroy();
      }
    }
    for (const bank of banks) {
      bank?.destroy();
    }
    if (registration !== undefined) {
      registration.release();
    } else {
      pool?.destroy();
    }
    for (const buffer of buffers) {
      backend.releaseBufferResource(buffer);
    }
    for (const surface of surfacePrograms) {
      surface?.destroy();
    }
    if (placementPages !== undefined) {
      backend.releaseUniformPageSet(placementPages);
    }
    view?.destroy();
    program.destroy();
  }

  try {
    if (rasterPlan !== undefined) {
      if (backend.buffers === undefined) {
        backend.initializeBufferManager(nativeModelBufferManagerOptions);
      }
      const { vertices, indices, maximumPages, banks } = rasterPlan.storage;
      if (streaming !== undefined) {
        registration = streaming.registerRoots(rasterPlan.native);
        pool = registration.geometry;
      } else {
        pool = NativeGeometryPool.create(backend, vertices, indices, maximumPages, banks);
      }
    }
    const meshes: {
      readonly positions: GPUBuffer;
      readonly indices: GPUBuffer;
      readonly indexCount: number;
    }[] = [];
    let batch: { bank: NativeGeometryBank; root: NativeStreamPageResult }[] = [];
    for (let index = 0; index < geometries.length; index++) {
      signal.throwIfAborted();
      const geometry = geometries[index]!;
      if (geometry.kind === 'glass') {
        meshes[index] = {
          positions: _upload(
            backend,
            geometry.positions,
            GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE,
            buffers
          ),
          indices: _upload(backend, geometry.indices, GPUBufferUsage.INDEX | GPUBufferUsage.STORAGE, buffers),
          indexCount: geometry.indices.byteLength / 4,
        };
        continue;
      }
      const { data } = geometry;
      const directory = directories[index]!;
      const key = directory.resource;
      const bank = await NativeGeometryBank.create(
        backend,
        key,
        directory,
        32 * 1024 * 1024,
        pool,
        undefined,
        program
      );
      banks[index] = bank;
      meshes[index] = { positions: bank.positions, indices: bank.indices, indexCount: directory.indexCount };
      batch.push({ bank, root: { kind: 'page', key, pageIndex: 0, vertexBase: 0, indexBase: 0, data } });
      if (batch.length === 32) {
        await NativeGeometryBank.installRootBatch(backend, batch, signal);
        batch = [];
      }
    }
    if (batch.length !== 0) {
      await NativeGeometryBank.installRootBatch(backend, batch, signal);
    }
    view = await ModelViewUniforms.create(backend);
    if (rasterPlan !== undefined) {
      raster = await MzttGpuRootRaster.create(
        backend,
        view,
        pool!,
        banks,
        rasterPlan.cuts,
        placements[0]!,
        rasterPlan.clusters,
        registration?.index
      );
    }
    for (const components of placements) {
      const group: (NativeRootPrimitive | undefined)[] = [];
      draws.push(group);
      for (const component of components) {
        signal.throwIfAborted();
        if (raster !== undefined && geometries[component.geometry]!.kind === 'native') {
          group.push(undefined);
          continue;
        }
        placementPages ??= backend.createUniformPageSet({
          blockSize: 48,
          pageSlots: 256,
          uploadMode: 'span',
          label: 'MZTT root placements',
        });
        const surface = (surfacePrograms[Number(component.blend)] ??= await StaticModelProgram.create(
          backend,
          component.blend,
          view.layout
        ));
        const primitive = await NativeRootPrimitive.create(
          backend,
          meshes[component.geometry]!,
          component.matrix,
          component.color,
          component.doubleSided,
          component.blend,
          placementPages,
          view,
          surface
        );
        group.push(primitive);
        if (raster !== undefined) {
          glass.push(primitive);
        }
      }
    }
    signal.throwIfAborted();
    function pickIndexed(pick: PickDraws, submitted: ReadonlySet<IndexedDraw>, resolve: ResolveMztt) {
      for (const [i, group] of draws.entries()) {
        for (const [component, surface] of group.entries()) {
          if (!surface) continue;
          const draw = surface.borrowBaseDraw();
          if (!submitted.has(draw)) continue;
          const pose = surface.borrowClusterPlacement();
          if (pose.blend && pose.color[3] === 0) continue;
          const bank = banks[placements[i]![component]!.geometry];
          const snapshot = bank ? snapshotPlacement({ component, bank }) : undefined;
          pick.range(draw, pose.mode - 1, (_, first, vertex) =>
            snapshot
              ? resolveSnapshot(snapshot, 0, first, vertex, resolve)
              : resolve({ component, page: 0xffffffff, cluster: 0, triangle: first / 3, vertex })
          );
        }
      }
    }
    return { placements: draws, view, raster, glass, pickIndexed, destroy };
  } catch (error) {
    destroy();
    throw error;
  }
}

/** The first packet describes an exact fixed cut. Installation-only dependency clusters have no index span. */
function _prepareRasterPlan(
  backend: WebGPUBackend,
  geometries: readonly MzttGeometry[],
  directories: readonly (NativeLodDirectory<Uint32Array> | undefined)[],
  placements: readonly TileComponent[]
) {
  const native = directories.filter((directory) => directory !== undefined);
  if (
    native.length === 0 ||
    placements.some((row) => !row.blend && geometries[row.geometry]!.kind === 'glass')
  ) {
    return undefined;
  }
  const cuts = directories.map((directory) => {
    if (directory === undefined) {
      return undefined;
    }
    const rows = directory.pages[0]!.clusters;
    const spans: number[] = [];
    for (let i = 0; i < rows.length; i += 5) {
      const first = rows[i + 4]!;
      if (first !== 0xffffffff) {
        spans.push(first, rows[i + 1]! * 3, i / 5);
      }
    }
    return Uint32Array.from(spans);
  });
  let clusters = 0;
  let components = 0;
  for (const row of placements) {
    if (cuts[row.geometry] !== undefined) {
      clusters += cuts[row.geometry]!.length / 3;
      components++;
    }
  }
  const limits = backend.device.limits;
  const binding = Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize);
  const vertices = native.reduce((sum, directory) => sum + directory.vertexCount, 0);
  const indices = native.reduce((sum, directory) => sum + directory.indexCount, 0);
  const maximumBankBytes = 32 * 1024 * 1024;
  const bytes = vertices * 24 + indices * 4;
  if (
    clusters === 0 ||
    bytes > maximumBankBytes * 2 ||
    (placements.length + clusters * 3) * 4 > binding ||
    !NativeGpuClusterRaster.supports(backend.device, components, clusters)
  ) {
    return undefined;
  }
  const storage =
    bytes <= maximumBankBytes && Math.max(vertices * 12, indices * 4) <= binding
      ? { vertices, indices, maximumPages: native.length, banks: 1 }
      : prepareNativeStorage(native, { budgetBytes: maximumBankBytes * 2 }, limits);
  // Separate vertex/index ranges can exhaust a BANK before its total byte budget is full.
  // Check the cold load with the same allocator before creating native resources.
  if (storage.banks > 1) {
    const probe = new NativeResidencyState(
      storage.vertices,
      storage.indices,
      storage.maximumPages,
      storage.banks
    );
    if (!native.every((directory) => probe.reserve(directory.vertexCount, directory.indexCount) !== -1)) {
      return undefined;
    }
  }
  return { cuts, clusters, storage, native };
}

function _rootDirectory(data: NativeGeometryData, key: string): NativeLodDirectory<Uint32Array> {
  const clusters = new Uint32Array(data.clusterCount * 5);
  for (let cluster = 0; cluster < data.clusterCount; cluster++) {
    const source = cluster * 64;
    const destination = cluster * 5;
    clusters[destination] = data.parameters[source]!;
    clusters[destination + 1] = data.parameters[source + 1]!;
    clusters[destination + 2] = data.parameters[source + 29]!;
    clusters[destination + 3] = data.parameters[source + 23]!;
    clusters[destination + 4] = data.parameters[source + 24]!;
  }
  return {
    format: 'native-lod-directory-v2',
    engineCommit: '',
    resource: key,
    hierarchy: [],
    roots: [],
    rootReferences: [],
    pageRanges: [],
    groups: [],
    vertexCount: data.vertexCount,
    indexCount: data.triangleCount * 3,
    pages: [
      {
        byteLength: data.source.byteLength,
        dependencies: [],
        vertexBase: 0,
        indexBase: 0,
        vertexCount: data.vertexCount,
        triangleCount: data.triangleCount,
        clusters,
      },
    ],
  };
}

function _upload(
  backend: WebGPUBackend,
  bytes: ArrayBuffer,
  usage: GPUBufferUsageFlags,
  buffers: GPUBuffer[]
): GPUBuffer {
  const buffer = backend.createBufferResource({ size: bytes.byteLength, usage, mappedAtCreation: true });
  buffers.push(buffer);
  new Uint8Array(buffer.getMappedRange()).set(new Uint8Array(bytes));
  buffer.unmap();
  return buffer;
}
