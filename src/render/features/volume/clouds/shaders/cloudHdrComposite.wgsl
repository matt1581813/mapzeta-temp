// Linear HDR premultiplied composite of an independent unexposed temporal layer
// onto commonHdr when scene TAA is disabled (AA off).
// Supports both 1:1 exact loading and decoupled resolution with 3-state silhouette override
// + depth/completeness-aware bilateral upsampling.
struct LayerCompositeUniforms {
  composition: vec4f, // x = exposureScale, y = writeIndex (< 0.5 -> slot 0, >= 0.5 -> slot 1), z = decoupled (1/0)
};
@group(1) @binding(0) var<uniform> layerComp: LayerCompositeUniforms;
@group(2) @binding(0) var sceneHdr: texture_2d<f32>;
@group(2) @binding(1) var layerColor0: texture_2d<f32>;
@group(2) @binding(2) var layerColor1: texture_2d<f32>;
@group(2) @binding(3) var layerComplete0: texture_2d<f32>;
@group(2) @binding(4) var layerComplete1: texture_2d<f32>;
@group(2) @binding(5) var layerOverride: texture_2d<f32>;

fn loadLayerColor(coord: vec2i) -> vec4f {
  if (layerComp.composition.y < 0.5) {
    return textureLoad(layerColor0, coord, 0);
  }
  return textureLoad(layerColor1, coord, 0);
}

fn loadLayerMeta(coord: vec2i) -> vec4f {
  if (layerComp.composition.y < 0.5) {
    return textureLoad(layerComplete0, coord, 0);
  }
  return textureLoad(layerComplete1, coord, 0);
}

fn sampleLayerBilateral(uv: vec2f, wantComplete: bool, refCut: f32, inSize: vec2f, inHi: vec2i) -> vec4f {
  let p = uv * inSize - vec2f(0.5);
  let base = vec2i(floor(p));
  let f = fract(p);
  var accum = vec4f(0.0);
  var wSum = 0.0;
  for (var y = 0; y < 2; y++) {
    for (var x = 0; x < 2; x++) {
      let q = clamp(base + vec2i(x, y), vec2i(0), inHi);
      let bw = select(1.0 - f.x, f.x, x == 1) * select(1.0 - f.y, f.y, y == 1);
      let m = loadLayerMeta(q);
      let cw = select(
        select(0.001, max(0.001, exp(-abs(m.g - refCut) * 28.0)), m.r < 0.5),
        select(0.001, 1.0, m.r > 0.5),
        wantComplete
      );
      let w = bw * cw;
      accum += loadLayerColor(q) * w;
      wSum += w;
    }
  }
  return accum / max(wSum, 1e-6);
}

@vertex fn displayVertexMain(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  let x = f32((index << 1u) & 2u);
  let y = f32(index & 2u);
  return vec4f(x * 2.0 - 1.0, y * 2.0 - 1.0, 0.0, 1.0);
}

@fragment fn displayFragmentMain(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
  let coord = vec2i(pixel.xy);
  let bg = textureLoad(sceneHdr, coord, 0);
  var layer = vec4f(0.0);
  if (layerComp.composition.z < 0.5) {
    layer = loadLayerColor(coord);
  } else {
    let ov = textureLoad(layerOverride, coord, 0);
    if (ov.a > -0.5) {
      layer = ov;
    } else if (ov.a > -1.5) {
      layer = vec4f(0.0);
    } else {
      let outSize = vec2f(textureDimensions(sceneHdr));
      let inSize = vec2f(textureDimensions(layerColor0));
      let inHi = vec2i(inSize) - vec2i(1);
      let uv = pixel.xy / outSize;
      let ipx = clamp(vec2i(uv * inSize), vec2i(0), inHi);
      let selfMeta = loadLayerMeta(ipx);
      layer = sampleLayerBilateral(uv, selfMeta.r > 0.5, selfMeta.g, inSize, inHi);
    }
  }
  let cRgb = layer.rgb * layerComp.composition.x;
  let alpha = clamp(layer.a, 0.0, 1.0);
  let rgb = max(cRgb + (1.0 - alpha) * bg.rgb, vec3f(0.0));
  return vec4f(rgb, clamp(alpha + (1.0 - alpha) * bg.a, 0.0, 1.0));
}
