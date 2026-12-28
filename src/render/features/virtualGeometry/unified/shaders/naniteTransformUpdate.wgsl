// Compute per-unique-transform 3-slice VP * M_linear projections directly on GPU so camera
// motion uploads only 208 bytes of uniforms instead of re-multiplying thousands of matrices on CPU.

struct TransformUpdateUniform {
  currVp: mat4x4f,
  prevVp: mat4x4f,
  hzbVp: mat4x4f,
  // x: transformStride, y: dirtyMask (bit0=curr, bit1=prev, bit2=hzb), z: slotCount, w: reserved
  dispatchInfo: vec4u,
}

@group(0) @binding(0) var<uniform> uParams: TransformUpdateUniform;
@group(0) @binding(1) var<storage, read> linearCols: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> dstTransforms: array<mat4x4f>;

fn mulVpLinear(vp: mat4x4f, c0: vec3f, c1: vec3f, c2: vec3f) -> mat4x4f {
  return mat4x4f(
    vp * vec4f(c0, 0.0),
    vp * vec4f(c1, 0.0),
    vp * vec4f(c2, 0.0),
    vec4f(0.0, 0.0, 0.0, 1.0)
  );
}

@compute @workgroup_size(64)
fn updateNaniteTransforms(@builtin(global_invocation_id) gid: vec3u) {
  let slot = gid.x;
  let slotCount = uParams.dispatchInfo.z;
  if (slot >= slotCount) {
    return;
  }
  let stride = uParams.dispatchInfo.x;
  let dirtyMask = uParams.dispatchInfo.y;
  let baseIdx = slot * 3u;
  let c0 = linearCols[baseIdx].xyz;
  let c1 = linearCols[baseIdx + 1u].xyz;
  let c2 = linearCols[baseIdx + 2u].xyz;

  if ((dirtyMask & 1u) != 0u) {
    dstTransforms[slot] = mulVpLinear(uParams.currVp, c0, c1, c2);
  }
  if ((dirtyMask & 2u) != 0u) {
    dstTransforms[stride + slot] = mulVpLinear(uParams.prevVp, c0, c1, c2);
  }
  if ((dirtyMask & 4u) != 0u) {
    dstTransforms[stride * 2u + slot] = mulVpLinear(uParams.hzbVp, c0, c1, c2);
  }
}
