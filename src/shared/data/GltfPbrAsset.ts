import { Cartesian3, Matrix4, Quaternion } from '@cesium/core';

export interface GltfPbrTextureRef {
  readonly imageIndex: number;
  readonly uri: string | undefined;
  readonly mimeType: string | undefined;
  readonly isBasisKtx2: boolean;
  readonly isWebp: boolean;
}

export interface GltfPbrNtcRef {
  readonly uri: string;
  readonly mode: 'decode' | 'sample';
}

export interface GltfPbrJpegBlockRef {
  readonly mipUris: readonly string[];
  readonly srgb: boolean;
}

export interface GltfPbrMaterialSpec {
  readonly index: number;
  readonly name: string;
  readonly baseColorFactor: readonly [number, number, number, number];
  readonly roughnessFactor: number;
  readonly metallicFactor: number;
  readonly normalScale: number;
  readonly doubleSided: boolean;
  readonly alphaMode: 'OPAQUE' | 'MASK' | 'BLEND';
  readonly alphaCutoff: number;
  readonly transmissionFactor: number;
  readonly translucent: boolean;
  readonly albedo: GltfPbrTextureRef | undefined;
  readonly arm: GltfPbrTextureRef | undefined;
  readonly normal: GltfPbrTextureRef | undefined;
  readonly ntc: GltfPbrNtcRef | undefined;
  readonly jpegBlock: GltfPbrJpegBlockRef | undefined;
}

export interface GltfPbrImageSpec {
  readonly index: number;
  readonly uri: string | undefined;
  readonly mimeType: string | undefined;
  readonly embeddedBytes: Uint8Array<ArrayBuffer> | undefined;
}

export interface GltfPbrGeometryData {
  readonly positions: Float32Array<ArrayBuffer>;
  readonly uvs: Float32Array<ArrayBuffer>;
  /** Packed 7 floats per vertex: normal.xyz + tangent.xyzw (28 bytes/vertex). */
  readonly normalsAndTangents: Float32Array<ArrayBuffer>;
  readonly indices: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly minimum: readonly [number, number, number];
  readonly maximum: readonly [number, number, number];
}

export interface GltfPbrDrawSpec {
  readonly geometryIndex: number;
  readonly materialIndex: number;
  readonly worldMatrix: Float64Array<ArrayBuffer>;
  readonly doubleSided: boolean;
}

export interface PreparedGltfPbrModel {
  readonly images: readonly GltfPbrImageSpec[];
  readonly materials: readonly GltfPbrMaterialSpec[];
  readonly geometries: readonly GltfPbrGeometryData[];
  readonly draws: readonly GltfPbrDrawSpec[];
  readonly minimum: readonly [number, number, number];
  readonly maximum: readonly [number, number, number];
}

interface RawBufferView {
  readonly buffer: number;
  readonly byteOffset?: number;
  readonly byteLength: number;
  readonly byteStride?: number;
}

interface RawAccessor {
  readonly bufferView?: number;
  readonly byteOffset?: number;
  readonly componentType: number;
  readonly count: number;
  readonly type: string;
  readonly normalized?: boolean;
}

interface RawTexture {
  readonly source?: number;
  readonly extensions?: {
    readonly KHR_texture_basisu?: { readonly source?: number };
    readonly EXT_texture_webp?: { readonly source?: number };
  };
}

interface RawMaterial {
  readonly name?: string;
  readonly doubleSided?: boolean;
  readonly alphaMode?: string;
  readonly alphaCutoff?: number;
  readonly pbrMetallicRoughness?: {
    readonly baseColorFactor?: readonly number[];
    readonly roughnessFactor?: number;
    readonly metallicFactor?: number;
    readonly baseColorTexture?: { readonly index: number };
    readonly metallicRoughnessTexture?: { readonly index: number };
  };
  readonly occlusionTexture?: { readonly index: number };
  readonly normalTexture?: { readonly index: number; readonly scale?: number };
  readonly extensions?: {
    readonly KHR_materials_transmission?: { readonly transmissionFactor?: number };
    readonly MZ_texture_ntc?: { readonly uri?: string; readonly mode?: 'decode' | 'sample' };
    readonly MZ_texture_jpeg_block?: { readonly mipUris?: readonly string[]; readonly srgb?: boolean };
  };
  readonly extras?: {
    readonly ntc?: { readonly uri?: string; readonly mode?: 'decode' | 'sample' };
    readonly jpegBlock?: { readonly mipUris?: readonly string[]; readonly srgb?: boolean };
  };
}

interface RawGltfJson {
  readonly asset?: { readonly version?: string };
  readonly buffers?: readonly { readonly uri?: string; readonly byteLength: number }[];
  readonly bufferViews?: readonly RawBufferView[];
  readonly accessors?: readonly RawAccessor[];
  readonly images?: readonly {
    readonly uri?: string;
    readonly bufferView?: number;
    readonly mimeType?: string;
  }[];
  readonly textures?: readonly RawTexture[];
  readonly materials?: readonly RawMaterial[];
  readonly meshes?: readonly {
    readonly name?: string;
    readonly primitives: readonly {
      readonly attributes: Readonly<Record<string, number>>;
      readonly indices?: number;
      readonly material?: number;
      readonly mode?: number;
    }[];
  }[];
  readonly nodes?: readonly {
    readonly mesh?: number;
    readonly children?: readonly number[];
    readonly matrix?: readonly number[];
    readonly translation?: readonly number[];
    readonly rotation?: readonly number[];
    readonly scale?: readonly number[];
  }[];
  readonly scenes?: readonly { readonly nodes?: readonly number[] }[];
  readonly scene?: number;
}

const GLB_MAGIC = 0x46546c67;
const GLB_CHUNK_JSON = 0x4e4f534a;
const GLB_CHUNK_BIN = 0x004e4942;

export interface UnpackedGltfPbrContainer {
  readonly json: RawGltfJson;
  readonly bin: Uint8Array<ArrayBuffer> | undefined;
  readonly externalBufferUris: readonly (string | undefined)[];
}

export function unpackGltfPbrContainer(buffer: ArrayBuffer): UnpackedGltfPbrContainer {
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
        throw new RangeError('GLB chunk extends past end of buffer.');
      }
      if (chunkType === GLB_CHUNK_JSON) {
        foundJson = new Uint8Array(buffer, offset, chunkLen);
      } else if (chunkType === GLB_CHUNK_BIN) {
        bin = new Uint8Array(buffer, offset, chunkLen);
      }
      offset += chunkLen;
    }
    if (foundJson === undefined) {
      throw new Error('GLB container is missing JSON chunk.');
    }
    jsonBytes = foundJson;
  } else {
    jsonBytes = new Uint8Array(buffer);
  }
  const json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(jsonBytes)) as RawGltfJson;
  if (json.asset?.version !== '2.0') {
    throw new Error(`Unsupported glTF version "${String(json.asset?.version)}"; expected 2.0.`);
  }
  const externalBufferUris = (json.buffers ?? []).map((b) => b.uri);
  return { json, bin, externalBufferUris };
}

function decodeDataUri(uri: string): Uint8Array<ArrayBuffer> {
  const comma = uri.indexOf(',');
  if (comma < 0) {
    throw new Error('Malformed data URI in glTF.');
  }
  const meta = uri.slice(0, comma);
  const body = uri.slice(comma + 1);
  if (meta.endsWith(';base64')) {
    const binStr = atob(body);
    const out = new Uint8Array(new ArrayBuffer(binStr.length));
    for (let i = 0; i < binStr.length; i++) {
      out[i] = binStr.charCodeAt(i);
    }
    return out;
  }
  const decoded = decodeURIComponent(body);
  const out = new Uint8Array(new ArrayBuffer(decoded.length));
  for (let i = 0; i < decoded.length; i++) {
    out[i] = decoded.charCodeAt(i) & 0xff;
  }
  return out;
}

function resolveBufferBytes(
  bufferIndex: number,
  json: RawGltfJson,
  bin: Uint8Array<ArrayBuffer> | undefined,
  externalBuffers: readonly (ArrayBuffer | undefined)[],
  cache: Map<number, Uint8Array<ArrayBuffer>>
): Uint8Array<ArrayBuffer> {
  const cached = cache.get(bufferIndex);
  if (cached !== undefined) {
    return cached;
  }
  const spec = json.buffers?.[bufferIndex];
  if (spec === undefined) {
    throw new RangeError(`Missing glTF buffer ${bufferIndex}.`);
  }
  let out: Uint8Array<ArrayBuffer>;
  const ext = externalBuffers[bufferIndex];
  if (ext !== undefined) {
    out = new Uint8Array(ext);
  } else if (spec.uri === undefined) {
    if (bin === undefined) {
      throw new Error(`glTF buffer ${bufferIndex} requires GLB BIN chunk.`);
    }
    out = bin;
  } else if (spec.uri.startsWith('data:')) {
    out = decodeDataUri(spec.uri);
  } else {
    throw new Error(`External glTF buffer "${spec.uri}" was not supplied.`);
  }
  cache.set(bufferIndex, out);
  return out;
}

function componentSize(componentType: number): number {
  switch (componentType) {
    case 5120:
    case 5121:
      return 1;
    case 5122:
    case 5123:
      return 2;
    case 5125:
    case 5126:
      return 4;
    default:
      throw new TypeError(`Unsupported glTF componentType ${componentType}.`);
  }
}

function typeComponents(type: string): number {
  switch (type) {
    case 'SCALAR':
      return 1;
    case 'VEC2':
      return 2;
    case 'VEC3':
      return 3;
    case 'VEC4':
      return 4;
    default:
      throw new TypeError(`Unsupported glTF accessor type "${type}".`);
  }
}

function readScalarComponent(
  view: DataView,
  offset: number,
  componentType: number,
  normalized: boolean
): number {
  switch (componentType) {
    case 5126:
      return view.getFloat32(offset, true);
    case 5121: {
      const v = view.getUint8(offset);
      return normalized ? v / 255 : v;
    }
    case 5120: {
      const v = view.getInt8(offset);
      return normalized ? Math.max(v / 127, -1) : v;
    }
    case 5123: {
      const v = view.getUint16(offset, true);
      return normalized ? v / 65535 : v;
    }
    case 5122: {
      const v = view.getInt16(offset, true);
      return normalized ? Math.max(v / 32767, -1) : v;
    }
    case 5125:
      return view.getUint32(offset, true);
    default:
      throw new TypeError(`Unsupported glTF componentType ${componentType}.`);
  }
}

function readFloatAccessor(
  accessorIndex: number,
  expectedComponents: number,
  json: RawGltfJson,
  bin: Uint8Array<ArrayBuffer> | undefined,
  externalBuffers: readonly (ArrayBuffer | undefined)[],
  cache: Map<number, Uint8Array<ArrayBuffer>>
): Float32Array<ArrayBuffer> {
  const acc = json.accessors?.[accessorIndex];
  if (acc === undefined || acc.bufferView === undefined) {
    throw new RangeError(`Missing glTF accessor ${accessorIndex}.`);
  }
  const comps = typeComponents(acc.type);
  if (comps !== expectedComponents) {
    throw new TypeError(
      `Expected ${expectedComponents} components for accessor ${accessorIndex}, got ${comps}.`
    );
  }
  const bv = json.bufferViews?.[acc.bufferView];
  if (bv === undefined) {
    throw new RangeError(`Missing glTF bufferView ${acc.bufferView}.`);
  }
  const buf = resolveBufferBytes(bv.buffer, json, bin, externalBuffers, cache);
  const compBytes = componentSize(acc.componentType);
  const stride = bv.byteStride ?? comps * compBytes;
  const baseOffset = buf.byteOffset + (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const view = new DataView(buf.buffer);
  const out = new Float32Array(new ArrayBuffer(acc.count * comps * 4));
  const normalized = acc.normalized === true;
  for (let i = 0; i < acc.count; i++) {
    const elemOff = baseOffset + i * stride;
    for (let c = 0; c < comps; c++) {
      out[i * comps + c] = readScalarComponent(view, elemOff + c * compBytes, acc.componentType, normalized);
    }
  }
  return out;
}

function readIndicesAccessor(
  accessorIndex: number | undefined,
  vertexCount: number,
  json: RawGltfJson,
  bin: Uint8Array<ArrayBuffer> | undefined,
  externalBuffers: readonly (ArrayBuffer | undefined)[],
  cache: Map<number, Uint8Array<ArrayBuffer>>
): Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer> {
  if (accessorIndex === undefined) {
    if (vertexCount <= 65535) {
      const out = new Uint16Array(new ArrayBuffer(vertexCount * 2));
      for (let i = 0; i < vertexCount; i++) {
        out[i] = i;
      }
      return out;
    }
    const out = new Uint32Array(new ArrayBuffer(vertexCount * 4));
    for (let i = 0; i < vertexCount; i++) {
      out[i] = i;
    }
    return out;
  }
  const acc = json.accessors?.[accessorIndex];
  if (acc === undefined || acc.bufferView === undefined) {
    throw new RangeError(`Missing glTF index accessor ${accessorIndex}.`);
  }
  const bv = json.bufferViews?.[acc.bufferView];
  if (bv === undefined) {
    throw new RangeError(`Missing glTF bufferView ${acc.bufferView}.`);
  }
  const buf = resolveBufferBytes(bv.buffer, json, bin, externalBuffers, cache);
  const baseOffset = buf.byteOffset + (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const view = new DataView(buf.buffer);
  if (acc.componentType === 5121) {
    const out = new Uint16Array(new ArrayBuffer(acc.count * 2));
    for (let i = 0; i < acc.count; i++) {
      out[i] = view.getUint8(baseOffset + i);
    }
    return out;
  }
  if (acc.componentType === 5123) {
    const out = new Uint16Array(new ArrayBuffer(acc.count * 2));
    for (let i = 0; i < acc.count; i++) {
      out[i] = view.getUint16(baseOffset + i * 2, true);
    }
    return out;
  }
  if (acc.componentType === 5125) {
    const out = new Uint32Array(new ArrayBuffer(acc.count * 4));
    for (let i = 0; i < acc.count; i++) {
      out[i] = view.getUint32(baseOffset + i * 4, true);
    }
    return out;
  }
  throw new TypeError(`Unsupported glTF index componentType ${acc.componentType}.`);
}

function computeSmoothNormals(
  positions: Float32Array,
  indices: Uint16Array | Uint32Array,
  vertexCount: number
): Float32Array<ArrayBuffer> {
  const normals = new Float32Array(new ArrayBuffer(vertexCount * 12));
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const i0 = indices[i]! * 3;
    const i1 = indices[i + 1]! * 3;
    const i2 = indices[i + 2]! * 3;
    const e1x = positions[i1]! - positions[i0]!;
    const e1y = positions[i1 + 1]! - positions[i0 + 1]!;
    const e1z = positions[i1 + 2]! - positions[i0 + 2]!;
    const e2x = positions[i2]! - positions[i0]!;
    const e2y = positions[i2 + 1]! - positions[i0 + 1]!;
    const e2z = positions[i2 + 2]! - positions[i0 + 2]!;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    for (const base of [i0, i1, i2]) {
      normals[base] = normals[base]! + nx;
      normals[base + 1] = normals[base + 1]! + ny;
      normals[base + 2] = normals[base + 2]! + nz;
    }
  }
  for (let v = 0; v < vertexCount; v++) {
    const b = v * 3;
    const len = Math.hypot(normals[b]!, normals[b + 1]!, normals[b + 2]!);
    if (len > 1e-8) {
      normals[b] = normals[b]! / len;
      normals[b + 1] = normals[b + 1]! / len;
      normals[b + 2] = normals[b + 2]! / len;
    } else {
      normals[b] = 0;
      normals[b + 1] = 1;
      normals[b + 2] = 0;
    }
  }
  return normals;
}

function computeTangents(
  positions: Float32Array,
  normals: Float32Array,
  uvs: Float32Array,
  indices: Uint16Array | Uint32Array,
  vertexCount: number
): Float32Array<ArrayBuffer> {
  const tan1 = new Float32Array(vertexCount * 3);
  const tan2 = new Float32Array(vertexCount * 3);
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i]!;
    const b = indices[i + 1]!;
    const c = indices[i + 2]!;
    const p0x = positions[a * 3]!;
    const p0y = positions[a * 3 + 1]!;
    const p0z = positions[a * 3 + 2]!;
    const e1x = positions[b * 3]! - p0x;
    const e1y = positions[b * 3 + 1]! - p0y;
    const e1z = positions[b * 3 + 2]! - p0z;
    const e2x = positions[c * 3]! - p0x;
    const e2y = positions[c * 3 + 1]! - p0y;
    const e2z = positions[c * 3 + 2]! - p0z;

    const u0 = uvs[a * 2]!;
    const v0 = uvs[a * 2 + 1]!;
    const du1 = uvs[b * 2]! - u0;
    const dv1 = uvs[b * 2 + 1]! - v0;
    const du2 = uvs[c * 2]! - u0;
    const dv2 = uvs[c * 2 + 1]! - v0;
    const det = du1 * dv2 - du2 * dv1;
    if (Math.abs(det) < 1e-10) {
      continue;
    }
    const r = 1 / det;
    const sx = (dv2 * e1x - dv1 * e2x) * r;
    const sy = (dv2 * e1y - dv1 * e2y) * r;
    const sz = (dv2 * e1z - dv1 * e2z) * r;
    const tx = (-du2 * e1x + du1 * e2x) * r;
    const ty = (-du2 * e1y + du1 * e2y) * r;
    const tz = (-du2 * e1z + du1 * e2z) * r;
    for (const idx of [a, b, c]) {
      const o = idx * 3;
      tan1[o] = tan1[o]! + sx;
      tan1[o + 1] = tan1[o + 1]! + sy;
      tan1[o + 2] = tan1[o + 2]! + sz;
      tan2[o] = tan2[o]! + tx;
      tan2[o + 1] = tan2[o + 1]! + ty;
      tan2[o + 2] = tan2[o + 2]! + tz;
    }
  }

  const out = new Float32Array(new ArrayBuffer(vertexCount * 16));
  for (let v = 0; v < vertexCount; v++) {
    const nx = normals[v * 3]!;
    const ny = normals[v * 3 + 1]!;
    const nz = normals[v * 3 + 2]!;
    const t1x = tan1[v * 3]!;
    const t1y = tan1[v * 3 + 1]!;
    const t1z = tan1[v * 3 + 2]!;
    // Gram-Schmidt orthogonalize
    const ndt = nx * t1x + ny * t1y + nz * t1z;
    let ox = t1x - nx * ndt;
    let oy = t1y - ny * ndt;
    let oz = t1z - nz * ndt;
    const len = Math.hypot(ox, oy, oz);
    if (len > 1e-6) {
      ox /= len;
      oy /= len;
      oz /= len;
      const cx = ny * oz - nz * oy;
      const cy = nz * ox - nx * oz;
      const cz = nx * oy - ny * ox;
      const handedness = cx * tan2[v * 3]! + cy * tan2[v * 3 + 1]! + cz * tan2[v * 3 + 2]! < 0 ? -1 : 1;
      out[v * 4] = ox;
      out[v * 4 + 1] = oy;
      out[v * 4 + 2] = oz;
      out[v * 4 + 3] = handedness;
    } else {
      // Safe orthonormal fallback tangent
      const ax = Math.abs(nz) < 0.9 ? 0 : 1;
      const az = Math.abs(nz) < 0.9 ? 1 : 0;
      const fx = ny * az;
      const fy = nz * ax - nx * az;
      const fz = -ny * ax;
      const fl = Math.hypot(fx, fy, fz) || 1;
      out[v * 4] = fx / fl;
      out[v * 4 + 1] = fy / fl;
      out[v * 4 + 2] = fz / fl;
      out[v * 4 + 3] = 1;
    }
  }
  return out;
}

function resolveTextureRef(
  texIndex: number | undefined,
  json: RawGltfJson,
  images: readonly GltfPbrImageSpec[]
): GltfPbrTextureRef | undefined {
  if (texIndex === undefined) {
    return undefined;
  }
  const tex = json.textures?.[texIndex];
  if (tex === undefined) {
    return undefined;
  }
  const basisSource = tex.extensions?.KHR_texture_basisu?.source;
  const webpSource = tex.extensions?.EXT_texture_webp?.source;
  const imageIndex = basisSource ?? webpSource ?? tex.source;
  if (imageIndex === undefined) {
    return undefined;
  }
  const img = images[imageIndex];
  if (img === undefined) {
    return undefined;
  }
  return {
    imageIndex,
    uri: img.uri,
    mimeType: img.mimeType,
    isBasisKtx2:
      basisSource !== undefined ||
      img.mimeType === 'image/ktx2' ||
      (img.uri?.toLowerCase().endsWith('.ktx2') ?? false),
    isWebp:
      webpSource !== undefined ||
      img.mimeType === 'image/webp' ||
      (img.uri?.toLowerCase().endsWith('.webp') ?? false),
  };
}

/**
 * Parse a textured PBR glTF 2.0 / GLB 2.0 container (supporting standard images, KHR_texture_basisu,
 * EXT_texture_webp, MZ_texture_ntc, and MZ_texture_jpeg_block) into GPU-uploadable geometry and material specs.
 */
export function parseGltfPbrAsset(
  container: UnpackedGltfPbrContainer,
  externalBuffers: readonly (ArrayBuffer | undefined)[] = []
): PreparedGltfPbrModel {
  const { json, bin } = container;
  const bufCache = new Map<number, Uint8Array<ArrayBuffer>>();

  const images: GltfPbrImageSpec[] = (json.images ?? []).map((img, index) => {
    let embeddedBytes: Uint8Array<ArrayBuffer> | undefined;
    if (img.bufferView !== undefined) {
      const bv = json.bufferViews?.[img.bufferView];
      if (bv === undefined) {
        throw new RangeError(`Missing glTF bufferView ${img.bufferView} for image ${index}.`);
      }
      const buf = resolveBufferBytes(bv.buffer, json, bin, externalBuffers, bufCache);
      const start = bv.byteOffset ?? 0;
      const copy = new Uint8Array(new ArrayBuffer(bv.byteLength));
      copy.set(buf.subarray(start, start + bv.byteLength));
      embeddedBytes = copy;
    } else if (img.uri !== undefined && img.uri.startsWith('data:')) {
      embeddedBytes = decodeDataUri(img.uri);
    }
    return {
      index,
      uri: img.uri !== undefined && !img.uri.startsWith('data:') ? img.uri : undefined,
      mimeType: img.mimeType,
      embeddedBytes,
    };
  });

  const materials: GltfPbrMaterialSpec[] = (json.materials ?? []).map((raw, index) => {
    const pbr = raw.pbrMetallicRoughness ?? {};
    const bcf = pbr.baseColorFactor;
    const baseColorFactor: readonly [number, number, number, number] =
      bcf !== undefined && bcf.length >= 4 ? [bcf[0]!, bcf[1]!, bcf[2]!, bcf[3]!] : [1, 1, 1, 1];
    const alphaMode: 'OPAQUE' | 'MASK' | 'BLEND' =
      raw.alphaMode === 'BLEND' ? 'BLEND' : raw.alphaMode === 'MASK' ? 'MASK' : 'OPAQUE';
    const alphaCutoff = Number.isFinite(raw.alphaCutoff) ? raw.alphaCutoff! : 0.5;
    const rawTrans = raw.extensions?.KHR_materials_transmission?.transmissionFactor ?? 0;
    const transmissionFactor = Number.isFinite(rawTrans) ? Math.max(0, Math.min(1, rawTrans)) : 0;
    const translucent = alphaMode === 'BLEND' || transmissionFactor > 0.05;
    const rawNtc = raw.extensions?.MZ_texture_ntc ?? raw.extras?.ntc;
    const ntc: GltfPbrNtcRef | undefined =
      rawNtc?.uri !== undefined
        ? { uri: rawNtc.uri, mode: rawNtc.mode === 'sample' ? 'sample' : 'decode' }
        : undefined;
    const rawJpeg = raw.extensions?.MZ_texture_jpeg_block ?? raw.extras?.jpegBlock;
    const jpegBlock: GltfPbrJpegBlockRef | undefined =
      rawJpeg?.mipUris !== undefined && rawJpeg.mipUris.length > 0
        ? { mipUris: [...rawJpeg.mipUris], srgb: rawJpeg.srgb !== false }
        : undefined;

    return {
      index,
      name: raw.name ?? `material_${index}`,
      baseColorFactor,
      roughnessFactor: pbr.roughnessFactor ?? 1.0,
      metallicFactor: pbr.metallicFactor ?? 1.0,
      normalScale: raw.normalTexture?.scale ?? 1.0,
      doubleSided: raw.doubleSided === true,
      alphaMode,
      alphaCutoff,
      transmissionFactor,
      translucent,
      albedo: resolveTextureRef(pbr.baseColorTexture?.index, json, images),
      arm: resolveTextureRef(
        pbr.metallicRoughnessTexture?.index ?? raw.occlusionTexture?.index,
        json,
        images
      ),
      normal: resolveTextureRef(raw.normalTexture?.index, json, images),
      ntc,
      jpegBlock,
    };
  });

  if (materials.length === 0) {
    materials.push({
      index: 0,
      name: 'default',
      baseColorFactor: [1, 1, 1, 1],
      roughnessFactor: 0.8,
      metallicFactor: 0.0,
      normalScale: 1.0,
      doubleSided: false,
      alphaMode: 'OPAQUE',
      alphaCutoff: 0.5,
      transmissionFactor: 0,
      translucent: false,
      albedo: undefined,
      arm: undefined,
      normal: undefined,
      ntc: undefined,
      jpegBlock: undefined,
    });
  }

  const geometries: GltfPbrGeometryData[] = [];
  const meshPrimToGeom = new Map<
    string,
    { readonly geometryIndex: number; readonly materialIndex: number }
  >();

  const rawMeshes = json.meshes ?? [];
  for (let meshIdx = 0; meshIdx < rawMeshes.length; meshIdx++) {
    const mesh = rawMeshes[meshIdx]!;
    for (let primIdx = 0; primIdx < mesh.primitives.length; primIdx++) {
      const prim = mesh.primitives[primIdx]!;
      if ((prim.mode ?? 4) !== 4 || prim.attributes.POSITION === undefined) {
        continue;
      }
      const positions = readFloatAccessor(prim.attributes.POSITION, 3, json, bin, externalBuffers, bufCache);
      const vertexCount = positions.length / 3;
      const indices = readIndicesAccessor(prim.indices, vertexCount, json, bin, externalBuffers, bufCache);
      const uvs =
        prim.attributes.TEXCOORD_0 !== undefined
          ? readFloatAccessor(prim.attributes.TEXCOORD_0, 2, json, bin, externalBuffers, bufCache)
          : new Float32Array(new ArrayBuffer(vertexCount * 8));
      const normals =
        prim.attributes.NORMAL !== undefined
          ? readFloatAccessor(prim.attributes.NORMAL, 3, json, bin, externalBuffers, bufCache)
          : computeSmoothNormals(positions, indices, vertexCount);
      const tangents =
        prim.attributes.TANGENT !== undefined
          ? readFloatAccessor(prim.attributes.TANGENT, 4, json, bin, externalBuffers, bufCache)
          : computeTangents(positions, normals, uvs, indices, vertexCount);

      const normalsAndTangents = new Float32Array(new ArrayBuffer(vertexCount * 28));
      for (let v = 0; v < vertexCount; v++) {
        const dst = v * 7;
        normalsAndTangents[dst] = normals[v * 3]!;
        normalsAndTangents[dst + 1] = normals[v * 3 + 1]!;
        normalsAndTangents[dst + 2] = normals[v * 3 + 2]!;
        normalsAndTangents[dst + 3] = tangents[v * 4]!;
        normalsAndTangents[dst + 4] = tangents[v * 4 + 1]!;
        normalsAndTangents[dst + 5] = tangents[v * 4 + 2]!;
        normalsAndTangents[dst + 6] = tangents[v * 4 + 3]!;
      }

      let minX = Infinity;
      let minY = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let maxZ = -Infinity;
      for (let v = 0; v < vertexCount; v++) {
        const x = positions[v * 3]!;
        const y = positions[v * 3 + 1]!;
        const z = positions[v * 3 + 2]!;
        if (x < minX) {
          minX = x;
        }
        if (y < minY) {
          minY = y;
        }
        if (z < minZ) {
          minZ = z;
        }
        if (x > maxX) {
          maxX = x;
        }
        if (y > maxY) {
          maxY = y;
        }
        if (z > maxZ) {
          maxZ = z;
        }
      }

      const geometryIndex = geometries.length;
      geometries.push({
        positions,
        uvs,
        normalsAndTangents,
        indices,
        vertexCount,
        indexCount: indices.length,
        minimum: [minX, minY, minZ],
        maximum: [maxX, maxY, maxZ],
      });
      meshPrimToGeom.set(`${meshIdx}:${primIdx}`, {
        geometryIndex,
        materialIndex: prim.material ?? 0,
      });
    }
  }

  const rawNodes = json.nodes ?? [];
  const localMatrices: Matrix4[] = rawNodes.map((n) => {
    if (n.matrix !== undefined && n.matrix.length === 16) {
      return Matrix4.fromArray([...n.matrix]);
    }
    const t = n.translation ?? [0, 0, 0];
    const r = n.rotation ?? [0, 0, 0, 1];
    const s = n.scale ?? [1, 1, 1];
    return Matrix4.fromTranslationQuaternionRotationScale(
      new Cartesian3(t[0]!, t[1]!, t[2]!),
      new Quaternion(r[0]!, r[1]!, r[2]!, r[3]!),
      new Cartesian3(s[0]!, s[1]!, s[2]!)
    );
  });

  const roots: number[] = [];
  const sceneIdx = json.scene ?? 0;
  const sceneNodes = json.scenes?.[sceneIdx]?.nodes;
  if (sceneNodes !== undefined && sceneNodes.length > 0) {
    roots.push(...sceneNodes);
  } else {
    const hasParent = new Uint8Array(rawNodes.length);
    for (const n of rawNodes) {
      for (const ch of n.children ?? []) {
        hasParent[ch] = 1;
      }
    }
    for (let i = 0; i < rawNodes.length; i++) {
      if (hasParent[i] === 0) {
        roots.push(i);
      }
    }
  }

  const draws: GltfPbrDrawSpec[] = [];
  let modelMinX = Infinity;
  let modelMinY = Infinity;
  let modelMinZ = Infinity;
  let modelMaxX = -Infinity;
  let modelMaxY = -Infinity;
  let modelMaxZ = -Infinity;

  const stack: { readonly nodeIdx: number; readonly parentWorld: Matrix4 | undefined }[] = [];
  for (let i = roots.length - 1; i >= 0; i--) {
    stack.push({ nodeIdx: roots[i]!, parentWorld: undefined });
  }
  const tmpPt = new Cartesian3();
  while (stack.length > 0) {
    const item = stack.pop()!;
    const node = rawNodes[item.nodeIdx];
    if (node === undefined) {
      continue;
    }
    const local = localMatrices[item.nodeIdx]!;
    const world =
      item.parentWorld === undefined
        ? Matrix4.clone(local)
        : Matrix4.multiply(item.parentWorld, local, new Matrix4());
    if (node.mesh !== undefined) {
      const mesh = rawMeshes[node.mesh];
      if (mesh !== undefined) {
        for (let p = 0; p < mesh.primitives.length; p++) {
          const mapped = meshPrimToGeom.get(`${node.mesh}:${p}`);
          if (mapped === undefined) {
            continue;
          }
          const geom = geometries[mapped.geometryIndex]!;
          const mat = materials[mapped.materialIndex] ?? materials[0]!;
          const matrixBuf = new Float64Array(new ArrayBuffer(16 * 8));
          for (let k = 0; k < 16; k++) {
            matrixBuf[k] = world[k]!;
          }
          draws.push({
            geometryIndex: mapped.geometryIndex,
            materialIndex: mat.index,
            worldMatrix: matrixBuf,
            doubleSided: mat.doubleSided,
          });
          for (const cx of [geom.minimum[0], geom.maximum[0]]) {
            for (const cy of [geom.minimum[1], geom.maximum[1]]) {
              for (const cz of [geom.minimum[2], geom.maximum[2]]) {
                Matrix4.multiplyByPoint(world, Cartesian3.fromElements(cx, cy, cz, tmpPt), tmpPt);
                if (tmpPt.x < modelMinX) {
                  modelMinX = tmpPt.x;
                }
                if (tmpPt.y < modelMinY) {
                  modelMinY = tmpPt.y;
                }
                if (tmpPt.z < modelMinZ) {
                  modelMinZ = tmpPt.z;
                }
                if (tmpPt.x > modelMaxX) {
                  modelMaxX = tmpPt.x;
                }
                if (tmpPt.y > modelMaxY) {
                  modelMaxY = tmpPt.y;
                }
                if (tmpPt.z > modelMaxZ) {
                  modelMaxZ = tmpPt.z;
                }
              }
            }
          }
        }
      }
    }
    const children = node.children ?? [];
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push({ nodeIdx: children[i]!, parentWorld: world });
    }
  }

  if (!Number.isFinite(modelMinX)) {
    modelMinX = modelMinY = modelMinZ = 0;
    modelMaxX = modelMaxY = modelMaxZ = 0;
  }

  return {
    images,
    materials,
    geometries,
    draws,
    minimum: [modelMinX, modelMinY, modelMinZ],
    maximum: [modelMaxX, modelMaxY, modelMaxZ],
  };
}
