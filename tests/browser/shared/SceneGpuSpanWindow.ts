import { GpuTimestampCapture } from './GpuTimestampCapture.js';
import type { TimestampCaptureResult } from './GpuTimestampCapture.js';

/** Diagnostic-only whole-frame GPU interval.Two empty timestamp marker passes
 * enclose the original work,including texture copies before the first render
 * pass.Both variants pay these markers;ordinary product graphs never import it.
 */
export class SceneGpuSpanWindow {
  private readonly _capture: GpuTimestampCapture;
  private readonly _rows = new Float64Array(64 * 10);
  private readonly _start: GPUComputePassDescriptor = { label: 'Diagnostic frame span begin' };
  private readonly _end: GPUComputePassDescriptor = { label: 'Diagnostic frame span end' };
  private readonly _native = {
    render: GPUCommandEncoder.prototype.beginRenderPass,
    compute: GPUCommandEncoder.prototype.beginComputePass,
    encoder: GPUDevice.prototype.createCommandEncoder,
    submit: GPUQueue.prototype.submit,
    borrow: GPUCanvasContext.prototype.getCurrentTexture,
    done: GPUQueue.prototype.onSubmittedWorkDone,
  };
  private _armed = false;
  private _active = false;
  private _reading = false;
  private _closed = false;
  private _moving = false;
  private _warmup = 0;
  private _frames = 0;
  private _cpuStart = 0;
  private _startedEpoch = 0;
  private _endedEpoch = 0;
  private _renders = 0;
  private _computes = 0;
  private _encoders = 0;
  private _submits = 0;
  private _borrows = 0;
  private _waits = 0;
  private _resolve: (() => void) | undefined;
  private _reject: ((error: unknown) => void) | undefined;

  /**
   * @param device Original sole Scene device,with timestamp-query admitted once at diagnostic creation.
   */
  constructor(device: GPUDevice) {
    this._capture = new GpuTimestampCapture(device, { enabled: true, adapterSupported: true });
    const owner = this;
    const native = this._native;
    GPUCommandEncoder.prototype.beginRenderPass = function (descriptor) {
      if (owner._active) {
        owner._renders++;
      }
      return native.render.call(this, descriptor);
    };
    GPUCommandEncoder.prototype.beginComputePass = function (descriptor) {
      if (owner._active) {
        owner._computes++;
      }
      return native.compute.call(this, descriptor);
    };
    GPUDevice.prototype.createCommandEncoder = function (descriptor) {
      if (owner._active) {
        owner._encoders++;
      }
      return native.encoder.call(this, descriptor);
    };
    GPUQueue.prototype.submit = function (commands) {
      native.submit.call(this, commands);
      if (owner._active) {
        owner._submits++;
      }
    };
    GPUCanvasContext.prototype.getCurrentTexture = function () {
      if (owner._active) {
        owner._borrows++;
      }
      return native.borrow.call(this);
    };
    GPUQueue.prototype.onSubmittedWorkDone = function () {
      if (owner._active) {
        owner._waits++;
      }
      return native.done.call(this);
    };
  }
  /** Moving applies during the eight warmup and64 measured real frames. */
  get moving(): boolean {
    return this._armed && this._moving;
  }
  /** Number of successfully recorded frames in the current explicit window. */
  get frames(): number {
    return this._frames;
  }
  /**
   * @returns Whether this original frame is inside the measured part of the explicit window.
   */
  beforeFrame(): boolean {
    if (!this._armed) {
      return false;
    }
    if (this._warmup > 0) {
      this._warmup--;
      return false;
    }
    this._active = true;
    this._renders = this._computes = this._encoders = this._submits = this._borrows = this._waits = 0;
    this._capture.beginFrame(null);
    this._cpuStart = performance.now();
    if (this._frames === 0) {
      this._startedEpoch = performance.timeOrigin + this._cpuStart;
    }
    return true;
  }
  /**
   * @param encoder Original encoder before any Scene GPU work.
   * @returns No value;adds one diagnostic timestamp marker.
   */
  beginMarker(encoder: GPUCommandEncoder): void {
    if (this._active) {
      this._marker(encoder, this._start);
    }
  }
  /**
   * @param encoder Original encoder after all Scene work and before its original finish/submit.
   * @returns No value;adds the matching diagnostic marker.
   */
  endMarker(encoder: GPUCommandEncoder): void {
    if (this._active) {
      this._marker(encoder, this._end);
    }
  }
  /**
   * @param timestamp Actual native rAF timestamp.
   * @param before Original serial before rendering.
   * @param after Original accepted serial after rendering.
   * @returns Whether the64-frame window just completed.
   */
  afterFrame(timestamp: number, before: number, after: number): boolean {
    if (!this._active) {
      return false;
    }
    const cpu = performance.now() - this._cpuStart;
    this._capture.endFrame();
    this._active = false;
    const offset = this._frames * 10;
    this._rows[offset] = timestamp;
    this._rows[offset + 1] = cpu;
    this._rows[offset + 2] = before;
    this._rows[offset + 3] = after;
    this._rows[offset + 4] = this._renders;
    this._rows[offset + 5] = this._computes;
    this._rows[offset + 6] = this._encoders;
    this._rows[offset + 7] = this._submits;
    this._rows[offset + 8] = this._borrows;
    this._rows[offset + 9] = this._waits;
    this._frames++;
    if (
      after !== before + 1 ||
      this._encoders !== 1 ||
      this._submits !== 1 ||
      this._borrows !== 1 ||
      this._waits !== 0
    ) {
      this.abort(new Error('GPU span changed original encoder/submit/borrow/wait contract'));
      return false;
    }
    if (this._frames !== 64) {
      return false;
    }
    this._endedEpoch = performance.timeOrigin + performance.now();
    this._armed = false;
    this._resolve?.();
    this._resolve = undefined;
    this._reject = undefined;
    return true;
  }
  /**
   * @param error Actual native/frame failure.
   * @returns No value;rejects only the explicitly armed capture.
   */
  abort(error: unknown): void {
    if (!this._armed) {
      return;
    }
    if (this._active) {
      this._capture.abortFrame();
    }
    this._active = false;
    this._armed = false;
    this._reject?.(error);
    this._resolve = undefined;
    this._reject = undefined;
  }
  /**
   * @param moving Whether the module applies its original finite Camera action.
   * @returns Fixed numeric rows/realGPU queries;only after64 accepted frames is one readback submitted.
   * @throws Overlap,retirement or actual native failure.
   */
  async measure(moving: boolean): Promise<{
    gpu: TimestampCaptureResult;
    rows: number[];
    columns: number;
    startedEpoch: number;
    endedEpoch: number;
    markersPerFrame: number;
  }> {
    if (this._closed || this._armed || this._reading) {
      throw new Error('GPU span owner is closed or already measuring');
    }
    this._capture.beginCapture({ maximumPassesPerFrame: 2, maximumCaptureFrames: 64 });
    this._rows.fill(0);
    this._warmup = 8;
    this._frames = 0;
    this._moving = moving;
    this._armed = true;
    await new Promise<void>((resolve, reject) => {
      this._resolve = resolve;
      this._reject = reject;
    });
    this._reading = true;
    try {
      const gpu = await this._capture.endCapture();
      return {
        gpu,
        rows: Array.from(this._rows),
        columns: 10,
        startedEpoch: this._startedEpoch,
        endedEpoch: this._endedEpoch,
        markersPerFrame: 2,
      };
    } finally {
      this._reading = false;
    }
  }
  /** Restore only this layer of diagnostic wrappers before the underlying fixture restores its own owners.
   * @returns No value;all query resources retire once.
   */
  destroy(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    this.abort(new Error('GPU span owner closed'));
    this._capture.destroy();
    GPUCommandEncoder.prototype.beginRenderPass = this._native.render;
    GPUCommandEncoder.prototype.beginComputePass = this._native.compute;
    GPUDevice.prototype.createCommandEncoder = this._native.encoder;
    GPUQueue.prototype.submit = this._native.submit;
    GPUCanvasContext.prototype.getCurrentTexture = this._native.borrow;
    GPUQueue.prototype.onSubmittedWorkDone = this._native.done;
  }
  /**
   * @private Reuse the prepared descriptor/token;resolve on the same original encoder before lane reuse.
   */
  private _marker(encoder: GPUCommandEncoder, descriptor: GPUComputePassDescriptor): void {
    const token = this._capture.beginPass('compute', descriptor.label!);
    if (token === undefined) {
      throw new Error('GPU span marker capacity exceeded');
    }
    descriptor.timestampWrites = token.timestampWrites;
    encoder.beginComputePass(descriptor).end();
    this._capture.endPass(encoder, token);
  }
}
