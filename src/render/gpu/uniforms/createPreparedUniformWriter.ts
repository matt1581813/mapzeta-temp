import { failUniform } from './createUniformLayout.js';
import type { UniformStructLayout, UniformTypeLayout, UniformScalar } from './createUniformLayout.js';
import {
  requireUniformSequence,
  requireUniformValueRecord,
  validateUniformTarget,
  writeUniformValue,
  writeUniformScalarUnchecked,
} from './writeUniformValue.js';
import type { NumericUniformView, UniformSequence } from './writeUniformValue.js';

/** Private fixed source/output ownership is admitted once; write performs only numeric writes and no source/Schema/target inspection. */
export interface PreparedUniformWriter {
  readonly bytes: Uint8Array<ArrayBuffer>;
  write(): Uint8Array<ArrayBuffer>;
}
type WriteOperation = () => void;
const nativeFloat32IsLittleEndian = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;

/**
 * Prepare direct numeric writes for stable, data-only private engine source containers.
 * @param root Already built immutable uniform struct tree.
 * @param values Unknown initial private source record; no accessors or future container replacement are permitted.
 * @param target Optional private fixed output region; ownership/shape is validated at this preparation boundary.
 * @returns Stable byte view and callback-free synchronous frame operation; no per-frame allocation/validation occurs.
 * @throws ShaderDiagnosticError for invalid initial values, source accessors or storage.
 */
export function createPreparedUniformWriter(
  root: UniformStructLayout,
  values: unknown,
  target?: unknown
): PreparedUniformWriter {
  const provided = validateUniformTarget(target, 0, root.size);
  const bytes =
    provided === undefined
      ? new Uint8Array(root.size)
      : provided.byteLength === root.size
        ? provided
        : new Uint8Array(provided.buffer, provided.byteOffset, root.size);
  const initial = new Uint8Array(root.size);
  const validation = new DataView(initial.buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nativeFloat32 = nativeFloat32IsLittleEndian
    ? new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)
    : undefined;
  const operations: WriteOperation[] = [];
  _prepare(root, values, view, validation, nativeFloat32, 0, 'values', operations);
  bytes.set(initial);
  return Object.freeze({
    bytes,
    /** Sources/output are private fixed identities; padding remains zero and is never handed out as writable configuration. */
    write(): Uint8Array<ArrayBuffer> {
      for (const operation of operations) {
        operation();
      }
      return bytes;
    },
  });
}

/**
 * @private Compile fixed source references and loops while validating initial values exactly at their admission boundary.
 */
function _prepare(
  layout: UniformTypeLayout,
  value: unknown,
  view: DataView,
  validation: DataView,
  nativeFloat32: Float32Array | undefined,
  offset: number,
  path: string,
  operations: WriteOperation[]
): void {
  if (layout.kind === 'struct') {
    const record = requireUniformValueRecord(value, path);
    for (const member of layout.members) {
      const descriptor = Object.getOwnPropertyDescriptor(record, member.name);
      if (descriptor === undefined || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
        failUniform(
          `${path}.${member.name}`,
          'record',
          'Prepared uniform sources require own data properties, without callbacks.'
        );
      }
      if (member.layout.kind === 'scalar') {
        const type = member.layout.valueType;
        const position = offset + member.offset;
        writeUniformValue(
          member.layout,
          descriptor.value as unknown,
          validation,
          position,
          `${path}.${member.name}`
        );
        /** Read the current admitted scalar property; source structure is private and stable. */
        operations.push(() =>
          writeUniformScalarUnchecked(view, position, type, record[member.name] as number | boolean)
        );
      } else {
        _prepare(
          member.layout,
          descriptor.value as unknown,
          view,
          validation,
          nativeFloat32,
          offset + member.offset,
          `${path}.${member.name}`,
          operations
        );
      }
    }
    return;
  }
  if (layout.kind === 'array') {
    const element = layout.element;
    if (element.kind !== 'scalar' && element.kind !== 'vector') {
      const source = requireUniformSequence(value, layout.length, path, false);
      for (let i = 0; i < layout.length; i++) {
        _prepare(
          element,
          source[i],
          view,
          validation,
          nativeFloat32,
          offset + i * layout.stride,
          `${path}[${i}]`,
          operations
        );
      }
      return;
    }
    writeUniformValue(layout, value, validation, offset, path);
    if (element.kind === 'scalar') {
      const source = value as UniformSequence;
      const type = element.valueType;
      /** Stable scalar-array source; no per-element shape or finite checks recur in a frame. */
      operations.push(() => {
        for (let i = 0; i < layout.length; i++) {
          writeUniformScalarUnchecked(view, offset + i * layout.stride, type, source[i] as number | boolean);
        }
      });
      return;
    }
    const components = element.components;
    const type: UniformScalar = element.valueType;
    if (ArrayBuffer.isView(value)) {
      const source = value as NumericUniformView;
      const count = source.length;
      /** Fixed prefix length determines all offsets once; absent rows/padding remain from the validated zeroed initial block. */
      operations.push(() => {
        for (let i = 0; i < count; i++) {
          writeUniformScalarUnchecked(
            view,
            offset + Math.floor(i / components) * layout.stride + (i % components) * 4,
            type,
            source[i]!
          );
        }
      });
    } else {
      const rows = value as readonly UniformSequence[];
      /** Ordinary vector-array shape and row identities are private fixed sources too. */
      operations.push(() => {
        for (let i = 0; i < layout.length; i++) {
          for (let j = 0; j < components; j++) {
            writeUniformScalarUnchecked(
              view,
              offset + i * layout.stride + j * 4,
              type,
              rows[i]![j] as number
            );
          }
        }
      });
    }
    return;
  }
  // Scalar/vector/matrix leaves cross the unknown-value boundary once here.
  writeUniformValue(layout, value, validation, offset, path);
  if (layout.kind === 'scalar') {
    const initial = value as number | boolean;
    operations.push(() => writeUniformScalarUnchecked(view, offset, layout.valueType, initial));
    return;
  }
  const source = value as UniformSequence;
  // A dense floating-point leaf can narrow as a unit. Padded columns, overlapping output
  // storage and hosts with different byte order keep the original scalar writer.
  if (
    nativeFloat32 !== undefined &&
    layout.valueType === 'f32' &&
    source instanceof Float64Array &&
    source.buffer !== nativeFloat32.buffer &&
    (layout.kind === 'vector' || layout.stride === layout.rows * 4)
  ) {
    operations.push(() => nativeFloat32.set(source, offset / 4));
    return;
  }
  const count = layout.kind === 'vector' ? layout.components : layout.columns * layout.rows;
  const type = layout.valueType;
  /** The fixed shape/element kind was admitted; only read numeric elements and write scalar bytes. */
  operations.push(() => {
    for (let i = 0; i < count; i++) {
      const position =
        layout.kind === 'vector'
          ? offset + i * 4
          : offset + Math.floor(i / layout.rows) * layout.stride + (i % layout.rows) * 4;
      writeUniformScalarUnchecked(view, position, type, source[i] as number);
    }
  });
}
