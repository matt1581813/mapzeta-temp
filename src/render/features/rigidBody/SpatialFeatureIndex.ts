import { Cartesian3, Ellipsoid, FixedFrameTransforms, Matrix4 } from '@cesium/core';
import type { DecodedFeatureBounds } from '../../../shared/nanite/NativeStream.js';
import type {
  NormalizedDestructionVolumeQuery,
  SpatialFeatureCandidate,
} from '../../../shared/destruction/DestructionVolumeProtocol.js';
import {
  StructuralSupportGraph,
  type CollapseScheduleItem,
  type SupportGraphNodeInput,
} from '../../../shared/destruction/SupportGraph.js';
import type { RbVec3 } from '../../../shared/protocol/RigidBodyProtocol.js';
import type { RigidBodyWorldFrame } from '../../../shared/rigidBody/RigidBodyFrame.js';

export interface SpatialComponentInfo {
  readonly component: number;
  readonly geometry: number;
  readonly blend: boolean;
  readonly matrix: Matrix4;
}

export interface IndexedSpatialFeature {
  readonly key: string;
  readonly modelId: number;
  readonly featureId?: number | undefined;
  readonly set: number;
  readonly localId: number;
  readonly component: number;
  readonly geometry: number;
  readonly translucent: boolean;
  readonly centerEcef: RbVec3;
  readonly halfExtents: RbVec3;
  readonly minEcef: RbVec3;
  readonly maxEcef: RbVec3;
}

const _u32Scratch = new Uint32Array(1);
const _f32Scratch = new Float32Array(_u32Scratch.buffer);

/** Reverse `floatToOrderedU32` encoding used in MZFT v3 `featureBoundsWords`. */
export function orderedU32ToFloat(word: number): number {
  const raw = ((word & 0x80000000) !== 0 ? word ^ 0x80000000 : ~word) >>> 0;
  _u32Scratch[0] = raw;
  return _f32Scratch[0]!;
}

/** Build a stable key matching both featureId and (modelId, set, localId) identity. */
export function spatialFeatureKey(
  modelId: number,
  set: number,
  localId: number,
  featureId?: number | bigint
): string {
  return featureId !== undefined ? `f:${modelId}:${String(featureId)}` : `l:${modelId}:${set}:${localId}`;
}

/**
 * Derive a scene-level ENU anchor frame from loaded model bounding centers so anchor-relative
 * volume queries and physics fields share a consistent ground-origin ENU basis even before the
 * first fracture creates a RigidBodyWorldFrame.
 */
export function createSceneAnchorFrame(
  boundsCenters: readonly Cartesian3[],
  existingFrame?: RigidBodyWorldFrame
): RigidBodyWorldFrame {
  if (existingFrame !== undefined) {
    return existingFrame;
  }
  if (boundsCenters.length === 0) {
    return {
      geographic: false,
      originEcef: new Cartesian3(0, 0, 0),
      enuToEcef: Matrix4.clone(Matrix4.IDENTITY),
      ecefToEnu: Matrix4.clone(Matrix4.IDENTITY),
      groundOffset: 0,
    };
  }
  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (let i = 0; i < boundsCenters.length; i++) {
    const c = boundsCenters[i]!;
    sx += c.x;
    sy += c.y;
    sz += c.z;
  }
  const avg = new Cartesian3(sx / boundsCenters.length, sy / boundsCenters.length, sz / boundsCenters.length);
  const mag = Cartesian3.magnitude(avg);
  if (mag > 1e5) {
    const surface = Ellipsoid.WGS84.scaleToGeodeticSurface(avg, new Cartesian3()) ?? avg;
    const enuToEcef = FixedFrameTransforms.eastNorthUpToFixedFrame(surface, Ellipsoid.WGS84, new Matrix4());
    const ecefToEnu = Matrix4.inverseTransformation(enuToEcef, new Matrix4());
    return {
      geographic: true,
      originEcef: surface,
      enuToEcef,
      ecefToEnu,
      groundOffset: 0,
    };
  }
  return {
    geographic: false,
    originEcef: new Cartesian3(0, 0, 0),
    enuToEcef: Matrix4.clone(Matrix4.IDENTITY),
    ecefToEnu: Matrix4.clone(Matrix4.IDENTITY),
    groundOffset: 0,
  };
}

/**
 * Decode MZFT v3 `DecodedFeatureBounds` into double-precision ECEF spatial entries cached per model.
 */
export function decodeModelSpatialFeatures(
  modelId: number,
  bounds: DecodedFeatureBounds,
  components: readonly SpatialComponentInfo[]
): readonly IndexedSpatialFeature[] {
  if (!bounds.hasFeatureBounds || bounds.featureBoundsWords === undefined || bounds.featureCount === 0) {
    return [];
  }
  const words = bounds.featureBoundsWords;
  const fids = bounds.featureIds;
  const set = bounds.featureSet ?? 0;
  const compByIndex = new Map<number, SpatialComponentInfo>();
  for (let i = 0; i < components.length; i++) {
    compByIndex.set(components[i]!.component, components[i]!);
  }
  const fallbackComp = components[0];
  if (fallbackComp === undefined) {
    return [];
  }

  const out: IndexedSpatialFeature[] = [];
  const tmpLocal = new Cartesian3();
  const tmpWorld = new Cartesian3();

  for (let localId = 0; localId < bounds.featureCount; localId++) {
    const base = localId * 8;
    const valid = words[base + 7]!;
    if (valid === 0) {
      continue;
    }
    const repComp = words[base + 6]!;
    const comp = compByIndex.get(repComp) ?? fallbackComp;
    const minX = orderedU32ToFloat(words[base]!);
    const minY = orderedU32ToFloat(words[base + 1]!);
    const minZ = orderedU32ToFloat(words[base + 2]!);
    const maxX = orderedU32ToFloat(words[base + 3]!);
    const maxY = orderedU32ToFloat(words[base + 4]!);
    const maxZ = orderedU32ToFloat(words[base + 5]!);
    if (!Number.isFinite(minX) || !Number.isFinite(maxX) || minX > maxX || minY > maxY || minZ > maxZ) {
      continue;
    }

    const cx = 0.5 * (minX + maxX);
    const cy = 0.5 * (minY + maxY);
    const cz = 0.5 * (minZ + maxZ);
    const hx = Math.max(0.05, 0.5 * (maxX - minX));
    const hy = Math.max(0.05, 0.5 * (maxY - minY));
    const hz = Math.max(0.05, 0.5 * (maxZ - minZ));

    tmpLocal.x = cx;
    tmpLocal.y = cy;
    tmpLocal.z = cz;
    Matrix4.multiplyByPoint(comp.matrix, tmpLocal, tmpWorld);

    // Transform the 3 local half-axes to get tight world-space half extents.
    const m = comp.matrix;
    const whx = Math.abs(m[0]!) * hx + Math.abs(m[4]!) * hy + Math.abs(m[8]!) * hz;
    const why = Math.abs(m[1]!) * hx + Math.abs(m[5]!) * hy + Math.abs(m[9]!) * hz;
    const whz = Math.abs(m[2]!) * hx + Math.abs(m[6]!) * hy + Math.abs(m[10]!) * hz;

    const rawFid = fids !== undefined && localId < fids.length ? fids[localId]! : Number.NaN;
    const featureId = Number.isFinite(rawFid) ? rawFid : undefined;

    out.push({
      key: spatialFeatureKey(modelId, set, localId, featureId),
      modelId,
      ...(featureId === undefined ? {} : { featureId }),
      set,
      localId,
      component: comp.component,
      geometry: comp.geometry,
      translucent: comp.blend,
      centerEcef: [tmpWorld.x, tmpWorld.y, tmpWorld.z],
      halfExtents: [whx, why, whz],
      minEcef: [tmpWorld.x - whx, tmpWorld.y - why, tmpWorld.z - whz],
      maxEcef: [tmpWorld.x + whx, tmpWorld.y + why, tmpWorld.z + whz],
    });
  }

  return out;
}

export interface SpatialVolumeQueryDetail {
  /** Total intact features matching the spatial volume before ratio/cap selection. */
  readonly totalMatched: number;
  /** Target count selected by `round(totalMatched * destructionRatio)` clamped to `[1, maxTargets]`. */
  readonly selectedCount: number;
  /** Ordered candidates (distance-weighted without replacement when `destructionRatio < 1`). */
  readonly candidates: readonly SpatialFeatureCandidate[];
}

function _mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Scene-worker cache & query engine for spatial volume destruction and local structural support collapse.
 */
export class SpatialFeatureIndex {
  private readonly _byModel = new Map<number, readonly IndexedSpatialFeature[]>();
  private readonly _tmpPt = new Cartesian3();
  private readonly _tmpEnu = new Cartesian3();

  hasModel(modelId: number): boolean {
    return this._byModel.has(modelId);
  }

  setModelFeatures(modelId: number, features: readonly IndexedSpatialFeature[]): void {
    this._byModel.set(modelId, features);
  }

  removeModel(modelId: number): void {
    this._byModel.delete(modelId);
  }

  clear(): void {
    this._byModel.clear();
  }

  queryVolume(
    query: NormalizedDestructionVolumeQuery,
    frame: RigidBodyWorldFrame,
    destroyedKeys: ReadonlySet<string>
  ): SpatialFeatureCandidate[] {
    const detail = this.queryVolumeDetailed(query, frame, destroyedKeys, 1);
    return detail.candidates.slice(0, detail.selectedCount);
  }

  /**
   * Query all intact features inside a 3D volume, compute the percentage-based target count from the
   * true in-volume total (`destructionRatio`), and order candidates using distance-weighted sampling
   * without replacement when `destructionRatio < 1` so blasts/tornadoes carve realistic irregular
   * openings near the core while leaving surviving panels interleaved around the perimeter.
   */
  queryVolumeDetailed(
    query: NormalizedDestructionVolumeQuery,
    frame: RigidBodyWorldFrame,
    destroyedKeys: ReadonlySet<string>,
    reserveMultiplier = 2
  ): SpatialVolumeQueryDetail {
    const qCenter = this._resolveCenterEnu(query.center, query.centerSpace, frame);
    const allowModels = query.modelIds !== undefined ? new Set(query.modelIds) : undefined;
    const halfH = query.height * 0.5;
    const hits: SpatialFeatureCandidate[] = [];

    for (const [modelId, features] of this._byModel) {
      if (allowModels !== undefined && !allowModels.has(modelId)) {
        continue;
      }
      for (let i = 0; i < features.length; i++) {
        const f = features[i]!;
        if (query.excludeDestroyed && destroyedKeys.has(f.key)) {
          continue;
        }
        if (query.materialFilter === 'glass' && !f.translucent) {
          continue;
        }
        if (query.materialFilter === 'solid' && f.translucent) {
          continue;
        }

        this._tmpPt.x = f.centerEcef[0];
        this._tmpPt.y = f.centerEcef[1];
        this._tmpPt.z = f.centerEcef[2];
        Matrix4.multiplyByPoint(frame.ecefToEnu, this._tmpPt, this._tmpEnu);

        const dx = this._tmpEnu.x - qCenter[0];
        const dy = this._tmpEnu.y - qCenter[1];
        const dz = this._tmpEnu.z - qCenter[2];
        const maxHalf = Math.max(f.halfExtents[0], f.halfExtents[1], f.halfExtents[2]);

        let dist: number;
        if (query.shape === 'sphere') {
          dist = Math.hypot(dx, dy, dz);
          if (dist > query.radius + maxHalf) {
            continue;
          }
        } else if (query.shape === 'cylinder') {
          const radial = Math.hypot(dx, dy);
          if (radial > query.radius + maxHalf || Math.abs(dz) > halfH + maxHalf) {
            continue;
          }
          dist = Math.hypot(radial, dz * 0.35);
        } else {
          // slab: horizontal band with radial bound
          const radial = Math.hypot(dx, dy);
          if (Math.abs(dz) > halfH + maxHalf || radial > query.radius + maxHalf) {
            continue;
          }
          dist = Math.abs(dz) + radial * 0.1;
        }

        hits.push({
          modelId: f.modelId,
          ...(f.featureId === undefined ? {} : { featureId: f.featureId }),
          set: f.set,
          localId: f.localId,
          component: f.component,
          geometry: f.geometry,
          translucent: f.translucent,
          centerEcef: f.centerEcef,
          halfExtents: f.halfExtents,
          distance: dist,
        });
      }
    }

    const totalMatched = hits.length;
    if (totalMatched === 0) {
      return { totalMatched: 0, selectedCount: 0, candidates: [] };
    }

    const ratio = query.destructionRatio;
    const rawTarget = ratio >= 0.999 ? totalMatched : Math.max(1, Math.round(totalMatched * ratio));
    const selectedCount = Math.min(totalMatched, query.maxTargets, rawTarget);
    const bufferLimit = Math.min(
      totalMatched,
      Math.max(selectedCount, Math.ceil(selectedCount * reserveMultiplier))
    );

    // Sort by distance first so deterministic PRNG order is independent of Map insertion layout.
    hits.sort((a, b) => a.distance - b.distance);

    if (ratio < 0.999 && totalMatched > 1) {
      const seed =
        query.selectionSeed ??
        (Math.imul(Math.round(qCenter[0] * 10), 0x9e3779b1) ^
          Math.imul(Math.round(qCenter[1] * 10), 0x85ebca6b) ^
          Math.imul(Math.round(qCenter[2] * 10), 0xc2b2ae35) ^
          Math.imul(totalMatched, 0x27d4eb2f) ^
          Math.round(performance.now())) >>>
          0;
      const rng = _mulberry32(seed || 1);
      const invRadius = 1 / Math.max(1, query.radius);
      // Efraimidis-Spirakis weighted ordering: log(u) / weight gives higher selection probability
      // near the epicentre while interleaving surviving panels around the outer blast/vortex edge.
      const keyed = hits.map((item) => {
        const normDist = item.distance * invRadius;
        const weight = 1 / (0.25 + Math.pow(normDist, 1.6));
        const u = Math.max(1e-7, rng());
        return { item, key: Math.log(u) / weight };
      });
      keyed.sort((a, b) => b.key - a.key);
      const ordered = keyed.slice(0, bufferLimit).map((k) => k.item);
      return { totalMatched, selectedCount, candidates: ordered };
    }

    return { totalMatched, selectedCount, candidates: hits.slice(0, bufferLimit) };
  }

  /**
   * Look up a cached spatial feature by `(modelId, featureId)` so programmatic `fractureFeature`
   * targets can resolve their exact component & geometry directly.
   */
  findFeatureById(modelId: number, featureId: number | bigint): IndexedSpatialFeature | undefined {
    const features = this._byModel.get(modelId);
    if (features === undefined) {
      return undefined;
    }
    const numericId = typeof featureId === 'bigint' ? Number(featureId) : featureId;
    for (let i = 0; i < features.length; i++) {
      if (features[i]!.featureId === numericId) {
        return features[i]!;
      }
    }
    return undefined;
  }

  /**
   * Evaluate local structural stability around a breach zone and return unsupported features
   * ordered by cascade hop depth away from the initial blast.
   */
  computeSupportCollapse(
    newlyDestroyed: readonly SpatialFeatureCandidate[],
    frame: RigidBodyWorldFrame,
    alreadyDestroyedKeys: ReadonlySet<string>,
    maxCollapseTargets: number
  ): { readonly candidate: SpatialFeatureCandidate; readonly schedule: CollapseScheduleItem }[] {
    if (newlyDestroyed.length === 0 || maxCollapseTargets <= 0) {
      return [];
    }

    // Compute local ENU bounding zone around the breach, extending upward to catch cantilevered spans.
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    const newlyKeys: string[] = [];
    const newlyKeySet = new Set<string>();

    const m = frame.ecefToEnu;
    const projectEnuHalf = (h: RbVec3): readonly [number, number, number] => [
      Math.max(0.15, Math.abs(m[0]!) * h[0] + Math.abs(m[4]!) * h[1] + Math.abs(m[8]!) * h[2]),
      Math.max(0.15, Math.abs(m[1]!) * h[0] + Math.abs(m[5]!) * h[1] + Math.abs(m[9]!) * h[2]),
      Math.max(0.15, Math.abs(m[2]!) * h[0] + Math.abs(m[6]!) * h[1] + Math.abs(m[10]!) * h[2]),
    ];

    for (let i = 0; i < newlyDestroyed.length; i++) {
      const c = newlyDestroyed[i]!;
      const k = spatialFeatureKey(c.modelId, c.set, c.localId, c.featureId);
      newlyKeys.push(k);
      newlyKeySet.add(k);
      this._tmpPt.x = c.centerEcef[0];
      this._tmpPt.y = c.centerEcef[1];
      this._tmpPt.z = c.centerEcef[2];
      Matrix4.multiplyByPoint(frame.ecefToEnu, this._tmpPt, this._tmpEnu);
      const [ehx, ehy, ehz] = projectEnuHalf(c.halfExtents);
      // Cap oversized envelope extents so one giant slab doesn't wash out the local breach footprint.
      const cxPad = Math.min(ehx, 12);
      const cyPad = Math.min(ehy, 12);
      const czPad = Math.min(ehz, 8);
      minX = Math.min(minX, this._tmpEnu.x - cxPad);
      minY = Math.min(minY, this._tmpEnu.y - cyPad);
      minZ = Math.min(minZ, this._tmpEnu.z - czPad);
      maxX = Math.max(maxX, this._tmpEnu.x + cxPad);
      maxY = Math.max(maxY, this._tmpEnu.y + cyPad);
      maxZ = Math.max(maxZ, this._tmpEnu.z + czPad);
    }

    const breachCx = 0.5 * (minX + maxX);
    const breachCy = 0.5 * (minY + maxY);
    const breachRadiusXY = Math.max(8, 0.5 * Math.hypot(maxX - minX, maxY - minY));
    const padXY = 10;
    const padDown = 8;
    const padUp = 26;
    const boxMinX = minX - padXY;
    const boxMaxX = maxX + padXY;
    const boxMinY = minY - padXY;
    const boxMaxY = maxY + padXY;
    const boxMinZ = minZ - padDown;
    const boxMaxZ = maxZ + padUp;

    interface LocalCandidate {
      readonly f: IndexedSpatialFeature;
      readonly ex: number;
      readonly ey: number;
      readonly ez: number;
      readonly ehx: number;
      readonly ehy: number;
      readonly ehz: number;
      readonly isBreached: boolean;
      readonly distToBreach: number;
    }

    const breachLocal: LocalCandidate[] = [];
    const surroundLocal: LocalCandidate[] = [];

    for (const features of this._byModel.values()) {
      for (let i = 0; i < features.length; i++) {
        const f = features[i]!;
        const isBreached = newlyKeySet.has(f.key);
        this._tmpPt.x = f.centerEcef[0];
        this._tmpPt.y = f.centerEcef[1];
        this._tmpPt.z = f.centerEcef[2];
        Matrix4.multiplyByPoint(frame.ecefToEnu, this._tmpPt, this._tmpEnu);
        const ex = this._tmpEnu.x;
        const ey = this._tmpEnu.y;
        const ez = this._tmpEnu.z;
        if (!isBreached) {
          if (ex < boxMinX || ex > boxMaxX || ey < boxMinY || ey > boxMaxY || ez < boxMinZ || ez > boxMaxZ) {
            continue;
          }
        }
        const [ehx, ehy, ehz] = projectEnuHalf(f.halfExtents);
        // Skip mega whole-tower envelope meshes from acting as artificial skyhook anchors.
        if (!isBreached && Math.max(ehx, ehy, ehz) > 26) {
          continue;
        }
        const item: LocalCandidate = {
          f,
          ex,
          ey,
          ez,
          ehx,
          ehy,
          ehz,
          isBreached,
          distToBreach: Math.hypot(ex - breachCx, ey - breachCy, Math.max(0, ez - maxZ) * 0.5),
        };
        if (isBreached) {
          breachLocal.push(item);
        } else {
          surroundLocal.push(item);
        }
      }
    }

    if (breachLocal.length === 0) {
      return [];
    }

    surroundLocal.sort((a, b) => a.distToBreach - b.distToBreach);
    const maxLocalNodes = 600;
    const picked = [
      ...breachLocal,
      ...surroundLocal.slice(0, Math.max(0, maxLocalNodes - breachLocal.length)),
    ];

    const nodes: SupportGraphNodeInput[] = [];
    const featureByKey = new Map<string, IndexedSpatialFeature>();
    const enuByKey = new Map<string, LocalCandidate>();

    for (let i = 0; i < picked.length; i++) {
      const item = picked[i]!;
      const f = item.f;
      const isAlreadyDestroyed = !item.isBreached && alreadyDestroyedKeys.has(f.key);
      const radialXY = Math.hypot(item.ex - breachCx, item.ey - breachCy);
      // Gravity load path anchoring: only surviving foundation members below the breach base, or
      // intact load-bearing columns outside the breach column (below the upper cantilevered span),
      // act as anchored supports. Upper curtain/overhang spans above the breach cannot hang sideways
      // from mid-air neighbors without vertical support below.
      const isGroundAnchored = !item.isBreached && item.ez - item.ehz <= frame.groundOffset + 1.5;
      const isLowerFoundation = !item.isBreached && item.ez - item.ehz <= minZ + 0.5;
      const isOuterColumnAnchor =
        !item.isBreached && radialXY > breachRadiusXY + 3.5 && item.ez <= maxZ + 2.0;

      // For breached nodes, include a compact contact envelope so upper neighbors resting directly
      // above the cavity register as hop-1 dependents.
      const bx = item.isBreached ? Math.min(item.ehx, 10) : item.ehx;
      const by = item.isBreached ? Math.min(item.ehy, 10) : item.ehy;
      const bz = item.isBreached ? Math.min(item.ehz, 6) : item.ehz;

      featureByKey.set(f.key, f);
      enuByKey.set(f.key, item);
      nodes.push({
        key: f.key,
        min: [item.ex - bx, item.ey - by, item.ez - bz],
        max: [item.ex + bx, item.ey + by, item.ez + bz],
        anchored: isGroundAnchored || isLowerFoundation || isOuterColumnAnchor,
        destroyed: isAlreadyDestroyed,
      });
    }

    const graph = new StructuralSupportGraph(nodes, {
      groundZ: frame.groundOffset,
      contactMargin: 0.65,
      cellSize: 6.0,
      delayPerHopMs: 150,
    });
    const rawSchedule = graph.markDestroyedAndFindUnsupported(newlyKeys);
    // Keep only genuinely affected spans causally linked to the breach (hopDepth > 0).
    const schedule: CollapseScheduleItem[] = [];
    const scheduledKeys = new Set<string>();
    for (let i = 0; i < rawSchedule.length; i++) {
      const item = rawSchedule[i]!;
      if (item.hopDepth <= 0) {
        continue;
      }
      const meta = enuByKey.get(item.key);
      if (meta === undefined || meta.ez < minZ - 0.5) {
        continue;
      }
      scheduledKeys.add(item.key);
      schedule.push(item);
      if (schedule.length >= maxCollapseTargets) {
        break;
      }
    }

    // Directed vertical gravity-support propagation (UE Chaos overburden / column-loss strain):
    // In dense multi-thousand-feature buildings where localized damage leaves intact side paths in
    // an undirected graph, surviving spans stacked directly above the breached cavity still lose
    // their downward vertical load path and peel off in hop-ordered cascade waves.
    if (schedule.length < maxCollapseTargets) {
      const n = picked.length;
      const xyPad = 0.75;
      const zGap = 2.5;
      const collapsedHop = new Int32Array(n).fill(-1);
      const isDestroyed = new Uint8Array(n);
      const totalLowerSupport = new Int32Array(n);
      const lostLowerSupport = new Int32Array(n);
      const upperDependents: number[][] = Array.from({ length: n }, () => []);

      for (let i = 0; i < n; i++) {
        const p = picked[i]!;
        if (p.isBreached) {
          isDestroyed[i] = 1;
          collapsedHop[i] = 0;
        } else if (alreadyDestroyedKeys.has(p.f.key) || scheduledKeys.has(p.f.key)) {
          isDestroyed[i] = 1;
          collapsedHop[i] = 0;
        }
      }

      // Build directed downward-support edges (u strictly below v with horizontal footprint overlap).
      for (let i = 0; i < n; i++) {
        const u = picked[i]!;
        const uxHalf = Math.min(u.ehx, 12);
        const uyHalf = Math.min(u.ehy, 12);
        const uzHalf = Math.min(u.ehz, 8);
        const uMinX = u.ex - uxHalf - xyPad;
        const uMaxX = u.ex + uxHalf + xyPad;
        const uMinY = u.ey - uyHalf - xyPad;
        const uMaxY = u.ey + uyHalf + xyPad;
        const uTopZ = u.ez + uzHalf;

        for (let j = 0; j < n; j++) {
          if (i === j) {
            continue;
          }
          const v = picked[j]!;
          if (v.isBreached || v.ez <= u.ez + 0.35) {
            continue;
          }
          const vxHalf = Math.min(v.ehx, 12);
          const vyHalf = Math.min(v.ehy, 12);
          const vzHalf = Math.min(v.ehz, 8);
          const vBotZ = v.ez - vzHalf;
          if (vBotZ > uTopZ + zGap || vBotZ < u.ez - uzHalf - 0.5) {
            continue;
          }
          if (
            uMinX <= v.ex + vxHalf &&
            uMaxX >= v.ex - vxHalf &&
            uMinY <= v.ey + vyHalf &&
            uMaxY >= v.ey - vyHalf
          ) {
            totalLowerSupport[j] = totalLowerSupport[j]! + 1;
            upperDependents[i]!.push(j);
            if (isDestroyed[i] === 1) {
              lostLowerSupport[j] = lostLowerSupport[j]! + 1;
            }
          }
        }
      }

      // Wave-front hop propagation upward from breached supports.
      const waveQueue: number[] = [];
      for (let j = 0; j < n; j++) {
        if (isDestroyed[j] === 1) {
          continue;
        }
        const total = totalLowerSupport[j]!;
        const lost = lostLowerSupport[j]!;
        const p = picked[j]!;
        const inBreachColumn = Math.hypot(p.ex - breachCx, p.ey - breachCy) <= breachRadiusXY + 3.0;
        if (total > 0 && lost > 0 && inBreachColumn && lost * 2 >= total) {
          isDestroyed[j] = 1;
          collapsedHop[j] = 1;
          waveQueue.push(j);
        }
      }

      for (let head = 0; head < waveQueue.length && waveQueue.length < maxCollapseTargets * 3; head++) {
        const cur = waveQueue[head]!;
        const nextHop = collapsedHop[cur]! + 1;
        if (nextHop > 4) {
          continue;
        }
        const deps = upperDependents[cur]!;
        for (let k = 0; k < deps.length; k++) {
          const dep = deps[k]!;
          if (isDestroyed[dep] === 1) {
            continue;
          }
          lostLowerSupport[dep] = lostLowerSupport[dep]! + 1;
          const total = totalLowerSupport[dep]!;
          const lost = lostLowerSupport[dep]!;
          const p = picked[dep]!;
          const inBreachColumn = Math.hypot(p.ex - breachCx, p.ey - breachCy) <= breachRadiusXY + 3.0;
          if (total > 0 && inBreachColumn && lost * 2 >= total) {
            isDestroyed[dep] = 1;
            collapsedHop[dep] = nextHop;
            waveQueue.push(dep);
          }
        }
      }

      waveQueue.sort((a, b) => {
        const dh = collapsedHop[a]! - collapsedHop[b]!;
        if (dh !== 0) {
          return dh;
        }
        return picked[a]!.distToBreach - picked[b]!.distToBreach;
      });

      for (let i = 0; i < waveQueue.length && schedule.length < maxCollapseTargets; i++) {
        const idx = waveQueue[i]!;
        const key = picked[idx]!.f.key;
        if (scheduledKeys.has(key)) {
          continue;
        }
        scheduledKeys.add(key);
        const hop = Math.max(1, collapsedHop[idx]!);
        schedule.push({
          key,
          hopDepth: hop,
          cascadeDelayMs: hop * 160,
        });
      }
    }
    const out: { readonly candidate: SpatialFeatureCandidate; readonly schedule: CollapseScheduleItem }[] =
      [];
    for (let i = 0; i < schedule.length; i++) {
      const item = schedule[i]!;
      const f = featureByKey.get(item.key);
      if (f === undefined) {
        continue;
      }
      out.push({
        schedule: item,
        candidate: {
          modelId: f.modelId,
          ...(f.featureId === undefined ? {} : { featureId: f.featureId }),
          set: f.set,
          localId: f.localId,
          component: f.component,
          geometry: f.geometry,
          translucent: f.translucent,
          centerEcef: f.centerEcef,
          halfExtents: f.halfExtents,
          distance: item.hopDepth,
        },
      });
    }
    return out;
  }

  private _resolveCenterEnu(
    center: RbVec3,
    space: 'ecef' | 'anchorRelative',
    frame: RigidBodyWorldFrame
  ): RbVec3 {
    if (space === 'anchorRelative') {
      return [center[0], center[1], frame.groundOffset + center[2]];
    }
    this._tmpPt.x = center[0];
    this._tmpPt.y = center[1];
    this._tmpPt.z = center[2];
    Matrix4.multiplyByPoint(frame.ecefToEnu, this._tmpPt, this._tmpEnu);
    return [this._tmpEnu.x, this._tmpEnu.y, this._tmpEnu.z];
  }
}
