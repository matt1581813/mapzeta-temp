import { isWeatherOperation, type WeatherOperation } from '../../shared/protocol/WeatherProtocol.js';
import type { WeatherLightningEventDetail, WeatherSnapshot } from '../../shared/weather/WeatherTypes.js';
import { EnvironmentConfiguration } from '../../shared/environment/EnvironmentConfiguration.js';
import { validateCloudPipeline } from '../../shared/volume/Clouds.js';
import { ResourceClient } from '../resources/ResourceClient.js';
import { readSceneMessage } from '../../shared/protocol/SceneProtocol.js';
import type { SceneReply, SceneSnapshot } from '../../shared/protocol/SceneProtocol.js';
import { WebGPUBackend } from '../gpu/WebGPUBackend.js';
import { FrameScheduler } from './FrameScheduler.js';
import { FrameTasksRuntime } from './FrameTasksRuntime.js';
import { FramePipeline } from '../pipeline/FramePipeline.js';
import { Scene } from '../scene/Scene.js';
import { ModelCollection } from '../features/model/ModelCollection.js';
import type { ModelSnapshot } from '../../shared/protocol/ModelProtocol.js';
import { GlobeSurface } from '../features/globe/GlobeSurface.js';
import { CameraController } from '../scene/CameraController.js';
import { SceneDepthPicker } from '../scene/SceneDepthPicker.js';
import { Ellipsoid } from '@cesium/core';
import type { CameraControllerConfiguration } from '../../shared/protocol/CameraInputProtocol.js';
import { ImageryLayerCollection } from '../features/imagery/ImageryLayerCollection.js';
import type { ImageryLayerSnapshot } from '../../shared/protocol/ImageryProtocol.js';
import { SceneResourceCache } from '../resources/SceneResourceCache.js';
import type { SceneCacheCommand, SceneCacheResult } from '../../shared/protocol/SceneCacheProtocol.js';
import { NaturalEnvironment } from '../features/environment/NaturalEnvironment.js';
import type { PreparedEnvironmentResize } from '../features/environment/NaturalEnvironment.js';
import { SceneWindHub } from '../features/wind/SceneWindHub.js';
import type { EnvironmentSnapshot } from '../../shared/environment/EnvironmentConfiguration.js';
import { SurfaceColorState } from '../pipeline/SurfaceColorState.js';
import type { HdrState } from '../../shared/postProcess/HdrState.js';
import { SceneEarthOrientation } from '../scene/SceneEarthOrientation.js';
import { ResourceAstronomyJsonLoader } from '../resources/ResourceAstronomyJsonLoader.js';
import type { EarthOrientationSnapshot } from '../../shared/astronomy/EarthOrientationConfiguration.js';
import type { AntiAliasingState } from '../../shared/postProcess/AntiAliasingState.js';

/** System frame-task identity of the one-shot imagery tile-error flush. */
const imageryTileErrorTaskId = 2;

/** Owns Worker startup and messages; scene/features are introduced by the migration plan. */
export class SceneWorkerRuntime {
  private readonly _scope: DedicatedWorkerGlobalScope;
  private _backend: WebGPUBackend | undefined;
  private _scheduler: FrameScheduler | undefined;
  private _scene: Scene | undefined;
  private _tasks: FrameTasksRuntime | undefined;
  private _resources: ResourceClient | undefined;
  private _resourceCache: SceneResourceCache | undefined;
  /** Policy ids created while no resourceCache partition is configured; their resources load from the network. */
  private readonly _inertPolicies = new Set<string>();
  private _models: ModelCollection | undefined;
  private _globe: GlobeSurface | undefined;
  private _imagery: ImageryLayerCollection | undefined;
  private _imageryReady: Promise<void> | undefined;
  private _surfaceColors: SurfaceColorState | undefined;
  private _pipeline: FramePipeline | undefined;
  private _cameraController: CameraController | undefined;
  private _depthPicker: SceneDepthPicker | undefined;
  private _environment: NaturalEnvironment | undefined;
  private _windHub: SceneWindHub | undefined;
  private _earthOrientation: SceneEarthOrientation | undefined;
  private _initializing = false;
  private _destroyed = false;

  /**
   * @param scope The actual dedicated worker environment, not a main-thread renderer.
   */
  constructor(scope: DedicatedWorkerGlobalScope) {
    this._scope = scope;
  }

  /**
   * Receive and execute an explicit API command.
   * @param value Unknown data at the Worker message boundary.
   * @returns Completion after a response has been posted.
   * @throws Only if a response itself cannot be sent; ordinary operation failures are reported.
   */
  async handleMessage(value: unknown): Promise<void> {
    let requestId: number | undefined;
    try {
      const command = readSceneMessage(value);
      if (command.type === 'cameraInput') {
        if (this._cameraController === undefined || this._destroyed) {
          throw new Error('Scene camera input is not active.');
        }
        if (this._scheduler!.running) {
          this._cameraController.receiveInput(command.input);
        }
        return;
      }
      requestId = command.requestId;
      let pick: import('../../shared/data/ScenePick.js').ScenePickResult | undefined;
      let lightning: WeatherLightningEventDetail | undefined;
      let weatherQuery: WeatherSnapshot['localState'] | undefined;
      let model: ModelSnapshot | undefined;
      let imageryLayer: ImageryLayerSnapshot | undefined;
      let resourceCache: SceneCacheResult | undefined;
      let cameraController: CameraControllerConfiguration | undefined;
      let fracture:
        import('../../shared/protocol/FeatureFractureProtocol.js').FeatureFractureResult | null | undefined;
      let fractures:
        import('../../shared/protocol/FeatureFractureProtocol.js').FeatureFractureRuntimeSnapshot | undefined;
      let spatialFeatures:
        | readonly import('../../shared/destruction/DestructionVolumeProtocol.js').SpatialFeatureCandidate[]
        | undefined;
      let batchFracture:
        import('../../shared/destruction/DestructionVolumeProtocol.js').BatchFractureVolumeResult | undefined;
      let featureTransformProgram:
        | import('../../shared/protocol/FeatureTransformProgramProtocol.js').FeatureTransformProgramRuntimeSnapshot
        | null
        | undefined;
      let wind: import('../../shared/wind/WindFieldProtocol.js').SceneWindRuntimeSnapshot | undefined;
      if (command.type === 'initialize') {
        if (this._initializing || this._backend !== undefined || this._destroyed) {
          throw new Error('Scene Worker has already been initialized');
        }
        const environment =
          command.environment === undefined
            ? undefined
            : EnvironmentConfiguration.normalize(command.environment);
        if (environment !== undefined) {
          validateCloudPipeline(
            environment,
            command.hdrConfiguration?.enabled ?? false,
            command.antiAliasingConfiguration?.mode ?? 'off'
          );
        }
        this._initializing = true;
        // ResourceClient owns the new environment's validation/capture once, before any request or frame starts.
        this._resources = await ResourceClient.connect(command.resourcePort, {
          environment: command.resourceEnvironment,
          publication: {
            maxOperations: 2,
            minimumFrameLeadMs: 0.45,
            starvationGuarantee: { frames: 1 },
          },
        });
        if (command.resourceCache !== undefined) {
          this._resourceCache = await SceneResourceCache.create(this._resources, command.resourceCache);
        }
        const scene = new Scene(
          command.surface.clearColor,
          command.clock,
          command.camera,
          command.surface.width,
          command.surface.height,
          command.globe === undefined ? Ellipsoid.WGS84 : new Ellipsoid(...command.globe.radii)
        );
        scene.camera.resize(command.surface.width, command.surface.height, command.surface.pixelRatio ?? 1);
        const tasks = new FrameTasksRuntime(scene, this);
        for (const registration of command.workerTaskModules ?? []) {
          const module = await import(registration.url);
          tasks.registerModule(registration.moduleId, registration.version, module);
        }
        const backend = await WebGPUBackend.create(command.canvas, command.surface, scene.backgroundColor);
        this._scene = scene;
        this._tasks = tasks;
        this._backend = backend;
        this._models = new ModelCollection(
          backend,
          this._resources,
          this._onModelState,
          this._resourceCache
        );
        if (command.globe !== undefined) {
          this._globe = await GlobeSurface.create(
            backend,
            this._resources,
            command.globe,
            command.surface.pixelRatio ?? 1,
            this._resourceCache
          );
          scene.setSurface(this._globe);
        }
        this._surfaceColors = new SurfaceColorState(this._models, this._globe);
        const depthPicker = (this._depthPicker = new SceneDepthPicker(
          backend,
          scene.camera,
          () => (this._models?.depthContentRevision ?? 0) + (this._globe?.heightRevision ?? 0)
        ));
        backend.setDepthObserver(depthPicker);
        const controller = (this._cameraController = new CameraController(scene.camera, {
          ellipsoid: scene.camera.ellipsoid,
          surface: this._globe,
          ground: scene.ground,
          depthPicker,
          onCursorInterest: this._onCursorInterest,
          ...(command.cameraController === undefined ? {} : { configuration: command.cameraController }),
        }));
        tasks.setCameraController(controller, performance.timeOrigin);
        cameraController = controller.configuration;
        const loop = command.renderLoop ?? { enabled: true, targetFrameRate: 240, loadTimeRatio: 0.5 };
        this._pipeline = new FramePipeline(backend, scene, tasks, this._resources, this._models, this._globe);
        if (command.earthOrientation !== undefined) {
          this._earthOrientationOwner().configure(command.earthOrientation, scene.clock.currentTime);
        }
        if (command.hdrConfiguration !== undefined) {
          this._environmentOwner().configureHdr(command.hdrConfiguration);
        }
        if (command.antiAliasingConfiguration !== undefined) {
          this._environmentOwner().configureAntiAliasing(command.antiAliasingConfiguration);
        }
        // Codex,2026-11-12: environment media validate against the admitted HDR/AA request.
        if (environment !== undefined) {
          this._environmentOwner().configureCaptured(environment);
        }
        if (this._globe?.enableLighting) {
          this._environmentOwner();
        }
        this._scheduler = new FrameScheduler(
          this._pipeline,
          this,
          this._scope,
          loop.targetFrameRate,
          loop.loadTimeRatio
        );
        backend.device.addEventListener('uncapturederror', this._onGpuError);
        // Device loss is asynchronous and must stop the owner, even without a pending API request.
        void backend.device.lost.then(this._onDeviceLost);
        this._scheduler.configure(loop.enabled, loop.targetFrameRate, loop.loadTimeRatio);
        this._initializing = false;
      } else {
        // Message lifecycle boundary: no command may use an owner before startup or after disposal.
        if (this._backend === undefined || this._destroyed) {
          throw new Error('Scene Worker is not active');
        }
        if (command.type === 'pick') {
          const hit = this._backend.pick(command.u, command.v, (draws) => this._models!.encodePick(draws));
          if (!this._scheduler!.running) {
            this._backend.flushPausedPicks();
          }
          pick = await hit;
        }
        if (command.type === 'resize') {
          // Prepare the coupled view before publishing the new physical surface; rejected limits change neither.
          this._backend.validateResize(command.width, command.height);
          const camera = this._scene!.camera;
          const previousWidth = this._backend.width;
          const previousHeight = this._backend.height;
          const previousRatio = camera.pixelRatio;
          if (this._environment !== undefined) {
            const surface = this._backend.prepareResize(command.width, command.height);
            let effect: PreparedEnvironmentResize | undefined;
            try {
              effect = await this._environment.prepareResize(surface);
              camera.resize(command.width, command.height, command.pixelRatio);
              this._backend.publishResize(surface);
              this._environment.publishResize(effect, surface);
            } catch (error) {
              this._environment.discardResize(effect, surface);
              this._backend.discardResize(surface);
              camera.resize(previousWidth, previousHeight, previousRatio);
              throw error;
            }
          } else {
            camera.resize(command.width, command.height, command.pixelRatio);
            try {
              this._backend.applyResize(command.width, command.height);
            } catch (error) {
              // A native replacement view can fail after Camera preparation. Depth/canvas stayed current; restore its coupled viewport before reporting the original failure.
              camera.resize(previousWidth, previousHeight, previousRatio);
              throw error;
            }
          }
          if (command.pixelRatio !== undefined) {
            this._globe?.setPixelRatio(command.pixelRatio);
          }
        }
        if (command.type === 'addWorkerTask') {
          this._tasks!.addWorkerTask(command.id, command.module, command.once);
        }
        if (command.type === 'removeWorkerTask') {
          this._tasks!.removeWorkerTask(command.id);
        }
        if (command.type === 'setMainFrameTasks') {
          this._tasks!.setMainFrameTasks(command.enabled, command.intervalFrames);
        }
        if (command.type === 'configureRenderLoop') {
          this._scheduler!.configure(
            command.configuration.enabled,
            command.configuration.targetFrameRate,
            command.configuration.loadTimeRatio
          );
          if (!command.configuration.enabled) {
            this._backend.flushPausedPicks();
            this._cameraController!.reset();
          }
        }
        if (command.type === 'configureCameraController') {
          cameraController = this._cameraController!.configure(command.configuration);
        }
        if (command.type === 'configureClock') {
          this._scene!.configureClock(command.configuration);
        }
        if (isWeatherOperation(command.type)) {
          const op = command as WeatherOperation;
          const owner = this._environmentOwner();
          if (op.type === 'triggerLightning') {
            lightning = owner.triggerLightning(op.request);
          } else if (op.type === 'queryWeatherAt') {
            weatherQuery = owner.weather.queryAt(
              op.longitudeDegrees,
              op.latitudeDegrees,
              op.altitudeMetres ?? 0
            );
          } else {
            owner.changeWeather(op);
          }
        }
        if (command.type === 'configureEnvironment') {
          this._environmentOwner().configure(command.configuration);
        }
        if (command.type === 'configureEarthOrientation') {
          this._earthOrientationOwner().configure(command.configuration, this._scene!.clock.currentTime);
        }
        if (command.type === 'configureHdr') {
          this._environmentOwner().configureHdr(command.configuration);
        }
        if (command.type === 'configureAntiAliasing') {
          this._environmentOwner().configureAntiAliasing(command.configuration);
        }
        if (command.type === 'resetAntiAliasingHistory') {
          this._environment?.resetAntiAliasingHistory();
        }
        if (command.type === 'configureNaniteSvt') {
          this._models?.configureNaniteSvt(command.options);
        }
        if (command.type === 'configureNaniteGeometry') {
          this._models?.configureNaniteGeometry(command.options);
        }
        if (command.type === 'configureGltfSvt') {
          this._models?.configureGltfSvt(command.options);
        }
        if (command.type === 'tickClock') {
          this._scene!.advanceClock();
        }
        if (command.type === 'setCameraView') {
          this._scene!.camera.setView(command.view);
        }
        if (command.type === 'setCameraProjection') {
          this._scene!.camera.setProjection(command.projection);
        }
        if (command.type === 'moveCamera') {
          this._scene!.camera.applyMotion(command.motion);
        }
        if (command.type === 'createModel') {
          model = this._models!.create(command.id, command.configuration, command.group);
          this._environmentOwner().setModelPresence(true);
        }
        if (command.type === 'configureModel') {
          model = this._models!.configure(command.id, command.patch);
        }
        if (command.type === 'inspectModel') {
          model = this._models!.inspect(command.id);
        }
        if (command.type === 'destroyModel') {
          model = await this._models!.remove(command.id);
          this._environment?.setModelPresence(this._models!.hasModels);
        }
        if (command.type === 'setModelFeatureStyles') {
          await this._models!.setFeatureStyles(command.entries);
        }
        if (command.type === 'clearModelFeatureStyles') {
          await this._models!.clearFeatureStyles(command.modelId, command.targets);
        }
        if (command.type === 'setModelExplodeEffect') {
          await this._models!.setExplodeEffect(command.options ?? undefined);
        }
        if (command.type === 'createModelFeatureTransformProgram') {
          await this._models!.createFeatureTransformProgram(command.id, command.options);
        }
        if (command.type === 'updateModelFeatureTransformProgram') {
          await this._models!.updateFeatureTransformProgram(command.id, command.patch);
        }
        if (command.type === 'destroyModelFeatureTransformProgram') {
          await this._models!.destroyFeatureTransformProgram(command.id);
        }
        if (command.type === 'inspectModelFeatureTransformProgram') {
          featureTransformProgram = this._models!.inspectFeatureTransformProgram(command.id);
        }
        if (command.type === 'fractureModelFeature') {
          fracture = await this._models!.fractureFeature(command.target, command.options);
        }
        if (command.type === 'fractureModelAt') {
          const camera = this._scene!.camera;
          const ray = camera.getPickRay({
            x: command.u * camera.cssWidth,
            y: command.v * camera.cssHeight,
          });
          const pickPromise = this._backend.pick(command.u, command.v, (draws) =>
            this._models!.encodePick(draws)
          );
          if (!this._scheduler!.running) {
            this._backend.flushPausedPicks();
          }
          const hit = await pickPromise;
          if (hit === undefined) {
            fracture = null;
          } else {
            fracture = await this._models!.fractureFromPick(hit, ray, command.options);
          }
        }
        if (command.type === 'clearModelFractures') {
          await this._models!.clearFractures(command.modelId);
        }
        if (command.type === 'setPhysicsField') {
          this._models!.setPhysicsField(command.field);
        }
        if (command.type === 'removePhysicsField') {
          this._models!.removePhysicsField(command.fieldId);
        }
        if (command.type === 'clearPhysicsFields') {
          this._models!.clearPhysicsFields();
        }
        if (command.type === 'setImpactFractureConfig') {
          this._models!.setImpactFractureConfig(command.config);
        }
        if (command.type === 'setPhysicsGravity') {
          this._models!.setPhysicsGravity(command.gravity);
        }
        if (command.type === 'setPhysicsBackend') {
          await this._models!.setPhysicsBackend(command.backend);
        }
        if (command.type === 'queryFeaturesInVolume') {
          spatialFeatures = await this._models!.queryFeaturesInVolume(command.query);
        }
        if (command.type === 'fractureInVolume') {
          batchFracture = await this._models!.fractureInVolume(command.options);
        }
        if (command.type === 'syncDestructionMaterials') {
          this._models!.syncDestructionMaterials(command.payload);
        }
        if (command.type === 'inspectModelFractures') {
          fractures = this._models!.inspectFractures();
        }
        if (command.type === 'configureGlobe') {
          if (this._globe === undefined) {
            throw new Error('This Viewer has no globe surface.');
          }
          this._globe.configure(command.patch);
          if (
            command.patch.enableLighting !== undefined &&
            (this._globe.enableLighting || this._environment !== undefined)
          ) {
            this._environmentOwner().setGlobe(this._globe);
          }
          if (command.patch.wireframe === true) {
            await this._globe.prepareWireframe();
          }
          if (
            command.patch.nanite !== undefined ||
            (command.patch.modifications !== undefined && this._globe.naniteEnabled)
          ) {
            await this._globe.prepareNanite();
          }
        }
        if (command.type === 'createImageryLayer') {
          if (this._globe === undefined) {
            throw new Error('Imagery layers require an active globe surface.');
          }
          if (this._imagery === undefined) {
            this._imagery = new ImageryLayerCollection(
              this._backend,
              this._resources!,
              this._onImageryState,
              this._resourceCache,
              this._scheduleImageryTileErrors,
              this._globe.usesTerrainNormals
            );
            this._globe.setImagery(this._imagery);
            this._imageryReady = this._attachImagery(this._imagery);
          }
          const imagery = this._imagery;
          await this._imageryReady;
          if (this._destroyed || this._imagery !== imagery || this._globe === undefined) {
            throw new Error('Imagery surface was removed during preparation.');
          }
          imageryLayer = imagery.create(command.id, command.configuration, command.index);
        }
        if (command.type === 'configureImageryLayer') {
          imageryLayer = this._imageryOwner().configure(command.id, command.patch);
        }
        if (command.type === 'moveImageryLayer') {
          imageryLayer = this._imageryOwner().move(command.id, command.index);
        }
        if (command.type === 'inspectImageryLayer') {
          imageryLayer = this._imageryOwner().inspect(command.id);
        }
        if (command.type === 'destroyImageryLayer') {
          imageryLayer = this._imageryOwner().remove(command.id);
        }
        if (command.type === 'removeGlobe') {
          const globe = this._globe;
          const imagery = this._imagery;
          this._globe = undefined;
          this._imagery = undefined;
          this._imageryReady = undefined;
          this._cameraController!.setSurface(undefined);
          this._scene!.setSurface(undefined);
          this._pipeline!.setGlobe(undefined);
          this._environment?.setGlobe(undefined);
          this._surfaceColors!.setGlobe(undefined);
          await this._surfaceColors!.setImagery(undefined);
          imagery?.destroy();
          globe?.setImagery(undefined);
          globe?.destroy();
        }
        if (command.type === 'inspect' && command.naniteDraws) {
          await this._models!.requestDrawStatistics();
        }
        if (command.type === 'inspect' && command.cloudDiagnostics) {
          await this._environment?.requestCloudDiagnostics();
        }
        if (command.type === 'resourceCache') {
          resourceCache = await this._executeResourceCache(command.command);
        }
        if (command.type === 'configureWind') {
          const hub = this._windHubOwner();
          hub.configure(command.configuration);
          const env = this._environmentOwner();
          env.notifyWindChanged();
          wind = hub.inspectSnapshot();
        }
        if (command.type === 'inspectWind') {
          const hub = this._windHubOwner();
          wind = hub.inspectSnapshot();
        }
        if (command.type === 'resetWindStreamlines') {
          this._environment?.resetWindStreamlines();
        }
        if (command.type === 'destroy') {
          await this._destroy();
        }
      }
      this._reply({
        type: 'result',
        requestId,
        snapshot: this._snapshot(
          command.type === 'inspect',
          command.type === 'inspect' ||
            command.type === 'initialize' ||
            command.type === 'configureAntiAliasing' ||
            command.type === 'resetAntiAliasingHistory'
        ),
        pick,
        model,
        cameraController,
        imageryLayer,
        resourceCache,
        weatherQuery,
        lightning,
        ...(featureTransformProgram === undefined ? {} : { featureTransformProgram }),
        ...(fracture === undefined ? {} : { fracture }),
        ...(fractures === undefined ? {} : { fractures }),
        ...(spatialFeatures === undefined ? {} : { spatialFeatures }),
        ...(batchFracture === undefined ? {} : { batchFracture }),
        ...(wind === undefined ? {} : { wind }),
      });
      if (command.type === 'destroy') {
        this._scope.close();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (requestId === undefined) {
        this._reply({ type: 'fault', message });
      } else {
        this._reply({ type: 'error', requestId, message });
      }
    }
  }

  /** Send only subscribed completed-frame state; no main request, ACK or GPU-idle wait is introduced. */
  sendMainFrameSignal(): void {
    this._reply({ type: 'frameTasks', snapshot: this._snapshot(false, false) });
  }

  /**
   * @param error Actual user-task/submission failure; stop is owned by FrameScheduler before this report.
   */
  reportFrameError(error: unknown): void {
    this._reply({ type: 'fault', message: error instanceof Error ? error.message : String(error) });
  }

  /**
   * @private Build a snapshot only for explicit requests, not for each frame.
   */
  private _snapshot(inspectGpu = false, includeAntiAliasing = true): SceneSnapshot {
    const backend = this._backend!;
    const scene = this._scene!;
    const color = scene.backgroundColor;
    const tasks = this._tasks!;
    const snapshot: SceneSnapshot = {
      running: this._scheduler!.running,
      frameSerial: scene.frameNumber,
      timestamp: scene.timestamp,
      targetFrameRate: this._scheduler!.targetFrameRate,
      loadTimeRatio: this._scheduler!.loadTimeRatio,
      width: backend.width,
      height: backend.height,
      format: backend.format,
      resourceConnected: this._resources!.active,
      backgroundColor: [color.r, color.g, color.b, color.a],
      frameTasks: {
        workerCount: tasks.workerCount,
        systemCount: tasks.systemCount,
        mainNotificationCount: tasks.mainNotificationCount,
      },
      clock: scene.clockSnapshot(),
      camera: scene.camera.snapshot(),
      globe: this._globe?.snapshot(),
      imagery: this._imagery?.snapshot(),
      environment: this._environment?.snapshot(),
      ...(this._environment?.weather.revision ? { weather: this._environment.weatherSnapshot() } : {}),
      hdr: this._environment?.hdrSnapshot(),
      ...(this._earthOrientation === undefined
        ? {}
        : { earthOrientation: this._earthOrientation.snapshot() }),
      ...(inspectGpu
        ? (() => {
            const cloudDiag = this._environment?.cloudDiagnosticsSnapshot();
            return {
              gpu: {
                buffers: backend.bufferCount,
                textures: backend.textureCount,
                bindGroupCreates: backend.bindGroups.getStats().createCount,
                ...this._models!.diagnostics,
                ...(cloudDiag === undefined ? {} : { clouds: cloudDiag }),
              },
            };
          })()
        : {}),
    };
    // Control state is already pushed on change. A periodic frame signal must not re-clone or re-validate stable AA configuration.
    if (includeAntiAliasing && this._environment !== undefined) {
      (snapshot as { antiAliasing: AntiAliasingState }).antiAliasing =
        this._environment.antiAliasingSnapshot();
    }
    return snapshot;
  }

  /**
   * @private Stop callbacks before releasing GPU and port ownership.
   */
  private async _destroy(): Promise<void> {
    this._destroyed = true;
    this._scheduler!.destroy();
    this._tasks!.destroy();
    this._scene!.destroy();
    this._cameraController!.destroy();
    this._backend?.setDepthObserver(undefined);
    this._depthPicker?.destroy();
    this._depthPicker = undefined;
    this._environment?.destroy();
    this._windHub?.destroy();
    this._windHub = undefined;
    this._scene!.setEarthOrientation(undefined);
    this._earthOrientation?.destroy();
    this._surfaceColors!.destroy();
    const models = this._models!.destroy();
    this._imagery?.destroy();
    this._globe?.setImagery(undefined);
    this._scene!.setSurface(undefined);
    this._globe?.destroy();
    try {
      const results = await Promise.allSettled([models, this._resourceCache?.destroy()]);
      for (const result of results) {
        if (result.status === 'rejected') {
          throw result.reason;
        }
      }
    } finally {
      this._resources!.destroy();
      this._backend!.destroy();
    }
  }

  /**
   * @private Send an explicit response through the Worker transport boundary.
   */
  private _reply(reply: SceneReply): void {
    this._scope.postMessage(reply);
  }
  /**
   * Without a configured partition, createPolicy still succeeds with persisted:false so application code needs no branch; every other control requires the partition.
   * @private
   */
  private async _executeResourceCache(command: SceneCacheCommand): Promise<SceneCacheResult> {
    if (this._resourceCache !== undefined) {
      return await this._resourceCache.execute(command);
    }
    if (command.action !== 'createPolicy') {
      throw new Error('Resource cache is not configured for this Viewer.');
    }
    const { id, category } = command.definition;
    if (this._inertPolicies.has(id)) {
      throw new Error(`Cache policy ${id} already exists in this Viewer.`);
    }
    this._inertPolicies.add(id);
    return { action: 'createPolicy', value: { id, category, persisted: false } };
  }
  /**
   * @private Emit only real asynchronous model ready/failure transitions; no per-frame object polling.
   */
  private readonly _onModelState = (model: ModelSnapshot): void => {
    this._reply({ type: 'modelState', model });
  };
  /**
   * @private Only actual source preparation/failure emits a main-thread layer notification.
   */
  private readonly _onImageryState = (imageryLayer: ImageryLayerSnapshot): void => {
    this._reply({ type: 'imageryLayerState', imageryLayer });
  };
  /**
   * @private Coalesce subscribed tile failures into one message at the next frame start: a one-shot system task exists only while failures are queued.
   */
  private _imageryTileErrorsScheduled = false;
  private readonly _scheduleImageryTileErrors = (): void => {
    if (this._imageryTileErrorsScheduled) {
      return;
    }
    this._imageryTileErrorsScheduled = true;
    this._tasks!.addSystemTask(imageryTileErrorTaskId, this._imageryTileErrorTask, true);
  };
  private readonly _imageryTileErrorTask = {
    /** Send the batch queued since the last flush; a collection replaced in between is read at execution. */ execute:
      (): void => {
        this._imageryTileErrorsScheduled = false;
        const errors = this._imagery?.takeTileErrors();
        if (errors !== undefined) {
          this._reply({ type: 'imageryTileErrors', errors });
        }
      },
  };
  /**
   * @private Only requested/prepared/accepted/failed environment transitions notify main; no per-frame snapshots or ACKs.
   */
  private readonly _onEnvironmentState = (environment: EnvironmentSnapshot): void => {
    this._reply({ type: 'environmentState', environment });
  };
  /**
   * @private Notify only actual reference-frame configuration/readiness/coverage changes.
   */
  private readonly _onEarthOrientationState = (earthOrientation: EarthOrientationSnapshot): void => {
    this._reply({ type: 'earthOrientationState', earthOrientation });
  };
  /**
   * @private Lazily attach one actual Scene provider using the existing bounded ResourceClient connection.
   */
  private _earthOrientationOwner(): SceneEarthOrientation {
    if (this._earthOrientation === undefined) {
      this._earthOrientation = new SceneEarthOrientation(
        new ResourceAstronomyJsonLoader(this._resources!),
        this._onEarthOrientationState
      );
      this._scene!.setEarthOrientation(this._earthOrientation);
    }
    return this._earthOrientation;
  }
  private _windHubOwner(): SceneWindHub {
    if (this._windHub === undefined) {
      this._windHub = new SceneWindHub(this._backend!, undefined, { autoManageSolvers: true });
      this._models?.setWindHub(this._windHub);
    }
    return this._windHub;
  }
  /**
   * @private Lazy ordinary environment shares the already initialized Scene, GPU and frame budget.
   */
  private _environmentOwner(): NaturalEnvironment {
    if (this._environment === undefined) {
      const hub = this._windHubOwner();
      this._environment = new NaturalEnvironment({
        backend: this._backend!,
        scene: this._scene!,
        resources: this._resources!,
        globe: this._globe,
        budget: this._pipeline!.loadBudget,
        colors: this._surfaceColors!,
        onState: this._onEnvironmentState,
        onLightning: (lightning) => this._reply({ type: 'lightning', lightning }),
        onWeatherState: (weather) => this._reply({ type: 'weatherState', weather }),
        onHdrState: this._onHdrState,
        onAntiAliasingState: this._onAntiAliasingState,
        windHub: hub,
      });
      this._environment.setGlobe(this._globe);
    }
    return this._environment;
  }
  /**
   * @private New imagery cannot publish default-format commands while current/pending HDR contracts prepare. Failed initial attachment has no layers to preserve.
   * Modification: Codex,2026-11-02;attachment requires floating imagery accumulation in this same Scene owner without enabling HDR or another renderer.
   */
  private async _attachImagery(imagery: ImageryLayerCollection): Promise<void> {
    try {
      await this._surfaceColors!.setImagery(imagery);
      this._environmentOwner().requireImageryComposition();
    } catch (error) {
      if (!this._destroyed && this._imagery === imagery) {
        this._imagery = undefined;
        this._globe?.setImagery(undefined);
        await this._surfaceColors!.setImagery(undefined);
        imagery.destroy();
      }
      throw error;
    }
  }
  /**
   * @private Actual HDR request/adoption/failure boundaries only; ordinary frames send no HDR messages.
   */
  private readonly _onHdrState = (hdr: HdrState): void => {
    this._reply({ type: 'hdrState', hdr });
  };
  /**
   * @private Actual AA request/adoption/failure changes only;there is no frame ACK or status polling.
   */
  private readonly _onAntiAliasingState = (antiAliasing: AntiAliasingState): void => {
    this._reply({ type: 'antiAliasingState', antiAliasing });
  };
  /**
   * @private Explicit layer commands require the actual owner; no render-frame check or fallback source is involved.
   */
  private _imageryOwner(): ImageryLayerCollection {
    if (this._imagery === undefined) {
      throw new Error('Scene imagery collection is not active.');
    }
    return this._imagery;
  }
  /**
   * @private Main needs current hover position only while a real wheel half-movement can still affect navigation. No request/ACK or frame snapshot is attached.
   */
  private readonly _onCursorInterest = (trackCursor: boolean): void => {
    this._reply({ type: 'cameraInputInterest', trackCursor });
  };

  /**
   * @private Convert native uncaptured GPU errors into a stopped-owner fault.
   */
  private readonly _onGpuError = (event: GPUUncapturedErrorEvent): void => {
    this._scheduler!.stop();
    this._backend!.invalidateDevice();
    this._resources!.destroy(event.error);
    this._reply({ type: 'fault', message: event.error.message });
  };

  /**
   * @private Ignore only intentional owner destruction; otherwise expose real device loss.
   */
  private readonly _onDeviceLost = (info: GPUDeviceLostInfo): void => {
    if (this._destroyed) {
      return;
    }
    this._scheduler!.stop();
    this._backend!.invalidateDevice();
    this._resources!.destroy(new Error(info.message));
    this._reply({ type: 'fault', message: `WebGPU device lost: ${info.reason}: ${info.message}` });
  };
}
