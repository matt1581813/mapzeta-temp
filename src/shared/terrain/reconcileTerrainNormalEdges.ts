import type { TerrainIndexArray, TerrainMeshData } from './TerrainMeshData.js';

/** One drawn tile's immutable source normals and retained mutable preparation workspace. */
export interface TerrainNormalPatch {
  readonly x: number;
  readonly y: number;
  readonly level: number;
  readonly mesh: TerrainMeshData & { readonly normals: Float32Array<ArrayBuffer> };
  readonly values: Float32Array<ArrayBuffer>;
}

/** Reconcile an actual geographic cover from coarse to fine, including four-way corners and date-line neighbors.
 * @param patches Drawn tiles with source normals and separate, reusable output arrays. Reordered by canonical coarse-first ownership.
 * @returns No value; outputs contain shared boundary interpolation, a one-vertex transition band and matching skirt normals.
 */
export function reconcileTerrainNormalEdges(patches: TerrainNormalPatch[]): void {
  patches.sort(_compare);
  const levels: (Map<number, Map<number, TerrainNormalPatch>> | undefined)[] = [];
  for (const patch of patches) {
    let rows = levels[patch.level];
    if (rows === undefined) {
      levels[patch.level] = rows = new Map();
    }
    let columns = rows.get(patch.y);
    if (columns === undefined) {
      rows.set(patch.y, (columns = new Map()));
    }
    columns.set(patch.x, patch);
  }
  for (const target of patches) {
    target.values.set(target.mesh.normals!);
    const edges = [
      target.mesh.edges.west,
      target.mesh.edges.south,
      target.mesh.edges.east,
      target.mesh.edges.north,
    ];
    const nx = 2 ** (target.level + 1);
    const ny = 2 ** target.level;
    let changed = 0;
    for (let side = 0; side < 4; side++) {
      const edge = edges[side]!;
      const first = edge[0]!;
      const last = edge[edge.length - 1]!;
      const midX =
        (target.x + (target.mesh.vertices[first * 5 + 3]! + target.mesh.vertices[last * 5 + 3]!) * 0.5) / nx;
      const midY =
        (target.y + 1 - (target.mesh.vertices[first * 5 + 4]! + target.mesh.vertices[last * 5 + 4]!) * 0.5) /
        ny;
      const neighbor = _ownerAt(levels, target, midX, midY);
      // A dyadic coarser/equal neighbor covers the complete edge interior. Only its two corners need their own ownership query.
      for (let j = 0; j < edge.length; j++) {
        const index = edge[j]!;
        const gx = (target.x + target.mesh.vertices[index * 5 + 3]!) / nx;
        const gy = (target.y + 1 - target.mesh.vertices[index * 5 + 4]!) / ny;
        const source = j === 0 || j === edge.length - 1 ? _ownerAt(levels, target, gx, gy) : neighbor;
        if (source === target) {
          continue;
        }
        const sx = 2 ** (source.level + 1);
        const sy = 2 ** source.level;
        let u = gx * sx - source.x;
        const v = 1 - (gy * sy - source.y);
        if (gx === 0 && source.x === sx - 1) {
          u = 1;
        } else if (gx === 1 && source.x === 0) {
          u = 0;
        }
        const sourceEdge =
          u === 0
            ? source.mesh.edges.west
            : u === 1
              ? source.mesh.edges.east
              : v === 0
                ? source.mesh.edges.south
                : source.mesh.edges.north;
        if (_interpolate(source, sourceEdge, u, v, target.values, index * 3)) {
          changed |= 1 << side;
        }
      }
    }
    // Regular DEM meshes get a narrow transition band; arbitrary fill fans keep their actual boundary topology.
    const size = Math.sqrt(target.mesh.surfaceVertexCount);
    if (
      changed !== 0 &&
      Number.isInteger(size) &&
      target.mesh.vertices.length / 5 === size * size + 4 * size
    ) {
      for (let row = 1; row < size - 1; row++) {
        for (let col = 1; col < size - 1; col++) {
          const i = row * size + col;
          let weight = 0;
          let x = 0;
          let y = 0;
          let z = 0;
          for (let side = 0; side < 4; side++) {
            if ((changed & (1 << side)) === 0) {
              continue;
            }
            const border =
              side === 0 && col === 1
                ? row * size
                : side === 1 && row === size - 2
                  ? (size - 1) * size + col
                  : side === 2 && col === size - 2
                    ? row * size + size - 1
                    : side === 3 && row === 1
                      ? col
                      : -1;
            if (border < 0) {
              continue;
            }
            x += target.values[border * 3]!;
            y += target.values[border * 3 + 1]!;
            z += target.values[border * 3 + 2]!;
            weight++;
          }
          if (weight !== 0) {
            target.values[i * 3] = (target.values[i * 3]! + x / weight) * 0.5;
            target.values[i * 3 + 1] = (target.values[i * 3 + 1]! + y / weight) * 0.5;
            target.values[i * 3 + 2] = (target.values[i * 3 + 2]! + z / weight) * 0.5;
          }
        }
      }
    }
    if (Number.isInteger(size) && target.mesh.vertices.length / 5 === size * size + 4 * size) {
      for (let side = 0; side < 4; side++) {
        for (let j = 0; j < size; j++) {
          const from = edges[side]![j]! * 3;
          const to = (size * size + side * size + j) * 3;
          target.values[to] = target.values[from]!;
          target.values[to + 1] = target.values[from + 1]!;
          target.values[to + 2] = target.values[from + 2]!;
        }
      }
    }
  }
}

/**
 * @private Stable ownership is independent of draw order and camera traversal order.
 */
function _compare(a: TerrainNormalPatch, b: TerrainNormalPatch): number {
  return a.level - b.level || a.y - b.y || a.x - b.x;
}
/**
 * @private Interpolate the actual coarse edge stream without vertex normalization; the lighting fragment normalizes after interpolation.
 */
function _interpolate(
  source: TerrainNormalPatch,
  edge: TerrainIndexArray,
  u: number,
  v: number,
  output: Float32Array<ArrayBuffer>,
  at: number
): boolean {
  const vertical = u === 0 || u === 1;
  const parameter = vertical ? v : u;
  const offset = vertical ? 4 : 3;
  const vertices = source.mesh.vertices;
  for (let i = 1; i < edge.length; i++) {
    const a = edge[i - 1]!;
    const b = edge[i]!;
    const pa = vertices[a * 5 + offset]!;
    const pb = vertices[b * 5 + offset]!;
    if (parameter < Math.min(pa, pb) || parameter > Math.max(pa, pb)) {
      continue;
    }
    const t = pa === pb ? 0 : (parameter - pa) / (pb - pa);
    let changed = false;
    for (let axis = 0; axis < 3; axis++) {
      const value =
        source.values[a * 3 + axis]! + (source.values[b * 3 + axis]! - source.values[a * 3 + axis]!) * t;
      if (Math.fround(value) !== output[at + axis]) {
        changed = true;
      }
      output[at + axis] = value;
    }
    return changed;
  }
  return false;
}

/**
 * @private Query at most four cells per present level, using numeric row/column maps rather than per-vertex strings or full-cover scans.
 */
function _ownerAt(
  levels: readonly (Map<number, Map<number, TerrainNormalPatch>> | undefined)[],
  target: TerrainNormalPatch,
  gx: number,
  gy: number
): TerrainNormalPatch {
  for (let level = 0; level <= target.level; level++) {
    const rows = levels[level];
    if (rows === undefined) {
      continue;
    }
    const nx = 2 ** (level + 1);
    const ny = 2 ** level;
    const px = gx * nx;
    const py = gy * ny;
    const ix = Math.floor(px);
    const iy = Math.floor(py);
    const x0 = px === ix ? ix - 1 : ix;
    const y0 = py === iy ? iy - 1 : iy;
    let best: TerrainNormalPatch | undefined;
    for (let y = y0; y <= iy; y++) {
      if (y < 0 || y >= ny) {
        continue;
      }
      const columns = rows.get(y);
      if (columns === undefined) {
        continue;
      }
      for (let x = x0; x <= ix; x++) {
        const source = columns.get((x + nx) % nx);
        if (source === undefined || _compare(source, target) > 0) {
          continue;
        }
        let u = px - source.x;
        const v = 1 - (py - source.y);
        if (gx === 0 && source.x === nx - 1) {
          u = 1;
        } else if (gx === 1 && source.x === 0) {
          u = 0;
        }
        if (u !== 0 && u !== 1 && v !== 0 && v !== 1) {
          continue;
        }
        if (best === undefined || _compare(source, best) < 0) {
          best = source;
        }
      }
    }
    if (best !== undefined) {
      return best;
    }
  }
  return target;
}
