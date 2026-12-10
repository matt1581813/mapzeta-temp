import { failUniform, requireUniformArray } from './createUniformLayout.js';
import type { UniformScalar, UniformTypeLayout } from './createUniformLayout.js';

export type NumericUniformView =
  | Float32Array
  | Float64Array
  | Uint32Array
  | Int32Array
  | Uint16Array
  | Int16Array
  | Uint8Array
  | Int8Array
  | Uint8ClampedArray;
export type UniformSequence = readonly unknown[] | NumericUniformView;
const numericPrototypes = new Set([
  Float32Array.prototype,
  Float64Array.prototype,
  Uint32Array.prototype,
  Int32Array.prototype,
  Uint16Array.prototype,
  Int16Array.prototype,
  Uint8Array.prototype,
  Int8Array.prototype,
  Uint8ClampedArray.prototype,
]);
const metadataFields = ['length', 'byteLength', 'byteOffset', 'buffer'] as const;

/**
 * Validate and write one new unknown value tree into private scratch using an already prepared layout.
 * @param layout Immutable native layout from construction, not a runtime Schema to rebuild.
 * @param value Unknown newly received scalar/sequence/record; each declared field is read once.
 * @param view Private candidate bytes; the caller publishes only after this complete operation succeeds.
 * @param offset Prepared byte position within the block.
 * @param path Exact data-field context for errors.
 * @returns No value; no caller-owned output/commit is partially published.
 * @throws ShaderDiagnosticError for incorrect shapes, finite/range failures or unsafe storage.
 */
export function writeUniformValue(
  layout: UniformTypeLayout,
  value: unknown,
  view: DataView,
  offset: number,
  path: string
): void {
  if (layout.kind === 'scalar') {
    writeUniformScalar(view, offset, layout.valueType, value, path);
    return;
  }
  if (layout.kind === 'vector' || layout.kind === 'matrix') {
    const count = layout.kind === 'vector' ? layout.components : layout.columns * layout.rows;
    const sequence = requireUniformSequence(value, count, path, true);
    for (let i = 0; i < count; i++) {
      const byte =
        layout.kind === 'vector'
          ? offset + i * 4
          : offset + Math.floor(i / layout.rows) * layout.stride + (i % layout.rows) * 4;
      writeUniformScalar(view, byte, layout.valueType, sequence[i], `${path}[${i}]`);
    }
    return;
  }
  if (layout.kind === 'array') {
    if (layout.element.kind === 'vector' && ArrayBuffer.isView(value)) {
      const sequence = requireNumericUniformView(value, path);
      const components = layout.element.components;
      if (sequence.length % components !== 0 || sequence.length > layout.length * components) {
        failUniform(path, 'value', 'Packed vector array length does not match its declared type.');
      }
      // Prefix rows are written; the absent tail is explicitly zeroed, including after an earlier full value.
      for (let element = 0; element < layout.length; element++) {
        for (let component = 0; component < components; component++) {
          const i = element * components + component;
          writeUniformScalar(
            view,
            offset + element * layout.stride + component * 4,
            layout.element.valueType,
            i < sequence.length ? sequence[i] : 0,
            `${path}[${element}][${component}]`
          );
        }
      }
      return;
    }
    const sequence = requireUniformSequence(value, layout.length, path, layout.element.kind === 'scalar');
    for (let i = 0; i < layout.length; i++) {
      writeUniformValue(layout.element, sequence[i], view, offset + i * layout.stride, `${path}[${i}]`);
    }
    return;
  }
  const record = requireUniformValueRecord(value, path);
  for (const member of layout.members) {
    if (!Object.hasOwn(record, member.name)) {
      failUniform(`${path}.${member.name}`, 'record', 'Missing uniform field.');
    }
    writeUniformValue(
      member.layout,
      record[member.name],
      view,
      offset + member.offset,
      `${path}.${member.name}`
    );
  }
}

/**
 * @internal
 * @param value Unknown new source record.
 * @param path Error context.
 * @returns Own-field container; unknown full-record extras are ignored, matching the accepted writer.
 * @throws ShaderDiagnosticError for unsupported record shapes.
 */
export function requireUniformValueRecord(value: unknown, path: string): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== 'object' ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
  ) {
    failUniform(path, 'record', 'Expected a plain uniform value record.');
  }
  return value as Record<string, unknown>;
}
/**
 * @internal
 * @param value New unknown sequence.
 * @param count Exact declared length.
 * @param path Error context.
 * @param numericOnly Whether native numeric views are admitted.
 * @returns Safe sequence for synchronous scalar reads.
 * @throws ShaderDiagnosticError for wrong storage, length or accessors.
 */
export function requireUniformSequence(
  value: unknown,
  count: number,
  path: string,
  numericOnly: boolean
): UniformSequence {
  const sequence = Array.isArray(value)
    ? requireUniformArray(value, count, path)
    : numericOnly
      ? requireNumericUniformView(value, path)
      : failUniform(path, 'value', 'Expected an ordinary element array.');
  if (sequence.length !== count) {
    failUniform(path, 'value', 'Uniform sequence length does not match its declared type.');
  }
  return sequence;
}
/**
 * @internal
 * @param value New unknown typed view.
 * @param path Error context.
 * @returns A fixed nonshared numeric view; native metadata cannot be shadowed.
 * @throws ShaderDiagnosticError for detached/unsupported/unsafe input storage.
 */
export function requireNumericUniformView(value: unknown, path: string): NumericUniformView {
  if (
    !ArrayBuffer.isView(value) ||
    !numericPrototypes.has(Object.getPrototypeOf(value) as NumericUniformView)
  ) {
    failUniform(path, 'value', 'Expected a native numeric TypedArray.');
  }
  _metadata(value, path);
  _fixed(value.buffer, path);
  return value as NumericUniformView;
}
/**
 * @internal
 * @param target Optional caller output storage.
 * @param offset Relative 4-byte-aligned output offset.
 * @param size Prepared block bytes.
 * @returns Admitted view or undefined; allocation remains the caller's policy.
 * @throws ShaderDiagnosticError before writing for an invalid target/range.
 */
export function validateUniformTarget(
  target: unknown,
  offset: number,
  size: number
): Uint8Array<ArrayBuffer> | undefined {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % 4 !== 0) {
    failUniform(
      'byteOffset',
      'alignment',
      'Output offset must be a nonnegative 4-byte-aligned safe integer.'
    );
  }
  if (target === undefined) {
    if (offset !== 0) {
      failUniform('byteOffset', 'target', 'An omitted target requires byteOffset zero.');
    }
    return undefined;
  }
  if (!(target instanceof Uint8Array)) {
    failUniform('target', 'target', 'Target must be a Uint8Array.');
  }
  _metadata(target, 'target');
  _fixed(target.buffer, 'target');
  if (target.byteOffset % 4 !== 0 || offset > target.byteLength - size) {
    failUniform('target', 'target', 'Target must be aligned with room for the entire block.');
  }
  return target as Uint8Array<ArrayBuffer>;
}
/**
 * @internal
 * @param view Private candidate DataView.
 * @param offset Admitted scalar byte position.
 * @param type Prepared scalar kind.
 * @param value Newly received scalar.
 * @param path Exact error context.
 * @returns No value; writes only validated little-endian scalar bits.
 * @throws ShaderDiagnosticError for nonfinite, overflowing or wrong scalar values.
 */
export function writeUniformScalar(
  view: DataView,
  offset: number,
  type: UniformScalar,
  value: unknown,
  path: string
): void {
  if (type === 'bool') {
    if (typeof value !== 'boolean') {
      failUniform(path, 'value', 'Logical bool requires a JavaScript boolean.');
    }
    view.setUint32(offset, value ? 1 : 0, true);
    return;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    failUniform(path, 'value', 'Uniform scalar requires a finite number.');
  }
  if (type === 'f32') {
    if (!Number.isFinite(Math.fround(value))) {
      failUniform(path, 'value', 'Uniform value overflows f32.');
    }
    view.setFloat32(offset, value, true);
  } else if (type === 'i32') {
    if (!Number.isInteger(value) || value < -2147483648 || value > 2147483647) {
      failUniform(path, 'value', 'Uniform value is outside the i32 range.');
    }
    view.setInt32(offset, value, true);
  } else {
    if (!Number.isInteger(value) || value < 0 || value > 4294967295) {
      failUniform(path, 'value', 'Uniform value is outside the u32 range.');
    }
    view.setUint32(offset, value, true);
  }
}
/**
 * @internal
 * @param view Fixed private output.
 * @param offset Prepared position.
 * @param type Prepared scalar kind.
 * @param value Engine-owned already admitted current number/boolean.
 * @returns No value; no repeated value/schema validation is performed.
 */
export function writeUniformScalarUnchecked(
  view: DataView,
  offset: number,
  type: UniformScalar,
  value: number | boolean
): void {
  if (type === 'f32') {
    view.setFloat32(offset, value as number, true);
  } else if (type === 'i32') {
    view.setInt32(offset, value as number, true);
  } else {
    view.setUint32(offset, type === 'bool' ? (value ? 1 : 0) : (value as number), true);
  }
}
/**
 * @private Native metadata must describe the view itself, so caller getters cannot falsify validated byte ownership.
 */
function _metadata(value: object, path: string): void {
  for (const name of metadataFields) {
    if (Object.hasOwn(value, name)) {
      failUniform(path, 'value', 'TypedArray metadata must not be shadowed.');
    }
  }
}
/**
 * @private Fixed single-owner synchronous storage excludes shared/resizable aliases; detached views fail the declared length/range check.
 */
function _fixed(value: ArrayBufferLike, path: string): void {
  if (
    !(value instanceof ArrayBuffer) ||
    Object.getPrototypeOf(value) !== ArrayBuffer.prototype ||
    Object.hasOwn(value, 'resizable') ||
    (value as ArrayBuffer & { resizable?: boolean }).resizable === true
  ) {
    failUniform(path, 'value', 'Uniform packing requires fixed nonshared ArrayBuffers.');
  }
}
