// Conservative Reverse-Z HZB shared-memory reduction (16x16 workgroup, up to 4 mips/dispatch).
// Variants customize FROM_DEPTH and optional MIP1..MIP3 blocks via directive markers.
// @SRC_DEPTH_START
@group(0) @binding(0) var srcTex: texture_depth_2d;
// @SRC_DEPTH_END
// @SRC_COLOR_START
// @group(0) @binding(0) var srcTex: texture_2d<f32>;
// @SRC_COLOR_END
@group(0) @binding(1) var dstMip0: texture_storage_2d<r32float, write>;
// @MIP1_BIND_START
@group(0) @binding(2) var dstMip1: texture_storage_2d<r32float, write>;
// @MIP1_BIND_END
// @MIP2_BIND_START
@group(0) @binding(3) var dstMip2: texture_storage_2d<r32float, write>;
// @MIP2_BIND_END
// @MIP3_BIND_START
@group(0) @binding(4) var dstMip3: texture_storage_2d<r32float, write>;
// @MIP3_BIND_END

var<workgroup> wgTile0: array<f32, 256>;
var<workgroup> wgTile1: array<f32, 64>;
var<workgroup> wgTile2: array<f32, 16>;

fn loadSrcMin(coord: vec2u, dst0: vec2u) -> f32 {
  let srcDim = textureDimensions(srcTex, 0);
  // @LOAD_DEPTH_START
  let spanBegin = (coord * srcDim) / dst0;
  let spanEnd = ((coord + vec2u(1u)) * srcDim + dst0 - vec2u(1u)) / dst0;
  var farthest = 1.0;
  for (var y = spanBegin.y; y < spanEnd.y; y++) {
    for (var x = spanBegin.x; x < spanEnd.x; x++) {
      farthest = min(farthest, textureLoad(srcTex, vec2i(i32(x), i32(y)), 0));
    }
  }
  return farthest;
  // @LOAD_DEPTH_END
  // @LOAD_COLOR_START
  // let p0 = min(coord * 2u, srcDim - vec2u(1u));
  // let p1 = min(coord * 2u + vec2u(1u), srcDim - vec2u(1u));
  // let d00 = textureLoad(srcTex, vec2i(p0), 0).x;
  // let d10 = textureLoad(srcTex, vec2i(vec2u(p1.x, p0.y)), 0).x;
  // let d01 = textureLoad(srcTex, vec2i(vec2u(p0.x, p1.y)), 0).x;
  // let d11 = textureLoad(srcTex, vec2i(p1), 0).x;
  // return min(min(d00, d10), min(d01, d11));
  // @LOAD_COLOR_END
}

@compute @workgroup_size(16, 16)
fn reduceHzb(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_id) lid: vec3u
) {
  let dst0 = textureDimensions(dstMip0);
  let in0 = gid.x < dst0.x && gid.y < dst0.y;
  var farthest = 1.0;
  if (in0) {
    farthest = loadSrcMin(gid.xy, dst0);
    textureStore(dstMip0, vec2i(gid.xy), vec4f(farthest, 0.0, 0.0, 0.0));
  }
  wgTile0[lid.y * 16u + lid.x] = select(1.0, farthest, in0);

  // @MIP1_BODY_START
  workgroupBarrier();
  if (lid.x < 8u && lid.y < 8u) {
    let bx = lid.x * 2u;
    let by = lid.y * 2u;
    let row0 = by * 16u;
    let row1 = row0 + 16u;
    let v1 = min(min(wgTile0[row0 + bx], wgTile0[row0 + bx + 1u]), min(wgTile0[row1 + bx], wgTile0[row1 + bx + 1u]));
    let g1 = wg.xy * 8u + lid.xy;
    let dst1 = textureDimensions(dstMip1);
    let in1 = g1.x < dst1.x && g1.y < dst1.y;
    if (in1) {
      textureStore(dstMip1, vec2i(g1), vec4f(v1, 0.0, 0.0, 0.0));
    }
    wgTile1[lid.y * 8u + lid.x] = select(1.0, v1, in1);
  }
  // @MIP1_BODY_END

  // @MIP2_BODY_START
  workgroupBarrier();
  if (lid.x < 4u && lid.y < 4u) {
    let bx = lid.x * 2u;
    let by = lid.y * 2u;
    let row0 = by * 8u;
    let row1 = row0 + 8u;
    let v2 = min(min(wgTile1[row0 + bx], wgTile1[row0 + bx + 1u]), min(wgTile1[row1 + bx], wgTile1[row1 + bx + 1u]));
    let g2 = wg.xy * 4u + lid.xy;
    let dst2 = textureDimensions(dstMip2);
    let in2 = g2.x < dst2.x && g2.y < dst2.y;
    if (in2) {
      textureStore(dstMip2, vec2i(g2), vec4f(v2, 0.0, 0.0, 0.0));
    }
    wgTile2[lid.y * 4u + lid.x] = select(1.0, v2, in2);
  }
  // @MIP2_BODY_END

  // @MIP3_BODY_START
  workgroupBarrier();
  if (lid.x < 2u && lid.y < 2u) {
    let bx = lid.x * 2u;
    let by = lid.y * 2u;
    let row0 = by * 4u;
    let row1 = row0 + 4u;
    let v3 = min(min(wgTile2[row0 + bx], wgTile2[row0 + bx + 1u]), min(wgTile2[row1 + bx], wgTile2[row1 + bx + 1u]));
    let g3 = wg.xy * 2u + lid.xy;
    let dst3 = textureDimensions(dstMip3);
    if (g3.x < dst3.x && g3.y < dst3.y) {
      textureStore(dstMip3, vec2i(g3), vec4f(v3, 0.0, 0.0, 0.0));
    }
  }
  // @MIP3_BODY_END
}
