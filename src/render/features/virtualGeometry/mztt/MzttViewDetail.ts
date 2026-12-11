import { snapshotPlacement, resolveSnapshot } from './MzttPick.js';
import type { NaniteCullPhase, NaniteSurfacePhase } from '../../../pipeline/contracts/SceneGeometryWork.js';
import type { NaniteDrawStatistics } from '../NaniteDrawStatistics.js';
import type { OcclusionPass } from '../../occlusion/OcclusionPass.js';
import type { NativeGlassOit } from '../NativeGlassOit.js';
import { Cartesian3 } from '@cesium/core';
import type { BoundingSphere, CullingVolume } from '@cesium/core';
import { maximumMzttOpenGroup } from '../../../../shared/nanite/MzttTile.js';
import type { MzttReadRequest } from '../../../../shared/nanite/MzttTile.js';
import type { NativeLodDirectory } from '../../../../shared/nanite/NativeLodDirectory.js';
import type { NativeStreamPageResult, NativeStreamResult } from '../../../../shared/nanite/NativeStream.js';
import type { NaniteLoaderGroup } from '../../../resources/NaniteLoaderGroup.js';
import type { NativePreparedBlock } from '../../../../shared/nanite/NativePreparedRoots.js';
import type { Camera } from '../../../scene/Camera.js';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ResourceClient } from '../../../resources/ResourceClient.js';
import type { MeshoptGpuDecoder } from '../../../gpu/codecs/MeshoptGpuDecoder.js';
import { NativeGeometryBank } from '../NativeGeometryBank.js';
import type { NativePageInstallationProgram } from '../NativeGeometryBank.js';
import type { NaniteRegistration, NaniteStreamingManager } from '../NaniteStreamingManager.js';
import type { NativeGeometryPool } from '../NativeGeometryPool.js';
import type { NativeDetailBatch } from '../NativeDetailBatch.js';
import { NativeGeometrySet } from '../NativeGeometrySet.js';
import { nativeRootBatches } from '../nativeRootBatches.js';
import type { NativeRootPrimitive } from '../NativeRootPrimitive.js';
import type { TileComponent } from './installTile.js';
import type { IndexedDraw } from '../../../gpu/IndexedDraw.js';
import type { MzttGpuRootRaster } from './MzttGpuRootRaster.js';
import { MzttGpuDetailRaster } from './MzttGpuDetailRaster.js';
import type { TemporalGeometry } from '../../temporalReconstruction/TemporalGeometry.js';
import type { ModelViewUniforms } from '../../model/ModelViewUniforms.js';
import { StaticModelProgram } from '../../model/StaticModelProgram.js';
import type { UniformPageSet } from '../../../gpu/UniformPageSet.js';

export interface MzttDetailCandidate {
  readonly row: number;
  readonly index: number;
  readonly component: TileComponent;
  readonly bounds: BoundingSphere;
  readonly error: number;
}

interface Opening {
  readonly entry: Detail;
  readonly controller: AbortController;
  readonly key: string;
}

type PreparedRow = Extract<NativeStreamResult, { kind: 'preparedRoots' }>['rows'][number];

interface Detail {
  opening?: AbortController;
  singleOpen?: boolean;
  readonly input: MzttDetailCandidate;
  score: number;
  set?: NativeGeometrySet;
  bank?: NativeGeometryBank;
  gpu?: { readonly owner: MzttGpuDetailRaster; readonly index: number };
  error?: unknown;
  retiring?: Promise<void>;
}
const mib = 1024 * 1024;
const openingPixels = 2;
const closingPixels = 1;
// Start each fine-open burst with a small leading group for rapid first detail, then ramp to maximumMzttOpenGroup.
const initialMzttOpenGroup = 2;
const burstRecoveryWindowMs = 1000;
// Keep a short reversal inside a visible tile from reopening the same fine directory and GPU pages.
const outsideRetentionMs = 2000;
const maximumOutsideComponents = 16;

/** Opens geometry directories only for visible projected error. The existing Nanite set chooses and commits pages. */
export class MzttViewDetail {
  private readonly _entries: readonly Detail[];
  private readonly _byIndex: readonly (Detail | undefined)[];
  private readonly _active: Detail[] = [];
  private readonly _recentlyOutside = new Map<Detail, number>();
  private _nextOutsideExpiry = Infinity;
  // Publish a new list only at membership changes. Every pass in a frame borrows the same list.
  private _gpuBatches: readonly MzttGpuDetailRaster[] = [];
  private _frameBatches = this._gpuBatches;
  private readonly _gpuRetiring = new Set<Promise<void>>();
  private _gpuJob: Promise<void> | undefined;
  private _gpuError: unknown;
  private _membership = 0;
  private _gpuAttempt = -1;
  private _lastCamera: Camera | undefined;
  private _volume: CullingVolume | undefined;
  private _view = -1;
  private _projection = -1;
  private _height = 0;
  private readonly _openGroups = new Map<AbortController, Promise<void>>();
  private _lastFineGroupMs: number | undefined;
  private _job: Promise<void> | undefined;
  private _next: Detail | undefined;
  private _registration: NaniteRegistration | undefined;
  private get _pool(): NativeGeometryPool | undefined {
    return this._registration?.geometry;
  }
  private _decoder: MeshoptGpuDecoder | undefined;
  private _batch: NativeDetailBatch | undefined;
  private _program: NativePageInstallationProgram | undefined;
  private _surfaceProgram: StaticModelProgram | undefined;
  private _glassProgram: StaticModelProgram | undefined;
  private _placementPages: UniformPageSet | undefined;
  private _closed = false;

  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _client: ResourceClient,
    private readonly _tile: MzttReadRequest,
    private readonly _catalog: NativePreparedBlock,
    inputs: readonly MzttDetailCandidate[],
    private readonly _viewUniforms: ModelViewUniforms,
    private readonly _prepareSurface: (primitive: NativeRootPrimitive, signal: AbortSignal) => Promise<void>,
    private readonly _streaming: NaniteStreamingManager,
    private readonly _loader: NaniteLoaderGroup,
    private readonly _rootRaster?: MzttGpuRootRaster,
    private readonly _detailPoolBudgetBytes = 32 * mib
  ) {
    const byIndex: Detail[] = [];
    this._entries = inputs.map((input) => {
      const entry = { input, score: 0 };
      byIndex[input.index] = entry;
      return entry;
    });
    this._byIndex = byIndex;
  }

  *surfaces(): Iterable<NativeRootPrimitive> {
    for (const entry of this._entries) {
      if (entry.set !== undefined) {
        yield entry.set.surface;
      }
    }
  }

  get diagnostics() {
    let clusters = 0;
    let components = 0;
    let errors = Number(this._gpuError !== undefined);
    let firstError = this._gpuError === undefined ? undefined : String(this._gpuError);
    let gpuComponents = 0;
    let glassFineClusters = 0;
    let glassGpuComponents = 0;
    for (const entry of this._entries) {
      if (entry.error !== undefined) {
        errors++;
        firstError ??= String(entry.error);
      }
      if (entry.set !== undefined) {
        const selected =
          entry.gpu === undefined
            ? entry.set.lod.selectedDetailClusters
            : entry.gpu.owner.fineClusters(entry.gpu.index);
        clusters += selected;
        if (entry.gpu !== undefined) {
          gpuComponents++;
        }
        if (entry.input.component.blend) {
          glassFineClusters += selected;
          if (entry.gpu !== undefined) {
            glassGpuComponents++;
          }
        }
        const detailErrors = entry.set.inspect().errors;
        errors += detailErrors.length;
        firstError ??= detailErrors[0];
        components++;
      }
    }
    return {
      clusters,
      components,
      errors,
      firstError,
      gpuComponents,
      glassFineClusters,
      glassGpuComponents,
      gpuBatches: this._gpuBatches.length,
    };
  }

  prepare(camera: Camera, volume: CullingVolume): void {
    this._lastCamera = camera;
    // Download demand follows the stable camera. The jittered view is only used for rasterization.
    const view = camera.frameView;
    const height = this._backend.height;
    const now = performance.now();
    if (
      this._view !== view.viewRevision ||
      this._projection !== view.projectionRevision ||
      this._height !== height
    ) {
      this._view = view.viewRevision;
      this._projection = view.projectionRevision;
      this._height = height;
      this._volume = volume;
      const pixels = height * Math.abs(view.projection[5]!) * 0.5;
      for (const entry of this._entries) {
        const { bounds, error } = entry.input;
        const distance = Math.max(0.1, Cartesian3.distance(camera.positionWC, bounds.center) - bounds.radius);
        entry.score = volume.computeVisibility(bounds) === -1 ? 0 : (error * pixels) / distance;
        if (entry.score < closingPixels) {
          entry.opening?.abort();
          if (entry.set !== undefined) {
            if (entry.score === 0 && this._rootRaster !== undefined) {
              if (!this._recentlyOutside.has(entry)) {
                const expires = now + outsideRetentionMs;
                this._recentlyOutside.set(entry, expires);
                this._nextOutsideExpiry = Math.min(this._nextOutsideExpiry, expires);
              }
            } else {
              this._retire(entry);
            }
          }
        } else {
          this._recentlyOutside.delete(entry);
        }
      }
      this._selectNext();
    }
    if (now >= this._nextOutsideExpiry || this._recentlyOutside.size > maximumOutsideComponents) {
      this._nextOutsideExpiry = Infinity;
      for (const [entry, expires] of this._recentlyOutside) {
        if (expires > now && this._recentlyOutside.size <= maximumOutsideComponents) {
          this._nextOutsideExpiry = expires;
          break;
        }
        this._retire(entry);
      }
    }
    this._startNextOpen();
    if (
      this._rootRaster !== undefined &&
      this._job === undefined &&
      this._loader.openingGroups === 0 &&
      this._loader.gpuOwner === undefined &&
      !this._loader.detailBatchBusy &&
      this._loader.lastGpuSerial !== this._backend.frameSubmissionSerial &&
      this._gpuJob === undefined &&
      this._gpuRetiring.size === 0 &&
      this._gpuAttempt !== this._membership &&
      this._gpuError === undefined
    ) {
      this._gpuAttempt = this._membership;
      const entries = this._active.filter((entry) => entry.gpu === undefined);
      if (entries.length !== 0) {
        this._loader.gpuOwner = this;
        this._gpuJob = this._admitGpu(entries)
          .catch((error: unknown) => {
            this._gpuError = error;
          })
          .finally(() => {
            this._loader.gpuOwner = undefined;
            this._loader.lastGpuSerial = this._backend.frameSubmissionSerial;
            this._gpuJob = undefined;
          });
      }
    }
  }

  private _startNextOpen(afterRead = false): void {
    if (
      this._closed ||
      (this._openGroups.size > 0 &&
        (!afterRead || this._openGroups.size >= 2 || this._batch === undefined)) ||
      this._next === undefined
    ) {
      return;
    }
    const startMs = performance.now();
    const quota =
      this._lastFineGroupMs !== undefined && startMs - this._lastFineGroupMs <= burstRecoveryWindowMs
        ? maximumMzttOpenGroup
        : initialMzttOpenGroup;
    this._lastFineGroupMs = startMs;
    const group: Opening[] = [];
    do {
      const entry = this._next;
      const ticket: Opening = { entry, key: crypto.randomUUID(), controller: new AbortController() };
      entry.opening = ticket.controller;
      group.push(ticket);
      this._selectNext();
    } while (
      this._next !== undefined &&
      this._batch !== undefined &&
      group.length < quota &&
      !group[0]!.entry.singleOpen &&
      !this._next.singleOpen
    );
    const controller = new AbortController();
    const job = this._openGroup(group, controller.signal)
      .catch((error: unknown) => {
        for (const { entry, controller: rowController } of group) {
          if (!rowController.signal.aborted) {
            entry.error = error;
          }
        }
      })
      .finally(() => {
        for (const { entry } of group) {
          delete entry.opening;
        }
        this._openGroups.delete(controller);
        this._job = this._openGroups.values().next().value;
        this._selectNext();
        if (!this._closed && this._next !== undefined) {
          queueMicrotask(() => this._startNextOpen());
        }
      });
    this._openGroups.set(controller, job);
    this._job = job;
  }

  drawComponent(index: number, camera: Camera, view: FrameView) {
    const set = this._byIndex[index]?.set;
    if (set !== undefined) {
      const draws = set.prepareFrame(camera, view, this._volume, true);
      if (set.lod.selectedDetailClusters !== 0) {
        return draws;
      }
    }
    return undefined;
  }

  /** New or over-capacity sets retain the indexed path until their GPU batch is published. */
  appendRasterDetails(camera: Camera, view: FrameView, output: IndexedDraw[]): void {
    this._frameBatches = this._gpuBatches;
    for (const batch of this._frameBatches) {
      batch.prepareFrame(camera);
    }
    for (const entry of this._active) {
      if (entry.gpu !== undefined) {
        continue;
      }
      const index = entry.input.index;
      const draws = this.drawComponent(index, camera, view);
      this._rootRaster!.setDetailed(index, draws !== undefined);
      if (draws !== undefined) {
        for (const draw of draws) {
          output.push(draw);
        }
      }
    }
  }

  get gpuDrawCount(): number {
    let count = 0;
    for (const batch of this._frameBatches) {
      count += batch.drawCount;
    }
    return count;
  }

  setColorScale(scale: number): void {
    for (const batch of this._gpuBatches) {
      batch.setColorScale(scale);
    }
  }

  encode(encoder: GPUCommandEncoder): boolean {
    let encoded = false;
    for (const batch of this._frameBatches) {
      if (batch.encode(encoder)) {
        encoded = true;
      }
    }
    return encoded;
  }

  recordDrawNumbers(pass: GPUComputePassEncoder, stats: NaniteDrawStatistics): void {
    for (const batch of this._frameBatches) {
      batch.recordDrawNumbers(pass, stats);
    }
  }
  get hasClusterOcclusion(): boolean {
    return this._frameBatches.some((batch) => batch.hasClusterOcclusion);
  }
  filterOpaqueClusters(pass: GPUComputePassEncoder, stage: OcclusionPass, phase: NaniteCullPhase): void {
    for (const batch of this._frameBatches) {
      batch.filterOpaqueClusters(pass, stage, phase);
    }
  }

  maskGlass(pass: GPUComputePassEncoder, stage: OcclusionPass, bound: Float32Array<ArrayBuffer>): void {
    for (const batch of this._frameBatches) {
      batch.maskGlass(pass, stage, bound);
    }
  }

  encodeGlass(pass: GPURenderPassEncoder, stage: NativeGlassOit): void {
    for (const batch of this._frameBatches) {
      batch.encodeGlass(pass, stage);
    }
  }

  encodePick(
    pick: import('../../picking/PickPass.js').PickDraws,
    resolve: import('./MzttPick.js').ResolveMztt,
    submitted: ReadonlySet<IndexedDraw>
  ): void {
    for (const batch of this._frameBatches) {
      batch.encodePick(pick, resolve);
    }
    for (const entry of this._active) {
      if (
        !entry.set?.pickRanges.length ||
        !entry.bank ||
        (entry.gpu && this._frameBatches.includes(entry.gpu.owner))
      ) {
        continue;
      }
      const bank = entry.bank;
      const snapshot = snapshotPlacement({ component: entry.input.index, bank });
      const pose = entry.set.surface.borrowClusterPlacement();
      for (const draw of entry.set.pickRanges) {
        if (!submitted.has(draw)) {
          continue;
        }
        const physical = bank.pool?.banks.findIndex((stream) => stream.indices === draw.indices) ?? 0;
        pick.range(draw, pose.mode - 1, (_, first, vertex) =>
          resolveSnapshot(snapshot, physical, first, vertex, resolve)
        );
      }
    }
  }

  encodeSurface(
    pass: GPURenderPassEncoder,
    format: GPUTextureFormat,
    temporal: TemporalGeometry | undefined,
    phase: NaniteSurfacePhase = 'all'
  ): void {
    for (const batch of this._frameBatches) {
      batch.encodeSurface(pass, format, temporal, phase);
    }
  }

  settle(submitted: boolean): void {
    for (const batch of this._frameBatches) {
      batch.settle(submitted);
    }
  }

  async destroy(): Promise<void> {
    this._closed = true;
    for (const controller of this._openGroups.keys()) {
      controller.abort();
    }
    for (const entry of this._entries) {
      entry.opening?.abort();
      if (entry.set !== undefined) {
        this._retire(entry);
      }
    }
    await Promise.allSettled([
      ...this._openGroups.values(),
      this._gpuJob,
      ...this._entries.map((entry) => entry.retiring),
      ...this._gpuRetiring,
    ]);
    this._program?.destroy();
    this._surfaceProgram?.destroy();
    this._glassProgram?.destroy();
    if (this._placementPages !== undefined) {
      this._backend.releaseUniformPageSet(this._placementPages);
    }
    this._registration?.release();
  }

  private async _admitGpu(entries: readonly Detail[]): Promise<void> {
    const inputs = entries.map((entry) => ({
      component: entry.input.index,
      set: entry.set!,
      bank: entry.bank!,
    }));
    const owner = await MzttGpuDetailRaster.create(
      this._backend,
      this._rootRaster!,
      this._viewUniforms,
      this._pool!,
      inputs,
      this._registration!.index
    );
    if (owner === undefined) {
      return;
    }
    // Resource completion and visibility retirement can race pipeline preparation, which borrows the old sets.
    if (this._closed || entries.some((entry, index) => entry.set !== inputs[index]!.set)) {
      this._gpuAttempt = -1;
      await owner.destroy();
      return;
    }
    owner.publish();
    for (const [index, entry] of entries.entries()) {
      entry.gpu = { owner, index };
    }
    this._gpuBatches = [...this._gpuBatches, owner];
  }

  private _selectNext(): void {
    this._next = undefined;
    if (this._closed) {
      return;
    }
    let score = openingPixels;
    for (const entry of this._entries) {
      if (
        entry.set === undefined &&
        entry.retiring === undefined &&
        entry.error === undefined &&
        entry.opening === undefined &&
        entry.score >= score
      ) {
        this._next = entry;
        score = entry.score;
      }
    }
  }

  private _retire(entry: Detail): void {
    this._recentlyOutside.delete(entry);
    const set = entry.set!;
    delete entry.set;
    delete entry.bank;
    if (this._rootRaster !== undefined) {
      this._active.splice(this._active.indexOf(entry), 1);
      this._membership++;
      const gpu = entry.gpu;
      if (gpu !== undefined) {
        delete entry.gpu;
        gpu.owner.retire(gpu.index, !this._closed);
        if (gpu.owner.size === 0) {
          this._gpuBatches = this._gpuBatches.filter((batch) => batch !== gpu.owner);
          this._frameBatches = this._frameBatches.filter((batch) => batch !== gpu.owner);
          const retiring = gpu.owner
            .destroy()
            .catch((error: unknown) => {
              this._gpuError = error;
            })
            .finally(() => {
              this._gpuRetiring.delete(retiring);
            });
          this._gpuRetiring.add(retiring);
        }
      } else if (!this._closed) {
        this._rootRaster.setDetailed(entry.input.index, false);
      }
    }
    entry.retiring = set
      .destroy()
      .catch((error: unknown) => {
        entry.error = error;
      })
      .finally(() => {
        delete entry.retiring;
        this._selectNext();
      });
  }

  private _createFineBank(key: string, directory: NativeLodDirectory): Promise<NativeGeometryBank> {
    return NativeGeometryBank.create(
      this._backend,
      key,
      directory,
      32 * mib,
      this._pool!,
      this._decoder!,
      this._program!
    );
  }

  private async _openGroup(group: readonly Opening[], signal: AbortSignal): Promise<void> {
    this._loader.openingGroups++;
    try {
      await this._openGroupBody(group, signal);
    } finally {
      this._loader.openingGroups--;
    }
  }

  private async _openGroupBody(group: readonly Opening[], signal: AbortSignal): Promise<void> {
    const first = group[0]!;
    const readSignal = group.length === 1 ? AbortSignal.any([signal, first.controller.signal]) : signal;
    let rows: readonly PreparedRow[];
    try {
      const readDirectory = async () => {
        const release = await this._loader.fineReads.acquire(readSignal);
        try {
          return await this._client.requestMzttFine(
            {
              tile: this._tile,
              catalog: this._catalog,
              row: first.entry.input.row,
              key: first.key,
              ...(group.length === 1
                ? {}
                : {
                    additional: group.slice(1).map(({ entry, key }) => ({
                      row: entry.input.row,
                      key,
                    })),
                  }),
            },
            readSignal,
            release
          ).promise;
        } finally {
          release();
        }
      };
      let response: NativeStreamResult;
      if (this._batch === undefined) {
        // Both jobs belong to this open. Settle both before cancellation can release their resources.
        const [directory, storage] = await Promise.allSettled([readDirectory(), this._prepareStorage()]);
        if (directory.status === 'rejected') {
          throw directory.reason;
        }
        if (storage.status === 'rejected') {
          throw storage.reason;
        }
        response = directory.value;
      } else {
        response = await readDirectory();
      }
      if (
        response.kind !== 'preparedRoots' ||
        response.rows.length !== group.length ||
        response.rows.some((row, index) => row.root.key !== group[index]!.key)
      ) {
        throw new Error('Unexpected MZTT detail directory batch.');
      }
      rows = response.rows;
      // Overlap fetching the next directory group while this group's roots and surfaces install.
      this._startNextOpen(true);
    } catch (error) {
      // One bad directory must not permanently suppress the other visible components.
      if (this._client.active) {
        const closeRequest =
          group.length === 1
            ? ({ action: 'close', key: first.key } as const)
            : ({ action: 'closeMany', keys: group.map((ticket) => ticket.key) } as const);
        await this._client.requestNativeStream(closeRequest).promise;
      }
      for (const { entry, controller } of group) {
        if (!signal.aborted && !controller.signal.aborted) {
          if (group.length > 1) {
            entry.singleOpen = true;
          } else {
            entry.error = error;
          }
        }
      }
      return;
    }
    let prepared:
      | {
          readonly bank: NativeGeometryBank;
          readonly root: NativeStreamPageResult;
          readonly signal: AbortSignal;
        }[]
      | undefined;
    if (group.length > 1) {
      prepared = [];
      try {
        for (const [index, ticket] of group.entries()) {
          const ownSignal = AbortSignal.any([signal, ticket.controller.signal]);
          ownSignal.throwIfAborted();
          const { directory, root } = rows[index]!;
          // Shared staging binds already-decoded bytes. An encoded root can use the single-page decoder.
          if (root.data.encoding !== undefined) {
            throw new Error('Encoded MZTT root requires single open.');
          }
          const bank = await this._createFineBank(ticket.key, directory);
          prepared.push({ bank, root, signal: ownSignal });
        }
        const alignment = this._backend.device.limits.minStorageBufferOffsetAlignment;
        for await (const batch of nativeRootBatches(prepared, alignment)) {
          const batchSignal = AbortSignal.any(batch.map((item) => item.signal));
          batchSignal.throwIfAborted();
          await NativeGeometryBank.installRootBatch(this._backend, batch, batchSignal);
        }
      } catch {
        // installRootBatch settles all attempted reservations before rejecting. This group still owns
        // every bank and remote key, including any successfully submitted earlier sub-batch.
        for (const { bank } of prepared) {
          bank.destroy();
        }
        if (this._client.active) {
          await this._client.requestNativeStream({
            action: 'closeMany',
            keys: group.map((ticket) => ticket.key),
          }).promise;
        }
        for (const { entry, controller } of group) {
          if (!signal.aborted && !controller.signal.aborted) {
            entry.singleOpen = true;
          }
        }
        return;
      }
    }
    for (const [index, ticket] of group.entries()) {
      try {
        const item = prepared?.[index];
        // Each row now owns its bank. Surface preparation and membership publication retain their
        // original order and error boundary, including cancellation after a successful root submit.
        await this._installRow(
          ticket.entry,
          ticket.key,
          item?.signal ?? AbortSignal.any([signal, ticket.controller.signal]),
          rows[index]!,
          item?.bank
        );
      } catch (error) {
        if (!signal.aborted && !ticket.controller.signal.aborted) {
          ticket.entry.error = error;
        }
      }
    }
  }

  private async _installRow(
    entry: Detail,
    key: string,
    signal: AbortSignal,
    row: PreparedRow,
    bank?: NativeGeometryBank
  ): Promise<void> {
    let set: NativeGeometrySet | undefined;
    try {
      if (!this._loader.takeRow()) {
        await this._loader.waitRow(signal);
      }
      const { directory, root, routing } = row;
      signal.throwIfAborted();
      if (bank === undefined) {
        bank = await this._createFineBank(key, directory);
        const pool = this._pool!;
        // A displayed cut can hold all remaining space. The coarse tile keeps drawing
        // while this one prepared root waits for eviction eligibility or view cancellation.
        for (;;) {
          const revision = pool.capacityRevision;
          if ((await bank.install(root, signal)) !== undefined) {
            break;
          }
          // An offscreen root must yield its slot to a visible component before we wait.
          const oldestOutside = this._recentlyOutside.keys().next();
          if (!oldestOutside.done) {
            this._retire(oldestOutside.value);
          } else {
            await pool.waitForCapacityChange(revision, signal);
          }
        }
      }
      const { matrix, color, doubleSided } = entry.input.component;
      set = await NativeGeometrySet.create(
        this._backend,
        this._client,
        bank,
        routing!,
        matrix,
        color,
        doubleSided,
        { maximumPixelsPerEdge: openingPixels },
        this._placementPages,
        this._viewUniforms,
        entry.input.component.blend ? this._glassProgram : this._surfaceProgram,
        this._batch,
        true
      );
      await this._prepareSurface(set.surface, signal);
      signal.throwIfAborted();
      entry.set = set;
      if (this._lastCamera !== undefined && this._volume !== undefined) {
        set.prepareStartupDemand(this._lastCamera, this._volume);
      }
      if (this._rootRaster !== undefined) {
        entry.bank = bank;
        this._membership++;
        const after = this._active.findIndex((candidate) => candidate.input.index > entry.input.index);
        this._active.splice(after === -1 ? this._active.length : after, 0, entry);
      }
    } catch (error) {
      if (set !== undefined) {
        await set.destroy();
      } else {
        bank?.destroy();
        if (this._client.active) {
          await this._client.requestNativeStream({ action: 'close', key }).promise;
        }
      }
      throw error;
    }
  }

  private async _prepareStorage(): Promise<void> {
    this._registration ??= this._streaming.registerDetail(this._detailPoolBudgetBytes);
    const { decoder, batch } = await this._loader.prepare();
    this._decoder = decoder;
    this._program ??= await NativeGeometryBank.prepareInstallationProgram(this._backend, true);
    if (this._entries.some(({ input }) => !input.component.blend)) {
      this._surfaceProgram ??= await StaticModelProgram.create(
        this._backend,
        false,
        this._viewUniforms.layout
      );
    }
    if (this._entries.some(({ input }) => input.component.blend)) {
      this._glassProgram ??= await StaticModelProgram.create(this._backend, true, this._viewUniforms.layout);
    }
    this._placementPages ??= this._backend.createUniformPageSet({
      blockSize: 48,
      pageSlots: 256,
      uploadMode: 'span',
      label: 'MZTT detail placements',
    });
    this._batch = batch;
  }
}
