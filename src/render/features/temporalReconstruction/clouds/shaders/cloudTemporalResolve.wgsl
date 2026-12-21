// Main-scene 4-state volumetric cloud temporal resolve (M3 VRR-aware).
// Runs over dynamic-scaled unexposed linear radiance so EV100 changes never invalidate history.
// Handles all 4 internal march states encoded in `marchComplete.b`:
//   - Unsampled (0.00): 3/4 pixels of Queue 1 (2x2 Bayer) tiles -> exact pixel-locked history on static
//     views, motion-adaptive neighborhood-clamped reprojection on moving views, and bilinear 4-neighbor
//     spatial fallback on disocclusion (zero black holes, zero checkerboard, zero ghosting).
//   - SampledEmpty (0.33): confirmed clear sky or Queue 0 culled -> clean zero output.
//   - SampledCloud (0.67): marched cloud pixel -> depth-gated history + stride-aware 3x3 variance clip.
//   - SceneClipped (1.00): foreground geometry silhouette -> bypasses unjittered temporal blending.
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
  @location(2) resolvedComplete: vec4f,
};

fn lcInArc(d: f32, seg: vec2f) -> bool {
  return d > 0.0 && d >= seg.x && d <= seg.y;
}

fn lcAgreement(d: f32, expected: f32, alpha: f32, current: f32) -> f32 {
  let error = abs(d - expected) / (expected + 18.0);
  let opacity = abs(alpha - current);
  return (1.0 - smoothstep(0.012, 0.067, error)) * (1.0 - smoothstep(0.014, 0.10, opacity));
}

fn lcDepthAgreement(d: f32, expected: f32) -> f32 {
  let error = abs(d - expected) / (expected + 24.0);
  return 1.0 - smoothstep(0.015, 0.085, error);
}

@fragment
fn lcResolveFragmentMain(@builtin(position) pos: vec4f) -> LcResolveOut {
  let p = vec2i(pos.xy);
  let size = vec2i(lc.viewport.xy);
  let marchComplete = textureLoad(lcMarchCompleteTex, p, 0);
  let state = marchComplete.b;
  let queueVal = marchComplete.a;
  let isQ1 = queueVal > 0.25 && queueVal < 0.75;
  let clear = LcResolveOut(vec4f(0.0), -1.0, vec4f(marchComplete.rg, LC_STATE_SAMPLED_EMPTY, queueVal));

  // State 2: SampledEmpty (marched clear sky or Queue 0 culled tile) -> zero color/dist texture reads!
  if (state > 0.15 && state <= 0.50) {
    return clear;
  }

  // State 4: SceneClipped silhouettes live on the jittered opaque raster and bypass unjittered blending.
  if (marchComplete.r < 0.5 || state > 0.85) {
    let dClip = textureLoad(lcMarchDistTex, p, 0).r;
    let nowClip = textureLoad(lcMarchColorTex, p, 0);
    return LcResolveOut(nowClip, dClip, marchComplete);
  }

  let dir = lcPixelDir(pos.xy);
  let ray = lcViewRay(dir);
  let isCut = lc.prevForward.w > 0.5;
  let delta = lc.prevCloudMotion.xyz;

  // State 1: Unsampled (3/4 pixels of a Queue 1 2x2 Bayer tile).
  if (state <= 0.15) {
    // 1. Gather the 4 bracketing sampled Bayer neighbors (stride 2) for spatial bounds & disocclusion fallback.
    let bayer = vec2i(lcBayerOffset(u32(lc.localUp.w)));
    let cell = vec2i(floor(vec2f(p - bayer) * 0.5)) * 2 + bayer;
    let bf = clamp(vec2f(p - cell) * 0.5, vec2f(0.0), vec2f(1.0));

    var spatialColor = vec4f(0.0);
    var spatialDistNum = 0.0;
    var spatialCloudW = 0.0;
    var spatialTotalW = 0.0;
    var lo = vec4f(1e9);
    var hi = vec4f(-1e9);
    var validNeighbors = 0u;

    for (var i = 0; i < 4; i++) {
      let off = vec2i((i & 1) * 2, (i >> 1) * 2);
      let q = clamp(cell + off, vec2i(0), size - vec2i(1));
      let qMeta = textureLoad(lcMarchCompleteTex, q, 0);
      if (qMeta.r < 0.5 || qMeta.b <= 0.50) {
        continue;
      }
      let bw = select(1.0 - bf.x, bf.x, (i & 1) == 1) * select(1.0 - bf.y, bf.y, (i >> 1) == 1);
      let w = max(bw, 0.05);
      var qD = -1.0;
      var qC = vec4f(0.0);
      if (qMeta.b > 0.50) {
        qD = textureLoad(lcMarchDistTex, q, 0).r;
        if (qD > 0.0) {
          qC = textureLoad(lcMarchColorTex, q, 0);
        }
      }
      spatialColor += qC * w;
      spatialTotalW += w;
      lo = min(lo, qC);
      hi = max(hi, qC);
      validNeighbors += 1u;
      if (qD > 0.0) {
        spatialDistNum += qD * w;
        spatialCloudW += w;
      }
    }

    let hasSpatial = spatialTotalW > 0.0;
    let spColor = select(vec4f(0.0), spatialColor / max(spatialTotalW, 1e-6), hasSpatial);
    let spDist = select(-1.0, spatialDistNum / max(spatialCloudW, 1e-6), spatialCloudW > 0.0);
    let fallbackState = select(LC_STATE_SAMPLED_EMPTY, LC_STATE_SAMPLED_CLOUD, spDist > 0.0 && spColor.a > 0.0001);
    let fallback = LcResolveOut(spColor, spDist, vec4f(1.0, 0.0, fallbackState, queueVal));

    if (isCut || ray.s0.y <= ray.s0.x) {
      return fallback;
    }

    // 2. Estimate reprojection distance (prefer own previous depth when near-static, else spatial neighbor depth).
    let selfPrevD = textureLoad(lcHistoryDistTex, p, 0).r;
    let estD = select(spDist, selfPrevD, selfPrevD > 0.0 && (spDist <= 0.0 || length(delta) < 0.25));
    if (estD <= 0.0) {
      return clear;
    }

    let seg = select(ray.s0, ray.s1, lcInArc(estD, ray.s1));
    if (!lcInArc(estD, seg)) {
      return fallback;
    }

    let prev = dir * estD + delta;
    let z = dot(prev, lc.prevForward.xyz);
    if (z <= 0.0) {
      return fallback;
    }
    let ndc = vec2f(dot(prev, lc.prevRight.xyz), dot(prev, lc.prevUp.xyz))
            / (z * vec2f(lc.prevRight.w, lc.prevUp.w));
    let pixel = (vec2f(0.5) + vec2f(0.5, -0.5) * ndc) * lc.viewport.xy;
    if (any(pixel < vec2f(0.5)) || any(pixel > lc.viewport.xy - vec2f(0.5))) {
      return fallback;
    }

    let motionPx = length(pixel - pos.xy);
    let motion = max(smoothstep(0.5, 10.0, motionPx), smoothstep(2.0, 48.0, length(delta)));

    // 3. Static exact pixel-locked fast path: on zero-motion views, pixel p was directly marched 1..3
    //    frames ago at exact full internal resolution -> rescale by storage ratio with zero spatial blur!
    if (motionPx < 0.12 && length(delta) < 0.05) {
      let selfMeta = textureLoad(lcHistoryCompleteTex, p, 0);
      if (selfMeta.r > 0.5) {
        if (selfPrevD <= 0.0) {
          return clear;
        }
        let selfPast = textureLoad(lcHistoryTex, p, 0);
        let scaled = vec4f(selfPast.rgb * lc.rayInfo.w, selfPast.a);
        return LcResolveOut(scaled, selfPrevD, vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal));
      }
    }

    // 4. Moving camera / wind advection: depth-gated bilinear history fetch + motion-adaptive spatial clamp.
    let expected = length(prev);
    let corner = vec2i(floor(pixel - vec2f(0.5)));
    let f = fract(pixel - vec2f(0.5));
    var total = 0.0;
    var past = vec4f(0.0);
    var pastDistNum = 0.0;

    for (var i = 0; i < 4; i++) {
      let off = vec2i(i & 1, i >> 1);
      let q = clamp(corner + off, vec2i(0), size - vec2i(1));
      let oldMeta = textureLoad(lcHistoryCompleteTex, q, 0);
      if (oldMeta.r < 0.5) {
        continue;
      }
      let oldD = textureLoad(lcHistoryDistTex, q, 0).r;
      if (oldD <= 0.0) {
        continue;
      }
      let bilinear = select(vec2f(1.0) - f, f, off == vec2i(1));
      let weight = bilinear.x * bilinear.y * lcDepthAgreement(oldD, expected);
      past += textureLoad(lcHistoryTex, q, 0) * weight;
      pastDistNum += oldD * weight;
      total += weight;
    }

    if (total <= 0.12) {
      return fallback;
    }
    let pastScaled = vec4f(past.rgb * lc.rayInfo.w, past.a) / total;
    let pastD = pastDistNum / total;

    if (!hasSpatial || validNeighbors == 0u) {
      return LcResolveOut(pastScaled, pastD, vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal));
    }

    // Pad spatial AABB slightly on slow motion so sub-2px silhouettes stay crisp; tighten on fast pan.
    let span = max(hi - lo, vec4f(0.01));
    let pad = span * mix(0.25, 0.02, smoothstep(0.4, 4.0, motionPx));
    let clampedPast = clamp(pastScaled, max(vec4f(0.0), lo - pad), hi + pad);
    let clampMix = smoothstep(0.12, 1.2, motionPx + length(delta) * 0.25);
    let recon = mix(pastScaled, clampedPast, clampMix);
    let historyTrust = (1.0 - 0.55 * motion) * smoothstep(0.12, 0.78, total);
    let outColor = mix(spColor, recon, historyTrust);
    let outD = select(pastD, mix(spDist, pastD, historyTrust), spDist > 0.0);
    if (outColor.a <= 0.0001 || outD <= 0.0) {
      return clear;
    }
    return LcResolveOut(outColor, outD, vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal));
  }

  // State 3: SampledCloud (pixel was marched this frame and hit clouds).
  let d = textureLoad(lcMarchDistTex, p, 0).r;
  if (d <= 0.0) {
    return clear;
  }
  let now = textureLoad(lcMarchColorTex, p, 0);
  let live = LcResolveOut(now, d, vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal));
  if (isCut) {
    return live;
  }
  if (ray.s0.y <= ray.s0.x) {
    return clear;
  }
  let seg = select(ray.s0, ray.s1, lcInArc(d, ray.s1));
  if (!lcInArc(d, seg)) {
    return clear;
  }
  // On Queue 2 full-rate tiles preserve exact unblended thin horizon rim; Queue 1 accumulates across Bayer cycle.
  if (!isQ1 && ray.sky > 0.0 && ray.sky < 1.0) {
    return live;
  }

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
  // Stride 2 on Queue 1 tiles so all 8 neighbors lie on the active 2x2 Bayer lattice!
  let stride = select(1, 2, isQ1);
  var lo = now;
  var hi = now;
  var sum = vec4f(0.0);
  var square = vec4f(0.0);
  var count = 1.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let q = p + vec2i(x * stride, y * stride);
      if ((x == 0 && y == 0) || any(q < vec2i(0)) || any(q >= size)) {
        continue;
      }
      let qMeta = textureLoad(lcMarchCompleteTex, q, 0);
      if (qMeta.r < 0.5 || qMeta.b <= 0.50) {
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
  let history = 0.80 * (1.0 - motion) * smoothstep(0.12, 0.92, total)
              * smoothstep(1.0, 5.0, count) * (1.0 - smoothstep(0.05, 0.19, mismatch));
  let result = mix(now, clipped, history);
  let alpha = mix(result.a, now.a, smoothstep(0.96, 0.995, now.a));
  return LcResolveOut(
    vec4f(result.rgb * (alpha / max(result.a, 1e-6)), alpha),
    d,
    vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal)
  );
}
