// Linear HDR premultiplied composite of an independent unexposed temporal layer
// onto commonHdr when scene TAA is disabled (AA off).
struct LayerCompositeUniforms {
  composition: vec4f, // x = exposureMultiplier, y = writeIndex (< 0.5 -> slot 0, >= 0.5 -> slot 1)
};
@group(1) @binding(0) var<uniform> layerComp: LayerCompositeUniforms;
@group(2) @binding(0) var sceneHdr: texture_2d<f32>;
@group(2) @binding(1) var layerColor0: texture_2d<f32>;
@group(2) @binding(2) var layerColor1: texture_2d<f32>;

@vertex fn displayVertexMain(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  let x = f32((index << 1u) & 2u);
  let y = f32(index & 2u);
  return vec4f(x * 2.0 - 1.0, y * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn displayFragmentMain(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
  let coord = vec2i(pixel.xy);
  let bg = textureLoad(sceneHdr, coord, 0);
  let layer = select(
    textureLoad(layerColor1, coord, 0),
    textureLoad(layerColor0, coord, 0),
    layerComp.composition.y < 0.5
  );
  let cRgb = layer.rgb * layerComp.composition.x;
  let alpha = clamp(layer.a, 0.0, 1.0);
  let rgb = max(cRgb + (1.0 - alpha) * bg.rgb, vec3f(0.0));
  return vec4f(rgb, clamp(alpha + (1.0 - alpha) * bg.a, 0.0, 1.0));
}
