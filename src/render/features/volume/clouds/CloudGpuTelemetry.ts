/**
 * Asynchronous non-blocking WebGPU timestamp query recorder for Scene Worker HDR/cloud passes.
 *
 * Uses a fixed 4-slot MAP_READ ring buffer, encodes query resolution inside Scene Worker's sole
 * GPUCommandEncoder, and never waits for GPU-idle. Zero allocations in the per-frame hot path.
 */

import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { CloudGpuFrameTiming } from '../../../../shared/volume/CloudDiagnostics.js';

const PAIR_COUNT = 6;
const QUERY_COUNT = PAIR_COUNT * 2;
const QUERY_BYTES = QUERY_COUNT * 8;
const RING_SLOTS = 4;
const HISTORY_LIMIT = 64;

const BIT_FIELD = 1 << 0;
const BIT_MARCH = 1 << 1;
const BIT_RESOLVE = 1 << 2;
const BIT_COMPOSITE = 1 << 3;
const BIT_DISPLAY = 1 << 4;
const BIT_OVERRIDE = 1 << 5;

interface RingSlot {
  readonly buffer: GPUBuffer;
  state: 'free' | 'encoded' | 'mapping';
  frameSerial: number;
  writtenMask: number;
}

export interface CloudPassTimestampWrites {
  readonly field?: GPUComputePassTimestampWrites | undefined;
  readonly march?: GPURenderPassTimestampWrites | GPUComputePassTimestampWrites | undefined;
  readonly override?: GPURenderPassTimestampWrites | undefined;
  readonly resolve?: GPURenderPassTimestampWrites | undefined;
}

export class CloudGpuTelemetry {
  readonly supported: boolean;

  private readonly _backend: WebGPUBackend;
  private _querySet: GPUQuerySet | undefined;
  private _resolveBuffer: GPUBuffer | undefined;
  private readonly _slots: RingSlot[] = [];

  private readonly _fieldWrites: GPUComputePassTimestampWrites | undefined;
  private readonly _marchWrites: GPURenderPassTimestampWrites | undefined;
  private readonly _overrideWrites: GPURenderPassTimestampWrites | undefined;
  private readonly _resolveWrites: GPURenderPassTimestampWrites | undefined;
  private readonly _compositeWrites: GPURenderPassTimestampWrites | undefined;
  private readonly _displayWrites: GPURenderPassTimestampWrites | undefined;
  private readonly _layerWrites: {
    field: GPUComputePassTimestampWrites | undefined;
    march: GPURenderPassTimestampWrites | undefined;
    override: GPURenderPassTimestampWrites | undefined;
    resolve: GPURenderPassTimestampWrites | undefined;
  } = { field: undefined, march: undefined, override: undefined, resolve: undefined };

  private _activeSlot: RingSlot | undefined;
  private _writtenMask = 0;
  private _samples: CloudGpuFrameTiming[] = [];
  private _latest: CloudGpuFrameTiming | undefined;
  private _destroyed = false;

  constructor(backend: WebGPUBackend) {
    this._backend = backend;
    this.supported = backend.timestampsSupported;
    if (!this.supported) {
      return;
    }
    const device = backend.device;
    const querySet = device.createQuerySet({
      label: 'MapZeta cloud GPU timestamps',
      type: 'timestamp',
      count: QUERY_COUNT,
    });
    this._querySet = querySet;
    this._resolveBuffer = backend.createBufferResource({
      label: 'MapZeta cloud timestamp resolve',
      size: QUERY_BYTES,
      usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
    });
    for (let i = 0; i < RING_SLOTS; i++) {
      this._slots.push({
        buffer: backend.createBufferResource({
          label: `MapZeta cloud timestamp readback ${i}`,
          size: QUERY_BYTES,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        }),
        state: 'free',
        frameSerial: 0,
        writtenMask: 0,
      });
    }
    this._fieldWrites = { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 };
    this._marchWrites = { querySet, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 };
    this._resolveWrites = { querySet, beginningOfPassWriteIndex: 4, endOfPassWriteIndex: 5 };
    this._compositeWrites = { querySet, beginningOfPassWriteIndex: 6, endOfPassWriteIndex: 7 };
    this._displayWrites = { querySet, beginningOfPassWriteIndex: 8, endOfPassWriteIndex: 9 };
    this._overrideWrites = { querySet, beginningOfPassWriteIndex: 10, endOfPassWriteIndex: 11 };
  }

  /** Attempt to claim a free ring slot for the current frame without stalling. */
  beginFrame(frameSerial: number): boolean {
    this._activeSlot = undefined;
    this._writtenMask = 0;
    if (!this.supported || this._destroyed) {
      return false;
    }
    for (let i = 0; i < this._slots.length; i++) {
      const slot = this._slots[i]!;
      if (slot.state === 'free') {
        slot.state = 'encoded';
        slot.frameSerial = frameSerial;
        slot.writtenMask = 0;
        this._activeSlot = slot;
        return true;
      }
    }
    return false;
  }

  /** Borrow preallocated timestamp descriptors for field/march/override/resolve passes. */
  claimLayerWrites(hasOverride = false): CloudPassTimestampWrites | undefined {
    if (this._activeSlot === undefined) {
      return undefined;
    }
    this._writtenMask |= BIT_FIELD | BIT_MARCH | BIT_RESOLVE | (hasOverride ? BIT_OVERRIDE : 0);
    this._layerWrites.field = this._fieldWrites;
    this._layerWrites.march = this._marchWrites;
    this._layerWrites.override = hasOverride ? this._overrideWrites : undefined;
    this._layerWrites.resolve = this._resolveWrites;
    return this._layerWrites;
  }

  /** Borrow preallocated timestamp descriptor for AA-off HDR composite pass. */
  claimCompositeWrites(): GPURenderPassTimestampWrites | undefined {
    if (this._activeSlot === undefined) {
      return undefined;
    }
    this._writtenMask |= BIT_COMPOSITE;
    return this._compositeWrites;
  }

  /** Borrow preallocated timestamp descriptor for display / fused TAA display pass. */
  claimDisplayWrites(): GPURenderPassTimestampWrites | undefined {
    if (this._activeSlot === undefined) {
      return undefined;
    }
    this._writtenMask |= BIT_DISPLAY;
    return this._displayWrites;
  }

  /** Resolve written timestamps into the claimed staging buffer inside Scene Worker's sole encoder. */
  resolveInEncoder(encoder: GPUCommandEncoder): void {
    const slot = this._activeSlot;
    if (slot === undefined || this._writtenMask === 0 || this._destroyed) {
      return;
    }
    slot.writtenMask = this._writtenMask;
    encoder.resolveQuerySet(this._querySet!, 0, QUERY_COUNT, this._resolveBuffer!, 0);
    encoder.copyBufferToBuffer(this._resolveBuffer!, 0, slot.buffer, 0, QUERY_BYTES);
  }

  /** Schedule async non-blocking readback strictly after queue.submit acceptance. */
  settleFrame(accepted: boolean): void {
    const slot = this._activeSlot;
    this._activeSlot = undefined;
    this._writtenMask = 0;
    if (slot === undefined) {
      return;
    }
    if (!accepted || slot.writtenMask === 0 || this._destroyed) {
      slot.state = 'free';
      slot.writtenMask = 0;
      return;
    }
    slot.state = 'mapping';
    const mask = slot.writtenMask;
    const serial = slot.frameSerial;
    void slot.buffer
      .mapAsync(1 /* GPUMapMode.READ */)
      .then(() => {
        try {
          if (this._destroyed) {
            slot.buffer.unmap();
            if (!this._backend.destroyed) {
              this._backend.releaseBufferResource(slot.buffer);
            }
            return;
          }
          const raw = new BigInt64Array(slot.buffer.getMappedRange());
          const deltaMs = (pair: number, bit: number): number => {
            if ((mask & bit) === 0) {
              return 0;
            }
            const diff = raw[pair * 2 + 1]! - raw[pair * 2]!;
            return diff > 0n ? Number(diff) / 1e6 : 0;
          };
          const fieldMs = deltaMs(0, BIT_FIELD);
          const marchMs = deltaMs(1, BIT_MARCH);
          const resolveMs = deltaMs(2, BIT_RESOLVE);
          const compositeMs = deltaMs(3, BIT_COMPOSITE);
          const displayMs = deltaMs(4, BIT_DISPLAY);
          const overrideMs = deltaMs(5, BIT_OVERRIDE);
          const sample: CloudGpuFrameTiming = {
            frameSerial: serial,
            fieldMs,
            marchMs,
            overrideMs,
            resolveMs,
            compositeMs,
            displayMs,
            cloudPassesMs: fieldMs + marchMs + overrideMs + resolveMs + compositeMs,
          };
          this._latest = sample;
          this._samples.push(sample);
          if (this._samples.length > HISTORY_LIMIT) {
            this._samples.shift();
          }
          slot.buffer.unmap();
        } finally {
          slot.state = 'free';
          slot.writtenMask = 0;
        }
      })
      .catch(() => {
        slot.state = 'free';
        slot.writtenMask = 0;
        if (this._destroyed && !this._backend.destroyed) {
          this._backend.releaseBufferResource(slot.buffer);
        }
      });
  }

  get latest(): CloudGpuFrameTiming | undefined {
    return this._latest;
  }

  getSamplesSnapshot(): readonly CloudGpuFrameTiming[] {
    return this._samples.slice();
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._activeSlot = undefined;
    this._writtenMask = 0;
    this._querySet?.destroy();
    this._querySet = undefined;
    if (!this._backend.destroyed) {
      if (this._resolveBuffer !== undefined) {
        this._backend.releaseBufferResource(this._resolveBuffer);
      }
      for (const slot of this._slots) {
        if (slot.state !== 'mapping') {
          this._backend.releaseBufferResource(slot.buffer);
        }
      }
    }
    this._resolveBuffer = undefined;
    this._slots.length = 0;
  }
}
