// Shared 8x4 tiled OIT per-pixel head indexing and finite f16 HDR color packing helpers.
fn mzOitTileHeadIndex(xy: vec2u, width: u32) -> u32 {
  let tilesX8 = (width + 7u) >> 3u;
  return (((xy.y >> 2u) * tilesX8 + (xy.x >> 3u)) << 5u) | ((xy.y & 3u) << 3u) | (xy.x & 7u);
}

fn mzOitDynamicDepth(depth: f32) -> f32 {
  return -max(depth, 1e-7);
}

fn mzOitPackRg(color: vec4f) -> u32 {
  let safeRg = clamp(color.rg, vec2f(0.0), vec2f(65000.0));
  return pack2x16float(safeRg);
}

fn mzOitPackBa(color: vec4f) -> u32 {
  let safeB = clamp(color.b, 0.0, 65000.0);
  let safeA = clamp(color.a, 0.0, 1.0);
  return pack2x16float(vec2f(safeB, safeA));
}
