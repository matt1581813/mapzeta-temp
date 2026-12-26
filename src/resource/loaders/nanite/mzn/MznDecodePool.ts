/**
 * General multi-core `MZN v1` page decode & 16 KiB `ChunkBank` pre-pack Worker pool.
 *
 * Runs nested `resourceWorker.js` instances tagged with `name = MZN_DECODE_WORKER_NAME` so
 * MapZeta retains its strict three-entry bundle contract (`mapzeta`, `sceneWorker`, `resourceWorker`)
 * with zero extra network routes or build entries. Spawns lazily on streaming page decode so
 * startup `openAsset` + WebGPU pipeline compilation see zero worker-boot contention, and falls
 * back inline seamlessly while workers warm up or when nested `Worker` creation is unavailable.
 */

import type { MznPrepackedPage } from '../../../../shared/nanite/MznFormat.js';
import { MeshoptDecoder } from '../../../codecs/meshopt/meshopt_decoder.mjs';
import { warmZstdDecoder } from '../../../codecs/zstd/boundedZstd.js';
import { decodeAndPrepackMzpgPage } from './decodeMzpg.js';

export const MZN_DECODE_WORKER_NAME = 'mapzeta-mzn-decode';

export interface MznDecodePageInput {
  /** Owned wire bytes (`MZPG v1`). Transferred zero-copy when offloaded to a decode worker. */
  readonly wireBytes: Uint8Array<ArrayBuffer>;
  readonly globalPageId: number;
  readonly meshIndex: number;
  readonly localPageIndex: number;
  readonly fromCache: boolean;
  readonly verifyCrc?: boolean;
}

interface DecodeWorkerWireItem {
  readonly wireBuffer: ArrayBuffer;
  readonly globalPageId: number;
  readonly meshIndex: number;
  readonly localPageIndex: number;
  readonly fromCache: boolean;
  readonly verifyCrc: boolean;
}

interface DecodeWorkerRequest {
  readonly id: number;
  readonly items: readonly DecodeWorkerWireItem[];
}

type DecodeWorkerResponse =
  | { readonly id: 0; readonly ready: true }
  | { readonly id: number; readonly ok: true; readonly pages: MznPrepackedPage[] }
  | { readonly id: number; readonly ok: false; readonly name: string; readonly message: string };

interface PendingDecodeJob {
  readonly resolve: (pages: MznPrepackedPage[]) => void;
  readonly reject: (reason: unknown) => void;
  readonly onAbort: (() => void) | undefined;
  readonly signal: AbortSignal | undefined;
}

interface WorkerSlot {
  readonly worker: Worker;
  inFlight: number;
  healthy: boolean;
  ready: boolean;
  readonly pending: Map<number, PendingDecodeJob>;
}

function collectPrepackedTransferables(pages: readonly MznPrepackedPage[]): Transferable[] {
  const seen = new Set<ArrayBuffer>();
  const out: Transferable[] = [];
  const add = (ab: ArrayBuffer): void => {
    if (!seen.has(ab)) {
      seen.add(ab);
      out.push(ab);
    }
  };
  for (const p of pages) {
    add(p.chunkWords.buffer);
    add(p.chunkUsedWords.buffer);
    add(p.clusterChunkIndex.buffer);
    add(p.clusterWordOffset.buffer);
    add(p.clusterVertexCount.buffer);
    add(p.clusterTriangleCount.buffer);
    add(p.clusterLodLevel.buffer);
    add(p.clusterBounds.buffer);
  }
  return out;
}

function toOwnedBuffer(view: Uint8Array<ArrayBuffer>): ArrayBuffer {
  if (view.byteOffset === 0 && view.byteLength === view.buffer.byteLength) {
    return view.buffer;
  }
  const copy = new Uint8Array(new ArrayBuffer(view.byteLength));
  copy.set(view);
  return copy.buffer;
}

/**
 * Entry loop for nested `MZN v1` decode workers spawned from `resourceWorker.ts`.
 * Decodes Zstd + Meshopt + 16 KiB `ChunkBank` bit-packing off the main Resource Worker thread.
 */
export function startMznDecodeWorkerLoop(scope: DedicatedWorkerGlobalScope): void {
  scope.onmessage = (event: MessageEvent<DecodeWorkerRequest>): void => {
    const req = event.data;
    if (req === null || typeof req !== 'object' || !Array.isArray(req.items)) {
      return;
    }
    void (async () => {
      try {
        const pages: MznPrepackedPage[] = new Array(req.items.length);
        for (let i = 0; i < req.items.length; i++) {
          const item = req.items[i]!;
          pages[i] = await decodeAndPrepackMzpgPage(new Uint8Array(item.wireBuffer), {
            globalPageId: item.globalPageId,
            meshIndex: item.meshIndex,
            localPageIndex: item.localPageIndex,
            fromCache: item.fromCache,
            verifyCrc: item.verifyCrc,
          });
        }
        const reply: DecodeWorkerResponse = { id: req.id, ok: true, pages };
        scope.postMessage(reply, collectPrepackedTransferables(pages));
      } catch (error: unknown) {
        const err = error instanceof Error ? error : new Error(String(error));
        const reply: DecodeWorkerResponse = {
          id: req.id,
          ok: false,
          name: err.name || 'Error',
          message: err.message || 'MZN decode worker failed.',
        };
        scope.postMessage(reply);
      }
    })();
  };

  // Pre-compile Meshopt + Zstd WASM asynchronously, then announce readiness so the pool never
  // stalls early batches waiting on cold worker startup.
  void Promise.all([MeshoptDecoder.ready, warmZstdDecoder()]).then(
    () => {
      const readyMsg: DecodeWorkerResponse = { id: 0, ready: true };
      scope.postMessage(readyMsg);
    },
    () => {
      // Leave slot unready; pool continues decoding via ready workers or inline fallback.
    }
  );
}

function resolveDefaultPoolSize(): number {
  const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : 4;
  if (!Number.isFinite(cores) || cores < 4) {
    return 2;
  }
  return Math.max(2, Math.min(4, Math.floor((cores - 2) / 2)));
}

function canSpawnNestedDecodeWorkers(): boolean {
  if (typeof Worker !== 'function' || typeof self === 'undefined') {
    return false;
  }
  const href = (self as unknown as { location?: { href?: string } }).location?.href;
  if (typeof href !== 'string' || href.length === 0 || href.startsWith('file:')) {
    return false;
  }
  return true;
}

/**
 * Reusable pool of nested MZN decode workers owned by `MznAssetStore` inside Resource Worker.
 */
export class MznDecodePool {
  private readonly _targetSize: number;
  private _slots: WorkerSlot[] = [];
  private _initialized = false;
  private _destroyed = false;
  private _nextJobId = 1;

  constructor(poolSize = resolveDefaultPoolSize()) {
    this._targetSize = Math.max(0, Math.min(8, Math.floor(poolSize)));
  }

  get workerCount(): number {
    let count = 0;
    for (const slot of this._slots) {
      if (slot.healthy) {
        count++;
      }
    }
    return count;
  }

  /** True when at least one nested decode worker is ready to accept zero-copy transferred wire buffers. */
  get hasReadyWorkers(): boolean {
    for (let i = 0; i < this._slots.length; i++) {
      const slot = this._slots[i]!;
      if (slot.healthy && slot.ready) {
        return true;
      }
    }
    return false;
  }

  /** Pre-spawn nested decode workers asynchronously so WASM init overlaps network/OPFS I/O. */
  warmup(): void {
    this._ensureInitialized();
  }

  /**
   * Decode & pre-pack a batch of `MZPG v1` pages across ready decode workers in parallel,
   * preserving input order and falling back inline while workers warm up or if unavailable.
   */
  async decodeBatch(
    inputs: readonly MznDecodePageInput[],
    signal?: AbortSignal
  ): Promise<MznPrepackedPage[]> {
    signal?.throwIfAborted();
    if (inputs.length === 0) {
      return [];
    }
    if (this._destroyed) {
      throw new DOMException('MZN decode pool is destroyed.', 'AbortError');
    }

    this._ensureInitialized();
    const readySlots = this._slots.filter((s) => s.healthy && s.ready);
    if (readySlots.length === 0) {
      return this._decodeInline(inputs, signal);
    }

    // Split batch evenly across least-loaded ready workers (at most 1 postMessage per worker per batch).
    readySlots.sort((a, b) => a.inFlight - b.inFlight);
    const shardCount = Math.min(readySlots.length, inputs.length);
    const chunkSize = Math.ceil(inputs.length / shardCount);
    const jobs: Promise<MznPrepackedPage[]>[] = [];

    for (let s = 0; s < shardCount; s++) {
      const start = s * chunkSize;
      const end = Math.min(inputs.length, start + chunkSize);
      if (start >= end) {
        break;
      }
      const slice = inputs.slice(start, end);
      jobs.push(this._dispatchToSlot(readySlots[s]!, slice, signal));
    }

    const parts = await Promise.all(jobs);
    signal?.throwIfAborted();
    if (parts.length === 1) {
      return parts[0]!;
    }
    const merged: MznPrepackedPage[] = new Array(inputs.length);
    let cursor = 0;
    for (const part of parts) {
      for (let i = 0; i < part.length; i++) {
        merged[cursor++] = part[i]!;
      }
    }
    return merged;
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    const abortErr = new DOMException('MZN decode pool destroyed.', 'AbortError');
    for (const slot of this._slots) {
      slot.healthy = false;
      slot.ready = false;
      for (const job of slot.pending.values()) {
        if (job.signal !== undefined && job.onAbort !== undefined) {
          job.signal.removeEventListener('abort', job.onAbort);
        }
        job.reject(abortErr);
      }
      slot.pending.clear();
      slot.inFlight = 0;
      try {
        slot.worker.terminate();
      } catch {
        // Ignore teardown errors.
      }
    }
    this._slots = [];
  }

  private _ensureInitialized(): void {
    if (this._initialized || this._destroyed || this._targetSize <= 0) {
      return;
    }
    this._initialized = true;
    if (!canSpawnNestedDecodeWorkers()) {
      return;
    }
    const workerUrl = (self as unknown as { location: { href: string } }).location.href;
    for (let i = 0; i < this._targetSize; i++) {
      try {
        const worker = new Worker(workerUrl, {
          type: 'module',
          name: MZN_DECODE_WORKER_NAME,
        });
        const slot: WorkerSlot = {
          worker,
          inFlight: 0,
          healthy: true,
          ready: false,
          pending: new Map(),
        };
        worker.onmessage = (event: MessageEvent<DecodeWorkerResponse>) => {
          this._handleWorkerMessage(slot, event.data);
        };
        worker.onerror = () => {
          this._failSlot(slot, new Error('MZN decode worker failed.'));
        };
        worker.onmessageerror = () => {
          this._failSlot(slot, new Error('MZN decode worker message error.'));
        };
        this._slots.push(slot);
      } catch {
        break;
      }
    }
  }

  private _dispatchToSlot(
    slot: WorkerSlot,
    slice: readonly MznDecodePageInput[],
    signal?: AbortSignal
  ): Promise<MznPrepackedPage[]> {
    if (!slot.healthy || this._destroyed) {
      return this._decodeInline(slice, signal);
    }
    const id = this._nextJobId++;
    const items: DecodeWorkerWireItem[] = new Array(slice.length);
    const transfer: Transferable[] = [];
    const seenBuffers = new Set<ArrayBuffer>();
    for (let i = 0; i < slice.length; i++) {
      const inp = slice[i]!;
      let wireBuffer = toOwnedBuffer(inp.wireBytes);
      if (seenBuffers.has(wireBuffer)) {
        wireBuffer = wireBuffer.slice(0);
      }
      seenBuffers.add(wireBuffer);
      transfer.push(wireBuffer);
      items[i] = {
        wireBuffer,
        globalPageId: inp.globalPageId,
        meshIndex: inp.meshIndex,
        localPageIndex: inp.localPageIndex,
        fromCache: inp.fromCache,
        verifyCrc: inp.verifyCrc === true,
      };
    }

    return new Promise<MznPrepackedPage[]>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      let onAbort: (() => void) | undefined;
      if (signal !== undefined) {
        onAbort = () => {
          if (slot.pending.delete(id)) {
            slot.inFlight = Math.max(0, slot.inFlight - 1);
            reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      slot.pending.set(id, { resolve, reject, onAbort, signal });
      slot.inFlight++;
      const req: DecodeWorkerRequest = { id, items };
      try {
        slot.worker.postMessage(req, transfer);
      } catch (error) {
        slot.pending.delete(id);
        slot.inFlight = Math.max(0, slot.inFlight - 1);
        if (signal !== undefined && onAbort !== undefined) {
          signal.removeEventListener('abort', onAbort);
        }
        reject(error);
      }
    });
  }

  private _handleWorkerMessage(slot: WorkerSlot, msg: DecodeWorkerResponse): void {
    if ('ready' in msg) {
      if (msg.ready && slot.healthy && !this._destroyed) {
        slot.ready = true;
      }
      return;
    }
    const job = slot.pending.get(msg.id);
    if (job === undefined) {
      return;
    }
    slot.pending.delete(msg.id);
    slot.inFlight = Math.max(0, slot.inFlight - 1);
    if (job.signal !== undefined && job.onAbort !== undefined) {
      job.signal.removeEventListener('abort', job.onAbort);
    }
    if (msg.ok) {
      job.resolve(msg.pages);
    } else {
      const err = new Error(msg.message);
      err.name = msg.name;
      job.reject(err);
    }
  }

  private _failSlot(slot: WorkerSlot, error: Error): void {
    if (!slot.healthy) {
      return;
    }
    slot.healthy = false;
    slot.ready = false;
    for (const job of slot.pending.values()) {
      if (job.signal !== undefined && job.onAbort !== undefined) {
        job.signal.removeEventListener('abort', job.onAbort);
      }
      job.reject(error);
    }
    slot.pending.clear();
    slot.inFlight = 0;
    try {
      slot.worker.terminate();
    } catch {
      // Ignore cleanup errors.
    }
  }

  private async _decodeInline(
    inputs: readonly MznDecodePageInput[],
    signal?: AbortSignal
  ): Promise<MznPrepackedPage[]> {
    const out: MznPrepackedPage[] = new Array(inputs.length);
    for (let i = 0; i < inputs.length; i++) {
      const inp = inputs[i]!;
      out[i] = await decodeAndPrepackMzpgPage(
        inp.wireBytes,
        {
          globalPageId: inp.globalPageId,
          meshIndex: inp.meshIndex,
          localPageIndex: inp.localPageIndex,
          fromCache: inp.fromCache,
          verifyCrc: inp.verifyCrc === true,
        },
        signal
      );
    }
    return out;
  }
}
