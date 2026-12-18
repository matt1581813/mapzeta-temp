import type { WeatherLightningEventDetail } from '../../shared/weather/WeatherTypes.js';
import type { WeatherSnapshot } from '../../shared/weather/WeatherTypes.js';
import type { WeatherOperation } from '../../shared/protocol/WeatherProtocol.js';
import { readSceneReply, SCENE_PROTOCOL_VERSION } from '../../shared/protocol/SceneProtocol.js';
import type { SceneCommand, SceneOperation, SceneSnapshot } from '../../shared/protocol/SceneProtocol.js';
import type { ModelSnapshot } from '../../shared/protocol/ModelProtocol.js';
import type {
  CameraControllerConfiguration,
  CameraControllerPatch,
  CameraInput,
} from '../../shared/protocol/CameraInputProtocol.js';
import type { ImageryLayerSnapshot, ImageryTileError } from '../../shared/protocol/ImageryProtocol.js';
import type { SceneCacheCommand, SceneCacheResult } from '../../shared/protocol/SceneCacheProtocol.js';
import type { AntiAliasingState } from '../../shared/postProcess/AntiAliasingState.js';
interface OperationResult {
  readonly pick?: import('../../shared/data/ScenePick.js').ScenePickResult | undefined;
  readonly lightning?: WeatherLightningEventDetail | undefined;
  readonly weatherQuery?: WeatherSnapshot['localState'] | undefined;
  readonly snapshot: SceneSnapshot;
  readonly model?: ModelSnapshot | undefined;
  readonly cameraController?: CameraControllerConfiguration | undefined;
  readonly imageryLayer?: ImageryLayerSnapshot | undefined;
  readonly resourceCache?: SceneCacheResult | undefined;
  readonly featureTransformProgram?:
    | import('../../shared/protocol/FeatureTransformProgramProtocol.js').FeatureTransformProgramRuntimeSnapshot
    | null
    | undefined;
  readonly fracture?:
    import('../../shared/protocol/FeatureFractureProtocol.js').FeatureFractureResult | null | undefined;
  readonly fractures?:
    import('../../shared/protocol/FeatureFractureProtocol.js').FeatureFractureRuntimeSnapshot | undefined;
  readonly spatialFeatures?:
    | readonly import('../../shared/destruction/DestructionVolumeProtocol.js').SpatialFeatureCandidate[]
    | undefined;
  readonly batchFracture?:
    import('../../shared/destruction/DestructionVolumeProtocol.js').BatchFractureVolumeResult | undefined;
  readonly wind?: import('../../shared/wind/WindFieldProtocol.js').SceneWindRuntimeSnapshot | undefined;
}

/** One explicit API operation awaiting its Worker response. */
interface PendingRequest {
  readonly resolve: (result: OperationResult) => void;
  readonly reject: (error: unknown) => void;
}

/** Main-thread transport only; it does not import or execute the rendering implementation. */
export class SceneWorkerClient extends EventTarget {
  private readonly _worker: Worker;
  private readonly _resourceWorker: Worker;
  private readonly _pending = new Map<number, PendingRequest>();
  private _requestId = 0;
  private _disposed = false;
  private _fault: Error | undefined;
  private _snapshot: SceneSnapshot | undefined;
  private _weather: WeatherSnapshot | undefined;
  private _antiAliasing: AntiAliasingState | undefined;
  private _controllerConfiguration: CameraControllerConfiguration | undefined;
  private readonly _inputMessage = {
    type: 'cameraInput' as const,
    version: SCENE_PROTOCOL_VERSION,
    input: { kind: 'reset' } as CameraInput,
  };

  /**
   * Connect the two workers' host error boundaries.
   * @param worker Scene Worker which owns the canvas and GPU.
   * @param resourceWorker Resource Worker used by this Viewer.
   */
  constructor(worker: Worker, resourceWorker: Worker) {
    super();
    this._worker = worker;
    this._resourceWorker = resourceWorker;
    worker.onmessage = this._onMessage;
    worker.onerror = this._onWorkerError;
    worker.onmessageerror = this._onMessageError;
    resourceWorker.onerror = this._onWorkerError;
    resourceWorker.onmessageerror = this._onMessageError;
  }

  /**
   * Send an explicit operation; normal rendering never calls this method.
   * @param operation The operation and its admitted payload.
   * @param transfer Ownership-transferred objects used by initialization.
   * @returns State captured when the worker completes the operation.
   * @throws Error for a closed/failed channel or an exceeded pending-operation budget.
   */
  request(operation: SceneOperation, transfer: Transferable[] = []): Promise<SceneSnapshot> {
    return this._request(operation, transfer).then((result) => result.snapshot);
  }
  /** Forward one normalized canvas point to the owning Scene Worker. */
  async pick(u: number, v: number) {
    return (await this._request({ type: 'pick', u, v }, [])).pick;
  }

  /** Inspect live Scene Worker runtime diagnostics for an active FeatureTransformProgram. */
  async inspectFeatureTransformProgram(
    id: number
  ): Promise<
    | import('../../shared/protocol/FeatureTransformProgramProtocol.js').FeatureTransformProgramRuntimeSnapshot
    | null
  > {
    const result = await this._request({ type: 'inspectModelFeatureTransformProgram', id }, []);
    return result.featureTransformProgram ?? null;
  }

  /** Fracture a feature/primitive target on GPU via Resource Worker real-time slicing. */
  async fractureModelFeature(
    target: import('../../shared/protocol/ModelStyleProtocol.js').NormalizedModelStyleTarget,
    options: import('../../shared/protocol/FeatureFractureProtocol.js').NormalizedFeatureFractureOptions
  ): Promise<import('../../shared/protocol/FeatureFractureProtocol.js').FeatureFractureResult | null> {
    const result = await this._request({ type: 'fractureModelFeature', target, options }, []);
    return result.fracture ?? null;
  }

  /** Pick and fracture the primitive or shard at normalized canvas coordinates (u, v). */
  async fractureModelAt(
    u: number,
    v: number,
    options: import('../../shared/protocol/FeatureFractureProtocol.js').NormalizedFeatureFractureOptions
  ): Promise<import('../../shared/protocol/FeatureFractureProtocol.js').FeatureFractureResult | null> {
    const result = await this._request({ type: 'fractureModelAt', u, v, options }, []);
    return result.fracture ?? null;
  }

  /** Inspect live Scene Worker fracture pool diagnostics and auto-sleep status. */
  async inspectModelFractures(): Promise<
    import('../../shared/protocol/FeatureFractureProtocol.js').FeatureFractureRuntimeSnapshot
  > {
    const result = await this._request({ type: 'inspectModelFractures' }, []);
    if (result.fractures === undefined) {
      throw new Error('Worker fracture snapshot is missing.');
    }
    return result.fractures;
  }

  /** Query intact architectural features inside a 3D volume. */
  async queryFeaturesInVolume(
    query: import('../../shared/destruction/DestructionVolumeProtocol.js').NormalizedDestructionVolumeQuery
  ): Promise<
    readonly import('../../shared/destruction/DestructionVolumeProtocol.js').SpatialFeatureCandidate[]
  > {
    const result = await this._request({ type: 'queryFeaturesInVolume', query }, []);
    return result.spatialFeatures ?? [];
  }

  /** Batch-fracture architectural features inside a 3D volume with optional blast field and support collapse. */
  async fractureInVolume(
    options: import('../../shared/destruction/DestructionVolumeProtocol.js').NormalizedBatchFractureVolumeOptions
  ): Promise<import('../../shared/destruction/DestructionVolumeProtocol.js').BatchFractureVolumeResult> {
    const result = await this._request({ type: 'fractureInVolume', options }, []);
    if (result.batchFracture === undefined) {
      throw new Error('Worker batch fracture response is missing.');
    }
    return result.batchFracture;
  }

  /** Configure SceneWindHub mode, obstacles, vortex, and visualization in Scene Worker. */
  async configureWind(
    configuration: import('../../shared/wind/WindFieldProtocol.js').WindFieldConfiguration
  ): Promise<import('../../shared/wind/WindFieldProtocol.js').SceneWindRuntimeSnapshot> {
    const result = await this._request({ type: 'configureWind', configuration }, []);
    if (result.wind === undefined) {
      throw new Error('Worker wind response is missing its state.');
    }
    return result.wind;
  }

  /** Inspect live SceneWindHub mode, solver readiness/sleep state, and dispatch counters. */
  async inspectWind(): Promise<import('../../shared/wind/WindFieldProtocol.js').SceneWindRuntimeSnapshot> {
    const result = await this._request({ type: 'inspectWind' }, []);
    if (result.wind === undefined) {
      throw new Error('Worker wind inspect response is missing its state.');
    }
    return result.wind;
  }

  /** Reset 3D wind streamline trail history cleanly in Scene Worker. */
  async resetWindStreamlines(): Promise<void> {
    await this._request({ type: 'resetWindStreamlines' }, []);
  }

  requestModel(
    operation: Extract<
      SceneOperation,
      { type: 'createModel' | 'configureModel' | 'inspectModel' | 'destroyModel' }
    >
  ): Promise<ModelSnapshot> {
    return this._request(operation, []).then((result) => {
      if (result.model === undefined) {
        throw new Error('Worker model response is missing its state.');
      }
      return result.model;
    });
  }
  /**
   * @param operation Explicit layer control message.
   * @returns Admitted layer mirror, without image bytes or a frame RPC.
   * @throws Actual channel/operation or missing protocol state.
   */
  requestImagery(
    operation: Extract<
      SceneOperation,
      {
        type:
          | 'createImageryLayer'
          | 'configureImageryLayer'
          | 'moveImageryLayer'
          | 'inspectImageryLayer'
          | 'destroyImageryLayer';
      }
    >
  ): Promise<ImageryLayerSnapshot> {
    return this._request(operation, []).then((result) => {
      if (result.imageryLayer === undefined) {
        throw new Error('Worker imagery response is missing its state.');
      }
      return result.imageryLayer;
    });
  }
  /**
   * @param command Explicit admitted partition control, without raw cache IDs or byte access.
   * @returns Action-correlated native result.
   * @throws Actual transport/native or mismatched response failure.
   */
  requestResourceCache<C extends SceneCacheCommand>(command: C): Promise<SceneCacheResult<C['action']>> {
    return this._request({ type: 'resourceCache', command }, []).then((result) => {
      const cache = result.resourceCache;
      if (cache === undefined || cache.action !== command.action) {
        throw new Error('Worker cache response does not match its control action.');
      }
      return cache as SceneCacheResult<C['action']>;
    });
  }
  /**
   * @param configuration New controller fields.
   * @returns Explicitly acknowledged full configuration, outside frame notifications.
   * @throws Transport or Worker configuration errors.
   */
  configureCameraController(configuration: CameraControllerPatch): Promise<CameraControllerConfiguration> {
    return this._request({ type: 'configureCameraController', configuration }, []).then(
      (result) => result.cameraController!
    );
  }
  async triggerWeatherLightning(operation: WeatherOperation): Promise<WeatherLightningEventDetail> {
    const result = await this._request(operation, []);
    if (result.lightning === undefined) {
      throw new Error('Missing Worker lightning receipt.');
    }
    return result.lightning;
  }
  async queryWeather(
    operation: Extract<WeatherOperation, { type: 'queryWeatherAt' }>
  ): Promise<WeatherSnapshot['localState']> {
    const result = await this._request(operation, []);
    if (result.weatherQuery === undefined) {
      throw new Error('Missing Worker weather query result.');
    }
    return result.weatherQuery;
  }
  /** Latest initialization/configuration acknowledgement; live ownership is enforced by the public handle. */
  get cameraControllerConfiguration(): CameraControllerConfiguration {
    return this._controllerConfiguration!;
  }
  /**
   * @internal
   * @param input Captured native event.
   * @returns No value; native clone completes synchronously, without a Promise, request ID or expected acknowledgement.
   * @throws Closed/faulted transport or native clone error.
   */
  sendCameraInput(input: CameraInput): void {
    this.requireLive();
    this._inputMessage.input = input;
    this._worker.postMessage(this._inputMessage);
  }
  /**
   * @private Send one bounded control request; no model download or GPU completion is awaited by this transport slot.
   */
  private _request(operation: SceneOperation, transfer: Transferable[]): Promise<OperationResult> {
    this.requireLive();
    // Bound explicit user requests while a Worker is busy; this is not a frame/in-flight GPU queue.
    if (this._pending.size >= 64) {
      throw new Error('Too many pending Viewer operations (limit: 64)');
    }
    const requestId = ++this._requestId;
    const message: SceneCommand = { ...operation, version: SCENE_PROTOCOL_VERSION, requestId };
    return new Promise((resolve, reject) => {
      this._pending.set(requestId, { resolve, reject });
      try {
        this._worker.postMessage(message, transfer);
      } catch (error) {
        // A clone/transfer failure has no remote response; settle and remove this local operation.
        this._pending.delete(requestId);
        reject(error);
      }
    });
  }

  /** Enforce this channel's lifecycle before admitting public operations or mirror reads.
   * @throws Error for a closed/faulted owner.
   */
  requireLive(): void {
    if (this._disposed) {
      throw new Error('Viewer has been destroyed');
    }
    if (this._fault !== undefined) {
      throw this._fault;
    }
  }

  /** Most recent admitted response; Viewer construction waits for initialization before publishing a handle. */
  get snapshot(): SceneSnapshot {
    return this._snapshot!;
  }

  /** Terminate transport ownership once and settle requests that can no longer receive a response.
   * Modification:Codex,2026-11-01;initialization abort and factory catch share this terminal transition without double Worker termination.
   * @param reason Native cancellation reason or terminal failure;default preserves the existing closed-Viewer error.
   * @returns No value;both native Workers terminate and every outstanding Promise rejects with the same supplied reason.
   * @throws Never for normal native Worker termination;does not await GPU work or send a cleanup RPC.
   */
  dispose(reason: unknown = new Error('Viewer has been destroyed')): void {
    if (this._disposed) {
      return;
    }
    this._disposed = true;
    this._worker.onmessage = null;
    this._worker.onerror = null;
    this._worker.onmessageerror = null;
    this._resourceWorker.onerror = null;
    this._resourceWorker.onmessageerror = null;
    this._worker.terminate();
    this._resourceWorker.terminate();
    for (const pending of this._pending.values()) {
      pending.reject(reason);
    }
    this._pending.clear();
  }

  /**
   * @private Decode each response once at the transport ingress.
   */
  private readonly _onMessage = (event: MessageEvent<unknown>): void => {
    try {
      const reply = readSceneReply(event.data);
      if (reply.type === 'earthOrientationState') {
        if (this._snapshot !== undefined) {
          this._snapshot = { ...this._snapshot, earthOrientation: reply.earthOrientation };
        }
        this.dispatchEvent(new CustomEvent('earthOrientationState', { detail: reply.earthOrientation }));
        if (reply.earthOrientation.status === 'failed') {
          const error = new Error(reply.earthOrientation.error);
          this.dispatchEvent(new ErrorEvent('earthOrientationerror', { message: error.message, error }));
        }
        return;
      }
      if (reply.type === 'cameraInputInterest') {
        this.dispatchEvent(new CustomEvent<boolean>('cameraCursorInterest', { detail: reply.trackCursor }));
        return;
      }
      if (reply.type === 'hdrState') {
        if (this._snapshot !== undefined) {
          this._snapshot = { ...this._snapshot, hdr: reply.hdr };
        }
        this.dispatchEvent(new CustomEvent('hdrState', { detail: reply.hdr }));
        if (reply.hdr.status === 'failed') {
          const error = new Error(reply.hdr.error);
          this.dispatchEvent(new ErrorEvent('hdrerror', { message: error.message, error }));
        }
        return;
      }
      if (reply.type === 'antiAliasingState') {
        this._antiAliasing = reply.antiAliasing;
        if (this._snapshot !== undefined) {
          this._snapshot = { ...this._snapshot, antiAliasing: reply.antiAliasing };
        }
        const current = this.dispatchEvent(
          new CustomEvent('antiAliasingState', { detail: reply.antiAliasing, cancelable: true })
        );
        if (current && reply.antiAliasing.status === 'failed') {
          const error = new Error(reply.antiAliasing.error);
          this.dispatchEvent(new ErrorEvent('antiAliasingerror', { message: error.message, error }));
        }
        return;
      }
      if (reply.type === 'lightning') {
        this.dispatchEvent(new CustomEvent('lightning', { detail: reply.lightning }));
        return;
      }
      if (reply.type === 'weatherState') {
        this._weather = reply.weather;
        if (this._snapshot !== undefined) {
          this._snapshot = { ...this._snapshot, weather: reply.weather };
        }
        this.dispatchEvent(new CustomEvent('weatherState', { detail: reply.weather }));
        return;
      }
      if (reply.type === 'environmentState') {
        if (this._snapshot !== undefined) {
          this._snapshot = { ...this._snapshot, environment: reply.environment };
        }
        this.dispatchEvent(new CustomEvent('environmentState', { detail: reply.environment }));
        if (reply.environment.status === 'failed') {
          const error = new Error(reply.environment.error);
          this.dispatchEvent(new ErrorEvent('environmenterror', { message: error.message, error }));
        }
        return;
      }
      if (reply.type === 'modelState') {
        this.dispatchEvent(new CustomEvent<ModelSnapshot>('modelState', { detail: reply.model }));
        return;
      }
      if (reply.type === 'imageryLayerState') {
        this.dispatchEvent(
          new CustomEvent<ImageryLayerSnapshot>('imageryLayerState', { detail: reply.imageryLayer })
        );
        return;
      }
      if (reply.type === 'imageryTileErrors') {
        this.dispatchEvent(
          new CustomEvent<readonly ImageryTileError[]>('imageryTileErrors', { detail: reply.errors })
        );
        return;
      }
      if (reply.type === 'fault') {
        this._fail(new Error(reply.message));
        return;
      }
      if (reply.type === 'frameTasks') {
        this._acceptSnapshot(reply.snapshot);
        this.dispatchEvent(new Event('frameTasks'));
        return;
      }
      const pending = this._pending.get(reply.requestId);
      if (pending === undefined) {
        throw new Error(`Unknown Worker response: ${reply.requestId}`);
      }
      this._pending.delete(reply.requestId);
      if (reply.type === 'error') {
        pending.reject(new Error(reply.message));
      } else {
        this._acceptSnapshot(reply.snapshot);
        if (reply.cameraController !== undefined) {
          this._controllerConfiguration = reply.cameraController;
        }
        pending.resolve({
          snapshot: reply.snapshot,
          pick: reply.pick,
          weatherQuery: reply.weatherQuery,
          lightning: reply.lightning,
          model: reply.model,
          cameraController: reply.cameraController,
          imageryLayer: reply.imageryLayer,
          resourceCache: reply.resourceCache,
          featureTransformProgram: reply.featureTransformProgram,
          fracture: reply.fracture,
          fractures: reply.fractures,
          spatialFeatures: reply.spatialFeatures,
          batchFracture: reply.batchFracture,
          wind: reply.wind,
        });
      }
    } catch (error) {
      this._fail(error instanceof Error ? error : new Error(String(error)));
    }
  };
  /**
   * @private Control replies may carry AA data;periodic frame notices omit it. Enrich the newly decoded owned root with the retained state without another clone or normalization.
   */
  private _acceptSnapshot(snapshot: SceneSnapshot): void {
    if (snapshot.weather !== undefined) {
      this._weather = snapshot.weather;
    } else if (this._weather !== undefined) {
      (snapshot as { weather: WeatherSnapshot }).weather = this._weather;
    }
    if (snapshot.antiAliasing !== undefined) {
      this._antiAliasing = snapshot.antiAliasing;
    } else if (this._antiAliasing !== undefined) {
      (snapshot as { antiAliasing: AntiAliasingState }).antiAliasing = this._antiAliasing;
    }
    this._snapshot = snapshot;
  }

  /**
   * @private Expose Worker startup/uncaught errors to pending requests and the Viewer.
   */
  private readonly _onWorkerError = (event: ErrorEvent): void => {
    this._fail(new Error(event.message || 'Worker failed to start or execute'));
  };

  /**
   * @private A response clone failure invalidates the transport channel.
   */
  private readonly _onMessageError = (): void => {
    this._fail(new Error('Worker response could not be decoded'));
  };

  /**
   * @private Settle real transport failure and publish it even when no query is pending.
   */
  private _fail(error: Error): void {
    this._fault = error;
    for (const pending of this._pending.values()) {
      pending.reject(error);
    }
    this._pending.clear();
    this.dispatchEvent(new ErrorEvent('error', { message: error.message, error }));
  }
}
