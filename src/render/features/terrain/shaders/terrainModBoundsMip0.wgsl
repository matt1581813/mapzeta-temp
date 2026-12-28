// GPU compute shader building mip 0 (128x128) of the conservative Min/Max/AnyEdit/AllClip
// pyramid from one baked ROI modification page.

struct BoundsMip0Uniforms {
  // (srcRes, dstRes, ratio, pad).
  dims: vec4<u32>,
}

@group(0) @binding(0) var<uniform> reduceCfg: BoundsMip0Uniforms;
@group(0) @binding(1) var srcOperatorTex: texture_2d<f32>;
@group(0) @binding(2) var srcControlTex: texture_2d<f32>;
@group(0) @binding(3) var dstBoundsTex: texture_storage_2d<rgba32float, write>;

@compute @workgroup_size(8, 8)
fn buildMip0(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dstRes = reduceCfg.dims.y;
  if (gid.x >= dstRes || gid.y >= dstRes) {
    return;
  }
  let srcRes = reduceCfg.dims.x;
  let ratio = max(1u, reduceCfg.dims.z);
  let xStart = gid.x * ratio;
  let yStart = gid.y * ratio;
  let xEnd = min(srcRes, xStart + ratio);
  let yEnd = min(srcRes, yStart + ratio);

  var minAbsH = 1.0e20;
  var maxAbsH = -1.0e20;
  var maxEditW = 0.0;
  var allClipStrict = 1.0;

  for (var y: u32 = yStart; y < yEnd; y = y + 1u) {
    for (var x: u32 = xStart; x < xEnd; x = x + 1u) {
      let op = textureLoad(srcOperatorTex, vec2<i32>(i32(x), i32(y)), 0);
      let ctrl = textureLoad(srcControlTex, vec2<i32>(i32(x), i32(y)), 0);
      maxEditW = max(maxEditW, ctrl.x);

      if (op.x < 0.999) {
        let invScale = 1.0 / max(1.0e-4, 1.0 - op.x);
        let approxTarget = op.y * invScale;
        minAbsH = min(minAbsH, approxTarget);
        maxAbsH = max(maxAbsH, approxTarget);
      }
      if (op.w > 1.0e-4) {
        minAbsH = min(minAbsH, op.z);
      }
      if (ctrl.y > -2.0) {
        allClipStrict = 0.0;
      }
    }
  }

  textureStore(dstBoundsTex, vec2<i32>(gid.xy), vec4<f32>(minAbsH, maxAbsH, maxEditW, allClipStrict));
}
