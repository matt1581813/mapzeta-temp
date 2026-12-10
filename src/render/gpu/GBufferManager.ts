import { RenderAttachmentLayout } from './RenderAttachmentLayout.js';
import type { RenderAttachmentLimits } from './RenderAttachmentLayout.js';

/** One actual Backend owns device lifetime, native allocation/views and encoder-safe retirement. */
export interface GBufferOwner {
  readonly deviceGeneration: number;
  readonly destroyed: boolean;
  readonly device: { readonly limits: RenderAttachmentLimits & { readonly maxTextureDimension2D: number } };
  /** Allocate and register a native parent on this same device. */
  createTextureResource(descriptor: GPUTextureDescriptor): GPUTexture;
  /** Create one native view of this registered parent; the manager retains it across frames. */
  createTextureView(texture: GPUTexture): GPUTextureView;
  /** Retire a parent; native destruction waits for any active encoder to settle. */
  releaseTextureResource(texture: GPUTexture): void;
}

/** Borrowed native target; the snapshot's manager owns its parent lifetime. */
export interface GBufferTexture {
  readonly id: string;
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly format: GPUTextureFormat;
}
/** Logical pass identity, deliberately containing no native GPU objects. */
export interface GBufferResource {
  readonly id: string;
  readonly resourceType: 'texture';
  readonly lifetime: 'persistent';
  readonly importedBinding: {
    readonly owner: 'backend';
    readonly name: 'registeredTexture';
    readonly resourceId: string;
    readonly viewKey: 'default';
    readonly generation: number;
    readonly deviceGeneration: number;
  };
}
/** Prepared/publication token for five color outputs and Reverse-Z depth; no per-frame construction. */
export interface GBufferSnapshot {
  readonly width: number;
  readonly height: number;
  readonly generation: number;
  readonly deviceGeneration: number;
  readonly byteLength: number;
  readonly layout: RenderAttachmentLayout;
  readonly textures: readonly GBufferTexture[];
  readonly resources: readonly GBufferResource[];
  readonly attachments: {
    readonly colors: readonly GPURenderPassColorAttachment[];
    readonly depthStencil: GPURenderPassDepthStencilAttachment;
  };
  readonly renderPass: GPURenderPassDescriptor;
}

// Fixed accepted layout: base/AO, octahedral normal, material, emissive, required motion; depth is separate.
const colorFormats: readonly GPUTextureFormat[] = Object.freeze([
  'rgba8unorm-srgb',
  'rg16float',
  'rgba8unorm',
  'rgba16float',
  'rg16float',
]);
// WebGPU's standard immutable usage bits. This resource descriptor is also prepared in CPU-only unit tests.
const textureUsage = { COPY_SRC: 0x01, TEXTURE_BINDING: 0x04, RENDER_ATTACHMENT: 0x10 } as const;
let nextOwner = 0;

/** Atomic six-texture target ownership, adapted from the accepted WebGPUSceneGBufferTarget. Never submits work. */
export class GBufferManager {
  readonly layout: RenderAttachmentLayout;
  private readonly _owner: GBufferOwner;
  private readonly _deviceGeneration: number;
  private readonly _id = ++nextOwner;
  private _generation = 0;
  private _current: GBufferSnapshot | undefined;
  private _pending: GBufferSnapshot | undefined;
  private _destroyed = false;

  /**
   * Capture the Scene's existing GPU owner and validate the five-target layout without allocating textures.
   * @param owner Actual Backend with granted limits and encoder-safe native texture retirement.
   * @throws RangeError if this device cannot support all five mandatory color outputs.
   */
  constructor(owner: GBufferOwner) {
    this._owner = owner;
    this._deviceGeneration = owner.deviceGeneration;
    this.layout = new RenderAttachmentLayout(colorFormats, owner.device.limits);
  }

  /** Borrow the currently published complete target set. */
  get snapshot(): GBufferSnapshot | undefined {
    return this._current;
  }
  /** Borrow the complete candidate awaiting publication. */
  get prepared(): GBufferSnapshot | undefined {
    return this._pending;
  }

  /**
   * Prepare a complete single-sample set before changing any publication token.
   * @param extent Physical internal width/height, admitted once at this allocation boundary.
   * @returns Current/pending stable set for an equal extent, or a new complete candidate.
   * @throws Error or RangeError for stale ownership, unsupported extent or failed allocation/view creation; current stays intact.
   */
  prepare({ width, height }: { readonly width: number; readonly height: number }): GBufferSnapshot {
    this._assertAlive();
    const maximum = this._owner.device.limits.maxTextureDimension2D;
    if (
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      width < 1 ||
      height < 1 ||
      width > maximum ||
      height > maximum
    ) {
      throw new RangeError('GBuffer dimensions exceed device limits.');
    }
    if (this._current?.width === width && this._current.height === height) {
      this.discardPrepared();
      return this._current;
    }
    if (this._pending?.width === width && this._pending.height === height) {
      return this._pending;
    }
    const textures: GBufferTexture[] = [];
    const parents: { texture: GPUTexture }[] = [];
    const resources: GBufferResource[] = [];
    const colors: GPURenderPassColorAttachment[] = [];
    const generation = ++this._generation;
    let depthStencil: GPURenderPassDepthStencilAttachment | undefined;
    try {
      for (let index = 0; index < 6; index++) {
        const format: GPUTextureFormat = index < 5 ? colorFormats[index]! : 'depth32float';
        const id = `gbuffer.${this._id}.${generation}.${index}`;
        const texture = this._owner.createTextureResource({
          label: id,
          size: { width, height },
          format,
          sampleCount: 1,
          usage: textureUsage.COPY_SRC | textureUsage.TEXTURE_BINDING | textureUsage.RENDER_ATTACHMENT,
        });
        // A failed createView still leaves a parent to retire during this preparation rollback.
        parents.push({ texture });
        const view = this._owner.createTextureView(texture);
        textures.push(Object.freeze({ id, texture, view, format }));
        resources.push(
          Object.freeze({
            id,
            resourceType: 'texture',
            lifetime: 'persistent',
            importedBinding: Object.freeze({
              owner: 'backend',
              name: 'registeredTexture',
              resourceId: id,
              viewKey: 'default',
              generation: 1,
              deviceGeneration: this._deviceGeneration,
            }),
          })
        );
        if (index < 5) {
          colors.push(
            Object.freeze({
              view,
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: Object.freeze({ r: 0, g: 0, b: 0, a: index === 0 ? 1 : 0 }),
            })
          );
        } else {
          depthStencil = Object.freeze({
            view,
            depthClearValue: 0,
            depthLoadOp: 'clear',
            depthStoreOp: 'store',
          });
        }
      }
    } catch (error) {
      this._releaseTextures(parents);
      throw error;
    }
    const attachments = Object.freeze({ colors: Object.freeze(colors), depthStencil: depthStencil! });
    // WebGPU's TS descriptor declares a mutable array, but native encoding only reads it;
    // retain the same frozen allocation through its original array type, without cloning per pass.
    const candidate: GBufferSnapshot = Object.freeze({
      width,
      height,
      generation,
      deviceGeneration: this._deviceGeneration,
      byteLength: width * height * 28,
      layout: this.layout,
      textures: Object.freeze(textures),
      resources: Object.freeze(resources),
      attachments,
      renderPass: Object.freeze({
        label: 'GBuffer material/motion',
        colorAttachments: colors,
        depthStencilAttachment: attachments.depthStencil,
      }),
    });
    this.discardPrepared();
    this._pending = candidate;
    return candidate;
  }

  /**
   * Publish the exact candidate at a legal frame boundary and retire the former parents through their owner.
   * @param candidate Current prepared token, or the already published token for an unchanged result.
   * @returns Whether a different complete set was published.
   * @throws Error for a foreign/obsolete token or stale device/manager.
   */
  publish(candidate: GBufferSnapshot): boolean {
    this._assertAlive();
    if (candidate !== undefined && candidate === this._current) {
      return false;
    }
    if (candidate === undefined || candidate !== this._pending) {
      throw new Error('GBuffer publication requires the current prepared token.');
    }
    const previous = this._current;
    this._current = candidate;
    this._pending = undefined;
    if (previous !== undefined) {
      this._releaseTextures(previous.textures);
    }
    return true;
  }

  /** Cancel only the unpublished candidate; current remains usable.
   * @returns No value.
   * @throws Error from actual parent retirement.
   */
  discardPrepared(): void {
    const pending = this._pending;
    this._pending = undefined;
    if (pending !== undefined) {
      this._releaseTextures(pending.textures);
    }
  }

  /**
   * @returns Whether this manager has released its own publication tokens.
   */
  isDestroyed(): boolean {
    return this._destroyed;
  }

  /** Retire owned parents once; borrowed SceneColor and the device remain owned elsewhere.
   * @returns No value.
   * @throws Error from actual native retirement.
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
      this._releaseTextures(current.textures);
    }
  }

  /**
   * @private Retire owned parents through the same Backend; an already destroyed owner released all of them.
   */
  private _releaseTextures(textures: readonly { readonly texture: GPUTexture }[]): void {
    if (!this._owner.destroyed) {
      for (const entry of textures) {
        this._owner.releaseTextureResource(entry.texture);
      }
    }
  }

  /**
   * @private Actual device/manager lifetime gate at prepare/publication boundaries, never a draw-loop parameter scan.
   */
  private _assertAlive(): void {
    if (this._destroyed || this._owner.destroyed || this._owner.deviceGeneration !== this._deviceGeneration) {
      throw new Error('GBuffer manager or device is no longer alive.');
    }
  }
}
