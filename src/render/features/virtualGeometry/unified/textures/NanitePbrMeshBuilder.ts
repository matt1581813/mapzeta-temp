import { BoundingSphere, Cartesian3, Matrix4, Quaternion } from '@cesium/core';
import {
  MZDR_CLUSTER_META_FULL_LEAF,
  MZDR_NODE_FLAG_LEAF,
  type MznMeshDirectoryView,
} from '../../../../../shared/nanite/MznFormat.js';
import { packCompactTexturedCluster, type PackedCompactCluster } from '../NaniteLimits.js';
import type { CompactClusterUpload } from '../NanitePagePool.js';

export interface ParsedPbrMaterialDef {
  readonly index: number;
  readonly name: string;
  readonly baseColorFactor: readonly [number, number, number, number];
  readonly roughnessFactor: number;
  readonly metallicFactor: number;
  readonly doubleSided: boolean;
  readonly alphaMask: boolean;
  readonly alphaCutoff: number;
  readonly translucent: boolean;
  readonly texCoord: number;
  readonly albedoTexCoord: number;
  readonly armTexCoord: number;
  readonly normalTexCoord: number;
  readonly albedoUri: string | undefined;
  readonly armUri: string | undefined;
  readonly normalUri: string | undefined;
}

export interface CompactNaniteSpatialBound {
  readonly sphere: BoundingSphere;
  readonly aabbMin: readonly [number, number, number];
  readonly aabbMax: readonly [number, number, number];
  readonly texelFactor: number;
}

export interface BuiltNanitePbrInstance {
  readonly worldMatrix: Matrix4;
  readonly featureId?: number | undefined;
  readonly propertyTable?: number | undefined;
  readonly propertyRow?: number | undefined;
}

export interface BuiltNanitePbrPrimitive {
  readonly key: string;
  readonly materialIndex: number;
  readonly material: ParsedPbrMaterialDef;
  readonly worldMatrix: Matrix4;
  readonly instances?: readonly BuiltNanitePbrInstance[] | undefined;
  readonly directory: MznMeshDirectoryView;
  readonly clusters: readonly CompactClusterUpload[];
  readonly localBounds: BoundingSphere;
  readonly spatialBounds: readonly CompactNaniteSpatialBound[];
  readonly texelFactor: number;
  readonly vertexCount: number;
  readonly triangleCount: number;
}

export interface BuiltNanitePbrModel {
  readonly materials: readonly ParsedPbrMaterialDef[];
  readonly primitives: readonly BuiltNanitePbrPrimitive[];
  readonly localBounds: BoundingSphere;
}

interface GltfAccessor {
  readonly bufferView: number;
  readonly byteOffset?: number;
  readonly componentType: number;
  readonly count: number;
  readonly type: string;
}

interface GltfBufferView {
  readonly buffer: number;
  readonly byteOffset?: number;
  readonly byteLength: number;
  readonly byteStride?: number;
}

interface GltfJson {
  readonly buffers?: readonly { readonly uri?: string; readonly byteLength: number }[];
  readonly bufferViews?: readonly GltfBufferView[];
  readonly accessors?: readonly GltfAccessor[];
  readonly images?: readonly {
    readonly uri?: string;
    readonly bufferView?: number;
    readonly mimeType?: string;
  }[];
  readonly textures?: readonly { readonly source?: number }[];
  readonly materials?: readonly {
    readonly name?: string;
    readonly doubleSided?: boolean;
    readonly alphaMode?: string;
    readonly alphaCutoff?: number;
    readonly pbrMetallicRoughness?: {
      readonly baseColorFactor?: readonly number[];
      readonly roughnessFactor?: number;
      readonly metallicFactor?: number;
      readonly baseColorTexture?: { readonly index: number; readonly texCoord?: number };
      readonly metallicRoughnessTexture?: { readonly index: number; readonly texCoord?: number };
    };
    readonly normalTexture?: { readonly index: number; readonly texCoord?: number };
    readonly occlusionTexture?: { readonly index: number; readonly texCoord?: number };
    readonly extensions?: {
      readonly KHR_materials_transmission?: { readonly transmissionFactor?: number };
    };
  }[];
  readonly meshes?: readonly {
    readonly name?: string;
    readonly primitives: readonly {
      readonly attributes: Readonly<Record<string, number>>;
      readonly indices?: number;
      readonly material?: number;
    }[];
  }[];
  readonly nodes?: readonly {
    readonly name?: string;
    readonly mesh?: number;
    readonly children?: readonly number[];
    readonly matrix?: readonly number[];
    readonly translation?: readonly number[];
    readonly rotation?: readonly number[];
    readonly scale?: readonly number[];
    readonly extensions?: {
      readonly EXT_mesh_gpu_instancing?: {
        readonly attributes?: Readonly<Record<string, number>>;
      };
      readonly EXT_instance_features?: {
        readonly featureIds?: readonly {
          readonly attribute?: number;
          readonly featureCount?: number;
          readonly label?: string;
          readonly propertyTable?: number;
        }[];
      };
    };
  }[];
  readonly scenes?: readonly { readonly nodes?: readonly number[] }[];
  readonly scene?: number;
  readonly extensions?: {
    readonly EXT_structural_metadata?: {
      readonly schema?: {
        readonly classes?: Readonly<
          Record<
            string,
            {
              readonly properties?: Readonly<
                Record<string, { readonly type?: string; readonly componentType?: string }>
              >;
            }
          >
        >;
      };
      readonly propertyTables?: readonly {
        readonly class?: string;
        readonly count?: number;
        readonly properties?: Readonly<Record<string, { readonly values?: number }>>;
      }[];
    };
  };
}

const GLB_MAGIC = 0x46546c67;
const GLB_CHUNK_JSON = 0x4e4f534a;
const GLB_CHUNK_BIN = 0x004e4942;

/** Unpack a JSON glTF or binary GLB ArrayBuffer into its parsed JSON object and optional embedded BIN slice. */
export function unpackGltfContainer(buffer: ArrayBuffer): {
  readonly json: GltfJson;
  readonly bin: Uint8Array<ArrayBuffer> | undefined;
  readonly externalBufferUris: readonly (string | undefined)[];
} {
  if (buffer.byteLength < 12) {
    throw new RangeError('glTF/GLB buffer is too short.');
  }
  const view = new DataView(buffer);
  let jsonBytes: Uint8Array;
  let bin: Uint8Array<ArrayBuffer> | undefined;
  if (view.getUint32(0, true) === GLB_MAGIC) {
    let offset = 12;
    let foundJson: Uint8Array | undefined;
    while (offset + 8 <= buffer.byteLength) {
      const chunkLen = view.getUint32(offset, true);
      const chunkType = view.getUint32(offset + 4, true);
      offset += 8;
      if (offset + chunkLen > buffer.byteLength) {
        throw new RangeError('GLB chunk extends past end of file.');
      }
      if (chunkType === GLB_CHUNK_JSON) {
        foundJson = new Uint8Array(buffer, offset, chunkLen);
      } else if (chunkType === GLB_CHUNK_BIN) {
        bin = new Uint8Array(buffer, offset, chunkLen);
      }
      offset += chunkLen;
    }
    if (foundJson === undefined) {
      throw new TypeError('GLB container missing JSON chunk.');
    }
    jsonBytes = foundJson;
  } else {
    jsonBytes = new Uint8Array(buffer);
  }
  const json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(jsonBytes)) as GltfJson;
  const externalBufferUris = (json.buffers ?? []).map((b) => b.uri);
  return { json, bin, externalBufferUris };
}

function readAccessorFloat32(
  json: GltfJson,
  buffers: readonly Uint8Array[],
  accessorIndex: number,
  components: number
): Float32Array<ArrayBuffer> {
  const acc = json.accessors![accessorIndex]!;
  const bv = json.bufferViews![acc.bufferView]!;
  const src = buffers[bv.buffer]!;
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const stride = bv.byteStride ?? components * 4;
  const view = new DataView(src.buffer, src.byteOffset, src.byteLength);
  const out = new Float32Array(acc.count * components);
  for (let i = 0; i < acc.count; i++) {
    const off = base + i * stride;
    for (let c = 0; c < components; c++) {
      out[i * components + c] = view.getFloat32(off + c * 4, true);
    }
  }
  return out;
}

function readAccessorIndices(
  json: GltfJson,
  buffers: readonly Uint8Array[],
  accessorIndex: number
): Uint32Array<ArrayBuffer> {
  const acc = json.accessors![accessorIndex]!;
  const bv = json.bufferViews![acc.bufferView]!;
  const src = buffers[bv.buffer]!;
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const view = new DataView(src.buffer, src.byteOffset, src.byteLength);
  const out = new Uint32Array(acc.count);
  if (acc.componentType === 5123) {
    for (let i = 0; i < acc.count; i++) {
      out[i] = view.getUint16(base + i * 2, true);
    }
  } else if (acc.componentType === 5125) {
    for (let i = 0; i < acc.count; i++) {
      out[i] = view.getUint32(base + i * 4, true);
    }
  } else if (acc.componentType === 5121) {
    for (let i = 0; i < acc.count; i++) {
      out[i] = view.getUint8(base + i);
    }
  } else {
    throw new TypeError(`Unsupported glTF index componentType ${acc.componentType}`);
  }
  return out;
}

function readAccessorScalarUint(
  json: GltfJson,
  buffers: readonly Uint8Array[],
  accessorIndex: number
): Uint32Array<ArrayBuffer> {
  const acc = json.accessors![accessorIndex]!;
  const bv = json.bufferViews![acc.bufferView]!;
  const src = buffers[bv.buffer]!;
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const view = new DataView(src.buffer, src.byteOffset, src.byteLength);
  const out = new Uint32Array(acc.count);
  const stride =
    bv.byteStride ??
    (acc.componentType === 5121 || acc.componentType === 5120
      ? 1
      : acc.componentType === 5123 || acc.componentType === 5122
        ? 2
        : 4);
  if (acc.componentType === 5121) {
    for (let i = 0; i < acc.count; i++) {
      out[i] = view.getUint8(base + i * stride);
    }
  } else if (acc.componentType === 5123) {
    for (let i = 0; i < acc.count; i++) {
      out[i] = view.getUint16(base + i * stride, true);
    }
  } else if (acc.componentType === 5125) {
    for (let i = 0; i < acc.count; i++) {
      out[i] = view.getUint32(base + i * stride, true);
    }
  } else if (acc.componentType === 5126) {
    for (let i = 0; i < acc.count; i++) {
      out[i] = Math.round(view.getFloat32(base + i * stride, true)) >>> 0;
    }
  } else {
    throw new TypeError(`Unsupported glTF scalar integer componentType ${acc.componentType}`);
  }
  return out;
}

function parseStructuralMetadataIds(
  json: GltfJson,
  buffers: readonly Uint8Array[]
): readonly (Uint32Array | undefined)[] {
  const sm = json.extensions?.EXT_structural_metadata;
  const tables = sm?.propertyTables;
  if (tables === undefined || tables.length === 0) {
    return [];
  }
  const classes = sm?.schema?.classes;
  return tables.map((table) => {
    const count = table.count ?? 0;
    const props = table.properties;
    if (count <= 0 || props === undefined) {
      return undefined;
    }
    const clsProps = table.class !== undefined ? classes?.[table.class]?.properties : undefined;
    let chosenName: string | undefined;
    for (const preferred of ['primitiveId', 'featureId', 'id']) {
      if (props[preferred]?.values !== undefined) {
        chosenName = preferred;
        break;
      }
    }
    if (chosenName === undefined) {
      for (const k of Object.keys(props)) {
        if (props[k]?.values !== undefined) {
          chosenName = k;
          break;
        }
      }
    }
    if (chosenName === undefined) {
      return undefined;
    }
    const bvIdx = props[chosenName]?.values;
    if (bvIdx === undefined) {
      return undefined;
    }
    const bv = json.bufferViews?.[bvIdx];
    if (bv === undefined) {
      return undefined;
    }
    const src = buffers[bv.buffer];
    if (src === undefined) {
      return undefined;
    }
    const base = bv.byteOffset ?? 0;
    const dv = new DataView(src.buffer, src.byteOffset + base, bv.byteLength);
    const compType = clsProps?.[chosenName]?.componentType ?? 'UINT32';
    const out = new Uint32Array(count);
    if (compType === 'UINT8' || compType === 'INT8') {
      if (dv.byteLength < count) return undefined;
      for (let i = 0; i < count; i++) out[i] = dv.getUint8(i);
    } else if (compType === 'UINT16' || compType === 'INT16') {
      if (dv.byteLength < count * 2) return undefined;
      for (let i = 0; i < count; i++) out[i] = dv.getUint16(i * 2, true);
    } else if (compType === 'UINT32' || compType === 'INT32') {
      if (dv.byteLength < count * 4) return undefined;
      for (let i = 0; i < count; i++) out[i] = dv.getUint32(i * 4, true);
    } else if (compType === 'UINT64' || compType === 'INT64') {
      if (dv.byteLength < count * 8) return undefined;
      for (let i = 0; i < count; i++) out[i] = Number(dv.getBigUint64(i * 8, true)) >>> 0;
    } else {
      return undefined;
    }
    return out;
  });
}

function computeSmoothNormals(positions: Float32Array, indices: Uint32Array): Float32Array<ArrayBuffer> {
  const normals = new Float32Array(positions.length);
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i]! * 3;
    const b = indices[i + 1]! * 3;
    const c = indices[i + 2]! * 3;
    const abx = positions[b]! - positions[a]!;
    const aby = positions[b + 1]! - positions[a + 1]!;
    const abz = positions[b + 2]! - positions[a + 2]!;
    const acx = positions[c]! - positions[a]!;
    const acy = positions[c + 1]! - positions[a + 1]!;
    const acz = positions[c + 2]! - positions[a + 2]!;
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    normals[a] = normals[a]! + nx;
    normals[a + 1] = normals[a + 1]! + ny;
    normals[a + 2] = normals[a + 2]! + nz;
    normals[b] = normals[b]! + nx;
    normals[b + 1] = normals[b + 1]! + ny;
    normals[b + 2] = normals[b + 2]! + nz;
    normals[c] = normals[c]! + nx;
    normals[c + 1] = normals[c + 1]! + ny;
    normals[c + 2] = normals[c + 2]! + nz;
  }
  for (let v = 0; v < normals.length; v += 3) {
    const len = Math.hypot(normals[v]!, normals[v + 1]!, normals[v + 2]!);
    if (len > 1e-8) {
      normals[v] = normals[v]! / len;
      normals[v + 1] = normals[v + 1]! / len;
      normals[v + 2] = normals[v + 2]! / len;
    } else {
      normals[v] = 0;
      normals[v + 1] = 0;
      normals[v + 2] = 1;
    }
  }
  return normals;
}

function expandMorton10(v: number): number {
  let x = Math.min(1023, Math.max(0, v)) & 0x3ff;
  x = (x | (x << 16)) & 0x030000ff;
  x = (x | (x << 8)) & 0x0300f00f;
  x = (x | (x << 4)) & 0x030c30c3;
  x = (x | (x << 2)) & 0x09249249;
  return x >>> 0;
}

/**
 * Partition an indexed triangle mesh with positions, normals, and optional UV0..3 into spatially coherent
 * <=128-triangle, <=256-vertex compact Nanite clusters plus a SI-meter MZN v1 directory for GPU culling.
 */
export function clusterizeIndexedMeshToCompactNanite(input: {
  readonly key: string;
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs?: Float32Array | undefined;
  readonly uvSets?: readonly Float32Array[] | undefined;
  readonly indices: Uint32Array;
  readonly cullMode: 0 | 1 | 2;
  readonly blend: boolean;
}): {
  readonly directory: MznMeshDirectoryView;
  readonly clusters: readonly CompactClusterUpload[];
  readonly localBounds: BoundingSphere;
  readonly spatialBounds: readonly CompactNaniteSpatialBound[];
  readonly texelFactor: number;
  readonly totalVertices: number;
  readonly totalTriangles: number;
} {
  const { positions, normals, uvs, uvSets: rawUvSets, indices, cullMode, blend } = input;
  const vertexCountTotal = Math.floor(positions.length / 3);
  const resolvedUvSets: Float32Array[] = [];
  if (rawUvSets !== undefined && rawUvSets.length > 0) {
    const count = Math.min(4, rawUvSets.length);
    for (let s = 0; s < count; s++) {
      const uv = rawUvSets[s];
      if (uv !== undefined && uv.length >= vertexCountTotal * 2) {
        resolvedUvSets.push(uv);
      } else {
        resolvedUvSets.push(new Float32Array(vertexCountTotal * 2));
      }
    }
  } else if (uvs !== undefined && uvs.length >= vertexCountTotal * 2) {
    resolvedUvSets.push(uvs);
  }
  const primaryUvs = resolvedUvSets[0];
  const hasUv = primaryUvs !== undefined;
  const triTotal = Math.floor(indices.length / 3);
  if (triTotal === 0) {
    throw new RangeError('Cannot clusterize an empty triangle mesh.');
  }

  let gMinX = Infinity;
  let gMinY = Infinity;
  let gMinZ = Infinity;
  let gMaxX = -Infinity;
  let gMaxY = -Infinity;
  let gMaxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!;
    const y = positions[i + 1]!;
    const z = positions[i + 2]!;
    if (x < gMinX) {
      gMinX = x;
    }
    if (y < gMinY) {
      gMinY = y;
    }
    if (z < gMinZ) {
      gMinZ = z;
    }
    if (x > gMaxX) {
      gMaxX = x;
    }
    if (y > gMaxY) {
      gMaxY = y;
    }
    if (z > gMaxZ) {
      gMaxZ = z;
    }
  }
  const invSpanX = gMaxX - gMinX > 1e-8 ? 1023 / (gMaxX - gMinX) : 0;
  const invSpanY = gMaxY - gMinY > 1e-8 ? 1023 / (gMaxY - gMinY) : 0;
  const invSpanZ = gMaxZ - gMinZ > 1e-8 ? 1023 / (gMaxZ - gMinZ) : 0;

  // Sort triangles by 30-bit 3D Morton code of triangle centroids for tight spatial cluster AABBs.
  const mortonCodes = new Uint32Array(triTotal);
  const order = new Uint32Array(triTotal);
  for (let t = 0; t < triTotal; t++) {
    order[t] = t;
    const i0 = indices[t * 3]! * 3;
    const i1 = indices[t * 3 + 1]! * 3;
    const i2 = indices[t * 3 + 2]! * 3;
    const cx = (positions[i0]! + positions[i1]! + positions[i2]!) * (1 / 3);
    const cy = (positions[i0 + 1]! + positions[i1 + 1]! + positions[i2 + 1]!) * (1 / 3);
    const cz = (positions[i0 + 2]! + positions[i1 + 2]! + positions[i2 + 2]!) * (1 / 3);
    const mx = expandMorton10(Math.round((cx - gMinX) * invSpanX));
    const my = expandMorton10(Math.round((cy - gMinY) * invSpanY));
    const mz = expandMorton10(Math.round((cz - gMinZ) * invSpanZ));
    mortonCodes[t] = (mx | (my << 1) | (mz << 2)) >>> 0;
  }
  order.sort((a, b) => mortonCodes[a]! - mortonCodes[b]!);

  const packedClusters: PackedCompactCluster[] = [];
  const uploads: CompactClusterUpload[] = [];
  const clusterAreaWorld: number[] = [];
  const clusterAreaUv: number[] = [];
  let primAreaWorld = 0;
  let primAreaUv = 0;

  const localVertRemap = new Map<number, number>();
  const localPos: number[] = [];
  const localNor: number[] = [];
  const localUvs: number[][] = resolvedUvSets.map(() => []);
  const localTris: number[] = [];
  let curAreaWorld = 0;
  let curAreaUv = 0;

  const flushCluster = () => {
    if (localTris.length === 0) {
      return;
    }
    const packed = packCompactTexturedCluster({
      positions: Float32Array.from(localPos),
      normals: Float32Array.from(localNor),
      ...(hasUv ? { uvSets: localUvs.map((arr) => Float32Array.from(arr)) } : {}),
      indices: Uint16Array.from(localTris),
      normBits: 10,
    });
    packedClusters.push(packed);
    clusterAreaWorld.push(curAreaWorld);
    clusterAreaUv.push(curAreaUv);
    uploads.push({
      words: packed.words,
      vertexCount: packed.vertexCount,
      triangleCount: packed.triangleCount,
      aabbMin: packed.aabbMin,
      aabbMax: packed.aabbMax,
      cullMode,
      blend,
    });
    localVertRemap.clear();
    localPos.length = 0;
    localNor.length = 0;
    for (const arr of localUvs) {
      arr.length = 0;
    }
    localTris.length = 0;
    curAreaWorld = 0;
    curAreaUv = 0;
  };

  for (let idx = 0; idx < triTotal; idx++) {
    const t = order[idx]!;
    const v0 = indices[t * 3]!;
    const v1 = indices[t * 3 + 1]!;
    const v2 = indices[t * 3 + 2]!;
    let newVerts = 0;
    if (!localVertRemap.has(v0)) {
      newVerts++;
    }
    if (v1 !== v0 && !localVertRemap.has(v1)) {
      newVerts++;
    }
    if (v2 !== v0 && v2 !== v1 && !localVertRemap.has(v2)) {
      newVerts++;
    }

    if (localTris.length / 3 >= 128 || localVertRemap.size + newVerts > 256) {
      flushCluster();
    }

    const addVert = (globalV: number): number => {
      const existing = localVertRemap.get(globalV);
      if (existing !== undefined) {
        return existing;
      }
      const localV = localVertRemap.size;
      localVertRemap.set(globalV, localV);
      localPos.push(positions[globalV * 3]!, positions[globalV * 3 + 1]!, positions[globalV * 3 + 2]!);
      localNor.push(normals[globalV * 3]!, normals[globalV * 3 + 1]!, normals[globalV * 3 + 2]!);
      for (let s = 0; s < resolvedUvSets.length; s++) {
        const uvArr = resolvedUvSets[s]!;
        localUvs[s]!.push(uvArr[globalV * 2]!, uvArr[globalV * 2 + 1]!);
      }
      return localV;
    };
    localTris.push(addVert(v0), addVert(v1), addVert(v2));
    if (hasUv) {
      const p0x = positions[v0 * 3]!;
      const p0y = positions[v0 * 3 + 1]!;
      const p0z = positions[v0 * 3 + 2]!;
      const abx = positions[v1 * 3]! - p0x;
      const aby = positions[v1 * 3 + 1]! - p0y;
      const abz = positions[v1 * 3 + 2]! - p0z;
      const acx = positions[v2 * 3]! - p0x;
      const acy = positions[v2 * 3 + 1]! - p0y;
      const acz = positions[v2 * 3 + 2]! - p0z;
      const cpx = aby * acz - abz * acy;
      const cpy = abz * acx - abx * acz;
      const cpz = abx * acy - aby * acx;
      const aw = 0.5 * Math.hypot(cpx, cpy, cpz);
      const u0 = primaryUvs![v0 * 2]!;
      const v0Uv = primaryUvs![v0 * 2 + 1]!;
      const du1 = primaryUvs![v1 * 2]! - u0;
      const dv1 = primaryUvs![v1 * 2 + 1]! - v0Uv;
      const du2 = primaryUvs![v2 * 2]! - u0;
      const dv2 = primaryUvs![v2 * 2 + 1]! - v0Uv;
      const au = 0.5 * Math.abs(du1 * dv2 - dv1 * du2);
      if (au > 1e-10 && aw > 1e-12) {
        curAreaWorld += aw;
        curAreaUv += au;
        primAreaWorld += aw;
        primAreaUv += au;
      }
    }
  }
  flushCluster();

  const clusterCount = packedClusters.length;
  const clusterLodWords = new Uint32Array(clusterCount * 6);
  const clusterLodFloats = new Float32Array(clusterLodWords.buffer);

  let totalVertices = 0;
  let totalTriangles = 0;
  for (let c = 0; c < clusterCount; c++) {
    const cl = packedClusters[c]!;
    totalVertices += cl.vertexCount;
    totalTriangles += cl.triangleCount;

    const cx = (cl.aabbMin[0] + cl.aabbMax[0]) * 0.5;
    const cy = (cl.aabbMin[1] + cl.aabbMax[1]) * 0.5;
    const cz = (cl.aabbMin[2] + cl.aabbMax[2]) * 0.5;
    const r = Math.hypot(cl.aabbMax[0] - cx, cl.aabbMax[1] - cy, cl.aabbMax[2] - cz);
    clusterLodFloats[c * 6] = cx;
    clusterLodFloats[c * 6 + 1] = cy;
    clusterLodFloats[c * 6 + 2] = cz;
    clusterLodFloats[c * 6 + 3] = r;
    clusterLodFloats[c * 6 + 4] = 0;
    clusterLodWords[c * 6 + 5] = MZDR_CLUSTER_META_FULL_LEAF;
  }

  // Group leaf clusters into runs of <= 32 clusters per BVH child for tight GPU frustum/HZB culling.
  const leafRuns: { firstCluster: number; numClusters: number }[] = [];
  for (let start = 0; start < clusterCount; start += 32) {
    leafRuns.push({ firstCluster: start, numClusters: Math.min(32, clusterCount - start) });
  }

  const gCx = (gMinX + gMaxX) * 0.5;
  const gCy = (gMinY + gMaxY) * 0.5;
  const gCz = (gMinZ + gMaxZ) * 0.5;
  const localBounds = new BoundingSphere(
    new Cartesian3(gCx, gCy, gCz),
    Math.max(1e-4, Math.hypot(gMaxX - gCx, gMaxY - gCy, gMaxZ - gCz))
  );
  const primTexelFactor =
    primAreaUv > 1e-8 ? Math.sqrt(primAreaWorld / primAreaUv) : Math.max(1e-4, localBounds.radius * 2);

  const nodeCount = Math.ceil(leafRuns.length / 4);
  const partCount = leafRuns.length;
  const nodeWords = new Uint32Array(nodeCount * 4 * 16);
  const nodeFloats = new Float32Array(nodeWords.buffer);
  const roots = new Uint32Array(nodeCount);
  const parts = new Uint32Array(partCount * 6);
  const partLocations = new Uint32Array(partCount);
  const spatialBounds: CompactNaniteSpatialBound[] = [];

  // Build tight <=4-cluster spatial AABBs for exact local-space frustum culling & surface-distance streaming demand.
  const SPATIAL_CELL_CLUSTERS = 4;
  for (let start = 0; start < clusterCount; start += SPATIAL_CELL_CLUSTERS) {
    const end = Math.min(clusterCount, start + SPATIAL_CELL_CLUSTERS);
    let cMinX = Infinity;
    let cMinY = Infinity;
    let cMinZ = Infinity;
    let cMaxX = -Infinity;
    let cMaxY = -Infinity;
    let cMaxZ = -Infinity;
    let cellAreaWorld = 0;
    let cellAreaUv = 0;
    for (let cIdx = start; cIdx < end; cIdx++) {
      const cl = packedClusters[cIdx]!;
      cellAreaWorld += clusterAreaWorld[cIdx]!;
      cellAreaUv += clusterAreaUv[cIdx]!;
      if (cl.aabbMin[0] < cMinX) {
        cMinX = cl.aabbMin[0];
      }
      if (cl.aabbMin[1] < cMinY) {
        cMinY = cl.aabbMin[1];
      }
      if (cl.aabbMin[2] < cMinZ) {
        cMinZ = cl.aabbMin[2];
      }
      if (cl.aabbMax[0] > cMaxX) {
        cMaxX = cl.aabbMax[0];
      }
      if (cl.aabbMax[1] > cMaxY) {
        cMaxY = cl.aabbMax[1];
      }
      if (cl.aabbMax[2] > cMaxZ) {
        cMaxZ = cl.aabbMax[2];
      }
    }
    const cx = (cMinX + cMaxX) * 0.5;
    const cy = (cMinY + cMaxY) * 0.5;
    const cz = (cMinZ + cMaxZ) * 0.5;
    const r = Math.hypot(cMaxX - cx, cMaxY - cy, cMaxZ - cz);
    const rawCellTexelFactor = cellAreaUv > 1e-8 ? Math.sqrt(cellAreaWorld / cellAreaUv) : primTexelFactor;
    // Clamp degenerate bevel/trim UV outliers so single stretched triangles cannot over-promote a whole material.
    const cellTexelFactor = Math.min(rawCellTexelFactor, primTexelFactor * 1.5);
    spatialBounds.push({
      sphere: new BoundingSphere(new Cartesian3(cx, cy, cz), Math.max(1e-4, r)),
      aabbMin: [cMinX, cMinY, cMinZ],
      aabbMax: [cMaxX, cMaxY, cMaxZ],
      texelFactor: cellTexelFactor,
    });
  }

  for (let node = 0; node < nodeCount; node++) {
    roots[node] = node;
    for (let child = 0; child < 4; child++) {
      const partIdx = node * 4 + child;
      if (partIdx >= leafRuns.length) {
        break;
      }
      const run = leafRuns[partIdx]!;
      let minX = Infinity;
      let minY = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let maxZ = -Infinity;
      for (let i = 0; i < run.numClusters; i++) {
        const cl = packedClusters[run.firstCluster + i]!;
        if (cl.aabbMin[0] < minX) {
          minX = cl.aabbMin[0];
        }
        if (cl.aabbMin[1] < minY) {
          minY = cl.aabbMin[1];
        }
        if (cl.aabbMin[2] < minZ) {
          minZ = cl.aabbMin[2];
        }
        if (cl.aabbMax[0] > maxX) {
          maxX = cl.aabbMax[0];
        }
        if (cl.aabbMax[1] > maxY) {
          maxY = cl.aabbMax[1];
        }
        if (cl.aabbMax[2] > maxZ) {
          maxZ = cl.aabbMax[2];
        }
      }
      const cx = (minX + maxX) * 0.5;
      const cy = (minY + maxY) * 0.5;
      const cz = (minZ + maxZ) * 0.5;
      const ex = maxX - cx;
      const ey = maxY - cy;
      const ez = maxZ - cz;
      const r = Math.hypot(ex, ey, ez);
      const out = partIdx * 16;
      nodeFloats[out] = cx;
      nodeFloats[out + 1] = cy;
      nodeFloats[out + 2] = cz;
      nodeFloats[out + 3] = r;
      nodeFloats[out + 4] = cx;
      nodeFloats[out + 5] = cy;
      nodeFloats[out + 6] = cz;
      nodeFloats[out + 7] = 0;
      nodeFloats[out + 8] = ex;
      nodeFloats[out + 9] = ey;
      nodeFloats[out + 10] = ez;
      nodeFloats[out + 11] = Infinity;
      nodeWords[out + 12] = MZDR_NODE_FLAG_LEAF;
      nodeWords[out + 13] = partIdx;
      nodeWords[out + 14] = 0;
      nodeWords[out + 15] = 0;

      const pBase = partIdx * 6;
      parts[pBase] = 0;
      parts[pBase + 1] = run.firstCluster;
      parts[pBase + 2] = run.numClusters;
      parts[pBase + 3] = 0;
      parts[pBase + 4] = partIdx;
      parts[pBase + 5] = 1;
      partLocations[partIdx] = partIdx;
    }
  }

  const directory: MznMeshDirectoryView = {
    meshIndex: 0,
    nodeCount,
    rootCount: nodeCount,
    clusterCount,
    localPageCount: 1,
    groupCount: 1,
    partCount,
    parentCount: 0,
    groupPageLinkCount: 1,
    locationCount: partCount,
    parentClusterCount: 0,
    levelCount: 1,
    nodeWords,
    nodeFloats,
    roots,
    clusterLodWords,
    clusterLodFloats,
    pageClusterOffsets: Uint32Array.of(0, clusterCount),
    groups: Uint32Array.of(0, 1, 0, partCount, 0, 0),
    groupPageList: Uint32Array.of(0),
    parts,
    partLocations,
    parents: new Uint32Array(0),
    parentClusters: new Uint32Array(0),
  };

  return {
    directory,
    clusters: uploads,
    localBounds,
    spatialBounds,
    texelFactor: primTexelFactor,
    totalVertices,
    totalTriangles,
  };
}

function nodeLocalMatrix(node: NonNullable<GltfJson['nodes']>[number]): Matrix4 {
  if (node.matrix !== undefined && node.matrix.length === 16) {
    return Matrix4.fromArray(node.matrix as number[]);
  }
  const t = node.translation ?? [0, 0, 0];
  const r = node.rotation ?? [0, 0, 0, 1];
  const s = node.scale ?? [1, 1, 1];
  return Matrix4.fromTranslationQuaternionRotationScale(
    new Cartesian3(t[0], t[1], t[2]),
    new Quaternion(r[0], r[1], r[2], r[3]),
    new Cartesian3(s[0], s[1], s[2])
  );
}

/**
 * Parse a glTF/GLB asset plus resolved external buffers into compact Nanite PBR primitives
 * ready for direct installation into NanitePagePool + NaniteSceneTable + NaniteTextureBank.
 */
export function buildCompactNanitePbrModel(
  json: GltfJson,
  resolvedBuffers: readonly Uint8Array[],
  baseUrl?: string
): BuiltNanitePbrModel {
  const resolveImageUri = (texIndex: number | undefined): string | undefined => {
    if (texIndex === undefined) {
      return undefined;
    }
    const tex = json.textures?.[texIndex];
    if (tex?.source === undefined) {
      return undefined;
    }
    const img = json.images?.[tex.source];
    if (img?.uri === undefined) {
      return undefined;
    }
    return baseUrl !== undefined ? new URL(img.uri, baseUrl).href : img.uri;
  };

  const discardedMaterialIndices = new Set<number>();
  const materials: ParsedPbrMaterialDef[] = (json.materials ?? []).map((mat, index) => {
    const pbr = mat.pbrMetallicRoughness;
    const bcf = pbr?.baseColorFactor ?? [1, 1, 1, 1];
    const transmission = mat.extensions?.KHR_materials_transmission?.transmissionFactor ?? 0;
    const translucent = mat.alphaMode === 'BLEND' || transmission > 0.01;
    const alphaCutoff = Math.min(1, Math.max(0, mat.alphaCutoff ?? 0.5));
    const hasAlbedoTex = pbr?.baseColorTexture !== undefined;
    const alphaMask = mat.alphaMode === 'MASK';
    if (alphaMask && !hasAlbedoTex && (bcf[3] ?? 1) < alphaCutoff) {
      discardedMaterialIndices.add(index);
    }
    const clampTc = (tc: number | undefined): number =>
      Math.min(3, Math.max(0, Math.floor(tc ?? 0)));
    const albedoTexCoord = clampTc(pbr?.baseColorTexture?.texCoord);
    const armTexCoord = clampTc(
      pbr?.metallicRoughnessTexture?.texCoord ?? mat.occlusionTexture?.texCoord ?? albedoTexCoord
    );
    const normalTexCoord = clampTc(mat.normalTexture?.texCoord ?? albedoTexCoord);
    const rawAlpha = bcf[3] ?? 1;
    const resolvedAlpha =
      mat.alphaMode === 'BLEND'
        ? rawAlpha
        : translucent
          ? Math.min(rawAlpha, 0.35)
          : rawAlpha;
    return {
      index,
      name: mat.name ?? `material_${index}`,
      baseColorFactor: [bcf[0] ?? 1, bcf[1] ?? 1, bcf[2] ?? 1, resolvedAlpha],
      roughnessFactor: pbr?.roughnessFactor ?? 1,
      metallicFactor: pbr?.metallicFactor ?? 1,
      doubleSided: mat.doubleSided === true,
      alphaMask,
      alphaCutoff,
      translucent,
      texCoord: albedoTexCoord,
      albedoTexCoord,
      armTexCoord,
      normalTexCoord,
      albedoUri: resolveImageUri(pbr?.baseColorTexture?.index),
      armUri: resolveImageUri(pbr?.metallicRoughnessTexture?.index),
      normalUri: resolveImageUri(mat.normalTexture?.index),
    };
  });
  const defaultMaterial: ParsedPbrMaterialDef = {
    index: -1,
    name: 'default',
    baseColorFactor: [1, 1, 1, 1],
    roughnessFactor: 1,
    metallicFactor: 0,
    doubleSided: false,
    alphaMask: false,
    alphaCutoff: 0.5,
    translucent: false,
    texCoord: 0,
    albedoTexCoord: 0,
    armTexCoord: 0,
    normalTexCoord: 0,
    albedoUri: undefined,
    armUri: undefined,
    normalUri: undefined,
  };

  const propTables = parseStructuralMetadataIds(json, resolvedBuffers);
  const sceneIdx = json.scene ?? 0;
  const rootNodes = json.scenes?.[sceneIdx]?.nodes ?? (json.nodes ? json.nodes.map((_, i) => i) : []);
  const nodes = json.nodes ?? [];

  // 1. Traverse hierarchy once, composing parent * node * EXT_mesh_gpu_instancing TRS and grouping
  //    instances by shared glTF mesh index so each (mesh, prim) is clusterized exactly ONCE.
  const placementsByMesh = new Map<number, BuiltNanitePbrInstance[]>();
  const meshOrder: number[] = [];
  const meshLabel = new Map<number, string>();
  const scratchTrs = new Matrix4();
  const scratchT = new Cartesian3();
  const scratchQ = new Quaternion();
  const scratchS = new Cartesian3();

  const pushPlacement = (meshIdx: number, label: string, inst: BuiltNanitePbrInstance) => {
    let list = placementsByMesh.get(meshIdx);
    if (list === undefined) {
      list = [];
      placementsByMesh.set(meshIdx, list);
      meshOrder.push(meshIdx);
      meshLabel.set(meshIdx, label);
    }
    list.push(inst);
  };

  const visit = (nodeIdx: number, parentMat: Matrix4) => {
    const node = nodes[nodeIdx];
    if (node === undefined) {
      return;
    }
    const world = Matrix4.multiply(parentMat, nodeLocalMatrix(node), new Matrix4());
    if (node.mesh !== undefined && json.meshes?.[node.mesh] !== undefined) {
      const label = node.name ?? String(nodeIdx);
      const gpuInstAttrs = node.extensions?.EXT_mesh_gpu_instancing?.attributes;
      if (gpuInstAttrs !== undefined) {
        const tAcc = gpuInstAttrs.TRANSLATION;
        const rAcc = gpuInstAttrs.ROTATION;
        const sAcc = gpuInstAttrs.SCALE;
        const tArr = tAcc !== undefined ? readAccessorFloat32(json, resolvedBuffers, tAcc, 3) : undefined;
        const rArr = rAcc !== undefined ? readAccessorFloat32(json, resolvedBuffers, rAcc, 4) : undefined;
        const sArr = sAcc !== undefined ? readAccessorFloat32(json, resolvedBuffers, sAcc, 3) : undefined;
        const instCount =
          tArr !== undefined
            ? Math.floor(tArr.length / 3)
            : rArr !== undefined
              ? Math.floor(rArr.length / 4)
              : sArr !== undefined
                ? Math.floor(sArr.length / 3)
                : 0;

        const featDef = node.extensions?.EXT_instance_features?.featureIds?.[0];
        const featAttrIdx = featDef?.attribute ?? 0;
        const propTable = featDef?.propertyTable;
        const fidAcc = gpuInstAttrs[`_FEATURE_ID_${featAttrIdx}`];
        const fidArr = fidAcc !== undefined ? readAccessorScalarUint(json, resolvedBuffers, fidAcc) : undefined;
        const propIds = propTable !== undefined ? propTables[propTable] : undefined;

        for (let k = 0; k < instCount; k++) {
          scratchT.x = tArr !== undefined ? tArr[k * 3]! : 0;
          scratchT.y = tArr !== undefined ? tArr[k * 3 + 1]! : 0;
          scratchT.z = tArr !== undefined ? tArr[k * 3 + 2]! : 0;
          let qx = rArr !== undefined ? rArr[k * 4]! : 0;
          let qy = rArr !== undefined ? rArr[k * 4 + 1]! : 0;
          let qz = rArr !== undefined ? rArr[k * 4 + 2]! : 0;
          let qw = rArr !== undefined ? rArr[k * 4 + 3]! : 1;
          const qLen = Math.hypot(qx, qy, qz, qw);
          if (qLen > 1e-8) {
            qx /= qLen;
            qy /= qLen;
            qz /= qLen;
            qw /= qLen;
          } else {
            qx = 0;
            qy = 0;
            qz = 0;
            qw = 1;
          }
          scratchQ.x = qx;
          scratchQ.y = qy;
          scratchQ.z = qz;
          scratchQ.w = qw;
          scratchS.x = sArr !== undefined ? sArr[k * 3]! : 1;
          scratchS.y = sArr !== undefined ? sArr[k * 3 + 1]! : 1;
          scratchS.z = sArr !== undefined ? sArr[k * 3 + 2]! : 1;
          Matrix4.fromTranslationQuaternionRotationScale(scratchT, scratchQ, scratchS, scratchTrs);
          const instWorld = Matrix4.multiply(world, scratchTrs, new Matrix4());
          const row = fidArr !== undefined ? fidArr[k]! : undefined;
          const featureId =
            row !== undefined ? (propIds !== undefined ? propIds[row] : row) : undefined;
          pushPlacement(node.mesh, label, {
            worldMatrix: instWorld,
            ...(featureId === undefined ? {} : { featureId }),
            ...(propTable === undefined ? {} : { propertyTable: propTable }),
            ...(row === undefined ? {} : { propertyRow: row }),
          });
        }
      } else {
        pushPlacement(node.mesh, label, { worldMatrix: Matrix4.clone(world) });
      }
    }
    for (const child of node.children ?? []) {
      visit(child, world);
    }
  };

  for (const r of rootNodes) {
    visit(r, Matrix4.IDENTITY);
  }

  // 2. Clusterize each referenced (mesh, primitive) once and attach all its placements.
  const primitives: BuiltNanitePbrPrimitive[] = [];
  const transformedSpheres: BoundingSphere[] = [];

  for (let mi = 0; mi < meshOrder.length; mi++) {
    const meshIdx = meshOrder[mi]!;
    const mesh = json.meshes?.[meshIdx];
    const placements = placementsByMesh.get(meshIdx);
    if (mesh === undefined || placements === undefined || placements.length === 0) {
      continue;
    }
    const label = meshLabel.get(meshIdx) ?? String(meshIdx);
    for (let pIdx = 0; pIdx < mesh.primitives.length; pIdx++) {
      const prim = mesh.primitives[pIdx]!;
      if (prim.material !== undefined && discardedMaterialIndices.has(prim.material)) {
        continue;
      }
      const posAcc = prim.attributes.POSITION;
      if (posAcc === undefined) {
        continue;
      }
      const positions = readAccessorFloat32(json, resolvedBuffers, posAcc, 3);
      const vCount = Math.floor(positions.length / 3);
      const indices =
        prim.indices !== undefined
          ? readAccessorIndices(json, resolvedBuffers, prim.indices)
          : Uint32Array.from({ length: vCount }, (_, i) => i);
      if (indices.length < 3) {
        continue;
      }
      const normals =
        prim.attributes.NORMAL !== undefined
          ? readAccessorFloat32(json, resolvedBuffers, prim.attributes.NORMAL, 3)
          : computeSmoothNormals(positions, indices);
      const uvSets: Float32Array[] = [];
      let highestUvIdx = -1;
      for (let s = 0; s < 4; s++) {
        const acc = prim.attributes[`TEXCOORD_${s}`];
        if (acc !== undefined) {
          highestUvIdx = s;
        }
      }
      for (let s = 0; s <= highestUvIdx; s++) {
        const acc = prim.attributes[`TEXCOORD_${s}`];
        uvSets.push(
          acc !== undefined
            ? readAccessorFloat32(json, resolvedBuffers, acc, 2)
            : new Float32Array(vCount * 2)
        );
      }

      const material =
        prim.material !== undefined ? (materials[prim.material] ?? defaultMaterial) : defaultMaterial;
      const cullMode: 0 | 1 | 2 = material.doubleSided ? 2 : 0;
      const key = `nanitePbr:${label}:m${meshIdx}:p${pIdx}:${material.name}`;
      const built = clusterizeIndexedMeshToCompactNanite({
        key,
        positions,
        normals,
        ...(uvSets.length > 0 ? { uvSets } : {}),
        indices,
        cullMode,
        blend: material.translucent,
      });
      primitives.push({
        key,
        materialIndex: material.index,
        material,
        worldMatrix: placements[0]!.worldMatrix,
        instances: placements,
        directory: built.directory,
        clusters: built.clusters,
        localBounds: built.localBounds,
        spatialBounds: built.spatialBounds,
        texelFactor: built.texelFactor,
        vertexCount: built.totalVertices,
        triangleCount: built.totalTriangles,
      });
      for (let k = 0; k < placements.length; k++) {
        transformedSpheres.push(
          BoundingSphere.transform(built.localBounds, placements[k]!.worldMatrix, new BoundingSphere())
        );
      }
    }
  }

  let localBounds = new BoundingSphere(Cartesian3.ZERO, 1);
  if (transformedSpheres.length > 0) {
    localBounds = BoundingSphere.fromBoundingSpheres(transformedSpheres);
  }

  return { materials, primitives, localBounds };
}
