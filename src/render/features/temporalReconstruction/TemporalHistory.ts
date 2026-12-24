// Adapted from SceneWebGPUTemporalHistory (Apache-2.0,CesiumJS Contributors).
// Source and original specifications: artifacts/migration/temporalHistory/reference/manifest.json.
import { Matrix4 } from '@cesium/core';
import type { FrameView, MainViewDepthConvention } from '../../pipeline/contracts/FrameView.js';

/** Existing Scene native allocation/retirement port; history owns neither a device nor a submission queue. */
export interface TemporalHistoryOwner {
  readonly deviceGeneration: number;
  readonly destroyed: boolean;
  readonly device: { readonly limits: { readonly maxTextureDimension2D: number } };
  /** Register one parent with the existing Scene resource owner. */
  createTextureResource(descriptor: GPUTextureDescriptor): GPUTexture;
  /** Create the single retained native view for this parent. */
  createTextureView(texture: GPUTexture): GPUTextureView;
  /** Retire through the current frame's native acceptance/discard boundary. */
  releaseTextureResource(texture: GPUTexture): void;
}
/** Immutable borrowed target. Its original history owner must remain alive through native use. */
export interface TemporalTarget {
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
  readonly sampleCount: 1;
  readonly deviceGeneration: number;
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
}
/** Fixed physical storage for one of two temporal roles. Role rotation never mutates target identities. */
export interface TemporalHistoryFrame {
  readonly color: TemporalTarget;
  /** Raw raster depth plus the glass-coverage tag for the corresponding accumulated color pixel. */
  readonly depth: TemporalTarget;
}
interface Targets {
  readonly motion: TemporalTarget;
  readonly surface: TemporalTarget;
  readonly frames: readonly [TemporalHistoryFrame, TemporalHistoryFrame];
}
// Standard WebGPU TEXTURE_BINDING | RENDER_ATTACHMENT | COPY_SRC bits; CPU-only ownership tests need no browser globals.
const targetUsage = 0x04 | 0x10 | 0x01;
let nextOwner = 0;

/** Fixed six-target storage and accepted-submit history for one temporal extent. Default-off Scene code does not instantiate it. */
export class TemporalHistory {
  readonly id = ++nextOwner;
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
  readonly previousView = new Matrix4();
  readonly previousProjection = new Matrix4();
  readonly previousRelativeViewProjection = new Matrix4();
  readonly previousCameraHigh = new Float64Array(4);
  readonly previousCameraLow = new Float64Array(4);
  readonly previousJitter = new Float64Array(2);
  readonly currentView = new Matrix4();
  readonly currentProjection = new Matrix4();
  readonly currentRelativeViewProjection = new Matrix4();
  readonly currentCameraHigh = new Float64Array(4);
  readonly currentCameraLow = new Float64Array(4);
  readonly currentJitter = new Float64Array(2);
  previousNear = 1;
  previousFar = 0;
  previousTimestamp: number | undefined;
  previousExposureEV100 = 15;
  currentNear = 1;
  currentFar = 0;
  currentTimestamp: number | undefined;
  currentExposureEV100 = 15;
  /** Whether this frame has a draw that can tag the motion and color-history inputs. */
  currentHasTranslucency = false;
  /** Same unjittered view and projection as the last accepted frame. */
  stationary = false;
  /** Retained with the accepted role so a removed transparent layer still invalidates its previous colors. */
  previousHasTranslucency = false;
  private readonly _generation: number;
  private readonly _parents: GPUTexture[] = [];
  private _targets: Targets | undefined;
  private _readIndex: 0 | 1 = 0;
  private _valid = false;
  private _serial = 0;
  private _resetGeneration = 0;
  private _resetReason = 'first-frame';
  private _convention: MainViewDepthConvention | undefined;
  private _active = false;
  private _destroyed = false;

  /** Allocate all six original-format targets before the owner can be published.
   * @param _owner Actual Scene Backend with encoder-safe parent retirement.
   * @param extent Physical width/height,admitted at this allocation boundary.
   * @throws RangeError for unsupported dimensions,or the actual native allocation/view error after partial rollback.
   */
  constructor(
    private readonly _owner: TemporalHistoryOwner,
    extent: { readonly width: number; readonly height: number }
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
      throw new RangeError('Temporal history dimensions exceed device limits.');
    }
    if (_owner.destroyed) {
      throw new Error('Temporal history owner is retired.');
    }
    this.width = width;
    this.height = height;
    this.byteLength = width * height * 52;
    this._generation = _owner.deviceGeneration;
    try {
      const motion = this._target('motion', 'rg16float');
      const surface = this._target('surface', 'rg32float');
      const first = Object.freeze({
        color: this._target('color.0', 'rgba32float'),
        depth: this._target('depth.0', 'r32float'),
      });
      const second = Object.freeze({
        color: this._target('color.1', 'rgba32float'),
        depth: this._target('depth.1', 'r32float'),
      });
      this._targets = Object.freeze({ motion, surface, frames: Object.freeze([first, second] as const) });
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  /** UV motion or the translucent-coverage marker defined by the temporal signal encoding. */
  get motion(): TemporalTarget {
    return this._targets!.motion;
  }
  /** Surface.x is raw raster depth,including covered finite-orthographic0;y is rigid previous0..1,terrain2,covered-invalid-1,background-2. */
  get surface(): TemporalTarget {
    return this._targets!.surface;
  }
  /** Same two immutable physical frame records throughout this extent's lifetime. */
  get frames(): readonly [TemporalHistoryFrame, TemporalHistoryFrame] {
    return this._targets!.frames;
  }
  /** Last accepted read role; the other role is this transaction's write destination. */
  get readIndex(): 0 | 1 {
    return this._readIndex;
  }
  /** Whether the previous color/depth and numeric parameters describe an accepted usable frame. */
  get valid(): boolean {
    return this._valid;
  }
  /** Accepted history transactions,not rAFs or GPU-completion callbacks. */
  get serial(): number {
    return this._serial;
  }
  /** Actual invalidation epoch without target allocation. */
  get generation(): number {
    return this._resetGeneration;
  }
  /** Last explicit discontinuity,used by real configuration/camera/extent owners. */
  get resetReason(): string {
    return this._resetReason;
  }
  /** Active depth convention from the last begun temporal frame, if any. */
  get depthConvention(): MainViewDepthConvention | undefined {
    return this._convention;
  }

  /** Capture only current numeric inputs that truly feed this encoder; never retain the mutable Camera frame loan.
   * @param view Current unjittered actual Camera containers.
   * @param jitter Current normalized top-left UV offset,already selected by the temporal owner.
   * @param timestamp Monotonic frame time in milliseconds.
   * @param exposureEV100 Physical Scene exposure used for this frame's radiance interpretation.
   * @param near Prepared current render near distance in metres.
   * @param far Prepared finite render far distance,or undefined for infinite-perspective Reverse-Z.
   * @returns No value; targets/read role/previous parameters are unchanged until settlement.
   * @throws Error for overlapping or retired native ownership; numeric input was admitted by its existing owner.
   */
  beginFrame(
    view: FrameView,
    jitter: Float64Array,
    timestamp: number,
    exposureEV100: number,
    near: number,
    far: number | undefined
  ): void {
    // These mutable ownership facts can change after preparation. No stable dimensions/configuration are rechecked here.
    if (this._destroyed || this._owner.destroyed || this._owner.deviceGeneration !== this._generation) {
      throw new Error('Temporal history owner is retired.');
    }
    if (this._active) {
      throw new Error('Temporal history transaction is already active.');
    }
    if (this._convention !== undefined && this._convention !== view.depthConvention) {
      this.invalidate('projection-kind');
    }
    this._convention = view.depthConvention;
    Matrix4.clone(view.viewMatrix, this.currentView);
    Matrix4.clone(view.projection, this.currentProjection);
    Matrix4.clone(view.relativeViewProjection, this.currentRelativeViewProjection);
    // Keep the Camera's actual split coordinates. Inverting viewMatrix can perturb an unchanged ECEF position.
    for (let axis = 0; axis < 3; axis++) {
      this.currentCameraHigh[axis] = view.positionHigh[axis]!;
      this.currentCameraLow[axis] = view.positionLow[axis]!;
    }
    this.currentJitter.set(jitter);
    this.currentNear = near;
    this.currentFar = far ?? 0;
    this.currentTimestamp = timestamp;
    this.currentExposureEV100 = exposureEV100;
    this.stationary =
      this._valid &&
      Matrix4.equals(this.currentView, this.previousView) &&
      Matrix4.equals(this.currentProjection, this.previousProjection);
    this.currentHasTranslucency = false;
    this._active = true;
  }
  /**
   * @param reason Actual camera/configuration/extent discontinuity.
   * @returns No value; discards history validity without changing physical storage.
   */
  invalidate(reason: string): void {
    this._valid = false;
    this.stationary = false;
    this._resetGeneration++;
    this._resetReason = reason;
  }
  /** Publish only an encoder accepted at the existing native queue.submit boundary.
   * @param submitted Actual Backend submission serial advancement,including failure after native acceptance.
   * @returns No value; discard preserves role and all previous numeric parameters.
   * @throws Error for unmatched/double settlement.
   */
  settleFrame(submitted: boolean): void {
    if (!this._active) {
      throw new Error('No temporal history transaction to settle.');
    }
    this._active = false;
    // A retired owner can still receive its open transaction's final callback; it must not revive released history.
    if (!submitted || this._destroyed) {
      return;
    }
    this._readIndex = this._readIndex === 0 ? 1 : 0;
    this.previousHasTranslucency = this.currentHasTranslucency;
    Matrix4.clone(this.currentView, this.previousView);
    Matrix4.clone(this.currentProjection, this.previousProjection);
    Matrix4.clone(this.currentRelativeViewProjection, this.previousRelativeViewProjection);
    this.previousCameraHigh.set(this.currentCameraHigh);
    this.previousCameraLow.set(this.currentCameraLow);
    this.previousJitter.set(this.currentJitter);
    this.previousNear = this.currentNear;
    this.previousFar = this.currentFar;
    this.previousTimestamp = this.currentTimestamp;
    this.previousExposureEV100 = this.currentExposureEV100;
    this._valid = true;
    this._serial++;
  }
  /**
   * @returns No value; drop owned reader/view references and retire parents through the original encoder-safe Backend,including partial preparation.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._valid = false;
    this._targets = undefined;
    if (!this._owner.destroyed) {
      for (const texture of this._parents) {
        this._owner.releaseTextureResource(texture);
      }
    }
    this._parents.length = 0;
  }
  /**
   * @private Create a complete native target once; record the parent before createView so a view failure rolls it back.
   */
  private _target(name: string, format: GPUTextureFormat): TemporalTarget {
    const texture = this._owner.createTextureResource({
      label: `Scene TAA ${this.id}.${name}`,
      size: { width: this.width, height: this.height },
      format,
      sampleCount: 1,
      usage: targetUsage,
    });
    this._parents.push(texture);
    const view = this._owner.createTextureView(texture);
    return Object.freeze({
      width: this.width,
      height: this.height,
      format,
      sampleCount: 1,
      deviceGeneration: this._generation,
      texture,
      view,
    });
  }
}
