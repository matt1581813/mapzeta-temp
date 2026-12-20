// Reconstruct both phases from a four-point diamond in full pixel coordinates.
@group(2) @binding(0) var lcHalfColorTex: texture_2d<f32>;
@group(2) @binding(1) var lcHalfDistTex: texture_2d<f32>;
@group(2) @binding(2) var lcHistoryTex: texture_2d<f32>;
@group(2) @binding(3) var lcHistoryDistTex: texture_2d<f32>;

struct LcResolveOut {
  @location(0) resolved: vec4f,
  @location(1) resolvedDist: f32,
};

struct LcTap {
  c: vec4f,
  d: f32,
};

// Negative distance distinguishes sky (-1) from discarded storage values (-2).
// Reject nonfinite bits at texture ingress, before any arithmetic or moments.
fn lcTap(c: vec4f, d: f32) -> LcTap {
  let exponent = 0x7f800000u;
  if (any((bitcast<vec4u>(c) & vec4u(exponent)) == vec4u(exponent)) ||
      (bitcast<u32>(d) & exponent) == exponent) {
    return LcTap(vec4f(0.0), -2.0);
  }
  if (c.a <= 0.0001) {
    return LcTap(vec4f(0.0), -1.0);
  }
  if (d <= 0.0 || d > 230000.0) {
    return LcTap(vec4f(0.0), -2.0);
  }
  return LcTap(c, d);
}

fn lcLive(p: vec2i) -> LcTap {
  let q = clamp(vec2i(p.x >> 1, p.y), vec2i(0), vec2i(lc.halfInfo.xy) - vec2i(1));
  return lcTap(textureLoad(lcHalfColorTex, q, 0), textureLoad(lcHalfDistTex, q, 0).r);
}

fn lcSupport(a: LcTap, b: LcTap) -> f32 {
  if (min(a.d, b.d) < 0.0) {
    return select(0.0, 1.0, a.d == -1.0 && b.d == -1.0);
  }
  let delta = abs(a.d - b.d) / (28.0 + min(a.d, b.d));
  return (1.0 - smoothstep(0.035, 0.16, delta)) *
         (1.0 - smoothstep(0.08, 0.36, abs(a.c.a - b.c.a)));
}

@fragment
fn lcResolveFragmentMain(@builtin(position) pos: vec4f) -> LcResolveOut {
  let p = vec2i(pos.xy);
  let live = ((p.x + p.y + i32(lc.halfInfo.z)) & 1) == 0;
  let u = vec2i(1, select(0, 1, live));
  let v = vec2i(-u.y, u.x);
  let taps = array<LcTap, 4>(lcLive(p - u), lcLive(p + u), lcLive(p - v), lcLive(p + v));
  var center = LcTap(vec4f(0.0), -2.0);
  if (live) {
    center = lcLive(p);
  }

  // Anchor on an observed mode, with a preference for an uninterrupted opposite pair.
  var anchor = center;
  var best = 0.0;
  var backing = 0.0;
  for (var i = 0u; i < 4u; i++) {
    let a = taps[i];
    backing += lcSupport(center, a);
    let pair = taps[i ^ 1u];
    let contrast = length(a.c.rgb - pair.c.rgb) / (0.001 + length(a.c.rgb + pair.c.rgb));
    let score = lcSupport(a, pair) * (1.5 - 0.5 * contrast)
              + lcSupport(a, taps[i ^ 2u]) + lcSupport(a, taps[i ^ 3u])
              + select(0.0, 0.05, a.d >= -1.0);
    if (score > best) {
      best = score;
      anchor = a;
    }
  }
  // Preserve an isolated diagonal when a horizontal/vertical filament continues;
  // reject isolated 1-px sky/far-depth dark holes surrounded by a coherent foreground cloud cluster.
  var keep = center.d >= -1.0;
  if (keep && backing < 0.35 && best > 2.25) {
    if (center.d == -1.0 && anchor.d > 0.0) {
      keep = false;
    } else {
      keep = lcSupport(center, lcLive(p + vec2i(2, 0))) + lcSupport(center, lcLive(p - vec2i(2, 0)))
           + lcSupport(center, lcLive(p + vec2i(0, 2))) + lcSupport(center, lcLive(p - vec2i(0, 2))) > 0.6;
    }
  }
  if (keep) {
    anchor = center;
  }
  if (anchor.d < 0.0) {
    return LcResolveOut(vec4f(0.0), -1.0);
  }

  var lo = vec4f(65504.0);
  var hi = vec4f(0.0);
  var sum = vec4f(0.0);
  var squares = vec4f(0.0);
  var dist = 0.0;
  var weight = 0.0;
  for (var i = 0u; i < 4u; i++) {
    let a = taps[i];
    let w = lcSupport(anchor, a);
    if (w > 0.08) {
      lo = min(lo, a.c);
      hi = max(hi, a.c);
      sum += w * a.c;
      squares += w * a.c * a.c;
      dist += w * a.d;
      weight += w;
    }
  }
  if (weight < 0.1) {
    return LcResolveOut(anchor.c, anchor.d);
  }
  let mean = sum / weight;
  let sigma = sqrt(max(vec4f(0.0), squares / weight - mean * mean));
  var current = mean;
  var depth = dist / weight;
  if (keep) {
    let pad = 0.06 * (hi - lo);
    let bounded = clamp(center.c, lo - pad, hi + pad);
    let error = length(center.c.rgb - bounded.rgb) / max(0.002, length(mean.rgb))
              + 1.8 * abs(center.c.a - bounded.a);
    let reject = smoothstep(1.2, 2.8, weight) * smoothstep(0.045, 0.23, error);
    // On incoherent edges the half-centre/half-diagonal kernel has the same
    // second spatial moment as the missing phase's unit-radius cross.
    let contrast = length(sigma.rgb) / max(0.002, length(mean.rgb)) + sigma.a;
    let noisy = smoothstep(0.07, 0.26, contrast) * smoothstep(1.8, 3.6, weight);
    let corrected = mix(center.c, bounded, reject);
    current = mix(corrected, mean, 0.5 * max(noisy, reject));
    depth = mix(center.d, depth, reject);
  }
  let spatial = LcResolveOut(current, depth);
  let prev = lcPixelDir(pos.xy) * depth + lc.prevCloudMotion.xyz;
  let z = dot(prev, lc.prevForward.xyz);
  if (lc.prevForward.w > 0.5 || z <= 0.01) {
    return spatial;
  }
  let ndc = vec2f(dot(prev, lc.prevRight.xyz), dot(prev, lc.prevUp.xyz)) /
            (z * vec2f(lc.prevRight.w, lc.prevUp.w));
  let uv = vec2f(0.5) + vec2f(0.5, -0.5) * ndc;
  if (any(uv < vec2f(0.0)) || any(uv > vec2f(1.0))) {
    return spatial;
  }

  let size = vec2i(lc.viewport.xy);
  let coord = uv * lc.viewport.xy - vec2f(0.5);
  let base = vec2i(floor(coord));
  let f = fract(coord);
  let expected = LcTap(current, length(prev));
  var past = vec4f(0.0);
  var confidence = 0.0;
  for (var i = 0; i < 4; i++) {
    let offset = vec2i(i & 1, i >> 1);
    let q = clamp(base + offset, vec2i(0), size - vec2i(1));
    let a = lcTap(textureLoad(lcHistoryTex, q, 0), textureLoad(lcHistoryDistTex, q, 0).r);
    let bilinear = select(vec2f(1.0) - f, f, offset == vec2i(1));
    let w = bilinear.x * bilinear.y * lcSupport(expected, a);
    past += w * a.c;
    confidence += w;
  }
  if (confidence < 0.08) {
    return spatial;
  }
  past /= confidence;
  let margin = 0.02 * current;
  let lower = min(current, max(lo, mean - 1.35 * sigma)) - margin;
  let upper = max(current, min(hi, mean + 1.35 * sigma)) + margin;
  let clipped = clamp(past, lower, upper);
  let mismatch = length(past.rgb - clipped.rgb) / max(0.002, length(current.rgb))
               + abs(past.a - current.a) * 2.0;
  let motion = smoothstep(0.5, 12.0, length(coord - vec2f(p)));
  let history = mix(0.70, 0.40, motion) * smoothstep(0.08, 0.88, confidence)
              * (1.0 - smoothstep(0.045, 0.23, mismatch));
  let result = mix(current, clipped, history);
  // Do not reopen an opaque path with a partially transparent previous pixel.
  let alpha = mix(result.a, current.a, smoothstep(0.975, 1.0, current.a));
  return LcResolveOut(vec4f(result.rgb * (alpha / max(result.a, 0.0001)), alpha), depth);
}
