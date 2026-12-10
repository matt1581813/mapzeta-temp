// Display-stage blue-noise dither resources. 修改信息：Codex，2026-11-07 — 新增，替换带格子结构的交错梯度噪声。
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import { blueNoise64Base64 } from './blueNoise64Data.js';

/** Tile edge of the blue-noise table; shaders wrap pixel coordinates with `& 63`. */
export const blueNoiseSize = 64;
/** Golden-ratio conjugate. Adding it to every texel each frame keeps the spatial blue-noise spectrum while making the per-pixel sequence low-discrepancy in time, so successive frames average the grain out. */
export const blueNoiseFrameStep = 0.6180339887498949;

/**
 * Create the immutable 64x64 r8unorm blue-noise table.
 * @param backend Sole Scene GPU owner; the caller owns the texture and releases it with releaseTextureResource.
 * @returns Uploaded texture, sampled only with textureLoad.
 */
export function createBlueNoiseTexture(backend: WebGPUBackend): GPUTexture {
  const text = atob(blueNoise64Base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    bytes[i] = text.charCodeAt(i);
  }
  const texture = backend.createTextureResource({
    label: 'MapZeta display blue noise',
    size: [blueNoiseSize, blueNoiseSize],
    format: 'r8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  backend.device.queue.writeTexture({ texture }, bytes, { bytesPerRow: blueNoiseSize }, [
    blueNoiseSize,
    blueNoiseSize,
  ]);
  return texture;
}
