// Scene-referred wireframe overlay for physical lighting/HDR pipelines (auto-scales with active EV100/preExposure).
struct VertexOutput {
  @builtin(position) position: vec4f,
  /*TEMPORAL_VARYINGS*/
}

@fragment
fn main(input: VertexOutput) -> /*TEMPORAL_FRAGMENT_RESULT*/@location(0) vec4f {
  let lightLux = naturalLighting.sunDirectionLux.w + naturalLighting.moonPositionLux.w;
  let sceneScale = max(0.25, lightLux * (naturalLighting.normalScale.w / (65536.0 * 3.141592653589793)));
  return /*TEMPORAL_RETURN_BEGIN*/vec4f(vec3f(0.16, 0.92, 0.74) * sceneScale, 1.0)/*TEMPORAL_RETURN_END*/;
}
