import { PreparedResourceIds } from '../shaders/PreparedResourceIds.js';
import { createUniformLayout, failUniform, roundUniformBytes } from './createUniformLayout.js';
import type { UniformBlockLayout, UniformMemberLayout, UniformStructLayout } from './createUniformLayout.js';
import { requireUniformValueRecord, validateUniformTarget, writeUniformValue } from './writeUniformValue.js';
import { createPreparedUniformWriter } from './createPreparedUniformWriter.js';
import type { PreparedUniformWriter } from './createPreparedUniformWriter.js';

/** Checked public value/patch boundary; neither input nor caller output is retained as a committed value. */
export interface IncrementalUniformWriter {
  update(changes: unknown, target?: unknown, byteOffset?: number): Uint8Array<ArrayBuffer>;
}

/** Explicit native WGSL CPU layout and byte packing; math, binding numbers, GPU buffers and frame arenas stay with their real owners. */
const uniformIds = new PreparedResourceIds();

export class UniformPacker {
  private readonly _root: UniformStructLayout;
  private readonly _layout: UniformBlockLayout;
  private readonly _scratch: Uint8Array<ArrayBuffer>;
  private readonly _view: DataView<ArrayBuffer>;
  private readonly _members: ReadonlyMap<string, UniformMemberLayout>;
  readonly layoutId: string;
  private _packing = false;

  /**
   * @param descriptor Ordered explicit members/types; see createUniformLayout.
   * @param options Optional CPU layout byte/member/depth budgets.
   * @throws ShaderDiagnosticError for malformed/budget-exceeding declarations.
   */
  constructor(descriptor: unknown, options?: unknown) {
    const prepared = createUniformLayout(descriptor, options);
    this._root = prepared.root;
    this._layout = prepared.layout;
    const identity = uniformIds.acquire(JSON.stringify(prepared.layout));
    this.layoutId = identity.id;
    uniformIds.retain(this, identity);
    this._scratch = new Uint8Array(this._layout.blockSize);
    this._view = new DataView(this._scratch.buffer);
    this._members = new Map(this._root.members.map((member) => [member.name, member]));
  }
  /**
   * @returns The same immutable CPU metadata, without querying a GPU device or assigning any bindings.
   */
  getLayout(): UniformBlockLayout {
    return this._layout;
  }
  /**
   * @returns Stable ID of this registered layout.
   * @throws Error from actual native crypto preparation.
   */
  async getLayoutId(): Promise<string> {
    return this.layoutId;
  }
  /**
   * @param alignment Actual device minUniformBufferOffsetAlignment.
   * @returns Safe aligned record bytes, without hardcoding 256.
   * @throws ShaderDiagnosticError for invalid alignment/overflow.
   */
  getDynamicStride(alignment: unknown): number {
    if (
      typeof alignment !== 'number' ||
      !Number.isSafeInteger(alignment) ||
      alignment < 1 ||
      2 ** Math.round(Math.log2(alignment)) !== alignment
    ) {
      failUniform(
        'minUniformBufferOffsetAlignment',
        'alignment',
        'Dynamic alignment must be a positive safe power of two.'
      );
    }
    const stride = roundUniformBytes(Math.max(alignment, this._layout.alignment), this._layout.blockSize);
    if (!Number.isSafeInteger(stride)) {
      failUniform(
        'minUniformBufferOffsetAlignment',
        'alignment',
        'Aligned stride exceeds safe integer size.'
      );
    }
    return stride;
  }
  /**
   * Publish one checked full uniform value record atomically into caller-owned bytes.
   * @param values New external scalar/vector/matrix/array/struct data; extra full-record fields are ignored.
   * @param target Optional aligned fixed Uint8Array; absent allocates an independent block.
   * @param byteOffset Relative aligned byte offset within that view.
   * @returns Written block region; no input alias becomes committed state.
   * @throws ShaderDiagnosticError for malformed values/target or reentering this same scratch transaction.
   */
  pack(values: unknown, target?: unknown, byteOffset = 0): Uint8Array<ArrayBuffer> {
    const output = validateUniformTarget(target, byteOffset, this._layout.blockSize);
    if (this._packing) {
      failUniform('values', 'reentry', 'This uniform pack transaction is already updating.');
    }
    this._packing = true;
    try {
      this._scratch.fill(0);
      writeUniformValue(this._root, values, this._view, 0, 'values');
      return _publish(output, byteOffset, this._scratch);
    } finally {
      this._packing = false;
    }
  }
  /**
   * Create an independent checked patch transaction with its own disjoint commit/candidate workspace.
   * @param committed Optional private exact-size fixed storage, reserved for this writer.
   * @param scratch Optional private exact-size candidate region, disjoint from committed/output storage.
   * @returns Writer admitting a full first value then explicit top-level patches; getters may update a sibling writer.
   * @throws ShaderDiagnosticError for invalid or overlapping private workspaces.
   */
  createIncrementalWriter(committed?: unknown, scratch?: unknown): IncrementalUniformWriter {
    const size = this._layout.blockSize;
    const previous = _workspace(committed, size);
    const candidate = _workspace(scratch, size);
    if (
      previous.buffer === candidate.buffer &&
      previous.byteOffset < candidate.byteOffset + size &&
      candidate.byteOffset < previous.byteOffset + size
    ) {
      failUniform('workspace', 'target', 'Uniform committed and scratch regions must be disjoint.');
    }
    return new PatchWriter(this._root, this._members, previous, candidate);
  }
  /**
   * Prepare a writer for internal fixed, private engine containers; their identities/shape must remain stable and never be transferred.
   * @param values Private data-only sources; mutate scalar properties or array elements, recreate on container replacement.
   * @param target Optional private output storage, reserved for this writer's bytes/padding.
   * @returns Stable byte view and validation-free synchronous write operation; the caller still owns upload/frame settlement.
   * @throws ShaderDiagnosticError when initial data, storage or source accessors cannot be admitted.
   */
  createPreparedWriter(values: unknown, target?: unknown): PreparedUniformWriter {
    return createPreparedUniformWriter(this._root, values, target);
  }
}

/** Independent checked patch workspace, avoiding the original shared scratch across reentrant sibling getters. */
class PatchWriter implements IncrementalUniformWriter {
  private readonly _root: UniformStructLayout;
  private readonly _members: ReadonlyMap<string, UniformMemberLayout>;
  private readonly _committed: Uint8Array<ArrayBuffer>;
  private readonly _candidate: Uint8Array<ArrayBuffer>;
  private readonly _view: DataView<ArrayBuffer>;
  private _initialized = false;
  private _updating = false;
  /**
   * @internal Storage/metadata already admitted by the factory; this constructor performs no repeated checks.
   */
  constructor(
    root: UniformStructLayout,
    members: ReadonlyMap<string, UniformMemberLayout>,
    committed: Uint8Array<ArrayBuffer>,
    candidate: Uint8Array<ArrayBuffer>
  ) {
    this._root = root;
    this._members = members;
    this._committed = committed;
    this._candidate = candidate;
    this._view = new DataView(candidate.buffer, candidate.byteOffset, candidate.byteLength);
  }
  /**
   * @param changes New initial value or top-level patch; sibling updates remain independent.
   * @param target Optional caller output, never retained.
   * @param byteOffset Relative output bytes.
   * @returns Atomically published complete block.
   * @throws ShaderDiagnosticError for invalid changes, output or same-writer recursive update.
   */
  update(changes: unknown, target?: unknown, byteOffset = 0): Uint8Array<ArrayBuffer> {
    const output = validateUniformTarget(target, byteOffset, this._root.size);
    // A public patch getter may call another writer. Reentering this exact workspace would corrupt its transaction snapshot.
    // This entry state guard is absent from the private callback-free prepared frame writer.
    if (this._updating) {
      failUniform('values', 'reentry', 'This uniform patch transaction is already updating.');
    }
    this._updating = true;
    try {
      if (this._initialized) {
        this._candidate.set(this._committed);
      } else {
        this._candidate.fill(0);
      }
      if (!this._initialized) {
        writeUniformValue(this._root, changes, this._view, 0, 'values');
      } else {
        const record = requireUniformValueRecord(changes, 'values');
        for (const name in record) {
          if (Object.hasOwn(record, name)) {
            const member = this._members.get(name);
            if (member === undefined) {
              failUniform(`values.${name}`, 'record', 'Unknown uniform patch field.');
            }
            writeUniformValue(member.layout, record[name], this._view, member.offset, `values.${name}`);
          }
        }
      }
      const bytes = _publish(output, byteOffset, this._candidate);
      this._committed.set(this._candidate);
      this._initialized = true;
      return bytes;
    } finally {
      this._updating = false;
    }
  }
}
/**
 * @private Admit each private workspace once at creation, rather than repeating fixed-region checks on updates.
 */
function _workspace(value: unknown, size: number): Uint8Array<ArrayBuffer> {
  const bytes = validateUniformTarget(value, 0, size) ?? new Uint8Array(size);
  if (bytes.byteLength !== size) {
    failUniform('workspace', 'target', 'Private uniform workspace must contain exactly one block.');
  }
  return bytes;
}
/**
 * @private Publish only after successful complete validation; exact-size/default output reuses its existing view.
 */
function _publish(
  target: Uint8Array<ArrayBuffer> | undefined,
  offset: number,
  candidate: Uint8Array<ArrayBuffer>
): Uint8Array<ArrayBuffer> {
  const output = target ?? new Uint8Array(candidate.length);
  Uint8Array.prototype.set.call(output, candidate, offset);
  return offset === 0 && output.length === candidate.length
    ? output
    : new Uint8Array(output.buffer, output.byteOffset + offset, candidate.length);
}
