// Scene HDR composite pass (outputs exposure-scaled linear HDR to rgba16float for physical optical Bloom & presentation):
//   - Standard atmosphere skyView + physically coupled solar/lunar disks & humid Mie aureole
//   - Curved WGS84 Earth surface with subtle topographic variation, live cloud ground shadow & sub-pixel horizon AA
//   - Distance-sorted high-altitude analytic cloud shells + premultiplied lower volumetric clouds + thin-cloud solar burn-through.

override UC_COMPOSITE_FAST_STARTUP: bool = false;

@group(2) @binding(0) var ucCloudLayerTex: texture_2d<f32>;
@group(2) @binding(1) var ucCloudFrontTex: texture_2d<f32>;
@group(2) @binding(2) var ucCloudMetaTex: texture_2d<f32>;
@group(2) @binding(4) var ucSkyShellBackTex: texture_2d<f32>;
@group(2) @binding(5) var ucSkyShellFrontTex: texture_2d<f32>;
@group(2) @binding(7) var ucEarthBaseMapTex: texture_2d<f32>;

struct UcSkyShellOut {
  @location(0) back: vec4f,
  @location(1) front: vec4f,
};

// Shared reduced-resolution curved-shell evaluator (slot 0 = CM, slot 1 = CH):
// partitions sorted crossings into premultiplied (rgb, trans) layers behind (back) and in front of (front)
// the lower volumetric cloud deck using a spatially continuous depth split so cloud edges never halo or mis-order.
fn ucEvalSkyShellPrepass(
  uv: vec2f,
  dir: vec3f,
  hitsGround: bool,
  groundT: f32,
  lowEnabled: bool,
  lowOpaque: bool,
  cldFront: f32,
  isLowTier: bool,
  skyL: vec3f
) -> UcSkyShellOut {
  let emptyHit = UcShellHit(vec3f(0.0), 0.0, -1.0);
  var hits = array<UcShellHit, 4>(emptyHit, emptyHit, emptyHit, emptyHit);
  let rawShellCount = u32(uc.highFlags.z + 0.5);
  for (var sh = 0u; sh < rawShellCount; sh++) {
    if (sh >= UC_SHELL_COUNT) {
      break;
    }
    let pair = ucShellEval(uc.shells[sh], uv, dir, hitsGround, groundT, lowOpaque, isLowTier, skyL);
    hits[sh * 2u] = pair.h0;
    hits[sh * 2u + 1u] = pair.h1;
  }

  for (var i = 0u; i < 3u; i++) {
    for (var j = i + 1u; j < 4u; j++) {
      if (hits[j].dist > hits[i].dist) {
        let tmp = hits[i];
        hits[i] = hits[j];
        hits[j] = tmp;
      }
    }
  }

  var splitDist = -1.0;
  if (uc.cameraUp.w >= uc.shell.y) {
    if (lowEnabled && cldFront >= 0.0) {
      splitDist = cldFront;
    } else {
      let midLowH = 0.5 * (uc.shell.x + uc.shell.y);
      let rMid = ucSphereRoots(dir, midLowH);
      splitDist = select(1.0e9, rMid.x, rMid.x > 0.0);
    }
  }

  var backRgb = vec3f(0.0);
  var backTrans = 1.0;
  var frontRgb = vec3f(0.0);
  var frontTrans = 1.0;
  for (var k = 0u; k < 4u; k++) {
    let h = hits[k];
    if (h.dist < 0.0 || h.alpha <= 0.000005) {
      continue;
    }
    let layerT = clamp(1.0 - h.alpha, 0.0, 1.0);
    if (splitDist >= 0.0 && h.dist < splitDist) {
      frontRgb = ucShellBlendOver(frontRgb, h);
      frontTrans *= layerT;
    } else {
      backRgb = ucShellBlendOver(backRgb, h);
      backTrans *= layerT;
    }
  }
  return UcSkyShellOut(vec4f(max(vec3f(0.0), backRgb), clamp(backTrans, 0.0, 1.0)), vec4f(max(vec3f(0.0), frontRgb), clamp(frontTrans, 0.0, 1.0)));
}

// Lab offscreen reduced-resolution mid/high curved-shell prepass (2x rgba16float MRT: back + front).
@fragment fn ucSkyShellFragmentMain(@location(0) uv: vec2f) -> UcSkyShellOut {
  let empty = UcSkyShellOut(vec4f(0.0, 0.0, 0.0, 1.0), vec4f(0.0, 0.0, 0.0, 1.0));
  if (uc.groundAlbedo.w < 0.5) {
    return empty;
  }
  let highActive = UC_ENABLE_HIGH && uc.highFlags.y > 0.5 && uc.highFlags.w > 0.5 && ucHighOrbitalFade() > 0.002;
  if (!highActive) {
    return empty;
  }
  let fullDims = vec2i(uc.viewport.xy);
  let cldDims = vec2i(textureDimensions(ucCloudLayerTex));
  let maxPx = fullDims - vec2i(1);
  let maxCldPx = cldDims - vec2i(1);
  let fullPos = uv * uc.viewport.xy;
  let isLowTier = uc.phase.z > 2.5 && uc.marchA.x < 56.0;
  let isMedTier = !isLowTier && uc.marchA.x < 76.0;
  let stride = select(3i, select(4i, 5i, isLowTier), isLowTier || isMedTier);
  let basePx = vec2i(floor(fullPos)) / stride * stride;
  let cldScale = vec2f(cldDims) / max(vec2f(1.0), uc.viewport.xy);
  let pxCenter = clamp(vec2i(fullPos * cldScale), vec2i(0), maxCldPx);

  let lowFlagOn = uc.highFlags.x > 0.5;
  let lowOrbFade = ucLowOrbitalFade();
  let lowEnabled = lowFlagOn && lowOrbFade > 0.002;

  var minLowA = 0.0;
  var centerLowA = 0.0;
  if (lowEnabled) {
    let p00 = clamp(vec2i(vec2f(basePx) * cldScale), vec2i(0), maxCldPx);
    let p10 = clamp(vec2i(vec2f(basePx + vec2i(stride - 1, 0)) * cldScale), vec2i(0), maxCldPx);
    let p01 = clamp(vec2i(vec2f(basePx + vec2i(0, stride - 1)) * cldScale), vec2i(0), maxCldPx);
    let p11 = clamp(vec2i(vec2f(basePx + vec2i(stride - 1, stride - 1)) * cldScale), vec2i(0), maxCldPx);
    let a00 = clamp(textureLoad(ucCloudLayerTex, p00, 0).a, 0.0, 1.0) * lowOrbFade;
    let a10 = clamp(textureLoad(ucCloudLayerTex, p10, 0).a, 0.0, 1.0) * lowOrbFade;
    let a01 = clamp(textureLoad(ucCloudLayerTex, p01, 0).a, 0.0, 1.0) * lowOrbFade;
    let a11 = clamp(textureLoad(ucCloudLayerTex, p11, 0).a, 0.0, 1.0) * lowOrbFade;
    minLowA = min(min(a00, a10), min(a01, a11));
    centerLowA = clamp(textureLoad(ucCloudLayerTex, pxCenter, 0).a, 0.0, 1.0) * lowOrbFade;
  }
  let minLowTrans = (1.0 - minLowA) * smoothstep(0.9992, 0.993, minLowA);
  let lowFullyOpaque = lowEnabled && minLowTrans <= 0.0002;
  let minShellBotH = min(
    select(1.0e9, uc.shells[0].geom.x - ucShellBandHalfThickM(uc.shells[0]), uc.shells[0].geom.w > 0.5 && uc.shells[0].geom.y > 0.002),
    select(1.0e9, uc.shells[1].geom.x - ucShellBandHalfThickM(uc.shells[1]), uc.shells[1].geom.w > 0.5 && uc.shells[1].geom.y > 0.002)
  );
  // Early-out whenever opaque low clouds sit strictly in front of ALL active mid/high curved shells!
  if (lowFullyOpaque && uc.cameraUp.w < minShellBotH) {
    return empty;
  }

  let ray = ucPixelRay(fullPos);
  let dir = ray.dirMapped;
  // Geometric early-out: downward-looking rays below all active mid/high curved cloud shells cannot intersect them.
  let rayUpDot = dot(dir, uc.cameraUp.xyz);
  if (rayUpDot < -0.025 && uc.cameraUp.w < minShellBotH) {
    return empty;
  }
  let gnd = ucSphereRoots(dir, 0.0);
  let hitsGround = gnd.x > 0.0;
  let groundT = select(2000000.0, gnd.x, hitsGround);

  var cldFront = -1.0;
  if (lowEnabled && centerLowA > 0.002) {
    cldFront = textureLoad(ucCloudFrontTex, pxCenter, 0).r;
  }
  let lowOpaque = lowEnabled && minLowTrans <= 0.002;
  let skyL = ucSampleSkyView(dir).rgb;
  return ucEvalSkyShellPrepass(uv, dir, hitsGround, groundT, lowEnabled, lowOpaque, cldFront, isLowTier, skyL);
}

// Zero-extra-fetch CAS-style perceptual luminance micro-contrast recovery for converged low-altitude clouds.
// Takes only 3 pre-reduced scalar neighbor luminance stats (lMean, lMinN, lMaxN) so callers never hold 4x vec4f live.
fn ucApplyCloudMicroContrast(
  baseP: vec4f,
  lMean: f32,
  lMinN: f32,
  lMaxN: f32,
  minA: f32,
  maxA: f32,
  strength: f32
) -> vec4f {
  let altMask = 1.0 - smoothstep(10000.0, 22000.0, uc.cameraUp.w);
  // Restrict micro-contrast strictly to opaque cloud faces (never touch translucent sky silhouettes where 2x2 Bayer grain lives).
  let aMask = smoothstep(0.55, 0.88, minA) * (1.0 - smoothstep(0.08, 0.22, maxA - minA));
  let effStrength = strength * uc.lowDetailCtrl.w * altMask * aMask;
  if (effStrength <= 0.005) {
    return baseP;
  }
  let l0 = mzLuma(baseP.rgb);
  // Bright sunlit white cumulus crowns sit around perceptual 0.68..0.90; only roll off in true solar glare (>0.94)
  // and deep storm/night shadows (<0.18).
  let toneMask = smoothstep(0.08, 0.24, l0) * (1.0 - smoothstep(0.93, 0.992, l0));
  if (toneMask <= 0.005) {
    return baseP;
  }
  let lSpanN = lMaxN - lMinN;
  // Reject isolated 1-px noise spikes whose overshoot exceeds neighbor gradient span.
  let excess = max(0.0, max(lMinN - l0, l0 - lMaxN));
  let noiseReject = 1.0 - smoothstep(0.010, 0.038, excess / (lSpanN + 0.018));
  let sharpDelta = clamp((l0 - lMean) * (0.76 * effStrength * toneMask * noiseReject), -0.12, 0.12);
  let envPad = 0.024 * clamp(uc.lowDetailCtrl.w, 0.0, 1.75);
  let lNew = clamp(l0 + sharpDelta, max(0.0, lMinN - envPad), min(0.996, lMaxN + envPad));
  let scale = lNew / max(1e-4, l0);
  return vec4f(baseP.rgb * scale, baseP.a);
}

// 4-tap depth-gated bilateral upsample for reduced-resolution L_A history (returns color + frontM).
struct UcBilateralCloudSample {
  color: vec4f,
  frontM: f32,
};

fn ucSampleHalfResCloudBilateral(fullPos: vec2f, opaqueDistM: f32, hasOpaque: bool) -> UcBilateralCloudSample {
  let cldDims = vec2i(textureDimensions(ucCloudLayerTex));
  let maxPx = cldDims - vec2i(1);
  let uv = fullPos / max(vec2f(1.0), uc.viewport.xy);
  let xy = uv * vec2f(cldDims) - vec2f(0.5);
  let base = vec2i(floor(xy));
  let f = fract(xy);
  // Check 4 cheap r32f front distances first and short-circuit clear-sky/ocean before touching rgba16f color texture!
  let p00 = clamp(base, vec2i(0), maxPx);
  let p10 = clamp(base + vec2i(1, 0), vec2i(0), maxPx);
  let p01 = clamp(base + vec2i(0, 1), vec2i(0), maxPx);
  let p11 = clamp(base + vec2i(1, 1), vec2i(0), maxPx);
  let z00 = textureLoad(ucCloudFrontTex, p00, 0).r;
  let z10 = textureLoad(ucCloudFrontTex, p10, 0).r;
  let z01 = textureLoad(ucCloudFrontTex, p01, 0).r;
  let z11 = textureLoad(ucCloudFrontTex, p11, 0).r;
  if (z00 < 0.0 && z10 < 0.0 && z01 < 0.0 && z11 < 0.0) {
    return UcBilateralCloudSample(vec4f(0.0), -1.0);
  }
  let pts = array<vec2i, 4>(p00, p10, p01, p11);
  let zs = array<f32, 4>(z00, z10, z01, z11);
  // Gentle edge-preserving S-curve on 0.5x Low-tier silhouettes tightens blurry "melted droplet" puffs with 0 extra fetches!
  let isHalfResEdge = (cldDims.x * 2 <= i32(uc.viewport.x) + 2) &&
    ((z00 < 0.0) || (z10 < 0.0) || (z01 < 0.0) || (z11 < 0.0));
  let sf = select(f, mix(f, smoothstep(vec2f(0.14), vec2f(0.86), f), 0.38), isHalfResEdge);
  let ws = array<f32, 4>(
    (1.0 - sf.x) * (1.0 - sf.y),
    sf.x * (1.0 - sf.y),
    (1.0 - sf.x) * sf.y,
    sf.x * sf.y
  );
  var sumC = vec4f(0.0);
  var sumFrontW = 0.0;
  var sumFrontZ = 0.0;
  let contactFeatherM = clamp(opaqueDistM * 0.065, 55.0, 220.0);
  let contactBackM = contactFeatherM * 0.35;
  for (var i = 0; i < 4; i++) {
    let z = zs[i];
    let w = ws[i];
    if (z >= 0.0) {
      // Continuous per-tap Reverse-Z contact weight inside the 2x2 bilinear blend:
      // strictly 0.000% bleed when cloud lies behind skyscrapers (z > opaqueDistM + contactBackM),
      // while cloud-mountain/tower wrapping glides smoothly at sub-pixel resolution with zero 2x2 staircase teeth.
      let tapVis = select(1.0, smoothstep(z - contactBackM, z + contactFeatherM, opaqueDistM), hasOpaque);
      if (tapVis > 0.001) {
        let c = textureLoad(ucCloudLayerTex, pts[i], 0);
        let effW = w * tapVis;
        sumC += c * effW;
        let fW = effW * clamp(c.a, 0.0, 1.0);
        sumFrontZ += z * fW;
        sumFrontW += fW;
      }
    }
  }
  let outFront = select(-1.0, sumFrontZ / max(1e-6, sumFrontW), sumFrontW > 1e-5);
  return UcBilateralCloudSample(sumC, outFront);
}

// Non-feedback, depth- & alpha-aware perceptual cross-bilateral outer-rim denoiser.
// Never mutates temporal history (zero blur accumulation across frames), strictly bypasses
// unbiased Teacher MC (uc.localEast.w > 0.5) and 1x1 reference (uc.phase.z <= 1.5), early-outs
// on clear sky & converged solid cloud interiors so crisp Nubis cauliflower relief stays intact.
fn ucLoadDenoisedCloud(px: vec2i) -> vec4f {
  let c0 = textureLoad(ucCloudLayerTex, px, 0);
  if (uc.localEast.w > 0.5 || uc.phase.z <= 1.5 || uc.groundAlbedo.w < 0.5 || uc.shells[0].reserved.z > 2.5) {
    return c0;
  }
  let maxPx = vec2i(textureDimensions(ucCloudLayerTex)) - vec2i(1);
  let cL = textureLoad(ucCloudLayerTex, clamp(px + vec2i(-1, 0), vec2i(0), maxPx), 0);
  let cR = textureLoad(ucCloudLayerTex, clamp(px + vec2i(1, 0), vec2i(0), maxPx), 0);
  let cU = textureLoad(ucCloudLayerTex, clamp(px + vec2i(0, -1), vec2i(0), maxPx), 0);
  let cD = textureLoad(ucCloudLayerTex, clamp(px + vec2i(0, 1), vec2i(0), maxPx), 0);

  let maxA = max(c0.a, max(max(cL.a, cR.a), max(cU.a, cD.a)));
  if (maxA <= 0.002) {
    return c0;
  }
  let minA = min(c0.a, min(min(cL.a, cR.a), min(cU.a, cD.a)));
  let rimW = smoothstep(0.002, 0.14, maxA) * smoothstep(0.996, 0.70, minA);

  let cldState = textureLoad(ucCloudMetaTex, px, 0).rg;
  let hasDirect = cldState.r > 0.75;
  let sampleCount = cldState.g * 64.0;
  let moved = uc.cameraDeltaLow.w > 0.5;
  let lowStride = uc.phase.z > 2.5;
  let isLowDenoise = lowStride && uc.marchA.x < 56.0;
  // Exact zero-extra-fetch bypass inside solid moving cloud interiors (mirrors ucLoadSceneDenoisedCloud):
  // skips 4x diagonal loads + ucCloudFrontTex + 8x exp() across ~80% of moving cloud-sea pixels!
  if (moved && minA >= 0.994 && rimW < 0.01) {
    return c0;
  }

  let expGain = max(1e-4, uc.mieExtinction.w * uc.ozoneExtinction.w);
  let invExpGain = 1.0 / expGain;
  let c0P = mzToPerceptual(c0, expGain);
  let cLP = mzToPerceptual(cL, expGain);
  let cRP = mzToPerceptual(cR, expGain);
  let cUP = mzToPerceptual(cU, expGain);
  let cDP = mzToPerceptual(cD, expGain);
  let crossMeanP = (cLP + cRP + cUP + cDP) * 0.25;
  let crossDev = length(c0P - crossMeanP);
  if (isLowDenoise) {
    let minNL = min(min(cLP, cRP), min(cUP, cDP));
    let maxNL = max(max(cLP, cRP), max(cUP, cDP));
    let baseLP = mix(c0P, clamp(c0P, minNL, maxNL), rimW * select(0.55, 0.92, moved));
    let deltaL = length(crossMeanP.rgb - baseLP.rgb) + abs(crossMeanP.a - baseLP.a) * 0.95;
    let simL = exp(-deltaL * deltaL * 3.2);
    let blendL = clamp(max(rimW * 0.84, smoothstep(0.012, 0.062, crossDev) * 0.56) * simL, 0.0, 0.82);
    var outL = mzFromPerceptual(mix(baseLP, crossMeanP, blendL), invExpGain);
    if (c0.a >= 0.9995 && minA >= 0.999) {
      outL.a = 1.0;
    }
    return outL;
  }

  let moveUnc = select(0.0, 1.0 - smoothstep(10.0, 32.0, sampleCount), moved);
  // Compare shadow-belly grain in gamma-lifted sqrt space so dark backlit linear ~0.05 clouds (sRGB ~0.26)
  // have matching perceptual sensitivity to bright crowns (Reinhard ucToPerceptual only compresses highlights!).
  let g0 = sqrt(max(c0P.rgb, vec3f(0.0)));
  let gCrossMean = sqrt(max(crossMeanP.rgb, vec3f(0.0)));
  let gammaCrossDev = length(g0 - gCrossMean);
  if (moveUnc < 0.05 && hasDirect && sampleCount >= 24.0 && rimW < 0.015 && crossDev < 0.055) {
    let sharpStrength = smoothstep(20.0, 36.0, sampleCount) * (1.0 - moveUnc) * select(1.0, 0.65, lowStride);
    let lL = mzLuma(cLP.rgb);
    let lR = mzLuma(cRP.rgb);
    let lU = mzLuma(cUP.rgb);
    let lD = mzLuma(cDP.rgb);
    let lMean = (lL + lR + lU + lD) * 0.25;
    let lMinN = min(min(lL, lR), min(lU, lD));
    let lMaxN = max(max(lL, lR), max(lU, lD));
    if (gammaCrossDev <= 0.014) {
      let sharpP = ucApplyCloudMicroContrast(c0P, lMean, lMinN, lMaxN, minA, maxA, sharpStrength);
      var sOut = mzFromPerceptual(sharpP, invExpGain);
      if (c0.a >= 0.9995 && minA >= 0.999) {
        sOut.a = 1.0;
      }
      return sOut;
    }
    // Zero-extra-fetch 5-tap gamma-aware cross-bilateral smoothing for faint residual shadow-cone grain on dark backlit bellies.
    let inv2Micro = 0.5 / (0.068 * 0.068);
    let dL = sqrt(max(cLP.rgb, vec3f(0.0))) - g0;
    let dR = sqrt(max(cRP.rgb, vec3f(0.0))) - g0;
    let dU = sqrt(max(cUP.rgb, vec3f(0.0))) - g0;
    let dD = sqrt(max(cDP.rgb, vec3f(0.0))) - g0;
    let wL = exp(-dot(dL, dL) * inv2Micro);
    let wR = exp(-dot(dR, dR) * inv2Micro);
    let wU = exp(-dot(dU, dU) * inv2Micro);
    let wD = exp(-dot(dD, dD) * inv2Micro);
    let wSum = wL + wR + wU + wD;
    if (wSum < 1.2) {
      let sharpP = ucApplyCloudMicroContrast(c0P, lMean, lMinN, lMaxN, minA, maxA, sharpStrength);
      var sOut = mzFromPerceptual(sharpP, invExpGain);
      if (c0.a >= 0.9995 && minA >= 0.999) {
        sOut.a = 1.0;
      }
      return sOut;
    }
    let microMean = (cLP * wL + cRP * wR + cUP * wU + cDP * wD) / wSum;
    let peakG = max(g0.r, max(g0.g, g0.b));
    let darkGain = mix(0.66, 0.06, smoothstep(0.70, 0.94, peakG));
    let mBlend = smoothstep(0.014, 0.052, gammaCrossDev) * darkGain * smoothstep(1.2, 3.0, wSum);
    let mBaseP = mix(c0P, microMean, mBlend);
    let mSharpP = ucApplyCloudMicroContrast(mBaseP, lMean, lMinN, lMaxN, minA, maxA, sharpStrength * (1.0 - mBlend * 0.85));
    var mOut = mzFromPerceptual(mSharpP, invExpGain);
    if (c0.a >= 0.9995 && minA >= 0.999) {
      mOut.a = 1.0;
    }
    return mOut;
  }

  let rawLowSpp = 1.0 - smoothstep(4.0, 44.0, sampleCount);
  let lowSpp = select(max(rawLowSpp, 0.78), rawLowSpp, hasDirect);
  let uncertainty = clamp(
    lowSpp * 0.74 + moveUnc * 0.58 + select(0.0, 0.30, lowStride),
    0.0,
    1.0
  );
  let sigmaRgb = mix(0.11, 0.34, uncertainty);
  let sigmaA = mix(0.16, 0.48, clamp(rimW * 0.58 + uncertainty * 0.68, 0.0, 1.0));
  let inv2Rgb = 0.5 / (sigmaRgb * sigmaRgb);
  let inv2A = 0.5 / (sigmaA * sigmaA);
  let skyEdgeW = mix(0.22, 0.68, rimW);
  let cf = textureLoad(ucCloudFrontTex, px, 0).r;

  var sum8 = vec4f(0.0);
  var w8 = 0.0;
  var rawSum8 = vec4f(0.0);
  var rawW8 = 0.0;
  var unwSum8 = vec4f(0.0);
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      if (dx == 0 && dy == 0) {
        continue;
      }
      let nc = clamp(px + vec2i(dx, dy), vec2i(0), maxPx);
      let spW = select(1.0, 2.0, dx == 0 || dy == 0);
      var nP: vec4f;
      if (dx == -1 && dy == 0) {
        nP = cLP;
      } else if (dx == 1 && dy == 0) {
        nP = cRP;
      } else if (dx == 0 && dy == -1) {
        nP = cUP;
      } else if (dx == 0 && dy == 1) {
        nP = cDP;
      } else {
        nP = mzToPerceptual(textureLoad(ucCloudLayerTex, nc, 0), expGain);
      }
      unwSum8 += nP * spW;
      let nf = textureLoad(ucCloudFrontTex, nc, 0).r;
      var dw = 1.0;
      if (cf >= 0.0 && nf >= 0.0) {
        let df = abs(nf - cf) / max(520.0, cf * 0.28);
        dw = exp(-df * df * 1.6);
      } else if ((cf >= 0.0) != (nf >= 0.0)) {
        // Allow empty sky to soften isolated 1-px bright fringe dots along translucent outer rims.
        dw = skyEdgeW;
      }
      let drgb = nP.rgb - c0P.rgb;
      let da = nP.a - c0P.a;
      let rw = exp(-dot(drgb, drgb) * inv2Rgb - da * da * inv2A);
      let tw = spW * dw * rw;
      sum8 += nP * tw;
      w8 += tw;
      let sw = spW * dw;
      rawSum8 += nP * sw;
      rawW8 += sw;
    }
  }
  let geoMean8 = unwSum8 * (1.0 / 12.0);
  // Real cloud edges always have >= 2 depth-compatible neighbors (rawW8 >= 4.0); rawW8 < 0.55 is exclusively
  // an isolated 1-pixel stochastic depth-miss pinhole (e.g. bright hero crown overlapping far dark deck).
  let pinholeW = 1.0 - smoothstep(0.05, 0.55, rawW8);
  if (rawW8 <= 1e-4) {
    let pinSpike = smoothstep(0.04, 0.16, length(c0P - geoMean8));
    var pinOut = mzFromPerceptual(mix(c0P, geoMean8, pinSpike * 0.90), invExpGain);
    if (c0.a >= 0.9995 && minA >= 0.999) {
      pinOut.a = 1.0;
    }
    return pinOut;
  }
  let mean8 = mix(rawSum8 / rawW8, geoMean8, pinholeW * 0.85);
  let spike = smoothstep(0.045, 0.22, length(c0P - mean8));
  let bilatEst = select(mean8, sum8 / max(1e-4, w8), w8 > 0.15);
  // Isolated salt-and-pepper outliers have tiny range weight against all 8 neighbors; steer them softly toward depth-weighted mean8.
  let nbEst = mix(bilatEst, mean8, spike * (0.45 + 0.35 * rimW));
  let cWeight = mix(
    2.6,
    0.65,
    clamp(spike * 0.80 + rimW * (0.35 + 0.45 * lowSpp) + moveUnc * 0.42, 0.0, 1.0)
  );
  let effW8 = max(max(w8, rawW8 * spike * 0.65), pinholeW * spike * 8.0);
  let filtP = (c0P * cWeight + nbEst * effW8) / max(1e-4, cWeight + effW8);

  let nearRimLift = select(0.0, 0.28 * rimW * (1.0 - smoothstep(250.0, 1800.0, cf)), cf > 0.0);
  let rimMoveFloor = select(0.0, 0.34, moved);
  let rimBlend = rimW * mix(0.46, 0.94, clamp(max(uncertainty, rimMoveFloor) + nearRimLift, 0.0, 1.0));
  let spikeBlend = spike * mix(0.55, 0.92, clamp(lowSpp * 0.62 + rimW * 0.48 + moveUnc * 0.55 + pinholeW * 0.8, 0.0, 1.0));
  let peakG = max(g0.r, max(g0.g, g0.b));
  let gMean8 = sqrt(max(mean8.rgb, vec3f(0.0)));
  let grainLap = smoothstep(0.010, 0.048, length(g0 - gMean8));
  let interiorSupport = smoothstep(3.0, 8.6, w8);
  let darkSmooth = mix(0.88, 0.12, smoothstep(0.74, 0.95, peakG));
  let grainBlend = grainLap * interiorSupport * max(uncertainty, 0.48 * (1.0 - smoothstep(20.0, 56.0, sampleCount))) * darkSmooth;
  var blend = clamp(max(max(rimBlend, spikeBlend), grainBlend), 0.0, 0.94);
  if (moveUnc < 0.05 && sampleCount >= 32.0 && rimW < 0.04 && pinholeW < 0.1) {
    blend = min(blend, mix(0.58, 0.22, smoothstep(0.58, 0.88, peakG)));
  }
  let targetP = select(filtP, mix(bilatEst, filtP, max(rimW, spike)), grainBlend > max(rimBlend, spikeBlend));
  var finalP = mix(c0P, targetP, blend);
  if (rimW > 0.01) {
    let minN4 = min(min(cLP, cRP), min(cUP, cDP));
    let maxN4 = max(max(cLP, cRP), max(cUP, cDP));
    let rimPad = vec4f(select(0.010, 0.002, moved));
    let clampedRimP = clamp(finalP, max(vec4f(0.0), minN4 - rimPad), maxN4 + rimPad);
    let rimClampW = rimW * select(0.72, 0.96, moved || !hasDirect || sampleCount < 28.0);
    finalP = mix(finalP, clampedRimP, rimClampW);
    if (moved) {
      let thinRimMove = rimW * (1.0 - smoothstep(0.48, 0.88, c0P.a));
      finalP = mix(finalP, geoMean8, thinRimMove * 0.60);
    }
  }
  if (moveUnc < 0.05 && sampleCount >= 24.0 && pinholeW < 0.1 && blend < 0.65) {
    let lL = mzLuma(cLP.rgb);
    let lR = mzLuma(cRP.rgb);
    let lU = mzLuma(cUP.rgb);
    let lD = mzLuma(cDP.rgb);
    let ridgeSharp = smoothstep(20.0, 36.0, sampleCount) * (1.0 - blend * 0.85) * (1.0 - rimW) * select(1.0, 0.65, lowStride);
    finalP = ucApplyCloudMicroContrast(
      finalP,
      (lL + lR + lU + lD) * 0.25,
      min(min(lL, lR), min(lU, lD)),
      max(max(lL, lR), max(lU, lD)),
      minA,
      maxA,
      ridgeSharp
    );
  }
  var outCld = mzFromPerceptual(finalP, invExpGain);
  if (c0.a >= 0.9995 && minA >= 0.999) {
    outCld.a = 1.0;
  }
  return outCld;
}

// Tone mapping & display presentation now execute in unifiedCloudBloom.wgsl (after 6-level physical optical PSF glare).

// Tidally locked near-side lunar maria (basalt basins) + bright anorthosite highlands + Tycho/Copernicus ejecta rays.
// Runs only on lunar disk pixels (<0.5% of frame), zero texture binding, infinite resolution at any telephoto zoom!
fn ucLunarSurfaceGeology(sph: vec3f, detailContrast: f32) -> vec2f {
  // Dual-scale domain warp breaks basin geometry into natural jagged basalt shorelines (no smooth circular blobs!).
  let warpA = mzFbm3(sph * 3.2 + vec3f(2.4, -1.7, 0.8));
  let warpB = mzFbm3(sph * 3.5 + vec3f(-3.1, 4.2, -1.5));
  let warpFineA = mzFbm3(sph * 9.5 + vec3f(7.2, 1.4, -4.6));
  let warpFineB = mzFbm3(sph * 9.8 + vec3f(-4.8, -6.3, 3.1));
  let pw = sph.xy + vec2f(warpA - 0.5, warpB - 0.5) * 0.34 + vec2f(warpFineA - 0.5, warpFineB - 0.5) * 0.11;

  // Iconic Earth-facing lunar maria coordinates (West=-X, North=+Y):
  //   Imbrium, Procellarum (north/south), Serenitatis, Tranquillitatis, Fecunditatis, Crisium, Nubium.
  var maria = 0.0;
  let b0 = length((pw - vec2f(-0.24, 0.34)) / vec2f(0.30, 0.26));
  let b1 = length((pw - vec2f(-0.56, 0.06)) / vec2f(0.28, 0.36));
  let b2 = length((pw - vec2f(-0.34, -0.18)) / vec2f(0.25, 0.21));
  let b3 = length((pw - vec2f(0.18, 0.36)) / vec2f(0.20, 0.19));
  let b4 = length((pw - vec2f(0.36, 0.05)) / vec2f(0.24, 0.22));
  let b5 = length((pw - vec2f(0.56, -0.12)) / vec2f(0.18, 0.20));
  let b6 = length((pw - vec2f(0.66, 0.24)) / vec2f(0.11, 0.10));
  let b7 = length((pw - vec2f(-0.15, -0.34)) / vec2f(0.22, 0.18));
  maria = max(maria, exp(-b0 * b0 * 1.75));
  maria = max(maria, exp(-b1 * b1 * 1.55) * 0.94);
  maria = max(maria, exp(-b2 * b2 * 1.85) * 0.84);
  maria = max(maria, exp(-b3 * b3 * 1.95) * 0.96);
  maria = max(maria, exp(-b4 * b4 * 1.80) * 0.96);
  maria = max(maria, exp(-b5 * b5 * 1.95) * 0.84);
  maria = max(maria, exp(-b6 * b6 * 2.25) * 0.90);
  maria = max(maria, exp(-b7 * b7 * 2.00) * 0.78);

  let shoreDetail = mzFbm3(sph * 8.4 + vec3f(6.1, -2.9, 4.3));
  let microBasin = mzFbm3(sph * 16.0 + vec3f(-2.5, 8.7, 1.3));
  let mariaMask = smoothstep(0.24, 0.70, maria + (shoreDetail - 0.5) * 0.42 + (microBasin - 0.5) * 0.18);

  // Multi-scale craters & bright anorthosite highland regolith mottling.
  let fineA = mzValueNoise3(sph * 22.0 + vec3f(-1.2, 3.8, 2.7));
  let fineB = mzValueNoise3(sph * 46.0 + vec3f(5.4, -4.1, 1.9));
  let craterRim = smoothstep(0.62, 0.88, fineA) * 0.18 - smoothstep(0.15, 0.35, fineA) * 0.14;
  let microRelief = (fineA * 0.55 + fineB * 0.45) - 0.5;

  // Bright southern Tycho crater & ray streaks + Copernicus & Kepler splashes.
  let dTycho = sph.xy - vec2f(0.11, -0.64);
  let rTycho = length(dTycho);
  let tychoAngle = atan2(dTycho.y, dTycho.x);
  let tychoRays = pow(0.5 + 0.5 * cos(tychoAngle * 7.0 + 0.8), 4.0) * exp(-rTycho * 3.1) * 0.24;
  let tychoCore = exp(-rTycho * rTycho * 260.0) * 0.34;
  let dCop = length(sph.xy - vec2f(-0.28, 0.13));
  let copCore = exp(-dCop * dCop * 170.0) * 0.28;

  let rawAlbedo = mix(1.06, 0.46, mariaMask) + craterRim + microRelief * 0.22 + tychoRays + tychoCore + copCore;
  let albedo = clamp(mix(0.96, rawAlbedo, detailContrast), 0.26, 1.30);
  return vec2f(albedo, microRelief * detailContrast);
}

// Smooth soft sun-ray cloud shadow on curved Earth using macro envelope + coarse shape (zero harsh specks).
fn ucGroundCloudShadow(gndPos: vec3f, gndUp: vec3f, lightDir: vec3f, viewDistM: f32) -> f32 {
  if (uc.groundAlbedo.w < 0.5 || uc.highFlags.x < 0.5 || uc.cloudShape.x <= 0.001 || uc.cloudShape.y <= 0.001) {
    return 1.0;
  }
  let mu = dot(gndUp, lightDir);
  if (mu <= 0.04) {
    return 1.0;
  }
  let invMu = 1.0 / max(0.22, mu);
  let hMid = mix(uc.shell.x, uc.shell.y, 0.24);
  let p0 = gndPos + lightDir * (hMid * invMu);
  let dh0 = ucHeightDelta(p0);
  let h0 = uc.cameraUp.w + dh0;
  let fp = max(240.0, viewDistM * uc.mapScale.w * 4.0);
  let p0Dist = length(p0);
  let n0 = ucUnitUpAt(p0);
  let sDelta0 = ucSurfaceDelta(p0, dh0);
  let w0 = ucSampleMacroWeather(sDelta0, n0, fp, p0Dist);
  // Smooth organic ground shadow under soaring hero VDB towers (zero hard circular disc!).
  let heroSoft = ucHeroEnvelopeActive(sDelta0, n0, h0, p0Dist);
  let effCov = clamp(max(w0.coverage, max(w0.subCov * 0.72, heroSoft * 0.72)), 0.0, 1.0);
  let effType = max(w0.cloudType, heroSoft * 0.85);
  let targetCov0 = ucLowTargetCoverage(n0);
  let fade = ucLowHorizonFade(sDelta0, targetCov0);
  let covShadow = smoothstep(0.08, 0.82, effCov) * (0.42 + 0.34 * effType);
  return mix(1.0, 1.0 - covShadow, fade * 0.72);
}

struct UcCompositeBase {
  uv: vec2f,
  dir: vec3f,
  skyRgb: vec3f,
  sceneL: vec3f,
  cldL: vec3f,
  cldA: f32,
  cldFront: f32,
  skyTrans: f32,
  lowVolW: f32,
  highVolW: f32,
  ovcSeal: f32,
  gndX: f32,
  hitsGround: bool,
  lowEnabled: bool,
  lowFullyOpaque: bool,
  highActive: bool,
  teacherMode: bool,
  hasSun: bool,
  sunDir: vec3f,
  nearSunCone: bool,
  sunConeFade: f32,
  sunCenterT: vec3f,
  sunLimbAng: f32,
  sunAngOut: f32,
  sunLowFactor: f32,
  boundaryHaze: f32,
  hasMoon: bool,
  moonDir: vec3f,
  cosM: f32,
  nearMoonCone: bool,
  moonCenterT: vec3f,
  moonLimbAng: f32,
  moonAngOut: f32,
  moonTintCol: vec3f,
  moonPhaseFlux: f32,
  moonNightVis: f32,
  moonBoundaryHaze: f32,
};

fn ucCompositeEvalBase(pos: vec4f) -> UcCompositeBase {
  let px = vec2i(pos.xy);
  let uv = pos.xy / uc.viewport.xy;
  let ray = ucPixelRay(pos.xy);
  let dir = ray.dirMapped;

  // Load native (un-attenuated) premultiplied lower volumetric cloud layer; same-medium handoff with the
  // 2D orbital shell is performed via complementary premultiplied interpolation mix(orbital, volume, volW).
  let lowFlagOn = uc.groundAlbedo.w > 0.5 && uc.highFlags.x > 0.5;
  let lowVolW = ucLowOrbitalFade();
  let highVolW = ucHighOrbitalFade();
  let lowEnabled = lowFlagOn && lowVolW > 0.002;
  let highActive = UC_ENABLE_HIGH && uc.groundAlbedo.w > 0.5 && uc.highFlags.y > 0.5 && uc.highFlags.w > 0.5 && highVolW > 0.002;
  let gnd = ucSphereRoots(dir, 0.0);
  let hitsGround = gnd.y > 0.0 && gnd.x >= 0.0;
  var cldL = vec3f(0.0);
  var cldA = 0.0;
  var cldFront = -1.0;
  if (lowEnabled) {
    let halfHist = i32(textureDimensions(ucCloudLayerTex).x) < i32(uc.viewport.x);
    if (halfHist) {
      let bi = ucSampleHalfResCloudBilateral(pos.xy, gnd.x, hitsGround);
      cldL = bi.color.rgb * uc.mieExtinction.w;
      cldA = clamp(bi.color.a, 0.0, 1.0);
      if (cldA > 0.002) {
        cldFront = bi.frontM;
      }
    } else {
      let cld = ucLoadDenoisedCloud(px);
      cldL = cld.rgb * uc.mieExtinction.w;
      cldA = clamp(cld.a, 0.0, 1.0);
      if (cldA > 0.002) {
        cldFront = textureLoad(ucCloudFrontTex, px, 0).r;
      }
    }
  }
  let diskSafety = smoothstep(0.9985, 0.985, cldA * lowVolW);
  let teacherMode = uc.localEast.w > 0.5;
  let skyTrans = (1.0 - cldA) * smoothstep(0.9992, 0.993, cldA);
  let lowFullyOpaque = lowEnabled && skyTrans <= 0.0002;

  // Background sky + physically coupled solar/lunar disks & atmospheric aureole.
  let skyTex = ucSampleSkyView(dir);
  var sceneL = skyTex.rgb;

  let hasSun = uc.sunDirLux.w > 0.0;
  let sunDir = uc.sunDirLux.xyz;
  let cosS = select(-1.0, dot(dir, sunDir), hasSun);
  let nearSunCone = !hitsGround && hasSun && cosS > 0.60;
  let sunConeFade = smoothstep(0.60, 0.78, cosS);
  var sunCenterT = vec3f(0.0);
  var sunLimbAng = 1.57;
  var sunAngOut = 1.57;
  var sunLowFactor = 0.0;
  var boundaryHaze = 0.0;

  let hasMoon = uc.moonDirLux.w > 0.0;
  let moonDir = uc.moonDirLux.xyz;
  let cosM = select(-1.0, dot(dir, moonDir), hasMoon);
  let nearMoonCone = !hitsGround && hasMoon && cosM > 0.65;
  let moonConeFade = smoothstep(0.65, 0.82, cosM);
  var moonCenterT = vec3f(0.0);
  var moonLimbAng = 1.57;
  var moonAngOut = 1.57;
  var moonTintCol = vec3f(1.0);
  var moonPhaseFlux = 1.0;
  var moonNightVis = 0.0;
  var moonAtmoScale = 1.0;
  var moonBoundaryHaze = 0.0;

  if (!hitsGround) {
    if (nearSunCone) {
      let hCamKm = max(0.0, uc.cameraUp.w * 0.001);
      let camUp = uc.cameraUp.xyz;
      let sunMu = dot(camUp, sunDir);
      let dirMu = dot(camUp, dir);
      let sunElevDeg = asin(clamp(sunMu, -1.0, 1.0)) * 57.2957795;
      sunLimbAng = acos(clamp(cosS, -1.0, 1.0));
      sunCenterT = ucSampleTransmittance(hCamKm, sunMu);
      let diskT = ucSampleTransmittance(hCamKm, dirMu);

      // Physical solar disk (true 0.2666 deg = 0.004653 rad radius) with low-horizon differential atmospheric refraction squash
      // and wavelength-dependent Eddington limb darkening (center hotter gold-white -> limb deeper amber-orange).
      let rawUpProj = camUp - sunDir * sunMu;
      let upProjLen = length(rawUpProj);
      let sunUpAxis = select(vec3f(1.0, 0.0, 0.0), rawUpProj / max(1e-5, upProjLen), upProjLen > 1e-4);
      let deltaVec = dir - sunDir * cosS;
      let dV = dot(deltaVec, sunUpAxis);
      let dH = sqrt(max(0.0, dot(deltaVec, deltaVec) - dV * dV));
      let refractSquash = 1.0 + 0.16 * exp(-max(0.0, sunElevDeg) * 0.45) * exp(-hCamKm * 0.125);
      let angEff = sqrt(dH * dH + (dV * refractSquash) * (dV * refractSquash));
      let sunAngScale = select(max(0.5, uc.sunOpticsA.x), 1.0, teacherMode);
      let sunRad = 0.004653 * sunAngScale;
      sunAngOut = max(0.0, angEff - sunRad * 0.85);
      let aaRad = max(0.00045, uc.mapScale.w * 0.85);
      let diskEdge = smoothstep(sunRad + aaRad, max(0.0, sunRad - aaRad), angEff);
      let rNorm = clamp(angEff / sunRad, 0.0, 1.0);
      let muLimb = sqrt(max(0.0, 1.0 - rNorm * rNorm));
      let limbDark = vec3f(1.0) - vec3f(0.45, 0.62, 0.82) * (1.0 - muLimb);
      let solidAngle = 6.794e-5;
      var diskRad = diskT * limbDark * uc.sunColor.rgb * (uc.sunDirLux.w / solidAngle) * diskEdge * diskSafety;

      // Time + climate + altitude coupled solar glare PSF (Spencer/Mie inverse-power falloff, zero artificial Gaussian fog ball!):
      //   - High altitude (> 6 km): dry stratosphere -> razor-tight crisp sun with minimal optical scatter;
      //   - Noon: crisp pure-white dry sun;
      //   - Low-sun humid low-LCL marine/stratocumulus air: luminous molten-gold fireball + soft amber-coral Mie aureole!
      if (!teacherMode && any(sunCenterT > vec3f(1e-5))) {
        let coronaScale = max(0.2, uc.sunOpticsA.y);
        let coronaInt = max(0.0, uc.sunOpticsA.z);
        let hazeBias = max(0.0, uc.sunOpticsB.x);
        let warmth = max(0.0, uc.sunOpticsB.y);
        let crimsonBoost = max(0.0, warmth - 1.0);

        sunLowFactor = (1.0 - smoothstep(1.0, 15.5, sunElevDeg)) * smoothstep(-1.0, 0.25, sunElevDeg);
        let atmoScale = exp(-hCamKm * (1.0 / 5.5));
        let altBoundary = exp(-hCamKm * (1.0 / 2.2));
        let lclMoist = 1.0 - smoothstep(650.0, 1450.0, uc.shell.x);
        let covMoist = select(0.16, clamp(uc.cloudShape.x, 0.0, 1.0), lowEnabled);
        let regimeMoist = select(0.14, clamp(uc.lowRegime.z * 1.15 + 0.14, 0.0, 1.0), lowEnabled);
        let climateRh = clamp(0.20 + 0.36 * lclMoist + 0.24 * covMoist + 0.26 * regimeMoist, 0.18, 1.0);
        boundaryHaze = altBoundary * clamp(climateRh * hazeBias, 0.0, 1.65);
        let warmEff = clamp(sunLowFactor * warmth, 0.0, 1.0);
        let hazeNorm = clamp(boundaryHaze, 0.0, 1.35);

        // Preserve high dynamic solar-disk energy with physically blue-depleted golden spectrum:
        // at low sun elevations avoid an isolated harsh white pinhole dot by capping disk peak near AgX's lemon-gold knee
        // and blending seamlessly into the flat-top Fraunhofer diffraction fireball lobe!
        if (diskEdge > 0.001) {
          let expGainS = max(1e-6, uc.ozoneExtinction.w);
          let dExp = diskRad * expGainS;
          let dLuma = max(1e-5, mzLuma(dExp));
          let targetPeak = mix(68.0, mix(14.0, 24.0, muLimb * muLimb), sunLowFactor);
          let compLuma = (dLuma * targetPeak) / (dLuma + targetPeak);
          let rawChrom = dExp * (compLuma / dLuma);
          // Deplete blue at low elevation so core rolls to luminous lemon-gold [248,255,185] instead of a tiny white dot.
          let limbWarmBase = mix(vec3f(1.18, 0.98, 0.010), vec3f(1.04, 1.06, 0.024), smoothstep(0.15, 0.90, muLimb));
          let limbWarm = limbWarmBase * vec3f(1.0 + 0.10 * crimsonBoost, 1.0 - 0.22 * crimsonBoost, 1.0);
          let goldDisk = rawChrom * mix(vec3f(1.0), limbWarm, warmEff);
          diskRad = goldDisk / expGainS;
        }

        let sunIrr = sunCenterT * uc.sunColor.rgb * uc.sunDirLux.w;
        // 0) Low-sun humid boundary-layer 1st-order Fraunhofer diffraction + overexposure fireball main lobe:
        //    strictly vanishes at noon (sunLowFactor -> 0) and high altitude (> 8 km, atmoScale & boundaryHaze -> 0),
        //    while in humid low sunset/sunrise it fills a lush, crisp-edged 1.5-2.5 deg pure-gold fireball behind clouds!
        let fbStrength = sunLowFactor * (0.34 + 0.66 * hazeNorm) * atmoScale * coronaInt;
        let fbRad = mix(0.0072, 0.0225, sunLowFactor * (0.40 + 0.60 * min(1.0, hazeNorm))) *
          mix(0.28, 1.0, atmoScale) * coronaScale * mix(1.0, sunAngScale, 0.55);
        let fbArg = angEff / max(1e-4, fbRad);
        let fireballLobe = exp(-pow(fbArg, 2.55));
        let fbWarm = mix(
          vec3f(1.06, 1.08, 0.014),
          vec3f(1.42, 0.78, 0.008),
          smoothstep(0.45, 1.15, fbArg)
        ) * vec3f(1.0 + 0.14 * crimsonBoost, 1.0 - 0.30 * crimsonBoost, 1.0);
        let fbColor = mix(vec3f(1.02, 0.96, 0.78), fbWarm, warmEff);
        let expGainF = max(1e-6, uc.ozoneExtinction.w);
        // Calibrated right at AgX's pure-yellow luminance ceiling (HDR ~8.5 -> agxY ~0.91) so the entire fireball glows
        // saturated molten gold [255,248,50] without blowing out to white or flooding the 6-level Bloom pyramid!
        let fireballRad = (fbColor * (fireballLobe * 8.5 * fbStrength)) / expGainF;

        // 1) Coarse-droplet / marine-aerosol intermediate diffraction aureole (1.0-3.2 deg):
        //    bridges the crisp golden fireball smoothly into fiery amber-tangerine corona!
        let coreScale = mix(0.0038, 0.025, sunLowFactor * (0.35 + 0.65 * min(1.0, hazeNorm))) *
          mix(0.32, 1.0, atmoScale) * coronaScale * mix(1.0, sunAngScale, 0.35);
        let corePow = mix(2.55, 2.32, sunLowFactor * (0.35 + 0.65 * min(1.0, hazeNorm)));
        let corePsf = 1.0 / pow(1.0 + sunAngOut / max(1e-4, coreScale), corePow);
        let coreAmp = mix(0.30, 4.80, sunLowFactor) * (0.10 + 0.90 * atmoScale) * (0.45 + 0.85 * hazeNorm) * coronaInt;
        let yellowToAmber = mix(vec3f(1.22, 1.06, 0.012), vec3f(1.52, 0.48, 0.025), smoothstep(0.008, 0.036, sunAngOut)) *
          vec3f(1.0 + 0.16 * crimsonBoost, 1.0 - 0.34 * crimsonBoost, 1.0);
        let coreTint = mix(vec3f(1.0), yellowToAmber, warmEff);

        // 2) Broad fine-aerosol Mie forward glow + stratospheric ozone Chappuis-band twilight (2.5-15 deg):
        //    green-depleted fiery tangerine transitioning into luminous coral-rose sunset sky!
        let mieScale = mix(0.048, 0.105, min(1.2, hazeNorm)) * mix(0.65, 1.25, clamp((coronaScale - 0.2) * 0.5, 0.0, 1.0));
        let mieArg = sunLimbAng / max(1e-4, mieScale);
        let miePsf = (1.0 / pow(1.0 + mieArg * mieArg, 1.28)) * sunConeFade;
        let mieAmp = 0.40 * sunLowFactor * (0.32 + 0.68 * hazeNorm) * atmoScale * coronaInt;
        let mieBase = mix(vec3f(1.52, 0.34, 0.10), vec3f(1.26, 0.24, 0.36), smoothstep(0.020, 0.15, sunLimbAng)) *
          vec3f(1.0 + 0.22 * crimsonBoost, 1.0 - 0.36 * crimsonBoost, 1.0 + 0.26 * crimsonBoost);
        let mieTint = mix(vec3f(1.02, 0.92, 0.82), mieBase, warmEff);

        sceneL += diskRad + fireballRad + sunIrr * (coreTint * (corePsf * coreAmp) + mieTint * (miePsf * mieAmp));
      } else {
        sceneL += diskRad;
      }
    }
    // Physically coupled lunar optics: 3D tidally-locked lunar maria & Lommel-Seeliger opposition reflection,
    // real astronomical or user-chosen lunar phase + blue Earthshine, horizon atmospheric refraction & harvest reddening,
    // and humid forward-diffraction Mie lunar corona.
    if (nearMoonCone) {
      let hCamKmM = max(0.0, uc.cameraUp.w * 0.001);
      let camUpM = uc.cameraUp.xyz;
      let moonMu = dot(camUpM, moonDir);
      let dirMuM = dot(camUpM, dir);
      let moonElevDeg = asin(clamp(moonMu, -1.0, 1.0)) * 57.2957795;
      let sunMuM = dot(camUpM, sunDir);
      let sunElevDegM = select(-35.0, asin(clamp(sunMuM, -1.0, 1.0)) * 57.2957795, hasSun);
      moonNightVis = 1.0 - smoothstep(-6.0, 2.0, sunElevDegM);
      moonLimbAng = acos(clamp(cosM, -1.0, 1.0));
      moonCenterT = ucSampleTransmittance(hCamKmM, moonMu);
      let diskTM = ucSampleTransmittance(hCamKmM, dirMuM);

      // Build stable tidally-locked tangent basis (moonRight, moonUp) aligned to local vertical.
      let rawUpM = camUpM - moonDir * moonMu;
      let upLenM = length(rawUpM);
      let moonUp = select(vec3f(1.0, 0.0, 0.0), rawUpM / max(1e-5, upLenM), upLenM > 1e-4);
      let moonRight = normalize(cross(moonDir, moonUp));
      let deltaM = dir - moonDir * cosM;
      let dVm = dot(deltaM, moonUp);
      let dHm = dot(deltaM, moonRight);

      let moonAngScale = select(max(0.5, uc.moonOpticsA.x), 1.0, teacherMode);
      let moonRad = 0.00452 * moonAngScale;
      let mRefract = 1.0 + 0.16 * exp(-max(0.0, moonElevDeg) * 0.45) * exp(-hCamKmM * 0.125);
      let angEffM = sqrt(dHm * dHm + (dVm * mRefract) * (dVm * mRefract));
      moonAngOut = max(0.0, angEffM - moonRad * 0.88);
      let aaRadM = max(0.00042, uc.mapScale.w * 0.85);
      let moonEdge = smoothstep(moonRad + aaRadM, max(0.0, moonRad - aaRadM), angEffM);

      // Determine sun illumination direction in lunar local tangent space (phaseDeg < 0 uses live ephemeris).
      let phaseOverride = uc.moonOpticsA.y;
      var sunOnMoon: vec3f;
      if (phaseOverride >= 0.0) {
        let phRad = phaseOverride * (UC_PI / 180.0);
        sunOnMoon = normalize(vec3f(sin(phRad), 0.18 * sin(phRad), -cos(phRad)));
      } else {
        let projSun = vec3f(dot(sunDir, moonRight), dot(sunDir, moonUp), -dot(sunDir, moonDir));
        sunOnMoon = select(vec3f(0.0, 0.0, 1.0), normalize(projSun), length(projSun) > 1e-4);
      }
      // Physical lunar phase flux ratio: 1.0 at full moon, tapering strictly to 0 at new moon (no bright corona around an unlit disk).
      let litFrac = clamp(0.5 + 0.5 * sunOnMoon.z, 0.0, 1.0);
      moonPhaseFlux = pow(litFrac, 1.25) * smoothstep(0.004, 0.04, litFrac);

      // Chromatic atmospheric & eclipse tint: 0 = pure atmospheric transmittance, >0 harvest gold -> blood eclipse copper, <0 cool silver.
      let tintW = uc.moonOpticsB.z;
      let coolAmt = clamp(-tintW, 0.0, 1.0);
      let warmAmt = clamp(tintW, 0.0, 1.0);
      let eclipseAmt = clamp((tintW - 0.55) / 0.85, 0.0, 1.0);
      let coolTint = mix(vec3f(1.0), vec3f(0.84, 0.94, 1.16), coolAmt);
      let harvestTint = mix(vec3f(1.0), vec3f(1.24, 0.86, 0.42), warmAmt);
      let eclipseTint = mix(vec3f(1.0), vec3f(1.52, 0.34, 0.14), eclipseAmt);
      moonTintCol = coolTint * harvestTint * eclipseTint;

      let expGainM = max(1e-6, uc.ozoneExtinction.w);
      let lowMoonFactor = (1.0 - smoothstep(1.5, 16.0, moonElevDeg)) * smoothstep(-1.0, 0.35, moonElevDeg);
      moonAtmoScale = exp(-hCamKmM * (1.0 / 5.5));
      let altBoundaryM = exp(-hCamKmM * (1.0 / 2.2));
      let lclMoistM = 1.0 - smoothstep(650.0, 1450.0, uc.shell.x);
      let covMoistM = select(0.18, clamp(uc.cloudShape.x, 0.0, 1.0), lowEnabled);
      let regimeMoistM = select(0.14, clamp(uc.lowRegime.z * 1.15 + 0.14, 0.0, 1.0), lowEnabled);
      let climateRhM = clamp(0.24 + 0.34 * lclMoistM + 0.22 * covMoistM + 0.22 * regimeMoistM, 0.20, 1.0);
      moonBoundaryHaze = altBoundaryM * climateRhM;

      // 1) Lunar disk body: 3D sphere + real near-side maria + Lommel-Seeliger flat-disk opposition surge + Earthshine.
      if (moonEdge > 0.001 && diskSafety > 0.0) {
        let uM = clamp(dHm / max(1e-5, moonRad), -1.0, 1.0);
        let vM = clamp((dVm * mRefract) / max(1e-5, moonRad), -1.0, 1.0);
        let r2M = min(1.0, uM * uM + vM * vM);
        let zM = sqrt(max(0.0, 1.0 - r2M));
        let sphM = vec3f(uM, vM, zM);

        let detailC = clamp(uc.moonOpticsA.z, 0.0, 1.5);
        let geo = ucLunarSurfaceGeology(sphM, detailC);
        let albedoM = geo.x;
        let microBump = geo.y;

        // Lommel-Seeliger porous regolith BRDF (flat-disk opposition surge at full moon -> zero plastic shading!).
        let ndlRaw = dot(sphM, sunOnMoon) + microBump * 0.16 * (1.0 - abs(dot(sphM, sunOnMoon)));
        let mu0 = max(0.0, ndlRaw);
        let muE = max(0.06, zM);
        let lommel = (mu0 / max(0.08, mu0 + muE)) * 2.0;
        let termSoft = smoothstep(-0.04, 0.11, ndlRaw);
        let litShade = lommel * termSoft;

        // Subtle blue-silver Earthshine on the unlit lunar nightside ("old moon in the new moon's arms").
        let darkSide = 1.0 - termSoft;
        let earthshine = vec3f(0.56, 0.72, 1.04) * (albedoM * darkSide * 0.085 * moonNightVis);

        // During total lunar eclipse (eclipseAmt > 0), Earth's umbral rim glows deeper copper at center & fiery red at rim.
        let umbraGrad = mix(vec3f(0.76, 0.24, 0.12), vec3f(1.25, 0.56, 0.24), pow(1.0 - zM, 1.35));
        let surfTone = mix(vec3f(1.02, 0.99, 0.94), umbraGrad, eclipseAmt);
        // Normalize atmospheric transmittance gently at high altitude while keeping natural orange reddening near horizon!
        let mDiskSpec = diskTM * moonTintCol * surfTone;

        // Preserve legible lunar maria detail at night (exposed HDR ~1.2..3.6 -> crisp craters + gentle 6-level Bloom!),
        // while keeping true physical radiance during daylight so daytime moons stay pale and ghost-like.
        let solidAngleM = 6.42e-5;
        let rawPhysMoon = diskTM * uc.moonColor.rgb * (uc.moonDirLux.w / solidAngleM) * albedoM * litShade;
        let nightDiskExp = (mDiskSpec * (albedoM * litShade * mix(3.45, 2.55, eclipseAmt)) + earthshine) * moonEdge * diskSafety;
        let dayDiskExp = (rawPhysMoon * expGainM) * moonEdge * diskSafety;
        let diskExp = mix(dayDiskExp, nightDiskExp, moonNightVis);
        sceneL += select(diskExp / expGainM, rawPhysMoon * moonEdge * diskSafety, teacherMode);
      }

      // 2) Humid forward-diffraction lunar corona (0.5-6 deg) and wide atmospheric aureole.
      if (!teacherMode && moonNightVis > 0.01 && any(moonCenterT > vec3f(1e-5))) {
        let mCoronaScale = max(0.2, uc.moonOpticsA.w);
        let mCoronaInt = max(0.0, uc.moonOpticsB.x);
        let sizeMatch = mix(1.0, moonAngScale, 0.45);

        // Broad luminous inner lunar corona (2-6 deg) + expansive night-sky atmospheric aureole (6-18 deg):
        // silver-blue high up -> warm amber-gold near horizon / deep copper during blood eclipse, while keeping disk maria crisp!
        let cScaleM = mix(0.024, 0.062, clamp(0.32 + 0.52 * moonBoundaryHaze + 0.34 * lowMoonFactor, 0.0, 1.0)) *
          mCoronaScale * sizeMatch * mix(0.35, 1.0, moonAtmoScale);
        let mInnerPsf = 1.0 / pow(1.0 + moonAngOut / max(1e-4, cScaleM), 2.05);
        // Subtle real 1st-order droplet diffraction chromatic ring (pale silver-cyan inner -> faint warm gold/rose outer rim).
        let diffRing = mix(vec3f(0.88, 0.95, 1.12), vec3f(1.14, 0.93, 0.82), smoothstep(0.022, 0.085, moonAngOut));
        let mWideScale = mix(0.11, 0.23, moonBoundaryHaze) * mix(0.72, 1.25, clamp(mCoronaScale * 0.5, 0.0, 1.0));
        let mWideArg = moonLimbAng / max(1e-4, mWideScale);
        let mWidePsf = (1.0 / pow(1.0 + mWideArg * mWideArg, 1.26)) * moonConeFade;

        let mNormT = moonCenterT / max(1e-4, max(moonCenterT.r, max(moonCenterT.g, moonCenterT.b)));
        let horizonColor = mix(mNormT, moonCenterT * 1.45, lowMoonFactor * 0.65);
        let coronaColor = horizonColor * moonTintCol;
        let mInnerAmp = 0.78 * (0.30 + 0.70 * moonBoundaryHaze) * (0.18 + 0.82 * moonAtmoScale) * mCoronaInt * moonPhaseFlux * moonNightVis;
        let mWideAmp = 0.19 * (0.28 + 0.72 * moonBoundaryHaze + 0.45 * lowMoonFactor) * moonAtmoScale * mCoronaInt * moonPhaseFlux * moonNightVis;
        let coronaExp = coronaColor * (diffRing * (mInnerPsf * mInnerAmp) + vec3f(0.86, 0.92, 1.08) * (mWidePsf * mWideAmp));
        sceneL += coronaExp / expGainM;
      }
    }
  } else if (!(lowFullyOpaque && lowVolW >= 0.998)) {
    let gDist = gnd.x;
    let gPos = dir * gDist;
    let gUp = ucUnitUpAt(gPos);
    let dhG = ucHeightDelta(gPos);
    let surfD = ucSurfaceDelta(gPos, dhG);
    // World-locked triplanar land variation using exact integer multiples of CPU Float64 weatherPhase (zero sliding/stretch).
    // On Low tier or distant ocean (> 38 km), sample dominant axis only (saves 4 full-res texture fetches/px!).
    let isLowTierGnd = uc.phase.z > 2.5 && uc.marchA.x < 56.0;
    let isHighTierGnd = uc.marchA.x >= 76.0;
    let earthDims = textureDimensions(ucEarthBaseMapTex, 0);
    let hasEarthMap = earthDims.x > 2u;
    var albedo = uc.groundAlbedo.rgb;
    var oceanMask = 0.0;
    var oceanMicroRough = 0.5;

    if (hasEarthMap) {
      // Real Esri World_Imagery WGS84 equirectangular basemap (RGB = sRGB imagery, A = exact ocean mask)
      // aligned to ucGlobalCloudTex geodetic latitude across all altitudes (0 m -> 9,999 km, zero scale switch!).
      let latE = ucGlobalGeodeticLat(gUp);
      let lonE = atan2(gUp.y, gUp.x);
      let uE = fract(lonE * (0.5 * UC_INV_PI) + 0.5);
      let vEBase = 0.5 - latE * UC_INV_PI;
      let gViewMuE = max(0.16, abs(dot(gUp, dir)));
      let gFootE = (gDist * uc.mapScale.w) / gViewMuE;
      let eMpt = (2.0 * UC_PI * uc.planet.x) / f32(earthDims.x);
      let eMaxLod = max(0.0, log2(f32(earthDims.x)) - 1.0);
      let eLod = clamp(log2(max(1.0, gFootE / max(1.0, eMpt))), 0.0, eMaxLod);
      let ePadV = min(0.45, (0.5 * exp2(eLod)) / max(1.0, f32(earthDims.y)));
      let earthSamp = textureSampleLevel(
        ucEarthBaseMapTex,
        ucRepeatLinear,
        vec2f(uE, clamp(vEBase, ePadV, 1.0 - ePadV)),
        eLod
      );
      oceanMask = clamp(earthSamp.a, 0.0, 1.0);
      // Convert Esri sRGB -> physical linear albedo with crisp deep-ocean sapphire clarity and vibrant land balance.
      let esriLin = pow(max(earthSamp.rgb, vec3f(0.0)), vec3f(2.2));
      let landBoost = esriLin * vec3f(1.12, 1.08, 1.02);
      let oceanBoost = max(esriLin * vec3f(0.72, 1.04, 1.38), vec3f(0.008, 0.026, 0.068));
      albedo = mix(landBoost, oceanBoost, oceanMask);
      if (!isLowTierGnd && gDist < 65000.0) {
        let gBase = uc.weatherPhase.xyz + surfD * uc.weatherPhase.w;
        let anG = abs(gUp);
        var domUv = gBase.xy;
        if (anG.x >= anG.y && anG.x >= anG.z) {
          domUv = gBase.yz;
        } else if (anG.y >= anG.z) {
          domUv = gBase.zx;
        }
        let microN = ucSampleTurbulence(domUv * 6.0, 1.0).rg;
        let closeFade = 1.0 - smoothstep(18000.0, 65000.0, gDist);
        let microMod = mix(1.0, mix(0.84, 1.16, microN.x * 0.62 + microN.y * 0.38), closeFade * mix(0.68, 0.45, oceanMask));
        albedo *= microMod;
        oceanMicroRough = mix(0.5, microN.x * 0.55 + microN.y * 0.45, closeFade);
      } else if (!isLowTierGnd && oceanMask > 0.02) {
        let waveUv = vec2f(uE * 64.0, vEBase * 32.0);
        oceanMicroRough = ucSampleTurbulence(waveUv, 1.5).r;
      }
    } else {
      let gw = mzTriplanarWeights(gUp);
      let gBase = uc.weatherPhase.xyz + surfD * uc.weatherPhase.w;
      var landNoise = vec2f(0.50, 0.50);
      if (!isLowTierGnd) {
        if (gDist > 38000.0) {
          var domUv = gBase.xy;
          if (gw.x >= gw.y && gw.x >= gw.z) {
            domUv = gBase.yz;
          } else if (gw.y >= gw.z) {
            domUv = gBase.zx;
          }
          let p0 = ucSampleTurbulence(domUv * 2.0, 1.0).r;
          let p1 = ucSampleTurbulence(domUv * 9.0 + vec2f(0.31, 0.67), 1.0).g;
          landNoise = vec2f(p0, p1);
        } else {
          landNoise = vec2f(0.0);
          if (gw.x > 0.04) {
            let p0 = ucSampleTurbulence(gBase.yz * 2.0, 1.0).r;
            let p1 = ucSampleTurbulence(gBase.yz * 9.0 + vec2f(0.31, 0.67), 1.0).g;
            landNoise += gw.x * vec2f(p0, p1);
          }
          if (gw.y > 0.04) {
            let p0 = ucSampleTurbulence(gBase.zx * 2.0, 1.0).r;
            let p1 = ucSampleTurbulence(gBase.zx * 9.0 + vec2f(0.31, 0.67), 1.0).g;
            landNoise += gw.y * vec2f(p0, p1);
          }
          if (gw.z > 0.04) {
            let p0 = ucSampleTurbulence(gBase.xy * 2.0, 1.0).r;
            let p1 = ucSampleTurbulence(gBase.xy * 9.0 + vec2f(0.31, 0.67), 1.0).g;
            landNoise += gw.z * vec2f(p0, p1);
          }
        }
      }
      let landMix = clamp(landNoise.x * 0.62 + landNoise.y * 0.38, 0.0, 1.0);
      let landTint = mix(vec3f(0.62, 0.78, 0.56), vec3f(1.18, 1.08, 0.82), landMix);
      albedo = uc.groundAlbedo.rgb * landTint;
      let orbGroundW = smoothstep(12000.0, 28000.0, max(0.0, uc.cameraUp.w));
      if (orbGroundW > 0.005) {
        let lonU = atan2(gUp.y, gUp.x) * (1.0 / (2.0 * UC_PI)) + 0.5;
        let latV = asin(clamp(gUp.z, -1.0, 1.0)) * (1.0 / UC_PI) + 0.5;
        let sphUv = vec2f(lonU * 2.0, latV);
        let tWarp = ucSampleTurbulence(sphUv * 1.35 + vec2f(0.17, 0.41), 1.0).rg - vec2f(0.5);
        let tMain = ucSampleTurbulence(sphUv * 1.85 + tWarp * 0.14 + vec2f(0.31, 0.19), 0.5).rg;
        let detailC = ucSampleTurbulence(sphUv * 6.5 + vec2f(0.63, 0.27), 0.5).r;
        let fineC = ucSampleTurbulence(sphUv * 24.0 + vec2f(0.11, 0.73), 0.5).r;
        let elev = tMain.r * 0.60 + tMain.g * 0.18 + detailC * 0.14 + fineC * 0.08;
        let isLand = smoothstep(0.545, 0.578, elev);
        let shelf = smoothstep(0.475, 0.555, elev) * (1.0 - isLand);
        let absLatG = abs(gUp.z);
        let deepOcean = mix(vec3f(0.010, 0.032, 0.082), vec3f(0.014, 0.038, 0.072), smoothstep(0.55, 0.92, absLatG));
        let oceanCol = mix(deepOcean, vec3f(0.024, 0.095, 0.145), shelf * 0.72);
        let arid = exp(-pow((absLatG - 0.42) / 0.16, 2.0)) * smoothstep(0.30, 0.72, detailC * 0.7 + fineC * 0.3);
        let vegCol = mix(vec3f(0.034, 0.076, 0.034), vec3f(0.072, 0.088, 0.048), smoothstep(0.18, 0.65, absLatG)) *
          mix(0.84, 1.16, fineC);
        let landCol = mix(vegCol, vec3f(0.24, 0.19, 0.13) * mix(0.88, 1.12, fineC), arid * 0.82);
        let planetAlbedo = mix(oceanCol, landCol, isLand);
        albedo = mix(albedo, planetAlbedo, orbGroundW);
        oceanMask = (1.0 - isLand) * orbGroundW;
        oceanMicroRough = detailC * 0.55 + fineC * 0.45;
      }
    }

    var gndIrr = vec3f(0.0);
    var sunSpecL = vec3f(0.0);
    if (uc.sunDirLux.w > 0.0) {
      let sDirG = uc.sunDirLux.xyz;
      let muS = dot(gUp, sDirG);
      let gTargetCov = select(ucLowTargetCoverage(gUp), uc.cloudShape.x, UC_COMPOSITE_FAST_STARTUP);
      // Skip expensive full-res macro-weather ground shadow on Low tier, fast startup prepass, distant hazy ocean (> 62 km), or when toggled off in audit mode.
      let groundShadowOn = !UC_COMPOSITE_FAST_STARTUP && uc.shells[0].reserved.w < 0.5;
      let maxLowShDist = select(62000.0, 0.0, isLowTierGnd || !groundShadowOn);
      var lowSh = 1.0;
      if (!UC_COMPOSITE_FAST_STARTUP && maxLowShDist > 0.0 && muS > 0.015 && gDist < maxLowShDist) {
        let lowShDistFade = 1.0 - smoothstep(maxLowShDist * 0.60, maxLowShDist, gDist);
        lowSh = mix(1.0, ucGroundCloudShadow(gPos, gUp, sDirG, gDist), lowShDistFade);
      }
      var highSh = 1.0;
      // Restrict full-res 2-shell Voronoi high-cloud ground shadow to low-altitude High tier (< 3.2 km, < 24 km range)
      // where subtle cirrus shadows on nearby terrain/water are visually distinguishable above atmospheric haze.
      if (!UC_COMPOSITE_FAST_STARTUP && groundShadowOn && isHighTierGnd && uc.cameraUp.w < 3200.0 && uc.highFlags.y > 0.5 && uc.highFlags.w > 0.5 && muS > 0.025 && gDist < 24000.0) {
        let farFadeH = (1.0 - smoothstep(12000.0, 24000.0, gDist)) * ucLowHorizonFade(surfD, gTargetCov);
        if (farFadeH > 0.01) {
          highSh = mix(1.0, ucHighSunTransmittance(gPos, 0.0, gUp, sDirG), farFadeH);
        }
      }
      var globalSh = 1.0;
      let orbShW = select(smoothstep(22000.0, 68000.0, max(0.0, uc.cameraUp.w)) * uc.globalCloud.x * uc.globalCloud.y, 0.0, UC_COMPOSITE_FAST_STARTUP);
      if (!UC_COMPOSITE_FAST_STARTUP && groundShadowOn && orbShW > 0.005 && muS > 0.015 && (lowEnabled || uc.highFlags.y > 0.5)) {
        let tanG = (sDirG - gUp * muS) / max(1e-4, length(sDirG - gUp * muS));
        let shLod = max(0.0, ucGlobalSatelliteLod(max(gDist * uc.mapScale.w, 1600.0)) - 1.05);
        // Single merged global-state shadow lookup covering both low and upper decks (crisp 450 km stereo float!).
        let shiftAvg = min(56000.0, 6800.0 / max(0.16, muS)) / uc.planet.x;
        let stG = ucSampleGlobalState(normalize(gUp + tanG * shiftAvg), shLod);
        var occ = select(0.0, smoothstep(0.06, 0.56, stG.r) * 0.90, lowEnabled);
        if (uc.highFlags.y > 0.5) {
          occ = 1.0 - (1.0 - occ) * (1.0 - smoothstep(0.08, 0.66, stG.g * 0.90 + stG.b * 0.56) * 0.62);
        }
        globalSh = mix(1.0, 1.0 - occ, orbShW);
      }
      let sh = lowSh * highSh * globalSh;
      let gSunT = ucSampleTransmittance(0.0, muS) * max(0.0, muS) * sh;
      let skyShFloor = mix(0.62, 0.22, orbShW);
      gndIrr += (gSunT + ucSampleSkyIrradiance(0.0, muS) * mix(skyShFloor, 1.0, sh)) * uc.sunColor.rgb * uc.sunDirLux.w;
      if (oceanMask > 0.01 && muS > 0.02) {
        let halfV = normalize(sDirG - dir);
        let ndh = max(0.0, dot(gUp, halfV));
        let ndv = max(0.0, dot(gUp, -dir));
        let fresnel = 0.16 + 0.84 * pow(1.0 - ndv, 4.2);
        // Tight high-order Cox-Munk ocean sun glint (eliminates fuzzy grey orbital disc; stays strictly on Esri oceans).
        let orbTight = smoothstep(32000.0, 220000.0, max(0.0, uc.cameraUp.w));
        let waveMod = 0.55 + 0.90 * oceanMicroRough;
        let specNear = pow(ndh, 1600.0) * 0.82 + pow(ndh, 520.0) * 0.015;
        let specOrb = pow(ndh, 3600.0) * 0.68 + pow(ndh, 1100.0) * 0.006;
        let spec = mix(specNear, specOrb, orbTight) * waveMod * fresnel * (sh * sh) * oceanMask;
        let sunTGlint = mix(gSunT, vec3f(dot(gSunT, vec3f(0.2126, 0.7152, 0.0722))) * vec3f(0.99, 1.0, 1.04), 0.48);
        sunSpecL = sunTGlint * uc.sunColor.rgb * uc.sunDirLux.w * spec;
      }
    }
    if (uc.moonDirLux.w > 0.0) {
      let muM = dot(gUp, uc.moonDirLux.xyz);
      gndIrr += (ucSampleTransmittance(0.0, muM) * max(0.0, muM) +
                 ucSampleSkyIrradiance(0.0, muM)) * uc.moonColor.rgb * uc.moonDirLux.w;
    }
    let gndRad = albedo * gndIrr * UC_INV_PI + sunSpecL;
    let air = ucSampleAerialPerspective(uv, dir, gDist);
    let gndNear = gndRad * air.transmittance + air.inScatter;
    // Beyond the 96 km aerial-perspective LUT (stratosphere & orbit), blend to full-column Rayleigh/Mie transmittance + skyView path scatter.
    let hCam = max(0.0, uc.cameraUp.w);
    let orbAtmW = smoothstep(35000.0, 115000.0, hCam);
    var gndFinal = gndNear;
    if (orbAtmW > 0.001) {
      let gViewMu = abs(dot(gUp, dir));
      let tGndTop = ucSampleTransmittance(0.0, gViewMu);
      let atmSpanM = uc.planet.y - uc.planet.x;
      var tGndView = tGndTop;
      if (hCam < atmSpanM) {
        tGndView = min(vec3f(1.0), tGndTop / max(vec3f(0.08), ucSampleTransmittance(hCam * 0.001, gViewMu)));
      }
      let gndOrb = gndRad * tGndView + skyTex.rgb;
      gndFinal = mix(gndNear, gndOrb, orbAtmW);
    }
    // Analytic sub-pixel horizon coverage AA (1.5 px across the curved Earth limb):
    // eliminates the 1-px hard boolean silhouette staircase and low-res 64^2 aerial-LUT dip on the central horizon arc.
    let rCam = uc.planet.x + hCam;
    let horizMu = -sqrt(max(0.0, hCam * (2.0 * uc.planet.x + hCam))) / rCam;
    let horizPx = (horizMu - dot(dir, uc.cameraUp.xyz)) / max(1e-6, uc.mapScale.w);
    let gndCov = smoothstep(0.0, 1.55, horizPx);
    sceneL = mix(skyTex.rgb, gndFinal, gndCov);
  }

  // Seal the extreme grazing horizon band (0..5 deg) under closed overcast decks (coverage >= 0.78)
  // so distant low-cloud ray truncation never cracks open a glowing sunlit/moonlit slit along the horizon.
  var ovcSeal = 0.0;
  if (lowEnabled && !hitsGround && !teacherMode && uc.globalCloud.z < 0.5) {
    let baseLowCov = select(uc.cloudShape.x, uc.cloudExtra.z, uc.cloudExtra.z >= 0.0);
    let hCamS = max(0.0, uc.cameraUp.w);
    if (baseLowCov > 0.78 && hCamS < uc.shell.y) {
      let rCamS = uc.planet.x + hCamS;
      let horizMuS = -sqrt(max(0.0, hCamS * (2.0 * uc.planet.x + hCamS))) / rCamS;
      let elevAbove = dot(dir, uc.cameraUp.xyz) - horizMuS;
      let closeW = smoothstep(0.78, 0.93, baseLowCov);
      let altW = 1.0 - smoothstep(uc.shell.x, uc.shell.y, hCamS);
      let bandW = 1.0 - smoothstep(0.036, 0.118, max(0.0, elevAbove));
      ovcSeal = closeW * altW * bandW;
      if (ovcSeal > 0.001) {
        let hKmS = max(0.15, hCamS * 0.001);
        var ovcL = vec3f(0.0);
        if (hasSun) {
          let sMuZ = dot(uc.cameraUp.xyz, sunDir);
          let sIrr = ucSampleSkyIrradiance(hKmS, sMuZ) * uc.sunColor.rgb * uc.sunDirLux.w;
          let softFwd = 1.0 + pow(max(0.0, cosS), 2.5) * 0.20;
          ovcL += sIrr * vec3f(0.068, 0.066, 0.070) * softFwd;
        }
        if (hasMoon) {
          let mMuZ = dot(uc.cameraUp.xyz, moonDir);
          let mIrr = ucSampleSkyIrradiance(hKmS, mMuZ) * uc.moonColor.rgb * uc.moonDirLux.w;
          ovcL += mIrr * vec3f(0.095, 0.105, 0.125);
        }
        let ovcGrad = mix(0.86, 1.05, smoothstep(0.0, 0.068, max(0.0, elevAbove)));
        sceneL = mix(sceneL, ovcL * ovcGrad, ovcSeal);
        sunCenterT *= (1.0 - ovcSeal);
        moonCenterT *= (1.0 - ovcSeal);
      }
    }
  }

  // Smoothly close the final ~1.5 FP16 ULPs below alpha=1.0 (tau >= 7) — skyTrans & lowFullyOpaque computed above
  // so completely cloud-occluded pixels bypass ground triplanar/shadow/FBM work.

  return UcCompositeBase(
    uv,
    dir,
    skyTex.rgb,
    sceneL,
    cldL,
    cldA,
    cldFront,
    skyTrans,
    lowVolW,
    highVolW,
    ovcSeal,
    gnd.x,
    hitsGround,
    lowEnabled,
    lowFullyOpaque,
    highActive,
    teacherMode,
    hasSun,
    sunDir,
    nearSunCone,
    sunConeFade,
    sunCenterT,
    sunLimbAng,
    sunAngOut,
    sunLowFactor,
    boundaryHaze,
    hasMoon,
    moonDir,
    cosM,
    nearMoonCone,
    moonCenterT,
    moonLimbAng,
    moonAngOut,
    moonTintCol,
    moonPhaseFlux,
    moonNightVis,
    moonBoundaryHaze
  );
}

fn ucAuditHeatRamp(vIn: f32) -> vec3f {
  let v = clamp(vIn, 0.0, 1.0);
  if (v < 0.25) {
    return mix(vec3f(0.03, 0.07, 0.24), vec3f(0.0, 0.58, 0.92), v * 4.0);
  }
  if (v < 0.50) {
    return mix(vec3f(0.0, 0.58, 0.92), vec3f(0.10, 0.86, 0.36), (v - 0.25) * 4.0);
  }
  if (v < 0.75) {
    return mix(vec3f(0.10, 0.86, 0.36), vec3f(0.98, 0.86, 0.08), (v - 0.50) * 4.0);
  }
  return mix(vec3f(0.98, 0.86, 0.08), vec3f(0.96, 0.12, 0.06), (v - 0.75) * 4.0);
}

fn ucCompositeFinish(b: UcCompositeBase, hdrIn: vec3f, totalCloudTrans: f32) -> vec4f {
  var hdr = hdrIn;
  if (uc.shells[0].reserved.z > 0.5) {
    let exposedAudit = clamp(hdr * uc.ozoneExtinction.w, vec3f(0.0), vec3f(60000.0));
    return vec4f(exposedAudit, 1.0);
  }
  // Physical forward Mie burn-through & golden/silver lining when translucent low/high cloud veils cross in front of the sun:
  // peaks on thin-to-mid translucent wisps (tau ~ 0.4-1.5) and drops sharply to 0 on both clear sky & opaque cloud cores!
  if (b.nearSunCone && !b.teacherMode && any(b.sunCenterT > vec3f(1e-5))) {
    let totalAlpha = clamp(1.0 - totalCloudTrans, 0.0, 1.0);
    if (totalAlpha > 0.01 && totalCloudTrans > 0.005) {
      let thinEnv = totalAlpha * pow(totalCloudTrans, 1.02);
      let burnScale = mix(0.012, 0.034, b.sunLowFactor) * max(0.35, uc.sunOpticsA.y);
      let burnCore = 1.0 / pow(1.0 + b.sunAngOut / burnScale, 2.30);
      let haloArg = b.sunLimbAng / (mix(0.048, 0.115, b.sunLowFactor) * mix(0.70, 1.25, clamp(uc.sunOpticsA.y * 0.5, 0.0, 1.0)));
      let burnHalo = (1.0 / pow(1.0 + haloArg * haloArg, 1.28)) * b.sunConeFade;
      let warmthC = max(0.0, uc.sunOpticsB.y);
      let warmEffC = clamp(b.sunLowFactor * warmthC, 0.0, 1.0);
      let crimsonC = max(0.0, warmthC - 1.0);
      let coreTint = mix(
        vec3f(1.0),
        mix(vec3f(1.18, 1.10, 0.02), vec3f(1.46, 0.50, 0.03), smoothstep(0.006, 0.034, b.sunAngOut)) *
          vec3f(1.0 + 0.14 * crimsonC, 1.0 - 0.28 * crimsonC, 1.0),
        warmEffC
      );
      let haloTint = mix(
        vec3f(0.98, 1.0, 1.04),
        vec3f(1.46, 0.34, 0.18) * vec3f(1.0 + 0.18 * crimsonC, 1.0 - 0.30 * crimsonC, 1.0 + 0.20 * crimsonC),
        warmEffC
      );
      let sunIrrC = b.sunCenterT * uc.sunColor.rgb * uc.sunDirLux.w;
      let burnGain = (1.00 + 0.75 * min(1.35, b.boundaryHaze)) * mix(0.35, 1.0, clamp(uc.sunOpticsA.z, 0.0, 1.8));
      hdr += sunIrrC * thinEnv * burnGain * (
        coreTint * (burnCore * mix(0.85, 6.80, b.sunLowFactor)) +
        haloTint * (burnHalo * mix(0.07, 0.68, b.sunLowFactor))
      );
    }
  }

  if (b.nearMoonCone && !b.teacherMode && b.moonNightVis > 0.01 && any(b.moonCenterT > vec3f(1e-5))) {
    // Physical backlit lunar silver-lining strictly near the forward diffraction cone (prevents uniform outlining of distant clouds).
    let totalAlphaM = clamp(1.0 - totalCloudTrans, 0.0, 1.0);
    let moonBurnGate = smoothstep(0.86, 0.96, b.cosM);
    if (moonBurnGate > 0.001 && totalAlphaM > 0.01 && totalCloudTrans > 0.005) {
      let thinEnvM = totalAlphaM * pow(totalCloudTrans, 1.02);
      let mBurnScale = 0.028 * max(0.30, uc.moonOpticsA.w) * mix(1.0, max(0.5, uc.moonOpticsA.x), 0.45);
      let mBurnCore = 1.0 / pow(1.0 + b.moonAngOut / max(1e-4, mBurnScale), 2.75);
      let mHaloArg = b.moonLimbAng / (0.078 * mix(0.7, 1.25, clamp(uc.moonOpticsA.w * 0.5, 0.0, 1.0)));
      let mBurnHalo = (1.0 / pow(1.0 + mHaloArg * mHaloArg, 1.45)) * moonBurnGate;
      let mNormTM = b.moonCenterT / max(1e-4, max(b.moonCenterT.r, max(b.moonCenterT.g, b.moonCenterT.b)));
      let mBurnTint = mNormTM * b.moonTintCol * vec3f(0.92, 0.98, 1.12);
      let expGainMB = max(1e-6, uc.ozoneExtinction.w);
      let mBurnGain = (0.85 + 0.70 * b.moonBoundaryHaze) * max(0.0, uc.moonOpticsB.x) * b.moonPhaseFlux * b.moonNightVis * moonBurnGate;
      hdr += (mBurnTint * thinEnvM * mBurnGain * (mBurnCore * 1.95 + mBurnHalo * 0.18)) / expGainMB;
    }
  }

  // Faint deep-indigo starlight / Van Rhijn airglow floor for moonless polar night or near-new-moon skies (full-screen uniform gate, zero when sunlit or moonlit).
  if (!b.teacherMode) {
    let sunBelowDeep = select(1.0, smoothstep(-0.18, -0.32, dot(uc.cameraUp.xyz, b.sunDir)), b.hasSun);
    let moonBelow = select(1.0, smoothstep(0.02, -0.10, dot(uc.cameraUp.xyz, b.moonDir)), b.hasMoon);
    let moonDim = select(1.0, smoothstep(0.018, 0.0015, uc.moonDirLux.w), b.hasMoon);
    let starlightW = sunBelowDeep * max(moonBelow, moonDim);
    if (starlightW > 0.001) {
      let dirMuN = dot(uc.cameraUp.xyz, b.dir);
      let airglow = mix(0.0048, 0.0145, exp(-max(0.0, dirMuN) * 4.2));
      let nightSkyLin = vec3f(0.46, 0.64, 1.0) * airglow;
      let nightBaseLin = select(
        nightSkyLin * mix(0.42, 1.0, totalCloudTrans),
        vec3f(0.0005, 0.0007, 0.0011),
        b.hitsGround
      );
      hdr += (nightBaseLin * starlightW) / max(1e-6, uc.ozoneExtinction.w);
    }
  }

  // Output exposure-scaled linear HDR into rgba16float for physical optical Bloom & final presentation pass.
  let exposed = clamp(hdr * uc.ozoneExtinction.w, vec3f(0.0), vec3f(60000.0));
  return vec4f(exposed, 1.0);
}

// Same-medium complementary premultiplied representation handoff:
//   - Preserves identity F(X, X, w) == X across the entire 28..64 km transition with zero transmittance dip.
//   - Keeps independent cloud strata (low vs mid/high) composed physically via front + frontT * back.
fn ucMixPremulLayer(orbRgb: vec3f, orbA: f32, volRgb: vec3f, volT: f32, volW: f32) -> vec4f {
  let orbT = clamp(1.0 - orbA, 0.0, 1.0);
  return vec4f(mix(orbRgb, volRgb, volW), mix(orbT, volT, volW));
}

// Fast full-resolution composite consuming the offscreen back/front sky-shell MRT (static call graph omits ucShellEval).
@fragment fn ucCompositePrepassMain(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let b = ucCompositeEvalBase(pos);
  let auditMode = uc.shells[0].reserved.z;
  if (auditMode > 2.5) {
    let hmRgb = select(
      vec3f(0.03, 0.05, 0.14),
      clamp(b.cldL * uc.ozoneExtinction.w, vec3f(0.0), vec3f(1.0)),
      b.lowEnabled && b.cldA > 0.002
    );
    return vec4f(hmRgb, 1.0);
  }
  if (auditMode > 1.5) {
    let metaDims = vec2i(textureDimensions(ucCloudMetaTex));
    let metaPx = clamp(
      vec2i(pos.xy * (vec2f(metaDims) / max(vec2f(1.0), uc.viewport.xy))),
      vec2i(0),
      metaDims - vec2i(1)
    );
    let metaVal = textureLoad(ucCloudMetaTex, metaPx, 0).rg;
    let hasLowSig = b.lowEnabled && (b.cldA > 0.002 || b.cldFront >= 0.0);
    if (!hasLowSig) {
      return vec4f(vec3f(0.04, 0.05, 0.09), 1.0);
    }
    let sampleCnt = metaVal.g * 64.0;
    let directOk = metaVal.r > 0.75;
    // Calibrate against both stationary (up to 48f) and live-wind/moving convergence (~10-20f):
    // blue = well-accumulated (>=16f), cyan/green = normal live update (6-14f), yellow/red = rejected or temporal OFF.
    var rej = 1.0 - smoothstep(1.5, 16.0, sampleCnt);
    if (!directOk && sampleCnt < 10.0) {
      rej = max(rej, 0.65);
    }
    if (uc.temporal.x < 0.5) {
      rej = 1.0;
    }
    return vec4f(ucAuditHeatRamp(rej), 1.0);
  }
  let useSkyShell = b.highActive && !(b.lowFullyOpaque && b.lowVolW >= 0.998 && uc.cameraUp.w < uc.shell.y);
  var shBack = vec4f(0.0, 0.0, 0.0, 1.0);
  var shFront = vec4f(0.0, 0.0, 0.0, 1.0);
  var backT = 1.0;
  var frontT = 1.0;
  if (useSkyShell) {
    shBack = textureSampleLevel(ucSkyShellBackTex, ucClampLinear, b.uv, 0.0);
    backT = clamp(shBack.a, 0.0, 1.0);
    if (uc.cameraUp.w >= uc.shell.y) {
      shFront = textureSampleLevel(ucSkyShellFrontTex, ucClampLinear, b.uv, 0.0);
      frontT = clamp(shFront.a, 0.0, 1.0);
    }
  }
  let needLowOrb = !UC_COMPOSITE_FAST_STARTUP && (b.lowVolW < 0.998 || (!b.lowFullyOpaque && uc.cameraUp.w >= 14000.0));
  let needHighOrb = !UC_COMPOSITE_FAST_STARTUP && (b.highVolW < 0.998 || (!b.lowFullyOpaque && uc.cameraUp.w >= 16000.0));
  var orb = ucEmptyGlobalPlanetLayers();
  if (!UC_COMPOSITE_FAST_STARTUP && (needLowOrb || needHighOrb)) {
    let globalGroundT = select(1.0e9, b.gndX, b.hitsGround);
    orb = ucEvalGlobalPlanetCloud(
      b.dir,
      b.hitsGround,
      globalGroundT,
      b.skyRgb,
      uc.highFlags.x > 0.5,
      uc.highFlags.y > 0.5,
      needLowOrb,
      needHighOrb
    );
  }
  // Low cloud deck: complementary same-medium blend across 28..64 km + far-horizon extension beyond 105 km.
  let volLowRgb = select(vec3f(0.0), b.cldL, b.lowEnabled);
  let volLowT = select(1.0, b.skyTrans, b.lowEnabled);
  let lowBlendW = clamp(b.lowVolW * (1.0 - orb.lowFarW), 0.0, 1.0);
  let lowLayer = select(
    vec4f(volLowRgb, volLowT),
    ucMixPremulLayer(orb.lowRgb, orb.lowA, volLowRgb, volLowT, lowBlendW),
    needLowOrb && (lowBlendW < 0.998)
  );
  // High/mid cloud deck: complementary same-medium blend when viewing from above (> 24 km), else physical front/back shells.
  var col = select(b.sceneL, vec3f(0.0), auditMode > 0.5);
  var totalCloudTrans = lowLayer.a * (1.0 - b.ovcSeal);
  if (useSkyShell) {
    let highBlendW = clamp(b.highVolW * (1.0 - orb.highFarW), 0.0, 1.0);
    let hiFrontLayer = select(
      vec4f(shFront.rgb, frontT),
      ucMixPremulLayer(orb.highRgb, orb.highA, shFront.rgb, frontT, highBlendW),
      needHighOrb && (highBlendW < 0.998)
    );
    col = shBack.rgb + col * backT;
    col = lowLayer.rgb + col * lowLayer.a;
    col = hiFrontLayer.rgb + col * hiFrontLayer.a;
    totalCloudTrans = lowLayer.a * backT * hiFrontLayer.a * (1.0 - b.ovcSeal);
  } else {
    col = lowLayer.rgb + col * lowLayer.a;
    if (orb.highA > 0.001) {
      let orbHiT = clamp(1.0 - orb.highA, 0.0, 1.0);
      col = orb.highRgb + col * orbHiT;
      totalCloudTrans *= orbHiT;
    }
  }
  let hdr = max(vec3f(0.0), col);
  return ucCompositeFinish(b, hdr, totalCloudTrans);
}

// Full-resolution inline curved-shell composite (used for unbiased Teacher MC reference & fallback).
@fragment fn ucCompositeFragmentMain(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let b = ucCompositeEvalBase(pos);
  let auditMode = uc.shells[0].reserved.z;
  if (auditMode > 2.5) {
    let hmRgb = select(
      vec3f(0.03, 0.05, 0.14),
      clamp(b.cldL * uc.ozoneExtinction.w, vec3f(0.0), vec3f(1.0)),
      b.lowEnabled && b.cldA > 0.002
    );
    return vec4f(hmRgb, 1.0);
  }
  if (auditMode > 1.5) {
    let metaDims = vec2i(textureDimensions(ucCloudMetaTex));
    let metaPx = clamp(
      vec2i(pos.xy * (vec2f(metaDims) / max(vec2f(1.0), uc.viewport.xy))),
      vec2i(0),
      metaDims - vec2i(1)
    );
    let metaVal = textureLoad(ucCloudMetaTex, metaPx, 0).rg;
    let hasLowSig = b.lowEnabled && (b.cldA > 0.002 || b.cldFront >= 0.0);
    if (!hasLowSig) {
      return vec4f(vec3f(0.04, 0.05, 0.09), 1.0);
    }
    let sampleCnt = metaVal.g * 64.0;
    let directOk = metaVal.r > 0.75;
    // Calibrate against both stationary (up to 48f) and live-wind/moving convergence (~10-20f):
    // blue = well-accumulated (>=16f), cyan/green = normal live update (6-14f), yellow/red = rejected or temporal OFF.
    var rej = 1.0 - smoothstep(1.5, 16.0, sampleCnt);
    if (!directOk && sampleCnt < 10.0) {
      rej = max(rej, 0.65);
    }
    if (uc.temporal.x < 0.5) {
      rej = 1.0;
    }
    return vec4f(ucAuditHeatRamp(rej), 1.0);
  }
  let baseSceneCol = select(b.sceneL, vec3f(0.0), auditMode > 0.5);
  let needLowOrb = !UC_COMPOSITE_FAST_STARTUP && (b.lowVolW < 0.998 || (!b.lowFullyOpaque && uc.cameraUp.w >= 14000.0));
  let needHighOrb = !UC_COMPOSITE_FAST_STARTUP && (b.highVolW < 0.998 || (!b.lowFullyOpaque && uc.cameraUp.w >= 16000.0));
  var orb = ucEmptyGlobalPlanetLayers();
  if (!UC_COMPOSITE_FAST_STARTUP && (needLowOrb || needHighOrb)) {
    let globalGroundT = select(1.0e9, b.gndX, b.hitsGround);
    orb = ucEvalGlobalPlanetCloud(
      b.dir,
      b.hitsGround,
      globalGroundT,
      b.skyRgb,
      uc.highFlags.x > 0.5,
      uc.highFlags.y > 0.5,
      needLowOrb,
      needHighOrb
    );
  }
  let volLowRgb = select(vec3f(0.0), b.cldL, b.lowEnabled);
  let volLowT = select(1.0, b.skyTrans, b.lowEnabled);
  let lowBlendW = clamp(b.lowVolW * (1.0 - orb.lowFarW), 0.0, 1.0);
  let lowLayer = select(
    vec4f(volLowRgb, volLowT),
    ucMixPremulLayer(orb.lowRgb, orb.lowA, volLowRgb, volLowT, lowBlendW),
    needLowOrb && (lowBlendW < 0.998)
  );
  let lowHasSignal = (1.0 - lowLayer.a) > 0.0005 || any(lowLayer.rgb > vec3f(1e-5));
  var hdr: vec3f;
  var highTrans = 1.0;
  var totalCloudTrans = lowLayer.a * (1.0 - b.ovcSeal);
  if (b.highActive && !(b.lowFullyOpaque && b.lowVolW >= 0.998 && uc.cameraUp.w < uc.shell.y)) {
    let isLowTier = uc.phase.z > 2.5 && uc.marchA.x < 56.0;
    let lowOpaque = b.lowEnabled && b.lowVolW >= 0.998 && b.skyTrans <= 0.002;
    let groundT = select(2000000.0, b.gndX, b.hitsGround);

    let emptyHit = UcShellHit(vec3f(0.0), 0.0, -1.0);
    var hits = array<UcShellHit, 4>(emptyHit, emptyHit, emptyHit, emptyHit);
    let shellCount = min(UC_SHELL_COUNT, u32(uc.highFlags.z + 0.5));
    for (var sh = 0u; sh < shellCount; sh++) {
      let pair = ucShellEval(uc.shells[sh], b.uv, b.dir, b.hitsGround, groundT, lowOpaque, isLowTier, b.skyRgb);
      hits[sh * 2u] = pair.h0;
      hits[sh * 2u + 1u] = pair.h1;
    }

    for (var i = 0u; i < 3u; i++) {
      for (var j = i + 1u; j < 4u; j++) {
        if (hits[j].dist > hits[i].dist) {
          let tmp = hits[i];
          hits[i] = hits[j];
          hits[j] = tmp;
        }
      }
    }

    let effLowFront = select(
      b.cldFront,
      select(1.0, 1.0e9, uc.cameraUp.w > ucCloudTopAlt()),
      b.teacherMode
    );
    let hasLowDepth = b.lowEnabled && b.cldA > 0.002 && effLowFront >= 0.0;
    var col = baseSceneCol;
    var lowDone = !lowHasSignal;
    let highBlendW = clamp(b.highVolW * (1.0 - orb.highFarW), 0.0, 1.0);
    if (highBlendW < 0.998 && uc.cameraUp.w > 24000.0) {
      // High-altitude top-down handoff: compose all upper hits into one premultiplied layer, then mix with orb.high.
      var hiRgb = vec3f(0.0);
      var hiT = 1.0;
      for (var k = 0u; k < 4u; k++) {
        let h = hits[k];
        if (h.dist < 0.0 || h.alpha <= 0.000005) {
          continue;
        }
        hiRgb = ucShellBlendOver(hiRgb, h);
        hiT *= clamp(1.0 - h.alpha, 0.0, 1.0);
      }
      let hiMixed = ucMixPremulLayer(orb.highRgb, orb.highA, hiRgb, hiT, highBlendW);
      col = lowLayer.rgb + col * lowLayer.a;
      col = hiMixed.rgb + col * hiMixed.a;
      highTrans = hiMixed.a;
    } else {
      for (var k = 0u; k < 4u; k++) {
        let h = hits[k];
        if (h.dist < 0.0 || h.alpha <= 0.000005) {
          continue;
        }
        if (!lowDone && hasLowDepth && h.dist < effLowFront) {
          col = lowLayer.rgb + col * lowLayer.a;
          lowDone = true;
        }
        col = ucShellBlendOver(col, h);
        let layerT = clamp(1.0 - h.alpha, 0.0, 1.0);
        highTrans *= layerT;
      }
      if (!lowDone) {
        col = lowLayer.rgb + col * lowLayer.a;
      }
    }
    totalCloudTrans = lowLayer.a * highTrans * (1.0 - b.ovcSeal);
    hdr = max(vec3f(0.0), col);
  } else {
    var col = lowLayer.rgb + baseSceneCol * lowLayer.a;
    if (orb.highA > 0.001) {
      let orbHiT = clamp(1.0 - orb.highA, 0.0, 1.0);
      col = orb.highRgb + col * orbHiT;
      totalCloudTrans *= orbHiT;
    }
    hdr = max(vec3f(0.0), col);
  }
  return ucCompositeFinish(b, hdr, totalCloudTrans);
}
