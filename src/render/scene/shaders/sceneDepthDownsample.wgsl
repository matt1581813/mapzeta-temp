// On-demand 160x90 Reverse-Z scene depth downsample for non-blocking camera navigation picking.
struct DepthDownsampleParams {
  // x: depthWidth, y: depthHeight, z: gridWidth, w: gridHeight
  dims: vec4u,
}

@group(0) @binding(0) var<uniform> params: DepthDownsampleParams;
@group(0) @binding(1) var sceneDepth: texture_depth_2d;
@group(0) @binding(2) var<storage, read_write> outDepth: array<f32>;

@compute @workgroup_size(8, 8, 1)
fn downsampleDepth(@builtin(global_invocation_id) gid: vec3u) {
  let gw = params.dims.z;
  let gh = params.dims.w;
  if (gid.x >= gw || gid.y >= gh) {
    return;
  }
  let dw = params.dims.x;
  let dh = params.dims.y;
  let x0 = (gid.x * dw) / gw;
  let y0 = (gid.y * dh) / gh;
  let x1 = min(((gid.x + 1u) * dw) / gw, dw);
  let y1 = min(((gid.y + 1u) * dh) / gh, dh);
  let cx = min((x0 + x1) >> 1u, dw - 1u);
  let cy = min((y0 + y1) >> 1u, dh - 1u);
  var d = textureLoad(sceneDepth, vec2i(i32(cx), i32(cy)), 0);
  if (d <= 0.0) {
    let qx0 = min(x0 + ((x1 - x0) >> 2u), dw - 1u);
    let qx1 = min(x0 + (((x1 - x0) * 3u) >> 2u), dw - 1u);
    let qy0 = min(y0 + ((y1 - y0) >> 2u), dh - 1u);
    let qy1 = min(y0 + (((y1 - y0) * 3u) >> 2u), dh - 1u);
    d = max(
      max(
        textureLoad(sceneDepth, vec2i(i32(qx0), i32(qy0)), 0),
        textureLoad(sceneDepth, vec2i(i32(qx1), i32(qy0)), 0)
      ),
      max(
        textureLoad(sceneDepth, vec2i(i32(qx0), i32(qy1)), 0),
        textureLoad(sceneDepth, vec2i(i32(qx1), i32(qy1)), 0)
      )
    );
  }
  outDepth[gid.y * gw + gid.x] = d;
}
