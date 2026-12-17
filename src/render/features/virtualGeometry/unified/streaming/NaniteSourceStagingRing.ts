import type { WebGPUBackend } from '../../../../gpu/WebGPUBackend.js';
import type { ManagedBufferBacking } from '../../../../gpu/buffers/GpuBufferManager.js';
import { MIB } from './NaniteStreamingTypes.js';

const INITIAL_SOURCE_STAGING_BYTES = 1 * MIB;
const MAX_SOURCE_STAGING_BYTES = 4 * MIB;
const SOURCE_STAGING_RING_SLOTS = 3;

export interface StagedSourceBuffer {
  readonly buffer: GPUBuffer;
  readonly transient: ManagedBufferBacking | undefined;
}

/**
 * 3-slot persistent GPU source staging ring (<= 4 MiB per slot) with fallback to
 * one-shot mappedAtCreation staging backings for oversized batches.
 */
export class NaniteSourceStagingRing {
  private readonly _slots: ({ backing: ManagedBufferBacking; size: number } | undefined)[] = Array.from(
    { length: SOURCE_STAGING_RING_SLOTS },
    () => undefined
  );
  private _cursor = 0;
  private _uploadScratch = new Uint8Array(INITIAL_SOURCE_STAGING_BYTES);

  constructor(private readonly _backend: WebGPUBackend) {}

  stageBytes(
    totalBytes: number,
    label: string,
    fill: (dst: Uint8Array) => void
  ): StagedSourceBuffer | undefined {
    const paddedTotal = Math.max(256, Math.ceil(totalBytes / 4) * 4);
    const writeSize = Math.ceil(totalBytes / 4) * 4;
    if (
      paddedTotal <= MAX_SOURCE_STAGING_BYTES &&
      typeof this._backend.device.queue.writeBuffer === 'function'
    ) {
      const slotIdx = this._cursor;
      this._cursor = (slotIdx + 1) % SOURCE_STAGING_RING_SLOTS;
      let slot = this._slots[slotIdx];
      if (slot === undefined || slot.size < paddedTotal) {
        if (slot !== undefined) {
          this._backend.buffers!.releaseBacking(slot.backing);
          this._slots[slotIdx] = undefined;
        }
        let allocSize = INITIAL_SOURCE_STAGING_BYTES;
        while (allocSize < paddedTotal && allocSize < MAX_SOURCE_STAGING_BYTES) {
          allocSize *= 2;
        }
        allocSize = Math.min(MAX_SOURCE_STAGING_BYTES, Math.max(paddedTotal, allocSize));
        const res = this._backend.buffers!.tryCreateBacking({
          label: 'nanite unified source staging ring',
          size: allocSize,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        if (!('reason' in res)) {
          slot = { backing: res, size: allocSize };
          this._slots[slotIdx] = slot;
        }
      }
      if (slot !== undefined) {
        if (this._uploadScratch.byteLength < paddedTotal) {
          this._uploadScratch = new Uint8Array(
            Math.min(MAX_SOURCE_STAGING_BYTES, Math.max(paddedTotal, this._uploadScratch.byteLength * 2))
          );
        }
        fill(this._uploadScratch);
        if (writeSize > totalBytes) {
          this._uploadScratch.fill(0, totalBytes, writeSize);
        }
        if (writeSize > 0) {
          this._backend.device.queue.writeBuffer(
            slot.backing.resource.resource!,
            0,
            this._uploadScratch,
            0,
            writeSize
          );
        }
        return { buffer: slot.backing.resource.resource!, transient: undefined };
      }
    }

    const stagingRes = this._backend.buffers!.tryCreateBacking({
      label,
      size: paddedTotal,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      mappedAtCreation: true,
    });
    if ('reason' in stagingRes) {
      return undefined;
    }
    const buffer = stagingRes.resource.resource!;
    try {
      const dst = new Uint8Array(buffer.getMappedRange());
      fill(dst);
    } finally {
      buffer.unmap();
    }
    return { buffer, transient: stagingRes };
  }

  destroy(): void {
    for (let i = 0; i < this._slots.length; i++) {
      const slot = this._slots[i];
      if (slot !== undefined) {
        this._backend.buffers!.releaseBacking(slot.backing);
        this._slots[i] = undefined;
      }
    }
  }
}
