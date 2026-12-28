import { BoundingSphere, Cartesian3, Matrix4 } from '@cesium/core';
import type { CacheBinding } from '../../../resources/CacheByteClient.js';
import type { ResourceClient } from '../../../resources/ResourceClient.js';
import type { ScenePickResult } from '../../../../shared/data/ScenePick.js';
import type { DecodedFeatureBounds, FeatureDescriptor } from '../../../../shared/nanite/NativeStream.js';
import type {
  NanitePbrModelDescriptor,
  NanitePbrTextureManifest,
} from '../../../../shared/nanite/NanitePbrMaterial.js';
import type {
  MznManifest,
  MznMaterialManifestEntry,
  MznPrepackedPage,
  ParsedMznRoot,
} from '../../../../shared/nanite/MznFormat.js';
import type { NaniteFeatureTransformPass } from './NaniteFeatureTransformPass.js';
import type { HlodCellRegistration, NaniteHlodController } from './NaniteHlodController.js';
import type { NanitePagePool, ResidentPageHandle } from './NanitePagePool.js';
import type {
  NaniteInstanceHandle,
  NaniteResourceHandle,
  NaniteSceneTable,
} from './NaniteSceneTable.js';
import type {
  NaniteStyleController,
  StyleMutationOutcome,
  StyleResidentPageInfo,
} from './NaniteStyleController.js';
import type { NaniteVisibilityPass } from './NaniteVisibilityPass.js';
import type { BuiltNanitePbrModel } from './textures/NanitePbrMeshBuilder.js';
import type { NanitePbrMaterialHandle, NaniteTextureBank } from './textures/NaniteTextureBank.js';
import type { MznMeshStreamHandle, MznPageStreamer } from './streaming/MznPageStreamer.js';

export interface NaniteComponentMetadata {
  readonly geometry: number;
  readonly matrix: Matrix4;
  readonly doubleSided: boolean;
  readonly blend: boolean;
  readonly color: readonly [number, number, number, number];
}

export interface NaniteTrianglePick {
  readonly component: number;
  readonly page: number;
  readonly cluster: number;
  readonly triangle: number;
  readonly vertex: number;
}

export type ResolveNanitePick = (hit: NaniteTrianglePick) => Promise<ScenePickResult>;

export interface UnifiedMountPbrModelOptions {
  readonly modelId: number;
  readonly model: BuiltNanitePbrModel;
  readonly baseMatrix: Matrix4;
  readonly descriptor: NanitePbrModelDescriptor;
  readonly manifest?: NanitePbrTextureManifest;
  readonly cacheBinding?: CacheBinding;
  readonly visible: boolean;
}

export interface UnifiedMountMznModelOptions {
  readonly modelId: number;
  readonly assetId: string;
  readonly manifestUrl: string;
  readonly mznManifest: MznManifest;
  readonly parsedRoot: ParsedMznRoot;
  readonly rootPages: readonly MznPrepackedPage[];
  readonly baseMatrix: Matrix4;
  readonly descriptor: NanitePbrModelDescriptor;
  readonly manifest?: NanitePbrTextureManifest;
  readonly cacheBinding?: CacheBinding;
  readonly visible: boolean;
}

export interface MountedMznModelContext {
  readonly modelId: number;
  readonly assetId: string;
  readonly manifestUrl: string;
  readonly featureDescriptor: FeatureDescriptor | undefined;
  readonly components: readonly NaniteComponentMetadata[];
}

export interface MountedNanitePbrModel {
  readonly modelId: number;
  readonly bounds: BoundingSphere;
  readonly hasGlass: boolean;
  readonly primitiveCount: number;
  readonly clusterCount: number;
  readonly triangleCount: number;
  setVisible(visible: boolean): void;
  destroy(): void;
}

export interface InternalMountedPbrModel extends MountedNanitePbrModel {
  readonly resources: NaniteResourceHandle[];
  readonly instances: NaniteInstanceHandle[];
  readonly pages: ResidentPageHandle[];
  readonly materials: NanitePbrMaterialHandle[];
  readonly glassInstanceCount: number;
  destroyed: boolean;
}

export interface NaniteModelMountHost {
  readonly pool: NanitePagePool;
  readonly scene: NaniteSceneTable;
  readonly vis: NaniteVisibilityPass;
  readonly textureBank: NaniteTextureBank;
  readonly styles: NaniteStyleController;
  readonly hlod: NaniteHlodController;
  readonly resources: ResourceClient;
  readonly mznStreamer: MznPageStreamer;
  readonly pbrModels: Set<InternalMountedPbrModel>;
  readonly mznModels: Map<number, MountedMznModelContext>;
  readonly instanceMeta: Map<number, { readonly component: number; readonly resolve: ResolveNanitePick }>;
  isClosed(): boolean;
  recordPickSlots(pageIndex: number, clusterSlots: Uint32Array): void;
  clearPickSlots(clusterSlots: Uint32Array): void;
  adjustVisibleGlassCount(delta: number): void;
  markReselectAndFeedback(): void;
  getTransformPass(): NaniteFeatureTransformPass | undefined;
  isExplodeOrCustomProgramActive(): boolean;
  applyStyleMutationOutcome(outcome: StyleMutationOutcome): void;
}

interface NormalizedMaterialRegSource {
  readonly matIndex: number;
  readonly name: string;
  readonly baseColorFactor: readonly [number, number, number, number];
  readonly roughnessFactor: number;
  readonly metallicFactor: number;
  readonly doubleSided: boolean;
  readonly alphaMask: boolean;
  readonly alphaCutoff: number;
  readonly texCoord: number;
  readonly albedoTexCoord: number;
  readonly armTexCoord: number;
  readonly normalTexCoord: number;
  readonly fallbackAlbedoUri?: string | undefined;
  readonly fallbackArmUri?: string | undefined;
  readonly fallbackNormalUri?: string | undefined;
}

/**
 * Shared opaque material registration and PBR/Masked/NTC/SVT pipeline warmup used by both
 * inline clusterized PBR models and streaming MZN v1 models.
 */
async function registerNaniteModelMaterials(
  host: NaniteModelMountHost,
  entries: readonly NormalizedMaterialRegSource[],
  descriptor: NanitePbrModelDescriptor,
  manifest: NanitePbrTextureManifest | undefined,
  cacheBinding: CacheBinding | undefined,
  matHandlesByIndex: Map<number, NanitePbrMaterialHandle>,
  registeredMaterials: NanitePbrMaterialHandle[],
  destroyedErrorMessage: string
): Promise<void> {
  const manifestByName = new Map((manifest?.materials ?? []).map((m) => [m.materialName, m] as const));
  const hasAlphaMask = entries.some((e) => e.alphaMask);
  const pbrPipelinePromise =
    entries.length > 0 ? host.vis.ensurePbrResolvePipelines() : Promise.resolve();
  const maskedRasterPipelinePromise = hasAlphaMask
    ? host.vis.ensureMaskedVisRasterPipelines()
    : Promise.resolve();
  const ntcPipelinePromise =
    descriptor.ntcMode === 'sample' ? host.vis.ensureNtcResolvePipelines() : Promise.resolve();
  const svtPoolFormat: 'bc7-bc5' | 'rgba8' =
    descriptor.ntcMode === 'decode' || descriptor.preferCompressedTextures === false ? 'rgba8' : 'bc7-bc5';
  const svtTailDim = descriptor.svtTailDimension;
  const svtPipelinePromise = descriptor.svtEnabled
    ? (async () => {
        const svt = await host.textureBank.ensureSvtBank(svtPoolFormat, svtTailDim);
        await Promise.all([
          svt.ensureFeedbackPipeline(),
          host.vis.ensureSvtResolvePipelines(svtPoolFormat, svtTailDim),
        ]);
      })()
    : Promise.resolve();
  if (descriptor.svtEnabled) {
    await host.textureBank.ensureSvtBank(svtPoolFormat, svtTailDim);
  }

  const [settled] = await Promise.all([
    Promise.allSettled(
      entries.map(async (matDef) => {
        const mSpec = manifestByName.get(matDef.name);
        const fallbackAlbedoUrl = mSpec?.fallbackAlbedoUrl ?? matDef.fallbackAlbedoUri;
        const fallbackArmUrl = mSpec?.fallbackArmUrl ?? matDef.fallbackArmUri;
        const fallbackNormalUrl = mSpec?.fallbackNormalUrl ?? matDef.fallbackNormalUri;
        const handle = await host.textureBank.registerMaterial({
          name: matDef.name,
          baseColorFactor: mSpec?.baseColorFactor ?? matDef.baseColorFactor,
          roughnessFactor: mSpec?.roughnessFactor ?? matDef.roughnessFactor,
          metallicFactor: mSpec?.metallicFactor ?? matDef.metallicFactor,
          doubleSided: matDef.doubleSided,
          alphaMask: matDef.alphaMask,
          alphaCutoff: matDef.alphaCutoff,
          texCoord: matDef.texCoord,
          albedoTexCoord: matDef.albedoTexCoord,
          armTexCoord: matDef.armTexCoord,
          normalTexCoord: matDef.normalTexCoord,
          ...(mSpec?.albedo === undefined ? {} : { albedoMips: mSpec.albedo }),
          ...(mSpec?.arm === undefined ? {} : { armMips: mSpec.arm }),
          ...(mSpec?.normal === undefined ? {} : { normalMips: mSpec.normal }),
          ...(fallbackAlbedoUrl ? { fallbackAlbedoUrl } : {}),
          ...(fallbackArmUrl ? { fallbackArmUrl } : {}),
          ...(fallbackNormalUrl ? { fallbackNormalUrl } : {}),
          ...(mSpec?.ntcUrl === undefined ? {} : { ntcUrl: mSpec.ntcUrl }),
          ...(mSpec?.ntcByteLength === undefined ? {} : { ntcByteLength: mSpec.ntcByteLength }),
          ...(descriptor.ntcMode === undefined ? {} : { ntcMode: descriptor.ntcMode }),
          ...(descriptor.svtEnabled === undefined ? {} : { svtEnabled: descriptor.svtEnabled }),
          ...(descriptor.svtHeatmapOverlay === undefined
            ? {}
            : { svtHeatmapOverlay: descriptor.svtHeatmapOverlay }),
          ...(descriptor.svtTailDimension === undefined
            ? {}
            : { svtTailDimension: descriptor.svtTailDimension }),
          ...(mSpec?.svtTileUrlTemplate === undefined ? {} : { svtTileUrlTemplate: mSpec.svtTileUrlTemplate }),
          ...(mSpec?.svtImageTileUrlTemplate === undefined
            ? {}
            : { svtImageTileUrlTemplate: mSpec.svtImageTileUrlTemplate }),
          ...(mSpec?.svtNtcTileUrlTemplate === undefined
            ? {}
            : { svtNtcTileUrlTemplate: mSpec.svtNtcTileUrlTemplate }),
          ...(descriptor.preferCompressedTextures === undefined
            ? {}
            : { preferCompressed: descriptor.preferCompressedTextures }),
          ...(descriptor.streaming === undefined ? {} : { streaming: descriptor.streaming }),
          ...(descriptor.initialMaxDimension === undefined
            ? {}
            : { initialMaxDimension: descriptor.initialMaxDimension }),
          ...(descriptor.targetMaxDimension === undefined
            ? {}
            : { targetMaxDimension: descriptor.targetMaxDimension }),
          ...(descriptor.lodBias === undefined ? {} : { lodBias: descriptor.lodBias }),
          ...(cacheBinding === undefined ? {} : { cacheBinding }),
        });
        return { matIndex: matDef.matIndex, handle };
      })
    ),
    pbrPipelinePromise,
    maskedRasterPipelinePromise,
    ntcPipelinePromise,
    svtPipelinePromise,
  ]);

  let firstError: unknown;
  for (const item of settled) {
    if (item.status === 'fulfilled') {
      matHandlesByIndex.set(item.value.matIndex, item.value.handle);
      registeredMaterials.push(item.value.handle);
    } else if (firstError === undefined) {
      firstError = item.reason;
    }
  }
  if (firstError !== undefined) {
    throw firstError;
  }
  if (host.isClosed()) {
    throw new Error(destroyedErrorMessage);
  }
}

/**
 * Mount a clusterized PBR model directly into the unified Nanite page pool, scene table,
 * VisBuffer PBR resolve pass, and progressive streaming NaniteTextureBank.
 */
export async function mountNanitePbrModel(
  host: NaniteModelMountHost,
  options: UnifiedMountPbrModelOptions
): Promise<MountedNanitePbrModel> {
  if (host.isClosed()) {
    throw new Error('NaniteUnifiedRuntime is destroyed.');
  }
  const matHandlesByIndex = new Map<number, NanitePbrMaterialHandle>();
  const registeredMaterials: NanitePbrMaterialHandle[] = [];
  const resources: NaniteResourceHandle[] = [];
  const instances: NaniteInstanceHandle[] = [];
  const pages: ResidentPageHandle[] = [];
  let glassInstanceCount = 0;

  try {
    // 1. Register opaque PBR materials only when textured or backed by an explicit texture manifest.
    // Untextured instanced GLB assets stay on the fast architectural VisBuffer path (0 texture VRAM,
    // zero redundant per-instance textureBank.attachMaterialBounds overhead).
    const opaqueMaterialDefs = new Map<number, (typeof options.model.primitives)[number]['material']>();
    for (const prim of options.model.primitives) {
      const m = prim.material;
      const hasTextures =
        options.manifest !== undefined ||
        m.albedoUri !== undefined ||
        m.armUri !== undefined ||
        m.normalUri !== undefined;
      if (!m.translucent && hasTextures && !opaqueMaterialDefs.has(prim.materialIndex)) {
        opaqueMaterialDefs.set(prim.materialIndex, m);
      }
    }
    if (opaqueMaterialDefs.size > 0) {
      const regSources: NormalizedMaterialRegSource[] = Array.from(
        opaqueMaterialDefs.entries(),
        ([matIndex, matDef]) => ({
          matIndex,
          name: matDef.name,
          baseColorFactor: matDef.baseColorFactor,
          roughnessFactor: matDef.roughnessFactor,
          metallicFactor: matDef.metallicFactor,
          doubleSided: matDef.doubleSided,
          alphaMask: matDef.alphaMask,
          alphaCutoff: matDef.alphaCutoff,
          texCoord: matDef.texCoord,
          albedoTexCoord: matDef.albedoTexCoord,
          armTexCoord: matDef.armTexCoord,
          normalTexCoord: matDef.normalTexCoord,
          fallbackAlbedoUri: matDef.albedoUri,
          fallbackArmUri: matDef.armUri,
          fallbackNormalUri: matDef.normalUri,
        })
      );
      await registerNaniteModelMaterials(
        host,
        regSources,
        options.descriptor,
        options.manifest,
        options.cacheBinding,
        matHandlesByIndex,
        registeredMaterials,
        'NaniteUnifiedRuntime destroyed while mounting PBR model.'
      );
    }

    // 2. Pre-reserve SceneTable capacity once across all shared resources and instances.
    let totalHierWords = 0;
    let totalResidencyWords = 0;
    let totalInstances = 0;
    for (let i = 0; i < options.model.primitives.length; i++) {
      const prim = options.model.primitives[i]!;
      const d = prim.directory;
      totalHierWords +=
        d.nodeCount * 64 + d.clusterCount * 7 + d.rootCount + d.groupCount * 2 + d.groupPageLinkCount;
      totalResidencyWords +=
        Math.ceil(d.localPageCount / 32) +
        Math.ceil(Math.max(1, d.groupCount) / 32) +
        d.partCount +
        Math.ceil(d.clusterCount / 32) +
        d.clusterCount;
      totalInstances += prim.instances !== undefined ? prim.instances.length : 1;
    }
    host.scene.reserveMznCapacity(
      options.model.primitives.length,
      totalHierWords,
      totalResidencyWords,
      totalInstances
    );

    // 3. Install each unique primitive once into NanitePagePool + NaniteSceneTable and mount N instances.
    const pageOwner = { onPageEvicted() {} };
    const worldSpheres: BoundingSphere[] = [];
    let clusterCount = 0;
    let triangleCount = 0;
    let componentOrdinal = 0;

    for (let i = 0; i < options.model.primitives.length; i++) {
      const prim = options.model.primitives[i]!;
      const pageKey = host.mznStreamer.allocatePageKey();
      const page = host.pool.installCompactPage(pageOwner, pageKey, prim.clusters, {
        sharePinnedChunk: true,
      });
      if (page === undefined) {
        throw new Error('NanitePagePool lacks capacity to install compact PBR primitive.');
      }
      pages.push(page);
      const res = host.scene.registerMznResource(prim.directory);
      resources.push(res);
      host.scene.setPageResidency(res, 0, page.clusterSlots);
      host.recordPickSlots(0, page.clusterSlots);

      const matHandle = prim.material.translucent ? undefined : matHandlesByIndex.get(prim.materialIndex);
      const placements = prim.instances ?? [{ worldMatrix: prim.worldMatrix }];
      const MAX_FINE_SPATIAL_INSTANCES = 64;

      for (let k = 0; k < placements.length; k++) {
        const placement = placements[k]!;
        const worldMatrix = Matrix4.multiply(options.baseMatrix, placement.worldMatrix, new Matrix4());
        const worldSphere = BoundingSphere.transform(prim.localBounds, worldMatrix, new BoundingSphere());
        worldSpheres.push(worldSphere);

        if (matHandle !== undefined) {
          const sx = Math.hypot(worldMatrix[0]!, worldMatrix[1]!, worldMatrix[2]!);
          const sy = Math.hypot(worldMatrix[4]!, worldMatrix[5]!, worldMatrix[6]!);
          const sz = Math.hypot(worldMatrix[8]!, worldMatrix[9]!, worldMatrix[10]!);
          const worldScale = Math.max(sx, sy, sz, 1e-6);
          if (prim.spatialBounds.length > 0 && placements.length <= MAX_FINE_SPATIAL_INSTANCES) {
            const invWorldMatrix = Matrix4.inverse(worldMatrix, new Matrix4());
            for (const sb of prim.spatialBounds) {
              const subWorldSphere = BoundingSphere.transform(sb.sphere, worldMatrix, new BoundingSphere());
              host.textureBank.attachMaterialBounds(matHandle, subWorldSphere, sb.texelFactor * worldScale, {
                worldMatrix,
                invWorldMatrix,
                aabbMin: sb.aabbMin,
                aabbMax: sb.aabbMax,
                worldScale,
              });
            }
          } else {
            host.textureBank.attachMaterialBounds(matHandle, worldSphere, prim.texelFactor * worldScale);
          }
        }

        const inst = host.scene.addInstance(res, {
          modelMatrix: worldMatrix,
          color: prim.material.baseColorFactor,
          cullMode: prim.material.doubleSided ? 2 : 0,
          blend: prim.material.translucent,
          visible: options.visible,
          yUp: true,
          ...(matHandle === undefined ? {} : { pbrMaterialSlot: matHandle.slot }),
        });
        instances.push(inst);
        if (prim.material.translucent) {
          glassInstanceCount++;
        }
        const compIdx = componentOrdinal++;
        const instFeatureId = placement.featureId;
        const instPropTable = placement.propertyTable;
        const instPropRow = placement.propertyRow;
        host.instanceMeta.set(inst.instanceId, {
          component: compIdx,
          resolve: ({ component, page: hitPage, cluster, triangle, vertex }) =>
            Promise.resolve({
              kind: 'mztt',
              modelId: options.modelId,
              component,
              geometry: prim.materialIndex >= 0 ? prim.materialIndex : i,
              page: hitPage,
              cluster,
              triangle,
              clusterVertex: vertex,
              ...(instFeatureId === undefined ? {} : { featureId: instFeatureId }),
              ...(instPropTable !== undefined && instPropRow !== undefined
                ? { metadata: { propertyTable: instPropTable, row: instPropRow } }
                : {}),
            }),
        });
      }

      clusterCount += prim.clusters.length;
      triangleCount += prim.triangleCount;
    }

    if (glassInstanceCount > 0) {
      host.adjustVisibleGlassCount(glassInstanceCount);
    }
    host.markReselectAndFeedback();

    const bounds =
      worldSpheres.length > 0
        ? BoundingSphere.fromBoundingSpheres(worldSpheres)
        : BoundingSphere.transform(options.model.localBounds, options.baseMatrix, new BoundingSphere());

    const mounted: InternalMountedPbrModel = {
      modelId: options.modelId,
      bounds,
      hasGlass: glassInstanceCount > 0,
      primitiveCount: options.model.primitives.length,
      clusterCount,
      triangleCount,
      resources,
      instances,
      pages,
      materials: registeredMaterials,
      glassInstanceCount,
      destroyed: false,
      setVisible(visible: boolean): void {
        if (mounted.destroyed) {
          return;
        }
        for (const inst of mounted.instances) {
          host.scene.setInstanceVisible(inst, visible);
        }
        host.markReselectAndFeedback();
      },
      destroy(): void {
        if (mounted.destroyed) {
          return;
        }
        mounted.destroyed = true;
        host.pbrModels.delete(mounted);
        if (mounted.glassInstanceCount > 0) {
          host.adjustVisibleGlassCount(-mounted.glassInstanceCount);
        }
        for (const inst of mounted.instances) {
          host.instanceMeta.delete(inst.instanceId);
          host.scene.removeInstance(inst);
        }
        for (const res of mounted.resources) {
          host.scene.unregisterResource(res);
        }
        for (const page of mounted.pages) {
          host.clearPickSlots(page.clusterSlots);
          host.pool.releasePage(page, true);
        }
        for (const mat of mounted.materials) {
          host.textureBank.releaseMaterial(mat);
        }
        host.markReselectAndFeedback();
      },
    };
    host.pbrModels.add(mounted);
    return mounted;
  } catch (error) {
    for (const inst of instances) {
      host.instanceMeta.delete(inst.instanceId);
      host.scene.removeInstance(inst);
    }
    for (const res of resources) {
      host.scene.unregisterResource(res);
    }
    for (const page of pages) {
      host.clearPickSlots(page.clusterSlots);
      host.pool.releasePage(page, true);
    }
    for (const mat of registeredMaterials) {
      host.textureBank.releaseMaterial(mat);
    }
    throw error;
  }
}

/**
 * Mount a unified `MZN v1` multi-level streaming model: registers zero-copy SI-meter `f32` `MZDR`
 * directories in `NaniteSceneTable`, installs Resource-Worker-prepacked `Page 0` roots in
 * `NanitePagePool`, binds 0..4 UV PBR/SVT/NTC materials, and delegates `Pages 1..P-1` streaming
 * to `MznPageStreamer` via Resource Worker OPFS + Range coalescing.
 */
export async function mountNaniteMznModel(
  host: NaniteModelMountHost,
  options: UnifiedMountMznModelOptions
): Promise<MountedNanitePbrModel> {
  if (host.isClosed()) {
    throw new Error('NaniteUnifiedRuntime is destroyed.');
  }
  const { mznManifest, parsedRoot, rootPages } = options;
  const rootPageByMesh = new Map<number, MznPrepackedPage>();
  for (const rp of rootPages) {
    rootPageByMesh.set(rp.meshIndex, rp);
  }

  const defaultMaterial: MznMaterialManifestEntry = {
    name: 'default',
    baseColorFactor: [1, 1, 1, 1],
    roughnessFactor: 1,
    metallicFactor: 0,
    alphaMode: 'OPAQUE',
    alphaCutoff: 0.5,
    doubleSided: false,
    texCoord: 0,
    albedoTexCoord: 0,
    armTexCoord: 0,
    normalTexCoord: 0,
  };
  const matHandlesByIndex = new Map<number, NanitePbrMaterialHandle>();
  const registeredMaterials: NanitePbrMaterialHandle[] = [];
  const resources: NaniteResourceHandle[] = [];
  const instances: NaniteInstanceHandle[] = [];
  const streamHandles: MznMeshStreamHandle[] = [];
  const uncommittedRootPages: ResidentPageHandle[] = [];
  let glassInstanceCount = 0;

  try {
    // 1. Register PBR/SVT/NTC materials ONLY when an explicit texture manifest is bound.
    // Untextured architectural BIM models leave `pbrMaterialSlot` unset and shade via the fast
    // architectural VisBuffer path (`naniteVisResolve.wgsl` + `naniteFeatureStyle.wgsl`, 0 texture VRAM).
    if (options.manifest !== undefined) {
      const opaqueMaterialDefs = new Map<number, MznMaterialManifestEntry>();
      for (const mesh of parsedRoot.meshes) {
        const matDef = mznManifest.materials[mesh.materialIndex] ?? defaultMaterial;
        if (matDef.alphaMode !== 'BLEND' && !mesh.blend && !opaqueMaterialDefs.has(mesh.materialIndex)) {
          opaqueMaterialDefs.set(mesh.materialIndex, matDef);
        }
      }
      for (const instRec of parsedRoot.instances) {
        if (instRec.materialOverride !== 0xffffffff) {
          const matDef = mznManifest.materials[instRec.materialOverride] ?? defaultMaterial;
          if (matDef.alphaMode !== 'BLEND' && !opaqueMaterialDefs.has(instRec.materialOverride)) {
            opaqueMaterialDefs.set(instRec.materialOverride, matDef);
          }
        }
      }
      const regSources: NormalizedMaterialRegSource[] = Array.from(
        opaqueMaterialDefs.entries(),
        ([matIndex, matDef]) => ({
          matIndex,
          name: matDef.name,
          baseColorFactor: matDef.baseColorFactor,
          roughnessFactor: matDef.roughnessFactor,
          metallicFactor: matDef.metallicFactor,
          doubleSided: matDef.doubleSided,
          alphaMask: matDef.alphaMode === 'MASK',
          alphaCutoff: matDef.alphaCutoff,
          texCoord: matDef.texCoord,
          albedoTexCoord: matDef.albedoTexCoord,
          armTexCoord: matDef.armTexCoord,
          normalTexCoord: matDef.normalTexCoord,
        })
      );
      await registerNaniteModelMaterials(
        host,
        regSources,
        options.descriptor,
        options.manifest,
        options.cacheBinding,
        matHandlesByIndex,
        registeredMaterials,
        'NaniteUnifiedRuntime destroyed while mounting MZN model.'
      );
    }

    // Resolve optional MZFT v3 BIM feature sidecar descriptor.
    const featureDescriptor: FeatureDescriptor | undefined =
      mznManifest.featureSidecar !== undefined
        ? {
            token: crypto.randomUUID(),
            url: new URL(mznManifest.featureSidecar.uri, options.manifestUrl).href,
            total: mznManifest.featureSidecar.totalBytes,
            length: mznManifest.featureSidecar.directoryBytes,
          }
        : undefined;

    // 2. Pre-reserve SceneTable capacities once, then register each MZN mesh resource & install Page 0.
    let totalHierWords = 0;
    let totalResidencyWords = 0;
    for (let mi = 0; mi < parsedRoot.directories.length; mi++) {
      const d = parsedRoot.directories[mi]!;
      totalHierWords +=
        d.nodeCount * 64 + d.clusterCount * 7 + d.rootCount + d.groupCount * 2 + d.groupPageLinkCount;
      totalResidencyWords +=
        Math.ceil(d.localPageCount / 32) +
        Math.ceil(Math.max(1, d.groupCount) / 32) +
        d.partCount +
        Math.ceil(d.clusterCount / 32) +
        d.clusterCount;
    }
    host.scene.reserveMznCapacity(
      parsedRoot.meshes.length,
      totalHierWords,
      totalResidencyWords,
      parsedRoot.instances.length
    );

    const meshResources: NaniteResourceHandle[] = new Array(parsedRoot.meshes.length);
    const meshRootHandles: ResidentPageHandle[] = new Array(parsedRoot.meshes.length);
    const meshRootPageKeys: number[] = new Array(parsedRoot.meshes.length);
    const meshPageSlices: (readonly (typeof parsedRoot.pageDirectory)[number][])[] = new Array(
      parsedRoot.meshes.length
    );
    const meshRootTris: number[] = new Array(parsedRoot.meshes.length);
    const meshSourceTris: number[] = new Array(parsedRoot.meshes.length);
    const meshCullModes: (0 | 1 | 2)[] = new Array(parsedRoot.meshes.length);
    const meshBlends: boolean[] = new Array(parsedRoot.meshes.length);
    const meshInstanceCounts = new Uint32Array(parsedRoot.meshes.length);
    for (const instRec of parsedRoot.instances) {
      meshInstanceCounts[instRec.meshIndex] = (meshInstanceCounts[instRec.meshIndex] ?? 0) + 1;
    }

    for (let mi = 0; mi < parsedRoot.meshes.length; mi++) {
      const mesh = parsedRoot.meshes[mi]!;
      const dir = parsedRoot.directories[mi]!;
      const rootPage = rootPageByMesh.get(mi);
      if (rootPage === undefined) {
        throw new Error(`Missing prepacked root Page 0 for MZN mesh ${mi}.`);
      }
      const matDef = mznManifest.materials[mesh.materialIndex] ?? defaultMaterial;
      const cullMode: 0 | 1 | 2 = mesh.doubleSided || matDef.doubleSided ? 2 : 0;
      const blend = mesh.blend || matDef.alphaMode === 'BLEND';
      meshCullModes[mi] = cullMode;
      meshBlends[mi] = blend;

      const rootPageKey = host.mznStreamer.allocatePageKey();
      const rootHandle = host.pool.installPrepackedPage(
        host.mznStreamer.pageOwner,
        rootPageKey,
        rootPage,
        { cullMode, blend, sharePinnedChunk: true }
      );
      if (rootHandle === undefined) {
        throw new Error('NanitePagePool lacks capacity to install MZN root Page 0.');
      }
      uncommittedRootPages.push(rootHandle);

      const res = host.scene.registerMznResource(dir);
      resources.push(res);
      host.scene.setPageResidency(res, 0, rootHandle.clusterSlots);
      host.recordPickSlots(0, rootHandle.clusterSlots);

      meshResources[mi] = res;
      meshRootHandles[mi] = rootHandle;
      meshRootPageKeys[mi] = rootPageKey;
      meshPageSlices[mi] = parsedRoot.pageDirectory.slice(
        mesh.globalPageStart,
        mesh.globalPageStart + mesh.localPageCount
      );
      meshRootTris[mi] = rootPage.totalTriangles;
      meshSourceTris[mi] = Math.max(
        rootPage.totalTriangles,
        Math.round(
          (mznManifest.summary.sourceTriangles * mesh.totalClusters) /
            Math.max(1, mznManifest.summary.totalClusters)
        )
      );
    }

    // 3. Create Scene instances with full Float64 translation + 3x3 linear basis and attach texel cells.
    const cellsByMesh = new Map<number, (typeof parsedRoot.texelCells)[number][]>();
    const cellsByMaterial = new Map<number, (typeof parsedRoot.texelCells)[number][]>();
    const meshesPerMaterial = new Map<number, number>();
    let hasPerMeshTexelCells = false;
    for (const mesh of parsedRoot.meshes) {
      meshesPerMaterial.set(mesh.materialIndex, (meshesPerMaterial.get(mesh.materialIndex) ?? 0) + 1);
    }
    for (const cell of parsedRoot.texelCells) {
      if (cell.meshIndex !== undefined) {
        hasPerMeshTexelCells = true;
        const list = cellsByMesh.get(cell.meshIndex) ?? [];
        list.push(cell);
        cellsByMesh.set(cell.meshIndex, list);
      } else {
        const list = cellsByMaterial.get(cell.materialIndex) ?? [];
        list.push(cell);
        cellsByMaterial.set(cell.materialIndex, list);
      }
    }
    const fineCellCountByMaterial = new Map<number, number>();
    const MAX_FINE_TEXEL_CELLS_PER_MATERIAL = 512;
    const meshStreamHandles = new Map<number, MznMeshStreamHandle>();
    const coalesceTargetBytes =
      options.descriptor.coalesceTargetBytes ?? mznManifest.streaming.pageBudgetBytes;

    const worldSpheres: BoundingSphere[] = [];
    const tileComponents: NaniteComponentMetadata[] = [];
    const styleComponents: {
      readonly component: number;
      readonly geometry: number;
      readonly modelMatrix: Matrix4;
      readonly baseBlend: boolean;
      readonly baseAlpha: number;
      readonly baseVisible: boolean;
      readonly handle: NaniteInstanceHandle;
      readonly res: NaniteResourceHandle;
    }[] = [];

    const hlodCells = mznManifest.hlodCells ?? [];
    const instCount = parsedRoot.instances.length;
    const hlodProxyMask = new Uint8Array(instCount);
    const hlodFineMask = new Uint8Array(instCount);
    if (hlodCells.length > 0) {
      for (const cell of hlodCells) {
        const pEnd = Math.min(instCount, cell.proxyInstanceStart + cell.proxyInstanceCount);
        for (let i = cell.proxyInstanceStart; i < pEnd; i++) {
          hlodProxyMask[i] = 1;
        }
        const fEnd = Math.min(instCount, cell.fineInstanceStart + cell.fineInstanceCount);
        for (let i = cell.fineInstanceStart; i < fEnd; i++) {
          hlodFineMask[i] = 1;
        }
      }
    }
    const instBaseVisible: boolean[] = new Array(instCount);
    const instBaseBlend: boolean[] = new Array(instCount);

    for (let ii = 0; ii < parsedRoot.instances.length; ii++) {
      const instRec = parsedRoot.instances[ii]!;
      const mi = instRec.meshIndex;
      const mesh = parsedRoot.meshes[mi]!;
      const dir = parsedRoot.directories[mi]!;
      const res = meshResources[mi]!;
      const matIdx =
        instRec.materialOverride !== 0xffffffff ? instRec.materialOverride : mesh.materialIndex;
      const matDef = mznManifest.materials[matIdx] ?? defaultMaterial;
      const blend = mesh.blend || matDef.alphaMode === 'BLEND' || (instRec.flags & 4) !== 0;
      const cullMode: 0 | 1 | 2 =
        mesh.doubleSided || matDef.doubleSided || (instRec.flags & 2) !== 0 ? 2 : 0;

      const l = instRec.linearColMajor;
      const ox = mesh.origin[0];
      const oy = mesh.origin[1];
      const oz = mesh.origin[2];
      const tx = instRec.translation[0] + l[0] * ox + l[3] * oy + l[6] * oz;
      const ty = instRec.translation[1] + l[1] * ox + l[4] * oy + l[7] * oz;
      const tz = instRec.translation[2] + l[2] * ox + l[5] * oy + l[8] * oz;
      const instLocal = Matrix4.fromArray([
        l[0],
        l[1],
        l[2],
        0,
        l[3],
        l[4],
        l[5],
        0,
        l[6],
        l[7],
        l[8],
        0,
        tx,
        ty,
        tz,
        1,
      ]);
      const worldMatrix = Matrix4.multiply(options.baseMatrix, instLocal, new Matrix4());

      const cx = (mesh.aabbMin[0] + mesh.aabbMax[0]) * 0.5;
      const cy = (mesh.aabbMin[1] + mesh.aabbMax[1]) * 0.5;
      const cz = (mesh.aabbMin[2] + mesh.aabbMax[2]) * 0.5;
      const r = Math.max(
        1e-4,
        Math.hypot(mesh.aabbMax[0] - cx, mesh.aabbMax[1] - cy, mesh.aabbMax[2] - cz)
      );
      const worldSphere = BoundingSphere.transform(
        new BoundingSphere(new Cartesian3(cx, cy, cz), r),
        worldMatrix,
        new BoundingSphere()
      );
      worldSpheres.push(worldSphere);

      const matHandle = blend ? undefined : matHandlesByIndex.get(matIdx);
      if (matHandle !== undefined) {
        const sx = Math.hypot(worldMatrix[0]!, worldMatrix[1]!, worldMatrix[2]!);
        const sy = Math.hypot(worldMatrix[4]!, worldMatrix[5]!, worldMatrix[6]!);
        const sz = Math.hypot(worldMatrix[8]!, worldMatrix[9]!, worldMatrix[10]!);
        const worldScale = Math.max(sx, sy, sz, 1e-6);
        const meshCells = hasPerMeshTexelCells
          ? cellsByMesh.get(mi)
          : (meshesPerMaterial.get(mesh.materialIndex) ?? 0) === 1 && matIdx === mesh.materialIndex
            ? cellsByMaterial.get(matIdx)
            : undefined;
        const existingFineCount = fineCellCountByMaterial.get(matIdx) ?? 0;
        if (
          meshCells !== undefined &&
          meshCells.length > 0 &&
          existingFineCount + meshCells.length <= MAX_FINE_TEXEL_CELLS_PER_MATERIAL
        ) {
          const invWorldMatrix = Matrix4.inverse(worldMatrix, new Matrix4());
          fineCellCountByMaterial.set(matIdx, existingFineCount + meshCells.length);
          for (const sb of meshCells) {
            const scx = (sb.aabbMin[0] + sb.aabbMax[0]) * 0.5;
            const scy = (sb.aabbMin[1] + sb.aabbMax[1]) * 0.5;
            const scz = (sb.aabbMin[2] + sb.aabbMax[2]) * 0.5;
            const sr = Math.max(
              1e-4,
              Math.hypot(sb.aabbMax[0] - scx, sb.aabbMax[1] - scy, sb.aabbMax[2] - scz)
            );
            const subWorldSphere = BoundingSphere.transform(
              new BoundingSphere(new Cartesian3(scx, scy, scz), sr),
              worldMatrix,
              new BoundingSphere()
            );
            host.textureBank.attachMaterialBounds(matHandle, subWorldSphere, sb.texelFactor * worldScale, {
              worldMatrix,
              invWorldMatrix,
              aabbMin: sb.aabbMin,
              aabbMax: sb.aabbMax,
              worldScale,
            });
          }
        } else {
          let fallbackTexelFactor = Math.max(r * 2, 1e-4);
          if (meshCells !== undefined && meshCells.length > 0) {
            fallbackTexelFactor = 1e-4;
            for (const sb of meshCells) {
              if (sb.texelFactor > fallbackTexelFactor) {
                fallbackTexelFactor = sb.texelFactor;
              }
            }
          }
          host.textureBank.attachMaterialBounds(matHandle, worldSphere, fallbackTexelFactor * worldScale);
        }
      }

      const baseVisible = (instRec.flags & 1) !== 0;
      const isHlodProxy = hlodProxyMask[ii] === 1;
      const isHlodFine = hlodFineMask[ii] === 1;
      instBaseVisible[ii] = baseVisible;
      instBaseBlend[ii] = blend;
      const initialInstVisible = isHlodProxy
        ? options.visible
        : isHlodFine
          ? false
          : options.visible && baseVisible;
      const inst = host.scene.addInstance(res, {
        modelMatrix: worldMatrix,
        color: matDef.baseColorFactor,
        cullMode,
        blend,
        visible: initialInstVisible,
        yUp: mznManifest.coordinateSystem.upAxis === 'Y',
        ...(matHandle === undefined ? {} : { pbrMaterialSlot: matHandle.slot }),
      });
      instances.push(inst);
      if (blend && baseVisible && !isHlodProxy && !isHlodFine) {
        glassInstanceCount++;
      }

      const existingStream = meshStreamHandles.get(mi);
      if (existingStream === undefined) {
        const streamHandle = host.mznStreamer.registerMesh({
          modelId: options.modelId,
          assetId: options.assetId,
          instanceId: inst.instanceId,
          meshIndex: mi,
          key: `mesh${mi}`,
          materialName: matDef.name,
          resource: res,
          pages: meshPageSlices[mi]!,
          rootPageKey: meshRootPageKeys[mi]!,
          rootHandle: meshRootHandles[mi]!,
          cullMode: meshCullModes[mi]!,
          blend: meshBlends[mi]!,
          coalesceTargetBytes,
          sourceTriangles: meshSourceTris[mi]!,
          rootTriangles: meshRootTris[mi]!,
          levelCount: dir.levelCount,
          ...(featureDescriptor === undefined
            ? {}
            : {
                needsBeforePublish: () => host.styles.needsFeatureBindingForGeometry(options.modelId, mi),
                beforePublishPage: (localPageIndex, handle) =>
                  host.styles.bindPagesBeforePublish(options.modelId, [
                    {
                      isFine: true,
                      geometry: mi,
                      pageIndex: localPageIndex,
                      clusterSlots: handle.clusterSlots,
                      handle,
                    },
                  ]),
                onPageInstalled: (localPageIndex, handle) => {
                  host.styles.onPageResident(
                    options.modelId,
                    true,
                    mi,
                    localPageIndex,
                    handle.clusterSlots,
                    handle
                  );
                },
                onPageEvicted: (localPageIndex, handle) => {
                  host.styles.onPageEvicted(options.modelId, true, mi, localPageIndex, handle);
                },
              }),
        });
        meshStreamHandles.set(mi, streamHandle);
        streamHandles.push(streamHandle);
      } else {
        existingStream.attachInstance(inst.instanceId);
      }

      const compIdx = ii;
      if (!isHlodProxy) {
        tileComponents.push({
          geometry: mi,
          matrix: worldMatrix,
          doubleSided: cullMode === 2,
          blend,
          color: matDef.baseColorFactor,
        });
        styleComponents.push({
          component: compIdx,
          geometry: mi,
          modelMatrix: worldMatrix,
          baseBlend: blend,
          baseAlpha: matDef.baseColorFactor[3],
          baseVisible,
          handle: inst,
          res,
        });
      }

      host.instanceMeta.set(inst.instanceId, {
        component: compIdx,
        resolve: async ({ component, page: hitPage, cluster, triangle, vertex }) => {
          const baseHit = {
            kind: 'mztt' as const,
            modelId: options.modelId,
            component,
            geometry: mi,
            triangle,
            ...(hitPage === 0xffffffff ? {} : { page: hitPage, cluster, clusterVertex: vertex }),
          };
          if (featureDescriptor === undefined || isHlodProxy) {
            return baseHit;
          }
          const resPick = await host.resources.requestNativeStream({
            action: 'pickFeature',
            ...featureDescriptor,
            component,
            geometry: mi,
            page: hitPage,
            cluster,
            triangle,
            vertex,
          }).promise;
          if (resPick.kind !== 'feature') {
            throw new Error('Missing MZN MZFT pick lookup result.');
          }
          return { ...baseHit, ...resPick.identity };
        },
      });
    }

    // All root pages whose meshes are owned by MznPageStreamer are now tracked cleanly.
    for (let mi = 0; mi < parsedRoot.meshes.length; mi++) {
      if (meshStreamHandles.has(mi)) {
        const idx = uncommittedRootPages.indexOf(meshRootHandles[mi]!);
        if (idx >= 0) {
          uncommittedRootPages.splice(idx, 1);
        }
      }
    }

    if (glassInstanceCount > 0 && options.visible) {
      host.adjustVisibleGlassCount(glassInstanceCount);
    }

    // 4. Register MZN model in NaniteStyleController (3-tier styles, X-ray outlines, GPU explode,
    //    MZFB v1 precomputed bounds + dynamic BVH refit, and destruction masks).
    let modelVisible = options.visible;
    let transformActive = false;
    let refitByGeom:
      | Map<
          number,
          { readonly childCount: number; readonly leafMetaWords: Uint32Array; readonly firstEdge: number }
        >
      | undefined;
    let refitEdgeWords: Uint32Array | undefined;
    let refitEdgeWidthBytes: 2 | 4 | undefined;

    const syncMznRefit = (active: boolean): void => {
      if (active) {
        const tp = host.getTransformPass();
        if (
          refitByGeom === undefined ||
          refitEdgeWords === undefined ||
          refitEdgeWidthBytes === undefined ||
          tp === undefined ||
          !tp.hasTile(options.modelId)
        ) {
          return;
        }
        tp.setTileRefitEdges(options.modelId, refitEdgeWords, refitEdgeWidthBytes);
        for (let mi = 0; mi < parsedRoot.meshes.length; mi++) {
          if (meshInstanceCounts[mi]! > 1) {
            continue;
          }
          const res = meshResources[mi]!;
          const refit = refitByGeom.get(mi);
          if (refit !== undefined && refit.childCount === res.nodeCount * 4) {
            const dynSlotBase = host.scene.allocateResourceDynNodeBounds(res);
            host.scene.activateResourceDynNodeBounds(res);
            const rootsInfo = host.scene.getResourceRootsInfo(res);
            tp.registerTileRefitResource(options.modelId, {
              resourceSlot: res.resourceSlot,
              dynSlotBase,
              nodeBaseWord: host.scene.getResourceNodeBase(res),
              leafMetaWords: refit.leafMetaWords,
              firstEdge: refit.firstEdge,
              mznDirectory: parsedRoot.directories[mi]!,
              rootsWordRel: rootsInfo.rootsWordRel,
              rootCount: rootsInfo.rootCount,
            });
          }
        }
        host.markReselectAndFeedback();
      } else {
        for (let mi = 0; mi < parsedRoot.meshes.length; mi++) {
          host.scene.deactivateResourceDynNodeBounds(meshResources[mi]!);
        }
      }
    };

    const applyMznPrecomputedBounds = (bounds: DecodedFeatureBounds): void => {
      if (bounds.geomMaxHalfWords !== undefined && bounds.geomMaxHalfWords.length >= 4) {
        const w = bounds.geomMaxHalfWords;
        const f = new Float32Array(w.buffer, w.byteOffset, w.length);
        for (let i = 0; i + 3 < w.length; i += 4) {
          const geom = w[i]!;
          const res = meshResources[geom];
          if (res !== undefined) {
            host.scene.setResourceExplodeGeomHalf(res, f[i + 1]!, f[i + 2]!, f[i + 3]!);
          }
        }
      }
      if (
        bounds.hasNodeBounds &&
        bounds.nodeGeoms !== undefined &&
        bounds.nodeQuantHeader !== undefined &&
        bounds.nodeCentroidWords !== undefined
      ) {
        const quantHeader = bounds.nodeQuantHeader;
        const allWords = bounds.nodeCentroidWords;
        for (let i = 0; i < bounds.nodeGeoms.length; i++) {
          const g = bounds.nodeGeoms[i]!;
          const res = meshResources[g.geometry];
          const start = g.startRecord * 3;
          const end = start + g.childCount * 3;
          if (res !== undefined && end <= allWords.length && g.childCount === res.nodeCount * 4) {
            host.scene.setResourceNodeCentroidBounds(res, quantHeader, allWords.subarray(start, end));
          }
        }
      }
      if (
        bounds.hasNodeRefit &&
        bounds.refitGeoms !== undefined &&
        bounds.refitLeafMetaWords !== undefined &&
        bounds.refitEdgeWords !== undefined &&
        bounds.refitEdgeWidthBytes !== undefined
      ) {
        const map = new Map<
          number,
          { readonly childCount: number; readonly leafMetaWords: Uint32Array; readonly firstEdge: number }
        >();
        const allMeta = bounds.refitLeafMetaWords;
        for (let i = 0; i < bounds.refitGeoms.length; i++) {
          const g = bounds.refitGeoms[i]!;
          const end = g.firstLeaf + g.leafCount;
          if (end <= allMeta.length) {
            map.set(g.geometry, {
              childCount: g.childCount,
              leafMetaWords: allMeta.subarray(g.firstLeaf, end),
              firstEdge: g.firstEdge,
            });
          }
        }
        refitByGeom = map;
        refitEdgeWords = bounds.refitEdgeWords;
        refitEdgeWidthBytes = bounds.refitEdgeWidthBytes;
      }
      if (transformActive) {
        syncMznRefit(true);
      }
      host.markReselectAndFeedback();
    };

    host.mznModels.set(options.modelId, {
      modelId: options.modelId,
      assetId: options.assetId,
      manifestUrl: options.manifestUrl,
      featureDescriptor,
      components: tileComponents,
    });

    host.styles.registerTile({
      modelId: options.modelId,
      featureDescriptor,
      components: styleComponents.map((c) => ({
        component: c.component,
        geometry: c.geometry,
        modelMatrix: c.modelMatrix,
        baseBlend: c.baseBlend,
        baseAlpha: c.baseAlpha,
        baseVisible: c.baseVisible,
        getActiveInstance: () => c.handle,
        getLocalBoundRadius: () => host.scene.getResourceLocalMaxRadius(c.res),
      })),
      isVisible: () => modelVisible,
      ...(hlodCells.length > 0
        ? {
            isComponentHlodVisible: (comp: number) =>
              host.hlod.isFineComponentVisible(options.modelId, comp),
            onComponentStyleOverrideChanged: (comp: number, active: boolean) => {
              host.hlod.setComponentForcedFine(options.modelId, comp, active);
            },
            onModelStyleOverrideChanged: (active: boolean) => {
              host.hlod.setModelStyleForcedFine(options.modelId, active);
            },
          }
        : {}),
      onPrecomputedBoundsReady: (bounds) => {
        if (!host.isClosed() && !mounted.destroyed) {
          applyMznPrecomputedBounds(bounds);
        }
      },
      onTransformActivationChanged: (active, bounds) => {
        if (host.isClosed() || mounted.destroyed) {
          return;
        }
        transformActive = active;
        if (active) {
          if (bounds !== undefined && refitByGeom === undefined && bounds.hasNodeRefit) {
            applyMznPrecomputedBounds(bounds);
          }
          syncMznRefit(true);
        } else {
          syncMznRefit(false);
        }
      },
      getResidentPagesForGeometry: (geom: number) => {
        const pagesOut: StyleResidentPageInfo[] = [];
        const rootHandle = meshRootHandles[geom];
        if (rootHandle !== undefined && host.pool.isPageAlive(rootHandle)) {
          pagesOut.push({
            isFine: true,
            geometry: geom,
            pageIndex: 0,
            clusterSlots: rootHandle.clusterSlots,
            handle: rootHandle,
          });
        }
        const sh = meshStreamHandles.get(geom);
        if (sh !== undefined) {
          for (const dp of sh.getResidentDetailPages()) {
            if (host.pool.isPageAlive(dp.handle)) {
              pagesOut.push({
                isFine: true,
                geometry: geom,
                pageIndex: dp.localPageIndex,
                clusterSlots: dp.handle.clusterSlots,
                handle: dp.handle,
              });
            }
          }
        }
        return pagesOut;
      },
    });

    if (hlodCells.length > 0) {
      const cellRegs: HlodCellRegistration[] = hlodCells.map((cell) => {
        const ccx = (cell.boundsMin[0] + cell.boundsMax[0]) * 0.5;
        const ccy = (cell.boundsMin[1] + cell.boundsMax[1]) * 0.5;
        const ccz = (cell.boundsMin[2] + cell.boundsMax[2]) * 0.5;
        const cr = Math.max(
          1e-3,
          Math.hypot(cell.boundsMax[0] - ccx, cell.boundsMax[1] - ccy, cell.boundsMax[2] - ccz)
        );
        const worldSphere = BoundingSphere.transform(
          new BoundingSphere(new Cartesian3(ccx, ccy, ccz), cr),
          options.baseMatrix,
          new BoundingSphere()
        );
        return {
          cellId: cell.cellId,
          worldSphere,
          switchScreenPixels: cell.switchScreenPixels,
          proxyInstanceStart: cell.proxyInstanceStart,
          proxyInstanceCount: cell.proxyInstanceCount,
          fineInstanceStart: cell.fineInstanceStart,
          fineInstanceCount: cell.fineInstanceCount,
        };
      });
      host.hlod.registerModel({
        modelId: options.modelId,
        cells: cellRegs,
        instances,
        baseVisible: instBaseVisible,
        baseBlend: instBaseBlend,
        initialVisible: options.visible,
        isComponentStyleVisible: (comp) => host.styles.getComponentEffectiveVisible(options.modelId, comp),
      });
    }

    if (host.isExplodeOrCustomProgramActive()) {
      void host.styles.reconcileTileExplode(options.modelId).then((out) => {
        if (!host.isClosed() && !mounted.destroyed) {
          host.applyStyleMutationOutcome(out);
        }
      });
    }

    host.markReselectAndFeedback();

    const bMin = mznManifest.coordinateSystem.boundsMin;
    const bMax = mznManifest.coordinateSystem.boundsMax;
    const fcx = (bMin[0] + bMax[0]) * 0.5;
    const fcy = (bMin[1] + bMax[1]) * 0.5;
    const fcz = (bMin[2] + bMax[2]) * 0.5;
    const fr = Math.max(1e-4, Math.hypot(bMax[0] - fcx, bMax[1] - fcy, bMax[2] - fcz));
    const bounds =
      worldSpheres.length > 0
        ? BoundingSphere.fromBoundingSpheres(worldSpheres)
        : BoundingSphere.transform(
            new BoundingSphere(new Cartesian3(fcx, fcy, fcz), fr),
            options.baseMatrix,
            new BoundingSphere()
          );

    const assetId = options.assetId;
    const mounted: InternalMountedPbrModel = {
      modelId: options.modelId,
      bounds,
      hasGlass: glassInstanceCount > 0 || instBaseBlend.some(Boolean),
      primitiveCount: parsedRoot.meshes.length,
      clusterCount: mznManifest.summary.totalClusters,
      triangleCount: mznManifest.summary.sourceTriangles,
      resources,
      instances,
      pages: uncommittedRootPages.slice(),
      materials: registeredMaterials,
      glassInstanceCount,
      destroyed: false,
      setVisible(visible: boolean): void {
        if (mounted.destroyed || modelVisible === visible) {
          return;
        }
        modelVisible = visible;
        if (mounted.glassInstanceCount > 0) {
          host.adjustVisibleGlassCount(visible ? mounted.glassInstanceCount : -mounted.glassInstanceCount);
        }
        host.hlod.setModelVisible(options.modelId, visible);
        host.styles.syncTileVisibility(options.modelId);
        host.markReselectAndFeedback();
      },
      destroy(): void {
        if (mounted.destroyed) {
          return;
        }
        mounted.destroyed = true;
        host.pbrModels.delete(mounted);
        host.mznModels.delete(options.modelId);
        host.hlod.unregisterModel(options.modelId);
        host.styles.unregisterTile(options.modelId);
        if (mounted.glassInstanceCount > 0 && modelVisible) {
          host.adjustVisibleGlassCount(-mounted.glassInstanceCount);
        }
        for (const sh of streamHandles) {
          sh.unregister();
        }
        for (const extraPage of mounted.pages) {
          host.clearPickSlots(extraPage.clusterSlots);
          if (host.pool.isPageAlive(extraPage)) {
            host.pool.releasePage(extraPage, true);
          }
        }
        for (const inst of mounted.instances) {
          host.instanceMeta.delete(inst.instanceId);
          host.scene.removeInstance(inst);
        }
        for (const res of mounted.resources) {
          host.scene.unregisterResource(res);
        }
        for (const mat of mounted.materials) {
          host.textureBank.releaseMaterial(mat);
        }
        try {
          void host.resources.mzn({ action: 'closeAsset', assetId }).promise.catch(() => undefined);
        } catch {
          // ResourceClient may already be destroyed during Viewer shutdown.
        }
        host.markReselectAndFeedback();
      },
    };
    host.pbrModels.add(mounted);
    return mounted;
  } catch (error) {
    host.mznModels.delete(options.modelId);
    host.hlod.unregisterModel(options.modelId);
    host.styles.unregisterTile(options.modelId);
    for (const sh of streamHandles) {
      sh.unregister();
    }
    for (const page of uncommittedRootPages) {
      host.clearPickSlots(page.clusterSlots);
      if (host.pool.isPageAlive(page)) {
        host.pool.releasePage(page, true);
      }
    }
    for (const inst of instances) {
      host.instanceMeta.delete(inst.instanceId);
      host.scene.removeInstance(inst);
    }
    for (const res of resources) {
      host.scene.unregisterResource(res);
    }
    for (const mat of registeredMaterials) {
      host.textureBank.releaseMaterial(mat);
    }
    try {
      void host.resources.mzn({ action: 'closeAsset', assetId: options.assetId }).promise.catch(() => undefined);
    } catch {
      // Ignore shutdown races.
    }
    throw error;
  }
}
