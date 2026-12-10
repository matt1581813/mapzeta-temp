import { GpuTimestampCapture, type TimestampPassToken } from '../shared/GpuTimestampCapture.js';

/** Same-encoder diagnostic adapted from the accepted imageryGpuWorkload entry;no product entry imports it. */
export class NativeGeometryGpuWindow {
  private readonly _capture: GpuTimestampCapture;
  private readonly _rows = new Float64Array(64 * 8);
  private _computeCopies = new WeakMap<GPUComputePassDescriptor, GPUComputePassDescriptor>();
  private _copies = new WeakMap<GPURenderPassDescriptor, GPURenderPassDescriptor>();
  private readonly _native = {
    compute: GPUCommandEncoder.prototype.beginComputePass,
    computeEnd: GPUComputePassEncoder.prototype.end,
    render: GPUCommandEncoder.prototype.beginRenderPass,
    end: GPURenderPassEncoder.prototype.end,
    encoder: GPUDevice.prototype.createCommandEncoder,
    submit: GPUQueue.prototype.submit,
    current: GPUCanvasContext.prototype.getCurrentTexture,
    done: GPUQueue.prototype.onSubmittedWorkDone,
  };
  private _armed = false;
  private _active = false;
  private _closed = false;
  private _warmup = 0;
  private _frames = 0;
  private _started = 0;
  private _passes = 0;
  private _encoders = 0;
  private _submits = 0;
  private _borrows = 0;
  private _waits = 0;
  private _encoder: GPUCommandEncoder | undefined;
  private _token: TimestampPassToken | undefined;
  private _resolve: (() => void) | undefined;
  private _reject: ((error: unknown) => void) | undefined;

  /**
   * @param device The existing sole Scene device with timestamp-query admitted at creation.
   */
  constructor(device: GPUDevice) {
    this._capture = new GpuTimestampCapture(device, { enabled: true, adapterSupported: true });
    const owner = this;
    const native = this._native;
    GPUCommandEncoder.prototype.beginRenderPass = function (descriptor) {
      let copy = owner._copies.get(descriptor);
      if (owner._armed && copy === undefined) {
        copy = { ...descriptor };
        owner._copies.set(descriptor, copy);
      } else if (copy !== undefined) {
        for (const key in copy) {
          if (!(key in descriptor)) {
            delete (copy as unknown as Record<string, unknown>)[key];
          }
        }
        Object.assign(copy, descriptor);
      }
      if (!owner._active) {
        return native.render.call(this, descriptor);
      }
      owner._passes++;
      const token = owner._capture.beginPass('render', descriptor.label ?? null);
      if (token === undefined) {
        throw new Error('Coverage GPU pass capacity exceeded');
      }
      owner._encoder = this;
      owner._token = token;
      copy!.timestampWrites = token.timestampWrites;
      return native.render.call(this, copy!);
    };
    GPUCommandEncoder.prototype.beginComputePass = function (descriptor = {}) {
      let copy = owner._computeCopies.get(descriptor);
      if (!copy) {
        copy = { ...descriptor };
        owner._computeCopies.set(descriptor, copy);
      }
      if (!owner._active) {
        return native.compute.call(this, descriptor);
      }
      owner._passes++;
      const token = owner._capture.beginPass('compute', descriptor.label ?? null);
      if (token === undefined) {
        throw new Error('Geometry GPU pass capacity exceeded');
      }
      owner._encoder = this;
      owner._token = token;
      copy.timestampWrites = token.timestampWrites;
      return native.compute.call(this, copy);
    };
    GPUComputePassEncoder.prototype.end = function () {
      native.computeEnd.call(this);
      if (owner._active) {
        owner._capture.endPass(owner._encoder!, owner._token);
        owner._encoder = undefined;
        owner._token = undefined;
      }
    };
    GPURenderPassEncoder.prototype.end = function () {
      native.end.call(this);
      if (owner._active) {
        owner._capture.endPass(owner._encoder!, owner._token);
        owner._encoder = undefined;
        owner._token = undefined;
      }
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
      return native.current.call(this);
    };
    GPUQueue.prototype.onSubmittedWorkDone = function () {
      if (owner._active) {
        owner._waits++;
      }
      return native.done.call(this);
    };
  }

  /**
   * @param serial Existing accepted Scene serial before its normal render call.
   * @returns Whether this frame is measured.
   */
  beforeFrame(serial: number): boolean {
    if (!this._armed) {
      return false;
    }
    if (this._warmup !== 0) {
      this._warmup--;
      return false;
    }
    this._active = true;
    this._passes = this._encoders = this._submits = this._borrows = this._waits = 0;
    this._started = performance.now();
    this._capture.beginFrame(serial + 1);
    return true;
  }
  /**
   * @param timestamp Original native rAF timestamp.
   * @param before Accepted serial before render.
   * @param after Actual accepted serial after render.
   */
  afterFrame(timestamp: number, before: number, after: number): void {
    if (!this._active) {
      return;
    }
    this._capture.endFrame();
    const offset = this._frames * 8;
    this._rows[offset] = timestamp;
    this._rows[offset + 1] = performance.now() - this._started;
    this._rows[offset + 2] = before;
    this._rows[offset + 3] = after;
    this._rows[offset + 4] = this._passes;
    this._rows[offset + 5] = this._encoders;
    this._rows[offset + 6] = this._submits;
    this._rows[offset + 7] = this._borrows;
    this._active = false;
    this._frames++;
    if (this._waits !== 0 || after !== before + 1) {
      this.abort(new Error('Coverage window changed the original submit/queue-wait contract'));
      return;
    }
    if (this._frames === 64) {
      this._armed = false;
      this._resolve?.();
      this._resolve = undefined;
      this._reject = undefined;
    }
  }
  /**
   * @param error Actual failed frame/native operation. Reject only an armed explicit measurement.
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
  /** Fixed64-frame/8-frame warmup capture;query readback is once after recording,never once per frame. */
  async measure() {
    if (this._closed || this._armed) {
      throw new Error('Coverage timestamp owner is closed or already armed');
    }
    this._capture.beginCapture({ maximumPassesPerFrame: 4, maximumCaptureFrames: 64 });
    this._frames = 0;
    this._warmup = 8;
    this._rows.fill(0);
    this._armed = true;
    await new Promise<void>((resolve, reject) => {
      this._resolve = resolve;
      this._reject = reject;
    });
    const gpu = await this._capture.endCapture();
    return {
      gpu,
      rows: Array.from(this._rows),
      columns: 8,
      frames: this._frames,
      queueCompletionCalls: 0,
      scope: 'Same original encoder/pass/submit;one out-of-window query copy/map',
    };
  }
  /** Manual diagnostic cleanup and Backend disposal may both reach this same owner. */
  destroy(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    this.abort(new Error('Coverage timestamp owner destroyed'));
    this._capture.destroy();
    GPUCommandEncoder.prototype.beginComputePass = this._native.compute;
    GPUComputePassEncoder.prototype.end = this._native.computeEnd;
    GPUCommandEncoder.prototype.beginRenderPass = this._native.render;
    GPURenderPassEncoder.prototype.end = this._native.end;
    GPUDevice.prototype.createCommandEncoder = this._native.encoder;
    GPUQueue.prototype.submit = this._native.submit;
    GPUCanvasContext.prototype.getCurrentTexture = this._native.current;
    GPUQueue.prototype.onSubmittedWorkDone = this._native.done;
    this._copies = new WeakMap();
  }
}
