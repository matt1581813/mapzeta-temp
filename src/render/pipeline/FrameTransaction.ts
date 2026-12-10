/** Native work and the two existing resource owners of one Scene Backend. No second queue or scheduler. */
export interface FrameTransactionBackend {
  readonly frameSubmissionSerial: number;
  /** Create the sole native encoder for this frame. */
  beginNativeFrame(): GPUCommandEncoder;
  /** Finish/submit the existing encoder and advance serial only after acceptance. */
  endNativeFrame(): void;
  /** Drop the existing unsubmitted encoder before any dependent resource is recycled. */
  abortNativeFrame(): void;
  /** Open the actual uniform page-owner transactions, including pages created within this frame. */
  beginUniformFrame(): void;
  /** Upload current uniform staging before the native submission. */
  flushUniformPages(): { calls: number; bytes: number };
  /** Settle uniform versions with the actual acceptance outcome. */
  endUniformFrame(submitted: boolean): void;
  /** Open encoder-referenced texture retirement. */
  beginTextureFrame(): void;
  /** Retire parents only after native acceptance or discard. */
  endTextureFrame(): void;
}

/**
 * Preserve the accepted SceneWebGPUFrameTransaction submission/discard rules for existing MapZeta owners.
 * This ledger owns no encoder, native queue, timer, GPU resource or speculative feature participant.
 */
export class FrameTransaction {
  private readonly _backend: FrameTransactionBackend;
  private _start: number | undefined;
  private _uniformOpen = false;
  private _textureOpen = false;

  /**
   * @param backend Actual Scene Backend's native encoder and resource-owner operations.
   * @throws Never; no work is started.
   */
  constructor(backend: FrameTransactionBackend) {
    this._backend = backend;
  }

  /** Whether an encoder/resource ledger still requires submission or discard. */
  get active(): boolean {
    return this._start !== undefined;
  }

  /**
   * Begin the native encoder and existing resource owners, recording the accepted submission serial.
   * @returns The Backend-owned encoder for this frame's real render/compute/copy work.
   * @throws Error for an overlapping frame or initialization failure; failed initialization discards before cleanup.
   */
  begin(): GPUCommandEncoder {
    if (this._start !== undefined) {
      throw new Error('Frame transaction is already active.');
    }
    const encoder = this._backend.beginNativeFrame();
    this._start = this._backend.frameSubmissionSerial;
    try {
      this._backend.beginTextureFrame();
      this._textureOpen = true;
      this._backend.beginUniformFrame();
      this._uniformOpen = true;
      return encoder;
    } catch (error) {
      // A failed discard leaves the ledger open: unsubmitted references have not been proven releasable.
      this._backend.abortNativeFrame();
      this._settle(false, error);
      throw error;
    }
  }

  /**
   * Upload before the sole native submit, then settle using actual serial advancement rather than callback success.
   * @returns No value; closes the transaction without waiting for GPU idle or issuing another submit.
   * @throws Error from upload/native submission/cleanup; an accepted submit remains accepted if diagnostics throw.
   */
  end(): void {
    if (this._start === undefined) {
      throw new Error('No active frame transaction to end.');
    }
    let failure: unknown;
    try {
      this._backend.flushUniformPages();
      this._backend.endNativeFrame();
    } catch (error) {
      failure = error;
    }
    const submitted = this._backend.frameSubmissionSerial !== this._start;
    if (!submitted || failure !== undefined) {
      this._backend.abortNativeFrame();
    }
    this._settle(submitted, failure);
  }

  /**
   * Discard native references before releasing resource borrows, retaining any already accepted submission.
   * @returns No value; a failed native discard deliberately leaves the ledger open.
   * @throws Error from unmatched transaction, native discard or resource settlement.
   */
  abort(): void {
    if (this._start === undefined) {
      throw new Error('No active frame transaction to abort.');
    }
    const submitted = this._backend.frameSubmissionSerial !== this._start;
    this._backend.abortNativeFrame();
    this._settle(submitted);
  }

  /**
   * @private Settle independent real resource owners even if one fails, preserving the first failure and clearing CPU borrows.
   */
  private _settle(submitted: boolean, failure?: unknown): void {
    if (this._uniformOpen) {
      try {
        this._backend.endUniformFrame(submitted);
      } catch (error) {
        failure ??= error;
      }
      this._uniformOpen = false;
    }
    if (this._textureOpen) {
      try {
        this._backend.endTextureFrame();
      } catch (error) {
        failure ??= error;
      }
      this._textureOpen = false;
    }
    this._start = undefined;
    if (failure !== undefined) {
      throw failure;
    }
  }
}
