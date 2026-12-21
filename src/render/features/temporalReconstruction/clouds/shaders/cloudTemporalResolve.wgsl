// Main-scene full-resolution volumetric cloud temporal resolve.
// Runs over unexposed SCENE_COLOR_SCALE (1 / 65536) radiance so EV100 changes never invalidate
// history. Scene-clipped silhouette pixels (marchComplete.r < 0.5) bypass unjittered temporal
// blending so foreground geometry silhouettes remain crisp and correlated in display composition.
// Requires: scatteringUtils.wgsl + cloudSceneCommon.wgsl.

@group(2) @binding(0) var lcMarchColorTex: texture_2d<f32>;
@group(2) @binding(1) var lcMarchDistTex: texture_2d<f32>;
@group(2) @binding(2) var lcMarchCompleteTex: texture_2d<f32>;
@group(2) @binding(3) var lcHistoryTex: texture_2d<f32>;
@group(2) @binding(4) var lcHistoryDistTex: texture_2d<f32>;
@group(2) @binding(5) var lcHistoryCompleteTex: texture_2d<f32>;

struct LcResolveOut {
  @location(0) resolved: vec4f,
  @location(1) resolvedDist: f32,
  @location(2) resolvedComplete: vec2f,
};

fn lcInArc(d: f32, seg: vec2f) -> bool {
  return d > 0.0 && d >= seg.x && d <= seg.y;
}

fn lcAgreement(d: f32, expected: f32, alpha: f32, current: f32) -> f32 {
  let error = abs(d - expected) / (expected + 18.0);
  let opacity = abs(alpha - current);
  return (1.0 - smoothstep(0.012, 0.067, error)) * (1.0 - smoothstep(0.014, 0.10, opacity));
}

@fragment
fn lcResolveFragmentMain(@builtin(position) pos: vec4f) -> LcResolveOut {
  let p = vec2i(pos.xy);
  let marchComplete = textureLoad(lcMarchCompleteTex, p, 0).rg;
  let d = textureLoad(lcMarchDistTex, p, 0).r;
  let clear = LcResolveOut(vec4f(0.0), -1.0, marchComplete);
  if (d <= 0.0) {
    return clear;
  }
  let now = textureLoad(lcMarchColorTex, p, 0);
  let live = LcResolveOut(now, d, marchComplete);

  // Scene-clipped silhouettes live on the jittered opaque raster and bypass unjittered blending.
  if (marchComplete.r < 0.5 || lc.prevForward.w > 0.5) {
    return live;
  }

  let dir = lcPixelDir(pos.xy);
  let ray = lcViewRay(dir);
  if (ray.s0.y <= ray.s0.x) {
    return clear;
  }
  let seg = select(ray.s0, ray.s1, lcInArc(d, ray.s1));
  if (!lcInArc(d, seg)) {
    return clear;
  }
  if (ray.sky > 0.0 && ray.sky < 1.0) {
    return live;
  }

  let delta = lc.prevCloudMotion.xyz;
  let prev = dir * d + delta;
  let z = dot(prev, lc.prevForward.xyz);
  if (z <= 0.0) {
    return live;
  }
  let ndc = vec2f(dot(prev, lc.prevRight.xyz), dot(prev, lc.prevUp.xyz))
          / (z * vec2f(lc.prevRight.w, lc.prevUp.w));
  let pixel = (vec2f(0.5) + vec2f(0.5, -0.5) * ndc) * lc.viewport.xy;
  let motion = max(smoothstep(0.4, 6.0, length(pixel - pos.xy)), smoothstep(2.0, 38.0, length(delta)));
  if (motion >= 1.0 || any(pixel < vec2f(0.5)) || any(pixel > lc.viewport.xy - vec2f(0.5))) {
    return live;
  }

  let expected = length(prev);
  let size = vec2i(lc.viewport.xy);
  let corner = vec2i(floor(pixel - vec2f(0.5)));
  let f = fract(pixel - vec2f(0.5));
  var total = 0.0;
  var past = vec4f(0.0);

  // Depth-gated and completeness-gated bilinear history fetch.
  for (var i = 0; i < 4; i++) {
    let off = vec2i(i & 1, i >> 1);
    let q = min(corner + off, size - vec2i(1));
    let oldComplete = textureLoad(lcHistoryCompleteTex, q, 0).r;
    if (oldComplete < 0.5) {
      continue;
    }
    let oldD = textureLoad(lcHistoryDistTex, q, 0).r;
    if (oldD <= 0.0) {
      continue;
    }
    let xy = ((vec2f(q) + vec2f(0.5)) * lc.viewport.zw - vec2f(0.5))
           * vec2f(2.0 * lc.prevRight.w, -2.0 * lc.prevUp.w);
    let oldDir = normalize(lc.prevForward.xyz + lc.prevRight.xyz * xy.x + lc.prevUp.xyz * xy.y);
    if (!lcInArc(dot(oldDir * oldD - delta, dir), seg)) {
      continue;
    }
    let c = textureLoad(lcHistoryTex, q, 0);
    let bilinear = select(vec2f(1.0) - f, f, off == vec2i(1));
    let weight = bilinear.x * bilinear.y * lcAgreement(oldD, expected, c.a, now.a);
    past += c * weight;
    total += weight;
  }
  if (total <= 0.12) {
    return live;
  }
  past = vec4f(past.rgb * lc.rayInfo.w, past.a) / total;

  // Depth-gated and completeness-gated 3x3 neighborhood variance clip (1.25 sigma).
  var lo = now;
  var hi = now;
  var sum = vec4f(0.0);
  var square = vec4f(0.0);
  var count = 1.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let q = p + vec2i(x, y);
      if ((x == 0 && y == 0) || any(q < vec2i(0)) || any(q >= size)) {
        continue;
      }
      if (textureLoad(lcMarchCompleteTex, q, 0).r < 0.5) {
        continue;
      }
      let otherD = textureLoad(lcMarchDistTex, q, 0).r;
      if (!lcInArc(otherD, seg)) {
        continue;
      }
      let c = textureLoad(lcMarchColorTex, q, 0);
      let weight = lcAgreement(otherD, d, c.a, now.a);
      if (weight > 0.0) {
        let change = c - now;
        lo = min(lo, c);
        hi = max(hi, c);
        sum += change * weight;
        square += change * change * weight;
        count += weight;
      }
    }
  }
  let mean = sum / count;
  let sigma = sqrt(max(vec4f(0.0), square / count - mean * mean));
  let lower = max(lo, now + mean - 1.25 * sigma);
  let upper = min(hi, now + mean + 1.25 * sigma);
  let clipped = clamp(past, lower, upper);
  let mismatch = length(past.rgb - now.rgb) / max(0.001, length(now.rgb)) + 2.0 * abs(past.a - now.a);
  let history = 0.79 * (1.0 - motion) * smoothstep(0.12, 0.92, total)
              * smoothstep(1.0, 5.0, count) * (1.0 - smoothstep(0.035, 0.19, mismatch));
  let result = mix(now, clipped, history);
  let alpha = mix(result.a, now.a, smoothstep(0.96, 0.995, now.a));
  return LcResolveOut(vec4f(result.rgb * (alpha / max(result.a, 1e-6)), alpha), d, marchComplete);
}
