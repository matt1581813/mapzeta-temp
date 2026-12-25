import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { GpuBufferManager, ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import {
  NANITE_DEFAULT_FEEDBACK_INTERVAL_MS,
  NANITE_PRIORITY_HASH_SLOTS,
  NANITE_PRIORITY_HASH_WORDS,
  NANITE_REQUEST_USED_BIT,
  NANITE_REQUEST_WANTED_BIT,
  NANITE_STATE_HEADER_WORDS,
} from './NaniteLimits.js';
import type { NaniteInstanceHandle, NaniteSceneTable } from './NaniteSceneTable.js';

const FEEDBACK_RING_SLOTS = 3;
const FEEDBACK_PREFIX_WORDS = NANITE_STATE_HEADER_WORDS + NANITE_PRIORITY_HASH_WORDS;

export interface NaniteFeedbackSummary {
  readonly visibleCount: number;
  readonly overflowCount: number;
  readonly priorityOverflowCount: number;
  readonly submissionSerial: number;
}

export interface NaniteFeedbackCallbacks {
  readonly onSummary?: (summary: NaniteFeedbackSummary) => void;
  readonly onPageDemand: (
    instance: NaniteInstanceHandle,
    pageIndex: number,
    wanted: boolean,
    used: boolean,
    priority?: number
  ) => void;
  readonly onComplete?: (submissionSerial: number) => void;
}

export interface NaniteFeedbackOptions {
  readonly minIntervalMs?: number;
  readonly initialRequestWords?: number;
}

interface FeedbackRingSlot {
  backing: ManagedBufferBacking;
  capacityReqWords: number;
  copiedReqWords: number;
  busy: boolean;
  deferredRelease: boolean;
  mapping: Promise<void> | undefined;
}

/**
 * Single scene-wide 3-slot ring <=60 Hz asynchronous readback channel for Nanite selection counts,
 * GPU 4096-slot projected-error priority hash, and 2-bit per-page streaming demand without stalling frames.
 */
export class NaniteFeedback {
  snapshots = 0;
  priorityOverflowCount = 0;

  private readonly _ring: FeedbackRingSlot[];
  private readonly _priorityMap = new Map<number, number>();
  private _ringCursor = 0;
  private _dirty = true;
  private _encodedSlot: FeedbackRingSlot | undefined;
  private _nextAllowedMs = -Infinity;
  private _destroyed = false;

  private constructor(
    private readonly _manager: GpuBufferManager,
    ring: FeedbackRingSlot[],
    private readonly _minIntervalMs: number
  ) {
    this._ring = ring;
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
    const ring: FeedbackRingSlot[] = [];
    try {
      for (let i = 0; i < FEEDBACK_RING_SLOTS; i++) {
        ring.push({
          backing: _createReadBacking(manager, initialRequestWords),
          capacityReqWords: initialRequestWords,
          copiedReqWords: 0,
          busy: false,
          deferredRelease: false,
          mapping: undefined,
        });
      }
      return new NaniteFeedback(manager, ring, minIntervalMs);
    } catch (error) {
      for (const slot of ring) {
        manager.releaseBacking(slot.backing);
      }
      throw error;
    }
  }

  markDirty(): void {
    if (!this._destroyed) {
      this._dirty = true;
    }
  }

  /**
   * Copy state header + 4096-slot priority hash + dense request words into an idle ring readback slot
   * when dirty and throttle interval has elapsed. Never blocks waiting on an earlier in-flight mapAsync.
   */
  encodeCopy(encoder: GPUCommandEncoder, scene: NaniteSceneTable, nowMs: number): boolean {
    if (this._destroyed || this._encodedSlot !== undefined || !this._dirty || nowMs < this._nextAllowedMs) {
      return false;
    }

    let slot: FeedbackRingSlot | undefined;
    for (let i = 0; i < this._ring.length; i++) {
      const idx = (this._ringCursor + i) % this._ring.length;
      const candidate = this._ring[idx]!;
      if (!candidate.busy && !candidate.deferredRelease) {
        slot = candidate;
        this._ringCursor = (idx + 1) % this._ring.length;
        break;
      }
    }
    if (slot === undefined) {
      return false;
    }

    const reqWords = scene.requestHighWaterWords;
    if (reqWords > slot.capacityReqWords) {
      let nextCap = slot.capacityReqWords;
      while (nextCap < reqWords) {
        nextCap *= 2;
      }
      const nextBacking = _createReadBacking(this._manager, nextCap);
      this._manager.releaseBacking(slot.backing);
      slot.backing = nextBacking;
      slot.capacityReqWords = nextCap;
    }

    const dst = slot.backing.resource.resource!;
    const src = scene.selectionStateBuffer;
    encoder.copyBufferToBuffer(src, 0, dst, 0, FEEDBACK_PREFIX_WORDS * 4);
    if (reqWords > 0) {
      encoder.copyBufferToBuffer(
        src,
        scene.requestBaseWord * 4,
        dst,
        FEEDBACK_PREFIX_WORDS * 4,
        reqWords * 4
      );
    }

    slot.copiedReqWords = reqWords;
    this._encodedSlot = slot;
    this._dirty = false;
    return true;
  }

  /** Roll back pending copy flag if the caller's command encoder submission failed or aborted. */
  cancelEncoded(): void {
    if (this._encodedSlot !== undefined) {
      this._encodedSlot = undefined;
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
    const slot = this._encodedSlot;
    if (slot === undefined || this._destroyed) {
      return;
    }
    this._encodedSlot = undefined;
    const copiedWords = slot.copiedReqWords;
    const backing = slot.backing;
    const buffer = backing.resource.resource!;
    slot.busy = true;
    this._nextAllowedMs = nowMs + this._minIntervalMs;

    slot.mapping = buffer
      .mapAsync(1)
      .then(
        () => {
          if (this._destroyed) {
            return;
          }
          try {
            const totalBytes = (FEEDBACK_PREFIX_WORDS + copiedWords) * 4;
            const mapped = new Uint32Array(buffer.getMappedRange(0, totalBytes));
            const visibleCount = mapped[0]!;
            const overflowCount = mapped[1]!;
            const priorityOverflow = mapped[2]!;
            this.priorityOverflowCount = priorityOverflow;
            callbacks.onSummary?.({
              visibleCount,
              overflowCount,
              priorityOverflowCount: priorityOverflow,
              submissionSerial,
            });

            this._priorityMap.clear();
            for (let i = 0; i < NANITE_PRIORITY_HASH_SLOTS; i++) {
              const key = mapped[NANITE_STATE_HEADER_WORDS + i * 2]!;
              if (key !== 0) {
                this._priorityMap.set(key >>> 0, mapped[NANITE_STATE_HEADER_WORDS + i * 2 + 1]!);
              }
            }

            scene.forEachLiveInstanceRequest((instance, reqRelWord, pageCount) => {
              const reqWords = Math.ceil((pageCount * 2) / 32);
              if (reqRelWord + reqWords > copiedWords) {
                return;
              }
              const base = FEEDBACK_PREFIX_WORDS + reqRelWord;
              const resSlot = instance.resource.resourceSlot;
              const resKeyPrefix = (0x80000000 | ((resSlot & 0x7fff) << 16)) >>> 0;
              const canHashLookup = resSlot <= 0x7fff;
              for (let wi = 0; wi < reqWords; wi++) {
                const w = mapped[base + wi]!;
                if (w === 0) {
                  continue;
                }
                const pageStart = wi << 4;
                const pageEnd = Math.min(pageCount, pageStart + 16);
                for (let page = pageStart; page < pageEnd; page++) {
                  const code = (w >>> ((page & 15) * 2)) & 0x3;
                  if (code !== 0) {
                    const priority =
                      canHashLookup && page <= 0xffff
                        ? (this._priorityMap.get((resKeyPrefix | (page & 0xffff)) >>> 0) ?? 0)
                        : 0;
                    callbacks.onPageDemand(
                      instance,
                      page,
                      (code & NANITE_REQUEST_WANTED_BIT) !== 0,
                      (code & NANITE_REQUEST_USED_BIT) !== 0,
                      priority
                    );
                  }
                }
              }
            });

            this.snapshots++;
            callbacks.onComplete?.(submissionSerial);
          } finally {
            this._priorityMap.clear();
            buffer.unmap();
          }
        },
        () => {
          // Swallow cancellation/device-loss errors cleanly during shutdown.
        }
      )
      .finally(() => {
        slot.busy = false;
        slot.mapping = undefined;
        if (slot.deferredRelease) {
          slot.deferredRelease = false;
          this._manager.releaseBacking(backing);
        }
      });
  }

  async whenIdle(): Promise<void> {
    await Promise.all(this._ring.map((s) => s.mapping));
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._dirty = false;
    this._encodedSlot = undefined;
    for (const slot of this._ring) {
      if (!slot.busy) {
        this._manager.releaseBacking(slot.backing);
      } else {
        slot.deferredRelease = true;
      }
    }
  }
}

function _createReadBacking(manager: GpuBufferManager, requestWords: number): ManagedBufferBacking {
  const res = manager.tryCreateBacking({
    label: 'nanite scene feedback readback',
    size: (FEEDBACK_PREFIX_WORDS + requestWords) * 4,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  if ('reason' in res) {
    throw new RangeError(`NaniteFeedback backing rejected: ${res.reason}`, { cause: res });
  }
  return res;
}
