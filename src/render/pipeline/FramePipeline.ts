import type { FrameTasksRuntime } from '../runtime/FrameTasksRuntime.js';
import type { Scene } from '../scene/Scene.js';
import { FrameLoadBudget } from './FrameLoadBudget.js';
import type { IndexedDraw } from '../gpu/IndexedDraw.js';
import type { Camera } from '../scene/Camera.js';
import type { FrameView } from './contracts/FrameView.js';

/** Current real GPU side-effect boundary; later passes extend this pipeline without another GPU owner. */
export interface FrameRenderBackend {
  /** Adopt prepared structural source/attachment choices before collecting a possibly different number of draw batches. */
  prepareSceneFrame?(): void;
  /** Borrow private raster matrices when temporal reconstruction is active;Camera/culling retain the unchanged base view. */
  prepareFrameView?(view: FrameView, timestamp: number): FrameView;
  /** Encode and submit the current scene; return only after queue.submit accepts the command. */
  draw(
    draws?: readonly IndexedDraw[],
    view?: FrameView,
    baseView?: FrameView,
    opaqueTerrainRevision?: number
  ): void;
}
/** Actual resource/publication owner, notified only around real Scene work and its completion. */
export interface FramePublicationOwner {
  beginFrame(): void;
  endFrame(completed: boolean): void;
  setFramePending(pending: boolean): void;
  setFrameDeadline(timestamp: number | undefined): void;
}

/** Ordered frame transaction: admitted tasks, scene preparation, real submission, then low-rate notification. */
export class FramePipeline {
  /** CPU window owner shared by current publication and subsequent actual tile/preparation consumers. */
  readonly loadBudget = new FrameLoadBudget();
  private readonly _backend: FrameRenderBackend;
  private readonly _scene: Scene;
  private readonly _tasks: FrameTasksRuntime;
  private readonly _publications: FramePublicationOwner;
  private readonly _models:
    { prepareFrame(camera: Camera, view?: FrameView): readonly IndexedDraw[] } | undefined;
  private _globe:
    | {
        readonly opaqueDepthRevision?: number;
        prepareFrame(camera: Camera, view?: FrameView, budget?: FrameLoadBudget): readonly IndexedDraw[];
      }
    | undefined;
  private readonly _surfaceCommands: IndexedDraw[] = [];

  /**
   * @param backend Sole GPU owner.
   * @param scene Authoritative frame state.
   * @param tasks Prepared three-queue owner.
   * @param publications Actual resource result owner, held active through tasks/submit/state completion.
   */
  constructor(
    backend: FrameRenderBackend,
    scene: Scene,
    tasks: FrameTasksRuntime,
    publications: FramePublicationOwner,
    models?: { prepareFrame(camera: Camera, view?: FrameView): readonly IndexedDraw[] },
    globe?: {
      readonly opaqueDepthRevision?: number;
      prepareFrame(camera: Camera, view?: FrameView, budget?: FrameLoadBudget): readonly IndexedDraw[];
    }
  ) {
    this._backend = backend;
    this._scene = scene;
    this._tasks = tasks;
    this._publications = publications;
    this._models = models;
    this._globe = globe;
  }
  /**
   * @internal
   * @param globe Prepared surface, or undefined after explicit retirement.
   * @returns No value; release retained command references even when rendering is paused.
   */
  setGlobe(
    globe:
      | {
          readonly opaqueDepthRevision?: number;
          prepareFrame(camera: Camera, view?: FrameView, budget?: FrameLoadBudget): readonly IndexedDraw[];
        }
      | undefined
  ): void {
    this._globe = globe;
    this._surfaceCommands.length = 0;
  }

  /**
   * @internal
   * @param targetFrameRate Already admitted loop cap.
   * @param loadTimeRatio Already admitted resource window share,default0.5.
   * @returns No value;changes neither frame admission nor preparation count.
   * Modification: Codex,2026-10-31;replace the fixed half-window with the public prepared scalar without frame-time validation.
   */
  configureFrameScheduling(targetFrameRate: number | null, loadTimeRatio = 0.5): void {
    this.loadBudget.configureFrameScheduling(targetFrameRate, loadTimeRatio);
  }
  /**
   * @internal
   * @param timestamp Raw native callback time before the application render cap.
   * @returns No value; confirms native cadence from all callbacks.
   */
  observeAnimationFrameTimestamp(timestamp: number): void {
    this.loadBudget.observeAnimationFrameTimestamp(timestamp);
  }
  /**
   * @internal
   * @returns No value; startup is closed until a real native callback supplies a frame window. A future rAF itself is not a pending render consumer.
   */
  closeLoadingWindow(): void {
    this._publications.setFrameDeadline(performance.now());
  }
  /**
   * @internal
   * @returns No value; pause removes stale deadline/pending gates without generating a frame.
   */
  clearLoadingWindow(): void {
    this._publications.setFramePending(false);
    this._publications.setFrameDeadline(undefined);
    this.loadBudget.abortFrame();
  }
  /**
   * @returns No value; native scheduling ownership must already be stopped before releasing this pipeline's budget.
   */
  destroy(): void {
    this.loadBudget.destroy();
  }

  /**
   * Execute one real frame, publishing a shared loading cutoff only after its complete tasks/submit/state path.
   * Modification: Codex, 2026-10-28; budget accounting/deadlines now surround the same existing frame transaction.
   * Modification: Codex, 2026-11-02; imagery continuation consumes this same active CPU budget through Globe preparation, without another scheduler or frame quota.
   * @param timestamp Native Worker rAF time on the same monotonic origin as performance.now.
   * @returns No value; completion supplies one bounded window and the actual success/failure boundary.
   * @throws Error from user work or submission; failure never grants completed-frame progress.
   */
  render(timestamp: number): void {
    this.loadBudget.setFrameTimestamp(timestamp);
    this._publications.setFrameDeadline(this.loadBudget.getFrameDeadline(timestamp));
    this._publications.beginFrame();
    this.loadBudget.beginFrame();
    let completed = false;
    try {
      this._tasks.beforeFrame(timestamp);
      this._scene.advanceClock();
      this._backend.prepareSceneFrame?.();
      this._surfaceCommands.length = 0;
      const base = this._scene.camera.frameView;
      const view = this._backend.prepareFrameView?.(base, timestamp) ?? base;
      if (this._globe !== undefined) {
        for (const draw of this._globe.prepareFrame(this._scene.camera, view, this.loadBudget)) {
          this._surfaceCommands.push(draw);
        }
      }
      if (this._models !== undefined) {
        for (const draw of this._models.prepareFrame(this._scene.camera, view)) {
          this._surfaceCommands.push(draw);
        }
      }
      this._backend.draw(
        this._surfaceCommands,
        view,
        base,
        this._globe?.opaqueDepthRevision ?? 0
      );
      this._scene.frameNumber++;
      this._tasks.afterFrame(timestamp);
      completed = true;
    } finally {
      this._surfaceCommands.length = 0;
      const windowStart = completed ? this.loadBudget.endFrame() : this.loadBudget.abortFrame();
      this._publications.setFrameDeadline(this.loadBudget.getFrameDeadline(timestamp, windowStart));
      this._publications.endFrame(completed);
    }
  }
}
