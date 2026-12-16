struct GlassNode { next: u32, depth: f32, rg: u32, ba: u32 }
// 8x4 tiled (128B / 32-lane warp cache-line aligned) per-pixel linked-list heads.
@group(3) @binding(0) var<storage, read_write> heads: array<atomic<u32>>;
// Dual-bank 16B AoS node storage: each bank stays <=128 MiB (8.39M nodes) for WebGPU Core compliance,
// reaching up to 16.77M nodes while preserving hardware warp-aggregated atomics and 128-bit write coalescing.
@group(3) @binding(1) var<storage, read_write> nodes0: array<GlassNode>;
@group(3) @binding(2) var<storage, read_write> nodes1: array<GlassNode>;
// counters[0] = allocated fragments
@group(3) @binding(3) var<storage, read_write> counters: array<atomic<u32>>;
@group(3) @binding(4) var opaqueDepth: texture_depth_2d;
struct Material { color: vec4f, anchorHigh: vec4f, anchorLow: vec4f }
@group(0) @binding(0) var<uniform> material: Material;

fn collectFragmentWithDepth(pixel: vec4f, color: vec4f, storedDepth: f32) -> vec4f {
  let xy = vec2u(pixel.xy);
  let dims = textureDimensions(opaqueDepth);
  if (
    xy.x >= dims.x ||
    xy.y >= dims.y ||
    color.a <= 0.0 ||
    pixel.z < textureLoad(opaqueDepth, vec2i(xy), 0)
  ) {
    discard;
  }
  let bank0Cap = arrayLength(&nodes0);
  let bank1Len = arrayLength(&nodes1);
  let totalCap = bank0Cap + select(0u, bank1Len, bank1Len > 1u);
  let slot = atomicAdd(&counters[0u], 1u);
  if (slot >= totalCap) {
    discard;
  }
  let tilesX8 = (dims.x + 7u) >> 3u;
  let headIdx = (((xy.y >> 2u) * tilesX8 + (xy.x >> 3u)) << 5u) | ((xy.y & 3u) << 3u) | (xy.x & 7u);
  let old = atomicExchange(&heads[headIdx], slot + 1u);
  // Clamp to finite f16 range so HDR highlights never pack Inf/NaN into OIT nodes and poison TAA history.
  let safeRgb = clamp(color.rgb, vec3f(0.0), vec3f(65000.0));
  let safeAlpha = clamp(color.a, 0.0, 1.0);
  let node = GlassNode(old, storedDepth, pack2x16float(safeRgb.rg), pack2x16float(vec2f(safeRgb.b, safeAlpha)));
  if (slot < bank0Cap) {
    nodes0[slot] = node;
  } else {
    nodes1[slot - bank0Cap] = node;
  }
  return vec4f(0.0);
}
fn collectFragment(pixel: vec4f, color: vec4f) -> vec4f {
  return collectFragmentWithDepth(pixel, color, pixel.z);
}
@fragment fn collectIndexed(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
  return collectFragment(pixel, material.color);
}
@fragment fn collectCluster(@builtin(position) pixel: vec4f, @location(0) color: vec4f) -> @location(0) vec4f {
  return collectFragment(pixel, color);
}
// Unified Nanite glass passes a per-feature motion flag so detached/moving glass writes negative Reverse-Z
// depth (zero TAA ghosting) while intact stationary curtain-wall glass keeps full stationary TAA (zero flicker).
@fragment fn collectNaniteCluster(
  @builtin(position) pixel: vec4f,
  @location(0) color: vec4f,
  @location(1) dynamicFlag: f32
) -> @location(0) vec4f {
  let storedDepth = select(pixel.z, -max(pixel.z, 1e-7), dynamicFlag > 0.5);
  return collectFragmentWithDepth(pixel, color, storedDepth);
}
// Dynamic moving glass shards encode a negative Reverse-Z depth sign bit so OIT resolve keeps
// full static-glass TAA anti-aliasing on intact building facades while marking only shard-covered
// pixels as dynamic translucent coverage (zero flicker on intact facades, zero ghosting on shards).
@fragment fn collectDynamicCluster(@builtin(position) pixel: vec4f, @location(0) color: vec4f) -> @location(0) vec4f {
  return collectFragmentWithDepth(pixel, color, -max(pixel.z, 1e-7));
}
