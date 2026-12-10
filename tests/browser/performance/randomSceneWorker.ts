import { Cartesian3, Ellipsoid } from '@cesium/core';
import { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import type { Scene } from '../../../src/render/scene/Scene.js';
import { measurePerformance, exportPerformance as exportBase } from './sceneWorker.js';
export {
  finishStartupObservation,
  inspectPreparation,
  inspectImageryBudget,
  observeAllocationAttribution,
} from './sceneWorker.js';
export { measurePerformance };

interface Segment {
  readonly index: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly moving: boolean;
  readonly kind: string;
  readonly longitude: number;
  readonly latitude: number;
  readonly altitude: number;
  readonly toLongitude: number;
  readonly toLatitude: number;
  readonly toAltitude: number;
}
interface MotionPlan {
  readonly seed: number;
  readonly durationMs: number;
  readonly segments: readonly Segment[];
}
interface Motion {
  readonly plan: MotionPlan;
  startedAt: number | undefined;
  segmentIndex: number;
  lastAt: number;
  updates: number;
}
const capacity = 240000;
const labels = new Uint16Array(capacity);
const motionTimes = new Float64Array(capacity);
const destination = new Cartesian3();
const view = { destination, orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 } };
let motion: Motion | undefined;
let recording = false;
let recordedFrames = 0;
let overflow = false;
const before = FrameTasksRuntime.prototype.beforeFrame;
const render = FramePipeline.prototype.render;

/** Apply the original smoothstep/geodetic path using retained Camera inputs. */
function _position(segment: Segment, ratio: number, scene: Scene): void {
  const t = ratio * ratio * (3 - 2 * ratio);
  Cartesian3.fromDegrees(
    segment.longitude + (segment.toLongitude - segment.longitude) * t,
    segment.latitude + (segment.toLatitude - segment.latitude) * t,
    segment.altitude + (segment.toAltitude - segment.altitude) * t,
    Ellipsoid.WGS84,
    destination
  );
  scene.camera.setView(view);
}

/** The original long-test motion updates on every admitted render,inside the existing frame's measured task cost. */
FrameTasksRuntime.prototype.beforeFrame = function (timestamp: number): void {
  if (recording) {
    const current = motion!;
    const scene = (this as unknown as { _scene: Scene })._scene;
    const at = performance.now();
    current.startedAt ??= at;
    current.lastAt = at;
    const elapsed = at - current.startedAt;
    while (
      current.segmentIndex + 1 < current.plan.segments.length &&
      elapsed >= current.plan.segments[current.segmentIndex]!.endMs
    ) {
      const previous = current.plan.segments[current.segmentIndex]!;
      if (previous.moving) {
        _position(previous, 1, scene);
      }
      current.segmentIndex++;
    }
    const segment = current.plan.segments[current.segmentIndex]!;
    if (segment.moving) {
      _position(segment, Math.min(1, (elapsed - segment.startMs) / (segment.endMs - segment.startMs)), scene);
      current.updates++;
    }
  }
  before.call(this, timestamp);
};

/** Associate labels only with successful real submissions;the observer adds no rAF,submit or Worker message. */
FramePipeline.prototype.render = function (timestamp: number): void {
  if (!recording) {
    render.call(this, timestamp);
    return;
  }
  const backend = (this as unknown as { _backend: { frameSubmissionSerial: number } })._backend;
  const serial = backend.frameSubmissionSerial;
  render.call(this, timestamp);
  if (backend.frameSubmissionSerial !== serial) {
    if (recordedFrames < capacity) {
      labels[recordedFrames] = motion!.segmentIndex;
      motionTimes[recordedFrames] = motion!.lastAt;
      recordedFrames++;
    } else {
      overflow = true;
    }
  }
};

/** Arm the frozen original seeded schedule and the existing finite numeric recorder on the same native event turn.
 * @param plan Host-prepared immutable segment values;all planning/allocation precedes the measured native frames.
 * @returns Completion after a real submitted frame reaches the plan duration.
 */
export function measureRandomMotion(plan: MotionPlan): Promise<void> {
  motion = { plan, startedAt: undefined, segmentIndex: 0, lastAt: 0, updates: 0 };
  recordedFrames = 0;
  overflow = false;
  recording = true;
  return measurePerformance(plan.durationMs, 'moving').finally(() => {
    recording = false;
  });
}

/** Export stopped native records and exact segment labels outside the measurement.
 * @returns Actual base observations plus the additional fixed-array byte count and native motion times;no per-frame objects are constructed.
 */
export function exportPerformance() {
  const base = exportBase();
  return {
    ...base,
    observerNumericBytes: base.observerNumericBytes + labels.byteLength + motionTimes.byteLength,
    motion:
      motion === undefined
        ? undefined
        : {
            plan: motion.plan,
            startedAt: motion.startedAt,
            updates: motion.updates,
            recordedFrames,
            overflow,
            frameLabels: Array.from(labels.subarray(0, recordedFrames)),
            motionTimes: Array.from(motionTimes.subarray(0, recordedFrames)),
          },
  };
}
