/** Explicit stored color representations; sRGB decoding/encoding belongs to real consumers, not an implicit target conversion. */
export type SceneColorFormat = 'rgba16float' | 'rgba32float' | 'rgba8unorm' | 'bgra8unorm';
export interface SceneColorOptions {
  readonly width: number;
  readonly height: number;
  readonly sampleCount?: number;
  readonly format?: SceneColorFormat;
}
/** The same Scene Backend owns registration, views and encoder-safe physical retirement. */
export interface SceneColorOwner {
  readonly deviceGeneration: number;
  readonly destroyed: boolean;
  readonly device: { readonly limits: { readonly maxTextureDimension2D: number } };
  createTextureResource(descriptor: GPUTextureDescriptor): GPUTexture;
  createTextureView(texture: GPUTexture): GPUTextureView;
  releaseTextureResource(texture: GPUTexture): void;
}
/** Borrowed complete target. The manager owns color only; Scene depth and GPU submission stay with their original owners. */
export interface SceneColorSnapshot {
  readonly width: number;
  readonly height: number;
  readonly sampleCount: 1;
  readonly format: SceneColorFormat;
  readonly generation: number;
  readonly deviceGeneration: number;
  readonly byteLength: number;
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly renderPass: GPURenderPassDescriptor;
}
const formats = new Set<SceneColorFormat>(['rgba16float', 'rgba32float', 'rgba8unorm', 'bgra8unorm']);
// Standard WebGPU usage bits, also usable by CPU-only ownership specs without a browser GPU global.
const colorUsage = { TEXTURE_BINDING: 0x04, RENDER_ATTACHMENT: 0x10, COPY_SRC: 0x01 } as const;
let nextOwner = 0;

/** Atomic color storage adapted from the accepted WebGPUSceneColorTarget, with publication separated from actual dependent preparation. */
export class SceneColorTarget {
  private readonly _deviceGeneration: number;
  private readonly _id = ++nextOwner;
  private _generation = 0;
  private _current: SceneColorSnapshot | undefined;
  private _pending: SceneColorSnapshot | undefined;
  private _destroyed = false;
  /**
   * @param owner Actual Scene GPU owner, retained without allocating a texture.
   */
  constructor(private readonly _owner: SceneColorOwner) {
    this._deviceGeneration = _owner.deviceGeneration;
  }
  /** Actual published complete color storage, borrowed until replacement/retirement. */
  get snapshot(): SceneColorSnapshot | undefined {
    return this._current;
  }
  /** Complete unpublished storage; dependent display/atmosphere preparation may still fail independently. */
  get prepared(): SceneColorSnapshot | undefined {
    return this._pending;
  }
  /** Prepare color storage at its creation boundary, preserving current and pending storage on allocation failure.
   * @param options Physical width/height, sampleCount=1 and explicit format (default rgba16float).
   * @returns The same current/pending snapshot for an unchanged request, or a complete new candidate.
   * @throws RangeError/TypeError for invalid extent/sample/format, or the actual native allocation/view error. Never call this for stable frame polling.
   */
  prepare({ width, height, sampleCount = 1, format = 'rgba16float' }: SceneColorOptions): SceneColorSnapshot {
    this._active();
    if (!formats.has(format)) {
      throw new TypeError('Unsupported Scene color storage format.');
    }
    const maximum = this._owner.device.limits.maxTextureDimension2D;
    if (
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      width < 1 ||
      height < 1 ||
      width > maximum ||
      height > maximum ||
      sampleCount !== 1
    ) {
      throw new RangeError('Scene color requires legal dimensions and sampleCount 1.');
    }
    if (
      this._current?.width === width &&
      this._current.height === height &&
      this._current.format === format
    ) {
      this.discardPrepared();
      return this._current;
    }
    if (
      this._pending?.width === width &&
      this._pending.height === height &&
      this._pending.format === format
    ) {
      return this._pending;
    }
    const generation = ++this._generation;
    const texture = this._owner.createTextureResource({
      label: `scene.color.${this._id}.${generation}`,
      size: { width, height },
      format,
      sampleCount: 1,
      usage: colorUsage.TEXTURE_BINDING | colorUsage.RENDER_ATTACHMENT | colorUsage.COPY_SRC,
    });
    let candidate: SceneColorSnapshot;
    try {
      const view = this._owner.createTextureView(texture);
      const colors: GPURenderPassColorAttachment[] = [
        Object.freeze({
          view,
          clearValue: Object.freeze({ r: 0, g: 0, b: 0, a: 0 }),
          loadOp: 'clear',
          storeOp: 'store',
        }),
      ];
      Object.freeze(colors);
      candidate = Object.freeze({
        width,
        height,
        sampleCount: 1,
        format,
        generation,
        deviceGeneration: this._deviceGeneration,
        byteLength: width * height * (format === 'rgba32float' ? 16 : format === 'rgba16float' ? 8 : 4),
        texture,
        view,
        renderPass: Object.freeze({ label: 'Scene color storage', colorAttachments: colors }),
      });
    } catch (error) {
      this._owner.releaseTextureResource(texture);
      throw error;
    }
    this.discardPrepared();
    this._pending = candidate;
    return candidate;
  }
  /** Publish one complete candidate at the caller's legal resource boundary.
   * @param candidate Current prepared identity, or the already published identity for unchanged state.
   * @returns True only for actual replacement; no GPU work is submitted here.
   * @throws Error for stale device/manager or foreign/obsolete publication token.
   */
  publish(candidate: SceneColorSnapshot): boolean {
    this._active();
    if (candidate === this._current) {
      return false;
    }
    if (candidate !== this._pending) {
      throw new Error('Scene color publication requires the current prepared token.');
    }
    const previous = this._current;
    this._current = candidate;
    this._pending = undefined;
    if (previous !== undefined) {
      this._release(previous);
    }
    return true;
  }
  /** Cancel unpublished storage only; a live current target remains usable.
   * @returns No value.
   */
  discardPrepared(): void {
    const pending = this._pending;
    this._pending = undefined;
    if (pending !== undefined) {
      this._release(pending);
    }
  }
  /** Release this owner once without touching borrowed depth or the shared device.
   * @returns No value.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this.discardPrepared();
    const current = this._current;
    this._current = undefined;
    if (current !== undefined) {
      this._release(current);
    }
  }
  /**
   * @private Actual device/manager transitions gate creation/publication, never ordinary frame encoding.
   */
  private _active(): void {
    if (this._destroyed || this._owner.destroyed || this._owner.deviceGeneration !== this._deviceGeneration) {
      throw new Error('Scene color target is destroyed or stale.');
    }
  }
  /**
   * @private An already destroyed Backend has physically released all its registered parents.
   */
  private _release(snapshot: SceneColorSnapshot): void {
    if (!this._owner.destroyed) {
      this._owner.releaseTextureResource(snapshot.texture);
    }
  }
}
