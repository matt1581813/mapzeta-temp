import FrameTaskQueue from '../../shared/scheduling/FrameTaskQueue.js';
import type { FrameTask } from '../../shared/scheduling/FrameTaskQueue.js';
import type {
  WorkerTaskModule,
  WorkerTaskReference,
  WorkerTaskScene,
} from '../../shared/protocol/FrameTaskProtocol.js';
import type { Scene } from '../scene/Scene.js';
import type { CameraController } from '../scene/CameraController.js';

/** Native owner sends a completed-frame signal only while main callbacks are subscribed. */
export interface MainFrameSignalOwner {
  /** Publish state from an accepted submission, without a per-frame request or acknowledgement. */
  sendMainFrameSignal(): void;
}

/** Single Scene-owned implementation of private-per-frame, Worker-60Hz and main-notification queues. */
export class FrameTasksRuntime {
  private readonly _scene: Scene;
  private readonly _workerTasks = new FrameTaskQueue<WorkerTaskScene>(1);
  private readonly _systemTasks = new FrameTaskQueue<Scene>(0);
  private readonly _mainNotifications = new FrameTaskQueue<MainFrameSignalOwner>(5);
  private readonly _modules = new Map<string, Map<string, WorkerTaskModule>>();
  private readonly _signalOwner: MainFrameSignalOwner;
  private _mainIntervalFrames = 5;

  /**
   * @param scene Authoritative Scene.
   * @param signalOwner Existing native Worker transport.
   */
  constructor(scene: Scene, signalOwner: MainFrameSignalOwner) {
    this._scene = scene;
    this._signalOwner = signalOwner;
    this._systemTasks.add(1, {
      /** Update real frame state after user tasks, preserving the accepted ordering. */ execute(
        timestamp,
        target
      ) {
        target.prepareFrame(timestamp);
      },
    });
  }

  /** Current active Worker tasks, excluding consumed commands. */
  get workerCount(): number {
    return this._workerTasks.count;
  }
  /** Zero with no main subscribers; one shared notification task for any number of local callbacks. */
  get mainNotificationCount(): number {
    return this._mainNotifications.count;
  }
  /** Private system task count; never exposed as a public registration API. */
  get systemCount(): number {
    return this._systemTasks.count;
  }

  /**
   * @internal
   * @param controller Actual input owner.
   * @param timeOrigin Native Worker clock origin, captured once.
   * @returns No value; engine input precedes user tasks on the same existing 60 Hz cadence.
   */
  setCameraController(controller: CameraController, timeOrigin: number): void {
    this._workerTasks.setPrelude({
      execute(timestamp) {
        controller.update(timeOrigin + timestamp);
      },
    });
  }

  /**
   * @param moduleId Declared identity.
   * @param version Declared version.
   * @param module Imported application module.
   * @throws Error for invalid exports or duplicate registrations.
   */
  registerModule(moduleId: string, version: string, module: WorkerTaskModule): void {
    if (typeof module.createTask !== 'function') {
      throw new TypeError(`Worker module ${moduleId} must export createTask`);
    }
    let versions = this._modules.get(moduleId);
    if (versions === undefined) {
      versions = new Map();
      this._modules.set(moduleId, versions);
    }
    if (versions.has(version)) {
      throw new Error(`Worker module already registered: ${moduleId} ${version}`);
    }
    versions.set(version, module);
  }

  /**
   * @param id Scene task identity.
   * @param reference Admitted module/options.
   * @param once Consume before invocation.
   * @throws Error for missing module or invalid factory result.
   */
  addWorkerTask(id: number, reference: WorkerTaskReference, once: boolean): void {
    const module = this._modules.get(reference.moduleId)?.get(reference.version);
    if (module === undefined) {
      throw new Error(`Worker task module is not registered: ${reference.moduleId} ${reference.version}`);
    }
    this._workerTasks.add(id, module.createTask(reference.options), once);
  }

  /**
   * @param id Scene task identity to cancel; removal of a consumed command has no effect.
   */
  removeWorkerTask(id: number): void {
    this._workerTasks.remove(id);
  }

  /**
   * @internal
   * @param id Engine-owned identity.
   * @param task Prepared synchronous system task; application code cannot register here.
   * @param once Consume before its single invocation.
   */
  addSystemTask(id: number, task: FrameTask<Scene>, once = false): void {
    this._systemTasks.add(id, task, once);
  }

  /**
   * @param enabled Whether local tasks need signals.
   * @param intervalFrames Admitted positive cadence, in 60 Hz frames.
   */
  setMainFrameTasks(enabled: boolean, intervalFrames: number): void {
    if (intervalFrames !== this._mainIntervalFrames) {
      this._mainNotifications.setIntervalFrames(intervalFrames);
      this._mainIntervalFrames = intervalFrames;
    }
    if (!enabled) {
      this._mainNotifications.clear();
    } else if (this._mainNotifications.count === 0) {
      this._mainNotifications.add(1, {
        /** Send once after a successful current submission, without replaying missed periods. */ execute(
          _timestamp,
          owner
        ) {
          owner.sendMainFrameSignal();
        },
      });
    }
  }

  /**
   * @param timestamp Actual native timestamp.
   * @throws Error from an application task before drawing.
   */
  beforeFrame(timestamp: number): void {
    this._workerTasks.run(timestamp, this._scene);
    this._systemTasks.run(timestamp, this._scene);
  }

  /**
   * @param timestamp Actual native timestamp, used only after GPU submit was accepted.
   */
  afterFrame(timestamp: number): void {
    this._mainNotifications.run(timestamp, this._signalOwner);
  }

  /** Release callbacks and module references with the Scene owner. */
  destroy(): void {
    this._workerTasks.clear();
    this._systemTasks.clear();
    this._mainNotifications.clear();
    this._modules.clear();
  }
}
