import { Cartesian3, Matrix4 } from '@cesium/core';
import type { Camera } from 'C:/gitcode/web/mapzeta/src/render/scene/Camera.js';
import type { FramePipeline } from 'C:/gitcode/web/mapzeta/src/render/pipeline/FramePipeline.js';
import type { WebGPUBackend } from 'C:/gitcode/web/mapzeta/src/render/gpu/WebGPUBackend.js';
import { GpuTimestampCapture } from 'C:/gitcode/web/mapzeta/tests/browser/shared/GpuTimestampCapture.js';

interface Phase {
  moving: boolean;
  frames: number;
  index: number;
  rows: Float64Array;
  before: unknown;
  after: unknown;
  resolve(): void;
}

/** Test-only bounded observer; the existing pipeline/rAF/queue remain the sole frame owners. */
export class NativeGpuLodBatchMeasurement {
  private readonly _capture: GpuTimestampCapture;
  private readonly _origin: Cartesian3;
  private readonly _local = new Cartesian3();
  private readonly _position = new Cartesian3();
  private readonly _direction = new Cartesian3();
  private readonly _up = new Cartesian3();
  private readonly _right = new Cartesian3();
  private readonly _northUp: Cartesian3;
  private readonly _render: (timestamp: number) => void;
  private _phase: Phase | undefined;
  private _timing = false;
  private _selectionMs = 0;

  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _camera: Camera,
    pipeline: FramePipeline,
    private readonly _placement: Matrix4,
    private readonly _snapshot: () => unknown,
    selector: {
      prepareFrame(camera: Camera, height: number): void;
      encode(encoder: GPUCommandEncoder): void;
    },
    adapterSupported: boolean
  ) {
    this._origin = Matrix4.getTranslation(_placement, new Cartesian3());
    this._northUp = Matrix4.multiplyByPointAsVector(_placement, Cartesian3.UNIT_Z, new Cartesian3());
    this._capture = new GpuTimestampCapture(_backend.device, { enabled: true, adapterSupported });
    this._render = pipeline.render.bind(pipeline);
    pipeline.render = (timestamp) => this._frame(timestamp);
    const gpuPrepare = selector.prepareFrame.bind(selector);
    selector.prepareFrame = (camera, height) => {
      const start = performance.now();
      gpuPrepare(camera, height);
      this._selectionMs += performance.now() - start;
    };
    const gpuEncode = selector.encode.bind(selector);
    selector.encode = (encoder) => {
      const start = performance.now();
      gpuEncode(encoder);
      this._selectionMs += performance.now() - start;
    };
    const create = _backend.device.createCommandEncoder.bind(_backend.device);
    _backend.device.createCommandEncoder = (descriptor) => {
      const encoder = create(descriptor);
      if (!this._timing) {
        return encoder;
      }
      const render = encoder.beginRenderPass.bind(encoder);
      encoder.beginRenderPass = (value) => {
        const token = this._capture.beginPass('render', value.label ?? null);
        const pass = render({ ...value, timestampWrites: token!.timestampWrites });
        const end = pass.end.bind(pass);
        pass.end = () => {
          end();
          this._capture.endPass(encoder, token);
        };
        return pass;
      };
      const compute = encoder.beginComputePass.bind(encoder);
      encoder.beginComputePass = (value) => {
        const token = this._capture.beginPass('compute', value?.label ?? null);
        const pass = compute({ ...value, timestampWrites: token!.timestampWrites });
        const end = pass.end.bind(pass);
        pass.end = () => {
          end();
          this._capture.endPass(encoder, token);
        };
        return pass;
      };
      return encoder;
    };
  }

  /** One fixed-size raw CPU window; rows are [start, rAF timestamp, complete CPU wall, selection/encode CPU wall]. */
  async measure(moving: boolean, frames: number, warmupFrames: number) {
    let phase!: Phase;
    await new Promise<void>((resolve) => {
      phase = {
        moving,
        frames,
        index: -warmupFrames,
        rows: new Float64Array(frames * 4),
        before: undefined,
        after: undefined,
        resolve,
      };
      this._phase = phase;
    });
    return {
      timeOrigin: performance.timeOrigin,
      frames,
      moving,
      rows: Array.from(phase.rows),
      before: phase.before,
      after: phase.after,
    };
  }

  /** Separately instrument 64 real frames, then copy/map once outside the CPU measurement window. */
  async gpuWindow(moving: boolean) {
    if (!this._capture.capabilities.supported) {
      return { state: 'unavailable', capabilities: this._capture.capabilities };
    }
    this._capture.beginCapture({ maximumPassesPerFrame: 9, maximumCaptureFrames: 64 });
    this._timing = true;
    try {
      await this.measure(moving, 64, 0);
    } finally {
      this._timing = false;
    }
    return this._capture.endCapture();
  }

  destroy(): void {
    this._capture.destroy();
  }

  /** @private Numeric trajectory and observation are identical for both selection modes. */
  private _frame(timestamp: number): void {
    const phase = this._phase;
    if (phase === undefined) {
      this._render(timestamp);
      return;
    }
    if (phase.index === 0) {
      phase.before = this._snapshot();
    }
    const start = performance.now();
    this._selectionMs = 0;
    if (phase.moving) {
      this._move(phase.index / (phase.frames - 1));
    }
    if (this._timing) {
      this._capture.beginFrame(this._backend.frameSubmissionSerial + 1);
    }
    this._render(timestamp);
    if (this._timing) {
      this._capture.endFrame();
    }
    if (phase.index >= 0) {
      const offset = phase.index * 4;
      phase.rows[offset] = start;
      phase.rows[offset + 1] = timestamp;
      phase.rows[offset + 2] = performance.now() - start;
      phase.rows[offset + 3] = this._selectionMs;
    }
    if (++phase.index === phase.frames) {
      this._phase = undefined;
      phase.after = this._snapshot();
      phase.resolve();
    }
  }

  /** @private Retained ECEF pose containers; no external Camera descriptor is rebuilt for each benchmark frame. */
  private _move(progress: number): void {
    const angle = progress * 2 * Math.PI;
    const distance = 50 + 2475 * (1 - Math.cos(angle));
    Cartesian3.fromElements(Math.sin(angle) * distance * 0.25, -distance, distance * 0.12, this._local);
    Matrix4.multiplyByPoint(this._placement, this._local, this._position);
    Cartesian3.normalize(Cartesian3.subtract(this._origin, this._position, this._direction), this._direction);
    Cartesian3.normalize(Cartesian3.cross(this._direction, this._northUp, this._right), this._right);
    Cartesian3.normalize(Cartesian3.cross(this._right, this._direction, this._up), this._up);
    this._camera.poseForInput(this._position, this._direction, this._up, this._right);
  }
}
