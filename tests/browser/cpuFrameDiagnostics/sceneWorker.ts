import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import type { FrameTasksRuntime } from '../../../src/render/runtime/FrameTasksRuntime.js';
import type { Scene } from '../../../src/render/scene/Scene.js';
import type { ModelCollection } from '../../../src/render/features/model/ModelCollection.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';
import type { FrameView } from '../../../src/render/pipeline/contracts/FrameView.js';
import type { Camera } from '../../../src/render/scene/Camera.js';
import { CpuFrameDiagnostics } from '../shared/CpuFrameDiagnostics.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const runtime = new SceneWorkerRuntime(scope);
/** Preserve the ordinary public protocol and Scene/Resource direct-port initialization. */
scope.onmessage = (event) => {
  void runtime.handleMessage(event.data);
};
interface ActualRuntime {
  _backend: WebGPUBackend;
  _scene: Scene;
  _pipeline: FramePipeline;
  _tasks: FrameTasksRuntime;
  _models: ModelCollection;
  _resources: ResourceClient;
}

/**
 * @private Verify actual diagnostic state rather than returning a visual or timing substitute.
 */
function _assert(value: unknown, message: string): asserts value {
  if (!value) {
    throw new Error(message);
  }
}

/** Run original CPU publication/reuse contracts against the initialized,explicitly paused ordinary Viewer.
 * @returns32 real-rAF FramePipeline submissions,container identities,rejection/post-accept recovery and actual native/resource counters.
 * @throws Actual FramePipeline/native failure or any source/publication/reuse mismatch;all hooks restore before ordinary rendering resumes.
 */
export async function runCpuTimingContract() {
  const state = runtime as unknown as ActualRuntime;
  const { _backend: backend, _scene: scene, _pipeline: pipeline, _tasks: tasks, _models: models } = state;
  const device = backend.device;
  const owner = new CpuFrameDiagnostics();
  owner.setEnabled(true);
  const native = {
    draw: backend.draw,
    before: tasks.beforeFrame,
    models: models.prepareFrame,
    submit: device.queue.submit,
    done: device.queue.onSubmittedWorkDone,
    end: backend.endNativeFrame,
  };
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const counts = { attempts: 0, accepted: 0, queueCompletions: 0 };
  let rejectNext = false;
  let encodeStarted = 0;
  let source: number | null = null;
  let scopeOpen = true;
  /** Actual task/camera preparation precedes beginFrame and is carried through the pending CPU record. */
  tasks.beforeFrame = function (timestamp: number) {
    const at = performance.now();
    try {
      native.before.call(this, timestamp);
    } finally {
      owner.recordStage('sceneCommandPrepare', performance.now() - at, scene.frameNumber);
    }
  };
  /** Measure the actual model draw-batch producer,including its legitimate empty result for this clear-only fixture. */
  models.prepareFrame = function (camera: Camera, view?: FrameView) {
    const at = performance.now();
    try {
      return native.models.call(this, camera, view);
    } finally {
      owner.recordStage('sceneBatchPrepare', performance.now() - at, scene.frameNumber);
    }
  };
  /** Begin a fixed diagnostic record at actual Backend encoding;the original FramePipeline still owns work and publication. */
  backend.draw = function (draws?: readonly IndexedDraw[], view?: FrameView, baseView?: FrameView) {
    source = scene.frameNumber;
    owner.beginFrame(source);
    encodeStarted = performance.now();
    try {
      native.draw.call(this, draws, view, baseView);
    } catch (error) {
      owner.abortFrame();
      throw error;
    }
  };
  /** Publish only after the actual native queue accepts;later observer errors cannot undo accepted work. */
  device.queue.submit = function (commands: Iterable<GPUCommandBuffer>) {
    counts.attempts++;
    const at = performance.now();
    owner.recordStage('commandEncodeBeforeSubmit', at - encodeStarted, source);
    if (rejectNext) {
      rejectNext = false;
      throw new Error('intentional CPU diagnostic submit rejection');
    }
    native.submit.call(this, commands);
    owner.recordStage('queueSubmitCall', performance.now() - at, source);
    counts.accepted++;
    owner.commitFrame(backend.frameSubmissionSerial + 1);
  };
  /** This optional diagnostic must not create a queue completion dependency. */
  device.queue.onSubmittedWorkDone = function () {
    counts.queueCompletions++;
    return native.done.call(this);
  };
  device.pushErrorScope('validation');
  const before = { serial: backend.frameSubmissionSerial, source: scene.frameNumber };
  const records = new Set();
  const timings = new Set();
  const durations = new Set();
  const sources = new Set();
  const access = owner as unknown as {
    _last: { cpu: { stageMilliseconds: object; stageSourceFrameNumbers: object } };
  };
  let retained: ReturnType<CpuFrameDiagnostics['snapshot']> | undefined;
  try {
    for (let frame = 0; frame < 32; frame++) {
      const timestamp = await new Promise<number>((resolve) => requestAnimationFrame(resolve));
      pipeline.render(timestamp);
      const last = access._last;
      records.add(last);
      timings.add(last.cpu);
      durations.add(last.cpu.stageMilliseconds);
      sources.add(last.cpu.stageSourceFrameNumbers);
      if (frame === 0) {
        retained = owner.snapshot();
      }
    }
    const stable = owner.snapshot();
    const acceptedIdentity = access._last;
    _assert(backend.frameSubmissionSerial === before.serial + 32, 'The32 real frames did not submit');
    _assert(
      stable.cpu.sourceFrameNumber === before.source + 31,
      'Actual Scene source identity was guessed or offset'
    );
    _assert(
      records.size === 2 && timings.size === 2 && durations.size === 2 && sources.size === 2,
      'Diagnostic frame containers were not reused'
    );
    rejectNext = true;
    let rejection: string | undefined;
    try {
      pipeline.render(await new Promise<number>((resolve) => requestAnimationFrame(resolve)));
    } catch (error) {
      rejection = String(error);
    }
    _assert(
      rejection?.includes('intentional CPU diagnostic submit rejection'),
      'Actual queue rejection was not observed'
    );
    _assert(
      access._last === acceptedIdentity && backend.frameSubmissionSerial === before.serial + 32,
      'Rejected work replaced the accepted record'
    );
    const rejected = owner.snapshot();
    pipeline.render(await new Promise<number>((resolve) => requestAnimationFrame(resolve)));
    const retry = owner.snapshot();
    _assert(
      retry.submissionSerial === before.serial + 33,
      'Retry CPU record does not match actual accepted submit'
    );
    /** A real native submit occurs before this deliberate post-accept observer exception. */
    backend.endNativeFrame = function () {
      native.end.call(this);
      throw new Error('intentional post-accept CPU diagnostic');
    };
    let postError: string | undefined;
    try {
      pipeline.render(await new Promise<number>((resolve) => requestAnimationFrame(resolve)));
    } catch (error) {
      postError = String(error);
    } finally {
      backend.endNativeFrame = native.end;
    }
    const postAccepted = owner.snapshot();
    _assert(
      postError?.includes('intentional post-accept CPU diagnostic'),
      'Post-accept exception did not execute'
    );
    _assert(
      postAccepted.submissionSerial === before.serial + 34 &&
        backend.frameSubmissionSerial === before.serial + 34,
      'Accepted CPU publication was rolled back by a later observer'
    );
    pipeline.render(await new Promise<number>((resolve) => requestAnimationFrame(resolve)));
    const recovered = owner.snapshot();
    _assert(recovered.submissionSerial === before.serial + 35, 'Final normal recovery did not publish');
    const validation = await device.popErrorScope();
    scopeOpen = false;
    _assert(validation === null, validation?.message ?? '');
    _assert(errors.length === 0, errors.join('\n'));
    return {
      adapter: { vendor: backend.adapterInfo.vendor, architecture: backend.adapterInfo.architecture },
      before,
      stable,
      retained,
      rejected,
      rejection,
      retry,
      postAccepted,
      postError,
      recovered,
      recordIdentities: [records.size, timings.size, durations.size, sources.size],
      counts,
      after: { serial: backend.frameSubmissionSerial, source: scene.frameNumber },
      resources: {
        buffers: backend.bufferCount,
        textures: backend.textureCount,
        registry: backend.resources.resourceCount,
        requests: state._resources.diagnostics.pending,
      },
      errors,
    };
  } finally {
    tasks.beforeFrame = native.before;
    models.prepareFrame = native.models;
    backend.draw = native.draw;
    device.queue.submit = native.submit;
    device.queue.onSubmittedWorkDone = native.done;
    backend.endNativeFrame = native.end;
    if (scopeOpen) {
      await device.popErrorScope();
    }
  }
}
