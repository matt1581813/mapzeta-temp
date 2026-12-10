import { Cartesian3, Matrix4 } from '@cesium/core';
import type { Camera } from '../../../src/render/scene/Camera.js';
import type { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';

export const nativeCpuMarks = [
  'start',
  'moveEnd',
  'prepareStart',
  'prepareEnd',
  'drawStart',
  'beginEnd',
  'renderStart',
  'renderEnd',
  'flushStart',
  'flushEnd',
  'nativeEndStart',
  'submitStart',
  'submitEnd',
  'nativeEndEnd',
  'drawEnd',
  'end',
  'encodeStart',
  'encodeEnd',
] as const;

interface Phase {
  readonly moving: boolean;
  readonly frames: number;
  index: number;
  readonly rows: Float64Array;
  readonly marks: Float64Array;
  before: unknown;
  after: unknown;
  bundleBefore: unknown;
  bundleAfter: unknown;
  resolve(): void;
}

/** Test-only coarse boundary observer. No per-draw clocks, extra submits, GPU readbacks or product changes. */
export class NativeGpuLodBatchMeasurement {
  private readonly _origin: Cartesian3;
  private readonly _local = new Cartesian3();
  private readonly _position = new Cartesian3();
  private readonly _direction = new Cartesian3();
  private readonly _up = new Cartesian3();
  private readonly _right = new Cartesian3();
  private readonly _northUp: Cartesian3;
  private readonly _render: (timestamp: number) => void;
  private readonly _marks = new Float64Array(nativeCpuMarks.length);
  private _phase: Phase | undefined;
  private _recording = false;
  private _packetFacts: { draws: number; uniqueBindings: number; ranges: number } | undefined;
  private readonly _timer: { crossOriginIsolated: boolean; minimumObservedStepMs: number | null };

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
    _adapterSupported: boolean
  ) {
    this._origin = Matrix4.getTranslation(_placement, new Cartesian3());
    this._northUp = Matrix4.multiplyByPointAsVector(_placement, Cartesian3.UNIT_Z, new Cartesian3());
    this._timer = _probeTimer();
    this._render = pipeline.render.bind(pipeline);
    pipeline.render = (timestamp) => this._frame(timestamp);
    const prepare = selector.prepareFrame.bind(selector);
    selector.prepareFrame = (camera, height) => {
      this._stamp(2);
      prepare(camera, height);
      this._stamp(3);
    };
    const encode = selector.encode.bind(selector);
    selector.encode = (encoder) => {
      this._stamp(16);
      encode(encoder);
      this._stamp(17);
    };
    const draw = _backend.draw.bind(_backend);
    _backend.draw = (draws, view, base) => {
      // FramePipeline lends a complete draw array. Capture its fixed fixture identities before any timed window.
      if (this._packetFacts === undefined) {
        const bindings = new Set();
        let ranges = 0;
        for (const packet of draws!) {
          bindings.add(packet.bindings);
          if (packet.bundleRange !== undefined) {
            ranges++;
          }
        }
        this._packetFacts = { draws: draws!.length, uniqueBindings: bindings.size, ranges };
      }
      this._stamp(4);
      draw(draws, view, base);
      this._stamp(14);
    };
    const begin = _backend.beginFrame.bind(_backend);
    _backend.beginFrame = () => {
      const encoder = begin();
      this._stamp(5);
      return encoder;
    };
    const renderStart = _backend.renderBundles.beginPass.bind(_backend.renderBundles);
    _backend.renderBundles.beginPass = (pass) => {
      this._stamp(6);
      renderStart(pass);
    };
    const renderEnd = _backend.renderBundles.endPass.bind(_backend.renderBundles);
    _backend.renderBundles.endPass = () => {
      renderEnd();
      this._stamp(7);
    };
    const flush = _backend.flushUniformPages.bind(_backend);
    _backend.flushUniformPages = () => {
      this._stamp(8);
      const result = flush();
      this._stamp(9);
      return result;
    };
    const nativeEnd = _backend.endNativeFrame.bind(_backend);
    _backend.endNativeFrame = () => {
      this._stamp(10);
      nativeEnd();
      this._stamp(13);
    };
    const submit = _backend.device.queue.submit.bind(_backend.device.queue);
    _backend.device.queue.submit = (commands) => {
      this._stamp(11);
      submit(commands);
      this._stamp(12);
    };
  }

  /** One fixed-size real-frame window; all detached records are created after timing stops. */
  async measure(moving: boolean, frames: number, warmupFrames: number) {
    let phase!: Phase;
    await new Promise<void>((resolve) => {
      phase = {
        moving,
        frames,
        index: -warmupFrames,
        rows: new Float64Array(frames * 4),
        marks: new Float64Array(frames * nativeCpuMarks.length),
        before: undefined,
        after: undefined,
        bundleBefore: undefined,
        bundleAfter: undefined,
        resolve,
      };
      this._phase = phase;
    });
    return {
      timeOrigin: performance.timeOrigin,
      moving,
      frames,
      rows: Array.from(phase.rows),
      marks: Array.from(phase.marks),
      markNames: nativeCpuMarks,
      timer: this._timer,
      packetFacts: this._packetFacts,
      before: phase.before,
      after: phase.after,
      bundleBefore: phase.bundleBefore,
      bundleAfter: phase.bundleAfter,
    };
  }

  /** This independent diagnostic records CPU boundaries only; its host never requests GPU windows. */
  gpuWindow(): never {
    throw new Error('GPU timestamp windows are outside this CPU attribution group.');
  }

  destroy(): void {
    this._phase = undefined;
    this._recording = false;
  }

  /** One scalar branch per boundary; stable wrappers are installed once, not allocated inside frame/draw loops. */
  private _stamp(index: number): void {
    if (this._recording) {
      this._marks[index] = performance.now();
    }
  }

  private _frame(timestamp: number): void {
    const phase = this._phase;
    if (phase === undefined) {
      this._render(timestamp);
      return;
    }
    if (phase.index === 0) {
      phase.before = this._snapshot();
      phase.bundleBefore = this._backend.renderBundles.getStats();
    }
    const marks = this._marks;
    this._recording = true;
    marks[0] = performance.now();
    if (phase.moving) {
      this._move(phase.index / (phase.frames - 1));
    }
    marks[1] = performance.now();
    try {
      this._render(timestamp);
    } finally {
      this._recording = false;
    }
    marks[15] = performance.now();
    if (phase.index >= 0) {
      const row = phase.index * 4;
      phase.rows[row] = marks[0]!;
      phase.rows[row + 1] = timestamp;
      phase.rows[row + 2] = marks[15]! - marks[0]!;
      phase.rows[row + 3] = marks[3]! - marks[2]! + marks[17]! - marks[16]!;
      const offset = phase.index * nativeCpuMarks.length;
      for (let i = 0; i < nativeCpuMarks.length; i++) {
        phase.marks[offset + i] = marks[i]!;
      }
    }
    if (++phase.index === phase.frames) {
      this._phase = undefined;
      phase.after = this._snapshot();
      phase.bundleAfter = this._backend.renderBundles.getStats();
      phase.resolve();
    }
  }

  /** Identical numeric control trajectory to the accepted short comparison, with retained ECEF containers. */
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

/** Cold diagnostic admission; isolation and the observed clock step are facts, not frame-time parameter checks. */
function _probeTimer(): { crossOriginIsolated: boolean; minimumObservedStepMs: number | null } {
  let previous = performance.now();
  let smallest = Infinity;
  for (let i = 0; i < 10000; i++) {
    const value = performance.now();
    const difference = value - previous;
    if (difference > 0) {
      smallest = Math.min(smallest, difference);
    }
    previous = value;
  }
  return {
    crossOriginIsolated: globalThis.crossOriginIsolated,
    minimumObservedStepMs: smallest === Infinity ? null : smallest,
  };
}
