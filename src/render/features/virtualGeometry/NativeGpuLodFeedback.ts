import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { ManagedBufferBacking } from '../../gpu/buffers/GpuBufferManager.js';
import type { NativeGpuLodBatch } from './NativeGpuLodBatch.js';

interface FeedbackCopy {
  readonly source: GPUBuffer;
  readonly offset: number;
  readonly destination: number;
  readonly bytes: number;
}
interface FeedbackRow {
  readonly component: number;
  readonly pages: Uint32Array;
  readonly consume: FeedbackConsumer;
}
type FeedbackConsumer = (
  pages: Uint32Array,
  triangles: number,
  submissionSerial: number,
  fineClusters: number
) => void;

interface NativeGpuArgumentSource {
  borrowOutputs(): readonly { readonly arguments: GPUBuffer; readonly fineClusters?: true }[];
}

/** One finite asynchronous request snapshot, at most 60Hz; no queue completion wait, ring growth or synchronous readback. */
export class NativeGpuLodFeedback {
  private _dirty = true;
  private _encoded = false;
  private _next = 0;
  private _mapping: Promise<void> | undefined;
  private _closing: Promise<void> | undefined;
  private _destroyed = false;
  private readonly _requestCopies: FeedbackCopy[] = [];
  private readonly _rows: FeedbackRow[] = [];
  private _requestWords = 0;
  private _copiedRows = 0;
  failure: unknown;
  snapshots = 0;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _buffer: ManagedBufferBacking,
    private readonly _argumentCopies: readonly FeedbackCopy[],
    private readonly _words: Uint32Array,
    private readonly _requestCapacityWords: number,
    private readonly _argumentWords: readonly { readonly first: number; readonly fineClusters: boolean }[],
    private readonly _completeSnapshot: (() => void) | undefined
  ) {}

  /** Prepare one page-request copy per LOD BANK and one argument copy per geometry BANK. */
  static create(
    backend: WebGPUBackend,
    selection: NativeGpuLodBatch,
    draws: NativeGpuArgumentSource,
    consumers: readonly FeedbackConsumer[],
    completeSnapshot?: () => void
  ): NativeGpuLodFeedback {
    const storage = selection.borrowStorage();
    const count = storage.components.length;
    const requestWords = storage.banks.reduce((sum, bank) => sum + bank.requestWords, 0);
    const feedback = this.createWithCapacity(backend, draws, count, requestWords, completeSnapshot);
    feedback.addSelection(
      selection,
      storage.components.map((_, index) => index),
      consumers
    );
    return feedback;
  }

  /** Reserve one bounded readback for the complete catalog before its first selection group is ready. */
  static createWithCapacity(
    backend: WebGPUBackend,
    draws: NativeGpuArgumentSource,
    componentCount: number,
    requestCapacityWords: number,
    completeSnapshot?: () => void
  ): NativeGpuLodFeedback {
    const manager = backend.buffers;
    if (manager === undefined) {
      throw new Error('GPU feedback requires the existing buffer manager.');
    }
    const copies: FeedbackCopy[] = [];
    let words = requestCapacityWords;
    const argumentWords = [];
    for (const output of draws.borrowOutputs()) {
      argumentWords.push({ first: words, fineClusters: output.fineClusters === true });
      const bytes = componentCount * 20;
      copies.push({ source: output.arguments, offset: 0, destination: words * 4, bytes });
      words += bytes / 4;
    }
    const buffer = manager.tryCreateBacking({
      label: 'native GPU request feedback',
      size: words * 4,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    if ('reason' in buffer) {
      throw new RangeError('Native GPU feedback rejected: ' + buffer.reason, { cause: buffer });
    }
    return new NativeGpuLodFeedback(
      backend,
      buffer,
      copies,
      new Uint32Array(words),
      requestCapacityWords,
      argumentWords,
      completeSnapshot
    );
  }

  /** Add the new group's page requests and stable global draw ordinals. The active map keeps its original row count. */
  addSelection(
    selection: NativeGpuLodBatch,
    componentIds: readonly number[],
    consumers: readonly FeedbackConsumer[]
  ): void {
    const storage = selection.borrowStorage();
    const words = storage.banks.reduce((sum, bank) => sum + bank.requestWords, 0);
    if (this._requestWords + words > this._requestCapacityWords) {
      throw new RangeError('Native GPU request words exceed the admitted catalog layout.');
    }
    const bankDestinations: number[] = [];
    for (const bank of storage.banks) {
      bankDestinations.push(this._requestWords);
      this._requestCopies.push({
        source: bank.masks,
        offset: bank.requestWord * 4,
        destination: this._requestWords * 4,
        bytes: bank.requestWords * 4,
      });
      this._requestWords += bank.requestWords;
    }
    for (const [component, prepared] of storage.components.entries()) {
      const bank = storage.banks[prepared.bank]!;
      const first = bankDestinations[prepared.bank]! + prepared.requestWord - bank.requestWord;
      this._rows.push({
        component: componentIds[component]!,
        pages: this._words.subarray(first, first + prepared.data.pages),
        consume: consumers[component]!,
      });
    }
    this.request();
  }

  /** Selection/readiness changed; while a map is in flight this coalesces into one newer snapshot. */
  request(): void {
    this._dirty = true;
  }

  /** Record copies after actual selection/compaction, without opening another encoder or submitting. */
  encode(encoder: GPUCommandEncoder): void {
    if (!this._dirty || this._mapping !== undefined) {
      return;
    }
    const now = performance.now();
    if (now < this._next) {
      return;
    }
    this._next = now + 1000 / 60;
    this._encodeCopies(encoder, this._requestCopies);
    this._encodeCopies(encoder, this._argumentCopies);
    this._copiedRows = this._rows.length;
    this._dirty = false;
    this._encoded = true;
  }

  private _encodeCopies(encoder: GPUCommandEncoder, copies: readonly FeedbackCopy[]): void {
    const target = this._buffer.resource.resource!;
    for (const copy of copies) {
      encoder.copyBufferToBuffer(copy.source, copy.offset, target, copy.destination, copy.bytes);
    }
  }

  /** A discarded copy is never mapped as new data. Accepted copies start one asynchronous native map. */
  settle(submitted: boolean): void {
    if (!this._encoded) {
      return;
    }
    this._encoded = false;
    if (!submitted) {
      this._dirty = true;
      return;
    }
    this._mapping = this._read(this._backend.frameSubmissionSerial);
    void this._mapping.then(
      () => {
        this._mapping = undefined;
      },
      (error) => {
        this.failure = error;
        this._mapping = undefined;
      }
    );
  }

  get pending(): boolean {
    return this._dirty || this._encoded || this._mapping !== undefined;
  }

  /** Stop result publication before awaiting the only outstanding native map and returning its finite allocation. */
  destroy(): Promise<void> {
    this._destroyed = true;
    this._closing ??= this._close();
    return this._closing;
  }

  private async _read(submissionSerial: number): Promise<void> {
    const buffer = this._buffer.resource.resource!;
    await buffer.mapAsync(GPUMapMode.READ);
    try {
      if (this._destroyed) {
        return;
      }
      this._words.set(new Uint32Array(buffer.getMappedRange()));
      for (let index = 0; index < this._copiedRows; index++) {
        const row = this._rows[index]!;
        let indices = 0;
        let fine = 0;
        for (const { first, fineClusters } of this._argumentWords) {
          const word = first + row.component * 5;
          indices += this._words[word]!;
          if (fineClusters) {
            fine += this._words[word + 1]!;
          }
        }
        row.consume(row.pages, indices / 3, submissionSerial, fine);
      }
      this._completeSnapshot?.();
      this.snapshots++;
    } finally {
      buffer.unmap();
    }
  }

  private async _close(): Promise<void> {
    try {
      await this._mapping;
    } finally {
      this._backend.buffers!.releaseBacking(this._buffer);
    }
  }
}
