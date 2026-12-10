import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { GlobeSurface } from '../../../src/render/features/globe/GlobeSurface.js';
import type { ImageryArraySource } from '../../../src/render/globe/imagery/ImageryTextureArrayPool.js';
import {
  ImagerySurfaceDraw,
  type ImagerySurfaceImage,
} from '../../../src/render/globe/imagery/ImagerySurfaceDraw.js';
import { ImageryTextureArrayPool } from '../../../src/render/globe/imagery/ImageryTextureArrayPool.js';
import { ImageryLayerCollection } from '../../../src/render/features/imagery/ImageryLayerCollection.js';
import { TemporalGeometry } from '../../../src/render/features/temporalReconstruction/TemporalGeometry.js';
import { BindGroupCache } from '../../../src/render/gpu/shaders/BindGroupCache.js';
import { DrawBindingCompiler } from '../../../src/render/gpu/shaders/DrawBindingCompiler.js';
import { GpuTimestampCapture, type TimestampPassToken } from '../shared/GpuTimestampCapture.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const runtime = new SceneWorkerRuntime(scope);
const create = WebGPUBackend.create;
const render = FramePipeline.prototype.render;
const native = {
  render: GPUCommandEncoder.prototype.beginRenderPass,
  compute: GPUCommandEncoder.prototype.beginComputePass,
  renderEnd: GPURenderPassEncoder.prototype.end,
  computeEnd: GPUComputePassEncoder.prototype.end,
  submit: GPUQueue.prototype.submit,
  current: GPUCanvasContext.prototype.getCurrentTexture,
  done: GPUQueue.prototype.onSubmittedWorkDone,
};
/** Codex,2026-11-05:the Backend retains one descriptor and replaces its colorAttachments/depth fields on HDR/TAA adoption.
 * A copy taken once kept the first phase's single attachment and broke the TAA pass;mirror current top-level fields on every timed pass. */
function _sync<T extends object>(copy: T, descriptor: T): T {
  for (const key in copy) {
    if (!(key in descriptor)) {
      delete copy[key];
    }
  }
  return Object.assign(copy, descriptor);
}
const renderDescriptors = new WeakMap<GPURenderPassDescriptor, GPURenderPassDescriptor>();
const computeDescriptors = new WeakMap<GPUComputePassDescriptor, GPUComputePassDescriptor>();
const emptyCompute: GPUComputePassDescriptor = {};
const rows = new Float64Array(64 * 7);
const errors: string[] = [];
const identities = new WeakMap<object, number>();
let nextIdentity = 1;
let backend: WebGPUBackend;
let capture: GpuTimestampCapture;
let armed = false;
let active = false;
let warmup = 0;
let frames = 0;
let frameLimit = 64;
let submitCalls = 0;
let presentationBorrows = 0;
let queueWaits = 0;
let openEncoder: GPUCommandEncoder | undefined;
let openToken: TimestampPassToken | undefined;
let resolveWindow: (() => void) | undefined;
let rejectWindow: ((error: unknown) => void) | undefined;

/** Diagnostic-only: record still-unsettled imagery preparation awaits so a convergence stall names its exact step. Only Promise-returning preparation methods are wrapped;the frame loop calls none of them. */
const outstanding = new Map<number, { label: string; start: number }>();
let outstandingId = 0;
function _trace(prototype: object, names: readonly string[], prefix: string): void {
  const target = prototype as Record<string, unknown>;
  for (const name of names) {
    const original = target[name];
    if (typeof original !== 'function') {
      throw new Error('Missing traced method ' + prefix + '.' + name);
    }
    target[name] = function (this: unknown, ...args: unknown[]) {
      const result = (original as (...values: unknown[]) => unknown).apply(this, args);
      if (result instanceof Promise) {
        const id = ++outstandingId;
        outstanding.set(id, { label: prefix + '.' + name, start: performance.now() });
        const settle = () => {
          outstanding.delete(id);
        };
        result.then(settle, settle);
      }
      return result;
    };
  }
}
_trace(
  ImagerySurfaceDraw.prototype,
  [
    'prepare',
    '_prepare',
    '_prepareRaw',
    '_prepareBatches',
    '_prepareMaterialPipelines',
    '_pipelineFor',
    '_createBucketPipeline',
    '_prepareStateTemporal',
    '_createStateTemporal',
    '_prepareTemporalProgram',
    '_deriveStateColor',
    '_prepareColorVariant',
    '_materialModule',
    '_preparePipeline',
  ],
  'draw'
);
_trace(ImageryTextureArrayPool.prototype, ['ensureResident', '_schedule', '_runFlush'], 'pool');
_trace(ImageryLayerCollection.prototype, ['_publish'], 'imagery');
/** Diagnostic-only latency samples and getOrCreate caller counts;preparation paths only. */
const latency = new Map<string, number[]>();
const callers = new Map<string, number>();
function _sample(label: string, start: number): void {
  let samples = latency.get(label);
  if (samples === undefined) {
    samples = [];
    latency.set(label, samples);
  }
  samples.push(performance.now() - start);
}
function _timed(prototype: object, name: string, label: string): void {
  const target = prototype as Record<string, unknown>;
  const original = target[name] as (...values: unknown[]) => unknown;
  target[name] = function (this: unknown, ...args: unknown[]) {
    const start = performance.now();
    const result = original.apply(this, args);
    if (result instanceof Promise) {
      const settle = () => {
        _sample(label, start);
      };
      result.then(settle, settle);
    }
    return result;
  };
}
_timed(GPUDevice.prototype, 'popErrorScope', 'native.popErrorScope');
_timed(WebGPUBackend.prototype, 'createBindGroup', 'backend.createBindGroup');
_timed(BindGroupCache.prototype, 'getOrCreate', 'bindGroups.getOrCreate.total');
{
  const target = BindGroupCache.prototype as unknown as Record<string, unknown>;
  const original = target.getOrCreate as (...values: unknown[]) => unknown;
  target.getOrCreate = function (this: unknown, ...args: unknown[]) {
    const frame = (new Error().stack ?? '').split('\n')[2] ?? '';
    const caller = /at (?:async )?([\w.$<>]+)/.exec(frame)?.[1] ?? frame.trim();
    callers.set(caller, (callers.get(caller) ?? 0) + 1);
    return original.apply(this, args);
  };
}
_trace(TemporalGeometry.prototype, ['prepareDraw'], 'temporal');
_trace(BindGroupCache.prototype, ['getOrCreate'], 'bindGroups');
_trace(DrawBindingCompiler.prototype, ['prepare'], 'compiler');

/**
 * @private Give real retained resources a diagnostic identity only at explicit cold snapshots.
 */
function _identity(value: object): number {
  let id = identities.get(value);
  if (id === undefined) {
    id = nextIdentity++;
    identities.set(value, id);
  }
  return id;
}

/** Request timestamp-query once at actual native device creation;return the original product Backend unchanged. */
WebGPUBackend.create = async function (...args: Parameters<typeof create>) {
  const request = GPUAdapter.prototype.requestDevice;
  /** The diagnostic explicitly fails on unsupported hardware;there is no fabricated GPU duration fallback. */
  GPUAdapter.prototype.requestDevice = function (descriptor?: GPUDeviceDescriptor) {
    if (!this.features.has('timestamp-query')) {
      throw new Error('Diagnostic hardware lacks timestamp-query');
    }
    const features = new Set(descriptor?.requiredFeatures ?? []);
    features.add('timestamp-query');
    return request.call(this, { ...descriptor, requiredFeatures: [...features] });
  };
  try {
    backend = await create.apply(this, args);
  } finally {
    GPUAdapter.prototype.requestDevice = request;
  }
  capture = new GpuTimestampCapture(backend.device, { enabled: true, adapterSupported: true });
  backend.device.addEventListener('uncapturederror', (event) => {
    errors.push(event.error.message);
    rejectWindow?.(new Error(event.error.message));
  });
  const destroy = backend.destroy.bind(backend);
  /** Observe real final ownership after the normal runtime destroys all consumers. */
  backend.destroy = () => {
    capture.destroy();
    destroy();
    const resources = (runtime as unknown as { _resources: ResourceClient })._resources;
    scope.postMessage({
      __performanceFinal: true,
      state: {
        textures: backend.textureCount,
        buffers: backend.bufferCount,
        registry: backend.resources.resourceCount,
        requests: resources.diagnostics.pending,
        errors: [...errors],
      },
    });
  };
  return backend;
};

/** Add query writes to the same actual render pass;prepared dictionary copies keep all original attachments and operations. */
GPUCommandEncoder.prototype.beginRenderPass = function (descriptor: GPURenderPassDescriptor) {
  if (!active) {
    return native.render.call(this, descriptor);
  }
  const token = capture.beginPass('render', descriptor.label ?? null);
  openEncoder = this;
  openToken = token;
  if (token === undefined) {
    return native.render.call(this, descriptor);
  }
  let prepared = renderDescriptors.get(descriptor);
  if (prepared === undefined) {
    prepared = { ...descriptor };
    renderDescriptors.set(descriptor, prepared);
  } else {
    _sync(prepared, descriptor);
  }
  prepared.timestampWrites = token.timestampWrites;
  return native.render.call(this, prepared);
};
/** End the original render pass before resolving its own query pair on the same encoder. */
GPURenderPassEncoder.prototype.end = function () {
  native.renderEnd.call(this);
  if (active) {
    capture.endPass(openEncoder!, openToken);
    openEncoder = undefined;
    openToken = undefined;
  }
};
/** Preserve an unexpected real compute pass and profile it rather than omitting it from total GPU work. */
GPUCommandEncoder.prototype.beginComputePass = function (
  descriptor: GPUComputePassDescriptor = emptyCompute
) {
  if (!active) {
    return native.compute.call(this, descriptor);
  }
  const token = capture.beginPass('compute', descriptor.label ?? null);
  openEncoder = this;
  openToken = token;
  if (token === undefined) {
    return native.compute.call(this, descriptor);
  }
  let prepared = computeDescriptors.get(descriptor);
  if (prepared === undefined) {
    prepared = { ...descriptor };
    computeDescriptors.set(descriptor, prepared);
  } else {
    _sync(prepared, descriptor);
  }
  prepared.timestampWrites = token.timestampWrites;
  return native.compute.call(this, prepared);
};
/** Resolve only after the native compute pass closes;never submit from this diagnostic hook. */
GPUComputePassEncoder.prototype.end = function () {
  native.computeEnd.call(this);
  if (active) {
    capture.endPass(openEncoder!, openToken);
    openEncoder = undefined;
    openToken = undefined;
  }
};
/** Count real submits within the captured original frame;out-of-window query readback is recorded by GpuTimestampCapture. */
GPUQueue.prototype.submit = function (buffers: Iterable<GPUCommandBuffer>) {
  if (active) {
    submitCalls++;
  }
  native.submit.call(this, buffers);
};
/** Verify each measured frame borrows a real new presentation texture. */
GPUCanvasContext.prototype.getCurrentTexture = function () {
  if (active) {
    presentationBorrows++;
  }
  return native.current.call(this);
};
/** Observe prohibited measured-frame waits without adding one. */
GPUQueue.prototype.onSubmittedWorkDone = function () {
  if (active) {
    queueWaits++;
  }
  return native.done.call(this);
};

/** Observe the original frame pipeline with fixed numeric storage;the ordinary native scheduler remains the only frame driver. */
FramePipeline.prototype.render = function (timestamp: number) {
  if (!armed) {
    render.call(this, timestamp);
    return;
  }
  if (warmup !== 0) {
    render.call(this, timestamp);
    warmup--;
    return;
  }
  const serial = backend.frameSubmissionSerial;
  const started = performance.now();
  const offset = frames * 7;
  submitCalls = 0;
  presentationBorrows = 0;
  queueWaits = 0;
  active = true;
  capture.beginFrame(serial + 1);
  try {
    render.call(this, timestamp);
    capture.endFrame();
    rows[offset] = timestamp;
    rows[offset + 1] = performance.now() - started;
    rows[offset + 2] = backend.frameSubmissionSerial;
    rows[offset + 3] = submitCalls;
    rows[offset + 4] = presentationBorrows;
    rows[offset + 5] = queueWaits;
    rows[offset + 6] = serial;
    frames++;
    if (frames === frameLimit) {
      armed = false;
      resolveWindow?.();
      resolveWindow = undefined;
      rejectWindow = undefined;
    }
  } catch (error) {
    capture.abortFrame();
    armed = false;
    rejectWindow?.(error);
    resolveWindow = undefined;
    rejectWindow = undefined;
    throw error;
  } finally {
    active = false;
  }
};

/** Capture a bounded number of genuine original submissions,then read queries once outside the measurement.
 * @param options Fixed plan frame capacity,warmup count and pass limit.
 * @returns Actual per-pass GPU data and numeric original-frame records;not a long-tail/FPS acceptance result.
 * @throws Unsupported hardware,invalid external limits,native failure or an overlapping diagnostic.
 */
export async function measure(options: {
  frames: number;
  warmupFrames: number;
  maximumPassesPerFrame: number;
}) {
  if (armed) {
    throw new Error('Workload measurement already active');
  }
  if (
    !Number.isInteger(options.frames) ||
    options.frames < 1 ||
    options.frames > 64 ||
    !Number.isInteger(options.warmupFrames) ||
    options.warmupFrames < 0 ||
    options.warmupFrames > 32
  ) {
    throw new RangeError('Finite diagnostic frame limits exceeded');
  }
  capture.beginCapture({
    maximumPassesPerFrame: options.maximumPassesPerFrame,
    maximumCaptureFrames: options.frames,
  });
  frames = 0;
  frameLimit = options.frames;
  warmup = options.warmupFrames;
  rows.fill(0);
  const completion = new Promise<void>((resolve, reject) => {
    resolveWindow = resolve;
    rejectWindow = reject;
  });
  armed = true;
  await completion;
  const measuredSerial = backend.frameSubmissionSerial;
  const gpu = await capture.endCapture();
  return {
    gpu,
    columns: [
      'rafTimestamp',
      'instrumentedCpuWallMs',
      'acceptedSerial',
      'submitCalls',
      'presentationBorrows',
      'queueCompletionCalls',
      'previousAcceptedSerial',
    ],
    rows: Array.from(rows.subarray(0, frames * 7)),
    frames,
    measuredSerial,
    adapter: {
      vendor: backend.adapterInfo.vendor,
      architecture: backend.adapterInfo.architecture,
      description: backend.adapterInfo.description,
    },
    errors: [...errors],
  };
}

/** Read pending preparation only at a functional readiness boundary. */
export function inspectPreparation() {
  const owner = runtime as unknown as { _resources: ResourceClient; _globe: GlobeSurface };
  return { pending: owner._resources.diagnostics.pending, fillingTiles: owner._globe.fillingTileCount };
}

interface MaterialState {
  published: boolean;
  selectedColor: unknown;
  commands: IndexedDraw[];
  inputs: readonly ImagerySurfaceImage[];
  values: { mvp: Float64Array };
  batches: { sources: ImageryArraySource[] }[];
  command: Pick<IndexedDraw, 'positions' | 'indices' | 'indexCount'>;
}
interface WorkloadOwners {
  _globe: { _commands: IndexedDraw[] };
  _imagery: {
    _visible: { id: number }[];
    _program: { _states: Map<unknown, MaterialState>; compositeStatistics: Record<string, unknown> };
    _pool: { statistics: Record<string, number> };
    _textures: { _groups: Map<string, unknown> };
  };
}

/** Read actual retained draw/material identities between windows;no per-frame traversal or view serialization is added.
 * @returns Complete selected base geometry,ordered actual sampled associations and material counts for this settled state.
 * @throws A requested color profile outside this frozen diagnostic's raw compatibility scope.
 */
export function inspectWorkload(allowColor = false) {
  const owner = runtime as unknown as WorkloadOwners;
  const commands = owner._globe._commands;
  const selected = new Set(commands);
  const geometry = [];
  const materials = [];
  for (const command of commands) {
    if (command.coordinates === undefined) {
      geometry.push({
        positions: _identity(command.positions),
        indices: _identity(command.indices),
        indexCount: command.indexCount,
        indexFormat: command.indexFormat,
      });
    }
  }
  let associationCount = 0;
  let uniqueSamples = 0;
  let partialRectangles = 0;
  let imageryCommands = 0;
  const colorFormats = new Set<string>();
  for (const state of owner._imagery._program._states.values()) {
    if (!state.published || !state.commands.some((command) => selected.has(command))) {
      continue;
    }
    // Codex,2026-11-03:since the 11-02 UNORM accumulation fix the ordinary HDR-off path selects a raw token
    // (no profile/lighting,non-linear) that draws state.batches unchanged. Only linear or gamma profiles change the sampled batches.
    const color = state.selectedColor as { format: string; profile: unknown; lighting: unknown } | undefined;
    if (
      !allowColor &&
      color !== undefined &&
      (color.format === 'physical' ||
        color.format === 'unreal' ||
        color.profile !== undefined ||
        color.lighting !== undefined)
    ) {
      throw new Error('Workload snapshot expected original raw compatibility profile');
    }
    imageryCommands += state.commands.length;
    colorFormats.add(color?.format ?? 'initial');
    const sampling = new Set<string>();
    const images = [];
    for (const image of state.inputs) {
      const rectangle = Array.from(image.mapping.textureCoordinateRectangle);
      const transform = Array.from(image.mapping.translationAndScale);
      const sourceId = _identity(image.source);
      const width = Math.max(0, Math.min(1, rectangle[2]!) - Math.max(0, rectangle[0]!));
      const height = Math.max(0, Math.min(1, rectangle[3]!) - Math.max(0, rectangle[1]!));
      const coverageArea = width * height;
      if (coverageArea < 1) {
        partialRectangles++;
      }
      sampling.add([sourceId, image.mapping.useWebMercatorT ? 1 : 0, ...transform].join(','));
      images.push({
        layerId: image.layerId,
        sourceId,
        alpha: image.alpha,
        webMercatorT: image.mapping.useWebMercatorT,
        rectangle,
        transform,
        coverageArea,
      });
    }
    associationCount += images.length;
    uniqueSamples += sampling.size;
    materials.push({
      positions: _identity(state.command.positions),
      indices: _identity(state.command.indices),
      indexCount: state.command.indexCount,
      mvp: Array.from(state.values.mvp),
      batchSizes: state.batches.map((batch) => batch.sources.length),
      uniqueSamplingKeys: sampling.size,
      images,
    });
  }
  return {
    visibleLayerIds: owner._imagery._visible.map((layer) => layer.id),
    sourceGroups: owner._imagery._textures._groups.size,
    draws: commands.length,
    totalIndices: commands.reduce((sum, command) => sum + command.indexCount, 0),
    geometry,
    materials,
    associationCount,
    uniqueSamples,
    partialRectangles,
    imageryCommands,
    colorFormats: [...colorFormats],
    pool: { ...owner._imagery._pool.statistics },
    composite: { ...owner._imagery._program.compositeStatistics },
  };
}

/** Explain an imagery tilesLoaded=false state at a failed readiness boundary only;never called in frames.
 * @returns Collection-level gates and per-reason counts over the actual active tile owners,with up to 12 stuck examples.
 */
export function inspectImageryConvergence() {
  type Lease = { state: string } | undefined;
  type Tile = {
    revision: number;
    dirty: boolean;
    coverageDirty: boolean;
    preparing: boolean;
    pending: number;
    queued: boolean;
    imageDemandBlocked: boolean;
    occludedPrefix: number;
    publication: unknown;
    currentCoverage: boolean;
    currentFinal: boolean;
    associations: { lease: Lease; fallback: { lease: Lease } | undefined; selected: unknown }[];
    work: { phase: string | undefined; revision: number; scan: { index: number } | undefined };
    data: { tile: { level: number; x: number; y: number } };
  };
  const imagery = (
    runtime as unknown as {
      _imagery: {
        _active: Tile[];
        _revision: number;
        _selectionRevision: number;
        _selectingRevision: number;
        _materialPreparationActive: boolean;
        _workCount: number;
        _visibleDirty: boolean;
        _occlusionPossible: boolean;
        _resources: ResourceClient;
        _textures: { pending: number };
      };
    }
  )._imagery;
  const reasons: Record<string, number> = {};
  const leaseStates: Record<string, number> = {};
  const examples = [];
  for (const tile of imagery._active) {
    const failed = [];
    if (tile.revision !== imagery._revision) {
      failed.push('revision');
    }
    if (tile.dirty) {
      failed.push('dirty');
    }
    if (tile.coverageDirty) {
      failed.push('coverageDirty');
    }
    if (tile.work.phase !== undefined) {
      failed.push('phase:' + tile.work.phase);
    }
    if (tile.preparing) {
      failed.push('preparing');
    }
    if (tile.pending !== 0) {
      failed.push('pending');
    }
    if (failed.length === 0) {
      continue;
    }
    for (const reason of failed) {
      reasons[reason] = (reasons[reason] ?? 0) + 1;
    }
    const states: Record<string, number> = {};
    for (const association of tile.associations) {
      const key =
        (association.lease?.state ?? 'none') +
        '/' +
        (association.fallback?.lease?.state ?? '-') +
        (association.selected === undefined ? '/unselected' : '');
      states[key] = (states[key] ?? 0) + 1;
      leaseStates[key] = (leaseStates[key] ?? 0) + 1;
    }
    if (examples.length < 12) {
      examples.push({
        tile: tile.data.tile.level + '/' + tile.data.tile.x + '/' + tile.data.tile.y,
        failed,
        queued: tile.queued,
        blocked: tile.imageDemandBlocked,
        published: tile.publication !== undefined,
        pending: tile.pending,
        associations: tile.associations.length,
        prefix: tile.occludedPrefix,
        scan: tile.work.scan?.index,
        workRevision: tile.work.revision,
        currentCoverage: tile.currentCoverage,
        currentFinal: tile.currentFinal,
        states,
      });
    }
  }
  const now = performance.now();
  const unsettled: Record<string, { count: number; oldestMs: number }> = {};
  for (const entry of outstanding.values()) {
    const age = now - entry.start;
    const item = (unsettled[entry.label] ??= { count: 0, oldestMs: 0 });
    item.count++;
    if (age > item.oldestMs) {
      item.oldestMs = Math.round(age);
    }
  }
  const internals = imagery as unknown as {
    _pool: { _queue: unknown[]; _flush: unknown; _destroyed: boolean; statistics: unknown };
    _program: {
      _states: Map<
        unknown,
        {
          preparing: unknown;
          published: boolean;
          closed: boolean;
          raw: { promise: unknown; batches: { binding: unknown }[] } | undefined;
          inputs: unknown[];
        }
      >;
    };
  };
  const programStates = { total: 0, preparing: 0, published: 0, closed: 0, rawPending: 0, unboundBatches: 0 };
  for (const state of internals._program._states.values()) {
    programStates.total++;
    if (state.preparing !== undefined && !state.published) {
      programStates.preparing++;
    }
    if (state.published) {
      programStates.published++;
    }
    if (state.closed) {
      programStates.closed++;
    }
    if (state.raw !== undefined && !state.published) {
      programStates.rawPending++;
      for (const batch of state.raw.batches) {
        if (batch.binding === undefined) {
          programStates.unboundBatches++;
        }
      }
    }
  }
  const preparingTiles = imagery._active
    .filter((tile) => tile.preparing)
    .map((tile) => ({
      tile: tile.data.tile.level + '/' + tile.data.tile.x + '/' + tile.data.tile.y,
      operation: (tile as unknown as { operation: unknown }).operation !== undefined,
      associations: tile.associations.length,
    }));
  const latencies: Record<string, { count: number; p50: number; p95: number; max: number }> = {};
  for (const [label, samples] of latency) {
    const sorted = [...samples].sort((a, b) => a - b);
    const at = (q: number) =>
      Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]! * 10) / 10;
    latencies[label] = { count: sorted.length, p50: at(0.5), p95: at(0.95), max: at(1) };
  }
  return {
    latencies,
    callers: Object.fromEntries([...callers].sort((a, b) => b[1] - a[1]).slice(0, 12)),
    unsettled,
    frameActive: backend.frameActive,
    pool: {
      queue: internals._pool._queue.length,
      flush: internals._pool._flush !== undefined,
      destroyed: internals._pool._destroyed,
      statistics: internals._pool.statistics,
    },
    programStates,
    preparingTiles,
    active: imagery._active.length,
    revision: imagery._revision,
    selectionRevision: imagery._selectionRevision,
    selectingRevision: imagery._selectingRevision,
    materialPreparationActive: imagery._materialPreparationActive,
    workCount: imagery._workCount,
    visibleDirty: imagery._visibleDirty,
    occlusionPossible: imagery._occlusionPossible,
    availablePreparationRequests: imagery._resources.availablePreparationRequests,
    texturePending: imagery._textures.pending,
    resources: imagery._resources.diagnostics,
    reasons,
    leaseStates,
    examples,
  };
}

/** Remove every diagnostic hook before the ordinary Viewer destroys its actual owned resources.
 * @returns Device feature facts and current real native serial after restoration.
 */
export function finishDiagnostics() {
  if (armed) {
    throw new Error('Cannot restore hooks during a capture');
  }
  capture.destroy();
  FramePipeline.prototype.render = render;
  WebGPUBackend.create = create;
  GPUCommandEncoder.prototype.beginRenderPass = native.render;
  GPUCommandEncoder.prototype.beginComputePass = native.compute;
  GPURenderPassEncoder.prototype.end = native.renderEnd;
  GPUComputePassEncoder.prototype.end = native.computeEnd;
  GPUQueue.prototype.submit = native.submit;
  GPUQueue.prototype.onSubmittedWorkDone = native.done;
  GPUCanvasContext.prototype.getCurrentTexture = native.current;
  return { serial: backend.frameSubmissionSerial, queryState: capture.state, errors: [...errors] };
}

/** Preserve the complete original protocol and native lifecycle. */
scope.onmessage = (event) => {
  void runtime.handleMessage(event.data);
};
