// Codex,2026-11-04: pooled imagery tile composite targets (frozen plan artifacts/migration/imageryCompositeTargets).
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { PreparedMipmaps, TextureMipmapGenerator } from '../../gpu/textures/TextureMipmapGenerator.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';
import type { BindGroupRecord } from '../../gpu/shaders/BindGroupCache.js';

/** One square composite render target (rgba8unorm raw sources,rgba16float linear/gamma-decoded sources) with everything derived from its texture: level-0 attachment, display binding and reusable mip passes. */
export interface ImageryCompositeTarget {
  readonly size: number;
  readonly format: ImageryCompositeFormat;
  readonly texture: GPUTexture;
  readonly bytes: number;
  readonly descriptor: GPURenderPassDescriptor;
  readonly binding: BindGroupRecord;
  readonly mips: PreparedMipmaps;
}

/** Raw UNORM imagery keeps 8-bit storage;decoded/linear imagery needs half floats to avoid banding. */
export type ImageryCompositeFormat = 'rgba8unorm' | 'rgba16float';

/** Cold pool counters;createdBySize is keyed by composite side length in texels. */
export interface ImageryCompositeTargetStatistics {
  readonly created: number;
  readonly reused: number;
  readonly evicted: number;
  readonly idle: number;
  readonly inUse: number;
  readonly createdBySize: Readonly<Record<number, number>>;
}

/** Idle targets kept for tile churn; above this the oldest idle targets are retired (about 90 targets of 256 texels). */
const freeBudgetBytes = 32 * 1024 * 1024;

/**
 * Size-bucketed pool of tile composite targets. A composite used to create its texture, views, display bind group and
 * one-shot mip bind groups for every tile and drop them on release; a returned target keeps all of them for the next tile.
 * Reuse needs no frame deferral: a target is only written by auxiliary texture work, which the backend refuses while a
 * Scene frame is open, so the new contents are queued after every frame that sampled the previous owner's contents.
 */
export class ImageryCompositeTargets {
  private readonly _free = new Map<string, ImageryCompositeTarget[]>();
  private _freeBytes = 0;
  private _created = 0;
  private _reused = 0;
  private _evicted = 0;
  private _retired = 0;
  private _destroyed = false;
  private readonly _createdBySize = new Map<number, number>();
  /**
   * @param _backend Sole GPU owner.
   * @param _mipmaps The owner's mip generator; targets hold reusable receipts from it.
   */
  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _mipmaps: TextureMipmapGenerator
  ) {}
  /**
   * @param size Power-of-two-friendly side from the composite sizing rule.
   * @param format Storage of this composite family.
   * @param layout Display bind group layout.
   * @param sampler Display sampler; both are owner-lifetime constants.
   * @returns An exclusive target until release.
   * @throws Native allocation/preparation failure or pool retirement.
   */
  async acquire(
    size: number,
    format: ImageryCompositeFormat,
    layout: BindGroupLayoutRecord,
    sampler: GPUSampler
  ): Promise<ImageryCompositeTarget> {
    const idle = this._free.get(format + size)?.pop();
    if (idle !== undefined) {
      this._freeBytes -= idle.bytes;
      this._reused++;
      return idle;
    }
    const backend = this._backend;
    const levels = 1 + Math.floor(Math.log2(size));
    let bytes = 0;
    for (let level = 0; level < levels; level++) {
      bytes += Math.max(size >> level, 1) ** 2 * (format === 'rgba16float' ? 8 : 4);
    }
    const texture = backend.createTextureResource({
      label: 'MapZeta imagery tile composite',
      size: { width: size, height: size },
      format,
      mipLevelCount: levels,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.COPY_SRC,
    });
    let binding: BindGroupRecord | undefined;
    let mips: PreparedMipmaps | undefined;
    try {
      const descriptor: GPURenderPassDescriptor = {
        colorAttachments: [
          {
            view: backend.getTextureMipView(texture, 0),
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      };
      const resources = backend.resources;
      binding = await backend.bindGroups.getOrCreate({
        layout,
        bindings: [
          { binding: 0, resource: resources.get(sampler) },
          { binding: 1, resource: resources.get(backend.createTextureView(texture)) },
        ],
      });
      mips = await this._mipmaps.prepare({ texture, reusable: true });
      if (this._destroyed) {
        throw new Error('Imagery composite targets retired during preparation.');
      }
      this._created++;
      this._createdBySize.set(size, (this._createdBySize.get(size) ?? 0) + 1);
      return { size, format, texture, bytes, descriptor, binding, mips };
    } catch (error) {
      if (mips !== undefined) {
        this._mipmaps.release(mips);
      }
      if (binding !== undefined) {
        backend.bindGroups.release(binding);
      }
      this._releaseTexture(texture);
      throw error;
    }
  }
  /**
   * @param target Acquired target, returned exactly once when its tile composite retires.
   * @returns No value.
   */
  release(target: ImageryCompositeTarget): void {
    if (this._destroyed) {
      return void this._retire(target);
    }
    const key = target.format + target.size;
    let list = this._free.get(key);
    if (list === undefined) {
      list = [];
      this._free.set(key, list);
    }
    list.push(target);
    this._freeBytes += target.bytes;
    while (this._freeBytes > freeBudgetBytes) {
      let oldest = list.length !== 0 ? list : undefined;
      if (oldest === undefined) {
        for (const other of this._free.values()) {
          if (other.length !== 0) {
            oldest = other;
            break;
          }
        }
      }
      const victim = oldest!.shift()!;
      this._freeBytes -= victim.bytes;
      this._evicted++;
      this._retire(victim);
    }
  }
  /**
   * @returns Cold diagnostics read at test boundaries: targets created (also per side length), reused, evicted by the idle budget, idle and in use.
   */
  get statistics(): ImageryCompositeTargetStatistics {
    let idle = 0;
    for (const list of this._free.values()) {
      idle += list.length;
    }
    return {
      created: this._created,
      reused: this._reused,
      evicted: this._evicted,
      idle,
      inUse: this._created - this._retired - idle,
      createdBySize: Object.fromEntries(this._createdBySize),
    };
  }
  /**
   * @returns No value; retires idle targets now and any target returned later.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const list of this._free.values()) {
      for (const target of list) {
        this._retire(target);
      }
    }
    this._free.clear();
    this._freeBytes = 0;
  }
  /**
   * @private Release the receipt (its mip bindings), display binding and texture (with its parent-owned views).
   */
  private _retire(target: ImageryCompositeTarget): void {
    this._retired++;
    this._mipmaps.release(target.mips);
    this._backend.bindGroups.release(target.binding);
    this._releaseTexture(target.texture);
  }
  /**
   * @private Device loss already retired every registered texture.
   */
  private _releaseTexture(texture: GPUTexture): void {
    if (!this._backend.destroyed && this._backend.hasTextureResource(texture)) {
      this._backend.releaseTextureResource(texture);
    }
  }
}
