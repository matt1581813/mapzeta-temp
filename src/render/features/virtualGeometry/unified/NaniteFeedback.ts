import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { GpuBufferManager, ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import {
  NANITE_DEFAULT_FEEDBACK_INTERVAL_MS,
  NANITE_REQUEST_USED_BIT,
  NANITE_REQUEST_WANTED_BIT,
  NANITE_STATE_HEADER_WORDS,
} from './NaniteLimits.js';
import type { NaniteInstanceHandle, NaniteSceneTable } from './NaniteSceneTable.js';

export interface NaniteFeedbackSummary {
  readonly visibleCount: number;
  readonly overflowCount: number;
  readonly submissionSerial: number;
}

export interface NaniteFeedbackCallbacks {
  readonly onSummary?: (summary: NaniteFeedbackSummary) => void;
  readonly onPageDemand: (
    instance: NaniteInstanceHandle,
    pageIndex: number,
    wanted: boolean,
    used: boolean
  ) => void;
  readonly onComplete?: (submissionSerial: number) => void;
}

export interface NaniteFeedbackOptions {
  readonly minIntervalMs?: number;
  readonly initialRequestWords?: number;
}

/**
 * Single scene-wide <=60 Hz asynchronous readback channel for Nanite selection counts and
 * 2-bit per-page streaming demand (wanted + resident-used) without blocking render frames.
 */
export class NaniteFeedback {
  snapshots = 0;

  private _readBacking: ManagedBufferBacking;
  private _capacityReqWords: number;
  private _dirty = true;
  private _encoded = false;
  private _copiedReqWords = 0;
  private _nextAllowedMs = -Infinity;
  private _mapping: Promise<void> | undefined;
  private _deferredRelease = false;
  private _destroyed = false;

  private constructor(
    private readonly _manager: GpuBufferManager,
    readBacking: ManagedBufferBacking,
    capacityReqWords: number,
    private readonly _minIntervalMs: number
  ) {
    this._readBacking = readBacking;
    this._capacityReqWords = capacityReqWords;
  }

  static create(backend: WebGPUBackend, options: NaniteFeedbackOptions = {}): NaniteFeedback {
    const manager = backend.buffers;
    if (manager === undefined) {
      throw new Error('NaniteFeedback requires an initialized Backend buffer manager.');
    }
    const minIntervalMs = options.minIntervalMs ?? NANITE_DEFAULT_FEEDBACK_INTERVAL_MS;
    const initialRequestWords = options.initialRequestWords ?? 4096;
    if (typeof minIntervalMs !== 'number' || !Number.isFinite(minIntervalMs) || minIntervalMs < 0) {
      throw new RangeError('NaniteFeedback minIntervalMs must be a finite non-negative number.');
    }
    if (!Number.isInteger(initialRequestWords) || initialRequestWords < 1) {
      throw new RangeError('NaniteFeedback initialRequestWords must be a positive integer.');
    }
    const backing = _createReadBacking(manager, initialRequestWords);
    return new NaniteFeedback(manager, backing, initialRequestWords, minIntervalMs);
  }

  markDirty(): void {
    if (!this._destroyed) {
      this._dirty = true;
    }
  }

  /**
   * Copy state header + dense request words into the single readback buffer when dirty and
   * throttle interval has elapsed and no previous mapAsync is still in flight.
   */
  encodeCopy(encoder: GPUCommandEncoder, scene: NaniteSceneTable, nowMs: number): boolean {
    if (
      this._destroyed ||
      this._encoded ||
      this._mapping !== undefined ||
      !this._dirty ||
      nowMs < this._nextAllowedMs
    ) {
      return false;
    }

    const reqWords = scene.requestHighWaterWords;
    if (reqWords > this._capacityReqWords) {
      let nextCap = this._capacityReqWords;
      while (nextCap < reqWords) {
        nextCap *= 2;
      }
      const nextBacking = _createReadBacking(this._manager, nextCap);
      this._manager.releaseBacking(this._readBacking);
      this._readBacking = nextBacking;
      this._capacityReqWords = nextCap;
    }

    const dst = this._readBacking.resource.resource!;
    const src = scene.selectionStateBuffer;
    encoder.copyBufferToBuffer(src, 0, dst, 0, NANITE_STATE_HEADER_WORDS * 4);
    if (reqWords > 0) {
      encoder.copyBufferToBuffer(
        src,
        scene.requestBaseWord * 4,
        dst,
        NANITE_STATE_HEADER_WORDS * 4,
        reqWords * 4
      );
    }

    this._copiedReqWords = reqWords;
    this._encoded = true;
    this._dirty = false;
    return true;
  }

  /** Roll back pending copy flag if the caller's command encoder submission failed or aborted. */
  cancelEncoded(): void {
    if (this._encoded) {
      this._encoded = false;
      this._dirty = true;
    }
  }

  /** Map the copied snapshot asynchronously after queue.submit without awaiting completion inline. */
  onSubmitted(
    scene: NaniteSceneTable,
    submissionSerial: number,
    nowMs: number,
    callbacks: NaniteFeedbackCallbacks
  ): void {
    if (!this._encoded || this._destroyed) {
      return;
    }
    this._encoded = false;
    const copiedWords = this._copiedReqWords;
    const backing = this._readBacking;
    const buffer = backing.resource.resource!;
    this._nextAllowedMs = nowMs + this._minIntervalMs;

    this._mapping = buffer
      .mapAsync(1)
      .then(
        () => {
          if (this._destroyed) {
            return;
          }
          try {
            const totalBytes = (NANITE_STATE_HEADER_WORDS + copiedWords) * 4;
            const mapped = new Uint32Array(buffer.getMappedRange(0, totalBytes));
            const visibleCount = mapped[0]!;
            const overflowCount = mapped[1]!;
            callbacks.onSummary?.({ visibleCount, overflowCount, submissionSerial });

            scene.forEachLiveInstanceRequest((instance, reqRelWord, pageCount) => {
              const reqWords = Math.ceil((pageCount * 2) / 32);
              if (reqRelWord + reqWords > copiedWords) {
                return;
              }
              const base = NANITE_STATE_HEADER_WORDS + reqRelWord;
              for (let page = 0; page < pageCount; page++) {
                const w = mapped[base + (page >>> 4)]!;
                const code = (w >>> ((page & 15) * 2)) & 0x3;
                if (code !== 0) {
                  callbacks.onPageDemand(
                    instance,
                    page,
                    (code & NANITE_REQUEST_WANTED_BIT) !== 0,
                    (code & NANITE_REQUEST_USED_BIT) !== 0
                  );
                }
              }
            });

            this.snapshots++;
            callbacks.onComplete?.(submissionSerial);
          } finally {
            buffer.unmap();
          }
        },
        () => {
          // Swallow cancellation/device-loss errors cleanly during shutdown.
        }
      )
      .finally(() => {
        this._mapping = undefined;
        if (this._deferredRelease) {
          this._deferredRelease = false;
          this._manager.releaseBacking(backing);
        }
      });
  }

  async whenIdle(): Promise<void> {
    if (this._mapping !== undefined) {
      await this._mapping;
    }
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._dirty = false;
    this._encoded = false;
    if (this._mapping === undefined) {
      this._manager.releaseBacking(this._readBacking);
    } else {
      this._deferredRelease = true;
    }
  }
}

function _createReadBacking(manager: GpuBufferManager, requestWords: number): ManagedBufferBacking {
  const res = manager.tryCreateBacking({
    label: 'nanite scene feedback readback',
    size: (NANITE_STATE_HEADER_WORDS + requestWords) * 4,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  if ('reason' in res) {
    throw new RangeError(`NaniteFeedback backing rejected: ${res.reason}`, { cause: res });
  }
  return res;
}
