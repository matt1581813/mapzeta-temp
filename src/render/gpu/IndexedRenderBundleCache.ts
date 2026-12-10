import type { IndexedDraw } from './IndexedDraw.js';
import type { GpuResourceReference, GpuResourceRegistry } from './GpuResourceRegistry.js';
import type { PreparedDrawBindings, PreparedGroupCommand } from './shaders/DrawBindingCompiler.js';
import type { BindGroupRecord } from './shaders/BindGroupCache.js';

/** Actual prepared native pass properties;attachment identities and camera/uniform values are not bundle identity. */
export interface IndexedBundlePass {
  readonly colorFormats: readonly GPUTextureFormat[];
  readonly depthStencilFormat: GPUTextureFormat | undefined;
  readonly sampleCount: number;
  readonly depthReadOnly: boolean;
  readonly stencilReadOnly: boolean;
}
interface GroupState {
  readonly record: BindGroupRecord;
  readonly native: GPUBindGroup;
  readonly offsets: readonly number[];
}
interface PassState extends IndexedBundlePass {
  readonly descriptor: GPURenderBundleEncoderDescriptor;
}
interface DrawState {
  readonly pipeline: GPURenderPipeline;
  readonly bindings: PreparedDrawBindings;
  readonly positions: GPUBuffer;
  readonly coordinates: GPUBuffer | undefined;
  readonly normals: GPUBuffer | undefined;
  readonly indices: GPUBuffer;
  readonly indexFormat: GPUIndexFormat;
  readonly indexCount: number;
  readonly firstIndex: number;
  readonly indirectBuffer: GPUBuffer | undefined;
  readonly indirectOffset: number;
  readonly groups: readonly GroupState[];
}
interface Entry {
  readonly key: object;
  readonly pass: IndexedBundlePass;
  readonly bundle: GPURenderBundle;
  readonly draws: readonly DrawState[];
  readonly resources: Set<GpuResourceReference>;
  readonly revision: IndexedDraw['bundleRevision'];
  readonly revisionValue: number | undefined;
  frame: number;
}

/** Scene-local native recording cache,bounded by this pass's actual visible commands/ranges.
 * Resource retirement revokes dependent entries synchronously;finished bundles never retain an unbounded command history.
 * The accepted legacy WebGPURenderBackend supplies the reuse/pass-compatibility contract;MapZeta retains its own typed resources and frame transaction.
 */
export class IndexedRenderBundleCache {
  private readonly _entries = new Map<object, Entry>();
  private readonly _resourceEntries = new Map<GpuResourceReference, Set<Entry>>();
  private readonly _bundles: GPURenderBundle[] = [];
  private _pass: PassState | undefined;
  private _frame = 0;
  private _hits = 0;
  private _records = 0;
  private _recordedDraws = 0;
  private _executed = 0;
  private _removed = 0;

  /**
   * @param _device Existing Scene device;this cache never creates or submits command buffers.
   * @param _resources Sole Backend registry that already admitted the prepared geometry and binding resources.
   * @throws Never during construction;native recording errors propagate from add/addRange.
   */
  constructor(
    private readonly _device: GPUDevice,
    private readonly _resources: GpuResourceRegistry
  ) {}

  /** Compare actual pass state once per native pass;copy only a genuinely changed compatibility identity.
   * @param pass Prepared color/depth/sample/read-only fields from the actual attachments.
   * @returns No value;opens a new current working set without allocating stable-frame snapshots.
   * @throws Never;native descriptor validation remains with createRenderBundleEncoder.
   */
  beginPass(pass: IndexedBundlePass): void {
    const previous = this._pass;
    if (
      previous === undefined ||
      previous.depthStencilFormat !== pass.depthStencilFormat ||
      previous.sampleCount !== pass.sampleCount ||
      previous.depthReadOnly !== pass.depthReadOnly ||
      previous.stencilReadOnly !== pass.stencilReadOnly ||
      !_sameFormats(previous.colorFormats, pass.colorFormats)
    ) {
      const colorFormats = Array.from(pass.colorFormats);
      const descriptor: GPURenderBundleEncoderDescriptor = {
        colorFormats,
        sampleCount: pass.sampleCount,
        depthReadOnly: pass.depthReadOnly,
        stencilReadOnly: pass.stencilReadOnly,
      };
      if (pass.depthStencilFormat !== undefined) {
        descriptor.depthStencilFormat = pass.depthStencilFormat;
      }
      this._pass = {
        colorFormats,
        depthStencilFormat: pass.depthStencilFormat,
        sampleCount: pass.sampleCount,
        depthReadOnly: pass.depthReadOnly,
        stencilReadOnly: pass.stencilReadOnly,
        descriptor,
      };
    }
    this._frame++;
    this._bundles.length = 0;
  }

  /**
   * @param draw Actual already prepared geometry command.
   * @param temporal Select the actual prepared temporal pipeline/group3.
   * @returns No value;queues one cached native recording in original order.
   * @throws Native recording or existing revoked-binding error;no partial entry is published.
   */
  add(draw: IndexedDraw, temporal = false): void {
    const entry = this._entries.get(draw);
    if (
      entry !== undefined &&
      entry.pass === this._pass &&
      entry.draws.length === 1 &&
      _matches(entry.draws[0]!, draw, temporal)
    ) {
      this._use(entry);
      return;
    }
    this._record(draw, [draw], temporal);
  }

  /**
   * @param key Stable identity of the producer-owned contiguous range.
   * @param draws Current prepared commands in native execution order.
   * @param temporal Select each command's actual temporal pipeline/group3.
   * @returns No value;the whole nonempty range records one bundle without retaining the caller's mutable list.
   * @throws Actual native/binding failure before replacing any previous usable entry.
   */
  addRange(key: object, draws: readonly IndexedDraw[], temporal = false): void {
    if (draws.length === 0) {
      return;
    }
    const entry = this._entries.get(key);
    const revision = temporal ? undefined : draws[0]!.bundleRevision;
    let matches = entry !== undefined && entry.pass === this._pass && entry.draws.length === draws.length;
    if (matches && revision !== undefined) {
      matches = entry!.revision === revision && entry!.revisionValue === revision.value;
    } else if (matches) {
      for (let index = 0; index < draws.length; index++) {
        if (!_matches(entry!.draws[index]!, draws[index]!, temporal)) {
          matches = false;
          break;
        }
      }
    }
    if (matches) {
      this._use(entry!);
      return;
    }
    this._record(key, draws, temporal);
  }

  /**
   * @param pass Actual native pass,with the same compatibility used at beginPass.
   * @returns No value;empty scenes do not execute empty bundles or create encoders.
   * @throws Actual native execution error;the Backend's original abort boundary owns encoder discard.
   */
  execute(pass: Pick<GPURenderPassEncoder, 'executeBundles'>): void {
    if (this._bundles.length !== 0) {
      pass.executeBundles(this._bundles);
      this._executed += this._bundles.length;
    }
  }

  /** Finish the early surface segment, preserving the frame's working set for the resumed pass. */
  flush(pass: GPURenderPassEncoder): void {
    this.execute(pass);
    this._bundles.length = 0;
  }

  /**
   * @returns No value;drop unused cache entries and transient bundle references after success or native failure.
   * @throws Never;the registered retirement callback cannot perform asynchronous GPU work.
   */
  endPass(): void {
    this._entries.forEach(this._removeUnused);
    this._bundles.length = 0;
  }

  /**
   * @param key Owned command/range identity,or absent legacy deletion query.
   * @returns Whether one actual cached recording was removed;already encoded native commands retain their WebGPU lifetime.
   * @throws Never;does not destroy resources owned by the feature/Backend.
   */
  delete(key: object | undefined): boolean {
    const entry = key === undefined ? undefined : this._entries.get(key);
    if (entry === undefined) {
      return false;
    }
    this._remove(entry);
    return true;
  }

  /**
   * @param resource Actual registry identity being retired by the existing Backend.
   * @returns Number of dependent recordings revoked synchronously,without scanning unrelated commands.
   * @throws Never;only cache ownership changes.
   */
  invalidateResource(resource: GpuResourceReference): number {
    const entries = this._resourceEntries.get(resource);
    if (entries === undefined) {
      return 0;
    }
    let count = 0;
    for (const entry of entries) {
      this._remove(entry);
      count++;
    }
    return count;
  }

  /**
   * @returns No value;device/Backend retirement drops all native recordings and pass identity without waiting on the GPU.
   * @throws Never;the Backend remains the sole native resource owner.
   */
  clear(): void {
    this._entries.clear();
    this._resourceEntries.clear();
    this._bundles.length = 0;
    this._pass = undefined;
  }

  /**
   * @returns Cold-only scalar diagnostics;callers never request this snapshot inside a frame.
   * @throws Never;counts describe native recording/replay,not GPU execution time or native object unregister events.
   */
  getStats() {
    return Object.freeze({
      size: this._entries.size,
      resourceIndexSize: this._resourceEntries.size,
      hitCount: this._hits,
      recordCount: this._records,
      recordedDraws: this._recordedDraws,
      executedBundles: this._executed,
      removedCount: this._removed,
    });
  }

  /**
   * @private A cache hit only queues its stable native object;the caller already wrote current uniforms.
   */
  private _use(entry: Entry): void {
    entry.frame = this._frame;
    this._hits++;
    this._bundles.push(entry.bundle);
  }

  /**
   * @private Native completion precedes cache publication,so an exception cannot replace a usable old recording.
   */
  private _record(key: object, draws: readonly IndexedDraw[], temporal: boolean): void {
    const pass = this._pass!;
    const encoder = this._device.createRenderBundleEncoder(pass.descriptor);
    const states: DrawState[] = [];
    for (const draw of draws) {
      const pipeline = _pipeline(draw, temporal);
      const override = temporal ? draw.temporal?.binding.command : undefined;
      encoder.setPipeline(pipeline);
      draw.bindings.setBindGroups(encoder, override);
      encoder.setVertexBuffer(0, draw.positions);
      if (draw.coordinates !== undefined) {
        encoder.setVertexBuffer(1, draw.coordinates);
      }
      if (draw.normals !== undefined) {
        encoder.setVertexBuffer(2, draw.normals);
      }
      encoder.setIndexBuffer(draw.indices, draw.indexFormat);
      if (draw.indirect !== undefined) {
        encoder.drawIndexedIndirect(draw.indirect.buffer, draw.indirect.offset);
      } else if (draw.firstIndex === undefined) {
        encoder.drawIndexed(draw.indexCount);
      } else {
        encoder.drawIndexed(draw.indexCount, 1, draw.firstIndex);
      }
      states.push(_capture(draw, pipeline, override));
    }
    const bundle = encoder.finish();
    const revision = temporal ? undefined : draws[0]!.bundleRevision;
    const entry: Entry = {
      key,
      pass,
      bundle,
      draws: states,
      resources: new Set(),
      frame: this._frame,
      revision,
      revisionValue: revision?.value,
    };
    this.delete(key);
    this._entries.set(key, entry);
    for (const state of states) {
      this._track(entry, this._resources.get(state.positions)!);
      this._track(entry, this._resources.get(state.indices)!);
      if (state.indirectBuffer !== undefined) {
        this._track(entry, this._resources.get(state.indirectBuffer)!);
      }
      if (state.coordinates !== undefined) {
        this._track(entry, this._resources.get(state.coordinates)!);
      }
      if (state.normals !== undefined) {
        this._track(entry, this._resources.get(state.normals)!);
      }
      for (const group of state.groups) {
        for (const binding of group.record.bindings) {
          this._track(entry, binding.resource);
        }
      }
    }
    this._records++;
    this._recordedDraws += draws.length;
    this._bundles.push(bundle);
  }

  /**
   * @private Index each admitted parent once,only when a real recording is created.
   */
  private _track(entry: Entry, resource: GpuResourceReference): void {
    if (entry.resources.has(resource)) {
      return;
    }
    entry.resources.add(resource);
    let entries = this._resourceEntries.get(resource);
    if (entries === undefined) {
      entries = new Set();
      this._resourceEntries.set(resource, entries);
    }
    entries.add(entry);
  }

  /**
   * @private Retire only this entry's reverse dependencies;resource owners and native submission lifetimes remain unchanged.
   */
  private _remove(entry: Entry): void {
    this._entries.delete(entry.key);
    for (const resource of entry.resources) {
      const entries = this._resourceEntries.get(resource)!;
      entries.delete(entry);
      if (entries.size === 0) {
        this._resourceEntries.delete(resource);
      }
    }
    this._removed++;
  }

  /** One retained callback avoids Map entry-pair/closure allocation in every stable frame. */
  private readonly _removeUnused = (entry: Entry): void => {
    if (entry.frame !== this._frame) {
      this._remove(entry);
    }
  };
}

/**
 * @private Compare ordered native attachment formats once per pass,without keys or descriptor serialization.
 */
function _sameFormats(a: readonly GPUTextureFormat[], b: readonly GPUTextureFormat[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) {
      return false;
    }
  }
  return true;
}

/**
 * @private Capture actual encoder arguments once after native binding admission;never capture camera values or uniform contents.
 */
function _capture(
  draw: IndexedDraw,
  pipeline: GPURenderPipeline,
  override: PreparedGroupCommand | undefined
): DrawState {
  const groups: GroupState[] = [];
  for (let index = 0; index < 4; index++) {
    const group = index === 3 && override !== undefined ? override : draw.bindings.bindGroups[index]!;
    groups.push({
      record: group.record,
      native: group.record.bindGroup!,
      offsets: Array.from(group.dynamicOffsets),
    });
  }
  return {
    pipeline,
    bindings: draw.bindings,
    positions: draw.positions,
    coordinates: draw.coordinates,
    normals: draw.normals,
    indices: draw.indices,
    indexFormat: draw.indexFormat,
    indexCount: draw.indexCount,
    firstIndex: draw.firstIndex ?? 0,
    indirectBuffer: draw.indirect?.buffer,
    indirectOffset: draw.indirect?.offset ?? 0,
    groups,
  };
}

/**
 * @private Reuse only equal live native commands;mutable material/profile/temporal bindings and offsets must select new recordings.
 */
function _matches(state: DrawState, draw: IndexedDraw, temporal: boolean): boolean {
  if (
    state.pipeline !== _pipeline(draw, temporal) ||
    state.bindings !== draw.bindings ||
    state.positions !== draw.positions ||
    state.coordinates !== draw.coordinates ||
    state.normals !== draw.normals ||
    state.indices !== draw.indices ||
    state.indexFormat !== draw.indexFormat ||
    state.indexCount !== draw.indexCount ||
    state.firstIndex !== (draw.firstIndex ?? 0) ||
    state.indirectBuffer !== draw.indirect?.buffer ||
    state.indirectOffset !== (draw.indirect?.offset ?? 0)
  ) {
    return false;
  }
  for (let index = 0; index < 4; index++) {
    const current =
      (index === 3 && temporal ? draw.temporal?.binding.command : undefined) ??
      draw.bindings.bindGroups[index]!;
    const previous = state.groups[index]!;
    if (
      previous.record !== current.record ||
      previous.native !== current.record.bindGroup ||
      previous.offsets.length !== current.dynamicOffsets.length
    ) {
      return false;
    }
    for (let offset = 0; offset < previous.offsets.length; offset++) {
      if (previous.offsets[offset] !== current.dynamicOffsets[offset]) {
        return false;
      }
    }
  }
  return true;
}

function _pipeline(draw: IndexedDraw, temporal: boolean): GPURenderPipeline {
  return temporal ? (draw.temporalColorOnly ?? draw.temporal!.pipeline) : draw.pipeline;
}
