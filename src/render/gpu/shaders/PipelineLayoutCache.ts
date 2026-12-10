import { PreparedLayoutCache } from './PreparedLayoutCache.js';
import type { NativeLayoutRecord } from './PreparedLayoutCache.js';
import { isBindGroupLayoutRecord } from './BindGroupLayoutCache.js';
import type { BindGroupLayoutRecord } from './BindGroupLayoutCache.js';

export type PipelineLayoutRecord = NativeLayoutRecord<GPUPipelineLayoutDescriptor, GPUPipelineLayout>;
const ownedRecords = new WeakSet<object>();

/** Prepared four-group pipeline layouts, preserving the accepted frame/pass/material/draw group ordering. */
export class PipelineLayoutCache extends PreparedLayoutCache<
  GPUPipelineLayoutDescriptor,
  PipelineLayoutRecord
> {
  /**
   * Capture ordered owned group records and deduplicate one checked pipeline layout.
   * @param records Exactly four current-device group records in frame/pass/material/draw order.
   * @param label Optional native diagnostic label, excluded from layout identity.
   * @returns Immutable owned pipeline layout, reusable by prepared render/compute pipelines.
   * @throws Error for a foreign/stale/copied group, wrong group count or native GPU validation failure.
   */
  async getOrCreate(
    records: readonly BindGroupLayoutRecord[],
    label?: string
  ): Promise<PipelineLayoutRecord> {
    this._assertAlive();
    if (records.length !== 4) {
      throw new TypeError('Pipeline layout requires exactly four group records.');
    }
    for (const record of records) {
      if (!isBindGroupLayoutRecord(record)) {
        throw new TypeError('Pipeline group must be an owned prepared layout record.');
      }
      if (record.owner !== this.backend) {
        throw new Error('Pipeline group belongs to another native owner.');
      }
      if (record.deviceGeneration !== this.deviceGeneration) {
        throw new Error('Pipeline group device generation is stale.');
      }
    }
    const layouts = records.map((record) => record.layout);
    Object.freeze(layouts);
    const descriptor: GPUPipelineLayoutDescriptor = { bindGroupLayouts: layouts };
    if (label !== undefined) {
      descriptor.label = label;
    }
    Object.freeze(descriptor);
    const key = JSON.stringify(records.map((record) => record.key));
    return await this._getOrCreate(key, descriptor);
  }

  /**
   * @internal Only a successful current-owner native factory creates a branded pipeline record.
   */
  protected async _createRecord(
    key: string,
    descriptor: GPUPipelineLayoutDescriptor
  ): Promise<PipelineLayoutRecord> {
    const layout = await this.backend.createPipelineLayout(descriptor);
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
 * @param value Candidate internal record.
 * @returns Whether this factory created the record; spreading it loses this proof.
 */
export function isPipelineLayoutRecord(value: unknown): value is PipelineLayoutRecord {
  return ownedRecords.has(value as object);
}
