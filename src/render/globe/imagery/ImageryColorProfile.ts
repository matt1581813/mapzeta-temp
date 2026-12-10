import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';
import type { BindGroupRecord } from '../../gpu/shaders/BindGroupCache.js';
import type { PreparedGroupCommand } from '../../gpu/shaders/DrawBindingCompiler.js';

/** One candidate/current native-Cesium input interpretation, shared by every tile; its owner releases it after unbinding. */
export class ImageryColorProfile {
  readonly command: PreparedGroupCommand;
  /** Set by the imagery owner whose tile composites baked this gamma;called after an actual uniform change. */
  changed: (() => void) | undefined;
  private readonly _values: Float32Array<ArrayBuffer>;
  private _uploadedGamma: number;
  private _destroyed = false;
  /**
   * @private Retain one prepared native group and its16byte numerical storage.
   */
  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _buffer: GPUBuffer,
    record: BindGroupRecord,
    gamma: number
  ) {
    this.command = Object.freeze({ index: 1, record, dynamicOffsets: Object.freeze([]) });
    this._values = new Float32Array([gamma, 0, 0, 0]);
    this._uploadedGamma = this._values[0]!;
  }
  /** Prepare one shared profile at the real configuration boundary.
   * @param backend Existing Scene GPU owner.
   * @param layout Prepared16byte fragment-uniform layout.
   * @param gamma Positive f32-admitted Cesium gamma; validated by HdrConfiguration, never camera/ECEF storage.
   * @param signal Optional preparation cancellation; a late native group must still retire.
   * @returns Complete owned numeric buffer/group, with no per-tile upload.
   * @throws Actual native creation, cancellation or device-owner failure, after partial cleanup.
   */
  static async create(
    backend: WebGPUBackend,
    layout: BindGroupLayoutRecord,
    gamma: number,
    signal?: AbortSignal
  ): Promise<ImageryColorProfile> {
    const buffer = backend.createBufferResource({
      label: 'Cesium imagery input gamma',
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    let record: BindGroupRecord | undefined;
    try {
      backend.device.queue.writeBuffer(buffer, 0, new Float32Array([gamma, 0, 0, 0]));
      record = await backend.bindGroups.getOrCreate({
        layout,
        bindings: [{ binding: 0, resource: backend.resources.get(buffer), staticOffset: 0, staticSize: 16 }],
      });
      if (signal?.aborted) {
        throw new Error('Imagery color preparation was cancelled.');
      }
      return new ImageryColorProfile(backend, buffer, record, gamma);
    } catch (error) {
      if (record !== undefined) {
        backend.bindGroups.release(record);
      }
      backend.releaseBufferResource(buffer);
      throw error;
    }
  }
  /**
   * @param gamma Already admitted positive f32 gamma, changed only at a configuration boundary.
   * @returns No value; unchanged input performs no native write and no binding changes.
   * @throws Actual write failure; retained values stay dirty for retry.
   */
  setGamma(gamma: number): void {
    const value = Math.fround(gamma);
    if (this._uploadedGamma === value) {
      return;
    }
    this._values[0] = value;
    this._backend.device.queue.writeBuffer(this._buffer, 0, this._values);
    this._uploadedGamma = value;
    this.changed?.();
  }
  /**
   * @returns No value; retire after all current commands switch away. Backend preserves any actual encoded resource borrows.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._backend.bindGroups.release(this.command.record);
    this._backend.releaseBufferResource(this._buffer);
  }
}
