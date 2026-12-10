// Group 0 binding 0 shares the vertex stage's 48-byte static instance ABI.
struct ModelUniforms { color:vec4f, anchorHigh:vec4f, anchorLow:vec4f }
@group(0) @binding(0) var<uniform> model: ModelUniforms;
struct VertexOutput { @builtin(position) position:vec4f, /*TEMPORAL_VARYINGS*/ }
@fragment fn main(input:VertexOutput) -> /*TEMPORAL_FRAGMENT_RESULT*/@location(0) vec4f {
    return /*TEMPORAL_RETURN_BEGIN*/model.color/*TEMPORAL_RETURN_END*/;
}
