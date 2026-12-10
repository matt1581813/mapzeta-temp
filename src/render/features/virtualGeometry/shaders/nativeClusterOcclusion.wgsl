@group(0) @binding(1) var<storage,read> refs:array<vec2u>;
@group(0) @binding(2) var<storage,read> bins:array<u32>;
@group(0) @binding(3) var<storage,read> bounds:array<vec4f>;
@group(0) @binding(4) var<storage,read> placements:array<Placement>;
@group(0) @binding(5) var<storage,read> projections:array<mat4x4f>;
@group(0) @binding(6) var<storage,read_write> visible:array<vec2u>;
@group(0) @binding(7) var<storage,read_write> args:array<vec4u>;
@group(0) @binding(8) var<uniform> view:View;
@group(0) @binding(9) var<uniform> firstBin:u32;

@group(0) @binding(10) var<storage,read_write> history:array<u32>;
fn clusterHidden(slot: u32, record: vec2u) -> bool {
  if (!recovery && view.high.w == 0.0) { return false; }
  let ordinal = history[arrayLength(&history) / 3u + slot];
  let lo = bounds[2u * ordinal];
  let hi = bounds[2u * ordinal + 1u];
  let parent = u32(hi.w);
  if (classified && parent != 0u) {
    return bounds[2u * (parent - 1u)].w < 0.0 || lo.w < 0.0;
  }
  // Parent state belongs to the historical main pass. Recovery uses the new camera and depth.
  if (!recovery && parent != 0u && bounds[2u * (parent - 1u)].w < 0.0) { return true; }
  return boxHidden(lo.xyz, hi.xyz, placements[(record.y & 0x7fffffffu) >> 8u]);
}
