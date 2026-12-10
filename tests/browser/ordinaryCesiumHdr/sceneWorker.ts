/// <reference types="@webgpu/types" />
import {
  inspectImageryComposites,
  inspectImageryIdleTargets,
} from '../surfaceColorProfiles/inspectImageryComposites.js';
/** Identify the actual five-binding imagery material at its cached binding-acquisition boundary,including all capacity layouts.
 * @param options Real producer request with registered resource references after layout selection.
 * @returns Whether binding4 is the material buffer in the original sampler/array/sampler/array/buffer group.
 * @throws Only for an invalid production request; this probe does not implement a second validation layer.
 */
function _isImageryMaterial(options: unknown): boolean {
  const { bindings } = options as { bindings: readonly { binding: number; resource: { kind: string } }[] };
  return (
    bindings.length === 5 && bindings.some((entry) => entry.binding === 4 && entry.resource.kind === 'buffer')
  );
}
import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { Cartesian3 } from '@cesium/core';
import type { Scene } from '../../../src/render/scene/Scene.js';
import type { ModelCollection } from '../../../src/render/features/model/ModelCollection.js';
import type { GlobeSurface } from '../../../src/render/features/globe/GlobeSurface.js';
import type { EllipsoidSurfaceTile } from '../../../src/render/features/globe/EllipsoidSurfaceTile.js';
import type { ImageryLayerCollection } from '../../../src/render/features/imagery/ImageryLayerCollection.js';
import type {
  PreparedImagerySurface,
  ImagerySurfaceDraw,
} from '../../../src/render/globe/imagery/ImagerySurfaceDraw.js';
import type {
  ImageryArraySource,
  ImageryTextureArrayPool,
} from '../../../src/render/globe/imagery/ImageryTextureArrayPool.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';
import type { NaturalEnvironment } from '../../../src/render/features/environment/NaturalEnvironment.js';
import type { NaturalCelestialState } from '../../../src/render/features/environment/celestial/NaturalCelestialState.js';
import { HdrDisplayConsumer } from '../../../src/render/features/postProcess/hdr/HdrDisplayConsumer.js';
import { UnrealSdrDisplayConsumer } from '../../../src/render/features/postProcess/hdr/unreal/UnrealSdrDisplayConsumer.js';
import { DelayedTerrainPort } from '../terrainFill/DelayedTerrainPort.js';
import { GlobeLightingReference } from '../globeLighting/GlobeLightingReference.js';
import type { AtmosphereViewRenderer } from '../../../src/render/features/environment/atmosphere/AtmosphereViewRenderer.js';
import { GlobeLightingUniforms } from '../../../src/render/features/environment/lighting/GlobeLightingUniforms.js';
import type { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
const scope = self as unknown as DedicatedWorkerGlobalScope;
interface Access {
  readonly _scene: Scene;
  readonly _models: ModelCollection;
  readonly _globe: GlobeSurface | undefined;
  readonly _imagery: ImageryLayerCollection | undefined;
  readonly _resources: ResourceClient;
  readonly _environment: NaturalEnvironment | undefined;
}
let backend: WebGPUBackend;
let held = false;
let release: () => void = () => {};
let restore: () => void = () => {};
let terrainPort: DelayedTerrainPort;
const connect = ResourceClient.connect;
/** Reuse the actual message-boundary relay; resource computation and native transfer stay production. */
ResourceClient.connect = async function (port, options) {
  terrainPort = new DelayedTerrainPort(port as MessagePort);
  return await connect.call(this, terrainPort, options);
};
const counts = {
  textures: 0,
  views: 0,
  groups: 0,
  buffers: 0,
  writes: 0,
  pipelines: 0,
  passes: 0,
  submits: 0,
  unrealLutPasses: 0,
  unrealOutputPasses: 0,
};
const nativePipelines = new WeakMap<
  GPURenderPipeline,
  { format: string; frontFace: string; cullMode: string }
>();
const ids = new WeakMap<object, number>();
let nextId = 0;
/** Test-only stable object identities, captured solely by explicit low-rate probe requests. */
function _id(value: object): number {
  let id = ids.get(value);
  if (id === undefined) {
    id = ++nextId;
    ids.set(value, id);
  }
  return id;
}
const create = WebGPUBackend.create;
/** Count actual native factories without replacing GPU implementations or product frame/submission ownership. */
WebGPUBackend.create = async function (canvas, surface, clear) {
  backend = await create.call(this, canvas, surface, clear);
  const d = backend.device;
  const texture = d.createTexture.bind(d);
  const view = backend.createTextureView.bind(backend);
  const group = d.createBindGroup.bind(d);
  const buffer = d.createBuffer.bind(d);
  const write = d.queue.writeBuffer.bind(d.queue);
  const submit = d.queue.submit.bind(d.queue);
  const encoder = d.createCommandEncoder.bind(d);
  const pipeline = backend.createRenderPipelineAsync.bind(backend);
  d.createTexture = (descriptor) => {
    counts.textures++;
    return texture(descriptor);
  };
  backend.createTextureView = (parent, descriptor) => {
    counts.views++;
    return view(parent, descriptor);
  };
  d.createBindGroup = (descriptor) => {
    counts.groups++;
    return group(descriptor);
  };
  d.createBuffer = (descriptor) => {
    counts.buffers++;
    return buffer(descriptor);
  };
  d.queue.writeBuffer = (...args: Parameters<GPUQueue['writeBuffer']>) => {
    counts.writes++;
    write(...args);
  };
  d.queue.submit = (commands) => {
    counts.submits++;
    submit(commands);
  };
  d.createCommandEncoder = (descriptor) => {
    const value = encoder(descriptor);
    const begin = value.beginRenderPass.bind(value);
    value.beginRenderPass = (descriptor) => {
      counts.passes++;
      if (descriptor.label === 'Internal UE SDR CombineLUTs') {
        counts.unrealLutPasses++;
      }
      if (descriptor.label === 'Internal UE SDR LUT display') {
        counts.unrealOutputPasses++;
      }
      return begin(descriptor);
    };
    return value;
  };
  backend.createRenderPipelineAsync = async (descriptor) => {
    counts.pipelines++;
    const result = await pipeline(descriptor);
    nativePipelines.set(result, {
      format: Array.from(descriptor.fragment!.targets)[0]!.format,
      frontFace: descriptor.primitive?.frontFace ?? 'ccw',
      cullMode: descriptor.primitive?.cullMode ?? 'none',
    });
    return result;
  };
  return backend;
};
const runtime = new SceneWorkerRuntime(scope);
const access = runtime as unknown as Access;

/** Snapshot actual command/resource identities, input storage and source-layer counts; never called by an ordinary render frame. */
function _state() {
  const commands: {
    kind: string;
    id: number;
    positions: number;
    indices: number;
    uniform: number;
    material: number;
    nativeMaterial: number;
    pass: number;
    pipeline: number;
    native: unknown;
  }[] = [];
  const models = access._models as unknown as {
    _instances: Map<number, { draws: { command: IndexedDraw }[] }>;
  };
  const globe = access._globe as unknown as { _contents: Set<EllipsoidSurfaceTile> } | undefined;
  const imagery = access._imagery as unknown as
    | {
        _pool: ImageryTextureArrayPool;
        _program:
          | {
              _states: Map<
                PreparedImagerySurface,
                { commands: IndexedDraw[]; batches: { sources: ImageryArraySource[] }[] }
              >;
            }
          | undefined;
      }
    | undefined;
  /** Read actual command identities only; this is not a copied production draw algorithm. */
  function record(kind: string, command: IndexedDraw): void {
    commands.push({
      kind,
      id: _id(command),
      positions: _id(command.positions),
      indices: _id(command.indices),
      uniform: _id(command.bindings.bindGroups[0]!),
      material: _id(command.bindings.bindGroups[2]!),
      nativeMaterial: _id(command.bindings.records[2]!.bindGroup!),
      pass: _id(command.bindings.bindGroups[1]!),
      pipeline: _id(command.pipeline),
      native: nativePipelines.get(command.pipeline),
    });
  }
  for (const entry of models._instances.values()) {
    for (const draw of entry.draws) {
      record('model', draw.command);
    }
  }
  if (globe !== undefined) {
    for (const data of globe._contents) {
      if (data.draw !== undefined) {
        record(data.publication!.kind, data.draw.command);
      }
    }
  }
  const batches = [];
  if (imagery?._program !== undefined) {
    for (const state of imagery._program._states.values()) {
      for (const command of state.commands) {
        record('imagery', command);
      }
      batches.push(state.batches.reduce((sum, batch) => sum + batch.sources.length, 0));
    }
  }
  const sources = imagery?._pool as unknown as { _sources: Map<ImageryArraySource, unknown> } | undefined;
  const environment = access._environment as unknown as
    | {
        _current:
          | {
              source: { format: string; width: number; height: number };
              hdr:
                | {
                    _target: { format: string; width: number; height: number };
                    _plan: { targets: { textureCount: number } };
                  }
                | undefined;
            }
          | undefined;
        _postProcess: { planBuildCount: number };
      }
    | undefined;
  const current = environment?._current;
  const hdr = current?.hdr;
  return {
    adapter: {
      vendor: backend.adapterInfo.vendor,
      architecture: backend.adapterInfo.architecture,
      description: backend.adapterInfo.description,
      isFallbackAdapter:
        (backend.adapterInfo as GPUAdapterInfo & { isFallbackAdapter?: boolean }).isFallbackAdapter ?? false,
    },
    hdr: access._environment?.hdrSnapshot(),
    current:
      current === undefined
        ? undefined
        : {
            source: current.source.format,
            width: current.source.width,
            height: current.source.height,
            hdr: hdr !== undefined,
            scratch:
              hdr === undefined
                ? undefined
                : {
                    format: hdr._target.format,
                    width: hdr._target.width,
                    height: hdr._target.height,
                    count: hdr._plan.targets.textureCount,
                  },
          },
    postPlanBuilds: environment?._postProcess.planBuildCount,
    serial: backend.frameSubmissionSerial,
    counts: { ...counts },
    commands,
    composites: inspectImageryComposites(access._imagery, _id),
    idleComposites: inspectImageryIdleTargets(access._imagery, backend),
    batches,
    sources:
      sources === undefined
        ? []
        : [...sources._sources.keys()].map((source) => ({
            id: _id(source),
            format: source.format,
            mipLevelCount: source.mipLevelCount,
          })),
    pool: imagery === undefined ? undefined : { ...imagery._pool.statistics },
    resources: {
      textures: backend.textureCount,
      buffers: backend.bufferCount,
      registry: backend.resources.resourceCount,
    },
    requests: access._resources.diagnostics,
    held,
    enabled: access._environment?.hdrSnapshot().active?.enabled === true,
    preparing:
      (access._environment as unknown as { _preparation: unknown } | undefined)?._preparation !== undefined,
    heldTerrain: terrainPort.held.length,
    terrainTarget: terrainPort.targetTile,
    fills: access._globe?.renderedFillTileCount,
  };
}
/** Finite native observation/fault controls only. All HDR configuration and rendering use the real public API and production owner. */
async function _command(request: { action: string }): Promise<unknown> {
  if (request.action === 'state') {
    return _state();
  }
  // Finite ownership inspection only;no diagnostic runs inside an ordinary frame.
  if (request.action === 'profileResidency') {
    const imagery = access._imagery as unknown as
      | {
          _program:
            | {
                _states: Map<
                  PreparedImagerySurface,
                  {
                    published: boolean;
                    batches: { sources: ImageryArraySource[] }[];
                    colors: Map<unknown, { batches: { sources: ImageryArraySource[] }[] }>;
                  }
                >;
              }
            | undefined;
        }
      | undefined;
    const rows = [];
    if (imagery?._program !== undefined) {
      for (const state of imagery._program._states.values()) {
        rows.push({
          published: state.published,
          rawBatches: state.batches.length,
          rawReaders: state.batches.reduce((sum, batch) => sum + batch.sources.length, 0),
          linearReaders: [...state.colors.values()].reduce(
            (sum, color) => sum + color.batches.reduce((total, batch) => total + batch.sources.length, 0),
            0
          ),
        });
      }
    }
    return rows;
  }
  if (request.action === 'highLowState') {
    const view = access._scene.camera.frameView;
    const models = access._models as unknown as {
      _viewUniforms: {
        _values: { relativeViewProjection: Float64Array; cameraHigh: number[]; cameraLow: number[] };
      };
      _instances: Map<
        number,
        {
          draws: {
            world: readonly number[];
            values: {
              anchorHigh: number[];
              anchorLow: number[];
            };
          }[];
        }
      >;
    };
    return {
      camera: {
        position: [view.positionWC.x, view.positionWC.y, view.positionWC.z],
        high: Array.from(view.positionHigh),
        low: Array.from(view.positionLow),
        depthConvention: view.depthConvention,
      },
      models: [...models._instances.values()].flatMap((model) =>
        model.draws.map((draw) => ({
          origin: [draw.world[12], draw.world[13], draw.world[14]],
          relativeViewProjection: Array.from(models._viewUniforms._values.relativeViewProjection),
          anchorHigh: Array.from(draw.values.anchorHigh),
          anchorLow: Array.from(draw.values.anchorLow),
          cameraHigh: Array.from(models._viewUniforms._values.cameraHigh),
          cameraLow: Array.from(models._viewUniforms._values.cameraLow),
        }))
      ),
    };
  }
  if (request.action === 'lightingReference') {
    const view = (access._environment as unknown as { _current: { view: AtmosphereViewRenderer } })._current
      .view;
    const before = _state();
    const reference = await GlobeLightingReference.create(backend, view);
    const begin = backend.beginFrame.bind(backend);
    const end = backend.endFrame.bind(backend);
    let encoder: GPUCommandEncoder | undefined;
    let complete!: () => void;
    let reject!: (error: unknown) => void;
    const submitted = new Promise<void>((resolve, failure) => {
      complete = resolve;
      reject = failure;
    });
    backend.beginFrame = () => {
      encoder = begin();
      return encoder;
    };
    backend.endFrame = () => {
      try {
        reference.encode(encoder!);
        end();
        complete();
      } catch (error) {
        reject(error);
        throw error;
      } finally {
        backend.beginFrame = begin;
        backend.endFrame = end;
      }
    };
    try {
      await submitted;
      return { before, values: await reference.read() };
    } finally {
      backend.beginFrame = begin;
      backend.endFrame = end;
      reference.destroy();
    }
  }
  if (
    request.action === 'manualLightingCapture' ||
    request.action === 'manualLightingSubmit' ||
    request.action === 'manualLightingAccepted' ||
    request.action === 'manualLighting'
  ) {
    const before = _state();
    const capture = GlobeLightingUniforms.prototype.capture;
    const submit = backend.device.queue.submit.bind(backend.device.queue);
    const end = backend.endNativeFrame.bind(backend);
    let failure;
    if (request.action === 'manualLightingCapture') {
      GlobeLightingUniforms.prototype.capture = () => {
        throw new Error('Intentional lighting capture failure');
      };
    }
    if (request.action === 'manualLightingSubmit') {
      backend.device.queue.submit = () => {
        throw new Error('Intentional lighting queue rejection');
      };
    }
    if (request.action === 'manualLightingAccepted') {
      backend.endNativeFrame = () => {
        end();
        throw new Error('Intentional lighting after-submit failure');
      };
    }
    try {
      (runtime as unknown as { _pipeline: FramePipeline })._pipeline.render(performance.now());
    } catch (error) {
      failure = String(error);
    } finally {
      GlobeLightingUniforms.prototype.capture = capture;
      backend.device.queue.submit = submit;
      backend.endNativeFrame = end;
    }
    return { before, after: _state(), failure, frameActive: backend.frameActive };
  }
  if (request.action === 'holdLinear' || request.action === 'holdRaw') {
    // Observe the real retained binding receipt, including a native cache hit. Requiring a new GPU factory call
    // would miss cold material adoption when its stable bank/buffer binding is already cached.
    const native = backend.bindGroups.getOrCreate.bind(backend.bindGroups);
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    release = resume;
    restore = () => {
      backend.bindGroups.getOrCreate = native;
    };
    held = false;
    backend.bindGroups.getOrCreate = async (descriptor) => {
      const result = await native(descriptor);
      if (!held && _isImageryMaterial(descriptor)) {
        held = true;
        await gate;
      }
      return result;
    };
    return true;
  }
  if (request.action === 'lightingLifetime') {
    const before = _state();
    const native = backend.createBindGroup.bind(backend);
    let partialError;
    let remaining = true;
    backend.createBindGroup = async (descriptor) => {
      if (
        remaining &&
        Array.from(descriptor.entries).some((entry) => (entry.resource as GPUBufferBinding).size === 80)
      ) {
        remaining = false;
        throw new Error('Intentional partial lighting binding failure');
      }
      return await native(descriptor);
    };
    try {
      await GlobeLightingUniforms.create(backend, {
        radii: [6378137, 6378137, 6356752.314245179],
        preExposure: 1,
      });
    } catch (error) {
      partialError = String(error);
    } finally {
      backend.createBindGroup = native;
    }
    const afterPartial = _state();
    const controller = new AbortController();
    let resume!: () => void;
    let arrive!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const arrival = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    backend.createBindGroup = async (descriptor) => {
      const result = await native(descriptor);
      if (Array.from(descriptor.entries).some((entry) => (entry.resource as GPUBufferBinding).size === 80)) {
        arrive();
        await gate;
      }
      return result;
    };
    const pending = GlobeLightingUniforms.create(backend, {
      radii: [6378137, 6378137, 6356752.314245179],
      preExposure: 1,
      signal: controller.signal,
    }).then(
      (owner) => {
        owner.destroy();
        return { ok: true, error: '' };
      },
      (error) => ({ ok: false, error: String(error) })
    );
    try {
      await arrival;
      controller.abort();
      resume();
      return { before, partialError, afterPartial, late: await pending, after: _state() };
    } finally {
      backend.createBindGroup = native;
      resume();
    }
  }
  if (request.action === 'sunDirection') {
    const celestial = (access._environment as unknown as { _celestial: NaturalCelestialState })._celestial;
    celestial.update(access._scene.clock.currentTime);
    const direction = Cartesian3.normalize(celestial.sunPositionWC, new Cartesian3());
    const right = Cartesian3.normalize(
      Cartesian3.cross(direction, Cartesian3.UNIT_Z, new Cartesian3()),
      new Cartesian3()
    );
    const up = Cartesian3.cross(right, direction, new Cartesian3());
    return {
      direction: { x: direction.x, y: direction.y, z: direction.z },
      up: { x: up.x, y: up.y, z: up.z },
    };
  }
  if (request.action === 'holdUnreal') {
    const native = UnrealSdrDisplayConsumer.prototype.prepare;
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    release = resume;
    restore = () => {
      UnrealSdrDisplayConsumer.prototype.prepare = native;
    };
    held = false;
    // Hold only after the real native LUT/output resources exist; the current
    // Scene keeps encoding while its unpublished replacement waits.
    UnrealSdrDisplayConsumer.prototype.prepare = async function () {
      await native.call(this);
      if (!held) {
        held = true;
        await gate;
      }
    };
    return true;
  }
  if (request.action === 'failUnreal') {
    // UE output now binds scene color, LUT and blue-noise textures; the old two-view matcher never reached it.
    const native = backend.createBindGroup.bind(backend);
    backend.createBindGroup = async (descriptor) => {
      if (Array.from(descriptor.entries).length === 3) {
        backend.createBindGroup = native;
        throw new Error('Intentional native UE output binding failure');
      }
      return await native(descriptor);
    };
    return true;
  }
  if (request.action === 'sunPose' || request.action === 'moonPose') {
    // Camera fixture consumes the actual Scene-owned Cesium ephemeris. It does
    // not substitute a body position or duplicate the astronomical algorithm.
    const celestial = (access._environment as unknown as { _celestial: NaturalCelestialState })._celestial;
    celestial.update(access._scene.clock.currentTime);
    const position = request.action === 'sunPose' ? celestial.sunPositionWC : celestial.moonPositionWC;
    const direction = Cartesian3.normalize(position, new Cartesian3());
    const radius = access._scene.camera.ellipsoid.maximumRadius + 10000;
    return {
      destination: { x: direction.x * radius, y: direction.y * radius, z: direction.z * radius },
      orientation: {
        direction: { x: direction.x, y: direction.y, z: direction.z },
        up: Math.abs(direction.z) > 0.9 ? { x: 0, y: 1, z: 0 } : { x: 0, y: 0, z: 1 },
      },
    };
  }
  if (request.action === 'holdDisplay') {
    const native = HdrDisplayConsumer.prototype.prepare;
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    release = resume;
    restore = () => {
      HdrDisplayConsumer.prototype.prepare = native;
    };
    held = false;
    // The 64-byte uniform group is created synchronously by UniformPageSet, outside
    // backend.createBindGroup. Hold this real consumer only after all its native
    // resources exist, preserving the original preparation and cancellation path.
    HdrDisplayConsumer.prototype.prepare = async function () {
      await native.call(this);
      if (!held) {
        held = true;
        await gate;
      }
    };
    return true;
  }
  if (request.action === 'release') {
    restore();
    release();
    return true;
  }
  if (request.action === 'failRaw') {
    const native = backend.bindGroups.getOrCreate.bind(backend.bindGroups);
    backend.bindGroups.getOrCreate = async (descriptor) => {
      if (_isImageryMaterial(descriptor)) {
        backend.bindGroups.getOrCreate = native;
        throw new Error('Intentional cold raw material binding failure');
      }
      return await native(descriptor);
    };
    return true;
  }
  if (request.action === 'hold') {
    const native = backend.createBindGroup.bind(backend);
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    release = resume;
    restore = () => {
      backend.createBindGroup = native;
    };
    held = false;
    backend.createBindGroup = async (descriptor) => {
      const result = await native(descriptor);
      const entries = Array.from(descriptor.entries);
      if (!held && entries.length === 1 && (entries[0]!.resource as GPUBufferBinding).size === 16) {
        held = true;
        await gate;
      }
      return result;
    };
    return true;
  }
  if (request.action === 'cancel') {
    restore();
    release();
    return true;
  }
  if (request.action === 'failProfile') {
    const native = backend.createBindGroup.bind(backend);
    backend.createBindGroup = async (descriptor) => {
      const entries = Array.from(descriptor.entries);
      if (entries.length === 1 && (entries[0]!.resource as GPUBufferBinding).size === 16) {
        backend.createBindGroup = native;
        throw new Error('Intentional native imagery profile binding failure');
      }
      return await native(descriptor);
    };
    return true;
  }
  if (request.action === 'holdTerrain') {
    terrainPort.arm(1, 0);
    return true;
  }
  if (request.action === 'releaseTerrain') {
    terrainPort.flush();
    return _state();
  }
  throw new Error('Unknown native HDR observation action.');
}
/** Probe does not replace any ordinary configuration, renderer, frame or submission implementation. */
scope.onmessage = (event) => {
  if (event.data?.type === 'connectHdrProbe') {
    const port = event.data.port as MessagePort;
    port.onmessage = (message) => {
      void _command(message.data).then(
        (result) => port.postMessage({ id: message.data.id, result }),
        (error) => port.postMessage({ id: message.data.id, error: String(error) })
      );
    };
    port.start();
  } else {
    void runtime.handleMessage(event.data);
  }
};
