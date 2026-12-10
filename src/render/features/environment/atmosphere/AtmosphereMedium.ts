// Medium generation/integration adapted from accepted Cesium (Apache-2.0).
// Frozen source, native numerical fixtures and adaptation scope: artifacts/migration/atmosphereMedium/reference.
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import { UniformPacker } from '../../../gpu/uniforms/UniformPacker.js';
import { createUniformLayoutReference } from '../../../gpu/uniforms/createUniformLayoutReference.js';
import type { UniformLayoutReference } from '../../../gpu/uniforms/createUniformLayoutReference.js';
import type { ResolvedAtmosphere } from '../../../../shared/environment/AtmosphereTypes.js';
import AtmosphereLutScheduler from './AtmosphereLutScheduler.js';
import { AtmosphereLutResources } from './AtmosphereLutResources.js';
import type { AtmosphereLutTexture, AtmosphereMediumStorage } from './AtmosphereLutResources.js';
import { createAtmosphereUniformValues, vectorMembers } from './AtmosphereUniformValues.js';
import { atmosphereMediumCode } from './AtmosphereShaderSource.js';
import transmittanceCode from './shaders/transmittance.wgsl';
import multipleCode from './shaders/multipleScattering.wgsl';

interface Kernel {
  readonly module: ShaderModuleHandle;
  readonly material: BindGroupLayoutRecord;
  readonly pipeline: PipelineHandle<GPUComputePipeline>;
}
interface StaticResources {
  readonly empty: GPUBindGroup;
  readonly uniform: BindGroupLayoutRecord;
  readonly transmittance: Kernel;
  readonly multipleScattering: Kernel;
  readonly packer: UniformPacker;
  readonly reference: UniformLayoutReference;
}
interface MediumDispatch {
  readonly buffer: GPUBuffer;
  readonly uniform: BindGroupRecord;
  readonly transmittance: BindGroupRecord | undefined;
  readonly multipleScattering: BindGroupRecord;
  readonly transmittanceOffsets: readonly Uint32Array<ArrayBuffer>[];
  readonly multipleScatteringOffsets: readonly Uint32Array<ArrayBuffer>[];
}
/** Actual generation's storage, borrowed from the current/candidate owner; a retained view consumer needs its own explicit lifetime when integrated. */
export interface PreparedAtmosphereMedium {
  readonly resolved: ResolvedAtmosphere;
  readonly reusedTransmittance: boolean;
  readonly transmittance: AtmosphereLutTexture;
  readonly multipleScattering: AtmosphereLutTexture;
  readonly storage: AtmosphereMediumStorage;
  readonly dispatch: MediumDispatch;
}
/** Explicit view-consumer lease. It retains pixels, not the medium producer's dispatch buffers/bindings. */
export interface AtmosphereMediumLease {
  readonly generation: number;
  readonly resolved: ResolvedAtmosphere;
  readonly transmittance: AtmosphereLutTexture;
  readonly multipleScattering: AtmosphereLutTexture;
}
interface Pending {
  readonly resolved: ResolvedAtmosphere;
  cancelled: boolean;
  promise: Promise<void> | undefined;
}

/** T/MS GPU producer. It encodes into the caller's real frame and never creates a presentation loop, queue or submission. */
export class AtmosphereMedium {
  readonly scheduler = new AtmosphereLutScheduler<PreparedAtmosphereMedium>();
  readonly statistics = { transmittanceDispatches: 0, multipleScatteringDispatches: 0 };
  private readonly _resources: AtmosphereLutResources;
  private readonly _generation: number;
  private readonly _leases = new Map<AtmosphereMediumLease, AtmosphereMediumStorage>();
  private _destroyed = false;
  private _static: StaticResources | undefined;
  private _setup: Promise<void> | undefined;
  private _pending: Pending | undefined;
  private _failure: unknown;
  private _submissionStart: number | undefined;
  private _encoded = false;
  private readonly _pass: GPUComputePassDescriptor = { label: 'MapZeta atmosphere medium' };
  private readonly _noOffsets: readonly Uint32Array<ArrayBuffer>[] = [];

  /**
   * @param backend Existing Scene Backend/Shader/registry owner; nothing is allocated until prepare.
   */
  constructor(readonly backend: WebGPUBackend) {
    this._generation = backend.deviceGeneration;
    this._resources = new AtmosphereLutResources(backend);
  }
  /** True while a desired medium lacks complete accepted pixels or a native prepare is still settling. */
  get pending(): boolean {
    return (
      !this._destroyed &&
      (this._pending !== undefined || this.scheduler.candidate !== undefined || this.scheduler.needsCandidate)
    );
  }
  /** Prepared authoritative 512-byte layout metadata, unavailable before native setup. */
  get uniformLayout(): UniformLayoutReference | undefined {
    return this._static?.reference;
  }
  /** Retain the actually completed current medium before a view's asynchronous native preparation starts.
   * @returns An explicit texture-only lease, or undefined while no complete medium exists.
   * @throws Error for inactive ownership; no unsubmitted candidate can be acquired.
   */
  retainCurrent(): AtmosphereMediumLease | undefined {
    this._active();
    const active = this.scheduler.active;
    if (active === undefined) {
      return undefined;
    }
    const storage = this._resources.retainMedium(active.resources.storage);
    const lease = Object.freeze({
      generation: active.generation,
      resolved: active.resolved,
      transmittance: storage.transmittance,
      multipleScattering: storage.multipleScattering,
    });
    this._leases.set(lease, storage);
    return lease;
  }
  /**
   * @param lease This owner's explicitly acquired view lease.
   * @returns Whether it released a live lease; valid even after producer destruction, until the final consumer retires its pixels.
   */
  releaseLease(lease: AtmosphereMediumLease): boolean {
    const storage = this._leases.get(lease);
    if (storage === undefined) {
      return false;
    }
    this._leases.delete(lease);
    this._resources.releaseMedium(storage);
    return true;
  }
  /** Apply already admitted configuration before beginning the next frame.
   * @param resolved Configuration-owned immutable medium/display dependencies.
   * @returns No value; camera/clock/display edits do not cancel medium progress.
   * @throws Error for retired ownership or a request during an unsettled frame.
   */
  request(resolved: ResolvedAtmosphere): void {
    this._active();
    if (this._submissionStart !== undefined) {
      throw new Error('Cannot change atmosphere medium ownership inside an unsettled frame.');
    }
    this.scheduler.setDesired(resolved);
    if (!resolved.enabled) {
      if (this._pending !== undefined) {
        this._pending.cancelled = true;
      }
      const candidate = this.scheduler.cancelCandidate();
      if (candidate !== undefined) {
        this._release(candidate.resources);
      }
      this._failure = undefined;
    }
  }
  /** Prepare one bounded native candidate without encoding/submitting it. Repeated callers share the actual pending operation.
   * @returns Promise resolving when one complete candidate is admitted (or current settings need none).
   * @throws Actual preparation error, AbortError after disable, or device/owner retirement; current errors remain actionable rather than auto-retrying each frame.
   */
  prepare(): Promise<void> {
    this._active();
    if (this._failure !== undefined) {
      throw this._failure;
    }
    if (this._pending !== undefined) {
      return this._pending.promise!;
    }
    if (!this.scheduler.needsCandidate) {
      return Promise.resolve();
    }
    const pending: Pending = { resolved: this.scheduler.desired!, cancelled: false, promise: undefined };
    this._pending = pending;
    pending.promise = this._prepare(pending);
    return pending.promise;
  }
  /** Plan against the existing load budget after Backend.beginFrame opened the real transaction.
   * @param admit Existing Scene preparation-slot callback; at most two slots are consumed.
   * @returns No value; no cursors, resources or keys are committed/created.
   * @throws Error for inactive/overlapping transaction or a retained preparation failure.
   */
  beginFrame(admit: () => boolean): void {
    this._active();
    if (this._failure !== undefined) {
      throw this._failure;
    }
    if (this._submissionStart !== undefined || !this.backend.frameActive) {
      throw new Error('Atmosphere requires one active original frame transaction.');
    }
    this.scheduler.planFrame(admit);
    this._submissionStart = this.backend.frameSubmissionSerial;
    this._encoded = false;
  }
  /** Encode up to two disjoint prepared chunks in one physical compute pass.
   * @param encoder Existing original frame encoder; no finish/submit or GPU-idle wait is performed.
   * @returns No value. Stable frames with no candidate create no native compute pass or binding.
   * @throws Error for an unplanned/repeated encoding operation or actual native encoding failure.
   */
  encode(encoder: GPUCommandEncoder): void {
    if (this._submissionStart === undefined || this._encoded) {
      throw new Error('Atmosphere medium frame was not planned or was already encoded.');
    }
    const candidate = this.scheduler.candidate;
    if (candidate === undefined) {
      this._encoded = true;
      return;
    }
    // Read the retained frame plan. No second budget callback or candidate cursor mutation is permitted.
    const chunks = this.scheduler.currentChunks;
    if (chunks.length === 0) {
      this._encoded = true;
      return;
    }
    const prepared = candidate.resources;
    const resources = this._static!;
    const pass = encoder.beginComputePass(this._pass);
    const kind = chunks[0]!.kind;
    const kernel = resources[kind];
    const binding = prepared.dispatch[kind]!;
    try {
      pass.setPipeline(kernel.pipeline.pipeline!);
      pass.setBindGroup(0, resources.empty);
      pass.setBindGroup(2, binding.bindGroup!);
      pass.setBindGroup(3, resources.empty);
      const offsets =
        kind === 'transmittance'
          ? prepared.dispatch.transmittanceOffsets
          : prepared.dispatch.multipleScatteringOffsets;
      const rowCount = kind === 'transmittance' ? 8 : 4;
      const width = prepared[kind].width;
      for (const chunk of chunks) {
        pass.setBindGroup(1, prepared.dispatch.uniform.bindGroup!, offsets[chunk.row / rowCount]!);
        pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(chunk.rows / 8));
        if (kind === 'transmittance') {
          this.statistics.transmittanceDispatches++;
        } else {
          this.statistics.multipleScatteringDispatches++;
        }
      }
    } finally {
      pass.end();
    }
    this._encoded = true;
  }
  /** Settle only after the original Backend submit/discard has completed; serial advancement is the authority.
   * Modification: Codex,2026-10-31 — report retirement of an accepted obsolete generation so its owner can prepare the still-desired quality.
   * @returns Whether an accepted stale candidate was retired. This transition does not change active generation; the owner must not wait for a generation-change notification.
   */
  endFrame(): boolean {
    if (this._submissionStart === undefined) {
      return false;
    }
    const submitted = this._encoded && this.backend.frameSubmissionSerial !== this._submissionStart;
    this._submissionStart = undefined;
    this._encoded = false;
    const result = this.scheduler.endFrame(submitted);
    if (result.stale && result.completed !== undefined) {
      this._release(result.completed.resources);
    }
    if (result.retired !== undefined) {
      this._release(result.retired.resources);
    }
    return result.stale;
  }
  /**
   * @returns No value; close this owner without device/queue ownership. Pending native work releases late results instead of publishing.
   * @throws Error while the real frame still borrows its resources.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    if (this._submissionStart !== undefined) {
      throw new Error('Settle the original frame before destroying its atmosphere medium.');
    }
    this._destroyed = true;
    if (this._pending !== undefined) {
      this._pending.cancelled = true;
    }
    const candidate = this.scheduler.cancelCandidate();
    if (candidate !== undefined) {
      this._release(candidate.resources);
    }
    if (this.scheduler.active !== undefined) {
      this._release(this.scheduler.active.resources);
      this.scheduler.active = undefined;
    }
    this._resources.destroy();
    const resources = this._static;
    this._static = undefined;
    if (resources !== undefined) {
      for (const kernel of [resources.transmittance, resources.multipleScattering]) {
        this.backend.pipelineCompiler.release(kernel.pipeline);
        this.backend.shaderCompiler.release(kernel.module);
      }
    }
  }
  /**
   * @private Native setup is shared and retained per owner; current/candidate textures are never part of shader identity.
   */
  private async _ensureStatic(): Promise<void> {
    if (this._setup === undefined) {
      this._setup = this._prepareStatic();
    }
    await this._setup;
  }
  /**
   * @private Acquire exact native modules/layouts/pipelines through the existing preparation system, cleaning all partially acquired handles.
   */
  private async _prepareStatic(): Promise<void> {
    const modules: ShaderModuleHandle[] = [];
    const pipelines: PipelineHandle<GPUComputePipeline>[] = [];
    try {
      const packer = new UniformPacker({
        members: [
          ...vectorMembers.map((name) => ({ name, type: 'vec4<f32>' })),
          { name: 'inverseProjection', type: 'mat4x4<f32>' },
          { name: 'inverseViewRotation', type: 'mat4x4<f32>' },
        ],
      });
      const reference = await createUniformLayoutReference(packer);
      this._active();
      const empty = await this.backend.bindGroupLayouts.getOrCreate({ entries: [] });
      const uniform = await this.backend.bindGroupLayouts.getOrCreate({
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: reference.blockSize },
          },
        ],
      });
      this._active();
      const emptyGroup = await this.backend.createBindGroup({ layout: empty.layout, entries: [] });
      this._active();
      const tMaterial = await this.backend.bindGroupLayouts.getOrCreate({
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
          },
        ],
      });
      const mMaterial = await this.backend.bindGroupLayouts.getOrCreate({
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.COMPUTE,
            texture: { sampleType: 'unfilterable-float', viewDimension: '2d', multisampled: false },
          },
          {
            binding: 1,
            visibility: GPUShaderStage.COMPUTE,
            storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
          },
        ],
      });
      this._active();
      const tLayout = await this.backend.pipelineLayouts.getOrCreate([empty, uniform, tMaterial, empty]);
      const mLayout = await this.backend.pipelineLayouts.getOrCreate([empty, uniform, mMaterial, empty]);
      this._active();
      const tSource = await createShaderSource({
        id: 'mapzeta/atmosphere/transmittance',
        stage: 'compute',
        code: atmosphereMediumCode + '\n' + transmittanceCode,
        entryPoints: ['atmosphereComputeMain'],
      });
      const mSource = await createShaderSource({
        id: 'mapzeta/atmosphere/multiple-scattering',
        stage: 'compute',
        code: atmosphereMediumCode + '\n' + multipleCode,
        entryPoints: ['atmosphereComputeMain'],
      });
      this._active();
      const tModule = await this.backend.shaderCompiler.acquireModule({ source: tSource });
      modules.push(tModule);
      this._active();
      const mModule = await this.backend.shaderCompiler.acquireModule({ source: mSource });
      modules.push(mModule);
      this._active();
      const tPipeline = await this.backend.pipelineCompiler.acquireCompute({
        layout: tLayout,
        compute: { module: tModule, entryPoint: 'atmosphereComputeMain' },
      });
      pipelines.push(tPipeline);
      this._active();
      const mPipeline = await this.backend.pipelineCompiler.acquireCompute({
        layout: mLayout,
        compute: { module: mModule, entryPoint: 'atmosphereComputeMain' },
      });
      pipelines.push(mPipeline);
      this._active();
      this._static = {
        empty: emptyGroup,
        uniform,
        transmittance: { module: tModule, material: tMaterial, pipeline: tPipeline },
        multipleScattering: { module: mModule, material: mMaterial, pipeline: mPipeline },
        packer,
        reference,
      };
    } catch (error) {
      for (const pipeline of pipelines) {
        this.backend.pipelineCompiler.release(pipeline);
      }
      for (const module of modules) {
        this.backend.shaderCompiler.release(module);
      }
      throw error;
    }
  }
  /**
   * @private Prepare one complete resource/binding/parameter table. Re-check actual cancellation/device ownership after each asynchronous native boundary.
   */
  private async _prepare(pending: Pending): Promise<void> {
    let storage: AtmosphereMediumStorage | undefined;
    let buffer: GPUBuffer | undefined;
    const bindings: BindGroupRecord[] = [];
    try {
      await this._ensureStatic();
      this._check(pending);
      const resources = this._static!;
      const resolved = pending.resolved;
      storage = this._resources.createMedium(resolved, this.scheduler.active?.resources.storage);
      const stride = resources.packer.getDynamicStride(
        this.backend.device.limits.minUniformBufferOffsetAlignment
      );
      const tCount = storage.reusedTransmittance ? 0 : Math.ceil(resolved.quality.transmittance[1] / 8);
      const mCount = Math.ceil(resolved.quality.multipleScattering[1] / 4);
      const bytes = new Uint8Array((tCount + mCount) * stride);
      const values = createAtmosphereUniformValues(resolved);
      const tOffsets: Uint32Array<ArrayBuffer>[] = [];
      const mOffsets: Uint32Array<ArrayBuffer>[] = [];
      for (let index = 0; index < tCount; index++) {
        const row = index * 8;
        values.dispatch[0] = row;
        values.dispatch[1] = Math.min(8, resolved.quality.transmittance[1] - row);
        values.dispatch[2] = resolved.quality.transmittance[2];
        values.dispatch[3] = 0;
        resources.packer.pack(values, bytes, index * stride);
        tOffsets.push(new Uint32Array([index * stride]));
      }
      for (let index = 0; index < mCount; index++) {
        const row = index * 4;
        const offset = (tCount + index) * stride;
        values.dispatch[0] = row;
        values.dispatch[1] = Math.min(4, resolved.quality.multipleScattering[1] - row);
        values.dispatch[2] = resolved.quality.multipleScattering[2];
        values.dispatch[3] = resolved.quality.multipleScattering[3];
        resources.packer.pack(values, bytes, offset);
        mOffsets.push(new Uint32Array([offset]));
      }
      buffer = this.backend.createBufferResource({
        label: 'MapZeta atmosphere prepared medium uniforms',
        size: bytes.byteLength,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      this.backend.device.queue.writeBuffer(buffer, 0, bytes);
      const uniform = await this.backend.bindGroups.getOrCreate({
        layout: resources.uniform,
        bindings: [
          {
            binding: 0,
            resource: this.backend.resources.get(buffer),
            staticSize: resources.reference.blockSize,
          },
        ],
      });
      bindings.push(uniform);
      this._check(pending);
      let transmittance: BindGroupRecord | undefined;
      if (!storage.reusedTransmittance) {
        transmittance = await this.backend.bindGroups.getOrCreate({
          layout: resources.transmittance.material,
          bindings: [{ binding: 0, resource: this.backend.resources.get(storage.transmittance.view) }],
        });
        bindings.push(transmittance);
        this._check(pending);
      }
      const multipleScattering = await this.backend.bindGroups.getOrCreate({
        layout: resources.multipleScattering.material,
        bindings: [
          { binding: 0, resource: this.backend.resources.get(storage.transmittance.view) },
          { binding: 1, resource: this.backend.resources.get(storage.multipleScattering.view) },
        ],
      });
      bindings.push(multipleScattering);
      this._check(pending);
      this.scheduler.beginCandidate({
        resolved,
        reusedTransmittance: storage.reusedTransmittance,
        transmittance: storage.transmittance,
        multipleScattering: storage.multipleScattering,
        storage,
        dispatch: {
          buffer,
          uniform,
          transmittance,
          multipleScattering,
          transmittanceOffsets: tCount === 0 ? this._noOffsets : tOffsets,
          multipleScatteringOffsets: mOffsets,
        },
      });
    } catch (error) {
      for (const binding of bindings) {
        this._releaseBinding(binding);
      }
      if (buffer !== undefined && !this.backend.destroyed) {
        this.backend.releaseBufferResource(buffer);
      }
      if (storage !== undefined) {
        this._resources.releaseMedium(storage);
      }
      if (!this._destroyed && !pending.cancelled) {
        this._failure = error;
      }
      throw error;
    } finally {
      if (this._pending === pending) {
        this._pending = undefined;
      }
    }
  }
  /**
   * @private Resource release follows complete medium ownership, not JS wrapper GC; a shared compatible T survives until its final retained generation retires.
   */
  private _release(prepared: PreparedAtmosphereMedium): void {
    this._releaseBinding(prepared.dispatch.uniform);
    if (prepared.dispatch.transmittance !== undefined) {
      this._releaseBinding(prepared.dispatch.transmittance);
    }
    this._releaseBinding(prepared.dispatch.multipleScattering);
    if (!this.backend.destroyed) {
      this.backend.releaseBufferResource(prepared.dispatch.buffer);
    }
    this._resources.releaseMedium(prepared.storage);
  }
  /**
   * @private Temporary candidate bindings should not remain in the ready-idle LRU after their parameter buffer lifetime closes.
   */
  private _releaseBinding(binding: BindGroupRecord): void {
    this.backend.bindGroups.release(binding);
    if (this.backend.bindGroups.getReferenceCount(binding.key) === 0) {
      this.backend.bindGroups.invalidate(binding.key);
    }
  }
  /**
   * @private Native work cannot be canceled once executing; late completion must not allocate/publish for an owner disabled while awaiting it.
   */
  private _check(pending: Pending): void {
    this._active();
    if (pending.cancelled) {
      throw new DOMException('Atmosphere medium preparation was cancelled.', 'AbortError');
    }
  }
  /**
   * @private Only actual owner/device state is checked at a frame/async boundary; stable configuration and matrix structure are not revisited.
   */
  private _active(): void {
    if (this._destroyed || this.backend.destroyed || this.backend.deviceGeneration !== this._generation) {
      throw new Error('Atmosphere medium is destroyed or generation-stale.');
    }
  }
}
