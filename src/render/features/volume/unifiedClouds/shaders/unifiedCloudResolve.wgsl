// Temporal cloud reconstruction with:
//   1. Exact zero-blur, zero-jitter stationary accumulation (no destructive 1/4-res AABB clamping when still)
//   2. True motion detection covering translation, camera rotation drag, AND wind advection
//   3. Per-tap depth-compatible bilinear history weighting under motion (no all-or-nothing 2x2 sky-edge drop)
//   4. Explicit state channel: r = 0.0 (invalid) | 0.5 (spatial fill) | 1.0 (has direct ray), g = count / 32.

@group(2) @binding(0) var ucCurrColorTex: texture_2d<f32>;
@group(2) @binding(1) var ucCurrFrontTex: texture_2d<f32>;
@group(2) @binding(2) var ucHistColorTex: texture_2d<f32>;
@group(2) @binding(3) var ucHistFrontTex: texture_2d<f32>;
@group(2) @binding(4) var ucHistMetaTex: texture_2d<f32>;

const UC_COUNT_NORM: f32 = 64.0;

struct UcResolveOut {
  @location(0) color: vec4f,
  @location(1) front: f32,
  @location(2) state: vec2f, // r: 0=invalid, 0.5=spatial fill, 1.0=direct ray; g: count / 64
};

fn ucLoadCurr(coord: vec2i) -> vec4f {
  let dims = vec2i(textureDimensions(ucCurrColorTex));
  return textureLoad(ucCurrColorTex, clamp(coord, vec2i(0), dims - vec2i(1)), 0);
}

fn ucLoadCurrFront(coord: vec2i) -> f32 {
  let dims = vec2i(textureDimensions(ucCurrFrontTex));
  return textureLoad(ucCurrFrontTex, clamp(coord, vec2i(0), dims - vec2i(1)), 0).r;
}

fn ucLowBilinear(fullPixel: vec2f) -> vec4f {
  let stride = uc.phase.z;
  let lowPos = (fullPixel - uc.phase.xy - vec2f(0.5)) / stride;
  let base = vec2i(floor(lowPos));
  let frac = fract(lowPos);
  let c00 = ucLoadCurr(base);
  let c10 = ucLoadCurr(base + vec2i(1, 0));
  let c01 = ucLoadCurr(base + vec2i(0, 1));
  let c11 = ucLoadCurr(base + vec2i(1, 1));
  return mix(mix(c00, c10, frac.x), mix(c01, c11, frac.x), frac.y);
}

fn ucReprojectToPrevPixel(ray: UcViewRay, frontM: f32) -> vec2f {
  let relCurr = ray.dirMapped * frontM;
  let relPrevMapped = (relCurr + uc.cameraDeltaHigh.xyz) + uc.cameraDeltaLow.xyz;
  let relPrevEcef = relPrevMapped / uc.mapScale.xyz;
  let prevEc = (uc.prevViewRotation * vec4f(relPrevEcef, 0.0)).xyz;
  let clip = uc.prevProjection * vec4f(prevEc, 1.0);
  if (prevEc.z >= 0.0 || clip.w <= 0.0) {
    return vec2f(-1000.0);
  }
  let uv = clip.xy / clip.w * vec2f(0.5, -0.5) + vec2f(0.5);
  return uv * uc.viewport.xy;
}

@fragment fn ucResolveFragmentMain(@builtin(position) pos: vec4f) -> UcResolveOut {
  let pixel = vec2i(pos.xy);
  let strideI = i32(uc.phase.z);
  let lowCoord = pixel / strideI;
  let fullDims = vec2i(uc.viewport.xy);
  let sampledPx = min(lowCoord * strideI + vec2i(uc.phase.xy), fullDims - vec2i(1));
  let isFresh = all(sampledPx == pixel);

  let centerColor = ucLoadCurr(lowCoord);
  let centerFront = ucLoadCurrFront(lowCoord);

  // Full-resolution 1x1 reference bypasses all temporal blending.
  if (strideI == 1) {
    return UcResolveOut(centerColor, centerFront, vec2f(1.0, 1.0));
  }

  let histValid = uc.temporal.x > 0.5;
  // CPU packs translation OR rotation OR wind drift into cameraDeltaLow.w.
  let moved = uc.cameraDeltaLow.w > 0.5;

  // --- STATIONARY PATH: exact pixel-locked progressive convergence (zero 240 Hz edge fizz, zero smear) ---
  if (histValid && !moved) {
    let hState = textureLoad(ucHistMetaTex, pixel, 0).rg;
    let hasDirect = hState.r > 0.75;
    let hColor = textureLoad(ucHistColorTex, pixel, 0);
    let hFront = textureLoad(ucHistFrontTex, pixel, 0).r;
    if (isFresh) {
      if (!hasDirect) {
        // Blend smoothly from a valid spatial fill (e.g. right after a wheel-zoom disocclusion) so the very first
        // 1-SPP Bayer sweep never flashes raw salt-and-pepper grain between discrete scroll ticks, while empty pixels snap directly.
        let seeded = select(centerColor, mix(hColor, centerColor, 0.42), hState.r > 0.25);
        return UcResolveOut(seeded, centerFront, vec2f(1.0, 1.0 / UC_COUNT_NORM));
      }
      let prevCount = round(hState.g * UC_COUNT_NORM);
      // Accumulate 1/(n+1) across all 64 R1-QMC golden-ratio sweeps, then settle to whisper-quiet 1/64 tail.
      let blend = select(1.0 / (prevCount + 1.0), 1.0 / 64.0, prevCount >= UC_COUNT_NORM - 0.5);
      var merged = mix(hColor, centerColor, blend);
      // Avoid FP16 (1/2048) rounding stalling solid opaque cloud interiors permanently below 1.0.
      if (merged.a > 0.9985 && centerColor.a >= 0.9995) {
        merged.a = 1.0;
      }
      let mergedFront = select(
        select(hFront, centerFront, centerFront >= 0.0),
        mix(hFront, centerFront, blend),
        hFront >= 0.0 && centerFront >= 0.0
      );
      let nextCount = min(UC_COUNT_NORM, prevCount + 1.0);
      return UcResolveOut(merged, mergedFront, vec2f(1.0, nextCount / UC_COUNT_NORM));
    }
    if (hasDirect) {
      // Already hit by at least one direct ray: hold exact converged pixel until its next Bayer turn.
      return UcResolveOut(hColor, hFront, hState);
    }
    // Still filling initial Bayer sweep right after a camera cut: smoothly display current bilinear estimate.
    let initEst = ucLowBilinear(pos.xy);
    return UcResolveOut(initEst, centerFront, vec2f(0.5, 0.0));
  }

  // --- FIRST FRAME AFTER CUT OR MOVING / ZOOMING CAMERA PATH ---
  // Run variance statistics, spatial filtering, firefly clamping, and Salvi AABB clamping in exposure-normalized
  // Karis/Reinhard perceptual space so 200:1 low-sun backlit rims (sunset 6 / sunrise 1.2 / dusk -2) never explode
  // sigma.rgb or leave ringing/speckle burrs along high-contrast silhouettes.
  let expGain = max(1e-4, uc.mieExtinction.w * uc.ozoneExtinction.w);
  let invExpGain = 1.0 / expGain;
  let centerP = mzToPerceptual(centerColor, expGain);

  let lowPosF = (pos.xy - uc.phase.xy - vec2f(0.5)) / uc.phase.z;
  let bBase = vec2i(floor(lowPosF));
  let bFrac = fract(lowPosF);
  var bilFrontNum = 0.0;
  var bilFrontDen = 0.0;
  var bilinEst = vec4f(0.0);
  for (var by = 0; by < 2; by++) {
    for (var bx = 0; bx < 2; bx++) {
      let bw = select(1.0 - bFrac.x, bFrac.x, bx == 1) * select(1.0 - bFrac.y, bFrac.y, by == 1);
      let bc = mzToPerceptual(ucLoadCurr(bBase + vec2i(bx, by)), expGain);
      let bf = ucLoadCurrFront(bBase + vec2i(bx, by));
      bilinEst += bc * bw;
      if (bf >= 0.0) {
        let ba = max(0.05, bc.a);
        bilFrontNum += bf * bw * ba;
        bilFrontDen += bw * ba;
      }
    }
  }
  let nearFront = select(-1.0, bilFrontNum / bilFrontDen, bilFrontDen > 1e-4);
  let selfFront = select(nearFront, select(nearFront, centerFront, centerFront >= 0.0), isFresh);

  // Sub-pixel continuous 3x3 bilateral Gaussian centered on lowPosF (NOT quantized lowCoord!)
  // so 2x2 (high) and 4x4 (low) blocks NEVER stamp staircase boundaries or comb-tooth burrs during move/zoom.
  let centerLow = vec2i(round(lowPosF));
  var m1 = vec4f(0.0);
  var m2 = vec4f(0.0);
  var mW = 0.0;
  var minC = vec4f(1e12);
  var maxC = vec4f(-1e12);
  var guideFront = -1.0;
  var spatSum = vec4f(0.0);
  var spatW = 0.0;
  var nbSpatW = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let nc = centerLow + vec2i(dx, dy);
      let c = mzToPerceptual(ucLoadCurr(nc), expGain);
      let f = ucLoadCurrFront(nc);
      let off = vec2f(nc) - lowPosF;
      let kW = exp(-dot(off, off) * 0.90);
      m1 += c * kW;
      m2 += c * c * kW;
      mW += kW;
      minC = min(minC, c);
      maxC = max(maxC, c);
      if (f >= 0.0 && (guideFront < 0.0 || f < guideFront)) {
        guideFront = f;
      }
      var dw = 1.0;
      if (selfFront >= 0.0 && f >= 0.0) {
        let df = abs(f - selfFront) / max(650.0, selfFront * 0.28);
        dw = exp(-df * df * 1.4);
      } else if ((selfFront >= 0.0) != (f >= 0.0)) {
        dw = 0.68;
      }
      let gw = kW * dw;
      spatSum += c * gw;
      spatW += gw;
      if (dx != 0 || dy != 0) {
        nbSpatW += gw;
      }
    }
  }
  let invMW = 1.0 / max(1e-5, mW);
  let mean = m1 * invMW;
  let variance = max(vec4f(0.0), m2 * invMW - mean * mean);
  let sigma = sqrt(variance);
  let rawSpatial = select(mean, spatSum / spatW, spatW > 1e-4);
  // If ZERO of the 8 surrounding low-res taps share selfFront (isolated 1-ray grazing miss over far background),
  // blend softly toward the unfiltered Gaussian mean so it never stamps a lone dark pinhole on bright crowns.
  let isolatedDepthW = 1.0 - smoothstep(0.08, 0.42, nbSpatW);
  let spatialEst = mix(rawSpatial, mean, isolatedDepthW * 0.78);
  let edgeNoise = smoothstep(0.04, 0.20, sigma.a);

  let freshState = vec2f(select(0.5, 1.0, isFresh), select(0.0, 1.0 / UC_COUNT_NORM, isFresh));

  if (guideFront < 0.0) {
    return UcResolveOut(vec4f(0.0), -1.0, freshState);
  }

  // Newly uncovered sky pixel adjacent to a moving cloud MUST reproject as far background (150 km),
  // NOT borrow the foreground cloud's depth (which otherwise drags stale cloud comb-teeth into empty sky!).
  // Keep threshold strictly in pure-sky alpha (< 0.020) so faint translucent floating wisps (alpha ~ 0.02..0.25)
  // NEVER ping-pong between 2 km cloud depth and 150 km sky depth or wipe history during camera pans!
  let isSkyBorder =
    (isFresh && centerFront < 0.0 && bilinEst.a < 0.015 && spatialEst.a < 0.022) ||
    (!isFresh && bilinEst.a < 0.012 && spatialEst.a < 0.018);
  let cloudFront = select(guideFront, selfFront, selfFront >= 0.0);
  let reprojFront = select(cloudFront, 150000.0, isSkyBorder);
  let storeFront = select(cloudFront, -1.0, isSkyBorder && spatialEst.a < 0.008);

  // Firefly-clamp single-ray fresh samples softly toward the local 3x3 perceptual distribution under motion so
  // isolated jittered 1-SPP spikes never punch salt-and-pepper dots into a 2x2 or 4x4 Bayer grid.
  let centerClamped = clamp(
    centerP,
    max(vec4f(0.0), mean - sigma * 1.20),
    mean + sigma * 1.20
  );
  let disoccEst = mix(bilinEst, spatialEst, clamp(0.50 + edgeNoise * 0.44, 0.0, 0.94));

  if (!histValid) {
    let initCol = select(disoccEst, mix(centerClamped, spatialEst, 0.35 + edgeNoise * 0.42), isFresh);
    return UcResolveOut(mzFromPerceptual(initCol, invExpGain), storeFront, freshState);
  }

  let ray = ucPixelRay(pos.xy);
  let paramMorph = uc.cameraDeltaHigh.w > 0.5;
  let rawPrevPx = ucReprojectToPrevPixel(ray, max(10.0, reprojFront));
  let fgFront = min(reprojFront, guideFront);
  let hasCloserFg = fgFront < reprojFront * 0.99;
  let fgPrevPx = select(rawPrevPx, ucReprojectToPrevPixel(ray, max(10.0, fgFront)), hasCloserFg);
  let fgMotion = length(pos.xy - fgPrevPx);
  // When a single fresh grazing ray misses a foreground crown (hitting far background while 2x2 nearFront
  // stays near) under slow wind drift, keep sub-pixel transport locked to the foreground rim velocity.
  let grazingMissLock = !paramMorph && isFresh && !isSkyBorder && nearFront >= 0.0 &&
    centerFront > nearFront * 1.8 && fgMotion < 1.2;
  let prevPx = select(rawPrevPx, fgPrevPx, grazingMissLock);
  if (any(prevPx < vec2f(0.5)) || any(prevPx > uc.viewport.xy - vec2f(0.5))) {
    return UcResolveOut(mzFromPerceptual(disoccEst, invExpGain), storeFront, freshState);
  }
  let pxMotion = length(pos.xy - prevPx);
  let speedW = smoothstep(0.45, 5.5, pxMotion);
  let jumpW = smoothstep(4.0, 14.0, pxMotion);
  // Continuous velocity weight: 0 during sub-pixel wind/slow drift (preserves deep 42-48 sample QMC history
  // without 1/4-res Bayer AABB strobing at 60-340 Hz!), ramping smoothly to 1 for fast pan/zoom or param drag.
  let velW = smoothstep(0.12, 2.2, pxMotion);
  let effVelW = max(velW, select(0.0, 0.72, paramMorph));
  let effSpeedW = max(speedW, select(0.0, 0.58, paramMorph));
  let depthRejectW = select(smoothstep(0.18, 1.15, fgMotion), 1.0, paramMorph);

  // Per-tap depth-compatible bilinear history gather (does NOT abort the whole 2x2 when 1 tap is sky!).
  // Compare strictly against reprojFront (NEVER 3x3 min guideFront!) so disoccluded far towers/sky reject foreground history.
  let tapPos = prevPx - vec2f(0.5);
  let base = vec2i(floor(tapPos));
  let frac = fract(tapPos);
  var histSum = vec4f(0.0);
  var frontSum = 0.0;
  var frontW = 0.0;
  var countSum = 0.0;
  var directW = 0.0;
  var wSum = 0.0;

  // Translucent wisps AND wispy rims attached to solid cloud lobes (gated by center spatialEst.a, NOT maxC.a,
  // so fringes touching an opaque lobe stay stabilized instead of falling back to 2.8-frame noisy AABB clamping!).
  let thinWispEarly = smoothstep(0.008, 0.06, maxC.a) * (1.0 - smoothstep(0.45, 0.84, spatialEst.a)) * (1.0 - smoothstep(0.25, 0.65, minC.a));
  // Translate previous-frame camera-space cloud front distance into the current camera frame before
  // compatibility testing and blending so descending zooms cannot lag cldFront behind the Earth surface depth.
  let camAlongRay = dot(uc.cameraDeltaHigh.xyz, ray.dirMapped) + dot(uc.cameraDeltaLow.xyz, ray.dirMapped);
  for (var y = 0; y < 2; y++) {
    for (var x = 0; x < 2; x++) {
      let bw = select(1.0 - frac.x, frac.x, x == 1) * select(1.0 - frac.y, frac.y, y == 1);
      if (bw <= 1e-4) {
        continue;
      }
      let hc = clamp(base + vec2i(x, y), vec2i(0), fullDims - vec2i(1));
      let hState = textureLoad(ucHistMetaTex, hc, 0).rg;
      if (hState.r < 0.25) {
        continue;
      }
      let hfRaw = textureLoad(ucHistFrontTex, hc, 0).r;
      let hf = select(-1.0, max(1.0, hfRaw - camAlongRay), hfRaw >= 0.0);
      let hcol = mzToPerceptual(textureLoad(ucHistColorTex, hc, 0), expGain);
      var depthCompat = 1.0;
      if (hf < 0.0) {
        let fastSky = select(select(0.88, 0.35, spatialEst.a > 0.28), 0.96, isSkyBorder);
        depthCompat = mix(0.92, fastSky, depthRejectW);
      } else if (isSkyBorder) {
        // Under fast pan/zoom/shrink, reject stale cloud history on uncovered sky immediately;
        // under sub-pixel wind drift, do not nuke translucent thin-puff history on a single-ray QMC miss!
        let slowKeep = select(0.92, 0.18, hcol.a > 0.42 && mean.a < 0.03);
        depthCompat = mix(slowKeep, 0.0, depthRejectW);
      } else {
        // Strict depth check under fast pan/zoom/slider morph rejects foreground ghosting over disoccluded far towers.
        // Under sub-pixel wind drift OR floating thin wisps (where a single 1-SPP ray can slip past a thin puff
        // to a background cloud), preserve history whenever guideFront confirms the foreground wisp is still there!
        let relDiff = abs(hf - reprojFront) / max(520.0, reprojFront * 0.32);
        let strictCompat = 1.0 - smoothstep(0.85, 2.5, relDiff);
        let relGuide = abs(hf - guideFront) / max(520.0, min(hf, guideFront) * 0.38);
        let fgStillNear = 1.0 - smoothstep(1.0, 2.8, relGuide);
        let slowCompat = max(strictCompat, mix(0.18, 0.94, fgStillNear));
        let effReject = depthRejectW * (1.0 - thinWispEarly * 0.65);
        depthCompat = mix(slowCompat, strictCompat, effReject);
      }
      let qualityW = select(0.65, 1.0, hState.r > 0.75);
      let tw = bw * depthCompat * qualityW;
      if (tw > 1e-4) {
        histSum += hcol * tw;
        countSum += (hState.g * UC_COUNT_NORM) * tw;
        directW += select(0.0, tw, hState.r > 0.75);
        wSum += tw;
        if (hf >= 0.0) {
          let fw = tw * max(0.05, hcol.a);
          frontSum += hf * fw;
          frontW += fw;
        }
      }
    }
  }

  if (wSum <= 0.12) {
    return UcResolveOut(mzFromPerceptual(disoccEst, invExpGain), storeFront, freshState);
  }

  let histColor = histSum / wSum;
  let histCount = countSum / wSum;
  let histFront = select(storeFront, frontSum / frontW, frontW > 1e-4);

  // Perceptual Salvi variance AABB clamp: full strength under fast pan/zoom/slider morph,
  // relaxed smoothly to a wide 3.2-sigma outlier guard under sub-pixel wind drift so jittering
  // 1/4-res Bayer neighborhoods never strobe distant small puffs at 60-240 Hz while pure empty sky
  // (mean=0, sigma=0) still clears trailing edges cleanly with zero ghosting.
  // Translucent floating wisps AND wispy borders attached to solid cloud lobes:
  // exact camera-motion reprojection lets them accumulate deeper history without ghosting, instead of
  // clamping history back to noisy 1-SPP low-res AABBs every frame.
  let thinWisp = thinWispEarly;
  let lowStride = uc.phase.z > 2.5;
  let wispGammaAdd = thinWisp * 0.95;
  let gammaRgb = mix(select(1.65, 1.95, lowStride), select(1.12, 1.32, lowStride), edgeNoise * (0.45 + 0.55 * effSpeedW)) + wispGammaAdd;
  let gammaAlpha = mix(select(1.60, 1.95, lowStride), select(1.05, 1.28, lowStride), edgeNoise * (0.45 + 0.55 * effSpeedW)) + wispGammaAdd;
  let loRgb = max(vec3f(0.0), max(minC.rgb * (1.0 - thinWisp * 0.35), mean.rgb - sigma.rgb * gammaRgb));
  let hiRgb = min(maxC.rgb * (1.0 + thinWisp * 0.15) + vec3f(thinWisp * 0.03), mean.rgb + sigma.rgb * gammaRgb);
  let loA = clamp(max(minC.a * (1.0 - thinWisp * 0.35), mean.a - sigma.a * gammaAlpha), 0.0, 1.0);
  let hiA = clamp(min(maxC.a + thinWisp * 0.08, mean.a + sigma.a * gammaAlpha), 0.0, 1.0);
  let tightHist = vec4f(
    clamp(histColor.rgb, min(loRgb, hiRgb), max(loRgb, hiRgb)),
    clamp(histColor.a, min(loA, hiA), max(loA, hiA))
  );
  let wideHist = vec4f(
    clamp(histColor.rgb, max(vec3f(0.0), mean.rgb - sigma.rgb * 3.2), mean.rgb + sigma.rgb * 3.2),
    clamp(histColor.a, clamp(mean.a - sigma.a * 3.2, 0.0, 1.0), clamp(mean.a + sigma.a * 3.2, 0.0, 1.0))
  );
  let clampW = smoothstep(0.05, 0.60, effVelW);
  let clampedHist = mix(wideHist, tightHist, clampW);

  let alphaDelta = abs(histColor.a - clampedHist.a);
  let estDeltaA = abs(clampedHist.a - spatialEst.a);
  let estDeltaL = length(clampedHist.rgb - spatialEst.rgb);
  let slowAccum = select(42.0, 46.0, lowStride);
  let fastAccum = select(12.0, 15.0, lowStride) + thinWisp * 6.0;
  let moveAccum = mix(slowAccum, fastAccum, effVelW);
  // Deep history (up to 48 samples) for exact sub-pixel wind drift; moderate 2.8..5.5 for fast motion/wheel zoom,
  // extended to ~11 frames on faint translucent wisps where reprojection is exact and 1-SPP variance is highest.
  let fastMaxCount = mix(5.5, 2.8, edgeNoise * 0.65) + thinWisp * 7.5;
  let maxStoredCount = mix(48.0, fastMaxCount, effVelW);

  let movingRim = smoothstep(0.008, 0.12, maxC.a) * smoothstep(0.992, 0.52, minC.a);
  if (isFresh) {
    let lowHistW = 1.0 - smoothstep(1.0, 4.5, histCount);
    let strideBoost = select(0.0, 0.20, lowStride);
    // Tighten 1-SPP firefly clamp strictly on moving translucent rims (solid interiors keep full detail).
    let rimSigmaMult = mix(1.20, 0.62, max(movingRim, thinWisp));
    let rimClamped = clamp(
      centerP,
      max(vec4f(0.0), mean - sigma * rimSigmaMult),
      mean + sigma * rimSigmaMult
    );
    let spatialMix = clamp(
      edgeNoise * (0.62 + 0.18 * effSpeedW) + lowHistW * 0.48 + jumpW * 0.22 + strideBoost + select(0.0, 0.12, paramMorph),
      0.0,
      0.90
    );
    let freshRaw = mix(centerP, rimClamped, clamp(max(effVelW + lowHistW * 0.60, max(movingRim, thinWisp) * 0.90), 0.25, 1.0));
    let denoiseW = clamp(
      max(spatialMix * mix(0.28 + lowHistW * 0.72, 1.0, effVelW), max(movingRim, thinWisp) * mix(0.66, 0.88, effVelW)),
      0.0,
      0.92
    );
    let cleanFresh = mix(freshRaw, spatialEst, denoiseW);
    let lumCatchup = select(0.0, max(0.0, estDeltaL - 0.035) * 0.52, paramMorph);
    let retain = clamp(1.0 - alphaDelta * mix(1.8, 0.9, thinWisp) - estDeltaA * mix(0.65, 0.35, thinWisp) * effSpeedW - lumCatchup * 0.7 - jumpW * 0.45, 0.22, 1.0);
    let edgeCatchup = clamp(max((estDeltaA - 0.06) * mix(0.62, 0.32, thinWisp) * effSpeedW, lumCatchup) + jumpW * 0.30 * edgeNoise, 0.0, 0.52);
    let effAccum = min(max(histCount * retain, 1.0), moveAccum);
    let slowBlend = 1.0 / (effAccum + 1.0);
    let fastBlend = mix(1.0 / (fastAccum * retain + 1.0), 0.46, lowHistW * smoothstep(0.06, 0.30, max(alphaDelta, estDeltaA)));
    let baseBlend = mix(slowBlend, fastBlend, effVelW);
    let minBlend = mix(1.0 / 48.0, 0.06, effVelW);
    let rimBlendCap = select(
      0.62,
      mix(mix(0.32, 0.20, thinWisp), mix(0.58, 0.36, thinWisp), smoothstep(0.10, 0.35, max(alphaDelta, estDeltaA))),
      movingRim > 0.25 || thinWisp > 0.25
    );
    let effBlend = clamp(max(baseBlend, edgeCatchup), minBlend, rimBlendCap);
    var merged = mix(clampedHist, cleanFresh, effBlend);
    if (merged.a > 0.9985 && cleanFresh.a >= 0.9995) {
      merged.a = 1.0;
    }
    let frontClose = histFront >= 0.0 && storeFront >= 0.0 &&
      abs(histFront - storeFront) <= max(600.0, storeFront * 0.12);
    let mergedFront = select(
      storeFront,
      mix(histFront, storeFront, clamp(effBlend * 1.5, mix(0.03, 0.10, effVelW), 0.65)),
      frontClose
    );
    let newCount = max(2.2, min(maxStoredCount, histCount * retain + 1.0));
    return UcResolveOut(mzFromPerceptual(merged, invExpGain), mergedFront, vec2f(1.0, newCount / UC_COUNT_NORM));
  }

  // Non-fresh pixels glide along exact reprojected history during sub-pixel wind drift (zero 1/4-res Bayer pull!),
  // and stay phase-synchronized with fresh pixels on moving translucent rims to prevent 2x2 checkerboard crawling.
  let nonFreshEst = mix(bilinEst, spatialEst, clamp(0.18 + edgeNoise * 0.72 + movingRim * 0.35 + select(0.0, 0.20, lowStride), 0.0, 0.94));
  let clampPull = max(0.0, alphaDelta - 0.03) * 1.45 * mix(0.35, 1.0, clampW);
  let contourPull = (max(0.0, estDeltaA - 0.05) * 0.72 + max(0.0, estDeltaL - 0.06) * 0.48) * (0.35 + 0.65 * effSpeedW) * clampW;
  let zoomPull = jumpW * (0.18 + 0.36 * edgeNoise);
  let rimSyncPull = movingRim * mix(0.08, 0.26, effVelW) * (1.0 - thinWisp * 0.50);
  let pull = clamp(max(max(clampPull, max(contourPull, zoomPull)), rimSyncPull) + edgeNoise * 0.14 * effSpeedW * (1.0 - thinWisp * 0.55), 0.0, mix(0.68, 0.36, thinWisp));
  var outColor = mix(clampedHist, nonFreshEst, pull);
  if (outColor.a > 0.9985 && spatialEst.a >= 0.9995) {
    outColor.a = 1.0;
  }
  let outFrontClose = histFront >= 0.0 && storeFront >= 0.0 &&
    abs(histFront - storeFront) <= max(600.0, storeFront * 0.12);
  let outFront = select(
    storeFront,
    mix(histFront, storeFront, clamp(pull + mix(0.01, 0.08, effVelW), mix(0.01, 0.08, effVelW), 0.60)),
    outFrontClose
  );
  let weightDecay = mix(0.75, 1.0, smoothstep(0.20, 0.92, wSum));
  let keptCount = max(2.0, min(maxStoredCount, histCount * (1.0 - pull * 0.45) * weightDecay));
  let keepDirect = select(0.5, 1.0, directW > wSum * 0.35);
  return UcResolveOut(mzFromPerceptual(outColor, invExpGain), outFront, vec2f(keepDirect, keptCount / UC_COUNT_NORM));
}
