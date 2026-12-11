// Premultiplied over blend from scaled rgba16float cloud layer onto unfilterable rgba32float commonHdr.
// Layer rgb holds premultiplied cloud radiance scaled by prepared scene colorScale; layer a holds transmittance.

@group(2) @binding(0) var ucSceneLayerTex: texture_2d<f32>;
@group(2) @binding(1) var ucSceneBgTex: texture_2d<f32>;

@fragment fn ucSceneOverFragmentMain(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let px = vec2i(pos.xy);
  let layer = textureLoad(ucSceneLayerTex, px, 0);
  let bg = textureLoad(ucSceneBgTex, px, 0);
  let trans = clamp(layer.a, 0.0, 1.0);
  let rgb = max(vec3f(0.0), layer.rgb + bg.rgb * trans);
  let alpha = clamp((1.0 - trans) + bg.a * trans, 0.0, 1.0);
  return vec4f(rgb, alpha);
}
