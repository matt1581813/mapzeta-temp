import '../viewerTemporal/sceneProbe.mjs';
import { Cartesian3 } from '@cesium/core';
import { SceneWorkerRuntime } from '../../../../src/render/runtime/SceneWorkerRuntime.ts';
import { WebGPUBackend } from '../../../../src/render/gpu/WebGPUBackend.ts';
import { FramePipeline } from '../../../../src/render/pipeline/FramePipeline.ts';

let runtime;
let backend;
let measurement;
const handle = SceneWorkerRuntime.prototype.handleMessage;
SceneWorkerRuntime.prototype.handleMessage = async function (message) {
  runtime = this;
  return await handle.call(this, message);
};
const create = WebGPUBackend.create;
WebGPUBackend.create = async function (...args) {
  backend = await create.apply(this, args);
  return backend;
};

/** Small metadata snapshots stay outside the actual measured render work. */
function state() {
  const scene = runtime?._scene;
  const cloud = runtime?._environment?._current?.clouds?.pass;
  return {
    serial: backend?.frameSubmissionSerial,
    camera: scene && [scene.camera.positionWC.x, scene.camera.positionWC.y, scene.camera.positionWC.z],
    shadow: cloud && {
      statistics: { ...cloud.statistics },
      dirtyMask: cloud._dirtyMask,
      validMask: cloud._validMask,
      revision: cloud.shadowCoordinates.revision,
      producerRevision: cloud.shadowCoordinates.producerRevision,
      resolution: cloud.shadowCoordinates.configuration.resolution,
      radii: Array.from(cloud.shadowCoordinates.radii),
    },
  };
}

const render = FramePipeline.prototype.render;
FramePipeline.prototype.render = function (...args) {
  const active = measurement;
  const started = performance.now();
  if (active?.move) {
    const elapsedMs = Math.min(started - active.started, active.durationMs);
    active.destination.y = active.originY + (active.speedMetersPerSecond * elapsedMs) / 1000;
    runtime._scene.camera.setView(active.pose);
  }
  const serial = backend?.frameSubmissionSerial;
  try {
    return render.apply(this, args);
  } finally {
    if (active && backend.frameSubmissionSerial !== serial) {
      const now = performance.now();
      active.cpu.push(now - started);
      if (active.last !== undefined) active.gaps.push(now - active.last);
      active.last = now;
      active.path.push([started - active.started, runtime._scene.camera.positionWC.y]);
      if (now - active.started >= active.durationMs || active.cpu.length >= 1000) {
        measurement = undefined;
        active.resolve({
          durationMs: now - active.started,
          before: active.before,
          after: state(),
          move: active.move,
          speedMetersPerSecond: active.speedMetersPerSecond,
          originY: active.originY,
          gapsMs: active.gaps,
          frameCpuMs: active.cpu,
          path: active.path,
          frameCap: active.cpu.length >= 1000,
        });
      }
    }
  }
};

/** Operate the actual Scene synchronously; product paths gain no RPC or timing behavior. */
async function command(request) {
  if (request.action === 'state') return state();
  if (request.action === 'dirtyPose') {
    const camera = runtime._scene.camera;
    const destination = Cartesian3.clone(camera.positionWC);
    destination.y += request.metres;
    camera.setView({ destination });
    return state();
  }
  if (request.action === 'window') {
    const camera = runtime._scene.camera;
    const destination = Cartesian3.clone(camera.positionWC);
    const pose = {
      destination,
      orientation: { direction: Cartesian3.clone(camera.directionWC), up: Cartesian3.clone(camera.upWC) },
    };
    return await new Promise((resolve) => {
      measurement = {
        durationMs: request.durationMs,
        started: performance.now(),
        before: state(),
        move: request.move,
        speedMetersPerSecond: 300,
        originY: destination.y,
        destination,
        pose,
        resolve,
        cpu: [],
        gaps: [],
        path: [],
      };
    });
  }
  throw new Error('Unknown bounded shadow probe');
}

self.addEventListener('message', (event) => {
  if (event.data?.type !== 'connectCloudShadowStability') return;
  event.stopImmediatePropagation();
  const port = event.data.port;
  port.onmessage = (message) => {
    void command(message.data).then(
      (result) => port.postMessage({ id: message.data.id, result }),
      (error) => port.postMessage({ id: message.data.id, error: error.stack ?? String(error) })
    );
  };
  port.start();
});
