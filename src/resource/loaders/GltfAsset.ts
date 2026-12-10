import { Cartesian3, Matrix4, Quaternion } from '@cesium/core';
import {
  componentBytes,
  type GltfPropertyTable,
  type GltfPropertyColumn,
} from '../../shared/data/GltfProperties.js';
import type { ModelAssetData, ModelDrawData, ModelGeometryData } from '../../shared/data/ModelAsset.js';

type RecordData = Readonly<Record<string, unknown>>;
type Vector3 = readonly [number, number, number];
type Color4 = readonly [number, number, number, number];
interface BufferSpec {
  readonly length: number;
  readonly uri: string | undefined;
}
interface ViewSpec {
  readonly buffer: number;
  readonly offset: number;
  readonly length: number;
  readonly stride: number | undefined;
}
interface AccessorSpec {
  readonly view: ViewSpec;
  readonly offset: number;
  readonly count: number;
  readonly component: number;
  readonly type: unknown;
  readonly sparse: boolean;
  readonly normalized: boolean;
  readonly minimum: unknown;
  readonly maximum: unknown;
}
interface MaterialSpec {
  readonly color: Color4;
  readonly doubleSided: boolean;
}
interface PrimitiveSpec {
  readonly metadata?: unknown;
  readonly feature?: { accessor: number; count: number; nullId?: number; table?: number };
  readonly position: number;
  readonly indices: number;
  readonly material: MaterialSpec;
}
interface NodeSpec {
  readonly extras?: unknown;
  readonly matrix: Matrix4;
  readonly mesh: number | undefined;
  readonly children: readonly number[];
}
interface PositionData {
  readonly values: Float32Array<ArrayBuffer>;
  readonly minimum: Vector3;
  readonly maximum: Vector3;
}
interface IndexData {
  readonly values: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>;
  readonly maximum: number;
}
interface Parsed {
  readonly extras?: unknown;
  readonly tables: readonly unknown[];
  readonly schema: RecordData;
  readonly views: readonly ViewSpec[];
  readonly buffers: readonly BufferSpec[];
  readonly accessors: readonly AccessorSpec[];
  readonly meshes: readonly (readonly PrimitiveSpec[])[];
  readonly nodes: readonly NodeSpec[];
  readonly roots: readonly number[];
}

/**
 * Parse and prepare the accepted static, untextured, opaque glTF 2.0 slice on the resource CPU owner.
 * Feature admission follows the accepted fork's validateNativeModelAsset; binary/graph ingress is explicit here because the original general GltfLoader is not a runtime dependency.
 */
export class GltfAsset {
  /** Raw buffer URIs, indexed like glTF buffers; undefined identifies the GLB BIN buffer. */
  readonly bufferUris: readonly (string | undefined)[];
  /** Buffers consumed by active POSITION/index accessors; unused source entries never require download/decode. */
  readonly requiredBuffers: readonly number[];
  private readonly _parsed: Parsed;
  private readonly _bin: Uint8Array<ArrayBuffer> | undefined;

  /**
   * @private Retain only parsed input/metadata; the source bytes stay caller-owned and no GPU allocation occurs.
   */
  private constructor(parsed: Parsed, bin: Uint8Array<ArrayBuffer> | undefined) {
    this._parsed = parsed;
    this._bin = bin;
    this.bufferUris = Object.freeze(parsed.buffers.map((buffer) => buffer.uri));
    this.requiredBuffers = Object.freeze(_requiredBuffers(parsed));
  }

  /**
   * Read actual JSON glTF or GLB 2.0 and admit its static capabilities before binary preparation/GPU work.
   * @param source Actual UTF-8 JSON or GLB bytes; copied geometry is produced separately by prepare.
   * @returns Parsed metadata and indexed buffer URIs for the future scheduled content owner.
   * @throws Error for malformed JSON/GLB, unsupported version/capability, layout metadata or invalid scene graph.
   */
  static parse(source: ArrayBuffer): GltfAsset {
    if (!(source instanceof ArrayBuffer)) {
      throw new TypeError('glTF source must be an ArrayBuffer.');
    }
    const container = _container(source);
    const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(container.json));
    return new GltfAsset(_parse(raw), container.bin);
  }

  /**
   * Prepare packed geometry and active node instances once from actual available bytes.
   * @param externalBuffers Indexed external ArrayBuffers; undefined entries use inline data URI or GLB BIN. Input bytes remain owned by the caller.
   * @returns Owned Float32 positions, uint16/uint32 indices, actual position bounds and Float64 glTF node-world matrices. No ECEF/axis transform is applied here.
   * @throws Error for missing/truncated bytes, bad binary ranges, nonfinite positions or indices outside their primitive's vertex range.
   */
  prepare(externalBuffers: readonly (ArrayBuffer | undefined)[] = []): ModelAssetData {
    if (!Array.isArray(externalBuffers)) {
      throw new TypeError('glTF external buffers must be an indexed array.');
    }
    for (const value of externalBuffers) {
      if (value !== undefined && !(value instanceof ArrayBuffer)) {
        throw new TypeError('glTF external buffer must be an ArrayBuffer.');
      }
    }
    const parsed = this._parsed;
    const resolved: (Uint8Array<ArrayBuffer> | undefined)[] = [];
    const positions: (PositionData | undefined)[] = [];
    const indices: (IndexData | undefined)[] = [];
    const tables = new Map<number, GltfPropertyTable>();
    const propertyTable = (index: number) => {
      let table = tables.get(index);
      if (!table) {
        table = _propertyTable(parsed, index, (view) => {
          const source = _buffer(view.buffer, parsed.buffers, resolved, externalBuffers, this._bin);
          return source.slice(view.offset, view.offset + view.length);
        });
        tables.set(index, table);
      }
      return table;
    };
    const geometries: ModelGeometryData[] = [];
    const draws: ModelDrawData[] = [];
    const prepared = new Map<PrimitiveSpec, number>();
    const worlds: (Matrix4 | undefined)[] = [];
    const stack: number[] = [];
    const parents: (number | undefined)[] = [];
    for (let index = parsed.roots.length - 1; index >= 0; index--) {
      stack.push(parsed.roots[index]!);
      parents.push(undefined);
    }
    while (stack.length !== 0) {
      const nodeIndex = stack.pop()!;
      const parent = parents.pop();
      const node = parsed.nodes[nodeIndex]!;
      const world =
        parent === undefined
          ? Matrix4.clone(node.matrix)
          : Matrix4.multiply(worlds[parent]!, node.matrix, new Matrix4());
      worlds[nodeIndex] = world;
      if (node.mesh !== undefined) {
        for (const [sourcePrimitive, primitive] of parsed.meshes[node.mesh]!.entries()) {
          let geometry = prepared.get(primitive);
          if (geometry === undefined) {
            let position = positions[primitive.position];
            if (position === undefined) {
              const accessor = parsed.accessors[primitive.position]!;
              position = _positions(
                accessor,
                _buffer(accessor.view.buffer, parsed.buffers, resolved, externalBuffers, this._bin)
              );
              positions[primitive.position] = position;
            }
            let index = indices[primitive.indices];
            if (index === undefined) {
              const accessor = parsed.accessors[primitive.indices]!;
              index = _indices(
                accessor,
                _buffer(accessor.view.buffer, parsed.buffers, resolved, externalBuffers, this._bin)
              );
              indices[primitive.indices] = index;
            }
            if (index.maximum >= position.values.length / 3) {
              throw new Error('glTF index exceeds its primitive vertex range.');
            }
            geometry = geometries.length;
            geometries.push({
              ...(primitive.feature
                ? {
                    featureIds: _features(
                      parsed.accessors[primitive.feature.accessor]!,
                      _buffer(
                        parsed.accessors[primitive.feature.accessor]!.view.buffer,
                        parsed.buffers,
                        resolved,
                        externalBuffers,
                        this._bin
                      ),
                      primitive.feature.count,
                      primitive.feature.nullId
                    ),
                  }
                : {}),
              ...(primitive.feature?.table === undefined
                ? {}
                : { propertyTable: propertyTable(primitive.feature.table) }),
              positions: position.values,
              indices: index.values,
              minimum: position.minimum,
              maximum: position.maximum,
            });
            prepared.set(primitive, geometry);
          }
          const matrix = new Float64Array(Matrix4.toArray(world));
          // Finite authored TRS can overflow during hierarchy multiplication (for example 1e200 * 1e200).
          // Reject that actual preparation result before transfer/GPU use; this is not a frame-time check.
          if (!matrix.every(Number.isFinite)) {
            throw new Error('glTF accumulated node matrix must remain finite.');
          }
          draws.push({
            sourceNode: nodeIndex,
            sourceMesh: node.mesh,
            sourcePrimitive,
            ...((primitive.metadata ?? node.extras ?? parsed.extras) === undefined
              ? {}
              : { metadata: primitive.metadata ?? node.extras ?? parsed.extras }),
            ...(primitive.feature?.nullId === undefined ? {} : { nullFeatureId: primitive.feature.nullId }),
            geometry,
            matrix,
            color: [...primitive.material.color],
            doubleSided: primitive.material.doubleSided,
          });
        }
      }
      for (let index = node.children.length - 1; index >= 0; index--) {
        stack.push(node.children[index]!);
        parents.push(nodeIndex);
      }
    }
    return { geometries, draws };
  }
}

/**
 * @private Dependency discovery uses exactly the active geometry consumed by prepare. An unused buffer URI may be unavailable and must not delay or fail a drawable model.
 */
function _requiredBuffers(parsed: Parsed): number[] {
  const required = new Set<number>();
  const stack = [...parsed.roots];
  while (stack.length !== 0) {
    const node = parsed.nodes[stack.pop()!]!;
    if (node.mesh !== undefined) {
      for (const primitive of parsed.meshes[node.mesh]!) {
        if (primitive.feature?.table !== undefined) {
          const table = _record(parsed.tables[primitive.feature.table], 'propertyTable');
          for (const prop of Object.values(_record(table.properties ?? {}, 'table.properties'))) {
            const col = _record(prop, 'property');
            for (const key of ['values', 'stringOffsets', 'arrayOffsets'])
              if (col[key] !== undefined)
                required.add(parsed.views[_index(col[key], parsed.views.length, key)]!.buffer);
          }
        }
        if (primitive.feature) required.add(parsed.accessors[primitive.feature.accessor]!.view.buffer);
        required.add(parsed.accessors[primitive.position]!.view.buffer);
        required.add(parsed.accessors[primitive.indices]!.view.buffer);
      }
    }
    for (const child of node.children) {
      stack.push(child);
    }
  }
  return [...required];
}

/**
 * @private GLB framing is an external byte boundary; JSON must be first and all chunk ranges must fit the declared container.
 */
function _container(source: ArrayBuffer): {
  json: Uint8Array<ArrayBuffer>;
  bin: Uint8Array<ArrayBuffer> | undefined;
} {
  const data = new Uint8Array(source);
  const view = new DataView(source);
  if (source.byteLength < 4 || view.getUint32(0, true) !== 0x46546c67) {
    return { json: data, bin: undefined };
  }
  if (source.byteLength < 20 || view.getUint32(4, true) !== 2) {
    throw new Error('Only GLB version 2 is supported.');
  }
  if (view.getUint32(8, true) !== source.byteLength) {
    throw new Error('GLB declared length does not match its bytes.');
  }
  let offset = 12;
  let json: Uint8Array<ArrayBuffer> | undefined;
  let bin: Uint8Array<ArrayBuffer> | undefined;
  while (offset < source.byteLength) {
    if (offset + 8 > source.byteLength) {
      throw new Error('GLB chunk header exceeds container length.');
    }
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    offset += 8;
    if (length % 4 !== 0 || offset + length > source.byteLength) {
      throw new Error('GLB chunk length exceeds container range/alignment.');
    }
    if (json === undefined) {
      if (type !== 0x4e4f534a) {
        throw new Error('GLB first chunk must be JSON.');
      }
      json = new Uint8Array(source, offset, length);
    } else if (type === 0x004e4942) {
      if (bin !== undefined) {
        throw new Error('GLB contains duplicate BIN chunks.');
      }
      bin = new Uint8Array(source, offset, length);
    } else if (type === 0x4e4f534a) {
      throw new Error('GLB contains duplicate JSON chunks.');
    }
    offset += length;
  }
  if (json === undefined) {
    throw new Error('GLB JSON chunk is missing.');
  }
  return { json, bin };
}

/**
 * @private Admit external JSON once; internal preparation consumes these numeric indices and formats directly.
 */
function _parse(value: unknown): Parsed {
  const root = _record(value, 'glTF');
  const asset = _record(root.asset, 'asset');
  if (asset.version !== '2.0' || (asset.minVersion !== undefined && asset.minVersion !== '2.0')) {
    throw new Error('Only glTF asset version 2.0 is supported.');
  }
  if (
    _array(root.images, 'images').length ||
    _array(root.skins, 'skins').length ||
    _array(root.animations, 'animations').length ||
    _array(root.extensionsUsed, 'extensionsUsed').some(
      (ext) => ext !== 'EXT_mesh_features' && ext !== 'EXT_structural_metadata'
    ) ||
    _array(root.extensionsRequired, 'extensionsRequired').some(
      (ext) => ext !== 'EXT_mesh_features' && ext !== 'EXT_structural_metadata'
    ) ||
    (root.extensions !== undefined && !_onlyExtension(root.extensions, 'EXT_structural_metadata'))
  ) {
    throw new Error('Static untextured glTF without extensions, skins or animations is the supported slice.');
  }

  const structural = _record(
    _record(root.extensions ?? {}, 'extensions').EXT_structural_metadata ?? {},
    'structural metadata'
  );
  const tables = _array(structural.propertyTables, 'propertyTables');
  const schema = _record(structural.schema ?? {}, 'schema');
  const buffers: BufferSpec[] = [];
  for (const item of _array(root.buffers, 'buffers')) {
    const raw = _record(item, 'buffer');
    if (raw.uri !== undefined && typeof raw.uri !== 'string') {
      throw new Error('glTF buffer uri must be a string.');
    }
    buffers.push({
      length: _integer(raw.byteLength, 'buffer.byteLength', 1),
      uri: raw.uri as string | undefined,
    });
  }
  const views: ViewSpec[] = [];
  for (const item of _array(root.bufferViews, 'bufferViews')) {
    const raw = _record(item, 'bufferView');
    const buffer = _index(raw.buffer, buffers.length, 'bufferView.buffer');
    const offset = _integer(raw.byteOffset ?? 0, 'bufferView.byteOffset');
    const length = _integer(raw.byteLength, 'bufferView.byteLength', 1);
    const stride =
      raw.byteStride === undefined ? undefined : _integer(raw.byteStride, 'bufferView.byteStride', 4);
    if (offset + length > buffers[buffer]!.length) {
      throw new Error('glTF bufferView range exceeds buffer length.');
    }
    if (stride !== undefined && (stride > 252 || stride % 4 !== 0)) {
      throw new Error('glTF bufferView byteStride is outside supported alignment/range.');
    }
    views.push({ buffer, offset, length, stride });
  }
  const accessors: AccessorSpec[] = [];
  for (const item of _array(root.accessors, 'accessors')) {
    const raw = _record(item, 'accessor');
    const view = views[_index(raw.bufferView, views.length, 'accessor.bufferView')]!;
    if (raw.normalized !== undefined && typeof raw.normalized !== 'boolean') {
      throw new Error('glTF accessor normalized must be boolean.');
    }
    accessors.push({
      view,
      offset: _integer(raw.byteOffset ?? 0, 'accessor.byteOffset'),
      count: _integer(raw.count, 'accessor.count', 1, 0xffffffff),
      component: _integer(raw.componentType, 'accessor.componentType'),
      type: raw.type,
      sparse: raw.sparse !== undefined,
      normalized: raw.normalized === true,
      minimum: raw.min,
      maximum: raw.max,
    });
  }
  const materials: MaterialSpec[] = [];
  for (const item of _array(root.materials, 'materials')) {
    const raw = _record(item, 'material');
    const pbr =
      raw.pbrMetallicRoughness === undefined
        ? {}
        : _record(raw.pbrMetallicRoughness, 'material.pbrMetallicRoughness');
    if (
      (raw.alphaMode ?? 'OPAQUE') !== 'OPAQUE' ||
      raw.extensions !== undefined ||
      raw.normalTexture !== undefined ||
      raw.occlusionTexture !== undefined ||
      raw.emissiveTexture !== undefined ||
      pbr.baseColorTexture !== undefined ||
      pbr.metallicRoughnessTexture !== undefined
    ) {
      throw new Error(
        'Only opaque baseColorFactor is supported; textured/PBR/transparent shading is not implemented.'
      );
    }
    if (raw.doubleSided !== undefined && typeof raw.doubleSided !== 'boolean') {
      throw new Error('glTF material.doubleSided must be boolean.');
    }
    const color = (pbr.baseColorFactor === undefined
      ? [1, 1, 1, 1]
      : _numbers(pbr.baseColorFactor, 4, 'baseColorFactor')) as unknown as Color4;
    if (color.some((value) => value < 0 || value > 1)) {
      throw new Error('glTF baseColorFactor must be within [0,1].');
    }
    materials.push({ color, doubleSided: raw.doubleSided === true });
  }
  const meshes: PrimitiveSpec[][] = [];
  for (const item of _array(root.meshes, 'meshes')) {
    const raw = _record(item, 'mesh');
    const primitives: PrimitiveSpec[] = [];
    const source = _array(raw.primitives, 'mesh.primitives');
    if (source.length === 0) {
      throw new Error('glTF mesh requires a nonempty primitives array.');
    }
    for (const value of source) {
      const primitive = _record(value, 'primitive');
      const attributes = _record(primitive.attributes, 'primitive.attributes');
      const position = _index(attributes.POSITION, accessors.length, 'primitive position accessor');
      const indices = _index(primitive.indices, accessors.length, 'primitive indices accessor');
      const p = accessors[position]!;
      const i = accessors[indices]!;
      if (
        (primitive.mode ?? 4) !== 4 ||
        primitive.targets !== undefined ||
        (primitive.extensions !== undefined && !_onlyExtension(primitive.extensions, 'EXT_mesh_features'))
      ) {
        throw new Error('Only static indexed triangle primitives without extensions are supported.');
      }
      if (p.component !== 5126 || p.type !== 'VEC3' || p.sparse || p.normalized) {
        throw new Error('Position requires supported FLOAT VEC3 without sparse/normalized data.');
      }
      const minimum = _numbers(p.minimum, 3, 'position minimum bounds');
      const maximum = _numbers(p.maximum, 3, 'position maximum bounds');
      for (let axis = 0; axis < 3; axis++) {
        if (minimum[axis]! > maximum[axis]!) {
          throw new Error('Invalid glTF position bounds.');
        }
      }
      if (
        (i.component !== 5123 && i.component !== 5125) ||
        i.type !== 'SCALAR' ||
        i.sparse ||
        i.normalized ||
        i.count % 3 !== 0 ||
        i.view.stride !== undefined
      ) {
        throw new Error('Triangle indices require supported uint16/uint32 SCALAR data.');
      }
      const material =
        primitive.material === undefined
          ? { color: [1, 1, 1, 1] as Color4, doubleSided: false }
          : materials[_index(primitive.material, materials.length, 'primitive.material')]!;
      const ext = (primitive.extensions as RecordData | undefined)?.EXT_mesh_features;
      let feature: PrimitiveSpec['feature'];
      if (ext !== undefined) {
        const sets = _array(_record(ext, 'EXT_mesh_features').featureIds, 'featureIds');
        const set = _record(sets[0], 'featureIds[0]');
        if (
          !Number.isSafeInteger(set.attribute) ||
          !Number.isSafeInteger(set.featureCount) ||
          Number(set.featureCount) < 1
        ) {
          throw new Error('Static glTF picking requires an attribute-backed feature set.');
        }
        const accessor = _index(
          attributes['_FEATURE_ID_' + set.attribute],
          accessors.length,
          'feature accessor'
        );
        const field = accessors[accessor]!;
        if (
          field.type !== 'SCALAR' ||
          ![5121, 5123, 5125].includes(field.component) ||
          field.count !== p.count ||
          field.normalized ||
          field.sparse
        ) {
          throw new Error('Invalid glTF unsigned vertex Feature ID accessor.');
        }
        feature = {
          accessor,
          count: Number(set.featureCount),
          ...(set.propertyTable === undefined
            ? {}
            : { table: _index(set.propertyTable, tables.length, 'feature propertyTable') }),
          ...(set.nullFeatureId === undefined ? {} : { nullId: Number(set.nullFeatureId) }),
        };
      }
      primitives.push({
        position,
        indices,
        material,
        metadata: primitive.extras ?? raw.extras,
        ...(feature ? { feature } : {}),
      });
    }
    meshes.push(primitives);
  }
  const rawNodes = _array(root.nodes, 'nodes');
  const nodes: NodeSpec[] = [];
  for (const item of rawNodes) {
    const raw = _record(item, 'node');
    if (raw.extensions !== undefined || raw.skin !== undefined || raw.weights !== undefined) {
      throw new Error('Node deformation/instancing/extensions are not supported.');
    }
    let matrix: Matrix4;
    if (raw.matrix !== undefined) {
      if (raw.translation !== undefined || raw.rotation !== undefined || raw.scale !== undefined) {
        throw new Error('glTF node matrix and TRS cannot both be specified.');
      }
      matrix = Matrix4.fromArray(_numbers(raw.matrix, 16, 'node.matrix'));
      if (matrix[3] !== 0 || matrix[7] !== 0 || matrix[11] !== 0 || matrix[15] !== 1) {
        throw new Error('glTF node matrix must be affine.');
      }
    } else {
      const translation =
        raw.translation === undefined ? [0, 0, 0] : _numbers(raw.translation, 3, 'node.translation');
      const scale = raw.scale === undefined ? [1, 1, 1] : _numbers(raw.scale, 3, 'node.scale');
      const rotation = raw.rotation === undefined ? [0, 0, 0, 1] : _numbers(raw.rotation, 4, 'node.rotation');
      if (
        Math.abs(rotation[0]! ** 2 + rotation[1]! ** 2 + rotation[2]! ** 2 + rotation[3]! ** 2 - 1) > 0.0001
      ) {
        throw new Error('glTF node rotation must be a unit quaternion.');
      }
      matrix = Matrix4.fromTranslationQuaternionRotationScale(
        new Cartesian3(...translation),
        new Quaternion(...rotation),
        new Cartesian3(...scale)
      );
    }
    const children: number[] = [];
    for (const child of _array(raw.children, 'node.children')) {
      children.push(_index(child, rawNodes.length, 'node child index'));
    }
    nodes.push({
      matrix,
      extras: raw.extras,
      mesh: raw.mesh === undefined ? undefined : _index(raw.mesh, meshes.length, 'node mesh index'),
      children,
    });
  }
  const parents = new Uint8Array(nodes.length);
  for (const node of nodes) {
    for (const child of node.children) {
      if (parents[child] !== 0) {
        throw new Error('glTF node graph must be a tree without duplicate parents.');
      }
      parents[child] = 1;
    }
  }
  // Iterative topological validation also rejects cycles in inactive nodes, without risking recursive call-stack overflow on valid deep graphs.
  const ready: number[] = [];
  for (let index = 0; index < nodes.length; index++) {
    if (parents[index] === 0) {
      ready.push(index);
    }
  }
  let visited = 0;
  while (visited < ready.length) {
    const node = nodes[ready[visited++]!]!;
    for (const child of node.children) {
      ready.push(child);
    }
  }
  if (visited !== nodes.length) {
    throw new Error('glTF node graph contains a cycle.');
  }
  const scenes = _array(root.scenes, 'scenes');
  const roots: number[] = [];
  const selectedScene =
    root.scene === undefined
      ? scenes.length === 0
        ? undefined
        : 0
      : _index(root.scene, scenes.length, 'default scene');
  if (selectedScene !== undefined) {
    const scene = _record(scenes[selectedScene], 'scene');
    const selected = new Set<number>();
    for (const value of _array(scene.nodes, 'scene.nodes')) {
      const index = _index(value, nodes.length, 'scene node index');
      if (parents[index] !== 0 || selected.has(index)) {
        throw new Error('glTF scene root has a parent or duplicate reference.');
      }
      selected.add(index);
      roots.push(index);
    }
  } else {
    for (let index = 0; index < nodes.length; index++) {
      if (parents[index] === 0) {
        roots.push(index);
      }
    }
  }
  return {
    buffers,
    accessors,
    meshes,
    nodes,
    roots,
    views,
    tables,
    schema,
    extras: root.extras ?? asset.extras,
  };
}

/**
 * @private Resolve each actual buffer at most once per preparation; external bytes, inline base64 and GLB BIN retain distinct source ownership.
 */
function _buffer(
  index: number,
  specs: readonly BufferSpec[],
  resolved: (Uint8Array<ArrayBuffer> | undefined)[],
  external: readonly (ArrayBuffer | undefined)[],
  bin: Uint8Array<ArrayBuffer> | undefined
): Uint8Array<ArrayBuffer> {
  const previous = resolved[index];
  if (previous !== undefined) {
    return previous;
  }
  const spec = specs[index]!;
  let value: Uint8Array<ArrayBuffer>;
  const provided = external[index];
  if (provided !== undefined) {
    value = new Uint8Array(provided);
  } else if (spec.uri?.startsWith('data:')) {
    const comma = spec.uri.indexOf(',');
    if (comma === -1 || !spec.uri.slice(0, comma).toLowerCase().endsWith(';base64')) {
      throw new Error('glTF inline buffer requires a base64 data URI.');
    }
    const text = atob(decodeURIComponent(spec.uri.slice(comma + 1)));
    value = new Uint8Array(text.length);
    for (let offset = 0; offset < text.length; offset++) {
      value[offset] = text.charCodeAt(offset);
    }
  } else if (index === 0 && spec.uri === undefined && bin !== undefined) {
    value = bin;
  } else {
    throw new Error('glTF external buffer bytes are missing.');
  }
  if (value.byteLength < spec.length) {
    throw new Error('glTF buffer byte length is smaller than declared.');
  }
  resolved[index] = value;
  return value;
}

/**
 * @private Check the actual byte range once before decoding; schema/count/format have already been admitted.
 */
function _range(
  accessor: AccessorSpec,
  buffer: Uint8Array<ArrayBuffer>,
  elementBytes: number
): { readonly view: DataView; readonly start: number; readonly stride: number } {
  const stride = accessor.view.stride ?? elementBytes;
  const end = accessor.offset + (accessor.count - 1) * stride + elementBytes;
  if (
    stride < elementBytes ||
    accessor.offset % (accessor.component === 5123 ? 2 : 4) !== 0 ||
    end > accessor.view.length ||
    accessor.view.offset + end > buffer.byteLength
  ) {
    throw new Error('glTF accessor binary range exceeds its bufferView length/alignment.');
  }
  return {
    view: new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength),
    start: accessor.view.offset + accessor.offset,
    stride,
  };
}
/**
 * @private Pack strided FLOAT VEC3 data and compute real bounds in the same pass; no frame-time conversion or trust in inaccurate exporter bounds.
 */
function _positions(accessor: AccessorSpec, buffer: Uint8Array<ArrayBuffer>): PositionData {
  const range = _range(accessor, buffer, 12);
  const values = new Float32Array(accessor.count * 3);
  const minimum: [number, number, number] = [Infinity, Infinity, Infinity];
  const maximum: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let index = 0; index < accessor.count; index++) {
    for (let axis = 0; axis < 3; axis++) {
      const value = range.view.getFloat32(range.start + index * range.stride + axis * 4, true);
      if (!Number.isFinite(value)) {
        throw new Error('glTF position values must be finite.');
      }
      values[index * 3 + axis] = value;
      minimum[axis] = Math.min(minimum[axis]!, value);
      maximum[axis] = Math.max(maximum[axis]!, value);
    }
  }
  return { values, minimum, maximum };
}
/**
 * @private Pack supported indices once and retain their maximum so another primitive can validate its vertex range without rescanning shared data.
 */
function _propertyTable(
  parsed: Parsed,
  index: number,
  read: (view: ViewSpec) => Uint8Array<ArrayBuffer>
): GltfPropertyTable {
  const raw = _record(parsed.tables[index], 'property table'),
    className = String(raw.class);
  const cls = _record(_record(parsed.schema.classes, 'schema.classes')[className], 'property class');
  const definitions = _record(cls.properties ?? {}, 'class properties');
  const count = _integer(raw.count, 'property table row count', 1);
  const columns: GltfPropertyColumn[] = [];
  for (const [name, item] of Object.entries(_record(raw.properties ?? {}, 'table properties'))) {
    const def = _record(definitions[name], 'class property'),
      col = _record(item, 'table column');
    const type = String(def.type),
      component = String(def.componentType ?? 'UINT8');
    const elements: Record<string, number> = {
      BOOLEAN: 1,
      STRING: 1,
      SCALAR: 1,
      VEC2: 2,
      VEC3: 3,
      VEC4: 4,
      MAT2: 4,
      MAT3: 9,
      MAT4: 16,
    };
    if (def.array || !elements[type] || !componentBytes[component])
      throw new Error('Unsupported property table type: ' + name);
    const view = (key: string) => read(parsed.views[_index(col[key], parsed.views.length, key)]!);
    const values = view('values'),
      width = componentBytes[component]!;
    const offsetType = String(col.stringOffsetType ?? 'UINT32');
    const offsets = type === 'STRING' ? view('stringOffsets') : undefined;
    if (
      offsets
        ? !['UINT8', 'UINT16', 'UINT32', 'UINT64'].includes(offsetType) ||
          offsets.length < (count + 1) * componentBytes[offsetType]!
        : values.length < (type === 'BOOLEAN' ? Math.ceil(count / 8) : count * elements[type]! * width)
    )
      throw new RangeError('Truncated glTF metadata column ' + name);
    columns.push({
      name,
      type,
      component,
      width,
      elements: elements[type]!,
      values,
      ...(offsets ? { offsets, offsetType } : {}),
      normalized: def.normalized === true,
      noData: def.noData,
      defaultValue: def.default,
      ...((col.scale ?? def.scale) === undefined
        ? {}
        : { scale: (col.scale ?? def.scale) as number | readonly number[] }),
      ...((col.offset ?? def.offset) === undefined
        ? {}
        : { offset: (col.offset ?? def.offset) as number | readonly number[] }),
    });
  }
  return { index, className, count, columns };
}
function _features(
  accessor: AccessorSpec,
  buffer: Uint8Array<ArrayBuffer>,
  count: number,
  nullId?: number
): Uint32Array<ArrayBuffer> {
  const bytes = accessor.component === 5121 ? 1 : accessor.component === 5123 ? 2 : 4;
  const { view, start, stride } = _range(accessor, buffer, bytes);
  return Uint32Array.from({ length: accessor.count }, (_, index) => {
    const offset = start + index * stride;
    const id =
      bytes === 1
        ? view.getUint8(offset)
        : bytes === 2
          ? view.getUint16(offset, true)
          : view.getUint32(offset, true);
    if (id !== nullId && id >= count) throw new RangeError('glTF Feature ID exceeds featureCount.');
    return id;
  });
}
function _indices(accessor: AccessorSpec, buffer: Uint8Array<ArrayBuffer>): IndexData {
  const bytes = accessor.component === 5123 ? 2 : 4;
  const range = _range(accessor, buffer, bytes);
  const values = bytes === 2 ? new Uint16Array(accessor.count) : new Uint32Array(accessor.count);
  let maximum = 0;
  for (let index = 0; index < accessor.count; index++) {
    const value =
      bytes === 2
        ? range.view.getUint16(range.start + index * range.stride, true)
        : range.view.getUint32(range.start + index * range.stride, true);
    values[index] = value;
    maximum = Math.max(maximum, value);
  }
  return { values, maximum };
}
/**
 * @private Parsed JSON records are data only; reject missing/null/array records at this format ingress.
 */
function _onlyExtension(value: unknown, name: string): boolean {
  const names = Object.keys(_record(value, 'extensions'));
  return names.length === 1 && names[0] === name;
}
function _record(value: unknown, path: string): RecordData {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`glTF ${path} must be an object.`);
  }
  return value as RecordData;
}
/**
 * @private Optional schema arrays default to empty only where the glTF format permits absence.
 */
function _array(value: unknown, path: string): readonly unknown[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`glTF ${path} must be an array.`);
  }
  return value;
}
/**
 * @private Admit a finite schema vector once; preparation/frames never repeat its shape checks.
 */
function _numbers(value: unknown, length: number, path: string): number[] {
  if (
    !Array.isArray(value) ||
    value.length !== length ||
    value.some((item) => typeof item !== 'number' || !Number.isFinite(item))
  ) {
    throw new Error(`glTF ${path} requires ${length} finite numbers.`);
  }
  return value as number[];
}
/**
 * @private New schema offsets/counts are checked before numeric layout is retained.
 */
function _integer(value: unknown, path: string, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`glTF ${path} is outside its integer range.`);
  }
  return value;
}
/**
 * @private A new external reference must name a real entry; prepared indices need no later schema checks.
 */
function _index(value: unknown, length: number, path: string): number {
  return _integer(value, path, 0, length - 1);
}
