import type { RbVec3 } from '../protocol/RigidBodyProtocol.js';

export interface SupportGraphNodeInput {
  readonly key: string;
  readonly min: RbVec3;
  readonly max: RbVec3;
  readonly anchored?: boolean | undefined;
  readonly destroyed?: boolean | undefined;
}

export interface SupportGraphOptions {
  /** World Z height below which nodes are automatically treated as ground-anchored supports. */
  readonly groundZ?: number | undefined;
  /** Vertical tolerance above `groundZ` for automatic anchoring (meters). */
  readonly anchorTolerance?: number | undefined;
  /** Gap tolerance when linking adjacent structural bounding boxes (meters). */
  readonly contactMargin?: number | undefined;
  /** Spatial hash cell size used to build adjacency edges in near-linear time (meters). */
  readonly cellSize?: number | undefined;
  /** Cascading collapse delay added per graph hop away from the initial breach (ms). */
  readonly delayPerHopMs?: number | undefined;
}

export interface CollapseScheduleItem {
  readonly key: string;
  readonly hopDepth: number;
  readonly cascadeDelayMs: number;
}

interface InternalNode {
  readonly index: number;
  readonly key: string;
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
  readonly anchored: boolean;
  destroyed: boolean;
  readonly neighbors: number[];
}

function boxesTouch(a: InternalNode, b: InternalNode, margin: number): boolean {
  return (
    a.minX - margin <= b.maxX &&
    a.maxX + margin >= b.minX &&
    a.minY - margin <= b.maxY &&
    a.maxY + margin >= b.minY &&
    a.minZ - margin <= b.maxZ &&
    a.maxZ + margin >= b.minZ
  );
}

/**
 * Spatial structural connectivity graph (Chaos strain / anchor support model).
 * Determines which surviving architectural components lose all continuous load paths to anchored
 * foundations after localized damage and returns a hop-ordered cascading collapse schedule.
 */
export class StructuralSupportGraph {
  private readonly _nodes: InternalNode[];
  private readonly _indexByKey = new Map<string, number>();
  private readonly _delayPerHopMs: number;

  constructor(inputs: readonly SupportGraphNodeInput[], options: SupportGraphOptions = {}) {
    const groundZ = options.groundZ ?? 0;
    const anchorTolerance = Math.max(0.05, options.anchorTolerance ?? 1.5);
    const contactMargin = Math.max(0.02, options.contactMargin ?? 0.6);
    const cellSize = Math.max(1.0, options.cellSize ?? 8.0);
    this._delayPerHopMs = Math.max(0, options.delayPerHopMs ?? 120);

    const nodes: InternalNode[] = new Array(inputs.length);
    for (let i = 0; i < inputs.length; i++) {
      const inp = inputs[i]!;
      const anchored = inp.anchored !== undefined ? inp.anchored : inp.min[2] <= groundZ + anchorTolerance;
      const node: InternalNode = {
        index: i,
        key: inp.key,
        minX: inp.min[0],
        minY: inp.min[1],
        minZ: inp.min[2],
        maxX: inp.max[0],
        maxY: inp.max[1],
        maxZ: inp.max[2],
        anchored,
        destroyed: inp.destroyed === true,
        neighbors: [],
      };
      nodes[i] = node;
      this._indexByKey.set(inp.key, i);
    }
    this._nodes = nodes;

    // Build spatial hash grid for fast O(N) structural contact detection.
    const grid = new Map<string, number[]>();
    const invCell = 1 / cellSize;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]!;
      const ix0 = Math.floor((n.minX - contactMargin) * invCell);
      const ix1 = Math.floor((n.maxX + contactMargin) * invCell);
      const iy0 = Math.floor((n.minY - contactMargin) * invCell);
      const iy1 = Math.floor((n.maxY + contactMargin) * invCell);
      const iz0 = Math.floor((n.minZ - contactMargin) * invCell);
      const iz1 = Math.floor((n.maxZ + contactMargin) * invCell);

      // Clamp very large bounding spans so pathological meshes cannot explode hash buckets.
      const sx1 = Math.min(ix1, ix0 + 8);
      const sy1 = Math.min(iy1, iy0 + 8);
      const sz1 = Math.min(iz1, iz0 + 8);

      for (let ix = ix0; ix <= sx1; ix++) {
        for (let iy = iy0; iy <= sy1; iy++) {
          for (let iz = iz0; iz <= sz1; iz++) {
            const cellKey = `${ix},${iy},${iz}`;
            let bucket = grid.get(cellKey);
            if (bucket === undefined) {
              bucket = [];
              grid.set(cellKey, bucket);
            }
            bucket.push(i);
          }
        }
      }
    }

    const seenPair = new Set<number>();
    const count = nodes.length;
    for (const bucket of grid.values()) {
      const len = bucket.length;
      for (let i = 0; i < len; i++) {
        const aIdx = bucket[i]!;
        const a = nodes[aIdx]!;
        for (let j = i + 1; j < len; j++) {
          const bIdx = bucket[j]!;
          const lo = aIdx < bIdx ? aIdx : bIdx;
          const hi = aIdx < bIdx ? bIdx : aIdx;
          const pairId = lo * count + hi;
          if (seenPair.has(pairId)) {
            continue;
          }
          seenPair.add(pairId);
          const b = nodes[bIdx]!;
          if (boxesTouch(a, b, contactMargin)) {
            a.neighbors.push(bIdx);
            b.neighbors.push(aIdx);
          }
        }
      }
    }
  }

  get nodeCount(): number {
    return this._nodes.length;
  }

  /**
   * Mark `newlyDestroyedKeys` as destroyed and compute every surviving node that is now detached
   * from all anchored foundations, ordered by cascade hop distance from the breach.
   */
  markDestroyedAndFindUnsupported(newlyDestroyedKeys: readonly string[]): CollapseScheduleItem[] {
    const breachIndices: number[] = [];
    for (let i = 0; i < newlyDestroyedKeys.length; i++) {
      const idx = this._indexByKey.get(newlyDestroyedKeys[i]!);
      if (idx !== undefined) {
        const node = this._nodes[idx]!;
        if (!node.destroyed) {
          node.destroyed = true;
          breachIndices.push(idx);
        }
      }
    }

    const n = this._nodes.length;
    const supported = new Uint8Array(n);
    const queue: number[] = [];

    // 1. Multi-source BFS from every surviving anchored foundation node.
    for (let i = 0; i < n; i++) {
      const node = this._nodes[i]!;
      if (!node.destroyed && node.anchored) {
        supported[i] = 1;
        queue.push(i);
      }
    }
    for (let head = 0; head < queue.length; head++) {
      const cur = this._nodes[queue[head]!]!;
      const nbrs = cur.neighbors;
      for (let i = 0; i < nbrs.length; i++) {
        const nextIdx = nbrs[i]!;
        if (supported[nextIdx] === 0 && !this._nodes[nextIdx]!.destroyed) {
          supported[nextIdx] = 1;
          queue.push(nextIdx);
        }
      }
    }

    // 2. Compute hop depth from the breach so nearby unsupported pieces detach before outer spans.
    const hopDepth = new Int32Array(n).fill(-1);
    const hopQueue: number[] = [];
    for (let i = 0; i < breachIndices.length; i++) {
      const idx = breachIndices[i]!;
      hopDepth[idx] = 0;
      hopQueue.push(idx);
    }
    for (let head = 0; head < hopQueue.length; head++) {
      const curIdx = hopQueue[head]!;
      const nextDepth = hopDepth[curIdx]! + 1;
      const nbrs = this._nodes[curIdx]!.neighbors;
      for (let i = 0; i < nbrs.length; i++) {
        const nextIdx = nbrs[i]!;
        if (hopDepth[nextIdx] === -1) {
          hopDepth[nextIdx] = nextDepth;
          hopQueue.push(nextIdx);
        }
      }
    }

    const collapsed: CollapseScheduleItem[] = [];
    for (let i = 0; i < n; i++) {
      const node = this._nodes[i]!;
      if (!node.destroyed && supported[i] === 0) {
        const hops = hopDepth[i]! >= 1 ? hopDepth[i]! : 1;
        collapsed.push({
          key: node.key,
          hopDepth: hops,
          cascadeDelayMs: (hops - 1) * this._delayPerHopMs,
        });
      }
    }

    collapsed.sort((a, b) => a.hopDepth - b.hopDepth || a.key.localeCompare(b.key));
    return collapsed;
  }
}
