import { PreparedResourceIds } from './PreparedResourceIds.js';
import { captureShaderData, createShaderDiagnostic } from './ShaderDiagnostic.js';
import type { DiagnosticJson, ShaderDiagnostic, ShaderStage } from './ShaderDiagnostic.js';

export type ShaderLimitName = Exclude<keyof GPUSupportedLimits, '__brand'>;
/** One immutable WGSL stage plus CPU provenance and explicit granted-device requirements. */
export interface ShaderSource {
  readonly key: string;
  readonly id: string;
  readonly revision?: number | string;
  readonly stage: ShaderStage;
  readonly code: string;
  readonly entryPoints: readonly string[];
  readonly diagnostics: readonly ShaderDiagnostic[];
  readonly sampledTextures: readonly string[];
  readonly requiredFeatures: readonly string[];
  readonly requiredLimits: Readonly<Partial<Record<ShaderLimitName, number>>>;
  readonly sourceMap?: DiagnosticJson;
}
const sourceIds = new PreparedResourceIds();
const ownedSources = new WeakSet<object>();
const sourceFields = new Set([
  'id',
  'revision',
  'stage',
  'code',
  'entryPoints',
  'diagnostics',
  'sampledTextures',
  'requiredFeatures',
  'requiredLimits',
  'sourceMap',
]);
const limitNames = new Set<ShaderLimitName>([
  'maxTextureDimension1D',
  'maxTextureDimension2D',
  'maxTextureDimension3D',
  'maxTextureArrayLayers',
  'maxBindGroups',
  'maxBindGroupsPlusVertexBuffers',
  'maxBindingsPerBindGroup',
  'maxDynamicUniformBuffersPerPipelineLayout',
  'maxDynamicStorageBuffersPerPipelineLayout',
  'maxSampledTexturesPerShaderStage',
  'maxSamplersPerShaderStage',
  'maxStorageBuffersPerShaderStage',
  'maxStorageBuffersInVertexStage',
  'maxStorageBuffersInFragmentStage',
  'maxStorageTexturesPerShaderStage',
  'maxStorageTexturesInVertexStage',
  'maxStorageTexturesInFragmentStage',
  'maxUniformBuffersPerShaderStage',
  'maxUniformBufferBindingSize',
  'maxStorageBufferBindingSize',
  'minUniformBufferOffsetAlignment',
  'minStorageBufferOffsetAlignment',
  'maxVertexBuffers',
  'maxBufferSize',
  'maxVertexAttributes',
  'maxVertexBufferArrayStride',
  'maxInterStageShaderVariables',
  'maxColorAttachments',
  'maxColorAttachmentBytesPerSample',
  'maxComputeWorkgroupStorageSize',
  'maxComputeInvocationsPerWorkgroup',
  'maxComputeWorkgroupSizeX',
  'maxComputeWorkgroupSizeY',
  'maxComputeWorkgroupSizeZ',
  'maxComputeWorkgroupsPerDimension',
  'maxImmediateSize',
]);

/**
 * Admit unknown WGSL source data, detach all mutable metadata, then compute its preparation identity.
 * @param options id/stage/code/entryPoints plus optional revision, CPU diagnostics, line map and granted-device requirements.
 * @returns Branded immutable CPU source. Labels/native handles and caller-provided keys are not accepted.
 * @throws TypeError for unsupported fields, executable/non-data metadata or malformed declarations.
 */
export async function createShaderSource(options: unknown): Promise<ShaderSource> {
  const raw = captureShaderFields(options, sourceFields, 'source');
  if (
    typeof raw.id !== 'string' ||
    raw.id.length === 0 ||
    typeof raw.code !== 'string' ||
    raw.code.length === 0
  ) {
    throw new TypeError('Shader source id and code must be non-empty strings.');
  }
  if (raw.stage !== 'vertex' && raw.stage !== 'fragment' && raw.stage !== 'compute') {
    throw new TypeError('Shader source stage is unsupported.');
  }
  if (
    raw.revision !== undefined &&
    typeof raw.revision !== 'string' &&
    !(typeof raw.revision === 'number' && Number.isFinite(raw.revision) && !Object.is(raw.revision, -0))
  ) {
    throw new TypeError('Shader source revision must be a finite number or string.');
  }
  const entryPoints = captureShaderStrings(raw.entryPoints, 'source.entryPoints');
  if (entryPoints.length === 0) {
    throw new TypeError('Shader source entryPoints must not be empty.');
  }
  const diagnostics: ShaderDiagnostic[] = [];
  if (raw.diagnostics !== undefined) {
    if (!Array.isArray(raw.diagnostics)) {
      throw new TypeError('source.diagnostics must be an array.');
    }
    // Capture descriptors without evaluating an array accessor before each diagnostic's own admission.
    const rows = Object.getOwnPropertyDescriptors(raw.diagnostics);
    if (
      Object.getOwnPropertySymbols(raw.diagnostics).length !== 0 ||
      Object.keys(rows).length !== raw.diagnostics.length + 1
    ) {
      throw new TypeError('source.diagnostics must contain only dense data rows.');
    }
    for (let i = 0; i < raw.diagnostics.length; i++) {
      const row = rows[i];
      if (row === undefined || !Object.hasOwn(row, 'value')) {
        throw new TypeError('source.diagnostics must contain data rows.');
      }
      diagnostics.push(createShaderDiagnostic(row.value as unknown));
    }
  }
  const requiredLimits = _captureLimits(raw.requiredLimits);
  const captured: Omit<ShaderSource, 'key'> = {
    id: raw.id,
    ...(raw.revision === undefined ? {} : { revision: raw.revision as number | string }),
    stage: raw.stage,
    code: raw.code,
    entryPoints,
    diagnostics: Object.freeze(diagnostics),
    sampledTextures: captureShaderStrings(
      raw.sampledTextures === undefined ? [] : raw.sampledTextures,
      'source.sampledTextures'
    ),
    requiredFeatures: captureShaderStrings(
      raw.requiredFeatures === undefined ? [] : raw.requiredFeatures,
      'source.requiredFeatures'
    ),
    requiredLimits,
    ...(raw.sourceMap === undefined
      ? {}
      : { sourceMap: captureShaderData(raw.sourceMap, 'source.sourceMap') }),
  };
  // Every caller-owned field was captured before the first await; code and key can never diverge.
  const identity = sourceIds.acquire(JSON.stringify(captured));
  const source = Object.freeze({ ...captured, key: identity.id });
  sourceIds.retain(source, identity);
  ownedSources.add(source);
  return source;
}

/**
 * @param value Candidate receiver-local CPU source.
 * @returns Whether the actual preparation factory admitted it; object copies lose this proof.
 */
export function isShaderSource(value: unknown): value is ShaderSource {
  return ownedSources.has(value as object);
}

/**
 * Capture explicit fields at the two raw source/request preparation boundaries without invoking accessors.
 * @param value Unknown source/request object.
 * @param fields Exact fields supported by that boundary.
 * @param path Field prefix for concrete error context.
 * @returns Shallow data-field record; its receiving boundary owns nested admission.
 * @throws TypeError for unsupported, hidden, symbolic or executable fields.
 */
export function captureShaderFields(
  value: unknown,
  fields: ReadonlySet<string>,
  path: string
): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== 'object' ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
  ) {
    throw new TypeError(`${path} must be a plain data object.`);
  }
  if (Object.getOwnPropertySymbols(value).length !== 0) {
    throw new TypeError(`${path} must not contain symbol fields.`);
  }
  const record: Record<string, unknown> = {};
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!fields.has(name)) {
      throw new TypeError(`${path}: unsupported field ${name}.`);
    }
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
      throw new TypeError(`${path}.${name} must be an enumerable data field.`);
    }
    record[name] = descriptor.value as unknown;
  }
  return record;
}

/**
 * @param value Unknown declaration list.
 * @param path Boundary error context.
 * @returns Frozen distinct non-empty strings.
 * @throws TypeError for malformed/data-unsafe declarations.
 */
export function captureShaderStrings(value: unknown, path: string): readonly string[] {
  const captured = captureShaderData(value, path);
  if (
    !Array.isArray(captured) ||
    captured.some((item) => typeof item !== 'string' || item.length === 0) ||
    new Set(captured).size !== captured.length
  ) {
    throw new TypeError(`${path} must contain distinct non-empty strings.`);
  }
  return captured as readonly string[];
}

/**
 * @private Admit known WebGPU limit requirements once; native capabilities are compared later on the actual owner.
 */
function _captureLimits(value: unknown): ShaderSource['requiredLimits'] {
  if (value === undefined) {
    return Object.freeze({ maxBindGroups: 4 });
  }
  const raw = captureShaderFields(value, limitNames, 'source.requiredLimits');
  const limits: Partial<Record<ShaderLimitName, number>> = { maxBindGroups: 4 };
  for (const name of Object.keys(raw).sort() as ShaderLimitName[]) {
    const required = raw[name];
    if (typeof required !== 'number' || !Number.isSafeInteger(required) || required < 0) {
      throw new TypeError(`source.requiredLimits.${name} must be a non-negative safe integer.`);
    }
    limits[name] = name === 'maxBindGroups' ? Math.max(4, required) : required;
  }
  return Object.freeze(limits);
}
