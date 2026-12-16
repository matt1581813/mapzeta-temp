import { captureResourceFields } from '../data/ResourceRequest.js';

export type FeatureTransformProgramMode = 'stateless' | 'stateful';

export const FEATURE_MATERIAL_UNKNOWN = 0;
export const FEATURE_MATERIAL_OPAQUE = 1;
export const FEATURE_MATERIAL_MASKED = 2;
export const FEATURE_MATERIAL_TRANSLUCENT = 3;
export const FEATURE_MATERIAL_MIXED = 4;

export type FeatureMaterialClass =
  | typeof FEATURE_MATERIAL_UNKNOWN
  | typeof FEATURE_MATERIAL_OPAQUE
  | typeof FEATURE_MATERIAL_MASKED
  | typeof FEATURE_MATERIAL_TRANSLUCENT
  | typeof FEATURE_MATERIAL_MIXED;

export type FeatureTransformSleepState = 'preparing' | 'active' | 'sleepPending' | 'sleeping';

export interface FeatureTransformProgramRuntimeSnapshot {
  readonly id: number;
  readonly label: string;
  readonly mode: FeatureTransformProgramMode;
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly sleepState: FeatureTransformSleepState;
  readonly simulationTick: number;
  readonly wakeRevision: number;
  readonly activeCount: number;
  readonly dispatchCount: number;
  readonly refitCount: number;
  /** Number of parent facade panels shattered into the GPU instanced shard pool (when active). */
  readonly gpuShatteredPanels?: number | undefined;
  /** Number of live sharp GPU glass shards currently simulated in the 65k shard pool. */
  readonly gpuActiveShards?: number | undefined;
}

export type FeatureTransformUniformType = 'f32' | 'i32' | 'u32' | 'vec2f' | 'vec3f' | 'vec4f' | 'mat4x4f';

export type FeatureTransformUniformValue =
  number | readonly number[] | Float32Array | Int32Array | Uint32Array;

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
  /** Execution mode: 'stateless' pure evaluation or 'stateful' double-buffered fixed-step GPU simulation. */
  readonly mode?: FeatureTransformProgramMode;
  /** Optional pure WGSL helper functions placed above initFeatureState / computeFeature / stepFeature. */
  readonly helpersWgsl?: string;
  /**
   * Optional stateful initializer (`fn initFeatureState(ctx: FeatureContext, u: UserUniforms) -> FeatureState`
   * or its function body operating on pre-declared `var state = zeroFeatureState()`). Ignored in stateless mode.
   */
  readonly initWgsl?: string;
  /**
   * Stateless: body or full declaration of `fn computeFeature(ctx: FeatureContext, u: UserUniforms) -> FeatureOutput`.
   * Stateful: body (mutating `state` and `out`) or full declaration of
   * `fn stepFeature(ctx: FeatureContext, u: UserUniforms, stateIn: FeatureState) -> FeatureStepResult`.
   */
  readonly wgsl: string;
  /** Stateful only: persistent vec4f state slots per feature in [1..8] (16B..128B per feature); defaults to 2. */
  readonly stateVec4s?: number;
  /** Stateful only: fixed simulation sub-step in seconds within [1/240..1/15]; defaults to 1/60. */
  readonly fixedStepSeconds?: number;
  /** Stateful only: maximum sub-steps executed per rendered frame within [1..8]; defaults to 4. */
  readonly maxSubSteps?: number;
  /** Stateful only: frame deltaTime clamp in seconds within [0.005..0.25]; defaults to 0.05. */
  readonly maxDeltaSeconds?: number;
  /** Stateful only: automatically transition to Sleeping (0 GPU dispatch) once all features report canSleep != 0; defaults to true. */
  readonly autoSleep?: boolean;
  /** Stateful only: automatically bump wakeRevision and wake sleeping simulation on setUniforms / setOriginEcef; defaults to true. */
  readonly wakeOnUniformChange?: boolean;
  /** Stateful only: start paused without advancing simulation ticks; defaults to false. */
  readonly paused?: boolean;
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
  readonly initWgsl: string;
  readonly wgsl: string;
  readonly stateVec4s: number;
  readonly fixedStepSeconds: number;
  readonly maxSubSteps: number;
  readonly maxDeltaSeconds: number;
  readonly autoSleep: boolean;
  readonly wakeOnUniformChange: boolean;
  readonly paused: boolean;
  readonly uniformLayout: NormalizedFeatureUniformLayout;
  readonly initialUniformBytes: Uint8Array;
  readonly originEcef?: readonly [number, number, number] | undefined;
  readonly boundsPolicy: NormalizedFeatureBoundsPolicy;
  readonly modelIds?: readonly number[] | undefined;
  readonly enabled: boolean;
}

export interface FeatureTransformProgramPatch {
  readonly enabled?: boolean;
  readonly paused?: boolean;
  readonly wake?: boolean;
  readonly resetState?: boolean;
  readonly uniformBytes?: Uint8Array;
  readonly originEcef?: readonly [number, number, number] | null;
  readonly boundsPolicy?: NormalizedFeatureBoundsPolicy;
}

export const MAXIMUM_FEATURE_PROGRAM_WGSL_CHARS = 32_768;
export const MAXIMUM_FEATURE_PROGRAM_UNIFORM_BYTES = 4096;
export const MAXIMUM_FEATURE_PROGRAM_UNIFORM_FIELDS = 64;
export const MAXIMUM_FEATURE_PROGRAM_STATE_VEC4S = 8;
export const DEFAULT_FEATURE_PROGRAM_STATE_VEC4S = 2;
export const DEFAULT_FEATURE_PROGRAM_FIXED_STEP_SECONDS = 1 / 60;
export const DEFAULT_FEATURE_PROGRAM_MAX_SUB_STEPS = 4;
export const DEFAULT_FEATURE_PROGRAM_MAX_DELTA_SECONDS = 0.05;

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
  'initWgsl',
  'wgsl',
  'stateVec4s',
  'fixedStepSeconds',
  'maxSubSteps',
  'maxDeltaSeconds',
  'autoSleep',
  'wakeOnUniformChange',
  'paused',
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
    throw new RangeError(
      'Feature boundsPolicy.maxDisplacementMeters must be a finite number in [0, 1000000].'
    );
  }
  return Object.freeze({ mode: 'bounded' as const, maxDisplacementMeters: d });
}

/** Build a std140-aligned uniform layout from a user schema record (always >= 16 bytes for WebGPU minBindingSize). */
export function buildFeatureUniformLayout(schema: unknown): NormalizedFeatureUniformLayout {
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
      throw new RangeError(`Uniform "${name}" (${field.type}) requires ${field.components} finite numbers.`);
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

/** Validate and normalize a FeatureTransformProgramOptions object at the public API / RPC boundary. */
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
  if (mode !== 'stateless' && mode !== 'stateful') {
    throw new TypeError(
      `Unsupported FeatureTransformProgram mode "${String(mode)}"; supported modes are 'stateless' and 'stateful'.`
    );
  }
  const helpersWgsl = raw.helpersWgsl ?? '';
  if (typeof helpersWgsl !== 'string' || helpersWgsl.length > MAXIMUM_FEATURE_PROGRAM_WGSL_CHARS) {
    throw new TypeError(
      `FeatureTransformProgram helpersWgsl must be a string (max ${MAXIMUM_FEATURE_PROGRAM_WGSL_CHARS} chars).`
    );
  }
  const initWgsl = raw.initWgsl ?? '';
  if (typeof initWgsl !== 'string' || initWgsl.length > MAXIMUM_FEATURE_PROGRAM_WGSL_CHARS) {
    throw new TypeError(
      `FeatureTransformProgram initWgsl must be a string (max ${MAXIMUM_FEATURE_PROGRAM_WGSL_CHARS} chars).`
    );
  }
  const wgsl = raw.wgsl;
  if (
    typeof wgsl !== 'string' ||
    wgsl.trim().length === 0 ||
    wgsl.length > MAXIMUM_FEATURE_PROGRAM_WGSL_CHARS
  ) {
    throw new TypeError(
      `FeatureTransformProgram wgsl must be a non-empty string (max ${MAXIMUM_FEATURE_PROGRAM_WGSL_CHARS} chars).`
    );
  }
  const stateVec4s = raw.stateVec4s ?? DEFAULT_FEATURE_PROGRAM_STATE_VEC4S;
  if (
    typeof stateVec4s !== 'number' ||
    !Number.isInteger(stateVec4s) ||
    stateVec4s < 1 ||
    stateVec4s > MAXIMUM_FEATURE_PROGRAM_STATE_VEC4S
  ) {
    throw new RangeError(
      `FeatureTransformProgram stateVec4s must be an integer in [1, ${MAXIMUM_FEATURE_PROGRAM_STATE_VEC4S}].`
    );
  }
  const fixedStepSeconds = raw.fixedStepSeconds ?? DEFAULT_FEATURE_PROGRAM_FIXED_STEP_SECONDS;
  if (
    typeof fixedStepSeconds !== 'number' ||
    !Number.isFinite(fixedStepSeconds) ||
    fixedStepSeconds < 1 / 240 - 1e-6 ||
    fixedStepSeconds > 1 / 15 + 1e-6
  ) {
    throw new RangeError('FeatureTransformProgram fixedStepSeconds must be finite in [1/240, 1/15].');
  }
  const maxSubSteps = raw.maxSubSteps ?? DEFAULT_FEATURE_PROGRAM_MAX_SUB_STEPS;
  if (
    typeof maxSubSteps !== 'number' ||
    !Number.isInteger(maxSubSteps) ||
    maxSubSteps < 1 ||
    maxSubSteps > 8
  ) {
    throw new RangeError('FeatureTransformProgram maxSubSteps must be an integer in [1, 8].');
  }
  const maxDeltaSeconds = raw.maxDeltaSeconds ?? DEFAULT_FEATURE_PROGRAM_MAX_DELTA_SECONDS;
  if (
    typeof maxDeltaSeconds !== 'number' ||
    !Number.isFinite(maxDeltaSeconds) ||
    maxDeltaSeconds < 0.005 ||
    maxDeltaSeconds > 0.25
  ) {
    throw new RangeError('FeatureTransformProgram maxDeltaSeconds must be finite in [0.005, 0.25].');
  }
  const autoSleep = raw.autoSleep ?? true;
  if (typeof autoSleep !== 'boolean') {
    throw new TypeError('FeatureTransformProgram autoSleep must be a boolean.');
  }
  const wakeOnUniformChange = raw.wakeOnUniformChange ?? true;
  if (typeof wakeOnUniformChange !== 'boolean') {
    throw new TypeError('FeatureTransformProgram wakeOnUniformChange must be a boolean.');
  }
  const paused = raw.paused ?? false;
  if (typeof paused !== 'boolean') {
    throw new TypeError('FeatureTransformProgram paused must be a boolean.');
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
    initWgsl,
    wgsl,
    stateVec4s,
    fixedStepSeconds,
    maxSubSteps,
    maxDeltaSeconds,
    autoSleep,
    wakeOnUniformChange,
    paused,
    uniformLayout,
    initialUniformBytes,
    ...(originEcef === undefined ? {} : { originEcef }),
    boundsPolicy,
    ...(modelIds === undefined ? {} : { modelIds }),
    enabled,
  });
}

/** Validate a runtime snapshot received from Scene Worker via inspectModelFeatureTransformProgram. */
export function readFeatureTransformProgramRuntimeSnapshot(
  value: unknown
): FeatureTransformProgramRuntimeSnapshot | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'object' || value === undefined || Array.isArray(value)) {
    throw new TypeError('FeatureTransformProgram runtime snapshot must be an object or null.');
  }
  const r = value as Record<string, unknown>;
  if (
    typeof r.id !== 'number' ||
    !Number.isSafeInteger(r.id) ||
    r.id < 0 ||
    typeof r.label !== 'string' ||
    (r.mode !== 'stateless' && r.mode !== 'stateful') ||
    typeof r.enabled !== 'boolean' ||
    typeof r.paused !== 'boolean' ||
    (r.sleepState !== 'preparing' &&
      r.sleepState !== 'active' &&
      r.sleepState !== 'sleepPending' &&
      r.sleepState !== 'sleeping') ||
    typeof r.simulationTick !== 'number' ||
    !Number.isSafeInteger(r.simulationTick) ||
    r.simulationTick < 0 ||
    typeof r.wakeRevision !== 'number' ||
    !Number.isSafeInteger(r.wakeRevision) ||
    r.wakeRevision < 0 ||
    typeof r.activeCount !== 'number' ||
    !Number.isSafeInteger(r.activeCount) ||
    r.activeCount < 0 ||
    typeof r.dispatchCount !== 'number' ||
    !Number.isSafeInteger(r.dispatchCount) ||
    r.dispatchCount < 0 ||
    typeof r.refitCount !== 'number' ||
    !Number.isSafeInteger(r.refitCount) ||
    r.refitCount < 0
  ) {
    throw new TypeError('Malformed FeatureTransformProgram runtime snapshot.');
  }
  const gpuShatteredPanels =
    r.gpuShatteredPanels === undefined
      ? undefined
      : typeof r.gpuShatteredPanels === 'number' &&
          Number.isSafeInteger(r.gpuShatteredPanels) &&
          r.gpuShatteredPanels >= 0
        ? r.gpuShatteredPanels
        : undefined;
  const gpuActiveShards =
    r.gpuActiveShards === undefined
      ? undefined
      : typeof r.gpuActiveShards === 'number' &&
          Number.isSafeInteger(r.gpuActiveShards) &&
          r.gpuActiveShards >= 0
        ? r.gpuActiveShards
        : undefined;
  return Object.freeze({
    id: r.id,
    label: r.label,
    mode: r.mode,
    enabled: r.enabled,
    paused: r.paused,
    sleepState: r.sleepState,
    simulationTick: r.simulationTick,
    wakeRevision: r.wakeRevision,
    activeCount: r.activeCount,
    dispatchCount: r.dispatchCount,
    refitCount: r.refitCount,
    ...(gpuShatteredPanels === undefined ? {} : { gpuShatteredPanels }),
    ...(gpuActiveShards === undefined ? {} : { gpuActiveShards }),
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
    initWgsl: obj.initWgsl,
    wgsl: obj.wgsl,
    stateVec4s: obj.stateVec4s,
    fixedStepSeconds: obj.fixedStepSeconds,
    maxSubSteps: obj.maxSubSteps,
    maxDeltaSeconds: obj.maxDeltaSeconds,
    autoSleep: obj.autoSleep,
    wakeOnUniformChange: obj.wakeOnUniformChange,
    paused: obj.paused,
    uniforms: Object.keys(schema).length > 0 ? schema : undefined,
    originEcef: obj.originEcef,
    boundsPolicy: boundsPolicyInput,
    modelIds: obj.modelIds,
    enabled: obj.enabled,
  });
  const rawBytes = obj.initialUniformBytes;
  if (!(rawBytes instanceof Uint8Array) || rawBytes.byteLength !== base.uniformLayout.byteLength) {
    throw new RangeError(
      'Normalized feature transform initialUniformBytes does not match uniformLayout byteLength.'
    );
  }
  return Object.freeze({
    ...base,
    initialUniformBytes: new Uint8Array(rawBytes),
  });
}
