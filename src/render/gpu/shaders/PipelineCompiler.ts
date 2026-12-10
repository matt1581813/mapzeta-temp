import { PipelineCache } from './PipelineCache.js';
import type { PipelineHandle, NativePipeline } from './PipelineHandle.js';
import { captureComputePipeline, captureRenderPipeline } from './PipelineDescriptor.js';
import type { CapturedPipeline, PipelineDescriptorOwner } from './PipelineDescriptor.js';
import { PreparedResourceIds } from './PreparedResourceIds.js';
import { createPipelineReport, PipelineCompilationError } from './PipelineReport.js';
import { createShaderDiagnostic } from './ShaderDiagnostic.js';
import { PipelineWarmupScheduler } from './PipelineWarmupScheduler.js';

/** Fixed native async factories on the original Scene Backend; no independent GPU device/loss subscriptions. */
export interface PipelineCompilerBackend extends PipelineDescriptorOwner {
  createRenderPipelineAsync(descriptor: GPURenderPipelineDescriptor): Promise<GPURenderPipeline>;
  createComputePipelineAsync(descriptor: GPUComputePipelineDescriptor): Promise<GPUComputePipeline>;
}
/** Single pipeline-preparation coordinator, with separate typed render/compute native identity domains. */
export class PipelineCompiler {
  readonly renderCache: PipelineCache<GPURenderPipeline>;
  readonly computeCache: PipelineCache<GPUComputePipeline>;
  private readonly _backend: PipelineCompilerBackend;
  private readonly _deviceGeneration: number;
  private readonly _ids = new PreparedResourceIds();
  private readonly _computeHandles = new WeakSet<object>();
  private _destroyed = false;
  private _warmup: PipelineWarmupScheduler | undefined;

  /**
   * @param options Existing Backend, supplying only native async pipeline factories.
   * @throws TypeError when the owner is missing.
   */
  constructor(options: { readonly backend: PipelineCompilerBackend }) {
    if (options.backend === undefined) {
      throw new TypeError('Pipeline compiler requires the existing backend owner.');
    }
    this._backend = options.backend;
    this._deviceGeneration = options.backend.deviceGeneration;
    this.renderCache = new PipelineCache({ deviceGeneration: this._deviceGeneration });
    this.computeCache = new PipelineCache({ deviceGeneration: this._deviceGeneration });
  }
  /**
   * @param options Owned layout/vertex stage and optional fragment, primitive, depth, multisample and label; see captureRenderPipeline.
   * @returns Referenced native render pipeline.
   * @throws Error for invalid requests, native rejection or retired ownership.
   * Modification: Codex,2026-10-31 — share the same one-time capture/consumption path with queued warmup;ordinary preparation remains immediate.
   */
  async acquireRender(options: unknown): Promise<PipelineHandle<GPURenderPipeline>> {
    return await this.acquireCapturedRender(this.captureRender(options));
  }
  /** Lazily owned default render warmup queue;ordinary frames create no queue or scheduling work. */
  get warmup(): PipelineWarmupScheduler {
    this._assertAlive();
    return (this._warmup ??= new PipelineWarmupScheduler({ compiler: this }));
  }
  /**
   * @internal Capture at the sole render-request boundary before queued or immediate compilation.
   * @param options Original owned layout/stage/state request.
   * @returns Detached state plus one module borrow per stage.
   * @throws Actual request/owner admission error;the recipient must consume or release this capture exactly once.
   */
  captureRender(options: unknown): CapturedPipeline<GPURenderPipelineDescriptor> {
    this._assertAlive();
    return captureRenderPipeline(this._backend, options);
  }
  /**
   * @internal Consume an already captured request without validating,cloning or serializing it again.
   * @param prepared Compiler-issued capture transferred by immediate preparation or this Compiler's scheduler.
   * @returns Referenced ready native render pipeline;all captured module borrows release on actual settlement.
   * @throws Native/cache/device retirement errors via the Promise;no early cancellation of real native work.
   */
  acquireCapturedRender(
    prepared: CapturedPipeline<GPURenderPipelineDescriptor>
  ): Promise<PipelineHandle<GPURenderPipeline>> {
    return this._acquire(prepared, this.renderCache, 'render', (descriptor) =>
      this._backend.createRenderPipelineAsync(descriptor)
    );
  }
  /**
   * @internal Release a capture discarded before compilation,or settled by the original Compiler path.
   * @param prepared Same-Compiler capture whose module ownership is being returned exactly once.
   * @returns No value;no repeated descriptor checks or native calls occur here.
   */
  releasePreparation(prepared: CapturedPipeline<unknown>): void {
    for (const module of prepared.modules) {
      this._backend.shaderModules.release(module);
    }
  }
  /**
   * @param options Owned layout/compute stage plus optional label; see captureComputePipeline.
   * @returns Referenced native compute pipeline.
   * @throws Error for invalid requests, native rejection or retired ownership.
   */
  async acquireCompute(options: unknown): Promise<PipelineHandle<GPUComputePipeline>> {
    this._assertAlive();
    const prepared = captureComputePipeline(this._backend, options);
    return await this._acquire(prepared, this.computeCache, 'compute', (descriptor) =>
      this._backend.createComputePipelineAsync(descriptor)
    );
  }
  /**
   * @param key Already prepared render identity.
   * @returns Referenced ready pipeline or undefined; no hashing/native work.
   * @throws Error for a retired Backend generation.
   */
  acquireReadyRender(key: string): PipelineHandle<GPURenderPipeline> | undefined {
    this._assertAlive();
    return this.renderCache.acquireReadyPipeline(key);
  }
  /**
   * @param key Already prepared compute identity.
   * @returns Referenced ready pipeline or undefined; no hashing/native work.
   * @throws Error for a retired Backend generation.
   */
  acquireReadyCompute(key: string): PipelineHandle<GPUComputePipeline> | undefined {
    this._assertAlive();
    return this.computeCache.acquireReadyPipeline(key);
  }
  /**
   * @param handle Consumer-owned pipeline reference, including a logically retired one.
   * @returns Remaining references; both caches check identity without inspecting descriptors.
   */
  release<T extends NativePipeline>(handle: PipelineHandle<T>): number {
    return this._computeHandles.has(handle)
      ? this.computeCache.release(handle as unknown as PipelineHandle<GPUComputePipeline>)
      : this.renderCache.release(handle as unknown as PipelineHandle<GPURenderPipeline>);
  }
  /**
   * @returns Whether this immutable device coordinator was retired.
   */
  isDestroyed(): boolean {
    return this._destroyed;
  }
  /**
   * @param info Actual Backend loss/invalidation reason.
   * @returns Total invalidated native pipeline handles across both domains.
   * Modification: Codex,2026-10-31 — close the owned queue before native-cache retirement;running work retains its true completion lifetime.
   */
  markDeviceLost(info?: { readonly message: string }): number {
    if (this._destroyed) {
      return 0;
    }
    this._destroyed = true;
    this._warmup?.destroy();
    return this.renderCache.markDeviceLost(info) + this.computeCache.markDeviceLost(info);
  }
  /** Revoke the owned queue and both caches without additional native/listener ownership.
   * @returns No value.
   * Modification: Codex,2026-10-31 — release queued preparation borrows immediately and let already-running native creation settle normally.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._warmup?.destroy();
    this.renderCache.destroy();
    this.computeCache.destroy();
  }

  /**
   * @private Hash/compile outside the frame loop; the preparation borrows modules until every async outcome settles.
   */
  private async _acquire<T extends NativePipeline, Descriptor>(
    prepared: CapturedPipeline<Descriptor>,
    cache: PipelineCache<T>,
    kind: 'compute' | 'render',
    create: (descriptor: Descriptor) => Promise<T>
  ): Promise<PipelineHandle<T>> {
    let handle: PipelineHandle<T> | undefined;
    try {
      const identity = this._ids.acquire(prepared.serializedIdentity);
      this._assertAlive();
      handle = await cache.acquirePipeline({
        pipelineKey: identity.id,
        deviceGeneration: this._deviceGeneration,
        compile: (pending) => this._compile(prepared.descriptor, pending, kind, create),
      });
      this._ids.retain(handle, identity);
      if (kind === 'compute') {
        this._computeHandles.add(handle);
      }
      this._assertActive(handle);
      return handle;
    } catch (error) {
      if (handle !== undefined) {
        cache.release(handle);
      }
      throw error;
    } finally {
      this.releasePreparation(prepared);
    }
  }
  /**
   * @private Native asynchronous creation is the only accepted implementation; capture failures as typed immutable CPU evidence.
   */
  private async _compile<T extends NativePipeline, Descriptor>(
    descriptor: Descriptor,
    handle: PipelineHandle<T>,
    kind: 'compute' | 'render',
    create: (descriptor: Descriptor) => Promise<T>
  ): Promise<{ pipeline: T; report: ReturnType<typeof createPipelineReport> }> {
    this._assertActive(handle);
    try {
      const request = create(descriptor);
      if (request === null || typeof request?.then !== 'function') {
        throw new Error(
          'Native pipeline creation requires the asynchronous capability; synchronous fallback is unsupported.'
        );
      }
      const pipeline = await request;
      this._assertActive(handle);
      if (pipeline === undefined || pipeline === null) {
        throw new Error('Native asynchronous pipeline creation returned no pipeline.');
      }
      return { pipeline, report: createPipelineReport(handle, 'ready') };
    } catch (error) {
      this._assertActive(handle);
      throw new PipelineCompilationError(
        createPipelineReport(handle, 'failed', [
          createShaderDiagnostic({
            category: 'pipeline',
            code: `webgpu-${kind}-pipeline-create-failed`,
            severity: 'error',
            message: error instanceof Error ? error.message : String(error),
            pipelineKey: handle.pipelineKey,
            deviceGeneration: this._deviceGeneration,
          }),
        ])
      );
    }
  }
  /**
   * @private Actual generation changes after awaits permanently revoke both native identity domains.
   */
  private _assertAlive(): void {
    if (
      !this._destroyed &&
      (this._backend.destroyed || this._backend.deviceGeneration !== this._deviceGeneration)
    ) {
      this.markDeviceLost({ message: 'Pipeline Backend device generation was retired.' });
    }
    if (this._destroyed) {
      throw new Error('Pipeline compiler is destroyed or stale.');
    }
  }
  /**
   * @private Explicit pipeline cancellation is independent of module JS wrapper lifetime; native pipeline owns its compiled dependencies.
   */
  private _assertActive(handle: { readonly state: string; readonly error: Error | undefined }): void {
    this._assertAlive();
    if (handle.state === 'stale' || handle.state === 'destroyed') {
      throw handle.error!;
    }
  }
}
