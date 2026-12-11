struct GlassNode { next: u32, depth: f32, rg: u32, ba: u32 }
@group(3) @binding(0) var<storage, read_write> heads: array<atomic<u32>>;
@group(3) @binding(1) var<storage, read_write> nodes: array<GlassNode>;
// counters[0] = allocated fragments; counters[1..4] = DrawIndirect [6, activeTileCount, 0, 0]
@group(3) @binding(2) var<storage, read_write> counters: array<atomic<u32>>;
@group(3) @binding(3) var<storage, read_write> tileSeen: array<atomic<u32>>;
@group(3) @binding(4) var<storage, read_write> activeTiles: array<u32>;
@group(3) @binding(5) var opaqueDepth: texture_depth_2d;
struct Material { color: vec4f, anchorHigh: vec4f, anchorLow: vec4f }
@group(0) @binding(0) var<uniform> material: Material;

fn collectFragment(pixel: vec4f, color: vec4f) -> vec4f {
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
  let slot = atomicAdd(&counters[0u], 1u);
  if (slot >= arrayLength(&nodes)) { discard; }
  let old = atomicExchange(&heads[xy.y * dims.x + xy.x], slot + 1u);
  nodes[slot] = GlassNode(old, pixel.z, pack2x16float(color.rg), pack2x16float(color.ba));
  if (old == 0u) {
    let tilesX = (dims.x + 15u) >> 4u;
    let tileId = (xy.y >> 4u) * tilesX + (xy.x >> 4u);
    if (atomicLoad(&tileSeen[tileId]) == 0u && atomicExchange(&tileSeen[tileId], 1u) == 0u) {
      let idx = atomicAdd(&counters[2u], 1u);
      if (idx < arrayLength(&activeTiles)) {
        activeTiles[idx] = tileId;
      }
    }
  }
  return vec4f(0.0);
}
@fragment fn collectIndexed(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
  return collectFragment(pixel, material.color);
}
@fragment fn collectCluster(@builtin(position) pixel: vec4f, @location(0) @interpolate(flat) color: vec4f) -> @location(0) vec4f {
  return collectFragment(pixel, color);
}
