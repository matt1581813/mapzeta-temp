// Preserve the original one-time material sRGB decode and Lambert evaluation after composition.
struct SurfaceUniforms { mvp:mat4x4f, color:vec4f, anchorHigh:vec4f, anchorLow:vec4f, cameraHigh:vec4f, cameraLow:vec4f }
@group(0) @binding(0) var<uniform> surface:SurfaceUniforms;
struct VertexOutput { @builtin(position) position:vec4f, @location(0) normalWC:vec3f, @location(1) positionWC:vec3f, @location(2) positionRelativeWC:vec3f, /*TEMPORAL_VARYINGS*/ }
@fragment fn main(input:VertexOutput)->/*TEMPORAL_FRAGMENT_RESULT*/@location(0) vec4f {
  let color=surface.color;
  let linear=select(pow((max(color.rgb,vec3f(0.0))+.055)/1.055,vec3f(2.4)),color.rgb/12.92,color.rgb<=vec3f(.04045));
  return /*TEMPORAL_RETURN_BEGIN*/applyNaturalLighting(vec4f(linear*color.a,color.a),input.normalWC,input.positionWC/*ATMOSPHERE_ARGUMENT*/)/*TEMPORAL_RETURN_END*/;
}
