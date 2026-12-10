/// <reference lib="webworker" />
import { Cartesian3, FixedFrameTransforms, Matrix4 } from '@cesium/core';
import '../../../src/render/sceneWorker.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import type { Scene } from '../../../src/render/scene/Scene.js';
import { NativeGeometrySet } from '../../../src/render/features/virtualGeometry/NativeGeometrySet.js';
import { NativeGeometryBank } from '../../../src/render/features/virtualGeometry/NativeGeometryBank.js';

const columns = [
  'ms',
  'phase',
  'wallMs',
  'submitMs',
  'draws',
  'triangles',
  'fineClusters',
  'fineTriangles',
  'serial',
];
const capacity = 16000;
const samples = new Float64Array(capacity * columns.length);
const initialAngle = Math.PI / 4;
let appBackend: WebGPUBackend;
let run: Run | undefined;
let errors: string[] = [];
let count = 0;
let sampling = false;
let submitWall = 0;
let drawCount = 0;
let triangles = 0;
let fineClusters = 0;
let fineTriangles = 0;
const blockedRoots = new Map<
  string,
  { signal: AbortSignal | undefined; attempts: number; admitted: boolean }
>();

const install = NativeGeometryBank.prototype.install;
NativeGeometryBank.prototype.install = function (page, signal) {
  const result = install.call(this, page, signal);
  if (run === undefined || this.pool === undefined || page.pageIndex !== 0) {
    return result;
  }
  return result.then((installed) => {
    const row = blockedRoots.get(this.key);
    if (installed === undefined) {
      if (row === undefined) {
        blockedRoots.set(this.key, { signal, attempts: 1, admitted: false });
      } else {
        row.attempts++;
      }
    } else if (row !== undefined) {
      row.admitted = true;
    }
    return installed;
  });
};

interface Plan {
  readonly origin: readonly [number, number, number];
  readonly center: readonly [number, number, number];
  readonly phases: readonly number[];
  readonly near: number;
  readonly far: number;
}
interface Run {
  readonly plan: Plan;
  readonly pose: (angle: number, distance: number) => void;
  readonly done: () => void;
  startedAt: number;
  epoch: number;
  firstFine: number;
  phase: number;
}

const create = WebGPUBackend.create;
WebGPUBackend.create = async function (...args: Parameters<typeof create>) {
  const backend = await create.apply(this, args);
  appBackend = backend;
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const queue = backend.device.queue;
  const submit = queue.submit.bind(queue);
  queue.submit = (commands) => {
    if (!sampling) {
      submit(commands);
      return;
    }
    const at = performance.now();
    submit(commands);
    submitWall += performance.now() - at;
  };
  return backend;
};

const draw = WebGPUBackend.prototype.draw;
WebGPUBackend.prototype.draw = function (...args: Parameters<typeof draw>) {
  if (sampling) {
    const draws = args[0];
    drawCount = draws?.length ?? 0;
    if (draws !== undefined) {
      for (const packet of draws) {
        triangles += packet.indexCount / 3;
      }
    }
  }
  draw.apply(this, args);
};

const prepareDetail = NativeGeometrySet.prototype.prepareFrame;
NativeGeometrySet.prototype.prepareFrame = function (...args: Parameters<typeof prepareDetail>) {
  const packets = prepareDetail.apply(this, args);
  if (sampling && this.lod.selectedDetailClusters !== 0) {
    fineClusters += this.lod.selectedDetailClusters;
    fineTriangles += this.lod.triangleCount;
  }
  return packets;
};

let scene: Scene;
const render = FramePipeline.prototype.render;
FramePipeline.prototype.render = function (timestamp) {
  const current = run;
  if (current === undefined) {
    scene = (this as unknown as { readonly _scene: Scene })._scene;
    render.call(this, timestamp);
    return;
  }
  const started = performance.now();
  if (current.startedAt === -1) {
    current.startedAt = started;
    current.epoch = Date.now();
  }
  const elapsed = started - current.startedAt;
  const ends = current.plan.phases;
  let phase = current.phase;
  if (elapsed >= ends[ends.length - 1]!) {
    run = undefined;
    current.done();
    render.call(this, timestamp);
    return;
  }
  while (elapsed >= ends[phase]!) {
    phase++;
  }
  const start = phase === 0 ? 0 : ends[phase - 1]!;
  const s = (elapsed - start) / (ends[phase]! - start);
  if (phase === 2) {
    current.pose(initialAngle + 0.65 * Math.sin(s * Math.PI * 2), current.plan.near);
  } else if (phase === 3) {
    const t = 0.5 - 0.5 * Math.cos(s * Math.PI * 8);
    current.pose(initialAngle, current.plan.near + (current.plan.far - current.plan.near) * t);
  } else if (count === 0 || current.phase !== phase) {
    current.pose(initialAngle, current.plan.near);
  }
  current.phase = phase;
  const before = appBackend.frameSubmissionSerial;
  submitWall = drawCount = triangles = fineClusters = fineTriangles = 0;
  sampling = true;
  try {
    render.call(this, timestamp);
  } finally {
    sampling = false;
  }
  if (appBackend.frameSubmissionSerial === before) {
    return;
  }
  const at = performance.now();
  if (current.firstFine === -1 && fineClusters !== 0) {
    current.firstFine = at - current.startedAt;
  }
  const offset = count++ * columns.length;
  samples[offset] = at - current.startedAt;
  samples[offset + 1] = phase;
  samples[offset + 2] = at - started;
  samples[offset + 3] = submitWall;
  samples[offset + 4] = drawCount;
  samples[offset + 5] = triangles;
  samples[offset + 6] = fineClusters;
  samples[offset + 7] = fineTriangles;
  samples[offset + 8] = appBackend.frameSubmissionSerial;
};

/** Drive one finite trajectory on real Viewer frames and return the original submission samples. */
export function measure(plan: Plan) {
  count = 0;
  errors = [];
  blockedRoots.clear();
  const enu = FixedFrameTransforms.eastNorthUpToFixedFrame(new Cartesian3(...plan.origin));
  const center = new Cartesian3(...plan.center);
  const focus = Matrix4.multiplyByPoint(enu, center, new Cartesian3());
  const destination = new Cartesian3();
  const direction = new Cartesian3();
  const up = Matrix4.multiplyByPointAsVector(enu, Cartesian3.UNIT_Z, new Cartesian3());
  const view = { destination, orientation: { direction, up } };
  return new Promise<unknown>((resolve) => {
    const current: Run = {
      plan,
      phase: 0,
      startedAt: -1,
      epoch: 0,
      firstFine: -1,
      pose(angle, distance) {
        destination.x = center.x + Math.cos(angle) * distance;
        destination.y = center.y + Math.sin(angle) * distance;
        destination.z = center.z;
        Matrix4.multiplyByPoint(enu, destination, destination);
        Cartesian3.normalize(Cartesian3.subtract(focus, destination, direction), direction);
        scene.camera.setView(view);
      },
      done() {
        const { vendor, architecture, device } = appBackend.adapterInfo;
        resolve({
          columns,
          count,
          startedAt: current.epoch,
          firstFineMs: current.firstFine,
          adapter: { vendor, architecture, device },
          errors,
          blockedRoots: Array.from(blockedRoots.values(), ({ signal, attempts, admitted }) => ({
            attempts,
            admitted,
            canceled: signal?.aborted ?? false,
          })),
          raw: Array.from(samples.subarray(0, count * columns.length)),
        });
      },
    };
    run = current;
  });
}
