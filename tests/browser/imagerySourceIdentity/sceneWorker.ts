import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { FramePipeline } from '../../../src/render/pipeline/FramePipeline.js';
import type { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';
import type {
  ImagerySurfaceImage,
  PreparedImagerySurface,
  PreparedImageryColor,
} from '../../../src/render/globe/imagery/ImagerySurfaceDraw.js';
import type { ImageryArraySource } from '../../../src/render/globe/imagery/ImageryTextureArrayPool.js';
import type { EllipsoidSurfaceTile } from '../../../src/render/features/globe/EllipsoidSurfaceTile.js';
import {
  GpuTextureFingerprint,
  type FingerprintRequest,
  type FingerprintResult,
} from './GpuTextureFingerprint.js';
import { NativeDrawFacts, type NativeDrawFact, type NativeFrameFacts } from './NativeDrawFacts.js';

interface MaterialState {
  published: boolean;
  selectedColor: PreparedImageryColor | undefined;
  commands: IndexedDraw[];
  inputs: readonly ImagerySurfaceImage[];
  coordinates: GPUBuffer;
  command: Pick<IndexedDraw, 'positions' | 'indices' | 'indexCount'>;
  values: { mvp: Float64Array };
  batches: { sources: ImageryArraySource[] }[];
}
interface TileSelection {
  data: EllipsoidSurfaceTile;
  current: PreparedImagerySurface | undefined;
  active: boolean;
}
interface SourceVariant {
  reproject: boolean;
  linear: boolean;
  image: { key: string; group: { key: string }; request: { request: { url: string } } | undefined };
}
interface Owners {
  _globe: { _commands: IndexedDraw[]; fillingTileCount: number };
  _resources: ResourceClient;
  _imagery: {
    _tiles: Map<unknown, TileSelection>;
    _program: { _states: Map<PreparedImagerySurface, MaterialState> };
    _textures: { _receipts: Map<ImageryArraySource, SourceVariant> };
    _pool: { _sources: Map<ImageryArraySource, { texture: GPUTexture }> };
  };
}
interface UniformAddress {
  key: string;
  buffer: GPUBuffer;
  offset: number;
  byteLength: 144 | 12320;
}
interface Stage {
  selection: TileSelection;
  state: MaterialState;
  current: PreparedImagerySurface;
  frame: NativeFrameFacts;
  draws: NativeDrawFact[];
  uniformAddresses: UniformAddress[];
  uniforms: Map<string, Uint8Array<ArrayBuffer>>;
  materials: { draw: number; uniformKey: string }[];
  queue: FingerprintRequest[][];
  phase: 'uniforms' | 'textures' | 'done';
  readBytes: number;
  chunks: number;
  mvp: number[];
  metadata: Record<string, unknown>;
}
const scope = self as unknown as DedicatedWorkerGlobalScope;
const runtime = new SceneWorkerRuntime(scope);
const facts = new NativeDrawFacts();
const create = WebGPUBackend.create;
const render = FramePipeline.prototype.render;
const nativeQueueSubmit = GPUQueue.prototype.submit;
const nativeQueueCompletion = GPUQueue.prototype.onSubmittedWorkDone;
const errors: string[] = [];
let backend: WebGPUBackend;
let probe: GpuTextureFingerprint;
let stage: Stage | undefined;
let closed = false;

/** Keep one real Scene GPU owner;the probe only borrows its existing frame encoder and submit boundary. */
WebGPUBackend.create = async function (...args: Parameters<typeof create>) {
  backend = await create.apply(this, args);
  try {
    probe = await GpuTextureFingerprint.create(backend, {
      maximumBatchBytes: 8 * 1024 * 1024,
      maximumDispatches: 256,
    });
  } catch (error) {
    facts.destroy();
    backend.destroy();
    throw error;
  }
  backend.setFrameInspection(probe);
  backend.device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const destroy = backend.destroy.bind(backend);
  /** Retire the test child before the normal Backend and report only after all normal feature owners have closed. */
  backend.destroy = () => {
    _finish();
    destroy();
    const resources = (runtime as unknown as Owners)._resources;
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

/** Observe a single armed real frame;all ordinary frames retain the original Scene pipeline and Worker rAF. */
FramePipeline.prototype.render = function (timestamp: number) {
  if (!facts.pending) {
    render.call(this, timestamp);
    return;
  }
  const before = backend.frameSubmissionSerial;
  facts.beginFrame();
  try {
    render.call(this, timestamp);
    facts.endFrame(before, backend.frameSubmissionSerial);
  } catch (error) {
    facts.endFrame(before, backend.frameSubmissionSerial, error);
    throw error;
  }
};

/** Read preparation at existing readiness boundaries;never poll GPU resources or issue a frame here. */
export function inspectPreparation() {
  const owner = runtime as unknown as Owners;
  return { pending: owner._resources.diagnostics.pending, fillingTiles: owner._globe.fillingTileCount };
}

/** Arm one actual native execution and freeze a selected tile's diagnostic scope.
 * @param tileKey Absent initially:select maximum current batch count,ties numeric level/x/y. Restore locks the same key.
 * @returns Native draw identities,desired-versus-actual binding comparisons and the selected tile;GPU byte chunks follow explicitly.
 * @throws Missing actual recording,unsupported scope or an actual changed/failed Scene frame;no CPU binding fallback.
 */
export async function beginStage(tileKey?: string) {
  if (closed || stage !== undefined) {
    throw new Error('GPU source capture is closed or already active');
  }
  const frame = await facts.arm();
  const owner = runtime as unknown as Owners;
  const selected = new Set(owner._globe._commands);
  const candidates: { selection: TileSelection; state: MaterialState; key: string }[] = [];
  if (frame.after !== frame.before + 1) {
    throw new Error('Armed native frame was not accepted exactly once');
  }
  for (const selection of owner._imagery._tiles.values()) {
    const current = selection.current;
    if (!selection.active || current === undefined) {
      continue;
    }
    const state = owner._imagery._program._states.get(current);
    if (state === undefined || !state.published || !state.commands.some((command) => selected.has(command))) {
      continue;
    }
    const tile = selection.data.tile;
    candidates.push({ selection, state, key: tile.level + '/' + tile.x + '/' + tile.y });
  }
  candidates.sort(
    (a, b) =>
      b.state.batches.length - a.state.batches.length ||
      a.selection.data.tile.level - b.selection.data.tile.level ||
      a.selection.data.tile.x - b.selection.data.tile.x ||
      a.selection.data.tile.y - b.selection.data.tile.y
  );
  const chosen =
    tileKey === undefined ? candidates[0] : candidates.find((candidate) => candidate.key === tileKey);
  if (chosen === undefined) {
    throw new Error('Locked selected tile is not present in actual submitted scene');
  }
  const { selection, state } = chosen;
  const color = state.selectedColor;
  // Explicit diagnostic boundary: raw FP16 storage has no input gamma,
  // physical lighting or UE decoding. Those distinct inputs stay unsupported.
  if (
    color !== undefined &&
    (color.format !== 'hdr' || color.profile !== undefined || color.lighting !== undefined)
  ) {
    throw new Error('This source diagnostic requires raw compatibility imagery');
  }
  const draws = frame.draws.filter(
    (draw) =>
      draw.vertices[0]?.buffer === state.command.positions && draw.indices?.buffer === state.command.indices
  );
  const actual = draws.map(_describeDraw);
  const desired = state.commands.map(_describeDesired);
  const metadata: Record<string, unknown> = {
    tileKey: chosen.key,
    selectionRule: 'max current batch count;numeric level/x/y ties;restore locks original key',
    frame: {
      before: frame.before,
      after: frame.after,
      bundleCalls: frame.bundleCalls,
      directDraws: frame.directDraws,
      totalDraws: frame.draws.length,
    },
    geometry: {
      positions: facts.identity(state.command.positions),
      indices: facts.identity(state.command.indices),
      indexCount: state.command.indexCount,
      coordinates: facts.identity(state.coordinates),
      gpuGeometryBytesRead: false,
    },
    mvp: Array.from(state.values.mvp),
    actual,
    desired,
    bindingMatches: [],
    sources: [],
    samples: [],
    materialFacts: [],
    textureRequests: [],
    errors: [...errors],
  };
  stage = {
    selection,
    state,
    current: selection.current!,
    frame,
    draws,
    uniformAddresses: [],
    uniforms: new Map(),
    materials: [],
    queue: [],
    phase: 'uniforms',
    readBytes: 0,
    chunks: 0,
    mvp: Array.from(state.values.mvp),
    metadata,
  };
  // Retain observed mismatches in exportable metadata before any strict scope assertion can fail.
  const imagery = draws.filter((draw) => draw.vertices[1]?.buffer !== undefined);
  const base = draws.filter((draw) => draw.vertices[1]?.buffer === undefined);
  metadata.bindingMatches = imagery.map((draw, index) => ({
    draw: index,
    matches: index < desired.length && _sameDesired(draw, state.commands[index]!),
  }));
  metadata.actualImageryDraws = imagery.length;
  metadata.actualBaseDraws = base.length;
  if (base.length !== 1 || imagery.length !== state.commands.length) {
    throw new Error(
      'Actual native tile draw count differs from desired publication;facts retained,do not infer missing input addresses'
    );
  }
  const requests: FingerprintRequest[] = [];
  const spatialAddresses: { draw: number; role: string; key: string }[] = [];
  metadata.spatialAddresses = spatialAddresses;
  for (const [index, draw] of draws.entries()) {
    const spatial = _uniform(draw, 0, 0, 144);
    _admitUniform(spatial, requests);
    spatialAddresses.push({
      draw: index,
      role: draw.vertices[1]?.buffer === undefined ? 'base' : 'imagery',
      key: spatial.key,
    });
    if (draw.vertices[1]?.buffer !== undefined) {
      const material = _uniform(draw, 2, 4, 12320);
      _admitUniform(material, requests);
      stage.materials.push({ draw: index, uniformKey: material.key });
    }
  }
  metadata.uniformAddresses = stage.uniformAddresses.map((address) => ({
    key: address.key,
    buffer: facts.identity(address.buffer),
    offset: address.offset,
    byteLength: address.byteLength,
  }));
  stage.queue = _chunks(requests);
  return metadata;
}

/** Capture one bounded chunk through the actual same-encoder probe,then detach its bytes for host evidence.
 * @returns Either a base64 byte chunk with exact spans or terminal stage metadata. All underlying GPU objects stay in this Worker.
 * @throws GPU readback/address/capacity failure. Already returned chunks remain independently persisted by the host.
 */
export async function nextChunk() {
  const current = stage;
  if (current === undefined) {
    throw new Error('No active selected tile capture');
  }
  if (current.queue.length === 0 && current.phase === 'uniforms') {
    _prepareTextures(current);
    current.phase = 'textures';
  }
  if (current.queue.length === 0) {
    current.phase = 'done';
    return {
      done: true,
      metadata: current.metadata,
      statistics: probe.statistics,
      readBytes: current.readBytes,
      chunks: current.chunks,
    };
  }
  const requests = current.queue.shift()!;
  if (current.readBytes + requests.reduce((sum, request) => sum + _bytes(request), 0) > 64 * 1024 * 1024) {
    throw new RangeError('Selected tile fingerprint exceeds the frozen64MiB stage limit');
  }
  const results = await probe.capture(requests);
  current.chunks++;
  if (current.phase === 'uniforms') {
    for (const result of results) {
      current.uniforms.set(result.key, result.data);
    }
  }
  const result = _pack(results);
  current.readBytes += result.bytes;
  return { done: false, phase: current.phase, chunk: current.chunks, ...result };
}

/** Export the actual partial record after a failed diagnostic boundary,without new GPU work. */
export function inspectStage() {
  return stage === undefined
    ? undefined
    : {
        metadata: stage.metadata,
        phase: stage.phase,
        readBytes: stage.readBytes,
        chunks: stage.chunks,
        statistics: probe.statistics,
      };
}
/** Close an explicitly completed stage and release every borrowed frame/source reference before layer visibility changes.
 * @returns Stable-publication/CPU-mvp result,not a claim that every vertex/index GPU byte was read.
 * @throws Scope changed during asynchronous readback,or chunks were not completed.
 */
export function endStage() {
  const current = stage;
  if (current === undefined || current.phase !== 'done') {
    throw new Error('Cannot close an incomplete selected tile capture');
  }
  const stable =
    current.selection.current === current.current &&
    current.state.values.mvp.every((value, index) => value === current.mvp[index]);
  const result = {
    stable,
    readBytes: current.readBytes,
    chunks: current.chunks,
    serial: backend.frameSubmissionSerial,
  };
  stage = undefined;
  if (!stable) {
    throw new Error('Selected publication or CPU view changed during native capture');
  }
  return result;
}

/** Restore all test hooks and retire the fixed probe before normal Viewer disposal. */
export function finishDiagnostics() {
  const result = {
    serial: backend.frameSubmissionSerial,
    statistics: probe.statistics,
    queueSubmitUnchanged: GPUQueue.prototype.submit === nativeQueueSubmit,
    queueCompletionUnchanged: GPUQueue.prototype.onSubmittedWorkDone === nativeQueueCompletion,
    errors: [...errors],
  };
  _finish();
  return result;
}
/** Export all actually selected publications at a cold functional boundary.
 * @returns Desired ordered logical inputs and actual retained geometry/native source identities,not whole-scene GPU texel proof.
 * @throws A source owner changed/retired or the frozen20000association metadata bound is exceeded.
 */
export function inspectWholeScene() {
  const owner = runtime as unknown as Owners;
  const commands = new Set(owner._globe._commands);
  const tiles = [];
  let associations = 0;
  const sources = new Map<ImageryArraySource, ReturnType<typeof _source>>();
  for (const selection of owner._imagery._tiles.values()) {
    const current = selection.current;
    if (current === undefined || !selection.active) {
      continue;
    }
    const state = owner._imagery._program._states.get(current);
    if (state === undefined || !state.published || !state.commands.some((command) => commands.has(command))) {
      continue;
    }
    associations += state.inputs.length;
    if (associations > 20000) {
      throw new RangeError('Whole-scene diagnostic metadata exceeds frozen association capacity');
    }
    const address = selection.data.tile;
    tiles.push({
      tileKey: address.level + '/' + address.x + '/' + address.y,
      positions: facts.identity(state.command.positions),
      indices: facts.identity(state.command.indices),
      indexCount: state.command.indexCount,
      mvp: Array.from(state.values.mvp),
      batches: state.batches.map((batch) => batch.sources.length),
      images: state.inputs.map((input) => {
        let source = sources.get(input.source);
        if (source === undefined) {
          source = _source(input.source);
          sources.set(input.source, source);
        }
        return {
          layerId: input.layerId,
          sourceKey: source.key,
          sourceTexture: source.metadata.texture,
          alpha: input.alpha,
          rectangle: Array.from(input.mapping.textureCoordinateRectangle),
          transform: Array.from(input.mapping.translationAndScale),
          useMercatorT: input.mapping.useWebMercatorT,
        };
      }),
    });
  }
  tiles.sort((a, b) => a.tileKey.localeCompare(b.tileKey));
  const environment = (runtime as unknown as { _environment: { _celestial: { revision: number } } })
    ._environment;
  return {
    serial: backend.frameSubmissionSerial,
    draws: owner._globe._commands.length,
    associations,
    tiles,
    sources: Array.from(sources.values(), (source) => source.metadata),
    celestialRevision: environment._celestial.revision,
    geometryGpuBytesRead: false,
  };
}
/**
 * @private Diagnostic lifetime cleanup never touches borrowed Scene texture/UBO owners.
 */
function _finish(): void {
  if (closed) {
    return;
  }
  closed = true;
  stage = undefined;
  backend.clearFrameInspection(probe);
  probe.destroy();
  facts.destroy();
  WebGPUBackend.create = create;
  FramePipeline.prototype.render = render;
}

/**
 * @private Read one actual executed group binding,not a product cache record.
 */
function _entry(draw: NativeDrawFact, groupIndex: number, binding: number): GPUBindGroupEntry {
  const command = draw.groups[groupIndex];
  if (command === undefined) {
    throw new Error('Actual draw has no group ' + groupIndex);
  }
  const entry = facts.entries(command.group).find((item) => item.binding === binding);
  if (entry === undefined) {
    throw new Error('Actual draw has no binding ' + binding);
  }
  return entry;
}
/**
 * @private Convert the fixed surface/material ABI's actual native binding plus actual dynamic offsets into an effective GPU span.
 */
function _uniform(
  draw: NativeDrawFact,
  groupIndex: number,
  binding: number,
  byteLength: 144 | 12320
): UniformAddress {
  const entry = _entry(draw, groupIndex, binding);
  if (!('buffer' in entry.resource)) {
    throw new Error('Actual UBO binding is not a buffer');
  }
  const offsets = draw.groups[groupIndex]!.offsets;
  if ((groupIndex === 0 && offsets.length !== 1) || (groupIndex === 2 && offsets.length !== 0)) {
    throw new Error('Actual raw uniform dynamic-offset ABI changed');
  }
  const offset = (entry.resource.offset ?? 0) + (groupIndex === 0 ? offsets[0]! : 0);
  const buffer = entry.resource.buffer;
  return {
    key: 'ubo/' + facts.identity(buffer) + '/' + offset + '/' + byteLength,
    buffer,
    offset,
    byteLength,
  };
}
/**
 * @private Deduplicate the same actual GPU span across cached imagery draws before scheduling any capture.
 */
function _admitUniform(address: UniformAddress, requests: FingerprintRequest[]): void {
  if (stage!.uniformAddresses.some((item) => item.key === address.key)) {
    return;
  }
  stage!.uniformAddresses.push(address);
  requests.push({ kind: 'uniform', ...address });
}
/**
 * @private Preserve native identity/range/order as evidence without serializing GPU wrappers.
 */
function _describeDraw(draw: NativeDrawFact) {
  return {
    pipeline: draw.pipeline === undefined ? null : facts.identity(draw.pipeline),
    indexed: draw.indexed,
    count: draw.count,
    instances: draw.instances,
    first: draw.first,
    baseVertex: draw.baseVertex,
    firstInstance: draw.firstInstance,
    groups: draw.groups.map((group) =>
      group === undefined ? null : { group: facts.identity(group.group), offsets: group.offsets }
    ),
    vertices: draw.vertices.map((buffer) =>
      buffer === undefined
        ? null
        : { buffer: facts.identity(buffer.buffer), offset: buffer.offset, size: buffer.size ?? null }
    ),
    indices:
      draw.indices === undefined
        ? null
        : {
            buffer: facts.identity(draw.indices.buffer),
            format: draw.indices.format,
            offset: draw.indices.offset,
            size: draw.indices.size ?? null,
          },
  };
}
/**
 * @private Snapshot current desired prepared native arguments only for comparison with separately observed actual execution.
 */
function _describeDesired(draw: IndexedDraw) {
  return {
    pipeline: facts.identity(draw.pipeline),
    count: draw.indexCount,
    positions: facts.identity(draw.positions),
    coordinates: draw.coordinates === undefined ? null : facts.identity(draw.coordinates),
    indices: facts.identity(draw.indices),
    groups: draw.bindings.bindGroups.map((group) => ({
      group: facts.identity(group.record.bindGroup!),
      offsets: Array.from(group.dynamicOffsets),
    })),
  };
}
/**
 * @private Compare actual encoder arguments with desired commands;the outcome never selects the bytes read by the probe.
 */
function _sameDesired(actual: NativeDrawFact, desired: IndexedDraw): boolean {
  if (
    actual.pipeline !== desired.pipeline ||
    actual.count !== desired.indexCount ||
    actual.vertices[0]?.buffer !== desired.positions ||
    actual.vertices[1]?.buffer !== desired.coordinates ||
    actual.indices?.buffer !== desired.indices
  ) {
    return false;
  }
  for (const command of desired.bindings.bindGroups) {
    const group = actual.groups[command.index];
    if (
      group === undefined ||
      group.group !== command.record.bindGroup ||
      group.offsets.length !== command.dynamicOffsets.length ||
      !group.offsets.every((offset, index) => offset === command.dynamicOffsets[index])
    ) {
      return false;
    }
  }
  return true;
}
/**
 * @private Canonical source identity survives native source/page reconstruction;URL and transformation variant remain explicit.
 */
function _source(source: ImageryArraySource) {
  const owner = (runtime as unknown as Owners)._imagery;
  const variant = owner._textures._receipts.get(source);
  if (variant === undefined) {
    throw new Error('Desired live imagery source has no originating loader receipt');
  }
  const texture = owner._pool._sources.get(source)!.texture;
  const key = JSON.stringify([variant.image.group.key, variant.image.key, variant.reproject, variant.linear]);
  return {
    key,
    texture,
    metadata: {
      key,
      url: variant.image.request?.request.url ?? null,
      imageKey: variant.image.key,
      reproject: variant.reproject,
      linear: variant.linear,
      texture: facts.identity(texture),
      format: texture.format,
      width: texture.width,
      height: texture.height,
      mips: texture.mipLevelCount,
    },
  };
}
/**
 * @private Resolve actual array addresses only from captured GPU material words and original native view/sampler facts.
 */
function _prepareTextures(current: Stage): void {
  const requests: FingerprintRequest[] = [];
  const sources = new Map<ImageryArraySource, ReturnType<typeof _source>>();
  const arrays = new Map<string, string>();
  const samples: unknown[] = [];
  const materials: unknown[] = [];
  const textureMetadata: unknown[] = [];
  let cursor = 0;
  current.metadata.samples = samples;
  current.metadata.materialFacts = materials;
  current.metadata.textureRequests = textureMetadata;
  for (const record of current.materials) {
    const draw = current.draws[record.draw]!;
    const raw = current.uniforms.get(record.uniformKey)!;
    const words = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
    const count = words[3072]!;
    materials.push({
      draw: record.draw,
      uniformKey: record.uniformKey,
      count,
      initialColor: Array.from(words.subarray(3076, 3080)),
    });
    if (!Number.isInteger(count) || count < 1 || count > 256) {
      throw new Error('Actual GPU material count is invalid;raw UBO retained');
    }
    for (let index = 0; index < count; index++, cursor++) {
      const parameter = 2048 + index * 4;
      const choice = words[parameter + 2]!;
      const layerWord = words[parameter + 3]!;
      if (!Number.isFinite(choice) || !Number.isFinite(layerWord)) {
        throw new Error('Actual GPU array address is nonfinite;raw UBO retained');
      }
      const page = choice === 0 ? 0 : 1;
      const viewEntry = _entry(draw, 2, page === 0 ? 1 : 3);
      const samplerEntry = _entry(draw, 2, page === 0 ? 0 : 2);
      const view = facts.view(viewEntry.resource as GPUTextureView);
      const sampler = facts.sampler(samplerEntry.resource as GPUSampler);
      const base = view.descriptor.baseArrayLayer ?? 0;
      const layer = Math.trunc(layerWord) + base;
      if (
        view.descriptor.dimension !== '2d-array' ||
        (view.descriptor.format ?? view.texture.format) !== 'rgba8unorm' ||
        layer < base ||
        layer >= base + (view.descriptor.arrayLayerCount ?? view.texture.depthOrArrayLayers - base)
      ) {
        throw new Error('Unsupported/out-of-view actual raw array address;native facts and UBO retained');
      }
      const arrayId = facts.identity(view.texture) + '/' + layer;
      let arrayKey = arrays.get(arrayId);
      if (arrayKey === undefined) {
        arrayKey = 'array/' + arrayId;
        arrays.set(arrayId, arrayKey);
        requests.push({
          kind: 'texture',
          key: arrayKey,
          texture: view.texture,
          dimension: '2d-array',
          layer,
        });
        textureMetadata.push({
          key: arrayKey,
          parent: facts.identity(view.texture),
          layer,
          format: view.texture.format,
          width: view.texture.width,
          height: view.texture.height,
          mips: view.texture.mipLevelCount,
        });
      }
      const input = current.state.inputs[cursor];
      if (input === undefined) {
        throw new Error('Actual material association count exceeds current logical publication');
      }
      let source = sources.get(input.source);
      if (source === undefined) {
        source = _source(input.source);
        sources.set(input.source, source);
        requests.push({
          kind: 'texture',
          key: source.key,
          texture: source.texture,
          dimension: '2d',
          layer: 0,
        });
      }
      samples.push({
        association: cursor,
        draw: record.draw,
        index,
        layerId: input.layerId,
        sourceKey: source.key,
        arrayKey,
        actual: {
          alpha: words[parameter],
          useMercatorT: words[parameter + 1],
          pageChoice: choice,
          layerWord,
          absoluteLayer: layer,
          transform: Array.from(words.subarray(index * 4, index * 4 + 4)),
          rectangle: Array.from(words.subarray(1024 + index * 4, 1024 + index * 4 + 4)),
          view: { id: facts.identity(viewEntry.resource as GPUTextureView), descriptor: view.descriptor },
          sampler,
        },
        desired: {
          alpha: input.alpha,
          useMercatorT: input.mapping.useWebMercatorT,
          transform: Array.from(input.mapping.translationAndScale),
          rectangle: Array.from(input.mapping.textureCoordinateRectangle),
        },
      });
    }
  }
  current.metadata.sources = Array.from(sources.values(), (source) => source.metadata);
  current.metadata.actualAssociations = cursor;
  current.metadata.desiredAssociations = current.state.inputs.length;
  if (cursor !== current.state.inputs.length) {
    throw new Error('Actual material association count differs from current logical publication');
  }
  current.queue = _chunks(requests);
  const plannedBytes = requests.reduce((sum, request) => sum + _bytes(request), 0);
  current.metadata.plannedTextureBytes = plannedBytes;
  if (current.readBytes + plannedBytes > 64 * 1024 * 1024) {
    throw new RangeError('Selected tile fingerprint exceeds the frozen64MiB stage limit');
  }
}
/**
 * @private Exact raw storage size of a fixed source or the complete parent mip chain.
 */
function _bytes(request: FingerprintRequest): number {
  if (request.kind === 'uniform') {
    return request.byteLength;
  }
  let bytes = 0;
  for (let mip = 0; mip < request.texture.mipLevelCount; mip++) {
    bytes += Math.max(1, request.texture.width >> mip) * Math.max(1, request.texture.height >> mip) * 4;
  }
  return bytes;
}
/**
 * @private Group explicit capture inputs under the probe's original byte/texture/UBO/dispatch capacities.
 */
function _chunks(requests: readonly FingerprintRequest[]): FingerprintRequest[][] {
  const chunks: FingerprintRequest[][] = [];
  let current: FingerprintRequest[] = [];
  let bytes = 0;
  let textures = 0;
  let uniforms = 0;
  let jobs = 0;
  for (const request of requests) {
    const size = _bytes(request);
    const texture = request.kind === 'texture' ? 1 : 0;
    const uniform = request.kind === 'uniform' ? 1 : 0;
    const dispatches = request.kind === 'texture' ? request.texture.mipLevelCount : 1;
    if (size > 8 * 1024 * 1024 || dispatches > 256) {
      throw new RangeError('Single source exceeds frozen probe capacity');
    }
    if (
      bytes + size > 8 * 1024 * 1024 ||
      textures + texture > 16 ||
      uniforms + uniform > 8 ||
      jobs + dispatches > 256
    ) {
      chunks.push(current);
      current = [];
      bytes = 0;
      textures = 0;
      uniforms = 0;
      jobs = 0;
    }
    current.push(request);
    bytes += size;
    textures += texture;
    uniforms += uniform;
    jobs += dispatches;
  }
  if (current.length !== 0) {
    chunks.push(current);
  }
  return chunks;
}
/**
 * @private Detach bounded byte records and encode them for the existing test-only host bridge,never the product protocol.
 */
function _pack(results: readonly FingerprintResult[]) {
  const bytes = results.reduce((sum, result) => sum + result.data.length, 0);
  const data = new Uint8Array(bytes);
  const records: unknown[] = [];
  const encoded: string[] = [];
  let offset = 0;
  for (const result of results) {
    const { data: raw, ...metadata } = result;
    data.set(raw, offset);
    records.push({ ...metadata, offset, bytes: raw.length });
    offset += raw.length;
  }
  for (let index = 0; index < data.length; index += 24576) {
    encoded.push(btoa(String.fromCharCode(...data.subarray(index, index + 24576))));
  }
  return { bytes, records, base64: encoded.join('') };
}

/** Retain the complete original production protocol and native shutdown path. */
scope.onmessage = (event) => {
  void runtime.handleMessage(event.data);
};
