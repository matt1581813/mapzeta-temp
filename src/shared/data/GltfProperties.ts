export interface GltfPropertyColumn {
  name: string;
  type: string;
  component: string;
  width: number;
  elements: number;
  values: Uint8Array<ArrayBuffer>;
  offsets?: Uint8Array<ArrayBuffer>;
  offsetType?: string;
  normalized?: boolean;
  offset?: number | readonly number[];
  scale?: number | readonly number[];
  noData?: unknown;
  defaultValue?: unknown;
}
export interface GltfPropertyTable {
  index: number;
  className: string;
  count: number;
  columns: GltfPropertyColumn[];
}
export const componentBytes: Readonly<Record<string, number>> = {
  INT8: 1,
  UINT8: 1,
  INT16: 2,
  UINT16: 2,
  INT32: 4,
  UINT32: 4,
  INT64: 8,
  UINT64: 8,
  FLOAT32: 4,
  FLOAT64: 8,
};
function numberAt(bytes: Uint8Array, type: string, index: number): number | bigint {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    at = index * componentBytes[type]!;
  switch (type) {
    case 'INT8':
      return view.getInt8(at);
    case 'UINT8':
      return view.getUint8(at);
    case 'INT16':
      return view.getInt16(at, true);
    case 'UINT16':
      return view.getUint16(at, true);
    case 'INT32':
      return view.getInt32(at, true);
    case 'UINT32':
      return view.getUint32(at, true);
    case 'INT64':
      return view.getBigInt64(at, true);
    case 'UINT64':
      return view.getBigUint64(at, true);
    case 'FLOAT32':
      return view.getFloat32(at, true);
    case 'FLOAT64':
      return view.getFloat64(at, true);
    default:
      throw new Error('Invalid structural metadata component type.');
  }
}
function rawValue(c: GltfPropertyColumn, row: number) {
  if (c.type === 'STRING') {
    const start = Number(numberAt(c.offsets!, c.offsetType!, row)),
      end = Number(numberAt(c.offsets!, c.offsetType!, row + 1));
    if (start > end || end > c.values.length) throw new RangeError('Invalid property string offsets.');
    return new TextDecoder('utf-8', { fatal: true }).decode(c.values.subarray(start, end));
  }
  if (c.type === 'BOOLEAN') return !!(c.values[row >>> 3]! & (1 << (row & 7)));
  const values = Array.from({ length: c.elements }, (_, j) =>
    numberAt(c.values, c.component, row * c.elements + j)
  );
  return c.elements === 1 ? values[0] : values;
}
export function propertyRow(table: GltfPropertyTable, row: number) {
  if (row >= table.count) throw new RangeError('Feature ID is outside its property table.');
  const properties = Object.fromEntries(
    table.columns.map((c) => {
      let value: unknown = rawValue(c, row);
      const missing =
        Array.isArray(value) && Array.isArray(c.noData)
          ? value.length === c.noData.length && value.every((v, i) => v === (c.noData as unknown[])[i])
          : value === c.noData;
      if (missing) value = c.defaultValue;
      else if (c.normalized || c.scale !== undefined || c.offset !== undefined) {
        const transform = (v: unknown, i: number) => {
          let n = Number(v);
          if (c.normalized) {
            const signed = c.component.startsWith('INT');
            n = Math.max(signed ? -1 : 0, n / (2 ** (8 * c.width - (signed ? 1 : 0)) - 1));
          }
          const parameter = (p: number | readonly number[] | undefined, base: number) =>
            typeof p === 'number' ? p : (p?.[i] ?? base);
          return n * parameter(c.scale, 1) + parameter(c.offset, 0);
        };
        value = Array.isArray(value) ? value.map(transform) : transform(value, 0);
      }
      return [c.name, value];
    })
  );
  return { propertyTable: table.index, row, class: table.className, properties };
}
