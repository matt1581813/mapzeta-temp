// Clean-slate local volumetric clouds (Phase 0 + Phase 1):
//   - 2x1 diagonal half-res checkerboard (50% pixels/frame, 2-frame full convergence)
//   - Two-segment curved-Earth shell intersection (zero cloud-base crossing horizon pop!)
//   - True 2-tap vertical overhead sky-occlusion optical depth (tauUp) replacing flat height-only ambient
//   - 4-octave energy-conserving multi-scattering + curved-Earth outer-shell sun optical depth.
// Requires: scatteringUtils.wgsl, atmosphereSourceIntegral.wgsl, localCloudAtmo.wgsl.

struct LcMarchOut {
  @location(0) color: vec4f,
  @location(1) distM: f32,
};

struct LcCloudSample {
  density: f32,
  hCol: f32,
  localTop: f32,
  bellyTex: f32,
};

struct LcShellSegs {
  s0: vec2f,
  s1: vec2f,
};

fn lcHgPhase(cosTheta: f32, g: f32) -> f32 {
  let g2 = g * g;
  let denom = max(1e-3, 1.0 + g2 - 2.0 * g * cosTheta);
  return (1.0 - g2) / (4.0 * MZ_PI * denom * sqrt(denom));
}

fn lcSampleCloud(pRef: vec3f, h: f32, footRef: f32, fine: bool) -> LcCloudSample {
  let m = lcEvalMacroField(pRef, h, footRef);
  if (!m.valid) {
    return LcCloudSample(0.0, 0.0, 1.0, 1.0);
  }
  var mass = m.mass;
  var base = m.base;
  let hCol = m.hCol;
  let flow = lc.cloudFlow.xyz;
  var bellyTex = clamp(0.76 + 0.32 * m.billow.a + 0.14 * (m.lift.b - 0.5), 0.56, 1.24);

  let boilHardness = clamp(
    m.convection * 0.42 + m.cloudType * 0.24 + m.heroSeed * 0.22 + smoothstep(0.22, 0.65, hCol) * 0.32 - m.calmSheet * 0.54,
    0.0,
    1.0
  );
  let detStr = lc.cloudWeather.w * (1.0 - 0.84 * m.calmSheet);
  if (fine && detStr > 0.001) {
    // Dedicated 64^3 turbulent detail volume + 128^2 2D divergence-free Curl-Noise edge advection (Horizon Nubis / MSFS style):
    // Carves crisp boiling cauliflower domes on tops and stretched wispy evaporating vapor tendrils on outer rims!
    let lodMid = clamp(log2(max(1.0, footRef * (64.0 / 315.0) * 0.5)), 0.0, 4.0);
    let midAmp = detStr * (1.0 - smoothstep(2.5, 3.9, lodMid));
    if (midAmp > 0.01) {
      let curlUv = m.q.xz * (1.0 / 1380.0) + flow.xz * (0.045 / 1380.0) + vec2f(hCol * 0.14, -hCol * 0.11);
      let curl = lcCurlSample(curlUv);
      let baseHeightSoft = smoothstep(0.0, 0.30, hCol);
      let wispHoriz = mix(82.0, 48.0, baseHeightSoft);
      let curlDisp = vec3f(curl.x * wispHoriz, curl.z * 32.0 * (0.35 + 0.65 * baseHeightSoft), curl.y * wispHoriz);
      let fold = m.q + curlDisp + vec3f(m.billow.g - 0.48, (0.48 - m.billow.a) * 0.52, (m.billow.r - m.billow.g) * 0.58) * 64.0;

      let detMid = lcDetailGrain4((fold.yzx + flow.yzx * 0.08) * (1.0 / 315.0) + vec3f(0.18, 0.27, 0.09), lodMid);
      // Mix crisp Worley cauliflower (R) on sunlit convective towers with fibrous ridged turbulence (G) on wispy bases/edges.
      let towerDom = smoothstep(0.18, 0.70, hCol) * (0.45 + 0.55 * boilHardness);
      let midSculpt = mix(
        (detMid.g - 0.49) * 0.145 + (detMid.a - 0.49) * 0.115,
        (detMid.r - 0.49) * 0.165 + (detMid.g - 0.49) * 0.090,
        towerDom
      );
      // Local 3D under-deck billow relief & self-shadowing gradient (gives thick overcast 03 & backlit 05 bellies genuine billowing rolls!).
      let detMidUp = lcDetailGrain4((fold.yzx + vec3f(70.0, -55.0, 130.0) + flow.yzx * 0.08) * (1.0 / 315.0) + vec3f(0.18, 0.27, 0.09), lodMid);
      let bellySlope = (detMid.a - detMidUp.a) * 1.45 + (detMid.g - 0.49) * 0.85 + (m.billow.a - 0.5) * 0.65;
      bellyTex += (bellySlope * 0.88 + (detMid.a - 0.49) * 0.52) * midAmp;

      // Outer translucent envelope mask: cohesive wispy curl-shredding strictly on edges/rims while keeping thick cores creamy!
      let outerEdge = 1.0 - smoothstep(0.04, 0.30, mass);
      let bellyCore = smoothstep(0.06, 0.28, mass);

      let lodFine = clamp(log2(max(1.0, footRef * (64.0 / 96.0) * 0.5)), 0.0, 4.0);
      let fineAmp = midAmp * (1.0 - smoothstep(1.9, 3.4, lodFine));
      var fineWisp = 0.0;
      var fineVec = vec3f(0.0);
      if (fineAmp > 0.01) {
        let fineWarp = vec3f(curl.z, (detMid.b - 0.5) * 0.72, curl.w) * (24.0 + 14.0 * outerEdge);
        let detFine = lcDetailGrain4((fold.zxy + flow.zxy * 0.18 + fineWarp) * (1.0 / 96.0) + vec3f(0.07, 0.53, 0.31), lodFine);
        // Cohesive wispy erosion: preserves natural evaporating rims without cotton-fiber shredding or single-pixel pinholes.
        let rimCarve = (detFine.g - 0.49) * 0.46 + (detFine.b - 0.495) * 0.36 + (detFine.a - 0.495) * 0.28;
        fineWisp = rimCarve * (0.052 + 0.042 * outerEdge) * (fineAmp / max(1e-4, midAmp));
        fineVec = vec3f(detFine.g - 0.5, 0.5 - detFine.a, detFine.b - detFine.r);
        bellyTex += ((detFine.g - 0.495) * 0.54 + (detFine.a - 0.495) * 0.34) * fineAmp;
      }
      bellyTex = clamp(bellyTex, 0.24, 1.72);

      let curls = (midSculpt * (0.64 + 0.80 * hCol) + fineWisp * (0.76 + 0.48 * baseHeightSoft)) * midAmp;
      base += (0.24 * (1.0 - 0.28 * bellyCore) + 0.16 * baseHeightSoft) * curls + (detMid.g - 0.49) * 0.062 * midAmp;
      mass += (0.86 + 0.22 * baseHeightSoft) * curls + (detMid.a - 0.49) * 0.115 * bellyCore * (1.0 - baseHeightSoft) * midAmp;

      if (mass < 0.12 || base < 0.09) {
        let lodFringe = clamp(log2(max(1.0, footRef * (64.0 / 44.0) * 0.45)), 0.0, 3.6);
        let fringeAmp = fineAmp * (1.0 - smoothstep(1.5, 3.0, lodFringe));
        if (fringeAmp > 0.01) {
          let wispCoord = (fold + flow * 0.11 + fineVec * 11.0 + vec3f(curl.z, 0.0, curl.w) * 10.0) * vec3f(1.0 / 48.0, 1.0 / 40.0, 1.0 / 42.0);
          let fringe = lcDetailGrain4(wispCoord, lodFringe);
          let wispGain = mix(1.16, 0.78, boilHardness);
          let fineEdge = ((fringe.g - 0.485) * 0.044 + (fringe.b - 0.485) * 0.022 + (fringe.a - 0.49) * 0.020) * fringeAmp * wispGain;
          mass += fineEdge * 0.48;
          base += 0.22 * (1.0 - 0.45 * bellyCore) * fineEdge;
        }
      }
    }
  }

  let bodyLo = mix(-0.046, -0.016, boilHardness) - select(0.042, 0.0, fine);
  let bodyHi = mix(0.242, 0.146, boilHardness);
  let body = smoothstep(bodyLo, bodyHi, mass);
  let baseRampLo = select(-0.072, -0.042, fine);
  let baseRampHi = 0.118 + 0.036 * (1.0 - m.convection);
  let colTopCap = 1.0 - smoothstep(0.88, 1.0, hCol);
  let d = body * smoothstep(baseRampLo, baseRampHi, base) * colTopCap;
  return LcCloudSample(d, hCol, m.localTop, bellyTex);
}

// P1-1: Multi-scale overhead + oblique lateral-sky optical depth (tauUp).
// Near clouds (<18 km) sample BOTH vertical zenith column and an oblique sunward/lateral sky corridor
// so thick overcast decks (03) and backlit sunset undersides (05) resolve genuine internal chiaroscuro!
fn lcSkyOcclusionDepth(
  relPos: vec3f,
  localUpAtP: vec3f,
  primaryDir: vec3f,
  h: f32,
  localTop: f32,
  depthM: f32,
  absorb: f32,
  horizScale: f32,
  twoTap: bool
) -> vec2f {
  let remH = max(0.0, localTop - h);
  if (remH <= 0.025) {
    return vec2f(0.0, 0.0);
  }
  let remM = remH * depthM;
  let dVertA = lcMacroDensityOnly(
    relPos + localUpAtP * (remM * 0.34),
    h + remH * 0.34,
    max(remM * 0.28, 36.0) / horizScale
  );
  if (!twoTap) {
    let tV = dVertA * remM * absorb;
    return vec2f(tV, tV);
  }
  // Second tap probes oblique lateral-skyward corridor (captures side-canyon skylight entering thick cloud bellies!).
  let oblDir = normalize(localUpAtP * 0.74 + primaryDir * 0.67);
  let oblStepM = min(remM * 0.92, 1350.0);
  let hObl = clamp(h + (oblStepM * dot(oblDir, localUpAtP)) / max(1.0, depthM), 0.0, 1.0);
  let dObl = lcMacroDensityOnly(
    relPos + oblDir * oblStepM,
    hObl,
    max(oblStepM * 0.35, 44.0) / horizScale
  );
  let dVertB = lcMacroDensityOnly(
    relPos + localUpAtP * (remM * 0.80),
    h + remH * 0.80,
    max(remM * 0.35, 44.0) / horizScale
  );
  let tauVert = (dVertA * 0.52 + dVertB * 0.48) * remM * absorb;
  let tauObl = (dVertA * 0.35 + dObl * 0.65) * oblStepM * absorb;
  return vec2f(tauVert, tauObl);
}

fn lcSunlightOpticalDepth(
  relPos: vec3f,
  hAlt: f32,
  primaryDir: vec3f,
  muLightUp: f32,
  baseAltM: f32,
  topAltM: f32,
  invDepth: f32,
  absorb: f32,
  horizScale: f32,
  nSteps: i32,
  allowFineNear: bool
) -> f32 {
  let rP = lc.planet.x + max(0.0, hAlt);
  let rTop = lc.planet.x + topAltM;
  let bSun = rP * max(-0.05, muLightUp);
  let diffTop = max(0.0, topAltM - hAlt);
  let distToTopM = max(120.0, sqrt(max(0.0, bSun * bSun + diffTop * (rTop + rP))) - bSun);
  let shadowReachM = clamp(distToTopM, 360.0, 16500.0);
  let invN = 1.0 / f32(max(2, nSteps));
  var tau = 0.0;
  for (var i = 0; i < 6; i++) {
    if (i >= nSteps) {
      break;
    }
    let u0 = f32(i) * invN;
    let u1 = f32(i + 1) * invN;
    let s0 = shadowReachM * (u0 * u0 * (0.35 + 0.65 * u0));
    let s1 = shadowReachM * (u1 * u1 * (0.35 + 0.65 * u1));
    let dsM = s1 - s0;
    let sMid = 0.5 * (s0 + s1);
    let pSun = relPos + primaryDir * sMid;
    let hSunAlt = lcHeightAt(pSun);
    let hSun = (hSunAlt - baseAltM) * invDepth;
    if (hSun >= 1.0 || hSun < 0.0) {
      break;
    }
    let pSunRef = lcToRefPos(pSun, hSun);
    let footSunRef = max(dsM * 0.65, 14.0) / horizScale;
    let useFine = allowFineNear && i == 0 && nSteps >= 5;
    let dSun = lcSampleCloud(pSunRef, hSun, footSunRef, useFine).density;
    tau += dSun * dsM * absorb;
    if (tau > 30.0) {
      break;
    }
  }
  return tau;
}

// 4-octave calibrated multi-scattering + 3-order overhead/oblique skylight diffusion + shadowed ground bounce.
fn lcLightPhysicalMultiScatter(
  tauSun: f32,
  tauSky: vec2f,
  localDensity: f32,
  hCol: f32,
  bellyTex: f32,
  hAltM: f32,
  muViewLight: f32,
  muLightUp: f32,
  front: f32,
  lightColor: vec3f,
  lightLux: f32,
  gndBounceIrr: vec3f,
  isLunar: bool
) -> vec3f {
  if (lightLux <= 0.0) {
    return vec3f(0.0);
  }
  let hKm = max(0.01, hAltM * 0.001);
  let directT = lcSampleTransmittance(hKm, muLightUp);
  let directRad = directT * lightColor * lightLux;
  let skyIrr = lcSampleSkyIrradiance(hKm, muLightUp) * lightColor * lightLux;

  // 4-octave empirical multi-scattering approximation (Wrenninge / Frostbite) with soft-shoulder peak control.
  var msPhaseSum = 0.0;
  var a = 1.0;
  var b = 1.0;
  var c = 1.0;
  for (var oct = 0; oct < 4; oct++) {
    let hgFwd = lcHgPhase(muViewLight, 0.66 * c);
    let hgBack = lcHgPhase(muViewLight, -0.24 * c);
    let phaseOct = mix(hgBack, hgFwd, 0.70);
    let silver = select(0.0, lcHgPhase(muViewLight, 0.90) * 0.14 * exp(-tauSun * 0.45), oct == 0);
    msPhaseSum += a * exp(-tauSun * b) * (phaseOct + silver);
    a *= 0.47;
    b *= 0.36;
    c *= 0.50;
  }
  let facing = max(0.0, muViewLight);
  let powder = 1.0 - 0.24 * exp(-tauSun * 1.9) * smoothstep(0.14, 0.65, localDensity) * (1.0 - 0.88 * facing * facing);
  let rawBrdf = msPhaseSum * 3.72 * powder;
  let maxBrdf = 2.65 * MZ_INV_PI;
  let scatterBRDF = (rawBrdf * maxBrdf) / (rawBrdf + maxBrdf * 0.82);

  // 3-order multi-scale overhead + oblique lateral skylight transmittance:
  // Deep-diffusion 3rd order exp(-tau*0.024) preserves genuine internal shading even under 1.5 km thick overcast bellies (03/05)!
  let tauVert = tauSky.x;
  let tauObl = tauSky.y;
  let vertTrans = 0.44 * exp(-tauVert * 0.28) + 0.34 * exp(-tauVert * 0.082) + 0.22 * exp(-tauVert * 0.024);
  let oblTrans = 0.50 * exp(-tauObl * 0.24) + 0.32 * exp(-tauObl * 0.075) + 0.18 * exp(-tauObl * 0.022);
  let skyTrans = vertTrans * 0.62 + oblTrans * 0.38;
  let heightLift = mix(0.36, 1.08, smoothstep(0.03, 0.82, hCol));
  let pocketAo = 1.0 - 0.26 * smoothstep(0.16, 0.82, localDensity) * (1.0 - smoothstep(0.42, 0.90, hCol));
  let mistMod = mix(bellyTex, 1.0, smoothstep(0.45, 0.88, hCol));
  let skyVis = mix(0.12, 1.12, skyTrans) * heightLift * pocketAo * mistMod;

  let rain = lc.cloudWeather.y;
  let sunsetW = select(1.0 - smoothstep(0.02, 0.24, max(0.0, muLightUp)), 0.0, isLunar);
  let coolTint = mix(vec3f(0.86, 0.93, 1.11), vec3f(0.98, 0.99, 1.02), smoothstep(0.10, 0.74, hCol));
  var amb = skyIrr * (MZ_INV_PI * 0.96) * skyVis * coolTint * (1.0 - front * 0.08);

  // Oblique lateral cloud-to-cloud bounce lifts shaded sunset/overcast cloud crevices using real oblique transmittance!
  let valleyScatter = directRad * (MZ_INV_PI * 0.068) * exp(-tauSun * 0.12) * mix(0.22, 1.0, oblTrans) * (0.48 + 0.52 * sunsetW);
  amb += valleyScatter;

  if (!isLunar && lc.moonColor.w > 0.001) {
    // Physically couple ground bounce to actual overhead cloud-shadow transmittance (`exp(-tauVert * 0.12)`).
    let baseVis = exp(-hCol * 2.2) * mix(0.28, 1.0, exp(-tauVert * 0.12));
    amb += gndBounceIrr * lc.groundAlbedo.rgb * (MZ_INV_PI * MZ_INV_PI * 0.95 * lc.moonColor.w) * baseVis;
  }

  let directLuma = mzLuma(directRad);
  let fillColor = mix(directRad, vec3f(directLuma), 0.30 * sunsetW);
  let effDirect = mix(fillColor, directRad, exp(-tauSun * 0.24));
  var radiance = amb + effDirect * scatterBRDF;
  radiance *= mix(vec3f(1.0), vec3f(0.56, 0.68, 0.84), rain);
  return max(radiance, vec3f(0.0));
}

// Blocker #3 fix: Two-segment curved-Earth shell intersection.
// When camera is inside the cloud shell looking near-horizontally below baseAltM, skips the clear air under the
// base and seamlessly continues marching the far curved-Earth horizon cloud re-entry segment (zero 950 m pop!).
fn lcCloudShellSegments(dir: vec3f, baseAltM: f32, topAltM: f32, maxDistM: f32) -> LcShellSegs {
  let gnd = lcSphereRoots(dir, 0.0);
  let gndLimit = select(maxDistM, min(maxDistM, gnd.x), gnd.x > 0.0);
  let outer = lcSphereRoots(dir, topAltM);
  if (outer.y <= 0.0) {
    return LcShellSegs(vec2f(0.0), vec2f(0.0));
  }
  let tOuter0 = max(0.0, outer.x);
  let tOuter1 = min(gndLimit, outer.y);
  if (tOuter1 <= tOuter0) {
    return LcShellSegs(vec2f(0.0), vec2f(0.0));
  }
  let inner = lcSphereRoots(dir, baseAltM);
  if (inner.y <= tOuter0 || inner.x >= tOuter1) {
    return LcShellSegs(vec2f(tOuter0, tOuter1), vec2f(0.0));
  }
  if (inner.x <= tOuter0) {
    return LcShellSegs(vec2f(min(tOuter1, inner.y), tOuter1), vec2f(0.0));
  }
  let seg0 = vec2f(tOuter0, min(tOuter1, inner.x));
  let seg1 = select(vec2f(0.0), vec2f(inner.y, tOuter1), inner.y < tOuter1 - 1.0);
  return LcShellSegs(seg0, seg1);
}

fn lcPathTransmittanceRgb(dir: vec3f, distM: f32) -> vec3f {
  let dKm = distM * 0.001;
  let h0 = max(0.0, lcHeightAt(dir * (distM * 0.211324865)) * 0.001);
  let h1 = max(0.0, lcHeightAt(dir * (distM * 0.788675135)) * 0.001);
  let avgExt = (lcAtmExtinction(lcAtmDensity(h0)) + lcAtmExtinction(lcAtmDensity(h1))) * 0.5;
  return exp(-avgExt * dKm);
}

@fragment
fn lcMarchFragmentMain(@builtin(position) qPos: vec4f) -> LcMarchOut {
  let cloud = lc.cloudWeather.x;
  if (cloud <= 0.005) {
    return LcMarchOut(vec4f(0.0, 0.0, 0.0, 0.0), -1.0);
  }
  // 2x1 diagonal half-res checkerboard mapping: fx = 2*qx + ((qy + phase) & 1), fy = qy.
  let qCoord = vec2i(floor(qPos.xy));
  let checkerX = (qCoord.y + i32(lc.quarterInfo.z + 0.5)) & 1;
  let fullPx = vec2f(
    min(f32(qCoord.x * 2 + checkerX), lc.viewport.x - 1.0) + 0.5,
    min(f32(qCoord.y), lc.viewport.y - 1.0) + 0.5
  );
  let dir = lcPixelDir(fullPx);
  let baseAltM = lc.cloudGeom.x;
  let depthM = lc.cloudGeom.y;
  let topAltM = baseAltM + depthM;
  let horizScale = max(0.5, lc.cloudGeom.z);
  let camAltM = lc.camForward.w;

  let maxDistM = mix(165000.0, 225000.0, smoothstep(3000.0, 16000.0, camAltM));
  let segs = lcCloudShellSegments(dir, baseAltM, topAltM, maxDistM);
  let span0 = segs.s0.y - segs.s0.x;
  let span1 = segs.s1.y - segs.s1.x;
  let totalSpanM = span0 + span1;
  if (totalSpanM <= 1.0) {
    return LcMarchOut(vec4f(0.0, 0.0, 0.0, 0.0), -1.0);
  }

  // Isotropic 64x64 toroidal Void-and-Cluster Blue Noise + golden-ratio temporal stratification (ZERO diagonal IGN ripples!).
  let cycle = floor(lc.localUp.w * 0.5);
  let bn = textureLoad(lcBlueNoiseTex, vec2i(floor(fullPx)) & vec2i(63), 0);
  let ign = fract(bn.r + fract(cycle * 0.6180339887));

  let nSteps = clamp(i32(lc.cloudFlow.w + 0.5), 32, 128);
  let lightSteps = clamp(i32(lc.cloudAnchor.z + 0.5), 2, 6);
  let front = smoothstep(0.43, 0.93, cloud);
  let absorb = lcCloudExtinctionCoeff();

  let hasSun = lc.sunDirLux.w > 0.0;
  let primaryDir = select(lc.moonDirLux.xyz, lc.sunDirLux.xyz, hasSun);
  let primaryColor = select(lc.moonColor.rgb, lc.sunColor.rgb, hasSun);
  let primaryLux = select(lc.moonDirLux.w, lc.sunDirLux.w, hasSun);
  let isLunar = !hasSun;
  let muViewLight = dot(dir, primaryDir);

  var gndBounceIrr = vec3f(0.0);
  if (!isLunar && lc.moonColor.w > 0.001) {
    let muSunObs = dot(lc.localUp.xyz, primaryDir);
    let gndT = lcSampleTransmittance(0.0, muSunObs);
    let gndSky = lcSampleSkyIrradiance(0.0, muSunObs);
    gndBounceIrr = (gndT * max(0.0, muSunObs) * (1.0 - 0.45 * cloud) + gndSky) * primaryColor * primaryLux;
  }

  let halfPixel = lc.viewport.w * lc.camUp.w * 2.0;
  let baseStepM = clamp(min(totalSpanM / f32(nSteps), depthM * 0.022), 18.0, 32.0);
  var curSeg = 0;
  var curStart = segs.s0.x;
  var curEnd = segs.s0.y;
  if (span0 <= 1.0) {
    curSeg = 1;
    curStart = segs.s1.x;
    curEnd = segs.s1.y;
  }
  // Definite-interval marching (P0-1 + P0-2): `tEdge` advances cleanly across [curStart, curEnd],
  // sampling inside each definite interval [tEdge, tEdge + dt] at `tEdge + dt * ign` with guaranteed full-span budget!
  var tEdge = curStart;
  var prevEmptyT = curStart;
  var trans = 1.0;
  let splitDistM = 18000.0;
  var nearL = vec3f(0.0);
  var nearDistSum = 0.0;
  var nearW = 0.0;
  var farL = vec3f(0.0);
  var farDistSum = 0.0;
  var farW = 0.0;
  var inCloud = false;
  var entryRefine = 0;
  var emptyStreak = 0;

  let invDepth = 1.0 / max(1.0, depthM);
  let fadeStart = maxDistM * 0.72;
  let fadeEnd = maxDistM;
  const MAX_ITERS: i32 = 168;

  for (var i = 0; i < MAX_ITERS; i++) {
    if (trans < 0.008) {
      break;
    }
    if (tEdge >= curEnd - 0.1) {
      if (curSeg == 0 && span1 > 1.0) {
        curSeg = 1;
        curStart = segs.s1.x;
        curEnd = segs.s1.y;
        inCloud = false;
        entryRefine = 0;
        emptyStreak = 0;
        prevEmptyT = curStart;
        tEdge = curStart;
        continue;
      }
      break;
    }
    // P0-1 + P0-2 unified step budget:
    //   - Never leapfrog a vertical cloud deck (`maxVertStep <= 32% depthM`), eliminating 08/09 aerial single-pixel ocean holes!
    //   - Keep near camera fine (0..900 m -> 0 C07/C12 horizon sparkles!).
    //   - Activate remaining-span budget floor ONLY on long grazing rays (`totalSpanM > 18 km`) after 4.2 km -> 0 P0-2 950 m pop!
    let remSpan = max(0.0, curEnd - tEdge) + select(0.0, span1, curSeg == 0);
    let remIters = max(1.0, f32(MAX_ITERS - i));
    let longRay = smoothstep(18000.0, 42000.0, totalSpanM);
    let distFactor = 1.0 + tEdge * (1.0 / 10500.0) + (tEdge * tEdge) * (1.0 / 7.5e8);
    var dtFine = min(baseStepM * distFactor, 440.0);
    if (tEdge > 22000.0 && longRay > 0.01) {
      dtFine = max(dtFine, (remSpan / remIters) * 0.92 * longRay);
    }
    if (entryRefine > 0) {
      dtFine *= 0.60;
    }
    let farBudgetW = smoothstep(900.0, 4200.0, tEdge) * longRay;
    let budgetCoarse = (remSpan / remIters) * 1.42 * farBudgetW;
    let maxVertStep = (depthM * 0.30) / max(0.10, abs(dot(dir, lc.localUp.xyz)));
    let dtCoarse = min(
      max(min(dtFine * 1.70 + max(0.0, tEdge - 10000.0) * 0.042 * longRay, 2200.0), budgetCoarse),
      maxVertStep
    );
    let startFine = (i == 0 && curStart < 1.0);
    var dt = min(select(dtCoarse, dtFine, inCloud || startFine), curEnd - tEdge);
    if (dt <= 0.1) {
      tEdge = curEnd;
      continue;
    }
    var tSample = tEdge + dt * ign;
    var relPos = dir * tSample;
    var hAlt = lcHeightAt(relPos);
    var h = (hAlt - baseAltM) * invDepth;
    if (h < 0.0 || h > 1.0) {
      prevEmptyT = tEdge;
      tEdge += dt;
      continue;
    }

    var pRef = lcToRefPos(relPos, h);
    var footRef = (halfPixel * tSample + dtFine * 0.24) / horizScale;

    if (!inCloud) {
      let coarseD = lcSampleCloud(pRef, h, footRef * 1.25, false).density;
      if (coarseD > 0.0006) {
        inCloud = true;
        entryRefine = 2;
        emptyStreak = 0;
        if (tEdge > prevEmptyT + 1.0) {
          tEdge = prevEmptyT;
          continue;
        }
        // Re-evaluate sample strictly inside the fine interval so dtCoarse jitter NEVER leaks into fine cloud integration!
        dt = min(dtFine * 0.60, curEnd - tEdge);
        tSample = tEdge + dt * ign;
        relPos = dir * tSample;
        hAlt = lcHeightAt(relPos);
        h = (hAlt - baseAltM) * invDepth;
        if (h < 0.0 || h > 1.0) {
          tEdge += dt;
          continue;
        }
        pRef = lcToRefPos(relPos, h);
        footRef = (halfPixel * tSample + dt * 0.24) / horizScale;
      } else {
        prevEmptyT = tEdge;
        tEdge += dt;
        continue;
      }
    }

    let sample = lcSampleCloud(pRef, h, footRef, true);
    if (entryRefine > 0) {
      entryRefine -= 1;
    }
    if (sample.density > 0.001) {
      emptyStreak = 0;
      let horizFade = 1.0 - smoothstep(fadeStart, fadeEnd, tSample);
      let effDensity = sample.density * horizFade;
      let maxStepTau = mix(4.5, 1.45, smoothstep(30000.0, 68000.0, tSample));
      let stepAlpha = 1.0 - exp(-min(effDensity * dt * absorb, maxStepTau));
      let r0 = lc.planet.x + camAltM;
      let localUpAtP = normalize(lc.localUp.xyz + relPos * (1.0 / r0));
      let muLightUp = dot(localUpAtP, primaryDir);

      let effLightSteps = select(lightSteps, min(lightSteps, 4), tSample > 42000.0 || trans < 0.14);
      let tauSun = lcSunlightOpticalDepth(
        relPos, hAlt, primaryDir, muLightUp,
        baseAltM, topAltM, invDepth, absorb, horizScale,
        effLightSteps, tSample < 15000.0
      );
      // P1-1 perf fix: Use real `if` branch instead of WGSL `select()` so far clouds (>32 km) genuinely skip lcSkyOcclusionDepth!
      let fastTau = max(0.0, (sample.localTop - h) * depthM * sample.density * absorb * 0.48);
      var tauSky = vec2f(fastTau, fastTau);
      if (tSample < 32000.0) {
        tauSky = lcSkyOcclusionDepth(
          relPos, localUpAtP, primaryDir, h, sample.localTop, depthM, absorb, horizScale,
          tSample < 16000.0 && trans > 0.14
        );
      }
      let rad = lcLightPhysicalMultiScatter(
        tauSun, tauSky, sample.density, sample.hCol, sample.bellyTex, hAlt, muViewLight, muLightUp, front,
        primaryColor, primaryLux, gndBounceIrr, isLunar
      );
      let w = trans * stepAlpha;
      if (tSample < splitDistM) {
        nearL += w * rad;
        nearDistSum += w * tSample;
        nearW += w;
      } else {
        farL += w * rad;
        farDistSum += w * tSample;
        farW += w;
      }
      trans *= (1.0 - stepAlpha);
    } else {
      emptyStreak += 1;
      if (emptyStreak >= 4) {
        inCloud = false;
        prevEmptyT = tEdge;
      }
    }
    tEdge += dt;
  }

  let alpha = clamp(1.0 - trans, 0.0, 1.0);
  if (alpha <= 1e-4) {
    return LcMarchOut(vec4f(0.0, 0.0, 0.0, 0.0), -1.0);
  }
  let screenUv = fullPx * lc.viewport.zw;
  var finalRgb = vec3f(0.0);
  if (nearW > 1e-5) {
    let nearDist = nearDistSum / nearW;
    let airN = lcSampleAerialPerspective(screenUv, nearDist);
    let transN = lcPathTransmittanceRgb(dir, nearDist);
    finalRgb += nearL * transN + airN.inScatter * nearW;
  }
  if (farW > 1e-5) {
    let farDist = farDistSum / farW;
    let airF = lcSampleAerialPerspective(screenUv, farDist);
    let transF = lcPathTransmittanceRgb(dir, farDist);
    finalRgb += farL * transF + airF.inScatter * farW;
  }
  let repDist = select(
    farDistSum / max(1e-5, farW),
    nearDistSum / max(1e-5, nearW),
    nearW > 0.08 * alpha
  );
  let invScale = 1.0 / max(1e-6, lc.mieExtinction.w);
  return LcMarchOut(vec4f(max(vec3f(0.0), finalRgb * invScale), alpha), repDist);
}
