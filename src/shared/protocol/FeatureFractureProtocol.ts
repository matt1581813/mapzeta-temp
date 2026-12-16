/**
 * Shared protocol types and runtime ingress validators for primitive-level feature fracturing
 * (Resource Worker real-time slicing and future offline MZFR package consumption).
 */

import {
  isDestructionMaterialKind,
  isResolvedDestructionMaterial,
  type DestructionMaterialKind,
  type ResolvedDestructionMaterial,
} from '../destruction/DestructionMaterialPresets.js';
import {
  isBuiltinDestructionMaterialId,
  isValidDestructionMaterialId,
  readResolvedSliceMaterialParams,
  type ResolvedSliceMaterialParams,
} from '../destruction/DestructionMaterialProtocol.js';

export type FracturePattern = 'auto' | 'radialGlass' | 'voronoiSolid' | 'woodSplinter' | 'clusterSplit';
export type ResolvedFracturePattern = Exclude<FracturePattern, 'auto'>;
export type FractureSurfaceKind = 'exterior' | 'interior';
export type FractureSleepState = 'idle' | 'active' | 'sleepPending' | 'sleeping';
export type FracturePhysicsBackendMode = 'gpu' | 'wasm-rapier';

export const FRACTURE_MIN_PIECES = 2;
export const FRACTURE_MAX_PIECES = 128;
export const FRACTURE_DEFAULT_PIECES = 32;
export const FRACTURE_DEFAULT_IMPULSE = 14.0;
export const FRACTURE_DEFAULT_ANGULAR_IMPULSE = 7.5;
export const FRACTURE_DEFAULT_GRAVITY = 9.81;
export const FRACTURE_MAX_LEVEL = 4;

export interface FeatureFractureOptions {
  readonly pattern?: FracturePattern | undefined;
  /** Physical material preset driving fracture cleavage, mass, bounce, friction, and impact toughness (default `'auto'`). */
  readonly material?: DestructionMaterialKind | undefined;
  readonly pieceCount?: number | undefined;
  /** Scale-adaptive fracture density percentage in [0.05, 1.0] (overrides fixed pieceCount when set). */
  readonly fractureDensity?: number | undefined;
  readonly impulse?: number | undefined;
  readonly angularImpulse?: number | undefined;
  readonly gravity?: number | undefined;
  readonly impactPoint?: readonly [number, number, number] | undefined;
  readonly impactNormal?: readonly [number, number, number] | undefined;
  readonly interiorColor?: readonly [number, number, number, number] | undefined;
  readonly seed?: number | undefined;
  readonly allowSecondaryFracture?: boolean | undefined;
  readonly maxFractureLevel?: number | undefined;
  /** Internal inline material snapshot forwarded from Scene Worker to Resource Worker to eliminate cross-worker races. */
  readonly resolvedMaterial?: ResolvedSliceMaterialParams | undefined;
}

export interface NormalizedFeatureFractureOptions {
  readonly pattern: FracturePattern;
  readonly material: DestructionMaterialKind;
  readonly pieceCount: number;
  readonly fractureDensity?: number | undefined;
  readonly impulse: number;
  readonly angularImpulse: number;
  readonly gravity: number;
  readonly impactPoint?: readonly [number, number, number] | undefined;
  readonly impactNormal?: readonly [number, number, number] | undefined;
  readonly interiorColor?: readonly [number, number, number, number] | undefined;
  readonly seed?: number | undefined;
  readonly allowSecondaryFracture: boolean;
  readonly maxFractureLevel: number;
  readonly resolvedMaterial?: ResolvedSliceMaterialParams | undefined;
}

export interface FeatureFractureResult {
  readonly fractureId: number;
  readonly modelId: number;
  readonly pieceCount: number;
  readonly triangleCount: number;
  readonly pattern: ResolvedFracturePattern;
  readonly material?: ResolvedDestructionMaterial | undefined;
  readonly fractureLevel: number;
  readonly translucent: boolean;
  readonly hitKind: 'mztt' | 'gltf' | 'fracture';
  readonly featureId?: number | bigint | undefined;
  readonly sourceMesh?: number | undefined;
  readonly sourcePrimitive?: number | undefined;
  readonly parentPieceId?: number | undefined;
  readonly impactPoint?: readonly [number, number, number] | undefined;
  readonly extractMs: number;
  readonly fractureMs: number;
}

export interface FeatureFractureRuntimeSnapshot {
  readonly activeFractures: number;
  readonly totalPieces: number;
  readonly opaquePieces: number;
  readonly glassPieces: number;
  readonly activePhysicsPieces: number;
  readonly sleepState: FractureSleepState;
  readonly simulationTick: number;
  readonly wakeRevision: number;
  readonly dispatchCount: number;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly recycledFractures: number;
  readonly physicsBackend?: 'gpu-compute' | 'wasm-rapier' | 'gpu-analytic' | undefined;
  readonly rigidBodyImpacts?: number | undefined;
  readonly rigidBodyStepMs?: number | undefined;
  readonly activeFields?: number | undefined;
  readonly autoSecondaryFractures?: number | undefined;
  readonly staticProxyCount?: number | undefined;
}

/**
 * Standard zero-copy fracture geometry package transferred from Resource Worker to Scene Worker.
 * Both real-time slicing and future offline MZFR packages emit this identical payload.
 */
export interface FracturePackagePayload {
  readonly pattern: ResolvedFracturePattern;
  readonly pieceCount: number;
  readonly sourceTriangleCount: number;
  readonly extractMs: number;
  readonly fractureMs: number;
  readonly impactLocal: readonly [number, number, number];
  readonly impactNormalLocal: readonly [number, number, number];
  /** Piece-local vertex positions relative to each piece's own centroid (length = vertexCount * 3). */
  readonly positions: Float32Array<ArrayBuffer>;
  /** Unit vertex normals in parent local frame (length = vertexCount * 3). */
  readonly normals: Float32Array<ArrayBuffer>;
  /** Packed (localPieceIndex & 0xffff) | ((surfaceKind & 1) << 16); 0=exterior, 1=interior. */
  readonly vertexMeta: Uint32Array<ArrayBuffer>;
  /** Triangle list indices referencing the shared vertex buffer. */
  readonly indices: Uint32Array<ArrayBuffer>;
  /** Piece centroids in parent local coordinates (length = pieceCount * 3). */
  readonly pieceCentroids: Float32Array<ArrayBuffer>;
  /** Piece half-extents + bounding radius [hx, hy, hz, radius] (length = pieceCount * 4). */
  readonly pieceExtents: Float32Array<ArrayBuffer>;
  /** Initial linear impulse velocity + mass [vx, vy, vz, mass] in parent local frame (length = pieceCount * 4). */
  readonly pieceVelocities: Float32Array<ArrayBuffer>;
  /** Initial angular velocity [wx, wy, wz] in parent local frame (length = pieceCount * 3). */
  readonly pieceAngularVelocities: Float32Array<ArrayBuffer>;
}

const VALID_PATTERNS = new Set<FracturePattern>([
  'auto',
  'radialGlass',
  'voronoiSolid',
  'woodSplinter',
  'clusterSplit',
]);
const VALID_RESOLVED_PATTERNS = new Set<ResolvedFracturePattern>([
  'radialGlass',
  'voronoiSolid',
  'woodSplinter',
  'clusterSplit',
]);
const VALID_SLEEP_STATES = new Set<FractureSleepState>(['idle', 'active', 'sleepPending', 'sleeping']);

function _readVec3(value: unknown, label: string): readonly [number, number, number] {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError(`${label} must be a 3-element numeric tuple.`);
  }
  const x = value[0];
  const y = value[1];
  const z = value[2];
  if (
    typeof x !== 'number' ||
    !Number.isFinite(x) ||
    typeof y !== 'number' ||
    !Number.isFinite(y) ||
    typeof z !== 'number' ||
    !Number.isFinite(z)
  ) {
    throw new TypeError(`${label} must contain finite numbers.`);
  }
  return [x, y, z];
}

function _readColorRgba(value: unknown, label: string): readonly [number, number, number, number] {
  if (!Array.isArray(value) || value.length !== 4) {
    throw new TypeError(`${label} must be a 4-element numeric RGBA tuple.`);
  }
  const out: number[] = [];
  for (let i = 0; i < 4; i++) {
    const v = value[i];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
      throw new TypeError(`${label}[${i}] must be a non-negative finite number.`);
    }
    out.push(i === 3 ? Math.min(1, v) : v);
  }
  return [out[0]!, out[1]!, out[2]!, out[3]!];
}

function _readFiniteNumber(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new RangeError(`${label} must be a finite number in [${min}, ${max}].`);
  }
  return value;
}

export interface ReadFeatureFractureOptionsContext {
  readonly knownMaterials?: { has(id: string): boolean } | undefined;
  /** Internal wire ingress flag: validates material syntax while deferring existence checks to the Worker store. */
  readonly allowCustomIds?: boolean | undefined;
}

/** Validate and normalize user-supplied fracture options at API/protocol ingress. */
export function readFeatureFractureOptions(
  value: unknown,
  context?: ReadFeatureFractureOptionsContext
): NormalizedFeatureFractureOptions {
  if (value === undefined || value === null) {
    return {
      pattern: 'auto',
      material: 'auto',
      pieceCount: FRACTURE_DEFAULT_PIECES,
      impulse: FRACTURE_DEFAULT_IMPULSE,
      angularImpulse: FRACTURE_DEFAULT_ANGULAR_IMPULSE,
      gravity: FRACTURE_DEFAULT_GRAVITY,
      allowSecondaryFracture: true,
      maxFractureLevel: 2,
    };
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('FeatureFractureOptions must be a plain object.');
  }
  const raw = value as Record<string, unknown>;
  const pattern = raw.pattern === undefined ? 'auto' : (raw.pattern as FracturePattern);
  if (typeof pattern !== 'string' || !VALID_PATTERNS.has(pattern)) {
    throw new TypeError(`Unsupported fracture pattern: ${String(raw.pattern)}.`);
  }
  const resolvedMaterial =
    raw.resolvedMaterial === undefined ? undefined : readResolvedSliceMaterialParams(raw.resolvedMaterial);
  const material: DestructionMaterialKind =
    raw.material === undefined ? 'auto' : (raw.material as DestructionMaterialKind);
  const materialAllowed =
    material === 'auto' ||
    isBuiltinDestructionMaterialId(material) ||
    (isValidDestructionMaterialId(material) &&
      (context?.allowCustomIds === true ||
        context?.knownMaterials?.has(material) === true ||
        resolvedMaterial?.id === material));
  if (!materialAllowed) {
    throw new TypeError(`Unsupported fracture material preset: ${String(raw.material)}.`);
  }
  const pieceCount =
    raw.pieceCount === undefined
      ? FRACTURE_DEFAULT_PIECES
      : _readFiniteNumber(raw.pieceCount, FRACTURE_MIN_PIECES, FRACTURE_MAX_PIECES, 'pieceCount');
  if (!Number.isInteger(pieceCount)) {
    throw new RangeError('pieceCount must be an integer.');
  }
  const fractureDensity =
    raw.fractureDensity === undefined
      ? undefined
      : _readFiniteNumber(raw.fractureDensity, 0.05, 1.0, 'fractureDensity');
  const impulse =
    raw.impulse === undefined ? FRACTURE_DEFAULT_IMPULSE : _readFiniteNumber(raw.impulse, 0, 120, 'impulse');
  const angularImpulse =
    raw.angularImpulse === undefined
      ? FRACTURE_DEFAULT_ANGULAR_IMPULSE
      : _readFiniteNumber(raw.angularImpulse, 0, 40, 'angularImpulse');
  const gravity =
    raw.gravity === undefined ? FRACTURE_DEFAULT_GRAVITY : _readFiniteNumber(raw.gravity, 0, 50, 'gravity');
  const impactPoint = raw.impactPoint === undefined ? undefined : _readVec3(raw.impactPoint, 'impactPoint');
  const impactNormal =
    raw.impactNormal === undefined ? undefined : _readVec3(raw.impactNormal, 'impactNormal');
  const interiorColor =
    raw.interiorColor === undefined ? undefined : _readColorRgba(raw.interiorColor, 'interiorColor');
  let seed: number | undefined;
  if (raw.seed !== undefined) {
    if (typeof raw.seed !== 'number' || !Number.isSafeInteger(raw.seed)) {
      throw new TypeError('seed must be a safe integer.');
    }
    seed = raw.seed >>> 0;
  }
  const allowSecondaryFracture =
    raw.allowSecondaryFracture === undefined ? true : Boolean(raw.allowSecondaryFracture);
  const maxFractureLevel =
    raw.maxFractureLevel === undefined
      ? 2
      : _readFiniteNumber(raw.maxFractureLevel, 1, FRACTURE_MAX_LEVEL, 'maxFractureLevel');
  if (!Number.isInteger(maxFractureLevel)) {
    throw new RangeError('maxFractureLevel must be an integer.');
  }
  return {
    pattern,
    material,
    pieceCount,
    ...(fractureDensity === undefined ? {} : { fractureDensity }),
    impulse,
    angularImpulse,
    gravity,
    ...(impactPoint === undefined ? {} : { impactPoint }),
    ...(impactNormal === undefined ? {} : { impactNormal }),
    ...(interiorColor === undefined ? {} : { interiorColor }),
    ...(seed === undefined ? {} : { seed }),
    allowSecondaryFracture,
    maxFractureLevel,
    ...(resolvedMaterial === undefined ? {} : { resolvedMaterial }),
  };
}

/** Validate a FeatureFractureResult returned across the Scene Worker boundary. */
export function readFeatureFractureResult(value: unknown): FeatureFractureResult {
  if (typeof value !== 'object' || value === null) {
    throw new TypeError('Invalid fracture result.');
  }
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.fractureId !== 'number' ||
    typeof raw.modelId !== 'number' ||
    typeof raw.pieceCount !== 'number' ||
    typeof raw.triangleCount !== 'number' ||
    typeof raw.pattern !== 'string' ||
    !VALID_RESOLVED_PATTERNS.has(raw.pattern as ResolvedFracturePattern) ||
    typeof raw.fractureLevel !== 'number' ||
    typeof raw.translucent !== 'boolean' ||
    (raw.hitKind !== 'mztt' && raw.hitKind !== 'gltf' && raw.hitKind !== 'fracture') ||
    typeof raw.extractMs !== 'number' ||
    typeof raw.fractureMs !== 'number'
  ) {
    throw new TypeError('Malformed FeatureFractureResult.');
  }
  if (raw.material !== undefined && !isResolvedDestructionMaterial(raw.material)) {
    throw new TypeError(`Malformed fracture result material: ${String(raw.material)}.`);
  }
  return raw as unknown as FeatureFractureResult;
}

/** Validate a FeatureFractureRuntimeSnapshot returned by inspectFractures(). */
export function readFeatureFractureRuntimeSnapshot(value: unknown): FeatureFractureRuntimeSnapshot {
  if (typeof value !== 'object' || value === null) {
    throw new TypeError('Invalid fracture runtime snapshot.');
  }
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.activeFractures !== 'number' ||
    typeof raw.totalPieces !== 'number' ||
    typeof raw.opaquePieces !== 'number' ||
    typeof raw.glassPieces !== 'number' ||
    typeof raw.activePhysicsPieces !== 'number' ||
    typeof raw.sleepState !== 'string' ||
    !VALID_SLEEP_STATES.has(raw.sleepState as FractureSleepState) ||
    typeof raw.simulationTick !== 'number' ||
    typeof raw.wakeRevision !== 'number' ||
    typeof raw.dispatchCount !== 'number' ||
    typeof raw.vertexCount !== 'number' ||
    typeof raw.indexCount !== 'number' ||
    typeof raw.recycledFractures !== 'number'
  ) {
    throw new TypeError('Malformed FeatureFractureRuntimeSnapshot.');
  }
  return raw as unknown as FeatureFractureRuntimeSnapshot;
}

/** Validate a transferred FracturePackagePayload arriving over MessagePort. */
export function readFracturePackagePayload(value: unknown): FracturePackagePayload {
  if (typeof value !== 'object' || value === null) {
    throw new TypeError('Invalid FracturePackagePayload.');
  }
  const p = value as Partial<FracturePackagePayload>;
  if (
    typeof p.pattern !== 'string' ||
    !VALID_RESOLVED_PATTERNS.has(p.pattern) ||
    typeof p.pieceCount !== 'number' ||
    !Number.isSafeInteger(p.pieceCount) ||
    p.pieceCount < 0 ||
    typeof p.sourceTriangleCount !== 'number' ||
    typeof p.extractMs !== 'number' ||
    typeof p.fractureMs !== 'number' ||
    !(p.positions instanceof Float32Array && p.positions.buffer instanceof ArrayBuffer) ||
    !(p.normals instanceof Float32Array && p.normals.buffer instanceof ArrayBuffer) ||
    !(p.vertexMeta instanceof Uint32Array && p.vertexMeta.buffer instanceof ArrayBuffer) ||
    !(p.indices instanceof Uint32Array && p.indices.buffer instanceof ArrayBuffer) ||
    !(p.pieceCentroids instanceof Float32Array && p.pieceCentroids.buffer instanceof ArrayBuffer) ||
    !(p.pieceExtents instanceof Float32Array && p.pieceExtents.buffer instanceof ArrayBuffer) ||
    !(p.pieceVelocities instanceof Float32Array && p.pieceVelocities.buffer instanceof ArrayBuffer) ||
    !(
      p.pieceAngularVelocities instanceof Float32Array &&
      p.pieceAngularVelocities.buffer instanceof ArrayBuffer
    )
  ) {
    throw new TypeError('Invalid transferred FracturePackagePayload buffers.');
  }
  const impactLocal = _readVec3(p.impactLocal, 'impactLocal');
  const impactNormalLocal = _readVec3(p.impactNormalLocal, 'impactNormalLocal');
  const vCount = p.vertexMeta.length;
  if (
    p.positions.length !== vCount * 3 ||
    p.normals.length !== vCount * 3 ||
    p.indices.length % 3 !== 0 ||
    p.pieceCentroids.length !== p.pieceCount * 3 ||
    p.pieceExtents.length !== p.pieceCount * 4 ||
    p.pieceVelocities.length !== p.pieceCount * 4 ||
    p.pieceAngularVelocities.length !== p.pieceCount * 3
  ) {
    throw new RangeError('Inconsistent FracturePackagePayload array dimensions.');
  }
  return {
    pattern: p.pattern,
    pieceCount: p.pieceCount,
    sourceTriangleCount: p.sourceTriangleCount,
    extractMs: p.extractMs,
    fractureMs: p.fractureMs,
    impactLocal,
    impactNormalLocal,
    positions: p.positions,
    normals: p.normals,
    vertexMeta: p.vertexMeta,
    indices: p.indices,
    pieceCentroids: p.pieceCentroids,
    pieceExtents: p.pieceExtents,
    pieceVelocities: p.pieceVelocities,
    pieceAngularVelocities: p.pieceAngularVelocities,
  };
}

/** Collect unique underlying ArrayBuffers of a FracturePackagePayload for zero-copy postMessage transfer. */
export function collectFracturePackageTransferables(pkg: FracturePackagePayload): ArrayBuffer[] {
  const unique = new Set<ArrayBuffer>([
    pkg.positions.buffer,
    pkg.normals.buffer,
    pkg.vertexMeta.buffer,
    pkg.indices.buffer,
    pkg.pieceCentroids.buffer,
    pkg.pieceExtents.buffer,
    pkg.pieceVelocities.buffer,
    pkg.pieceAngularVelocities.buffer,
  ]);
  return [...unique];
}
