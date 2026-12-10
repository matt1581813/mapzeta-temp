struct SurfaceUniforms { mvp: mat4x4f, color: vec4f }
@group(0) @binding(0) var<uniform> surface: SurfaceUniforms;
struct VertexOutput { @builtin(position) position:vec4f, /*TEMPORAL_VARYINGS*/ }
@fragment fn main(input:VertexOutput) -> /*TEMPORAL_FRAGMENT_RESULT*/@location(0) vec4f { return /*TEMPORAL_RETURN_BEGIN*/surface.color/*TEMPORAL_RETURN_END*/; }
