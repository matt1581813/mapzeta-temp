// Unified atmosphere-coupled realtime analytic cloud lighting (9091d04 visual motherbase):
//   - Energy-conserving dual HG + Draine liquid-droplet phase (from shaderLibrary/scatteringUtils.wgsl)
//   - Physically luminous 5-octave multi-scatter (phase-LUT accelerated) + similarity diffuse escape
//   - Crisp 6-tap near-to-far jittered cone shadow march (tight QMC jitter) + full Schneider Beer-Powder relief
//   - Cool-blue shaded sky cavities + Lambertian Earth ground bounce + global storm modulation
// (Unbiased Monte Carlo Teacher backend lives in unifiedCloudTeacher.wgsl and compiles lazily on demand.)

// Dual HG+Draine phase matching liquid cloud droplet Mie scattering (crisp silver lining + clean backscatter).
fn ucCloudPhase(cosTheta: f32, orderAtten: f32) -> f32 {
  let hgFwd = mzHenyeyGreensteinPhase(0.92 * orderAtten, cosTheta);
  let draine = mzDrainePhase(cosTheta, 0.55567 * orderAtten, 21.9955);
  let basePhase = mix(hgFwd, draine, 0.52);
  let backLobe = mzHenyeyGreensteinPhase(-0.34 * orderAtten, cosTheta);
  return mix(basePhase, backLobe, 0.18);
}

// Physically calibrated multi-scattering sun response (5 octaves + high-order diffuse similarity escape, 9091d04 exact):
// Brings sunlit white cumulus crowns to realistic ~24,000-32,000 cd/m^2 at noon while preserving deep sculpted
// shadow contrast inside cauliflower creases and thick cloud bases (orders 1..4 fetched from precomputed ucPhaseLut).
fn ucMultiScatterDirect(tau: f32, cosTheta: f32, msGain: f32, heightFrac: f32, muLight: f32) -> f32 {
  let u = clamp(cosTheta * 0.5 + 0.5, 0.0, 1.0) * 512.0;
  let i0 = min(u32(u), 511u);
  let p14 = mix(ucPhaseLut.entries[i0], ucPhaseLut.entries[i0 + 1u], u - f32(i0));
  let a = 0.64 * clamp(msGain, 0.55, 1.35);
  let a2 = a * a;
  let sum =
    exp(-tau) * ucCloudPhase(cosTheta, 1.0) +
    a * exp(-tau * 0.44) * p14.x +
    a2 * exp(-tau * 0.1936) * p14.y +
    (a2 * a) * exp(-tau * 0.085184) * p14.z +
    (a2 * a2) * exp(-tau * 0.03748096) * p14.w;
  // Similarity-reduced high-order diffuse escape on optically thick white liquid water droplets (omega ~ 0.999, 1-g ~ 0.15).
  let sunlitCheek = exp(-tau * 0.22);
  let baseFace = mix(0.42, 1.0, pow(max(0.0, muLight), 0.36));
  let sunLitFace = mix(baseFace, 1.0, sunlitCheek * 0.78);
  let crownLift = mix(mix(0.62, 1.16, sunlitCheek), 1.18, smoothstep(0.08, 0.78, heightFrac));
  let highOrderDiffuse = 0.28 * msGain * sunLitFace * crownLift * exp(-tau * 0.175);
  let deepSlab = 0.056 * msGain * (1.0 / (1.0 + 0.095 * tau));
  return sum + highOrderDiffuse + deepSlab;
}

// Jittered exponential 6-tap cone shadow march + optional upward sky-visibility probe sharing ONE static
// ucEvaluateShadowSigma call site (cuts static shadow-field code size & VGPR footprint in half):
//   - taps 0-1 (22/62 m): full curl + shape0 (+ fine detail on tap 0), reusing primary nearWeather
//   - tap 2 (155 m): 1-ch shape0 reusing nearWeather (155 m < 0.35% of 46-88 km weather period!)
//   - taps 3-4 (380/920 m): 2-fetch shadow weather + 1-ch shape0 (skips 4-ch RGBA8 ucCurlTex)
//   - tap 5 (2150 m, width 1.3 km): pure 2D macro expectation (ZERO 3D texture reads!)
fn ucShadowConeAndSkyProbe(
  relPos: vec3f,
  up: vec3f,
  lightDir: vec3f,
  footprintM: f32,
  jitter: f32,
  tapCount: u32,
  fineTaps: u32,
  nearWeather: UcMacroWeather,
  hasNearWeather: bool,
  allowFarOcc: bool,
  tauEarlyBreak: f32,
  convSupp: f32,
  gCtx: UcGlobalLowCtx,
  runShadow: bool,
  doSkyProbe: bool
) -> vec3f {
  // On 2-tap low tier or high-altitude orbital handoff (> 18 km), select uniform-driven km-scale taps inline.
  let wideLowTaps = UC_LOW_TIER || UC_HIGH_ALT_MARCH || tapCount <= 2u;
  let kmOrbShadow =
    !UC_LOW_TIER &&
    !UC_LOW_ALT_MARCH &&
    (UC_HIGH_ALT_MARCH || (tapCount <= 2u && uc.cameraUp.w > 18000.0 && uc.globalCloud.x > 0.5));
  let ang = jitter * 6.2831853;
  let ca = cos(ang);
  let sa = sin(ang);
  // Tighter QMC radial jitter (+/-4.5%) & compact cone spread minimize dark-belly blue-noise variance
  // while remaining 100% unbiased across static and moving frames.
  let distJit = 0.955 + 0.09 * fract(jitter * 1.618034);

  var tauTotal = 0.0;
  var tauNear = 0.0;
  var sUp = 0.0;
  var exitedTop = false;
  var lastH = uc.cameraUp.w + ucHeightDelta(relPos);
  let effLoopTaps = select(0u, select(tapCount, min(tapCount, 2u), UC_LOW_TIER || UC_HIGH_ALT_MARCH), runShadow);
  let skyStart = select(0u, 1u, !UC_LOW_TIER && !UC_HIGH_ALT_MARCH && doSkyProbe);
  let totalIter = skyStart + effLoopTaps;

  for (var iter = 0u; iter < totalIter; iter++) {
    let isSkyTap = !UC_LOW_TIER && !UC_HIGH_ALT_MARCH && doSkyProbe && iter == 0u;
    let i = iter - skyStart;

    var q = relPos;
    var dh = 0.0;
    var h = 0.0;
    var baseWidth = 0.0;
    var useFine = false;
    var sampleCurl = false;
    var sample3d = true;
    var probeFp = max(footprintM, 34.0);
    var reuseW = hasNearWeather;

    if (isSkyTap) {
      q = relPos + up * 320.0;
      dh = ucHeightDelta(q);
      h = uc.cameraUp.w + dh;
      if (h > uc.shell.y) {
        continue;
      }
    } else {
      var baseDist = 22.0;
      var o = vec2f(0.18, 0.12);
      if (wideLowTaps) {
        if (kmOrbShadow) {
          baseDist = select(1100.0, 260.0, i == 0u);
          baseWidth = select(920.0, 240.0, i == 0u);
        } else {
          baseDist = select(360.0, 68.0, i == 0u);
          baseWidth = select(660.0, 145.0, i == 0u);
        }
        o = select(vec2f(-0.26, 0.22), vec2f(0.18, 0.12), i == 0u);
      } else {
        switch (i) {
          case 0u: {
            baseDist = 22.0;
            baseWidth = 34.0;
            o = vec2f(0.18, 0.12);
          }
          case 1u: {
            baseDist = 62.0;
            baseWidth = 62.0;
            o = vec2f(-0.26, 0.22);
          }
          case 2u: {
            baseDist = 155.0;
            baseWidth = 145.0;
            o = vec2f(0.20, -0.36);
          }
          case 3u: {
            baseDist = 380.0;
            baseWidth = 340.0;
            o = vec2f(-0.42, -0.20);
          }
          case 4u: {
            baseDist = 920.0;
            baseWidth = 740.0;
            o = vec2f(0.44, 0.34);
          }
          default: {
            baseDist = 2150.0;
            baseWidth = 1300.0;
            o = vec2f(-0.14, 0.56);
          }
        }
      }
      let d = baseDist * select(distJit, 0.955 + 0.09 * jitter, !wideLowTaps && i >= 4u);
      let rotO = vec2f(o.x * ca - o.y * sa, o.x * sa + o.y * ca);
      let spread = d * select(0.052, 0.044, wideLowTaps || i <= 2u);
      let rAxis = mzBasisRight(lightDir);
      let uAxis = cross(lightDir, rAxis);
      q = relPos + lightDir * d + (rAxis * rotO.x + uAxis * rotO.y) * spread;
      dh = ucHeightDelta(q);
      h = uc.cameraUp.w + dh;
      lastH = h;
      if (h > uc.shell.y) {
        exitedTop = true;
        break;
      }
      if (h < uc.shell.x + ucBaseFloorOffsetM() - 40.0) {
        continue;
      }
      useFine = UC_ENABLE_FINE_SHADOW && !UC_LOW_TIER && !UC_HIGH_ALT_MARCH && i < fineTaps && footprintM < 26.0;
      let isLowShadow = UC_LOW_TIER || uc.marchB.w < 16.0;
      sampleCurl = !isLowShadow && i <= 1u;
      sample3d = wideLowTaps || i < 5u;
      probeFp = max(footprintM, select(24.0 + d * 0.04, footprintM, useFine));
      reuseW = hasNearWeather && (wideLowTaps || i <= 2u) && !(kmOrbShadow && i == 1u);
    }

    let s = ucEvaluateShadowSigma(
      q, h, dh, probeFp, useFine, sampleCurl, sample3d,
      nearWeather, reuseW, convSupp, gCtx
    );
    if (isSkyTap) {
      sUp = s;
    } else {
      let contrib = s * baseWidth;
      tauTotal += contrib;
      if (i < 3u && (!wideLowTaps || i == 0u)) {
        tauNear += contrib;
      }
      // Deep inside optically thick cumulus bellies, direct multi-scatter octaves are < 0.003 of sky ambient.
      if (!UC_LOW_TIER && !UC_HIGH_ALT_MARCH && i >= 3u && tauTotal > tauEarlyBreak) {
        break;
      }
    }
  }
  // Long-range low-sun overcast ceiling occlusion (1-tap ucFarDeckCoverage, ZERO 3D fetches, 0 ms at noon & cloud tops!).
  if (!UC_LOW_TIER && !UC_HIGH_ALT_MARCH && runShadow && allowFarOcc && !exitedTop && tauTotal < 24.0) {
    let h0 = uc.cameraUp.w + ucHeightDelta(relPos);
    let midCloudH = mix(uc.shell.x, uc.shell.y, 0.50);
    if (h0 < midCloudH && lastH < uc.shell.y - 160.0) {
      let muL = dot(up, lightDir);
      if (muL > 0.015) {
        let targetH = mix(uc.shell.x, uc.shell.y, 0.54);
        let dFar = clamp((targetH - h0) / max(0.05, muL), 3600.0, 12500.0);
        let qFar = relPos + lightDir * dFar;
        let dhFar = ucHeightDelta(qFar);
        let hFar = uc.cameraUp.w + dhFar;
        let deckTopH = mix(uc.shell.x, uc.shell.y, 0.84);
        if (hFar >= uc.shell.x - 120.0 && hFar < deckTopH) {
          let deckBaseH = uc.shell.x + select(80.0, abs(uc.lowRegime.w) * 0.65, uc.lowRegime.w < 0.0);
          let vertGate = smoothstep(deckBaseH, deckBaseH + 240.0, hFar) *
            smoothstep(deckTopH, deckTopH - 220.0, hFar) *
            smoothstep(midCloudH, midCloudH - 220.0, h0);
          let covFar = ucFarDeckCoverage(qFar, dhFar, gCtx);
          let solidDeck = smoothstep(0.38, 0.80, covFar) * vertGate;
          if (solidDeck > 0.01) {
            let farSpanM = min(5600.0, (deckTopH - hFar) / max(0.08, muL));
            tauTotal += solidDeck * solidDeck * farSpanM * (UC_PEAK_SIGMA_BASE * uc.cloudShape.y * 0.36);
          }
        }
      }
    }
  }
  return vec3f(tauTotal, tauNear, sUp);
}

struct UcOneLightResult {
  rgb: vec3f,
  skyVis: f32,
};

fn ucAnalyticOneLight(
  relPos: vec3f,
  viewDir: vec3f,
  up: vec3f,
  hKm: f32,
  dh: f32,
  eval: UcDensityEval,
  lightDir: vec3f,
  lightColor: vec3f,
  lightLux: f32,
  isLunar: bool,
  footprintM: f32,
  jitter: f32,
  curT: f32,
  preSkyVis: f32,
  doSkyProbe: bool,
  deepStormSub: bool,
  tapCount: u32,
  fineTaps: u32,
  highSunTrans: f32,
  nearWeather: UcMacroWeather,
  hasNearWeather: bool,
  gCtx: UcGlobalLowCtx
) -> UcOneLightResult {
  if (lightLux <= 0.0) {
    return UcOneLightResult(vec3f(0.0), preSkyVis);
  }
  let muLight = dot(up, lightDir);
  let storm = select(gCtx.hydroMod.w, 0.0, isLunar);
  // Confine storm ambient/tint darkening strictly to lower/mid interiors so sunlit storm tops stay crisp bright white.
  let stormBase = storm * (1.0 - smoothstep(0.14, 0.54, eval.heightFrac));
  let directT = ucSampleTransmittance(hKm, muLight);
  let topProtect = smoothstep(0.28, 0.68, eval.heightFrac) * storm;
  let midOverTrans = mix(gCtx.fx.w, 1.0, max(storm * 0.78, topProtect));
  let effHighSunTrans = select(highSunTrans * midOverTrans, 1.0, isLunar);
  let directScale = lightLux * effHighSunTrans;

  var L = vec3f(0.0);
  let hasDirect = ((directT.x * lightColor.x + directT.y * lightColor.y + directT.z * lightColor.z) * directScale) > 1e-6;
  let hM = hKm * 1000.0;
  let vdbLightMatch = (!isLunar && uc.sunDirLux.w > 0.0) || (isLunar && uc.sunDirLux.w <= 0.0);
  let vdbTau = select(0.0, eval.vdbSunTau, UC_ENABLE_VDB && vdbLightMatch);
  let subCloudMaskD = 1.0 - smoothstep(uc.shell.x - 220.0, uc.shell.x - 105.0, hM);
  let macroThick = select(eval.baseRelief, clamp(nearWeather.coverage * 0.72 + eval.baseRelief * 0.28, 0.0, 1.0), hasNearWeather);
  let colTau = mix(mix(12.0, 56.0, smoothstep(0.38, 0.96, macroThick)), 68.0, stormBase * subCloudMaskD);
  let stormDepthFrac = pow(max(0.0, 1.0 - eval.heightFrac), 1.65);
  let stormOverTau = storm * stormDepthFrac * colTau / max(0.28, max(0.0, muLight));

  let shallowFade = select(
    1.0,
    1.0 - smoothstep(uc.shell.y - 420.0, uc.shell.y - 20.0, hM),
    UC_ENABLE_VDB && muLight >= 0.0 && eval.vdbWeight > 0.01
  );
  let inShadowBand = hasDirect && ((hM <= uc.shell.y - 20.0 && shallowFade > 0.01) || muLight < 0.0);
  let runShadow = inShadowBand && stormOverTau < 26.0;
  let heroTrim = UC_ENABLE_VDB && eval.vdbWeight > 0.75 && hM > uc.shell.x + 350.0;
  let wantSkyNow = !UC_LOW_TIER && !UC_HIGH_ALT_MARCH && doSkyProbe;
  let inStormPannus = (hM < uc.shell.x - 140.0 && storm > 0.35) || stormOverTau >= 12.0;
  let highAltOrbView =
    !UC_LOW_ALT_MARCH &&
    (UC_HIGH_ALT_MARCH || (uc.cameraUp.w > 18000.0 && uc.globalCloud.x > 0.5 && uc.globalCloud.y > 0.01));

  var depthPair = vec2f(0.0);
  var sUp = 0.0;
  if (runShadow || wantSkyNow) {
    let effTaps = select(
      select(tapCount, min(tapCount, 4u), curT < 0.25 || heroTrim),
      min(tapCount, 2u),
      inStormPannus || highAltOrbView
    );
    let tauBreak = select(select(42.0, 26.0, curT < 0.25), 12.0, inStormPannus);
    let coneRes = ucShadowConeAndSkyProbe(
      relPos, up, lightDir, footprintM, jitter, effTaps, fineTaps, nearWeather, hasNearWeather,
      !isLunar && !inStormPannus && !highAltOrbView, tauBreak,
      ucConvectiveSuppression(highSunTrans), gCtx, runShadow, wantSkyNow
    );
    depthPair = coneRes.xy * shallowFade;
    sUp = coneRes.z;
  } else if (inShadowBand && !runShadow) {
    depthPair = vec2f(eval.dimProfile * 12.0, eval.dimProfile * 4.0) * shallowFade;
  }

  var skyVis = preSkyVis;
  if (wantSkyNow) {
    let probedSkyVis = mix(0.66, 1.0, exp(-sUp * 145.0));
    let blendOut = select(0.0, smoothstep(14000.0, 22000.0, uc.cameraUp.w), !UC_LOW_ALT_MARCH && uc.globalCloud.x > 0.5 && uc.globalCloud.y > 0.01);
    skyVis = mix(probedSkyVis, mix(0.66, 1.0, smoothstep(0.05, 0.85, eval.heightFrac)), blendOut);
  } else if (skyVis < 0.0) {
    skyVis = select(mix(0.66, 1.0, smoothstep(0.05, 0.85, eval.heightFrac)), 0.67, deepStormSub);
  }

  if (hasDirect) {
    let directRad = directT * lightColor * directScale;
    let tau = depthPair.x * mix(1.0, 0.55, eval.vdbWeight) + vdbTau + stormOverTau;
    let tauNear = max(depthPair.y * mix(1.0, 0.45, eval.vdbWeight), vdbTau * 0.58);
    let cosTheta = dot(viewDir, lightDir);

    // Burning Shores (Nubis^3) dramatic direct scatter + blazing crisp backlit silver/gold rim-lining:
    //   - Thin curved backlit boundaries facing the sun blaze with crisp HDR gold/silver lining (PS5 step_34 & step_36)
    //   - Deep 18-direction baked VDB internal AO + core attenuation carves heavy dark plum-charcoal backlit mass
    //   - Smooth Nubis^3 in-scatter beveling creates "flashlight behind cotton" volumetric weight
    var scatter = ucMultiScatterDirect(tau, cosTheta, uc.cloudDetail.z, eval.heightFrac, muLight);
    let backlitEdge = smoothstep(0.70, 0.995, cosTheta) * exp(-tau * 1.05);
    let solarEdgeCap = mix(2.35, 3.40, smoothstep(0.88, 0.998, cosTheta) * exp(-tau * 0.95));
    scatter = min(scatter, solarEdgeCap);
    // Crisp backlit rim boost strictly on razor-thin outer cloud rims facing the sun (step_34 & step_36 gold/silver rim!)
    // keeping deep cloud cores heavy & dark plum-indigo without blowing small clouds solid yellow.
    let rimThinMask = exp(-tau * 1.15) * (1.0 - smoothstep(0.10, 0.48, eval.dimProfile));
    scatter += backlitEdge * rimThinMask * mix(0.55, 1.32, 1.0 - smoothstep(0.08, 0.34, max(0.0, muLight)));
    // Pre-baked 18-direction VDB internal AO only applies softly when optional VDB hero clouds are active.
    let vdbAoDirect = mix(0.32, 1.12, pow(clamp(eval.vdbAo, 0.0, 1.0), 1.05));
    scatter *= mix(1.0, vdbAoDirect, eval.vdbWeight);
    // Gentle backlit core depth (never dead charcoal clay!).
    let thickBacklitCore =
      smoothstep(3.8, 15.0, tau) *
      smoothstep(0.28, 0.84, eval.dimProfile) *
      eval.vdbWeight *
      (1.0 - smoothstep(0.10, 0.36, max(0.0, muLight)));
    scatter *= mix(1.0, 0.52, thickBacklitCore);

    // Schneider Beer-Powder + Nubis^3 cauliflower lobe sculpting:
    //   - Convex sunlit spheres glow crisp bright creamy white/peach
    //   - Concave pockets between lobes drop into clean deep shadow relief
    //   - Direct forward silver-lining cone releases powder smoothly
    let powderRaw = 1.0 - uc.cloudDetail.y * exp(-tauNear * 1.45 - eval.sigma * 14.0);
    let fwdRelease = smoothstep(0.18, 0.86, cosTheta);
    let powder = mix(powderRaw, 1.0, fwdRelease);
    let powderWeight = smoothstep(0.004, 0.028, eval.sigma);
    scatter *= mix(1.0, powder, powderWeight);
    // Sculptural crevice self-occlusion on sunlit upper lobes (procedural + subtle NVDF micro-relief).
    let lobeSculptMask = smoothstep(0.12, 0.50, eval.heightFrac) * (1.0 - eval.vdbWeight * 0.45) * (1.0 - fwdRelease * 0.65);
    let lobeCrevice = mix(0.62, 1.08, smoothstep(0.18, 0.80, eval.baseRelief));
    scatter *= mix(1.0, lobeCrevice, lobeSculptMask);

    // Zero-extra-fetch top-down crown volumetric dome sculpting (strictly 1.0 for all ground/upward views):
    // keeps central sunlit cumulus turrets bright white while stepping lower terraces and crevices down
    // so aerial and steep-nadir views read as 3D sculpted domes rather than flat white paper cutouts.
    let viewDown = clamp(-dot(viewDir, up), 0.0, 1.0);
    let topDownMask = smoothstep(0.22, 0.78, viewDown) * smoothstep(0.20, 0.56, eval.heightFrac);
    if (topDownMask > 0.005) {
      let crownH = smoothstep(0.26, 0.88, eval.heightFrac);
      let domeShape = clamp(eval.baseRelief * 0.54 + crownH * 0.24 + smoothstep(0.14, 0.84, eval.dimProfile) * 0.22, 0.0, 1.0);
      let domeContrast = mix(0.42, 1.12, smoothstep(0.20, 0.80, domeShape));
      let noonTopDamp = mix(1.0, 0.80, smoothstep(0.35, 0.82, muLight) * smoothstep(0.52, 0.92, viewDown));
      scatter *= mix(1.0, domeContrast * noonTopDamp, topDownMask * (1.0 - eval.vdbWeight * 0.45));
    }

    // Burning Shores warm-lit vs cool-shadow chromatic separation:
    //   - Preserves rich creamy peach-gold & apricot sunlight on golden-hour domes (zero effect at high noon!)
    //   - Deep shadowed interiors shift naturally toward cool twilight sky ambient while noon stays pure snow-white!
    let lowSun = smoothstep(-0.015, 0.06, muLight) * (1.0 - smoothstep(0.14, 0.34, muLight));
    let lowSunDesat = 0.18 * (1.0 - smoothstep(0.06, 0.30, max(0.0, muLight)));
    let directLuma = mzLuma(directRad);
    let fillColor = mix(directRad, vec3f(directLuma), lowSunDesat);
    let directFrac = exp(-tau * 0.28);
    var effColor = mix(fillColor, directRad, directFrac);
    effColor *= mix(vec3f(1.0), vec3f(1.14, 0.92, 0.80), lowSun * 0.56 * (1.0 - stormBase));
    if (stormBase > 0.001) {
      let stormLuma = mzLuma(effColor);
      let stormCool = vec3f(stormLuma) * vec3f(0.82, 0.92, 1.10);
      effColor = mix(effColor, stormCool, stormBase * 0.64 * (1.0 - directFrac));
    }

    // Warm golden-peach subsurface wrap at grazing sunset/sunrise elevation (~1..16 deg, PS5 Burning Shores step_28/34/36).
    let rimLobe = pow(max(0.0, cosTheta * 0.5 + 0.5), 2.2);
    let rimGlow = lowSun * exp(-tau * 0.26) * (1.0 - exp(-tauNear * 2.2)) * rimLobe * 0.42 * (1.0 - stormBase);

    L += effColor * (scatter + rimGlow);
  }

  // Evaluate ambient sky irradiance strictly AFTER shadow cone so skyIrr never stays live across 6-tap shadow loop.
  let skyUnit = ucSampleSkyIrradiance(hKm, muLight);
  let overDeck = select(clamp((1.0 - effHighSunTrans) * 1.42857, 0.0, 1.0), 0.0, isLunar);
  let skyBase = skyUnit * lightColor * lightLux * (1.0 + overDeck * 0.38);
  let lowWarm = 1.0 - smoothstep(0.04, 0.26, max(0.0, muLight));
  let dtNorm = directT / max(1e-4, max(directT.r, max(directT.g, directT.b)));
  let canopyTint = mix(vec3f(0.98, 0.99, 1.02), dtNorm * vec3f(1.04, 0.96, 0.90), lowWarm * 0.58);
  var skyIrr = mix(skyBase, vec3f(mzLuma(skyBase)) * canopyTint, overDeck * mix(0.68, 0.78, lowWarm));
  let lowMoon = select(0.0, 1.0 - smoothstep(0.06, 0.34, max(0.0, muLight)), isLunar);
  if (isLunar) {
    let rawLuma = mzLuma(skyIrr);
    let lunarLuma = max(rawLuma, lightLux * (0.042 + 0.175 * lowMoon));
    let coolNightSky = mix(vec3f(0.84, 0.93, 1.16), vec3f(0.74, 0.86, 1.14), lowMoon);
    skyIrr = mix(skyIrr, vec3f(lunarLuma) * coolNightSky, mix(0.45, 0.72, lowMoon));
  }

  // Guerrilla Nubis^3 heavy core ambient occlusion: `pow(1 - P, 0.5) * exp(-tau_up)` [SIGGRAPH 2023 s126-128]!
  //   - Outer sunlit/rim shells (P -> 0) catch luminous cool cerulean / lavender sky ambient
  //   - Deep dense cloud cores & undersides (P -> 1, vdbAo -> 0.1) drop into weighty dark slate-purple / charcoal mass!
  let orbAmbRelax = select(0.0, smoothstep(14000.0, 42000.0, uc.cameraUp.w), uc.globalCloud.x > 0.5 && uc.globalCloud.y > 0.01);
  let baseZone = 1.0 - smoothstep(0.04, 0.48, eval.heightFrac);
  let densityRatio = clamp(eval.sigma / max(1e-4, UC_PEAK_SIGMA_BASE * max(0.05, uc.cloudShape.y)), 0.0, 1.25);
  let puffOpen = clamp(1.0 - (densityRatio * 0.44 + eval.baseRelief * 0.56), 0.0, 1.0);
  let thinVeilLift = mix(1.0, 1.24, smoothstep(0.74, 0.98, skyVis) * baseZone * (1.0 - eval.vdbWeight));
  let underSculpt = mix(
    1.0,
    mix(0.78, 1.28, smoothstep(0.16, 0.80, puffOpen)),
    baseZone * (1.0 - eval.vdbWeight * 0.60)
  ) * thinVeilLift;
  let heightAo = mix(mix(0.50, 0.76, orbAmbRelax), 1.0, smoothstep(0.02, 0.64, eval.heightFrac));
  // Airy Nubis^3 profile-driven ambient occlusion: soft luminous lavender/cerulean shadow valleys (ZERO matte grey clay!).
  let nubisCoreAo = pow(clamp(1.0 - eval.dimProfile * mix(0.56, 0.24, orbAmbRelax), 0.22, 1.0), 0.58);
  let vdbCoreAo = mix(mix(0.36, 0.72, orbAmbRelax), 1.06, eval.vdbAo);
  let cavityAo = nubisCoreAo * mix(1.0, vdbCoreAo, eval.vdbWeight);
  var skyFactor = heightAo * cavityAo * skyVis * underSculpt;
  let viewDownSky = clamp(-dot(viewDir, up), 0.0, 1.0);
  if (viewDownSky > 0.25 && eval.heightFrac > 0.20) {
    let topSkyDome = clamp(eval.baseRelief * 0.56 + eval.heightFrac * 0.24 + smoothstep(0.14, 0.84, eval.dimProfile) * 0.20, 0.0, 1.0);
    skyFactor *= mix(1.0, mix(0.58, 1.04, smoothstep(0.22, 0.80, topSkyDome)), smoothstep(0.25, 0.82, viewDownSky) * smoothstep(0.20, 0.56, eval.heightFrac));
  }
  let highDay = select(0.0, smoothstep(0.14, 0.52, muLight), !isLunar);
  let twilight = select(0.0, smoothstep(-0.08, 0.08, muLight) * (1.0 - smoothstep(0.08, 0.28, muLight)), !isLunar);
  let duskWrap = select(
    0.0,
    smoothstep(0.06, -0.04, muLight) * smoothstep(-0.14, -0.05, muLight),
    !isLunar
  );
  if (isLunar) {
    let lunarFloor = mix(0.44, 0.78, lowMoon) * mix(baseZone, 1.0, lowMoon * 0.72);
    skyFactor = max(skyFactor, lunarFloor * underSculpt * mix(0.58, 1.0, eval.vdbAo));
  } else {
    if (twilight > 0.001) {
      // Soft atmospheric twilight bounce fills shadowed vapor with luminous rose-lavender mist (step_28/34/36!).
      let lateralFill = twilight * 0.28 * baseZone * cavityAo * underSculpt;
      skyFactor = max(skyFactor, lateralFill);
    }
    if (duskWrap > 0.001) {
      let duskLuma = mzLuma(skyIrr);
      skyIrr = mix(skyIrr, vec3f(duskLuma) * vec3f(0.76, 0.90, 1.26), duskWrap * 0.64);
      let duskSculpt = mix(0.44, 1.30, clamp(eval.heightFrac * 0.52 + eval.baseRelief * 0.48, 0.0, 1.0));
      skyFactor *= mix(1.0, duskSculpt, duskWrap * 0.85);
    }
  }
  let blueSkyWeight = clamp(1.0 - overDeck * 0.65 - stormBase * 0.34, 0.0, 1.0);
  // Crisp cool cerulean-slate cavities at noon; moody plum-indigo / slate-violet shadow canyons at golden hour (step_28/34/36)!
  var cavityTint = mix(vec3f(1.0), vec3f(0.76, 0.88, 1.22), highDay * (1.0 - min(1.0, skyFactor)) * 0.74 * blueSkyWeight);
  cavityTint = mix(cavityTint, vec3f(0.88, 0.72, 1.24), twilight * (1.0 - min(1.0, skyFactor)) * 0.86 * blueSkyWeight);
  if (duskWrap > 0.001) {
    cavityTint = mix(cavityTint, vec3f(0.74, 0.86, 1.28), duskWrap * (1.0 - min(1.0, skyFactor * 0.75)) * 0.58);
  }
  if (isLunar) {
    cavityTint = mix(cavityTint, vec3f(0.72, 0.88, 1.32), (1.0 - min(1.0, skyFactor * 0.85)) * 0.68);
  }
  if (stormBase > 0.001) {
    let stormSkyLuma = mzLuma(skyIrr);
    let stormOpen = select(puffOpen, clamp(puffOpen * 0.52 + (1.0 - nearWeather.coverage) * 2.1, 0.0, 1.0), hasNearWeather);
    let stormRelief = mix(0.50, 1.85, smoothstep(0.14, 0.78, stormOpen));
    let subCloudMask = 1.0 - smoothstep(uc.shell.x - 195.0, uc.shell.x - 95.0, hKm * 1000.0);
    let pannusRelief = mix(0.62, 0.34, clamp((eval.baseRelief - 0.38) / 0.58, 0.0, 1.0));
    let effRelief = mix(stormRelief, pannusRelief, subCloudMask);
    skyFactor *= mix(1.0, effRelief, stormBase);
    skyIrr = mix(skyIrr, vec3f(stormSkyLuma) * vec3f(0.80, 0.91, 1.12), stormBase * 0.90);
    skyIrr *= mix(1.0, 0.44, stormBase);
  }
  let skyAmbientScale = mix(mix(0.56, 0.68, overDeck), mix(0.84, 1.04, overDeck), twilight);
  L += skyIrr * (UC_INV_PI * skyAmbientScale * uc.cloudDetail.w) * skyFactor * cavityTint;

  // Earth ground albedo bounce gently lifts underside relief of thick cloud decks (9091d04 motherbase).
  if (!UC_LOW_TIER && uc.cloudExtra.x > 0.001 && uc.marchB.w >= 16.0) {
    let gndSunT = ucSampleTransmittance(0.0, muLight);
    let gndSky = ucSampleSkyIrradiance(0.0, muLight) * mix(1.0, 0.42, storm);
    let baseShadowAtten = (1.0 - 0.42 * eval.macroCov) * select(highSunTrans, 1.0, isLunar);
    let cloudShadowAtten = mix(baseShadowAtten, 0.18, storm);
    let gndIrr = (gndSunT * max(0.0, muLight) * cloudShadowAtten + gndSky) * lightColor * lightLux;
    let baseVis = exp(-eval.heightFrac * 2.3) * mix(1.0, 0.56, eval.dimProfile * eval.heightFrac) *
      mix(1.0, mix(0.78, 1.24, puffOpen), baseZone);
    let gLuma = mzLuma(uc.groundAlbedo.rgb);
    let softAlbedo = mix(uc.groundAlbedo.rgb, vec3f(gLuma), 0.72);
    L += gndIrr * softAlbedo * (UC_INV_PI * UC_INV_PI * 1.48 * uc.cloudExtra.x) * baseVis;
  }

  return UcOneLightResult(L, skyVis);
}

fn ucEvaluateAnalyticLighting(
  relPos: vec3f,
  viewDir: vec3f,
  h: f32,
  dh: f32,
  eval: UcDensityEval,
  footprintM: f32,
  jitter: f32,
  curT: f32,
  highSunTrans: f32,
  nearWeather: UcMacroWeather,
  hasNearWeather: bool,
  gCtx: UcGlobalLowCtx
) -> vec3f {
  let up = ucUnitUpAt(relPos);
  let hKm = max(0.01, h * 0.001);
  let tapCount = u32(uc.marchB.y);
  let fineTaps = select(0u, u32(uc.marchB.z), UC_ENABLE_FINE_SHADOW && !UC_LOW_TIER && !UC_HIGH_ALT_MARCH && curT >= 0.32);

  // Upward sky-visibility probe is folded into ucShadowConeAndSkyProbe so ucEvaluateShadowSigma has ONLY 1 static inline copy.
  let deepStormSub = gCtx.hydroMod.w > 0.65 && h < uc.shell.x - 110.0;
  let wantSkyProbe =
    !UC_LOW_TIER &&
    !UC_HIGH_ALT_MARCH &&
    !(!UC_LOW_ALT_MARCH && uc.cameraUp.w > 22000.0 && uc.globalCloud.x > 0.5 && uc.globalCloud.y > 0.01) &&
    !deepStormSub &&
    uc.temporal.w > 0.5;

  // Compile-time specialized dual-light evaluation: daytime pipelines set UC_ENABLE_LUNAR=false and pure-night pipelines
  // set UC_ENABLE_SUN=false so DXC/Tint strips dead light trees while constant-folding isLunar on the active path.
  var L = vec3f(0.0);
  var cachedSkyVis = -1.0;
  var skyProbePending = wantSkyProbe;
  if (UC_ENABLE_SUN && uc.sunDirLux.w > 0.0) {
    let sunRes = ucAnalyticOneLight(
      relPos, viewDir, up, hKm, dh, eval,
      uc.sunDirLux.xyz, uc.sunColor.rgb, uc.sunDirLux.w,
      false, footprintM, jitter, curT, cachedSkyVis, skyProbePending, deepStormSub,
      tapCount, fineTaps, highSunTrans, nearWeather, hasNearWeather, gCtx
    );
    L += sunRes.rgb;
    cachedSkyVis = sunRes.skyVis;
    skyProbePending = false;
  }
  if (UC_ENABLE_LUNAR && uc.moonDirLux.w > 0.0) {
    let moonRes = ucAnalyticOneLight(
      relPos, viewDir, up, hKm, dh, eval,
      uc.moonDirLux.xyz, uc.moonColor.rgb, uc.moonDirLux.w,
      true, footprintM, fract(jitter + 0.5), curT, cachedSkyVis, skyProbePending, deepStormSub,
      min(tapCount, 4u), 0u, 1.0, nearWeather, hasNearWeather, gCtx
    );
    L += moonRes.rgb;
  }
  return L;
}
