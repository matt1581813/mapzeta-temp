// Unified atmosphere-coupled realtime cloud lighting:
//   - Energy-conserving dual HG + Draine liquid-droplet phase (from shaderLibrary/scatteringUtils.wgsl)
//   - World-locked 3D Cloud Light-Field Froxel + 32-bounce Monte Carlo distilled Tiny MLP multi-scattering
//   - Crisp near micro-shadow taps (0/1/2 taps inside Froxel) + Schneider Beer-Powder relief
//   - Cool-blue shaded sky cavities + Lambertian Earth ground bounce
// (Unbiased Monte Carlo Teacher backend lives in unifiedCloudTeacher.wgsl and compiles lazily on demand.)

@group(2) @binding(0) var ucLightGridTex: texture_3d<f32>;

struct UcLightGridSample {
  tauMacro: f32,
  msSunIso: f32,
  msSunFwd: f32,
  skyVis: f32,
  weight: f32,
};

// World-grid-snapped 3D trilinear fetch into the precomputed Tiny-MLP Light-Field Froxel.
// Returns weight=0 outside coverage, at orbital altitudes (> 20 km), or for secondary moonlight during daytime.
fn ucSampleLightGrid(relPos: vec3f, hM: f32, isLunar: bool) -> UcLightGridSample {
  let activeW = uc.lightGridOrigin.z;
  let primaryIsLunar = uc.lightGridOrigin.w < 0.5;
  if (activeW <= 0.001 || isLunar != primaryIsLunar) {
    return UcLightGridSample(0.0, 0.0, 0.0, 1.0, 0.0);
  }
  let uFromC = dot(relPos, uc.lightGridAxisX.xyz) - uc.lightGridOrigin.x;
  let vFromC = dot(relPos, uc.lightGridAxisY.xyz) - uc.lightGridOrigin.y;
  let tx = uFromC * uc.lightGridAxisX.w + 0.5;
  let ty = vFromC * uc.lightGridAxisY.w + 0.5;
  let tz = (hM - uc.lightGridMeta.x) * uc.lightGridMeta.y;
  let horizNorm = max(abs(tx - 0.5), abs(ty - 0.5)) * 2.0;
  let vertNorm = abs(tz - 0.5) * 2.0;
  if (horizNorm >= 1.0 || vertNorm >= 1.06) {
    return UcLightGridSample(0.0, 0.0, 0.0, 1.0, 0.0);
  }
  let wHoriz = 1.0 - smoothstep(uc.lightGridMeta.w, 0.99, horizNorm);
  let wVert = 1.0 - smoothstep(0.94, 1.06, vertNorm);
  let w = activeW * wHoriz * wVert;
  if (w <= 0.004) {
    return UcLightGridSample(0.0, 0.0, 0.0, 1.0, 0.0);
  }
  let uvw = clamp(vec3f(tx, ty, tz), vec3f(0.005), vec3f(0.995));
  let raw = textureSampleLevel(ucLightGridTex, ucClampLinear, uvw, 0.0);
  return UcLightGridSample(max(0.0, raw.x), max(0.0, raw.y), max(0.0, raw.z), clamp(raw.w, 0.04, 1.0), w);
}

// Dual HG+Draine phase matching liquid cloud droplet Mie scattering (crisp silver lining + clean backscatter).
fn ucCloudPhase(cosTheta: f32, orderAtten: f32) -> f32 {
  let hgFwd = mzHenyeyGreensteinPhase(0.92 * orderAtten, cosTheta);
  let draine = mzDrainePhase(cosTheta, 0.55567 * orderAtten, 21.9955);
  let basePhase = mix(hgFwd, draine, 0.52);
  let backLobe = mzHenyeyGreensteinPhase(-0.34 * orderAtten, cosTheta);
  return mix(basePhase, backLobe, 0.18);
}

// Physically decoupled multi-scattering sun response returning vec2f(lowOrder, highOrder):
//   - x (lowOrder):  orders 0..1 direct directional sunlight + crisp Mie forward silver lining (Beer-Powder applies here!)
//   - y (highOrder): orders 2..4 + similarity diffuse + deep subsurface internal glow (stays luminous & velvety inside thick clouds!)
fn ucMultiScatterSplit(tau: f32, cosTheta: f32, msGain: f32, heightFrac: f32, muLight: f32) -> vec2f {
  let u = clamp(cosTheta * 0.5 + 0.5, 0.0, 1.0) * 512.0;
  let i0 = min(u32(u), 511u);
  let p14 = mix(ucPhaseLut.entries[i0], ucPhaseLut.entries[i0 + 1u], u - f32(i0));
  let a = 0.68 * clamp(msGain, 0.55, 1.38);
  let a2 = a * a;
  let lowOrder =
    exp(-tau) * ucCloudPhase(cosTheta, 1.0) +
    a * exp(-tau * 0.44) * p14.x;
  let midHighOrders =
    a2 * exp(-tau * 0.1936) * p14.y +
    (a2 * a) * exp(-tau * 0.085184) * p14.z +
    (a2 * a2) * exp(-tau * 0.03748096) * p14.w;
  let sunlitCheek = exp(-tau * 0.20);
  let baseFace = mix(0.46, 1.0, pow(max(0.0, muLight), 0.34));
  let sunLitFace = mix(baseFace, 1.0, sunlitCheek * 0.80);
  let crownLift = mix(mix(0.66, 1.22, sunlitCheek), 1.26, smoothstep(0.08, 0.78, heightFrac));
  // Anisotropic forward subsurface penetration lets thick backlit cloud tops & crests glow richly from within.
  let fwdSub = 1.0 + 0.42 * pow(max(0.0, cosTheta * 0.5 + 0.5), 2.2) * exp(-tau * 0.14);
  let highOrderDiffuse = 0.34 * msGain * sunLitFace * crownLift * fwdSub * exp(-tau * 0.155);
  let deepSlab = 0.072 * msGain * (1.0 / (1.0 + 0.085 * tau));
  return vec2f(lowOrder, midHighOrders + highOrderDiffuse + deepSlab);
}

// Jittered exponential cone shadow march (starts tight at 20 m to carve crisp cauliflower & underside self-shadows,
// reaches out to ~2.2 km for realistic inter-cloud shading & undulating dark cloud bases).
// Single-path lean ucEvaluateShadowSigma cuts 3D reads in half with ZERO extra VGPR or function duplication:
//   - taps 0-1 (22/62 m): full curl + shape0 (+ fine detail on tap 0), reusing primary nearWeather
//   - tap 2 (155 m): 1-ch shape0 reusing nearWeather (155 m < 0.35% of 46-88 km weather period!)
//   - taps 3-4 (380/920 m): 2-fetch shadow weather + 1-ch shape0 (skips 4-ch RGBA8 ucCurlTex)
//   - tap 5 (2150 m, width 1.3 km): pure 2D macro expectation (ZERO 3D texture reads!)
// Unified shadow-cone + optional upward sky-visibility probe sharing ONE static ucEvaluateShadowSigma call site
// (cuts static shadow-field code size & register footprint in half) and using branchless/switch tap tables
// instead of dynamically indexed local arrays (zero local-memory spill on Lovelace SMs).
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
  doSkyProbe: bool,
  nearOnlyGrid: bool
) -> vec3f {
  // On 2-tap low tier or high-altitude orbital handoff (> 18 km), select uniform-driven km-scale taps inline.
  // When nearOnlyGrid == true, the World-Locked 3D Light-Field Froxel owns >=120 m macro occlusion & skyVis,
  // so primary ray only runs 1..2 ultra-lean near micro-shadow taps (0..115 m) reusing nearWeather!
  let wideLowTaps = !nearOnlyGrid && (UC_LOW_TIER || UC_HIGH_ALT_MARCH || tapCount <= 2u);
  let kmOrbShadow =
    !nearOnlyGrid &&
    !UC_LOW_TIER &&
    !UC_LOW_ALT_MARCH &&
    (UC_HIGH_ALT_MARCH || (tapCount <= 2u && uc.cameraUp.w > 18000.0 && uc.globalCloud.x > 0.5));
  let ang = jitter * 6.2831853;
  let ca = cos(ang);
  let sa = sin(ang);
  // Tighter QMC radial jitter (±4.5%) & compact 2.8 deg cone spread minimize per-sample shadow variance
  // while remaining 100% unbiased across static and moving frames (zero directional shadow shift on pan).
  let distJit = 0.955 + 0.09 * fract(jitter * 1.618034);

  var tauTotal = 0.0;
  var tauNear = 0.0;
  var sUp = 0.0;
  var exitedTop = false;
  var lastH = uc.cameraUp.w + ucHeightDelta(relPos);
  let effLoopTaps = select(0u, select(tapCount, min(tapCount, 2u), UC_LOW_TIER || UC_HIGH_ALT_MARCH || nearOnlyGrid), runShadow);
  let skyStart = select(0u, 1u, !UC_LOW_TIER && !UC_HIGH_ALT_MARCH && !nearOnlyGrid && doSkyProbe);
  let totalIter = skyStart + effLoopTaps;

  for (var iter = 0u; iter < totalIter; iter++) {
    let isSkyTap = !UC_LOW_TIER && !UC_HIGH_ALT_MARCH && !nearOnlyGrid && doSkyProbe && iter == 0u;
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
      if (nearOnlyGrid) {
        if (effLoopTaps == 1u) {
          // Medium tier: single crisp 42 m micro-self-shadow tap covering 0..115 m seamlessly into Froxel >=120 m.
          baseDist = 42.0;
          baseWidth = 112.0;
          o = vec2f(0.16, 0.12);
        } else {
          // High tier: 2-tap cauliflower micro-carving (24 m + 72 m, total span 114 m -> seamless into Froxel >=120 m).
          baseDist = select(72.0, 24.0, i == 0u);
          baseWidth = select(76.0, 38.0, i == 0u);
          o = select(vec2f(-0.24, 0.20), vec2f(0.18, 0.12), i == 0u);
        }
      } else if (wideLowTaps) {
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
      // Compute light tangent basis from uniform lightDir inside the tap so 6 VGPRs never remain live across ucEvaluateShadowSigma.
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
      useFine = UC_ENABLE_FINE_SHADOW && !UC_LOW_TIER && !UC_HIGH_ALT_MARCH && i < fineTaps && footprintM < uc.marchB.w * 0.72;
      let isLowShadow = UC_LOW_TIER || uc.marchB.w < 16.0;
      sampleCurl = !isLowShadow && i == 0u && !(nearOnlyGrid && effLoopTaps == 1u);
      sample3d = nearOnlyGrid || wideLowTaps || i < 4u;
      probeFp = max(footprintM, select(24.0 + d * 0.04, footprintM, useFine));
      let allowTap4Reuse = !UC_ENABLE_GLOBAL_DRIVE || uc.globalCloud.z < 0.5;
      reuseW = hasNearWeather && (nearOnlyGrid || wideLowTaps || i <= 3u || (i == 4u && allowTap4Reuse)) && !(kmOrbShadow && i == 1u);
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
      if (nearOnlyGrid || (i < 3u && (!wideLowTaps || i == 0u))) {
        tauNear += contrib;
      }
      // Deep inside optically thick cumulus bellies, direct multi-scatter octaves are < 0.003 of sky ambient.
      if (!nearOnlyGrid && !UC_LOW_TIER && !UC_HIGH_ALT_MARCH && i >= 3u && tauTotal > tauEarlyBreak) {
        break;
      }
    }
  }
  // Long-range low-sun overcast ceiling occlusion (skipped when Froxel already provides full macro occlusion!).
  if (!nearOnlyGrid && !UC_LOW_TIER && !UC_HIGH_ALT_MARCH && runShadow && allowFarOcc && !exitedTop && tauTotal < 24.0) {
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
  var sunOpen = 0.0;
  let hasDirect = ((directT.x * lightColor.x + directT.y * lightColor.y + directT.z * lightColor.z) * directScale) > 1e-6;
  let hM = hKm * 1000.0;
  let vdbLightMatch = (!isLunar && uc.sunDirLux.w > 0.0) || (isLunar && uc.sunDirLux.w <= 0.0);
  let vdbTau = select(0.0, eval.vdbSunTau, UC_ENABLE_VDB && vdbLightMatch);
  let subCloudMaskD = 1.0 - smoothstep(uc.shell.x - 220.0, uc.shell.x - 105.0, hM);
  let macroThick = select(eval.baseRelief, clamp(nearWeather.coverage * 0.72 + eval.baseRelief * 0.28, 0.0, 1.0), hasNearWeather);
  let colTau = mix(mix(12.0, 56.0, smoothstep(0.38, 0.96, macroThick)), 68.0, stormBase * subCloudMaskD);
  let stormDepthFrac = pow(max(0.0, 1.0 - eval.heightFrac), 1.65);
  let stormOverTau = storm * stormDepthFrac * colTau / max(0.28, max(0.0, muLight));

  let lg = ucSampleLightGrid(relPos, hM, isLunar);
  let useGridShadow = lg.weight >= 0.98;
  let shallowFade = select(
    1.0,
    1.0 - smoothstep(uc.shell.y - 420.0, uc.shell.y - 20.0, hM),
    UC_ENABLE_VDB && muLight >= 0.0 && eval.vdbWeight > 0.01
  );
  let inShadowBand = hasDirect && ((hM <= uc.shell.y - 20.0 && shallowFade > 0.01) || muLight < 0.0);
  let runShadow = inShadowBand && stormOverTau < 26.0;
  let heroTrim = UC_ENABLE_VDB && eval.vdbWeight > 0.72 && hM > uc.shell.x + 350.0;
  let farCloudTrim = footprintM > 36.0;
  let wantSkyNow = !UC_LOW_TIER && !UC_HIGH_ALT_MARCH && !useGridShadow && doSkyProbe && !farCloudTrim && curT >= 0.25;
  let inStormPannus = (hM < uc.shell.x - 140.0 && storm > 0.35) || stormOverTau >= 12.0;
  let highAltOrbView =
    !UC_LOW_ALT_MARCH &&
    (UC_HIGH_ALT_MARCH || (uc.cameraUp.w > 18000.0 && uc.globalCloud.x > 0.5 && uc.globalCloud.y > 0.01));
  // Smoothly cross-fade near micro-shadow tap into zero-tap local relief across footprintM 22..32 m
  // and curT 0.32..0.46 (inside Froxel interiors where 3D light grid owns multi-scatter, saving ~0.10 ms cleanly
  // with zero camera-centered boolean brightness rings!).
  let cheapNearW = select(
    max(smoothstep(22.0, 32.0, footprintM), 1.0 - smoothstep(0.32, 0.46, curT)),
    1.0,
    UC_LOW_TIER
  );
  let gridCheapNear = useGridShadow && cheapNearW >= 0.995;
  let needConeCall = select(runShadow || wantSkyNow, runShadow && !gridCheapNear, useGridShadow);
  var depthPair = vec2f(0.0);
  var sUp = 0.0;
  // Single static ucShadowConeAndSkyProbe call site keeps DXC/Tint from duplicating the shadow-density inline tree
  // (preserves peak Lovelace SM occupancy while using 0/1 ultra-lean near micro-shadow tap inside the Light-Field Froxel).
  if (needConeCall) {
    let gridNearTaps = 1u;
    let fallbackTaps = select(
      select(
        select(tapCount, min(tapCount, 4u), curT < 0.28 || heroTrim),
        min(tapCount, 2u),
        farCloudTrim
      ),
      min(tapCount, 2u),
      inStormPannus || highAltOrbView
    );
    let effTaps = select(fallbackTaps, gridNearTaps, useGridShadow);
    let tauBreak = select(select(30.0, 20.0, curT < 0.28), 12.0, inStormPannus);
    let coneRes = ucShadowConeAndSkyProbe(
      relPos, up, lightDir, footprintM, jitter, effTaps, fineTaps, nearWeather, hasNearWeather,
      !useGridShadow && !isLunar && !inStormPannus && !highAltOrbView && !farCloudTrim, tauBreak,
      ucConvectiveSuppression(highSunTrans), gCtx, runShadow, wantSkyNow, useGridShadow
    );
    if (useGridShadow) {
      let localNearEst = eval.sigma * 88.0 * mix(0.62, 1.38, eval.baseRelief);
      let nearBlend = mix(coneRes.x, localNearEst, cheapNearW);
      depthPair = vec2f(nearBlend + lg.tauMacro, nearBlend) * shallowFade;
    } else {
      let rawDepth = coneRes.xy * shallowFade;
      let gridDepth = vec2f(rawDepth.y + lg.tauMacro * shallowFade, rawDepth.y);
      depthPair = mix(rawDepth, gridDepth, lg.weight);
      sUp = coneRes.z;
    }
  } else if (useGridShadow) {
    let nearTau = select(
      select(0.0, eval.dimProfile * 4.0, inShadowBand),
      eval.sigma * 88.0 * mix(0.62, 1.38, eval.baseRelief),
      runShadow
    );
    depthPair = vec2f(nearTau + lg.tauMacro, nearTau) * shallowFade;
  } else if (inShadowBand && !runShadow) {
    // Under heavy nimbostratus/pannus where overhead storm column optical depth already exceeds 26 (exp(-26) < 5e-12),
    // direct sunlight is completely extinguished; skip the shadow cone with a zero-cost deepSlab estimate.
    depthPair = vec2f(eval.dimProfile * 12.0, eval.dimProfile * 4.0) * shallowFade;
  }

  var skyVis = preSkyVis;
  if (lg.weight > 0.004) {
    let mlpSkyVis = mix(0.56, 1.02, lg.skyVis);
    if (useGridShadow) {
      skyVis = select(mlpSkyVis, mix(mlpSkyVis, 0.67, 0.55), deepStormSub);
    } else {
      let baseSky = select(
        select(mix(0.66, 1.0, smoothstep(0.05, 0.85, eval.heightFrac)), 0.67, deepStormSub),
        mix(0.66, 1.0, exp(-sUp * 145.0)),
        wantSkyNow
      );
      skyVis = mix(baseSky, mlpSkyVis, lg.weight);
    }
  } else if (wantSkyNow) {
    let probedSkyVis = mix(0.66, 1.0, exp(-sUp * 145.0));
    let blendOut = select(0.0, smoothstep(14000.0, 22000.0, uc.cameraUp.w), !UC_LOW_ALT_MARCH && uc.globalCloud.x > 0.5 && uc.globalCloud.y > 0.01);
    skyVis = mix(probedSkyVis, mix(0.66, 1.0, smoothstep(0.05, 0.85, eval.heightFrac)), blendOut);
  } else if (skyVis < 0.0) {
    skyVis = select(mix(0.66, 1.0, smoothstep(0.05, 0.85, eval.heightFrac)), 0.67, deepStormSub);
  }

  if (hasDirect) {
    let directRad = directT * lightColor * directScale;
    let tau = depthPair.x * mix(1.0, 0.55, eval.vdbWeight) + vdbTau + stormOverTau;
    sunOpen = exp(-tau * 0.14);
    let tauNear = max(depthPair.y * mix(1.0, 0.45, eval.vdbWeight), vdbTau * 0.58);
    let cosTheta = dot(viewDir, lightDir);

    // Physically decoupled low-order direct vs high-order internal multi-scattering:
    //   - Beer-Powder carves bold sunlit sculptural relief on low-order scatter (orders 0-1)
    //   - High-order subsurface scatter (orders 2-4 + diffuse escape) stays luminous inside thick domes & glowing rims!
    let msPair = ucMultiScatterSplit(tau, cosTheta, uc.cloudDetail.z, eval.heightFrac, muLight);
    let solarEdgeCap = mix(2.6, 4.8, smoothstep(0.90, 0.996, cosTheta) * exp(-tau * 0.60));
    var lowScat = min(msPair.x, solarEdgeCap);
    var highScat = msPair.y;
    if (lg.weight > 0.004) {
      // Blend 32-bounce Monte Carlo distilled Tiny MLP 3D multi-scattering (captures lateral tower escape,
      // sunlit valley bounce, and anisotropic forward subsurface penetration) with crisp local near-skin sculpting.
      let fwdHem = pow(max(0.0, cosTheta * 0.5 + 0.5), 2.0);
      let skinOpen = mix(0.72, 1.22, exp(-tauNear * 0.34));
      let mlpHigh = (lg.msSunIso * 0.88 + lg.msSunFwd * (0.22 + 1.50 * fwdHem)) * UC_INV_PI * uc.cloudDetail.z * skinOpen;
      let stormDamp = mix(1.0, exp(-stormOverTau * 0.14), storm);
      highScat = mix(highScat, mix(highScat, mlpHigh * stormDamp, 0.62), lg.weight);
    }

    // Pre-baked VDB internal multi-directional AO enhances sculpted cauliflower crevices on direct light
    // while keeping high-order internal scatter softly diffused inside thick cumulus towers.
    lowScat *= mix(0.56, 1.08, eval.vdbAo);
    highScat *= mix(0.74, 1.06, eval.vdbAo);

    // Schneider Beer-Powder applied primarily to low-order scattering (only 18% to high-order internal glow!).
    let powderRaw = 1.0 - uc.cloudDetail.y * exp(-tauNear * 1.45 - eval.sigma * 14.0);
    let fwdRelease = smoothstep(0.14, 0.82, cosTheta);
    let powder = mix(powderRaw, 1.0, fwdRelease);
    let powderWeight = smoothstep(0.004, 0.028, eval.sigma);
    lowScat *= mix(1.0, powder, powderWeight);
    highScat *= mix(1.0, mix(1.0, powder, 0.18), powderWeight);

    // Sculpted sunlit billow relief (crisp creamy lobes without sand grain).
    let lobeReliefMask = smoothstep(0.12, 0.50, eval.heightFrac) * (1.0 - stormBase) * (1.0 - smoothstep(20.0, 74.0, footprintM));
    let lobeAmp = mix(0.10, 0.16, eval.vdbWeight) * uc.lowDetailCtrl.z;
    let lobeMicroShade = mix(1.0 - lobeAmp, 1.0 + lobeAmp, smoothstep(0.20, 0.84, eval.baseRelief));
    lowScat *= mix(1.0, lobeMicroShade, lobeReliefMask * (0.55 + 0.45 * sunOpen));
    highScat *= mix(1.0, mix(1.0, lobeMicroShade, 0.42), lobeReliefMask);

    // Zero-extra-fetch top-down crown volumetric dome sculpting (strictly on steep downward gaze > 21 deg so oblique
    // sunset/noon cloud-sea horizons never lose luminous golden ridge crests!).
    let viewDown = clamp(-dot(viewDir, up), 0.0, 1.0);
    let topDownMask = smoothstep(0.36, 0.84, viewDown) * smoothstep(0.22, 0.58, eval.heightFrac);
    if (topDownMask > 0.005) {
      let crownH = smoothstep(0.26, 0.88, eval.heightFrac);
      let macroCrest = select(0.5, clamp(nearWeather.coverage * 0.55 + nearWeather.cloudType * 0.45, 0.0, 1.0), hasNearWeather);
      let domeShape = clamp(eval.baseRelief * 0.44 + crownH * 0.22 + smoothstep(0.14, 0.84, eval.dimProfile) * 0.16 + macroCrest * 0.18, 0.0, 1.0);
      let domeContrast = mix(mix(0.48, 0.78, storm), 1.08, smoothstep(0.22, 0.82, domeShape));
      let noonTopDamp = mix(1.0, mix(0.80, 0.95, storm), smoothstep(0.38, 0.82, muLight) * smoothstep(0.55, 0.92, viewDown));
      let topMod = mix(1.0, domeContrast * noonTopDamp, topDownMask * (1.0 - eval.vdbWeight * 0.45));
      lowScat *= topMod;
      highScat *= mix(1.0, topMod, 0.55);
    }

    // Preserve rich golden-peach sunset subsurface warmth (avoid muddy 62% gray wash!) while letting deeply
    // shadowed cloud bellies transition cleanly into luminous cool-slate / sky-blue ambient.
    let lowSunW = 1.0 - smoothstep(0.05, 0.30, max(0.0, muLight));
    let directLuma = mzLuma(directRad);
    let warmSubTint = mix(vec3f(1.0), vec3f(1.08, 0.94, 0.80), lowSunW * 0.65);
    let fillColor = mix(directRad, vec3f(directLuma), lowSunW * 0.22) * warmSubTint;
    let directFrac = exp(-tau * 0.24);
    var lowColor = directRad;
    var highColor = mix(fillColor, directRad, directFrac * 0.45);
    if (stormBase > 0.001) {
      let stormLuma = mzLuma(highColor);
      // Deep multi-scattered light emerging beneath nimbostratus blends upper sky-hemisphere cool tint rather than warm direct beam.
      let stormCool = vec3f(stormLuma) * vec3f(0.82, 0.92, 1.10);
      lowColor = mix(lowColor, stormCool, stormBase * 0.55 * (1.0 - directFrac));
      highColor = mix(highColor, stormCool, stormBase * 0.68 * (1.0 - directFrac));
    }

    // Translucent forward silver/golden lining + grazing sunset subsurface wrap across sunlit cloud ridges & edges.
    let lowSun = smoothstep(-0.015, 0.05, muLight) * (1.0 - smoothstep(0.14, 0.38, muLight));
    let rimLobe = pow(max(0.0, cosTheta * 0.5 + 0.5), 2.2);
    let transRim = exp(-tauNear * 0.72) * (1.0 - exp(-tau * 1.65)) * pow(max(0.0, cosTheta), 3.0);
    let silverEdge = transRim * (0.28 + 0.36 * lowSun) * (1.0 - stormBase);
    let rimGlow = lowSun * directFrac * (1.0 - exp(-tauNear * 1.8)) * rimLobe * 0.36;

    L += lowColor * (lowScat + silverEdge) + highColor * (highScat + rimGlow);
  }

  // Evaluate ambient sky irradiance strictly AFTER ucShadowConeDepth & multi-scattering so skyIrr/canopyTint
  // never remain live across the 5-tap 3D shadow cone (exact bit-identical ambient math, lower peak VGPRs!).
  let skyUnit = ucSampleSkyIrradiance(hKm, muLight);
  // Two-stream overhead cloud-deck diffuse coupling (branchless, zero extra texture fetches; exact identity when effHighSunTrans == 1.0).
  let overDeck = select(clamp((1.0 - effHighSunTrans) * 1.42857, 0.0, 1.0), 0.0, isLunar);
  let skyBase = skyUnit * lightColor * lightLux * (1.0 + overDeck * 0.38);
  let lowWarm = 1.0 - smoothstep(0.04, 0.26, max(0.0, muLight));
  let dtNorm = directT / max(1e-4, max(directT.r, max(directT.g, directT.b)));
  let canopyTint = mix(vec3f(0.98, 0.99, 1.02), dtNorm * vec3f(1.04, 0.96, 0.90), lowWarm * 0.58);
  var skyIrr = mix(skyBase, vec3f(mzLuma(skyBase)) * canopyTint, overDeck * mix(0.68, 0.78, lowWarm));
  let lowMoon = select(0.0, 1.0 - smoothstep(0.06, 0.34, max(0.0, muLight)), isLunar);
  if (isLunar) {
    let rawLuma = mzLuma(skyIrr);
    // Lift severely attenuated low-elevation moonrise ambient sky fill with cool night-sky tone so clouds keep volume instead of turning charcoal.
    let lunarLuma = max(rawLuma, lightLux * (0.042 + 0.175 * lowMoon));
    let coolNightSky = mix(vec3f(0.84, 0.93, 1.16), vec3f(0.74, 0.86, 1.14), lowMoon);
    skyIrr = mix(skyIrr, vec3f(lunarLuma) * coolNightSky, mix(0.45, 0.72, lowMoon));
  }

  // Anisotropic cool-blue sky hemisphere ambient modulated by vertical exposure, Nubis cavity AO,
  // and zero-extra-fetch 3D underside billow sculpting:
  //   - Avoid quadruple-multiplying overlapping AO terms (heightAo * cavityAo * skyVis * underSculpt * vdbAo)
  //     which previously crushed thick sunlit-sky cumulus bases down to 11% ambient (storm-cloud coal black!).
  //   - Thin higher canopy / vaulted perlucidus gaps (high skyVis) glow bright pearlescent silvery-white;
  //   - Thick lower hanging bolsters stay luminous cool silver-slate with realistic lateral twilight sky fill.
  let baseZone = 1.0 - smoothstep(0.04, 0.48, eval.heightFrac);
  let densityRatio = clamp(eval.sigma / max(1e-4, UC_PEAK_SIGMA_BASE * max(0.05, uc.cloudShape.y)), 0.0, 1.25);
  let puffOpen = clamp(1.0 - (densityRatio * 0.44 + eval.baseRelief * 0.56), 0.0, 1.0);
  let thinVeilLift = mix(1.0, 1.28, smoothstep(0.74, 0.98, skyVis) * baseZone * (1.0 - eval.vdbWeight));
  let underSculpt = mix(
    1.0,
    mix(0.84, 1.34, smoothstep(0.16, 0.80, puffOpen)),
    baseZone * (1.0 - eval.vdbWeight * 0.50)
  ) * thinVeilLift;
  let heightAo = mix(0.74, 1.0, smoothstep(0.02, 0.58, eval.heightFrac));
  let cavityAo = mix(0.82, 1.0, 1.0 - eval.dimProfile * 0.30 * (1.0 - eval.heightFrac)) *
    mix(0.60, 1.0, eval.vdbAo);
  // Crisp clean ambient relief on Hero shaded faces (velvety cerulean shadows like clouds.gonchar.ai).
  let heroSkyReliefW = eval.vdbWeight * (1.0 - smoothstep(22.0, 76.0, footprintM));
  let heroSkyRelief = mix(1.0, mix(0.80, 1.14, smoothstep(0.18, 0.84, eval.baseRelief)), heroSkyReliefW);
  var skyFactor = heightAo * cavityAo * skyVis * underSculpt * heroSkyRelief;
  let viewDownSky = clamp(-dot(viewDir, up), 0.0, 1.0);
  if (viewDownSky > 0.25 && eval.heightFrac > 0.20) {
    let topSkyDome = clamp(eval.baseRelief * 0.56 + eval.heightFrac * 0.24 + smoothstep(0.14, 0.84, eval.dimProfile) * 0.20, 0.0, 1.0);
    skyFactor *= mix(1.0, mix(0.62, 1.04, smoothstep(0.22, 0.80, topSkyDome)), smoothstep(0.25, 0.82, viewDownSky) * smoothstep(0.20, 0.56, eval.heightFrac));
  }
  let highDay = select(0.0, smoothstep(0.14, 0.52, muLight), !isLunar);
  // Couple upper-lobe sky hemisphere fill gently with solar openness (sunlit cauliflower rims read airier,
  // deep shadowed creases stay cooler & sculpted); strictly neutral at cloud bases, twilight, night, and storms.
  let sunSkyMask = highDay * (1.0 - stormBase) * smoothstep(0.08, 0.45, eval.heightFrac);
  let sunSkyLo = clamp(1.0 - 0.18 * uc.lowDetailCtrl.z, 0.72, 1.0);
  let sunSkyHi = 1.0 + 0.16 * uc.lowDetailCtrl.z;
  skyFactor *= mix(1.0, mix(sunSkyLo, sunSkyHi, sunOpen), sunSkyMask);
  let twilight = select(0.0, smoothstep(-0.08, 0.08, muLight) * (1.0 - smoothstep(0.08, 0.28, muLight)), !isLunar);
  let duskWrap = select(
    0.0,
    smoothstep(0.06, -0.04, muLight) * smoothstep(-0.14, -0.05, muLight),
    !isLunar
  );
  if (isLunar) {
    // Moonlight sky irradiance is much dimmer relative to direct moonlit rims under AgX auto-exposure;
    // keep deep-indigo underside readable instead of crushing into pitch-black holes, especially during low moonrise.
    let lunarFloor = mix(0.44, 0.78, lowMoon) * mix(baseZone, 1.0, lowMoon * 0.72);
    skyFactor = max(skyFactor, lunarFloor * underSculpt * mix(0.58, 1.0, eval.vdbAo));
  } else {
    // At golden hour / twilight, bright low-elevation horizon sky & cloud-to-cloud lateral scatter illuminate
    // cloud undersides horizontally (bypassing overhead skyVis blockage while preserving cavity/pillow relief).
    if (twilight > 0.001) {
      let lateralFill = twilight * 0.44 * baseZone * cavityAo * underSculpt;
      skyFactor = max(skyFactor, lateralFill);
    }
    if (duskWrap > 0.001) {
      // Civil-twilight ("blue hour") clouds are cool deep slate-blue with sculpted canopy relief, NOT flat magenta fog:
      // neutralize excess ozone Chappuis purple tint in skyIrr and preserve crown-to-trough depth contrast!
      let duskLuma = mzLuma(skyIrr);
      skyIrr = mix(skyIrr, vec3f(duskLuma) * vec3f(0.76, 0.92, 1.24), duskWrap * 0.64);
      let duskSculpt = mix(0.48, 1.32, clamp(eval.heightFrac * 0.52 + eval.baseRelief * 0.48, 0.0, 1.0));
      skyFactor *= mix(1.0, duskSculpt, duskWrap * 0.85);
    }
  }
  let blueSkyWeight = clamp(1.0 - overDeck * 0.65 - stormBase * 0.34, 0.0, 1.0);
  var cavityTint = mix(vec3f(1.0), vec3f(0.74, 0.87, 1.24), highDay * (1.0 - min(1.0, skyFactor)) * 0.82 * blueSkyWeight);
  cavityTint = mix(cavityTint, vec3f(0.82, 0.88, 1.18), twilight * (1.0 - min(1.0, skyFactor)) * 0.62 * blueSkyWeight);
  if (duskWrap > 0.001) {
    cavityTint = mix(cavityTint, vec3f(0.74, 0.90, 1.26), duskWrap * (1.0 - min(1.0, skyFactor * 0.75)) * 0.55);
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
    // Deep nimbostratus undersides sit beneath an opaque overcast canopy with cool steel-slate lateral bounce.
    skyIrr = mix(skyIrr, vec3f(stormSkyLuma) * vec3f(0.80, 0.91, 1.12), stormBase * 0.90);
    skyIrr *= mix(1.0, 0.44, stormBase);
  }
  let skyAmbientScale = mix(0.68, 1.08, twilight);
  L += skyIrr * (UC_INV_PI * skyAmbientScale * uc.cloudDetail.w) * skyFactor * cavityTint;

  // Earth ground albedo bounce gently lifts underside relief of thick cloud decks:
  // reuses directT / skyUnit already sampled for this step (0 extra LUT fetches, 0 extra VGPRs).
  if (!UC_LOW_TIER && uc.cloudExtra.x > 0.001 && uc.marchB.w >= 16.0) {
    let gndSunT = directT * 0.94;
    let gndSky = skyUnit * (0.96 * mix(1.0, 0.42, storm));
    let baseShadowAtten = (1.0 - 0.42 * eval.macroCov) * select(highSunTrans, 1.0, isLunar);
    let cloudShadowAtten = mix(baseShadowAtten, 0.18, storm);
    let gndIrr = (gndSunT * max(0.0, muLight) * cloudShadowAtten + gndSky) * lightColor * lightLux;
    let baseVisAnalytic = exp(-eval.heightFrac * 2.3) * mix(1.0, 0.56, eval.dimProfile * eval.heightFrac) *
      mix(1.0, mix(0.78, 1.24, puffOpen), baseZone);
    let gndVisMlp = clamp(0.985 - lg.skyVis, 0.04, 0.94) * mix(1.0, mix(0.78, 1.24, puffOpen), baseZone);
    let baseVis = mix(baseVisAnalytic, gndVisMlp, lg.weight * 0.68);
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
    uc.temporal.w > 0.5 &&
    curT >= 0.18;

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
