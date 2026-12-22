import { Matrix4 } from '@cesium/core';
import { captureResourceFields, readModelRequest } from '../data/ResourceRequest.js';
import { readCacheIdentifier } from '../data/CacheConfiguration.js';
import type { CachePolicyReference } from '../data/CacheData.js';
import { readMzttByteLength } from '../nanite/MzttTile.js';
import { readNativeRootCatalogBlock } from '../nanite/NativePreparedRoots.js';
import type { NativePreparedBlock } from '../nanite/NativePreparedRoots.js';
import { readNanitePbrDescriptor, type NanitePbrModelDescriptor } from '../nanite/NanitePbrMaterial.js';
import { readGltfPbrDescriptor, type GltfPbrModelDescriptor } from '../textures/GltfPbrDescriptor.js';
import {
  readModelMaterialPhysicsAssignment,
  type ModelMaterialPhysicsAssignment,
} from '../physics/MaterialPhysicsProtocol.js';

/** Static model source; transport is a body-free GET and no executable policy crosses the Scene channel. */
export interface ModelSourceConfiguration {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /** Browser HTTP cache mode (RequestCache). */
  readonly credentials?: RequestCredentials | undefined;
  readonly httpCache?: RequestCache | undefined;
  readonly overrideMimeType?: string | undefined;
  readonly shareKey?: string | undefined;
  /** Persistent cache policy id; main accepts only a policy handle from resourceCache.createCachePolicy. */
  readonly cache?: string | undefined;
  /** Replaces the root URL in the policy's cache key, e.g. a stable asset version; external buffers keep URL keys. */
  readonly cacheKey?: string | undefined;
}
export interface MzttModelDescriptor {
  readonly byteLength: number;
  /** Local ENU metres in the authored tile frame. */
  readonly bounds: readonly [number, number, number, number];
  /** Optional binary page routing catalog from the same tile export. */
  readonly detailCatalog?: NativePreparedBlock;
  /** Contribution to the scene's shared GPU detail geometry budget while registered. Defaults to 32 MiB. */
  readonly detailPoolBudgetBytes?: number;
}
/** The first slice uses ellipsoid height. A later ground-placement contract must resolve terrain before changing the matrix. */
export interface ModelCreateConfiguration {
  readonly type?: 'gltf' | 'nanite' | 'mztt' | 'nanitePbr' | 'gltfPbr';
  readonly mztt?: MzttModelDescriptor;
  readonly nanitePbr?: NanitePbrModelDescriptor;
  readonly gltfPbr?: GltfPbrModelDescriptor;
  readonly source: ModelSourceConfiguration;
  readonly modelMatrix: readonly number[];
  readonly scale: number;
  readonly show: boolean;
  readonly heightReference: 0;
}
/** Main-thread Cesium-shaped loading input. Matrices are captured once; signal remains with the local handle. */
export interface ModelOptions extends Omit<ModelSourceConfiguration, 'cache'> {
  /** Defaults to glTF. Nanite uses the published versioned model manifest URL. */
  readonly type?: 'gltf' | 'nanite' | 'mztt' | 'nanitePbr' | 'gltfPbr';
  readonly mztt?: MzttModelDescriptor;
  readonly nanitePbr?: NanitePbrModelDescriptor;
  readonly gltfPbr?: GltfPbrModelDescriptor;
  /** Policy handle from resourceCache.createCachePolicy; main sends only its id. */
  readonly cache?: CachePolicyReference | undefined;
  readonly modelMatrix?: Matrix4 | readonly number[];
  readonly scale?: number;
  readonly show?: boolean;
  readonly heightReference?: 0;
  readonly signal?: AbortSignal;
  /**
   * Optional physical stress/interaction material assigned to this model (strictly separated from PBR rendering materials).
   * Accepts a registered/built-in material ID (e.g. `'glass'`, `'reinforcedConcrete'`), inline parameters,
   * or a class map (`{ translucent: 'temperedGlass', opaque: 'reinforcedConcrete' }`).
   */
  readonly materialPhysics?: ModelMaterialPhysicsAssignment | undefined;
}
/** A partial configuration command never resets omitted pose fields. */
export interface ModelTransformPatch {
  readonly modelMatrix?: readonly number[];
  readonly scale?: number;
  readonly show?: boolean;
}
/** An explicitly requested or terminal-state mirror, never a per-frame model message. Bounds are ECEF metres. */
export interface ModelSnapshot {
  readonly id: number;
  readonly status: 'loading' | 'ready' | 'failed' | 'destroyed';
  readonly revision: number;
  readonly modelMatrix: readonly number[];
  readonly scale: number;
  readonly show: boolean;
  readonly heightReference: 0;
  readonly boundingSphere?:
    { readonly center: readonly [number, number, number]; readonly radius: number } | undefined;
  readonly error?: { readonly name: string; readonly message: string } | undefined;
}
const sourceFields = new Set([
  'url',
  'headers',
  'credentials',
  'httpCache',
  'cache',
  'cacheKey',
  'overrideMimeType',
  'shareKey',
]);
const optionsFields = new Set([
  ...sourceFields,
  'type',
  'mztt',
  'nanitePbr',
  'gltfPbr',
  'modelMatrix',
  'scale',
  'show',
  'heightReference',
  'signal',
  'materialPhysics',
]);
const configurationFields = new Set([
  'type',
  'mztt',
  'nanitePbr',
  'gltfPbr',
  'source',
  'modelMatrix',
  'scale',
  'show',
  'heightReference',
]);
const mzttFields = new Set(['byteLength', 'bounds', 'detailCatalog', 'detailPoolBudgetBytes']);
const transformFields = new Set(['modelMatrix', 'scale', 'show']);
const snapshotFields = new Set([
  'id',
  'status',
  'revision',
  'modelMatrix',
  'scale',
  'show',
  'heightReference',
  'boundingSphere',
  'error',
]);
const sphereFields = new Set(['center', 'radius']);
const errorFields = new Set(['name', 'message']);

/**
 * Capture a new public model request, geographic matrix and local cancellation once.
 * @param value URL/transport, optional affine Matrix4, nonnegative scale, visibility and ellipsoid heightReference=0.
 * @returns Immutable clone-safe configuration and the separate main-thread AbortSignal.
 * @throws TypeError for unsupported fields, height modes or malformed source/pose/signal.
 */
export function readModelOptions(value: unknown): {
  readonly configuration: ModelCreateConfiguration;
  readonly signal: AbortSignal | undefined;
  readonly materialPhysics: ModelMaterialPhysicsAssignment | undefined;
} {
  const raw = captureResourceFields(value, optionsFields, 'model');
  const source: Record<string, unknown> = {};
  for (const name of sourceFields) {
    if (raw[name] !== undefined) {
      source[name] = raw[name];
    }
  }
  if (raw.signal !== undefined && !(raw.signal instanceof AbortSignal)) {
    throw new TypeError('Model signal must be a local AbortSignal.');
  }
  const materialPhysics =
    raw.materialPhysics === undefined
      ? undefined
      : (readModelMaterialPhysicsAssignment(raw.materialPhysics, 'model.materialPhysics'),
        raw.materialPhysics as ModelMaterialPhysicsAssignment);
  return {
    configuration: _configuration(raw, _source(source)),
    signal: raw.signal as AbortSignal | undefined,
    materialPhysics,
  };
}

/**
 * @param value New clone-safe Scene command.
 * @returns Captured source and transform.
 * @throws TypeError for malformed wire configuration.
 */
export function readModelCreateConfiguration(value: unknown): ModelCreateConfiguration {
  const raw = captureResourceFields(value, configurationFields, 'model configuration');
  return _configuration(raw, _source(raw.source));
}

/**
 * @param value New partial pose/visibility command.
 * @returns Captured supplied fields only.
 * @throws TypeError for empty or malformed patches.
 */
export function readModelTransformPatch(value: unknown): ModelTransformPatch {
  const raw = captureResourceFields(value, transformFields, 'model transform');
  const result: { modelMatrix?: readonly number[]; scale?: number; show?: boolean } = {};
  if (raw.modelMatrix !== undefined) {
    result.modelMatrix = _matrix(raw.modelMatrix);
  }
  if (raw.scale !== undefined) {
    result.scale = _scale(raw.scale);
  }
  if (raw.show !== undefined) {
    result.show = _show(raw.show);
  }
  if (Object.keys(result).length === 0) {
    throw new TypeError('Model transform patch must contain a supplied field.');
  }
  return Object.freeze(result);
}

/**
 * @param value External Scene model state.
 * @returns Admitted detached mirror.
 * @throws TypeError for corrupt identity, transform, status or bounds.
 */
export function readModelSnapshot(value: unknown): ModelSnapshot {
  const raw = captureResourceFields(value, snapshotFields, 'model snapshot');
  if (
    typeof raw.id !== 'number' ||
    !Number.isSafeInteger(raw.id) ||
    raw.id < 1 ||
    typeof raw.revision !== 'number' ||
    !Number.isSafeInteger(raw.revision) ||
    raw.revision < 0
  ) {
    throw new TypeError('Invalid model identity/revision.');
  }
  if (
    raw.status !== 'loading' &&
    raw.status !== 'ready' &&
    raw.status !== 'failed' &&
    raw.status !== 'destroyed'
  ) {
    throw new TypeError('Invalid model status.');
  }
  const modelMatrix = _matrix(raw.modelMatrix);
  const scale = _scale(raw.scale);
  const show = _show(raw.show);
  _height(raw.heightReference);
  let boundingSphere: ModelSnapshot['boundingSphere'];
  let error: ModelSnapshot['error'];
  if (raw.boundingSphere !== undefined) {
    const sphere = captureResourceFields(raw.boundingSphere, sphereFields, 'model bounding sphere');
    const center = sphere.center;
    if (!Array.isArray(center) || center.length !== 3) {
      throw new TypeError('Invalid model sphere center.');
    }
    for (const v of center) {
      _finite(v, 'sphere center');
    }
    const radius = _scale(sphere.radius);
    boundingSphere = Object.freeze({
      center: Object.freeze([...center]) as readonly [number, number, number],
      radius,
    });
  }
  if (raw.error !== undefined) {
    const failure = captureResourceFields(raw.error, errorFields, 'model error');
    if (typeof failure.name !== 'string' || typeof failure.message !== 'string') {
      throw new TypeError('Invalid model error.');
    }
    error = Object.freeze({ name: failure.name, message: failure.message });
  }
  if (raw.status === 'failed' && error === undefined) {
    throw new TypeError('Failed model must include its actual error.');
  }
  return Object.freeze({
    id: raw.id,
    status: raw.status,
    revision: raw.revision,
    modelMatrix,
    scale,
    show,
    heightReference: 0,
    boundingSphere,
    error,
  });
}

/**
 * @private Prepare the fixed source contract with the existing HTTP admission; this executes only at configuration boundaries.
 */
function _source(value: unknown): ModelSourceConfiguration {
  const {
    cache: policy,
    cacheKey,
    httpCache,
    ...transport
  } = captureResourceFields(value, sourceFields, 'model source');
  const prepared = readModelRequest(httpCache === undefined ? transport : { ...transport, cache: httpCache });
  const request = prepared.request;
  return Object.freeze({
    url: request.url,
    headers: request.headers,
    credentials: request.credentials,
    httpCache: request.cache,
    overrideMimeType: request.overrideMimeType,
    shareKey: prepared.shareKey,
    cache: policy === undefined ? undefined : readCacheIdentifier(policy, 'model cache policy id'),
    cacheKey: cacheKey === undefined ? undefined : readCacheIdentifier(cacheKey, 'model cacheKey'),
  });
}
/**
 * @private Assemble defaults after source admission, without recapturing the entire new request.
 */
function _configuration(
  raw: Readonly<Record<string, unknown>>,
  source: ModelSourceConfiguration
): ModelCreateConfiguration {
  _height(raw.heightReference ?? 0);
  const type = raw.type;
  if (
    type !== undefined &&
    type !== 'gltf' &&
    type !== 'nanite' &&
    type !== 'mztt' &&
    type !== 'nanitePbr' &&
    type !== 'gltfPbr'
  ) {
    throw new TypeError('Model type must be gltf, nanite, mztt, nanitePbr or gltfPbr.');
  }
  if (
    type === 'nanite' &&
    (source.headers !== undefined ||
      (source.credentials !== undefined && source.credentials !== 'same-origin') ||
      source.httpCache !== undefined ||
      source.overrideMimeType !== undefined ||
      source.shareKey !== undefined ||
      source.cache !== undefined ||
      source.cacheKey !== undefined)
  ) {
    throw new TypeError('Nanite models currently use the manifest URL and same-origin package transport.');
  }
  let mztt: MzttModelDescriptor | undefined;
  if (type === 'mztt') {
    if (
      source.headers !== undefined ||
      (source.credentials !== undefined && source.credentials !== 'same-origin') ||
      source.httpCache !== undefined ||
      source.overrideMimeType !== undefined ||
      source.shareKey !== undefined ||
      source.cacheKey !== undefined
    ) {
      throw new TypeError('MZTT uses its verified binary URL and same-origin package transport.');
    }
    const descriptor = captureResourceFields(raw.mztt, mzttFields, 'MZTT model descriptor');
    const budget = descriptor.detailPoolBudgetBytes;
    if (
      budget !== undefined &&
      (typeof budget !== 'number' || !Number.isSafeInteger(budget) || budget <= 0)
    ) {
      throw new TypeError('MZTT detailPoolBudgetBytes must be a positive safe integer in bytes.');
    }
    const bounds = descriptor.bounds;
    if (!Array.isArray(bounds) || bounds.length !== 4) {
      throw new TypeError('MZTT model requires local ENU bounds.');
    }
    mztt = {
      byteLength: readMzttByteLength(descriptor.byteLength),
      ...(budget === undefined ? {} : { detailPoolBudgetBytes: budget }),
      ...(descriptor.detailCatalog === undefined
        ? {}
        : {
            detailCatalog: readNativeRootCatalogBlock(
              descriptor.detailCatalog,
              new URL(source.url, globalThis.location?.href).href
            ),
          }),
      bounds: Object.freeze([
        _finite(bounds[0], 'MZTT center'),
        _finite(bounds[1], 'MZTT center'),
        _finite(bounds[2], 'MZTT center'),
        _scale(bounds[3]),
      ]),
    };
  } else if (raw.mztt !== undefined) {
    throw new TypeError('MZTT descriptor requires type mztt.');
  }
  let nanitePbr: NanitePbrModelDescriptor | undefined;
  if (type === 'nanitePbr') {
    nanitePbr = raw.nanitePbr === undefined ? Object.freeze({}) : readNanitePbrDescriptor(raw.nanitePbr);
  } else if (raw.nanitePbr !== undefined) {
    throw new TypeError('nanitePbr descriptor requires type nanitePbr.');
  }
  let gltfPbr: GltfPbrModelDescriptor | undefined;
  if (type === 'gltfPbr') {
    gltfPbr = raw.gltfPbr === undefined ? Object.freeze({}) : readGltfPbrDescriptor(raw.gltfPbr);
  } else if (raw.gltfPbr !== undefined) {
    throw new TypeError('gltfPbr descriptor requires type gltfPbr.');
  }
  return Object.freeze({
    ...(type === undefined ? {} : { type }),
    ...(mztt === undefined ? {} : { mztt }),
    ...(nanitePbr === undefined ? {} : { nanitePbr }),
    ...(gltfPbr === undefined ? {} : { gltfPbr }),
    source,
    modelMatrix: _matrix(raw.modelMatrix ?? Matrix4.IDENTITY),
    scale: _scale(raw.scale ?? 1),
    show: _show(raw.show ?? true),
    heightReference: 0,
  });
}
/**
 * @private Capture all sixteen doubles once, preserving ECEF precision and refusing projective transforms.
 * Modification:Codex,2026-11-01 — the bundled SDK and separately installed core can have distinct
 * Matrix4 constructors. Admit the numerical representation at this boundary,then retain the same
 * finite/affine checks;constructor identity is not part of a geographic matrix's value contract.
 */
function _matrix(value: unknown): readonly number[] {
  const input = value as ArrayLike<unknown>;
  if (value === null || typeof value !== 'object' || input.length !== 16) {
    throw new TypeError('Model modelMatrix must be an affine Matrix4 or sixteen numbers.');
  }
  const result: number[] = [];
  for (let i = 0; i < 16; i++) {
    result.push(_finite(input[i], 'matrix'));
  }
  if (result[3] !== 0 || result[7] !== 0 || result[11] !== 0 || result[15] !== 1) {
    throw new TypeError('Model modelMatrix must be affine.');
  }
  return Object.freeze(result);
}
/**
 * @private Heights are already encoded by the caller's geographic matrix; terrain modes need a future explicit dependency.
 */
function _height(value: unknown): void {
  if (value !== 0) {
    throw new TypeError('Only ellipsoid heightReference=0 is available.');
  }
}
/**
 * @private Validate new visibility, never coerce arbitrary values to true.
 */
function _show(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw new TypeError('Model show must be boolean.');
  }
  return value;
}
/**
 * @private Scales and radii are finite nonnegative configuration values, including zero.
 */
function _scale(value: unknown): number {
  const result = _finite(value, 'scale/radius');
  if (result < 0) {
    throw new TypeError('Model scale/radius must be nonnegative.');
  }
  return result;
}
/**
 * @private External numeric facts are validated once at their receiving boundary.
 */
function _finite(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`Model ${name} must be finite.`);
  }
  return value;
}
