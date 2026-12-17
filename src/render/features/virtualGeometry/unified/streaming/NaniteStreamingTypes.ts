import type { BoundingSphere, Matrix4 } from '@cesium/core';
import type { MeshoptGpuInput } from '../../../../gpu/codecs/MeshoptGpuDecoder.js';
import type { NaniteLoaderGroup } from '../../../../resources/NaniteLoaderGroup.js';
import type { MzttReadRequest, PreparedMzttTile } from '../../../../../shared/nanite/MzttTile.js';
import type { NativeGeometryData } from '../../../../../shared/nanite/NativeGeometry.js';
import {
  nativeLodClusterCount,
  nativeLodClusterStride,
  type NativeLodDirectory,
} from '../../../../../shared/nanite/NativeLodDirectory.js';
import type { NativePreparedBlock } from '../../../../../shared/nanite/NativePreparedRoots.js';
import type {
  FeatureDescriptor,
  NativePreparedPageRoutes,
  NativeStreamPageResult,
  NativeStreamResult,
} from '../../../../../shared/nanite/NativeStream.js';
import type { NativeRootPrimitive } from '../../NativeRootPrimitive.js';
import type { ResolveMztt } from '../../mztt/MzttPick.js';
import type { MzttDetailCandidate, TileComponent } from '../../mztt/readTilePlacement.js';
import type {
  NanitePoolPageOwner,
  ResidentPageHandle,
  ResolvedVertexTarget,
} from '../NanitePagePool.js';
import type { NaniteInstanceHandle, NaniteResourceHandle } from '../NaniteSceneTable.js';

export const MIB = 1024 * 1024;
export const OPENING_PIXELS = 2;
export const CLOSING_PIXELS = 1;
export const INITIAL_OPEN_GROUP = 2;
export const BURST_RECOVERY_WINDOW_MS = 1000;
export const OUTSIDE_RETENTION_MS = 2000;
export const MAXIMUM_OUTSIDE_ENTRIES = 32;
export const RELAXED_MAXIMUM_OUTSIDE_ENTRIES = 256;
export const MAX_ROOT_BATCH_PAGES = 32;
export const MAX_DETAIL_FETCH_PAGES = 12;
export const MAX_DETAIL_BATCH_BYTES = 8 * MIB;
export const MAX_DETAIL_INSTALLS_PER_FRAME = 4;
export const BURST_DETAIL_INSTALLS_PER_FRAME = 6;
export const ACTIVE_STYLE_DETAIL_INSTALLS_PER_FRAME = 2;
export const MAX_DETAIL_INSTALL_MS_PER_FRAME = 1.2;
export const BURST_DETAIL_INSTALL_MS_PER_FRAME = 1.5;
export const ACTIVE_STYLE_DETAIL_INSTALL_MS_PER_FRAME = 1.0;
export const STEADY_DETAIL_BYTES_PER_FRAME = 512 * 1024;
export const BURST_DETAIL_BYTES_PER_FRAME = 1024 * 1024;
export const ACTIVE_STYLE_DETAIL_BYTES_PER_FRAME = 512 * 1024;
export const MAX_ACTIVE_STYLE_FINE_OPEN_GROUPS = 2;
export const MAX_ACTIVE_STYLE_FINE_OPEN_QUOTA = 4;
export const MAX_ACTIVE_STYLE_READY_DETAIL_BACKLOG = 16;
export const PRIORITY_KEY_DEP_STRIDE = 2251799813685248; // 2^51
export const PRIORITY_KEY_PRIO_STRIDE = 134217728; // 2^27
export const PRIORITY_KEY_SCORE_STRIDE = 4096; // 2^12
export const EVICTED_RELOAD_COOLDOWN_MS = 3500;
export const EVICTED_RESET_MOVE_DIST_SQ = 20 * 20;
export const EVICTED_RESET_FORWARD_DOT = 0.9;

export type PreparedRow = Extract<NativeStreamResult, { kind: 'preparedRoots' }>['rows'][number];

export interface UnifiedPlacement {
  readonly component: number;
  readonly bootInst: NaniteInstanceHandle;
  readonly modelMatrix: Matrix4;
  readonly color: readonly [number, number, number, number];
  readonly cullMode: 0 | 1 | 2;
  readonly blend: boolean;
  readonly bounds: BoundingSphere;
  readonly error: number;
  fineInst?: NaniteInstanceHandle | undefined;
}

export interface ResidentDetailPage {
  readonly handle: ResidentPageHandle;
  installedSerial: number;
  initialPin: boolean;
  readonly pinnedDeps: ResidentDetailPage[];
  readonly vertexStart: number;
  readonly clusterStarts: Uint32Array;
}

export interface UnifiedFineEntry {
  readonly tile: MountedTile;
  readonly row: number;
  readonly geometry: number;
  readonly placements: UnifiedPlacement[];
  readonly pageOwner: NanitePoolPageOwner;
  score: number;
  openPriority: number;
  singleOpen: boolean;
  opening?: AbortController | undefined;
  key?: string | undefined;
  directory?: NativeLodDirectory | undefined;
  routing?: NativePreparedPageRoutes | undefined;
  resource?: NaniteResourceHandle | undefined;
  pages: (ResidentDetailPage | undefined)[];
  wantedMask: Uint32Array;
  usedMask: Uint32Array;
  pagePriority: Uint32Array;
  readonly queuedPages: Set<number>;
  readonly inflightPages: Set<number>;
  readonly evictedUntilMs: Map<number, number>;
  error?: unknown;
  retired: boolean;
}

export interface MountedBootInstance {
  readonly component: number;
  readonly geometry: number;
  readonly modelMatrix: Matrix4;
  readonly handle: NaniteInstanceHandle;
  readonly blend: boolean;
  readonly alpha: number;
  fineEntry?: UnifiedFineEntry | undefined;
}

export interface MountedTile {
  readonly modelId: number | undefined;
  readonly request: MzttReadRequest;
  readonly catalog: NativePreparedBlock | undefined;
  readonly featureDescriptor: FeatureDescriptor | undefined;
  readonly components: readonly TileComponent[];
  readonly pickResolve: ResolveMztt;
  readonly loader: NaniteLoaderGroup;
  readonly bootResources: NaniteResourceHandle[];
  readonly bootResByGeom: Map<number, NaniteResourceHandle>;
  readonly bootPages: ResidentPageHandle[];
  readonly bootPageByGeom: Map<number, ResidentPageHandle>;
  geomMaxHalfByGeom?: Map<number, readonly [number, number, number]>;
  nodeCentroidByGeom?: Map<number, { readonly quantHeader: Float32Array; readonly words: Uint32Array }>;
  refitEdgeWidthBytes?: 2 | 4;
  refitEdgeWords?: Uint32Array;
  refitByGeom?: Map<
    number,
    {
      readonly childCount: number;
      readonly leafMetaWords: Uint32Array;
      readonly firstEdge: number;
    }
  >;
  transformActive: boolean;
  readonly bootInstances: MountedBootInstance[];
  readonly fineEntries: UnifiedFineEntry[];
  readonly fineByRow: Map<number, UnifiedFineEntry>;
  readonly fineEntriesByGeom: Map<number, UnifiedFineEntry[]>;
  readonly openGroups: Map<AbortController, Promise<void>>;
  lastFineGroupMs: number | undefined;
  next?: UnifiedFineEntry | undefined;
  visible: boolean;
  destroyed: boolean;
}

export interface ReadyDetailItem {
  readonly entry: UnifiedFineEntry;
  readonly pageIndex: number;
  readonly result: NativeStreamPageResult;
}

export interface UnifiedMountTileOptions {
  readonly modelId?: number;
  readonly featureDescriptor?: FeatureDescriptor | undefined;
  readonly prepared: PreparedMzttTile;
  readonly request: MzttReadRequest;
  readonly catalog: NativePreparedBlock | undefined;
  readonly components: readonly TileComponent[];
  readonly detailCandidates: readonly MzttDetailCandidate[];
  readonly pickResolve: ResolveMztt;
  readonly loader: NaniteLoaderGroup;
  readonly signal: AbortSignal;
  readonly prepareIndexedGlass?: (primitive: NativeRootPrimitive, signal: AbortSignal) => Promise<void>;
}

export function buildMeshoptInputs(data: NativeGeometryData): readonly MeshoptGpuInput[] {
  const encoding = data.encoding!;
  return encoding.chunks.map((chunk) => ({
    source: new Uint8Array(data.source, chunk.byteOffset, chunk.storedByteLength),
    mode: encoding.mode,
    stride: encoding.stride,
    byteLength: chunk.byteLength,
    paddedByteLength: chunk.paddedByteLength,
  }));
}

export function extractPageClusterVertexStarts(page: NativeLodDirectory['pages'][number]): Uint32Array {
  const count = nativeLodClusterCount(page.clusters);
  const out = new Uint32Array(count);
  const rows = page.clusters;
  if (rows instanceof Uint32Array) {
    for (let i = 0; i < count; i++) {
      out[i] = rows[i * nativeLodClusterStride + 3]!;
    }
  } else {
    for (let i = 0; i < count; i++) {
      out[i] = rows[i]!.vertexBase;
    }
  }
  return out;
}

export function resolveInPage(
  page: ResidentDetailPage,
  info: NativeLodDirectory['pages'][number],
  logicalVertex: number
): ResolvedVertexTarget | undefined {
  if (logicalVertex < page.vertexStart || logicalVertex >= page.vertexStart + info.vertexCount) {
    return undefined;
  }
  const starts = page.clusterStarts;
  // Cluster vertex bases within a page are monotonically non-decreasing; binary search locates owner cluster.
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (starts[mid]! <= logicalVertex) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const placement = page.handle.clusters[lo]!;
  return {
    bank: placement.bank,
    clusterWordOffset: placement.chunkWordOffset,
    localVertex: logicalVertex - starts[lo]!,
  };
}
