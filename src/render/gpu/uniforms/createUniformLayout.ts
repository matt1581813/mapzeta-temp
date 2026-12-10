import { ShaderDiagnosticError } from '../shaders/ShaderDiagnostic.js';

export type UniformScalar = 'f32' | 'u32' | 'i32' | 'bool';
interface LayoutBase {
  readonly alignment: number;
  readonly size: number;
}
export interface UniformScalarLayout extends LayoutBase {
  readonly kind: 'scalar';
  readonly valueType: UniformScalar;
  readonly wgslType: string;
}
export interface UniformVectorLayout extends LayoutBase {
  readonly kind: 'vector';
  readonly valueType: Exclude<UniformScalar, 'bool'>;
  readonly wgslType: string;
  readonly components: number;
}
export interface UniformMatrixLayout extends LayoutBase {
  readonly kind: 'matrix';
  readonly valueType: 'f32';
  readonly wgslType: string;
  readonly columns: number;
  readonly rows: number;
  readonly stride: number;
}
export interface UniformArrayLayout extends LayoutBase {
  readonly kind: 'array';
  readonly length: number;
  readonly stride: number;
  readonly element: UniformTypeLayout;
}
export interface UniformStructLayout extends LayoutBase {
  readonly kind: 'struct';
  readonly members: readonly UniformMemberLayout[];
}
export type UniformTypeLayout =
  UniformScalarLayout | UniformVectorLayout | UniformMatrixLayout | UniformArrayLayout | UniformStructLayout;
export interface UniformMemberLayout {
  readonly name: string;
  readonly offset: number;
  readonly layout: UniformTypeLayout;
}
/** Explicit native uniform ABI; logical bool occupies u32, arrays/structs follow uniform-address-space padding. */
export interface UniformBlockLayout {
  readonly schemaVersion: 1;
  readonly addressSpace: 'uniform';
  readonly alignment: number;
  readonly blockSize: number;
  readonly members: readonly UniformMemberLayout[];
}
interface BuildState {
  readonly limits: { maxByteLength: number; maxDepth: number; maxMembers: number };
  readonly ancestors: WeakSet<object>;
  memberCount: number;
}

/**
 * Capture explicit type declarations into an immutable, bounded native WGSL uniform layout.
 * @param descriptor members in explicit ABI order; type is scalar/vector/matrix spelling or array/struct data.
 * @param options Optional positive maxByteLength (65536), maxDepth (32, at most 128), maxMembers (4096) CPU budgets.
 * @returns Frozen root tree and public block metadata; no GPU binding number, arena or device is created.
 * @throws ShaderDiagnosticError for invalid data, unsupported types, cycles or exceeded construction budgets.
 */
export function createUniformLayout(
  descriptor: unknown,
  options: unknown = {}
): { readonly root: UniformStructLayout; readonly layout: UniformBlockLayout } {
  const raw = requireUniformDataRecord(descriptor, ['members'], 'descriptor');
  const limits = { maxByteLength: 65536, maxDepth: 32, maxMembers: 4096 };
  if (options === null || typeof options !== 'object') {
    failUniform('options', 'record', 'Expected layout budget data.');
  }
  const names = Object.getOwnPropertyNames(options);
  const supplied = requireUniformDataRecord(options, names, 'options');
  for (const name of names) {
    const value = supplied[name];
    if (
      !Object.hasOwn(limits, name) ||
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 1
    ) {
      failUniform(`options.${name}`, 'limit', 'Layout budgets must be known positive safe integers.');
    }
    limits[name as keyof typeof limits] = value;
  }
  if (limits.maxDepth > 128) {
    failUniform('options.maxDepth', 'limit', 'Uniform type depth cannot exceed 128.');
  }
  const root = _struct(
    raw.members,
    { limits, ancestors: new WeakSet(), memberCount: 0 },
    'descriptor.members',
    1
  );
  // Known metadata is emitted in canonical JSON member order once; hashing never needs another generic traversal/sort.
  const layout: UniformBlockLayout = Object.freeze({
    addressSpace: 'uniform',
    alignment: root.alignment,
    blockSize: root.size,
    members: root.members,
    schemaVersion: 1,
  });
  return Object.freeze({ root, layout });
}

/**
 * @internal
 * @param path Exact descriptor/value location.
 * @param code Uniform diagnostic suffix.
 * @param message Concrete reason.
 * @returns Never.
 * @throws ShaderDiagnosticError carrying immutable interface context.
 */
export function failUniform(path: string, code: string, message: string): never {
  throw new ShaderDiagnosticError({ category: 'interface', code: `uniform-layout-${code}`, message, path });
}
/**
 * @internal
 * @param value Raw declaration/option data.
 * @param names Exact required fields.
 * @param path Error context.
 * @returns Captured own data fields, without running accessors.
 * @throws ShaderDiagnosticError for unsupported/executable fields.
 */
export function requireUniformDataRecord(
  value: unknown,
  names: readonly string[],
  path: string
): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== 'object' ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) ||
    Object.getOwnPropertySymbols(value).length !== 0
  ) {
    failUniform(path, 'record', 'Expected a plain data record.');
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.keys(descriptors).length !== names.length) {
    failUniform(path, 'record', 'Record must contain exactly its declared fields.');
  }
  const captured: Record<string, unknown> = {};
  for (const name of names) {
    const property = descriptors[name];
    if (property === undefined || !property.enumerable || !Object.hasOwn(property, 'value')) {
      failUniform(`${path}.${name}`, 'record', 'Expected an enumerable data field.');
    }
    Object.defineProperty(captured, name, { enumerable: true, value: property.value as unknown });
  }
  return captured;
}
/**
 * @internal
 * @param value Unknown ordinary array.
 * @param maximum Admitted field/element budget.
 * @param path Error context.
 * @returns Dense data array; callers may read its indices synchronously.
 * @throws ShaderDiagnosticError for sparse/accessor/oversized arrays.
 */
export function requireUniformArray(value: unknown, maximum: number, path: string): readonly unknown[] {
  if (
    !Array.isArray(value) ||
    value.length > maximum ||
    Object.getOwnPropertySymbols(value).length !== 0 ||
    Object.getOwnPropertyNames(value).length !== value.length + 1
  ) {
    failUniform(path, 'array', 'Expected a dense array within its size budget.');
  }
  for (let i = 0; i < value.length; i++) {
    const property = Object.getOwnPropertyDescriptor(value, i);
    if (property === undefined || !property.enumerable || !Object.hasOwn(property, 'value')) {
      failUniform(`${path}[${i}]`, 'array', 'Array entries must be data properties.');
    }
  }
  return value;
}
/**
 * @internal
 * @param alignment Positive prepared byte alignment.
 * @param size Nonnegative prepared byte count.
 * @returns Rounded bytes without 32-bit coercion.
 */
export function roundUniformBytes(alignment: number, size: number): number {
  return Math.ceil(size / alignment) * alignment;
}
/**
 * @private Enforce actual safe arithmetic/CPU allocation budgets while constructing the type tree.
 */
function _size(size: number, state: BuildState, path: string): void {
  if (!Number.isSafeInteger(size) || size < 1 || size > state.limits.maxByteLength) {
    failUniform(path, 'limit', 'Uniform type exceeds its CPU byte budget.');
  }
}
/**
 * @private Build ordered members; each type recursion consumes depth, aggregate sizes define padding rather than JS property order.
 */
function _struct(value: unknown, state: BuildState, path: string, depth: number): UniformStructLayout {
  const members = requireUniformArray(value, state.limits.maxMembers, path);
  if (members.length === 0) {
    failUniform(path, 'type', 'Uniform structs require a member.');
  }
  const seen = new Set<string>();
  const layouts: UniformMemberLayout[] = [];
  let offset = 0;
  let alignment = 16;
  for (let i = 0; i < members.length; i++) {
    if (++state.memberCount > state.limits.maxMembers) {
      failUniform(path, 'limit', 'Uniform layout exceeds its total member budget.');
    }
    const memberPath = `${path}[${i}]`;
    const member = requireUniformDataRecord(members[i], ['name', 'type'], memberPath);
    if (typeof member.name !== 'string' || member.name.length === 0 || seen.has(member.name)) {
      failUniform(`${memberPath}.name`, 'member', 'Names must be non-empty and distinct in each struct.');
    }
    seen.add(member.name);
    const layout = _type(member.type, state, `${memberPath}.type`, depth);
    alignment = Math.max(alignment, layout.alignment);
    offset = roundUniformBytes(layout.alignment, offset);
    layouts.push(Object.freeze({ layout, name: member.name, offset }));
    offset += layout.size;
    _size(offset, state, path);
  }
  const size = roundUniformBytes(alignment, offset);
  _size(size, state, path);
  return Object.freeze({ alignment, kind: 'struct', members: Object.freeze(layouts), size });
}
/**
 * @private Resolve one supported native type. Composite active-path tracking rejects cycles, and recursion is bounded before descent.
 */
function _type(value: unknown, state: BuildState, path: string, depth: number): UniformTypeLayout {
  if (depth > state.limits.maxDepth) {
    failUniform(path, 'limit', 'Uniform layout exceeds its nested type budget.');
  }
  if (typeof value === 'string') {
    if (value === 'f32' || value === 'u32' || value === 'i32' || value === 'bool') {
      return Object.freeze({
        alignment: 4,
        kind: 'scalar',
        size: 4,
        valueType: value,
        wgslType: value === 'bool' ? 'u32' : value,
      });
    }
    const vector = /^vec([234])<(f32|i32|u32)>$/.exec(value);
    if (vector !== null) {
      const components = Number(vector[1]);
      return Object.freeze({
        alignment: components === 2 ? 8 : 16,
        components,
        kind: 'vector',
        size: components * 4,
        valueType: vector[2] as Exclude<UniformScalar, 'bool'>,
        wgslType: value,
      });
    }
    const matrix = /^mat([234])x([234])<f32>$/.exec(value);
    if (matrix !== null) {
      const columns = Number(matrix[1]);
      const rows = Number(matrix[2]);
      const alignment = rows === 2 ? 8 : 16;
      const stride = roundUniformBytes(alignment, rows * 4);
      return Object.freeze({
        alignment,
        columns,
        kind: 'matrix',
        rows,
        size: columns * stride,
        stride,
        valueType: 'f32',
        wgslType: value,
      });
    }
    failUniform(
      path,
      'type',
      'Unsupported native uniform type; f16, bool vectors and storage/pointer types are not enabled.'
    );
  }
  if (value === null || typeof value !== 'object' || state.ancestors.has(value)) {
    failUniform(path, 'type', 'Expected an acyclic explicit array or struct type.');
  }
  const kind = Object.getOwnPropertyDescriptor(value, 'kind')?.value as unknown;
  state.ancestors.add(value);
  try {
    if (kind === 'array') {
      const raw = requireUniformDataRecord(value, ['kind', 'elementType', 'length'], path);
      if (typeof raw.length !== 'number' || !Number.isSafeInteger(raw.length) || raw.length < 1) {
        failUniform(`${path}.length`, 'type', 'Uniform arrays require a positive fixed length.');
      }
      const element = _type(raw.elementType, state, `${path}.elementType`, depth + 1);
      const alignment = roundUniformBytes(16, element.alignment);
      const stride = roundUniformBytes(alignment, element.size);
      const size = raw.length * stride;
      _size(size, state, path);
      return Object.freeze({ alignment, element, kind: 'array', length: raw.length, size, stride });
    }
    if (kind === 'struct') {
      const raw = requireUniformDataRecord(value, ['kind', 'members'], path);
      return _struct(raw.members, state, `${path}.members`, depth + 1);
    }
    failUniform(path, 'type', 'Composite uniform types require an array or struct kind.');
  } finally {
    state.ancestors.delete(value);
  }
}
