import type { WebGPUBackend } from '../gpu/WebGPUBackend.js';
import { MeshoptGpuDecoder } from '../gpu/codecs/MeshoptGpuDecoder.js';
import type { ResourceClient } from './ResourceClient.js';
import { AssetReadQueue } from './AssetReadQueue.js';
import { NativeDetailBatch } from '../features/virtualGeometry/NativeDetailBatch.js';

/** Maximum detail pages grouped into one preparePages batch after the initial ramp. */
const maximumDetailBatchPages = 12;
/** Dedicated directory-open lanes keep MZTT root opening from queuing behind detail page waves. */
const maximumFineReadSlots = 8;
/** Maximum newly adopted detail rows installed per real submitted Scene frame. */
const rowCreditsPerFrame = 16;
/** Maximum elapsed ms spent admitting new rows before waiting for the next real frame submission. */
const maximumRowAdoptionElapsedMs = 6;

interface RowWaiter {
  readonly grant: () => void;
}

/** Shared by the live Nanite assets registered to one loader in this Scene Worker. */
export class NaniteLoaderGroup {
  members = 0;
  openingGroups = 0;
  gpuOwner: unknown = undefined;
  lastGpuSerial = -1;
  readonly reads: AssetReadQueue;
  readonly fineReads: AssetReadQueue;
  private _batch?: NativeDetailBatch;
  private _rowCredits = rowCreditsPerFrame;
  private _firstRowAt: number | undefined;
  private readonly _rowWaiters: RowWaiter[] = [];

  get diagnostics() {
    return {
      members: this.members,
      readSlots: this.readSlots,
      activeReads: this.reads.active + this.fineReads.active,
      waitingReads: this.reads.waiting + this.fineReads.waiting,
      ...(this._batch?.diagnostics ?? { queuedPages: 0, readingBatches: 0, heldSlots: 0 }),
    };
  }

  /** Whether the shared detail batch is actively consuming or installing pages. */
  get detailBatchBusy(): boolean {
    return this._batch?.isRunning === true;
  }

  private _pending: Promise<{ decoder: MeshoptGpuDecoder; batch: NativeDetailBatch }> | undefined;

  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _resources: ResourceClient,
    readonly readSlots: number
  ) {
    this.reads = new AssetReadQueue(readSlots);
    this.fineReads = new AssetReadQueue(Math.min(maximumFineReadSlots, readSlots));
  }

  /** Consume one row-adoption credit for the current Scene frame submission. */
  takeRow(): boolean {
    const now = performance.now();
    if (
      this._rowCredits === 0 ||
      (this._firstRowAt !== undefined && now - this._firstRowAt >= maximumRowAdoptionElapsedMs)
    ) {
      return false;
    }
    this._firstRowAt ??= now;
    this._rowCredits--;
    return true;
  }

  /** Wait until a real frame submission replenishes row-adoption credits, respecting cancellation. */
  waitRow(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      const slot: RowWaiter = {
        grant: () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      const onAbort = (): void => {
        const index = this._rowWaiters.indexOf(slot);
        if (index >= 0) {
          this._rowWaiters.splice(index, 1);
        }
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this._rowWaiters.push(slot);
    });
  }

  prepare() {
    return (this._pending ??= MeshoptGpuDecoder.create(this._backend).then(
      (decoder) => {
        this._batch = new NativeDetailBatch(
          this._backend,
          this._resources,
          decoder,
          false,
          maximumDetailBatchPages,
          this.reads,
          true
        );
        return { decoder, batch: this._batch };
      },
      (error: unknown) => {
        this._pending = undefined;
        throw error;
      }
    ));
  }

  /** Advance row-adoption credits and same-bank detail wave gates once a real frame submission completes. */
  notifyFrameSubmitted(): void {
    this._rowCredits = rowCreditsPerFrame;
    this._firstRowAt = undefined;
    while (this._rowWaiters.length > 0 && this.takeRow()) {
      this._rowWaiters.shift()!.grant();
    }
    this._batch?.notifyFrameSubmitted();
  }

  async close(): Promise<void> {
    if (!this._pending) {
      return;
    }
    const { batch, decoder } = await this._pending;
    try {
      await batch.close();
    } finally {
      await decoder.destroy();
    }
  }
}
