import { createShaderDiagnostic } from './ShaderDiagnostic.js';
import type { ShaderDiagnostic, ShaderStage } from './ShaderDiagnostic.js';

/** Native messages and optional source metadata reach the mapper as external data; context already belongs to the prepared module. */
export interface CompilationMessageOptions {
  readonly stage: ShaderStage;
  readonly moduleKey: string;
  readonly deviceGeneration: string | number;
  readonly messages: readonly unknown[];
  readonly sourceMap?: unknown;
}

/**
 * Preserve one-based generated positions and copy original line locations only from a valid source-map record.
 * @param options Prepared module context, native message rows and an optional line-only source map.
 * @returns Frozen CPU-only diagnostics; no original column is fabricated from generated linePos.
 * @throws TypeError for a malformed source-map container or non-data diagnostic content.
 */
export function mapCompilationMessages(options: CompilationMessageOptions): readonly ShaderDiagnostic[] {
  let lines: readonly unknown[] | undefined;
  let lineCount = 0;
  let valid = true;
  if (Array.isArray(options.sourceMap)) {
    lines = options.sourceMap;
    lineCount = lines.length;
  } else if (options.sourceMap !== undefined && options.sourceMap !== null) {
    const map = options.sourceMap as { sourceMap?: unknown; lineCount?: unknown };
    if (!Array.isArray(map.sourceMap)) {
      throw new TypeError('Diagnostic sourceMap.sourceMap must be an array.');
    }
    lines = map.sourceMap;
    const count: unknown = map.lineCount ?? lines.length;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      throw new TypeError('Diagnostic lineCount is invalid.');
    }
    lineCount = count;
    valid = lineCount === lines.length;
  }
  const diagnostics: ShaderDiagnostic[] = [];
  for (let i = 0; i < options.messages.length; i++) {
    diagnostics.push(_mapMessage(options, options.messages[i], i, lines, lineCount, valid));
  }
  return Object.freeze(diagnostics);
}

/**
 * @private Native position zero/NaN means unknown; source locations are not derived from those values.
 */
function _position(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

/**
 * @private Capture exactly the native message scalars and one matching source-map row at this diagnostic boundary.
 */
function _mapMessage(
  context: CompilationMessageOptions,
  raw: unknown,
  index: number,
  lines: readonly unknown[] | undefined,
  lineCount: number,
  valid: boolean
): ShaderDiagnostic {
  const message = raw as
    | {
        type?: unknown;
        lineNum?: unknown;
        linePos?: unknown;
        offset?: unknown;
        length?: unknown;
        message?: unknown;
      }
    | null
    | undefined;
  const rawType = message?.type;
  const severity = rawType === 'error' || rawType === 'warning' || rawType === 'info' ? rawType : 'info';
  const generatedLine = _position(message?.lineNum);
  const generatedColumn = _position(message?.linePos);
  const details: Record<string, unknown> = {};
  if (typeof message?.offset === 'number' && Number.isSafeInteger(message.offset) && message.offset >= 0) {
    details.offset = message.offset;
  }
  if (typeof message?.length === 'number' && Number.isSafeInteger(message.length) && message.length >= 0) {
    details.length = message.length;
  }
  if (rawType !== severity && rawType !== undefined) {
    details.rawType = rawType;
  }
  const fields: Record<string, unknown> = {
    category: 'module',
    code: `webgpu-compilation-${severity}`,
    details,
    deviceGeneration: context.deviceGeneration,
    generatedColumn,
    generatedLine,
    message:
      typeof message?.message === 'string' && message.message.length > 0
        ? message.message
        : `WebGPU ${context.stage} compilation message ${index}.`,
    moduleKey: context.moduleKey,
    path: `compilationInfo.messages[${index}]`,
    severity,
    stage: context.stage,
  };
  if (valid && generatedLine !== undefined && generatedLine <= lineCount && lines !== undefined) {
    const line = lines[generatedLine - 1];
    if (line === undefined) {
      details.sourceMapStatus = 'missing-line';
    } else if (!_applyLine(fields, line)) {
      details.sourceMapStatus = 'invalid-line';
    }
  } else if (lines !== undefined) {
    details.sourceMapStatus = valid ? 'out-of-range' : 'invalid-map';
  }
  return createShaderDiagnostic(fields);
}

/**
 * @private Match the original line contract; the final diagnostic capture performs the single detached data copy.
 */
function _applyLine(fields: Record<string, unknown>, raw: unknown): boolean {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return false;
  }
  const line = raw as Record<string, unknown>;
  const keys = Object.keys(line);
  if (
    keys.length === 1 &&
    keys[0] === 'generatedKind' &&
    (line.generatedKind === 'interface-declaration' || line.generatedKind === 'entry-wrapper')
  ) {
    fields.generatedKind = line.generatedKind;
    return true;
  }
  if (
    keys.length !== 4 ||
    !keys.every(_isSourceField) ||
    typeof line.sourceId !== 'string' ||
    line.sourceId.length === 0 ||
    (typeof line.sourceRevision !== 'string' &&
      !(
        typeof line.sourceRevision === 'number' &&
        Number.isFinite(line.sourceRevision) &&
        !Object.is(line.sourceRevision, -0)
      )) ||
    _position(line.sourceLine) === undefined ||
    !Array.isArray(line.includeStack) ||
    line.includeStack.length === 0 ||
    line.includeStack.some(_invalidSourceId) ||
    line.includeStack.at(-1) !== line.sourceId
  ) {
    return false;
  }
  fields.sourceId = line.sourceId;
  fields.sourceRevision = line.sourceRevision;
  fields.sourceLine = line.sourceLine;
  fields.includeStack = line.includeStack;
  return true;
}

/**
 * @private Exact source-map data keys distinguish source lines from generated wrappers.
 */
function _isSourceField(name: string): boolean {
  return name === 'sourceId' || name === 'sourceRevision' || name === 'sourceLine' || name === 'includeStack';
}
/**
 * @private Include identities in an external source map must be non-empty strings.
 */
function _invalidSourceId(value: unknown): boolean {
  return typeof value !== 'string' || value.length === 0;
}
