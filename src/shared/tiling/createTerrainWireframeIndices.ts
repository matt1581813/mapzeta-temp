import type { TerrainIndexArray } from '../terrain/TerrainMeshData.js';

const EDGE_KEY_STRIDE = 67108864; // 2^26: safe exact integer key (lo * 2^26 + hi < 2^53) for up to 67M vertices.

/**
 * Convert an indexed triangle-list buffer into a deduplicated undirected line-list buffer
 * for native WebGPU wireframe rendering (`primitive.topology = 'line-list'`).
 * @param triangleIndices Source triangle indices (uint16 or uint32).
 * @param triangleIndexCount Optional prefix length (e.g. surface-only triangles excluding underground skirts).
 * @returns Owned deduplicated line-list index buffer preserving uint16/uint32 storage width.
 */
export function createTerrainWireframeIndices(
  triangleIndices: TerrainIndexArray,
  triangleIndexCount: number = triangleIndices.length
): TerrainIndexArray {
  const limit = Math.min(triangleIndices.length, triangleIndexCount) - (Math.min(triangleIndices.length, triangleIndexCount) % 3);
  const seen = new Set<number>();
  const raw: number[] = [];

  for (let i = 0; i < limit; i += 3) {
    const a = triangleIndices[i]!;
    const b = triangleIndices[i + 1]!;
    const c = triangleIndices[i + 2]!;
    _pushEdge(a, b, seen, raw);
    _pushEdge(b, c, seen, raw);
    _pushEdge(c, a, seen, raw);
  }

  if (triangleIndices instanceof Uint32Array) {
    const result = new Uint32Array(raw.length);
    result.set(raw);
    return result;
  }
  const result = new Uint16Array(raw.length);
  result.set(raw);
  return result;
}

/**
 * @private Emit each undirected triangle edge once so shared interior edges are never overdrawn.
 */
function _pushEdge(a: number, b: number, seen: Set<number>, out: number[]): void {
  if (a === b) {
    return;
  }
  const lo = a < b ? a : b;
  const hi = a < b ? b : a;
  const key = lo * EDGE_KEY_STRIDE + hi;
  if (seen.has(key)) {
    return;
  }
  seen.add(key);
  out.push(lo, hi);
}
