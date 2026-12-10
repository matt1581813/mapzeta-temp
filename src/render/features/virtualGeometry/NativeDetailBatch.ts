import type { MeshoptGpuDecoder } from '../../gpu/codecs/MeshoptGpuDecoder.js';
import { maximumMeshoptGpuBytes } from '../../gpu/codecs/MeshoptGpuDecoder.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { AssetReadQueue } from '../../resources/AssetReadQueue.js';
import type { ResourceClient, ResourceOperation } from '../../resources/ResourceClient.js';
import type {
  NativeStreamPageRequest,
  NativeStreamPageResult,
  NativeStreamResult,
} from '../../../shared/nanite/NativeStream.js';
import { maximumPreparedRootsPerBatch } from '../../../shared/nanite/NativePreparedRoots.js';
import { NativeGeometryBank } from './NativeGeometryBank.js';
import { nativeRootBatches } from './nativeRootBatches.js';

export interface NativeDetailOutcome {
  readonly data: NativeStreamPageResult;
  /** Undefined hands the already prepared page back to the capacity waiter. */
  readonly installed: boolean | undefined;
}

interface DetailJob {
  readonly identity: string;
  readonly visibleTriangles: number;
  readonly bank: NativeGeometryBank;
  readonly request: NativeStreamPageRequest;
  readonly signal: AbortSignal;
  readonly bytes: number;
  readonly origin: string;
  readonly resolve: (outcome: NativeDetailOutcome) => void;
  readonly reject: (error: unknown) => void;
}

interface PreparedDetail {
  readonly job: DetailJob;
  readonly bank: NativeGeometryBank;
  readonly root: NativeStreamPageResult;
}

interface PacketOutcome {
  readonly packet: PacketRead;
  readonly rows: PreparedDetail[];
}

type PacketRead = Promise<PacketOutcome>;

/** Maximum detail pages installed per submitted Scene frame when preserving cut history. */
const maximumDetailInstallsPerFrame = 18;
/** Maximum elapsed ms spent installing detail batches per submitted Scene frame. */
const maximumDetailInstallElapsedMs = 6;

/** Scene-owned page preparation and installation. Reading, ready and installing packets share a bounded slot budget. */
export class NativeDetailBatch {
  private readonly _queued = new Set<DetailJob>();
  private readonly _reading = new Map<string, DetailJob>();
  private readonly _maximumRequests: number;
  private readonly _activeReads = new Set<ResourceOperation<NativeStreamResult>>();
  private readonly _packets: PacketRead[] = [];
  private readonly _readyPackets: PacketOutcome[] = [];
  private readonly _deferred: PreparedDetail[] = [];
  private readonly _cutFrames: WeakMap<NativeGeometryBank, number> | undefined;
  get diagnostics() {
    return {
      queuedPages: this._queued.size,
      readingBatches: this._activeReads.size,
      heldSlots: this._packets.length,
    };
  }
  /** Whether the consumer loop is currently awaiting reads or installing ready waves. */
  get isRunning(): boolean {
    return this._run !== undefined;
  }
  private readonly _lifetime = new AbortController();
  private _refillQueued = false;
  private _awaitingCut = false;
  private _installsInFrame = 0;
  private _installElapsed = 0;
  private _burstTakes = 0;
  private _lastTakeMs = -Infinity;
  private _run: Promise<void> | undefined;
  private _closed = false;
  private _rootsPending: Promise<void> | undefined;
  private _admitRoots: (() => void) | undefined;

  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _client: ResourceClient,
    private readonly _decoder: MeshoptGpuDecoder,
    prepareBeforeRoots = false,
    private readonly _pagesPerBatch = maximumPreparedRootsPerBatch,
    private readonly _groupQueue?: AssetReadQueue,
    preserveCutHistory = false
  ) {
    this._maximumRequests = _client.diagnostics.maximumRequests;
    this._cutFrames = preserveCutHistory ? new WeakMap() : undefined;
    if (prepareBeforeRoots) {
      this._rootsPending = new Promise<void>((resolve) => {
        this._admitRoots = resolve;
      });
    }
  }

  /** Resume detail pages held for the next real submitted Scene frame so LOD history stays exact. */
  notifyFrameSubmitted(): void {
    this._installsInFrame = 0;
    this._installElapsed = 0;
    if (this._awaitingCut && !this._closed) {
      this._awaitingCut = false;
      this._schedule();
    }
  }

  /** Let a decoded packet wait while the root coverage takes its physical slots. */
  finishRootAdmission(): void {
    this._admitRoots?.();
    this._admitRoots = undefined;
    this._rootsPending = undefined;
    if (this._queued.size !== 0) {
      this._schedule();
    }
  }

  /** The set has admitted the page's demand and retained its dependencies before enqueuing. */
  request(
    bank: NativeGeometryBank,
    request: NativeStreamPageRequest,
    bytes: number,
    signal: AbortSignal,
    visibleTriangles: number
  ): { promise: Promise<NativeDetailOutcome>; cancel(): void } {
    const identity = request.key + '/' + request.pageIndex;
    const reading = this._reading.get(identity);
    const reuseRead = reading?.signal.aborted === true;
    if (this._closed || (!reuseRead && this._queued.size >= this._maximumRequests)) {
      throw new Error('Native detail admission is unavailable.');
    }
    let job!: DetailJob;
    const promise = new Promise<NativeDetailOutcome>((resolve, reject) => {
      job = {
        identity,
        bank,
        request,
        signal,
        bytes,
        origin: new URL(request.url).origin,
        resolve,
        reject,
        visibleTriangles,
      };
    });
    if (reuseRead) {
      // Canceling one demand does not cancel a shared Resource packet. A revisit can use its bytes.
      this._reading.set(identity, job);
    } else {
      this._queued.add(job);
      this._schedule();
    }
    return {
      promise,
      cancel: () => {
        this._queued.delete(job);
        job.reject(signal.reason);
        if (this._awaitingCut) {
          this._schedule();
        }
      },
    };
  }

  /** The collection first cancels its sets, then awaits this boundary before releasing the shared decoder. */
  async close(): Promise<void> {
    this._closed = true;
    this._awaitingCut = false;
    this._lifetime.abort();
    this.finishRootAdmission();
    for (const operation of this._activeReads) {
      operation.cancel();
    }
    for (const job of this._queued) {
      job.reject(job.signal.reason ?? new Error('Native detail batch closed.'));
    }
    this._queued.clear();
    for (const outcome of this._readyPackets.splice(0)) {
      for (const entry of outcome.rows) {
        entry.job.reject(entry.job.signal.reason ?? new Error('Native detail batch closed.'));
      }
    }
    for (const entry of this._deferred) {
      entry.job.reject(entry.job.signal.reason ?? new Error('Native detail batch closed.'));
    }
    this._deferred.length = 0;
    await this._run;
  }

  private get _slots(): number {
    // A ready payload stays charged until installed. Directory reads use the dedicated fine-read queue.
    return this._groupQueue ? Math.min(8, this._groupQueue.slots) : 2;
  }

  private _schedule(): void {
    if (this._closed) {
      return;
    }
    if (this._awaitingCut) {
      // Reads use only existing free slots; installation still waits for a real submitted frame.
      this._fillPackets(this._rootsPending === undefined ? this._slots : 1);
      return;
    }
    if (
      this._cutFrames !== undefined &&
      (this._installsInFrame >= maximumDetailInstallsPerFrame ||
        this._installElapsed >= maximumDetailInstallElapsedMs)
    ) {
      this._awaitingCut = true;
      this._fillPackets(this._rootsPending === undefined ? this._slots : 1);
      return;
    }
    if (this._run !== undefined) {
      if (
        this._groupQueue !== undefined &&
        this._packets.length > 0 &&
        this._packets.length < this._slots &&
        this._rootsPending === undefined &&
        !this._refillQueued
      ) {
        this._refillQueued = true;
        queueMicrotask(() => {
          this._refillQueued = false;
          // The current packet can finish before this turn's arrivals are coalesced.
          if (this._packets.length > 0) {
            this._fillPackets(this._slots);
          }
        });
      }
      return;
    }
    this._run = Promise.resolve()
      .then(() => this._consume())
      .finally(() => {
        this._run = undefined;
        if (
          !this._closed &&
          !this._awaitingCut &&
          (this._queued.size !== 0 || this._deferred.length !== 0 || this._packets.length !== 0)
        ) {
          this._schedule();
        }
      });
  }

  private _take(): DetailJob[] {
    const now = performance.now();
    if (now - this._lastTakeMs > 1000) {
      this._burstTakes = 0;
    }
    const rampLimit = this._burstTakes < 2 ? 4 : this._burstTakes === 2 ? 8 : 12;
    const limit = Math.min(this._pagesPerBatch, rampLimit);
    const byteLimit = Math.min(8 * 1024 * 1024, maximumMeshoptGpuBytes);
    const group: DetailJob[] = [];
    let bytes = 0;
    // Prioritize components already contributing geometry to the accepted view. Equal priorities remain FIFO.
    const queued = [...this._queued].sort((a, b) => b.visibleTriangles - a.visibleTriangles);
    for (const job of queued) {
      if (this._reading.has(job.identity) || (group.length !== 0 && job.origin !== group[0]!.origin)) {
        continue;
      }
      if (group.length !== 0 && bytes + job.bytes > byteLimit) {
        break;
      }
      group.push(job);
      this._queued.delete(job);
      this._reading.set(job.identity, job);
      bytes += job.bytes;
      if (group.length === limit) {
        break;
      }
    }
    if (group.length !== 0) {
      this._burstTakes++;
      this._lastTakeMs = now;
    }
    return group;
  }

  private async _prepare(jobs: readonly DetailJob[]) {
    const prepared: PreparedDetail[] = [];
    let operation: ResourceOperation<NativeStreamResult> | undefined;
    let admitted = jobs;
    const waitsForSlot = this._groupQueue !== undefined && this._groupQueue.active === this._groupQueue.slots;
    try {
      const read = () => {
        if (waitsForSlot) {
          // Visible demand may disappear or return while directory reads hold the group's slots.
          admitted = jobs.filter(({ identity }) => {
            const demand = this._reading.get(identity)!;
            if (!demand.signal.aborted) {
              return true;
            }
            demand.reject(demand.signal.reason);
            this._reading.delete(identity);
            return false;
          });
          if (admitted.length === 0) {
            return Promise.resolve(undefined);
          }
        }
        operation = this._client.requestNativeStream({
          action: 'preparePages',
          pages: admitted.map((job) => job.request),
        });
        this._activeReads.add(operation);
        return operation.promise;
      };
      const result = await (this._groupQueue ? this._groupQueue.run(this._lifetime.signal, read) : read());
      if (result === undefined) {
        return prepared;
      }
      if (result.kind !== 'preparedPages' || result.rows.length !== admitted.length) {
        throw new Error('Native detail preparation returned the wrong batch.');
      }
      for (let i = 0; i < admitted.length; i++) {
        const job = this._reading.get(admitted[i]!.identity)!;
        const row = result.rows[i]!;
        if (job.signal.aborted) {
          job.reject(job.signal.reason);
        } else if (row.kind === 'pageError') {
          job.reject(new Error(row.message));
        } else if (row.key !== job.request.key || row.pageIndex !== job.request.pageIndex) {
          job.reject(new Error('Prepared native detail has the wrong identity.'));
        } else {
          prepared.push({ job, bank: job.bank, root: row });
        }
      }
    } catch (error) {
      for (const { identity } of admitted) {
        this._reading.get(identity)!.reject(error);
      }
    } finally {
      for (const { identity } of admitted) {
        this._reading.delete(identity);
      }
      if (operation !== undefined) {
        this._activeReads.delete(operation);
      }
    }
    return prepared;
  }

  private _fillPackets(limit: number): void {
    while (!this._closed && this._packets.length < limit && this._queued.size !== 0) {
      const jobs = this._take();
      if (jobs.length === 0) {
        break;
      }
      const packet: PacketRead = this._prepare(jobs).then((rows) => {
        const result: PacketOutcome = { packet, rows };
        this._readyPackets.push(result);
        return result;
      });
      this._packets.push(packet);
    }
  }

  private _dependenciesInstalled(entry: PreparedDetail): boolean {
    const dependencies = entry.bank.directory?.pages[entry.root.pageIndex]?.dependencies;
    if (dependencies === undefined) {
      return true;
    }
    for (const dependency of dependencies) {
      if (!entry.bank.pageInstalled(dependency)) {
        return false;
      }
    }
    return true;
  }

  private async _installReadyWaves(): Promise<void> {
    for (;;) {
      const ready: PreparedDetail[] = [];
      const stillWaiting: PreparedDetail[] = [];
      const allowance =
        this._cutFrames !== undefined
          ? this._installElapsed >= maximumDetailInstallElapsedMs
            ? 0
            : maximumDetailInstallsPerFrame - this._installsInFrame
          : Infinity;
      if (allowance <= 0 && this._deferred.length !== 0) {
        this._awaitingCut = true;
        return;
      }
      const usedBanks = new Set<NativeGeometryBank>();
      const order = new Map<NativeGeometryBank, number>();
      for (const entry of this._deferred) {
        if (!order.has(entry.bank)) {
          order.set(entry.bank, order.size);
        }
      }
      this._deferred.sort(
        (a, b) => order.get(a.bank)! - order.get(b.bank)! || a.root.pageIndex - b.root.pageIndex
      );
      for (const entry of this._deferred) {
        if (entry.job.signal.aborted) {
          entry.job.reject(entry.job.signal.reason);
        } else if (
          this._cutFrames !== undefined &&
          this._cutFrames.get(entry.bank) === this._backend.frameSubmissionSerial
        ) {
          stillWaiting.push(entry);
        } else if (
          ready.length < allowance &&
          !usedBanks.has(entry.bank) &&
          this._dependenciesInstalled(entry)
        ) {
          usedBanks.add(entry.bank);
          ready.push(entry);
        } else {
          stillWaiting.push(entry);
        }
      }
      this._deferred.length = 0;
      this._deferred.push(...stillWaiting);
      if (ready.length === 0) {
        break;
      }
      for await (const batch of nativeRootBatches(
        ready,
        this._backend.device.limits.minStorageBufferOffsetAlignment
      )) {
        try {
          this._installsInFrame += batch.length;
          const installStart = performance.now();
          const outcomes = await NativeGeometryBank.installDetailBatch(this._backend, this._decoder, batch);
          this._installElapsed += performance.now() - installStart;
          for (let i = 0; i < batch.length; i++) {
            const { bank, job, root } = batch[i]!;
            const result = outcomes[i]!;
            if (result.status === 'fulfilled') {
              if (this._cutFrames !== undefined && result.value === true) {
                this._cutFrames.set(bank, this._backend.frameSubmissionSerial);
              }
              job.resolve({ data: root, installed: result.value });
            } else {
              job.reject(result.reason);
            }
          }
        } catch (error) {
          for (const { job } of batch) {
            job.reject(error);
          }
        }
      }
    }
  }

  private async _consume(): Promise<void> {
    this._fillPackets(this._rootsPending === undefined ? this._slots : 1);
    while (this._packets.length !== 0 || this._deferred.length !== 0) {
      const completed: PacketRead[] = [];
      const serial = this._backend.frameSubmissionSerial;
      const hasEligible = this._deferred.some(
        (entry) => this._cutFrames?.get(entry.bank) !== serial && this._dependenciesInstalled(entry)
      );
      if (
        !hasEligible &&
        this._readyPackets.length === 0 &&
        this._deferred.some(
          (entry) => this._cutFrames?.get(entry.bank) === serial && this._dependenciesInstalled(entry)
        )
      ) {
        this._awaitingCut = true;
        return;
      }
      if (this._packets.length !== 0 && !hasEligible && this._readyPackets.length === 0) {
        await Promise.race(this._packets);
      }
      if (this._rootsPending !== undefined) {
        await this._rootsPending;
      }
      // Coalesce only already completed replies. Every packet retains its charged slot
      // through this installation wave, including cancellation and error handling.
      for (const result of this._readyPackets.splice(0)) {
        completed.push(result.packet);
        this._deferred.push(...result.rows);
      }
      await this._installReadyWaves();
      for (const packet of completed) {
        // A packet retains its slot through installation, including the time it waits ready.
        const index = this._packets.indexOf(packet);
        if (index >= 0) {
          this._packets.splice(index, 1);
        }
      }
      this._fillPackets(this._slots);
      if (this._awaitingCut) {
        return;
      }
      if (this._packets.length === 0 && this._deferred.length !== 0) {
        if (
          this._cutFrames !== undefined &&
          this._deferred.some(
            ({ bank }) => this._cutFrames!.get(bank) === this._backend.frameSubmissionSerial
          )
        ) {
          this._awaitingCut = true;
          return;
        }
        for (const entry of this._deferred.splice(0)) {
          if (entry.job.signal.aborted) {
            entry.job.reject(entry.job.signal.reason);
          } else {
            entry.job.reject(new Error('Deferred detail page dependency did not complete.'));
          }
        }
      }
    }
  }
}
