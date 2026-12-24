// Shared Streaming Virtual Texture (SVT) WGSL math library (reused by both ordinary glTF & Nanite).
// Supports unified 8K (64x64, ptMip 0) and 4K (32x32, ptMip 1) virtual page tables in one 64x64x6 mip pyramid
// covering 8K / 4K / 2K / 1K / 512 / 256 with configurable resident tail (256px default, 128px for dense multi-texture scenes).
// Implements UE 5.9 VirtualTextureCommon.ush MipLevelAniso2D, InterleavedGradientNoise stochastic mip
// selection, 136px (128 + 4px border) physical pool addressing, feedback indexing, and 3D heatmap overlay.

const SVT_LIB_FLAG_READY: u32 = 1u;
const SVT_LIB_FLAG_HAS_SVT: u32 = 2u;
const SVT_LIB_FLAG_BC5_NORMAL: u32 = 8u;
const SVT_LIB_FLAG_DOUBLE_SIDED: u32 = 16u;
// 4096(8K) + 1024(4K) + 256(2K) + 64(1K) + 16(512) + 4(256) + 128(64x64 vis) + 16(texel hist) = 5604 u32/mat
const SVT_LIB_FB_STRIDE: u32 = 5604u;
const SVT_LIB_FB_VIS_OFF: u32 = 5460u;
const SVT_LIB_FB_HIST_OFF: u32 = 5588u;

struct SvtPhysCoords {
  physUv: vec2f,
  pDx: vec2f,
  pDy: vec2f,
  resPtMip: u32,
  borderDist: f32,
}

// UE 5.9 exact anisotropic mip selector with maxAnisoLog2 (2.0 = 4x, safe within 4px wrapped border).
fn svtLibMipLevelAniso2D(dUVdx: vec2f, dUVdy: vec2f, vDim: f32, maxAnisoLog2: f32) -> f32 {
  let gx = dUVdx * vDim;
  let gy = dUVdy * vDim;
  let px = max(dot(gx, gx), 1e-12);
  let py = max(dot(gy, gy), 1e-12);
  let minLevel = 0.5 * log2(min(px, py));
  let maxLevel = 0.5 * log2(max(px, py));
  let anisoBias = min(maxLevel - minLevel, maxAnisoLog2);
  return maxLevel - anisoBias;
}

// Temporal Interleaved Gradient Noise for stochastic trilinear mip transitions (resolved cleanly by TAA).
fn svtLibInterleavedGradientNoise(pixelPos: vec2f, frameMod8: f32) -> f32 {
  let uv = pixelPos + frameMod8 * (vec2f(47.0, 17.0) * 0.695);
  let magic = vec3f(0.06711056, 0.00583715, 52.9829189);
  return fract(magic.z * fract(dot(uv, magic.xy)));
}

// Unified 8K-anchored feedback offset: ptMip 0=8K(0), 1=4K(4096), 2=2K(5120), 3=1K(5376), 4=512(5440), 5=256(5456).
fn svtLibFbBaseForPtMip(ptMip: u32) -> u32 {
  if (ptMip == 0u) {
    return 0u;
  }
  if (ptMip == 1u) {
    return 4096u;
  }
  if (ptMip == 2u) {
    return 5120u;
  }
  if (ptMip == 3u) {
    return 5376u;
  }
  if (ptMip == 4u) {
    return 5440u;
  }
  return 5456u;
}

// Translate a resident 32-bit page table entry into clamped physical atlas UV & gradients inside the 4px border.
fn svtLibResolvePhysCoords(
  ptEntry: u32,
  uvWrap: vec2f,
  dUVdx: vec2f,
  dUVdy: vec2f,
  atlasDim: f32
) -> SvtPhysCoords {
  let resPtMip = (ptEntry >> 16u) & 0xfu;
  let slotX = ptEntry & 0xffu;
  let slotY = (ptEntry >> 8u) & 0xffu;
  let grid = f32(64u >> resPtMip);
  let localUv = fract(uvWrap * grid);
  let atlasPx = vec2f(f32(slotX * 136u + 4u), f32(slotY * 136u + 4u)) + localUv * 128.0;
  let physUv = atlasPx / atlasDim;
  let gradScale = (grid * 128.0) / atlasDim;
  let maxGrad = 3.5 / atlasDim;
  let rawDx = dUVdx * gradScale;
  let rawDy = dUVdy * gradScale;
  let lenDx = length(rawDx);
  let lenDy = length(rawDy);
  let pDx = select(rawDx, rawDx * (maxGrad / lenDx), lenDx > maxGrad);
  let pDy = select(rawDy, rawDy * (maxGrad / lenDy), lenDy > maxGrad);
  let borderDist = min(min(localUv.x, 1.0 - localUv.x), min(localUv.y, 1.0 - localUv.y));
  return SvtPhysCoords(physUv, pDx, pDy, resPtMip, borderDist);
}

// Optional 3D SVT Tile Heatmap Border Overlay (Purple=8K, Green=4K, Amber=2K, Blue=1K, Cyan=512, Rose=256, unbordered=resident tail).
fn svtLibApplyHeatmapOverlay(
  litRgb: vec3f,
  activePtMip: u32,
  maxPtMip: u32,
  borderDist: f32,
  hdrScale: f32
) -> vec3f {
  if (activePtMip > maxPtMip) {
    return litRgb;
  }
  var tint = vec3f(0.68, 0.06, 0.96); // ptMip 0 (8K) = vivid purple
  if (activePtMip == 1u) {
    tint = vec3f(0.025, 0.62, 0.14); // ptMip 1 (4K) = vivid green
  } else if (activePtMip == 2u) {
    tint = vec3f(0.92, 0.36, 0.008); // ptMip 2 (2K) = vivid amber
  } else if (activePtMip == 3u) {
    tint = vec3f(0.04, 0.24, 0.94); // ptMip 3 (1K) = vivid blue
  } else if (activePtMip == 4u) {
    tint = vec3f(0.015, 0.56, 0.78); // ptMip 4 (512) = vivid cyan
  } else if (activePtMip == 5u) {
    tint = vec3f(0.86, 0.12, 0.46); // ptMip 5 (256) = vivid rose
  }
  let isGridLine = borderDist < 0.026;
  let blend = select(0.14, 0.86, isGridLine);
  return mix(litRgb, tint * max(hdrScale, 0.5), blend);
}
