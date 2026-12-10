import * as workload from '../imageryGpuWorkload/sceneWorker.js';
import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import {
  ImageryTextureArrayPool,
  type ImageryArraySource,
  type ImageryArrayResidency,
} from '../../../src/render/globe/imagery/ImageryTextureArrayPool.js';
import type { ImagerySurfaceImage } from '../../../src/render/globe/imagery/ImagerySurfaceDraw.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';

export { inspectPreparation, measure } from '../imageryGpuWorkload/sceneWorker.js';

interface Bank {
  id: number;
  key: string;
  layers: number;
  free: number[];
  format: GPUTextureFormat;
}
interface Source {
  receipt: ImageryArraySource;
  key: string;
  residency: ImageryArrayResidency | undefined;
}
interface PoolAccess {
  _reserve(source: Source, preferred: readonly Bank[]): ImageryArrayResidency | undefined;
  _sources: Map<ImageryArraySource, Source>;
  _banks: Bank[];
}
interface Variant {
  linear: boolean;
  reproject: boolean;
  image: { x: number; y: number; level: number; group: object };
}
interface Material {
  published: boolean;
  commands: IndexedDraw[];
  inputs: readonly ImagerySurfaceImage[];
  batches: { sources: ImageryArraySource[] }[];
  command: IndexedDraw;
}
interface Owner {
  _globe: { _commands: IndexedDraw[] };
  _imagery: {
    _pool: ImageryTextureArrayPool;
    _textures: { _receipts: Map<ImageryArraySource, Variant> };
    _program: { _states: Map<unknown, Material> };
  };
}
interface SourceFact {
  id: number;
  width: number;
  height: number;
  mips: number;
  format: GPUTextureFormat;
  category: string;
  group?: number;
  x?: number;
  y?: number;
  level?: number;
  linear?: boolean;
  reproject?: boolean;
}
type Event =
  | {
      kind: 'reserve';
      source: number;
      bank: number;
      layer: number;
      freeAfter: number;
      preferred: number[];
      createdBank: boolean;
    }
  | { kind: 'release'; source: number; bank: number; layer: number }
  | { kind: 'pressure'; released: number; sources: number[] }
  | { kind: 'phase'; label: string };

const poolPrototype = ImageryTextureArrayPool.prototype as unknown as PoolAccess;
const reserve = poolPrototype._reserve;
const releaseSource = ImageryTextureArrayPool.prototype.releaseSource;
const releaseUnused = ImageryTextureArrayPool.prototype.releaseUnusedResidencies;
const handle = SceneWorkerRuntime.prototype.handleMessage;
const identities = new WeakMap<object, number>();
const sources = new Map<number, SourceFact>();
const events: Event[] = [];
let nextIdentity = 1;
let owner: Owner;
let recording = true;
let overflow = false;
let missingMetadata = 0;
let restored = false;
const maximumEvents = 16384;
const maximumSources = 8192;

/**
 * @private Assign one diagnostic identity at cold resource/snapshot boundaries.
 * @param value Actual owned object.
 * @returns Stable numeric identity.
 */
function _identity(value: object): number {
  let id = identities.get(value);
  if (id === undefined) {
    id = nextIdentity++;
    identities.set(value, id);
  }
  return id;
}

/**
 * @private Capture actual loader coordinates once;missing metadata is evidence failure,never a fabricated default.
 * @param receipt Real pool source.
 * @param category Captured production storage/sampler category.
 * @returns Stable source identity. Storage is bounded and overflow disables observation only.
 */
function _source(receipt: ImageryArraySource, category: string): number {
  const id = _identity(receipt);
  if (sources.has(id)) {
    return id;
  }
  if (sources.size === maximumSources) {
    overflow = true;
    recording = false;
    return id;
  }
  const variant = owner._imagery._textures._receipts.get(receipt);
  const fact: SourceFact = {
    id,
    width: receipt.width,
    height: receipt.height,
    mips: receipt.mipLevelCount,
    format: receipt.format,
    category,
  };
  if (variant === undefined) {
    missingMetadata++;
  } else {
    fact.group = _identity(variant.image.group);
    fact.x = variant.image.x;
    fact.y = variant.image.y;
    fact.level = variant.image.level;
    fact.linear = variant.linear;
    fact.reproject = variant.reproject;
  }
  sources.set(id, fact);
  return id;
}

/**
 * @private Append one bounded cold event;exhaustion never changes product control flow.
 * @param event Real observed transition.
 * @returns No value.
 */
function _record(event: Event): void {
  if (events.length === maximumEvents) {
    overflow = true;
    recording = false;
    return;
  }
  events.push(event);
}

/** Capture the actual runtime on its first command,then immediately remove this non-frame hook. */
SceneWorkerRuntime.prototype.handleMessage = function (message: Parameters<typeof handle>[0]) {
  owner = this as unknown as Owner;
  SceneWorkerRuntime.prototype.handleMessage = handle;
  return handle.call(this, message);
};

/** Observe actual reservation after the original allocator succeeds;all bank choices remain production choices. */
poolPrototype._reserve = function (source: Source, preferred: readonly Bank[]) {
  const bankCount = this._banks.length;
  const result = reserve.call(this, source, preferred);
  if (recording && result !== undefined) {
    const bank = result.bank as unknown as Bank;
    _record({
      kind: 'reserve',
      source: _source(source.receipt, source.key),
      bank: bank.id,
      layer: result.layer,
      freeAfter: bank.free.length,
      preferred: preferred.map((item) => item.id),
      createdBank: this._banks.length !== bankCount,
    });
  }
  return result;
};

/** Preserve actual source retirement and record only the layer it really owned. */
ImageryTextureArrayPool.prototype.releaseSource = function (receipt: ImageryArraySource) {
  const residency = this.getResidency(receipt);
  const result = releaseSource.call(this, receipt);
  if (recording && result && residency !== undefined) {
    _record({ kind: 'release', source: _identity(receipt), bank: residency.bank.id, layer: residency.layer });
  }
  return result;
};

/** Pressure reclaim is an explicit cold boundary;identify exactly which existing residencies it invalidated. */
ImageryTextureArrayPool.prototype.releaseUnusedResidencies = function () {
  if (!recording) {
    return releaseUnused.call(this);
  }
  const prior: ImageryArrayResidency[] = [];
  for (const source of (this as unknown as PoolAccess)._sources.values()) {
    if (source.residency !== undefined) {
      prior.push(source.residency);
    }
  }
  const result = releaseUnused.call(this);
  const released: number[] = [];
  for (const residency of prior) {
    if (residency.released) {
      released.push(_identity(residency.source));
    }
  }
  _record({ kind: 'pressure', released: result, sources: released });
  return result;
};

/** Pause cold allocation recording before the timestamp window;rendering remains fully active.
 * @returns Bounded observation counters,not frame performance.
 */
export function pauseAllocationRecording() {
  recording = false;
  return { events: events.length, sources: sources.size, overflow, missingMetadata };
}

/** Resume only for the next explicit camera/configuration boundary.
 * @param label Frozen phase name.
 * @returns No value.
 * @throws Error after diagnostic restoration.
 */
export function resumeAllocationRecording(label: string): void {
  if (restored) {
    throw new Error('Allocation diagnostic is already restored');
  }
  recording = !overflow;
  if (recording) {
    _record({ kind: 'phase', label });
  }
}

/** Capture real bank addresses and ordered material partitions without altering the sources or scheduler.
 * @returns Active/cached material records,real bank/free state,source metadata and observation validity.
 * Modification: Codex,2026-11-02 — presentation color records are valid raw readers;the host already verifies disabled HDR/lighting,so do not reject their identity.
 * @throws Actual ownership/access failure at this explicit cold boundary.
 */
export function inspectResidencyState() {
  const imagery = owner._imagery;
  const pool = imagery._pool;
  const selected = new Set(owner._globe._commands);
  const materials = [];
  let activeAssociations = 0;
  let activeBatches = 0;
  let invalidActiveSources = 0;
  for (const state of imagery._program._states.values()) {
    if (!state.published) {
      continue;
    }
    const active = state.commands.some((command) => selected.has(command));
    const batches = state.batches.map((batch) =>
      batch.sources.map((receipt) => {
        const source = (pool as unknown as PoolAccess)._sources.get(receipt);
        const residency = pool.getResidency(receipt);
        const id = source === undefined ? _identity(receipt) : _source(receipt, source.key);
        if (active && (residency === undefined || residency.released || residency.state !== 'ready')) {
          invalidActiveSources++;
        }
        return {
          source: id,
          bank: residency?.bank.id,
          layer: residency?.layer,
          state: residency?.state,
          released: residency?.released,
        };
      })
    );
    if (active) {
      activeAssociations += state.inputs.length;
      activeBatches += batches.length;
    }
    materials.push({
      active,
      positions: _identity(state.command.positions),
      indices: _identity(state.command.indices),
      indexCount: state.command.indexCount,
      commands: state.commands.length,
      images: state.inputs.map((image) => ({
        source: _identity(image.source),
        layer: image.layerId,
        alpha: image.alpha,
        mercator: image.mapping.useWebMercatorT,
        rectangle: Array.from(image.mapping.textureCoordinateRectangle),
        transform: Array.from(image.mapping.translationAndScale),
      })),
      batches,
    });
  }
  return {
    scope: 'Cold snapshot;material order and bank addresses are actual production state',
    pool: { ...pool.statistics },
    banks: (pool as unknown as PoolAccess)._banks.map((bank) => ({
      id: bank.id,
      category: bank.key,
      layers: bank.layers,
      free: bank.free.length,
    })),
    activeMaterials: materials.filter((row) => row.active).length,
    activeAssociations,
    activeBatches,
    invalidActiveSources,
    materials,
    sources: [...sources.values()],
    events: events.length,
    overflow,
    missingMetadata,
  };
}

/** Export the bounded original event stream at an explicit observation boundary.
 * @returns Recorded transitions and validity counters;recording must be paused.
 * @throws Error for an active recorder.
 */
export function exportAllocationEvents() {
  if (recording) {
    throw new Error('Pause recording before exporting');
  }
  return { maximumEvents, maximumSources, events, sources: [...sources.values()], overflow, missingMetadata };
}

/** Restore test hooks before ordinary Viewer destruction;the base probe still reports real final ledgers.
 * @returns Original GPU diagnostic settlement and allocation counters.
 * @throws Actual base diagnostic settlement failure;no product error is suppressed.
 */
export function finishAllocationDiagnostics() {
  recording = false;
  poolPrototype._reserve = reserve;
  ImageryTextureArrayPool.prototype.releaseSource = releaseSource;
  ImageryTextureArrayPool.prototype.releaseUnusedResidencies = releaseUnused;
  SceneWorkerRuntime.prototype.handleMessage = handle;
  restored = true;
  return {
    allocation: { events: events.length, sources: sources.size, overflow, missingMetadata },
    native: workload.finishDiagnostics(),
  };
}
