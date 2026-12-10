import type { CullingVolume, Matrix4 } from '@cesium/core';
import type { Camera } from '../../scene/Camera.js';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import type { IndexedDraw } from '../../gpu/IndexedDraw.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { ResourceClient, ResourceOperation } from '../../resources/ResourceClient.js';
import { nativeLodClusterCount } from '../../../shared/nanite/NativeLodDirectory.js';
import type { NativeGeometryRequest } from '../../../shared/nanite/NativeGeometry.js';
import type { NativePreparedPageRoutes, NativeStreamResult } from '../../../shared/nanite/NativeStream.js';
import { NativeGeometryBank } from './NativeGeometryBank.js';
import { NativeRootPrimitive } from './NativeRootPrimitive.js';
import { NativeLodState } from './NativeLodState.js';
import type { NativeLodOptions } from './NativeLodState.js';
import { NativeCutTransaction } from './NativeCutTransaction.js';
import type { UniformPageSet } from '../../gpu/UniformPageSet.js';
import type { ModelViewUniforms } from '../model/ModelViewUniforms.js';
import type { StaticModelProgram } from '../model/StaticModelProgram.js';

import type { NativeDetailBatch } from './NativeDetailBatch.js';
import type { NativeStreamPageRequest } from '../../../shared/nanite/NativeStream.js';

type PageOperation = Pick<ResourceOperation<NativeStreamResult>, 'cancel'>;
type PageResult = Extract<NativeStreamResult, { kind: 'page' }>;
const noDraws: readonly IndexedDraw[] = [];
// GPU feedback uses bits 0 and 1 for target and drawn pages. A prefetch alone owns no view lease.
const viewDemand = 3;
const prefetchOnly = 4;

/** A directory can refer to the same physical page group from many clusters. */
function detailGroups(bank: NativeGeometryBank): readonly (readonly number[])[] {
  const groups = new Map<string, number[]>();
  const { pages } = bank.directory;
  const closure = new Uint8Array(pages.length);
  for (const group of bank.directory.groups) {
    closure.fill(0);
    for (const page of group.pages) {
      closure[page] = 1;
    }
    for (let page = pages.length - 1; page > 0; page--) {
      if (closure[page] !== 0) {
        for (const dependency of pages[page]!.dependencies) {
          closure[dependency] = 1;
        }
      }
    }
    const members: number[] = [];
    for (let page = 0; page < pages.length; page++) {
      if (closure[page] !== 0) {
        members.push(page);
      }
    }
    if (members.at(-1)! > 0) {
      groups.set(members.join('/'), members);
    }
  }
  return [...groups.values()];
}

/** Scene-owned native geometry selection, bounded page demand and one actual-submit cut transaction. */
export class NativeGeometrySet {
  private _gpuResidency: ((page: number, ready: boolean) => void) | undefined;
  private _gpuDemand: Uint8Array | undefined;
  private _gpuTriangles = 0;
  private _destroyed = false;
  private _closing: Promise<void> | undefined;
  private _installing = false;
  private _installation: Promise<void> | undefined;
  private _handoffPending = true;
  private _lastDemandRevision = 0;
  private readonly _transaction = new NativeCutTransaction();
  private readonly _slotTriangles = new Uint32Array(2);
  private readonly _slotClusters = new Uint16Array(2);
  private readonly _cutPages: Uint8Array[];
  private readonly _requestPins: Uint8Array[];
  private readonly _physicalSpans: Uint32Array;
  private readonly _physicalBanks: Uint8Array;
  private readonly _blockedAt: Float64Array;
  private readonly _operations: (PageOperation | undefined)[];
  private readonly _controllers: (AbortController | undefined)[];
  private readonly _data: (PageResult | undefined)[];
  private readonly _errors: (unknown | undefined)[];
  private readonly _wanted: Uint8Array;
  private readonly _prefetch: Uint8Array;
  private readonly _groups: readonly (readonly number[])[] | undefined;
  private readonly _demandPins: Uint8Array;
  private readonly _gpuPublications: Map<number, number> | undefined;
  private _group: readonly number[] | undefined;
  private _groupBlockedAt = -1;
  private _groupDemandSettled = false;
  private _gpuHandoff = false;
  /**
   * @private Ownership transfers only after original material preparation succeeds.
   */
  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _client: ResourceClient,
    private readonly _bank: NativeGeometryBank,
    private readonly _catalog: NativeGeometryRequest | NativePreparedPageRoutes,
    private readonly _primitive: NativeRootPrimitive,
    readonly lod: NativeLodState,
    private readonly _detailBatch: NativeDetailBatch | undefined,
    groupAdmission: boolean
  ) {
    const pages = _bank.directory.pages.length;
    this._operations = new Array(pages);
    this._controllers = new Array(pages);
    this._data = new Array(pages);
    this._errors = new Array(pages);
    this._wanted = new Uint8Array(pages);
    this._prefetch = new Uint8Array(pages);
    this._groups = groupAdmission ? detailGroups(_bank) : undefined;
    this._gpuPublications = groupAdmission ? new Map<number, number>() : undefined;
    this._demandPins = new Uint8Array(groupAdmission ? pages : 0);
    this._cutPages = [new Uint8Array(pages), new Uint8Array(pages)];
    this._requestPins = Array.from({ length: pages }, () => new Uint8Array(pages));
    this._physicalSpans = new Uint32Array(lod.spans.length);
    this._physicalBanks = new Uint8Array(lod.spans.length / 2);
    this._blockedAt = new Float64Array(pages).fill(-1);
    for (let page = 0; page < pages; page++) {
      if (_bank.pageInstalled(page)) {
        lod.setPageReady(page, true);
      }
    }
    _bank.residencyChanged = this._residencyChanged;
    _bank.pool?.addCapacityListener(this._resumeInstallation);
  }
  /** Adopt an open Resource session and a BANK whose root is already installed.
   * @param backend Sole Scene GPU owner.
   * @param client Existing direct Resource channel.
   * @param bank Prepared small BANK; this owner retires it after successful creation.
   * @param catalog Admitted same-resource transport catalog used to request missing pages.
   * @param modelMatrix Static UE-local metres to ECEF.
   * @param color Original unlit material.
   * @param doubleSided Source flag.
   * @param options Physical pixel quality/hysteresis, admitted once by NativeLodState.
   * @param placementPages Collection-owned instance arena.
   * @param viewUniforms Collection-owned View, prepared before this set's draw collection.
   * @param sharedProgram Borrowed opaque program using the collection's View layout.
   * @returns A normal FramePipeline model producer; creates no timer, rAF, main RPC or independent pass.
   * @throws Unsupported profile/initial state or actual original material preparation failure.
   */
  static async create(
    backend: WebGPUBackend,
    client: ResourceClient,
    bank: NativeGeometryBank,
    catalog: NativeGeometryRequest | NativePreparedPageRoutes,
    modelMatrix: Matrix4,
    color: readonly number[],
    doubleSided: boolean,
    options: NativeLodOptions = {},
    placementPages?: UniformPageSet,
    viewUniforms?: ModelViewUniforms,
    sharedProgram?: StaticModelProgram,
    detailBatch?: NativeDetailBatch,
    groupAdmission = false
  ): Promise<NativeGeometrySet> {
    if (!bank.pageInstalled(0)) {
      throw new Error('Native geometry needs an installed root fallback.');
    }
    const lod = new NativeLodState(bank.directory, modelMatrix, options, undefined, groupAdmission);
    const clusters = bank.directory.pages.reduce((n, p) => n + nativeLodClusterCount(p.clusters), 0);
    const primitive = await NativeRootPrimitive.createRanged(
      backend,
      { positions: bank.positions, indices: bank.indices, indexCount: bank.directory.indexCount },
      modelMatrix,
      color,
      doubleSided,
      bank.pool === undefined ? Math.ceil(clusters / 2) : clusters,
      placementPages,
      viewUniforms,
      sharedProgram
    );
    return new NativeGeometrySet(backend, client, bank, catalog, primitive, lod, detailBatch, groupAdmission);
  }
  /** Borrow one coherent selected cut for the existing Scene frame.
   * @param camera Authoritative unjittered Camera.
   * @param view Actual raster view, borrowed by original model uniforms.
   * @param sharedVolume Same unjittered camera planes borrowed from the synchronous collection traversal.
   * @param detailOnly The caller draws its authored roots until this cut selects a detail page.
   * @returns Retained active/proposed range packets. Parent coverage remains committed until this Scene submit accepts.
   */
  pickRanges: readonly IndexedDraw[] = noDraws;
  prepareFrame(
    camera: Camera,
    view: FrameView = camera.frameView,
    sharedVolume?: CullingVolume,
    detailOnly = false
  ): readonly IndexedDraw[] {
    if (this._destroyed) {
      return noDraws;
    }
    this._settle();
    this.lod.select(camera, this._backend.height, sharedVolume);
    if (this.lod.demandRevision !== this._lastDemandRevision) {
      this._updateDemand();
      this._lastDemandRevision = this.lod.demandRevision;
    }
    const drawCut = !detailOnly || this.lod.selectedDetailClusters !== 0;
    let slot = this._transaction.activeSlot;
    if (this.lod.revision !== this._transaction.activeRevision) {
      slot = this._transaction.stage(this.lod.revision, this._backend.frameSubmissionSerial);
      // An accepted fallback still retires the previous cut's leases. Its new slot owns no ranges.
      if (drawCut) {
        if (this._bank.pool === undefined) {
          this._primitive.stageRanges(slot, this.lod.spans, this.lod.spanCount);
        } else {
          const count = this._bank.retainRanges(
            this.lod.spans,
            this.lod.spanCount,
            this._physicalSpans,
            this._cutPages[slot]!,
            this._physicalBanks
          );
          this._primitive.stageRanges(
            slot,
            this._physicalSpans,
            count,
            this._bank.pool.banks,
            this._physicalBanks
          );
        }
      }
      this._slotTriangles[slot] = this.lod.triangleCount;
      this._slotClusters[slot] = this.lod.clusterCount;
    }
    if (this._handoffPending) {
      // Installed pages stay protected until this cut and its requests own their references.
      // Release unused installations too when selection changed before the first draw.
      for (let page = 0; page < this._wanted.length; page++) {
        this._bank.acknowledgeInstallation(page);
      }
      this._handoffPending = false;
    }
    this.pickRanges = drawCut ? this._primitive.prepareRangeFrame(camera, view, slot) : noDraws;
    return this.pickRanges;
  }

  /** Prime one real current-view demand while a later loading group is being admitted. */
  prepareStartupDemand(camera: Camera, volume: CullingVolume): void {
    this.lod.select(camera, this._backend.height, volume);
    this._lastDemandRevision = this.lod.demandRevision;
    this._updateDemand();
  }

  /** Collection publication switches this resource to GPU demand; existing Resource/install owners are retained. */
  attachGpuSelection(residency: (page: number, ready: boolean) => void, rootAlreadyBound = false): void {
    this._settle();
    if (this._groups !== undefined) {
      this._gpuHandoff = true;
    } else if (this._bank.pool !== undefined) {
      for (const mask of this._cutPages) {
        this._bank.releaseRanges(mask);
      }
    }
    this._gpuResidency = residency;
    this._gpuDemand = new Uint8Array(this._wanted.length);
    for (let page = 0; page < this._wanted.length; page++) {
      if (this._bank.pageInstalled(page)) {
        if (page !== 0 || !rootAlreadyBound) {
          residency(page, true);
        }
        this._bank.acknowledgeInstallation(page);
      }
    }
  }

  /** The GPU handoff can inherit only a cut whose CPU submission was actually accepted. */
  borrowAcceptedCpuCut(): Uint8Array | undefined {
    this._settle();
    return this.lod.revision !== 0 && this.lod.revision === this._transaction.activeRevision
      ? this.lod.selected
      : undefined;
  }

  /** GPU feedback replaces the previous finite demand, cancelling obsolete requests through the original queue. */
  applyGpuDemand(
    pages: Uint32Array,
    triangles: number,
    submissionSerial = this._backend.frameSubmissionSerial
  ): void {
    this._gpuTriangles = triangles;
    let changed = false;
    for (let page = 0; page < pages.length; page++) {
      if (this._gpuDemand![page] !== pages[page]) {
        changed = true;
      }
      this._gpuDemand![page] = pages[page]!;
    }
    if (changed || this._gpuHandoff) {
      this._updateDemand();
    }
    if (this._gpuHandoff) {
      this._gpuHandoff = false;
      for (const mask of this._cutPages) {
        this._bank.releaseRanges(mask);
      }
    }
    if (this._gpuPublications !== undefined) {
      for (const [page, installedAt] of this._gpuPublications) {
        if (installedAt < submissionSerial) {
          this._gpuPublications.delete(page);
          this._bank.acknowledgeInstallation(page);
        }
      }
    }
  }

  /** Transform/material preparation only; GPU mode never runs the CPU cluster selector. */
  prepareGpuFrame(camera: Camera, view: FrameView): readonly IndexedDraw[] {
    return this._primitive.prepareFrame(camera, view);
  }

  borrowGpuDraw(): IndexedDraw {
    return this._primitive.borrowBaseDraw();
  }

  /** The collection borrows this placement's draw state for its GPU selector. */
  borrowPlacement(): NativeRootPrimitive {
    return this._primitive;
  }

  /** Caller owns a fresh GPU snapshot. Future-view preloads do not delay initial visibility. */
  get currentGpuLodReady(): boolean {
    const demand = this._gpuDemand!;
    for (let page = 0; page < demand.length; page++) {
      if (demand[page] !== 0 && !this._bank.pageInstalled(page)) {
        return false;
      }
    }
    return true;
  }

  /** Readiness-phase query, separate from frame preparation and CPU cluster selection. */
  get gpuReady(): boolean {
    for (let page = 0; page < this._wanted.length; page++) {
      if (this._wanted[page] !== 0 && !this._bank.pageInstalled(page)) {
        return false;
      }
    }
    return !this.preloadPending;
  }
  /** Explicit inspection after the actual closed frame, including while paused after an observer error.
   * @returns Detached scalar state; never constructed by normal render-loop consumers.
   */
  inspect() {
    this._settle();
    return {
      activeRevision: this._transaction.activeRevision,
      activeSlot: this._transaction.activeSlot,
      pending: this._transaction.pending,
      triangles:
        this._gpuDemand === undefined
          ? this._slotTriangles[this._transaction.activeSlot]
          : this._gpuTriangles,
      clusters: this._slotClusters[this._transaction.activeSlot],
      selectionRevision: this.lod.revision,
      selectionPasses: this.lod.selectionPasses,
      requests: this._operations.filter((v) => v !== undefined).length,
      waitingForCapacity: this._data.filter((v) => v !== undefined).length,
      errors: this._errors.filter((v) => v !== undefined).map((v) => String(v)),
    };
  }
  /** Return unborrowed detail pages at an explicit memory-pressure boundary,after actual cut settlement.
   * @returns Released page count;root/active/pending/transcode references remain protected. */
  evictUnusedPages(): number {
    this._settle();
    let freed = 0;
    for (let page = 1; page < this._wanted.length; page++) {
      if (this._bank.evict(page)) {
        freed++;
      }
    }
    return freed;
  }
  /** Retry only after an explicit user/owner request; ordinary frames never spin on a failed source.
   * @returns No value; current wanted pages re-enter existing Resource admission once.
   */
  retryFailedPages(): void {
    this._errors.fill(undefined);
    this._groupDemandSettled = false;
    this._groupBlockedAt = -1;
    this._startRequests();
  }
  /** Replace an explicit finite future-view demand through the same real Resource/install path.
   * @param pages Resource-local page IDs from an admitted trajectory/application hint;empty clears the hint.
   * @returns No value;does not change readiness,draw quality,frame scheduling or permanent pin lifetimes.
   * @throws RangeError before mutation for IDs outside this resource's admitted directory.
   */
  preloadPages(pages: readonly number[]): void {
    for (const page of pages) {
      if (!Number.isInteger(page) || page < 0 || page >= this._prefetch.length) {
        throw new RangeError('Native preload page is outside the admitted resource.');
      }
    }
    this._prefetch.fill(0);
    for (const page of pages) {
      this._prefetch[page] = prefetchOnly;
    }
    this._updateDemand();
  }
  /** Explicit readiness boundary for finite preload;never constructs a per-frame snapshot. */
  get preloadPending(): boolean {
    for (let page = 0; page < this._prefetch.length; page++) {
      if (this._prefetch[page] !== 0 && !this._bank.pageInstalled(page)) {
        return true;
      }
    }
    return false;
  }
  /** Remove pending demand and retire the primitive/BANK before closing this known Resource key.
   * @returns The explicit Resource close acknowledgement; repeated calls retain this Promise identity.
   */
  destroy(closeStream = true): Promise<void> {
    if (this._closing !== undefined) {
      return this._closing;
    }
    this._destroyed = true;
    this._bank.pool?.removeCapacityListener(this._resumeInstallation);
    this._bank.pool?.cancelViewGrowth(this._retryViewGrowth);
    this._bank.residencyChanged = undefined;
    this._settle();
    for (let page = 0; page < this._operations.length; page++) {
      this._controllers[page]?.abort();
      this._operations[page]?.cancel();
      this._operations[page] = undefined;
      this._data[page] = undefined;
      this._releaseRequestPins(page);
    }
    if (this._bank.pool !== undefined) {
      this._releaseGroup();
      this._bank.releaseRanges(this._demandPins);
      for (const pages of this._cutPages) {
        this._bank.releaseRanges(pages);
      }
    }
    this._primitive.destroy();
    this._bank.destroy();
    this._closing = this._close(closeStream);
    return this._closing;
  }
  /**
   * @private Release the old accepted cut,or the rejected proposed cut,only at the actual submission boundary.
   */
  private _settle(): void {
    const previous = this._transaction.activeSlot;
    const pending = this._transaction.pending;
    const accepted = this._transaction.settle(this._backend.frameSubmissionSerial);
    if (pending && this._bank.pool !== undefined) {
      this._bank.releaseRanges(this._cutPages[accepted ? previous : 1 - previous]!);
    }
  }
  /** Retained event callback revokes page readiness before pool address reuse. */
  private readonly _residencyChanged = (page: number, ready: boolean): void => {
    if (ready || this._wanted[page] !== 0) {
      this._groupDemandSettled = false;
      this._groupBlockedAt = -1;
    }
    this.lod.setPageReady(page, ready);
    this._gpuResidency?.(page, ready);
  };
  /** Retained bounded installation continuation;capacity changes,not frames,wake blocked work. */
  private readonly _resumeInstallation = (): void => {
    if (this._destroyed) {
      return;
    }
    this._queueInstall();
    this._startRequests();
  };
  /**
   * @private Pending network/installation owners release dependency pins on completion,cancellation or shutdown.
   */
  private _releaseRequestPins(page: number): void {
    if (this._bank.pool !== undefined) {
      this._bank.releaseRanges(this._requestPins[page]!);
    }
  }
  /** Stable Resource identity for collection-wide retirement. */
  get streamKey(): string {
    return this._bank.key;
  }

  get surface(): NativeRootPrimitive {
    return this._primitive;
  }

  /** Finish an asynchronous installation before the Resource session can disappear. */
  private async _close(closeStream: boolean): Promise<void> {
    try {
      await this._installation;
    } finally {
      if (closeStream && this._client.active) {
        await this._client.requestNativeStream({ action: 'close', key: this._bank.key }).promise;
      }
    }
  }
  /**
   * @private Rebuild bounded demand on missing-page/readiness changes or explicit preload; dependencies keep earlier-page order.
   */
  private _updateDemand(): void {
    this._groupDemandSettled = false;
    this._bank.pool?.cancelViewGrowth(this._retryViewGrowth);
    this._wanted.set(this._prefetch);
    if (this._gpuDemand === undefined) {
      for (let i = 0; i < this.lod.requestCount; i++) {
        this._wanted[this.lod.requestedPages[i]!] = 1;
      }
    } else {
      for (let page = 0; page < this._wanted.length; page++) {
        this._wanted[page] = this._wanted[page]! | this._gpuDemand[page]!;
      }
    }
    for (let page = this._wanted.length - 1; page >= 0; page--) {
      if (this._wanted[page] !== 0) {
        for (const dependency of this._bank.directory.pages[page]!.dependencies) {
          this._wanted[dependency] = this._wanted[dependency]! | this._wanted[page]!;
        }
      }
    }
    const abandon = this._group?.some((page) => this._wanted[page] === 0 && !this._bank.pageInstalled(page));
    for (let page = 0; page < this._operations.length; page++) {
      if ((abandon || this._wanted[page] === 0) && this._operations[page] !== undefined) {
        const operation = this._operations[page]!;
        this._operations[page] = undefined;
        this._controllers[page]?.abort();
        operation.cancel();
        this._data[page] = undefined;
        this._releaseRequestPins(page);
      }
    }
    if (abandon) {
      this._releaseGroup();
    }
    if (this._groups !== undefined) {
      this._groupBlockedAt = -1;
      for (let page = 1; page < this._wanted.length; page++) {
        // A selected cluster also depends on its whole refinement group remaining ready.
        if ((this._wanted[page]! & viewDemand) !== 0 && this._bank.pageInstalled(page)) {
          this._holdDemandPage(page);
        } else if (this._demandPins[page] !== 0) {
          this._demandPins[page] = 0;
          this._bank.releaseDemandPage(page);
        }
      }
      // Group admission can evict a different component's page. Finish the current frame's
      // cut leases and encoder submission before mutating the tile's shared page addresses.
      queueMicrotask(this._resumeInstallation);
      return;
    }
    this._startRequests();
  }

  private _holdDemandPage(page: number): void {
    if (this._demandPins[page] === 0) {
      this._demandPins[page] = 1;
      this._bank.retainDemandPage(page);
    }
  }

  private _releaseGroup(): void {
    const group = this._group;
    if (group !== undefined) {
      this._group = undefined;
      this._bank.releaseDetailGroup(group);
    }
  }

  /** The scheduler may try another wanted group when either demand or real capacity changes. */
  private _admitGroup(allowViewGrowth: boolean): boolean {
    if (this._group !== undefined) {
      const complete = this._group.every((page) => this._bank.pageInstalled(page));
      const failed = this._group.some((page) => this._errors[page] !== undefined);
      if (!complete && !failed) {
        return true;
      }
      this._releaseGroup();
    }
    const capacity = this._bank.pool!.capacityRevision;
    if (this._groupDemandSettled || (!allowViewGrowth && capacity === this._groupBlockedAt)) {
      return false;
    }
    const union: number[] = [];
    const seen = new Uint8Array(this._wanted.length);
    for (const group of this._groups!) {
      let missing = false;
      let wanted = true;
      for (const page of group) {
        if (!this._bank.pageInstalled(page)) {
          missing = true;
          if (this._wanted[page] === 0 || this._errors[page] !== undefined) {
            wanted = false;
            break;
          }
        }
      }
      if (missing && wanted) {
        for (const page of group) {
          if (seen[page] === 0) {
            seen[page] = 1;
            union.push(page);
          }
        }
      }
    }
    if (union.length > 0) {
      union.sort((a, b) => a - b);
      if (this._bank.reserveDetailGroup(union)) {
        this._group = union;
        return true;
      }
      let viewGroupBlocked = false;
      for (const group of this._groups!) {
        // A group identical to the failed union cannot fit on an immediate second attempt.
        const sameAsUnion = group.length === union.length && group.every((page, index) => page === union[index]);
        let missing = false;
        let wanted = true;
        let currentView = true;
        for (const page of group) {
          if (!this._bank.pageInstalled(page)) {
            missing = true;
            currentView &&= (this._wanted[page]! & viewDemand) !== 0;
            if (this._wanted[page] === 0 || this._errors[page] !== undefined) {
              wanted = false;
              break;
            }
          }
        }
        if (missing && wanted) {
          const grow = allowViewGrowth && currentView;
          if ((!sameAsUnion || grow) && this._bank.reserveDetailGroup(group, grow)) {
            this._group = group;
            return true;
          }
          viewGroupBlocked ||= currentView;
        }
      }
      if (viewGroupBlocked && !allowViewGrowth) {
        this._bank.pool!.requestViewGrowth(this._retryViewGrowth);
      }
    }
    this._groupDemandSettled = union.length === 0;
    this._groupBlockedAt = capacity;
    return false;
  }
  private readonly _retryViewGrowth = (): void => this._startRequests(true);

  /** Start missing work only when its transcode and GPU prerequisites exist. */
  private _startRequests(allowViewGrowth = false): void {
    if (this._destroyed || (this._detailBatch !== undefined && this._installing)) {
      return;
    }
    if (this._groups !== undefined && !this._admitGroup(allowViewGrowth)) {
      return;
    }
    for (let page = 0; page < this._wanted.length; page++) {
      if (
        this._wanted[page] === 0 ||
        (this._group !== undefined && !this._group.includes(page)) ||
        this._bank.pageInstalled(page) ||
        this._operations[page] !== undefined ||
        this._errors[page] !== undefined
      ) {
        continue;
      }
      let ready = true;
      for (const dependency of this._bank.directory.pages[page]!.dependencies) {
        if (!this._bank.pageInstalled(dependency)) {
          if (
            this._detailBatch !== undefined &&
            this._group !== undefined &&
            this._group.includes(dependency)
          ) {
            continue;
          }
          ready = false;
          break;
        }
      }
      if (!ready) {
        continue;
      }
      if (this._bank.pool !== undefined) {
        const allInstalled = this._bank.directory.pages[page]!.dependencies.every((dependency) =>
          this._bank.pageInstalled(dependency)
        );
        if (allInstalled && !this._bank.retainDependencies(page, this._requestPins[page]!)) {
          continue;
        }
      }
      const controller = new AbortController();
      let url: string;
      let transferBytes = 0;
      if ('urls' in this._catalog) {
        // Prepared root zero is permanently resident. The Resource Worker owns the binary detail catalog.
        url = this._catalog.urls[page - 1]!;
        transferBytes = this._catalog.bytes[page - 1]!;
      } else {
        const descriptor = page === 0 ? this._catalog.root : this._catalog.details[page - 1]!;
        const gpu = this._catalog.gpuPages?.[page];
        url = descriptor.url;
        if (gpu !== undefined) {
          transferBytes = descriptor.byteLength + gpu.source.storedByteLength + gpu.metadata.byteLength;
        }
      }
      if (this._detailBatch !== undefined && transferBytes !== 0) {
        // Queue all pages of the admitted detail group together; NativeDetailBatch orders dependency waves.
        const layout = this._bank.directory.pages[page]!;
        const parameterBytes = (layout.vertexCount + nativeLodClusterCount(layout.clusters) * 64) * 4;
        this._queueDetailPage(
          { action: 'page', key: this._bank.key, pageIndex: page, url },
          transferBytes + parameterBytes,
          controller
        );
        continue;
      }
      let operation: ResourceOperation<NativeStreamResult>;
      try {
        operation = this._client.requestNativeStream({
          action: 'page',
          key: this._bank.key,
          pageIndex: page,
          url,
        });
      } catch (error) {
        this._releaseRequestPins(page);
        this._errors[page] = error;
        continue;
      }
      this._operations[page] = operation;
      this._controllers[page] = controller;
      // One pair of completion callbacks per actual request, not one per rendered frame or camera update.
      void operation.promise.then(
        (result) => {
          if (this._destroyed || this._operations[page] !== operation) {
            return;
          }
          if (result.kind !== 'page') {
            this._errors[page] = new Error('Expected native page result.');
            this._operations[page] = undefined;
            this._releaseRequestPins(page);
            return;
          }
          this._data[page] = result;
          this._blockedAt[page] = -1;
          this._queueInstall();
        },
        (error) => {
          if (this._operations[page] === operation) {
            this._operations[page] = undefined;
            this._releaseRequestPins(page);
            this._errors[page] = error;
          }
        }
      );
    }
  }
  /** The page remains owned by the set through actual submission or a capacity-blocked retry. */
  private _queueDetailPage(
    request: NativeStreamPageRequest,
    bytes: number,
    controller: AbortController
  ): void {
    const page = request.pageIndex;
    let operation;
    try {
      operation = this._detailBatch!.request(
        this._bank,
        request,
        bytes,
        controller.signal,
        this._gpuTriangles
      );
    } catch (error) {
      this._errors[page] = error;
      this._releaseRequestPins(page);
      return;
    }
    this._operations[page] = operation;
    this._controllers[page] = controller;
    const finish = () => {
      this._operations[page] = undefined;
      this._releaseRequestPins(page);
      this._startRequests();
    };
    void operation.promise.then(
      ({ data, installed }) => {
        if (this._operations[page] !== operation) {
          if (this._groups !== undefined && installed === true) {
            this._publishInstallation(page, true);
          }
          return;
        }
        if (installed === undefined) {
          this._data[page] = data;
          this._blockedAt[page] = this._bank.pool!.capacityRevision;
          return;
        }
        this._publishInstallation(page, installed);
        finish();
      },
      (error) => {
        if (this._operations[page] !== operation) {
          return;
        }
        if (!controller.signal.aborted) {
          this._errors[page] = error;
        }
        finish();
      }
    );
  }

  private _publishInstallation(page: number, installed: boolean): void {
    if (this._destroyed) {
      return;
    }
    this._residencyChanged(page, true);
    if (page !== 0 && this._groups !== undefined && (this._wanted[page]! & viewDemand) !== 0) {
      this._holdDemandPage(page);
    }
    if (installed) {
      if (this._gpuResidency === undefined) {
        this._handoffPending = true;
      } else if (this._gpuPublications !== undefined) {
        this._gpuPublications.set(page, this._backend.frameSubmissionSerial);
      } else {
        this._bank.acknowledgeInstallation(page);
      }
    }
  }

  /**
   * @private Retain asynchronous native preparation so remove/destroy waits for its temporary buffers to retire.
   */
  private _queueInstall(): void {
    if (this._installing || this._destroyed) {
      return;
    }
    const revision = this._bank.pool?.capacityRevision ?? 0;
    let pending = false;
    for (let i = 0; i < this._data.length; i++) {
      if (this._data[i] !== undefined && this._blockedAt[i] !== revision) {
        pending = true;
        break;
      }
    }
    if (!pending) {
      return;
    }
    const job = this._installReady();
    this._installation = job;
    void job.then(
      () => {
        if (this._installation === job) {
          this._installation = undefined;
        }
        this._queueInstall();
      },
      (error) => {
        this._errors[0] = error;
        if (this._installation === job) {
          this._installation = undefined;
        }
      }
    );
  }
  /**
   * @private A bounded one-per-page array serializes real installations; cancelled/stale results cannot clear a replacement operation.
   */
  private async _installReady(): Promise<void> {
    if (this._installing || this._destroyed) {
      return;
    }
    this._installing = true;
    try {
      while (!this._destroyed) {
        const revision = this._bank.pool?.capacityRevision ?? 0;
        let page = -1;
        for (let i = 0; i < this._data.length; i++) {
          if (this._data[i] !== undefined && this._blockedAt[i] !== revision) {
            page = i;
            break;
          }
        }
        if (page === -1) {
          break;
        }
        const data = this._data[page]!;
        this._data[page] = undefined;
        const operation = this._operations[page];
        const controller = this._controllers[page]!;
        let waiting = false;
        try {
          const installed = await this._bank.install(data, controller.signal);
          if (installed === undefined) {
            if (this._operations[page] === operation) {
              waiting = true;
              this._data[page] = data;
              this._blockedAt[page] = this._bank.pool!.capacityRevision;
            }
          } else {
            this._publishInstallation(page, installed);
          }
        } catch (error) {
          if (!controller.signal.aborted && !this._destroyed) {
            this._errors[page] = error;
          }
        } finally {
          if (!waiting && this._operations[page] === operation) {
            this._operations[page] = undefined;
            this._releaseRequestPins(page);
          }
        }
      }
    } finally {
      this._installing = false;
      if (this._detailBatch !== undefined) {
        this._startRequests();
      }
    }
  }
}
