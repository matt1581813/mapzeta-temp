/** Native Worker scheduling capability, validated once at owner construction. */
export interface AnimationFrameClock {
  /** Register a native frame callback on this scope, preserving its receiver. */
  requestAnimationFrame(callback: (timestamp: number) => void): number;
  /** Cancel this scope's outstanding native frame handle. */
  cancelAnimationFrame(id: number): void;
}

/**
 * One outstanding Worker-rAF request. Adapted from SceneWorkerFrameScheduler.js.
 * The consumer is installed once so requests allocate neither closures nor repeated callback checks.
 */
export class NativeFrameScheduler {
  private _scope: AnimationFrameClock | undefined;
  private _callback: ((timestamp: number) => void) | undefined;
  private _handle: number | undefined;
  private _destroyed = false;

  /**
   * @param scope Actual native Worker capability.
   * @param callback Retained frame consumer.
   * @throws Error if the Worker lacks rAF or cancellation.
   */
  constructor(scope: AnimationFrameClock, callback: (timestamp: number) => void) {
    if (typeof scope.requestAnimationFrame !== 'function') {
      throw new Error(
        'Scene Worker autonomous rendering requires requestAnimationFrame in the Worker scope.'
      );
    }
    if (typeof scope.cancelAnimationFrame !== 'function') {
      throw new Error('Scene Worker autonomous rendering requires cancelAnimationFrame in the Worker scope.');
    }
    this._scope = scope;
    this._callback = callback;
  }

  /** Whether a native request is outstanding, independent of the target render cap. */
  get pending(): boolean {
    return this._handle !== undefined;
  }
  /** Whether ownership has ended permanently. */
  get isDestroyed(): boolean {
    return this._destroyed;
  }

  /**
   * @returns This scope's opaque native request ID.
   * @throws Error for closed ownership or an actual duplicate outstanding request.
   */
  request(): number {
    if (this._destroyed) {
      throw new Error('Scene Worker frame scheduler is destroyed.');
    }
    if (this._handle !== undefined) {
      throw new Error('Scene Worker frame scheduler already has a pending frame.');
    }
    const handle = this._scope!.requestAnimationFrame(this._onFrame);
    this._handle = handle;
    return handle;
  }

  /**
   * @returns Whether an outstanding native request was cancelled.
   */
  cancel(): boolean {
    if (this._handle === undefined) {
      return false;
    }
    const handle = this._handle;
    this._handle = undefined;
    this._scope!.cancelAnimationFrame(handle);
    return true;
  }

  /** Cancel pending delivery and release the native scope and consumer; repeated disposal is inert. */
  destroy(): void {
    this.cancel();
    this._destroyed = true;
    this._scope = undefined;
    this._callback = undefined;
  }

  /**
   * @private Cancel/destroy can precede delivery of an already dispatched callback; it must not render.
   */
  private readonly _onFrame = (timestamp: number): void => {
    if (this._destroyed || this._handle === undefined) {
      return;
    }
    this._handle = undefined;
    this._callback!(timestamp);
  };
}
