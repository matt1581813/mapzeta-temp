// Celestial color ownership/accepted-clear ledger adapted from accepted Cesium (Apache-2.0).
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import { SceneColorTarget } from '../../../gpu/SceneColorTarget.js';
import type { SceneColorSnapshot } from '../../../gpu/SceneColorTarget.js';
import type { SceneDepthSnapshot } from '../../../pipeline/contracts/SceneDepth.js';
import type { CelestialEnvironment } from './CelestialEnvironment.js';
import type { CelestialTarget } from './CelestialBodyResources.js';
/** Borrowed actual layer identities; a transmitted pair and raw targets share the same fixed composite input contract. */
export interface CelestialLayers {
  readonly layout: number;
  readonly sun: SceneColorSnapshot | undefined;
  readonly moon: SceneColorSnapshot | undefined;
}

/** Dimension-dependent solar/lunar layers. Only actual submitted clears authorize reuse of known transparent content. */
export class CelestialTargets implements CelestialLayers {
  readonly sun: SceneColorSnapshot | undefined;
  readonly moon: SceneColorSnapshot | undefined;
  private _sunOwner: SceneColorTarget | undefined;
  private _moonOwner: SceneColorTarget | undefined;
  private readonly _sunDraw: CelestialTarget | undefined;
  private readonly _moonDraw: CelestialTarget | undefined;
  private readonly _sunClear: GPURenderPassDescriptor | undefined;
  private readonly _moonClear: GPURenderPassDescriptor | undefined;
  private _sunCleared = false;
  private _moonCleared = false;
  private _frameSun: boolean | undefined;
  private _frameMoon: boolean | undefined;
  /**
   * @param backend Existing native owner.
   * @param layout Captured instance bitmask, independent of show/readiness.
   * @param width Actual target width.
   * @param height Actual target height.
   * @param depth Matching shared Scene depth, borrowed until this whole record retires.
   */
  constructor(
    backend: WebGPUBackend,
    readonly layout: number,
    width: number,
    height: number,
    depth: SceneDepthSnapshot | undefined
  ) {
    try {
      // An absent body pair owns no depth. Actual Sun/Moon records are prepared only after their caller acquired the matching Scene depth.
      if ((layout & 1) !== 0) {
        this._sunOwner = new SceneColorTarget(backend);
        this.sun = this._sunOwner.prepare({ width, height, format: 'rgba16float' });
        this._sunOwner.publish(this.sun);
        this._sunDraw = { colorView: this.sun.view, depthView: depth!.view, clearBeforeDraw: true };
        this._sunClear = _clear('Clear solar layer', this.sun.view, depth!.view);
      }
      if ((layout & 2) !== 0) {
        this._moonOwner = new SceneColorTarget(backend);
        this.moon = this._moonOwner.prepare({ width, height, format: 'rgba16float' });
        this._moonOwner.publish(this.moon);
        this._moonDraw = { colorView: this.moon.view, depthView: depth!.view, clearBeforeDraw: true };
        this._moonClear = _clear('Clear lunar layer', this.moon.view, depth!.view);
      }
    } catch (error) {
      this.destroy();
      throw error;
    }
  }
  /**
   * @returns Accepted transparent-black knowledge for this exact solar storage identity.
   */
  get sunCleared(): boolean {
    return this._sunCleared;
  }
  /**
   * @returns Accepted transparent-black knowledge for this exact lunar storage identity.
   */
  get moonCleared(): boolean {
    return this._moonCleared;
  }
  /**
   * @returns True only after this frame's body step proves the solar layer transparent black; an absent layer is transparent by contract.
   */
  get frameSunEmpty(): boolean {
    return this.sun === undefined || (this._frameSun ?? this._sunCleared);
  }
  /**
   * @returns True only after this frame's body step proves the lunar layer transparent black; an absent layer is transparent by contract.
   */
  get frameMoonEmpty(): boolean {
    return this.moon === undefined || (this._frameMoon ?? this._moonCleared);
  }
  /**
   * @returns True only after this frame's body step proves every present raw layer transparent black; absent layers are transparent by contract.
   */
  get frameEmpty(): boolean {
    return this.frameSunEmpty && this.frameMoonEmpty;
  }
  /**
   * @returns No value; a new transaction cannot inherit the previous transaction's unsubmitted intentions.
   */
  beginFrame(): void {
    this._frameSun = undefined;
    this._frameMoon = undefined;
  }
  /** Draw visible prepared disks or clear an absent/culled disk exactly once, preserving shared Scene depth.
   * @param encoder Backend's original active encoder.
   * @param bodies Actual current ready body programs and conservative view classification.
   * @returns No value; body draws fold transparent clear into the same physical disk pass.
   */
  encode(encoder: GPUCommandEncoder, bodies: CelestialEnvironment): void {
    if (this._sunDraw !== undefined) {
      const sun = bodies.sunDraw;
      if (sun !== undefined) {
        sun.program.encode(encoder, this._sunDraw, sun.binding);
        this._frameSun = false;
      } else if (!this._sunCleared) {
        encoder.beginRenderPass(this._sunClear!).end();
        this._frameSun = true;
      }
    }
    if (this._moonDraw !== undefined) {
      const moon = bodies.moonDraw;
      if (moon !== undefined) {
        moon.program.encode(encoder, this._moonDraw, moon.binding);
        this._frameMoon = false;
      } else if (!this._moonCleared) {
        encoder.beginRenderPass(this._moonClear!).end();
        this._frameMoon = true;
      }
    }
  }
  /**
   * @param accepted Original Backend serial proves actual queue acceptance, including observer failure after submit.
   * @returns No value; discarded/partially encoded work never changes known contents.
   */
  endFrame(accepted: boolean): void {
    if (accepted) {
      if (this._frameSun !== undefined) {
        this._sunCleared = this._frameSun;
      }
      if (this._frameMoon !== undefined) {
        this._moonCleared = this._frameMoon;
      }
    }
    this._frameSun = undefined;
    this._frameMoon = undefined;
  }
  /**
   * @returns No value; complete/partial storage retires through the Backend's existing active-frame boundary.
   */
  destroy(): void {
    this._sunOwner?.destroy();
    this._moonOwner?.destroy();
    this._sunOwner = undefined;
    this._moonOwner = undefined;
  }
}
/**
 * @private Retain one clear descriptor per actual storage; read-only depth preserves occluders without a second depth write.
 */
function _clear(label: string, view: GPUTextureView, depthView: GPUTextureView): GPURenderPassDescriptor {
  return {
    label,
    colorAttachments: [{ view, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }],
    depthStencilAttachment: { view: depthView, depthReadOnly: true },
  };
}
