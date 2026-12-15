import { captureResourceFields } from '../data/ResourceRequest.js';

export type FeatureTransformProgramMode = 'stateless';

export type FeatureTransformUniformType =
  | 'f32'
  | 'i32'
  | 'u32'
  | 'vec2f'
  | 'vec3f'
  | 'vec4f'
  | 'mat4x4f';

export type FeatureTransformUniformValue =
  | number
  | readonly number[]
  | Float32Array
  | Int32Array
  | Uint32Array;

export type FeatureBoundsPolicy =
  | 'refit'
  | 'unbounded'
  | {
      readonly mode: 'bounded';
      readonly maxDisplacementMeters: number;
    };

export type NormalizedFeatureBoundsPolicy =
  | { readonly mode: 'refit' }
  | { readonly mode: 'unbounded' }
  | { readonly mode: 'bounded'; readonly maxDisplacementMeters: number };

export interface FeatureTransformProgramOptions {
  /** Optional diagnostic label shown in GPU shader labels and compilation errors. */
  readonly id?: string;
  /** Execution mode; S2 supports stateless pure-function evaluation (S3 extends stateful). */
  readonly mode?: FeatureTransformProgramMode;
  /** Optional pure WGSL helper functions placed above computeFeature. */
  readonly helpersWgsl?: string;
  /**
   * Body (or full declaration) of `fn computeFeature(ctx: FeatureContext, u: UserUniforms) -> FeatureOutput`.
   * If `fn computeFeature` is omitted, the string is treated as the body of `computeFeature`.
   */
  readonly wgsl: string;
  /** Named std140 uniform schema accessible through `u.<name>` in WGSL. */
  readonly uniforms?: Readonly<Record<string, FeatureTransformUniformType>>;
  /** Optional initial values for declared uniforms; unspecified fields default to zero. */
  readonly initialUniforms?: Readonly<Record<string, FeatureTransformUniformValue>>;
  /**
   * Optional world ECEF reference anchor [x, y, z] in Float64 meters (e.g. shell impact point or tornado center).
   * Subtracted on CPU in Float64 per component so `ctx.worldPos` stays sub-millimeter accurate.
   */
  readonly originEcef?: readonly [number, number, number];
  /** Visibility, frustum, and CPU residency policy for displaced features; defaults to 'refit'. */
  readonly boundsPolicy?: FeatureBoundsPolicy;
  /** Optional subset of modelIds to participate; omitted applies to all loaded models. */
  readonly modelIds?: readonly number[];
  /** Whether the program starts enabled; defaults to true. */
  readonly enabled?: boolean;
}

export interface NormalizedFeatureUniformField {
  readonly name: string;
  readonly type: FeatureTransformUniformType;
  readonly byteOffset: number;
  readonly byteSize: number;
  readonly components: number;
}

export interface NormalizedFeatureUniformLayout {
  readonly fields: readonly NormalizedFeatureUniformField[];
  readonly byteLength: number;
}

export interface NormalizedFeatureTransformProgramOptions {
  readonly id: string;
  readonly mode: FeatureTransformProgramMode;
  readonly helpersWgsl: string;
  readonly wgsl: string;
  readonly uniformLayout: NormalizedFeatureUniformLayout;
  readonly initialUniformBytes: Uint8Array;
  readonly originEcef?: readonly [number, number, number] | undefined;
  readonly boundsPolicy: NormalizedFeatureBoundsPolicy;
  readonly modelIds?: readonly number[] | undefined;
  readonly enabled: boolean;
}

export interface FeatureTransformProgramPatch {
  readonly enabled?: boolean;
  readonly uniformBytes?: Uint8Array;
  readonly originEcef?: readonly [number, number, number] | null;
  readonly boundsPolicy?: NormalizedFeatureBoundsPolicy;
}

export const MAXIMUM_FEATURE_PROGRAM_WGSL_CHARS = 32_768;
export const MAXIMUM_FEATURE_PROGRAM_UNIFORM_BYTES = 4096;
export const MAXIMUM_FEATURE_PROGRAM_UNIFORM_FIELDS = 64;

const IDENT_RE = /^[A-Za-z][A-Za-z0-9_]*$/;
const VALID_UNIFORM_TYPES = new Set<FeatureTransformUniformType>([
  'f32',
  'i32',
  'u32',
  'vec2f',
  'vec3f',
  'vec4f',
  'mat4x4f',
]);

const WGSL_RESERVED_FIELD_NAMES = new Set([
  'alias',
  'break',
  'case',
  'const',
  'const_assert',
  'continue',
  'continuing',
  'default',
  'diagnostic',
  'discard',
  'else',
  'enable',
  'false',
  'fn',
  'for',
  'if',
  'let',
  'loop',
  'override',
  'requires',
  'return',
  'struct',
  'switch',
  'true',
  'var',
  'while',
]);

const programFields = new Set([
  'id',
  'mode',
  'helpersWgsl',
  'wgsl',
  'uniforms',
  'initialUniforms',
  'originEcef',
  'boundsPolicy',
  'modelIds',
  'enabled',
]);

const boundedPolicyFields = new Set(['mode', 'maxDisplacementMeters']);

function _uniformTypeInfo(type: FeatureTransformUniformType): {
  readonly align: number;
  readonly size: number;
  readonly components: number;
} {
  switch (type) {
    case 'f32':
    case 'i32':
    case 'u32':
      return { align: 4, size: 4, components: 1 };
    case 'vec2f':
      return { align: 8, size: 8, components: 2 };
    case 'vec3f':
      return { align: 16, size: 12, components: 3 };
    case 'vec4f':
      return { align: 16, size: 16, components: 4 };
    case 'mat4x4f':
      return { align: 16, size: 64, components: 16 };
  }
}

/** Validate and normalize a FeatureBoundsPolicy ('refit' | 'unbounded' | { mode: 'bounded', maxDisplacementMeters }). */
export function readFeatureBoundsPolicy(value: unknown): NormalizedFeatureBoundsPolicy {
  if (value === undefined || value === 'refit') {
    return Object.freeze({ mode: 'refit' as const });
  }
  if (value === 'unbounded') {
    return Object.freeze({ mode: 'unbounded' as const });
  }
  const raw = captureResourceFields(value, boundedPolicyFields, 'feature bounds policy');
  if (raw.mode !== 'bounded') {
    throw new TypeError("Feature boundsPolicy object must specify mode: 'bounded'.");
  }
  const d = raw.maxDisplacementMeters;
  if (typeof d !== 'number' || !Number.isFinite(d) || d < 0 || d > 1_000_000) {
    throw new RangeError('Feature boundsPolicy.maxDisplacementMeters must be a finite number in [0, 1000000].');
  }
  return Object.freeze({ mode: 'bounded' as const, maxDisplacementMeters: d });
}

/** Build a std140-aligned uniform layout from a user schema record (always >= 16 bytes for WebGPU minBindingSize). */
export function buildFeatureUniformLayout(
  schema: unknown
): NormalizedFeatureUniformLayout {
  if (schema === undefined) {
    return Object.freeze({ fields: Object.freeze([]), byteLength: 16 });
  }
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
    throw new TypeError('FeatureTransformProgram uniforms must be a plain record of name -> WGSL type.');
  }
  const entries = Object.entries(schema as Record<string, unknown>);
  if (entries.length > MAXIMUM_FEATURE_PROGRAM_UNIFORM_FIELDS) {
    throw new RangeError(
      `FeatureTransformProgram declares ${entries.length} uniform fields (max ${MAXIMUM_FEATURE_PROGRAM_UNIFORM_FIELDS}).`
    );
  }
  const fields: NormalizedFeatureUniformField[] = [];
  let cursor = 0;
  for (let i = 0; i < entries.length; i++) {
    const [name, rawType] = entries[i]!;
    if (!IDENT_RE.test(name) || name.startsWith('_mz_') || WGSL_RESERVED_FIELD_NAMES.has(name)) {
      throw new TypeError(`Invalid FeatureTransformProgram uniform field name: "${name}".`);
    }
    if (typeof rawType !== 'string' || !VALID_UNIFORM_TYPES.has(rawType as FeatureTransformUniformType)) {
      throw new TypeError(
        `Unsupported uniform type "${String(rawType)}" for field "${name}". Supported: f32, i32, u32, vec2f, vec3f, vec4f, mat4x4f.`
      );
    }
    const type = rawType as FeatureTransformUniformType;
    const info = _uniformTypeInfo(type);
    cursor = Math.ceil(cursor / info.align) * info.align;
    fields.push(
      Object.freeze({
        name,
        type,
        byteOffset: cursor,
        byteSize: info.size,
        components: info.components,
      })
    );
    cursor += info.size;
  }
  const byteLength = Math.max(16, Math.ceil(cursor / 16) * 16);
  if (byteLength > MAXIMUM_FEATURE_PROGRAM_UNIFORM_BYTES) {
    throw new RangeError(
      `FeatureTransformProgram uniform buffer size (${byteLength} B) exceeds limit (${MAXIMUM_FEATURE_PROGRAM_UNIFORM_BYTES} B).`
    );
  }
  return Object.freeze({
    fields: Object.freeze(fields),
    byteLength,
  });
}

/**
 * Pack named uniform values into a std140 byte buffer according to a validated layout.
 * @param layout Normalized std140 uniform layout.
 * @param values Partial or full map of field name -> numeric/vector/matrix value.
 * @param target Optional existing byte buffer to patch in place (preserves unspecified fields).
 * @returns Cloned or newly allocated Uint8Array ready for queue.writeBuffer / structured clone.
 */
export function packFeatureTransformUniforms(
  layout: NormalizedFeatureUniformLayout,
  values: unknown,
  target?: Uint8Array
): Uint8Array {
  const bytes =
    target !== undefined && target.byteLength === layout.byteLength
      ? new Uint8Array(target)
      : new Uint8Array(layout.byteLength);
  if (values === undefined) {
    return bytes;
  }
  if (typeof values !== 'object' || values === null || Array.isArray(values)) {
    throw new TypeError('FeatureTransformProgram uniform values must be a plain object.');
  }
  const byName = new Map<string, NormalizedFeatureUniformField>();
  for (let i = 0; i < layout.fields.length; i++) {
    const f = layout.fields[i]!;
    byName.set(f.name, f);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (const [name, rawVal] of Object.entries(values as Record<string, unknown>)) {
    if (rawVal === undefined) {
      continue;
    }
    const field = byName.get(name);
    if (field === undefined) {
      throw new TypeError(`Unknown FeatureTransformProgram uniform field: "${name}".`);
    }
    if (field.components === 1) {
      if (typeof rawVal !== 'number' || !Number.isFinite(rawVal)) {
        throw new RangeError(`Uniform "${name}" (${field.type}) requires a finite number.`);
      }
      if (field.type === 'f32') {
        dv.setFloat32(field.byteOffset, rawVal, true);
      } else if (field.type === 'i32') {
        if (!Number.isInteger(rawVal) || rawVal < -0x80000000 || rawVal > 0x7fffffff) {
          throw new RangeError(`Uniform "${name}" (i32) must be a 32-bit signed integer.`);
        }
        dv.setInt32(field.byteOffset, rawVal, true);
      } else {
        if (!Number.isInteger(rawVal) || rawVal < 0 || rawVal > 0xffffffff) {
          throw new RangeError(`Uniform "${name}" (u32) must be a 32-bit unsigned integer.`);
        }
        dv.setUint32(field.byteOffset, rawVal >>> 0, true);
      }
      continue;
    }
    const isArr =
      Array.isArray(rawVal) ||
      rawVal instanceof Float32Array ||
      rawVal instanceof Int32Array ||
      rawVal instanceof Uint32Array;
    if (!isArr || rawVal.length !== field.components) {
      throw new RangeError(
        `Uniform "${name}" (${field.type}) requires ${field.components} finite numbers.`
      );
    }
    for (let c = 0; c < field.components; c++) {
      const n = Number(rawVal[c]);
      if (!Number.isFinite(n)) {
        throw new RangeError(`Uniform "${name}[${c}]" must be finite.`);
      }
      dv.setFloat32(field.byteOffset + c * 4, n, true);
    }
  }
  return bytes;
}

/** Validate a Float64 ECEF 3-vector anchor or null. */
export function readOriginEcef(
  value: unknown,
  label = 'originEcef'
): readonly [number, number, number] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError(`${label} must be a 3-element [x, y, z] finite number array.`);
  }
  const x = value[0];
  const y = value[1];
  const z = value[2];
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof z !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(z)
  ) {
    throw new RangeError(`${label} elements must be finite numbers.`);
  }
  return Object.freeze([x, y, z] as const);
}

/** Validate and normalize a stateless FeatureTransformProgramOptions object at the public API / RPC boundary. */
export function readFeatureTransformProgramOptions(
  value: unknown,
  defaultModelId?: number
): NormalizedFeatureTransformProgramOptions {
  const raw = captureResourceFields(value, programFields, 'feature transform program options');
  const id = raw.id === undefined ? 'customFeatureTransform' : raw.id;
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
    throw new TypeError('FeatureTransformProgram id must be a non-empty string (max 128 chars).');
  }
  const mode = raw.mode ?? 'stateless';
  if (mode !== 'stateless') {
    throw new TypeError(`Unsupported FeatureTransformProgram mode "${String(mode)}"; S2 supports 'stateless'.`);
  }
  const helpersWgsl = raw.helpersWgsl ?? '';
  if (typeof helpersWgsl !== 'string' || helpersWgsl.length > MAXIMUM_FEATURE_PROGRAM_WGSL_CHARS) {
    throw new TypeError(
      `FeatureTransformProgram helpersWgsl must be a string (max ${MAXIMUM_FEATURE_PROGRAM_WGSL_CHARS} chars).`
    );
  }
  const wgsl = raw.wgsl;
  if (typeof wgsl !== 'string' || wgsl.trim().length === 0 || wgsl.length > MAXIMUM_FEATURE_PROGRAM_WGSL_CHARS) {
    throw new TypeError(
      `FeatureTransformProgram wgsl must be a non-empty string (max ${MAXIMUM_FEATURE_PROGRAM_WGSL_CHARS} chars).`
    );
  }
  const uniformLayout = buildFeatureUniformLayout(raw.uniforms);
  const initialUniformBytes = packFeatureTransformUniforms(uniformLayout, raw.initialUniforms);
  const originEcef = readOriginEcef(raw.originEcef, 'originEcef');
  const boundsPolicy = readFeatureBoundsPolicy(raw.boundsPolicy);

  let modelIds: readonly number[] | undefined;
  if (defaultModelId !== undefined) {
    if (raw.modelIds !== undefined) {
      throw new TypeError('Model-scoped FeatureTransformProgram cannot specify modelIds.');
    }
    modelIds = Object.freeze([defaultModelId]);
  } else if (raw.modelIds !== undefined) {
    if (!Array.isArray(raw.modelIds) || raw.modelIds.length === 0 || raw.modelIds.length > 4096) {
      throw new RangeError('FeatureTransformProgram modelIds must be a non-empty array of model ids.');
    }
    const ids: number[] = [];
    for (let i = 0; i < raw.modelIds.length; i++) {
      const m = raw.modelIds[i];
      if (typeof m !== 'number' || !Number.isInteger(m) || m < 1 || m > 0xffffffff) {
        throw new RangeError('FeatureTransformProgram modelIds entries must be positive 32-bit integers.');
      }
      ids.push(m);
    }
    modelIds = Object.freeze(ids);
  }

  const enabled = raw.enabled ?? true;
  if (typeof enabled !== 'boolean') {
    throw new TypeError('FeatureTransformProgram enabled must be a boolean.');
  }

  return Object.freeze({
    id,
    mode,
    helpersWgsl,
    wgsl,
    uniformLayout,
    initialUniformBytes,
    ...(originEcef === undefined ? {} : { originEcef }),
    boundsPolicy,
    ...(modelIds === undefined ? {} : { modelIds }),
    enabled,
  });
}

/** Validate a normalized FeatureTransformProgramDescriptor arriving across the SceneWorker RPC boundary. */
export function readNormalizedFeatureTransformProgramOptions(
  value: unknown
): NormalizedFeatureTransformProgramOptions {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('Normalized feature transform program descriptor must be an object.');
  }
  const obj = value as Record<string, unknown>;
  const rawLayout = obj.uniformLayout as { fields?: unknown; byteLength?: unknown } | undefined;
  const schema: Record<string, FeatureTransformUniformType> = {};
  if (rawLayout !== undefined && Array.isArray(rawLayout.fields)) {
    for (let i = 0; i < rawLayout.fields.length; i++) {
      const f = rawLayout.fields[i] as { name?: unknown; type?: unknown } | undefined;
      if (typeof f?.name !== 'string' || typeof f?.type !== 'string') {
        throw new TypeError('Malformed feature transform uniform layout field.');
      }
      schema[f.name] = f.type as FeatureTransformUniformType;
    }
  }
  const boundsPolicyInput =
    typeof obj.boundsPolicy === 'object' && obj.boundsPolicy !== null
      ? (obj.boundsPolicy as { mode?: unknown; maxDisplacementMeters?: unknown }).mode === 'bounded'
        ? obj.boundsPolicy
        : (obj.boundsPolicy as { mode?: unknown }).mode
      : obj.boundsPolicy;
  const base = readFeatureTransformProgramOptions({
    id: obj.id,
    mode: obj.mode,
    helpersWgsl: obj.helpersWgsl,
    wgsl: obj.wgsl,
    uniforms: Object.keys(schema).length > 0 ? schema : undefined,
    originEcef: obj.originEcef,
    boundsPolicy: boundsPolicyInput,
    modelIds: obj.modelIds,
    enabled: obj.enabled,
  });
  const rawBytes = obj.initialUniformBytes;
  if (!(rawBytes instanceof Uint8Array) || rawBytes.byteLength !== base.uniformLayout.byteLength) {
    throw new RangeError('Normalized feature transform initialUniformBytes does not match uniformLayout byteLength.');
  }
  return Object.freeze({
    ...base,
    initialUniformBytes: new Uint8Array(rawBytes),
  });
}
