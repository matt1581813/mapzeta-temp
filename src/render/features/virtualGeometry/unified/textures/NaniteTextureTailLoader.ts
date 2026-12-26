import type { WebGPUBackend } from '../../../../gpu/WebGPUBackend.js';
import { NTC_DECODE_TILE_SIZE, type NtcGpuDecoder } from '../../../../gpu/codecs/ntc/NtcGpuDecoder.js';
import type { NtcTextureBank } from '../../../../gpu/textures/NtcTextureBank.js';
import type { NanitePbrTextureMipEntry } from '../../../../../shared/nanite/NanitePbrMaterial.js';
import { parseBcDds } from '../../../../../shared/textures/ddsReader.js';
import { parseNtcBinary } from '../../../../../shared/textures/ntcReader.js';
import type { NaniteSvtBank } from './svt/NaniteSvtBank.js';
import type { NaniteTextureFetcher } from './NaniteTextureFetcher.js';
import type { NanitePbrMaterialEntry } from './NaniteTextureStreamingMath.js';
import type { NaniteWholeMipArray } from './NaniteWholeMipArray.js';

export interface NaniteTextureLoadContext {
  readonly backend: WebGPUBackend;
  readonly array: NaniteWholeMipArray;
  readonly fetcher: NaniteTextureFetcher;
  readonly ntcBank: NtcTextureBank;
  readonly getSvtBank: () => NaniteSvtBank | undefined;
  readonly ensureNtcDecoder: () => Promise<NtcGpuDecoder>;
  readonly isDestroyed: () => boolean;
  readonly writeAndFlushUniform: (entry: NanitePbrMaterialEntry) => void;
  readonly onUpgradeSvtNtcHighRes: (entry: NanitePbrMaterialEntry) => void;
}

function pickImageMipUrl(
  mips: readonly NanitePbrTextureMipEntry[],
  fallbackUrl: string | undefined,
  targetDim: number
): string | undefined {
  const imgMips = mips.filter((m) => m.format === 'image-srgb' || m.format === 'image-linear');
  if (imgMips.length > 0) {
    const exact = imgMips.find((m) => m.width === targetDim);
    if (exact !== undefined) {
      return exact.url;
    }
    const below = imgMips.filter((m) => m.width <= targetDim);
    if (below.length > 0) {
      below.sort((a, b) => b.width - a.width);
      return below[0]!.url;
    }
    return imgMips[imgMips.length - 1]!.url;
  }
  return fallbackUrl;
}

function pickSvtBcTailMips(
  mips: readonly NanitePbrTextureMipEntry[],
  tailDim: number,
  predicate: (m: NanitePbrTextureMipEntry) => boolean
): NanitePbrTextureMipEntry[] {
  const matched = mips.filter(predicate);
  const withinTail = matched.filter((m) => m.width <= tailDim);
  if (withinTail.length > 0) {
    return withinTail;
  }
  if (matched.length === 0) {
    return [];
  }
  const sorted = [...matched].sort((a, b) => a.width - b.width);
  return [sorted[0]!];
}

async function loadSvtNtcTail(
  ctx: NaniteTextureLoadContext,
  svt: NaniteSvtBank,
  entry: NanitePbrMaterialEntry,
  signal: AbortSignal
): Promise<void> {
  if (entry.ntcUrl === undefined) {
    return;
  }
  const svtLayer = svt.getSvtLayerIndex(entry.slot);
  const tailDim = svt.tailDimension;
  const { header, coarseMips, firstLatentMip } = await ctx.fetcher.fetchNtcHeaderAndTail(
    entry.ntcUrl,
    entry.cacheBinding,
    signal,
    entry.svtNtcTileUrlTemplate !== undefined ? tailDim : undefined
  );
  if (ctx.isDestroyed() || !entry.alive || signal.aborted) {
    return;
  }
  entry.ntcHeader = header;
  const decoder = await ctx.ensureNtcDecoder();
  if (ctx.isDestroyed() || !entry.alive || signal.aborted) {
    return;
  }
  const ntcGpu = decoder.createMaterialGpuFromTail(entry.name, header, coarseMips, firstLatentMip);
  entry.ntcGpu = ntcGpu;

  const enc = ctx.backend.device.createCommandEncoder({
    label: `nanite svt ntc initial tail ${entry.name}`,
  });
  decoder.resetFrameCursor();
  for (let m = 0; m < header.colorMips.length; m++) {
    const cm = header.colorMips[m]!;
    if (cm.width > tailDim || cm.width < 4) {
      continue;
    }
    const dstMipLevel = Math.round(Math.log2(tailDim / cm.width));
    if (dstMipLevel < 0 || dstMipLevel >= svt.tailAlbedoTex.mipLevelCount) {
      continue;
    }
    decoder.encodeDecodeTile(enc, ntcGpu, m, 0, 0, cm.width, cm.height, {
      albedoArray: svt.tailAlbedoTex,
      armArray: svt.tailArmTex,
      normalArray: svt.tailNormalTex,
      arrayLayer: svtLayer,
      dstMipLevel,
    });
  }
  ctx.backend.device.queue.submit([enc.finish()]);
  if (entry.svtNtcTileUrlTemplate !== undefined) {
    decoder.releaseLatentsForPatchOnly(ntcGpu);
  }

  svt.attachNtcMaterial(
    entry.slot,
    ntcGpu,
    entry.svtNtcTileUrlTemplate === undefined
      ? () => {
          ctx.onUpgradeSvtNtcHighRes(entry);
        }
      : undefined
  );
  entry.hasAlbedo = true;
  entry.hasArm = true;
  entry.hasNormal = true;
  svt.markMaterialTailReady(entry.slot);
  entry.residentDimension = tailDim;
  entry.desiredDimension = tailDim;
  entry.displayDimLog2 = Math.log2(tailDim);
  entry.loading = false;
}

async function loadSvtRgba8Tail(
  ctx: NaniteTextureLoadContext,
  svt: NaniteSvtBank,
  entry: NanitePbrMaterialEntry,
  signal: AbortSignal
): Promise<void> {
  const svtLayer = svt.getSvtLayerIndex(entry.slot);
  const tailDim = svt.tailDimension;
  const channels: { channel: 'albedo' | 'arm' | 'normal'; url: string }[] = [];
  const albUrl = pickImageMipUrl(entry.albedoMips, entry.fallbackAlbedoUrl, tailDim);
  const armUrl = pickImageMipUrl(entry.armMips, entry.fallbackArmUrl, tailDim);
  const norUrl = pickImageMipUrl(entry.normalMips, entry.fallbackNormalUrl, tailDim);
  if (albUrl !== undefined) {
    channels.push({ channel: 'albedo', url: albUrl });
  }
  if (armUrl !== undefined) {
    channels.push({ channel: 'arm', url: armUrl });
  }
  if (norUrl !== undefined) {
    channels.push({ channel: 'normal', url: norUrl });
  }
  const decoded = await Promise.all(
    channels.map(async (c) => {
      const bytes = await ctx.fetcher.fetchBytes(c.url, entry.cacheBinding, signal, 10);
      const bitmap = await createImageBitmap(new Blob([bytes]));
      return { channel: c.channel, bitmap };
    })
  );
  if (ctx.isDestroyed() || !entry.alive || signal.aborted) {
    for (const d of decoded) {
      d.bitmap.close();
    }
    return;
  }
  try {
    for (const d of decoded) {
      const getDstTex = (): GPUTexture =>
        d.channel === 'albedo'
          ? svt.tailAlbedoTex
          : d.channel === 'arm'
            ? svt.tailArmTex
            : svt.tailNormalTex;
      await ctx.array.uploadBitmapWithMipmaps(getDstTex, svtLayer, d.bitmap, signal, tailDim);
      if (d.channel === 'albedo') {
        entry.hasAlbedo = true;
      }
      if (d.channel === 'arm') {
        entry.hasArm = true;
      }
      if (d.channel === 'normal') {
        entry.hasNormal = true;
      }
    }
  } finally {
    for (const d of decoded) {
      d.bitmap.close();
    }
  }
  svt.markMaterialTailReady(entry.slot);
  entry.residentDimension = tailDim;
  entry.desiredDimension = tailDim;
  entry.displayDimLog2 = Math.log2(tailDim);
  entry.loading = false;
}

async function loadSvtBcTail(
  ctx: NaniteTextureLoadContext,
  svt: NaniteSvtBank,
  entry: NanitePbrMaterialEntry,
  signal: AbortSignal
): Promise<void> {
  const tailDim = svt.tailDimension;
  const albedoTail = pickSvtBcTailMips(
    entry.albedoMips,
    tailDim,
    (m) => m.format === 'bc7-srgb' || m.format === 'bc7-linear'
  );
  const armTail = pickSvtBcTailMips(entry.armMips, tailDim, (m) => m.format === 'bc7-linear');
  const normalTail = pickSvtBcTailMips(entry.normalMips, tailDim, (m) => m.format === 'bc5-linear');

  const allJobs: { channel: 'albedo' | 'arm' | 'normal'; mipEntry: NanitePbrTextureMipEntry }[] = [];
  for (const m of albedoTail) {
    allJobs.push({ channel: 'albedo', mipEntry: m });
  }
  for (const m of armTail) {
    allJobs.push({ channel: 'arm', mipEntry: m });
  }
  for (const m of normalTail) {
    allJobs.push({ channel: 'normal', mipEntry: m });
  }

  const loaded = await Promise.all(
    allJobs.map(async (job) => {
      const bytes = await ctx.fetcher.fetchBytes(
        job.mipEntry.url,
        entry.cacheBinding,
        signal,
        10,
        job.mipEntry.byteLength,
        job.mipEntry.width
      );
      return { channel: job.channel, parsed: parseBcDds(bytes) };
    })
  );
  if (ctx.isDestroyed() || !entry.alive || signal.aborted) {
    return;
  }

  for (const item of loaded) {
    svt.uploadTailLevels(entry.slot, item.channel, item.parsed.levels);
    if (item.channel === 'albedo') {
      entry.hasAlbedo = true;
    }
    if (item.channel === 'arm') {
      entry.hasArm = true;
    }
    if (item.channel === 'normal') {
      entry.hasNormal = true;
    }
  }
  svt.markMaterialTailReady(entry.slot);
  entry.residentDimension = tailDim;
  entry.desiredDimension = tailDim;
  entry.displayDimLog2 = Math.log2(tailDim);
  entry.loading = false;
}

async function loadNtcSampleTail(
  ctx: NaniteTextureLoadContext,
  entry: NanitePbrMaterialEntry,
  signal: AbortSignal
): Promise<void> {
  if (entry.ntcUrl === undefined) {
    return;
  }
  if (!entry.streaming) {
    const bytes = await ctx.fetcher.fetchBytes(entry.ntcUrl, entry.cacheBinding, signal, 10);
    if (ctx.isDestroyed() || !entry.alive || signal.aborted) {
      return;
    }
    const parsed = parseNtcBinary(bytes);
    entry.ntcHeader = parsed;
    ctx.ntcBank.uploadParsedMaterial(entry.slot, parsed);
    ctx.ntcBank.flushUniforms();
    entry.hasAlbedo = true;
    entry.hasArm = true;
    entry.hasNormal = true;
    entry.residentDimension = parsed.width;
    entry.desiredDimension = parsed.width;
    entry.displayDimLog2 = Math.log2(Math.max(4, parsed.width));
    entry.loading = false;
    ctx.writeAndFlushUniform(entry);
    return;
  }

  const { header, coarseMips } = await ctx.fetcher.fetchNtcHeaderAndTail(
    entry.ntcUrl,
    entry.cacheBinding,
    signal
  );
  if (ctx.isDestroyed() || !entry.alive || signal.aborted) {
    return;
  }
  entry.ntcHeader = header;
  ctx.ntcBank.uploadCoarseTail(entry.slot, header, coarseMips);
  ctx.ntcBank.flushUniforms();
  entry.hasAlbedo = true;
  entry.hasArm = true;
  entry.hasNormal = true;
  entry.residentDimension = header.coarseMaxColorDim;
  entry.desiredDimension = header.coarseMaxColorDim;
  entry.displayDimLog2 = Math.log2(Math.max(4, header.coarseMaxColorDim));
  entry.loading = false;
  ctx.writeAndFlushUniform(entry);
}

async function loadNtcDecodeTail(
  ctx: NaniteTextureLoadContext,
  entry: NanitePbrMaterialEntry,
  maxDim: number,
  signal: AbortSignal
): Promise<void> {
  if (entry.ntcUrl === undefined) {
    return;
  }
  const { header, coarseMips } = await ctx.fetcher.fetchNtcHeaderAndTail(
    entry.ntcUrl,
    entry.cacheBinding,
    signal
  );
  if (ctx.isDestroyed() || !entry.alive || signal.aborted) {
    return;
  }
  entry.ntcHeader = header;
  const decoder = await ctx.ensureNtcDecoder();
  if (ctx.isDestroyed() || !entry.alive || signal.aborted) {
    return;
  }
  const ntcGpu = decoder.createMaterialGpuFromTail(entry.name, header, coarseMips);
  entry.ntcGpu = ntcGpu;

  const initDim = Math.min(header.coarseMaxColorDim, Math.max(4, maxDim));
  if (initDim > ctx.array.dimension) {
    ctx.array.cancelPendingResize();
    ctx.array.resizeSync(initDim, ctx.array.layers);
  }

  const enc = ctx.backend.device.createCommandEncoder({
    label: `nanite ntc initial tail ${entry.name}`,
  });
  decoder.resetFrameCursor();
  for (let m = 0; m < header.colorMips.length; m++) {
    const cm = header.colorMips[m]!;
    if (cm.width > initDim) {
      continue;
    }
    const dstMipLevel = Math.round(Math.log2(ctx.array.dimension / cm.width));
    if (dstMipLevel < 0 || dstMipLevel >= ctx.array.albedoTexture.mipLevelCount) {
      continue;
    }
    for (let ty = 0; ty < cm.height; ty += NTC_DECODE_TILE_SIZE) {
      for (let tx = 0; tx < cm.width; tx += NTC_DECODE_TILE_SIZE) {
        decoder.encodeDecodeTile(
          enc,
          ntcGpu,
          m,
          tx,
          ty,
          Math.min(NTC_DECODE_TILE_SIZE, cm.width - tx),
          Math.min(NTC_DECODE_TILE_SIZE, cm.height - ty),
          {
            albedoArray: ctx.array.albedoTexture,
            armArray: ctx.array.armTexture,
            normalArray: ctx.array.normalTexture,
            arrayLayer: entry.slot,
            dstMipLevel,
          }
        );
      }
    }
  }
  ctx.backend.device.queue.submit([enc.finish()]);

  entry.hasAlbedo = true;
  entry.hasArm = true;
  entry.hasNormal = true;
  entry.residentDimension = initDim;
  entry.displayDimLog2 = Math.log2(Math.max(4, initDim));
  entry.loading = false;
  ctx.writeAndFlushUniform(entry);
}

async function loadBcTail(
  ctx: NaniteTextureLoadContext,
  entry: NanitePbrMaterialEntry,
  maxDim: number,
  signal: AbortSignal
): Promise<void> {
  const albedoTail = entry.albedoMips.filter(
    (m) => (m.format === 'bc7-srgb' || m.format === 'bc7-linear') && m.width <= maxDim
  );
  const armTail = entry.armMips.filter((m) => m.format === 'bc7-linear' && m.width <= maxDim);
  const normalTail = entry.normalMips.filter((m) => m.format === 'bc5-linear' && m.width <= maxDim);

  const allJobs: { channel: 'albedo' | 'arm' | 'normal'; mipEntry: NanitePbrTextureMipEntry }[] = [];
  for (const m of albedoTail) {
    allJobs.push({ channel: 'albedo', mipEntry: m });
  }
  for (const m of armTail) {
    allJobs.push({ channel: 'arm', mipEntry: m });
  }
  for (const m of normalTail) {
    allJobs.push({ channel: 'normal', mipEntry: m });
  }

  if (allJobs.length === 0) {
    entry.residentDimension = maxDim;
    entry.displayDimLog2 = Math.log2(Math.max(4, maxDim));
    entry.loading = false;
    ctx.writeAndFlushUniform(entry);
    return;
  }

  let maxLoadedDim = 4;
  for (const j of allJobs) {
    if (j.mipEntry.width > maxLoadedDim) {
      maxLoadedDim = j.mipEntry.width;
    }
  }

  const loaded = await Promise.all(
    allJobs.map(async (job) => {
      const bytes = await ctx.fetcher.fetchBytes(
        job.mipEntry.url,
        entry.cacheBinding,
        signal,
        10,
        job.mipEntry.byteLength,
        job.mipEntry.width
      );
      return { channel: job.channel, parsed: parseBcDds(bytes) };
    })
  );
  if (ctx.isDestroyed() || !entry.alive || signal.aborted) {
    return;
  }

  if (maxLoadedDim > ctx.array.dimension) {
    ctx.array.cancelPendingResize();
    ctx.array.resizeSync(maxLoadedDim, ctx.array.layers);
  }

  for (const item of loaded) {
    ctx.array.uploadBcLevelsSync(item.channel, entry.slot, item.parsed.levels);
    if (item.channel === 'albedo') {
      entry.hasAlbedo = true;
    }
    if (item.channel === 'arm') {
      entry.hasArm = true;
    }
    if (item.channel === 'normal') {
      entry.hasNormal = true;
    }
  }

  entry.residentDimension = maxLoadedDim;
  entry.displayDimLog2 = Math.log2(Math.max(4, maxLoadedDim));
  entry.loading = false;
  ctx.writeAndFlushUniform(entry);
}

/**
 * Fetch and upload an RGBA8 image tier (initial tail or promoted mip) with GPU mipmaps.
 */
export async function loadRgba8Tier(
  ctx: NaniteTextureLoadContext,
  entry: NanitePbrMaterialEntry,
  targetDim: number,
  signal: AbortSignal
): Promise<void> {
  if (ctx.array.compressionMode !== 'rgba8') {
    const wasInitial = entry.residentDimension === 0;
    entry.residentDimension = targetDim;
    if (wasInitial) {
      entry.displayDimLog2 = Math.log2(Math.max(4, targetDim));
    }
    entry.loading = false;
    ctx.writeAndFlushUniform(entry);
    return;
  }

  const albUrl = pickImageMipUrl(entry.albedoMips, entry.fallbackAlbedoUrl, targetDim);
  const armUrl = pickImageMipUrl(entry.armMips, entry.fallbackArmUrl, targetDim);
  const norUrl = pickImageMipUrl(entry.normalMips, entry.fallbackNormalUrl, targetDim);

  const channels: { channel: 'albedo' | 'arm' | 'normal'; url: string }[] = [];
  if (albUrl !== undefined) {
    channels.push({ channel: 'albedo', url: albUrl });
  }
  if (armUrl !== undefined) {
    channels.push({ channel: 'arm', url: armUrl });
  }
  if (norUrl !== undefined) {
    channels.push({ channel: 'normal', url: norUrl });
  }

  if (channels.length === 0) {
    const wasInitial = entry.residentDimension === 0;
    entry.residentDimension = targetDim;
    if (wasInitial) {
      entry.displayDimLog2 = Math.log2(Math.max(4, targetDim));
    }
    entry.loading = false;
    ctx.writeAndFlushUniform(entry);
    return;
  }

  const decoded = await Promise.all(
    channels.map(async (c) => {
      const bytes = await ctx.fetcher.fetchBytes(c.url, entry.cacheBinding, signal, 15);
      const blob = new Blob([bytes]);
      const bitmap = await createImageBitmap(blob);
      return { channel: c.channel, bitmap };
    })
  );

  if (ctx.isDestroyed() || !entry.alive || signal.aborted) {
    for (const d of decoded) {
      d.bitmap.close();
    }
    return;
  }

  try {
    let maxDim = 4;
    for (const d of decoded) {
      const dim = Math.min(
        ctx.backend.device.limits.maxTextureDimension2D,
        1 << Math.round(Math.log2(Math.max(4, Math.max(d.bitmap.width, d.bitmap.height))))
      );
      if (dim > maxDim) {
        maxDim = dim;
      }
    }
    if (maxDim > ctx.array.dimension) {
      ctx.array.cancelPendingResize();
      ctx.array.resizeSync(maxDim, ctx.array.layers);
    }

    for (const d of decoded) {
      await ctx.array.uploadBitmapWithMipmaps(
        ctx.array.getChannelTexture(d.channel),
        entry.slot,
        d.bitmap,
        signal
      );
      if (d.channel === 'albedo') {
        entry.hasAlbedo = true;
      }
      if (d.channel === 'arm') {
        entry.hasArm = true;
      }
      if (d.channel === 'normal') {
        entry.hasNormal = true;
      }
    }
    const wasInitial = entry.residentDimension === 0;
    const prevLog2 =
      entry.displayDimLog2 > 0
        ? entry.displayDimLog2
        : Math.log2(Math.max(4, entry.residentDimension || maxDim));
    entry.residentDimension = maxDim;
    entry.displayDimLog2 = wasInitial
      ? Math.log2(Math.max(4, maxDim))
      : Math.min(prevLog2, Math.log2(Math.max(4, maxDim)));
    entry.loading = false;
    ctx.writeAndFlushUniform(entry);
  } finally {
    for (const d of decoded) {
      d.bitmap.close();
    }
  }
}

/**
 * Load the resident low-resolution tail for a newly registered material across SVT, NTC, BC, or RGBA8 backends.
 */
export async function loadInitialResidentTail(
  ctx: NaniteTextureLoadContext,
  entry: NanitePbrMaterialEntry,
  maxDim: number
): Promise<void> {
  const signal = entry.controller.signal;
  const svt = ctx.getSvtBank();
  if (entry.svtEnabled && svt !== undefined) {
    if (entry.svtSourceFormat === 'ntc-decode' && entry.ntcUrl !== undefined) {
      await loadSvtNtcTail(ctx, svt, entry, signal);
      return;
    }
    if (entry.svtSourceFormat === 'rgba8') {
      await loadSvtRgba8Tail(ctx, svt, entry, signal);
      return;
    }
    await loadSvtBcTail(ctx, svt, entry, signal);
    return;
  }

  if (entry.ntcMode === 'sample' && entry.ntcUrl !== undefined) {
    await loadNtcSampleTail(ctx, entry, signal);
    return;
  }

  if (entry.ntcMode === 'decode' && entry.ntcUrl !== undefined) {
    await loadNtcDecodeTail(ctx, entry, maxDim, signal);
    return;
  }

  if (entry.usesBcChannels) {
    await loadBcTail(ctx, entry, maxDim, signal);
    return;
  }

  await loadRgba8Tier(ctx, entry, maxDim, signal);
}
