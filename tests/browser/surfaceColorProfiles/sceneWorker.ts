/// <reference types="@webgpu/types" />
import { inspectImageryComposites, inspectImageryIdleTargets } from './inspectImageryComposites.js';
import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { SceneColorTarget } from '../../../src/render/gpu/SceneColorTarget.js';
import { HdrCompositeConsumer } from '../../../src/render/features/postProcess/hdr/HdrCompositeConsumer.js';
import { HdrDisplayConsumer } from '../../../src/render/features/postProcess/hdr/HdrDisplayConsumer.js';
import { CesiumHdrSettings } from '../../../src/render/features/postProcess/hdr/CesiumHdrSettings.js';
import { HdrConfiguration } from '../../../src/shared/postProcess/HdrConfiguration.js';
import type { Tonemapper } from '../../../src/shared/postProcess/Tonemapper.js';
import type { SceneFrameEffect } from '../../../src/render/pipeline/contracts/SceneFrameEffect.js';
import type { ModelCollection } from '../../../src/render/features/model/ModelCollection.js';
import type { GlobeSurface } from '../../../src/render/features/globe/GlobeSurface.js';
import type { EllipsoidSurfaceTile } from '../../../src/render/features/globe/EllipsoidSurfaceTile.js';
import type { ImageryLayerCollection } from '../../../src/render/features/imagery/ImageryLayerCollection.js';
import type {
  PreparedImageryColor,
  PreparedImagerySurface,
} from '../../../src/render/globe/imagery/ImagerySurfaceDraw.js';
import type {
  ImageryArraySource,
  ImageryTextureArrayPool,
} from '../../../src/render/globe/imagery/ImageryTextureArrayPool.js';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { DelayedTerrainPort } from '../terrainFill/DelayedTerrainPort.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';
import type { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
interface Access {
  readonly _models: ModelCollection;
  readonly _globe: GlobeSurface | undefined;
  readonly _imagery: ImageryLayerCollection | undefined;
  readonly _resources: ResourceClient;
  readonly _pipeline: FramePipeline;
}
let backend: WebGPUBackend;
let effect: HdrEffect | undefined;
let color: PreparedImageryColor | undefined;
let abort: AbortController | undefined;
let held = false;
let release: () => void = () => {};
let restore: () => void = () => {};
let originalSurface:
  | {
      effect: SceneFrameEffect | undefined;
      models: ModelCollection['_colorFormat'];
      globe: GlobeSurface['_colorFormat'];
      color: PreparedImageryColor | undefined;
    }
  | undefined;
let terrainPort: DelayedTerrainPort;
const connect = ResourceClient.connect;
/** Existing test relay delays a real transferred result, without changing actual resource calculation or ownership. */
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

/** Actual HDR consumers on real ordinary geometry, owned only by this acceptance fixture until public integration. */
class HdrEffect implements SceneFrameEffect {
  readonly source = new SceneColorTarget(backend);
  readonly common = new SceneColorTarget(backend);
  readonly settings = new CesiumHdrSettings();
  composite: HdrCompositeConsumer | undefined;
  display: HdrDisplayConsumer | undefined;
  /** Prepare complete attachments/consumers without modifying the ordinary current surface. */
  async prepare(signal: AbortSignal): Promise<void> {
    this.source.publish(this.source.prepare({ width: backend.width, height: backend.height }));
    this.common.publish(
      this.common.prepare({ width: backend.width, height: backend.height, format: 'rgba32float' })
    );
    this.composite = new HdrCompositeConsumer(
      backend,
      this.source.snapshot!,
      { exposureEV100: Math.log2(65536 / 1.2), sourceScale: 1, nativeHdr: true, unlit: true },
      undefined,
      signal
    );
    this.display = new HdrDisplayConsumer(backend, this.common.snapshot!, signal);
    await this.composite.prepare();
    await this.display.prepare();
    this.settings.update(HdrConfiguration.normalize({ enabled: true }));
  }
  /** Matching already prepared geometry attachment; no target creation occurs in a frame. */
  get surface() {
    return this.source.snapshot;
  }
  readonly surfaceClear = { r: 0, g: 0, b: 0, a: 1 };
  /** This fixture has no physical pre-surface dependency. */
  beginFrame(): void {}
  /** Encode actual common HDR and display on the original Scene encoder; the Backend alone submits. */
  encode(encoder: GPUCommandEncoder, _inputs: unknown, presentation: GPUTextureView): void {
    this.composite!.encode(encoder, this.common.snapshot!.view);
    this.display!.encode(encoder, presentation, undefined, this.settings.getSnapshot());
  }
  /** Consumers use the original uniform transaction, without independent history. */
  endFrame(): void {}
  /** Drop consumers before their actual input textures. */
  destroy(): void {
    this.display?.destroy();
    this.composite?.destroy();
    this.source.destroy();
    this.common.destroy();
  }
}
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
  return {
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
    enabled: effect !== undefined,
    heldTerrain: terrainPort.held.length,
    terrainTarget: terrainPort.targetTile,
    fills: access._globe?.renderedFillTileCount,
  };
}
/** Prepare complete current-size dependencies before synchronously publishing their matching formats/profile. */
async function _enable(gamma: number): Promise<unknown> {
  const controller = new AbortController();
  abort = controller;
  const candidate = new HdrEffect();
  let prepared: PreparedImageryColor | undefined;
  // The ordinary disabled scene now owns a common FP16 effect. Borrow its exact contract for restoration;
  // assuming presentation/undefined would replace the real baseline with a different rendering route.
  if (effect === undefined) {
    const program = (access._imagery as unknown as { _program: ImageryLayerCollection['_program'] })
      ._program!;
    originalSurface = {
      effect: (backend as unknown as { _effect: SceneFrameEffect | undefined })._effect,
      models: (access._models as unknown as { _colorFormat: ModelCollection['_colorFormat'] })._colorFormat,
      globe: (access._globe as unknown as { _colorFormat: GlobeSurface['_colorFormat'] })._colorFormat,
      color: (program as unknown as { _color: PreparedImageryColor | undefined })._color,
    };
  }
  try {
    await candidate.prepare(controller.signal);
    await access._models.prepareColorFormat('hdr');
    await access._globe!.prepareColorFormat('hdr');
    prepared = await access._imagery!.prepareColor('hdr', gamma, controller.signal);
    if (controller.signal.aborted) {
      throw new Error('Test HDR color preparation was cancelled.');
    }
    const previous = effect;
    const previousColor = color;
    access._models.adoptColorFormat('hdr');
    access._globe!.adoptColorFormat('hdr');
    access._imagery!.adoptColor(prepared);
    backend.setFrameEffect(candidate);
    effect = candidate;
    color = prepared;
    previous?.destroy();
    if (previousColor !== undefined) {
      access._imagery!.releaseColor(previousColor);
    }
    return _state();
  } catch (error) {
    if (prepared !== undefined) {
      access._imagery!.releaseColor(prepared);
    }
    candidate.destroy();
    throw error;
  } finally {
    if (abort === controller) {
      abort = undefined;
    }
  }
}
/** Restore original geometry/texture interpretation before retiring the old real consumers/profile. */
function _disable(): unknown {
  const original = originalSurface!;
  access._models.adoptColorFormat(original.models);
  access._globe?.adoptColorFormat(original.globe);
  access._imagery?.adoptColor(original.color);
  backend.setFrameEffect(original.effect);
  effect?.destroy();
  effect = undefined;
  if (color !== undefined) {
    access._imagery!.releaseColor(color);
    color = undefined;
  }
  return _state();
}
/** Keep all test fault/cancellation operations outside the ordinary production draw loop. */
async function _command(request: {
  action: string;
  gamma?: number;
  exposure?: number;
  tonemapper?: Tonemapper;
}): Promise<unknown> {
  if (request.action === 'state') {
    return _state();
  }
  if (request.action === 'enable') {
    return await _enable(request.gamma!);
  }
  if (request.action === 'disable') {
    return _disable();
  }
  if (request.action === 'parameters') {
    color!.profile!.setGamma(request.gamma!);
    effect!.settings.update(
      HdrConfiguration.normalize({
        enabled: true,
        cesium: { gamma: request.gamma!, exposure: request.exposure!, tonemapper: request.tonemapper! },
      })
    );
    return _state();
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
    abort?.abort();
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
  if (request.action === 'manual') {
    const before = _state();
    let failure;
    try {
      access._pipeline.render(performance.now());
    } catch (error) {
      failure = String(error);
    }
    return { before, after: _state(), failure };
  }
  if (request.action === 'holdTerrain') {
    terrainPort.arm(1, 0);
    return true;
  }
  if (request.action === 'releaseTerrain') {
    terrainPort.flush();
    return _state();
  }
  throw new Error('Unknown surface-color probe action.');
}
/** Probe messages control finite test boundaries; ordinary Viewer protocol remains handled by the real runtime. */
scope.onmessage = (event) => {
  if (event.data?.type === 'connectSurfaceColorProbe') {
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
