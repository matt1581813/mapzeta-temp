struct CesiumSceneDepthPosition {
  positionEC: vec3<f32>,
  valid: bool,
};

// Pixel coordinates and viewport are physical, top-left-origin values.
// covered is mandatory: orthographic far=0 cannot itself identify background.
// Perspective background has homogeneous w=0 and never becomes a finite point.
fn MZ_reconstructSceneDepth(
  pixel: vec2<f32>,
  rawDepth: f32,
  viewport: vec4<f32>,
  inverseProjection: mat4x4<f32>,
  covered: bool,
) -> CesiumSceneDepthPosition {
  if (!covered || rawDepth < 0.0 || rawDepth > 1.0 ||
      viewport.z <= 0.0 || viewport.w <= 0.0) {
    return CesiumSceneDepthPosition(vec3<f32>(0.0), false);
  }
  let uv = (pixel - viewport.xy) / viewport.zw;
  let clip = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, rawDepth, 1.0);
  let homogeneous = inverseProjection * clip;
  if (homogeneous.w == 0.0) {
    return CesiumSceneDepthPosition(vec3<f32>(0.0), false);
  }
  return CesiumSceneDepthPosition(homogeneous.xyz / homogeneous.w, true);
}
