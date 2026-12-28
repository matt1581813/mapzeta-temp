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

// Shared pure helpers (`mzCloseOpaqueCloudAlpha`, `mzSanitizeCloudTap`, `mzCloudCatmullWeights`,
// `mzApplyCloudHdrShoulder`) are appended from `shaderLibrary/cloudCompositeShared.wgsl`.
fn loadLayerColor(coord: vec2i) -> vec4f {
  if (layerComp.composition.y < 0.5) {
    return mzSanitizeCloudTap(textureLoad(layerColor0, coord, 0));
  }
  return mzSanitizeCloudTap(textureLoad(layerColor1, coord, 0));
}

fn loadLayerMeta(coord: vec2i) -> vec4f {
  if (layerComp.composition.y < 0.5) {
    return textureLoad(layerComplete0, coord, 0);
  }
  return textureLoad(layerComplete1, coord, 0);
}

fn loadCompleteLayerOrFallback(q: vec2i, fallback: vec4f, inHi: vec2i) -> vec4f {
  let c = clamp(q, vec2i(0), inHi);
  return select(fallback, loadLayerColor(c), loadLayerMeta(c).r > 0.5);
}

fn sampleLayerBilateral(uv: vec2f, wantComplete: bool, refCut: f32, inSize: vec2f, inHi: vec2i) -> vec4f {
  let p = uv * inSize - vec2f(0.5);
  let base = vec2i(floor(p));
  let f = fract(p);
  if (wantComplete) {
    let q00 = clamp(base, vec2i(0), inHi);
    let q10 = clamp(base + vec2i(1, 0), vec2i(0), inHi);
    let q01 = clamp(base + vec2i(0, 1), vec2i(0), inHi);
    let q11 = clamp(base + vec2i(1, 1), vec2i(0), inHi);
    let ok00 = loadLayerMeta(q00).r > 0.5;
    let ok10 = loadLayerMeta(q10).r > 0.5;
    let ok01 = loadLayerMeta(q01).r > 0.5;
    let ok11 = loadLayerMeta(q11).r > 0.5;
    let c00 = loadLayerColor(q00);
    let c10 = loadLayerColor(q10);
    let c01 = loadLayerColor(q01);
    let c11 = loadLayerColor(q11);
    if (ok00 && ok10 && ok01 && ok11) {
      let lo = min(min(c00, c10), min(c01, c11));
      let hi = max(max(c00, c10), max(c01, c11));
      if (hi.a <= 0.0001) {
        return vec4f(0.0);
      }
      let diffRgb = hi.rgb - lo.rgb;
      let lowContrast = (hi.a - lo.a) < 0.008 && dot(diffRgb, diffRgb) < 0.0012 * (dot(hi.rgb, hi.rgb) + 1e-5);
      if (lowContrast) {
        return mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y);
      }
      let wx = mzCloudCatmullWeights(f.x);
      let wy = mzCloudCatmullWeights(f.y);
      let r0 = loadCompleteLayerOrFallback(base + vec2i(0, -1), c00, inHi) * wx.y
             + loadCompleteLayerOrFallback(base + vec2i(1, -1), c10, inHi) * wx.z;
      let r1 = loadCompleteLayerOrFallback(base + vec2i(-1, 0), c00, inHi) * wx.x
             + c00 * wx.y + c10 * wx.z
             + loadCompleteLayerOrFallback(base + vec2i(2, 0), c10, inHi) * wx.w;
      let r2 = loadCompleteLayerOrFallback(base + vec2i(-1, 1), c01, inHi) * wx.x
             + c01 * wx.y + c11 * wx.z
             + loadCompleteLayerOrFallback(base + vec2i(2, 1), c11, inHi) * wx.w;
      let r3 = loadCompleteLayerOrFallback(base + vec2i(0, 2), c01, inHi) * wx.y
             + loadCompleteLayerOrFallback(base + vec2i(1, 2), c11, inHi) * wx.z;
      let w12 = max(1e-5, 1.0 - (wx.x + wx.w) * (wy.x + wy.w));
      let raw = (r0 * wy.x + r1 * wy.y + r2 * wy.z + r3 * wy.w) / w12;
      return clamp(raw, max(vec4f(0.0), lo), vec4f(hi.rgb, min(1.0, hi.a)));
    }
    let w00 = (1.0 - f.x) * (1.0 - f.y) * select(1e-5, 1.0, ok00);
    let w10 = f.x * (1.0 - f.y) * select(1e-5, 1.0, ok10);
    let w01 = (1.0 - f.x) * f.y * select(1e-5, 1.0, ok01);
    let w11 = f.x * f.y * select(1e-5, 1.0, ok11);
    return (c00 * w00 + c10 * w10 + c01 * w01 + c11 * w11) / max(w00 + w10 + w01 + w11, 1e-7);
  }
  var accum = vec4f(0.0);
  var wSum = 0.0;
  for (var y = 0; y < 2; y++) {
    for (var x = 0; x < 2; x++) {
      let q = clamp(base + vec2i(x, y), vec2i(0), inHi);
      let bw = select(1.0 - f.x, f.x, x == 1) * select(1.0 - f.y, f.y, y == 1);
      let m = loadLayerMeta(q);
      let cw = select(1e-5, max(1e-5, exp(-abs(m.g - refCut) * 28.0)), m.r < 0.5 && m.g > 0.001);
      let w = bw * cw;
      accum += loadLayerColor(q) * w;
      wSum += w;
    }
  }
  return accum / max(wSum, 1e-7);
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
      if (ov.a > -2.5) {
        if (all(inSize == outSize)) {
          let cCoord = clamp(coord, vec2i(0), inHi);
          if (loadLayerMeta(cCoord).r > 0.5) {
            let c0 = loadLayerColor(cCoord);
            layer = select(vec4f(0.0), c0, c0.a > 0.0001);
          } else {
            layer = sampleLayerBilateral(uv, true, 0.0, inSize, inHi);
          }
        } else {
          layer = sampleLayerBilateral(uv, true, 0.0, inSize, inHi);
        }
      } else {
        layer = sampleLayerBilateral(uv, false, ov.r, inSize, inHi);
      }
    }
  }
  let cRgb = layer.rgb * layerComp.composition.x;
  let rawAlpha = clamp(layer.a, 0.0, 1.0);
  let alpha = mzCloseOpaqueCloudAlpha(rawAlpha);
  let bgFin = (bitcast<vec3u>(bg.rgb) & vec3u(0x7f800000u)) != vec3u(0x7f800000u);
  let safeBg = select(vec3f(0.0), clamp(bg.rgb, vec3f(0.0), vec3f(1.0e12)), bgFin);
  let rawRgb = cRgb + (1.0 - alpha) * safeBg;
  let rFin = (bitcast<vec3u>(rawRgb) & vec3u(0x7f800000u)) != vec3u(0x7f800000u);
  let linSafe = select(safeBg, clamp(rawRgb, vec3f(0.0), vec3f(1.0e12)), rFin);
  let rgb = mzApplyCloudHdrShoulder(linSafe, layerComp.composition.w);
  let outA = clamp(alpha + (1.0 - alpha) * clamp(bg.a, 0.0, 1.0), 0.0, 1.0);
  return vec4f(rgb, select(1.0, outA, (bitcast<u32>(outA) & 0x7f800000u) != 0x7f800000u));
}
