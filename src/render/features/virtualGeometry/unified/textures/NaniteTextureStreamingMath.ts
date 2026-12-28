import { Cartesian3, Matrix4, type BoundingSphere } from '@cesium/core';
import type { NtcDecodedMaterialGpu } from '../../../../gpu/codecs/ntc/NtcGpuDecoder.js';
import type { CacheBinding } from '../../../../resources/CacheByteClient.js';
import type {
  NanitePbrNtcMode,
  NanitePbrTextureMipEntry,
} from '../../../../../shared/nanite/NanitePbrMaterial.js';
import type { ParsedNtcHeader } from '../../../../../shared/textures/ntcReader.js';
import type { NaniteSvtSourceFormat } from './svt/NaniteSvtBank.js';

export const INITIAL_LAYER_CAPACITY = 4;
export const INITIAL_ARRAY_DIMENSION = 256;
export const STREAM_EVAL_INTERVAL_MS = 100;
export const DEMOTE_HYSTERESIS_MS = 2200;
export const MIP_FADE_IN_SPEED_MIPS_PER_SEC = 3.2;
export const MIP_FADE_OUT_WINDOW_MS = 320;
export const ANISO_TEXEL_HEADROOM = 1.0;
export const PROMOTE_HYSTERESIS_FACTOR = 1.46;
export const DEMOTE_HYSTERESIS_FACTOR = 0.64;
export const HIDDEN_PRIMITIVE_SCALE = 0.5;
export const MAX_CONCURRENT_PROMOTIONS_SMALL = 2;
export const MAX_CONCURRENT_PROMOTIONS_LARGE = 1;
export const SHRINK_CAMERA_IDLE_MS = 450;
export const MAX_PROMOTION_FAILURES = 3;
export const PROMOTION_RETRY_BACKOFF_BASE_MS = 1500;

export interface FrustumPlane {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly w: number;
}

export interface MaterialLocalBox {
  readonly worldMatrix: Matrix4;
  readonly invWorldMatrix: Matrix4;
  readonly aabbMin: readonly [number, number, number];
  readonly aabbMax: readonly [number, number, number];
  readonly worldScale: number;
}

export interface MaterialBoundRegion {
  readonly sphere: BoundingSphere;
  readonly texelFactor: number;
  readonly localBox: MaterialLocalBox | undefined;
}

export interface NanitePbrMaterialEntry {
  readonly slot: number;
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
  readonly uvScaleOffset: readonly [number, number, number, number];
  readonly albedoMips: readonly NanitePbrTextureMipEntry[];
  readonly armMips: readonly NanitePbrTextureMipEntry[];
  readonly normalMips: readonly NanitePbrTextureMipEntry[];
  readonly fallbackAlbedoUrl: string | undefined;
  readonly fallbackArmUrl: string | undefined;
  readonly fallbackNormalUrl: string | undefined;
  readonly ntcUrl: string | undefined;
  readonly ntcByteLength: number | undefined;
  readonly ntcMode: NanitePbrNtcMode;
  svtEnabled: boolean;
  readonly svtSourceFormat: NaniteSvtSourceFormat;
  readonly svtTileUrlTemplate: string | undefined;
  readonly svtImageTileUrlTemplate: string | undefined;
  readonly svtNtcTileUrlTemplate: string | undefined;
  usesBcChannels: boolean;
  readonly streaming: boolean;
  readonly initialMaxDimension: number;
  readonly targetMaxDimension: number;
  readonly lodBias: number;
  readonly cacheBinding: CacheBinding | undefined;
  readonly bounds: MaterialBoundRegion[];
  ntcHeader: ParsedNtcHeader | undefined;
  ntcGpu: NtcDecodedMaterialGpu | undefined;
  hasAlbedo: boolean;
  hasArm: boolean;
  hasNormal: boolean;
  residentDimension: number;
  displayDimLog2: number;
  desiredDimension: number;
  requiredTexels: number;
  maxTexelFactor: number;
  visible: boolean;
  belowDesiredSinceMs: number | undefined;
  promotionFailureCount: number;
  promotionCooldownUntilMs: number;
  failedPromotionMinDim: number;
  loading: boolean;
  controller: AbortController;
  alive: boolean;
}

export interface StreamingEvalScratch {
  readonly camPos: Cartesian3;
  readonly camLocal: Cartesian3;
  readonly localPlanes: { x: number; y: number; z: number; w: number }[];
}

export function createStreamingEvalScratch(): StreamingEvalScratch {
  return {
    camPos: new Cartesian3(),
    camLocal: new Cartesian3(),
    localPlanes: Array.from({ length: 6 }, () => ({ x: 0, y: 0, z: 0, w: 0 })),
  };
}

export function mipCountForDimension(dim: number, isBc: boolean): number {
  const full = Math.floor(Math.log2(Math.max(4, dim))) + 1;
  // BC7/BC5 block size is 4x4: cap the mip chain at 4x4 so every level is block-aligned on all drivers.
  return isBc ? Math.max(1, full - 2) : Math.max(1, full);
}

export function computeArrayBytes(dim: number, layers: number, isBc: boolean): number {
  const mips = mipCountForDimension(dim, isBc);
  const bytesPerPixelOrBlock = isBc ? 16 : 4;
  let perLayer = 0;
  for (let m = 0; m < mips; m++) {
    const w = Math.max(isBc ? 4 : 1, dim >> m);
    const h = w;
    perLayer += isBc
      ? Math.ceil(w / 4) * Math.ceil(h / 4) * bytesPerPixelOrBlock
      : w * h * bytesPerPixelOrBlock;
  }
  // 3 texture arrays: albedo, arm, normal.
  return perLayer * layers * 3;
}

/**
 * Compute required power-of-2 texture resolution from true 1:1 screen-space texel density:
 *   requiredTexels = (texelFactor * 0.5 * projectionY * viewportHeight / surfaceDist) * 2^(-lodBias) * headroom
 * clamped to [minDim, maxDim].
 */
export function computeRequiredTexels(
  texelFactorMetersPerUv: number,
  surfaceDistMeters: number,
  projectionY: number,
  viewportHeight: number,
  lodBias: number
): number {
  const focalPx = 0.5 * projectionY * viewportHeight;
  const dist = Math.max(surfaceDistMeters, 0.15);
  return ((texelFactorMetersPerUv * focalPx) / dist) * Math.pow(2, -lodBias) * ANISO_TEXEL_HEADROOM;
}

export function dimensionForRequiredTexels(requiredTexels: number, minDim: number, maxDim: number): number {
  let target = Math.max(4, minDim);
  // Nearest-mip rounding (+0.5 mip threshold = target * sqrt(2)), matching Camera SVT floor(log2(rho) + 0.5).
  while (target < maxDim && requiredTexels > target * Math.SQRT2) {
    target *= 2;
  }
  return Math.min(maxDim, Math.max(minDim, target));
}

export function pickNextUpgradeDimension(currentDim: number, desiredDim: number, maxDim: number): number {
  const capped = Math.min(desiredDim, maxDim);
  if (currentDim >= capped) {
    return currentDim;
  }
  return Math.min(Math.max(4, currentDim) * 2, capped);
}

export function aabbIntersectsLocalPlanes(
  aabbMin: readonly [number, number, number],
  aabbMax: readonly [number, number, number],
  localPlanes: readonly { x: number; y: number; z: number; w: number }[],
  planeCount: number
): boolean {
  for (let i = 0; i < planeCount; i++) {
    const p = localPlanes[i]!;
    const px = p.x >= 0 ? aabbMax[0] : aabbMin[0];
    const py = p.y >= 0 ? aabbMax[1] : aabbMin[1];
    const pz = p.z >= 0 ? aabbMax[2] : aabbMin[2];
    if (p.x * px + p.y * py + p.z * pz + p.w < 0) {
      return false;
    }
  }
  return true;
}

export function transformPlanesToLocal(
  worldPlanes: readonly FrustumPlane[],
  worldMatrix: Matrix4,
  out: { x: number; y: number; z: number; w: number }[]
): number {
  const count = Math.min(worldPlanes.length, out.length);
  const m = worldMatrix;
  for (let i = 0; i < count; i++) {
    const p = worldPlanes[i]!;
    const dst = out[i]!;
    dst.x = p.x * m[0]! + p.y * m[1]! + p.z * m[2]! + p.w * m[3]!;
    dst.y = p.x * m[4]! + p.y * m[5]! + p.z * m[6]! + p.w * m[7]!;
    dst.z = p.x * m[8]! + p.y * m[9]! + p.z * m[10]! + p.w * m[11]!;
    dst.w = p.x * m[12]! + p.y * m[13]! + p.z * m[14]! + p.w * m[15]!;
  }
  return count;
}

/**
 * Evaluate screen-space texel density and frustum visibility for one streaming material entry,
 * updating `visible`, `requiredTexels`, and `desiredDimension` in place.
 */
export function evaluateMaterialStreamingDemand(
  entry: NanitePbrMaterialEntry,
  cameraPosWC: { readonly x: number; readonly y: number; readonly z: number },
  projectionY: number,
  viewportHeight: number,
  frustumPlanes: readonly FrustumPlane[] | undefined,
  scratch: StreamingEvalScratch
): void {
  if (!entry.streaming) {
    entry.desiredDimension = entry.targetMaxDimension;
    entry.visible = true;
    entry.requiredTexels = entry.targetMaxDimension;
    return;
  }
  if (entry.bounds.length === 0) {
    return;
  }

  let maxRequiredTexels = 0;
  let maxHiddenRequiredTexels = 0;
  let anyVisible = false;
  let lastInvMat: Matrix4 | undefined;
  let localPlaneCount = 0;
  const hasPlanes = frustumPlanes !== undefined && frustumPlanes.length > 0;

  for (const region of entry.bounds) {
    let surfaceDist: number;
    let regionVisible = true;
    const box = region.localBox;
    if (box !== undefined) {
      if (box.invWorldMatrix !== lastInvMat) {
        Matrix4.multiplyByPoint(box.invWorldMatrix, scratch.camPos, scratch.camLocal);
        localPlaneCount = hasPlanes
          ? transformPlanesToLocal(frustumPlanes, box.worldMatrix, scratch.localPlanes)
          : 0;
        lastInvMat = box.invWorldMatrix;
      }
      if (
        localPlaneCount > 0 &&
        !aabbIntersectsLocalPlanes(box.aabbMin, box.aabbMax, scratch.localPlanes, localPlaneCount)
      ) {
        regionVisible = false;
      }
      const lx = scratch.camLocal.x;
      const ly = scratch.camLocal.y;
      const lz = scratch.camLocal.z;
      const dx = lx < box.aabbMin[0] ? box.aabbMin[0] - lx : lx > box.aabbMax[0] ? lx - box.aabbMax[0] : 0;
      const dy = ly < box.aabbMin[1] ? box.aabbMin[1] - ly : ly > box.aabbMax[1] ? ly - box.aabbMax[1] : 0;
      const dz = lz < box.aabbMin[2] ? box.aabbMin[2] - lz : lz > box.aabbMax[2] ? lz - box.aabbMax[2] : 0;
      surfaceDist = Math.max(Math.hypot(dx, dy, dz) * box.worldScale, 0.15);
    } else {
      if (hasPlanes) {
        const cx = region.sphere.center.x;
        const cy = region.sphere.center.y;
        const cz = region.sphere.center.z;
        const negR = -region.sphere.radius;
        for (let i = 0; i < frustumPlanes.length; i++) {
          const p = frustumPlanes[i]!;
          if (p.x * cx + p.y * cy + p.z * cz + p.w < negR) {
            regionVisible = false;
            break;
          }
        }
      }
      const dx = region.sphere.center.x - cameraPosWC.x;
      const dy = region.sphere.center.y - cameraPosWC.y;
      const dz = region.sphere.center.z - cameraPosWC.z;
      surfaceDist = Math.max(Math.hypot(dx, dy, dz) - region.sphere.radius, 0.15);
    }
    const req = computeRequiredTexels(
      region.texelFactor,
      surfaceDist,
      projectionY,
      viewportHeight,
      entry.lodBias
    );
    if (regionVisible) {
      anyVisible = true;
      if (req > maxRequiredTexels) {
        maxRequiredTexels = req;
      }
    } else if (req * HIDDEN_PRIMITIVE_SCALE > maxHiddenRequiredTexels) {
      maxHiddenRequiredTexels = req * HIDDEN_PRIMITIVE_SCALE;
    }
  }

  entry.visible = anyVisible;
  entry.requiredTexels = Math.round(maxRequiredTexels);
  const minFloorDim =
    entry.ntcMode === 'sample'
      ? Math.max(entry.initialMaxDimension, entry.ntcHeader?.coarseMaxColorDim ?? entry.initialMaxDimension)
      : entry.initialMaxDimension;

  if (anyVisible) {
    entry.desiredDimension = dimensionForRequiredTexels(
      maxRequiredTexels,
      minFloorDim,
      entry.targetMaxDimension
    );
  } else {
    // UE 5.9 HiddenPrimitiveScale: never promote off-screen materials; keep close cached mips
    // 1 level down while panning and demote distant off-screen materials back to resident tail.
    const hiddenDim = dimensionForRequiredTexels(
      maxHiddenRequiredTexels,
      minFloorDim,
      entry.targetMaxDimension
    );
    const capDim = entry.residentDimension > 0 ? Math.max(minFloorDim, entry.residentDimension) : minFloorDim;
    entry.desiredDimension = Math.min(capDim, hiddenDim);
  }
}

/**
 * Advance continuous fractional MipFade (`FMipBiasFade`) for one active material.
 * Returns true if `entry.displayDimLog2` changed meaningfully.
 */
export function advanceMaterialMipFade(entry: NanitePbrMaterialEntry, dtSec: number, nowMs: number): boolean {
  const residentLog2 = Math.log2(Math.max(4, entry.residentDimension));
  let targetLog2 = residentLog2;
  if (entry.belowDesiredSinceMs !== undefined && entry.desiredDimension < entry.residentDimension) {
    const elapsed = nowMs - entry.belowDesiredSinceMs;
    const fadeStart = DEMOTE_HYSTERESIS_MS - MIP_FADE_OUT_WINDOW_MS;
    if (elapsed > fadeStart) {
      const t = Math.min(1, Math.max(0, (elapsed - fadeStart) / MIP_FADE_OUT_WINDOW_MS));
      const demoteTargetLog2 = Math.log2(
        Math.max(4, Math.max(entry.initialMaxDimension, entry.desiredDimension))
      );
      targetLog2 = residentLog2 + (demoteTargetLog2 - residentLog2) * t;
    }
  }
  const prev = entry.displayDimLog2 > 0 ? entry.displayDimLog2 : residentLog2;
  let next = prev;
  if (prev < targetLog2) {
    next = Math.min(targetLog2, prev + dtSec * MIP_FADE_IN_SPEED_MIPS_PER_SEC);
  } else if (prev > targetLog2) {
    next = Math.max(targetLog2, prev - dtSec * MIP_FADE_IN_SPEED_MIPS_PER_SEC * 2);
  }
  next = Math.min(next, residentLog2);
  if (Math.abs(next - prev) > 1e-4) {
    entry.displayDimLog2 = next;
    return true;
  }
  return false;
}
