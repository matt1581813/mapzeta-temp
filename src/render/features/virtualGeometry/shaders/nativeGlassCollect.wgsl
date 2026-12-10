struct GlassNode { next: u32, depth: f32, rg: u32, ba: u32 }
@group(3) @binding(0) var<storage,read_write> heads: array<atomic<u32>>;
@group(3) @binding(1) var<storage,read_write> nodes: array<GlassNode>;
@group(3) @binding(2) var<storage,read_write> allocated: atomic<u32>;
@group(3) @binding(3) var opaqueDepth: texture_depth_2d;
struct Material { color: vec4f, anchorHigh: vec4f, anchorLow: vec4f }
@group(0) @binding(0) var<uniform> material: Material;

fn collectFragment(pixel: vec4f, color: vec4f) -> vec4f {
  let xy = vec2u(pixel.xy);
  if (pixel.z < textureLoad(opaqueDepth, vec2i(xy), 0) || color.a <= 0.0) { discard; }
  let slot = atomicAdd(&allocated, 1u);
  if (slot >= arrayLength(&nodes)) { discard; }
  let old = atomicExchange(&heads[xy.y * textureDimensions(opaqueDepth).x + xy.x], slot + 1u);
  nodes[slot] = GlassNode(old, pixel.z, pack2x16float(color.rg), pack2x16float(color.ba));
  return vec4f(0);
}
@fragment fn collectIndexed(@builtin(position) pixel:vec4f) -> @location(0) vec4f {
  return collectFragment(pixel, material.color);
}
@fragment fn collectCluster(@builtin(position) pixel:vec4f, @location(0) @interpolate(flat) color:vec4f) -> @location(0) vec4f {
  return collectFragment(pixel, color);
}
