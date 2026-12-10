import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { SceneFrameInspection } from '../../../src/render/pipeline/contracts/SceneFrameEffect.js';
import texture2dCode from './shaders/fingerprintTexture2d.wgsl';
import textureArrayCode from './shaders/fingerprintTextureArray.wgsl';
import uniformCode from './shaders/fingerprintUniform.wgsl';

/** Explicit diagnostic input;RGBA8 parent views are sampled without a sampler,filtering or sRGB conversion. */
export interface TextureFingerprintRequest {
  readonly kind: 'texture';
  readonly key: string;
  readonly texture: GPUTexture;
  readonly dimension: '2d' | '2d-array';
  readonly layer: number;
}
/** The two actual raw surface ABIs,borrowed at their real static/dynamic effective offset. */
export interface UniformFingerprintRequest {
  readonly kind: 'uniform';
  readonly key: string;
  readonly buffer: GPUBuffer;
  readonly offset: number;
  readonly byteLength: 144 | 12320;
}
export type FingerprintRequest = TextureFingerprintRequest | UniformFingerprintRequest;
/** Detached GPU bytes;native views/buffers never leave the Scene Worker. */
export interface FingerprintResult {
  readonly kind: 'texture' | 'uniform';
  readonly key: string;
  readonly mip?: number;
  readonly width?: number;
  readonly height?: number;
  readonly layer?: number;
  readonly data: Uint8Array<ArrayBuffer>;
}
interface Program {
  readonly layout: GPUBindGroupLayout;
  readonly pipeline: GPUComputePipeline;
}
interface Job {
  readonly program: Program;
  readonly group: GPUBindGroup;
  readonly offset: Uint32Array<ArrayBuffer>;
  readonly x: number;
  readonly y: number;
}
interface Span {
  readonly kind: 'texture' | 'uniform';
  readonly key: string;
  readonly offset: number;
  readonly bytes: number;
  readonly mip?: number;
  readonly width?: number;
  readonly height?: number;
  readonly layer?: number;
}
interface Batch {
  state: 'queued' | 'encoded' | 'accepted' | 'reading' | 'failed';
  readonly jobs: Job[];
  readonly spans: Span[];
  readonly bytes: number;
  readonly accepted: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  error: unknown;
}

/** Bounded test-only native fingerprint owner;implements the existing same-encoder inspection contract.
 * All configuration/layout/resource work happens at create/capture. Ordinary frames create no diagnostic pass when idle.
 */
export class GpuTextureFingerprint implements SceneFrameInspection {
  private readonly _generation: number;
  private readonly _alignment: number;
  private readonly _sourceAlignment: number;
  private readonly _parameterWords: Uint32Array<ArrayBuffer>;
  private _storage: GPUBuffer | undefined;
  private _readback: GPUBuffer | undefined;
  private _parameters: GPUBuffer | undefined;
  private _texture2d: Program | undefined;
  private _textureArray: Program | undefined;
  private _uniform144: Program | undefined;
  private _uniformMaterial: Program | undefined;
  private _pending: Batch | undefined;
  private _closed = false;
  private _captures = 0;
  private _accepted = 0;
  private _failed = 0;
  private _encoded = 0;
  private _maps = 0;
  private _bytes = 0;
  /**
   * @private Capture fixed device facts before any frame inspection is installed.
   */
  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _maximumBytes: number,
    private readonly _maximumDispatches: number
  ) {
    this._generation = _backend.deviceGeneration;
    this._sourceAlignment = _backend.device.limits.minUniformBufferOffsetAlignment;
    this._alignment = Math.max(32, this._sourceAlignment);
    this._parameterWords = new Uint32Array((_maximumDispatches * this._alignment) / 4);
  }

  /** Create four cold programs and fixed storage/readback/parameter buffers on the existing Scene GPU owner.
   * @param backend Existing sole native GPU owner.
   * @param limits Positive fixed output bytes(max16MiB) and dispatch capacity(max256);two output buffers stay<=32MiB.
   * @returns Prepared diagnostic inspection;caller explicitly installs it using setFrameInspection.
   * @throws Invalid limits or actual native preparation failure after owned cleanup.
   */
  static async create(
    backend: WebGPUBackend,
    limits: { maximumBatchBytes: number; maximumDispatches: number }
  ): Promise<GpuTextureFingerprint> {
    if (
      !Number.isSafeInteger(limits.maximumBatchBytes) ||
      limits.maximumBatchBytes < 4 ||
      limits.maximumBatchBytes > 16 * 1024 * 1024 ||
      limits.maximumBatchBytes % 4 !== 0 ||
      !Number.isSafeInteger(limits.maximumDispatches) ||
      limits.maximumDispatches < 1 ||
      limits.maximumDispatches > 256
    ) {
      throw new RangeError('Invalid fixed fingerprint capacity');
    }
    const owner = new GpuTextureFingerprint(backend, limits.maximumBatchBytes, limits.maximumDispatches);
    try {
      await owner._initialize();
      return owner;
    } catch (error) {
      owner.destroy();
      throw error;
    }
  }

  /**
   * @returns Detached diagnostic counters only at explicit boundaries;not a frame-time statistics publisher.
   */
  get statistics() {
    return {
      captures: this._captures,
      acceptedChunks: this._accepted,
      failedChunks: this._failed,
      encodedChunks: this._encoded,
      mapCount: this._maps,
      readBytes: this._bytes,
      maximumBatchBytes: this._maximumBytes,
      maximumDispatches: this._maximumDispatches,
      bufferBytes: this._closed ? 0 : this._maximumBytes * 2 + this._parameterWords.byteLength,
      closed: this._closed,
      pending: this._pending !== undefined,
    };
  }

  /** Read actual native texels/allmips or fixed UBO words after the original Scene submit accepts this diagnostic chunk.
   * @param requests At most16textures/8uniforms;all external dimensions/layers/offsets are captured and checked here only.
   * @returns Detached exact GPU bytes grouped by texture mip or uniform span;no CPU shadow is used as output.
   * @throws Unsupported input/overlap/capacity,native validation,discarded submit,loss or destruction;never returns stale readback as success.
   */
  async capture(requests: readonly FingerprintRequest[]): Promise<FingerprintResult[]> {
    this._live();
    if (this._pending !== undefined) {
      throw new Error('A fingerprint chunk is already active');
    }
    const batch = this._prepare(requests);
    this._pending = batch;
    this._captures++;
    let mapped = false;
    const readback = this._readback!;
    try {
      this._backend.device.queue.writeBuffer(
        this._parameters!,
        0,
        this._parameterWords.buffer,
        0,
        batch.jobs.length * this._alignment
      );
      await batch.accepted;
      this._live();
      batch.state = 'reading';
      this._maps++;
      await readback.mapAsync(GPUMapMode.READ, 0, batch.bytes);
      mapped = true;
      // Native errors may arrive after submit acceptance;do not label invalid GPU bytes as a successful fingerprint.
      if (batch.error !== undefined) {
        throw batch.error;
      }
      const bytes = new Uint8Array(readback.getMappedRange(0, batch.bytes)).slice();
      this._bytes += bytes.length;
      return batch.spans.map((span) => ({
        kind: span.kind,
        key: span.key,
        ...(span.mip === undefined
          ? {}
          : { mip: span.mip, width: span.width!, height: span.height!, layer: span.layer! }),
        data: bytes.subarray(span.offset, span.offset + span.bytes),
      }));
    } catch (error) {
      this._failed++;
      throw error;
    } finally {
      if (mapped) {
        readback.unmap();
      }
      batch.jobs.length = 0;
      batch.spans.length = 0;
      if (this._pending === batch) {
        this._pending = undefined;
      }
    }
  }

  /** Encode a queued diagnostic chunk once on the original Scene encoder;idle frames add no pass or allocation.
   * @param encoder Actual original frame encoder,borrowed after surface rendering.
   * @returns No value;one compute pass and one storage→readback copy,never a submit or queue wait.
   * @throws Actual native encode error to the ordinary Scene error boundary.
   */
  encode(encoder: GPUCommandEncoder): void {
    const batch = this._pending;
    if (batch?.state !== 'queued') {
      return;
    }
    batch.state = 'encoded';
    const pass = encoder.beginComputePass({ label: 'Diagnostic sampled texture/uniform fingerprint' });
    let current: Program | undefined;
    for (const job of batch.jobs) {
      if (current !== job.program) {
        current = job.program;
        pass.setPipeline(current.pipeline);
      }
      pass.setBindGroup(0, job.group, job.offset);
      pass.dispatchWorkgroups(job.x, job.y);
    }
    pass.end();
    encoder.copyBufferToBuffer(this._storage!, 0, this._readback!, 0, batch.bytes);
    this._encoded++;
  }

  /** Settle using the real backend submission result,including a rejection after encoding.
   * @param submitted True only when the original queue accepted this frame.
   * @returns No value;capture is allowed to map only after acceptance.
   */
  endFrame(submitted: boolean): void {
    const batch = this._pending;
    if (batch?.state !== 'encoded') {
      return;
    }
    if (submitted) {
      batch.state = 'accepted';
      this._accepted++;
      batch.resolve();
    } else {
      batch.state = 'failed';
      batch.reject(new Error('Fingerprint frame was not accepted'));
    }
  }

  /** Release this diagnostic's bounded buffers and references;the caller retains all borrowed source resources.
   * @returns No value;pending capture rejects and native map is cancelled by buffer destruction.
   */
  destroy(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    this._cancel(new Error('Fingerprint owner was destroyed'));
    this._pending = undefined;
    this._backend.device.removeEventListener('uncapturederror', this._onError);
    // A destroyed parent already retired every registered buffer;otherwise this explicit child owner retires its own three buffers.
    if (!this._backend.destroyed) {
      if (this._parameters !== undefined) {
        this._backend.releaseBufferResource(this._parameters);
      }
      if (this._readback !== undefined) {
        this._backend.releaseBufferResource(this._readback);
      }
      if (this._storage !== undefined) {
        this._backend.releaseBufferResource(this._storage);
      }
    }
    this._parameters = undefined;
    this._readback = undefined;
    this._storage = undefined;
    this._texture2d = undefined;
    this._textureArray = undefined;
    this._uniform144 = undefined;
    this._uniformMaterial = undefined;
  }

  /**
   * @private Prepare explicit native programs/buffers once;no code/layout generation occurs in encode.
   */
  private async _initialize(): Promise<void> {
    const backend = this._backend;
    this._storage = backend.createBufferResource({
      label: 'Diagnostic fingerprint storage',
      size: this._maximumBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    this._readback = backend.createBufferResource({
      label: 'Diagnostic fingerprint readback',
      size: this._maximumBytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    this._parameters = backend.createBufferResource({
      label: 'Diagnostic fingerprint parameters',
      size: this._parameterWords.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._texture2d = await this._program(texture2dCode, {
      binding: 0,
      visibility: GPUShaderStage.COMPUTE,
      texture: { sampleType: 'float', viewDimension: '2d' },
    });
    this._textureArray = await this._program(textureArrayCode, {
      binding: 0,
      visibility: GPUShaderStage.COMPUTE,
      texture: { sampleType: 'float', viewDimension: '2d-array' },
    });
    this._uniform144 = await this._program(uniformCode.replace('/*VECTOR_COUNT*/', '9'), {
      binding: 0,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: 'uniform', minBindingSize: 144 },
    });
    this._uniformMaterial = await this._program(uniformCode.replace('/*VECTOR_COUNT*/', '770'), {
      binding: 0,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: 'uniform', minBindingSize: 12320 },
    });
    this._live();
    backend.device.addEventListener('uncapturederror', this._onError);
    // Device loss is an actual asynchronous ownership transition;it must release a capture waiting for a frame that can no longer arrive.
    void backend.device.lost.then((info) =>
      this._cancel(new Error('Fingerprint device lost: ' + info.message))
    );
  }
  /**
   * @private Compile one of the four actual input ABIs at cold creation.
   */
  private async _program(code: string, source: GPUBindGroupLayoutEntry): Promise<Program> {
    const device = this._backend.device;
    const layout = device.createBindGroupLayout({
      entries: [
        source,
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 32 },
        },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage', minBindingSize: 4 } },
      ],
    });
    const module = device.createShaderModule({ label: 'Diagnostic input fingerprint', code });
    try {
      const pipeline = await device.createComputePipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
        compute: { module, entryPoint: 'main' },
      });
      return { layout, pipeline };
    } catch (error) {
      const info = await module.getCompilationInfo();
      throw new Error(
        'Fingerprint shader preparation failed: ' +
          info.messages
            .map((message) => message.lineNum + ':' + message.linePos + ' ' + message.message)
            .join('\n') +
          '\n' +
          String(error),
        { cause: error }
      );
    }
  }
  /**
   * @private Enforce entry/resource ownership after real native awaits,never on a stable frame.
   */
  private _live(): void {
    if (this._closed || this._backend.destroyed || this._backend.deviceGeneration !== this._generation) {
      throw new Error('Fingerprint GPU owner is retired');
    }
  }
  /**
   * @private Preserve actionable native failures without suppressing the ordinary device error event.
   */
  private readonly _onError = (event: GPUUncapturedErrorEvent): void => {
    this._cancel(event.error);
  };
  /**
   * @private Mark only a real pending diagnostic lifetime;already accepted map work also retains the failure for its read boundary.
   */
  private _cancel(error: unknown): void {
    const batch = this._pending;
    if (batch !== undefined) {
      batch.error = error;
      batch.reject(error);
    }
  }

  /**
   * @private Admit new capture inputs and build their finite native groups/parameter prefixes before a frame can encode them.
   */
  private _prepare(requests: readonly FingerprintRequest[]): Batch {
    const jobs: Job[] = [];
    const spans: Span[] = [];
    let bytes = 0;
    let textures = 0;
    let uniforms = 0;
    if (requests.length === 0) {
      throw new RangeError('Fingerprint needs actual inputs');
    }
    for (const request of requests) {
      if (typeof request.key !== 'string' || request.key.length === 0) {
        throw new TypeError('Fingerprint key must identify an actual input');
      }
      if (request.kind === 'texture') {
        const texture = request.texture;
        const dimension = request.dimension;
        const layer = request.layer;
        if (
          ++textures > 16 ||
          texture.dimension !== '2d' ||
          texture.format !== 'rgba8unorm' ||
          (texture.usage & GPUTextureUsage.TEXTURE_BINDING) === 0 ||
          (dimension !== '2d' && dimension !== '2d-array') ||
          !Number.isSafeInteger(layer) ||
          layer < 0 ||
          layer >= texture.depthOrArrayLayers ||
          (dimension === '2d' && (texture.depthOrArrayLayers !== 1 || layer !== 0))
        ) {
          throw new TypeError('Unsupported raw sampled fingerprint input/layer');
        }
        const program = dimension === '2d' ? this._texture2d! : this._textureArray!;
        const view = texture.createView({ dimension, format: 'rgba8unorm' });
        const group = this._group(program, view);
        for (let mip = 0; mip < texture.mipLevelCount; mip++) {
          const width = Math.max(1, texture.width >> mip);
          const height = Math.max(1, texture.height >> mip);
          const length = width * height * 4;
          this._capacity(jobs.length, bytes + length);
          this._parametersFor(jobs.length, width, height, mip, layer, bytes / 4, length / 4);
          jobs.push({
            program,
            group,
            offset: new Uint32Array([jobs.length * this._alignment]),
            x: Math.ceil(width / 8),
            y: Math.ceil(height / 8),
          });
          spans.push({
            kind: 'texture',
            key: request.key,
            offset: bytes,
            bytes: length,
            mip,
            width,
            height,
            layer,
          });
          bytes += length;
        }
      } else if (request.kind === 'uniform') {
        const { buffer, offset, byteLength } = request;
        if (
          ++uniforms > 8 ||
          (buffer.usage & GPUBufferUsage.UNIFORM) === 0 ||
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          offset % this._sourceAlignment !== 0 ||
          (byteLength !== 144 && byteLength !== 12320) ||
          offset + byteLength > buffer.size
        ) {
          throw new TypeError('Unsupported actual uniform span');
        }
        this._capacity(jobs.length, bytes + byteLength);
        const program = byteLength === 144 ? this._uniform144! : this._uniformMaterial!;
        const group = this._group(program, { buffer, offset, size: byteLength });
        this._parametersFor(jobs.length, 0, 0, 0, 0, bytes / 4, byteLength / 4);
        jobs.push({
          program,
          group,
          offset: new Uint32Array([jobs.length * this._alignment]),
          x: Math.ceil(byteLength / 256),
          y: 1,
        });
        spans.push({ kind: 'uniform', key: request.key, offset: bytes, bytes: byteLength });
        bytes += byteLength;
      } else {
        throw new TypeError('Unsupported fingerprint request kind');
      }
    }
    let resolve: () => void;
    let reject: (error: unknown) => void;
    const accepted = new Promise<void>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return {
      state: 'queued',
      jobs,
      spans,
      bytes,
      accepted,
      resolve: resolve!,
      reject: reject!,
      error: undefined,
    };
  }
  /**
   * @private Resource capacity is checked once per new capture prefix,not during dispatch.
   */
  private _capacity(index: number, bytes: number): void {
    if (index >= this._maximumDispatches || bytes > this._maximumBytes) {
      throw new RangeError('Fixed fingerprint chunk capacity exceeded');
    }
  }
  /**
   * @private Write prepared32-byte parameter words into the fixed aligned CPU buffer at capture entry.
   */
  private _parametersFor(
    index: number,
    width: number,
    height: number,
    mip: number,
    layer: number,
    destination: number,
    words: number
  ): void {
    const offset = (index * this._alignment) / 4;
    this._parameterWords.set([width, height, mip, layer, destination, words, 0, 0], offset);
  }
  /**
   * @private Bind one real borrowed texture/uniform source and the two shared diagnostic buffers.
   */
  private _group(program: Program, resource: GPUBindingResource): GPUBindGroup {
    return this._backend.device.createBindGroup({
      layout: program.layout,
      entries: [
        { binding: 0, resource },
        { binding: 1, resource: { buffer: this._parameters!, offset: 0, size: 32 } },
        { binding: 2, resource: { buffer: this._storage!, offset: 0, size: this._maximumBytes } },
      ],
    });
  }
}
