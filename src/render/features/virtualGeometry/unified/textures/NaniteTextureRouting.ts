import type { CacheBinding } from '../../../../resources/CacheByteClient.js';
import type {
  NanitePbrNtcMode,
  NanitePbrTextureMipEntry,
} from '../../../../../shared/nanite/NanitePbrMaterial.js';
import { SVT_TAIL_DIM, type SvtTailDimension } from '../../../../../shared/textures/SvtTypes.js';
import type { NaniteSvtBank, NaniteSvtPoolFormat, NaniteSvtSourceFormat } from './svt/NaniteSvtBank.js';
import type { NanitePbrMaterialEntry } from './NaniteTextureStreamingMath.js';

export interface NanitePbrMaterialRegistration {
  readonly name: string;
  readonly baseColorFactor?: readonly [number, number, number, number];
  readonly roughnessFactor?: number;
  readonly metallicFactor?: number;
  readonly doubleSided?: boolean;
  readonly alphaMask?: boolean;
  readonly alphaCutoff?: number;
  readonly texCoord?: number;
  readonly albedoTexCoord?: number;
  readonly armTexCoord?: number;
  readonly normalTexCoord?: number;
  readonly uvScaleOffset?: readonly [number, number, number, number];
  readonly albedoMips?: readonly NanitePbrTextureMipEntry[];
  readonly armMips?: readonly NanitePbrTextureMipEntry[];
  readonly normalMips?: readonly NanitePbrTextureMipEntry[];
  readonly fallbackAlbedoUrl?: string;
  readonly fallbackArmUrl?: string;
  readonly fallbackNormalUrl?: string;
  readonly ntcUrl?: string;
  readonly ntcByteLength?: number;
  readonly ntcMode?: NanitePbrNtcMode;
  readonly svtEnabled?: boolean;
  readonly svtHeatmapOverlay?: boolean;
  readonly svtTailDimension?: SvtTailDimension;
  readonly svtTileUrlTemplate?: string;
  readonly svtImageTileUrlTemplate?: string;
  readonly svtNtcTileUrlTemplate?: string;
  readonly preferCompressed?: boolean;
  readonly streaming?: boolean;
  readonly initialMaxDimension?: number;
  readonly targetMaxDimension?: number;
  readonly lodBias?: number;
  readonly cacheBinding?: CacheBinding;
}

export interface NanitePbrMaterialHandle {
  readonly slot: number;
  readonly name: string;
}

export interface MaterialBackendRoutingContext {
  readonly bcSupported: boolean;
  readonly activeSvtBank: NaniteSvtBank | undefined;
  readonly activeSvtCount: number;
  readonly currentArrayMode: 'bc7-bc5' | 'rgba8';
  readonly hasStandardPbrMaterials: boolean;
}

export interface MaterialBackendRoutingPlan {
  readonly texCoord: number;
  readonly albedoTexCoord: number;
  readonly armTexCoord: number;
  readonly normalTexCoord: number;
  readonly svtEnabled: boolean;
  readonly svtSourceFormat: NaniteSvtSourceFormat;
  readonly requestedSvtPoolFormat: NaniteSvtPoolFormat;
  readonly requestedSvtTailDim: SvtTailDimension;
  readonly ntcMode: NanitePbrNtcMode;
  readonly albedoMips: readonly NanitePbrTextureMipEntry[];
  readonly armMips: readonly NanitePbrTextureMipEntry[];
  readonly normalMips: readonly NanitePbrTextureMipEntry[];
  readonly hasBcSources: boolean;
  readonly desiredArrayMode: 'bc7-bc5' | 'rgba8';
  readonly shouldSwitchEmptyArrayMode: boolean;
  readonly usesBcChannels: boolean;
}

export interface ConcurrentSvtDowngradePlan {
  readonly fallbackMode: 'bc7-bc5' | 'rgba8';
  readonly shouldSwitchEmptyArrayMode: boolean;
  readonly usesBcChannels: boolean;
}

/**
 * Decide which texture backend (SVT, NTC sample, NTC decode, BC7/BC5 array, or RGBA8 array)
 * owns a newly registered Nanite PBR material given hardware capabilities and active pool state.
 */
export function resolveMaterialBackendPlan(
  registration: NanitePbrMaterialRegistration,
  ctx: MaterialBackendRoutingContext
): MaterialBackendRoutingPlan {
  const texCoord = Math.min(3, Math.max(0, Math.floor(registration.texCoord ?? 0)));
  const albedoTexCoord = Math.min(
    3,
    Math.max(0, Math.floor(registration.albedoTexCoord ?? registration.texCoord ?? 0))
  );
  const armTexCoord = Math.min(
    3,
    Math.max(0, Math.floor(registration.armTexCoord ?? registration.texCoord ?? 0))
  );
  const normalTexCoord = Math.min(
    3,
    Math.max(0, Math.floor(registration.normalTexCoord ?? registration.texCoord ?? 0))
  );
  const hasDistinctChannelUvs = albedoTexCoord !== armTexCoord || albedoTexCoord !== normalTexCoord;

  const isAlphaMask = registration.alphaMask === true;
  const wantsSvt =
    !isAlphaMask &&
    !hasDistinctChannelUvs &&
    registration.svtEnabled === true &&
    registration.ntcMode !== 'sample';
  let svtSourceFormat: NaniteSvtSourceFormat = 'bc7-bc5';
  let svtEnabled = false;
  if (wantsSvt) {
    if (registration.ntcMode === 'decode' && registration.ntcUrl !== undefined) {
      svtSourceFormat = 'ntc-decode';
      svtEnabled = true;
    } else if (
      registration.preferCompressed !== false &&
      ctx.bcSupported &&
      registration.svtTileUrlTemplate !== undefined
    ) {
      svtSourceFormat = 'bc7-bc5';
      svtEnabled = true;
    } else if (registration.svtImageTileUrlTemplate !== undefined) {
      svtSourceFormat = 'rgba8';
      svtEnabled = true;
    } else if (ctx.bcSupported && registration.svtTileUrlTemplate !== undefined) {
      svtSourceFormat = 'bc7-bc5';
      svtEnabled = true;
    }
  }

  const requestedSvtPoolFormat: NaniteSvtPoolFormat =
    svtSourceFormat === 'bc7-bc5' && ctx.bcSupported ? 'bc7-bc5' : 'rgba8';
  const requestedSvtTailDim: SvtTailDimension = registration.svtTailDimension ?? SVT_TAIL_DIM;
  if (
    svtEnabled &&
    ctx.activeSvtBank !== undefined &&
    ctx.activeSvtCount > 0 &&
    (ctx.activeSvtBank.poolFormat !== requestedSvtPoolFormat ||
      ctx.activeSvtBank.tailDimension !== requestedSvtTailDim)
  ) {
    svtEnabled = false;
  }

  const ntcMode: NanitePbrNtcMode =
    !isAlphaMask &&
    !hasDistinctChannelUvs &&
    !svtEnabled &&
    (registration.ntcMode === 'sample' || registration.ntcMode === 'decode') &&
    registration.ntcUrl !== undefined
      ? registration.ntcMode
      : 'off';

  const albedoMips = registration.albedoMips ?? [];
  const armMips = registration.armMips ?? [];
  const normalMips = registration.normalMips ?? [];
  const hasBcSources =
    albedoMips.some((m) => m.format === 'bc7-srgb' || m.format === 'bc7-linear') ||
    armMips.some((m) => m.format === 'bc7-linear') ||
    normalMips.some((m) => m.format === 'bc5-linear');

  const wantsBc =
    !svtEnabled &&
    ntcMode === 'off' &&
    ctx.bcSupported &&
    registration.preferCompressed !== false &&
    hasBcSources;
  const desiredArrayMode: 'bc7-bc5' | 'rgba8' = wantsBc ? 'bc7-bc5' : 'rgba8';
  const shouldSwitchEmptyArrayMode =
    !ctx.hasStandardPbrMaterials &&
    !svtEnabled &&
    ntcMode !== 'sample' &&
    desiredArrayMode !== ctx.currentArrayMode;
  const effectiveArrayMode = shouldSwitchEmptyArrayMode ? desiredArrayMode : ctx.currentArrayMode;
  const usesBcChannels = !svtEnabled && ntcMode === 'off' && effectiveArrayMode === 'bc7-bc5' && wantsBc;

  return {
    texCoord,
    albedoTexCoord,
    armTexCoord,
    normalTexCoord,
    svtEnabled,
    svtSourceFormat,
    requestedSvtPoolFormat,
    requestedSvtTailDim,
    ntcMode,
    albedoMips,
    armMips,
    normalMips,
    hasBcSources,
    desiredArrayMode,
    shouldSwitchEmptyArrayMode,
    usesBcChannels,
  };
}

/**
 * Construct an initialized NanitePbrMaterialEntry from a registration and resolved backend plan.
 */
export function createMaterialEntry(
  slot: number,
  registration: NanitePbrMaterialRegistration,
  plan: MaterialBackendRoutingPlan,
  maxTextureDimension2D: number
): NanitePbrMaterialEntry {
  const initialMaxDimension = Math.min(maxTextureDimension2D, registration.initialMaxDimension ?? 256);
  const targetMaxDimension = Math.min(maxTextureDimension2D, registration.targetMaxDimension ?? 4096);
  const streaming = registration.streaming !== false;

  return {
    slot,
    name: registration.name,
    baseColorFactor: registration.baseColorFactor ?? [1, 1, 1, 1],
    roughnessFactor: registration.roughnessFactor ?? 1,
    metallicFactor: registration.metallicFactor ?? 1,
    doubleSided: registration.doubleSided !== false,
    alphaMask: registration.alphaMask === true,
    alphaCutoff: Math.min(1, Math.max(0, registration.alphaCutoff ?? 0.5)),
    texCoord: plan.texCoord,
    albedoTexCoord: plan.albedoTexCoord,
    armTexCoord: plan.armTexCoord,
    normalTexCoord: plan.normalTexCoord,
    uvScaleOffset: registration.uvScaleOffset ?? [1, 1, 0, 0],
    albedoMips: plan.albedoMips,
    armMips: plan.armMips,
    normalMips: plan.normalMips,
    fallbackAlbedoUrl: registration.fallbackAlbedoUrl,
    fallbackArmUrl: registration.fallbackArmUrl,
    fallbackNormalUrl: registration.fallbackNormalUrl,
    ntcUrl: registration.ntcUrl,
    ntcByteLength: registration.ntcByteLength,
    ntcMode: plan.ntcMode,
    svtEnabled: plan.svtEnabled,
    svtSourceFormat: plan.svtSourceFormat,
    svtTileUrlTemplate: registration.svtTileUrlTemplate,
    svtImageTileUrlTemplate: registration.svtImageTileUrlTemplate,
    svtNtcTileUrlTemplate: registration.svtNtcTileUrlTemplate,
    usesBcChannels: plan.usesBcChannels,
    streaming,
    initialMaxDimension,
    targetMaxDimension,
    lodBias: registration.lodBias ?? 0,
    cacheBinding: registration.cacheBinding,
    bounds: [],
    ntcHeader: undefined,
    ntcGpu: undefined,
    hasAlbedo: false,
    hasArm: false,
    hasNormal: false,
    residentDimension: 0,
    displayDimLog2: 0,
    desiredDimension: streaming ? initialMaxDimension : targetMaxDimension,
    requiredTexels: 0,
    maxTexelFactor: 0,
    visible: true,
    belowDesiredSinceMs: undefined,
    promotionFailureCount: 0,
    promotionCooldownUntilMs: 0,
    failedPromotionMinDim: Number.POSITIVE_INFINITY,
    loading: true,
    controller: new AbortController(),
    alive: true,
  };
}

/**
 * Resolve fallback array settings when a concurrently created SVT bank has a mismatched pool format or tail dimension.
 */
export function resolveConcurrentSvtDowngrade(
  registration: NanitePbrMaterialRegistration,
  hasBcSources: boolean,
  bcSupported: boolean,
  otherStandardMaterialCount: number,
  currentArrayMode: 'bc7-bc5' | 'rgba8'
): ConcurrentSvtDowngradePlan {
  const fallbackWantsBc = bcSupported && registration.preferCompressed !== false && hasBcSources;
  const fallbackMode: 'bc7-bc5' | 'rgba8' = fallbackWantsBc ? 'bc7-bc5' : 'rgba8';
  const shouldSwitchEmptyArrayMode = otherStandardMaterialCount === 0 && fallbackMode !== currentArrayMode;
  const effectiveArrayMode = shouldSwitchEmptyArrayMode ? fallbackMode : currentArrayMode;
  return {
    fallbackMode,
    shouldSwitchEmptyArrayMode,
    usesBcChannels: effectiveArrayMode === 'bc7-bc5' && fallbackWantsBc,
  };
}

/** Select the SVT virtual texture dimension (4K or 8K) from declared source mips and target cap. */
export function pickSvtVirtualDimension(entry: NanitePbrMaterialEntry): 4096 | 8192 {
  const maxSourceDim = Math.max(
    0,
    ...entry.albedoMips.map((m) => m.width),
    ...entry.armMips.map((m) => m.width),
    ...entry.normalMips.map((m) => m.width)
  );
  return maxSourceDim >= 8192 || entry.targetMaxDimension >= 8192 ? 8192 : 4096;
}

/** Select the SVT tile URL template matching the entry's active SVT source format. */
export function resolveSvtTileUrlTemplate(entry: NanitePbrMaterialEntry): string | undefined {
  return entry.svtSourceFormat === 'bc7-bc5'
    ? entry.svtTileUrlTemplate
    : entry.svtSourceFormat === 'rgba8'
      ? entry.svtImageTileUrlTemplate
      : entry.svtNtcTileUrlTemplate;
}
