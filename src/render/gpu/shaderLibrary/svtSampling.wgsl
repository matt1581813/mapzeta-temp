// Shared Streaming Virtual Texture (SVT) WGSL math library (reused by both ordinary glTF & Nanite).
// Implements UE 5.9 VirtualTextureCommon.ush MipLevelAniso2D, InterleavedGradientNoise stochastic mip
// selection, 136px (128 + 4px border) physical pool addressing, feedback indexing, and 3D heatmap overlay.

const SVT_LIB_FLAG_READY: u32 = 1u;
const SVT_LIB_FLAG_HAS_SVT: u32 = 2u;
const SVT_LIB_FLAG_BC5_NORMAL: u32 = 8u;
const SVT_LIB_FLAG_DOUBLE_SIDED: u32 = 16u;
const SVT_LIB_FB_STRIDE: u32 = 1392u; // 1024 (4K) + 256 (2K) + 64 (1K) + 32 (vis bitset) + 16 (texel hist)

struct SvtPhysCoords {
  physUv: vec2f,
  pDx: vec2f,
  pDy: vec2f,
  resMip: u32,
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

fn svtLibFbBaseForMip(mip: u32) -> u32 {
  if (mip == 0u) {
    return 0u;
  }
  if (mip == 1u) {
    return 1024u;
  }
  return 1280u;
}

// Translate a resident 32-bit page table entry into clamped physical atlas UV & gradients inside the 4px border.
fn svtLibResolvePhysCoords(
  ptEntry: u32,
  uvWrap: vec2f,
  dUVdx: vec2f,
  dUVdy: vec2f,
  atlasDim: f32
) -> SvtPhysCoords {
  let resMip = (ptEntry >> 16u) & 0xfu;
  let slotX = ptEntry & 0xffu;
  let slotY = (ptEntry >> 8u) & 0xffu;
  let grid = f32(32u >> resMip);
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
  return SvtPhysCoords(physUv, pDx, pDy, resMip, borderDist);
}

// Optional 3D SVT Tile Heatmap Border Overlay (Green=4K, Amber=2K, Blue=1K, unbordered=512px tail).
fn svtLibApplyHeatmapOverlay(
  litRgb: vec3f,
  activeMip: u32,
  borderDist: f32,
  hdrScale: f32
) -> vec3f {
  if (activeMip > 2u) {
    return litRgb;
  }
  var tint = vec3f(0.025, 0.62, 0.14); // Mip 0 (4K) = vivid green
  if (activeMip == 1u) {
    tint = vec3f(0.92, 0.36, 0.008); // Mip 1 (2K) = vivid amber
  } else if (activeMip == 2u) {
    tint = vec3f(0.04, 0.24, 0.94); // Mip 2 (1K) = vivid blue
  }
  let isGridLine = borderDist < 0.024;
  let blend = select(0.14, 0.85, isGridLine);
  return mix(litRgb, tint * max(hdrScale, 0.5), blend);
}
