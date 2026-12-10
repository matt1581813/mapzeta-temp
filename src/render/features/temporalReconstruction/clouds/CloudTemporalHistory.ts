import type { FrameView, MainViewDepthConvention } from '../../../pipeline/contracts/FrameView.js';
import type { TemporalHistoryOwner, TemporalTarget } from '../TemporalHistory.js';
import { CLOUD_TEMPORAL_PERIOD } from '../../volume/clouds/CloudBayerSampling.js';
const zeroJitter = new Float64Array(2);

export interface CloudTemporalOwner extends TemporalHistoryOwner {
  readonly frameActive: boolean;
  readonly frameSubmissionSerial: number;
}
export interface CloudTemporalSignal {
  readonly color: TemporalTarget;
  readonly front: TemporalTarget;
}
export interface CloudTemporalCurrent extends CloudTemporalSignal {
  readonly truncatedLimit: TemporalTarget;
}
export interface CloudTemporalFrame extends CloudTemporalSignal {
  /** RG8: complete in R; G stores N*31/255, so confidence has 1/31 steps up to 8. Spatial fallback has N=0. */
  readonly complete: TemporalTarget;
  /** RG32: unexposed linear luminance mean and population variance, never half precision. */
  readonly moments: TemporalTarget;
}

/** Numeric camera storage is owned by history, never a retained mutable FrameView. */
export class CloudTemporalCamera {
  readonly jitter = new Float64Array(2);
  readonly high = new Float64Array(3);
  readonly low = new Float64Array(3);
  readonly projection = new Float64Array(16);
  readonly inverseProjection = new Float64Array(16);
  readonly rotation = new Float64Array(16);
  readonly inverseRotation = new Float64Array(16);
  /** Capture authoritative split positions and rotation-only matrices.
   * @param view Actual synchronous raster-camera loan.
   * @returns No value; copies numeric lanes.
   */
  capture(view: FrameView, jitter: Float64Array = zeroJitter): void {
    this.jitter.set(jitter);
    for (let i = 0; i < 3; i++) {
      this.high[i] = view.positionHigh[i]!;
      this.low[i] = view.positionLow[i]!;
    }
    for (let i = 0; i < 16; i++) {
      this.projection[i] = view.projection[i]!;
      this.inverseProjection[i] = view.inverseProjection[i]!;
      this.rotation[i] = view.viewMatrix[i]!;
      this.inverseRotation[i] = view.inverseViewMatrix[i]!;
    }
    this.rotation[12] = this.rotation[13] = this.rotation[14] = 0;
    this.inverseRotation[12] = this.inverseRotation[13] = this.inverseRotation[14] = 0;
  }
  /** Jitter changes the sampling lattice, while the camera centre, rotation and lens determine angular history. */
  sharesView(other: CloudTemporalCamera): boolean {
    for (let i = 0; i < 3; i++) {
      if (this.high[i] !== other.high[i] || this.low[i] !== other.low[i]) {
        return false;
      }
    }
    for (let i = 0; i < 12; i++) {
      if (this.rotation[i] !== other.rotation[i]) {
        return false;
      }
    }
    return (
      this.projection[0] === other.projection[0] &&
      this.projection[5] === other.projection[5] &&
      this.projection[10] === other.projection[10] &&
      this.projection[15] === other.projection[15]
    );
  }
  /** Publish an accepted independent numeric snapshot without allocating.
   * @param source History-owned current numeric state.
   * @returns No value; replaces previous values.
   */
  copy(source: CloudTemporalCamera): void {
    this.jitter.set(source.jitter);
    this.high.set(source.high);
    this.low.set(source.low);
    this.projection.set(source.projection);
    this.inverseProjection.set(source.inverseProjection);
    this.rotation.set(source.rotation);
    this.inverseRotation.set(source.inverseRotation);
  }
}

/** Eleven cloud-only targets, accepted-submit phases and independent camera snapshots for one extent. */
export class CloudTemporalHistory {
  readonly width: number;
  readonly height: number;
  readonly lowWidth: number;
  readonly lowHeight: number;
  readonly byteLength: number;
  readonly currentCamera = new CloudTemporalCamera();
  readonly previousCamera = new CloudTemporalCamera();
  readonly current: CloudTemporalCurrent;
  readonly frames: readonly [CloudTemporalFrame, CloudTemporalFrame];
  private readonly _parents: GPUTexture[] = [];
  private readonly _generation: number;
  private _readIndex: 0 | 1 = 0;
  private _phase = 0;
  private _valid = false;
  private _destroyed = false;
  private _start: number | undefined;
  private _encoded = false;
  private _attempted = false;
  private _convention: MainViewDepthConvention | undefined;
  resetReason = 'first-frame';
  /** Allocate all native targets before publication; a failed replacement leaves its old owner untouched.
   * @param owner Existing Backend resource/transaction port.
   * @param extent Admitted full width and height in physical pixels.
   * @throws RangeError Unsupported extent; Error Actual allocation/view failure after partial retirement.
   */
  constructor(
    private readonly _owner: CloudTemporalOwner,
    extent: { readonly width: number; readonly height: number },
    readonly colorFormat: 'rgba16float' | 'rgba32float' = 'rgba32float'
  ) {
    const { width, height } = extent;
    const maximum = _owner.device.limits.maxTextureDimension2D;
    if (
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      width < 1 ||
      height < 1 ||
      width > maximum ||
      height > maximum
    ) {
      throw new RangeError('Cloud temporal extent exceeds native limits.');
    }
    if (_owner.destroyed) {
      throw new Error('Cloud temporal Backend retired.');
    }
    this.width = width;
    this.height = height;
    this.lowWidth = Math.ceil(width / 4);
    this.lowHeight = Math.ceil(height / 4);
    this.byteLength =
      width * height * (colorFormat === 'rgba16float' ? 44 : 60) +
      this.lowWidth * this.lowHeight * (colorFormat === 'rgba16float' ? 16 : 24);
    this._generation = _owner.deviceGeneration;
    try {
      this.current = Object.freeze({
        ...this._signal('current', this.lowWidth, this.lowHeight),
        truncatedLimit: this._target('current.truncatedLimit', 'r32float', this.lowWidth, this.lowHeight),
      });
      this.frames = Object.freeze([this._frame('history.0'), this._frame('history.1')] as const);
    } catch (error) {
      this.destroy();
      throw error;
    }
  }
  get readIndex(): 0 | 1 {
    return this._readIndex;
  }
  get writeIndex(): 0 | 1 {
    return this._readIndex === 0 ? 1 : 0;
  }
  get phase(): number {
    return this._phase;
  }
  get valid(): boolean {
    return this._valid;
  }
  get orthographic(): boolean {
    return this._convention === 'reverse-z-finite-orthographic';
  }
  /** Capture this actual transaction before any march/resolve; no scene TAA history is borrowed.
   * @param view Current actual raster camera, shared with depth/coverage.
   * @returns No value; leaves accepted role and phase untouched.
   * @throws Error Overlap or retired owner/device; these mutable lifecycle facts can change after preparation.
   */
  beginFrame(view: FrameView, jitter: Float64Array = zeroJitter): void {
    if (
      this._destroyed ||
      this._owner.destroyed ||
      this._owner.deviceGeneration !== this._generation ||
      !this._owner.frameActive
    ) {
      throw new Error('Cloud temporal begin requires a live Backend transaction.');
    }
    if (this._start !== undefined) {
      throw new Error('Cloud temporal transaction already active.');
    }
    if (this._convention !== undefined && this._convention !== view.depthConvention) {
      this.invalidate('projection-kind');
    }
    this._convention = view.depthConvention;
    this.currentCamera.capture(view, jitter);
    this._start = this._owner.frameSubmissionSerial;
    this._encoded = false;
    this._attempted = false;
  }
  /** Mark only the completed march plus resolve encoding, protecting uniform addresses from double use.
   * @returns No value.
   * @throws Error Absent transaction or duplicate encoding.
   */
  assertCanEncode(): void {
    if (this._start === undefined || this._attempted || this._destroyed) {
      throw new Error('Cloud temporal encode requires one live, unencoded transaction.');
    }
    this._attempted = true;
  }
  /**
   * @returns No value; records a successfully encoded cloud signal for settlement.
   */
  markEncoded(): void {
    this._encoded = true;
  }
  /** Explicit discontinuity event between transactions, not a per-frame camera-movement heuristic.
   * @param reason Camera cut, content/light generation, or other actual signal discontinuity.
   * @returns No value; invalidates without allocating or resetting the noise sequence.
   * @throws Error If called while commands for the current role may be in flight in an open encoder.
   */
  invalidate(reason: string): void {
    if (this._start !== undefined) {
      throw new Error('Cloud history invalidation belongs between transactions.');
    }
    this._valid = false;
    this.resetReason = reason;
  }
  /** Settle using the real submit serial even when a post-submit observer threw.
   * @returns Whether a newly encoded cloud signal was accepted; repeated cleanup is inert.
   */
  settle(): boolean {
    if (this._start === undefined) {
      return false;
    }
    const accepted = this._encoded && !this._destroyed && this._owner.frameSubmissionSerial !== this._start;
    this._start = undefined;
    this._encoded = false;
    if (!accepted) {
      return false;
    }
    this._readIndex = this.writeIndex;
    this.previousCamera.copy(this.currentCamera);
    this._phase = (this._phase + 1) % CLOUD_TEMPORAL_PERIOD;
    this._valid = true;
    return true;
  }
  /** Retire owned parents through the existing encoder-safe Backend.
   * @returns No value; open transaction cleanup cannot revive this owner.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._valid = false;
    if (!this._owner.destroyed) {
      for (const texture of this._parents) {
        this._owner.releaseTextureResource(texture);
      }
    }
    this._parents.length = 0;
  }
  /**
   * @private Prepare a fixed color/front pair.
   * @returns Immutable target identities.
   */
  private _signal(label: string, width: number, height: number): CloudTemporalSignal {
    return Object.freeze({
      color: this._target(label + '.color', this.colorFormat, width, height),
      front: this._target(label + '.front', 'r32float', width, height),
    });
  }
  /**
   * @private Prepare one complete full history role; provenance rotates with its exact color/front pair.
   */
  private _frame(label: string): CloudTemporalFrame {
    return Object.freeze({
      ...this._signal(label, this.width, this.height),
      complete: this._target(label + '.complete', 'rg8unorm', this.width, this.height),
      moments: this._target(label + '.moments', 'rg32float', this.width, this.height),
    });
  }
  /**
   * @private Record parent before view creation so partial failure has a real owner.
   */
  private _target(label: string, format: GPUTextureFormat, width: number, height: number): TemporalTarget {
    const texture = this._owner.createTextureResource({
      label: 'Cloud temporal ' + label,
      size: { width, height },
      format,
      usage: 0x04 | 0x10 | 0x01,
    });
    this._parents.push(texture);
    return Object.freeze({
      width,
      height,
      format,
      sampleCount: 1,
      deviceGeneration: this._generation,
      texture,
      view: this._owner.createTextureView(texture),
    });
  }
}
