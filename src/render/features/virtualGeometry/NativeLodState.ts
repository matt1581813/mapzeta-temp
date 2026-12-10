import type { CullingVolume, Matrix4 } from '@cesium/core';
import type { Camera } from '../../scene/Camera.js';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import type { NativeLodDirectory } from '../../../shared/nanite/NativeLodDirectory.js';
import { nativeLodClusterStride } from '../../../shared/nanite/NativeLodDirectory.js';
import { projectNativeEdgeScales } from './projectNativeEdgeScales.js';

const installHalfTable = new Float32Array(65536);
for (let i = 0; i < installHalfTable.length; i++) {
  installHalfTable[i] = _half(i);
}

const groupsForNativePage = new WeakMap<NativeLodDirectory, readonly (readonly number[])[]>();

function indexGroupsByPage(directory: NativeLodDirectory): readonly (readonly number[])[] {
  let byPage = groupsForNativePage.get(directory);
  if (byPage !== undefined) {
    return byPage;
  }
  const lists = Array.from({ length: directory.pages.length }, (): number[] => []);
  for (let g = 0; g < directory.groups.length; g++) {
    for (const page of directory.groups[g]!.pages) {
      lists[page]!.push(g);
    }
  }
  byPage = lists;
  groupsForNativePage.set(directory, byPage);
  return byPage;
}

/** Physical-pixel native quality and a coherent whole-cut threshold band, prepared only at configuration changes. */
export interface NativeLodOptions {
  readonly maximumPixelsPerEdge?: number;
  readonly hysteresis?: number;
}
/** Renderer-preparation loan. Geometry arrays are immutable; readiness arrays change only at page transitions. */
export interface NativeLodPreparedData {
  readonly nodeBounds: Float64Array;
  readonly nodeMin: Float64Array;
  readonly nodeMax: Float64Array;
  readonly clusterBounds: Float64Array;
  readonly clusterError: Float64Array;
  readonly indices: Uint32Array;
  readonly triangles: Uint16Array;
  readonly pageClusterBase: Uint32Array;
  readonly partBase: Uint32Array;
  readonly locationGroup: Int16Array;
  readonly locationPart: Int16Array;
  readonly ready: Uint8Array;
  readonly groupsReady: Uint8Array;
  readonly partCounters: Int16Array;
  readonly streamingLeaf: Uint8Array;
}
/** Same-directory and same-instance geometry. Each reader keeps its own selection and residency arrays. */
export type NativeLodGeometryPreparation = Omit<
  NativeLodPreparedData,
  'ready' | 'groupsReady' | 'partCounters' | 'streamingLeaf'
>;

/** Scene-owned static-mesh native LOD. Prepared arrays, no per-frame JSON, metadata parsing or new cut buffers. */
export class NativeLodState {
  selectedDetailClusters = 0;
  readonly selected: Uint8Array;
  readonly spans: Uint32Array;
  readonly requestedPages: Uint32Array;
  spanCount = 0;
  requestCount = 0;
  clusterCount = 0;
  triangleCount = 0;
  revision = 0;
  selectionPasses = 0;
  /** Request work changes on missing-page IDs or readiness, including dependency/preload wakeups. */
  demandRevision = 0;
  private readonly _ready: Uint8Array;
  private readonly _dependentGroups: readonly (readonly number[])[];
  private readonly _missingCounts: Uint16Array;
  private readonly _groupsReady: Uint8Array;
  private readonly _partBase: Uint32Array;
  private readonly _partCounters: Int16Array;
  private readonly _locationGroup: Int16Array;
  private readonly _locationPart: Int16Array;
  private readonly _pageClusterBase: Uint32Array;
  private readonly _nodeBounds: Float64Array;
  private readonly _nodeMin: Float64Array;
  private readonly _nodeMax: Float64Array;
  private readonly _clusterBounds: Float64Array;
  private readonly _clusterError: Float64Array;
  private readonly _streamingLeaf: Uint8Array;
  private readonly _indices: Uint32Array;
  private readonly _triangles: Uint16Array;
  private readonly _candidate: Uint8Array;
  private readonly _band: Uint8Array;
  private readonly _needs: Uint8Array;
  private readonly _stack: Uint32Array;
  private readonly _seen: Uint8Array;
  private readonly _edge = new Float64Array(2);
  private _residency = 0;
  private _lastResidency = -1;
  private _lastView = -1;
  private _lastProjection = -1;
  private _height = -1;
  private _pixels: number;
  private _hysteresis: number;
  private _configRevision = 0;
  private _lastConfig = -1;
  /** Prepare source metrics and static affine placement once.
   * @param directory Validated v2 sidecar, including original per-cluster LOD words.
   * @param modelMatrix Static UE-local metres to ECEF; same transform used by the actual primitive.
   * @param options Pixel error(default1) and relative hysteresis(default0.1); not checked inside select.
   * @param preparation Internal loan from this exact directory and placement, if already prepared.
   * @throws Unsupported metadata/assembly/shear or invalid new quality configuration.
   */
  constructor(
    private readonly _directory: NativeLodDirectory,
    modelMatrix: Matrix4,
    options: NativeLodOptions = {},
    preparation?: NativeLodGeometryPreparation,
    private readonly _includeResidentDemand = false
  ) {
    const directory = this._directory;
    if (directory.format !== 'native-lod-directory-v2' || directory.clusterLod === undefined) {
      throw new Error('Dynamic native LOD requires v2 cluster error metadata.');
    }
    const count = directory.clusterLod.length / 5;
    const nodes = directory.hierarchy.length / 60;
    const locations = nodes * 4;
    this.selected = new Uint8Array(count);
    this.spans = new Uint32Array(count * 2);
    this.requestedPages = new Uint32Array(directory.pages.length);
    this._ready = new Uint8Array(directory.pages.length);
    this._dependentGroups = indexGroupsByPage(directory);
    this._missingCounts = Uint16Array.from(directory.groups, (group) => group.pages.length);
    this._groupsReady = new Uint8Array(directory.groups.length);
    this._candidate = new Uint8Array(count);
    this._band = new Uint8Array(count);
    this._needs = new Uint8Array(directory.pages.length);
    this._stack = new Uint32Array(nodes);
    this._seen = new Uint8Array(nodes);
    this._streamingLeaf = new Uint8Array(count);
    if (preparation === undefined) {
      this._pageClusterBase = new Uint32Array(directory.pages.length + 1);
      this._partBase = new Uint32Array(directory.groups.length + 1);
      let parts = 0;
      for (let g = 0; g < directory.groups.length; g++) {
        this._partBase[g] = parts;
        parts += directory.groups[g]!.parts.length;
      }
      this._partBase[directory.groups.length] = parts;
      this._partCounters = new Int16Array(parts);
      this._locationGroup = new Int16Array(locations).fill(-1);
      this._locationPart = new Int16Array(locations).fill(-1);
      this._nodeBounds = new Float64Array(locations * 4);
      this._nodeMin = new Float64Array(locations);
      this._nodeMax = new Float64Array(locations);
      this._clusterBounds = new Float64Array(count * 4);
      this._clusterError = new Float64Array(count);
      this._indices = new Uint32Array(count);
      this._triangles = new Uint16Array(count);
      const sx = Math.hypot(modelMatrix[0]!, modelMatrix[1]!, modelMatrix[2]!);
      const sy = Math.hypot(modelMatrix[4]!, modelMatrix[5]!, modelMatrix[6]!);
      const sz = Math.hypot(modelMatrix[8]!, modelMatrix[9]!, modelMatrix[10]!);
      const minScale = Math.min(sx, sy, sz);
      const maxScale = Math.max(sx, sy, sz);
      if (!(minScale > 0) || !Number.isFinite(maxScale)) {
        throw new RangeError('Native LOD requires a nondegenerate finite model scale.');
      }
      for (const [a, b, scale] of [
        [0, 4, sx * sy],
        [0, 8, sx * sz],
        [4, 8, sy * sz],
      ]) {
        if (
          Math.abs(
            modelMatrix[a!]! * modelMatrix[b!]! +
              modelMatrix[a! + 1]! * modelMatrix[b! + 1]! +
              modelMatrix[a! + 2]! * modelMatrix[b! + 2]!
          ) >
          64 * Number.EPSILON * scale!
        ) {
          throw new Error('Native static LOD does not support sheared model transforms.');
        }
      }
      const hierarchyWords =
        directory.hierarchy instanceof Uint32Array
          ? directory.hierarchy
          : new Uint32Array(directory.hierarchy);
      const lodWords =
        directory.clusterLod instanceof Uint32Array
          ? directory.clusterLod
          : new Uint32Array(directory.clusterLod);
      const h = new Float32Array(hierarchyWords.buffer, hierarchyWords.byteOffset, hierarchyWords.length);
      const lod = new Float32Array(lodWords.buffer, lodWords.byteOffset, lodWords.length);
      // All geometry is prepared before publication. Hoist the twelve affine coefficients
      // once per placement and retain the exact Cesium multiply/add order in Float64.
      const xx = modelMatrix[0]!;
      const yx = modelMatrix[1]!;
      const zx = modelMatrix[2]!;
      const xy = modelMatrix[4]!;
      const yy = modelMatrix[5]!;
      const zy = modelMatrix[6]!;
      const xz = modelMatrix[8]!;
      const yz = modelMatrix[9]!;
      const zz = modelMatrix[10]!;
      const tx = modelMatrix[12]!;
      const ty = modelMatrix[13]!;
      const tz = modelMatrix[14]!;
      const nodesOut = this._nodeBounds;
      for (let loc = 0; loc < locations; loc++) {
        const source = (loc >>> 2) * 60 + (loc & 3) * 4;
        const target = loc * 4;
        const x = h[source]! * 0.01;
        const y = h[source + 1]! * 0.01;
        const z = h[source + 2]! * 0.01;
        nodesOut[target] = xx * x + xy * y + xz * z + tx;
        nodesOut[target + 1] = yx * x + yy * y + yz * z + ty;
        nodesOut[target + 2] = zx * x + zy * y + zz * z + tz;
        nodesOut[target + 3] = h[source + 3]! * 0.01 * maxScale;
        const errors = hierarchyWords[source + 19]!;
        this._nodeMin[loc] = Math.abs(installHalfTable[errors >>> 16]!) * 0.01 * minScale;
        this._nodeMax[loc] = installHalfTable[errors & 65535]! * 0.01 * minScale;
      }
      const clustersOut = this._clusterBounds;
      const errorsOut = this._clusterError;
      for (let i = 0; i < count; i++) {
        const source = i * 5;
        const target = i * 4;
        const x = lod[source]! * 0.01;
        const y = lod[source + 1]! * 0.01;
        const z = lod[source + 2]! * 0.01;
        clustersOut[target] = xx * x + xy * y + xz * z + tx;
        clustersOut[target + 1] = yx * x + yy * y + yz * z + ty;
        clustersOut[target + 2] = zx * x + zy * y + zz * z + tz;
        clustersOut[target + 3] = lod[source + 3]! * 0.01 * maxScale;
        errorsOut[i] = installHalfTable[lodWords[source + 4]! & 65535]! * 0.01 * minScale;
      }
      let cluster = 0;
      const placeCluster = (flags: number, indexBase: number, triangles: number): void => {
        this._streamingLeaf[cluster] = (flags & 2) !== 0 ? 1 : 0;
        this._indices[cluster] = indexBase;
        this._triangles[cluster] = triangles;
        cluster++;
      };
      for (let page = 0; page < directory.pages.length; page++) {
        this._pageClusterBase[page] = cluster;
        const rows = directory.pages[page]!.clusters;
        if (rows instanceof Uint32Array) {
          for (let i = 0; i < rows.length; i += nativeLodClusterStride) {
            placeCluster(rows[i + 2]!, rows[i + 4]!, rows[i + 1]!);
          }
        } else {
          for (const row of rows) {
            placeCluster(row.flags, row.indexBase, row.triangles);
          }
        }
      }
      this._pageClusterBase[directory.pages.length] = cluster;
      for (let group = 0; group < directory.groups.length; group++) {
        for (let part = 0; part < directory.groups[group]!.parts.length; part++) {
          const p = directory.groups[group]!.parts[part]!;
          const index = this._partBase[group]! + part;
          this._partCounters[index] = p.leafCounter;
          for (const loc of p.locations) {
            this._locationGroup[loc] = group;
            this._locationPart[loc] = index;
          }
        }
      }
    } else {
      this._pageClusterBase = preparation.pageClusterBase;
      this._partBase = preparation.partBase;
      this._locationGroup = preparation.locationGroup;
      this._locationPart = preparation.locationPart;
      this._nodeBounds = preparation.nodeBounds;
      this._nodeMin = preparation.nodeMin;
      this._nodeMax = preparation.nodeMax;
      this._clusterBounds = preparation.clusterBounds;
      this._clusterError = preparation.clusterError;
      this._indices = preparation.indices;
      this._triangles = preparation.triangles;
      // Mutable residency starts from the asset defaults. Root installation will replay the live page state.
      this._partCounters = new Int16Array(this._partBase[directory.groups.length]!);
      for (let group = 0; group < directory.groups.length; group++) {
        const parts = directory.groups[group]!.parts;
        const base = this._partBase[group]!;
        for (let part = 0; part < parts.length; part++) {
          this._partCounters[base + part] = parts[part]!.leafCounter;
        }
      }
      for (let page = 0; page < directory.pages.length; page++) {
        const clusters = directory.pages[page]!.clusters;
        let cluster = this._pageClusterBase[page]!;
        if (clusters instanceof Uint32Array) {
          for (let row = 0; row < clusters.length; row += nativeLodClusterStride) {
            this._streamingLeaf[cluster++] = (clusters[row + 2]! & 2) !== 0 ? 1 : 0;
          }
        } else {
          for (const row of clusters) {
            this._streamingLeaf[cluster++] = (row.flags & 2) !== 0 ? 1 : 0;
          }
        }
      }
    }
    this._pixels = options.maximumPixelsPerEdge ?? 1;
    this._hysteresis = options.hysteresis ?? 0.1;
    this.configure(options);
  }
  /** @internal Borrow the original Float64 preparation once for GPU upload; callers never mutate these arrays. */
  borrowPreparedData(): NativeLodPreparedData {
    return {
      nodeBounds: this._nodeBounds,
      nodeMin: this._nodeMin,
      nodeMax: this._nodeMax,
      clusterBounds: this._clusterBounds,
      clusterError: this._clusterError,
      indices: this._indices,
      triangles: this._triangles,
      pageClusterBase: this._pageClusterBase,
      partBase: this._partBase,
      locationGroup: this._locationGroup,
      locationPart: this._locationPart,
      ready: this._ready,
      groupsReady: this._groupsReady,
      partCounters: this._partCounters,
      streamingLeaf: this._streamingLeaf,
    };
  }
  get residencyRevision(): number {
    return this._residency;
  }
  get maximumPixelsPerEdge(): number {
    return this._pixels;
  }
  get hysteresis(): number {
    return this._hysteresis;
  }
  /**
   * @param options Newly supplied quality patch; omitted fields retain the active values.
   * @returns No value; only real changes invalidate selection.
   * @throws RangeError for invalid external quality.
   */
  configure(options: NativeLodOptions): void {
    const pixels = options.maximumPixelsPerEdge ?? this._pixels;
    const hysteresis = options.hysteresis ?? this._hysteresis;
    if (
      !Number.isFinite(pixels) ||
      pixels <= 0 ||
      pixels > 64 ||
      !Number.isFinite(hysteresis) ||
      hysteresis < 0 ||
      hysteresis >= 0.5
    ) {
      throw new RangeError('Invalid native LOD pixel quality.');
    }
    if (pixels !== this._pixels || hysteresis !== this._hysteresis) {
      this._pixels = pixels;
      this._hysteresis = hysteresis;
      this._configRevision++;
    }
  }
  /** Update actual page availability after an accepted BANK install; false models logical removal, not physical eviction.
   * @param page Prepared resource-local page identity.
   * @param ready New availability.
   * @returns No value; applies complete-group parent leaf-counter and cluster-leaf fixups once per transition.
   */
  setPageReady(page: number, ready: boolean): void {
    const value = ready ? 1 : 0;
    if (this._ready[page] === value) {
      return;
    }
    this._ready[page] = value;
    this._residency++;
    for (const g of this._dependentGroups[page] ?? []) {
      const group = this._directory.groups[g]!;
      const missing = this._missingCounts[g]! + (ready ? -1 : 1);
      this._missingCounts[g] = missing;
      const complete = missing === 0;
      if (this._groupsReady[g] === (complete ? 1 : 0)) {
        continue;
      }
      this._groupsReady[g] = complete ? 1 : 0;
      for (const parent of group.parents) {
        const part = this._directory.groups[parent.group]!.parts[parent.part]!;
        const index = this._partBase[parent.group]! + parent.part;
        this._partCounters[index] = this._partCounters[index]! + (complete ? -1 : 1);
        for (const c of parent.clusters) {
          this._streamingLeaf[this._pageClusterBase[part.page]! + c] = complete ? 0 : 1;
        }
      }
    }
  }
  /** Select only when real Camera/viewport/residency/config state changes.
   * @param camera Authoritative unjittered Scene camera.
   * @param physicalHeight Current drawing-buffer height.
   * @param sharedVolume Optional same-camera planes, borrowed only for this synchronous selection.
   * @returns No value; publishes retained selected mask, merged firstIndex/count spans and a unique missing-page list.
   */
  select(camera: Camera, physicalHeight: number, sharedVolume?: CullingVolume): void {
    const view = camera.frameView;
    if (
      this._lastView === view.viewRevision &&
      this._lastProjection === view.projectionRevision &&
      this._height === physicalHeight &&
      this._lastResidency === this._residency &&
      this._lastConfig === this._configRevision
    ) {
      return;
    }
    let demandChanged = this._lastResidency !== this._residency;
    this._lastView = view.viewRevision;
    this._lastProjection = view.projectionRevision;
    this._height = physicalHeight;
    this._lastResidency = this._residency;
    this._lastConfig = this._configRevision;
    const volume =
      sharedVolume ?? camera.frustum.computeCullingVolume(camera.positionWC, camera.directionWC, camera.upWC);
    const scale = (0.5 * Math.abs(view.projection[5]!) * physicalHeight) / this._pixels;
    this._scan(camera, view, volume, scale, this._candidate, this._needs);
    let changed = !_equal(this.selected, this._candidate);
    // Keep one coherent native cut inside the quality band; never use independent per-group thresholds that break coverage.
    if (changed && this.revision !== 0 && this._hysteresis !== 0) {
      changed =
        !this._scan(camera, view, volume, scale / (1 + this._hysteresis), this._band) &&
        !this._scan(camera, view, volume, scale / (1 - this._hysteresis), this._band);
    }
    const previousRequestCount = this.requestCount;
    this.requestCount = 0;
    for (let page = 0; page < this._needs.length; page++) {
      if (this._needs[page] !== 0) {
        if (this.requestedPages[this.requestCount] !== page) {
          demandChanged = true;
        }
        this.requestedPages[this.requestCount++] = page;
      }
    }
    if (demandChanged || this.requestCount !== previousRequestCount) {
      this.demandRevision++;
    }
    if (!changed) {
      return;
    }
    this.selected.set(this._candidate);
    this.revision++;
    this.spanCount = 0;
    this.clusterCount = 0;
    this.triangleCount = 0;
    this.selectedDetailClusters = 0;
    const firstDetailCluster = this._pageClusterBase[1] ?? this.selected.length;
    let end = -1;
    for (let c = 0; c < this.selected.length; c++) {
      if (this.selected[c] !== 0) {
        const first = this._indices[c]!;
        const count = this._triangles[c]! * 3;
        this.clusterCount++;
        this.selectedDetailClusters += Number(c >= firstDetailCluster);
        this.triangleCount += this._triangles[c]!;
        if (first === end) {
          const i = (this.spanCount - 1) * 2 + 1;
          this.spans[i] = this.spans[i]! + count;
        } else {
          this.spans[this.spanCount * 2] = first;
          this.spans[this.spanCount * 2 + 1] = count;
          this.spanCount++;
        }
        end = first + count;
      }
    }
  }
  /**
   * @private The primary cut produces demand. A hysteresis probe only tests equality with the retained cut.
   */
  private _scan(
    camera: Camera,
    view: FrameView,
    volume: CullingVolume,
    scale: number,
    selected: Uint8Array,
    needs?: Uint8Array
  ): boolean {
    this.selectionPasses++;
    selected.fill(0);
    needs?.fill(0);
    this._seen.fill(0);
    let count = 0;
    let matched = 0;
    for (const root of this._directory.roots) {
      if (this._seen[root] === 0) {
        this._seen[root] = 1;
        this._stack[count++] = root;
      }
    }
    const h = this._directory.hierarchy;
    const orthographic = view.depthConvention === 'reverse-z-finite-orthographic';
    const near = camera.frustum.near;
    const position = view.positionWC;
    const forward = camera.directionWC;
    while (count !== 0) {
      const node = this._stack[--count]!;
      for (let child = 0; child < 4; child++) {
        const loc = node * 4 + child;
        const base = node * 60;
        const range = h[base + 48 + child * 3]!;
        const children = (h[base + 48 + child * 3 + 1]! >>> 16) & 511;
        if (range !== 0xffffffff && range === 0 && children === 0) {
          continue;
        }
        if (!this._visible(this._nodeBounds, loc * 4, volume)) {
          continue;
        }
        projectNativeEdgeScales(this._nodeBounds, loc * 4, position, forward, near, orthographic, this._edge);
        if (this._edge[0]! > scale * this._nodeMax[loc]!) {
          continue;
        }
        if (range === 0xffffffff) {
          const link = h[base + 32 + child * 4 + 3]!;
          if (this._seen[link] === 0) {
            this._seen[link] = 1;
            this._stack[count++] = link;
          }
          continue;
        }
        const partIndex = this._locationPart[loc]!;
        const groupIndex = this._locationGroup[loc]!;
        const minimum = this._nodeMin[loc]! * (this._partCounters[partIndex]! > 0 ? -1 : 1);
        if (this._edge[1]! < scale * minimum) {
          continue;
        }
        const group = this._directory.groups[groupIndex]!;
        const groupReady = this._groupsReady[groupIndex] !== 0;
        if (needs !== undefined && (this._includeResidentDemand || !groupReady)) {
          for (const page of group.pages) {
            if (this._includeResidentDemand || this._ready[page] === 0) {
              needs[page] = 1;
            }
          }
        }
        if (!groupReady) {
          continue;
        }
        const part = group.parts[partIndex - this._partBase[groupIndex]!]!;
        const first = this._pageClusterBase[part.page]! + part.firstCluster;
        for (let c = first; c < first + part.numClusters; c++) {
          if (!this._visible(this._clusterBounds, c * 4, volume)) {
            continue;
          }
          // Streaming leaves already satisfy the native selection rule;their projected error is unused.
          if (this._streamingLeaf[c] === 0) {
            projectNativeEdgeScales(
              this._clusterBounds,
              c * 4,
              position,
              forward,
              near,
              orthographic,
              this._edge
            );
            if (!(this._edge[0]! > scale * this._clusterError[c]!)) {
              continue;
            }
          }
          if (needs === undefined) {
            // A later group can only add clusters. An unexpected cluster disproves equality immediately.
            if (this.selected[c] === 0) {
              return false;
            }
            matched += 1 - selected[c]!;
          }
          selected[c] = 1;
        }
      }
    }
    return matched === this.clusterCount;
  }
  /**
   * @private Borrow the original normalized Cesium planes; numeric sphere tests avoid repeated public Plane/BoundingSphere validation per cluster.
   */
  private _visible(bounds: Float64Array, offset: number, volume: CullingVolume): boolean {
    const x = bounds[offset]!;
    const y = bounds[offset + 1]!;
    const z = bounds[offset + 2]!;
    const radius = bounds[offset + 3]!;
    for (const plane of volume.planes) {
      if (plane.x * x + plane.y * y + plane.z * z + plane.w < -radius) {
        return false;
      }
    }
    return true;
  }
}
/**
 * @private Preserve binary16 infinity and sign; raw values were admitted once by the directory reader.
 */
function _half(word: number): number {
  const e = (word >>> 10) & 31;
  const m = word & 1023;
  return (
    ((word & 0x8000) !== 0 ? -1 : 1) *
    (e === 31 ? Infinity : e === 0 ? m * 2 ** -24 : (1 + m / 1024) * 2 ** (e - 15))
  );
}
/**
 * @private Compare reusable masks only after an actual selection change, not as parameter validation.
 */
function _equal(a: Uint8Array, b: Uint8Array): boolean {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}
