// Temporal cloud reconstruction with:
//   1. Exact zero-blur, zero-jitter stationary accumulation (no destructive 1/4-res AABB clamping when still)
//   2. True motion detection covering translation, camera rotation drag, AND wind advection, normalized for 1440p+
//   3. Per-tap depth-compatible bilinear history weighting under motion (no all-or-nothing 2x2 sky-edge drop)
//   4. Depth-consistent smooth-flight rim stabilization for translating cloud-sea gap rims (zero 2x2 grain, zero ghosting)
//   5. Explicit state channel: r = 0.0 (invalid) | 0.5 (spatial fill) | 1.0 (has direct ray), g = count / 64.

override UC_RESOLVE_STATIONARY_ONLY: bool = false;
override UC_RESOLVE_MOVING_ONLY: bool = false;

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

fn ucRgbToYCoCg(c: vec3f) -> vec3f {
  let co = 0.5 * (c.r - c.b);
  let t = c.b + co;
  let cg = 0.5 * (c.g - t);
  let y = t + cg;
  return vec3f(y, co, cg);
}

fn ucYCoCgToRgb(ycg: vec3f) -> vec3f {
  let t = ycg.x - ycg.z;
  let g = ycg.x + ycg.z;
  let b = t - ycg.y;
  let r = t + ycg.y;
  return max(vec3f(0.0), vec3f(r, g, b));
}

// Hardware-filtered 5-tap Catmull-Rom history reconstruction (Filmic SMAA / Jimenez) for crisp moving silhouettes.
fn ucSampleHistCatmullRom5(histPx: vec2f, histDimsF: vec2f) -> vec4f {
  let invDims = vec2f(1.0) / max(vec2f(1.0), histDimsF);
  let tc = floor(histPx - vec2f(0.5)) + vec2f(0.5);
  let f = histPx - tc;
  let f2 = f * f;
  let f3 = f2 * f;
  let w0 = f2 - 0.5 * (f3 + f);
  let w1 = 1.5 * f3 - 2.5 * f2 + vec2f(1.0);
  let w3 = 0.5 * (f3 - f2);
  let w2 = vec2f(1.0) - w0 - w1 - w3;

  let w12 = w1 + w2;
  let t0 = clamp((tc - vec2f(1.0)) * invDims, invDims * 0.5, vec2f(1.0) - invDims * 0.5);
  let t12 = clamp((tc + w2 / max(vec2f(1e-5), w12)) * invDims, invDims * 0.5, vec2f(1.0) - invDims * 0.5);
  let t3 = clamp((tc + vec2f(2.0)) * invDims, invDims * 0.5, vec2f(1.0) - invDims * 0.5);

  let s0 = textureSampleLevel(ucHistColorTex, ucClampLinear, vec2f(t12.x, t0.y), 0.0) * (w12.x * w0.y);
  let s1 = textureSampleLevel(ucHistColorTex, ucClampLinear, vec2f(t0.x, t12.y), 0.0) * (w0.x * w12.y);
  let s2 = textureSampleLevel(ucHistColorTex, ucClampLinear, vec2f(t12.x, t12.y), 0.0) * (w12.x * w12.y);
  let s3 = textureSampleLevel(ucHistColorTex, ucClampLinear, vec2f(t3.x, t12.y), 0.0) * (w3.x * w12.y);
  let s4 = textureSampleLevel(ucHistColorTex, ucClampLinear, vec2f(t12.x, t3.y), 0.0) * (w12.x * w3.y);
  let norm = max(1e-4, w12.x * w0.y + w0.x * w12.y + w12.x * w12.y + w3.x * w12.y + w12.x * w3.y);
  return max(vec4f(0.0), (s0 + s1 + s2 + s3 + s4) / norm);
}

@fragment fn ucResolveFragmentMain(@builtin(position) pos: vec4f) -> UcResolveOut {
  let pixel = vec2i(pos.xy);
  let histDims = vec2i(textureDimensions(ucHistColorTex));
  let histDimsF = vec2f(histDims);
  let fullDims = vec2i(uc.viewport.xy);
  let histScale = histDimsF / max(vec2f(1.0), uc.viewport.xy);
  let invHistScale = uc.viewport.xy / max(vec2f(1.0), histDimsF);
  let fullPos = pos.xy * invHistScale;
  let isHalfHist = histDims.x < fullDims.x;

  let strideI = i32(uc.phase.z);
  let lowCoord = vec2i(floor(fullPos)) / strideI;
  let sampledFullPx = min(lowCoord * strideI + vec2i(uc.phase.xy), fullDims - vec2i(1));
  let sampledHistPx = select(
    sampledFullPx,
    clamp(vec2i(vec2f(sampledFullPx) * histScale), vec2i(0), histDims - vec2i(1)),
    isHalfHist
  );
  let isFresh = all(sampledHistPx == pixel);

  // Full-resolution 1x1 reference bypasses all temporal blending.
  if (!UC_RESOLVE_STATIONARY_ONLY && !UC_RESOLVE_MOVING_ONLY && strideI == 1) {
    return UcResolveOut(ucLoadCurr(lowCoord), ucLoadCurrFront(lowCoord), vec2f(1.0, 1.0));
  }

  let histValid = uc.temporal.x > 0.5;
  // CPU packs translation OR rotation OR wind drift into cameraDeltaLow.w.
  let moved = uc.cameraDeltaLow.w > 0.5;

  // --- STATIONARY PATH: exact pixel-locked progressive convergence (zero 240 Hz edge fizz, zero smear) ---
  // Defer ucCurrColorTex/ucCurrFrontTex reads strictly to fresh pixels (skips 75% on 2x2 high, 93.75% on 4x4 low!).
  if (UC_RESOLVE_STATIONARY_ONLY || (!UC_RESOLVE_MOVING_ONLY && histValid && !moved)) {
    let hState = textureLoad(ucHistMetaTex, pixel, 0).rg;
    let hasDirect = hState.r > 0.75;
    let hColor = textureLoad(ucHistColorTex, pixel, 0);
    let hFront = textureLoad(ucHistFrontTex, pixel, 0).r;
    if (isFresh) {
      let centerFront = ucLoadCurrFront(lowCoord);
      let centerColor = ucLoadCurr(lowCoord);
      if (!hasDirect) {
        let seeded = select(centerColor, mix(hColor, centerColor, 0.42), hState.r > 0.25);
        return UcResolveOut(seeded, centerFront, vec2f(1.0, 1.0 / UC_COUNT_NORM));
      }
      let prevCount = round(hState.g * UC_COUNT_NORM);
      // Smooth handoff from Track 2 moving history (prevCount >= 2): never slam 25%-33% raw unfiltered 1-SPP
      // snow onto a smooth moving rim the instant motion stops; ramp cleanly into exact 64-sweep convergence.
      let effPrevCount = select(prevCount, max(prevCount, 10.0), prevCount >= 1.5);
      let blend = select(1.0 / (effPrevCount + 1.0), 1.0 / 64.0, prevCount >= UC_COUNT_NORM - 0.5);
      var merged = mix(hColor, centerColor, blend);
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
      return UcResolveOut(hColor, hFront, hState);
    }
    let initEst = ucLowBilinear(fullPos);
    return UcResolveOut(initEst, ucLoadCurrFront(lowCoord), vec2f(0.5, 0.0));
  }

  // --- FIRST FRAME AFTER CUT OR MOVING / ZOOMING CAMERA PATH ---
  // Single unified 3x3 Karis/Reinhard perceptual gather (merges bilinear + zero-bias quadratic B-spline +
  // 7-of-9 trimmed outlier rejection for translucent rims + harmonic inverse-depth motion guide D_g):
  //   - Eliminates the old separate 2x2 bilinear pass (11.25 -> 9 loads) and 6 Gaussian exp() calls;
  //   - Exact zero-centroid-offset quadratic B-spline weights ([1/8,3/4,1/8] & [1/2,1/2]) eliminate +/-0.229 px
  //     even/odd column phase bias caused by round(lowPosF) ties-to-even;
  //   - 7-of-9 trimmed mean (strictly gated on translucent rims) drops both 1-px bright spikes AND 1-px dark holes.
  let centerColor = ucLoadCurr(lowCoord);
  let centerFront = ucLoadCurrFront(lowCoord);
  let expGain = max(1e-4, uc.mieExtinction.w * uc.ozoneExtinction.w);
  let invExpGain = 1.0 / expGain;
  let centerP = mzToPerceptual(centerColor, expGain);

  let lowPosF = (fullPos - uc.phase.xy - vec2f(0.5)) / uc.phase.z;
  let freshState = vec2f(select(0.5, 1.0, isFresh), select(0.0, 1.0 / UC_COUNT_NORM, isFresh));
  let centerLow = vec2i(floor(lowPosF + vec2f(0.5)));

  // Pure empty-sky 5-tap cross early-out: skips color loads and perceptual transforms on open sky/ocean.
  if (centerFront < 0.0) {
    let anyFront =
      ucLoadCurrFront(centerLow + vec2i(-1, 0)) >= 0.0 ||
      ucLoadCurrFront(centerLow + vec2i(1, 0)) >= 0.0 ||
      ucLoadCurrFront(centerLow + vec2i(0, -1)) >= 0.0 ||
      ucLoadCurrFront(centerLow + vec2i(0, 1)) >= 0.0 ||
      ucLoadCurrFront(centerLow + vec2i(-1, -1)) >= 0.0 ||
      ucLoadCurrFront(centerLow + vec2i(1, -1)) >= 0.0 ||
      ucLoadCurrFront(centerLow + vec2i(-1, 1)) >= 0.0 ||
      ucLoadCurrFront(centerLow + vec2i(1, 1)) >= 0.0;
    if (!anyFront) {
      return UcResolveOut(vec4f(0.0), -1.0, freshState);
    }
  }

  // Lean 5-tap cross spatial gather + 1 hardware-bilinear low-res fetch (cuts 18 loads + 9 exp() down to 10 loads + 0 exp()!):
  let currDimsF = max(vec2f(1.0), vec2f(textureDimensions(ucCurrColorTex)));
  let lowUv = clamp((lowPosF + vec2f(0.5)) / currDimsF, vec2f(0.5) / currDimsF, vec2f(1.0) - vec2f(0.5) / currDimsF);
  let bilinEst = mzToPerceptual(textureSampleLevel(ucCurrColorTex, ucClampLinear, lowUv, 0.0), expGain);

  let d = clamp(lowPosF - vec2f(centerLow), vec2f(-0.5), vec2f(0.5));
  let selfFront = centerFront;
  let invSelfScale = select(0.0, 1.0 / max(650.0, selfFront * 0.28), selfFront >= 0.0);

  let offsets5 = array<vec2i, 5>(
    vec2i(0, 0),
    vec2i(-1, 0),
    vec2i(1, 0),
    vec2i(0, -1),
    vec2i(0, 1)
  );
  let w5 = array<f32, 5>(
    0.34,
    0.165 * (1.0 - d.x),
    0.165 * (1.0 + d.x),
    0.165 * (1.0 - d.y),
    0.165 * (1.0 + d.y)
  );

  var bilFrontNum = 0.0;
  var bilFrontDen = 0.0;
  var m1 = vec4f(0.0);
  var m2 = vec4f(0.0);
  var mW = 0.0;
  var minC = vec4f(1e12);
  var maxC = vec4f(-1e12);
  var guideFront = -1.0;
  var invFrontNum = 0.0;
  var invFrontDen = 0.0;
  var spatSum = vec4f(0.0);
  var spatW = 0.0;
  var nbSpatW = 0.0;
  var trimSum = vec4f(0.0);
  var trimW = 0.0;
  var maxTapA = -1.0;
  var maxTapC = vec4f(0.0);
  var maxTapW = 0.0;
  var minTapA = 2.0;
  var minTapC = vec4f(0.0);
  var minTapW = 0.0;

  for (var ti = 0u; ti < 5u; ti++) {
    let off = offsets5[ti];
    let nc = centerLow + off;
    var f: f32;
    var c: vec4f;
    if (all(nc == lowCoord)) {
      f = centerFront;
      c = centerP;
    } else {
      f = ucLoadCurrFront(nc);
      c = mzToPerceptual(ucLoadCurr(nc), expGain);
    }
    let kW = w5[ti];
    let uW = max(0.08, kW);
    m1 += c * uW;
    m2 += c * c * uW;
    mW += uW;
    minC = min(minC, c);
    maxC = max(maxC, c);

    trimSum += c * uW;
    trimW += uW;
    if (c.a > maxTapA) {
      maxTapA = c.a;
      maxTapC = c;
      maxTapW = uW;
    }
    if (c.a < minTapA) {
      minTapA = c.a;
      minTapC = c;
      minTapW = uW;
    }

    if (f >= 0.0) {
      if (guideFront < 0.0 || f < guideFront) {
        guideFront = f;
      }
      let sfw = uW * max(0.05, c.a);
      invFrontNum += sfw / max(200.0, f);
      invFrontDen += sfw;
      let ba = kW * max(0.05, c.a);
      bilFrontNum += f * ba;
      bilFrontDen += ba;
    }

    var dw = 1.0;
    if (selfFront >= 0.0 && f >= 0.0) {
      let df = abs(f - selfFront) * invSelfScale;
      dw = 1.0 / (1.0 + df * df * 1.6);
    }
    let gw = kW * dw;
    spatSum += c * gw;
    spatW += gw;
    if (ti != 0u) {
      nbSpatW += gw;
    }
  }

  // Adaptive 4-diagonal completion ONLY on translucent rims / gaps (minC.a < 0.92 && maxC.a > 0.01):
  // restores full 3x3 7-of-9 checkerboard outlier rejection on Act 4 overhead cumulus wisps at ~0 ms cost on solid clouds!
  if (minC.a < 0.92 && maxC.a > 0.01) {
    let diagOff = array<vec2i, 4>(vec2i(-1, -1), vec2i(1, -1), vec2i(-1, 1), vec2i(1, 1));
    let diagW = array<f32, 4>(
      0.0625 * (1.0 - d.x) * (1.0 - d.y),
      0.0625 * (1.0 + d.x) * (1.0 - d.y),
      0.0625 * (1.0 - d.x) * (1.0 + d.y),
      0.0625 * (1.0 + d.x) * (1.0 + d.y)
    );
    for (var di = 0u; di < 4u; di++) {
      let nc = centerLow + diagOff[di];
      let f = ucLoadCurrFront(nc);
      let c = mzToPerceptual(ucLoadCurr(nc), expGain);
      let kW = diagW[di];
      let uW = max(0.05, kW);
      m1 += c * uW;
      m2 += c * c * uW;
      mW += uW;
      minC = min(minC, c);
      maxC = max(maxC, c);
      trimSum += c * uW;
      trimW += uW;
      if (c.a > maxTapA) {
        maxTapA = c.a;
        maxTapC = c;
        maxTapW = uW;
      }
      if (c.a < minTapA) {
        minTapA = c.a;
        minTapC = c;
        minTapW = uW;
      }
      if (f >= 0.0) {
        if (guideFront < 0.0 || f < guideFront) {
          guideFront = f;
        }
        let sfw = uW * max(0.05, c.a);
        invFrontNum += sfw / max(200.0, f);
        invFrontDen += sfw;
      }
      var dw = 1.0;
      if (selfFront >= 0.0 && f >= 0.0) {
        let df = abs(f - selfFront) * invSelfScale;
        dw = 1.0 / (1.0 + df * df * 1.6);
      }
      let gw = kW * dw;
      spatSum += c * gw;
      spatW += gw;
      nbSpatW += gw;
    }
  }
  let nearFront = select(-1.0, bilFrontNum / bilFrontDen, bilFrontDen > 1e-4);
  let invMW = 1.0 / max(1e-5, mW);
  let mean = m1 * invMW;
  let variance = max(vec4f(0.0), m2 * invMW - mean * mean);
  let sigma = sqrt(variance);
  let rawSpatial = select(mean, spatSum / spatW, spatW > 1e-4);
  let isolatedDepthW = 1.0 - smoothstep(0.06, 0.34, nbSpatW);
  let bsplineEst = mix(rawSpatial, mean, isolatedDepthW * 0.78);
  let trimmedDen = max(1e-4, trimW - maxTapW - minTapW);
  let trimmedEst = select(bsplineEst, (trimSum - maxTapC * maxTapW - minTapC * minTapW) / trimmedDen, trimW > maxTapW + minTapW + 0.05);
  // Apply 7-of-9 trimmed outlier rejection on translucent rims, and boost to 0.92 whenever a 1-tap dark hole
  // inside a solid cloud or an isolated 1-tap bright fleck in clear ocean deviates strongly from the 7-tap median.
  let earlyRimW = smoothstep(0.008, 0.12, maxC.a) * smoothstep(0.992, 0.48, minC.a);
  let outlierSpike = smoothstep(0.14, 0.42, max(maxTapA - trimmedEst.a, trimmedEst.a - minTapA));
  let trimMixW = clamp(max(earlyRimW * 0.58, outlierSpike * 0.92), 0.0, 0.92);
  let spatialEst = mix(bsplineEst, trimmedEst, trimMixW);
  let edgeNoise = smoothstep(0.04, 0.20, sigma.a);
  // Harmonic inverse-depth motion guide D_g: exact match to lateral parallax ~ 1/D, eliminates single-ray fresh jumps!
  let motionGuideFront = select(guideFront, invFrontDen / max(1e-7, invFrontNum), invFrontDen > 1e-5);

  if (guideFront < 0.0) {
    return UcResolveOut(vec4f(0.0), -1.0, freshState);
  }

  // Eliminate binary alpha=0.018 cliff along cloud-sea gap rims: keep continuous cloud-slab depth whenever
  // any cloud alpha exists in the 3x3 neighborhood, switching to 150 km sky depth ONLY on pure open sky/ocean!
  let isPureSky = maxC.a < 0.004 && spatialEst.a < 0.002;
  let skyFadeW = 1.0 - smoothstep(0.004, 0.045, spatialEst.a);
  let cloudFront = select(motionGuideFront, mix(nearFront, motionGuideFront, 0.55), nearFront >= 0.0);
  let reprojFront = select(cloudFront, 150000.0, isPureSky);
  let storeFront = select(cloudFront, -1.0, isPureSky || spatialEst.a < 0.005);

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

  let ray = ucPixelRay(fullPos);
  let paramMorph = uc.cameraDeltaHigh.w > 0.5;
  let rawPrevPx = ucReprojectToPrevPixel(ray, max(10.0, reprojFront));
  let fgFront = min(reprojFront, guideFront);
  var fgPrevPx = rawPrevPx;
  let needFgReproj = !paramMorph && isFresh && !isPureSky && nearFront >= 0.0 && centerFront > nearFront * 1.8 && fgFront < reprojFront * 0.99;
  if (needFgReproj) {
    fgPrevPx = ucReprojectToPrevPixel(ray, max(10.0, fgFront));
  }
  let fgMotion = length(fullPos - fgPrevPx);
  let grazingMissLock = needFgReproj && fgMotion < 1.2;
  let prevPx = select(rawPrevPx, fgPrevPx, grazingMissLock);
  let prevHistPx = prevPx * histScale;
  if (any(prevHistPx < vec2f(0.5)) || any(prevHistPx > histDimsF - vec2f(0.5))) {
    return UcResolveOut(mzFromPerceptual(disoccEst, invExpGain), storeFront, freshState);
  }
  // Viewport-normalized screen speed (720p-equivalent px/frame) so 1440p cruise (9-12 px/frame near bottom
  // cloud-sea gaps) is NEVER misclassified as an emergency jump that wipes history!
  let vpScale = 720.0 / max(360.0, uc.viewport.y);
  let pxMotion = length(fullPos - prevPx);
  let pxMotionNorm = pxMotion * vpScale;
  var parallaxPx = pxMotionNorm;
  var pureRotW = 0.0;
  let isSolidInterior = !isPureSky && !paramMorph && minC.a > 0.90 && edgeNoise < 0.10;
  if (!paramMorph && !isSolidInterior) {
    var infPrevPx = rawPrevPx;
    if (!isPureSky) {
      infPrevPx = ucReprojectToPrevPixel(ray, 150000.0);
    }
    let validInf = all(infPrevPx >= vec2f(0.5)) && all(infPrevPx <= uc.viewport.xy - vec2f(0.5));
    if (validInf) {
      parallaxPx = length(rawPrevPx - infPrevPx) * vpScale;
      pureRotW = 1.0 - smoothstep(0.18, 0.75, parallaxPx);
    }
  }

  let speedW = smoothstep(0.45, 5.5, pxMotionNorm);
  let jumpW = smoothstep(10.0, 24.0, pxMotionNorm);
  let velW = smoothstep(0.12, 2.2, pxMotionNorm);
  let effVelW = max(velW, select(0.0, 0.72, paramMorph));
  let effSpeedW = max(speedW, select(0.0, 0.58, paramMorph));
  let effJumpW = jumpW * (1.0 - pureRotW);
  let effRotSpeedW = effSpeedW * (1.0 - pureRotW * 0.78);
  let depthMotion = mix(fgMotion * vpScale, parallaxPx, pureRotW);
  let depthRejectW = select(smoothstep(0.18, 1.15, depthMotion), 1.0, paramMorph);

  // Fast hardware-bilinear history gather for continuous solid cloud interiors (~80% of full cloud-sea screens):
  // replaces 12x manual textureLoad + 5-tap Catmull-Rom with 1 hardware bilinear + 2 nearest state/depth checks!
  // Automatically falls back to the exact per-tap 2x2 depth-compatible gather on any depth discontinuity or rim.
  var histSum = vec4f(0.0);
  var frontSum = 0.0;
  var frontW = 0.0;
  var countSum = 0.0;
  var directW = 0.0;
  var wSum = 0.0;
  let thinWispEarly = smoothstep(0.008, 0.06, maxC.a) * (1.0 - smoothstep(0.45, 0.84, spatialEst.a)) * (1.0 - smoothstep(0.25, 0.65, minC.a));
  let camAlongRay = dot(uc.cameraDeltaHigh.xyz, ray.dirMapped) + dot(uc.cameraDeltaLow.xyz, ray.dirMapped);

  var fastHistHit = false;
  if (isSolidInterior) {
    let nearHc = clamp(vec2i(floor(prevHistPx)), vec2i(0), histDims - vec2i(1));
    let hState0 = textureLoad(ucHistMetaTex, nearHc, 0).rg;
    let hfRaw0 = textureLoad(ucHistFrontTex, nearHc, 0).r;
    if (hState0.r > 0.75 && hfRaw0 >= 0.0) {
      let hf0 = max(1.0, hfRaw0 - camAlongRay);
      let relDiff0 = abs(hf0 - reprojFront) / max(520.0, reprojFront * 0.32);
      if (relDiff0 < 0.85) {
        let prevUv = clamp(prevHistPx / max(vec2f(1.0), histDimsF), vec2f(0.5) / histDimsF, vec2f(1.0) - vec2f(0.5) / histDimsF);
        histSum = mzToPerceptual(textureSampleLevel(ucHistColorTex, ucClampLinear, prevUv, 0.0), expGain);
        countSum = hState0.g * UC_COUNT_NORM;
        directW = 1.0;
        wSum = 1.0;
        frontSum = hf0;
        frontW = 1.0;
        fastHistHit = true;
      }
    }
  }

  if (!fastHistHit) {
    let tapPos = prevHistPx - vec2f(0.5);
    let base = vec2i(floor(tapPos));
    let frac = fract(tapPos);
    for (var y = 0; y < 2; y++) {
      let byw = select(1.0 - frac.y, frac.y, y == 1);
      if (byw <= 1e-4) {
        continue;
      }
      for (var x = 0; x < 2; x++) {
        let bw = select(1.0 - frac.x, frac.x, x == 1) * byw;
        if (bw <= 1e-4) {
          continue;
        }
        let hc = clamp(base + vec2i(x, y), vec2i(0), histDims - vec2i(1));
        let hState = textureLoad(ucHistMetaTex, hc, 0).rg;
        if (hState.r < 0.25) {
          continue;
        }
        let hfRaw = textureLoad(ucHistFrontTex, hc, 0).r;
        let hf = select(-1.0, max(1.0, hfRaw - camAlongRay), hfRaw >= 0.0);
        let hcol = mzToPerceptual(textureLoad(ucHistColorTex, hc, 0), expGain);
        var depthCompat = 1.0;
        if (hf < 0.0) {
          let solidReject = smoothstep(0.45, 0.80, spatialEst.a);
          depthCompat = mix(1.0, 0.35, solidReject * depthRejectW);
        } else if (isPureSky) {
          let slowKeep = select(0.92, 0.18, hcol.a > 0.42 && mean.a < 0.03);
          depthCompat = mix(slowKeep, 0.0, depthRejectW);
        } else {
          let relDiff = abs(hf - reprojFront) / max(520.0, reprojFront * 0.32);
          let strictCompat = 1.0 - smoothstep(0.85, 2.5, relDiff);
          let relGuide = abs(hf - guideFront) / max(520.0, min(hf, guideFront) * 0.38);
          let fgStillNear = 1.0 - smoothstep(1.0, 2.8, relGuide);
          let slowCompat = max(strictCompat, mix(0.18, 0.94, fgStillNear));
          let effReject = depthRejectW * (1.0 - thinWispEarly * 0.65);
          depthCompat = mix(slowCompat, strictCompat, effReject);
          let staleCloudDamp = skyFadeW * smoothstep(0.18, 0.55, hcol.a) * depthRejectW;
          depthCompat *= (1.0 - staleCloudDamp * 0.85);
        }
        let qualityW = mix(select(0.65, 1.0, hState.r > 0.75), 1.0, thinWispEarly);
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
  }

  if (wSum <= 0.12) {
    return UcResolveOut(mzFromPerceptual(disoccEst, invExpGain), storeFront, freshState);
  }

  var histColor = histSum / wSum;
  let histCount = countSum / wSum;
  let histFront = select(storeFront, frontSum / frontW, frontW > 1e-4);

  let thinWisp = thinWispEarly;
  let movingRim = smoothstep(0.008, 0.12, maxC.a) * smoothstep(0.992, 0.48, minC.a);
  let noisyRim = max(thinWisp, movingRim * smoothstep(0.08, 0.45, edgeNoise));

  // Depth- & alpha-consistent smooth-flight rim stabilization:
  // When translating smoothly over a cloud-sea gap rim whose 3D reprojected history depth AND alpha agree
  // with the current frame (no disocclusion / no newly uncovered ocean), grant deep history retention just
  // like pure rotation (~10-14f instead of collapsing to 2.8f). Any real disocclusion drops trust to 0 immediately.
  let rawEstDeltaA = abs(histColor.a - spatialEst.a);
  let histFrontMatch = select(
    0.0,
    1.0 - smoothstep(0.18, 0.45, abs(histFront - reprojFront) / max(650.0, reprojFront)),
    histFront >= 0.0 && reprojFront >= 0.0
  );
  let smoothFlightTrust = smoothstep(0.60, 0.90, wSum) *
    histFrontMatch *
    (1.0 - smoothstep(0.14, 0.34, rawEstDeltaA)) *
    (1.0 - effJumpW) *
    (1.0 - skyFadeW * 0.65) *
    select(1.0, 0.0, paramMorph || isPureSky);
  let stabDrive = max(pureRotW, smoothFlightTrust * 0.88);
  let rimSmoothRotW = max(pureRotW * max(movingRim, thinWisp), max(movingRim, thinWisp) * smoothFlightTrust * 0.78);
  let rimRotW = max(pureRotW * noisyRim, noisyRim * smoothFlightTrust * 0.92);
  let effStabSpeedW = effSpeedW * (1.0 - stabDrive * 0.75);

  let lowStride = uc.phase.z > 2.5;
  let wideSigmaMult = select(3.2, 4.2, lowStride);
  let wideHist = vec4f(
    clamp(histColor.rgb, max(vec3f(0.0), mean.rgb - sigma.rgb * wideSigmaMult), mean.rgb + sigma.rgb * wideSigmaMult),
    clamp(histColor.a, clamp(mean.a - sigma.a * wideSigmaMult, 0.0, 1.0), clamp(mean.a + sigma.a * wideSigmaMult, 0.0, 1.0))
  );
  // On 4x4 grids (lowStride), a 3x3 gather spans 12x12 full-res pixels and shifts +/-2 px per frame with Bayer4;
  // relax AABB clamping so coarse 4x4 phase shifts never chop 4x4 notches out of converged full-res history!
  let lowStrideClampScale = select(1.0, 0.42, lowStride);
  let clampW = smoothstep(0.05, 0.60, effVelW) * (1.0 - rimSmoothRotW * 0.34 - rimRotW * 0.44) * lowStrideClampScale;
  var clampedHist = wideHist;
  if (clampW > 1e-4) {
    let wispGammaAdd = thinWisp * 0.95 + rimSmoothRotW * 0.55 + rimRotW * 1.00;
    let gammaRgb = mix(select(1.65, 2.35, lowStride), select(1.12, 1.65, lowStride), edgeNoise * (0.45 + 0.55 * effStabSpeedW)) + wispGammaAdd;
    let gammaAlpha = mix(select(1.60, 2.35, lowStride), select(1.05, 1.65, lowStride), edgeNoise * (0.45 + 0.55 * effStabSpeedW)) + wispGammaAdd;
    let rimBoxW = max(thinWisp, rimRotW);
    let loRgb = max(vec3f(0.0), max(minC.rgb * (1.0 - rimBoxW * 0.35), mean.rgb - sigma.rgb * gammaRgb));
    let hiRgb = min(maxC.rgb * (1.0 + rimBoxW * 0.15) + vec3f(rimBoxW * 0.03), mean.rgb + sigma.rgb * gammaRgb);
    let loA = clamp(max(minC.a * (1.0 - rimBoxW * 0.35), mean.a - sigma.a * gammaAlpha), 0.0, 1.0);
    let hiA = clamp(min(maxC.a + rimBoxW * 0.08, mean.a + sigma.a * gammaAlpha), 0.0, 1.0);
    // Clip chroma cleanly in YCoCg space to tighten sunset-orange vs blue-sky bounding boxes (~40% tighter).
    let yLo = ucRgbToYCoCg(min(loRgb, hiRgb));
    let yHi = ucRgbToYCoCg(max(loRgb, hiRgb));
    let yHist = ucRgbToYCoCg(histColor.rgb);
    let yMin = min(yLo, yHi);
    let yMax = max(yLo, yHi);
    let tightRgb = clamp(ucYCoCgToRgb(clamp(yHist, yMin, yMax)), min(loRgb, hiRgb), max(loRgb, hiRgb));
    let tightHist = vec4f(tightRgb, clamp(histColor.a, min(loA, hiA), max(loA, hiA)));
    clampedHist = mix(wideHist, tightHist, clampW);
  }

  let alphaDelta = abs(histColor.a - clampedHist.a);
  let estDeltaA = abs(clampedHist.a - spatialEst.a);
  let estDeltaL = length(clampedHist.rgb - spatialEst.rgb);
  let slowAccum = select(42.0, 48.0, lowStride);
  let fastAccum = select(12.0, 22.0, lowStride) + thinWisp * 6.0 + rimSmoothRotW * 4.0 + rimRotW * 6.5;
  let moveAccum = mix(slowAccum, fastAccum, effVelW);
  let fastMaxCount = mix(select(5.5, 11.0, lowStride), select(2.8, 7.0, lowStride), edgeNoise * 0.65) + thinWisp * 7.5 + rimSmoothRotW * 4.5 + rimRotW * 8.5;
  let maxStoredCount = mix(48.0, fastMaxCount, effVelW);

  let rimMask = max(movingRim, thinWisp);
  // Unified translucent-rim temporal step shared identically by ALL 4 pixels in each 2x2 quad:
  // prevents 25% isFresh pixels from stamping 1-pixel checkerboard frost speckles against 75% !isFresh neighbors
  // across high-variance cloud-sea gap rims while leaving solid cloud interiors (rimMask == 0) 100% crisp & untouched!
  // On 4x4 grids (lowStride), cap non-fresh coarse-grid overwrite aggressively so 15/16 pixels glide on smooth
  // full-res reprojected history instead of pulsing with 4x4 Bayer block wobble!
  let rimCatchup = max(0.0, alphaDelta - select(0.025, 0.095, lowStride)) * select(1.10, 0.58, lowStride) +
    max(0.0, estDeltaA - select(0.055, 0.13, lowStride)) * select(0.52, 0.24, lowStride) * effStabSpeedW +
    effJumpW * 0.28;
  let rimBaseStep = mix(select(0.11, 0.044, lowStride), select(0.075, 0.028, lowStride), max(smoothFlightTrust, pureRotW));
  let rimStepCap = select(
    mix(0.42, 0.24, max(rimRotW, thinWisp * 0.75)),
    mix(0.18, 0.095, max(rimRotW, thinWisp * 0.75)),
    lowStride
  );
  let unifiedRimStep = clamp(max(rimBaseStep, rimCatchup), select(0.065, 0.026, lowStride), rimStepCap);
  let unifiedRimW = rimMask * smoothstep(0.10, 0.55, effVelW);

  if (isFresh) {
    let lowHistW = 1.0 - smoothstep(1.0, 4.5, histCount);
    let strideBoost = select(0.0, 0.20, lowStride);
    let rimSigmaMult = mix(1.20, 0.58, rimMask);
    let rimClamped = clamp(
      centerP,
      max(vec4f(0.0), mean - sigma * rimSigmaMult),
      mean + sigma * rimSigmaMult
    );
    let spatialMix = clamp(
      edgeNoise * (0.62 + 0.18 * effStabSpeedW) + lowHistW * 0.48 + effJumpW * 0.22 + strideBoost + select(0.0, 0.12, paramMorph),
      0.0,
      0.90
    );
    let freshRaw = mix(centerP, rimClamped, clamp(max(effVelW + lowHistW * 0.60, rimMask * 0.94), 0.25, 1.0));
    let denoiseW = clamp(
      max(spatialMix * mix(0.28 + lowHistW * 0.72, 1.0, effVelW), rimMask * mix(0.82, 1.0, effVelW)),
      0.0,
      1.0
    );
    let cleanFresh = mix(freshRaw, spatialEst, denoiseW);
    let lumCatchup = select(0.0, max(0.0, estDeltaL - 0.035) * 0.52, paramMorph);
    let retain = clamp(
      1.0 - alphaDelta * mix(1.8, 0.80, max(thinWisp, rimRotW)) - estDeltaA * mix(0.65, 0.26, max(thinWisp, rimRotW)) * effStabSpeedW - lumCatchup * 0.7 - effJumpW * 0.45,
      0.22,
      1.0
    );
    let edgeCatchup = clamp(
      max((estDeltaA - 0.06) * mix(0.62, 0.22, max(thinWisp, rimRotW)) * effStabSpeedW, lumCatchup) + effJumpW * 0.30 * edgeNoise,
      0.0,
      0.52
    );
    let effAccum = min(max(histCount * retain, 1.0), moveAccum);
    let slowBlend = 1.0 / (effAccum + 1.0);
    let fastBlend = mix(1.0 / (fastAccum * retain + 1.0), 0.46, lowHistW * smoothstep(0.06, 0.30, max(alphaDelta, estDeltaA)));
    let baseBlend = mix(slowBlend, fastBlend, effVelW);
    let minBlend = mix(1.0 / 48.0, mix(0.06, 0.042, rimRotW), effVelW);
    let baseRimCap = select(
      0.62,
      mix(mix(0.32, 0.20, thinWisp), mix(0.58, 0.36, thinWisp), smoothstep(0.10, 0.35, max(alphaDelta, estDeltaA))),
      movingRim > 0.25 || thinWisp > 0.25
    );
    let smoothRotCap = mix(0.22, 0.38, smoothstep(0.12, 0.38, max(alphaDelta, estDeltaA)));
    let noisyRotCap = mix(0.13, 0.24, smoothstep(0.14, 0.42, max(alphaDelta, estDeltaA)));
    let rotRimCap = mix(smoothRotCap, noisyRotCap, rimRotW);
    let rimBlendCap = mix(baseRimCap, min(baseRimCap, rotRimCap), rimSmoothRotW);
    let rawEffBlend = clamp(max(baseBlend, edgeCatchup), minBlend, rimBlendCap);
    let effBlend = mix(rawEffBlend, unifiedRimStep, unifiedRimW);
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

  // Non-fresh pixels glide along exact reprojected history on solid cloud faces; on 4x4 grids (lowStride),
  // prefer C0-continuous `bilinEst` (falling back to `trimmedEst` ONLY on true 1-tap outliers) so piecewise-constant
  // 4x4 `centerLow` window shifts never stamp 4x4 stair-step ledges onto moving cloud silhouettes!
  let nonFreshEstHigh = mix(bilinEst, spatialEst, clamp(0.18 + edgeNoise * 0.72 + rimMask * 0.85, 0.0, 1.0));
  let nonFreshEstLow = mix(bilinEst, trimmedEst, clamp(outlierSpike * 0.85, 0.0, 0.85));
  let nonFreshEst = select(nonFreshEstHigh, nonFreshEstLow, lowStride);
  let clampPull = max(0.0, alphaDelta - select(0.03, 0.095, lowStride)) * select(1.45, 0.65, lowStride) * mix(0.35, 1.0, clampW);
  let contourPull = (max(0.0, estDeltaA - select(0.05, 0.13, lowStride)) * select(0.72, 0.28, lowStride) + max(0.0, estDeltaL - select(0.06, 0.13, lowStride)) * select(0.48, 0.20, lowStride)) * (0.35 + 0.65 * effStabSpeedW) * clampW;
  let zoomPull = effJumpW * (0.18 + 0.36 * edgeNoise);
  let rimSyncPull = movingRim * mix(select(0.08, 0.025, lowStride), select(0.26, 0.085, lowStride), effVelW) * (1.0 - max(thinWisp * 0.50, rimRotW * 0.80 + rimSmoothRotW * 0.38));
  let rotPullCap = mix(select(0.22, 0.09, lowStride), select(0.11, 0.055, lowStride), rimRotW);
  let maxPullCap = mix(mix(select(0.68, 0.24, lowStride), select(0.36, 0.13, lowStride), thinWisp), rotPullCap, rimSmoothRotW);
  let rawPull = clamp(
    max(max(clampPull, max(contourPull, zoomPull)), rimSyncPull) + edgeNoise * select(0.14, 0.04, lowStride) * effStabSpeedW * (1.0 - max(thinWisp * 0.55, stabDrive * 0.74)),
    0.0,
    maxPullCap
  );
  let nonFreshRimStep = select(unifiedRimStep, unifiedRimStep * 0.45, lowStride);
  let pull = mix(rawPull, nonFreshRimStep, unifiedRimW);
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
