struct VertexOutput {
  @builtin(position) position: vec4f,
  /*TEMPORAL_VARYINGS*/
}

@fragment
fn main(input: VertexOutput) -> /*TEMPORAL_FRAGMENT_RESULT*/@location(0) vec4f {
  return /*TEMPORAL_RETURN_BEGIN*/vec4f(0.16, 0.92, 0.74, 1.0)/*TEMPORAL_RETURN_END*/;
}
