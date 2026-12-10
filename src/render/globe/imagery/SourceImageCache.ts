import type { CacheLeaseIdentity } from '../../../shared/data/CacheData.js';
import type {
  FetchRequest,
  BitmapOptions,
  ResourceRetryPolicy,
} from '../../../shared/data/ResourceRequest.js';
import { readRequestPriority } from '../../../shared/data/readRequestPriority.js';
import type { ResourceClient, ResourceOperation } from '../../resources/ResourceClient.js';
import type { CacheBinding } from '../../resources/CacheByteClient.js';

interface RequestOwner {
  readonly controller: AbortController;
  readonly detach: () => void;
  current: ResourceOperation<Blob> | ResourceOperation<ImageBitmap>;
  priority: number;
}

/** Borrowed immutable bytes stay live through actual GPU preparation. Identity is a generation key, never a reusable current=true proof. */
export class CachedImageryBytes {
  readonly identity: CacheLeaseIdentity | undefined;
  private _released = false;
  /**
   * @internal
   * @param binding Real same-Scene byte owner.
   * @param blob Borrowed encoded bytes.
   * @param detach End the original caller's cancellation forwarding on final consumption.
   */
  constructor(
    private readonly _binding: CacheBinding,
    private readonly _blob: Blob,
    private readonly _detach: () => void
  ) {
    this.identity = _binding.ticketIdentity(_blob);
  }
  /**
   * @returns Fresh actual native/local lifetime decision. Released untracked bytes must also remain terminal, despite having no native receipt.
   * @throws Native current/connection failure.
   */
  async current(): Promise<boolean> {
    return !this._released && (await this._binding.current(this._blob));
  }
  /**
   * @returns No value; caller must first validate current at its actual GPU publication boundary. Persistence is never accepted merely because decoding succeeded.
   */
  accept(): void {
    if (!this._released) {
      this._binding.accept(this._blob);
    }
  }
  /**
   * @returns No value; one final consumption releases bytes and the cancellation link without aborting accepted writes.
   */
  release(): void {
    if (this._released) {
      return;
    }
    this._released = true;
    this._binding.release(this._blob);
    this._detach();
  }
}

/** Source-local adapter for actual cache borrowing and the existing scheduled native decoder. It owns no IDB, Fetch, GPU or frame driver. */
export class SourceImageCache {
  private readonly _requests = new Set<RequestOwner>();
  private readonly _delivered = new Map<ImageBitmap, CachedImageryBytes>();
  private _closed = false;
  /**
   * @internal
   * @param resources Same Scene's admitted resource/publication owner.
   * @param binding Actual prepared source binding from its CacheClient.
   */
  constructor(
    private readonly _resources: ResourceClient,
    private readonly _binding: CacheBinding
  ) {}

  /**
   * Borrow one source-bound Blob and decode it without accepting its cache bytes ahead of GPU consumption.
   * @param request Admitted absolute GET request; the source owns stable transport settings.
   * @param bitmap Already captured decoder flags.
   * @param priority Admitted waiting priority.
   * @param retry Optional source-local finite retry policy covering failed byte/decode attempts.
   * @returns Existing cache subscriber identity, independently cancellable bitmap delivery and pending-priority control.
   * @throws Actual closed/capacity/transport failure or decoder/retry failure through the returned Promise.
   */
  requestImage(
    request: FetchRequest,
    bitmap: BitmapOptions,
    priority: number,
    retry?: ResourceRetryPolicy
  ): ResourceOperation<ImageBitmap> {
    if (this._closed) {
      throw new Error('Imagery source cache was destroyed.');
    }
    const signal = request.signal;
    signal?.throwIfAborted();
    const controller = new AbortController();
    /** Forward actual caller cancellation through byte requests, native decode and a pending retry decision. */
    const abort = (): void =>
      controller.abort(new DOMException('Cached image request was aborted.', 'AbortError'));
    /** Release the one external cancellation listener when no byte consumer remains. */
    const detach = (): void => signal?.removeEventListener('abort', abort);
    signal?.addEventListener('abort', abort, { once: true });
    let first: ResourceOperation<Blob>;
    try {
      first = this._binding.requestOperation(
        { ...request, responseType: 'blob', signal: controller.signal, shareKey: request.url },
        priority
      );
    } catch (error) {
      detach();
      throw error;
    }
    const owner: RequestOwner = { controller, detach, current: first, priority };
    this._requests.add(owner);
    const promise = this._load(owner, first, request, bitmap, retry);
    return Object.freeze({
      id: first.id,
      promise,
      cancel: abort,
      /** New public priority values use the currently owned operation, not a cache subscriber ID in the wire namespace. */
      setPriority: (value: number): void => {
        owner.priority = readRequestPriority(value);
        owner.current.setPriority(owner.priority);
      },
    });
  }

  /**
   * @param image Delivered bitmap whose caller now prepares GPU content.
   * @returns Transferred byte lease, or undefined once transferred/retired. The bitmap remains caller-owned.
   */
  takeBytes(image: ImageBitmap): CachedImageryBytes | undefined {
    const bytes = this._delivered.get(image);
    this._delivered.delete(image);
    return bytes;
  }
  /**
   * @returns No value; cancel pending jobs and release unclaimed bytes. Bitmap close remains the successful caller's responsibility.
   */
  destroy(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    for (const request of this._requests) {
      request.controller.abort(new DOMException('Imagery source cache was destroyed.', 'AbortError'));
    }
    for (const bytes of this._delivered.values()) {
      bytes.release();
    }
    this._delivered.clear();
  }

  /**
   * @private Each failed attempt retires its actual bytes before a permitted retry creates a fresh request identity.
   */
  private async _load(
    owner: RequestOwner,
    first: ResourceOperation<Blob>,
    request: FetchRequest,
    bitmap: BitmapOptions,
    retry: ResourceRetryPolicy | undefined
  ): Promise<ImageBitmap> {
    let operation = first;
    let attempt = 0;
    let cancellationTransferred = false;
    try {
      for (;;) {
        let blob: Blob | undefined;
        let image: ImageBitmap | undefined;
        try {
          blob = await operation.promise;
          owner.controller.signal.throwIfAborted();
          // Only a tracked native receipt supplies a safe shared decode generation; an untracked fallback keeps independent decode ownership.
          const identity = this._binding.ticketIdentity(blob);
          const decoding = this._resources.decodeImagePrepared(
            blob,
            bitmap,
            owner.controller.signal,
            identity?.join('/'),
            owner.priority
          );
          owner.current = decoding;
          image = await decoding.promise;
          owner.controller.signal.throwIfAborted();
          // Disabled/fallback bytes have no lease, proof or terminal traffic. Do not retain their Blob/bitmap in a source-side receipt map.
          if (identity !== undefined) {
            this._delivered.set(image, new CachedImageryBytes(this._binding, blob, owner.detach));
            cancellationTransferred = true;
          }
          return image;
        } catch (error) {
          image?.close();
          if (blob !== undefined) {
            this._binding.reject(blob);
          }
          owner.controller.signal.throwIfAborted();
          if (retry === undefined || attempt >= retry.retryAttempts) {
            throw error;
          }
          attempt++;
          const approved = await _awaitRetry(
            retry.retryCallback(
              { url: request.url, retryCount: attempt, retryAttempts: retry.retryAttempts },
              error
            ),
            owner.controller.signal
          );
          owner.controller.signal.throwIfAborted();
          if (!approved) {
            throw error;
          }
          operation = this._binding.requestOperation(
            { ...request, responseType: 'blob', signal: owner.controller.signal, shareKey: request.url },
            owner.priority
          );
          owner.current = operation;
        }
      }
    } finally {
      this._requests.delete(owner);
      if (!cancellationTransferred) {
        owner.detach();
      }
    }
  }
}

/**
 * @private A user retry Promise cannot hold source/native ownership after actual cancellation.
 * @param approval Known retry decision or its actual asynchronous result.
 * @param signal Current request cancellation lifetime.
 * @returns Decision unless cancellation wins.
 * @throws Retry callback rejection or the actual abort reason.
 */
function _awaitRetry(approval: boolean | Promise<boolean>, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  return new Promise<boolean>((resolve, reject) => {
    /** Cancel this await without waiting for uncooperative user code. */
    const abort = (): void => {
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    /** Observe even a late rejection, detach the signal, and keep no source/GPU owner in this callback scope. */
    async function settle(): Promise<void> {
      try {
        resolve(await approval);
      } catch (error) {
        reject(error);
      } finally {
        signal.removeEventListener('abort', abort);
      }
    }
    void settle();
  });
}
