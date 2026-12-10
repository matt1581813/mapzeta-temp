import { PreparedResourceIds } from './PreparedResourceIds.js';
import { captureShaderFields, captureShaderStrings, isShaderSource } from './ShaderSource.js';
import type { ShaderLimitName, ShaderSource } from './ShaderSource.js';
import { createShaderDiagnostic } from './ShaderDiagnostic.js';
import type { ShaderDiagnostic } from './ShaderDiagnostic.js';
import {
  createCompilationReport,
  mergeCompilationDiagnostics,
  ShaderCompilationError,
} from './CompilationReport.js';
import { mapCompilationMessages } from './mapCompilationMessages.js';
import type { ShaderModuleCache, ShaderModuleCompileResult } from './ShaderModuleCache.js';
import type { ShaderModuleHandle } from './ShaderModuleHandle.js';

/** The existing Scene Backend supplies the only native factory, cache and device-loss coordinator. */
export interface ShaderCompilerBackend {
  readonly deviceGeneration: number;
  readonly destroyed: boolean;
  readonly shaderModules: ShaderModuleCache;
  readonly device: {
    readonly features: { has(feature: string): boolean };
    readonly limits: Readonly<Partial<Record<ShaderLimitName, number>>>;
    pushErrorScope(filter: GPUErrorFilter): void;
    popErrorScope(): Promise<GPUError | null>;
  };
  createShaderModule(descriptor: GPUShaderModuleDescriptor): GPUShaderModule;
}
interface CompileRequest {
  readonly source: ShaderSource;
  readonly entryPoints: readonly string[];
  readonly label?: string;
}
const requestFields = new Set(['source', 'entryPointSet', 'label']);

/** Prepares actual WGSL modules outside the draw loop, preserving native diagnostics and ownership. */
export class ShaderCompiler {
  private readonly _ids = new PreparedResourceIds();
  readonly cache: ShaderModuleCache;
  private readonly _backend: ShaderCompilerBackend;
  private readonly _deviceGeneration: number;
  private _destroyed = false;

  /**
   * @param options The actual existing Backend; no device replacement or independent loss listener is installed.
   * @throws TypeError for a missing Backend.
   */
  constructor(options: { readonly backend: ShaderCompilerBackend }) {
    if (options.backend === undefined) {
      throw new TypeError('Shader compiler requires the existing backend owner.');
    }
    this._backend = options.backend;
    this._deviceGeneration = options.backend.deviceGeneration;
    this.cache = options.backend.shaderModules;
  }

  /**
   * Acquire one shared native compilation using an admitted immutable CPU source.
   * @param options source, optional declared entryPointSet and debug label; caller descriptors/keys/generations are rejected.
   * @returns Referenced ready handle from the Backend's existing module cache; release after preparing consumers.
   * @throws ShaderCompilationError for real source/device/native failures, or TypeError for malformed requests.
   */
  async acquireModule(options: unknown): Promise<ShaderModuleHandle> {
    const request = _captureRequest(options);
    this._assertAlive();
    const identity = this._ids.acquire(
      JSON.stringify([this._deviceGeneration, request.source.key, request.entryPoints])
    );
    this._assertAlive();
    let handle: ShaderModuleHandle | undefined;
    try {
      handle = await this.cache.acquireModule({
        moduleKey: identity.id,
        deviceGeneration: this._deviceGeneration,
        stage: request.source.stage,
        /** A cache miss owns one native compile; label is diagnostic-only and excluded from identity. */
        compile: (pending) => this._compile(request, pending),
      });
      // A device/loss observer can run after cache publication but before this acquire continuation.
      this._ids.retain(handle, identity);
      this._assertActive(handle);
      return handle;
    } catch (error) {
      if (handle !== undefined) {
        this.cache.release(handle);
      }
      throw error;
    }
  }

  /**
   * @param handle Acquired Backend module reference.
   * @returns Remaining references; a final release drops the native module, which has no destroy API.
   */
  release(handle: ShaderModuleHandle): number {
    return this.cache.release(handle);
  }
  /**
   * @returns Whether this compiler's device lifetime was permanently retired.
   */
  isDestroyed(): boolean {
    return this._destroyed;
  }
  /**
   * @param info Actual loss/retirement reason forwarded by the Backend.
   * @returns Count of invalidated module handles; no native listener is added.
   */
  markDeviceLost(info?: { readonly message: string }): number {
    if (this._destroyed) {
      return 0;
    }
    this._destroyed = true;
    return this.cache.markDeviceLost(info);
  }
  /**
   * @returns Detached explicit cache statistics; not a per-frame snapshot.
   */
  getStatistics(): ReturnType<ShaderModuleCache['getStatistics']> {
    return this.cache.getStatistics();
  }
  /** Release this generation's logical cache ownership; caller-held references remain releasable.
   * @returns No value.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this.cache.destroy();
  }

  /**
   * @private Compile once, validate received native evidence, then publish a CPU-only report with the actual native module.
   */
  private async _compile(
    request: CompileRequest,
    handle: ShaderModuleHandle
  ): Promise<ShaderModuleCompileResult> {
    this._assertActive(handle);
    const source = request.source;
    const capabilities = this._capabilityDiagnostics(source, handle);
    const cpuDiagnostics = mergeCompilationDiagnostics(source.diagnostics, capabilities.blockers);
    if (cpuDiagnostics.some(_isError)) {
      throw this._failure(source, handle, cpuDiagnostics);
    }

    let module: GPUShaderModule | undefined;
    let info: Promise<GPUCompilationInfo> | undefined;
    let nativeFailure: unknown;
    let nativeFailed = false;
    this._backend.device.pushErrorScope('validation');
    try {
      module = this._backend.createShaderModule({ code: source.code, label: request.label ?? source.id });
      info = module.getCompilationInfo();
    } catch (error) {
      nativeFailed = true;
      nativeFailure = error;
    }
    // Invoke pop synchronously, before awaiting either result. Parallel preparations cannot share/interleave scopes.
    const validation = this._backend.device.popErrorScope();
    const [infoResult, validationResult] = await Promise.allSettled([info, validation]);
    this._assertActive(handle);
    if (nativeFailed) {
      throw this._nativeFailure(
        source,
        handle,
        'webgpu-shader-module-create-failed',
        nativeFailure,
        capabilities.warnings
      );
    }
    if (infoResult.status === 'rejected') {
      throw this._nativeFailure(
        source,
        handle,
        'webgpu-shader-compilation-info-failed',
        infoResult.reason,
        capabilities.warnings
      );
    }
    if (validationResult.status === 'rejected') {
      throw this._nativeFailure(
        source,
        handle,
        'webgpu-shader-validation-failed',
        validationResult.reason,
        capabilities.warnings
      );
    }
    const received: unknown = infoResult.value;
    if (!_validCompilationInfo(received)) {
      throw this._nativeFailure(
        source,
        handle,
        'webgpu-shader-compilation-info-invalid',
        new Error(
          'GPUShaderModule.getCompilationInfo() must return an object with valid native message rows.'
        ),
        capabilities.warnings
      );
    }
    const gpuDiagnostics = mapCompilationMessages({
      messages: received.messages,
      stage: source.stage,
      moduleKey: handle.moduleKey,
      deviceGeneration: this._deviceGeneration,
      ...(source.sourceMap === undefined ? {} : { sourceMap: source.sourceMap }),
    });
    const diagnostics = mergeCompilationDiagnostics(
      source.diagnostics,
      gpuDiagnostics,
      validationResult.value === null
        ? undefined
        : [
            this._diagnostic(
              source,
              handle,
              'webgpu-shader-module-validation-error',
              validationResult.value.message,
              'error'
            ),
          ],
      capabilities.warnings
    );
    if (diagnostics.some(_isError)) {
      throw this._failure(source, handle, diagnostics);
    }
    const report = createCompilationReport({
      status: 'ready',
      moduleKey: handle.moduleKey,
      stage: source.stage,
      deviceGeneration: this._deviceGeneration,
      diagnostics,
    });
    return { module: module!, report };
  }

  /**
   * @private Compare only captured requirements to actual granted limits/features; no adapter maxima or per-frame work.
   */
  private _capabilityDiagnostics(
    source: ShaderSource,
    handle: ShaderModuleHandle
  ): { blockers: ShaderDiagnostic[]; warnings: ShaderDiagnostic[] } {
    const blockers: ShaderDiagnostic[] = [];
    const warnings: ShaderDiagnostic[] = [];
    for (const name of Object.keys(source.requiredLimits) as ShaderLimitName[]) {
      const required = source.requiredLimits[name]!;
      const actual = this._backend.device.limits[name];
      // Alignment limits are maxima on permitted offsets: a smaller granted alignment is more capable.
      if (
        actual === undefined ||
        (name === 'minUniformBufferOffsetAlignment' || name === 'minStorageBufferOffsetAlignment'
          ? actual > required
          : actual < required)
      ) {
        blockers.push(
          this._diagnostic(
            source,
            handle,
            'webgpu-limit-insufficient',
            `Required ${name}=${required}; granted device limit is ${actual ?? 'unavailable'}.`,
            'error'
          )
        );
      }
    }
    for (const feature of source.requiredFeatures) {
      if (!this._backend.device.features.has(feature)) {
        blockers.push(
          this._diagnostic(
            source,
            handle,
            'webgpu-feature-missing',
            `Required WebGPU device feature is unavailable: ${feature}.`,
            'error'
          )
        );
      }
    }
    if (source.sampledTextures.length > 0) {
      warnings.push(
        this._diagnostic(
          source,
          handle,
          'texture-view-compatibility-unverified',
          'Concrete texture-view compatibility remains unverified until the actual binding is prepared.',
          'warning'
        )
      );
    }
    return { blockers, warnings };
  }

  /**
   * @private Preserve earlier CPU diagnostics when translating a concrete native failure at its receiving boundary.
   */
  private _nativeFailure(
    source: ShaderSource,
    handle: ShaderModuleHandle,
    code: string,
    error: unknown,
    warnings: readonly ShaderDiagnostic[]
  ): ShaderCompilationError {
    const diagnostic = this._diagnostic(
      source,
      handle,
      code,
      error instanceof Error ? error.message : String(error),
      'error'
    );
    return this._failure(
      source,
      handle,
      mergeCompilationDiagnostics(source.diagnostics, [diagnostic], warnings)
    );
  }
  /**
   * @private Build one failed report from admitted rows; primary cause is the first error, even after warnings.
   */
  private _failure(
    source: ShaderSource,
    handle: ShaderModuleHandle,
    diagnostics: readonly ShaderDiagnostic[]
  ): ShaderCompilationError {
    const report = createCompilationReport({
      status: 'failed',
      moduleKey: handle.moduleKey,
      stage: source.stage,
      deviceGeneration: this._deviceGeneration,
      diagnostics,
    });
    return new ShaderCompilationError(report.diagnostics.find(_isError)!.message, report);
  }
  /**
   * @private Capture concrete native/capability evidence as immutable CPU diagnostic context.
   */
  private _diagnostic(
    source: ShaderSource,
    handle: ShaderModuleHandle,
    code: string,
    message: string,
    severity: 'error' | 'warning'
  ): ShaderDiagnostic {
    return createShaderDiagnostic({
      category: 'module',
      stage: source.stage,
      sourceId: source.id,
      code,
      message,
      severity,
      moduleKey: handle.moduleKey,
      deviceGeneration: this._deviceGeneration,
    });
  }
  /**
   * @private Awaited native/hash results lose their owner proof when the Backend advances generation or retires.
   */
  private _assertAlive(): void {
    if (
      !this._destroyed &&
      (this._backend.destroyed || this._backend.deviceGeneration !== this._deviceGeneration)
    ) {
      this.markDeviceLost({ message: 'Shader compiler Backend device generation was retired.' });
    }
    if (this._destroyed) {
      throw new Error('Shader compiler is destroyed or stale.');
    }
  }
  /**
   * @private Explicit entry invalidation also cancels a still-live device's pending result.
   */
  private _assertActive(handle: ShaderModuleHandle): void {
    this._assertAlive();
    if (handle.state === 'stale' || handle.state === 'destroyed') {
      throw handle.error!;
    }
  }
}

/**
 * @private Admit the caller request once, then retain only the actual source factory's immutable identity.
 */
function _captureRequest(options: unknown): CompileRequest {
  const raw = captureShaderFields(options, requestFields, 'Shader compile request');
  if (!isShaderSource(raw.source)) {
    throw new TypeError('source must be an admitted ShaderSource from this receiver.');
  }
  if (raw.label !== undefined && typeof raw.label !== 'string') {
    throw new TypeError('Shader compile label must be a string.');
  }
  const source = raw.source;
  const entryPoints =
    raw.entryPointSet === undefined
      ? source.entryPoints.slice()
      : captureShaderStrings(raw.entryPointSet, 'entryPointSet').slice();
  if (entryPoints.length === 0 || entryPoints.some((entry) => !source.entryPoints.includes(entry))) {
    throw new TypeError('entryPointSet must select declared source entry points.');
  }
  entryPoints.sort();
  Object.freeze(entryPoints);
  return { source, entryPoints, ...(raw.label === undefined ? {} : { label: raw.label }) };
}
/**
 * @private Native compilation-info is a fresh external boundary; malformed evidence must never certify readiness.
 */
function _validCompilationInfo(value: unknown): value is { readonly messages: readonly unknown[] } {
  if (
    value === null ||
    typeof value !== 'object' ||
    !Array.isArray((value as { messages?: unknown }).messages)
  ) {
    return false;
  }
  for (const row of (value as { messages: unknown[] }).messages) {
    if (row === null || typeof row !== 'object') {
      return false;
    }
    const message = row as { type?: unknown; message?: unknown };
    if (
      (message.type !== 'error' && message.type !== 'warning' && message.type !== 'info') ||
      typeof message.message !== 'string'
    ) {
      return false;
    }
  }
  return true;
}
/**
 * @private Diagnostics admitted by the CPU/native boundary carry their established severity.
 */
function _isError(diagnostic: ShaderDiagnostic): boolean {
  return diagnostic.severity === 'error';
}
