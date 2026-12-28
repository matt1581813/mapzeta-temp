// GPU compute shader reducing conservative Min/Max/AnyEdit/AllClip pyramid mip k -> k+1.
// Exact min (minH), max (maxH), max/OR (anyEdit), and min/AND (allClipStrict).

struct BoundsReduceUniforms {
  // (srcRes, dstRes, pad0, pad1).
  dims: vec4<u32>,
}

@group(0) @binding(0) var<uniform> mipCfg: BoundsReduceUniforms;
@group(0) @binding(1) var srcBoundsMip: texture_2d<f32>;
@group(0) @binding(2) var dstBoundsMip: texture_storage_2d<rgba32float, write>;

@compute @workgroup_size(8, 8)
fn reduceMip(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dstRes = mipCfg.dims.y;
  if (gid.x >= dstRes || gid.y >= dstRes) {
    return;
  }
  let srcMax = i32(max(1u, mipCfg.dims.x) - 1u);
  let x0 = min(srcMax, i32(gid.x * 2u));
  let y0 = min(srcMax, i32(gid.y * 2u));
  let x1 = min(srcMax, x0 + 1);
  let y1 = min(srcMax, y0 + 1);

  let s00 = textureLoad(srcBoundsMip, vec2<i32>(x0, y0), 0);
  let s10 = textureLoad(srcBoundsMip, vec2<i32>(x1, y0), 0);
  let s01 = textureLoad(srcBoundsMip, vec2<i32>(x0, y1), 0);
  let s11 = textureLoad(srcBoundsMip, vec2<i32>(x1, y1), 0);

  let minH = min(min(s00.x, s10.x), min(s01.x, s11.x));
  let maxH = max(max(s00.y, s10.y), max(s01.y, s11.y));
  let anyEdit = max(max(s00.z, s10.z), max(s01.z, s11.z));
  let allClip = min(min(s00.w, s10.w), min(s01.w, s11.w));

  textureStore(dstBoundsMip, vec2<i32>(gid.xy), vec4<f32>(minH, maxH, anyEdit, allClip));
}
