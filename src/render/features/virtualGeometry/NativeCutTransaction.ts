/** One pending cut in two retained CPU command slots. Owns no queue, GPU resources, callback or timer. */
export class NativeCutTransaction {
  activeSlot = 0;
  activeRevision = -1;
  private _pendingSlot = -1;
  private _pendingRevision = -1;
  private _serial = 0;
  /** Whether a prepared cut still needs its actual Scene submit/discard outcome. */
  get pending(): boolean {
    return this._pendingSlot !== -1;
  }
  /** Stage a complete cut immediately before lending it to the existing Scene draw.
   * @param revision Prepared selection revision.
   * @param serial Actual Backend serial before this draw.
   * @returns The noncommitted slot; the owner settles the previous attempt before staging another.
   */
  stage(revision: number, serial: number): number {
    this._pendingSlot = 1 - this.activeSlot;
    this._pendingRevision = revision;
    this._serial = serial;
    return this._pendingSlot;
  }
  /** Settle only at an actual closed frame boundary, including paused remove/destroy.
   * @param serial Current Backend serial; its advance proves queue.submit accepted this frame.
   * @returns Whether a new committed cut was published. Observer success/FramePipeline.completed are not inputs.
   */
  settle(serial: number): boolean {
    if (this._pendingSlot === -1) {
      return false;
    }
    const accepted = serial !== this._serial;
    if (accepted) {
      this.activeSlot = this._pendingSlot;
      this.activeRevision = this._pendingRevision;
    }
    this._pendingSlot = -1;
    return accepted;
  }
}
