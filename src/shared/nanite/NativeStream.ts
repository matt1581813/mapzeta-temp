import { captureResourceFields } from '../data/ResourceRequest.js';
import {
  readFeatureFractureOptions,
  readFracturePackagePayload,
  type FracturePackagePayload,
  type NormalizedFeatureFractureOptions,
} from '../protocol/FeatureFractureProtocol.js';

/** Direct Scene/Resource MZFT v3 feature sidecar descriptor. */
export interface FeatureDescriptor {
  readonly token: string;
  readonly url: string;
  readonly total: number;
  readonly length: number;
}
export interface FeatureLookup extends FeatureDescriptor {
  readonly action: 'pickFeature';
  readonly geometry: number;
  readonly component: number;
  readonly page: number;
  readonly cluster: number;
  readonly triangle: number;
  readonly vertex: number;
}
export type FeatureTargetQuery =
  | { readonly kind: 'all' }
  | { readonly kind: 'feature'; readonly featureId: number | bigint }
  | {
      readonly kind: 'primitive';
      readonly sourcePrimitive: number;
      readonly sourceMesh?: number | undefined;
    };
export interface FeatureResolveTargetsRequest extends FeatureDescriptor {
  readonly action: 'resolveFeatureTargets';
  readonly queries: readonly FeatureTargetQuery[];
}
export interface FeatureTargetMatch {
  readonly set: number;
  readonly setKind: 0 | 1;
  readonly localId: number;
  readonly localCount: number;
  readonly constantComponents: readonly number[];
  /** Parallel to constantComponents when query.kind === 'all': exact constant localId per component. */
  readonly constantComponentLocalIds?: readonly number[] | undefined;
  readonly constantGeometries: readonly number[];
  /** Parallel to constantGeometries when query.kind === 'all': exact constant localId per geometry. */
  readonly constantGeometryLocalIds?: readonly number[] | undefined;
  readonly pagedGeometries: readonly number[];
}
export interface FeatureTargetResolution {
  readonly matches: readonly FeatureTargetMatch[];
}
export interface FeaturePageSelector {
  readonly geometry: number;
  readonly page: number;
  readonly set: number;
}
export interface FeatureReadPagesRequest extends FeatureDescriptor {
  readonly action: 'readFeaturePages';
  readonly pages: readonly FeaturePageSelector[];
}
export interface DecodedFeaturePage {
  readonly geometry: number;
  readonly page: number;
  readonly set: number;
  readonly version: 1 | 2 | 3;
  readonly localCount: number;
  /** Decoded 4-byte aligned MZFT page bytes, or undefined when this (geometry, page, set) has no page record. */
  readonly bytes: ArrayBuffer | undefined;
  /** Optional geometry-level constant localId when the page has no explicit per-cluster table. */
  readonly constantLocalId: number | undefined;
}
export interface FeatureReadBoundsRequest extends FeatureDescriptor {
  readonly action: 'readFeatureBounds';
}
export interface DecodedFeatureNodeGeomEntry {
  readonly geometry: number;
  readonly childCount: number;
  readonly startRecord: number;
}
export interface DecodedFeatureRefitGeomEntry {
  readonly geometry: number;
  readonly childCount: number;
  readonly leafCount: number;
  readonly firstLeaf: number;
  readonly firstEdge: number;
}
export interface DecodedFeatureBounds {
  readonly version: 1 | 2 | 3;
  readonly hasFeatureBounds: boolean;
  readonly hasNodeBounds: boolean;
  readonly hasNodeRefit?: boolean;
  readonly featureCount: number;
  /** GPU-ready featureBounds words (featureCount * 8 u32: orderedU32 min/max + repComp + validFlag=2). */
  readonly featureBoundsWords?: Uint32Array<ArrayBuffer>;
  /** Optional featureId lookup table indexed by localId (length = featureCount) for spatial destruction queries. */
  readonly featureIds?: Float64Array<ArrayBuffer>;
  /** MZFT feature set index corresponding to `featureBoundsWords` / `featureIds` (default 0). */
  readonly featureSet?: number;
  /** Per-geometry conservative max feature half-extents (geomHalfCount * 4 u32: [geom: u32, hx/hy/hz: f32]). */
  readonly geomMaxHalfWords?: Uint32Array<ArrayBuffer>;
  /** Plan B: 6 f32 quant header [origX, origY, origZ, scaleX, scaleY, scaleZ]. */
  readonly nodeQuantHeader?: Float32Array<ArrayBuffer>;
  /** Plan B: sorted per-geometry node-child table. */
  readonly nodeGeoms?: readonly DecodedFeatureNodeGeomEntry[];
  /** Plan B: packed quantized node-child centroid boxes (totalNodeRecords * 3 u32 = 6 x u16 per child). */
  readonly nodeCentroidWords?: Uint32Array<ArrayBuffer>;
  /** Refit (v3Flags bit2): edge localId byte width (2 = packed dual u16 per u32, 4 = u32). */
  readonly refitEdgeWidthBytes?: 2 | 4;
  /** Refit (v3Flags bit2): sorted per-geometry leaf-edge index table. */
  readonly refitGeoms?: readonly DecodedFeatureRefitGeomEntry[];
  /** Refit (v3Flags bit2): packed per-leaf-slot metadata ((slot & 0xfffff) | ((edgeCount & 0xfff) << 20)). */
  readonly refitLeafMetaWords?: Uint32Array<ArrayBuffer>;
  /** Refit (v3Flags bit2): packed leaf->feature localId edges ready for direct GPU upload. */
  readonly refitEdgeWords?: Uint32Array<ArrayBuffer>;
}
export interface FeatureIdentity {
  readonly featureId?: number | bigint;
  readonly sourceMesh?: number;
  readonly sourcePrimitive?: number;
  readonly metadata?: { readonly propertyTable: number; readonly row: number };
}
/** Resource Worker request: extract one MZN v1 feature's leaf triangles and fracture into closed pieces. */
export interface FractureMznFeatureRequest {
  readonly action: 'fractureMznFeature';
  readonly assetId: string;
  readonly manifestUrl: string;
  readonly feature?: FeatureDescriptor | undefined;
  readonly geometry: number;
  readonly set: number;
  readonly localId: number;
  readonly hintPage?: number | undefined;
  readonly hintCluster?: number | undefined;
  readonly translucent: boolean;
  readonly rayOriginLocal?: readonly [number, number, number] | undefined;
  readonly rayDirLocal?: readonly [number, number, number] | undefined;
  readonly impactLocal?: readonly [number, number, number] | undefined;
  readonly impactNormalLocal?: readonly [number, number, number] | undefined;
  readonly options: NormalizedFeatureFractureOptions;
}
/** Resource Worker request: fracture an arbitrary local triangle mesh (glTF primitive or secondary piece). */
export interface FractureRawMeshRequest {
  readonly action: 'fractureRawMesh';
  readonly positions: Float32Array<ArrayBuffer>;
  readonly indices: Uint32Array<ArrayBuffer>;
  readonly translucent: boolean;
  readonly rayOriginLocal?: readonly [number, number, number] | undefined;
  readonly rayDirLocal?: readonly [number, number, number] | undefined;
  readonly impactLocal?: readonly [number, number, number] | undefined;
  readonly impactNormalLocal?: readonly [number, number, number] | undefined;
  readonly options: NormalizedFeatureFractureOptions;
}

export type NativeStreamRequest =
  | FeatureLookup
  | FeatureResolveTargetsRequest
  | FeatureReadPagesRequest
  | FeatureReadBoundsRequest
  | FractureMznFeatureRequest
  | FractureRawMeshRequest;

export type NativeStreamResult =
  | { readonly kind: 'feature'; readonly identity: FeatureIdentity }
  | { readonly kind: 'featureTargets'; readonly results: readonly FeatureTargetResolution[] }
  | { readonly kind: 'featurePages'; readonly pages: readonly DecodedFeaturePage[] }
  | { readonly kind: 'featureBounds'; readonly bounds: DecodedFeatureBounds }
  | { readonly kind: 'fracturePackage'; readonly package: FracturePackagePayload };

export type NativeStreamReply = NativeStreamResult;

function _key(value: unknown): string {
  if (typeof value !== 'string' || !value.length) {
    throw new TypeError('Invalid native stream key.');
  }
  return value;
}

function _integer(value: unknown, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new TypeError('Invalid native stream address.');
  }
  return value;
}

function _readOptVec3(v: unknown): readonly [number, number, number] | undefined {
  if (v === undefined) {
    return undefined;
  }
  if (
    !Array.isArray(v) ||
    v.length !== 3 ||
    !v.every((n) => typeof n === 'number' && Number.isFinite(n))
  ) {
    throw new TypeError('Invalid fracture vector.');
  }
  return [v[0] as number, v[1] as number, v[2] as number];
}

/** Validate and capture one MZFT feature or fracture request before scheduling it on Resource Worker. */
export function readNativeStreamRequest(value: unknown): NativeStreamRequest {
  const d = captureResourceFields(
    value,
    new Set([
      'action',
      'geometry',
      'url',
      'total',
      'length',
      'component',
      'page',
      'cluster',
      'triangle',
      'vertex',
      'token',
      'pages',
      'queries',
      'assetId',
      'manifestUrl',
      'feature',
      'set',
      'localId',
      'hintPage',
      'hintCluster',
      'translucent',
      'rayOriginLocal',
      'rayDirLocal',
      'impactLocal',
      'impactNormalLocal',
      'options',
      'positions',
      'indices',
    ]),
    'native stream'
  );
  if (d.action === 'fractureMznFeature') {
    const assetId = _key(d.assetId);
    const manifestUrl = new URL(_key(d.manifestUrl)).href;
    let feature: FeatureDescriptor | undefined;
    if (d.feature !== undefined) {
      const f = captureResourceFields(
        d.feature,
        new Set(['token', 'url', 'total', 'length']),
        'fracture MZN MZFT descriptor'
      );
      const total = _integer(f.total, 0xffffffff);
      const length = _integer(f.length, 0xffffffff);
      if (length < 56 || length > total) {
        throw new RangeError('Invalid MZFT directory length.');
      }
      feature = { token: _key(f.token), url: new URL(_key(f.url)).href, total, length };
    }
    const geometry = _integer(d.geometry, 0xffffffff);
    const set = _integer(d.set, 0xffff);
    const localId = _integer(d.localId, 0xffffffff);
    const hintPage = d.hintPage === undefined ? undefined : _integer(d.hintPage, 0xffffffff);
    const hintCluster = d.hintCluster === undefined ? undefined : _integer(d.hintCluster, 0xffffffff);
    const translucent = Boolean(d.translucent);
    return {
      action: 'fractureMznFeature',
      assetId,
      manifestUrl,
      ...(feature === undefined ? {} : { feature }),
      geometry,
      set,
      localId,
      ...(hintPage === undefined ? {} : { hintPage }),
      ...(hintCluster === undefined ? {} : { hintCluster }),
      translucent,
      ...(d.rayOriginLocal === undefined ? {} : { rayOriginLocal: _readOptVec3(d.rayOriginLocal) }),
      ...(d.rayDirLocal === undefined ? {} : { rayDirLocal: _readOptVec3(d.rayDirLocal) }),
      ...(d.impactLocal === undefined ? {} : { impactLocal: _readOptVec3(d.impactLocal) }),
      ...(d.impactNormalLocal === undefined
        ? {}
        : { impactNormalLocal: _readOptVec3(d.impactNormalLocal) }),
      options: readFeatureFractureOptions(d.options),
    };
  }
  if (d.action === 'fractureRawMesh') {
    if (
      !(d.positions instanceof Float32Array && d.positions.buffer instanceof ArrayBuffer) ||
      d.positions.length % 3 !== 0 ||
      !(d.indices instanceof Uint32Array && d.indices.buffer instanceof ArrayBuffer) ||
      d.indices.length % 3 !== 0
    ) {
      throw new TypeError('Invalid raw mesh fracture buffers.');
    }
    return {
      action: 'fractureRawMesh',
      positions: d.positions as Float32Array<ArrayBuffer>,
      indices: d.indices as Uint32Array<ArrayBuffer>,
      translucent: Boolean(d.translucent),
      ...(d.rayOriginLocal === undefined ? {} : { rayOriginLocal: _readOptVec3(d.rayOriginLocal) }),
      ...(d.rayDirLocal === undefined ? {} : { rayDirLocal: _readOptVec3(d.rayDirLocal) }),
      ...(d.impactLocal === undefined ? {} : { impactLocal: _readOptVec3(d.impactLocal) }),
      ...(d.impactNormalLocal === undefined
        ? {}
        : { impactNormalLocal: _readOptVec3(d.impactNormalLocal) }),
      options: readFeatureFractureOptions(d.options),
    };
  }
  if (d.action === 'pickFeature') {
    const numeric = (key: string) => _integer(d[key], 0xffffffff);
    const total = numeric('total'),
      length = numeric('length');
    if (length < 56 || length > total) throw new RangeError('Invalid MZFT directory length.');
    return {
      action: 'pickFeature',
      token: _key(d.token),
      url: new URL(_key(d.url)).href,
      total,
      length,
      component: numeric('component'),
      geometry: numeric('geometry'),
      page: numeric('page'),
      cluster: numeric('cluster'),
      triangle: numeric('triangle'),
      vertex: numeric('vertex'),
    };
  }
  if (d.action === 'readFeatureBounds') {
    const total = _integer(d.total, 0xffffffff),
      length = _integer(d.length, 0xffffffff);
    if (length < 56 || length > total) throw new RangeError('Invalid MZFT directory length.');
    return {
      action: 'readFeatureBounds',
      token: _key(d.token),
      url: new URL(_key(d.url)).href,
      total,
      length,
    };
  }
  if (d.action === 'resolveFeatureTargets') {
    const total = _integer(d.total, 0xffffffff),
      length = _integer(d.length, 0xffffffff);
    if (length < 56 || length > total) throw new RangeError('Invalid MZFT directory length.');
    if (!Array.isArray(d.queries) || d.queries.length === 0 || d.queries.length > 65_536) {
      throw new RangeError('Invalid MZFT target query batch.');
    }
    const queries: FeatureTargetQuery[] = d.queries.map((item) => {
      const q = captureResourceFields(
        item,
        new Set(['kind', 'featureId', 'sourcePrimitive', 'sourceMesh']),
        'MZFT target query'
      );
      if (q.kind === 'all') {
        return { kind: 'all' as const };
      }
      if (q.kind === 'feature') {
        const fid = q.featureId;
        if (
          (typeof fid === 'number' && (!Number.isSafeInteger(fid) || fid < 0)) ||
          (typeof fid === 'bigint' && (fid < 0n || fid > 0xffffffffffffffffn)) ||
          (typeof fid !== 'number' && typeof fid !== 'bigint')
        ) {
          throw new RangeError('Invalid MZFT featureId query.');
        }
        return { kind: 'feature' as const, featureId: fid };
      }
      if (q.kind === 'primitive') {
        return {
          kind: 'primitive' as const,
          sourcePrimitive: _integer(q.sourcePrimitive, 0xffffffff),
          ...(q.sourceMesh === undefined ? {} : { sourceMesh: _integer(q.sourceMesh, 0xffffffff) }),
        };
      }
      throw new TypeError('Invalid MZFT target query kind.');
    });
    return {
      action: 'resolveFeatureTargets',
      token: _key(d.token),
      url: new URL(_key(d.url)).href,
      total,
      length,
      queries,
    };
  }
  if (d.action === 'readFeaturePages') {
    const total = _integer(d.total, 0xffffffff),
      length = _integer(d.length, 0xffffffff);
    if (length < 56 || length > total) throw new RangeError('Invalid MZFT directory length.');
    if (!Array.isArray(d.pages) || d.pages.length === 0 || d.pages.length > 4096) {
      throw new RangeError('Invalid MZFT feature page batch.');
    }
    const pages: FeaturePageSelector[] = d.pages.map((item) => {
      const p = captureResourceFields(item, new Set(['geometry', 'page', 'set']), 'MZFT page selector');
      return {
        geometry: _integer(p.geometry, 0xffffffff),
        page: _integer(p.page, 0xffffffff),
        set: _integer(p.set, 0xffffffff),
      };
    });
    return {
      action: 'readFeaturePages',
      token: _key(d.token),
      url: new URL(_key(d.url)).href,
      total,
      length,
      pages,
    };
  }
  throw new TypeError('Invalid native stream operation.');
}

/** Validate one MZFT feature or fracture result crossing the direct Resource->Scene port. */
export function readNativeStreamResult(value: unknown): NativeStreamResult {
  const d = captureResourceFields(
    value,
    new Set(['kind', 'identity', 'results', 'pages', 'bounds', 'package']),
    'native stream result'
  );
  if (d.kind === 'fracturePackage') {
    return { kind: 'fracturePackage', package: readFracturePackagePayload(d.package) };
  }
  if (d.kind === 'feature' && d.identity !== null && typeof d.identity === 'object') {
    return { kind: 'feature', identity: d.identity as FeatureIdentity };
  }
  if (d.kind === 'featureTargets' && Array.isArray(d.results)) {
    return { kind: 'featureTargets', results: d.results as readonly FeatureTargetResolution[] };
  }
  if (d.kind === 'featureBounds' && d.bounds !== null && typeof d.bounds === 'object') {
    const b = d.bounds as Partial<DecodedFeatureBounds>;
    if (
      (b.version !== 1 && b.version !== 2 && b.version !== 3) ||
      typeof b.hasFeatureBounds !== 'boolean' ||
      typeof b.hasNodeBounds !== 'boolean' ||
      typeof b.featureCount !== 'number' ||
      (b.featureBoundsWords !== undefined &&
        !(
          b.featureBoundsWords instanceof Uint32Array && b.featureBoundsWords.buffer instanceof ArrayBuffer
        )) ||
      (b.featureIds !== undefined &&
        !(b.featureIds instanceof Float64Array && b.featureIds.buffer instanceof ArrayBuffer)) ||
      (b.featureSet !== undefined && typeof b.featureSet !== 'number') ||
      (b.geomMaxHalfWords !== undefined &&
        !(b.geomMaxHalfWords instanceof Uint32Array && b.geomMaxHalfWords.buffer instanceof ArrayBuffer)) ||
      (b.nodeQuantHeader !== undefined &&
        !(b.nodeQuantHeader instanceof Float32Array && b.nodeQuantHeader.buffer instanceof ArrayBuffer)) ||
      (b.nodeCentroidWords !== undefined &&
        !(b.nodeCentroidWords instanceof Uint32Array && b.nodeCentroidWords.buffer instanceof ArrayBuffer)) ||
      (b.nodeGeoms !== undefined && !Array.isArray(b.nodeGeoms)) ||
      (b.refitGeoms !== undefined && !Array.isArray(b.refitGeoms)) ||
      (b.refitLeafMetaWords !== undefined &&
        !(
          b.refitLeafMetaWords instanceof Uint32Array && b.refitLeafMetaWords.buffer instanceof ArrayBuffer
        )) ||
      (b.refitEdgeWords !== undefined &&
        !(b.refitEdgeWords instanceof Uint32Array && b.refitEdgeWords.buffer instanceof ArrayBuffer))
    ) {
      throw new TypeError('Invalid transferred MZFT feature bounds.');
    }
    return { kind: 'featureBounds', bounds: b as DecodedFeatureBounds };
  }
  if (d.kind === 'featurePages' && Array.isArray(d.pages)) {
    for (const item of d.pages) {
      const p = item as Partial<DecodedFeaturePage>;
      if (
        p === null ||
        typeof p !== 'object' ||
        (p.bytes !== undefined && !(p.bytes instanceof ArrayBuffer)) ||
        (p.version !== 1 && p.version !== 2 && p.version !== 3)
      ) {
        throw new TypeError('Invalid transferred MZFT feature page.');
      }
    }
    return { kind: 'featurePages', pages: d.pages as readonly DecodedFeaturePage[] };
  }
  throw new TypeError('Invalid native stream result.');
}
