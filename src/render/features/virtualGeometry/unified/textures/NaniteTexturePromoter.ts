import type { NtcGpuDecoder } from '../../../../gpu/codecs/ntc/NtcGpuDecoder.js';
import { isAbortError, isPermanentHttpFailure } from '../../../../../shared/data/RequestRetryPolicy.js';
import type { NanitePbrTextureMipEntry } from '../../../../../shared/nanite/NanitePbrMaterial.js';
import { parseBcDds } from '../../../../../shared/textures/ddsReader.js';
import { unpackNtcLatentRange } from '../../../../../shared/textures/ntcReader.js';
import {
  MAX_PROMOTION_FAILURES,
  PROMOTION_RETRY_BACKOFF_BASE_MS,
  type NanitePbrMaterialEntry,
} from './NaniteTextureStreamingMath.js';
import { loadRgba8Tier, type NaniteTextureLoadContext } from './NaniteTextureTailLoader.js';
import type { PendingChannelSlice, PendingPromotionUpload } from './NaniteWholeMipArray.js';

export interface PendingNtcDecodeJob {
  readonly entry: NanitePbrMaterialEntry;
  readonly nextDim: number;
  readonly targetArrayDim: number;
  readonly colorMipIndex: number;
  tileX: number;
  tileY: number;
}

export interface NaniteTexturePromoteContext extends NaniteTextureLoadContext {
  readonly getNtcDecoder: () => NtcGpuDecoder | undefined;
  readonly enqueueNtcDecodeJob: (job: PendingNtcDecodeJob) => void;
  readonly onPromotionStarted: (nextDim: number) => void;
  readonly onPromotionCompleted: () => void;
  readonly finishPromotionTracking: (nextDim: number) => void;
}

async function promoteNtcSample(
  ctx: NaniteTexturePromoteContext,
  entry: NanitePbrMaterialEntry,
  signal: AbortSignal
): Promise<void> {
  if (entry.ntcHeader === undefined || entry.ntcUrl === undefined) {
    return;
  }
  const header = entry.ntcHeader;
  if (header.highResRange !== undefined) {
    const hiBuf = await ctx.fetcher.fetchRangeBytes(
      entry.ntcUrl,
      header.highResRange.startByte,
      header.highResRange.endByteExclusive,
      entry.cacheBinding,
      signal,
      25
    );
    if (ctx.isDestroyed() || !entry.alive || signal.aborted) {
      return;
    }
    const highResMips = unpackNtcLatentRange(
      header,
      hiBuf,
      header.highResRange.startByte,
      0,
      header.coarseStartLatentMip - 1
    );
    ctx.ntcBank.uploadHighResLatents(entry.slot, highResMips);
    ctx.ntcBank.flushUniforms();
  }
  entry.residentDimension = header.width;
  entry.displayDimLog2 = Math.log2(Math.max(4, header.width));
  entry.promotionFailureCount = 0;
  entry.promotionCooldownUntilMs = 0;
  entry.loading = false;
  ctx.onPromotionCompleted();
  ctx.writeAndFlushUniform(entry);
}

async function promoteNtcDecode(
  ctx: NaniteTexturePromoteContext,
  entry: NanitePbrMaterialEntry,
  nextDim: number,
  signal: AbortSignal
): Promise<boolean> {
  if (entry.ntcGpu === undefined) {
    return false;
  }
  const header = entry.ntcGpu.header;
  const colorMipIndex = header.colorMips.findIndex((cm) => cm.width === nextDim && cm.height === nextDim);
  if (colorMipIndex < 0) {
    entry.residentDimension = nextDim;
    entry.loading = false;
    ctx.writeAndFlushUniform(entry);
    return false;
  }
  const cm = header.colorMips[colorMipIndex]!;
  if (
    cm.latentMip < entry.ntcGpu.firstResidentLatentMip &&
    header.highResRange !== undefined &&
    entry.ntcUrl !== undefined
  ) {
    const hiBuf = await ctx.fetcher.fetchRangeBytes(
      entry.ntcUrl,
      header.highResRange.startByte,
      header.highResRange.endByteExclusive,
      entry.cacheBinding,
      signal,
      25
    );
    if (ctx.isDestroyed() || !entry.alive || signal.aborted) {
      return false;
    }
    const highResMips = unpackNtcLatentRange(
      header,
      hiBuf,
      header.highResRange.startByte,
      0,
      header.coarseStartLatentMip - 1
    );
    ctx.getNtcDecoder()?.upgradeMaterialGpuHighRes(entry.ntcGpu, highResMips);
  }
  const targetArrayDim = Math.min(entry.targetMaxDimension, Math.max(nextDim, entry.desiredDimension));
  ctx.enqueueNtcDecodeJob({
    entry,
    nextDim,
    targetArrayDim,
    colorMipIndex,
    tileX: 0,
    tileY: 0,
  });
  return true;
}

async function promoteBcSlices(
  ctx: NaniteTexturePromoteContext,
  entry: NanitePbrMaterialEntry,
  nextDim: number,
  signal: AbortSignal
): Promise<boolean> {
  const pick = (list: readonly NanitePbrTextureMipEntry[], formats: readonly string[]) =>
    list.find((m) => formats.includes(m.format) && m.width === nextDim);

  const alb = pick(entry.albedoMips, ['bc7-srgb', 'bc7-linear']);
  const arm = pick(entry.armMips, ['bc7-linear']);
  const nor = pick(entry.normalMips, ['bc5-linear']);
  const jobs: { channel: 'albedo' | 'arm' | 'normal'; mipEntry: NanitePbrTextureMipEntry }[] = [];
  if (alb !== undefined) {
    jobs.push({ channel: 'albedo', mipEntry: alb });
  }
  if (arm !== undefined) {
    jobs.push({ channel: 'arm', mipEntry: arm });
  }
  if (nor !== undefined) {
    jobs.push({ channel: 'normal', mipEntry: nor });
  }

  if (jobs.length === 0) {
    const prevLog2 =
      entry.displayDimLog2 > 0
        ? entry.displayDimLog2
        : Math.log2(Math.max(4, entry.residentDimension || nextDim));
    entry.residentDimension = nextDim;
    entry.displayDimLog2 = Math.min(prevLog2, Math.log2(Math.max(4, nextDim)));
    entry.loading = false;
    ctx.writeAndFlushUniform(entry);
    return false;
  }

  const fetched = await Promise.all(
    jobs.map(async (job) => ({
      channel: job.channel,
      raw: await ctx.fetcher.fetchRaw(
        job.mipEntry.url,
        entry.cacheBinding,
        signal,
        25,
        job.mipEntry.byteLength,
        job.mipEntry.width
      ),
    }))
  );
  if (ctx.isDestroyed() || !entry.alive || signal.aborted) {
    for (const item of fetched) {
      item.raw.release();
    }
    return false;
  }

  const channels: PendingChannelSlice[] = [];
  for (let i = 0; i < fetched.length; i++) {
    const item = fetched[i]!;
    let buf: ArrayBuffer;
    try {
      buf = await item.raw.toArrayBuffer();
    } finally {
      item.raw.release();
    }
    if (ctx.isDestroyed() || !entry.alive || signal.aborted) {
      for (let k = i + 1; k < fetched.length; k++) {
        fetched[k]!.raw.release();
      }
      return false;
    }
    const parsed = parseBcDds(buf);
    const level = parsed.levels[0]!;
    channels.push({
      channel: item.channel,
      width: level.width,
      height: level.height,
      bytesPerRow: level.bytesPerRow,
      data: level.data,
      nextRowPx: 0,
    });
    if (ctx.array.hasFramePump && nextDim >= 2048 && i + 1 < fetched.length) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  if (ctx.isDestroyed() || !entry.alive || signal.aborted) {
    return false;
  }

  const targetArrayDim = Math.min(entry.targetMaxDimension, Math.max(nextDim, entry.desiredDimension));
  const pendingJob: PendingPromotionUpload = {
    entry,
    nextDim,
    targetArrayDim,
    channels,
    channelIndex: 0,
  };

  if (ctx.array.hasFramePump && nextDim >= 1024) {
    ctx.array.enqueueUpload(pendingJob);
    return true;
  }

  if (nextDim > ctx.array.dimension) {
    ctx.array.cancelPendingResize();
    ctx.array.resizeSync(targetArrayDim, ctx.array.layers);
  }
  ctx.array.uploadBcSlicesSync(entry.slot, channels);
  const prevLog2 =
    entry.displayDimLog2 > 0
      ? entry.displayDimLog2
      : Math.log2(Math.max(4, entry.residentDimension || nextDim));
  entry.residentDimension = nextDim;
  entry.displayDimLog2 = Math.min(prevLog2, Math.log2(Math.max(4, nextDim)));
  entry.promotionFailureCount = 0;
  entry.promotionCooldownUntilMs = 0;
  entry.loading = false;
  ctx.onPromotionCompleted();
  ctx.writeAndFlushUniform(entry);
  return false;
}

function recordPromotionFailure(
  entry: NanitePbrMaterialEntry,
  failedDim: number,
  error: unknown,
  nowMs: number
): void {
  if (isPermanentHttpFailure(error)) {
    entry.failedPromotionMinDim = Math.min(entry.failedPromotionMinDim, failedDim);
    entry.promotionFailureCount = 0;
    entry.promotionCooldownUntilMs = 0;
    return;
  }
  entry.promotionFailureCount++;
  if (entry.promotionFailureCount >= MAX_PROMOTION_FAILURES) {
    entry.failedPromotionMinDim = Math.min(entry.failedPromotionMinDim, failedDim);
    entry.promotionCooldownUntilMs = 0;
  } else {
    const backoffMs = PROMOTION_RETRY_BACKOFF_BASE_MS * 2 ** (entry.promotionFailureCount - 1);
    entry.promotionCooldownUntilMs = nowMs + backoffMs;
  }
}

/**
 * Promote a resident material to the next higher mip tier across NTC sample, NTC decode, BC, or RGBA8 paths.
 */
export async function promoteMaterial(
  ctx: NaniteTexturePromoteContext,
  entry: NanitePbrMaterialEntry,
  nextDim: number,
  nowMs?: number
): Promise<void> {
  const currentNowMs = nowMs ?? performance.now();
  if (
    ctx.isDestroyed() ||
    !entry.alive ||
    entry.loading ||
    nextDim >= entry.failedPromotionMinDim ||
    currentNowMs < entry.promotionCooldownUntilMs
  ) {
    return;
  }
  entry.loading = true;
  ctx.onPromotionStarted(nextDim);
  const signal = entry.controller.signal;
  let handedOffToQueue = false;
  try {
    if (entry.ntcMode === 'sample' && entry.ntcHeader !== undefined && entry.ntcUrl !== undefined) {
      await promoteNtcSample(ctx, entry, signal);
      return;
    }

    if (entry.ntcMode === 'decode' && entry.ntcGpu !== undefined) {
      handedOffToQueue = await promoteNtcDecode(ctx, entry, nextDim, signal);
      return;
    }

    if (entry.usesBcChannels) {
      handedOffToQueue = await promoteBcSlices(ctx, entry, nextDim, signal);
      return;
    }

    await loadRgba8Tier(ctx, entry, nextDim, signal);
    if (!ctx.isDestroyed() && entry.alive && !signal.aborted) {
      entry.promotionFailureCount = 0;
      entry.promotionCooldownUntilMs = 0;
      ctx.onPromotionCompleted();
    }
  } catch (error) {
    if (entry.alive) {
      entry.loading = false;
      if (!ctx.isDestroyed() && !signal.aborted && !isAbortError(error)) {
        recordPromotionFailure(entry, nextDim, error, nowMs ?? performance.now());
      }
    }
  } finally {
    if (!handedOffToQueue) {
      ctx.finishPromotionTracking(nextDim);
    }
  }
}

/**
 * Lazily fetch and attach high-resolution NTC latent mips when an SVT NTC material requests fine tiles.
 */
export async function upgradeSvtNtcHighResLatents(
  ctx: NaniteTexturePromoteContext,
  entry: NanitePbrMaterialEntry
): Promise<void> {
  if (
    ctx.isDestroyed() ||
    !entry.alive ||
    entry.ntcGpu === undefined ||
    entry.ntcHeader === undefined ||
    entry.ntcHeader.highResRange === undefined ||
    entry.ntcUrl === undefined ||
    entry.failedPromotionMinDim <= entry.targetMaxDimension ||
    performance.now() < entry.promotionCooldownUntilMs
  ) {
    return;
  }
  const header = entry.ntcHeader;
  const highResRange = header.highResRange;
  if (highResRange === undefined) {
    return;
  }
  const signal = entry.controller.signal;
  if (entry.ntcGpu.firstResidentLatentMip === 0) {
    return;
  }
  try {
    const hiBuf = await ctx.fetcher.fetchRangeBytes(
      entry.ntcUrl,
      highResRange.startByte,
      highResRange.endByteExclusive,
      entry.cacheBinding,
      signal,
      25
    );
    if (ctx.isDestroyed() || !entry.alive || signal.aborted || entry.ntcGpu === undefined) {
      return;
    }
    const highResMips = unpackNtcLatentRange(
      header,
      hiBuf,
      highResRange.startByte,
      0,
      header.coarseStartLatentMip - 1
    );
    ctx.getNtcDecoder()?.upgradeMaterialGpuHighRes(entry.ntcGpu, highResMips);
    entry.promotionFailureCount = 0;
    entry.promotionCooldownUntilMs = 0;
  } catch (error) {
    if (!ctx.isDestroyed() && entry.alive && !signal.aborted && !isAbortError(error)) {
      recordPromotionFailure(entry, entry.targetMaxDimension, error, performance.now());
    }
  }
}
