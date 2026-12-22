/**
 * Opt-in, zero-cost-when-idle GPU atomic counter recorder for formal Scene Worker cloud marching.
 *
 * Allocates GPU buffers ONLY on explicit `requestSample()` calls (`viewer.inspect({ cloudDiagnostics: true })`).
 * Captures exact 64-bit overflow-proof density/radiance/skip/exhaustion/clipping counts inside Scene
 * Worker's sole GPUCommandEncoder without altering default production frames.
 */

import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { CloudDiagnosticCounterSample } from '../../../../shared/volume/CloudDiagnostics.js';

export const CLOUD_DIAG_COUNTER_U32_COUNT = 20;
export const CLOUD_DIAG_COUNTER_BYTES = CLOUD_DIAG_COUNTER_U32_COUNT * 4;
const U32_STRIDE = 4294967296;

export class CloudDiagnosticCounterRecorder {
  private readonly _backend: WebGPUBackend;
  private _storageBuf: GPUBuffer | undefined;
  private _readBuf: GPUBuffer | undefined;
  private _pending = false;
  private _encoded = false;
  private _mapping = false;
  private _encodedSerial = 0;
  private _encodedWidth = 0;
  private _encodedHeight = 0;
  private _latest: CloudDiagnosticCounterSample | undefined;
  private _waiters: Array<(sample: CloudDiagnosticCounterSample | undefined) => void> = [];
  private _destroyed = false;

  constructor(backend: WebGPUBackend) {
    this._backend = backend;
  }

  /** True if a one-shot diagnostic sample should be captured on the upcoming march encode. */
  get shouldCapture(): boolean {
    return this._pending && !this._mapping && !this._destroyed;
  }

  get latest(): CloudDiagnosticCounterSample | undefined {
    return this._latest;
  }

  /** Lazily create the 64-byte atomic storage buffer on first explicit diagnostic request. */
  ensureStorageBuffer(): GPUBuffer {
    if (this._destroyed) {
      throw new Error('CloudDiagnosticCounterRecorder is destroyed.');
    }
    if (this._storageBuf === undefined) {
      this._storageBuf = this._backend.createBufferResource({
        label: 'MapZeta cloud diagnostic counters',
        size: CLOUD_DIAG_COUNTER_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      });
      this._readBuf = this._backend.createBufferResource({
        label: 'MapZeta cloud diagnostic readback',
        size: CLOUD_DIAG_COUNTER_BYTES,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
    }
    return this._storageBuf;
  }

  /** Request a single asynchronous hardware counter capture on the next accepted frame. */
  requestSample(): Promise<CloudDiagnosticCounterSample | undefined> {
    if (this._destroyed) {
      return Promise.resolve(undefined);
    }
    this.ensureStorageBuffer();
    this._pending = true;
    return new Promise((resolve) => {
      this._waiters.push(resolve);
    });
  }

  /** Zero the 64-byte counter buffer inside Scene Worker's active encoder before march. */
  encodeClear(encoder: GPUCommandEncoder): void {
    if (!this.shouldCapture || this._storageBuf === undefined) {
      return;
    }
    encoder.clearBuffer(this._storageBuf, 0, CLOUD_DIAG_COUNTER_BYTES);
  }

  /** Copy populated counters to staging buffer inside the same encoder right after march. */
  encodeCopy(encoder: GPUCommandEncoder, frameSerial: number, width: number, height: number): void {
    if (!this.shouldCapture || this._storageBuf === undefined || this._readBuf === undefined) {
      return;
    }
    encoder.copyBufferToBuffer(this._storageBuf, 0, this._readBuf, 0, CLOUD_DIAG_COUNTER_BYTES);
    this._encoded = true;
    this._encodedSerial = frameSerial;
    this._encodedWidth = width;
    this._encodedHeight = height;
  }

  /** Start async readback after accepted queue.submit; retry next frame if aborted. */
  settleFrame(accepted: boolean): void {
    if (!this._encoded) {
      return;
    }
    this._encoded = false;
    if (!accepted || this._readBuf === undefined || this._destroyed) {
      return;
    }
    this._pending = false;
    this._mapping = true;
    const readBuf = this._readBuf;
    const frameSerial = this._encodedSerial;
    const width = this._encodedWidth;
    const height = this._encodedHeight;
    void readBuf
      .mapAsync(1 /* GPUMapMode.READ */)
      .then(() => {
        let sample: CloudDiagnosticCounterSample | undefined;
        try {
          if (this._destroyed) {
            readBuf.unmap();
            if (!this._backend.destroyed) {
              this._backend.releaseBufferResource(readBuf);
            }
            return;
          }
          const u = new Uint32Array(readBuf.getMappedRange());
          const u64 = (loIdx: number, hiIdx: number): number =>
            (u[loIdx] ?? 0) + (u[hiIdx] ?? 0) * U32_STRIDE;
          const q0 = u[16] ?? 0;
          const q1 = u[17] ?? 0;
          const q2 = u[18] ?? 0;
          const hasVrrTiles = q0 + q1 + q2 > 0;
          sample = {
            frameSerial,
            width,
            height,
            totalPixels: u[0] ?? 0,
            shellHitPixels: u[1] ?? 0,
            partialClippedPixels: u[2] ?? 0,
            nonZeroCloudPixels: u[3] ?? 0,
            earlyExitPixels: u[4] ?? 0,
            budgetExhaustedPixels: u[5] ?? 0,
            maxSteps: u[6] ?? 0,
            remainingTransSum: (u[7] ?? 0) / 1000,
            densityCalls: u64(8, 9),
            radianceCalls: u64(10, 11),
            nonZeroDensitySamples: u64(12, 13),
            emptySkipMetres: u64(14, 15),
            queue0Tiles: hasVrrTiles ? q0 : 0,
            queue1Tiles: hasVrrTiles ? q1 : 0,
            queue2Tiles: hasVrrTiles ? q2 : Math.ceil(width / 16) * Math.ceil(height / 16),
          };
          this._latest = sample;
          readBuf.unmap();
        } finally {
          this._mapping = false;
          const waiters = this._waiters;
          this._waiters = [];
          for (const resolve of waiters) {
            resolve(sample);
          }
        }
      })
      .catch(() => {
        this._mapping = false;
        if (this._destroyed && !this._backend.destroyed) {
          this._backend.releaseBufferResource(readBuf);
        }
        const waiters = this._waiters;
        this._waiters = [];
        for (const resolve of waiters) {
          resolve(undefined);
        }
      });
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._pending = false;
    this._encoded = false;
    const waiters = this._waiters;
    this._waiters = [];
    for (const resolve of waiters) {
      resolve(undefined);
    }
    if (!this._backend.destroyed) {
      if (this._storageBuf !== undefined) {
        this._backend.releaseBufferResource(this._storageBuf);
      }
      if (this._readBuf !== undefined && !this._mapping) {
        this._backend.releaseBufferResource(this._readBuf);
      }
    }
    this._storageBuf = undefined;
    this._readBuf = undefined;
  }
}
