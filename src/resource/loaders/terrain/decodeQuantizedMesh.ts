import { Cartesian3, Cartographic, Ellipsoid, EllipsoidalOccluder } from '@cesium/core';
import { GeographicTilingScheme } from '../../../shared/tiling/GeographicTilingScheme.js';
import {
  estimateQuantizedMeshGeometricError,
  parseAvailabilityRanges,
} from '../../../shared/terrain/QuantizedMesh.js';
import type {
  QuantizedMeshPreparationRequest,
  QuantizedMeshResult,
  QuantizedMeshTileMetadata,
} from '../../../shared/terrain/QuantizedMesh.js';
import type { TerrainIndexArray, TerrainMeshEdges } from '../../../shared/terrain/TerrainMeshData.js';
import { terrainMercatorY } from '../../../shared/terrain/TerrainRgb.js';
import { decodeBoundedGzip } from '../../codecs/meshopt/boundedGunzip.js';
import { createTerrainMeshNormals } from './createTerrainMeshNormals.js';
import { rasterizeTinHeightGrid } from './rasterizeTinHeightGrid.js';

const MAX_SHORT = 32767;
const MAX_MERCATOR_LATITUDE = Math.atan(Math.sinh(Math.PI));
const MAX_DECOMPRESSED_TERRAIN_BYTES = 32 * 1024 * 1024;
const EXTENSION_OCT_VERTEX_NORMALS = 1;
const EXTENSION_WATER_MASK = 2;
const EXTENSION_METADATA = 4;

/**
 * Decode a Cesium Quantized-Mesh 1.0 `.terrain` binary Blob in the Resource Worker into
 * MapZeta's native RTC float32 geometry, ECEF normals, outward CCW skirts, canonical sorted edges,
 * optional waterMask/metadata extensions and Layer A heightGrid.
 */
export async function decodeQuantizedMesh(
  request: QuantizedMeshPreparationRequest,
  signal: AbortSignal
): Promise<QuantizedMeshResult> {
  signal.throwIfAborted();
  let buffer = await request.blob.arrayBuffer();
  signal.throwIfAborted();

  // Some static buckets serve raw gzipped `.terrain` bytes without a Content-Encoding response header.
  const rawBytes = new Uint8Array(buffer);
  if (rawBytes.byteLength >= 18 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b && rawBytes[2] === 8) {
    const trailerView = new DataView(buffer, buffer.byteLength - 4, 4);
    const isize = trailerView.getUint32(0, true);
    if (isize === 0 || isize > MAX_DECOMPRESSED_TERRAIN_BYTES) {
      throw new RangeError(`Quantized-Mesh gzip output length out of bounds: ${isize}.`);
    }
    buffer = decodeBoundedGzip(rawBytes, isize, signal);
  }

  const byteLength = buffer.byteLength;
  if (byteLength < 92) {
    throw new RangeError(`Quantized-Mesh buffer too short (${byteLength} bytes).`);
  }
  const view = new DataView(buffer);

  // 1. 88-byte Little-Endian Header
  const centerX = view.getFloat64(0, true);
  const centerY = view.getFloat64(8, true);
  const centerZ = view.getFloat64(16, true);
  const minimumHeight = view.getFloat32(24, true);
  const maximumHeight = view.getFloat32(28, true);
  // Bounding sphere at bytes 32..63; horizon occlusion point (in ellipsoid-scaled space) at bytes 64..87.
  const horizonX = view.getFloat64(64, true);
  const horizonY = view.getFloat64(72, true);
  const horizonZ = view.getFloat64(80, true);
  if (
    !Number.isFinite(centerX) ||
    !Number.isFinite(centerY) ||
    !Number.isFinite(centerZ) ||
    !Number.isFinite(minimumHeight) ||
    !Number.isFinite(maximumHeight) ||
    minimumHeight > maximumHeight
  ) {
    throw new RangeError('Quantized-Mesh header contains non-finite bounds.');
  }

  // 2. VertexData: ZigZag + delta decoded quantized u, v, height in [0..32767]
  const surfaceVertexCount = view.getUint32(88, true);
  if (surfaceVertexCount < 3 || surfaceVertexCount > 400000) {
    throw new RangeError(`Quantized-Mesh vertexCount out of bounds: ${surfaceVertexCount}.`);
  }
  let offset = 92;
  const vertexBytes = surfaceVertexCount * 6;
  if (offset + vertexBytes > byteLength) {
    throw new RangeError('Quantized-Mesh vertex arrays exceed buffer length.');
  }

  const uNormalized = new Float64Array(surfaceVertexCount);
  const vNormalized = new Float64Array(surfaceVertexCount);
  const hDouble = new Float64Array(surfaceVertexCount);
  const uStart = offset;
  const vStart = offset + surfaceVertexCount * 2;
  const hStart = offset + surfaceVertexCount * 4;
  offset += vertexBytes;

  const heightSpan = maximumHeight - minimumHeight;
  let uAcc = 0;
  let vAcc = 0;
  let hAcc = 0;
  for (let i = 0; i < surfaceVertexCount; i++) {
    uAcc += _zigZagDecode(view.getUint16(uStart + i * 2, true));
    vAcc += _zigZagDecode(view.getUint16(vStart + i * 2, true));
    hAcc += _zigZagDecode(view.getUint16(hStart + i * 2, true));
    uNormalized[i] = Math.max(0, Math.min(1, uAcc / MAX_SHORT));
    vNormalized[i] = Math.max(0, Math.min(1, vAcc / MAX_SHORT));
    hDouble[i] = minimumHeight + (Math.max(0, Math.min(MAX_SHORT, hAcc)) / MAX_SHORT) * heightSpan;
  }

  // 3. IndexData16 / IndexData32 (HighWaterMark encoded)
  const is32BitSource = surfaceVertexCount > 65536;
  const indexBytes = is32BitSource ? 4 : 2;
  if (offset % indexBytes !== 0) {
    offset += indexBytes - (offset % indexBytes);
  }
  if (offset + 4 > byteLength) {
    throw new RangeError('Quantized-Mesh triangleCount exceeds buffer length.');
  }
  const triangleCount = view.getUint32(offset, true);
  offset += 4;
  const surfaceIndexCount = triangleCount * 3;
  if (triangleCount < 1 || offset + surfaceIndexCount * indexBytes > byteLength) {
    throw new RangeError(`Quantized-Mesh triangle data invalid (triangles=${triangleCount}).`);
  }

  const surfaceIndices = new Uint32Array(surfaceIndexCount);
  let highest = 0;
  if (is32BitSource) {
    for (let i = 0; i < surfaceIndexCount; i++) {
      const code = view.getUint32(offset, true);
      offset += 4;
      // Match CesiumJS Uint32Array modular high-water-mark wraparound (required by encoders like PDOK/quantized-mesh-encoder).
      const idx = (highest - code) >>> 0;
      if (idx >= surfaceVertexCount) {
        throw new RangeError(`Quantized-Mesh index out of range: ${idx}.`);
      }
      surfaceIndices[i] = idx;
      if (code === 0) {
        highest++;
      }
    }
  } else {
    for (let i = 0; i < surfaceIndexCount; i++) {
      const code = view.getUint16(offset, true);
      offset += 2;
      // Match CesiumJS Uint16Array modular high-water-mark wraparound (required by encoders like PDOK/quantized-mesh-encoder).
      const idx = (highest - code) & 0xffff;
      if (idx >= surfaceVertexCount) {
        throw new RangeError(`Quantized-Mesh index out of range: ${idx}.`);
      }
      surfaceIndices[i] = idx;
      if (code === 0) {
        highest++;
      }
    }
  }

  // 4. EdgeIndices16 / EdgeIndices32: west, south, east, north
  const readEdge = (): number[] => {
    if (offset + 4 > byteLength) {
      throw new RangeError('Quantized-Mesh edge count exceeds buffer length.');
    }
    const count = view.getUint32(offset, true);
    offset += 4;
    if (offset + count * indexBytes > byteLength) {
      throw new RangeError('Quantized-Mesh edge indices exceed buffer length.');
    }
    const list: number[] = [];
    for (let i = 0; i < count; i++) {
      const idx = is32BitSource ? view.getUint32(offset, true) : view.getUint16(offset, true);
      offset += indexBytes;
      if (idx >= surfaceVertexCount) {
        throw new RangeError(`Quantized-Mesh edge index out of range: ${idx}.`);
      }
      list.push(idx);
    }
    return list;
  };
  const rawWest = readEdge();
  const rawSouth = readEdge();
  const rawEast = readEdge();
  const rawNorth = readEdge();

  // Sort edges into MapZeta canonical order: west S->N (+v), south E->W (-u), east N->S (-v), north W->E (+u).
  const sortedWest = _sortAndDedupeEdge(rawWest, vNormalized, true);
  const sortedSouth = _sortAndDedupeEdge(rawSouth, uNormalized, false);
  const sortedEast = _sortAndDedupeEdge(rawEast, vNormalized, false);
  const sortedNorth = _sortAndDedupeEdge(rawNorth, uNormalized, true);

  // 5. Parse extensions (ID 1 = octvertexnormals, ID 2 = watermask, ID 4 = metadata)
  let octNormalBytes: Uint8Array | undefined;
  let waterMask: Uint8Array<ArrayBuffer> | undefined;
  let metadata: QuantizedMeshTileMetadata | undefined;

  while (offset + 5 <= byteLength) {
    const extId = view.getUint8(offset);
    const extLen = view.getUint32(offset + 1, true);
    offset += 5;
    if (offset + extLen > byteLength) {
      break;
    }
    if (extId === EXTENSION_OCT_VERTEX_NORMALS && extLen === surfaceVertexCount * 2) {
      octNormalBytes = new Uint8Array(buffer, offset, extLen);
    } else if (extId === EXTENSION_WATER_MASK && (extLen === 1 || extLen === 65536)) {
      waterMask = new Uint8Array(extLen);
      waterMask.set(new Uint8Array(buffer, offset, extLen));
    } else if (extId === EXTENSION_METADATA && extLen >= 4) {
      const jsonLen = view.getUint32(offset, true);
      if (4 + jsonLen <= extLen) {
        try {
          const text = new TextDecoder().decode(new Uint8Array(buffer, offset + 4, jsonLen));
          const parsed = JSON.parse(text) as Record<string, unknown>;
          const available = parseAvailabilityRanges(parsed.available);
          const rawErr = parsed.geometricError ?? parsed.geometricerror;
          const geometricError =
            typeof rawErr === 'number' && Number.isFinite(rawErr) && rawErr >= 0 ? rawErr : undefined;
          if (available !== undefined || geometricError !== undefined) {
            metadata = {
              ...(available === undefined ? {} : { available }),
              ...(geometricError === undefined ? {} : { geometricError }),
            };
          }
        } catch {
          // Ignore malformed optional metadata JSON rather than failing valid terrain geometry.
        }
      }
    }
    offset += extLen;
  }

  signal.throwIfAborted();

  // 6. Build double-precision ECEF positions, RTC float32 vertices, webMercatorT and skirts
  const ellipsoid = new Ellipsoid(...request.radii);
  const scheme = new GeographicTilingScheme({ ellipsoid });
  const rectangle = scheme.tileXYToRectangle(request.x, request.y, request.level);
  const lonSpan = rectangle.east - rectangle.west;
  const latSpan = rectangle.north - rectangle.south;
  const southMerc = terrainMercatorY(Math.max(rectangle.south, -MAX_MERCATOR_LATITUDE));
  const northMerc = terrainMercatorY(Math.min(rectangle.north, MAX_MERCATOR_LATITUDE));
  const mercSpan = southMerc - northMerc;

  const maximumGeometricError =
    metadata?.geometricError ?? estimateQuantizedMeshGeometricError(ellipsoid.maximumRadius, request.level);
  const skirtHeight = Math.max(1, Math.min(maximumGeometricError * 5, 1000));

  const edgeArrays = [sortedWest, sortedSouth, sortedEast, sortedNorth] as const;
  let skirtVertexCount = 0;
  let skirtTriangleCount = 0;
  for (const edge of edgeArrays) {
    if (edge.length >= 2) {
      skirtVertexCount += edge.length;
      skirtTriangleCount += (edge.length - 1) * 2;
    }
  }
  const totalVertexCount = surfaceVertexCount + skirtVertexCount;
  const totalIndexCount = surfaceIndexCount + skirtTriangleCount * 3;
  const useUint32 = totalVertexCount > 65535;

  const vertices = new Float32Array(totalVertexCount * 5);
  const heights = new Float32Array(totalVertexCount);
  const webMercatorT = new Float32Array(totalVertexCount);
  const indices: TerrainIndexArray = useUint32
    ? new Uint32Array(totalIndexCount)
    : new Uint16Array(totalIndexCount);
  indices.set(surfaceIndices, 0);

  const positions = Array.from({ length: totalVertexCount }, () => new Cartesian3());
  const cartographic = new Cartographic();
  const normalScratch = new Cartesian3();
  const center = new Cartesian3(centerX, centerY, centerZ);

  for (let i = 0; i < surfaceVertexCount; i++) {
    const u = uNormalized[i]!;
    const v = vNormalized[i]!;
    const h = hDouble[i]!;
    const longitude = rectangle.west + u * lonSpan;
    const latitude = rectangle.south + v * latSpan;
    cartographic.longitude = longitude;
    cartographic.latitude = latitude;
    cartographic.height = h;
    const pos = ellipsoid.cartographicToCartesian(cartographic, positions[i]!);
    heights[i] = h;
    webMercatorT[i] =
      latitude <= -MAX_MERCATOR_LATITUDE
        ? 0
        : latitude >= MAX_MERCATOR_LATITUDE
          ? 1
          : mercSpan === 0
            ? 0
            : (southMerc - terrainMercatorY(latitude)) / mercSpan;
    vertices[i * 5] = pos.x - centerX;
    vertices[i * 5 + 1] = pos.y - centerY;
    vertices[i * 5 + 2] = pos.z - centerZ;
    vertices[i * 5 + 3] = u;
    vertices[i * 5 + 4] = v;
  }

  // Append outward-facing CCW skirt strips matching MapZeta's canonical edge order.
  let nextSkirtVertex = surfaceVertexCount;
  let nextIndex = surfaceIndexCount;
  for (const edge of edgeArrays) {
    if (edge.length < 2) {
      continue;
    }
    const base = nextSkirtVertex;
    for (let j = 0; j < edge.length; j++) {
      const src = edge[j]!;
      const dst = nextSkirtVertex++;
      const pos = Cartesian3.clone(positions[src]!, positions[dst]!);
      ellipsoid.geodeticSurfaceNormal(pos, normalScratch);
      Cartesian3.multiplyByScalar(normalScratch, skirtHeight, normalScratch);
      Cartesian3.subtract(pos, normalScratch, pos);
      heights[dst] = heights[src]! - skirtHeight;
      webMercatorT[dst] = webMercatorT[src]!;
      vertices[dst * 5] = pos.x - centerX;
      vertices[dst * 5 + 1] = pos.y - centerY;
      vertices[dst * 5 + 2] = pos.z - centerZ;
      vertices[dst * 5 + 3] = vertices[src * 5 + 3]!;
      vertices[dst * 5 + 4] = vertices[src * 5 + 4]!;
    }
    for (let j = 0; j < edge.length - 1; j++) {
      const a = edge[j]!;
      const b = edge[j + 1]!;
      const sA = base + j;
      const sB = base + j + 1;
      indices[nextIndex++] = a;
      indices[nextIndex++] = b;
      indices[nextIndex++] = sA;
      indices[nextIndex++] = sA;
      indices[nextIndex++] = b;
      indices[nextIndex++] = sB;
    }
  }

  // 7. Build vertex normals according to request.normalMode:
  // - 'none': omit normals completely (zero normal buffer allocation / upload)
  // - 'computed': ignore embedded octvertexnormals even if present in static files, compute smooth ECEF normals
  // - 'auto': prefer embedded octvertexnormals when present, else fall back to computed smooth ECEF normals
  const edges: TerrainMeshEdges = {
    west: useUint32 ? new Uint32Array(sortedWest) : new Uint16Array(sortedWest),
    south: useUint32 ? new Uint32Array(sortedSouth) : new Uint16Array(sortedSouth),
    east: useUint32 ? new Uint32Array(sortedEast) : new Uint16Array(sortedEast),
    north: useUint32 ? new Uint32Array(sortedNorth) : new Uint16Array(sortedNorth),
  };
  let normals: Float32Array<ArrayBuffer> | undefined;
  if (request.normalMode === 'auto' && octNormalBytes !== undefined) {
    normals = new Float32Array(totalVertexCount * 3);
    for (let i = 0; i < surfaceVertexCount; i++) {
      _decodeOctNormal(octNormalBytes[i * 2]!, octNormalBytes[i * 2 + 1]!, normals, i * 3);
    }
    // Copy surface edge normals onto their corresponding skirt vertices.
    let skirtCursor = surfaceVertexCount;
    for (const edge of edgeArrays) {
      if (edge.length < 2) {
        continue;
      }
      for (let j = 0; j < edge.length; j++) {
        const src = edge[j]! * 3;
        const dst = skirtCursor++ * 3;
        normals[dst] = normals[src]!;
        normals[dst + 1] = normals[src + 1]!;
        normals[dst + 2] = normals[src + 2]!;
      }
    }
  } else if (request.normalMode !== 'none') {
    normals = createTerrainMeshNormals(
      {
        center: [centerX, centerY, centerZ],
        vertices,
        heights,
        webMercatorT,
        indices,
        edges,
        surfaceVertexCount,
        minimumHeight,
        maximumHeight,
      },
      ellipsoid
    );
    // Copy computed edge normals onto skirt vertices so skirts shade continuously with surface borders.
    let skirtCursor = surfaceVertexCount;
    for (const edge of edgeArrays) {
      if (edge.length < 2) {
        continue;
      }
      for (let j = 0; j < edge.length; j++) {
        const src = edge[j]! * 3;
        const dst = skirtCursor++ * 3;
        normals[dst] = normals[src]!;
        normals[dst + 1] = normals[src + 1]!;
        normals[dst + 2] = normals[src + 2]!;
      }
    }
  }

  // 8. Horizon culling point (already in ellipsoid-scaled space in QM 1.0 headers; hemisphere roots carry NaN/Inf/huge values).
  let horizonPoint: readonly [number, number, number] | undefined;
  const headerHorizonMag = Math.hypot(horizonX, horizonY, horizonZ);
  if (Number.isFinite(headerHorizonMag) && headerHorizonMag > 0.5 && headerHorizonMag < 1e6) {
    horizonPoint = [horizonX, horizonY, horizonZ];
  } else {
    const computed = new EllipsoidalOccluder(ellipsoid).computeHorizonCullingPointPossiblyUnderEllipsoid(
      center,
      positions,
      minimumHeight - skirtHeight
    );
    horizonPoint = computed === undefined ? undefined : [computed.x, computed.y, computed.z];
  }

  // 9. Optional Layer A bare-terrain heightGrid rasterization
  const heightGrid =
    request.heightGridSize > 0
      ? rasterizeTinHeightGrid({
          gridSize: request.heightGridSize,
          rectangle,
          uNormalized,
          vNormalized,
          heights: hDouble,
          indices,
          surfaceIndexCount,
        })
      : undefined;
  const referenceHeight =
    heightGrid !== undefined ? heightGrid.referenceHeight : (minimumHeight + maximumHeight) * 0.5;

  return {
    center: [centerX, centerY, centerZ],
    vertices,
    heights,
    ...(normals === undefined ? {} : { normals }),
    webMercatorT,
    indices,
    edges,
    surfaceVertexCount,
    minimumHeight,
    maximumHeight,
    skirtHeight,
    maximumGeometricError,
    horizonPoint,
    referenceHeight,
    ...(heightGrid === undefined ? {} : { heightGrid }),
    ...(waterMask === undefined ? {} : { waterMask }),
    ...(metadata === undefined ? {} : { metadata }),
  };
}

function _zigZagDecode(value: number): number {
  return (value >> 1) ^ -(value & 1);
}

/**
 * Decode Cesium `AttributeCompression.octDecodeInRange(x, y, 255)` unsigned SNORM octahedral normal.
 */
function _decodeOctNormal(bx: number, by: number, out: Float32Array, offset: number): void {
  let x = (bx / 255) * 2 - 1;
  let y = (by / 255) * 2 - 1;
  let z = 1 - (Math.abs(x) + Math.abs(y));
  if (z < 0) {
    const oldX = x;
    x = (1 - Math.abs(y)) * (oldX >= 0 ? 1 : -1);
    y = (1 - Math.abs(oldX)) * (y >= 0 ? 1 : -1);
  }
  const len = Math.hypot(x, y, z);
  if (len > 0) {
    out[offset] = x / len;
    out[offset + 1] = y / len;
    out[offset + 2] = z / len;
  } else {
    out[offset] = 0;
    out[offset + 1] = 0;
    out[offset + 2] = 1;
  }
}

function _sortAndDedupeEdge(
  indices: number[],
  coords: Float64Array,
  ascending: boolean
): number[] {
  if (indices.length <= 1) {
    return indices;
  }
  const copy = [...indices];
  copy.sort((a, b) => {
    const diff = coords[a]! - coords[b]!;
    return ascending ? diff : -diff;
  });
  const deduped: number[] = [copy[0]!];
  for (let i = 1; i < copy.length; i++) {
    if (copy[i] !== copy[i - 1]) {
      deduped.push(copy[i]!);
    }
  }
  return deduped;
}
