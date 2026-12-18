// Scene-integrated Reverse-Z opaque depth hard truncation for ucMarchV2 (+1 slot -> 10 / 16 total).
// Requires: sceneDepthReconstruction.wgsl, unifiedCloudCommon.wgsl.

@group(2) @binding(1) var ucV2SceneDepthTex: texture_depth_2d;

fn ucV2OpaqueDepthDistance(fullPixel: vec2f) -> f32 {
  let dims = vec2i(textureDimensions(ucV2SceneDepthTex));
  let px = clamp(vec2i(fullPixel), vec2i(0), dims - vec2i(1));
  let rawDepth = textureLoad(ucV2SceneDepthTex, px, 0);
  // Reverse-Z: background far plane == 0.0, opaque geometry > 0.0.
  if (rawDepth <= 0.0) {
    return 1.0e9;
  }
  let rec = MZ_reconstructSceneDepth(
    fullPixel,
    rawDepth,
    vec4f(0.0, 0.0, uc.viewport.xy),
    uc.invProjection,
    true
  );
  if (!rec.valid) {
    return 1.0e9;
  }
  // Convert eye-space metres to mapped-sphere metres using average ellipsoid mapScale.
  let avgScale = (uc.mapScale.x + uc.mapScale.y + uc.mapScale.z) * (1.0 / 3.0);
  return max(0.0, length(rec.positionEC) * avgScale);
}
