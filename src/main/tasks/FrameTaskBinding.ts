import FrameTaskQueue from '../../shared/scheduling/FrameTaskQueue.js';
import { readWorkerTaskReference } from '../../shared/protocol/FrameTaskProtocol.js';
import type { FrameTaskOperation, WorkerTaskReference } from '../../shared/protocol/FrameTaskProtocol.js';

/** The owning Scene handle supplies lifetime, ordered native transport, signals and error events. */
export interface MainTaskHost<TScene> {
  readonly scene: TScene;
  readonly signals: EventTarget;
  /** Reject operations on a disposed Scene before admitting local callbacks. */
  requireLive(): void;
  /** Post/clone synchronously; resolve after the remote registration/configuration completes. */
  sendTaskOperation(operation: FrameTaskOperation): Promise<void>;
  /** Publish an asynchronous callback/subscription failure to the application. */
  reportError(error: Error): void;
}

/** Native main-thread rAF owner; separate from the Worker render clock. */
export interface MainFrameClock {
  /** Register one native main-frame opportunity. */
  requestAnimationFrame(callback: (timestamp: number) => void): number;
  /** Cancel this binding's pending native callback. */
  cancelAnimationFrame(id: number): void;
}

/** Local callback receives the stable main-thread Scene handle, never a cloned Worker object. */
export type MainFrameTask<TScene> = (scene: TScene, timestamp: number) => void;

/**
 * Bind the accepted 60 Hz Worker / 12 Hz main contract to a single Scene lifetime.
 * Adapted from SceneWorkerFrameTaskBinding.js; native postMessage supplies the one options copy.
 */
export class FrameTaskBinding<TScene> {
  private readonly _host: MainTaskHost<TScene>;
  private readonly _scope: MainFrameClock;
  private readonly _mainTasks = new FrameTaskQueue<TScene>(5);
  private _sequence = 0;
  private _mainIntervalFrames = 5;
  private _mainEnabled = false;
  private _pending = false;
  private _animationHandle: number | undefined;
  private _destroyed = false;

  /**
   * @param host Existing Scene owner and ordered transport.
   * @param scope Native main-thread frame API.
   */
  constructor(host: MainTaskHost<TScene>, scope: MainFrameClock) {
    this._host = host;
    this._scope = scope;
    host.signals.addEventListener('frameTasks', this._notify);
  }

  /** Main cadence in 60 Hz reference frames; default five is approximately 83.3 ms. */
  get mainIntervalFrames(): number {
    return this._mainIntervalFrames;
  }

  /**
   * @param value Positive reference-frame interval.
   * @throws TypeError for invalid external configuration.
   */
  set mainIntervalFrames(value: number) {
    this._requireLive();
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new TypeError('Main frame task interval must be a positive integer.');
    }
    if (value === this._mainIntervalFrames) {
      return;
    }
    this._mainTasks.setIntervalFrames(value);
    this._mainIntervalFrames = value;
    if (this._mainEnabled) {
      this._queueSubscription(true);
    }
  }

  /**
   * @param reference Registered module identity and cloneable options.
   * @returns Scene-scoped ID after remote registration.
   * @throws Error for invalid descriptor/module/closed transport.
   */
  async addWorkerTask(reference: WorkerTaskReference): Promise<number> {
    return this._addWorker(reference, false);
  }

  /**
   * @param reference Module/options for one execution.
   * @returns ID after registration, not execution completion.
   * @throws Error for rejected registration.
   */
  async enqueueWorkerCommand(reference: WorkerTaskReference): Promise<number> {
    return this._addWorker(reference, true);
  }

  /**
   * @param id Existing Scene-scoped ID.
   * @returns Completion after ordered remote removal.
   * @throws Error on invalid or closed transport.
   */
  async removeWorkerTask(id: number): Promise<void> {
    this._requireLive();
    await this._host.sendTaskOperation({ type: 'removeWorkerTask', id });
  }

  /**
   * @param callback Synchronous main-local callback(scene, native timestamp).
   * @returns Local registration ID.
   * @throws Error for invalid callback or closed owner.
   */
  addMainTask(callback: MainFrameTask<TScene>): number {
    return this._addMain(callback, false);
  }

  /**
   * @param callback Main-local one-shot command.
   * @returns Local command ID.
   * @throws Error for invalid callback or closed owner.
   */
  enqueueMainCommand(callback: MainFrameTask<TScene>): number {
    return this._addMain(callback, true);
  }

  /**
   * @param id Local registration ID.
   * @returns Whether a live task was removed; an empty queue unsubscribes once.
   * @throws Error for a closed owner.
   */
  removeMainTask(id: number): boolean {
    this._requireLive();
    const removed = this._mainTasks.remove(id);
    if (this._mainTasks.count === 0) {
      this._stopMainNotifications();
    }
    return removed;
  }

  /**
   * @internal Release callback references before the Viewer starts remote shutdown; send no dying-owner command.
   */
  destroy(): void {
    this._destroyed = true;
    this._host.signals.removeEventListener('frameTasks', this._notify);
    this._mainTasks.clear();
    this._stopMainNotifications();
  }

  /**
   * @private Only registration crosses the wire; postMessage copies options before the first await.
   */
  private async _addWorker(reference: WorkerTaskReference, once: boolean): Promise<number> {
    this._requireLive();
    readWorkerTaskReference(reference);
    const id = ++this._sequence;
    await this._host.sendTaskOperation({ type: 'addWorkerTask', id, module: reference, once });
    return id;
  }

  /**
   * @private Allocate a callback adapter once on registration, outside all frame loops.
   */
  private _addMain(callback: MainFrameTask<TScene>, once: boolean): number {
    this._requireLive();
    if (typeof callback !== 'function') {
      throw new TypeError('Main frame tasks require a callback.');
    }
    const id = ++this._sequence;
    this._mainTasks.add(
      id,
      {
        /** Preserve the public main-local argument order. */ execute(timestamp, scene) {
          callback(scene, timestamp);
        },
      },
      once
    );
    if (!this._mainEnabled) {
      this._mainEnabled = true;
      this._queueSubscription(true);
    }
    return id;
  }

  /**
   * @private Preserve the Scene lifetime boundary for retained bindings after owner replacement.
   */
  private _requireLive(): void {
    this._host.requireLive();
    if (this._destroyed) {
      throw new Error('Scene frame tasks have been destroyed');
    }
  }

  /**
   * @private A configuration acknowledgement is asynchronous because main callbacks remain synchronous APIs.
   */
  private _queueSubscription(enabled: boolean): void {
    void this._host
      .sendTaskOperation({ type: 'setMainFrameTasks', enabled, intervalFrames: this._mainIntervalFrames })
      .catch(this._onSubscriptionError);
  }

  /**
   * @private Already-in-flight notifications must not resurrect an empty or destroyed callback queue.
   */
  private readonly _notify = (): void => {
    if (this._destroyed || this._mainTasks.count === 0) {
      return;
    }
    this._pending = true;
    if (this._animationHandle === undefined) {
      this._animationHandle = this._scope.requestAnimationFrame(this._runMainTasks);
    }
  };

  /**
   * @private Run current callbacks once; no historical scene snapshots or catch-up executions are queued.
   */
  private readonly _runMainTasks = (timestamp: number): void => {
    this._animationHandle = undefined;
    if (this._destroyed || !this._pending || this._mainTasks.count === 0) {
      return;
    }
    let executed = true;
    try {
      executed = this._mainTasks.run(timestamp, this._host.scene);
    } catch (error) {
      this._host.reportError(error instanceof Error ? error : new Error(String(error)));
    } finally {
      if (executed) {
        this._pending = false;
      }
      if (!this._destroyed) {
        if (this._mainTasks.count === 0) {
          this._stopMainNotifications();
        } else if (this._pending) {
          this._animationHandle = this._scope.requestAnimationFrame(this._runMainTasks);
        }
      }
    }
  };

  /**
   * @private Cancel this binding's sole pending rAF and stop an empty queue's remote notifications.
   */
  private _stopMainNotifications(): void {
    this._pending = false;
    if (this._animationHandle !== undefined) {
      this._scope.cancelAnimationFrame(this._animationHandle);
      this._animationHandle = undefined;
    }
    if (this._mainEnabled) {
      this._mainEnabled = false;
      if (!this._destroyed) {
        this._queueSubscription(false);
      }
    }
  }

  /**
   * @private A rejected subscription has no usable remote clock; release local tasks and report the actual failure.
   */
  private readonly _onSubscriptionError = (error: unknown): void => {
    if (this._destroyed) {
      return;
    }
    this._mainTasks.clear();
    this._mainEnabled = false;
    this._stopMainNotifications();
    this._host.reportError(error instanceof Error ? error : new Error(String(error)));
  };
}
