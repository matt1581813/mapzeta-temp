import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { TemporalGeometry } from '../../../src/render/features/temporalReconstruction/TemporalGeometry.js';
import { SurfaceReadback } from './SurfaceReadback.js';
import type { Scene } from '../../../src/render/scene/Scene.js';
import type { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import type { ModelCollection } from '../../../src/render/features/model/ModelCollection.js';
import type { GlobeSurface } from '../../../src/render/features/globe/GlobeSurface.js';
import type { ImageryLayerCollection } from '../../../src/render/features/imagery/ImageryLayerCollection.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';
import type { FrameView } from '../../../src/render/pipeline/contracts/FrameView.js';
import type { NaturalEnvironment } from '../../../src/render/features/environment/NaturalEnvironment.js';
const scope = self as unknown as DedicatedWorkerGlobalScope;
interface Access {
  readonly _scene: Scene;
  readonly _pipeline: FramePipeline;
  readonly _models: ModelCollection;
  readonly _globe: GlobeSurface | undefined;
  readonly _imagery: ImageryLayerCollection | undefined;
  readonly _resources: ResourceClient;
  readonly _environment: NaturalEnvironment | undefined;
  _environmentOwner(): NaturalEnvironment;
}
let backend: WebGPUBackend;
let geometry: TemporalGeometry | undefined;
let held = false;
let releaseHeld: () => void = () => {};
let restoreHeld: () => void = () => {};
const counts = { textures: 0, views: 0, groups: 0, pipelines: 0, writes: 0, submits: 0, passes: 0 };
const errors: string[] = [];
const create = WebGPUBackend.create;
const reportFrameFailure = SceneWorkerRuntime.prototype.reportFrameError;
/** Preserve an actual frame exception stack before the original runtime publishes its clone-safe fault message. */
SceneWorkerRuntime.prototype.reportFrameError = function (error) {
  errors.push(error instanceof Error ? error.stack! : String(error));
  reportFrameFailure.call(this, error);
};
/** Observe actual native factories and final ownership while preserving all production GPU implementations. */
WebGPUBackend.create = async function (...args: Parameters<typeof create>) {
  backend = await create.apply(this, args);
  const device = backend.device;
  const texture = device.createTexture.bind(device);
  const view = backend.createTextureView.bind(backend);
  const group = device.createBindGroup.bind(device);
  const pipeline = device.createRenderPipelineAsync.bind(device);
  const submit = device.queue.submit.bind(device.queue);
  const write = device.queue.writeBuffer.bind(device.queue);
  const encoder = device.createCommandEncoder.bind(device);
  const destroy = backend.destroy.bind(backend);
  device.createTexture = (descriptor) => {
    counts.textures++;
    return texture(descriptor);
  };
  backend.createTextureView = (...values: Parameters<WebGPUBackend['createTextureView']>) => {
    counts.views++;
    return view(...values);
  };
  device.createBindGroup = (descriptor) => {
    counts.groups++;
    return group(descriptor);
  };
  device.createRenderPipelineAsync = (descriptor) => {
    counts.pipelines++;
    return pipeline(descriptor);
  };
  device.queue.submit = (buffers) => {
    submit(buffers);
    counts.submits++;
  };
  device.queue.writeBuffer = (...values: Parameters<GPUQueue['writeBuffer']>) => {
    counts.writes++;
    write(...values);
  };
  device.createCommandEncoder = (descriptor) => {
    const result = encoder(descriptor);
    const begin = result.beginRenderPass.bind(result);
    result.beginRenderPass = (descriptor) => {
      counts.passes++;
      return begin(descriptor);
    };
    return result;
  };
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  backend.destroy = () => {
    geometry?.destroy();
    geometry = undefined;
    destroy();
    scope.postMessage({ __temporalFinal: true, state: _state() });
  };
  return backend;
};
const runtime = new SceneWorkerRuntime(scope);
const access = runtime as unknown as Access;
/**
 * @private Explicit finite state;no diagnostics or scene snapshots are created by ordinary frames.
 */
function _state() {
  const info = backend.adapterInfo;
  const active =
    geometry ?? (backend as unknown as { _temporalGeometry: TemporalGeometry | undefined })._temporalGeometry;
  return {
    serial: backend.frameSubmissionSerial,
    counts: { ...counts },
    history:
      active === undefined
        ? undefined
        : {
            id: active.history.id,
            serial: active.history.serial,
            valid: active.history.valid,
            phase: active.jitter.index,
            width: active.history.width,
            height: active.history.height,
          },
    antiAliasing: access._environment?.antiAliasingSnapshot(),
    preparationError: (access._environment as unknown as { _error: Error | undefined } | undefined)?._error
      ?.stack,
    held,
    resources: {
      textures: backend.textureCount,
      buffers: backend.bufferCount,
      registry: backend.resources.resourceCount,
    },
    requests: access._resources.diagnostics,
    errors: [...errors],
    adapter: { vendor: info.vendor, architecture: info.architecture, description: info.description },
  };
}
/**
 * @private Remove all real readers before their temporal parents;original feature commands remain intact.
 */
function _uninstall(): void {
  const old = geometry;
  if (old === undefined) {
    return;
  }
  backend.setTemporalGeometry(undefined);
  access._models.releaseTemporal(old);
  access._globe?.releaseTemporal(old);
  access._imagery?.releaseTemporal(old);
  old.destroy();
  geometry = undefined;
}
/**
 * @private Copy only the explicit numeric oracle inputs at the finite readback boundary.
 */
function _view(view: FrameView) {
  return {
    projection: Array.from(view.projection),
    view: Array.from(view.viewMatrix),
    vp: Array.from(view.viewProjection),
    inverseVp: Array.from(view.inverseViewProjection),
    relativeVp: Array.from(view.relativeViewProjection),
    high: Array.from(view.positionHigh),
    low: Array.from(view.positionLow),
    convention: view.depthConvention,
  };
}
/**
 * @private Observe actual already-owned model transforms,not a copied model-placement implementation.
 */
function _models() {
  const models = access._models as unknown as {
    _instances: Map<number, { draws: { world: import('@cesium/core').Matrix4; command: IndexedDraw }[] }>;
  };
  return [...models._instances.values()].flatMap((model) =>
    model.draws.map((draw) => ({
      world: Array.from(draw.world),
      previousWorld:
        draw.command.temporal === undefined
          ? undefined
          : Array.from(draw.command.temporal.pose.previousWorld),
      valid: draw.command.temporal?.pose.values.parameters[2],
      parameters:
        draw.command.temporal === undefined
          ? undefined
          : Array.from(draw.command.temporal.pose.values.parameters),
    }))
  );
}
/**
 * @private Native fault/readback controls remain test-only. Production configuration,draw collection and frame transactions supply every rendered pixel.
 */
async function _command(value: { action: string; configuration?: unknown }) {
  if (value.action === 'state') {
    return _state();
  }
  if (value.action === 'configureAA') {
    return access._environmentOwner().configureAntiAliasing(value.configuration);
  }
  if (value.action === 'resetAA') {
    access._environmentOwner().resetAntiAliasingHistory();
    return _state();
  }
  if (value.action === 'aaManual' || value.action === 'aaSubmitFault' || value.action === 'aaAcceptedFault') {
    const before = _state();
    const submit = backend.device.queue.submit.bind(backend.device.queue);
    const end = backend.endNativeFrame.bind(backend);
    let failure;
    if (value.action === 'aaSubmitFault') {
      backend.device.queue.submit = () => {
        throw new Error('Intentional ordinary TAA submit rejection');
      };
    }
    if (value.action === 'aaAcceptedFault') {
      backend.endNativeFrame = () => {
        end();
        throw new Error('Intentional ordinary TAA accepted observer failure');
      };
    }
    try {
      access._pipeline.render(performance.now());
      return value.action === 'aaManual'
        ? _state()
        : { before, after: _state(), failure, frameActive: backend.frameActive };
    } catch (error) {
      failure = String(error);
      return { before, after: _state(), failure, frameActive: backend.frameActive };
    } finally {
      backend.device.queue.submit = submit;
      backend.endNativeFrame = end;
      access._pipeline.clearLoadingWindow();
    }
  }
  if (value.action === 'rejectNextAA') {
    const create = backend.createUniformBindGroup.bind(backend);
    backend.createUniformBindGroup = (...args: Parameters<typeof create>) => {
      backend.createUniformBindGroup = create;
      throw new Error('Intentional ordinary temporal uniform preparation failure');
    };
    return _state();
  }
  if (value.action === 'poses') {
    return { models: _models(), view: _view(access._scene.camera.frameView) };
  }
  if (value.action === 'holdDraw') {
    const uniforms = geometry!.uniforms;
    const native = uniforms.prepare.bind(uniforms);
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    held = false;
    releaseHeld = resume;
    restoreHeld = () => {
      uniforms.prepare = native;
    };
    uniforms.prepare = async (state) => {
      const binding = await native(state);
      if (!held) {
        held = true;
        await gate;
      }
      return binding;
    };
    return _state();
  }
  if (value.action === 'releaseDraw') {
    restoreHeld();
    releaseHeld();
    return _state();
  }
  if (value.action === 'install') {
    const next = await TemporalGeometry.create(backend, access._scene.camera);
    try {
      await access._models.prepareTemporal(next);
      await access._globe?.prepareTemporal(next);
      await access._imagery?.prepareTemporal(next);
    } catch (error) {
      access._models.releaseTemporal(next);
      access._globe?.releaseTemporal(next);
      access._imagery?.releaseTemporal(next);
      next.destroy();
      throw error;
    }
    _uninstall();
    geometry = next;
    access._models.adoptTemporal(next);
    access._globe?.adoptTemporal(next);
    access._imagery?.adoptTemporal(next);
    backend.setTemporalGeometry(next);
    return _state();
  }
  if (value.action === 'uninstall') {
    _uninstall();
    return _state();
  }
  if (value.action === 'invalidate') {
    geometry!.history.invalidate('explicit-test-cut');
    return _state();
  }
  // These finite manual fault/readback frames run only while the real scheduler is paused. Restore that scheduler's open loading window afterward.
  if (
    value.action === 'manual' ||
    value.action === 'submitFault' ||
    value.action === 'acceptedFault' ||
    value.action === 'capture'
  ) {
    const before = _state();
    const models = _models();
    const h = geometry!.history;
    const previous = {
      valid: h.valid,
      projection: Array.from(h.previousProjection),
      view: Array.from(h.previousView),
      high: Array.from(h.previousCameraHigh),
      low: Array.from(h.previousCameraLow),
      jitter: Array.from(h.previousJitter),
    };
    const submit = backend.device.queue.submit.bind(backend.device.queue);
    const end = backend.endNativeFrame.bind(backend);
    let failure: string | undefined;
    let raster: ReturnType<typeof _view> | undefined;
    let reader: SurfaceReadback | undefined;
    if (value.action === 'capture') {
      reader = new SurfaceReadback(backend.device, h);
      backend.setFrameInspection({
        /** Borrow actual encoded raster inputs only during the existing frame;finite copies follow actual geometry/display. */ encode(
          encoder,
          inputs
        ) {
          raster = _view(inputs.view!);
          reader!.encode(encoder);
        },
        /** No additional history owner. */ endFrame() {},
      });
    }
    if (value.action === 'submitFault') {
      backend.device.queue.submit = () => {
        throw new Error('intentional temporal geometry queue rejection');
      };
    }
    if (value.action === 'acceptedFault') {
      backend.endNativeFrame = () => {
        end();
        throw new Error('intentional temporal geometry post-acceptance failure');
      };
    }
    try {
      access._pipeline.render(performance.now());
      return {
        before,
        after: _state(),
        models,
        previous,
        raster,
        pixels: reader === undefined ? undefined : await reader.read(),
        encodedModels: _models(),
        frameActive: backend.frameActive,
      };
    } catch (error) {
      failure = String(error);
      return { before, after: _state(), models, previous, failure, frameActive: backend.frameActive };
    } finally {
      backend.device.queue.submit = submit;
      backend.endNativeFrame = end;
      backend.setFrameInspection(undefined);
      reader?.destroy();
      access._pipeline.clearLoadingWindow();
    }
  }
  throw new Error('Unknown temporal surface test action.');
}
/** Preserve every ordinary Scene protocol message;only this explicitly connected test port can issue finite diagnostics. */
scope.onmessage = (event) => {
  if (event.data.type === 'connectTemporalProbe') {
    const port = event.data.port as MessagePort;
    port.onmessage = async (event) => {
      try {
        port.postMessage({ id: event.data.id, result: await _command(event.data) });
      } catch (error) {
        port.postMessage({ id: event.data.id, error: error instanceof Error ? error.stack : String(error) });
      }
    };
    return;
  }
  void runtime.handleMessage(event.data);
};
