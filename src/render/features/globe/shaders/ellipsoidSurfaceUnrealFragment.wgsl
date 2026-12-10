// Cesium-derived base-color interpretation (Apache-2.0).
// UE stores unit linear radiance here; FP32 common composition applies its scale.
struct SurfaceUniforms { mvp:mat4x4f, color:vec4f }
@group(0) @binding(0) var<uniform> surface:SurfaceUniforms;
struct VertexOutput { @builtin(position) position:vec4f, /*TEMPORAL_VARYINGS*/ }
@fragment fn main(input:VertexOutput)->/*TEMPORAL_FRAGMENT_RESULT*/@location(0) vec4f {
  let c=surface.color;
  let linear=select(pow((max(c.rgb,vec3f(0.0))+.055)/1.055,vec3f(2.4)),c.rgb/12.92,c.rgb<=vec3f(.04045));
  return /*TEMPORAL_RETURN_BEGIN*/vec4f(linear*c.a,c.a)/*TEMPORAL_RETURN_END*/;
}
