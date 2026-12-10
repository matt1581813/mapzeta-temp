import { PreparedLayoutCache } from './PreparedLayoutCache.js';
import type { NativeLayoutRecord } from './PreparedLayoutCache.js';

export type BindGroupLayoutRecord = NativeLayoutRecord<GPUBindGroupLayoutDescriptor, GPUBindGroupLayout>;
const ownedRecords = new WeakSet<object>();

/** Device-local prepared group layouts, adapted from the accepted WebGPUBindGroupLayoutCache. */
export class BindGroupLayoutCache extends PreparedLayoutCache<
  GPUBindGroupLayoutDescriptor,
  BindGroupLayoutRecord
> {
  /**
   * Capture native descriptor fields/defaults once and deduplicate a checked native layout.
   * @param descriptor Engine-prepared native entries; public Shader-interface admission remains a separate boundary.
   * @returns Immutable identity/native layout record; retain it for drawing without preparing again.
   * @throws Error from stale ownership, descriptor capture, hashing or native GPU validation.
   */
  async getOrCreate(descriptor: GPUBindGroupLayoutDescriptor): Promise<BindGroupLayoutRecord> {
    this._assertAlive();
    const captured = _captureDescriptor(descriptor);
    return await this._getOrCreate(JSON.stringify(captured.entries), captured);
  }

  /**
   * @internal Create one native result; only this factory may brand a group record.
   */
  protected async _createRecord(
    key: string,
    descriptor: GPUBindGroupLayoutDescriptor
  ): Promise<BindGroupLayoutRecord> {
    const layout = await this.backend.createBindGroupLayout(descriptor);
    const record = Object.freeze({
      key,
      descriptor,
      owner: this.backend,
      deviceGeneration: this.deviceGeneration,
      layout,
    });
    ownedRecords.add(record);
    return record;
  }
}

/**
 * @param value Candidate internal prepared record.
 * @returns Whether the record came from this factory, rather than an object copy.
 */
export function isBindGroupLayoutRecord(value: unknown): value is BindGroupLayoutRecord {
  return ownedRecords.has(value as object);
}

/**
 * @private Capture supported native layout fields and defaults before the digest await; native validation admits format/visibility/device limits.
 */
function _captureDescriptor(descriptor: GPUBindGroupLayoutDescriptor): GPUBindGroupLayoutDescriptor {
  const entries = descriptor.entries.map(_captureEntry);
  entries.sort(_compareBinding);
  Object.freeze(entries);
  return Object.freeze({ entries });
}

/**
 * @private Expand only native resource-layout defaults; GPU handles never appear in layout descriptors.
 */
function _captureEntry(entry: GPUBindGroupLayoutEntry): GPUBindGroupLayoutEntry {
  const captured: GPUBindGroupLayoutEntry = { binding: entry.binding, visibility: entry.visibility };
  if (entry.buffer !== undefined) {
    captured.buffer = Object.freeze({
      type: entry.buffer.type ?? 'uniform',
      hasDynamicOffset: entry.buffer.hasDynamicOffset ?? false,
      minBindingSize: entry.buffer.minBindingSize ?? 0,
    });
  }
  if (entry.sampler !== undefined) {
    captured.sampler = Object.freeze({ type: entry.sampler.type ?? 'filtering' });
  }
  if (entry.texture !== undefined) {
    captured.texture = Object.freeze({
      sampleType: entry.texture.sampleType ?? 'float',
      viewDimension: entry.texture.viewDimension ?? '2d',
      multisampled: entry.texture.multisampled ?? false,
    });
  }
  if (entry.storageTexture !== undefined) {
    captured.storageTexture = Object.freeze({
      access: entry.storageTexture.access ?? 'write-only',
      format: entry.storageTexture.format,
      viewDimension: entry.storageTexture.viewDimension ?? '2d',
    });
  }
  if (entry.externalTexture !== undefined) {
    captured.externalTexture = Object.freeze({});
  }
  return Object.freeze(captured);
}

/**
 * @private Entry order has no native meaning; binding numbers define the stable layout identity.
 */
function _compareBinding(left: GPUBindGroupLayoutEntry, right: GPUBindGroupLayoutEntry): number {
  return left.binding - right.binding;
}
