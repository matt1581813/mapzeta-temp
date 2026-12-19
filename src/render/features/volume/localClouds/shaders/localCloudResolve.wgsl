// Full-resolution distance-aware & wind/translation-reprojected 2x2 Bayer temporal resolve.
// Requires: scatteringUtils.wgsl, atmosphereSourceIntegral.wgsl, localCloudAtmo.wgsl.

@group(2) @binding(0) var lcQuarterColorTex: texture_2d<f32>;
@group(2) @binding(1) var lcQuarterDistTex: texture_2d<f32>;
@group(2) @binding(2) var lcHistoryTex: texture_2d<f32>;

struct LcResolveOut {
  @location(0) resolved: vec4f,
};

@fragment
fn lcResolveFragmentMain(@builtin(position) pos: vec4f) -> LcResolveOut {
  let fullPx = vec2i(floor(pos.xy));
  let qDims = vec2i(textureDimensions(lcQuarterColorTex));
  let qBase = clamp(fullPx >> vec2u(1u), vec2i(0), qDims - vec2i(1));
  let sub = vec2f(fullPx & vec2i(1));
  let isLive = abs(sub.x - lc.quarterInfo.z) < 0.25 && abs(sub.y - lc.quarterInfo.w) < 0.25;

  let cCenter = textureLoad(lcQuarterColorTex, qBase, 0);
  let dCenter = textureLoad(lcQuarterDistTex, qBase, 0).r;
  // Exact bilinear sample aligned to the current frame's Bayer subpixel lattice.
  let qUv = clamp((pos.xy - lc.quarterInfo.zw + vec2f(0.5)) * 0.5 / vec2f(qDims), vec2f(0.0), vec2f(1.0));
  let smoothCur = textureSampleLevel(lcQuarterColorTex, lcClampLinear, qUv, 0.0);

  if (lc.prevForward.w > 0.5) {
    return LcResolveOut(smoothCur);
  }

  // Full 3x3 quarter-res neighborhood stats + center-preferred alpha-weighted distance (no foreground min-hijack!).
  var cMin = cCenter;
  var cMax = cCenter;
  var ringMin = vec4f(1e9);
  var ringMax = vec4f(-1e9);
  var m1 = vec4f(0.0);
  var m2 = vec4f(0.0);
  var dMin = 1e9;
  var dMax = 0.0;
  var dSum = 0.0;
  var dW = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let np = clamp(qBase + vec2i(dx, dy), vec2i(0), qDims - vec2i(1));
      let nc = textureLoad(lcQuarterColorTex, np, 0);
      let nd = textureLoad(lcQuarterDistTex, np, 0).r;
      cMin = min(cMin, nc);
      cMax = max(cMax, nc);
      if (dx != 0 || dy != 0) {
        ringMin = min(ringMin, nc);
        ringMax = max(ringMax, nc);
      }
      m1 += nc;
      m2 += nc * nc;
      if (nd > 1.0) {
        dMin = min(dMin, nd);
        dMax = max(dMax, nd);
        let aw = max(0.02, nc.a);
        dSum += nd * aw;
        dW += aw;
      }
    }
  }
  m1 *= (1.0 / 9.0);
  let sigma = sqrt(max(vec4f(0.0), m2 * (1.0 / 9.0) - m1 * m1));

  // P0-B fix: Prefer current pixel's own valid distance (falling back to alpha-weighted average, never min-distance!).
  let hasCenterDist = dCenter > 1.0;
  let fallbackDist = select(-1.0, dSum / max(1e-4, dW), dW > 1e-4);
  let repDist = select(fallbackDist, dCenter, hasCenterDist);
  let hasDist = repDist > 1.0;
  let depthSplit = select(0.0, smoothstep(0.18, 0.55, (dMax - dMin) / max(dMin, 450.0)), dMax > dMin && dMin < 1e8);

  let dir = lcPixelDir(pos.xy);
  let prevDir = select(dir, normalize(dir * repDist + lc.prevCloudMotion.xyz), hasDist);
  let prevZ = dot(prevDir, lc.prevForward.xyz);
  if (prevZ <= 0.05) {
    return LcResolveOut(smoothCur);
  }
  let prevNdcX = dot(prevDir, lc.prevRight.xyz) / (prevZ * lc.prevRight.w);
  let prevNdcY = dot(prevDir, lc.prevUp.xyz) / (prevZ * lc.prevUp.w);
  let prevUv = vec2f(prevNdcX * 0.5 + 0.5, 0.5 - prevNdcY * 0.5);
  if (any(prevUv < vec2f(0.0)) || any(prevUv > vec2f(1.0))) {
    return LcResolveOut(smoothCur);
  }

  let histRaw = textureSampleLevel(lcHistoryTex, lcClampLinear, prevUv, 0.0);
  // Suppress uncorroborated 1-pixel live-phase spikes on razor-thin cloud specks.
  let ringPad = (ringMax - ringMin) * 0.25 + vec4f(0.012);
  let cSafe = clamp(cCenter, max(vec4f(0.0), ringMin - ringPad), ringMax + ringPad);

  let gamma = select(1.40, 1.15, isLive);
  let varLo = m1 - sigma * gamma;
  let varHi = m1 + sigma * gamma;
  let lo = max(vec4f(0.0), max(cMin - vec4f(0.008), varLo - vec4f(0.004)));
  let hi = min(cMax + vec4f(0.008), varHi + vec4f(0.004));
  let histClamped = clamp(histRaw, lo, max(lo, hi));

  // Fast disocclusion rejection (prevents ghost curtains during rapid vertical cloud fly-throughs):
  // if current pixel is clean sky while history holds cloud (or vice versa), flush stale history immediately!
  let skyClear = smoothstep(0.015, 0.001, smoothCur.a) * smoothstep(0.02, 0.12, histRaw.a);
  let clampErr = length(histRaw - histClamped);
  let alphaErr = abs(histRaw.a - smoothCur.a);
  let lumaErr = abs(mzLuma(histRaw.rgb) - mzLuma(smoothCur.rgb));
  let disocc = max(
    max(smoothstep(0.004, 0.045, clampErr), smoothstep(0.06, 0.24, alphaErr)),
    max(depthSplit * 0.75, max(skyClear, smoothstep(0.05, 0.22, lumaErr)))
  );

  // Smooth static temporal convergence (0.20 / 0.08) + aggressive disocclusion flush (0.88 / 0.82) on rapid fly-throughs.
  if (isLive) {
    let blend = mix(0.20, 0.88, disocc);
    return LcResolveOut(mix(histClamped, cSafe, blend));
  }
  let offBlend = mix(0.08, 0.82, disocc);
  return LcResolveOut(mix(histClamped, smoothCur, offBlend));
}
