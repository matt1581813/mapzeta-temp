struct SurfaceUniforms {
  mvp: mat4x4f,
  color: vec4f,
  anchorHigh: vec4f,
  anchorLow: vec4f,
  cameraHigh: vec4f,
  cameraLow: vec4f,
}
@group(0) @binding(0) var<uniform> surface: SurfaceUniforms;

struct VertexOutput {
  @builtin(position) position: vec4f,
  /*TEMPORAL_VARYINGS*/
}

@vertex
fn main(@location(0) relativePosition: vec3f) -> VertexOutput {
  var output: VertexOutput;
  var clipPos = surface.mvp * vec4f(
    relativePosition + translateHighLowRelativeToEye(
      surface.anchorHigh.xyz,
      surface.anchorLow.xyz,
      surface.cameraHigh.xyz,
      surface.cameraLow.xyz
    ),
    1.0
  );
  // Multiplicative Reverse-Z depth nudge (+0.05% closer at all distances) avoids z-fighting without near-plane clipping.
  clipPos.z = min(clipPos.w, clipPos.z * 1.0005);
  output.position = clipPos;
  /*TEMPORAL_VERTEX_WRITE*/
  return output;
}
