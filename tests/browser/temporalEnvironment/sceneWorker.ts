// Finite observation extends the already accepted real Scene runtime;production owns every pass,resource and submitted frame.
export * from '../temporalQuality/sceneWorker.js';
import { NaturalEnvironment } from '../../../src/render/features/environment/NaturalEnvironment.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { GlobeSurface } from '../../../src/render/features/globe/GlobeSurface.js';
import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { Scene } from '../../../src/render/scene/Scene.js';
import type { TemporalSceneHistoryEntry } from '../../../src/render/features/temporalReconstruction/TemporalSceneHistory.js';
import type { AtmosphereViewRenderer } from '../../../src/render/features/environment/atmosphere/AtmosphereViewRenderer.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';
import type { CapturedAtmosphereView } from '../../../src/render/features/environment/atmosphere/AtmosphereView.js';
import { compareSurfaceEncoding } from '../renderBundleCache/compareSurfaceEncoding.js';

interface RecordAccess {
  readonly temporal: TemporalSceneHistoryEntry | undefined;
  readonly view: AtmosphereViewRenderer | undefined;
}
interface NativeAccess {
  readonly _scene: Scene;
  readonly _backend: WebGPUBackend;
  readonly _current: RecordAccess | undefined;
  readonly _frameRecord: RecordAccess | undefined;
  readonly _frameStart: number | undefined;
  readonly _celestial: { readonly revision: number };
}
interface Sample {
  readonly serial: number;
  readonly flags: number;
  readonly celestialRevision: number;
  readonly secondsOfDay: number;
  readonly camera: number[];
  readonly ecef: number[];
  readonly ecefError: number;
}
let owner: NaturalEnvironment | undefined;
let globe: GlobeSurface | undefined;
let pending:
  { samples: Sample[]; count: number; moving: boolean; complete: (samples: Sample[]) => void } | undefined;
const frame = FramePipeline.prototype.render;
const end = NaturalEnvironment.prototype.endFrame;
const prepare = GlobeSurface.prototype.prepareFrame;
const reportFrame = SceneWorkerRuntime.prototype.reportFrameError;
/** Preserve the native frame's actual function stack before clone-safe runtime fault conversion. */
SceneWorkerRuntime.prototype.reportFrameError = function (error) {
  console.error(error instanceof Error ? error.stack : String(error));
  reportFrame.call(this, error);
};
const destination = { x: 0, y: 0, z: 0 };
const cameraMove = {
  destination,
  orientation: { direction: { x: 0, y: 0, z: 0 }, up: { x: 0, y: 0, z: 0 } },
};
/** Observe the actual selected native packets;do not replace coverage or manufacture a draw. */
GlobeSurface.prototype.prepareFrame = function (...args: Parameters<typeof prepare>) {
  globe = this;
  return prepare.apply(this, args);
};
/** Apply the original small sideways camera movement before the normal Scene transaction,only for a finite requested capture. */
FramePipeline.prototype.render = function (timestamp) {
  if (pending?.moving && owner !== undefined) {
    const camera = (owner as unknown as NativeAccess)._scene.camera;
    const p = camera.positionWC;
    const r = camera.rightWC;
    destination.x = p.x + r.x * 0.01;
    destination.y = p.y + r.y * 0.01;
    destination.z = p.z + r.z * 0.01;
    Object.assign(cameraMove.orientation.direction, camera.directionWC);
    Object.assign(cameraMove.orientation.up, camera.upWC);
    camera.setView(cameraMove);
  }
  frame.call(this, timestamp);
};
/** Capture the actual same-frame atmosphere proof before its loan expires;record only after original native acceptance. */
NaturalEnvironment.prototype.endFrame = function () {
  owner = this;
  const access = this as unknown as NativeAccess;
  const serial = access._backend.frameSubmissionSerial;
  const start = access._frameStart;
  const record = access._frameRecord;
  const capture = (
    record?.view as unknown as { readonly _capture: CapturedAtmosphereView | undefined } | undefined
  )?._capture;
  const request = pending;
  end.call(this);
  if (
    request === undefined ||
    start === undefined ||
    serial === start ||
    capture === undefined ||
    record?.temporal === undefined
  ) {
    return;
  }
  const camera = access._scene.camera.positionWC;
  const ecef = capture.ecef;
  request.samples.push({
    serial,
    flags: record.temporal.state.flags,
    celestialRevision: access._celestial.revision,
    secondsOfDay: access._scene.clock.currentTime.secondsOfDay,
    camera: [camera.x, camera.y, camera.z],
    ecef: Array.from(ecef),
    ecefError: Math.hypot(ecef[0]! - camera.x, ecef[1]! - camera.y, ecef[2]! - camera.z),
  });
  if (request.samples.length === request.count) {
    pending = undefined;
    request.complete(request.samples);
  }
};

/** Observe actual selected terrain packets and their current temporal bindings at a finite host boundary.
 * @returns Real current history/atmosphere/coverage and original native owner state,without snapshots in normal frames.
 */
export function getTemporalEnvironmentState() {
  const access = owner as unknown as NativeAccess;
  const current = access?._current;
  const h = current?.temporal?.geometry.history;
  const draws = globe as unknown as
    | { _commands: readonly IndexedDraw[]; _selector: { rendered: { data?: { draw?: unknown } }[] } }
    | undefined;
  return {
    serial: access?._backend.frameSubmissionSerial,
    environment: owner?.snapshot(),
    hdr: owner?.hdrSnapshot(),
    antiAliasing: owner?.antiAliasingSnapshot(),
    history:
      h === undefined
        ? undefined
        : {
            id: h.id,
            valid: h.valid,
            serial: h.serial,
            width: h.width,
            height: h.height,
            projection: access._scene.camera.frameView.depthConvention,
          },
    atmosphere: { front: current?.view?.front !== undefined },
    coverage:
      draws === undefined
        ? undefined
        : {
            complete:
              draws._selector.rendered.length > 0 &&
              draws._selector.rendered.every((tile) => tile.data?.draw !== undefined),
            tiles: draws._selector.rendered.length,
            commands: draws._commands.length,
            temporalCommands: draws._commands.filter((draw) => draw.temporal !== undefined).length,
          },
  };
}
/** Record original32 accepted frame inputs without a timer,manual submit or extra main-thread event subscription.
 * @param count Original finite frame count.
 * @param moving Whether the original small camera-right movement is applied before those frames.
 * @returns Same-frame current camera/atmosphere,actual Clock/celestial revisions and original rejection flags.
 * @throws Existing native frame failures reach the normal runtime error boundary and the bounded host watchdog.
 */
export function observeTemporalEnvironment(count: number, moving = false): Promise<Sample[]> {
  return new Promise((complete) => {
    pending = { samples: [], count, moving, complete };
  });
}

/**
 * @returns A bounded same-frame native cache/direct comparison using this settled real HDR/TAA owner;no alternate Scene or frame loop.
 */
export function compareCurrentTemporalSurface() {
  const access = owner as unknown as NativeAccess;
  return compareSurfaceEncoding(access._backend);
}
