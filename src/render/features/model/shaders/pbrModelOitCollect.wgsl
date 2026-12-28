// Shared OIT linked-list insertion helper for translucent PBR glTF variants (group 3).
// Prepended with nativeGlassOitInsert.wgsl and pbrModelCommon.wgsl for PBR OIT collect pipelines only.
struct PbrOitNode { next: u32, depth: f32, rg: u32, ba: u32 }
@group(3) @binding(0) var<storage, read_write> pbrOitHeads: array<atomic<u32>>;
@group(3) @binding(1) var<storage, read_write> pbrOitNodes0: array<PbrOitNode>;
@group(3) @binding(2) var<storage, read_write> pbrOitNodes1: array<PbrOitNode>;
@group(3) @binding(3) var<storage, read_write> pbrOitCounters: array<atomic<u32>>;
@group(3) @binding(4) var pbrOitOpaqueDepth: texture_depth_2d;

fn pbrModelCollectOitFragment(pixel: vec4f, rawColor: vec4f) -> vec4f {
  let flags = drawU.materialMeta.x;
  var alpha = rawColor.a;
  if ((flags & PBR_FLAG_TRANSMISSION) != 0u) {
    let transmission = clamp(drawU.anchorLow.w, 0.0, 1.0);
    alpha = clamp(alpha * (1.0 - transmission), 0.06, 1.0);
  }
  let color = vec4f(rawColor.rgb, alpha);
  let xy = vec2u(pixel.xy);
  let dims = textureDimensions(pbrOitOpaqueDepth);
  if (
    xy.x >= dims.x ||
    xy.y >= dims.y ||
    color.a <= 0.001 ||
    pixel.z < textureLoad(pbrOitOpaqueDepth, vec2i(xy), 0)
  ) {
    discard;
  }
  let bank0Cap = arrayLength(&pbrOitNodes0);
  let bank1Len = arrayLength(&pbrOitNodes1);
  let totalCap = bank0Cap + select(0u, bank1Len, bank1Len > 1u);
  let slot = atomicAdd(&pbrOitCounters[0u], 1u);
  if (slot >= totalCap) {
    discard;
  }
  let headIdx = mzOitTileHeadIndex(xy, dims.x);
  let old = atomicExchange(&pbrOitHeads[headIdx], slot + 1u);
  let isDynamic = (flags & PBR_FLAG_PREV_VALID) != 0u && (flags & PBR_FLAG_STATIONARY) == 0u;
  let storedDepth = select(pixel.z, mzOitDynamicDepth(pixel.z), isDynamic);
  let node = PbrOitNode(old, storedDepth, mzOitPackRg(color), mzOitPackBa(color));
  if (slot < bank0Cap) {
    pbrOitNodes0[slot] = node;
  } else {
    pbrOitNodes1[slot - bank0Cap] = node;
  }
  return vec4f(0.0);
}
