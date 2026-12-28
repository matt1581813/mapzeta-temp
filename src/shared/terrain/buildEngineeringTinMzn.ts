import {
  crc32Ieee,
  MZN_CLUSTER_FLAG_FULL_LEAF,
  MZN_CLUSTER_FLAG_RAW_TRIS,
  MZN_FORMAT,
  MZN_PACK_INLINE_ROOT,
  MZN_VERSION,
  MZDR_CLUSTER_META_FULL_LEAF,
  MZDR_HEADER_BYTES,
  MZDR_MAGIC,
  MZDR_NODE_FLAG_INTERNAL,
  MZDR_NODE_FLAG_LEAF,
  MZDR_VERSION,
  MZPG_HEADER_BYTES,
  MZPG_MAGIC,
  MZPG_VERSION,
  MZRT_HEADER_BYTES,
  MZRT_MAGIC,
  MZRT_VERSION,
  type MznManifest,
} from '../nanite/MznFormat.js';

/** Raw irregular 3D engineering TIN mesh in local ENU metres (supports cliffs, dams, overhangs, tunnels). */
export interface EngineeringTinInput {
  readonly name?: string;
  /** Flat xyz vertex positions in local ENU metres (`length = vertexCount * 3`). */
  readonly positions: Float32Array;
  /** Triangle vertex indices (`length = triangleCount * 3`). */
  readonly indices: Uint32Array | Uint16Array;
  /** Optional unit vertex normals (`length = vertexCount * 3`); computed smoothly if omitted. */
  readonly normals?: Float32Array;
  /** Position quantization step in metres (default `0.005` = 5 mm). */
  readonly posStepMeters?: number;
  /** Optional PBR material base color (linear RGBA, default rock-concrete `[0.55, 0.52, 0.48, 1]`). */
  readonly baseColorFactor?: readonly [number, number, number, number];
  readonly roughnessFactor?: number;
  readonly metallicFactor?: number;
  readonly doubleSided?: boolean;
}

export interface CompiledEngineeringTinMzn {
  readonly manifest: MznManifest;
  readonly rootBin: Uint8Array<ArrayBuffer>;
  readonly clusterCount: number;
  readonly triangleCount: number;
  readonly vertexCount: number;
}

interface BuiltCluster {
  readonly localPositions: Int32Array; // vc * 3 quantized integer coords
  readonly localNormals: Uint32Array; // vc packed 8-bit octahedral u32
  readonly localTris: Uint32Array; // tc packed raw u8x3 tuples
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly originQ: readonly [number, number, number];
  readonly bits: readonly [number, number, number];
  readonly aabbMin: readonly [number, number, number];
  readonly aabbMax: readonly [number, number, number];
  readonly sphereCenter: readonly [number, number, number];
  readonly sphereRadius: number;
}

const MAX_CLUSTER_TRIS = 128;
const MAX_CLUSTER_VERTS = 250; // Safe ceiling < 256 for u8 local indices
const NORM_BITS = 8;

export interface ParsedLandXmlTin extends EngineeringTinInput {
  /** Local centroid subtracted in Float64 from LandXML (Northing, Easting, Elevation) in metres. */
  readonly centroidNorthingMeters: number;
  readonly centroidEastingMeters: number;
  readonly centroidElevationMeters: number;
  readonly skippedInvisibleFaces: number;
}

/**
 * Parse a standard civil/surveying LandXML 1.2/2.0 irregular TIN file (`surfType="TIN"`,
 * `<Pnts><P id="...">N E Z</P>` + `<Faces><F>a b c</F>`) into a local ENU metric `EngineeringTinInput`.
 * Automatically handles `Metric` / `Imperial` unit conversion, non-sequential point IDs,
 * invisible/hole faces (`i="1"`), and Float64 UTM centroid recentering to avoid f32 jitter.
 */
export function parseLandXmlToEngineeringTin(
  xmlText: string,
  fallbackName = 'landxml_tin'
): ParsedLandXmlTin {
  // 1. Detect linear unit scale (default Metric = 1.0 m; Imperial foot = 0.3048 m; USSurveyFoot = 1200/3937 m).
  let unitScale = 1;
  const imperialMatch = /<Imperial\b[^>]*\blinearUnit\s*=\s*["']([^"']+)["']/i.exec(xmlText);
  if (imperialMatch !== null) {
    const unit = imperialMatch[1]!.toLowerCase();
    if (unit.includes('survey')) {
      unitScale = 1200 / 3937;
    } else if (unit.includes('foot') || unit.includes('feet')) {
      unitScale = 0.3048;
    }
  } else {
    const metricMatch = /<Metric\b[^>]*\blinearUnit\s*=\s*["']([^"']+)["']/i.exec(xmlText);
    if (metricMatch !== null) {
      const unit = metricMatch[1]!.toLowerCase();
      if (unit === 'millimeter' || unit === 'millimeters') {
        unitScale = 0.001;
      } else if (unit === 'centimeter' || unit === 'centimeters') {
        unitScale = 0.01;
      } else if (unit === 'kilometer' || unit === 'kilometers') {
        unitScale = 1000;
      }
    }
  }

  const surfNameMatch = /<Surface\b[^>]*\bname\s*=\s*["']([^"']+)["']/i.exec(xmlText);
  const rawName = surfNameMatch !== null ? surfNameMatch[1]!.trim() : fallbackName;
  const safeName = rawName.replace(/[^a-zA-Z0-9_-]+/g, '_') || fallbackName;

  // 2. Parse <P id="...">Northing Easting Elevation</P> inside <Pnts>...</Pnts>.
  const pntsMatch = /<Pnts\b[^>]*>([\s\S]*?)<\/Pnts>/i.exec(xmlText);
  if (pntsMatch === null) {
    throw new TypeError('LandXML TIN missing <Pnts> section.');
  }
  const idToIndex = new Map<string, number>();
  const northings: number[] = [];
  const eastings: number[] = [];
  const elevations: number[] = [];
  let sumN = 0;
  let sumE = 0;
  let sumZ = 0;

  const pRegex = /<P\b[^>]*\bid\s*=\s*["']([^"']+)["'][^>]*>([^<]+)<\/P>/gi;
  let pMatch: RegExpExecArray | null;
  while ((pMatch = pRegex.exec(pntsMatch[1]!)) !== null) {
    const id = pMatch[1]!.trim();
    const nums = pMatch[2]!.trim().split(/\s+/);
    if (nums.length < 3) {
      continue;
    }
    const n = Number(nums[0]) * unitScale;
    const e = Number(nums[1]) * unitScale;
    const z = Number(nums[2]) * unitScale;
    if (!Number.isFinite(n) || !Number.isFinite(e) || !Number.isFinite(z)) {
      continue;
    }
    idToIndex.set(id, northings.length);
    northings.push(n);
    eastings.push(e);
    elevations.push(z);
    sumN += n;
    sumE += e;
    sumZ += z;
  }

  const vCount = northings.length;
  if (vCount < 3) {
    throw new RangeError('LandXML TIN requires at least 3 valid <P> vertices.');
  }
  const cN = sumN / vCount;
  const cE = sumE / vCount;
  const cZ = sumZ / vCount;

  // Map LandXML (Northing, Easting, Elevation) -> local ENU (East, North, Up) relative to Float64 centroid.
  const positions = new Float32Array(vCount * 3);
  for (let i = 0; i < vCount; i++) {
    positions[i * 3] = eastings[i]! - cE;
    positions[i * 3 + 1] = northings[i]! - cN;
    positions[i * 3 + 2] = elevations[i]! - cZ;
  }

  // 3. Parse <F [i="1"]>p1 p2 p3</F> inside <Faces>...</Faces>.
  const facesMatch = /<Faces\b[^>]*>([\s\S]*?)<\/Faces>/i.exec(xmlText);
  if (facesMatch === null) {
    throw new TypeError('LandXML TIN missing <Faces> section.');
  }
  const idxList: number[] = [];
  let skippedInvisibleFaces = 0;
  const fRegex = /<F\b([^>]*)>([^<]+)<\/F>/gi;
  let fMatch: RegExpExecArray | null;
  while ((fMatch = fRegex.exec(facesMatch[1]!)) !== null) {
    const attrs = fMatch[1]!;
    if (/\bi\s*=\s*["']1["']/i.test(attrs)) {
      skippedInvisibleFaces++;
      continue;
    }
    const ids = fMatch[2]!.trim().split(/\s+/);
    if (ids.length < 3) {
      continue;
    }
    const i0 = idToIndex.get(ids[0]!);
    const i1 = idToIndex.get(ids[1]!);
    const i2 = idToIndex.get(ids[2]!);
    if (i0 === undefined || i1 === undefined || i2 === undefined || i0 === i1 || i1 === i2 || i2 === i0) {
      continue;
    }
    // LandXML faces in (N, E, Z) order often wind CW after swapping N/E -> verify upward Z cross or keep consistent order.
    const ax = positions[i1 * 3]! - positions[i0 * 3]!;
    const ay = positions[i1 * 3 + 1]! - positions[i0 * 3 + 1]!;
    const bx = positions[i2 * 3]! - positions[i0 * 3]!;
    const by = positions[i2 * 3 + 1]! - positions[i0 * 3 + 1]!;
    if (ax * by - ay * bx < 0) {
      idxList.push(i0, i2, i1);
    } else {
      idxList.push(i0, i1, i2);
    }
  }

  if (idxList.length < 3) {
    throw new RangeError('LandXML TIN contains no valid visible <F> triangles.');
  }

  return {
    name: safeName,
    positions,
    indices: new Uint32Array(idxList),
    doubleSided: true,
    centroidNorthingMeters: cN,
    centroidEastingMeters: cE,
    centroidElevationMeters: cZ,
    skippedInvisibleFaces,
  };
}

/** Parse a standard Wavefront `.obj` string (v / f polygons) into an `EngineeringTinInput`. */
export function parseObjToEngineeringTin(objText: string, name = 'engineering_tin'): EngineeringTinInput {
  const posList: number[] = [];
  const idxList: number[] = [];
  const lines = objText.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) {
      continue;
    }
    if (line.startsWith('v ')) {
      const parts = line.split(/\s+/);
      if (parts.length >= 4) {
        posList.push(Number(parts[1]), Number(parts[2]), Number(parts[3]));
      }
    } else if (line.startsWith('f ')) {
      const parts = line.split(/\s+/).slice(1);
      if (parts.length >= 3) {
        const vCount = posList.length / 3;
        const poly: number[] = [];
        for (const token of parts) {
          const rawIdx = parseInt(token.split('/')[0]!, 10);
          const resolved = rawIdx < 0 ? vCount + rawIdx : rawIdx - 1;
          if (resolved >= 0 && resolved < vCount) {
            poly.push(resolved);
          }
        }
        for (let k = 1; k + 1 < poly.length; k++) {
          idxList.push(poly[0]!, poly[k]!, poly[k + 1]!);
        }
      }
    }
  }
  return {
    name,
    positions: new Float32Array(posList),
    indices: new Uint32Array(idxList),
  };
}

/**
 * Compile an arbitrary irregular 3D engineering TIN mesh (including overhangs, vertical cliffs, dams,
 * or open-pit mines) into a spec-compliant MZN v1 virtual geometry package (`manifest.json` + inline `root.bin`).
 * Output loads directly in MapZeta's `NaniteUnifiedRuntime` with BVH culling, HZB occlusion, and VisBuffer rendering.
 */
export function compileEngineeringTinToMzn(input: EngineeringTinInput): CompiledEngineeringTinMzn {
  const name = input.name ?? 'engineering_tin';
  const positions = input.positions;
  const indices = input.indices;
  const vertexCount = Math.floor(positions.length / 3);
  const rawTriCount = Math.floor(indices.length / 3);
  if (vertexCount < 3 || rawTriCount < 1) {
    throw new RangeError('Engineering TIN requires at least 3 vertices and 1 triangle.');
  }

  // 1. Compute global AABB & smooth vertex normals if omitted.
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

  let normals: Float32Array;
  if (input.normals !== undefined && input.normals.length >= vertexCount * 3) {
    normals = input.normals;
  } else {
    normals = new Float32Array(vertexCount * 3);
    for (let t = 0; t < rawTriCount; t++) {
      const i0 = indices[t * 3]!;
      const i1 = indices[t * 3 + 1]!;
      const i2 = indices[t * 3 + 2]!;
      if (i0 === i1 || i1 === i2 || i2 === i0) {
        continue;
      }
      const p0x = positions[i0 * 3]!;
      const p0y = positions[i0 * 3 + 1]!;
      const p0z = positions[i0 * 3 + 2]!;
      const e1x = positions[i1 * 3]! - p0x;
      const e1y = positions[i1 * 3 + 1]! - p0y;
      const e1z = positions[i1 * 3 + 2]! - p0z;
      const e2x = positions[i2 * 3]! - p0x;
      const e2y = positions[i2 * 3 + 1]! - p0y;
      const e2z = positions[i2 * 3 + 2]! - p0z;
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      for (const vi of [i0, i1, i2]) {
        normals[vi * 3] = normals[vi * 3]! + nx;
        normals[vi * 3 + 1] = normals[vi * 3 + 1]! + ny;
        normals[vi * 3 + 2] = normals[vi * 3 + 2]! + nz;
      }
    }
    for (let v = 0; v < vertexCount; v++) {
      const nx = normals[v * 3]!;
      const ny = normals[v * 3 + 1]!;
      const nz = normals[v * 3 + 2]!;
      const len = Math.hypot(nx, ny, nz);
      if (len > 1e-12) {
        normals[v * 3] = nx / len;
        normals[v * 3 + 1] = ny / len;
        normals[v * 3 + 2] = nz / len;
      } else {
        normals[v * 3] = 0;
        normals[v * 3 + 1] = 0;
        normals[v * 3 + 2] = 1;
      }
    }
  }

  // Choose quantization step ensuring every cluster delta fits cleanly within 15 bits (u16 MZPG stream).
  const spanX = Math.max(1e-3, maxX - minX);
  const spanY = Math.max(1e-3, maxY - minY);
  const spanZ = Math.max(1e-3, maxZ - minZ);
  const maxSpan = Math.max(spanX, spanY, spanZ);
  const posStep = Math.max(input.posStepMeters ?? 0.005, maxSpan / 30000);
  const invStep = 1 / posStep;

  // 2. Collect valid triangles and spatially sort via 30-bit 3D Morton code.
  const validTris: number[] = [];
  for (let t = 0; t < rawTriCount; t++) {
    const i0 = indices[t * 3]!;
    const i1 = indices[t * 3 + 1]!;
    const i2 = indices[t * 3 + 2]!;
    if (i0 !== i1 && i1 !== i2 && i2 !== i0 && i0 < vertexCount && i1 < vertexCount && i2 < vertexCount) {
      validTris.push(t);
    }
  }
  if (validTris.length === 0) {
    throw new RangeError('Engineering TIN contains no valid non-degenerate triangles.');
  }

  const mortonCodes = new Uint32Array(validTris.length);
  const order = new Uint32Array(validTris.length);
  for (let k = 0; k < validTris.length; k++) {
    const t = validTris[k]!;
    const i0 = indices[t * 3]!;
    const i1 = indices[t * 3 + 1]!;
    const i2 = indices[t * 3 + 2]!;
    const cx = (positions[i0 * 3]! + positions[i1 * 3]! + positions[i2 * 3]!) * (1 / 3);
    const cy = (positions[i0 * 3 + 1]! + positions[i1 * 3 + 1]! + positions[i2 * 3 + 1]!) * (1 / 3);
    const cz = (positions[i0 * 3 + 2]! + positions[i1 * 3 + 2]! + positions[i2 * 3 + 2]!) * (1 / 3);
    const qx = Math.max(0, Math.min(1023, Math.round(((cx - minX) / spanX) * 1023)));
    const qy = Math.max(0, Math.min(1023, Math.round(((cy - minY) / spanY) * 1023)));
    const qz = Math.max(0, Math.min(1023, Math.round(((cz - minZ) / spanZ) * 1023)));
    mortonCodes[k] = _morton3D10(qx, qy, qz);
    order[k] = k;
  }
  order.sort((a, b) => mortonCodes[a]! - mortonCodes[b]!);

  // 3. Pack sorted triangles into <=128-tri / <=250-vert MZN clusters with global grid quantization.
  const clusters: BuiltCluster[] = [];
  let cursor = 0;
  while (cursor < order.length) {
    const vertMap = new Map<number, number>();
    const localGlobalIds: number[] = [];
    const packedTris: number[] = [];

    while (cursor < order.length && packedTris.length < MAX_CLUSTER_TRIS) {
      const t = validTris[order[cursor]!]!;
      const i0 = indices[t * 3]!;
      const i1 = indices[t * 3 + 1]!;
      const i2 = indices[t * 3 + 2]!;
      const need = (vertMap.has(i0) ? 0 : 1) + (vertMap.has(i1) ? 0 : 1) + (vertMap.has(i2) ? 0 : 1);
      if (localGlobalIds.length + need > MAX_CLUSTER_VERTS && packedTris.length > 0) {
        break;
      }
      const addVert = (gi: number): number => {
        let li = vertMap.get(gi);
        if (li === undefined) {
          li = localGlobalIds.length;
          vertMap.set(gi, li);
          localGlobalIds.push(gi);
        }
        return li;
      };
      const l0 = addVert(i0);
      const l1 = addVert(i1);
      const l2 = addVert(i2);
      packedTris.push((l0 & 0xff) | ((l1 & 0xff) << 8) | ((l2 & 0xff) << 16));
      cursor++;
    }

    const vc = localGlobalIds.length;
    const tc = packedTris.length;
    const qCoords = new Int32Array(vc * 3);
    const lNorms = new Uint32Array(vc);
    let qMinX = Infinity;
    let qMinY = Infinity;
    let qMinZ = Infinity;
    let qMaxX = -Infinity;
    let qMaxY = -Infinity;
    let qMaxZ = -Infinity;
    let bMinX = Infinity;
    let bMinY = Infinity;
    let bMinZ = Infinity;
    let bMaxX = -Infinity;
    let bMaxY = -Infinity;
    let bMaxZ = -Infinity;

    for (let li = 0; li < vc; li++) {
      const gi = localGlobalIds[li]!;
      const x = positions[gi * 3]!;
      const y = positions[gi * 3 + 1]!;
      const z = positions[gi * 3 + 2]!;
      const qx = Math.round(x * invStep);
      const qy = Math.round(y * invStep);
      const qz = Math.round(z * invStep);
      qCoords[li * 3] = qx;
      qCoords[li * 3 + 1] = qy;
      qCoords[li * 3 + 2] = qz;
      if (qx < qMinX) {
        qMinX = qx;
      }
      if (qy < qMinY) {
        qMinY = qy;
      }
      if (qz < qMinZ) {
        qMinZ = qz;
      }
      if (qx > qMaxX) {
        qMaxX = qx;
      }
      if (qy > qMaxY) {
        qMaxY = qy;
      }
      if (qz > qMaxZ) {
        qMaxZ = qz;
      }
      if (x < bMinX) {
        bMinX = x;
      }
      if (y < bMinY) {
        bMinY = y;
      }
      if (z < bMinZ) {
        bMinZ = z;
      }
      if (x > bMaxX) {
        bMaxX = x;
      }
      if (y > bMaxY) {
        bMaxY = y;
      }
      if (z > bMaxZ) {
        bMaxZ = z;
      }

      lNorms[li] = _encodeOctNormal8(normals[gi * 3]!, normals[gi * 3 + 1]!, normals[gi * 3 + 2]!);
    }

    const ox = qMinX | 0;
    const oy = qMinY | 0;
    const oz = qMinZ | 0;
    const bx = Math.max(1, Math.min(16, _bitsNeeded(qMaxX - ox)));
    const by = Math.max(1, Math.min(16, _bitsNeeded(qMaxY - oy)));
    const bz = Math.max(1, Math.min(16, _bitsNeeded(qMaxZ - oz)));
    for (let li = 0; li < vc; li++) {
      qCoords[li * 3] = qCoords[li * 3]! - ox;
      qCoords[li * 3 + 1] = qCoords[li * 3 + 1]! - oy;
      qCoords[li * 3 + 2] = qCoords[li * 3 + 2]! - oz;
    }

    const scx = 0.5 * (bMinX + bMaxX);
    const scy = 0.5 * (bMinY + bMaxY);
    const scz = 0.5 * (bMinZ + bMaxZ);
    const sr = Math.max(1e-3, 0.5 * Math.hypot(bMaxX - bMinX, bMaxY - bMinY, bMaxZ - bMinZ));

    clusters.push({
      localPositions: qCoords,
      localNormals: lNorms,
      localTris: new Uint32Array(packedTris),
      vertexCount: vc,
      triangleCount: tc,
      originQ: [ox, oy, oz],
      bits: [bx, by, bz],
      aabbMin: [bMinX, bMinY, bMinZ],
      aabbMax: [bMaxX, bMaxY, bMaxZ],
      sphereCenter: [scx, scy, scz],
      sphereRadius: sr,
    });
  }

  // 4. Build MZPG v1 raw page (inlined inside MZRT root pages so single-fetch loads cleanly).
  const mzpg = _encodeRawMzpgPage(clusters, posStep);
  const gpuChunkCount = _estimateGpuChunkCount(clusters);

  // 5. Build 4-ary BVH MZDR v1 directory over all clusters (1 group, N leaf parts grouped in 4s).
  const mzdr = _buildMzdrDirectory(clusters);

  // 6. Assemble 16-byte aligned MZRT v1 root.bin.
  const rootBin = _assembleMzrtRoot({
    aabbMin: [minX, minY, minZ],
    aabbMax: [maxX, maxY, maxZ],
    posStep,
    doubleSided: input.doubleSided === true,
    clusterCount: clusters.length,
    mzdr,
    mzpg,
    gpuChunkCount,
  });

  const rootUri = `${name}.root.bin`;
  const manifest: MznManifest = {
    format: MZN_FORMAT,
    version: MZN_VERSION,
    coordinateSystem: {
      upAxis: 'Z',
      units: 'meters',
      boundsMin: [minX, minY, minZ],
      boundsMax: [maxX, maxY, maxZ],
    },
    streaming: {
      pageBudgetBytes: Math.max(65536, mzpg.byteLength),
      maxGpuChunksPerPage: 64,
      packMode: 'discrete',
      codec: 'raw',
    },
    root: {
      uri: rootUri,
      byteLength: rootBin.byteLength,
      crc32: crc32Ieee(rootBin.subarray(MZRT_HEADER_BYTES)),
    },
    packs: [],
    materials: [
      {
        name: `${name}_rock`,
        baseColorFactor: input.baseColorFactor ?? [0.55, 0.52, 0.48, 1],
        roughnessFactor: input.roughnessFactor ?? 0.88,
        metallicFactor: input.metallicFactor ?? 0,
        alphaMode: 'OPAQUE',
        alphaCutoff: 0.5,
        doubleSided: input.doubleSided === true,
        texCoord: 0,
        albedoTexCoord: 0,
        armTexCoord: 0,
        normalTexCoord: 0,
      },
    ],
    featureSidecar: undefined,
    summary: {
      meshCount: 1,
      instanceCount: 1,
      totalPages: 1,
      totalClusters: clusters.length,
      sourceTriangles: validTris.length,
      rootTriangles: validTris.length,
      maxUvSets: 0,
    },
  };

  return {
    manifest,
    rootBin,
    clusterCount: clusters.length,
    triangleCount: validTris.length,
    vertexCount,
  };
}

function _morton3D10(x: number, y: number, z: number): number {
  const split = (v: number): number => {
    let n = v & 0x3ff;
    n = (n | (n << 16)) & 0x030000ff;
    n = (n | (n << 8)) & 0x0300f00f;
    n = (n | (n << 4)) & 0x030c30c3;
    n = (n | (n << 2)) & 0x09249249;
    return n >>> 0;
  };
  return (split(x) | (split(y) << 1) | (split(z) << 2)) >>> 0;
}

function _bitsNeeded(maxDelta: number): number {
  if (maxDelta <= 0) {
    return 1;
  }
  return 32 - Math.clz32(maxDelta >>> 0);
}

function _encodeOctNormal8(nx: number, ny: number, nz: number): number {
  const invL1 = 1 / Math.max(1e-12, Math.abs(nx) + Math.abs(ny) + Math.abs(nz));
  let ox = nx * invL1;
  let oy = ny * invL1;
  if (nz < 0) {
    const prevX = ox;
    const prevY = oy;
    ox = (1 - Math.abs(prevY)) * (prevX >= 0 ? 1 : -1);
    oy = (1 - Math.abs(prevX)) * (prevY >= 0 ? 1 : -1);
  }
  const qx = Math.max(0, Math.min(255, Math.round((ox * 0.5 + 0.5) * 255)));
  const qy = Math.max(0, Math.min(255, Math.round((oy * 0.5 + 0.5) * 255)));
  return (qx | (qy << 16)) >>> 0;
}

function _encodeRawMzpgPage(
  clusters: readonly BuiltCluster[],
  posStepMeters: number
): Uint8Array<ArrayBuffer> {
  const clusterCount = clusters.length;
  let totalVerts = 0;
  let totalTris = 0;
  for (const c of clusters) {
    totalVerts += c.vertexCount;
    totalTris += c.triangleCount;
  }

  const tocBytes = clusterCount * 24;
  const posBytes = totalVerts * 8;
  const normBytes = totalVerts * 4;
  const triBytes = totalTris * 4;
  const payloadBytes = 12 + posBytes + normBytes + triBytes;
  const body = new Uint8Array(new ArrayBuffer(tocBytes + payloadBytes));
  const dv = new DataView(body.buffer);

  for (let i = 0; i < clusterCount; i++) {
    const c = clusters[i]!;
    const base = i * 24;
    dv.setUint16(base, c.vertexCount, true);
    dv.setUint16(base + 2, c.triangleCount, true);
    dv.setInt32(base + 4, c.originQ[0], true);
    dv.setInt32(base + 8, c.originQ[1], true);
    dv.setInt32(base + 12, c.originQ[2], true);
    body[base + 16] = c.bits[0];
    body[base + 17] = c.bits[1];
    body[base + 18] = c.bits[2];
    body[base + 19] = 0; // lodLevel 0
    dv.setUint32(base + 20, MZN_CLUSTER_FLAG_FULL_LEAF | MZN_CLUSTER_FLAG_RAW_TRIS, true);
  }

  let cur = tocBytes;
  dv.setUint32(cur, posBytes, true);
  dv.setUint32(cur + 4, normBytes, true);
  dv.setUint32(cur + 8, triBytes, true);
  cur += 12;

  for (const c of clusters) {
    for (let v = 0; v < c.vertexCount; v++) {
      dv.setUint16(cur, c.localPositions[v * 3]!, true);
      dv.setUint16(cur + 2, c.localPositions[v * 3 + 1]!, true);
      dv.setUint16(cur + 4, c.localPositions[v * 3 + 2]!, true);
      dv.setUint16(cur + 6, 0, true);
      cur += 8;
    }
  }
  for (const c of clusters) {
    for (let v = 0; v < c.vertexCount; v++) {
      dv.setUint32(cur, c.localNormals[v]!, true);
      cur += 4;
    }
  }
  for (const c of clusters) {
    for (let t = 0; t < c.triangleCount; t++) {
      dv.setUint32(cur, c.localTris[t]!, true);
      cur += 4;
    }
  }

  const out = new Uint8Array(new ArrayBuffer(MZPG_HEADER_BYTES + body.byteLength));
  const hdv = new DataView(out.buffer);
  hdv.setUint32(0, MZPG_MAGIC, true);
  hdv.setUint32(4, MZPG_VERSION, true);
  hdv.setUint32(8, 0, true); // codec = raw
  hdv.setUint32(12, NORM_BITS << 8, true); // 0 UV sets, u16 pos delta, raw tris
  hdv.setUint32(16, clusterCount, true);
  hdv.setUint32(20, totalVerts, true);
  hdv.setUint32(24, totalTris, true);
  hdv.setFloat32(28, posStepMeters, true);
  hdv.setFloat32(32, 1 / 65536, true);
  hdv.setUint32(36, tocBytes, true);
  hdv.setUint32(40, payloadBytes, true);
  hdv.setUint32(44, crc32Ieee(body), true);
  out.set(body, MZPG_HEADER_BYTES);
  return out;
}

function _estimateGpuChunkCount(clusters: readonly BuiltCluster[]): number {
  const chunkUsed: number[] = [];
  for (const c of clusters) {
    const posWords = Math.ceil((c.vertexCount * (c.bits[0] + c.bits[1] + c.bits[2])) / 32);
    const normWords = Math.ceil((c.vertexCount * NORM_BITS * 2) / 32);
    const totalWords = 8 + posWords + normWords + c.triangleCount;
    let placed = false;
    for (let i = 0; i < chunkUsed.length; i++) {
      if (chunkUsed[i]! + totalWords <= 4096) {
        chunkUsed[i] = chunkUsed[i]! + totalWords;
        placed = true;
        break;
      }
    }
    if (!placed) {
      chunkUsed.push(totalWords);
    }
  }
  return Math.max(1, chunkUsed.length);
}

interface BuiltMzdr {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly nodeCount: number;
  readonly groupCount: number;
  readonly partCount: number;
}

interface BvhLeafOrInternal {
  readonly isLeaf: boolean;
  readonly partIndex: number;
  readonly childNodeIndex: number;
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly r: number;
}

function _buildMzdrDirectory(clusters: readonly BuiltCluster[]): BuiltMzdr {
  const clusterCount = clusters.length;
  // Build 1 leaf part per cluster (each part carries 1 cluster) and bottom-up 4-ary BVH nodes.
  let currentLevel: BvhLeafOrInternal[] = clusters.map((c, idx) => ({
    isLeaf: true,
    partIndex: idx,
    childNodeIndex: 0,
    minX: c.aabbMin[0],
    minY: c.aabbMin[1],
    minZ: c.aabbMin[2],
    maxX: c.aabbMax[0],
    maxY: c.aabbMax[1],
    maxZ: c.aabbMax[2],
    cx: c.sphereCenter[0],
    cy: c.sphereCenter[1],
    cz: c.sphereCenter[2],
    r: c.sphereRadius,
  }));

  const nodes: BvhLeafOrInternal[][] = [];
  const partLocations = new Uint32Array(clusterCount);

  while (true) {
    const nextLevel: BvhLeafOrInternal[] = [];
    for (let i = 0; i < currentLevel.length; i += 4) {
      const nodeIdx = nodes.length;
      const children = currentLevel.slice(i, i + 4);
      nodes.push(children);
      let minX = Infinity;
      let minY = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let maxZ = -Infinity;
      for (let ch = 0; ch < children.length; ch++) {
        const item = children[ch]!;
        if (item.isLeaf) {
          partLocations[item.partIndex] = nodeIdx * 4 + ch;
        }
        if (item.minX < minX) {
          minX = item.minX;
        }
        if (item.minY < minY) {
          minY = item.minY;
        }
        if (item.minZ < minZ) {
          minZ = item.minZ;
        }
        if (item.maxX > maxX) {
          maxX = item.maxX;
        }
        if (item.maxY > maxY) {
          maxY = item.maxY;
        }
        if (item.maxZ > maxZ) {
          maxZ = item.maxZ;
        }
      }
      const cx = 0.5 * (minX + maxX);
      const cy = 0.5 * (minY + maxY);
      const cz = 0.5 * (minZ + maxZ);
      let maxRad = 0.5 * Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
      // Ensure parent sphere strictly encloses every child sphere for NaniteHierarchyPacker validation.
      for (const item of children) {
        const enclose = Math.hypot(item.cx - cx, item.cy - cy, item.cz - cz) + item.r;
        if (enclose > maxRad) {
          maxRad = enclose;
        }
      }
      nextLevel.push({
        isLeaf: false,
        partIndex: 0,
        childNodeIndex: nodeIdx,
        minX,
        minY,
        minZ,
        maxX,
        maxY,
        maxZ,
        cx,
        cy,
        cz,
        r: maxRad * 1.001 + 1e-3,
      });
    }
    if (nextLevel.length === 1) {
      break;
    }
    currentLevel = nextLevel;
  }

  const nodeCount = nodes.length;
  const rootNodeIndex = nodeCount - 1;
  const groupCount = 1;
  const partCount = clusterCount;
  const localPageCount = 1;

  const nodeWordsCount = nodeCount * 4 * 16;
  const totalWords =
    12 + // header
    nodeWordsCount +
    1 + // roots
    clusterCount * 6 + // clusterLod
    (localPageCount + 1) + // pageClusterOffsets
    groupCount * 6 + // groups
    1 + // groupPageList
    partCount * 6 + // parts
    partCount; // partLocations (1 location per part)

  const bytes = new Uint8Array(new ArrayBuffer(totalWords * 4));
  const u32 = new Uint32Array(bytes.buffer);
  const f32 = new Float32Array(bytes.buffer);

  // Header (48 bytes = 12 u32)
  u32[0] = MZDR_MAGIC;
  u32[1] = MZDR_VERSION;
  u32[2] = nodeCount;
  u32[3] = 1; // rootCount
  u32[4] = clusterCount;
  u32[5] = groupCount;
  u32[6] = partCount;
  u32[7] = 0; // parentCount
  u32[8] = 1; // groupPageLinkCount
  u32[9] = partCount; // locationCount
  u32[10] = 0; // parentClusterCount
  u32[11] = 1; // levelCount

  let w = 12;
  // Nodes (nodeCount * 4 * 16 words)
  for (let n = 0; n < nodeCount; n++) {
    const children = nodes[n]!;
    for (let ch = 0; ch < 4; ch++) {
      const base = w + (n * 4 + ch) * 16;
      const item = children[ch];
      if (item === undefined) {
        continue;
      }
      const bx = 0.5 * (item.minX + item.maxX);
      const by = 0.5 * (item.minY + item.maxY);
      const bz = 0.5 * (item.minZ + item.maxZ);
      const ex = Math.max(1e-4, 0.5 * (item.maxX - item.minX));
      const ey = Math.max(1e-4, 0.5 * (item.maxY - item.minY));
      const ez = Math.max(1e-4, 0.5 * (item.maxZ - item.minZ));
      f32[base] = item.cx;
      f32[base + 1] = item.cy;
      f32[base + 2] = item.cz;
      f32[base + 3] = item.r;
      f32[base + 4] = bx;
      f32[base + 5] = by;
      f32[base + 6] = bz;
      f32[base + 7] = 0; // minLodError
      f32[base + 8] = ex;
      f32[base + 9] = ey;
      f32[base + 10] = ez;
      f32[base + 11] = 1e9; // maxParentLodError (always render leaf)
      if (item.isLeaf) {
        u32[base + 12] = MZDR_NODE_FLAG_LEAF;
        u32[base + 13] = item.partIndex;
      } else {
        u32[base + 12] = MZDR_NODE_FLAG_INTERNAL;
        u32[base + 13] = item.childNodeIndex;
      }
    }
  }
  w += nodeWordsCount;

  // Roots
  u32[w++] = rootNodeIndex;

  // ClusterLod (clusterCount * 6 words)
  for (let c = 0; c < clusterCount; c++) {
    const cl = clusters[c]!;
    f32[w] = cl.sphereCenter[0];
    f32[w + 1] = cl.sphereCenter[1];
    f32[w + 2] = cl.sphereCenter[2];
    f32[w + 3] = cl.sphereRadius;
    f32[w + 4] = 1e9; // leaf max error
    u32[w + 5] = MZDR_CLUSTER_META_FULL_LEAF;
    w += 6;
  }

  // PageClusterOffsets (localPageCount + 1)
  u32[w++] = 0;
  u32[w++] = clusterCount;

  // Groups (1 group: pageListOff=0, pageListCnt=1, partOff=0, partCnt=partCount, parentOff=0, parentCnt=0)
  u32[w++] = 0;
  u32[w++] = 1;
  u32[w++] = 0;
  u32[w++] = partCount;
  u32[w++] = 0;
  u32[w++] = 0;

  // GroupPageList
  u32[w++] = 0;

  // Parts (partCount * 6: localPage=0, firstCluster=p, numClusters=1, leafCounter=0, locOff=p, locCnt=1)
  for (let p = 0; p < partCount; p++) {
    u32[w++] = 0;
    u32[w++] = p;
    u32[w++] = 1;
    u32[w++] = 0;
    u32[w++] = p;
    u32[w++] = 1;
  }

  // PartLocations
  for (let p = 0; p < partCount; p++) {
    u32[w++] = partLocations[p]!;
  }

  return { bytes, nodeCount, groupCount, partCount };
}

function _align16(n: number): number {
  return (n + 15) & ~15;
}

function _assembleMzrtRoot(params: {
  readonly aabbMin: readonly [number, number, number];
  readonly aabbMax: readonly [number, number, number];
  readonly posStep: number;
  readonly doubleSided: boolean;
  readonly clusterCount: number;
  readonly mzdr: BuiltMzdr;
  readonly mzpg: Uint8Array<ArrayBuffer>;
  readonly gpuChunkCount: number;
}): Uint8Array<ArrayBuffer> {
  const sceneOff = MZRT_HEADER_BYTES;
  const sceneLen = 16 + 96 + 80; // 1 mesh + 1 instance = 192 bytes (already 16-aligned)
  const mzdrOff = _align16(sceneOff + sceneLen);
  const mzdrLen = params.mzdr.bytes.byteLength;
  const pageDirOff = _align16(mzdrOff + mzdrLen);
  const pageDirLen = 32; // 1 global page
  const rootPagesOff = _align16(pageDirOff + pageDirLen);
  const rootPagesLen = params.mzpg.byteLength;
  const totalBytes = _align16(rootPagesOff + rootPagesLen);

  const out = new Uint8Array(new ArrayBuffer(totalBytes));
  const dv = new DataView(out.buffer);

  // SCENE_TABLE
  dv.setUint32(sceneOff, 1, true); // meshCount
  dv.setUint32(sceneOff + 4, 1, true); // instanceCount
  const mOff = sceneOff + 16;
  dv.setFloat64(mOff, 0, true);
  dv.setFloat64(mOff + 8, 0, true);
  dv.setFloat64(mOff + 16, 0, true);
  dv.setFloat32(mOff + 24, params.aabbMin[0], true);
  dv.setFloat32(mOff + 28, params.aabbMin[1], true);
  dv.setFloat32(mOff + 32, params.aabbMin[2], true);
  dv.setFloat32(mOff + 36, params.aabbMax[0], true);
  dv.setFloat32(mOff + 40, params.aabbMax[1], true);
  dv.setFloat32(mOff + 44, params.aabbMax[2], true);
  dv.setFloat32(mOff + 48, params.posStep, true);
  dv.setFloat32(mOff + 52, 1 / 65536, true);
  dv.setUint32(mOff + 56, 0, true); // materialIndex
  const flagsAndUv = (params.doubleSided ? 1 << 4 : 0) | (NORM_BITS << 8);
  dv.setUint32(mOff + 60, flagsAndUv, true);
  dv.setUint32(mOff + 64, 0, true); // globalPageStart
  dv.setUint32(mOff + 68, 1, true); // localPageCount
  dv.setUint32(mOff + 72, params.clusterCount, true);
  dv.setUint32(mOff + 76, params.mzdr.nodeCount, true);
  dv.setUint32(mOff + 80, params.mzdr.groupCount, true);
  dv.setUint32(mOff + 84, params.mzdr.partCount, true);
  dv.setUint32(mOff + 88, 0, true); // mzdrRelOff
  dv.setUint32(mOff + 92, mzdrLen, true);

  // Instance 0 (identity local ENU transform)
  const iOff = mOff + 96;
  dv.setFloat64(iOff, 0, true);
  dv.setFloat64(iOff + 8, 0, true);
  dv.setFloat64(iOff + 16, 0, true);
  // Identity 3x3 col-major
  dv.setFloat32(iOff + 24, 1, true);
  dv.setFloat32(iOff + 40, 1, true);
  dv.setFloat32(iOff + 56, 1, true);
  dv.setUint32(iOff + 60, 0, true); // meshIndex
  dv.setUint32(iOff + 64, 0xffffffff, true); // no materialOverride
  dv.setUint32(iOff + 68, 1, true); // componentId
  dv.setUint32(iOff + 72, 1 | (params.doubleSided ? 2 : 0), true); // flags: bit 0 = visible, bit 1 = doubleSided

  // MZDR
  out.set(params.mzdr.bytes, mzdrOff);

  // PAGE_DIRECTORY (1 inline root page)
  dv.setUint32(pageDirOff, 0, true); // meshIndex
  dv.setUint16(pageDirOff + 4, 0, true); // localPageIndex
  dv.setUint16(pageDirOff + 6, MZN_PACK_INLINE_ROOT, true); // inline in root.bin
  dv.setUint32(pageDirOff + 8, 0, true); // offset lo inside rootPages
  dv.setUint32(pageDirOff + 12, 0, true); // offset hi
  dv.setUint32(pageDirOff + 16, rootPagesLen, true); // compressedBytes
  dv.setUint32(pageDirOff + 20, rootPagesLen, true); // uncompressedBytes
  dv.setUint16(pageDirOff + 24, params.clusterCount, true);
  dv.setUint8(pageDirOff + 26, 0); // raw codec
  dv.setUint8(pageDirOff + 27, params.gpuChunkCount);
  dv.setUint32(pageDirOff + 28, 0, true); // lod 0

  // ROOT_PAGES
  out.set(params.mzpg, rootPagesOff);

  // MZRT Header (64 bytes)
  const bodyCrc = crc32Ieee(out.subarray(MZRT_HEADER_BYTES));
  dv.setUint32(0, MZRT_MAGIC, true);
  dv.setUint32(4, MZRT_VERSION, true);
  dv.setUint32(8, totalBytes, true);
  dv.setUint32(12, 0, true); // flags
  dv.setUint32(16, sceneOff, true);
  dv.setUint32(20, sceneLen, true);
  dv.setUint32(24, mzdrOff, true);
  dv.setUint32(28, mzdrLen, true);
  dv.setUint32(32, pageDirOff, true);
  dv.setUint32(36, pageDirLen, true);
  dv.setUint32(40, rootPagesOff, true);
  dv.setUint32(44, rootPagesLen, true);
  dv.setUint32(48, 0, true); // texelOff
  dv.setUint32(52, 0, true); // texelLen
  dv.setUint32(56, 1, true); // totalGlobalPages
  dv.setUint32(60, bodyCrc, true);

  return out;
}
