import { Cartesian3, Matrix4 } from '@cesium/core';
import type { RigidBodyWorldFrame } from '../../../shared/rigidBody/RigidBodyFrame.js';
import type { RigidBodySimulationClient } from './RigidBodySimulationClient.js';

export interface StaticProxyModelInput {
  readonly modelId: number;
  readonly boundsCenterEcef: Cartesian3;
  readonly boundsRadius: number;
}

const MIN_BUILDING_PROXY_RADIUS_METERS = 6.0;
const BOX_TRIANGLES = new Uint32Array([
  // -Z bottom
  0, 2, 1, 0, 3, 2,
  // +Z top
  4, 5, 6, 4, 6, 7,
  // -Y south
  0, 1, 5, 0, 5, 4,
  // +Y north
  2, 3, 7, 2, 7, 6,
  // +X east
  1, 2, 6, 1, 6, 5,
  // -X west
  3, 0, 4, 3, 4, 7,
]);

export interface StaticProxyAabb {
  readonly modelId: number;
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly restitution: number;
  readonly friction: number;
}

/**
 * Compute an inset axis-aligned building core proxy bounding box in shared ENU simulation space.
 * Shared by both the GPU Compute physics solver (direct AABB collision) and Rapier3D WASM trimesh proxies.
 */
export function computeInsetCoreProxyAabb(
  frame: RigidBodyWorldFrame,
  boundsCenterEcef: Cartesian3,
  boundsRadius: number,
  modelId = 0,
  insetRatio = 0.24,
  maxCoreHalfXY = 14.0
): StaticProxyAabb | undefined {
  if (!Number.isFinite(boundsRadius) || boundsRadius < MIN_BUILDING_PROXY_RADIUS_METERS) {
    return undefined;
  }

  const centerSim = Matrix4.multiplyByPoint(frame.ecefToEnu, boundsCenterEcef, new Cartesian3());
  // Keep proxy strictly inside the structural core so exterior facade fractures never spawn inside it,
  // and cap vertical span so stacked vertical building sections do not create overlapping proxies.
  const halfXY = Math.min(maxCoreHalfXY, boundsRadius * insetRatio);
  const halfZ = boundsRadius * 0.42;
  if (halfXY < 2.0 || halfZ < 2.0) {
    return undefined;
  }

  const minX = centerSim.x - halfXY;
  const maxX = centerSim.x + halfXY;
  const minY = centerSim.y - halfXY;
  const maxY = centerSim.y + halfXY;
  const minZ = Math.max(frame.groundOffset, centerSim.z - halfZ);
  const maxZ = centerSim.z + halfZ;
  if (maxZ - minZ < 2.0) {
    return undefined;
  }

  return {
    modelId,
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    restitution: 0.22,
    friction: 0.7,
  };
}

/**
 * Build a lightweight 8-vertex, 12-triangle axis-aligned building core proxy mesh in shared ENU
 * simulation space. The proxy is inset strictly inside the outer facade (`insetRatio`, `minInsetMeters`)
 * so freshly fractured exterior facade pieces never spawn interpenetrating the proxy while inward-flying
 * or tumbling shards collide cleanly against the building core / podium.
 */
export function buildInsetCoreProxyTrimesh(
  frame: RigidBodyWorldFrame,
  boundsCenterEcef: Cartesian3,
  boundsRadius: number,
  insetRatio = 0.24,
  maxCoreHalfXY = 14.0
): { readonly vertices: Float32Array<ArrayBuffer>; readonly indices: Uint32Array<ArrayBuffer> } | undefined {
  const aabb = computeInsetCoreProxyAabb(frame, boundsCenterEcef, boundsRadius, 0, insetRatio, maxCoreHalfXY);
  if (aabb === undefined) {
    return undefined;
  }
  const [minX, minY, minZ] = aabb.min;
  const [maxX, maxY, maxZ] = aabb.max;

  const vertices = new Float32Array(new ArrayBuffer(8 * 3 * 4));
  vertices.set([
    minX,
    minY,
    minZ,
    maxX,
    minY,
    minZ,
    maxX,
    maxY,
    minZ,
    minX,
    maxY,
    minZ,
    minX,
    minY,
    maxZ,
    maxX,
    minY,
    maxZ,
    maxX,
    maxY,
    maxZ,
    minX,
    maxY,
    maxZ,
  ]);
  const indices = new Uint32Array(new ArrayBuffer(BOX_TRIANGLES.byteLength));
  indices.set(BOX_TRIANGLES);
  return { vertices, indices };
}

/**
 * Synchronizes lightweight static building core proxy meshes into the active Rapier3D WASM world.
 */
export class StaticColliderSync {
  private readonly _registeredKeys = new Set<number>();

  get count(): number {
    return this._registeredKeys.size;
  }

  syncModels(
    client: RigidBodySimulationClient,
    frame: RigidBodyWorldFrame,
    models: readonly StaticProxyModelInput[]
  ): number {
    const liveKeys = new Set<number>();
    let added = 0;

    for (let i = 0; i < models.length; i++) {
      const m = models[i]!;
      liveKeys.add(m.modelId);
      if (this._registeredKeys.has(m.modelId)) {
        continue;
      }
      const mesh = buildInsetCoreProxyTrimesh(frame, m.boundsCenterEcef, m.boundsRadius);
      if (mesh === undefined) {
        continue;
      }
      if (client.addStaticTrimesh(m.modelId, mesh.vertices, mesh.indices, 0.22, 0.7)) {
        this._registeredKeys.add(m.modelId);
        added++;
      }
    }

    for (const key of Array.from(this._registeredKeys)) {
      if (!liveKeys.has(key)) {
        client.removeStatic(key);
        this._registeredKeys.delete(key);
      }
    }
    return added;
  }

  removeModel(client: RigidBodySimulationClient, modelId: number): void {
    if (this._registeredKeys.delete(modelId)) {
      client.removeStatic(modelId);
    }
  }

  reset(): void {
    this._registeredKeys.clear();
  }
}
