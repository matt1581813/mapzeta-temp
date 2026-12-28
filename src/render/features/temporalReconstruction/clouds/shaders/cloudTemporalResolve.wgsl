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

override lcTier: u32 = 2u;

struct LcResolveOut {
  @location(0) resolved: vec4f,
  @location(1) resolvedDist: f32,
  @location(2) resolvedComplete: vec4f,
};

fn lcSanitizeCloud(v: vec4f) -> vec4f {
  let finR = (bitcast<vec3u>(v.rgb) & vec3u(0x7f800000u)) != vec3u(0x7f800000u);
  let finA = (bitcast<u32>(v.a) & 0x7f800000u) != 0x7f800000u;
  if (!all(finR) || !finA) {
    return vec4f(0.0);
  }
  return vec4f(clamp(v.rgb, vec3f(0.0), vec3f(50000.0)), clamp(v.a, 0.0, 1.0));
}

fn lcInArc(d: f32, seg: vec2f) -> bool {
  return d > 0.0 && d >= seg.x && d <= seg.y;
}

fn lcAgreement(d: f32, expected: f32, alpha: f32, current: f32, deltaLen: f32) -> f32 {
  let error = abs(d - expected) / (expected + 18.0);
  let parallaxPx = deltaLen / max(1.0, expected * lc.rayInfo.z);
  let farRelax = smoothstep(14000.0, 32000.0, expected) * (1.0 - smoothstep(0.15, 0.85, parallaxPx));
  let errLo = mix(0.012, 0.22, farRelax);
  let errHi = mix(0.067, 0.72, farRelax);
  let opacity = abs(alpha - current);
  // Relax opacity mismatch gate on same-depth translucent cloud perimeters (`min(alpha, current) < 0.70`)
  // so sub-step wispy rims converge smoothly under wind/jitter instead of rejecting temporal history,
  // while keeping depth error strict on near clouds to prevent cross-layer overlap ghosting.
  let edgeRim = 1.0 - smoothstep(0.28, 0.82, min(alpha, current));
  let opLo = mix(mix(0.014, 0.032, farRelax), 0.16, edgeRim);
  let opHi = mix(mix(0.10, 0.16, farRelax), 0.62, edgeRim);
  return (1.0 - smoothstep(errLo, errHi, error)) * (1.0 - smoothstep(opLo, opHi, opacity));
}

fn lcDepthAgreement(d: f32, expected: f32, deltaLen: f32) -> f32 {
  let error = abs(d - expected) / (expected + 24.0);
  let parallaxPx = deltaLen / max(1.0, expected * lc.rayInfo.z);
  let farRelax = smoothstep(14000.0, 32000.0, expected) * (1.0 - smoothstep(0.15, 0.85, parallaxPx));
  let errLo = mix(0.015, 0.25, farRelax);
  let errHi = mix(0.085, 0.75, farRelax);
  return 1.0 - smoothstep(errLo, errHi, error);
}

struct LcPoreSeal {
  sealed: bool,
  color: vec4f,
  dist: f32,
};

// Seals isolated <= 2x2 (Ultra r=1..3) or <= 4x2 (Queue 1 stride=2) internal-res pores or firefly squares enclosed by
// semi-opaque/opaque cloud (`01_ridge` [999,412], `23a` [872,524]/[867,535], `32_sunset` [798,523]).
fn lcFindCardinalCloudTap(p: vec2i, dirStep: vec2i, r0: i32, r1: i32, r2: i32, hi: vec2i) -> vec4f {
  var bestQ = clamp(p + dirStep * r0, vec2i(0), hi);
  var bestC = vec4f(0.0, 0.0, 0.0, -1.0);
  let m0 = textureLoad(lcMarchCompleteTex, bestQ, 0);
  if (m0.r >= 0.5 && m0.b > 0.50 && m0.b <= 0.85) {
    bestC = lcSanitizeCloud(textureLoad(lcMarchColorTex, bestQ, 0));
    if (bestC.a >= 0.52) {
      return bestC;
    }
  }
  let q1 = clamp(p + dirStep * r1, vec2i(0), hi);
  let m1 = textureLoad(lcMarchCompleteTex, q1, 0);
  if (m1.r >= 0.5 && m1.b > 0.50 && m1.b <= 0.85) {
    let c1 = lcSanitizeCloud(textureLoad(lcMarchColorTex, q1, 0));
    if (c1.a > bestC.a) {
      bestC = c1;
      if (bestC.a >= 0.52) {
        return bestC;
      }
    }
  }
  let q2 = clamp(p + dirStep * r2, vec2i(0), hi);
  let m2 = textureLoad(lcMarchCompleteTex, q2, 0);
  if (m2.r >= 0.5 && m2.b > 0.50 && m2.b <= 0.85) {
    let c2 = lcSanitizeCloud(textureLoad(lcMarchColorTex, q2, 0));
    if (c2.a > bestC.a) {
      bestC = c2;
    }
  }
  return bestC;
}

fn lcTrySealStride2Pore(p: vec2i, size: vec2i, stride2: bool, hasCloud: bool, curColor: vec4f, curDist: f32) -> LcPoreSeal {
  let hi = size - vec2i(1);
  let r0 = select(1, 2, stride2);
  let r1 = select(2, 4, stride2);
  let r2 = select(3, 5, stride2);
  let cU = lcFindCardinalCloudTap(p, vec2i(0, -1), r0, r1, r2, hi);
  if (cU.a < 0.38) {
    return LcPoreSeal(false, curColor, curDist);
  }
  let cD = lcFindCardinalCloudTap(p, vec2i(0, 1), r0, r1, r2, hi);
  if (cD.a < 0.38) {
    return LcPoreSeal(false, curColor, curDist);
  }
  let cL = lcFindCardinalCloudTap(p, vec2i(-1, 0), r0, r1, r2, hi);
  if (cL.a < 0.38) {
    return LcPoreSeal(false, curColor, curDist);
  }
  let cR = lcFindCardinalCloudTap(p, vec2i(1, 0), r0, r1, r2, hi);
  if (cR.a < 0.38) {
    return LcPoreSeal(false, curColor, curDist);
  }
  let minA = min(min(cL.a, cR.a), min(cU.a, cD.a));
  if (minA < 0.38) {
    return LcPoreSeal(false, curColor, curDist);
  }
  // Check 4 diagonal r=2 corners to confirm true 8-directional enclosure (not a narrow 1-px diagonal slit!).
  var diagSupport = 0u;
  var diagSum = vec4f(0.0);
  let diagOffs = array<vec2i, 4>(vec2i(-2, -2), vec2i(2, -2), vec2i(-2, 2), vec2i(2, 2));
  for (var di = 0u; di < 4u; di++) {
    let qDiag = clamp(p + diagOffs[di], vec2i(0), hi);
    let mDiag = textureLoad(lcMarchCompleteTex, qDiag, 0);
    if (mDiag.r >= 0.5 && mDiag.b > 0.50 && mDiag.b <= 0.85) {
      let cDiag = lcSanitizeCloud(textureLoad(lcMarchColorTex, qDiag, 0));
      if (cDiag.a >= 0.36) {
        diagSupport += 1u;
        diagSum += cDiag;
      }
    }
  }
  if (diagSupport < 3u) {
    return LcPoreSeal(false, curColor, curDist);
  }
  let curA = select(0.0, curColor.a, hasCloud);
  let curL = select(0.0, mzLuma(curColor.rgb), hasCloud);
  let lL = mzLuma(cL.rgb);
  let lR = mzLuma(cR.rgb);
  let lU = mzLuma(cU.rgb);
  let lD = mzLuma(cD.rgb);
  let hi0 = max(lL, lR);
  let lo0 = min(lL, lR);
  let hi1 = max(lU, lD);
  let lo1 = min(lU, lD);
  let secondRingL = max(min(hi0, hi1), max(lo0, lo1));
  let alphaW = smoothstep(0.024, 0.105, minA - curA) * smoothstep(0.32, 0.56, minA);
  let brightW = select(0.0, smoothstep(0.34, 0.62, minA) * smoothstep(secondRingL * 1.22, secondRingL * 1.62 + 1e-4, curL), hasCloud);
  let sealW = clamp(max(alphaW, brightW * 0.96), 0.0, 0.98);
  if (sealW <= 0.01) {
    return LcPoreSeal(false, curColor, curDist);
  }
  let meanC = (cL + cR + cU + cD + diagSum) / f32(4u + diagSupport);
  let dStep = r1;
  let dL = max(0.0, textureLoad(lcMarchDistTex, clamp(p + vec2i(-dStep, 0), vec2i(0), hi), 0).r);
  let dR = max(0.0, textureLoad(lcMarchDistTex, clamp(p + vec2i(dStep, 0), vec2i(0), hi), 0).r);
  let dU = max(0.0, textureLoad(lcMarchDistTex, clamp(p + vec2i(0, -dStep), vec2i(0), hi), 0).r);
  let dD = max(0.0, textureLoad(lcMarchDistTex, clamp(p + vec2i(0, dStep), vec2i(0), hi), 0).r);
  let dValidCnt = select(0.0, 1.0, dL > 0.0) + select(0.0, 1.0, dR > 0.0) + select(0.0, 1.0, dU > 0.0) + select(0.0, 1.0, dD > 0.0);
  let meanD = select(curDist, (dL + dR + dU + dD) / max(1.0, dValidCnt), dValidCnt > 0.5);
  if (!hasCloud) {
    return LcPoreSeal(meanD > 0.0, meanC, meanD);
  }
  return LcPoreSeal(true, mix(curColor, meanC, sealW), select(curDist, mix(curDist, meanD, alphaW), meanD > 0.0));
}

// Karis tone-weighted 3x3 spatial disocclusion filter for viewport-border entry & sub-texel moving cloud gaps
// (`13b` left border, Video Shot 3/4 `x < 100`, `gap33_mov`): eliminates single-frame 80..124 flashes & border clamp smear.
fn lcFilterDisoccludedCloud(p: vec2i, size: vec2i, stride: i32, now: vec4f, d: f32, seg: vec2f) -> vec4f {
  let kScale = 1.6;
  let w0 = 2.4 / (1.0 + mzLuma(now.rgb) * kScale);
  var acc = now * w0;
  var wSum = w0;
  for (var yy = -1; yy <= 1; yy++) {
    for (var xx = -1; xx <= 1; xx++) {
      if (xx == 0 && yy == 0) {
        continue;
      }
      let q = p + vec2i(xx * stride, yy * stride);
      if (any(q < vec2i(0)) || any(q >= size)) {
        continue;
      }
      let qMeta = textureLoad(lcMarchCompleteTex, q, 0);
      if (qMeta.r < 0.5 || qMeta.b <= 0.15 || qMeta.b > 0.85) {
        continue;
      }
      let spatialW = select(0.55, 0.85, xx == 0 || yy == 0);
      if (qMeta.b <= 0.50) {
        let skyRim = 1.0 - smoothstep(0.32, 0.78, now.a);
        wSum += spatialW * skyRim;
        continue;
      }
      let nD = textureLoad(lcMarchDistTex, q, 0).r;
      if (!lcInArc(nD, seg)) {
        continue;
      }
      let nC = lcSanitizeCloud(textureLoad(lcMarchColorTex, q, 0));
      let dW = lcDepthAgreement(nD, d, 0.0);
      let kw = (spatialW * dW) / (1.0 + mzLuma(nC.rgb) * kScale);
      acc += nC * kw;
      wSum += kw;
    }
  }
  return lcSanitizeCloud(acc / max(wSum, 1e-5));
}

@fragment
fn lcResolveFragmentMain(@builtin(position) pos: vec4f) -> LcResolveOut {
  let p = vec2i(pos.xy);
  let size = vec2i(lc.viewport.xy);
  let marchComplete = textureLoad(lcMarchCompleteTex, p, 0);
  let state = marchComplete.b;
  let queueVal = marchComplete.a;
  let isQ1 = lcTier >= 1u && queueVal > 0.25 && queueVal < 0.75;
  let clear = LcResolveOut(vec4f(0.0), -1.0, vec4f(marchComplete.rg, LC_STATE_SAMPLED_EMPTY, queueVal));

  // Queue 0 / Queue 1 ground-occluded pixels write complete.r = 0 with LC_STATE_SAMPLED_EMPTY
  // without storing marchColor/marchDist: emit clean zero while preserving cutEnc (zero stale read).
  if (marchComplete.r < 0.5 && state > 0.15 && state <= 0.50) {
    return clear;
  }

  // State 4: SceneClipped silhouettes live on the jittered opaque raster and bypass unjittered blending.
  if (marchComplete.r < 0.5 || state > 0.85) {
    let dClip = textureLoad(lcMarchDistTex, p, 0).r;
    let nowClip = lcSanitizeCloud(textureLoad(lcMarchColorTex, p, 0));
    return LcResolveOut(nowClip, dClip, marchComplete);
  }

  let isCut = lc.prevForward.w > 0.5;
  let trustCap = clamp(lc.ozoneProfile.w, 0.0, 1.0);
  let paramSteady = trustCap > 0.95;
  let delta = lc.prevCloudMotion.xyz;
  let deltaLen = length(delta);

  // State 2: SampledEmpty (marched clear sky or Queue 0 culled tile).
  // Fast-path (>99.5% of sky pixels): if history had no cloud (`priorD <= 0.0`) or on cut, 1 r32float load -> zero!
  // On the <0.5% cloud-to-sky perimeter where prior history held a translucent wisp (`priorD > 0.0`), decay
  // smoothly with wind/camera reprojection + 3x3 live-neighbor upper clamp so wisps never strobe 0 <-> live!
  if (state > 0.15 && state <= 0.50) {
    // Queue 0 culled tiles (`queueVal < 0.25`) are macro-empty clear sky — bypass ray projection & loads!
    if (queueVal >= 0.25) {
      let poreEmpty = lcTrySealStride2Pore(p, size, isQ1, false, vec4f(0.0), -1.0);
      if (poreEmpty.sealed) {
        return LcResolveOut(poreEmpty.color, poreEmpty.dist, vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal));
      }
    }
    if (isCut || queueVal < 0.25) {
      return clear;
    }
    let camRotStaticEmpty =
      dot(lc.camForward.xyz, lc.prevForward.xyz) > 0.999999 &&
      dot(lc.camRight.xyz, lc.prevRight.xyz) > 0.999999;
    var priorD = -1.0;
    var dirEmpty = vec3f(0.0);
    if (camRotStaticEmpty) {
      priorD = textureLoad(lcHistoryDistTex, p, 0).r;
      if (priorD <= 0.0) {
        return clear;
      }
      if (textureLoad(lcHistoryCompleteTex, p, 0).r < 0.5) {
        return clear;
      }
      // Unbiased progressive Monte Carlo accumulation on truly stationary camera + zero wind:
      // keeps hit/miss blue-noise jitter phases on thin twilight wisps (`25_dawn`, `12_twilight`, `02b`)
      // on the exact same 0.94 EMA as State 3 instead of snapping/clamping to 0 <-> live stipple.
      if (paramSteady && deltaLen < 0.05 && trustCap > 0.95) {
        let selfHistE = lcSanitizeCloud(textureLoad(lcHistoryTex, p, 0));
        let selfScaledE = vec4f(selfHistE.rgb * lc.rayInfo.w, selfHistE.a);
        let outStaticE = lcSanitizeCloud(selfScaledE * 0.94);
        if (outStaticE.a <= 0.0015) {
          return clear;
        }
        return LcResolveOut(outStaticE, priorD, vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal));
      }
      dirEmpty = lcPixelDir(pos.xy);
    } else {
      dirEmpty = lcPixelDir(pos.xy);
      let rzE = dot(dirEmpty, lc.prevForward.xyz);
      if (rzE <= 0.0) {
        return clear;
      }
      let rndcE = vec2f(dot(dirEmpty, lc.prevRight.xyz), dot(dirEmpty, lc.prevUp.xyz))
                / (rzE * vec2f(lc.prevRight.w, lc.prevUp.w));
      let rpxE = (vec2f(0.5) + vec2f(0.5, -0.5) * rndcE) * lc.viewport.xy;
      if (any(rpxE < vec2f(-1.5)) || any(rpxE > lc.viewport.xy + vec2f(1.5))) {
        return clear;
      }
      let riE = clamp(vec2i(floor(rpxE)), vec2i(0), size - vec2i(1));
      priorD = textureLoad(lcHistoryDistTex, riE, 0).r;
      if (priorD <= 0.0 || textureLoad(lcHistoryCompleteTex, riE, 0).r < 0.5) {
        return clear;
      }
    }
    let rayE = lcViewRay(dirEmpty);
    if (!lcInArc(priorD, rayE.s0) && !lcInArc(priorD, rayE.s1)) {
      return clear;
    }
    let prevE = dirEmpty * priorD + delta;
    let zE = dot(prevE, lc.prevForward.xyz);
    if (zE <= 0.0) {
      return clear;
    }
    let ndcE = vec2f(dot(prevE, lc.prevRight.xyz), dot(prevE, lc.prevUp.xyz))
             / (zE * vec2f(lc.prevRight.w, lc.prevUp.w));
    let pxRawE = (vec2f(0.5) + vec2f(0.5, -0.5) * ndcE) * lc.viewport.xy;
    if (any(pxRawE < vec2f(-1.5)) || any(pxRawE > lc.viewport.xy + vec2f(1.5))) {
      return clear;
    }
    let pxE = clamp(pxRawE, vec2f(0.5), lc.viewport.xy - vec2f(0.5));
    let motPxE = length(pxRawE - pos.xy);
    let staticWE = (1.0 - smoothstep(0.04, 0.45, motPxE + deltaLen * 0.04)) * select(0.0, 1.0, paramSteady);
    // Keep SampledEmpty soft decay active through static + gentle wind + slow pans (<= 0.75 px/f, preserving
    // <= 100 zero-flicker on 26_near_cloud 0.03 deg/f slow pans) while shutting off cleanly on fast pans (> 1.8 px/f).
    let rotMotionKillE = select(smoothstep(select(0.45, 0.75, lcTier >= 2u), select(1.25, 1.80, lcTier >= 2u), motPxE), 0.0, camRotStaticEmpty);
    let motE = max(max(smoothstep(select(0.45, 0.60, lcTier >= 2u), select(1.45, 2.20, lcTier >= 2u), motPxE), rotMotionKillE), smoothstep(2.0, 18.0, deltaLen));
    if (motE >= 1.0) {
      return clear;
    }
    let expE = length(prevE);
    let cornerE = vec2i(floor(pxE - vec2f(0.5)));
    let fE = fract(pxE - vec2f(0.5));
    var totE = 0.0;
    var pastE = vec4f(0.0);
    var distNumE = 0.0;
    var distWE = 0.0;
    for (var i = 0; i < 4; i++) {
      let offE = vec2i(i & 1, i >> 1);
      let qE = clamp(cornerE + offE, vec2i(0), size - vec2i(1));
      if (textureLoad(lcHistoryCompleteTex, qE, 0).r < 0.5) {
        continue;
      }
      let bilE = select(vec2f(1.0) - fE, fE, offE == vec2i(1));
      let bwE = bilE.x * bilE.y;
      let oldDE = textureLoad(lcHistoryDistTex, qE, 0).r;
      if (oldDE <= 0.0) {
        totE += bwE;
        continue;
      }
      let wE = bwE * lcDepthAgreement(oldDE, expE, deltaLen);
      pastE += lcSanitizeCloud(textureLoad(lcHistoryTex, qE, 0)) * wE;
      distNumE += oldDE * wE;
      distWE += wE;
      totE += wE;
    }
    if (totE <= 0.12 || distWE <= 0.01) {
      return clear;
    }
    let pastScaledE = vec4f(pastE.rgb * lc.rayInfo.w, pastE.a) / totE;
    // Only soft-decay translucent perimeter wisps (`pastScaledE.a < 0.72`) or pixels still touching a live
    // active neighbor cloud (`hiE > 0`); opaque clouds moving rapidly off-pixel clamp cleanly to `hiE == 0`.
    let strideE = select(1, 2, isQ1);
    var hiE = vec4f(0.0);
    for (var yy = -1; yy <= 1; yy++) {
      for (var xx = -1; xx <= 1; xx++) {
        if (xx == 0 && yy == 0) {
          continue;
        }
        let qN = p + vec2i(xx * strideE, yy * strideE);
        if (any(qN < vec2i(0)) || any(qN >= size)) {
          continue;
        }
        let nMeta = textureLoad(lcMarchCompleteTex, qN, 0);
        if (nMeta.r > 0.5 && nMeta.b > 0.50) {
          hiE = max(hiE, lcSanitizeCloud(textureLoad(lcMarchColorTex, qN, 0)));
        }
      }
    }
    let wispRimE = 1.0 - smoothstep(0.35, 0.75, pastScaledE.a);
    let edgePadE = pastScaledE * (0.85 * max(staticWE, 0.60 * wispRimE * (1.0 - smoothstep(0.8, 3.0, motPxE))));
    let clampedE = clamp(pastScaledE, vec4f(0.0), hiE + edgePadE);
    // Match State-3 stationary EMA decay (`0.94`) on steady static views (`staticWE -> 1`) so
    // temporally rotated jitter phases that alternate hit/miss on thin twilight wisps (`25_dawn`,
    // `12_twilight`, `02b`) integrate to an unbiased smooth alpha mean without 1-px stipple.
    let steadyDecay = mix(0.86, 0.94, staticWE);
    let decayW = min(trustCap, mix(0.72, steadyDecay, max(staticWE, 0.70 * wispRimE)) * (1.0 - motE) * smoothstep(0.12, 0.75, totE));
    let outE = lcSanitizeCloud(clampedE * decayW);
    let outDE = distNumE / max(distWE, 1e-6);
    if (outE.a <= 0.0025 || outDE <= 0.0) {
      return clear;
    }
    return LcResolveOut(outE, outDE, vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal));
  }

  let dir = lcPixelDir(pos.xy);
  let ray = lcViewRay(dir);

  // State 1: Unsampled (3/4 pixels of a Queue 1 2x2 Bayer tile; dead-code-eliminated on Reference lcTier == 0u).
  if (lcTier >= 1u && state <= 0.15) {
    // 1. Gather the 4 bracketing sampled Bayer neighbors (stride 2) for spatial bounds & disocclusion fallback.
    let bayer = vec2i(lcBayerOffset(u32(lc.localUp.w)));
    let cell = vec2i(floor(vec2f(p - bayer) * 0.5)) * 2 + bayer;
    let bf = clamp(vec2f(p - cell) * 0.5, vec2f(0.0), vec2f(1.0));

    var spatialColor = vec4f(0.0);
    var spatialDistNum = 0.0;
    var spatialCloudW = 0.0;
    var spatialTotalW = 0.0;
    var spDistMin = 1e30;
    var spDistMax = 0.0;
    var bestDistW = -1.0;
    var bestDist = -1.0;
    var lo = vec4f(1e9);
    var hi = vec4f(-1e9);
    var validNeighbors = 0u;

    for (var i = 0; i < 4; i++) {
      let off = vec2i((i & 1) * 2, (i >> 1) * 2);
      let q = clamp(cell + off, vec2i(0), size - vec2i(1));
      let qMeta = textureLoad(lcMarchCompleteTex, q, 0);
      // Include BOTH SampledCloud (>0.50) AND SampledEmpty (0.15..0.50, clear sky = 0) so cloud-to-sky
      // edges and horizon gaps never exclude sky zeros from spatial interpolation or [lo, hi] bounds!
      if (qMeta.r < 0.5 || qMeta.b <= 0.15) {
        continue;
      }
      let bw = select(1.0 - bf.x, bf.x, (i & 1) == 1) * select(1.0 - bf.y, bf.y, (i >> 1) == 1);
      if (bw <= 0.01) {
        continue;
      }
      let w = bw;
      var qD = -1.0;
      var qC = vec4f(0.0);
      if (qMeta.b > 0.50) {
        qD = textureLoad(lcMarchDistTex, q, 0).r;
        if (qD > 0.0) {
          qC = lcSanitizeCloud(textureLoad(lcMarchColorTex, q, 0));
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
        spDistMin = min(spDistMin, qD);
        spDistMax = max(spDistMax, qD);
        if (w > bestDistW) {
          bestDistW = w;
          bestDist = qD;
        }
      }
    }

    let hasSpatial = spatialTotalW > 0.0;
    let spColor = select(vec4f(0.0), spatialColor / max(spatialTotalW, 1e-6), hasSpatial);
    let spDepthCliff = spatialCloudW > 0.0 && spDistMax > spDistMin * 1.45;
    let spDistAvg = select(-1.0, spatialDistNum / max(spatialCloudW, 1e-6), spatialCloudW > 0.0);
    let spDist = select(spDistAvg, bestDist, spDepthCliff);
    let fallbackState = select(LC_STATE_SAMPLED_EMPTY, LC_STATE_SAMPLED_CLOUD, spDist > 0.0 && spColor.a > 0.0001);
    let fallback = LcResolveOut(spColor, spDist, vec4f(1.0, 0.0, fallbackState, queueVal));

    // View rays that analytically miss the entire cloud shell (`s0` & `s1` empty) have exact zero cloud
    // on every frame — never leak neighbor `spColor` below the horizon cloud-shell tangent on Unsampled phases!
    if (ray.s0.y <= ray.s0.x && ray.s1.y <= ray.s1.x) {
      return clear;
    }
    if (isCut) {
      return fallback;
    }

    // 2. Rotation-first self-depth lookup: reproject `dir` by pure camera rotation first to fetch this
    //    exact viewing row's prior depth (avoiding 8-11% vertical depth error from stride-2 spDist on distant
    //    horizon rows), while keeping spDist authoritative for fast near-field translating silhouettes.
    let camRotStatic =
      dot(lc.camForward.xyz, lc.prevForward.xyz) > 0.999999 &&
      dot(lc.camRight.xyz, lc.prevRight.xyz) > 0.999999;
    let selfPrevD = textureLoad(lcHistoryDistTex, p, 0).r;
    var rotPrevD = -1.0;
    if (camRotStatic) {
      let selfMeta0 = textureLoad(lcHistoryCompleteTex, p, 0);
      if (selfMeta0.r > 0.5) {
        rotPrevD = selfPrevD;
      }
    } else {
      let rz = dot(dir, lc.prevForward.xyz);
      if (rz > 0.0) {
        let rndc = vec2f(dot(dir, lc.prevRight.xyz), dot(dir, lc.prevUp.xyz))
                 / (rz * vec2f(lc.prevRight.w, lc.prevUp.w));
        let rpx = (vec2f(0.5) + vec2f(0.5, -0.5) * rndc) * lc.viewport.xy;
        if (all(rpx >= vec2f(0.5)) && all(rpx <= lc.viewport.xy - vec2f(0.5))) {
          let ri = clamp(vec2i(floor(rpx)), vec2i(0), size - vec2i(1));
          let rMeta = textureLoad(lcHistoryCompleteTex, ri, 0);
          if (rMeta.r > 0.5) {
            rotPrevD = textureLoad(lcHistoryDistTex, ri, 0).r;
          }
        }
      }
    }
    let rotValid = rotPrevD > 0.0 && (lcInArc(rotPrevD, ray.s0) || lcInArc(rotPrevD, ray.s1));
    if (!camRotStatic && hasSpatial && spatialCloudW <= 0.0 && !rotValid) {
      return clear;
    }
    let fgMotionPx = deltaLen / max(1.0, max(spDist, 250.0) * lc.rayInfo.z);
    let nearCloudCutIn =
      spDist > 0.0 &&
      rotPrevD > 12000.0 &&
      spDist < 0.55 * rotPrevD &&
      (!camRotStatic || fgMotionPx > 0.12);
    let rotMatchesCliff = spDepthCliff && rotValid && rotPrevD >= spDistMin * 0.72 && rotPrevD <= spDistMax * 1.38;
    let useRotD = rotValid && !nearCloudCutIn && (camRotStatic || rotPrevD > 12000.0 || spDist <= 0.0 || deltaLen < 2.0 || rotMatchesCliff);
    let estD = select(
      select(rotPrevD, spDist, spDist > 0.0),
      rotPrevD,
      useRotD
    );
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
    let pixelRaw = (vec2f(0.5) + vec2f(0.5, -0.5) * ndc) * lc.viewport.xy;
    if (any(pixelRaw < vec2f(-1.5)) || any(pixelRaw > lc.viewport.xy + vec2f(1.5))) {
      return fallback;
    }
    let pixel = clamp(pixelRaw, vec2f(0.5), lc.viewport.xy - vec2f(0.5));

    let motionPx = length(pixelRaw - pos.xy);
    let motion = max(smoothstep(0.5, 10.0, motionPx), smoothstep(2.0, 48.0, deltaLen));

    // 3. Static / sub-pixel screen-motion exact pixel-locked fast path: `motionPx` already projects
    //    `delta` (camera + wind) onto screen pixels, so distant clouds under wind (< 0.08 px/frame)
    //    preserve exact full internal resolution without stride-2 Bayer clamping!
    if (motionPx < 0.08 && paramSteady && !nearCloudCutIn) {
      let selfMeta = textureLoad(lcHistoryCompleteTex, p, 0);
      if (selfMeta.r > 0.5) {
        if (selfPrevD <= 0.0) {
          return clear;
        }
        let selfPast = lcSanitizeCloud(textureLoad(lcHistoryTex, p, 0));
        let scaled = lcSanitizeCloud(vec4f(selfPast.rgb * lc.rayInfo.w, selfPast.a));
        return LcResolveOut(scaled, selfPrevD, vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal));
      }
    }

    // 4. Moving camera / wind advection: sky-inclusive bilinear history fetch so moving cloud-to-sky
    //    silhouettes and horizon gaps filter smoothly without binary 2x2 checkerboard staircases!
    let expected = length(prev);
    let corner = vec2i(floor(pixel - vec2f(0.5)));
    let f = fract(pixel - vec2f(0.5));
    var total = 0.0;
    var past = vec4f(0.0);
    var pastDistNum = 0.0;
    var pastDistW = 0.0;

    for (var i = 0; i < 4; i++) {
      let off = vec2i(i & 1, i >> 1);
      let q = clamp(corner + off, vec2i(0), size - vec2i(1));
      let oldMeta = textureLoad(lcHistoryCompleteTex, q, 0);
      if (oldMeta.r < 0.5) {
        continue;
      }
      let bilinear = select(vec2f(1.0) - f, f, off == vec2i(1));
      let bw = bilinear.x * bilinear.y;
      let oldD = textureLoad(lcHistoryDistTex, q, 0).r;
      if (oldD <= 0.0) {
        // Confirmed clear-sky history texel contributes exact zero radiance to smooth edge AA.
        total += bw;
        continue;
      }
      let weight = bw * lcDepthAgreement(oldD, expected, deltaLen);
      past += lcSanitizeCloud(textureLoad(lcHistoryTex, q, 0)) * weight;
      pastDistNum += oldD * weight;
      pastDistW += weight;
      total += weight;
    }

    if (total <= 0.12) {
      return fallback;
    }
    let pastScaled = vec4f(past.rgb * lc.rayInfo.w, past.a) / total;
    let pastD = select(spDist, pastDistNum / max(pastDistW, 1e-6), pastDistW > 0.01);

    if (!hasSpatial || validNeighbors == 0u) {
      if (pastScaled.a <= 0.0001 || pastD <= 0.0) {
        return clear;
      }
      return LcResolveOut(pastScaled, pastD, vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal));
    }

    // On collinear 2-neighbor sites (`bf.x == 0` or `bf.y == 0`) enforce strict clamping ONLY when
    // sky-diluted bilinear history actually disagrees on alpha (`abs(pastScaled.a - spColor.a) > 0.08`)
    // or under fast camera motion (`motionPx > 1.2`) — NEVER crush sharp interior opaque RGB crests
    // (`lo.a == hi.a == 1.0`) into stride-2 4-frame pulsing during <= 0.5 px/frame slow pans (`26_near_cloud`).
    let onAxis = bf.x < 0.01 || bf.y < 0.01;
    let axisAlphaDiluted = abs(pastScaled.a - spColor.a) > 0.08 || motionPx > 1.2;
    let axisConsistent = onAxis && validNeighbors >= 2u && (hi.a - lo.a) < 0.25 && axisAlphaDiluted;
    // Gate horizon/rotation history protection on actual screen-space motion (`motionPx`, which includes
    // camera yaw/pitch pans even when translation `deltaLen == 0`!) across high-contrast silhouettes so
    // 3/4 Unsampled Bayer pixels never hold stale history behind a moving backlit cloud gap!
    let silhouetteSpan = clamp((hi.a - lo.a - 0.18) * 2.2, 0.0, 1.0);
    let screenPanKill = 1.0 - silhouetteSpan * smoothstep(0.20, 0.80, motionPx);
    let farProtectGate = select(0.0, screenPanKill, paramSteady && !nearCloudCutIn && !axisConsistent);
    let baseHorizonProtect = farProtectGate * smoothstep(12000.0, 26000.0, estD) * smoothstep(0.40, 0.85, total);
    let rotEdgeProtect = farProtectGate
      * smoothstep(5000.0, 14000.0, estD)
      * (1.0 - smoothstep(0.15, 0.55, max(fgMotionPx, motionPx * 0.65)))
      * smoothstep(0.55, 0.90, total);
    let farHorizonProtect = max(baseHorizonProtect, 0.88 * rotEdgeProtect);
    let span = max(hi - lo, vec4f(0.002));
    let basePad = span * mix(0.22, 0.03, smoothstep(0.3, 3.5, motionPx));
    let pad = select(
      mix(basePad, span * 0.45 + abs(pastScaled) * 0.25, farHorizonProtect),
      span * 0.08,
      axisConsistent
    );
    let clampedPast = clamp(pastScaled, max(vec4f(0.0), lo - pad), hi + pad);
    let baseClampMix = smoothstep(0.32, 1.35, motionPx + deltaLen * 0.04);
    let clampMix = select(baseClampMix * (1.0 - 0.72 * farHorizonProtect), 1.0, axisConsistent);
    let recon = mix(pastScaled, clampedPast, clampMix);
    // Under zero/low parallax slow camera rotations (`deltaLen < 1.5 m`, `motionPx < 1.2 px`), a partial
    // bilinear weight `total in [0.15, 0.72]` across a foreground/background depth cliff is NOT disocclusion:
    // `pastScaled = past / total` is already exact depth-matched history, so keep trust high instead of
    // blending depth-contaminated `spColor` across overlapping clouds (`26_near_cloud` slow pan).
    let slowRotNoParallax =
      select(0.0, 1.0, paramSteady && !nearCloudCutIn) *
      (1.0 - smoothstep(0.4, 2.0, deltaLen)) *
      (1.0 - smoothstep(0.45, 1.40, motionPx));
    let totalHi = mix(0.72, 0.24, slowRotNoParallax);
    let baseTrust = (1.0 - 0.35 * motion) * smoothstep(0.08, totalHi, total);
    let cliffTrust = mix(baseTrust, max(baseTrust, 0.96 * smoothstep(0.08, 0.22, total)), slowRotNoParallax);
    let historyTrust = min(trustCap, mix(cliffTrust, max(cliffTrust, 0.92), farHorizonProtect));
    let outColor = mix(spColor, recon, historyTrust);
    let outD = select(pastD, mix(spDist, pastD, historyTrust), spDist > 0.0 && pastD > 0.0);
    if (outColor.a <= 0.0001 || outD <= 0.0) {
      return clear;
    }
    return LcResolveOut(lcSanitizeCloud(outColor), outD, vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal));
  }

  // State 3: SampledCloud (pixel was marched this frame and hit clouds).
  var d = textureLoad(lcMarchDistTex, p, 0).r;
  if (d <= 0.0) {
    return clear;
  }
  var now = lcSanitizeCloud(textureLoad(lcMarchColorTex, p, 0));
  let poreCloud = lcTrySealStride2Pore(p, size, isQ1, true, now, d);
  if (poreCloud.sealed) {
    now = poreCloud.color;
    d = poreCloud.dist;
  }
  let live = LcResolveOut(now, d, vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal));
  if (isCut) {
    return live;
  }
  // Exact stationary-ray progressive Monte Carlo EMA (`0.06 * cur + 0.94 * hist`):
  // when camera & wind are stationary (`camRotStaticCloud && paramSteady && deltaLen < 0.05`), every
  // golden-ratio jitter phase traces the exact same 3D ray, so accumulating without depth/alpha
  // rejection or 3x3 clamping converges thin overlapping twilight edges (`25_dawn`, `12_twilight`,
  // `02b`, `13b`, `31_sunny`) to the unbiased true integral with zero 1-px stipple crust.
  let camRotStaticCloud =
    dot(lc.camForward.xyz, lc.prevForward.xyz) > 0.99999995 &&
    dot(lc.camRight.xyz, lc.prevRight.xyz) > 0.99999995;
  if (camRotStaticCloud && paramSteady && deltaLen < 0.05 && trustCap > 0.95) {
    let selfMetaC = textureLoad(lcHistoryCompleteTex, p, 0);
    if (selfMetaC.r > 0.5) {
      let selfOldDC = textureLoad(lcHistoryDistTex, p, 0).r;
      let selfHistC = select(
        vec4f(0.0),
        lcSanitizeCloud(textureLoad(lcHistoryTex, p, 0)),
        selfOldDC > 0.0
      );
      let selfScaledC = vec4f(selfHistC.rgb * lc.rayInfo.w, selfHistC.a);
      let staticAcc = mix(now, selfScaledC, 0.94);
      let outDC = select(d, mix(d, selfOldDC, 0.85), selfOldDC > 0.0);
      return LcResolveOut(
        lcSanitizeCloud(staticAcc),
        outDC,
        vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal)
      );
    }
  }
  if (ray.s0.y <= ray.s0.x) {
    return clear;
  }
  let seg = select(ray.s0, ray.s1, lcInArc(d, ray.s1));
  if (!lcInArc(d, seg)) {
    return clear;
  }
  let prev = dir * d + delta;
  let z = dot(prev, lc.prevForward.xyz);
  if (z <= 0.0) {
    return live;
  }
  let ndc = vec2f(dot(prev, lc.prevRight.xyz), dot(prev, lc.prevUp.xyz))
          / (z * vec2f(lc.prevRight.w, lc.prevUp.w));
  let pixelRaw = (vec2f(0.5) + vec2f(0.5, -0.5) * ndc) * lc.viewport.xy;
  let pixelMotion = length(pixelRaw - pos.xy);
  let parallaxMotionPx = deltaLen / max(1.0, d * lc.rayInfo.z);
  let staticW = (1.0 - smoothstep(0.04, 0.45, pixelMotion + parallaxMotionPx * 0.6)) * select(0.0, 1.0, paramSteady);
  let stride = select(1, 2, isQ1);
  // Gate history decay on depth-projected parallax pixels (`parallaxMotionPx`) rather than raw world metres
  // (`deltaLen`) so distant 15..180 km horizon clouds preserve full variance-clamped temporal AA during flight & pans!
  // Never clamp out-of-frustum `pixelRaw < 0.5` onto border texels (`13b` left smear & Shot 3/4 border flashes):
  // fade history weight smoothly across the 3.5-texel viewport margin into `lcFilterDisoccludedCloud`.
  let borderMargin = min(
    min(pixelRaw.x - 0.5, pixelRaw.y - 0.5),
    min(lc.viewport.x - 0.5 - pixelRaw.x, lc.viewport.y - 0.5 - pixelRaw.y)
  );
  let borderFade = smoothstep(0.0, 3.5, borderMargin);
  let isMovingView = pixelMotion > 0.06 || parallaxMotionPx > 0.04;
  let motion = max(smoothstep(0.8, 9.0, pixelMotion), smoothstep(0.45, 4.5, parallaxMotionPx));
  if (motion >= 1.0 || borderMargin <= 0.0) {
    let disoccCol = select(now, lcFilterDisoccludedCloud(p, size, stride, now, d, seg), isMovingView);
    return LcResolveOut(disoccCol, d, vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal));
  }
  let pixel = clamp(pixelRaw, vec2f(0.5), lc.viewport.xy - vec2f(0.5));

  let expected = length(prev);
  let corner = vec2i(floor(pixel - vec2f(0.5)));
  let f = fract(pixel - vec2f(0.5));
  var total = 0.0;
  var past = vec4f(0.0);
  let skyEdgeAgree = 1.0 - smoothstep(0.38, 0.78, now.a);

  // Depth-gated and completeness-gated bilinear history fetch.
  // Confirmed clear-sky history texels (`oldD <= 0.0`) contribute zero radiance on translucent rims
  // (`skyEdgeAgree`), eliminating 1-frame `Empty -> Cloud` pop-in on wispy perimeters.
  for (var i = 0; i < 4; i++) {
    let off = vec2i(i & 1, i >> 1);
    let q = clamp(corner + off, vec2i(0), size - vec2i(1));
    let oldComplete = textureLoad(lcHistoryCompleteTex, q, 0).r;
    if (oldComplete < 0.5) {
      continue;
    }
    let bilinear = select(vec2f(1.0) - f, f, off == vec2i(1));
    let oldD = textureLoad(lcHistoryDistTex, q, 0).r;
    if (oldD <= 0.0) {
      total += bilinear.x * bilinear.y * skyEdgeAgree;
      continue;
    }
    let xy = ((vec2f(q) + vec2f(0.5)) * lc.viewport.zw - vec2f(0.5))
           * vec2f(2.0 * lc.prevRight.w, -2.0 * lc.prevUp.w);
    let oldDir = normalize(lc.prevForward.xyz + lc.prevRight.xyz * xy.x + lc.prevUp.xyz * xy.y);
    if (!lcInArc(dot(oldDir * oldD - delta, dir), seg)) {
      continue;
    }
    let c = lcSanitizeCloud(textureLoad(lcHistoryTex, q, 0));
    let baseAgree = lcAgreement(oldD, expected, c.a, now.a, deltaLen);
    let staticD = 1.0 - smoothstep(0.12, 0.55, abs(oldD - expected) / (expected + 24.0));
    let staticA = 1.0 - smoothstep(0.12, 0.58, abs(c.a - now.a));
    let agree = mix(baseAgree, max(baseAgree, staticD * staticA), staticW);
    let weight = bilinear.x * bilinear.y * agree;
    past += c * weight;
    total += weight;
  }
  if (total <= 0.12) {
    let disoccCol = select(now, lcFilterDisoccludedCloud(p, size, stride, now, d, seg), isMovingView);
    return LcResolveOut(disoccCol, d, vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal));
  }
  past = vec4f(past.rgb * lc.rayInfo.w, past.a) / total;

  // Depth-gated and completeness-gated 3x3 neighborhood variance clip (1.25 sigma).
  // Stride 2 on Queue 1 tiles so all 8 neighbors lie on the active 2x2 Bayer lattice!
  // Include confirmed `SampledEmpty` clear-sky neighbors (`vec4f(0.0)`) on translucent rims (`skyEdgeAgree`)
  // so windy/moving cloud perimeters (`mf2_sunny28`) form a true `[0, hi]` edge variance box with full `countGate`!
  var lo = now;
  var hi = now;
  var nbLo = vec4f(1e9);
  var nbHi = vec4f(-1e9);
  var nbCount = 0u;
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
      if (qMeta.r < 0.5 || qMeta.b <= 0.15) {
        continue;
      }
      if (qMeta.b <= 0.50) {
        if (skyEdgeAgree > 0.0) {
          let changeSky = -now;
          lo = min(lo, vec4f(0.0));
          nbLo = min(nbLo, vec4f(0.0));
          nbHi = max(nbHi, vec4f(0.0));
          nbCount += 1u;
          sum += changeSky * skyEdgeAgree;
          square += changeSky * changeSky * skyEdgeAgree;
          count += skyEdgeAgree;
        }
        continue;
      }
      let otherD = textureLoad(lcMarchDistTex, q, 0).r;
      if (!lcInArc(otherD, seg)) {
        continue;
      }
      let c = lcSanitizeCloud(textureLoad(lcMarchColorTex, q, 0));
      nbLo = min(nbLo, c);
      nbHi = max(nbHi, c);
      nbCount += 1u;
      let weight = lcAgreement(otherD, d, c.a, now.a, deltaLen);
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
  // Suppress isolated 1-px salt-and-pepper step-jitter spikes & holes (`25_dawn`, `12_twilight`, `02b`,
  // `13b_dusk`, `gap33_mov`): only activates when `now` sits strictly outside ALL 8 3x3 neighbors on
  // RGB or alpha (real >= 2-px cloud silhouettes always have >= 2 agreeing neighbors -> zero edge blur).
  var curSmooth = now;
  if (nbCount >= 5u && pixelMotion < 4.5) {
    let lowRgb = max(vec3f(0.0), nbLo.rgb * 0.88 - vec3f(0.004));
    let hiRgb = nbHi.rgb * 1.14 + vec3f(0.010);
    let lowA = max(0.0, nbLo.a - 0.08);
    let hiA = min(1.0, nbHi.a + 0.08);
    curSmooth = vec4f(
      clamp(now.rgb, lowRgb, hiRgb),
      clamp(now.a, lowA, hiA)
    );
    lo = min(curSmooth, nbLo);
    hi = max(curSmooth, nbHi);
  }
  let mean = sum / count;
  let sigma = sqrt(max(vec4f(0.0), square / count - mean * mean));
  let edgeRimW = (1.0 - smoothstep(0.24, 0.72, min(curSmooth.a, past.a))) * (1.0 - smoothstep(1.2, 4.5, pixelMotion));
  let smoothMoveKeep = 0.74 * (1.0 - smoothstep(1.2, 4.2, pixelMotion)) * (1.0 - smoothstep(0.35, 1.8, parallaxMotionPx));
  let effStatic = max(staticW, max(0.80 * edgeRimW, smoothMoveKeep * 0.65));
  let staticPad = (abs(curSmooth) * 0.28 + vec4f(0.012, 0.012, 0.012, 0.14)) * effStatic;
  let lower = max(vec4f(0.0), max(lo, curSmooth + mean - 1.25 * sigma) - staticPad);
  let upper = min(hi, curSmooth + mean + 1.25 * sigma) + staticPad;
  let clipped = clamp(past, lower, upper);
  let mismatchDenom = max(0.015, length(curSmooth.rgb) + length(past.rgb) * 0.5);
  let mismatch = length(past.rgb - curSmooth.rgb) / mismatchDenom + 2.0 * abs(past.a - curSmooth.a);
  let countGate = mix(smoothstep(1.0, 5.0, count), 1.0, max(effStatic, smoothMoveKeep));
  let mismatchLo = mix(0.06, 0.28, effStatic);
  let mismatchHi = mix(0.24, 0.85, effStatic);
  let mismatchW = max(max(0.58 * effStatic, smoothMoveKeep), 1.0 - smoothstep(mismatchLo, mismatchHi, mismatch));
  let maxHistory = mix(mix(0.82, 0.89, effStatic), 0.94, staticW);
  let history = min(
    trustCap,
    maxHistory * (1.0 - motion) * borderFade * smoothstep(0.12, 0.92, total)
      * countGate * mismatchW
  );
  let baseNow = select(curSmooth, mix(lcFilterDisoccludedCloud(p, size, stride, curSmooth, d, seg), curSmooth, borderFade), isMovingView && borderFade < 0.99);
  let result = mix(baseNow, clipped, history);
  let alpha = mix(result.a, now.a, smoothstep(0.96, 0.995, now.a));
  return LcResolveOut(
    lcSanitizeCloud(vec4f(result.rgb * (alpha / max(result.a, 1e-6)), alpha)),
    d,
    vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal)
  );
}
