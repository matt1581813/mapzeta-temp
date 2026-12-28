// Shared pure cloud display composition helpers used by both the scene-TAA path
// (`cloudDisplayComposition.wgsl`) and the AA-off linear HDR composite path
// (`cloudHdrComposite.wgsl`) to guarantee identical highlight shoulder, alpha closure,
// tap sanitization, and Catmull-Rom upsample weights.

fn mzCloseOpaqueCloudAlpha(a: f32) -> f32 {
  return mix(a, 1.0, smoothstep(0.985, 0.995, a));
}

fn mzSanitizeCloudTap(v: vec4f) -> vec4f {
  let finR = (bitcast<vec3u>(v.rgb) & vec3u(0x7f800000u)) != vec3u(0x7f800000u);
  let finA = (bitcast<u32>(v.a) & 0x7f800000u) != 0x7f800000u;
  if (!all(finR) || !finA) {
    return vec4f(0.0);
  }
  return vec4f(clamp(v.rgb, vec3f(0.0), vec3f(50000.0)), clamp(v.a, 0.0, 1.0));
}

// True Catmull-Rom (B=0, C=0.5) cubic kernel paired with 2x2 [lo, hi] neighborhood clamp:
// preserves crisp single-pixel cirrus filaments without ringing or Mitchell softening.
fn mzCloudCatmullWeights(t: f32) -> vec4f {
  let t2 = t * t;
  let t3 = t2 * t;
  return vec4f(
    -t3 + 2.0 * t2 - t,
    3.0 * t3 - 5.0 * t2 + 2.0,
    -3.0 * t3 + 4.0 * t2 + t,
    t3 - t2
  ) * 0.5;
}

// Chromatic-aware monotonic concave HDR highlight shoulder applied ONCE to the final linear composite output:
// - Every subpixel silhouette path (`allSky`, `allSlope`, `allBlk`, `onlyBlkAndSky`,
//   `compensateSilhouetteSubpixelSky`) shares this exact exit mapping -> 0.0 single-pixel ridge halo (`01, 07, 17, 27`).
// - Neutral white midday cumulus tops (`C31`, `28..31`, `chromaRatio < 0.16`) bypass double-compression
//   so Unreal ACES preserves full 3D sunlit cauliflower relief (`Y_std >= 7`), while intense warm red/golden
//   sunrise & cloud-top glare (`A20`, `A04`, `chromaRatio > 0.25`) rolls off smoothly with AgX-style warm
//   red->amber gamut cross-talk (`A20 R==255 < 10%`).
fn mzApplyCloudHdrShoulder(raw: vec3f, displayGain: f32) -> vec3f {
  let g = select(1.0, displayGain, displayGain > 1e-6);
  let c = raw * g;
  let pk = max(c.r, max(c.g, c.b));
  if (pk <= 0.48) {
    return raw;
  }
  let mn = min(c.r, min(c.g, c.b));
  let chromaRatio = (pk - mn) / max(pk, 1e-4);
  let redDom = clamp((c.r - c.g) / max(pk, 1e-4), 0.0, 1.0);
  let warmW = smoothstep(0.18, 0.44, chromaRatio);
  let warmRedW = warmW * smoothstep(0.08, 0.28, redDom);
  let knee = mix(mix(3.20, 1.65, warmW), 0.60, warmRedW);
  if (pk <= knee) {
    return raw;
  }
  let slope = mix(mix(1.10, 1.40, warmW), 1.92, warmRedW);
  let targetPk = knee + log(1.0 + (pk - knee) * slope) / slope;
  var outRgb = c * (targetPk / pk);
  let redExcess = max(0.0, outRgb.r - outRgb.g) * warmRedW * smoothstep(0.56, 1.65, pk);
  outRgb.r -= redExcess * 0.36;
  outRgb.g += redExcess * 0.12;
  outRgb.b += redExcess * 0.038;
  return outRgb / g;
}
