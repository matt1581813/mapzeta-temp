import { readImageryLayerPatch } from '../shared/protocol/ImageryProtocol.js';
import type {
  ImageryLayerPatch,
  ImageryLayerSnapshot,
  ImageryTileError,
} from '../shared/protocol/ImageryProtocol.js';

/** `tileerror` event detail: one source tile that ended in a terminal load/decode failure. */
export interface ImageryTileErrorDetail {
  readonly x: number;
  readonly y: number;
  readonly level: number;
  readonly error: Error;
}
import type { SceneWorkerClient } from './bridge/SceneWorkerClient.js';

/** Main-side layer identity; source loading and tile/GPU state remain authoritative in Scene Worker. */
export class ImageryLayerHandle extends EventTarget {
  readonly id: number;
  readonly readyPromise: Promise<ImageryLayerHandle>;
  private _snapshot: ImageryLayerSnapshot;
  private _resolve: ((handle: ImageryLayerHandle) => void) | undefined;
  private _reject: ((reason: unknown) => void) | undefined;
  private _destroying: Promise<ImageryLayerSnapshot> | undefined;
  /**
   * @internal
   * @param bridge Dedicated Scene transport.
   * @param initial Loading state.
   * @param signal Creation-only local cancellation.
   * @param removed Local collection cleanup after real remote removal.
   */
  constructor(
    private readonly _bridge: SceneWorkerClient,
    initial: ImageryLayerSnapshot,
    private readonly _signal: AbortSignal | undefined,
    private readonly _removed: (id: number) => void
  ) {
    super();
    this.id = initial.id;
    this._snapshot = initial;
    this.readyPromise = new Promise((resolve, reject) => {
      this._resolve = resolve;
      this._reject = reject;
    });
    void this.readyPromise.catch(_observeReady);
    _signal?.addEventListener('abort', this._onAbort, { once: true });
  }
  /**
   * @returns Last explicit/source-transition mirror; never sends an RPC or claims current tile convergence.
   * @throws Closed/faulted Viewer.
   */
  getSnapshot(): ImageryLayerSnapshot {
    this._bridge.requireLive();
    return this._snapshot;
  }
  /**
   * @param patch New show/alpha fields.
   * @returns Applied layer state; native subsequent frames publish its image participation.
   * @throws Invalid input or actual transport/owner failure.
   */
  async configure(patch: ImageryLayerPatch): Promise<ImageryLayerSnapshot> {
    const state = await this._bridge.requestImagery({
      type: 'configureImageryLayer',
      id: this.id,
      patch: readImageryLayerPatch(patch),
    });
    this.adopt(state);
    return this._snapshot;
  }
  /**
   * @param index Zero-based desired order.
   * @returns Layer state after the worker's ordering operation.
   * @throws Invalid index or missing owner.
   */
  async moveTo(index: number): Promise<ImageryLayerSnapshot> {
    if (!Number.isSafeInteger(index) || index < 0) {
      throw new RangeError('Imagery index must be a nonnegative integer.');
    }
    const state = await this._bridge.requestImagery({ type: 'moveImageryLayer', id: this.id, index });
    this.adopt(state);
    return this._snapshot;
  }
  /**
   * @returns Explicitly requested state.
   * @throws Closed/deleted layer or channel failure.
   */
  async inspect(): Promise<ImageryLayerSnapshot> {
    const state = await this._bridge.requestImagery({ type: 'inspectImageryLayer', id: this.id });
    this.adopt(state);
    return this._snapshot;
  }
  /**
   * @returns Terminal state after the actual worker owner removes this layer's demand.
   * @throws Actual channel failure.
   */
  destroy(): Promise<ImageryLayerSnapshot> {
    if (this._destroying !== undefined) {
      return this._destroying;
    }
    if (this._snapshot.status === 'destroyed') {
      this._destroying = Promise.resolve(this._snapshot);
      return this._destroying;
    }
    this.close(new DOMException('Imagery layer creation was aborted.', 'AbortError'));
    this._destroying = this._remove();
    return this._destroying;
  }
  /**
   * @internal
   * @param state Already-admitted reply/event; an older loading ACK cannot undo a ready transition.
   * @returns No value.
   */
  adopt(state: ImageryLayerSnapshot): void {
    if (state.revision < this._snapshot.revision) {
      return;
    }
    const failed = state.status === 'failed' && this._snapshot.status !== 'failed';
    this._snapshot = state;
    if (state.status === 'ready') {
      this._signal?.removeEventListener('abort', this._onAbort);
      this._resolve?.(this);
      this._resolve = undefined;
      this._reject = undefined;
    } else if (state.status === 'failed') {
      const error = new Error(state.error!.message);
      error.name = state.error!.name;
      this.close(error);
      if (failed) {
        this.dispatchEvent(new ErrorEvent('error', { message: error.message, error }));
      }
    } else if (state.status === 'destroyed') {
      this.close(new DOMException('Imagery layer was removed.', 'AbortError'));
    }
  }
  /**
   * @internal
   * @param record One Worker-reported failure for this layer; only sent while reportTileErrors is on.
   * @returns No value.
   */
  dispatchTileError(record: ImageryTileError): void {
    const error = new Error(record.message);
    error.name = record.name;
    this.dispatchEvent(
      new CustomEvent<ImageryTileErrorDetail>('tileerror', {
        detail: { x: record.x, y: record.y, level: record.level, error },
      })
    );
  }
  /**
   * @internal
   * @param reason Actual cancellation/channel/Viewer failure.
   * @returns No value; settle only pending local readiness.
   */
  close(reason: unknown): void {
    this._signal?.removeEventListener('abort', this._onAbort);
    this._reject?.(reason);
    this._resolve = undefined;
    this._reject = undefined;
  }
  /**
   * @private Local identity leaves only after successful remote removal.
   */
  private async _remove(): Promise<ImageryLayerSnapshot> {
    const state = await this._bridge.requestImagery({ type: 'destroyImageryLayer', id: this.id });
    this.adopt(state);
    this._removed(this.id);
    return this._snapshot;
  }
  /**
   * @private Translate creation abort into one ordered removal command.
   */
  private readonly _onAbort = (): void => {
    void this.destroy().catch((error) =>
      this._bridge.dispatchEvent(new ErrorEvent('error', { message: String(error), error }))
    );
  };
}
/**
 * @private Readiness failure stays observable on its public promise even for add-only callers.
 */
function _observeReady(): void {}
