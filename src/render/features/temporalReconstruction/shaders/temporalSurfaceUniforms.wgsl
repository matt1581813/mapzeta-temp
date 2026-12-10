// Same actual Camera/anchor split path as current geometry. No full f32 world translation or inverse-view reconstruction.
struct TemporalSurfaceUniforms {
  previousLinearViewProjection:mat4x4f,
  previousRelativeViewProjection:mat4x4f,
  previousAnchorHigh:vec4f, previousAnchorLow:vec4f,
  previousCameraHigh:vec4f, previousCameraLow:vec4f,
  parameters:vec4f,
}
@group(3) @binding(0) var<uniform> temporalSurface:TemporalSurfaceUniforms;
