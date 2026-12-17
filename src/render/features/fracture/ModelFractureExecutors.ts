import { Cartesian3, Matrix4 } from '@cesium/core';
import type { NormalizedModelStyleTarget } from '../../../shared/protocol/ModelStyleProtocol.js';
import type {
  FeatureFractureResult,
  NormalizedFeatureFractureOptions,
} from '../../../shared/protocol/FeatureFractureProtocol.js';
import {
  buildResolvedSliceMaterialParams,
  type DestructionMaterialSnapshot,
  type DestructionMaterialStore,
  type ResolvedSliceMaterialParams,
} from '../../../shared/destruction/DestructionMaterialProtocol.js';
import type { ScenePickResult } from '../../../shared/data/ScenePick.js';
import type {
  DestructionCommitController,
  DestructionCommitToken,
} from '../../pipeline/DestructionCommit.js';
import type { PreparedNaniteDestructionMask } from '../virtualGeometry/unified/NaniteStyleController.js';
import type { ResourceClient } from '../../resources/ResourceClient.js';
import type { NaniteUnifiedRuntime } from '../virtualGeometry/unified/NaniteUnifiedRuntime.js';
import type { GltfStyleController } from '../model/GltfStyleController.js';
import type { ModelInstance } from '../model/ModelCollectionTypes.js';
import type {
  FeatureFractureRuntime,
  FractureMountDescriptor,
  MountedFracture,
} from './FeatureFractureRuntime.js';
import {
  computeFractureGroundFrame,
  deriveFractureInteriorColor,
  extractGltfDrawFeatureMesh,
  rotateVecByInvQuat,
  transformRayAndImpactToLocal,
} from './ModelFractureHelpers.js';

export interface FractureExecutorContext {
  readonly resources: ResourceClient;
  readonly instances: ReadonlyMap<number, ModelInstance>;
  readonly unified: NaniteUnifiedRuntime | undefined;
  readonly gltfStyles: GltfStyleController;
  readonly fractureRuntime: FeatureFractureRuntime;
  readonly materialStore: DestructionMaterialStore;
  readonly destructionCommit: DestructionCommitController;
  ensureGlassOit(withUnifiedGlass: boolean): Promise<void>;
  enqueueFracture(
    token: DestructionCommitToken,
    desc: FractureMountDescriptor,
    prepared?: PreparedNaniteDestructionMask,
    expectedParentFractureId?: number
  ): Promise<MountedFracture | null>;
}

/** Secondary fracture on an already flying or settled shard. */
export async function fractureSecondaryShard(
  ctx: FractureExecutorContext,
  hit: ScenePickResult,
  ray: { readonly origin: Cartesian3; readonly direction: Cartesian3 } | undefined,
  options: NormalizedFeatureFractureOptions
): Promise<FeatureFractureResult | null> {
  const pieceId = hit.pieceId;
  if (pieceId === undefined || !options.allowSecondaryFracture) {
    return null;
  }
  const key = `fracture:${pieceId}`;
  const source = ctx.fractureRuntime.getPieceSecondarySource(pieceId);
  if (source === undefined || source.fractureLevel >= options.maxFractureLevel) {
    return null;
  }
  if (
    source.modelId !== hit.modelId ||
    (hit.fractureId !== undefined && source.fractureId !== hit.fractureId)
  ) {
    return null;
  }

  const token = ctx.destructionCommit.beginToken(hit.modelId, key);
  if (token === undefined) {
    return null;
  }

  try {
    const parentPose = await ctx.fractureRuntime.readPieceGpuPose(pieceId);
    if (!ctx.destructionCommit.isTokenValid(token)) {
      return null;
    }

    const invWorld = Matrix4.inverse(source.worldMatrix, new Matrix4());
    let rayOriginLocal: readonly [number, number, number] | undefined;
    let rayDirLocal: readonly [number, number, number] | undefined;
    if (ray !== undefined) {
      const oParent = Matrix4.multiplyByPoint(invWorld, ray.origin, new Cartesian3());
      const dParent = Matrix4.multiplyByPointAsVector(invWorld, ray.direction, new Cartesian3());
      Cartesian3.normalize(dParent, dParent);
      rayOriginLocal = rotateVecByInvQuat(parentPose.quat, [
        oParent.x - parentPose.pos[0],
        oParent.y - parentPose.pos[1],
        oParent.z - parentPose.pos[2],
      ]);
      rayDirLocal = rotateVecByInvQuat(parentPose.quat, [dParent.x, dParent.y, dParent.z]);
    }

    let subResolvedParams: ResolvedSliceMaterialParams;
    let subSnap: DestructionMaterialSnapshot | undefined;
    if (options.material === 'auto' && source.resolvedMaterial !== undefined) {
      subResolvedParams = { ...source.resolvedMaterial, parentMassTons: source.mass };
    } else {
      subSnap = ctx.materialStore.resolve({
        explicitMaterial: options.material === 'auto' ? source.material : options.material,
        modelId: source.modelId,
        ...(source.component === undefined ? {} : { component: source.component }),
        ...(source.featureId === undefined ? {} : { featureId: source.featureId }),
        translucent: source.translucent,
        exteriorColor: source.exteriorColor,
      });
      if (subSnap === undefined) {
        return null;
      }
      subResolvedParams = buildResolvedSliceMaterialParams(subSnap, source.mass);
    }
    const resolvedSubMaterial = subResolvedParams.id;
    const subOptions: NormalizedFeatureFractureOptions = {
      ...options,
      material: resolvedSubMaterial,
      resolvedMaterial: subResolvedParams,
      pieceCount: Math.max(4, Math.min(16, Math.round(options.pieceCount * 0.5))),
      ...(options.fractureDensity === undefined
        ? {}
        : { fractureDensity: Math.max(0.08, Math.min(0.55, options.fractureDensity * 0.55)) }),
    };
    const streamRes = await ctx.resources.requestNativeStream({
      action: 'fractureRawMesh',
      positions: new Float32Array(source.localPositions),
      indices: new Uint32Array(source.localIndices),
      translucent: source.translucent,
      ...(rayOriginLocal === undefined ? {} : { rayOriginLocal }),
      ...(rayDirLocal === undefined ? {} : { rayDirLocal }),
      options: subOptions,
    }).promise;
    if (
      !ctx.destructionCommit.isTokenValid(token) ||
      streamRes.kind !== 'fracturePackage' ||
      streamRes.package.pieceCount === 0
    ) {
      return null;
    }
    const pkg = streamRes.package;
    if (source.translucent) {
      await ctx.ensureGlassOit(false);
      if (!ctx.destructionCommit.isTokenValid(token)) {
        return null;
      }
    }

    const mounted = await ctx.enqueueFracture(
      token,
      {
        modelId: source.modelId,
        hitKind: 'fracture',
        featureId: source.featureId,
        sourceMesh: source.sourceMesh,
        sourcePrimitive: source.sourcePrimitive,
        component: source.component,
        geometry: source.geometry,
        fractureLevel: source.fractureLevel + 1,
        parentPieceGlobalIndex: pieceId,
        translucent: source.translucent,
        material: resolvedSubMaterial,
        resolvedMaterial: subResolvedParams,
        allowSecondaryFracture: options.allowSecondaryFracture && subResolvedParams.allowSecondaryFracture,
        exteriorColor: source.exteriorColor,
        interiorColor:
          resolvedSubMaterial === source.material
            ? source.interiorColor
            : deriveFractureInteriorColor(
                source.exteriorColor,
                source.translucent,
                resolvedSubMaterial,
                options.interiorColor,
                subResolvedParams.fallbackInteriorRgba
              ),
        worldMatrix: source.worldMatrix,
        upLocal: source.upLocal,
        groundLevelLocal: source.groundLevelLocal,
        gravity: options.gravity,
        parentPose,
        pkg,
      },
      undefined,
      source.fractureId
    );

    if (mounted === null || !ctx.destructionCommit.isTokenValid(token)) {
      return null;
    }

    return {
      fractureId: mounted.fractureId,
      modelId: source.modelId,
      pieceCount: mounted.pieceCount,
      triangleCount: mounted.triangleCount,
      pattern: pkg.pattern,
      material: resolvedSubMaterial,
      fractureLevel: source.fractureLevel + 1,
      translucent: source.translucent,
      hitKind: 'fracture',
      ...(source.featureId === undefined ? {} : { featureId: source.featureId }),
      ...(source.sourceMesh === undefined ? {} : { sourceMesh: source.sourceMesh }),
      ...(source.sourcePrimitive === undefined ? {} : { sourcePrimitive: source.sourcePrimitive }),
      parentPieceId: pieceId,
      extractMs: pkg.extractMs,
      fractureMs: pkg.fractureMs,
    };
  } catch (error) {
    if (!ctx.destructionCommit.isTokenValid(token)) {
      return null;
    }
    throw error;
  } finally {
    ctx.destructionCommit.releaseToken(token);
  }
}

/** Unified MZTT Nanite feature fracture. */
export async function fractureMzttTarget(
  ctx: FractureExecutorContext,
  hit: ScenePickResult,
  ray: { readonly origin: Cartesian3; readonly direction: Cartesian3 } | undefined,
  options: NormalizedFeatureFractureOptions,
  resolvedMzft?: { readonly set: number; readonly localId: number }
): Promise<FeatureFractureResult | null> {
  const tileCtx = ctx.unified?.getFractureTileContext(hit.modelId);
  if (tileCtx === undefined) {
    return null;
  }
  const compIdx = hit.component ?? 0;
  const comp = tileCtx.components[compIdx];
  if (comp === undefined) {
    return null;
  }
  const key = `mztt:${hit.modelId}:${hit.featureId !== undefined ? String(hit.featureId) : `c${compIdx}`}`;
  const token = ctx.destructionCommit.beginToken(hit.modelId, key);
  if (token === undefined) {
    return null;
  }

  try {
    let mzftSet = resolvedMzft?.set ?? 0;
    let mzftLocalId = resolvedMzft?.localId ?? 0;
    let hiddenTarget: NormalizedModelStyleTarget;

    if (tileCtx.featureDescriptor !== undefined && hit.featureId !== undefined) {
      if (resolvedMzft === undefined) {
        const targetRes = await ctx.resources.requestNativeStream({
          action: 'resolveFeatureTargets',
          ...tileCtx.featureDescriptor,
          queries: [{ kind: 'feature', featureId: hit.featureId }],
        }).promise;

        if (!ctx.destructionCommit.isTokenValid(token) || targetRes.kind !== 'featureTargets') {
          return null;
        }

        const m = targetRes.results[0]?.matches[0];
        if (m === undefined) {
          return null;
        }

        mzftSet = m.set;
        mzftLocalId = m.localId;
      }
      hiddenTarget = { kind: 'feature', modelId: hit.modelId, featureId: hit.featureId };
    } else if (tileCtx.featureDescriptor !== undefined && hit.sourcePrimitive !== undefined) {
      if (resolvedMzft === undefined) {
        const targetRes = await ctx.resources.requestNativeStream({
          action: 'resolveFeatureTargets',
          ...tileCtx.featureDescriptor,
          queries: [
            {
              kind: 'primitive',
              sourcePrimitive: hit.sourcePrimitive,
              ...(hit.sourceMesh === undefined ? {} : { sourceMesh: hit.sourceMesh }),
            },
          ],
        }).promise;

        if (!ctx.destructionCommit.isTokenValid(token) || targetRes.kind !== 'featureTargets') {
          return null;
        }

        const m = targetRes.results[0]?.matches[0];
        if (m === undefined) {
          return null;
        }

        mzftSet = m.set;
        mzftLocalId = m.localId;
      }
      hiddenTarget = {
        kind: 'primitive',
        modelId: hit.modelId,
        sourcePrimitive: hit.sourcePrimitive,
        ...(hit.sourceMesh === undefined ? {} : { sourceMesh: hit.sourceMesh }),
      };
    } else {
      hiddenTarget = { kind: 'component', modelId: hit.modelId, component: compIdx };
    }

    const worldMatrix = comp.matrix;
    const { rayOriginLocal, rayDirLocal, impactLocal, impactNormalLocal } = transformRayAndImpactToLocal(
      worldMatrix,
      ray,
      options
    );
    const { upLocal, groundLevelLocal } = computeFractureGroundFrame(
      worldMatrix,
      ctx.instances.get(hit.modelId)?.bounds,
      ctx.instances.size
    );

    const extColor: readonly [number, number, number, number] = [
      comp.color[0] ?? 0.78,
      comp.color[1] ?? 0.78,
      comp.color[2] ?? 0.8,
      comp.color[3] ?? 1.0,
    ];
    const matSnap = ctx.materialStore.resolve({
      explicitMaterial: options.material,
      modelId: hit.modelId,
      component: compIdx,
      ...(hit.featureId === undefined ? {} : { featureId: hit.featureId }),
      translucent: comp.blend,
      exteriorColor: extColor,
    });
    if (matSnap === undefined) {
      return null;
    }
    const resolvedMaterial = matSnap.id;
    const resolvedSliceMat = buildResolvedSliceMaterialParams(matSnap);
    const mzttOptions: NormalizedFeatureFractureOptions = {
      ...options,
      material: resolvedMaterial,
      resolvedMaterial: resolvedSliceMat,
    };

    const streamRes = await ctx.resources.requestNativeStream({
      action: 'fractureMzttFeature',
      tileUrl: tileCtx.tileUrl,
      ...(tileCtx.featureDescriptor === undefined ? {} : { feature: tileCtx.featureDescriptor }),
      ...(tileCtx.catalog === undefined ? {} : { catalog: tileCtx.catalog }),
      geometry: hit.geometry ?? comp.geometry,
      set: mzftSet,
      localId: mzftLocalId,
      ...(hit.page === undefined ? {} : { hintPage: hit.page }),
      ...(hit.cluster === undefined ? {} : { hintCluster: hit.cluster }),
      translucent: comp.blend,
      ...(rayOriginLocal === undefined ? {} : { rayOriginLocal }),
      ...(rayDirLocal === undefined ? {} : { rayDirLocal }),
      ...(impactLocal === undefined ? {} : { impactLocal }),
      ...(impactNormalLocal === undefined ? {} : { impactNormalLocal }),
      options: mzttOptions,
    }).promise;

    if (
      !ctx.destructionCommit.isTokenValid(token) ||
      streamRes.kind !== 'fracturePackage' ||
      streamRes.package.pieceCount === 0
    ) {
      return null;
    }
    const pkg = streamRes.package;
    const intColor = deriveFractureInteriorColor(
      extColor,
      comp.blend,
      resolvedMaterial,
      options.interiorColor,
      resolvedSliceMat.fallbackInteriorRgba
    );

    if (comp.blend) {
      await ctx.ensureGlassOit(false);
      if (!ctx.destructionCommit.isTokenValid(token)) {
        return null;
      }
    }

    const runtime = ctx.unified;
    if (runtime === undefined) {
      return null;
    }

    const prepared = await runtime.prepareDestructionMasks(hit.modelId, [hiddenTarget]);

    if (!ctx.destructionCommit.isTokenValid(token) || prepared === undefined) {
      if (prepared !== undefined) {
        runtime.releasePreparedDestructionMasks(prepared);
      }
      return null;
    }

    const mounted = await ctx.enqueueFracture(
      token,
      {
        modelId: hit.modelId,
        hitKind: 'mztt',
        hiddenTarget,
        featureId: hit.featureId,
        sourceMesh: hit.sourceMesh,
        sourcePrimitive: hit.sourcePrimitive,
        component: compIdx,
        geometry: hit.geometry ?? comp.geometry,
        fractureLevel: 1,
        translucent: comp.blend,
        material: resolvedMaterial,
        resolvedMaterial: resolvedSliceMat,
        allowSecondaryFracture: options.allowSecondaryFracture && resolvedSliceMat.allowSecondaryFracture,
        exteriorColor: extColor,
        interiorColor: intColor,
        worldMatrix,
        upLocal,
        groundLevelLocal,
        gravity: options.gravity,
        pkg,
      },
      prepared
    );

    if (mounted === null || !ctx.destructionCommit.isTokenValid(token)) {
      return null;
    }

    const impactEcef = Matrix4.multiplyByPoint(
      worldMatrix,
      new Cartesian3(pkg.impactLocal[0], pkg.impactLocal[1], pkg.impactLocal[2]),
      new Cartesian3()
    );
    return {
      fractureId: mounted.fractureId,
      modelId: hit.modelId,
      pieceCount: mounted.pieceCount,
      triangleCount: mounted.triangleCount,
      pattern: pkg.pattern,
      material: resolvedMaterial,
      fractureLevel: 1,
      translucent: comp.blend,
      hitKind: 'mztt',
      ...(hit.featureId === undefined ? {} : { featureId: hit.featureId }),
      ...(hit.sourceMesh === undefined ? {} : { sourceMesh: hit.sourceMesh }),
      ...(hit.sourcePrimitive === undefined ? {} : { sourcePrimitive: hit.sourcePrimitive }),
      impactPoint: [impactEcef.x, impactEcef.y, impactEcef.z],
      extractMs: pkg.extractMs,
      fractureMs: pkg.fractureMs,
    };
  } catch (error) {
    if (!ctx.destructionCommit.isTokenValid(token)) {
      return null;
    }
    throw error;
  } finally {
    ctx.destructionCommit.releaseToken(token);
  }
}

/** Static glTF primitive / feature fracture. */
export async function fractureGltfTarget(
  ctx: FractureExecutorContext,
  hit: ScenePickResult,
  ray: { readonly origin: Cartesian3; readonly direction: Cartesian3 } | undefined,
  options: NormalizedFeatureFractureOptions
): Promise<FeatureFractureResult | null> {
  const entry = ctx.instances.get(hit.modelId);
  if (entry === undefined || entry.status !== 'ready' || entry.draws.length === 0) {
    return null;
  }
  const draw =
    entry.draws.find(
      (d) =>
        (hit.sourcePrimitive === undefined ||
          (d.data.sourcePrimitive ?? d.data.geometry) === hit.sourcePrimitive) &&
        (hit.sourceMesh === undefined || d.data.sourceMesh === hit.sourceMesh)
    ) ?? entry.draws[0]!;
  if (draw.geometry.cpuPositions === undefined || draw.geometry.cpuIndices === undefined) {
    return null;
  }
  const key = `gltf:${hit.modelId}:${hit.featureId !== undefined ? String(hit.featureId) : `p${draw.data.sourcePrimitive ?? draw.data.geometry}`}`;
  const token = ctx.destructionCommit.beginToken(hit.modelId, key);

  if (token === undefined) {
    return null;
  }

  try {
    if (hit.featureId !== undefined && draw.geometry.featureIds === undefined) {
      return null;
    }

    const extracted = extractGltfDrawFeatureMesh(
      draw.geometry.cpuPositions,
      draw.geometry.cpuIndices,
      draw.geometry.featureIds,
      hit.featureId
    );
    if (extracted.indices.length === 0) {
      return null;
    }
    const extColor: readonly [number, number, number, number] = draw.styledBaseRgba ?? [
      draw.values.color[0] ?? 0.85,
      draw.values.color[1] ?? 0.85,
      draw.values.color[2] ?? 0.85,
      draw.values.color[3] ?? 1.0,
    ];
    const translucent = Boolean(draw.styleTranslucent || extColor[3] < 0.99);
    const gltfMatSnap = ctx.materialStore.resolve({
      explicitMaterial: options.material,
      modelId: hit.modelId,
      ...(hit.featureId === undefined ? {} : { featureId: hit.featureId }),
      translucent,
      exteriorColor: extColor,
    });
    if (gltfMatSnap === undefined) {
      return null;
    }
    const resolvedMaterial = gltfMatSnap.id;
    const gltfSliceMat = buildResolvedSliceMaterialParams(gltfMatSnap);
    const gltfOptions: NormalizedFeatureFractureOptions = {
      ...options,
      material: resolvedMaterial,
      resolvedMaterial: gltfSliceMat,
    };
    const intColor = deriveFractureInteriorColor(
      extColor,
      translucent,
      resolvedMaterial,
      options.interiorColor,
      gltfSliceMat.fallbackInteriorRgba
    );

    const { rayOriginLocal, rayDirLocal, impactLocal, impactNormalLocal } = transformRayAndImpactToLocal(
      draw.world,
      ray,
      options
    );
    const { upLocal, groundLevelLocal } = computeFractureGroundFrame(
      draw.world,
      entry.bounds,
      ctx.instances.size
    );

    const streamRes = await ctx.resources.requestNativeStream({
      action: 'fractureRawMesh',
      positions: extracted.positions,
      indices: extracted.indices,
      translucent,
      ...(rayOriginLocal === undefined ? {} : { rayOriginLocal }),
      ...(rayDirLocal === undefined ? {} : { rayDirLocal }),
      ...(impactLocal === undefined ? {} : { impactLocal }),
      ...(impactNormalLocal === undefined ? {} : { impactNormalLocal }),
      options: gltfOptions,
    }).promise;

    if (
      !ctx.destructionCommit.isTokenValid(token) ||
      streamRes.kind !== 'fracturePackage' ||
      streamRes.package.pieceCount === 0
    ) {
      return null;
    }
    const pkg = streamRes.package;
    const hiddenTarget: NormalizedModelStyleTarget =
      hit.featureId !== undefined
        ? {
            kind: 'feature',
            modelId: hit.modelId,
            featureId: hit.featureId,
            sourcePrimitive: draw.data.sourcePrimitive ?? draw.data.geometry,
          }
        : {
            kind: 'primitive',
            modelId: hit.modelId,
            sourcePrimitive: draw.data.sourcePrimitive ?? draw.data.geometry,
            ...(draw.data.sourceMesh === undefined ? {} : { sourceMesh: draw.data.sourceMesh }),
            ...(draw.data.sourceNode === undefined ? {} : { sourceNode: draw.data.sourceNode }),
          };

    if (translucent) {
      await ctx.ensureGlassOit(false);
      if (!ctx.destructionCommit.isTokenValid(token)) {
        return null;
      }
    }

    ctx.gltfStyles.prepareDestructionDraws(hit.modelId, entry.draws);

    const mounted = await ctx.enqueueFracture(token, {
      modelId: hit.modelId,
      hitKind: 'gltf',
      hiddenTarget,
      featureId: hit.featureId,
      sourceMesh: draw.data.sourceMesh,
      sourcePrimitive: draw.data.sourcePrimitive ?? draw.data.geometry,
      fractureLevel: 1,
      translucent,
      material: resolvedMaterial,
      resolvedMaterial: gltfSliceMat,
      allowSecondaryFracture: options.allowSecondaryFracture && gltfSliceMat.allowSecondaryFracture,
      exteriorColor: extColor,
      interiorColor: intColor,
      worldMatrix: draw.world,
      upLocal,
      groundLevelLocal,
      gravity: options.gravity,
      pkg,
    });

    if (mounted === null || !ctx.destructionCommit.isTokenValid(token)) {
      return null;
    }

    const impactEcef = Matrix4.multiplyByPoint(
      draw.world,
      new Cartesian3(pkg.impactLocal[0], pkg.impactLocal[1], pkg.impactLocal[2]),
      new Cartesian3()
    );
    return {
      fractureId: mounted.fractureId,
      modelId: hit.modelId,
      pieceCount: mounted.pieceCount,
      triangleCount: mounted.triangleCount,
      pattern: pkg.pattern,
      material: resolvedMaterial,
      fractureLevel: 1,
      translucent,
      hitKind: 'gltf',
      ...(hit.featureId === undefined ? {} : { featureId: hit.featureId }),
      ...(draw.data.sourceMesh === undefined ? {} : { sourceMesh: draw.data.sourceMesh }),
      sourcePrimitive: draw.data.sourcePrimitive ?? draw.data.geometry,
      impactPoint: [impactEcef.x, impactEcef.y, impactEcef.z],
      extractMs: pkg.extractMs,
      fractureMs: pkg.fractureMs,
    };
  } catch (error) {
    if (!ctx.destructionCommit.isTokenValid(token)) {
      return null;
    }
    throw error;
  } finally {
    ctx.destructionCommit.releaseToken(token);
  }
}
