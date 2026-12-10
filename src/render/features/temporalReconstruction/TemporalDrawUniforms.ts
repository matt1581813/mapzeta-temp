import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { UniformPageSet, UniformPageSlot } from '../../gpu/UniformPageSet.js';
import { DrawBindingCompiler } from '../../gpu/shaders/DrawBindingCompiler.js';
import type { PreparedDrawBindings, PreparedGroupCommand } from '../../gpu/shaders/DrawBindingCompiler.js';
import { UniformPacker } from '../../gpu/uniforms/UniformPacker.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';
import type { TemporalRigidState } from './TemporalSurfaceState.js';

/** Prepared one-slot reader; parent pages/compiler remain with the actual Scene temporal owner. */
export interface TemporalDrawBinding {
  readonly command: PreparedGroupCommand;
  readonly bindings: PreparedDrawBindings;
  readonly slot: UniformPageSlot;
}

/** Fixed group-3 packing/pages for admitted geometry,allocated only during temporal preparation. */
export class TemporalDrawUniforms {
  private readonly _records = new Set<TemporalDrawBinding>();
  private _destroyed = false;
  /**
   * @private Retain actual prepared native binding ownership; every feature can share the same group-3 ABI.
   */
  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _compiler: DrawBindingCompiler,
    private readonly _pages: UniformPageSet,
    readonly layout: BindGroupLayoutRecord
  ) {}
  /** Color preparation and the history owner must use the identical group-3 layout. */
  static getLayout(backend: WebGPUBackend): Promise<BindGroupLayoutRecord> {
    return backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: 3,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 208 },
        },
      ],
    });
  }
  /**
   * @param backend Existing sole Scene device.
   * @returns Prepared208-byte values in256-aligned page slots.
   * @throws Actual compilation/native/cancellation error after partial cleanup.
   */
  static async create(backend: WebGPUBackend): Promise<TemporalDrawUniforms> {
    const layout = await this.getLayout(backend);
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const packer = new UniformPacker({
      members: [
        { name: 'previousLinearViewProjection', type: 'mat4x4<f32>' },
        { name: 'previousRelativeViewProjection', type: 'mat4x4<f32>' },
        { name: 'previousAnchorHigh', type: 'vec4<f32>' },
        { name: 'previousAnchorLow', type: 'vec4<f32>' },
        { name: 'previousCameraHigh', type: 'vec4<f32>' },
        { name: 'previousCameraLow', type: 'vec4<f32>' },
        { name: 'parameters', type: 'vec4<f32>' },
      ],
    });
    const compiler = await DrawBindingCompiler.create(backend, {
      groups: [
        { layout: empty, bindings: [] },
        { layout: empty, bindings: [] },
        { layout: empty, bindings: [] },
        { layout, bindings: [{ binding: 0, name: 'temporal', packer }] },
      ],
    });
    try {
      return new TemporalDrawUniforms(
        backend,
        compiler,
        backend.createUniformPageSet({ blockSize: 208, pageSlots: 128, label: 'temporal geometry values' }),
        layout
      );
    } catch (error) {
      compiler.destroy();
      throw error;
    }
  }
  /**
   * @param state Actual participant-owned fixed numeric values.
   * @returns Prepared native reader/slot,after late-owner cancellation cleanup.
   * @throws Actual native preparation or retired-owner error.
   */
  async prepare(state: TemporalRigidState): Promise<TemporalDrawBinding> {
    if (this._destroyed) {
      throw new Error('Temporal draw uniforms are retired.');
    }
    const slot = this._pages.allocate();
    let bindings: PreparedDrawBindings | undefined;
    try {
      bindings = await this._compiler.prepare({
        uniforms: { temporal: { pages: this._pages, slot, values: state.values } },
      });
      if (this._destroyed) {
        throw new Error('Temporal draw uniforms retired during preparation.');
      }
      const record = Object.freeze({ command: bindings.bindGroups[3]!, bindings, slot });
      this._records.add(record);
      return record;
    } catch (error) {
      if (bindings !== undefined) {
        this._compiler.release(bindings);
      }
      if (!this._destroyed) {
        this._pages.release(slot);
      }
      throw error;
    }
  }
  /**
   * @param binding Exact prepared owned slot.
   * @returns No value; readers retire before page storage.
   */
  release(binding: TemporalDrawBinding): void {
    if (!this._records.delete(binding)) {
      return;
    }
    this._compiler.release(binding.bindings);
    this._pages.release(binding.slot);
  }
  /**
   * @returns No value; cancel pending native readers and retire pages through Backend's existing encoder-safe boundary.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const binding of this._records) {
      this.release(binding);
    }
    this._compiler.destroy();
    this._backend.releaseUniformPageSet(this._pages);
  }
}
