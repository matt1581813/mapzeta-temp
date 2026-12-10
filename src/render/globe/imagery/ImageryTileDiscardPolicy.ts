import { readTileDiscardPolicyModule } from '../../../shared/imagery/TileDiscardPolicy.js';
import type { ResourceClient } from '../../resources/ResourceClient.js';

/** Source-owned application callback and asynchronous preparation, evaluated once per actual decoded canonical image before GPU work. */
export class ImageryTileDiscardPolicy {
  private readonly _predicate: (image: ImageBitmap) => unknown;
  private readonly _cleanup: (() => void) | undefined;
  private readonly _abort = new AbortController();
  private _ready: Promise<void> | undefined;
  /**
   * Admit one local/module factory result, retaining bound methods rather than reading callback structure during image or frame work.
   * @param value Receiver-local shouldDiscardImage(ImageBitmap):boolean, optional readyPromise and nonthrowing destroy().
   * @throws TypeError for an invalid policy callback/readiness/cleanup contract.
   */
  constructor(value: unknown) {
    if (value === null || typeof value !== 'object') {
      throw new TypeError('Tile discard policy must provide shouldDiscardImage.');
    }
    const raw = value as { shouldDiscardImage?: unknown; readyPromise?: unknown; destroy?: unknown };
    if (
      typeof raw.shouldDiscardImage !== 'function' ||
      (raw.readyPromise !== undefined && !(raw.readyPromise instanceof Promise)) ||
      (raw.destroy !== undefined && typeof raw.destroy !== 'function')
    ) {
      throw new TypeError('Tile discard policy requires a predicate, optional Promise and cleanup function.');
    }
    this._predicate = (raw.shouldDiscardImage as (image: ImageBitmap) => unknown).bind(value);
    this._cleanup = raw.destroy === undefined ? undefined : (raw.destroy as () => void).bind(value);
    this._ready = raw.readyPromise as Promise<void> | undefined;
    if (this._ready !== undefined) {
      void this._ready.then(
        /** Completed preparation removes future readiness wrappers/listeners; a failed Promise stays available to actual consumers. */ () => {
          this._ready = undefined;
        },
        _observeReadinessFailure
      );
    }
  }
  /**
   * Import a real application policy in its authoritative Scene Worker.
   * @param resources Existing owner of the page-relative resource environment.
   * @param value New clone-safe module descriptor; its options are captured before import/factory awaits.
   * @returns Source-owned local policy. Source readiness does not wait for its separate readyPromise.
   * @throws Module, factory or policy contract failure; no fallback policy is substituted.
   */
  static async create(resources: ResourceClient, value: unknown): Promise<ImageryTileDiscardPolicy> {
    const module = readTileDiscardPolicyModule(value);
    const namespace: unknown = await import(resources.resolveModuleUrl(module.url));
    const factory = (namespace as Record<string, unknown>)[module.exportName];
    if (typeof factory !== 'function') {
      throw new TypeError('Tile discard policy module export must be a factory.');
    }
    return new ImageryTileDiscardPolicy(await factory(module.options));
  }
  /**
   * Wait for actual readiness, then invoke the synchronous application predicate at the bitmap boundary.
   * @param image Actual decoded caller-owned bitmap; this policy never closes it.
   * @param signal Actual canonical image cancellation; shared projection users retain the same image owner.
   * @returns True for missing imagery, false for valid pixels. No GPU allocation or cache acceptance occurs here.
   * @throws Actual readiness, cancellation or predicate failure; nonboolean callback results are rejected.
   */
  async evaluate(image: ImageBitmap, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    this._abort.signal.throwIfAborted();
    if (this._ready !== undefined) {
      await _waitReady(this._ready, signal, this._abort.signal);
      signal.throwIfAborted();
      this._abort.signal.throwIfAborted();
    }
    const result = this._predicate(image);
    if (typeof result !== 'boolean') {
      throw new TypeError('Tile discard predicate must return boolean.');
    }
    return result;
  }
  /** Abort actual pending readiness consumers before one source-owned cleanup.
   * @returns No value; ready completion after destruction cannot invoke a predicate or resume an image.
   * @throws Application cleanup failure if its documented nonthrowing contract is violated.
   */
  destroy(): void {
    if (this._abort.signal.aborted) {
      return;
    }
    this._abort.abort(new DOMException('Tile discard policy source was destroyed.', 'AbortError'));
    this._cleanup?.();
  }
}

/**
 * @private Cancel only this image's wait without claiming application preparation itself has finished.
 * @param ready Actual external preparation Promise, already observed by its source owner.
 * @param signal Current image lifetime.
 * @param owner Actual source-policy lifetime.
 * @returns Real preparation completion unless either owned cancellation wins.
 * @throws Original preparation/cancellation reason. Late rejection remains observed.
 */
function _waitReady(ready: Promise<void>, signal: AbortSignal, owner: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    /** Remove only these actual lifetime listeners. */
    function _detach(): void {
      signal.removeEventListener('abort', _abort);
      owner.removeEventListener('abort', _abort);
    }
    /** Cancellation settles the waiting consumer immediately, independently of user preparation. */
    function _abort(): void {
      _detach();
      reject(signal.aborted ? signal.reason : owner.reason);
    }
    signal.addEventListener('abort', _abort, { once: true });
    owner.addEventListener('abort', _abort, { once: true });
    void ready.then(
      /** Observe genuine completion, even after cancellation has already settled this wait. */ () => {
        _detach();
        resolve();
      },
      /** Preserve original failure without an unhandled late rejection. */ (error) => {
        _detach();
        reject(error);
      }
    );
  });
}
/**
 * @private Failed preparation remains observable when a real image awaits it; no consumer exists yet at source creation.
 */
function _observeReadinessFailure(): void {}
