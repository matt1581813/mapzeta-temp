import { captureShaderFields, captureShaderStrings } from './ShaderSource.js';
import { isBindGroupLayoutRecord } from './BindGroupLayoutCache.js';
import type { BindGroupLayoutRecord } from './BindGroupLayoutCache.js';
import type { BindGroupCache, BindGroupCacheBackend, BindGroupRecord } from './BindGroupCache.js';
import { UniformPageSet } from '../UniformPageSet.js';
import type { UniformPageOwner, UniformPageSlot } from '../UniformPageSet.js';
import type { GpuResourceReference } from '../GpuResourceRegistry.js';
import { UniformPacker } from '../uniforms/UniformPacker.js';
import {
  createUniformLayoutReference,
  validateUniformLayoutReference,
} from '../uniforms/createUniformLayoutReference.js';
import type { UniformLayoutReference } from '../uniforms/createUniformLayoutReference.js';

/** The existing Scene Worker GPU owner; this compiler creates neither a device nor an upload queue. */
export interface DrawBindingBackend extends BindGroupCacheBackend, UniformPageOwner {
  readonly bindGroups: BindGroupCache;
  readonly device: UniformPageOwner['device'] & {
    readonly limits: UniformPageOwner['device']['limits'] & {
      readonly minStorageBufferOffsetAlignment: number;
    };
  };
}
/** Stable commands retain revocable cache records, rather than stale native bind-group copies. */
export interface PreparedGroupCommand {
  readonly index: number;
  readonly record: BindGroupRecord;
  readonly dynamicOffsets: readonly number[];
}
/** Engine-owned fixed token. Increment value whenever any private numeric source changes.
 * Opting in permits reuse across draws/frames; it does not bypass slot use, retirement or upload settlement.
 */
export interface UniformValueRevision {
  value: number;
}
/** Per-draw prepared state; its caller owns the slots and stable private value containers. */
export interface PreparedDrawBindings {
  readonly records: readonly BindGroupRecord[];
  readonly bindGroups: readonly PreparedGroupCommand[];
  /** Write current numeric values into the active uniform transaction, retaining encoded snapshots. */
  writeUniforms(): void;
  /** Bind exactly four original groups,optionally replacing the prepared draw group;no layout/hash/resource preparation or redundant empty-group bind. */
  setBindGroups(pass: Pick<GPURenderPassEncoder, 'setBindGroup'>, draw?: PreparedGroupCommand): void;
}
interface Binding {
  readonly name: string;
  readonly entry: GPUBindGroupLayoutEntry;
  readonly packer?: UniformPacker;
  readonly reference?: UniformLayoutReference;
}
interface Group {
  readonly layout: BindGroupLayoutRecord;
  readonly bindings: readonly Binding[];
}
interface CapturedBinding {
  readonly name: string;
  readonly entry: GPUBindGroupLayoutEntry;
  readonly packer?: UniformPacker;
  readonly referenceInput: unknown;
}
interface EmptyEntry {
  promise: Promise<BindGroupRecord> | undefined;
  record: BindGroupRecord | undefined;
}
interface Request {
  readonly binding: number;
  readonly resource: GpuResourceReference;
  readonly staticOffset?: number;
  readonly staticSize?: number;
}
const optionsFields = new Set(['groups', 'optionalResourceSemantics']);
const groupFields = new Set(['layout', 'bindings']);
const bindingFields = new Set(['binding', 'name', 'packer', 'uniformLayoutReference']);
const prepareFields = new Set(['uniforms', 'resources', 'defaultResources', 'label']);
const uniformFields = new Set(['pages', 'slot', 'values', 'revision']);
const revisionFields = new Set(['value']);
const resourceFields = new Set(['resource', 'staticOffset', 'staticSize', 'dynamicOffset']);
const emptyBindings: readonly Request[] = Object.freeze([]);

/**
 * Prepare one fixed frame/pass/material/draw ABI once, then prepare/reuse each drawable's bindings.
 * Stable frames update private scalar/array elements and encode the retained commands. Unknown user
 * values must pass the existing public configuration boundary before becoming these private sources.
 * Uniform uploads remain in FrameTransaction, where failures abort and retain dirty bytes for retry.
 */
export class DrawBindingCompiler {
  readonly layouts: readonly BindGroupLayoutRecord[];
  private readonly _backend: DrawBindingBackend;
  private readonly _generation: number;
  private readonly _groups: readonly Group[];
  private readonly _uniformNames: ReadonlySet<string>;
  private readonly _resourceNames: ReadonlySet<string>;
  private readonly _optional: ReadonlySet<string>;
  private readonly _empty = new Map<BindGroupLayoutRecord, EmptyEntry>();
  private readonly _sets = new Set<DrawBindings>();
  private _destroyed = false;

  /**
   * @private The factory already captured/associated every static declaration and same-owner layout.
   */
  private constructor(
    backend: DrawBindingBackend,
    groups: readonly Group[],
    uniformNames: ReadonlySet<string>,
    resourceNames: ReadonlySet<string>,
    optional: ReadonlySet<string>
  ) {
    this._backend = backend;
    this._generation = backend.deviceGeneration;
    this._groups = groups;
    this.layouts = Object.freeze(groups.map((group) => group.layout));
    this._uniformNames = uniformNames;
    this._resourceNames = resourceNames;
    this._optional = optional;
  }

  /**
   * Capture fixed semantic/native layouts, including full uniform Schema association, outside frames.
   * Modification: Codex,2026-11-01;an explicit minimum certifies the complete Packer block,and this consumer binds exactly that block.
   * @param backend Actual existing Backend and its binding cache/resource registry.
   * @param options Four groups {layout,bindings:[{binding,name,packer?,uniformLayoutReference?}]}; optionalResourceSemantics explicitly permits named defaults.
   * @returns A compiler for this immutable four-group ABI and this device lifetime.
   * @throws TypeError for malformed, copied/foreign layouts or mismatched Schema; Error for retired ownership/hash failure.
   */
  static async create(backend: DrawBindingBackend, options: unknown): Promise<DrawBindingCompiler> {
    const generation = backend.deviceGeneration;
    const raw = captureShaderFields(options, optionsFields, 'DrawBindingCompiler');
    const groupsInput = _rows(raw.groups, 'groups');
    if (groupsInput.length !== 4) {
      throw new TypeError('Draw binding ABI requires four ordered groups.');
    }
    const uniformNames = new Set<string>();
    const resourceNames = new Set<string>();
    const names = new Set<string>();
    // Capture every group/slot/semantic before the first hash await. Only factory-owned layouts can prove native identity.
    const captured = groupsInput.map((input, index) => {
      const group = captureShaderFields(input, groupFields, `groups[${index}]`);
      const layout = group.layout;
      if (!isBindGroupLayoutRecord(layout)) {
        throw new TypeError('Draw groups require original prepared layout records.');
      }
      if (layout.owner !== backend || layout.deviceGeneration !== generation) {
        throw new Error('Draw layout belongs to another device generation or owner.');
      }
      const bindings = _rows(group.bindings, `groups[${index}].bindings`).map((value) =>
        captureShaderFields(value, bindingFields, `groups[${index}].bindings`)
      );
      if (bindings.length !== layout.descriptor.entries.length) {
        throw new TypeError('Draw semantics must match every declared binding exactly.');
      }
      const byBinding = new Map<number, Record<string, unknown>>();
      for (const binding of bindings) {
        if (
          typeof binding.binding !== 'number' ||
          !Number.isSafeInteger(binding.binding) ||
          binding.binding < 0 ||
          byBinding.has(binding.binding)
        ) {
          throw new TypeError('Draw binding indices must be distinct nonnegative integers.');
        }
        byBinding.set(binding.binding, binding);
      }
      const fields: CapturedBinding[] = layout.descriptor.entries.map((entry) => {
        const binding = byBinding.get(entry.binding);
        if (binding === undefined) {
          throw new TypeError('Draw semantic binding is absent from its native layout.');
        }
        if (typeof binding.name !== 'string' || binding.name.length === 0 || names.has(binding.name)) {
          throw new TypeError('Draw semantic names must be distinct nonempty strings.');
        }
        names.add(binding.name);
        if (entry.externalTexture !== undefined) {
          throw new TypeError('External texture leases are not persistent draw bindings.');
        }
        const uniform = entry.buffer?.type === 'uniform';
        if (uniform) {
          if (!(binding.packer instanceof UniformPacker)) {
            throw new TypeError(`Uniform block ${binding.name} requires its concrete UniformPacker.`);
          }
          uniformNames.add(binding.name);
        } else {
          if (binding.packer !== undefined || binding.uniformLayoutReference !== undefined) {
            throw new TypeError('Only uniform bindings carry CPU packer references.');
          }
          resourceNames.add(binding.name);
        }
        return {
          name: binding.name,
          entry,
          ...(uniform ? { packer: binding.packer as UniformPacker } : {}),
          referenceInput: binding.uniformLayoutReference,
        };
      });
      return { layout, bindings: fields };
    });
    const optional = new Set(
      raw.optionalResourceSemantics === undefined
        ? []
        : captureShaderStrings(raw.optionalResourceSemantics, 'optionalResourceSemantics')
    );
    for (const name of optional) {
      if (!resourceNames.has(name)) {
        throw new TypeError('Optional resource semantics must name actual non-uniform bindings.');
      }
    }
    // Start all association boundaries before awaiting any: each validator captures its five external
    // primitives synchronously, including references belonging to later groups/bindings.
    const groupTasks = captured.map(async (group): Promise<Group> => {
      /** Associate independent explicit schemas, without rereading caller reference aliases after another hash awaits. */
      const bindingTasks = group.bindings.map(async (field): Promise<Binding> => {
        if (field.packer === undefined) {
          return Object.freeze({ name: field.name, entry: field.entry });
        }
        let reference: UniformLayoutReference;
        try {
          reference =
            field.referenceInput === undefined
              ? await createUniformLayoutReference(field.packer)
              : await validateUniformLayoutReference(field.referenceInput, field.packer);
        } catch (error) {
          throw new TypeError(
            `uniformLayoutReference.${field.name}: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error }
          );
        }
        const minimum = field.entry.buffer!.minBindingSize ?? 0;
        // Zero defers native size validation;a nonzero minimum must cover this complete fixed-size slot.
        if (minimum !== 0 && minimum !== reference.blockSize) {
          throw new RangeError(
            'uniformLayoutReference minBindingSize must be zero or equal to its complete blockSize.'
          );
        }
        return Object.freeze({ name: field.name, entry: field.entry, packer: field.packer, reference });
      });
      return Object.freeze({
        layout: group.layout,
        bindings: Object.freeze(await Promise.all(bindingTasks)),
      });
    });
    const groups = await Promise.all(groupTasks);
    if (backend.destroyed || backend.deviceGeneration !== generation || backend.bindGroups.isDestroyed()) {
      throw new Error('Draw compiler device generation retired during preparation.');
    }
    return new DrawBindingCompiler(backend, Object.freeze(groups), uniformNames, resourceNames, optional);
  }

  /** Prepare one explicitly shared, Worker-local numeric source; its slot and values remain caller-owned.
   * Equivalent program schemas may borrow it after this compiler retires. No native leases belong to this source.
   */
  prepareUniform(name: string, input: unknown): PreparedUniformBinding {
    this.assertActive();
    for (const group of this._groups) {
      for (const binding of group.bindings) {
        if (binding.name === name && binding.packer !== undefined) {
          return this._prepareUniformSource(binding, input);
        }
      }
    }
    throw new TypeError(`Uniform block ${name} is absent from the shader interface.`);
  }

  /**
   * Acquire a drawable's native bindings and compile its stable numeric writers once.
   * @param options uniforms maps block names to {pages,slot,values,revision?}; optional revision is a fixed private UniformValueRevision token. Without it numeric values retain the original mutable-source behavior. resources/defaultResources map semantics to {resource,staticOffset?,staticSize?,dynamicOffset?}; optional label is diagnostic only.
   * @returns Owned binding leases and reusable commands/writers. Caller retains ownership of every slot and private fixed data container.
   * @throws Error for missing/retired resources, slot/ABI mismatch, invalid dynamic range or native preparation failure.
   */
  async prepare(options: unknown): Promise<PreparedDrawBindings> {
    this.assertActive();
    const raw = captureShaderFields(options, prepareFields, 'Draw preparation');
    const uniforms =
      raw.uniforms === undefined ? {} : captureShaderFields(raw.uniforms, this._uniformNames, 'uniforms');
    const resources =
      raw.resources === undefined ? {} : captureShaderFields(raw.resources, this._resourceNames, 'resources');
    const defaults =
      raw.defaultResources === undefined
        ? {}
        : captureShaderFields(raw.defaultResources, this._resourceNames, 'defaultResources');
    if (raw.label !== undefined && typeof raw.label !== 'string') {
      throw new TypeError('Draw label must be a string.');
    }
    const requests: Request[][] = [];
    const offsets: number[][] = [];
    const writes: (() => void)[] = [];
    // All caller data and slot/static ranges are captured synchronously; native cache awaits never reread configuration.
    for (const group of this._groups) {
      const groupRequests: Request[] = [];
      const dynamicOffsets: number[] = [];
      for (const binding of group.bindings) {
        if (binding.packer !== undefined) {
          if (!Object.hasOwn(uniforms, binding.name)) {
            throw new TypeError(`Uniform block ${binding.name} is required by the shader interface.`);
          }
          const input = uniforms[binding.name];
          let source: PreparedUniformBinding;
          if (input instanceof PreparedUniformBinding) {
            if (
              input.pages.owner !== this._backend ||
              input.reference.layoutId !== binding.reference!.layoutId
            ) {
              throw new TypeError(`uniformLayoutReference.${binding.name} must match the prepared source.`);
            }
            // A shared source can outlive its creator; new consumers still require the original live slot.
            input.pages.prepareUse(input.slot);
            source = input;
          } else {
            source = this._prepareUniformSource(binding, input);
          }
          const slot = source.slot;
          const resource = this._backend.resources.resolve(this._backend.resources.get(slot.buffer));
          const dynamic = binding.entry.buffer!.hasDynamicOffset;
          if (dynamic && slot.offset > 0xffffffff) {
            throw new RangeError('Uniform dynamic offset exceeds the WebGPU u32 command range.');
          }
          groupRequests.push({
            binding: binding.entry.binding,
            resource,
            staticOffset: dynamic ? 0 : slot.offset,
            staticSize: binding.reference!.blockSize,
          });
          if (dynamic) {
            dynamicOffsets.push(slot.offset);
          }
          writes.push(source.write);
        } else {
          const value = Object.hasOwn(resources, binding.name)
            ? resources[binding.name]
            : this._optional.has(binding.name) && Object.hasOwn(defaults, binding.name)
              ? defaults[binding.name]
              : undefined;
          if (value === undefined) {
            throw new TypeError(`Resource ${binding.name} is required by the shader interface.`);
          }
          const source = captureShaderFields(value, resourceFields, `resources.${binding.name}`);
          const resource = this._backend.resources.resolve(source.resource);
          const buffer = binding.entry.buffer;
          if (buffer === undefined) {
            if (
              source.staticOffset !== undefined ||
              source.staticSize !== undefined ||
              source.dynamicOffset !== undefined
            ) {
              throw new TypeError('Only buffer bindings accept ranges/offsets.');
            }
            groupRequests.push({ binding: binding.entry.binding, resource });
            continue;
          }
          if (resource.kind !== 'buffer') {
            throw new TypeError('Buffer draw semantics require an owned buffer.');
          }
          const staticOffset = _offset(source.staticOffset ?? 0, 4, 'staticOffset');
          const staticSize = source.staticSize ?? resource.byteLength - staticOffset;
          if (
            typeof staticSize !== 'number' ||
            !Number.isSafeInteger(staticSize) ||
            staticSize < 1 ||
            staticSize % 4 !== 0 ||
            staticSize < (buffer.minBindingSize ?? 0)
          ) {
            throw new RangeError(
              'Storage staticSize must include native minBindingSize and be a positive multiple of four.'
            );
          }
          const alignment = this._backend.device.limits.minStorageBufferOffsetAlignment;
          if (staticOffset % alignment !== 0) {
            throw new RangeError('Storage staticOffset must be aligned to the device limit.');
          }
          const dynamicOffset = buffer.hasDynamicOffset
            ? _offset(source.dynamicOffset ?? 0, alignment, 'dynamicOffset')
            : 0;
          if (!buffer.hasDynamicOffset && source.dynamicOffset !== undefined) {
            throw new TypeError('Static storage bindings cannot carry a dynamic offset.');
          }
          if (staticOffset + dynamicOffset > resource.byteLength - staticSize) {
            throw new RangeError('Dynamic storage range would exceed its buffer capacity.');
          }
          groupRequests.push({ binding: binding.entry.binding, resource, staticOffset, staticSize });
          if (buffer.hasDynamicOffset) {
            dynamicOffsets.push(dynamicOffset);
          }
        }
      }
      requests.push(groupRequests);
      offsets.push(dynamicOffsets);
    }
    const records: BindGroupRecord[] = [];
    const leases: BindGroupRecord[] = [];
    try {
      for (let index = 0; index < this._groups.length; index++) {
        const group = this._groups[index]!;
        const bindings = requests[index]!;
        const label = raw.label === undefined ? undefined : `${raw.label}:group${index}`;
        const record =
          bindings.length === 0
            ? await this._emptyGroup(group.layout, label)
            : await this._backend.bindGroups.getOrCreate({
                layout: group.layout,
                bindings,
                ...(label === undefined ? {} : { label }),
              });
        if (bindings.length !== 0) {
          leases.push(record);
        }
        records.push(record);
        this.assertActive();
      }
      // A later group await can retire an earlier group's native resources; publish no stale multi-group set.
      for (const record of records) {
        if (record.bindGroup === undefined) {
          throw new Error('Draw binding resource retired during preparation.');
        }
      }
      const commands = Object.freeze(
        records.map((record, index) =>
          Object.freeze({ index, record, dynamicOffsets: Object.freeze(offsets[index]!) })
        )
      );
      const set = new DrawBindings(
        this,
        Object.freeze(records),
        commands,
        Object.freeze(leases),
        Object.freeze(writes)
      );
      this._sets.add(set);
      return set;
    } catch (error) {
      for (const lease of leases) {
        this._backend.bindGroups.release(lease);
      }
      throw error;
    }
  }

  /**
   * @param set Actual result from this compiler, or an unknown duplicate/foreign result.
   * @returns Whether owned leases were released once; slots remain caller-owned.
   */
  release(set: unknown): boolean {
    if (!this._sets.delete(set as DrawBindings)) {
      return false;
    }
    const owned = set as DrawBindings;
    owned.release();
    for (const lease of owned.leases) {
      this._backend.bindGroups.release(lease);
    }
    return true;
  }
  /** Revoke every live draw and the compiler's single lease per empty native layout.
   * @returns No value; native resources/pages remain with their original owners.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const set of this._sets) {
      this.release(set);
    }
    for (const entry of this._empty.values()) {
      if (entry.record !== undefined) {
        this._backend.bindGroups.release(entry.record);
      }
    }
    this._empty.clear();
  }
  /**
   * @internal Actual independent device/compiler lifetime may change after preparation; no stable parameter is rechecked here.
   * @returns No value.
   * @throws Error after destruction or device retirement.
   */
  assertActive(): void {
    if (
      this._destroyed ||
      this._backend.destroyed ||
      this._backend.deviceGeneration !== this._generation ||
      this._backend.bindGroups.isDestroyed()
    ) {
      throw new Error('Draw binding compiler is destroyed or its device generation retired.');
    }
  }

  /** Capture raw source data at either preparation entry; the returned writer retains no compiler or native lease. */
  private _prepareUniformSource(binding: Binding, input: unknown): PreparedUniformBinding {
    const source = captureShaderFields(input, uniformFields, `uniforms.${binding.name}`);
    const pages = source.pages;
    if (
      !(pages instanceof UniformPageSet) ||
      pages.owner !== this._backend ||
      pages.blockSize !== binding.reference!.blockSize
    ) {
      throw new TypeError(`uniformLayoutReference.${binding.name} must match same-owner uniform pages.`);
    }
    const writer = binding.packer!.createPreparedWriter(source.values);
    const slot = source.slot as UniformPageSlot;
    const write = pages.prepareWriteAndUse(slot, writer.bytes);
    const revision = source.revision as UniformValueRevision | undefined;
    if (revision !== undefined) {
      const admitted = captureShaderFields(revision, revisionFields, `uniforms.${binding.name}.revision`);
      if (!Number.isSafeInteger(admitted.value) || (admitted.value as number) < 0) {
        throw new TypeError('Uniform revision value must be a nonnegative safe integer.');
      }
    }
    let writeCurrent: () => void;
    if (revision === undefined) {
      writeCurrent = () => {
        writer.write();
        write();
      };
    } else {
      const use = pages.prepareUse(slot);
      let packedRevision = -1;
      writeCurrent = () => {
        const current = revision.value;
        if (packedRevision === current) {
          // Every borrower still registers actual slot use; aborted uploads remain dirty for retry.
          pages.reusePrepared(use);
        } else {
          writer.write();
          write();
          packedRevision = current;
        }
      };
    }
    return new PreparedUniformBinding(pages, slot, binding.reference!, writeCurrent);
  }

  /**
   * @private Retain one empty-group lease; clearing the actual cache revokes the old record and requires reacquisition.
   */
  private async _emptyGroup(
    layout: BindGroupLayoutRecord,
    label: string | undefined
  ): Promise<BindGroupRecord> {
    let entry = this._empty.get(layout);
    if (entry?.record !== undefined) {
      if (this._backend.bindGroups.get(entry.record.key) === entry.record) {
        return entry.record;
      }
      this._backend.bindGroups.release(entry.record);
      this._empty.delete(layout);
      entry = undefined;
    }
    if (entry === undefined) {
      entry = { promise: undefined, record: undefined };
      this._empty.set(layout, entry);
      entry.promise = this._loadEmpty(layout, label, entry);
    }
    return await entry.promise!;
  }
  /**
   * @private Async ownership can actually retire while native acquisition runs; release that acquired lease before rejecting.
   */
  private async _loadEmpty(
    layout: BindGroupLayoutRecord,
    label: string | undefined,
    entry: EmptyEntry
  ): Promise<BindGroupRecord> {
    let record: BindGroupRecord | undefined;
    try {
      record = await this._backend.bindGroups.getOrCreate({
        layout,
        bindings: emptyBindings,
        ...(label === undefined ? {} : { label }),
      });
      this.assertActive();
      entry.record = record;
      entry.promise = undefined;
      return record;
    } catch (error) {
      if (record !== undefined) {
        this._backend.bindGroups.release(record);
      }
      if (this._empty.get(layout) === entry) {
        this._empty.delete(layout);
      }
      throw error;
    }
  }
}

/** Factory-only source identity. Values/slot lifetime belong to the source owner, independently of any program. */
class PreparedUniformBinding {
  readonly #pages: UniformPageSet;
  constructor(
    pages: UniformPageSet,
    readonly slot: UniformPageSlot,
    readonly reference: UniformLayoutReference,
    readonly write: () => void
  ) {
    this.#pages = pages;
    Object.freeze(this);
  }

  /** The private field also proves factory identity when an unknown source enters prepare(). */
  get pages(): UniformPageSet {
    return this.#pages;
  }
}

/** Frozen command storage with only its independent release state revocable. No native handle snapshot outlives cache retirement. */
class DrawBindings implements PreparedDrawBindings {
  #released = false;
  /**
   * @internal All immutable storage and owned leases come from one successful compiler preparation.
   */
  constructor(
    private readonly compiler: DrawBindingCompiler,
    readonly records: readonly BindGroupRecord[],
    readonly bindGroups: readonly PreparedGroupCommand[],
    readonly leases: readonly BindGroupRecord[],
    private readonly writes: readonly (() => void)[]
  ) {
    Object.freeze(this);
  }
  /** Write stable private values through the actual page transaction.
   * Modification: Codex,2026-10-31;index the frozen command list to avoid its per-write iterator results in V8.
   * @returns No value; the preparation order and actual page ownership checks are unchanged.
   * @throws Error for release/device retirement, invalid frame or overwriting an encoded snapshot.
   */
  writeUniforms(): void {
    this._active();
    for (let index = 0; index < this.writes.length; index++) {
      const write = this.writes[index]!;
      write();
    }
  }
  /**
   * @param pass Actual native render/compute pass.
   * @param draw Prepared actual group3 replacement,or the original group when absent.
   * @returns No value;exactly four retained commands.
   * @throws Error for release/device retirement or revoked native bindings.
   * Modification: Codex,2026-10-31;temporal geometry replaces the existing draw group instead of binding an empty group then overwriting it.
   */
  setBindGroups(pass: Pick<GPURenderPassEncoder, 'setBindGroup'>, draw?: PreparedGroupCommand): void {
    this._active();
    bindPreparedDrawGroups(pass, this.bindGroups, draw);
  }
  /**
   * @internal The compiler revokes this result exactly once, without freeing caller-owned slots.
   */
  release(): void {
    this.#released = true;
  }
  /**
   * @private Only actual independently mutable lifetime is checked, never source/config metadata.
   */
  private _active(): void {
    if (this.#released) {
      throw new Error('Prepared draw binding set was released.');
    }
    this.compiler.assertActive();
  }
}

/** Apply the certified four-group ABI using live revocable records,without allocating a combined command array.
 * @param pass Actual current native render/compute pass.
 * @param groups Four ordered commands admitted by DrawBindingCompiler or its prepared surface/profile wrapper.
 * @param draw Prepared group3 override;absence selects the original certified command.
 * @returns No value;each native group is bound once and dynamic-offset containers remain unchanged.
 * @throws Error if a real resource retirement revoked one of the actual selected groups.
 */
export function bindPreparedDrawGroups(
  pass: Pick<GPURenderPassEncoder, 'setBindGroup'>,
  groups: readonly PreparedGroupCommand[],
  draw?: PreparedGroupCommand
): void {
  for (let index = 0; index < 3; index++) {
    _bindGroup(pass, groups[index]!);
  }
  _bindGroup(pass, draw ?? groups[3]!);
}
/**
 * @private Resource retirement mutates the cached native field,so encoding must read that actual current ownership rather than a stale native snapshot.
 */
function _bindGroup(pass: Pick<GPURenderPassEncoder, 'setBindGroup'>, command: PreparedGroupCommand): void {
  const group = command.record.bindGroup;
  if (group === undefined) {
    throw new Error('Prepared draw binding resource is retired.');
  }
  pass.setBindGroup(command.index, group, command.dynamicOffsets);
}

/**
 * @private Capture dense caller data slots once without invoking accessor elements or retaining their mutable array.
 */
function _rows(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value) || Object.getOwnPropertySymbols(value).length !== 0) {
    throw new TypeError(`${path} must be a dense data array.`);
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.keys(descriptors).length !== value.length + 1) {
    throw new TypeError(`${path} must contain only dense data slots.`);
  }
  const rows: unknown[] = [];
  for (let i = 0; i < value.length; i++) {
    const slot = descriptors[i];
    if (slot === undefined || !slot.enumerable || !Object.hasOwn(slot, 'value')) {
      throw new TypeError(`${path}[${i}] must be a data slot.`);
    }
    rows.push(slot.value as unknown);
  }
  return rows;
}
/**
 * @private Admit a new command offset once; retained commands never repeat range/alignment validation.
 */
function _offset(value: unknown, alignment: number, path: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > 0xffffffff ||
    value % alignment !== 0
  ) {
    throw new RangeError(`${path} must be a device-aligned u32.`);
  }
  return value;
}
