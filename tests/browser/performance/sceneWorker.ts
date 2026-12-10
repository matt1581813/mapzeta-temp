import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import { ImageryLayerCollection } from '../../../src/render/features/imagery/ImageryLayerCollection.js';
import type { GlobeSurface } from '../../../src/render/features/globe/GlobeSurface.js';
import {
  TileSurfacePublication,
  type TileSurfaceKind,
} from '../../../src/render/features/globe/TileSurfacePublication.js';
import type { ImageryArraySource } from '../../../src/render/globe/imagery/ImageryTextureArrayPool.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;
/** Frozen test-entry choice,read once before native initialization;never configured in the product Worker. */
export const gpuFactoryObservation =
  (scope as DedicatedWorkerGlobalScope & { __mapzetaGpuFactoryObservation?: boolean })
    .__mapzetaGpuFactoryObservation !== false;
const runtime = new SceneWorkerRuntime(scope);
const create = WebGPUBackend.create;
const render = FramePipeline.prototype.render;
const names = [
  'texture',
  'textureView',
  'bindGroup',
  'buffer',
  'commandEncoder',
  'renderPassEncoder',
  'computePassEncoder',
  'commandBuffer',
  'submit',
  'explicitTextureDestroy',
  'writeBuffer',
  'presentationTextureBorrow',
  'explicitBufferDestroy',
  'renderBundleEncoder',
  'renderBundle',
] as const;
const counts = new Float64Array(names.length);
const previous = new Float64Array(names.length);
const baseline = new Float64Array(names.length);
const stoppedCounts = new Float64Array(names.length);
const capacity = 240000;
const objectOffset = 5;
const submitTimestampColumn = 4;
const columns = objectOffset + names.length;
const frames = new Float64Array(capacity * columns);
const raw = new Float64Array(capacity);
let backend: WebGPUBackend;
let active = true;
let frameCount = 0;
let rawCount = 0;
let overflow = false;
let start = performance.now();
let until = Infinity;
let finish: (() => void) | undefined;
let submitCpu = 0;
let previousSubmitCpu = 0;
let lastSubmitAt = 0;
let phase = 'initialization';
const errors: string[] = [];
const bufferAllocations: {
  phase: string;
  frame: number;
  time: number;
  geometryKind: TileSurfaceKind | undefined;
  label: string | undefined;
  size: number;
  usage: number;
  stack: string | undefined;
}[] = [];
let captureBuffers = false;
let recordedEnd: number | undefined;
let endMark = 'mapzeta.initialization.end';
/** Separate sampled caller-attribution diagnostic;off in every timing run because stack capture allocates. */
let attributionEvery = 0;
let attributionTick = 0;
const attribution = new Map<string, number>();
let capturePassLabels = false;
const renderLabels = new Map<string, number>();
const computeLabels = new Map<string, number>();
/**
 * @private Record one sampled caller chain (function names only) for an actual native factory call inside an armed window.
 */
function _attribute(kind: string): void {
  if (attributionEvery === 0 || !active || ++attributionTick % attributionEvery !== 0) {
    return;
  }
  const lines = new Error().stack!.split('\n');
  const names: string[] = [];
  for (let index = 3; index < lines.length && names.length < 6; index++) {
    const match = /at (?:async )?([^\s(]+)/.exec(lines[index]!);
    if (match !== null) {
      names.push(match[1]!);
    }
  }
  const key = kind + ' <- ' + names.join(' <- ');
  attribution.set(key, (attribution.get(key) ?? 0) + attributionEvery);
}
let failMeasurement: ((error: Error) => void) | undefined;
let allocatingGeometry: TileSurfaceKind | undefined;
const createGeometry = TileSurfacePublication.prototype.createGeometry;
/** Diagnostic ownership scope only;the same actual native terrain/fill method performs all work. */
TileSurfacePublication.prototype.createGeometry = function (...args: Parameters<typeof createGeometry>) {
  const previousKind = allocatingGeometry;
  allocatingGeometry = this.kind;
  try {
    return createGeometry.apply(this, args);
  } finally {
    allocatingGeometry = previousKind;
  }
};
performance.mark('mapzeta.initialization.start', { startTime: start });
const layerFailures: { id: number; message: string; stack: string | undefined }[] = [];
let firstFailureBudget: ReturnType<typeof inspectImageryBudget> | undefined;
interface LayerFailureAccess {
  _fail(layer: { id: number; status: string }, error: unknown): void;
  _releaseCachedResidencies(): number;
  _tiles: Map<unknown, unknown>;
  _pool: { statistics: { residentLayers: number } };
}
const layers = ImageryLayerCollection.prototype as unknown as LayerFailureAccess;
const fail = layers._fail;
/** Retain only actual first failure transitions before the product reduces them to a clone-safe layer message. */
layers._fail = function (layer, error) {
  const changed = layer.status !== 'failed' && layer.status !== 'destroyed';
  if (changed) {
    layerFailures.push({
      id: layer.id,
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    if (
      firstFailureBudget === undefined &&
      error instanceof Error &&
      /Imagery.*bank budget/.test(error.message)
    ) {
      firstFailureBudget = inspectImageryBudget();
    }
  }
  fail.call(this, layer, error);
  if (changed) {
    _abortMeasurement(error instanceof Error ? error : new Error(String(error)));
  }
};
const releaseCachedResidencies = layers._releaseCachedResidencies;
const pressureRecoveries: {
  phase: string;
  frame: number;
  at: number;
  beforeResident: number;
  afterResident: number;
  retiredTiles: number;
  releasedLayers: number;
  cpuWallMs: number;
}[] = [];
let pressureRecoveryCount = 0;
/** Observe only a real capacity-recovery boundary;no additional residency traversal,frame work or Worker RPC is added. */
layers._releaseCachedResidencies = function () {
  const at = performance.now();
  const beforeResident = this._pool.statistics.residentLayers;
  const beforeTiles = this._tiles.size;
  const releasedLayers = releaseCachedResidencies.call(this);
  const cpuWallMs = performance.now() - at;
  pressureRecoveryCount++;
  if (pressureRecoveries.length < 32) {
    pressureRecoveries.push({
      phase,
      frame: backend.frameSubmissionSerial,
      at,
      beforeResident,
      afterResident: this._pool.statistics.residentLayers,
      retiredTiles: beforeTiles - this._tiles.size,
      releasedLayers,
      cpuWallMs,
    });
  }
  return releasedLayers;
};

/**
 * @private Reject only an armed test window after an actual native-layer/GPU failure;the production error/lifecycle path has already run.
 * @param error Actual observed error;no errors are synthesized from frame timing.
 * @returns No value;stops the numeric observer and settles its existing host Promise without another Worker message or frame driver.
 */
function _abortMeasurement(error: Error): void {
  const reject = failMeasurement;
  if (reject === undefined) {
    return;
  }
  failMeasurement = undefined;
  finish = undefined;
  finishStartupObservation();
  reject(error);
}

/**
 * @private Close numeric recording and retain the counter boundary on this same synchronous event turn.
 * @param at Actual native-frame end or explicit manual/error stop timestamp.
 * @returns No value;copies15fixed counters once per stop,not once per frame.
 */
function _stopObservation(at: number): void {
  active = false;
  recordedEnd = at;
  stoppedCounts.set(counts);
  performance.mark(endMark, { startTime: at });
}
const native = {
  texture: GPUDevice.prototype.createTexture,
  view: GPUTexture.prototype.createView,
  group: GPUDevice.prototype.createBindGroup,
  buffer: GPUDevice.prototype.createBuffer,
  encoder: GPUDevice.prototype.createCommandEncoder,
  render: GPUCommandEncoder.prototype.beginRenderPass,
  compute: GPUCommandEncoder.prototype.beginComputePass,
  finish: GPUCommandEncoder.prototype.finish,
  submit: GPUQueue.prototype.submit,
  textureDestroy: GPUTexture.prototype.destroy,
  bufferDestroy: GPUBuffer.prototype.destroy,
  write: GPUQueue.prototype.writeBuffer,
  current: GPUCanvasContext.prototype.getCurrentTexture,
  bundleEncoder: GPUDevice.prototype.createRenderBundleEncoder,
  bundle: GPURenderBundleEncoder.prototype.finish,
};

// Diagnostic ablation only:retain the same recorder and submit clock while leaving native factories untouched.
if (gpuFactoryObservation) {
  /** Count actual native parents;descriptors and resource identities pass straight through. */
  GPUDevice.prototype.createTexture = function (this: GPUDevice, descriptor: GPUTextureDescriptor) {
    counts[0]!++;
    _attribute('texture');
    return native.texture.call(this, descriptor);
  };
  /** Count explicit native view calls;standard presentation texture attachments need no JS view wrapper. */
  GPUTexture.prototype.createView = function (this: GPUTexture, descriptor?: GPUTextureViewDescriptor) {
    counts[1]!++;
    _attribute('textureView');
    return native.view.call(this, descriptor);
  };
  /** Count actual prepared bindings;this does not substitute a cache. */
  GPUDevice.prototype.createBindGroup = function (this: GPUDevice, descriptor: GPUBindGroupDescriptor) {
    counts[2]!++;
    _attribute('bindGroup');
    return native.group.call(this, descriptor);
  };
  /** Count actual native buffer creation. */
  GPUDevice.prototype.createBuffer = function (this: GPUDevice, descriptor: GPUBufferDescriptor) {
    counts[3]!++;
    _attribute('buffer:' + (descriptor.label ?? 'unlabelled'));
    if (captureBuffers && active && phase === 'stationary' && bufferAllocations.length < 32) {
      bufferAllocations.push({
        phase,
        frame: backend.frameSubmissionSerial,
        time: performance.now(),
        geometryKind: allocatingGeometry,
        label: descriptor.label,
        size: descriptor.size,
        usage: descriptor.usage,
        stack: new Error('Native buffer allocation observation').stack,
      });
    }
    return native.buffer.call(this, descriptor);
  };
  /** One-shot encoder creation remains required by the original submission. */
  GPUDevice.prototype.createCommandEncoder = function (
    this: GPUDevice,
    descriptor?: GPUCommandEncoderDescriptor
  ) {
    counts[4]!++;
    return native.encoder.call(this, descriptor);
  };
  /** Count actual attachment/load-store work;no pass is removed or merged by this observer. */
  GPUCommandEncoder.prototype.beginRenderPass = function (
    this: GPUCommandEncoder,
    descriptor: GPURenderPassDescriptor
  ) {
    counts[5]!++;
    if (capturePassLabels && active) {
      const label = descriptor.label ?? '(unlabelled)';
      renderLabels.set(label, (renderLabels.get(label) ?? 0) + 1);
    }
    return native.render.call(this, descriptor);
  };
  /** Count actual compute passes without changing dispatch order. */
  GPUCommandEncoder.prototype.beginComputePass = function (
    this: GPUCommandEncoder,
    descriptor?: GPUComputePassDescriptor
  ) {
    counts[6]!++;
    if (capturePassLabels && active) {
      const label = descriptor?.label ?? '(unlabelled)';
      computeLabels.set(label, (computeLabels.get(label) ?? 0) + 1);
    }
    return native.compute.call(this, descriptor);
  };
  /** Count actual one-shot command buffers at finish. */
  GPUCommandEncoder.prototype.finish = function (
    this: GPUCommandEncoder,
    descriptor?: GPUCommandBufferDescriptor
  ) {
    counts[7]!++;
    return native.finish.call(this, descriptor);
  };
  /** Count native bundle recording separately from one-shot pass encoders;cached playback creates neither object. */
  GPUDevice.prototype.createRenderBundleEncoder = function (
    this: GPUDevice,
    descriptor: GPURenderBundleEncoderDescriptor
  ) {
    counts[13]!++;
    return native.bundleEncoder.call(this, descriptor);
  };
  /** A finished render bundle is reusable;this counter records actual native creation,not executeBundles calls. */
  GPURenderBundleEncoder.prototype.finish = function (
    this: GPURenderBundleEncoder,
    descriptor?: GPURenderBundleDescriptor
  ) {
    counts[14]!++;
    return native.bundle.call(this, descriptor);
  };
}
/** Measure only native submit call wall time;never wait for GPU completion. */
GPUQueue.prototype.submit = function (this: GPUQueue, buffers: Iterable<GPUCommandBuffer>) {
  const began = performance.now();
  try {
    counts[8]!++;
    native.submit.call(this, buffers);
    lastSubmitAt = began;
  } finally {
    submitCpu += performance.now() - began;
  }
};
if (gpuFactoryObservation) {
  /** Explicit destroy is not a Dawn wire UnregisterObject counter. */
  GPUTexture.prototype.destroy = function (this: GPUTexture) {
    counts[9]!++;
    return native.textureDestroy.call(this);
  };
  /** Count real parameter uploads separately from object creation. */
  GPUQueue.prototype.writeBuffer = function (
    this: GPUQueue,
    buffer: GPUBuffer,
    offset: GPUSize64,
    data: GPUAllowSharedBufferSource,
    dataOffset?: GPUSize64,
    size?: GPUSize64
  ) {
    counts[10]!++;
    return native.write.call(this, buffer, offset, data, dataOffset, size);
  };
  /** The presentation texture is supplied by the real canvas,never replayed or retained by this observer. */
  GPUCanvasContext.prototype.getCurrentTexture = function (this: GPUCanvasContext) {
    counts[11]!++;
    return native.current.call(this);
  };
  /** Record explicit buffer release without extending ownership. */
  GPUBuffer.prototype.destroy = function (this: GPUBuffer) {
    counts[12]!++;
    return native.bufferDestroy.call(this);
  };
}

const raf = scope.requestAnimationFrame.bind(scope);
const callbacks = new WeakMap<FrameRequestCallback, FrameRequestCallback>();
/** Install one wrapper per stable native callback;ordinary frames create no callback closures. */
scope.requestAnimationFrame = function (callback: FrameRequestCallback) {
  let wrapped = callbacks.get(callback);
  if (wrapped === undefined) {
    /** Observe real native delivery before the original consumer,including callbacks skipped by its render cap. */ wrapped =
      (timestamp) => {
        if (active) {
          if (rawCount < capacity) {
            raw[rawCount++] = timestamp;
          } else {
            overflow = true;
          }
        }
        callback(timestamp);
      };
    callbacks.set(callback, wrapped);
  }
  return raf(wrapped);
};

/** Record actual submitted-frame CPU and per-type native deltas in fixed numeric storage,not per-frame JS records. */
FramePipeline.prototype.render = function (timestamp) {
  const began = performance.now();
  const serial = backend.frameSubmissionSerial;
  render.call(this, timestamp);
  const ended = performance.now();
  if (!active) {
    return;
  }
  if (backend.frameSubmissionSerial !== serial) {
    if (frameCount < capacity) {
      const base = frameCount++ * columns;
      frames[base] = timestamp;
      frames[base + 1] = ended - began;
      frames[base + 2] = submitCpu - previousSubmitCpu;
      frames[base + 3] = backend.frameSubmissionSerial;
      frames[base + submitTimestampColumn] = lastSubmitAt;
      for (let index = 0; index < names.length; index++) {
        frames[base + objectOffset + index] = counts[index]! - previous[index]!;
        previous[index] = counts[index]!;
      }
      previousSubmitCpu = submitCpu;
    } else {
      overflow = true;
    }
  }
  if (ended >= until) {
    _stopObservation(ended);
    failMeasurement = undefined;
    finish?.();
    finish = undefined;
  }
};
/** Observe true GPU errors and final owners after the normal runtime destroys every consumer. */
WebGPUBackend.create = async function (...args: Parameters<typeof create>) {
  backend = await create.apply(this, args);
  backend.device.addEventListener('uncapturederror', (event) => {
    errors.push(event.error.message);
    _abortMeasurement(new Error(event.error.message));
  });
  const destroy = backend.destroy.bind(backend);
  backend.destroy = () => {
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

/** Stop observation without a frame;the actual-error path and host cleanup share one end marker.
 * @returns No value;an already settled window retains its original timestamp/marker instead of adding a duplicate.
 * Modification: Codex,2026-10-31 — preserve the exact failed-window boundary when host diagnostics stop it again.
 * Modification: Codex,2026-11-01 — freeze native totals at that same boundary;later live frames cannot change a stopped export.
 */
export function finishStartupObservation(): void {
  if (recordedEnd !== undefined) {
    return;
  }
  _stopObservation(performance.now());
}
/** Arm one finite window that finishes on an actual future native submitted frame.
 * @param durationMs Finite host-admitted measurement duration.
 * @param label Explicit stationary/moving phase identity.
 * @returns Completion after the real render path ends the window;the host owns its bounded watchdog.
 * @throws The returned Promise rejects on an actual layer/GPU error,retaining failed samples instead of timing invalid content.
 * Modification: Codex,2026-10-31 — use the existing error observation to terminate a failed native measurement immediately.
 */
export function measurePerformance(durationMs: number, label: string): Promise<void> {
  phase = label;
  attribution.clear();
  attributionTick = 0;
  renderLabels.clear();
  computeLabels.clear();
  recordedEnd = undefined;
  endMark = 'mapzeta.' + label + '.end';
  frameCount = 0;
  rawCount = 0;
  overflow = false;
  baseline.set(counts);
  previous.set(counts);
  previousSubmitCpu = submitCpu;
  start = performance.now();
  performance.mark('mapzeta.' + label + '.start', { startTime: start });
  until = start + durationMs;
  active = true;
  return new Promise((resolve, reject) => {
    finish = resolve;
    failMeasurement = reject;
  });
}
/** Export only after recording stops;allocation/serialization never occurs inside the measured window.
 * @returns Actual numeric records,native creation/destroy totals,device identity and live boundary resource diagnostics;countScope identifies live metadata versus a frozen stopped window.
 * Modification: Codex,2026-10-31 — retain the actual native-method identities and distinguish disabled counters from measured zero creation.
 * Modification: Codex,2026-11-01 — stopped exports use the retained end counters;the existing active metadata query keeps live totals at this cold export boundary only.
 */
export function exportPerformance() {
  const info = backend.adapterInfo;
  const resources = (runtime as unknown as { _resources: ResourceClient })._resources;
  const counterSnapshot = recordedEnd === undefined ? counts : stoppedCounts;
  return {
    phase,
    start,
    recordedEnd,
    countScope: recordedEnd === undefined ? 'live' : 'stopped',
    gpuFactoryObservation,
    nativeFactoryIdentity: {
      texture: GPUDevice.prototype.createTexture === native.texture,
      view: GPUTexture.prototype.createView === native.view,
      bindGroup: GPUDevice.prototype.createBindGroup === native.group,
      buffer: GPUDevice.prototype.createBuffer === native.buffer,
      encoder: GPUDevice.prototype.createCommandEncoder === native.encoder,
      render: GPUCommandEncoder.prototype.beginRenderPass === native.render,
      compute: GPUCommandEncoder.prototype.beginComputePass === native.compute,
      finish: GPUCommandEncoder.prototype.finish === native.finish,
      textureDestroy: GPUTexture.prototype.destroy === native.textureDestroy,
      writeBuffer: GPUQueue.prototype.writeBuffer === native.write,
      current: GPUCanvasContext.prototype.getCurrentTexture === native.current,
      bufferDestroy: GPUBuffer.prototype.destroy === native.bufferDestroy,
      submit: GPUQueue.prototype.submit === native.submit,
    },
    objectOffset,
    submitTimestampColumn,
    observerNumericBytes:
      frames.byteLength +
      raw.byteLength +
      counts.byteLength +
      previous.byteLength +
      baseline.byteLength +
      stoppedCounts.byteLength,
    bufferAllocations: [...bufferAllocations],
    allocationAttribution:
      attributionEvery === 0
        ? undefined
        : {
            sampleEvery: attributionEvery,
            estimatedCalls: [...attribution]
              .sort((a, b) => b[1] - a[1])
              .map(([caller, calls]) => ({ caller, calls })),
          },
    stopped: performance.now(),
    frameCount,
    rawCount,
    overflow,
    columns,
    names,
    frames: Array.from(frames.subarray(0, frameCount * columns)),
    raw: Array.from(raw.subarray(0, rawCount)),
    counts: Array.from(counterSnapshot, (value, index) => value - baseline[index]!),
    adapter: {
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
    },
    resources: {
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      registry: backend.resources.resourceCount,
      requests: resources.diagnostics.pending,
    },
    resourceDiagnostics: resources.diagnostics,
    firstFailureBudget,
    layerFailures: [...layerFailures],
    pressureRecoveryCount,
    pressureRecoveries: [...pressureRecoveries],
    pressureRecoveryOverflow: pressureRecoveryCount > pressureRecoveries.length,
    errors: [...errors],
  };
}
/** Enable a separate finite allocation-stack diagnostic;normal performance windows leave this false. */
export function observeBufferAllocations(enabled: boolean): void {
  captureBuffers = enabled;
  bufferAllocations.length = 0;
}
/** Enable sampled caller attribution for later armed windows;each window export reports its own totals.
 * @param sampleEvery Positive integer;one stack per this many native factory calls, or 0 to disable.
 */
export function observeAllocationAttribution(sampleEvery: number): void {
  attributionEvery = sampleEvery;
  attributionTick = 0;
  attribution.clear();
}
/**
 * @param enabled Explicit short object-audit choice;label maps are off in ordinary timing runs.
 */
export function observePassLabels(enabled: boolean): void {
  capturePassLabels = enabled;
  renderLabels.clear();
  computeLabels.clear();
}
/**
 * @returns Stopped-window labels and cold-only bundle-cache statistics;no snapshot is created inside a frame.
 */
export function exportPassAudit() {
  return {
    render: [...renderLabels],
    compute: [...computeLabels],
    bundleCache: backend.renderBundles.getStats(),
  };
}
/** Read actual outstanding preparation only at readiness boundaries;visible tilesLoaded alone does not settle cancellation/fill tails.
 * @returns Actual Resource operations and asynchronous fill preparations,without submitting a frame.
 */
export function inspectPreparation() {
  const owners = runtime as unknown as { _resources: ResourceClient; _globe: GlobeSurface | undefined };
  return {
    pending: owners._resources.diagnostics.pending,
    fillingTiles: owners._globe?.fillingTileCount ?? 0,
  };
}
/** Read actual array/color ownership once at a diagnostic boundary,never in a measured frame or readiness poll.
 * @returns Pool bank/free-layer statistics,source/color users and material owner counts;no GPU objects are created or released.
 * @throws Actual access failure if the diagnostic is called before the ordinary imagery owner exists.
 */
// Modification: Codex,2026-10-31 — add per-bank and published-versus-backup reader roles only at the existing explicit observation boundaries.
export function inspectImageryBudget() {
  interface Variant {
    users: number;
    state: string;
    receipt: ImageryArraySource | undefined;
  }
  interface Image {
    native: Variant | undefined;
    geographic: Variant | undefined;
    linearNative: Variant | undefined;
    linearGeographic: Variant | undefined;
    bytes: number;
    jobs: number;
    closed: boolean;
  }
  interface Batch {
    sources: readonly ImageryArraySource[];
  }
  interface State {
    published: boolean;
    batches: readonly Batch[];
    selectedColor: { format: string } | undefined;
    colors: Map<unknown, { batches: readonly Batch[] }>;
  }
  interface Bank {
    id: number;
    key: string;
    format: string;
    layers: number;
    free: number[];
  }
  interface Residency {
    bank: Bank;
    state: string;
  }
  interface Pool {
    statistics: Record<string, number> & { residentLayers: number };
    _banks: Bank[];
    sourceCount: number;
    getResidency(source: ImageryArraySource): Residency | undefined;
  }
  interface Owner {
    _pool: Pool;
    _textures: { _images: Set<Image>; _idle: Set<Image>; _idleBytes: number };
    _program: {
      _states: Map<unknown, State>;
      _colors: Map<{ format: string }, unknown>;
      compositeStatistics: Record<string, unknown>;
      compositeTargetStatistics: Record<string, unknown>;
    };
    _tiles: Map<unknown, { active: boolean; current: unknown }>;
  }
  const owner = (runtime as unknown as { _imagery: Owner })._imagery;
  const pool = owner._pool;
  const textures = owner._textures;
  const categories = new Map<string, { banks: number; layers: number; free: number }>();
  for (const bank of pool._banks) {
    let row = categories.get(bank.key);
    if (row === undefined) {
      row = { banks: 0, layers: 0, free: 0 };
      categories.set(bank.key, row);
    }
    row.banks++;
    row.layers += bank.layers;
    row.free += bank.free.length;
  }
  let rawReady = 0;
  let linearReady = 0;
  let rawUsers = 0;
  let linearUsers = 0;
  let rawReceipts = 0;
  let linearReceipts = 0;
  let imageBytes = 0;
  let jobs = 0;
  for (const image of textures._images) {
    imageBytes += image.bytes;
    jobs += image.jobs;
    for (const variant of [image.native, image.geographic]) {
      if (variant !== undefined) {
        rawUsers += variant.users;
        if (variant.state === 'ready') {
          rawReady++;
        }
        if (variant.receipt !== undefined) {
          rawReceipts++;
        }
      }
    }
    for (const variant of [image.linearNative, image.linearGeographic]) {
      if (variant !== undefined) {
        linearUsers += variant.users;
        if (variant.state === 'ready') {
          linearReady++;
        }
        if (variant.receipt !== undefined) {
          linearReceipts++;
        }
      }
    }
  }
  let states = 0;
  let published = 0;
  let rawBatches = 0;
  let derivedBatches = 0;
  let rawSelected = 0;
  let linearSelected = 0;
  for (const state of owner._program._states.values()) {
    states++;
    if (state.published) {
      published++;
    }
    rawBatches += state.batches.length;
    for (const color of state.colors.values()) {
      derivedBatches += color.batches.length;
    }
    if (state.selectedColor?.format === 'physical' || state.selectedColor?.format === 'unreal') {
      linearSelected++;
    } else {
      rawSelected++;
    }
  }
  // Pending publications stay protected. Only complete current records of inactive tiles are classified as cache-only candidates.
  const cachedTokens = new Set<unknown>();
  const activeSources = new Set<ImageryArraySource>();
  const cachedSources = new Set<ImageryArraySource>();
  let activeTiles = 0;
  let inactiveTiles = 0;
  for (const tile of owner._tiles.values()) {
    if (tile.active) {
      activeTiles++;
    } else {
      inactiveTiles++;
      if (tile.current !== undefined) {
        cachedTokens.add(tile.current);
      }
    }
  }
  for (const [token, state] of owner._program._states) {
    const target = cachedTokens.has(token) ? cachedSources : activeSources;
    for (const batch of state.batches) {
      for (const source of batch.sources) {
        target.add(source);
      }
    }
    for (const color of state.colors.values()) {
      for (const batch of color.batches) {
        for (const source of batch.sources) {
          target.add(source);
        }
      }
    }
  }
  let activeLayers = 0;
  let exclusiveCachedLayers = 0;
  for (const source of activeSources) {
    if (pool.getResidency(source) !== undefined) {
      activeLayers++;
    }
  }
  for (const source of cachedSources) {
    if (!activeSources.has(source) && pool.getResidency(source) !== undefined) {
      exclusiveCachedLayers++;
    }
  }
  // Explicit stopped/first-failure observation only. These sets never enter production preparation or any measured frame.
  const sampledSources = new Set<ImageryArraySource>();
  const backupRawSources = new Set<ImageryArraySource>();
  const preparingRawSources = new Set<ImageryArraySource>();
  const pendingDerivedSources = new Set<ImageryArraySource>();
  let publishedRaw = 0;
  let publishedLinear = 0;
  for (const state of owner._program._states.values()) {
    const linear = state.selectedColor?.format === 'physical' || state.selectedColor?.format === 'unreal';
    if (state.published) {
      const selected = linear ? state.colors.get(state.selectedColor)!.batches : state.batches;
      for (const batch of selected) {
        for (const source of batch.sources) {
          sampledSources.add(source);
        }
      }
      if (linear) {
        publishedLinear++;
        for (const batch of state.batches) {
          for (const source of batch.sources) {
            backupRawSources.add(source);
          }
        }
      } else {
        publishedRaw++;
      }
    } else {
      for (const batch of state.batches) {
        for (const source of batch.sources) {
          preparingRawSources.add(source);
        }
      }
    }
    for (const [color, variant] of state.colors) {
      if (!state.published || color !== state.selectedColor) {
        for (const batch of variant.batches) {
          for (const source of batch.sources) {
            pendingDerivedSources.add(source);
          }
        }
      }
    }
  }
  const banks = pool._banks.map((bank) => ({
    id: bank.id,
    key: bank.key,
    format: bank.format,
    layers: bank.layers,
    free: bank.free.length,
    sampled: 0,
    rawBackupOnly: 0,
    preparingRaw: 0,
    pendingDerived: 0,
  }));
  const byBank = new Map(banks.map((bank) => [bank.id, bank]));
  let sampledLayers = 0;
  let rawBackupOnlyLayers = 0;
  let preparingRawLayers = 0;
  let pendingDerivedLayers = 0;
  for (const source of sampledSources) {
    const residency = pool.getResidency(source);
    if (residency !== undefined) {
      sampledLayers++;
      byBank.get(residency.bank.id)!.sampled++;
    }
  }
  for (const source of backupRawSources) {
    if (!sampledSources.has(source) && !preparingRawSources.has(source)) {
      const residency = pool.getResidency(source);
      if (residency !== undefined) {
        rawBackupOnlyLayers++;
        byBank.get(residency.bank.id)!.rawBackupOnly++;
      }
    }
  }
  for (const source of preparingRawSources) {
    const residency = pool.getResidency(source);
    if (residency !== undefined) {
      preparingRawLayers++;
      byBank.get(residency.bank.id)!.preparingRaw++;
    }
  }
  for (const source of pendingDerivedSources) {
    const residency = pool.getResidency(source);
    if (residency !== undefined) {
      pendingDerivedLayers++;
      byBank.get(residency.bank.id)!.pendingDerived++;
    }
  }
  const preparedRawColorRecords = [...owner._program._colors.keys()].filter(
    (color) => color.format !== 'physical' && color.format !== 'unreal'
  ).length;
  return {
    pool: {
      ...pool.statistics,
      sources: pool.sourceCount,
      categories: [...categories].map(([key, value]) => ({ key, ...value })),
      banks,
    },
    textures: {
      images: textures._images.size,
      idleImages: textures._idle.size,
      idleBytes: textures._idleBytes,
      imageBytes,
      jobs,
      rawReady,
      linearReady,
      rawUsers,
      linearUsers,
      rawReceipts,
      linearReceipts,
    },
    materials: {
      states,
      published,
      rawBatches,
      derivedBatches,
      rawSelected,
      linearSelected,
      publishedRaw,
      publishedLinear,
      preparedRawColorRecords,
    },
    readerRoles: {
      sampledLayers,
      rawBackupOnlyLayers,
      preparingRawLayers,
      pendingDerivedLayers,
      note: 'Unique within each role;roles may overlap except rawBackupOnly,which excludes sampled and preparingRaw.Other pending raw-profile readers are reported separately.',
    },
    roles: {
      activeTiles,
      inactiveTiles,
      activeLayers,
      exclusiveCachedLayers,
      unretainedLayers: pool.statistics.residentLayers - activeLayers - exclusiveCachedLayers,
    },
    composite: { ...owner._program.compositeStatistics, targets: owner._program.compositeTargetStatistics },
    resources: (runtime as unknown as { _resources: ResourceClient })._resources.diagnostics,
  };
}
/** Preserve the complete production protocol and original native runtime. */
scope.onmessage = (event) => {
  void runtime.handleMessage(event.data);
};
