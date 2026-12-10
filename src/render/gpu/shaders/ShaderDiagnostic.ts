import { DeveloperError } from '@cesium/core';

export type ShaderStage = 'vertex' | 'fragment' | 'compute';
export type DiagnosticSeverity = 'error' | 'warning' | 'info';
export type DiagnosticJson =
  null | string | number | boolean | readonly DiagnosticJson[] | { readonly [name: string]: DiagnosticJson };
/** Immutable CPU-only compiler context; source columns exist only when an original column is actually known. */
export interface ShaderDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly category?:
    'source' | 'include' | 'preprocess' | 'interface' | 'module' | 'pipeline' | 'binding' | 'stale';
  readonly severity?: DiagnosticSeverity;
  readonly stage?: ShaderStage;
  readonly recipeId?: string;
  readonly variantKey?: string;
  readonly semanticKey?: string;
  readonly moduleKey?: string;
  readonly pipelineKey?: string;
  readonly entryPoint?: string;
  readonly path?: string;
  readonly sourceId?: string;
  readonly sourceRevision?: string | number;
  readonly sourceLine?: number;
  readonly sourceColumn?: number;
  readonly generatedLine?: number;
  readonly generatedColumn?: number;
  readonly generatedKind?: 'entry-wrapper' | 'interface-declaration';
  readonly deviceGeneration?: string | number;
  readonly frameNumber?: number;
  readonly includeStack?: readonly string[];
  readonly details?: DiagnosticJson;
}
const categories = new Set([
  'source',
  'include',
  'preprocess',
  'interface',
  'module',
  'pipeline',
  'binding',
  'stale',
]);
const severities = new Set(['error', 'warning', 'info']);
const stages = new Set(['vertex', 'fragment', 'compute']);
const generatedKinds = new Set(['entry-wrapper', 'interface-declaration']);

/**
 * Capture unknown compiler diagnostics once without executing accessors or retaining native GPU/browser objects.
 * @param options Raw data fields matching ShaderDiagnostic; required code/message, optional typed context and JSON details.
 * @returns Detached deeply immutable diagnostic, omitting undefined optional fields.
 * @throws TypeError for unknown fields, invalid identities/positions, accessors or non-data details.
 */
export function createShaderDiagnostic(options: unknown): ShaderDiagnostic {
  if (
    options === null ||
    typeof options !== 'object' ||
    (Object.getPrototypeOf(options) !== Object.prototype && Object.getPrototypeOf(options) !== null)
  ) {
    throw new TypeError('options is required to create a shader diagnostic.');
  }
  if (Object.getOwnPropertySymbols(options).length !== 0) {
    throw new TypeError('Diagnostic must not contain symbol properties.');
  }
  const diagnostic: Record<string, DiagnosticJson> = {};
  const ancestors = new WeakSet<object>();
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(options))) {
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
      throw new TypeError(`diagnostic.${name} must be an enumerable data property.`);
    }
    const value: unknown = descriptor.value;
    switch (name) {
      case 'code':
      case 'message':
      case 'path':
      case 'sourceId':
      case 'recipeId':
      case 'variantKey':
      case 'semanticKey':
      case 'moduleKey':
      case 'pipelineKey':
      case 'entryPoint':
        if (value !== undefined && typeof value !== 'string') {
          throw new TypeError(`diagnostic.${name} must be a string.`);
        }
        break;
      case 'category':
        _requireEnum(value, categories, name);
        break;
      case 'severity':
        _requireEnum(value, severities, name);
        break;
      case 'stage':
        _requireEnum(value, stages, name);
        break;
      case 'generatedKind':
        _requireEnum(value, generatedKinds, name);
        break;
      case 'sourceRevision':
        if (
          value !== undefined &&
          typeof value !== 'string' &&
          (typeof value !== 'number' || !Number.isFinite(value) || Object.is(value, -0))
        ) {
          throw new TypeError('diagnostic.sourceRevision must be a finite number or string.');
        }
        break;
      case 'deviceGeneration':
        if (
          value !== undefined &&
          !(typeof value === 'string' && value.length > 0) &&
          !(typeof value === 'number' && Number.isInteger(value) && value >= 0 && !Object.is(value, -0))
        ) {
          throw new TypeError(
            'diagnostic.deviceGeneration must be a non-empty string or non-negative integer.'
          );
        }
        break;
      case 'frameNumber':
      case 'sourceLine':
      case 'sourceColumn':
      case 'generatedLine':
      case 'generatedColumn':
        if (
          value !== undefined &&
          (typeof value !== 'number' ||
            !Number.isInteger(value) ||
            value < (name === 'frameNumber' ? 0 : 1) ||
            Object.is(value, -0))
        ) {
          throw new TypeError(`diagnostic.${name} must be a valid integer position.`);
        }
        break;
      case 'includeStack':
        if (value !== undefined && !Array.isArray(value)) {
          throw new TypeError('diagnostic.includeStack must be an array.');
        }
        break;
      case 'details':
        break;
      default:
        throw new TypeError(`diagnostic.${name} is not a supported field.`);
    }
    if (value !== undefined) {
      Object.defineProperty(diagnostic, name, {
        enumerable: true,
        value: _cloneData(value, name, ancestors),
      });
    }
  }
  if (
    typeof diagnostic.code !== 'string' ||
    diagnostic.code.length === 0 ||
    typeof diagnostic.message !== 'string' ||
    diagnostic.message.length === 0
  ) {
    throw new TypeError('Diagnostic code and message must be non-empty strings.');
  }
  if (diagnostic.includeStack !== undefined) {
    for (const entry of diagnostic.includeStack as readonly DiagnosticJson[]) {
      if (typeof entry !== 'string') {
        throw new TypeError('diagnostic.includeStack must contain strings.');
      }
    }
  }
  return Object.freeze(diagnostic) as unknown as ShaderDiagnostic;
}

/** Error preserving the original core DeveloperError relationship and one independent data snapshot. */
export class ShaderDiagnosticError extends DeveloperError {
  override readonly name = 'ShaderDiagnosticError';
  readonly code: string;
  readonly diagnostic: ShaderDiagnostic;
  /**
   * @param diagnostic Unknown raw diagnostic data, captured once at this error-construction boundary.
   * @throws TypeError for malformed/non-data context.
   */
  constructor(diagnostic: unknown) {
    const snapshot = createShaderDiagnostic(diagnostic);
    super(snapshot.message);
    this.code = snapshot.code;
    this.diagnostic = snapshot;
    Object.freeze(this);
  }
}

/**
 * @private Admit one optional enum at the unknown-data capture boundary.
 */
function _requireEnum(value: unknown, allowed: ReadonlySet<string>, name: string): void {
  if (value !== undefined && (typeof value !== 'string' || !allowed.has(value))) {
    throw new TypeError(`diagnostic.${name} is unsupported.`);
  }
}

/**
 * Capture shared shader metadata using the diagnostic data-only ownership contract.
 * @param value Unknown source-map, declaration or capability data received at preparation.
 * @param path Concrete field name used in a capture error.
 * @returns Detached frozen JSON data, with no executable accessors or native object references.
 * @throws TypeError for cycles, hidden/accessor fields or non-JSON values.
 */
export function captureShaderData(value: unknown, path: string): DiagnosticJson {
  return _cloneData(value, path, new WeakSet<object>());
}

/**
 * @private Recursively copy only data containers; the active path detects cycles, each completed child returns a frozen value.
 */
function _cloneData(value: unknown, path: string, ancestors: WeakSet<object>): DiagnosticJson {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) {
      throw new TypeError(`${path} must contain finite JSON numbers.`);
    }
    return value;
  }
  if (typeof value !== 'object') {
    throw new TypeError(`${path} must contain JSON-compatible values.`);
  }
  const array = Array.isArray(value);
  const prototype: unknown = Object.getPrototypeOf(value);
  if (
    (!array && prototype !== Object.prototype && prototype !== null) ||
    ancestors.has(value) ||
    Object.getOwnPropertySymbols(value).length !== 0
  ) {
    throw new TypeError(`${path} must contain acyclic plain data.`);
  }
  ancestors.add(value);
  if (array) {
    if (
      Object.keys(value).length !== value.length ||
      Object.getOwnPropertyNames(value).length !== value.length + 1
    ) {
      throw new TypeError(`${path} must not contain sparse or hidden properties.`);
    }
    const copy: DiagnosticJson[] = [];
    for (let i = 0; i < value.length; i++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, i);
      if (descriptor === undefined || !Object.hasOwn(descriptor, 'value')) {
        throw new TypeError(`${path}[${i}] must be a data property.`);
      }
      copy.push(_cloneData(descriptor.value as unknown, `${path}[${i}]`, ancestors));
    }
    ancestors.delete(value);
    return Object.freeze(copy);
  }
  const copy: Record<string, DiagnosticJson> = {};
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
      throw new TypeError(`${path}.${name} must be an enumerable data property.`);
    }
    Object.defineProperty(copy, name, {
      configurable: true,
      enumerable: true,
      writable: true,
      value: _cloneData(descriptor.value as unknown, `${path}.${name}`, ancestors),
    });
  }
  ancestors.delete(value);
  return Object.freeze(copy);
}
