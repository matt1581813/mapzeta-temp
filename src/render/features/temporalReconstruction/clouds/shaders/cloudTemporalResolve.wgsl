// Main-scene 4-state volumetric cloud temporal resolve (M3 VRR-aware).
// Runs over dynamic-scaled unexposed linear radiance so EV100 changes never invalidate history.
// Handles all 4 internal march states encoded in `marchComplete.b`:
//   - Unsampled (0.00): 3/4 pixels of Queue 1 (2x2 Bayer) tiles -> exact pixel-locked history on static
//     views, Tone-Compressed neighborhood-clamped reprojection on moving views, and bilinear 4-neighbor
//     spatial fallback on disocclusion (zero black holes, zero checkerboard, zero ghosting).
//   - SampledEmpty (0.33): confirmed clear sky or Queue 0 culled -> clean zero output.
//   - SampledCloud (0.67): marched cloud pixel -> depth-gated history + Tone-Compressed 3x3 variance clip
//     and alpha-invariant Karis blend weighting on moving views (unbiased linear MC EMA on static views).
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

// Chromaticity-preserving reversible peak tone compression into canonical `[0, 1)` per channel:
// maps peak RGB `[0, inf)` strictly into `[0, 1)` while preserving exact RGB ratios and linear alpha.
// Dynamic-scaled FP16 tiers already normalize cloud radiance to O(0.1..4.0) (`k = 0.75`);
// fixed-divisor Reference (`lcTier == 0u`) scales `k` by `storageDivisor / (activeLux * 0.25)`.
fn lcToneScale() -> f32 {
  return select(
    0.75,
    0.75 * lc.mieExtinction.w / max(0.01, max(lc.sunDirLux.w, lc.moonDirLux.w) * 0.25),
    lcTier == 0u
  );
}

fn lcToneCompress(c: vec4f, k: f32) -> vec4f {
  let s = c.rgb * k;
  let pk = max(s.r, max(s.g, s.b));
  return vec4f(s / (1.0 + pk), c.a);
}

fn lcToneDecompress(tc: vec4f, invK: f32) -> vec4f {
  let pk = max(tc.r, max(tc.g, tc.b));
  let denom = max(1e-5, 1.0 - min(pk, 0.99999));
  return vec4f(tc.rgb * (invK / denom), tc.a);
}

// Unpremultiplied peak radiance so equal-radiance cloud silhouettes get identical Karis weights
// across coverage alpha `[0..1]` (zero dark rim halo) while 1-frame bright fireflies are damped.
fn lcPeakRadiance(c: vec4f) -> f32 {
  return max(c.r, max(c.g, c.b)) / max(c.a, 0.05);
}

// Asymptote-safe upper padding in canonical `[0, 1)` tone space: guarantees `hiTcRgb + pad < 1.0`
// for all HDR radiances up to 50000 so decompression can never amplify noise or blow up.
fn lcBoundTonePad(hiTcRgb: vec3f, padRgb: vec3f) -> vec3f {
  return min(padRgb, max(vec3f(0.0), vec3f(1.0) - hiTcRgb) * 0.25);
}

struct LcReproj {
  valid: bool,
  px: vec2f,
};

fn lcReprojectPrev(prevVec: vec3f) -> LcReproj {
  let z = dot(prevVec, lc.prevForward.xyz);
  if (z <= 0.0) {
    return LcReproj(false, vec2f(0.0));
  }
  let ndc = vec2f(dot(prevVec, lc.prevRight.xyz), dot(prevVec, lc.prevUp.xyz))
          / (z * vec2f(lc.prevRight.w, lc.prevUp.w));
  let px = (vec2f(0.5) + vec2f(0.5, -0.5) * ndc) * lc.viewport.xy;
  return LcReproj(true, px);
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
// (`13b` left border, Video Shot 3/4 `x < 100`, `gap33_mov`): eliminates single-frame flashes & border clamp smear.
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
  let tcK = lcToneScale();
  let invTcK = 1.0 / max(tcK, 1e-5);

  // State 2: SampledEmpty (marched clear sky or Queue 0 culled tile).
  // Fast-path (>99.5% of sky pixels): if history had no cloud (`priorD <= 0.0`) or on cut, 1 r32float load -> zero!
  // On the <0.5% cloud-to-sky perimeter where prior history held a translucent wisp (`priorD > 0.0`), decay
  // smoothly with Tone-Compressed 3x3 live-neighbor upper clamp so wisps never strobe 0 <-> live!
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
      if (priorD <= 0.0 || textureLoad(lcHistoryCompleteTex, p, 0).r < 0.5) {
        return clear;
      }
      // Unbiased progressive Monte Carlo EMA on truly stationary camera + zero wind:
      // matches State 3's 0.94 decay on thin twilight wisps (`25_dawn`, `12_twilight`, `02b`).
      if (paramSteady && deltaLen < 0.05) {
        let selfHistE = lcSanitizeCloud(textureLoad(lcHistoryTex, p, 0));
        let outStaticE = lcSanitizeCloud(vec4f(selfHistE.rgb * lc.rayInfo.w, selfHistE.a) * 0.94);
        if (outStaticE.a <= 0.0015) {
          return clear;
        }
        return LcResolveOut(outStaticE, priorD, vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal));
      }
      dirEmpty = lcPixelDir(pos.xy);
    } else {
      dirEmpty = lcPixelDir(pos.xy);
      let reprojDirE = lcReprojectPrev(dirEmpty);
      if (!reprojDirE.valid || any(reprojDirE.px < vec2f(-1.5)) || any(reprojDirE.px > lc.viewport.xy + vec2f(1.5))) {
        return clear;
      }
      let riE = clamp(vec2i(floor(reprojDirE.px)), vec2i(0), size - vec2i(1));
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
    let reprojE = lcReprojectPrev(prevE);
    if (!reprojE.valid || any(reprojE.px < vec2f(-1.5)) || any(reprojE.px > lc.viewport.xy + vec2f(1.5))) {
      return clear;
    }
    let pxRawE = reprojE.px;
    let pxE = clamp(pxRawE, vec2f(0.5), lc.viewport.xy - vec2f(0.5));
    let motPxE = length(pxRawE - pos.xy);
    let staticWE = (1.0 - smoothstep(0.04, 0.45, motPxE + deltaLen * 0.04)) * select(0.0, 1.0, paramSteady);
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
    let strideE = select(1, 2, isQ1);
    var hiTcE = vec4f(0.0);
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
          hiTcE = max(hiTcE, lcToneCompress(lcSanitizeCloud(textureLoad(lcMarchColorTex, qN, 0)), tcK));
        }
      }
    }
    let pastTcE = lcToneCompress(pastScaledE, tcK);
    let wispRimE = 1.0 - smoothstep(0.35, 0.75, pastScaledE.a);
    let padScaleE = 0.45 * max(staticWE, 0.60 * wispRimE * (1.0 - smoothstep(0.8, 3.0, motPxE)));
    let padRgbE = lcBoundTonePad(hiTcE.rgb, pastTcE.rgb * padScaleE);
    let clampedTcE = clamp(pastTcE, vec4f(0.0), vec4f(hiTcE.rgb + padRgbE, min(1.0, hiTcE.a + pastTcE.a * padScaleE)));
    let clampedE = lcToneDecompress(clampedTcE, invTcK);
    let steadyDecay = mix(0.86, 0.94, staticWE);
    let decayW = min(trustCap, mix(0.72, steadyDecay, max(staticWE, 0.70 * wispRimE)) * (1.0 - motE) * smoothstep(0.12, 0.75, totE));
    let outE = lcSanitizeCloud(clampedE * decayW);
    let outDE = distNumE / max(distWE, 1e-6);
    if (outE.a <= 0.0025 || outDE <= 0.0) {
      return clear;
    }
    return LcResolveOut(outE, outDE, vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal));
  }

  // State 1: Unsampled (3/4 pixels of a Queue 1 2x2 Bayer tile; dead-code-eliminated on Reference lcTier == 0u).
  if (lcTier >= 1u && state <= 0.15) {
    let camRotStatic =
      dot(lc.camForward.xyz, lc.prevForward.xyz) > 0.999999 &&
      dot(lc.camRight.xyz, lc.prevRight.xyz) > 0.999999;
    let selfPrevD = textureLoad(lcHistoryDistTex, p, 0).r;
    // Fast-path for stationary camera + negligible wind: exact pixel-locked history in 3 loads,
    // skipping all 12 stride-2 Bayer loads, view-ray math, and tone-compression work on 75% of Q1 pixels!
    if (!isCut && camRotStatic && paramSteady && deltaLen < 0.01) {
      if (textureLoad(lcHistoryCompleteTex, p, 0).r > 0.5) {
        if (selfPrevD <= 0.0) {
          return clear;
        }
        let selfPast0 = lcSanitizeCloud(textureLoad(lcHistoryTex, p, 0));
        let scaled0 = lcSanitizeCloud(vec4f(selfPast0.rgb * lc.rayInfo.w, selfPast0.a));
        return LcResolveOut(scaled0, selfPrevD, vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal));
      }
    }

    let dir = lcPixelDir(pos.xy);
    let ray = lcViewRay(dir);
    // 1. Gather the 4 bracketing sampled Bayer neighbors (stride 2) for Tone-Compressed bounds & disocclusion fallback.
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
    var loTc = vec4f(1e9);
    var hiTc = vec4f(-1e9);
    var validNeighbors = 0u;

    for (var i = 0; i < 4; i++) {
      let off = vec2i((i & 1) * 2, (i >> 1) * 2);
      let q = clamp(cell + off, vec2i(0), size - vec2i(1));
      let qMeta = textureLoad(lcMarchCompleteTex, q, 0);
      // Include BOTH SampledCloud (>0.50) AND SampledEmpty (0.15..0.50, clear sky = 0) so cloud-to-sky
      // edges and horizon gaps never exclude sky zeros from spatial interpolation or [loTc, hiTc] bounds.
      if (qMeta.r < 0.5 || qMeta.b <= 0.15) {
        continue;
      }
      let bw = select(1.0 - bf.x, bf.x, (i & 1) == 1) * select(1.0 - bf.y, bf.y, (i >> 1) == 1);
      if (bw <= 0.01) {
        continue;
      }
      var qD = -1.0;
      var qC = vec4f(0.0);
      if (qMeta.b > 0.50) {
        qD = textureLoad(lcMarchDistTex, q, 0).r;
        if (qD > 0.0) {
          qC = lcSanitizeCloud(textureLoad(lcMarchColorTex, q, 0));
        }
      }
      let qTc = lcToneCompress(qC, tcK);
      spatialColor += qC * bw;
      spatialTotalW += bw;
      loTc = min(loTc, qTc);
      hiTc = max(hiTc, qTc);
      validNeighbors += 1u;
      if (qD > 0.0) {
        spatialDistNum += qD * bw;
        spatialCloudW += bw;
        spDistMin = min(spDistMin, qD);
        spDistMax = max(spDistMax, qD);
        if (bw > bestDistW) {
          bestDistW = bw;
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

    if (ray.s0.y <= ray.s0.x && ray.s1.y <= ray.s1.x) {
      return clear;
    }
    if (isCut) {
      return fallback;
    }

    // 2. Rotation-first self-depth lookup (avoids 8-11% vertical depth error from stride-2 spDist on distant rows).
    var rotPrevD = -1.0;
    if (camRotStatic) {
      if (textureLoad(lcHistoryCompleteTex, p, 0).r > 0.5) {
        rotPrevD = selfPrevD;
      }
    } else {
      let reprojDir = lcReprojectPrev(dir);
      if (reprojDir.valid && all(reprojDir.px >= vec2f(0.5)) && all(reprojDir.px <= lc.viewport.xy - vec2f(0.5))) {
        let ri = clamp(vec2i(floor(reprojDir.px)), vec2i(0), size - vec2i(1));
        if (textureLoad(lcHistoryCompleteTex, ri, 0).r > 0.5) {
          rotPrevD = textureLoad(lcHistoryDistTex, ri, 0).r;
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
    let estD = select(select(rotPrevD, spDist, spDist > 0.0), rotPrevD, useRotD);
    if (estD <= 0.0) {
      return clear;
    }

    let seg = select(ray.s0, ray.s1, lcInArc(estD, ray.s1));
    if (!lcInArc(estD, seg)) {
      return fallback;
    }

    let prev = dir * estD + delta;
    let reproj = lcReprojectPrev(prev);
    if (!reproj.valid || any(reproj.px < vec2f(-1.5)) || any(reproj.px > lc.viewport.xy + vec2f(1.5))) {
      return fallback;
    }
    let pixelRaw = reproj.px;
    let pixel = clamp(pixelRaw, vec2f(0.5), lc.viewport.xy - vec2f(0.5));
    let motionPx = length(pixelRaw - pos.xy);
    let motion = max(smoothstep(0.5, 10.0, motionPx), smoothstep(2.0, 48.0, deltaLen));

    // 3. Sub-pixel screen-motion exact pixel-locked fast path (zero stride-2 Bayer softening).
    if (motionPx < 0.08 && paramSteady && !nearCloudCutIn) {
      if (textureLoad(lcHistoryCompleteTex, p, 0).r > 0.5) {
        if (selfPrevD <= 0.0) {
          return clear;
        }
        let selfPast = lcSanitizeCloud(textureLoad(lcHistoryTex, p, 0));
        let scaled = lcSanitizeCloud(vec4f(selfPast.rgb * lc.rayInfo.w, selfPast.a));
        return LcResolveOut(scaled, selfPrevD, vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal));
      }
    }

    // 4. Moving camera / wind advection: sky-inclusive bilinear history fetch.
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
      if (textureLoad(lcHistoryCompleteTex, q, 0).r < 0.5) {
        continue;
      }
      let bilinear = select(vec2f(1.0) - f, f, off == vec2i(1));
      let bw = bilinear.x * bilinear.y;
      let oldD = textureLoad(lcHistoryDistTex, q, 0).r;
      if (oldD <= 0.0) {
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

    // Tone-Compressed stride-2 neighborhood clamping: perceptually uniform across dark cloud bases
    // and 15x backlit sunset rims without self-referential linear expansion (`abs(past) * 0.25`).
    let onAxis = bf.x < 0.01 || bf.y < 0.01;
    let axisConsistent =
      onAxis && validNeighbors >= 2u && (hiTc.a - loTc.a) < 0.25 &&
      (abs(pastScaled.a - spColor.a) > 0.08 || motionPx > 1.2);
    let silhouetteSpan = clamp((hiTc.a - loTc.a - 0.18) * 2.2, 0.0, 1.0);
    let screenPanKill = 1.0 - silhouetteSpan * smoothstep(0.20, 0.80, motionPx);
    let farDistW = max(
      smoothstep(12000.0, 26000.0, estD) * smoothstep(0.40, 0.85, total),
      0.88 * smoothstep(5000.0, 14000.0, estD) * (1.0 - smoothstep(0.15, 0.55, max(fgMotionPx, motionPx * 0.65))) * smoothstep(0.55, 0.90, total)
    );
    let farProtect = select(0.0, screenPanKill * farDistW, paramSteady && !nearCloudCutIn && !axisConsistent);

    let pastTc = lcToneCompress(pastScaled, tcK);
    let spanTc = max(hiTc - loTc, vec4f(0.002));
    let padScale = select(
      mix(mix(0.20, 0.03, smoothstep(0.3, 3.5, motionPx)), 0.38, farProtect),
      0.08,
      axisConsistent
    );
    let rawPadTc = spanTc * padScale;
    let padTc = vec4f(lcBoundTonePad(hiTc.rgb, rawPadTc.rgb), rawPadTc.a);
    let clampedPastTc = clamp(
      pastTc,
      max(vec4f(0.0), loTc - padTc),
      vec4f(hiTc.rgb + padTc.rgb, min(1.0, hiTc.a + padTc.a))
    );
    let clampedPast = lcToneDecompress(clampedPastTc, invTcK);
    let clampMix = select(
      smoothstep(0.32, 1.35, motionPx + deltaLen * 0.04) * (1.0 - 0.72 * farProtect),
      1.0,
      axisConsistent
    );
    let recon = mix(pastScaled, clampedPast, clampMix);

    let slowRotNoParallax =
      select(0.0, 1.0, paramSteady && !nearCloudCutIn) *
      (1.0 - smoothstep(0.4, 2.0, deltaLen)) *
      (1.0 - smoothstep(0.45, 1.40, motionPx));
    let totalHi = mix(0.72, 0.24, slowRotNoParallax);
    let baseTrust = (1.0 - 0.35 * motion) * smoothstep(0.08, totalHi, total);
    let cliffTrust = mix(baseTrust, max(baseTrust, 0.96 * smoothstep(0.08, 0.22, total)), slowRotNoParallax);
    let historyTrust = min(trustCap, mix(cliffTrust, max(cliffTrust, 0.92), farProtect));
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
  // Exact stationary-ray unbiased progressive Monte Carlo EMA (`0.06 * cur + 0.94 * hist`):
  // keeps static views 100% free of Jensen darkening bias while converging thin twilight edges cleanly.
  let camRotStaticCloud =
    dot(lc.camForward.xyz, lc.prevForward.xyz) > 0.99999995 &&
    dot(lc.camRight.xyz, lc.prevRight.xyz) > 0.99999995;
  if (camRotStaticCloud && paramSteady && deltaLen < 0.05) {
    if (textureLoad(lcHistoryCompleteTex, p, 0).r > 0.5) {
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
  let dir = lcPixelDir(pos.xy);
  let ray = lcViewRay(dir);
  if (ray.s0.y <= ray.s0.x) {
    return clear;
  }
  let seg = select(ray.s0, ray.s1, lcInArc(d, ray.s1));
  if (!lcInArc(d, seg)) {
    return clear;
  }
  let prev = dir * d + delta;
  let reproj = lcReprojectPrev(prev);
  if (!reproj.valid) {
    return live;
  }
  let pixelRaw = reproj.px;
  let pixelMotion = length(pixelRaw - pos.xy);
  let parallaxMotionPx = deltaLen / max(1.0, d * lc.rayInfo.z);
  let staticW = (1.0 - smoothstep(0.04, 0.45, pixelMotion + parallaxMotionPx * 0.6)) * select(0.0, 1.0, paramSteady);
  let stride = select(1, 2, isQ1);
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
  for (var i = 0; i < 4; i++) {
    let off = vec2i(i & 1, i >> 1);
    let q = clamp(corner + off, vec2i(0), size - vec2i(1));
    if (textureLoad(lcHistoryCompleteTex, q, 0).r < 0.5) {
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

  // Tone-Compressed 3x3 neighborhood variance clip in canonical [0, 1) space:
  // bright backlit rims cannot explode sigma across adjacent dark clouds, eliminating linear-HDR
  // ghosting and per-scene staticPad hacks while keeping VGPR footprint minimal.
  let nowTc = lcToneCompress(now, tcK);
  let pastTc = lcToneCompress(past, tcK);
  var loTc = vec4f(1e9);
  var hiTc = vec4f(-1e9);
  var agreeNb = 0u;
  var sumTc = vec4f(0.0);
  var squareTc = vec4f(0.0);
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
          let changeSky = -nowTc;
          loTc = min(loTc, vec4f(0.0));
          hiTc = max(hiTc, vec4f(0.0));
          agreeNb += 1u;
          sumTc += changeSky * skyEdgeAgree;
          squareTc += changeSky * changeSky * skyEdgeAgree;
          count += skyEdgeAgree;
        }
        continue;
      }
      let otherD = textureLoad(lcMarchDistTex, q, 0).r;
      if (!lcInArc(otherD, seg)) {
        continue;
      }
      let cTc = lcToneCompress(lcSanitizeCloud(textureLoad(lcMarchColorTex, q, 0)), tcK);
      let weight = lcAgreement(otherD, d, cTc.a, nowTc.a, deltaLen);
      if (weight > 0.0) {
        let change = cTc - nowTc;
        loTc = min(loTc, cTc);
        hiTc = max(hiTc, cTc);
        agreeNb += 1u;
        sumTc += change * weight;
        squareTc += change * change * weight;
        count += weight;
      }
    }
  }

  // Zero-extra-VGPR 1-px outlier guard reusing `loTc`/`hiTc` from agreeing same-layer neighbors.
  var curTc = nowTc;
  var curLin = now;
  if (agreeNb >= 4u && pixelMotion < 4.5) {
    let spikeLo = max(vec4f(0.0), loTc - vec4f(0.024, 0.024, 0.024, 0.08));
    let spikeHi = vec4f(hiTc.rgb + lcBoundTonePad(hiTc.rgb, vec3f(0.032)), min(1.0, hiTc.a + 0.08));
    curTc = clamp(nowTc, spikeLo, spikeHi);
    if (any(curTc != nowTc)) {
      curLin = lcToneDecompress(curTc, invTcK);
    }
  }
  loTc = min(loTc, curTc);
  hiTc = max(hiTc, curTc);

  let meanTc = sumTc / count;
  let muTc = nowTc + meanTc;
  let sigmaTc = sqrt(max(vec4f(0.0), squareTc / count - meanTc * meanTc));
  let edgeRimW = (1.0 - smoothstep(0.24, 0.72, min(curTc.a, pastTc.a))) * (1.0 - smoothstep(1.2, 4.5, pixelMotion));
  let calmW = max(staticW, 0.75 * edgeRimW);
  let gamma = mix(1.25, 1.85, calmW);
  let padRgb = lcBoundTonePad(hiTc.rgb, vec3f(0.008 * calmW));
  let padTc = vec4f(padRgb, 0.08 * calmW);
  let lowerTc = max(vec4f(0.0), max(loTc, muTc - gamma * sigmaTc) - padTc);
  let upperTc = vec4f(
    min(hiTc.rgb, muTc.rgb + gamma * sigmaTc.rgb) + padTc.rgb,
    min(1.0, min(hiTc.a, muTc.a + gamma * sigmaTc.a) + padTc.a)
  );
  let clippedTc = clamp(pastTc, lowerTc, upperTc);
  let clipped = lcToneDecompress(clippedTc, invTcK);

  // Dimensionless perceptual mismatch in canonical [0, 1) tone space.
  let mismatchTc = length(pastTc.rgb - curTc.rgb) + 1.5 * abs(pastTc.a - curTc.a);
  let lowParallaxW = (1.0 - smoothstep(1.2, 3.8, pixelMotion)) * (1.0 - smoothstep(0.35, 1.5, parallaxMotionPx));
  let countGate = mix(smoothstep(1.0, 4.5, count), 1.0, max(calmW, 0.75 * lowParallaxW));
  let mismatchLo = mix(0.12, 0.34, calmW);
  let mismatchHi = mix(0.42, 0.88, calmW);
  let mismatchW = 1.0 - smoothstep(mismatchLo, mismatchHi, mismatchTc);
  let maxHistory = mix(mix(0.84, 0.89, calmW), 0.94, staticW);
  let history = min(
    trustCap,
    maxHistory * (1.0 - motion) * borderFade * smoothstep(0.12, 0.92, total)
      * countGate * mismatchW
  );

  let baseNow = select(
    curLin,
    mix(lcFilterDisoccludedCloud(p, size, stride, curLin, d, seg), curLin, borderFade),
    isMovingView && borderFade < 0.99
  );
  // Alpha-invariant Karis blend on moving frames: suppresses 1-frame bright rim fireflies without rim darkening.
  let wCurK = (1.0 - history) / (1.0 + tcK * lcPeakRadiance(baseNow));
  let wHistK = history / (1.0 + tcK * lcPeakRadiance(clipped));
  let blendH = select(history, wHistK / max(wCurK + wHistK, 1e-6), isMovingView);
  let result = mix(baseNow, clipped, blendH);
  let alpha = mix(result.a, now.a, smoothstep(0.96, 0.995, now.a));
  return LcResolveOut(
    lcSanitizeCloud(vec4f(result.rgb * (alpha / max(result.a, 1e-6)), alpha)),
    d,
    vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, queueVal)
  );
}
