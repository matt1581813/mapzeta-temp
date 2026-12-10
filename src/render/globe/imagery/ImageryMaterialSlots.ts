// Codex,2026-11-04: shared imagery batch material storage (frozen plan artifacts/migration/imageryMaterialSlab).
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';

/** One batch's material range inside a shared uniform slab; bound through the material group's dynamic offset. */
export interface ImageryMaterialSlot {
  readonly buffer: GPUBuffer;
  readonly offset: number;
  readonly offsets: readonly number[];
  readonly byteLength: number;
}
interface Slab {
  readonly buffer: GPUBuffer;
  readonly free: number[];
  used: number;
}
interface Retiring {
  readonly slab: Slab;
  readonly offset: number;
  readonly serial: number;
}
interface SizeClass {
  readonly stride: number;
  readonly slotsPerSlab: number;
  readonly slabs: Slab[];
  readonly retiring: Retiring[];
}

/** Bytes per slab; batches of one capacity share it so tiles on the same texture banks share one bind group. */
const slabBytes = 262144;

/**
 * Per-capacity slab allocator for imagery batch materials. A tile batch used to create its own small uniform buffer
 * and therefore its own bind group; slots let all batches of one capacity on the same banks reuse one bind group.
 * Writes go through queue.writeBuffer, which is ordered after earlier submissions, so a slot released while no
 * encoder is open is rewritable at once. A slot released while the texture frame is open may still be referenced by
 * that encoder, so it becomes free only after that frame settles.
 */
export class ImageryMaterialSlots {
  private readonly _classes = new Map<number, SizeClass>();
  private readonly _slabs = new Map<GPUBuffer, Slab>();
  private readonly _alignment: number;
  /**
   * @param _backend Sole GPU owner; slabs are its registered buffers.
   */
  constructor(private readonly _backend: WebGPUBackend) {
    this._alignment = _backend.device.limits.minUniformBufferOffsetAlignment;
  }
  /**
   * @param byteLength Batch layout bytes (one capacity class).
   * @returns An exclusive slot until release.
   * @throws Native buffer allocation failure.
   */
  acquire(byteLength: number): ImageryMaterialSlot {
    const size = this._class(byteLength);
    this._drain(size);
    let slab: Slab | undefined;
    for (const candidate of size.slabs) {
      if (candidate.free.length !== 0) {
        slab = candidate;
        break;
      }
    }
    if (slab === undefined) {
      const buffer = this._backend.createBufferResource({
        label: 'MapZeta imagery material slab',
        size: size.stride * size.slotsPerSlab,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const free: number[] = [];
      for (let index = size.slotsPerSlab - 1; index >= 0; index--) {
        free.push(index * size.stride);
      }
      slab = { buffer, free, used: 0 };
      size.slabs.push(slab);
      this._slabs.set(buffer, slab);
    }
    const offset = slab.free.pop()!;
    slab.used++;
    return { buffer: slab.buffer, offset, offsets: Object.freeze([offset]), byteLength };
  }
  /**
   * @param slot Acquired slot, released exactly once by its batch owner.
   * @returns No value.
   */
  release(slot: ImageryMaterialSlot): void {
    const size = this._classes.get(slot.byteLength)!;
    const slab = this._slabs.get(slot.buffer)!;
    if (this._backend.textureFrameActive) {
      size.retiring.push({ slab, offset: slot.offset, serial: this._backend.textureFrameSerial });
    } else {
      this._drain(size);
      this._free(size, slab, slot.offset);
    }
  }
  /**
   * @returns Native slab count, for cold diagnostics and tests.
   */
  get slabCount(): number {
    return this._slabs.size;
  }
  /**
   * @returns No value; retires every slab. Batch owners must have released their bind groups.
   */
  destroy(): void {
    for (const buffer of this._slabs.keys()) {
      if (!this._backend.destroyed) {
        this._backend.releaseBufferResource(buffer);
      }
    }
    this._slabs.clear();
    this._classes.clear();
  }
  /**
   * @private Stride is the layout size rounded to the device dynamic-offset alignment.
   */
  private _class(byteLength: number): SizeClass {
    let size = this._classes.get(byteLength);
    if (size === undefined) {
      const stride = Math.ceil(byteLength / this._alignment) * this._alignment;
      size = { stride, slotsPerSlab: Math.max(1, Math.floor(slabBytes / stride)), slabs: [], retiring: [] };
      this._classes.set(byteLength, size);
    }
    return size;
  }
  /**
   * @private Free slots whose open-frame reference has settled.
   */
  private _drain(size: SizeClass): void {
    if (size.retiring.length === 0 || this._backend.textureFrameActive) {
      return;
    }
    const settled = this._backend.textureFrameSerial;
    let kept = 0;
    for (const item of size.retiring) {
      if (item.serial < settled) {
        this._free(size, item.slab, item.offset);
      } else {
        size.retiring[kept++] = item;
      }
    }
    size.retiring.length = kept;
  }
  /**
   * @private Keep one empty slab per class to absorb tile churn; release further empty slabs (bind groups on them are invalidated by the backend).
   */
  private _free(size: SizeClass, slab: Slab, offset: number): void {
    slab.free.push(offset);
    slab.used--;
    if (slab.used !== 0 || size.slabs.length === 1) {
      return;
    }
    for (const other of size.slabs) {
      if (other !== slab && other.used === 0) {
        return void this._retireSlab(size, slab);
      }
    }
  }
  /**
   * @private A slab can hold retiring slots only while used>0, so a fully free slab has none pending.
   */
  private _retireSlab(size: SizeClass, slab: Slab): void {
    size.slabs.splice(size.slabs.indexOf(slab), 1);
    this._slabs.delete(slab.buffer);
    this._backend.releaseBufferResource(slab.buffer);
  }
}
