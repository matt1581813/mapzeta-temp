import type { NtcGpuDecoder } from '../../../../gpu/codecs/ntc/NtcGpuDecoder.js';
import type { NtcTextureBank } from '../../../../gpu/textures/NtcTextureBank.js';
import {
  NANITE_PBR_MAX_MATERIALS,
  type NanitePbrMaterialStreamSnapshot,
  type NanitePbrTextureDiagnostics,
  type NanitePbrTextureMipEntry,
} from '../../../../../shared/nanite/NanitePbrMaterial.js';
import { SVT_TAIL_DIM } from '../../../../../shared/textures/SvtTypes.js';
import type { NaniteDownloadMonitor } from './NaniteDownloadMonitor.js';
import type { NaniteSvtBank } from './svt/NaniteSvtBank.js';
import { computeArrayBytes, type NanitePbrMaterialEntry } from './NaniteTextureStreamingMath.js';
import type { NaniteWholeMipArray } from './NaniteWholeMipArray.js';

export interface NaniteTextureDiagnosticsInput {
  readonly materials: readonly (NanitePbrMaterialEntry | undefined)[];
  readonly activeMaterialCount: number;
  readonly svtCount: number;
  readonly ntcSampleCount: number;
  readonly ntcDecodeCount: number;
  readonly svtBank: NaniteSvtBank | undefined;
  readonly ntcBank: NtcTextureBank;
  readonly ntcDecoder: NtcGpuDecoder | undefined;
  readonly wholeMipArray: NaniteWholeMipArray;
  readonly materialFloatsByteLength: number;
  readonly downloadMonitor: NaniteDownloadMonitor;
  readonly downloadedBytes: number;
  readonly cachedHits: number;
  readonly networkFetches: number;
  readonly promotionCount: number;
  readonly demotionCount: number;
  readonly activePromotions: number;
  readonly prevPeakGpuTextureBytes: number;
  readonly prevPeakCpuMemoryBytes: number;
}

/**
 * Assemble a read-only HUD & acceptance diagnostic snapshot across Whole-Mip PBR, SVT, and NTC backends.
 */
export function buildNaniteTextureDiagnostics(input: NaniteTextureDiagnosticsInput): {
  readonly diagnostics: NanitePbrTextureDiagnostics;
  readonly peakGpuTextureBytes: number;
  readonly peakCpuMemoryBytes: number;
} {
  const materials: NanitePbrMaterialStreamSnapshot[] = [];
  const isSvt = input.svtCount > 0 && input.svtBank !== undefined;
  const svtDiag = isSvt ? input.svtBank!.inspectDiagnostics() : undefined;
  const svtMatBySlot =
    svtDiag !== undefined ? new Map(svtDiag.materials.map((m) => [m.slot, m])) : undefined;

  for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
    const entry = input.materials[s];
    if (entry === undefined || !entry.alive) {
      continue;
    }
    const maxDim = Math.max(512, entry.targetMaxDimension);
    const svtMat = svtMatBySlot?.get(entry.slot);
    const resDim =
      entry.svtEnabled && svtMat !== undefined
        ? (svtMat.tiles8k ?? 0) > 0
          ? 8192
          : svtMat.tiles4k > 0
            ? 4096
            : svtMat.tiles2k > 0
              ? 2048
              : svtMat.tiles1k > 0
                ? 1024
                : svtMat.tiles512 > 0
                  ? 512
                  : (svtMat.tiles256 ?? 0) > 0
                    ? 256
                    : (svtDiag?.tailDimension ?? SVT_TAIL_DIM)
        : Math.max(0, entry.residentDimension);
    const targetDim =
      entry.svtEnabled && svtMat !== undefined ? svtMat.gpuDemandedDimension : entry.desiredDimension;
    const isVisible = entry.svtEnabled && svtMat !== undefined ? svtMat.gpuVisible : entry.visible;
    const requiredTexels =
      entry.svtEnabled && svtMat !== undefined ? svtMat.gpuRequiredTexels : entry.requiredTexels;
    const resMip = resDim > 0 ? Math.max(0, Math.round(Math.log2(maxDim / resDim))) : -1;
    const targetMip = Math.max(0, Math.round(Math.log2(maxDim / Math.max(4, targetDim))));
    materials.push({
      name: entry.name,
      slot: entry.slot,
      residentDimension: resDim,
      targetDimension: targetDim,
      residentMip: resMip,
      targetMip,
      requiredTexels,
      texelFactor: Number(entry.maxTexelFactor.toFixed(2)),
      visible: isVisible,
      format:
        !entry.hasAlbedo && !entry.hasArm && !entry.hasNormal
          ? 'untextured'
          : entry.svtEnabled
            ? 'svt'
            : entry.ntcMode === 'sample'
              ? 'ntc-sample'
              : entry.ntcMode === 'decode'
                ? 'ntc-decode'
                : entry.usesBcChannels
                  ? 'bc7-bc5'
                  : 'rgba8',
      loading: entry.loading,
    });
  }

  const isNtcSample = !isSvt && input.ntcSampleCount > 0;
  const isNtcDecode = !isSvt && !isNtcSample && input.ntcDecodeCount > 0;
  const isSvtNtc = isSvt && svtDiag?.sourceFormat === 'ntc-decode';
  let ntcDecodeLatentBytes = 0;
  if (isNtcDecode || isSvtNtc) {
    for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
      const e = input.materials[s];
      if (e?.alive && e.ntcGpu !== undefined) {
        ntcDecodeLatentBytes += e.ntcGpu.gpuBytes;
      }
    }
    if (input.ntcDecoder !== undefined) {
      ntcDecodeLatentBytes += input.ntcDecoder.scratchGpuBytes;
    }
  }

  const gpuTextureBytes = isSvt
    ? input.svtBank!.gpuBytes + ntcDecodeLatentBytes
    : isNtcSample
      ? input.ntcBank.gpuBytes
      : input.wholeMipArray.arrayGpuBytes + ntcDecodeLatentBytes;
  const peakGpuTextureBytes = Math.max(input.prevPeakGpuTextureBytes, gpuTextureBytes);

  let cpuTextureBytes = input.materialFloatsByteLength + input.wholeMipArray.queuedCpuBytes;
  for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
    const e = input.materials[s];
    if (e?.alive && e.ntcHeader !== undefined) {
      cpuTextureBytes += e.ntcHeader.rawInt8WeightWords.byteLength;
    }
  }
  if (input.svtBank !== undefined) {
    cpuTextureBytes += input.svtBank.cpuBytes;
  }
  const perfWithMem = performance as Performance & {
    readonly memory?: { readonly usedJSHeapSize?: number };
  };
  const cpuMemoryBytes = Math.max(
    cpuTextureBytes,
    Math.round(perfWithMem.memory?.usedJSHeapSize ?? 0) + cpuTextureBytes
  );
  const peakCpuMemoryBytes = Math.max(input.prevPeakCpuMemoryBytes, cpuMemoryBytes);

  const downloadsSnap = input.downloadMonitor.inspect();
  let full4kDownloadBytes = 0;
  let full4kGpuBytes = 0;
  const isBcFull = isSvt
    ? svtDiag?.sourceFormat === 'bc7-bc5'
    : input.wholeMipArray.compressionMode === 'bc7-bc5';
  const isNtcAny = isNtcSample || isNtcDecode || isSvtNtc;

  for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
    const e = input.materials[s];
    if (!e?.alive) {
      continue;
    }
    const matMaxDim = Math.max(4096, ...e.albedoMips.map((m) => m.width), e.ntcHeader?.width ?? 0);
    if (isNtcAny) {
      full4kDownloadBytes += e.ntcByteLength ?? e.ntcHeader?.totalFileBytes ?? 0;
      if (isNtcSample && e.ntcHeader !== undefined) {
        let lat = 0;
        for (const lm of e.ntcHeader.latentMipLayouts) {
          lat += lm.width * lm.height * 4 * e.ntcHeader.numLatentLayers;
        }
        full4kGpuBytes += lat;
      } else {
        full4kGpuBytes += computeArrayBytes(matMaxDim, 1, false);
      }
    } else if (isBcFull) {
      const sumBc = (list: readonly NanitePbrTextureMipEntry[]): number =>
        list.reduce(
          (acc, m) =>
            m.format === 'bc7-srgb' || m.format === 'bc7-linear' || m.format === 'bc5-linear'
              ? acc + (m.byteLength ?? 0)
              : acc,
          0
        );
      full4kDownloadBytes += sumBc(e.albedoMips) + sumBc(e.armMips) + sumBc(e.normalMips);
      full4kGpuBytes += computeArrayBytes(matMaxDim, 1, true);
    } else {
      const sumImg = (list: readonly NanitePbrTextureMipEntry[]): number =>
        list.reduce(
          (acc, m) =>
            m.format === 'image-srgb' || m.format === 'image-linear' ? acc + (m.byteLength ?? 0) : acc,
          0
        );
      full4kDownloadBytes += sumImg(e.albedoMips) + sumImg(e.armMips) + sumImg(e.normalMips);
      full4kGpuBytes += computeArrayBytes(matMaxDim, 1, false);
    }
  }

  return {
    peakGpuTextureBytes,
    peakCpuMemoryBytes,
    diagnostics: {
      activeMaterials: input.activeMaterialCount,
      arrayDimension: isSvt
        ? input.svtBank!.poolAtlasDimension
        : isNtcSample
          ? input.ntcBank.latentDimension
          : input.wholeMipArray.dimension,
      arrayLayers: isSvt
        ? input.svtBank!.poolSlotsCapacity
        : isNtcSample
          ? input.ntcBank.latentLayers
          : input.wholeMipArray.layers,
      compressionMode: isSvt
        ? 'svt'
        : isNtcSample
          ? 'ntc-sample'
          : isNtcDecode
            ? 'ntc-decode'
            : input.wholeMipArray.compressionMode,
      gpuTextureBytes,
      peakGpuTextureBytes,
      full4kGpuBytes,
      full4kDownloadBytes,
      cpuMemoryBytes,
      peakCpuMemoryBytes,
      downloadedBytes: Math.max(
        input.downloadedBytes + (isSvt ? input.svtBank!.downloadedBytes : 0),
        downloadsSnap.totalNetworkBytes + downloadsSnap.totalCacheBytes
      ),
      cachedHits: input.cachedHits + (isSvt ? input.svtBank!.cachedHits : 0),
      networkFetches: input.networkFetches + (isSvt ? input.svtBank!.networkFetches : 0),
      promotionCount: input.promotionCount + (isSvt ? input.svtBank!.poolGrowCount : 0),
      demotionCount: input.demotionCount + (isSvt ? input.svtBank!.poolShrinkCount : 0),
      activePromotions: input.activePromotions,
      materials,
      ...(svtDiag === undefined ? {} : { svt: svtDiag }),
      downloads: downloadsSnap,
    },
  };
}
