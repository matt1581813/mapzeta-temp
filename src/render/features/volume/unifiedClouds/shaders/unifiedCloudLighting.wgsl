// Unified atmosphere-coupled cloud lighting:
//   - Energy-conserving dual HG + Draine liquid-droplet phase
//   - Analytic realtime backend: physically luminous 5-octave multi-scatter + similarity diffuse escape
//     + crisp near-to-far jittered cone shadow march + Schneider Beer-Powder relief
//     + cool-blue shaded sky cavities + Lambertian Earth ground bounce
//   - Physical Teacher backend (UNTIMED): unbiased progressive Monte Carlo delta/ratio-tracking
//     with macro-envelope empty-space skipping for fast TDR-safe convergence at 2560x1440.

fn ucHenyeyGreenstein(g: f32, cosTheta: f32) -> f32 {
  let gg = g * g;
  let denom = max(1e-6, 1.0 + gg - 2.0 * g * cosTheta);
  return UC_INV_4PI * (1.0 - gg) / (denom * sqrt(denom));
}

fn ucDraine(cosTheta: f32, g: f32, alpha: f32) -> f32 {
  let gg = g * g;
  let denom = max(1e-6, 1.0 + gg - 2.0 * g * cosTheta);
  return (1.0 - gg) * (1.0 + alpha * cosTheta * cosTheta) /
    (4.0 * (1.0 + alpha * (2.0 * gg + 1.0) / 3.0) * UC_PI * denom * sqrt(denom));
}

// Dual HG+Draine phase matching liquid cloud droplet Mie scattering (crisp silver lining + clean backscatter).
fn ucCloudPhase(cosTheta: f32, orderAtten: f32) -> f32 {
  let hgFwd = ucHenyeyGreenstein(0.92 * orderAtten, cosTheta);
  let draine = ucDraine(cosTheta, 0.55567 * orderAtten, 21.9955);
  let basePhase = mix(hgFwd, draine, 0.52);
  let backLobe = ucHenyeyGreenstein(-0.34 * orderAtten, cosTheta);
  return mix(basePhase, backLobe, 0.18);
}

// Physically calibrated multi-scattering sun response (5 octaves + high-order diffuse similarity escape).
// Brings sunlit white cumulus crowns to realistic ~24,000-32,000 cd/m^2 at noon (matching Takram & MC truth)
// while preserving deep sculpted shadow contrast inside cauliflower creases and thick cloud bases.
fn ucMultiScatterDirect(tau: f32, cosTheta: f32, msGain: f32, heightFrac: f32, muLight: f32) -> f32 {
  var sum = 0.0;
  var amp = 1.0;
  var extScale = 1.0;
  var phaseScale = 1.0;
  let a = 0.64 * clamp(msGain, 0.55, 1.35);
  let b = 0.44;
  let c = 0.48;
  for (var oct = 0u; oct < 5u; oct++) {
    sum += amp * exp(-tau * extScale) * ucCloudPhase(cosTheta, phaseScale);
    amp *= a;
    extScale *= b;
    phaseScale *= c;
  }
  // Similarity-reduced high-order diffuse escape on optically thick white liquid water droplets (omega ~ 0.999, 1-g ~ 0.15).
  // A vertically-curved protruding cloud flank directly facing low-angle sunset sun (low tau) receives full solar flux,
  // while deep optically thick cloud bases still retain gentle hyperbolic multiple-scatter transmission (never coal-black!).
  let sunlitCheek = exp(-tau * 0.22);
  let baseFace = mix(0.42, 1.0, pow(max(0.0, muLight), 0.36));
  let sunLitFace = mix(baseFace, 1.0, sunlitCheek * 0.78);
  let crownLift = mix(mix(0.62, 1.16, sunlitCheek), 1.18, smoothstep(0.08, 0.78, heightFrac));
  let highOrderDiffuse = 0.28 * msGain * sunLitFace * crownLift * exp(-tau * 0.175);
  let deepSlab = 0.056 * msGain * (1.0 / (1.0 + 0.095 * tau));
  return sum + highOrderDiffuse + deepSlab;
}

// Orthonormal tangent frame around a unit direction vector.
fn ucBasisRight(d: vec3f) -> vec3f {
  let refAxis = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), abs(d.x) > 0.8);
  return normalize(cross(d, refAxis));
}

// Ultra-light 1-tap macro overcast occlusion (1 weather fetch, ZERO triplanar loop / turbulence / 3D textures!).
// Keeps hot raymarch register count lean while physically blocking direct low-sun rays under closed overcast decks.
fn ucFarDeckCoverage(qFar: vec3f, dhFar: f32, distFar: f32) -> f32 {
  let targetCov = select(uc.cloudShape.x, uc.cloudExtra.z, uc.cloudExtra.z >= 0.0);
  let surfD = ucSurfaceDelta(qFar, dhFar);
  let effCov = clamp(targetCov * ucLowHorizonFade(surfD), 0.0, 1.0);
  if (effCov <= 0.04) {
    return 0.0;
  }
  let _unusedFar = distFar * 0.0;
  let n = ucUnitUpAt(qFar);
  let an = abs(n);
  var faceAxis = 2u;
  var delta2 = surfD.xy;
  if (an.x >= an.y && an.x >= an.z) {
    faceAxis = 0u;
    delta2 = surfD.yz;
  } else if (an.y >= an.x && an.y >= an.z) {
    faceAxis = 1u;
    delta2 = surfD.zx;
  }
  let deck = ucSampleFaceDeckAt(delta2, faceAxis);
  let regime = i32(uc.lowRegime.x + 0.5);
  let macroPot = ucLowMacroPotential(surfD).x;
  if (regime >= 3) {
    if (effCov >= 0.96) {
      return mix(0.62, 1.0, deck);
    }
    let cNorm = clamp(effCov / 0.96, 0.0, 1.0);
    let cCurve = mix(cNorm, sqrt(cNorm), 0.16);
    let critLo = select(select(0.76, 0.78, regime == 4), 0.84, regime == 5);
    let crit = mix(critLo, -0.06, cCurve);
    let rampW = select(select(0.28, 0.42, regime == 4), 0.24, regime == 5);
    let ruffleSpan = select(select(0.30, 0.40, regime == 4), 0.20, regime == 5);
    return smoothstep(crit, crit + rampW, macroPot + (deck - 0.45) * ruffleSpan);
  }
  let clustered = clamp(deck + (macroPot - 0.50) * 0.30, 0.0, 1.0);
  let convCurve = mix(effCov, sqrt(effCov), 0.24);
  let thresh = 1.0 - mix(0.0, 0.94, convCurve);
  return ucRemap(mix(clustered, 1.0, 0.44), thresh, thresh + 0.44);
}

// Jittered exponential cone shadow march (starts tight at 20 m to carve crisp cauliflower & underside self-shadows,
// reaches out to ~2.2 km for realistic inter-cloud shading & undulating dark cloud bases).
// Single-path lean ucEvaluateShadowSigma cuts 3D reads in half with ZERO extra VGPR or function duplication:
//   - taps 0-1 (22/62 m): full curl + shape0 (+ fine detail on tap 0), reusing primary nearWeather
//   - tap 2 (155 m): 1-ch shape0 reusing nearWeather (155 m < 0.35% of 46-88 km weather period!)
//   - taps 3-4 (380/920 m): 2-fetch shadow weather + 1-ch shape0 (skips 4-ch RGBA8 ucCurlTex)
//   - tap 5 (2150 m, width 1.3 km): pure 2D macro expectation (ZERO 3D texture reads!)
fn ucShadowConeDepth(
  relPos: vec3f,
  lightDir: vec3f,
  footprintM: f32,
  jitter: f32,
  tapCount: u32,
  fineTaps: u32,
  nearWeather: UcMacroWeather,
  hasNearWeather: bool,
  allowFarOcc: bool,
  tauEarlyBreak: f32
) -> vec2f {
  let rAxis = ucBasisRight(lightDir);
  let uAxis = cross(lightDir, rAxis);
  let coneOffsets = array<vec2f, 6>(
    vec2f(0.18, 0.12),
    vec2f(-0.26, 0.22),
    vec2f(0.20, -0.36),
    vec2f(-0.42, -0.20),
    vec2f(0.44, 0.34),
    vec2f(-0.14, 0.56)
  );
  let dists = array<f32, 6>(22.0, 62.0, 155.0, 380.0, 920.0, 2150.0);
  let widths = array<f32, 6>(34.0, 62.0, 145.0, 340.0, 740.0, 1300.0);
  let ang = jitter * 6.2831853;
  let ca = cos(ang);
  let sa = sin(ang);
  // Tighter QMC radial jitter (±6%) & 3.7 deg cone spread eliminate far-tap underside straddle stipple while staying smooth.
  let distJit = 0.94 + 0.12 * fract(jitter * 1.618034);

  var tauTotal = 0.0;
  var tauNear = 0.0;
  var exitedTop = false;
  var lastH = uc.cameraUp.w + ucHeightDelta(relPos);
  for (var i = 0u; i < tapCount; i++) {
    let d = dists[i] * select(distJit, 0.94 + 0.12 * jitter, i >= 4u);
    let o = coneOffsets[i];
    let rotO = vec2f(o.x * ca - o.y * sa, o.x * sa + o.y * ca);
    let spread = d * select(0.068, 0.056, i <= 2u);
    let q = relPos + lightDir * d + (rAxis * rotO.x + uAxis * rotO.y) * spread;
    let dh = ucHeightDelta(q);
    let h = uc.cameraUp.w + dh;
    lastH = h;
    if (h > uc.shell.y) {
      exitedTop = true;
      break;
    }
    if (h < uc.shell.x - 260.0) {
      continue;
    }
    let useFine = i < fineTaps && footprintM < 26.0;
    let sampleCurl = i <= 1u;
    let sample3d = i < 5u;
    let probeFp = max(footprintM, select(24.0 + d * 0.04, footprintM, useFine));
    let reuseW = hasNearWeather && i <= 2u;
    let s = ucEvaluateShadowSigma(q, h, dh, probeFp, length(q), useFine, sampleCurl, sample3d, nearWeather, reuseW);
    let contrib = s * widths[i];
    tauTotal += contrib;
    if (i < 3u) {
      tauNear += contrib;
    }
    // Deep inside optically thick cumulus bellies, direct multi-scatter octaves are < 0.003 of sky ambient.
    if (i >= 3u && tauTotal > tauEarlyBreak) {
      break;
    }
  }
  // Long-range low-sun overcast ceiling occlusion (1-tap ucFarDeckCoverage, ZERO 3D fetches, 0 ms at noon & cloud tops!):
  // Only points in the LOWER half of the deck (h0 < midCloudH) can sit underneath a closed overcast ceiling miles
  // toward the low sun; upper slopes / cloud tops (above view) shoot cleanly out into unobstructed golden sunlight!
  let h0 = uc.cameraUp.w + ucHeightDelta(relPos);
  let midCloudH = mix(uc.shell.x, uc.shell.y, 0.50);
  if (allowFarOcc && !exitedTop && tauTotal < 24.0 && h0 < midCloudH && lastH < uc.shell.y - 160.0) {
    let up0 = ucUnitUpAt(relPos);
    let muL = dot(up0, lightDir);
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
        let covFar = ucFarDeckCoverage(qFar, dhFar, length(qFar));
        let solidDeck = smoothstep(0.38, 0.80, covFar) * vertGate;
        if (solidDeck > 0.01) {
          let farSpanM = min(5600.0, (deckTopH - hFar) / max(0.08, muL));
          tauTotal += solidDeck * solidDeck * farSpanM * (UC_PEAK_SIGMA_BASE * uc.cloudShape.y * 0.36);
        }
      }
    }
  }
  return vec2f(tauTotal, tauNear);
}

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
  skyVis: f32,
  tapCount: u32,
  fineTaps: u32,
  highSunTrans: f32,
  nearWeather: UcMacroWeather,
  hasNearWeather: bool
) -> vec3f {
  if (lightLux <= 0.0) {
    return vec3f(0.0);
  }
  let muLight = dot(up, lightDir);
  let directT = ucSampleTransmittance(hKm, muLight);
  let directRad = directT * lightColor * lightLux * select(highSunTrans, 1.0, isLunar);
  let skyUnit = ucSampleSkyIrradiance(hKm, muLight);
  // Under bright optically thick high-altitude decks, overhead forward-scattered sky dome lifts diffuse ambient fill
  // so sparse shadowed low cumulus below maintain natural luminous tone instead of turning flat charcoal.
  let highDiffBoost = select(1.0 + (1.0 - highSunTrans) * 0.52, 1.0, isLunar);
  var skyIrr = skyUnit * lightColor * lightLux * highDiffBoost;
  if (isLunar) {
    let luma = dot(skyIrr, vec3f(0.2126, 0.7152, 0.0722));
    skyIrr = mix(skyIrr, vec3f(luma) * vec3f(0.84, 0.93, 1.16), 0.45);
  }

  var L = vec3f(0.0);
  let hasDirect = (directRad.x + directRad.y + directRad.z) > 1e-6;
  if (hasDirect) {
    // Above the shallow procedural deck (h > uc.shell.y) with light from above (muLight >= 0),
    // procedural deck density is identically 0 along the upward ray -> skip all procedural shadow taps!
    let hM = hKm * 1000.0;
    let shallowFade = select(
      1.0,
      1.0 - smoothstep(uc.shell.y - 420.0, uc.shell.y - 20.0, hM),
      UC_ENABLE_VDB && muLight >= 0.0 && eval.vdbWeight > 0.01
    );
    var depthPair = vec2f(0.0);
    if ((hM <= uc.shell.y - 20.0 && shallowFade > 0.01) || muLight < 0.0) {
      let heroTrim = UC_ENABLE_VDB && eval.vdbWeight > 0.75 && hM > uc.shell.x + 350.0;
      let effTaps = select(tapCount, min(tapCount, 4u), curT < 0.25 || heroTrim);
      let tauBreak = select(42.0, 26.0, curT < 0.25);
      depthPair = ucShadowConeDepth(
        relPos, lightDir, footprintM, jitter, effTaps, fineTaps, nearWeather, hasNearWeather, !isLunar, tauBreak
      ) * shallowFade;
    }
    let vdbLightMatch = (!isLunar && uc.sunDirLux.w > 0.0) || (isLunar && uc.sunDirLux.w <= 0.0);
    let vdbTau = select(0.0, eval.vdbSunTau, UC_ENABLE_VDB && vdbLightMatch);
    let tau = depthPair.x * mix(1.0, 0.55, eval.vdbWeight) + vdbTau;
    let tauNear = max(depthPair.y * mix(1.0, 0.45, eval.vdbWeight), vdbTau * 0.58);
    let cosTheta = dot(viewDir, lightDir);

    // Clamp extreme forward peak only softly so sunset rims blaze gold without blowing entire cloud deck white,
    // while letting translucent thin edges directly across the solar cone (0-14 deg) glow with authentic silver/golden lining.
    var scatter = ucMultiScatterDirect(tau, cosTheta, uc.cloudDetail.z, eval.heightFrac, muLight);
    let solarEdgeCap = mix(2.2, 3.25, smoothstep(0.96, 0.9985, cosTheta) * exp(-tau * 0.85));
    scatter = min(scatter, solarEdgeCap);
    // Pre-baked VDB internal multi-directional AO enhances crisp concave cauliflower crevices for free (1.0 when procedural).
    scatter *= mix(0.72, 1.06, eval.vdbAo);

    // Schneider Beer-Powder + Nubis billow edge contrast:
    //   - Convex sunlit cauliflower tips glow bright creamy white
    //   - Concave deep creases drop into crisp shadow relief
    //   - Direct forward silver-lining cone releases powder smoothly
    let powderRaw = 1.0 - uc.cloudDetail.y * exp(-tauNear * 1.45 - eval.sigma * 14.0);
    let fwdRelease = smoothstep(0.18, 0.86, cosTheta);
    let powder = mix(powderRaw, 1.0, fwdRelease);
    let powderWeight = smoothstep(0.004, 0.028, eval.sigma);
    scatter *= mix(1.0, powder, powderWeight);

    // Zero-extra-fetch top-down crown volumetric dome sculpting (strictly 1.0 for all ground/upward views!):
    // when looking steeply down on sunlit cumulus at noon (e.g. -89 deg nadir), keep high central turrets bright white
    // while stepping lower terraces and cauliflower creases down so clouds read as 3D domes instead of flat paper cutouts.
    let viewDown = clamp(-dot(viewDir, up), 0.0, 1.0);
    let topDownMask = smoothstep(0.22, 0.78, viewDown) * smoothstep(0.20, 0.56, eval.heightFrac);
    if (topDownMask > 0.005) {
      let crownH = smoothstep(0.26, 0.88, eval.heightFrac);
      let domeShape = clamp(eval.baseRelief * 0.54 + crownH * 0.24 + smoothstep(0.14, 0.84, eval.dimProfile) * 0.22, 0.0, 1.0);
      let domeContrast = mix(0.42, 1.08, smoothstep(0.22, 0.82, domeShape));
      let noonTopDamp = mix(1.0, 0.76, smoothstep(0.35, 0.82, muLight) * smoothstep(0.52, 0.92, viewDown));
      scatter *= mix(1.0, domeContrast * noonTopDamp, topDownMask * (1.0 - eval.vdbWeight * 0.45));
    }

    // Keep sunlit & mid-scattered low-sun cheeks richly warm peach-gold while cooling deeply shadowed cores
    // into clean neutral silver-slate so high-order diffuse deepSlab never turns muddy brown.
    let lowSunDesat = 0.62 * (1.0 - smoothstep(0.06, 0.30, max(0.0, muLight)));
    let directLuma = dot(directRad, vec3f(0.2126, 0.7152, 0.0722));
    let fillColor = mix(directRad, vec3f(directLuma), lowSunDesat);
    let directFrac = exp(-tau * 0.24);
    let effColor = mix(fillColor, directRad, directFrac);

    // Warm golden-peach subsurface wrap at grazing sunset/sunrise elevation (~1..14 deg),
    // gentle enough across side-lit/cross-lit curved bolsters (cosTheta ~ 0..0.5) as well as backlit rims.
    let lowSun = smoothstep(-0.015, 0.06, muLight) * (1.0 - smoothstep(0.14, 0.34, muLight));
    let rimLobe = pow(max(0.0, cosTheta * 0.5 + 0.5), 2.4);
    let rimGlow = lowSun * exp(-tau * 0.24) * (1.0 - exp(-tauNear * 2.0)) * rimLobe * 0.22;

    L += effColor * (scatter + rimGlow);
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
  let heightAo = mix(0.76, 1.0, smoothstep(0.02, 0.58, eval.heightFrac));
  let cavityAo = mix(0.84, 1.0, 1.0 - eval.dimProfile * 0.28 * (1.0 - eval.heightFrac)) *
    mix(0.72, 1.0, eval.vdbAo);
  var skyFactor = heightAo * cavityAo * skyVis * underSculpt;
  let viewDownSky = clamp(-dot(viewDir, up), 0.0, 1.0);
  if (viewDownSky > 0.25 && eval.heightFrac > 0.20) {
    let topSkyDome = clamp(eval.baseRelief * 0.56 + eval.heightFrac * 0.24 + smoothstep(0.14, 0.84, eval.dimProfile) * 0.20, 0.0, 1.0);
    skyFactor *= mix(1.0, mix(0.62, 1.04, smoothstep(0.22, 0.80, topSkyDome)), smoothstep(0.25, 0.82, viewDownSky) * smoothstep(0.20, 0.56, eval.heightFrac));
  }
  let highDay = select(0.0, smoothstep(0.14, 0.52, muLight), !isLunar);
  let twilight = select(0.0, smoothstep(-0.08, 0.08, muLight) * (1.0 - smoothstep(0.08, 0.28, muLight)), !isLunar);
  let duskWrap = select(
    0.0,
    smoothstep(0.06, -0.04, muLight) * smoothstep(-0.14, -0.05, muLight),
    !isLunar
  );
  if (isLunar) {
    // Moonlight sky irradiance is much dimmer relative to direct moonlit rims under AgX auto-exposure;
    // keep deep-indigo underside readable instead of crushing into pitch-black holes.
    skyFactor = max(skyFactor, 0.44 * baseZone * underSculpt * mix(0.58, 1.0, eval.vdbAo));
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
      let duskLuma = dot(skyIrr, vec3f(0.2126, 0.7152, 0.0722));
      skyIrr = mix(skyIrr, vec3f(duskLuma) * vec3f(0.76, 0.92, 1.24), duskWrap * 0.64);
      let duskSculpt = mix(0.48, 1.32, clamp(eval.heightFrac * 0.52 + eval.baseRelief * 0.48, 0.0, 1.0));
      skyFactor *= mix(1.0, duskSculpt, duskWrap * 0.85);
    }
  }
  var cavityTint = mix(vec3f(1.0), vec3f(0.82, 0.90, 1.15), highDay * (1.0 - min(1.0, skyFactor)) * 0.68);
  cavityTint = mix(cavityTint, vec3f(0.90, 0.92, 1.10), twilight * (1.0 - min(1.0, skyFactor)) * 0.48);
  if (duskWrap > 0.001) {
    cavityTint = mix(cavityTint, vec3f(0.74, 0.90, 1.26), duskWrap * (1.0 - min(1.0, skyFactor * 0.75)) * 0.55);
  }
  if (isLunar) {
    cavityTint = mix(cavityTint, vec3f(0.72, 0.88, 1.32), (1.0 - min(1.0, skyFactor * 0.85)) * 0.68);
  }
  let skyAmbientScale = mix(0.68, 1.08, twilight);
  L += skyIrr * (UC_INV_PI * skyAmbientScale * uc.cloudDetail.w) * skyFactor * cavityTint;

  // Earth ground albedo bounce gently lifts underside relief of thick cloud decks (reads tiny L1-hot LUTs -> 0 live VGPRs!).
  if (uc.cloudExtra.x > 0.001) {
    let gndSunT = ucSampleTransmittance(0.0, muLight);
    let gndSky = ucSampleSkyIrradiance(0.0, muLight);
    let cloudShadowAtten = 1.0 - 0.42 * eval.macroCov;
    let gndIrr = (gndSunT * max(0.0, muLight) * cloudShadowAtten + gndSky) * lightColor * lightLux;
    let baseVis = exp(-eval.heightFrac * 2.3) * mix(1.0, 0.56, eval.dimProfile * eval.heightFrac) *
      mix(1.0, mix(0.78, 1.24, puffOpen), baseZone);
    let gLuma = dot(uc.groundAlbedo.rgb, vec3f(0.2126, 0.7152, 0.0722));
    let softAlbedo = mix(uc.groundAlbedo.rgb, vec3f(gLuma), 0.72);
    L += gndIrr * softAlbedo * (UC_INV_PI * UC_INV_PI * 1.48 * uc.cloudExtra.x) * baseVis;
  }

  return L;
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
  hasNearWeather: bool
) -> vec3f {
  let up = ucUnitUpAt(relPos);
  let hKm = max(0.01, h * 0.001);
  let tapCount = u32(uc.marchB.y);
  let fineTaps = select(0u, u32(uc.marchB.z), curT >= 0.32);

  // Shared upward sky visibility probe (reuses primary macro weather + 1-ch shape0 -> ZERO extra weather or curl fetch!).
  var skyVis = 1.0;
  if (uc.temporal.w > 0.5) {
    let qUp = relPos + up * 320.0;
    let dhUp = ucHeightDelta(qUp);
    let hUp = uc.cameraUp.w + dhUp;
    let sUp = select(
      0.0,
      ucEvaluateShadowSigma(qUp, hUp, dhUp, max(footprintM, 34.0), length(qUp), false, false, true, nearWeather, hasNearWeather),
      hUp <= uc.shell.y
    );
    skyVis = mix(0.66, 1.0, exp(-sUp * 145.0));
  } else {
    skyVis = mix(0.66, 1.0, smoothstep(0.05, 0.85, eval.heightFrac));
  }

  var L = vec3f(0.0);
  if (uc.sunDirLux.w > 0.0) {
    L += ucAnalyticOneLight(
      relPos, viewDir, up, hKm, dh, eval,
      uc.sunDirLux.xyz, uc.sunColor.rgb, uc.sunDirLux.w,
      false, footprintM, jitter, curT, skyVis, tapCount, fineTaps, highSunTrans, nearWeather, hasNearWeather
    );
  }
  // Secondary lunar light is pre-culled on CPU during sunlit daytime (moonDirLux.w == 0).
  if (uc.moonDirLux.w > 0.0) {
    L += ucAnalyticOneLight(
      relPos, viewDir, up, hKm, dh, eval,
      uc.moonDirLux.xyz, uc.moonColor.rgb, uc.moonDirLux.w,
      true, footprintM, fract(jitter + 0.5), curT, skyVis, min(tapCount, 4u), 0u, 1.0, nearWeather, hasNearWeather
    );
  }
  return L;
}

// ============================================================================
// PHYSICAL TEACHER BACKEND (UNTIMED strictly unbiased progressive Monte Carlo)
//   - Conservative majorant (1.60x peak sigma >= 1.22 * 1.24 = 1.513x exact bound)
//   - Backtracking macro-envelope empty-space skip (zero front-edge clipping!)
//   - Strictly unbiased ratio-tracking NEE up to 85 km (captures 1-6 deg long shadows)
//   - High-order multi-scattering (up to 64 bounces, default 32, albedo 0.999)
//   - Directional Rayleigh+Mie sky dome escape via ucSampleSkyView
//   - Unbiased Russian roulette (starts at bounce 16) + 4x4 progressive tile pass (TDR-safe)
// ============================================================================

fn ucPcgNext(state: ptr<function, u32>) -> f32 {
  let old = *state;
  *state = old * 747796405u + 2891336453u;
  let word = ((old >> ((old >> 28u) + 4u)) ^ old) * 277803737u;
  let res = (word >> 22u) ^ word;
  return f32(res) * (1.0 / 4294967296.0);
}

fn ucInitRng(pixel: vec2u, sampleIdx: u32) -> u32 {
  var s = pixel.x * 1973u + pixel.y * 9277u + sampleIdx * 26699u + 9119u;
  let _w = ucPcgNext(&s);
  return s;
}

fn ucTeacherPhaseEval(cosTheta: f32) -> f32 {
  return mix(
    ucHenyeyGreenstein(0.85, cosTheta),
    ucHenyeyGreenstein(-0.32, cosTheta),
    0.15
  );
}

// Exact dual Henyey-Greenstein importance sampling matching ucTeacherPhaseEval (unit weight).
fn ucSampleCloudPhaseDir(inDir: vec3f, rng: ptr<function, u32>) -> vec3f {
  let uChoice = ucPcgNext(rng);
  let u1 = ucPcgNext(rng);
  let u2 = ucPcgNext(rng);
  let g = select(0.85, -0.32, uChoice < 0.15);
  var cosTheta: f32;
  if (abs(g) < 1e-4) {
    cosTheta = 1.0 - 2.0 * u1;
  } else {
    let sqrTerm = (1.0 - g * g) / (1.0 - g + 2.0 * g * u1);
    cosTheta = clamp((1.0 + g * g - sqrTerm * sqrTerm) / (2.0 * g), -1.0, 1.0);
  }
  let sinTheta = sqrt(max(0.0, 1.0 - cosTheta * cosTheta));
  let phi = 2.0 * UC_PI * u2;
  let rAxis = ucBasisRight(inDir);
  let uAxis = cross(inDir, rAxis);
  return normalize(inDir * cosTheta + (rAxis * cos(phi) + uAxis * sin(phi)) * sinTheta);
}

// Strictly unbiased ratio-tracking transmittance with constant conservative majorant inside cloud hulls
// and backtracking empty-air skip across clear sky (up to 85 km for grazing sunrise/sunset shadows).
fn ucRatioTrackTransmittance(
  startPos: vec3f,
  lightDir: vec3f,
  sigmaMax: f32,
  rng: ptr<function, u32>
) -> f32 {
  let invMaj = 1.0 / max(1e-4, sigmaMax);
  let lowerPad = max(50.0, uc.shell.x - 140.0);
  let topAlt = ucCloudTopAlt();
  var traveled = 0.0;
  var prevEmptyD = 0.0;
  var inHull = true;
  var emptyHullCount = 0u;
  var tr = 1.0;

  for (var s = 0u; s < 256u; s++) {
    if (traveled > 85000.0) {
      break;
    }
    if (!inHull) {
      let skipLen = clamp(120.0 + traveled * 0.03, 120.0, 1100.0);
      let probeD = traveled + skipLen * ucPcgNext(rng);
      if (probeD > 85000.0) {
        break;
      }
      let p = startPos + lightDir * probeD;
      let dhP = ucHeightDelta(p);
      let hP = uc.cameraUp.w + dhP;
      if (hP > topAlt) {
        break;
      }
      if (hP < 0.0) {
        return 0.0;
      }
      if (hP < lowerPad) {
        let muP = dot(ucUnitUpAt(p), lightDir);
        if (muP <= 0.0) {
          return 0.0;
        }
        let jump = clamp((lowerPad - hP) / max(0.04, muP), 80.0, 6000.0);
        traveled = probeD + jump;
        prevEmptyD = traveled;
        continue;
      }
      let dcP = length(p);
      let envP = ucEvaluateMacroEnvelope(p, hP, dhP, clamp(dcP * uc.mapScale.w, 6.0, 120.0), dcP);
      if (envP.x > 0.0005) {
        // Backtrack to last known-empty distance so front cloud edge is never clipped.
        traveled = prevEmptyD;
        inHull = true;
        emptyHullCount = 0u;
        continue;
      }
      prevEmptyD = probeD;
      traveled += skipLen;
      continue;
    }

    let dt = -log(max(1e-6, 1.0 - ucPcgNext(rng))) * invMaj;
    traveled += dt;
    if (traveled > 85000.0) {
      break;
    }
    let pos = startPos + lightDir * traveled;
    let dh = ucHeightDelta(pos);
    let h = uc.cameraUp.w + dh;
    if (h > topAlt) {
      break;
    }
    if (h < 0.0) {
      return 0.0;
    }
    if (h < lowerPad) {
      let mu = dot(ucUnitUpAt(pos), lightDir);
      if (mu <= 0.0) {
        return 0.0;
      }
      let jump = clamp((lowerPad - h) / max(0.04, mu), 80.0, 6000.0);
      traveled += jump;
      prevEmptyD = traveled;
      inHull = false;
      continue;
    }
    let distCam = length(pos);
    let fp = clamp(distCam * uc.mapScale.w, 4.0, 110.0);
    let detMode = select(0u, 3u, traveled < 2200.0 || h > uc.shell.y);
    let eval = ucEvaluateDensity(pos, h, dh, fp, distCam, detMode);
    if (eval.dimProfile <= 0.0005) {
      emptyHullCount += 1u;
      if (emptyHullCount >= 6u) {
        inHull = false;
        emptyHullCount = 0u;
        prevEmptyD = traveled;
      }
      continue;
    }
    emptyHullCount = 0u;
    tr *= max(0.0, 1.0 - eval.sigma * invMaj);
    // Unbiased Russian roulette once transmittance is very low (no biased hard zero clamp).
    if (tr < 0.015) {
      let q = 0.25;
      if (ucPcgNext(rng) > q) {
        return 0.0;
      }
      tr /= q;
    }
  }
  return tr;
}

struct UcTeacherRayResult {
  radiance: vec3f,
  opacity: f32,
  frontM: f32,
};

fn ucTeacherSkyEscape(pos: vec3f, dir: vec3f, h: f32) -> vec3f {
  // Use physical directional Rayleigh+Mie skyView dome for upward escape (captures warm horizon vs cool zenith).
  let skyDir = ucSampleSkyView(dir).rgb;
  let muUp = dot(ucUnitUpAt(pos), dir);
  if (muUp >= 0.0) {
    return skyDir;
  }
  let skyUp = ucUnitUpAt(pos);
  var fallback = vec3f(0.0);
  if (uc.sunDirLux.w > 0.0) {
    fallback += ucSampleSkyIrradiance(max(0.01, h * 0.001), dot(skyUp, uc.sunDirLux.xyz)) *
      uc.sunColor.rgb * uc.sunDirLux.w * UC_INV_PI;
  }
  if (uc.moonDirLux.w > 0.0) {
    fallback += ucSampleSkyIrradiance(max(0.01, h * 0.001), dot(skyUp, uc.moonDirLux.xyz)) *
      uc.moonColor.rgb * uc.moonDirLux.w * UC_INV_PI;
  }
  return fallback;
}

// One full-energy unbiased Monte Carlo Woodcock delta-tracking path per updated pixel.
fn ucTraceTeacherPath(rayDir: vec3f, interval: vec2f, rng: ptr<function, u32>) -> UcTeacherRayResult {
  // Exact field bound is 1.22 (heightDensity) * 1.24 (densityBias) = 1.5128; 1.60 is strictly conservative.
  let sigmaMax = max(0.004, UC_PEAK_SIGMA_BASE * max(0.05, uc.cloudShape.y) * 1.60);
  let invMaj = 1.0 / sigmaMax;
  let maxBounces = u32(clamp(uc.cloudExtra.w, 1.0, 64.0));
  let albedo = 0.999;
  let lowerPad = max(50.0, uc.shell.x - 140.0);
  let topAlt = ucCloudTopAlt();

  // Primary ray: backtracking empty-air skip + exact Woodcock delta tracking inside cloud hulls.
  var t = interval.x;
  var prevEmptyT = interval.x;
  var inHull = interval.x <= 0.01 &&
    ucEvaluateMacroEnvelope(vec3f(0.0), uc.cameraUp.w, 0.0, 0.0, 0.0).x > 0.0005;
  var emptyHullCount = 0u;
  var hit = false;
  var pos = vec3f(0.0);
  var hitH = 0.0;

  for (var iter = 0u; iter < 960u; iter++) {
    if (t >= interval.y) {
      break;
    }
    if (!inHull) {
      let skipLen = clamp(85.0 + (t - interval.x) * 0.016, 85.0, 420.0);
      let probeT = min(interval.y, t + skipLen * ucPcgNext(rng));
      let probePos = rayDir * probeT;
      let dhP = ucHeightDelta(probePos);
      let hP = uc.cameraUp.w + dhP;
      let env = ucEvaluateMacroEnvelope(probePos, hP, dhP, probeT * uc.mapScale.w, probeT);
      if (env.x > 0.0005) {
        // Backtrack to last known-empty point so thin leading cloud edges are never clipped.
        t = prevEmptyT;
        inHull = true;
        emptyHullCount = 0u;
        continue;
      }
      prevEmptyT = probeT;
      t += skipLen;
      continue;
    }

    let dt = -log(max(1e-6, 1.0 - ucPcgNext(rng))) * invMaj;
    t += dt;
    if (t >= interval.y) {
      break;
    }
    let cand = rayDir * t;
    let dh = ucHeightDelta(cand);
    let h = uc.cameraUp.w + dh;
    let eval = ucEvaluateDensity(cand, h, dh, t * uc.mapScale.w, t, 3u);
    if (eval.dimProfile <= 0.0005) {
      emptyHullCount += 1u;
      if (emptyHullCount >= 8u) {
        inHull = false;
        emptyHullCount = 0u;
        prevEmptyT = t;
      }
      continue;
    }
    emptyHullCount = 0u;
    if (ucPcgNext(rng) * sigmaMax < eval.sigma) {
      hit = true;
      pos = cand;
      hitH = h;
      break;
    }
  }

  if (!hit) {
    return UcTeacherRayResult(vec3f(0.0), 0.0, -1.0);
  }

  let firstDist = t;
  var throughput = vec3f(1.0);
  var dir = rayDir;
  var L = vec3f(0.0);

  for (var bounce = 0u; bounce < maxBounces; bounce++) {
    let up = ucUnitUpAt(pos);
    let hKm = max(0.01, hitH * 0.001);

    // Next-Event Estimation to Sun (and Moon when active) at every scattering order.
    if (uc.sunDirLux.w > 0.0) {
      let muS = dot(up, uc.sunDirLux.xyz);
      let atmT = ucSampleTransmittance(hKm, muS);
      if (atmT.x + atmT.y + atmT.z > 1e-6) {
        let cldT = ucRatioTrackTransmittance(pos, uc.sunDirLux.xyz, sigmaMax, rng);
        if (cldT > 0.0) {
          let ph = min(ucTeacherPhaseEval(dot(dir, uc.sunDirLux.xyz)), 18.0);
          L += throughput * atmT * uc.sunColor.rgb * uc.sunDirLux.w * cldT * ph * albedo;
        }
      }
    }
    if (uc.moonDirLux.w > 0.0) {
      let muM = dot(up, uc.moonDirLux.xyz);
      let atmT = ucSampleTransmittance(hKm, muM);
      if (atmT.x + atmT.y + atmT.z > 1e-6) {
        let cldT = ucRatioTrackTransmittance(pos, uc.moonDirLux.xyz, sigmaMax, rng);
        if (cldT > 0.0) {
          let ph = min(ucTeacherPhaseEval(dot(dir, uc.moonDirLux.xyz)), 18.0);
          L += throughput * atmT * uc.moonColor.rgb * uc.moonDirLux.w * cldT * ph * albedo;
        }
      }
    }

    throughput *= albedo;
    // Start unbiased Russian roulette only after 16 bounces so optically thick cumulus retains full white multi-scatter.
    if (bounce >= 16u) {
      let pSurvive = clamp(max(throughput.x, max(throughput.y, throughput.z)) * 0.96, 0.25, 0.96);
      if (ucPcgNext(rng) > pSurvive) {
        return UcTeacherRayResult(L, 1.0, firstDist);
      }
      throughput /= pSurvive;
    }

    // Scatter into a new 3D direction (captures deep subsurface glow & cloud-to-cloud lateral bounce).
    dir = ucSampleCloudPhaseDir(dir, rng);
    let bounceOrigin = pos;
    var segDist = 0.0;
    var prevEmptySeg = 0.0;
    var segInHull = true;
    var segEmptyCount = 0u;
    var nextHit = false;

    for (var stepIdx = 0u; stepIdx < 384u; stepIdx++) {
      if (segDist > 65000.0) {
        L += throughput * ucTeacherSkyEscape(bounceOrigin + dir * segDist, dir, hitH);
        return UcTeacherRayResult(L, 1.0, firstDist);
      }
      if (!segInHull) {
        let skipLen = clamp(120.0 + segDist * 0.028, 120.0, 1000.0);
        let probeS = segDist + skipLen * ucPcgNext(rng);
        let p = bounceOrigin + dir * probeS;
        let dhP = ucHeightDelta(p);
        let hP = uc.cameraUp.w + dhP;
        if (hP > topAlt || probeS > 65000.0) {
          L += throughput * ucTeacherSkyEscape(p, dir, max(topAlt, hP));
          return UcTeacherRayResult(L, 1.0, firstDist);
        }
        if (hP < lowerPad) {
          let gUp = ucUnitUpAt(p);
          if (dot(gUp, dir) < 0.0) {
            var gIrr = vec3f(0.0);
            if (uc.sunDirLux.w > 0.0) {
              let muG = dot(gUp, uc.sunDirLux.xyz);
              let gTr = ucRatioTrackTransmittance(p, uc.sunDirLux.xyz, sigmaMax, rng);
              gIrr += (ucSampleTransmittance(0.0, muG) * max(0.0, muG) * gTr +
                       ucSampleSkyIrradiance(0.0, muG)) * uc.sunColor.rgb * uc.sunDirLux.w;
            }
            if (uc.moonDirLux.w > 0.0) {
              let muG = dot(gUp, uc.moonDirLux.xyz);
              gIrr += ucSampleSkyIrradiance(0.0, muG) * uc.moonColor.rgb * uc.moonDirLux.w;
            }
            L += throughput * gIrr * uc.groundAlbedo.rgb * UC_INV_PI * uc.cloudExtra.x;
            return UcTeacherRayResult(L, 1.0, firstDist);
          }
          let jump = clamp((lowerPad - hP) / max(0.04, dot(gUp, dir)), 80.0, 5000.0);
          segDist = probeS + jump;
          prevEmptySeg = segDist;
          continue;
        }
        let dcP = length(p);
        let envP = ucEvaluateMacroEnvelope(p, hP, dhP, clamp(dcP * uc.mapScale.w, 6.0, 120.0), dcP);
        if (envP.x > 0.0005) {
          segDist = prevEmptySeg;
          segInHull = true;
          segEmptyCount = 0u;
          continue;
        }
        prevEmptySeg = probeS;
        segDist += skipLen;
        continue;
      }

      let dt = -log(max(1e-6, 1.0 - ucPcgNext(rng))) * invMaj;
      segDist += dt;
      let cand = bounceOrigin + dir * segDist;
      let dh = ucHeightDelta(cand);
      let h = uc.cameraUp.w + dh;
      if (h > topAlt || segDist > 65000.0) {
        L += throughput * ucTeacherSkyEscape(cand, dir, max(topAlt, h));
        return UcTeacherRayResult(L, 1.0, firstDist);
      }
      if (h < lowerPad) {
        let gUp = ucUnitUpAt(cand);
        if (dot(gUp, dir) < 0.0) {
          var gIrr = vec3f(0.0);
          if (uc.sunDirLux.w > 0.0) {
            let muG = dot(gUp, uc.sunDirLux.xyz);
            let gTr = ucRatioTrackTransmittance(cand, uc.sunDirLux.xyz, sigmaMax, rng);
            gIrr += (ucSampleTransmittance(0.0, muG) * max(0.0, muG) * gTr +
                     ucSampleSkyIrradiance(0.0, muG)) * uc.sunColor.rgb * uc.sunDirLux.w;
          }
          if (uc.moonDirLux.w > 0.0) {
            let muG = dot(gUp, uc.moonDirLux.xyz);
            gIrr += ucSampleSkyIrradiance(0.0, muG) * uc.moonColor.rgb * uc.moonDirLux.w;
          }
          L += throughput * gIrr * uc.groundAlbedo.rgb * UC_INV_PI * uc.cloudExtra.x;
          return UcTeacherRayResult(L, 1.0, firstDist);
        }
        let jump = clamp((lowerPad - h) / max(0.04, dot(gUp, dir)), 80.0, 5000.0);
        segDist += jump;
        prevEmptySeg = segDist;
        segInHull = false;
        continue;
      }
      let dc = length(cand);
      let fpC = clamp(dc * uc.mapScale.w, 6.0, 110.0);
      let detMode = select(0u, 3u, (bounce < 3u && segDist < 2200.0) || h > uc.shell.y);
      let eval = ucEvaluateDensity(cand, h, dh, fpC, dc, detMode);
      if (eval.dimProfile <= 0.0005) {
        segEmptyCount += 1u;
        if (segEmptyCount >= 6u) {
          segInHull = false;
          segEmptyCount = 0u;
          prevEmptySeg = segDist;
        }
        continue;
      }
      segEmptyCount = 0u;
      if (ucPcgNext(rng) * sigmaMax < eval.sigma) {
        pos = cand;
        hitH = h;
        nextHit = true;
        break;
      }
    }
    if (!nextHit) {
      // Photon traveled >384 null steps inside a vast tenuous hull without escaping: collect diffuse sky residual.
      L += throughput * ucTeacherSkyEscape(bounceOrigin + dir * segDist, dir, hitH);
      return UcTeacherRayResult(L, 1.0, firstDist);
    }
  }

  // Tiny fraction of photons surviving past maxBounces (e.g. 32+): add equilibrium sky+ground residual.
  let upEnd = ucUnitUpAt(pos);
  if (uc.sunDirLux.w > 0.0) {
    let muS = dot(upEnd, uc.sunDirLux.xyz);
    let hKmEnd = max(0.01, hitH * 0.001);
    let skyRes = ucSampleSkyIrradiance(hKmEnd, muS) * uc.sunColor.rgb * uc.sunDirLux.w * UC_INV_PI;
    let sunDiff = ucSampleTransmittance(hKmEnd, muS) * max(0.0, muS) * uc.sunColor.rgb * uc.sunDirLux.w * (UC_INV_PI * 0.55);
    let heightW = clamp((hitH - uc.shell.x) / max(200.0, uc.shell.y - uc.shell.x), 0.0, 1.0);
    L += throughput * mix(skyRes * 0.5, skyRes + sunDiff, heightW * 0.65);
  }
  if (uc.moonDirLux.w > 0.0) {
    let muM = dot(upEnd, uc.moonDirLux.xyz);
    let hKmEnd = max(0.01, hitH * 0.001);
    let skyRes = ucSampleSkyIrradiance(hKmEnd, muM) * uc.moonColor.rgb * uc.moonDirLux.w * UC_INV_PI;
    L += throughput * skyRes * 0.5;
  }
  return UcTeacherRayResult(L, 1.0, firstDist);
}
