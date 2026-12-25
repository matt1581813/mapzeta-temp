import { SceneWorkerClient } from './bridge/SceneWorkerClient.js';
import { parseViewerOptions, prepareViewerGlobe } from './parseViewerOptions.js';
import type { PreparedViewport, ViewerOptions } from './parseViewerOptions.js';
import { RESOURCE_PROTOCOL_VERSION } from '../shared/protocol/ResourceProtocol.js';
import {
  readNaniteInitialGeometryBytes,
  readNaniteIndicesPerVertex,
  readRenderLoopConfiguration,
} from '../shared/protocol/SceneProtocol.js';
import type { RenderLoopConfiguration, SceneSnapshot } from '../shared/protocol/SceneProtocol.js';
import { readWorkerTaskModules } from '../shared/protocol/FrameTaskProtocol.js';
import { SceneHandle } from './SceneHandle.js';
import { ClockHandle } from './ClockHandle.js';
import { readClockConfiguration } from '../shared/protocol/ClockProtocol.js';
import { CameraHandle } from './CameraHandle.js';
import { readCameraConfiguration } from '../shared/protocol/CameraProtocol.js';
import { readCameraControllerPatch } from '../shared/protocol/CameraInputProtocol.js';
import { CameraControllerHandle } from './CameraControllerHandle.js';
import { CanvasInput } from './input/CanvasInput.js';
import { readResourceCacheConfiguration } from '../shared/protocol/SceneCacheProtocol.js';
import { validateCloudPipeline } from '../shared/volume/Clouds.js';
import { validateVolumetricFogPipeline } from '../shared/volume/VolumetricFog.js';
import { validateVolumePipeline } from '../shared/volume/HomogeneousVolume.js';
import {
  EnvironmentConfiguration,
  environmentRequest,
} from '../shared/environment/EnvironmentConfiguration.js';
import { HdrConfiguration } from '../shared/postProcess/HdrConfiguration.js';
import { prepareEarthOrientationConfiguration } from './astronomy/prepareEarthOrientationConfiguration.js';
import { AntiAliasingConfiguration } from '../shared/postProcess/AntiAliasingConfiguration.js';
import { Timeline } from '../../widgets/Source/Timeline/Timeline.js';

/** Browser host for the Worker-first scene, default ellipsoid globe and explicit model/configuration handles. */
export class Viewer extends EventTarget {
  readonly canvas: HTMLCanvasElement;
  readonly scene: SceneHandle;
  readonly clock: ClockHandle;
  /** Optional main-thread UTC timeline;enabled with timeline:true at creation. */
  readonly timeline: Timeline | undefined;
  readonly camera: CameraHandle;
  readonly cameraController: CameraControllerHandle;
  private readonly _input: CanvasInput;
  private readonly _bridge: SceneWorkerClient;
  private _viewport: PreparedViewport;
  private _destroyPromise: Promise<void> | undefined;

  /**
   * @private Publish only an initialized Viewer with a known transport owner.
   */
  private constructor(
    canvas: HTMLCanvasElement,
    bridge: SceneWorkerClient,
    viewport: PreparedViewport,
    private readonly _element: HTMLElement,
    timelineEnabled: boolean
  ) {
    super();
    this.canvas = canvas;
    this._bridge = bridge;
    this._viewport = viewport;
    this.scene = new SceneHandle(bridge, window, canvas);
    this.clock = new ClockHandle(bridge, this.scene.frameTasks);
    this.camera = new CameraHandle(bridge);
    this.cameraController = new CameraControllerHandle(bridge);
    this._input = new CanvasInput(canvas, bridge);
    bridge.addEventListener('cameraCursorInterest', this._onCursorInterest);
    bridge.addEventListener('error', this._onError);
    bridge.addEventListener('taskerror', this._onTaskError);
    bridge.addEventListener('environmentState', this._onEnvironmentState);
    bridge.addEventListener('hdrState', this._onHdrState);
    bridge.addEventListener('hdrerror', this._onHdrError);
    bridge.addEventListener('environmenterror', this._onEnvironmentError);
    bridge.addEventListener('earthOrientationState', this._onEarthOrientationState);
    bridge.addEventListener('earthOrientationerror', this._onEarthOrientationError);
    bridge.addEventListener('antiAliasingState', this._onAntiAliasingState);
    bridge.addEventListener('antiAliasingerror', this._onAntiAliasingError);
    if (timelineEnabled) {
      const container = canvas.ownerDocument.createElement('div');
      container.style.cssText =
        'position:absolute;left:0;right:0;bottom:0;height:27px;overflow:hidden;font:12px sans-serif;z-index:1';
      _element.append(container);
      this.timeline = new Timeline(container, this.clock);
      this.timeline.addEventListener('error', this._onTaskError);
    }
  }

  /**
   * Create a canvas and both dedicated workers through the built production entries.
   * Modification: Codex, 2026-10-28; transfer explicit document page facts once so resource URLs do not use Worker script directories.
   * @param container Host element or its DOM ID; Viewer owns only the canvas it appends.
   * @param options CSS dimensions, scale, clear color and optional Worker asset directory.
   * Modification: Codex, 2026-10-28; default globe creation follows the native Viewer contract; false disables it and tile convergence remains asynchronous.
   * Modification:Codex,2026-11-01;admit one main-local initialization signal,terminate both Worker owners on abort and check cancellation again before publishing the handle.
   * Modification: Codex, 2026-11-10; load an independently constructed terrain provider through the top-level terrain option, sending only its immutable source data.
   * @returns A Viewer with real WebGPU initialization and a direct resource connection; inspect().globe.tilesLoaded reports actual terrain convergence.
   * @throws Error if configuration, Worker loading or WebGPU initialization fails;an aborted creation rejects with the native signal.reason.
   */
  static async create(container: HTMLElement | string, options: ViewerOptions = {}): Promise<Viewer> {
    const element = typeof container === 'string' ? document.getElementById(container) : container;
    if (!(element instanceof HTMLElement) || element instanceof HTMLCanvasElement) {
      throw new TypeError('Viewer requires a host element, not an existing canvas');
    }
    const signal = options.signal;
    if (signal !== undefined && !(signal instanceof AbortSignal)) {
      throw new TypeError('Viewer signal must be a local AbortSignal.');
    }
    const viewport = parseViewerOptions(
      options,
      element.clientWidth,
      element.clientHeight,
      window.devicePixelRatio
    );
    if (options.timeline !== undefined && typeof options.timeline !== 'boolean') {
      throw new TypeError('Viewer timeline must be a boolean.');
    }
    const workerBase =
      options.workerBaseUrl === undefined
        ? new URL('./workers/', import.meta.url)
        : new URL(options.workerBaseUrl, document.baseURI);
    const modules = readWorkerTaskModules(options.workerTaskModules ?? []);
    const workerTaskModules = modules.map((module) => ({
      ...module,
      url: new URL(module.url, document.baseURI).href,
    }));
    if (
      options.rendering !== undefined &&
      (options.rendering === null || typeof options.rendering !== 'object')
    ) {
      throw new TypeError('rendering must be a configuration object');
    }
    const targetFrameRate = options.rendering?.targetFrameRate;
    const loadTimeRatio = options.rendering?.loadTimeRatio;
    const initialBytes = options.rendering?.naniteInitialGeometryBytes;
    const ratio = options.rendering?.naniteIndicesPerVertex;
    const naniteIndicesPerVertex = ratio === undefined ? undefined : readNaniteIndicesPerVertex(ratio);
    const naniteInitialGeometryBytes =
      initialBytes === undefined ? undefined : readNaniteInitialGeometryBytes(initialBytes);
    const renderLoop = readRenderLoopConfiguration({
      enabled: true,
      targetFrameRate: targetFrameRate === undefined ? 240 : targetFrameRate,
      loadTimeRatio: loadTimeRatio === undefined ? 0.5 : loadTimeRatio,
    });
    const clock = readClockConfiguration(options.clock ?? {});
    const camera = readCameraConfiguration(options.camera ?? {});
    const cameraController = readCameraControllerPatch(options.cameraController ?? {});
    const globe = prepareViewerGlobe(options);
    const resourceCache =
      options.resourceCache === undefined ? undefined : readResourceCacheConfiguration(options.resourceCache);
    const environment =
      options.environment === undefined ? undefined : EnvironmentConfiguration.normalize(options.environment);
    // An isolated model has unit-range material colors and no physical light source.
    // Store its exposure at creation so enabling Unreal HDR later uses the same reference.
    const requestedHdr = options.hdrConfiguration;
    let hdrConfiguration = requestedHdr === undefined ? undefined : HdrConfiguration.normalize(requestedHdr);
    if (globe === undefined && environment === undefined && requestedHdr?.unreal?.exposure === undefined) {
      hdrConfiguration = HdrConfiguration.normalize(
        { unreal: { exposure: { physicalCamera: false, compensation: 0 } } },
        hdrConfiguration
      );
    }
    const antiAliasingConfiguration =
      options.antiAliasingConfiguration === undefined
        ? undefined
        : AntiAliasingConfiguration.normalize(options.antiAliasingConfiguration);
    if (environment !== undefined) {
      validateVolumePipeline(
        environment,
        hdrConfiguration?.enabled ?? false,
        antiAliasingConfiguration?.mode ?? 'off'
      );
      validateCloudPipeline(
        environment,
        hdrConfiguration?.enabled ?? false,
        antiAliasingConfiguration?.mode ?? 'off'
      );
      validateVolumetricFogPipeline(environment, hdrConfiguration?.enabled ?? false);
    }
    const earthOrientation =
      options.earthOrientation === undefined
        ? undefined
        : prepareEarthOrientationConfiguration(options.earthOrientation);
    // Configuration access can execute caller getters;observe cancellation after that boundary,before allocating DOM/Worker owners.
    signal?.throwIfAborted();
    const canvas = document.createElement('canvas');
    canvas.width = viewport.surface.width;
    canvas.height = viewport.surface.height;
    canvas.style.width = `${viewport.cssWidth}px`;
    canvas.style.height = `${viewport.cssHeight}px`;
    canvas.style.display = 'block';
    canvas.style.touchAction = 'none';
    const timelineEnabled = options.timeline === true;
    // The optional overlay owns its containing block;never change the application's host styles.
    const ownedElement = timelineEnabled ? document.createElement('div') : canvas;
    if (timelineEnabled) {
      ownedElement.style.position = 'relative';
      ownedElement.style.width = canvas.style.width;
      ownedElement.style.height = canvas.style.height;
      ownedElement.append(canvas);
    }
    element.append(ownedElement);
    let worker: Worker | undefined;
    let resourceWorker: Worker | undefined;
    let bridge: SceneWorkerClient | undefined;
    /** Abort only the established transport at the pending native initialization boundary;no callback or signal crosses the Worker channel. */
    const abortInitialization = (): void => {
      bridge!.dispose(signal!.reason);
    };
    try {
      worker = new Worker(new URL('sceneWorker.js', workerBase), { type: 'module', name: 'MapZeta Scene' });
      resourceWorker = new Worker(new URL('resourceWorker.js', workerBase), {
        type: 'module',
        name: 'MapZeta Resource',
      });
      bridge = new SceneWorkerClient(worker, resourceWorker);
      const channel = new MessageChannel();
      resourceWorker.postMessage(
        { type: 'initialize', version: RESOURCE_PROTOCOL_VERSION, port: channel.port2 },
        [channel.port2]
      );
      const offscreen = canvas.transferControlToOffscreen();
      signal?.addEventListener('abort', abortInitialization, { once: true });
      await bridge.request(
        {
          type: 'initialize',
          canvas: offscreen,
          resourcePort: channel.port1,
          surface: viewport.surface,
          resourceEnvironment: { pageBaseUrl: document.baseURI },
          workerTaskModules,
          renderLoop,
          ...(naniteInitialGeometryBytes === undefined ? {} : { naniteInitialGeometryBytes }),
          ...(naniteIndicesPerVertex === undefined ? {} : { naniteIndicesPerVertex }),
          clock,
          camera,
          globe,
          cameraController,
          ...(resourceCache === undefined ? {} : { resourceCache }),
          ...(environment === undefined ? {} : { environment: environmentRequest(environment) }),
          ...(hdrConfiguration === undefined ? {} : { hdrConfiguration }),
          ...(antiAliasingConfiguration === undefined ? {} : { antiAliasingConfiguration }),
          ...(earthOrientation === undefined ? {} : { earthOrientation }),
        },
        [offscreen, channel.port1]
      );
      // An ACK may already have resolved the request when an abort closes its Workers;do not publish that closed transport as a Viewer.
      signal?.throwIfAborted();
      return new Viewer(canvas, bridge, viewport, ownedElement, timelineEnabled);
    } catch (error) {
      // Constructors and initialization may fail after only some owners have been established.
      if (bridge !== undefined) {
        bridge.dispose(error);
      } else {
        worker?.terminate();
        resourceWorker?.terminate();
      }
      ownedElement.remove();
      throw error;
    } finally {
      signal?.removeEventListener('abort', abortInitialization);
    }
  }

  /**
   * Query current Worker state. Set naniteDraws to sample a subsequent submitted frame.
   * The snapshot carries the most recently completed draw sample, when available.
   * @returns The actual Worker submission serial and drawing-buffer state.
   * @throws Error when the transport is closed or faulted.
   */
  async inspect(options?: {
    readonly naniteDraws?: boolean;
    readonly naniteTextures?: boolean;
    readonly cloudDiagnostics?: boolean;
  }): Promise<SceneSnapshot> {
    return this._bridge.request({
      type: 'inspect',
      ...(options?.naniteDraws ? { naniteDraws: true } : {}),
      ...(options?.naniteTextures ? { naniteTextures: true } : {}),
      ...(options?.cloudDiagnostics ? { cloudDiagnostics: true } : {}),
    });
  }

  /**
   * Toggle live Nanite Streaming Virtual Texture (SVT) heatmap overlay, pause streaming, or reset physical pool.
   */
  async configureNaniteSvt(options: {
    readonly heatmapOverlay?: boolean;
    readonly paused?: boolean;
    readonly clearPool?: boolean;
  }): Promise<SceneSnapshot> {
    return this._bridge.request({
      type: 'configureNaniteSvt',
      options,
    });
  }

  /**
   * Toggle live Nanite geometry debug visualization (clusters/triangles/LOD/pages), wireframe overlay,
   * streaming pause, or forced detail-page eviction back to coarse Page 0 roots.
   */
  async configureNaniteGeometry(options: {
    readonly visMode?: 'lit' | 'clusters' | 'triangles' | 'lod' | 'pages';
    readonly wireframe?: boolean;
    readonly streamPaused?: boolean;
    readonly evictDetailPages?: boolean;
  }): Promise<SceneSnapshot> {
    return this._bridge.request({
      type: 'configureNaniteGeometry',
      options,
    });
  }

  /**
   * Toggle live ordinary-glTF Streaming Virtual Texture (SVT) heatmap overlay, pause streaming, or reset physical pool.
   */
  async configureGltfSvt(options: {
    readonly heatmapOverlay?: boolean;
    readonly paused?: boolean;
    readonly clearPool?: boolean;
  }): Promise<SceneSnapshot> {
    return this._bridge.request({
      type: 'configureGltfSvt',
      options,
    });
  }

  /**
   * @param configuration Explicit pause/resume and render cap.
   * @returns State after application of the loop change.
   * @throws Error for invalid configuration or unavailable owner.
   */
  async configureRenderLoop(configuration: RenderLoopConfiguration): Promise<SceneSnapshot> {
    const snapshot = await this._bridge.request({
      type: 'configureRenderLoop',
      configuration: readRenderLoopConfiguration(configuration),
    });
    this._input.setEnabled(snapshot.running);
    return snapshot;
  }

  /**
   * Resize the real offscreen drawing surface.
   * @param width CSS pixel width.
   * @param height CSS pixel height.
   * @param pixelRatio Drawing scale, defaulting to the current admitted scale.
   * @returns The applied Worker surface state.
   * @throws Error for invalid dimensions or rejected GPU limits; old CSS remains on failure.
   */
  async resize(
    width: number,
    height: number,
    pixelRatio = this._viewport.pixelRatio
  ): Promise<SceneSnapshot> {
    const viewport = parseViewerOptions(
      { width, height, pixelRatio, clearColor: this._viewport.surface.clearColor },
      width,
      height,
      pixelRatio
    );
    const snapshot = await this._bridge.request({
      type: 'resize',
      width: viewport.surface.width,
      height: viewport.surface.height,
      pixelRatio: viewport.pixelRatio,
    });
    this._viewport = viewport;
    this.canvas.style.width = `${viewport.cssWidth}px`;
    this.canvas.style.height = `${viewport.cssHeight}px`;
    if (this._element !== this.canvas) {
      this._element.style.width = this.canvas.style.width;
      this._element.style.height = this.canvas.style.height;
      this.timeline!.resize();
    }
    return snapshot;
  }

  /**
   * Destroy this Viewer once, retaining the same completion Promise for repeated callers.
   * @returns Completion after canvas and both Worker handles have been released.
   * @throws A remote shutdown failure, after local ownership is still released.
   */
  destroy(): Promise<void> {
    this._destroyPromise ??= this._dispose();
    return this._destroyPromise;
  }

  /**
   * @private Release local handles even if the Worker can no longer acknowledge shutdown.
   */
  private async _dispose(): Promise<void> {
    this._bridge.removeEventListener('taskerror', this._onTaskError);
    this._bridge.removeEventListener('antiAliasingState', this._onAntiAliasingState);
    this._bridge.removeEventListener('antiAliasingerror', this._onAntiAliasingError);
    this._bridge.removeEventListener('earthOrientationState', this._onEarthOrientationState);
    this._bridge.removeEventListener('earthOrientationerror', this._onEarthOrientationError);
    this._bridge.removeEventListener('cameraCursorInterest', this._onCursorInterest);
    this._bridge.removeEventListener('environmentState', this._onEnvironmentState);
    this._bridge.removeEventListener('environmenterror', this._onEnvironmentError);
    this.clock.destroy();
    // Close the local Clock owner first:terminal Timeline removal must not send an unsubscribe through a faulted/dying transport.
    this.timeline?.removeEventListener('error', this._onTaskError);
    this.timeline?.destroy();
    this._input.destroy();
    this.scene.destroy();
    try {
      await this._bridge.request({ type: 'destroy' });
    } finally {
      this._bridge.removeEventListener('error', this._onError);
      this._bridge.removeEventListener('hdrState', this._onHdrState);
      this._bridge.removeEventListener('hdrerror', this._onHdrError);
      this._bridge.dispose();
      this._element.remove();
    }
  }

  /**
   * @private Forward asynchronous Worker/GPU faults to application subscribers.
   */
  private readonly _onError = (event: Event): void => {
    this._bridge.removeEventListener('cameraCursorInterest', this._onCursorInterest);
    this._input.destroy();
    this.clock.destroy();
    this.timeline?.destroy();
    const source = event as ErrorEvent;
    this.dispatchEvent(new ErrorEvent('error', { message: source.message, error: source.error }));
  };
  /**
   * @private Main-local callback errors keep native input,transport and pending model/layer readiness alive;public error semantics stay unchanged.
   */
  private readonly _onTaskError = (event: Event): void => {
    const source = event as ErrorEvent;
    this.dispatchEvent(new ErrorEvent('error', { message: source.message, error: source.error }));
  };
  /**
   * @private Environment preparation failure preserves the current Scene/input owner; device/transport faults retain their separate fatal error path.
   */
  private readonly _onEnvironmentError = (event: Event): void => {
    const source = event as ErrorEvent;
    this.dispatchEvent(new ErrorEvent('environmenterror', { message: source.message, error: source.error }));
  };
  /**
   * @private Forward only actual configuration/adoption transitions, never a per-frame environment mirror.
   */
  private readonly _onEnvironmentState = (event: Event): void => {
    this.dispatchEvent(new CustomEvent('environmentState', { detail: (event as CustomEvent).detail }));
  };
  /**
   * @private Native HDR preparation failures preserve existing pixels and input, independently of fatal device/transport errors.
   */
  private readonly _onHdrError = (event: Event): void => {
    const source = event as ErrorEvent;
    this.dispatchEvent(new ErrorEvent('hdrerror', { message: source.message, error: source.error }));
  };
  /**
   * @private Forward only actual requested/accepted HDR state transitions.
   */
  private readonly _onHdrState = (event: Event): void => {
    this.dispatchEvent(new CustomEvent('hdrState', { detail: (event as CustomEvent).detail }));
  };
  /**
   * @private Forward real AA preparation/adoption changes after the Scene handle rejects older receipts.
   */
  private readonly _onAntiAliasingState = (event: Event): void => {
    this.dispatchEvent(new CustomEvent('antiAliasingState', { detail: (event as CustomEvent).detail }));
  };
  /**
   * @private AA preparation failures retain the old rendered scene and input;this is not a fatal device/transport error.
   */
  private readonly _onAntiAliasingError = (event: Event): void => {
    const source = event as ErrorEvent;
    this.dispatchEvent(new ErrorEvent('antiAliasingerror', { message: source.message, error: source.error }));
  };
  /**
   * @private Forward actual data/coverage transitions,never a per-frame matrix mirror.
   */
  private readonly _onEarthOrientationState = (event: Event): void => {
    this.dispatchEvent(new CustomEvent('earthOrientationState', { detail: (event as CustomEvent).detail }));
  };
  /**
   * @private Data preparation failure retains active rendering and input; it is independent of a fatal device/transport fault.
   */
  private readonly _onEarthOrientationError = (event: Event): void => {
    const source = event as ErrorEvent;
    this.dispatchEvent(
      new ErrorEvent('earthOrientationerror', { message: source.message, error: source.error })
    );
  };
  /**
   * @private Actual Worker wheel-interest transitions control hover delivery; main never calculates camera inertia or polls the Worker.
   */
  private readonly _onCursorInterest = (event: Event): void => {
    this._input.setCursorTracking((event as CustomEvent<boolean>).detail);
  };
}
