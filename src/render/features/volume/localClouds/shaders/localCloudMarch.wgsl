// Clean-slate local volumetric clouds: shared AllWeatherJS macro field (from localCloudAtmo.wgsl) +
// fine Nyquist-pruned detail erosion + true curved-Earth outer-shell sun optical depth +
// energy-conserving 3-octave multi-scattering + 2-bin Gauss-Legendre aerial perspective.
// Requires: scatteringUtils.wgsl, atmosphereSourceIntegral.wgsl, localCloudAtmo.wgsl.

struct LcMarchOut {
  @location(0) color: vec4f,
  @location(1) distM: f32,
};

struct LcCloudSample {
  density: f32,
  hCol: f32,
  bellyTex: f32,
};

fn lcHgPhase(cosTheta: f32, g: f32) -> f32 {
  let g2 = g * g;
  let denom = max(1e-3, 1.0 + g2 - 2.0 * g * cosTheta);
  return (1.0 - g2) / (4.0 * MZ_PI * denom * sqrt(denom));
}

// Evaluate full cloud density (shared macro field + per-frequency Nyquist-pruned detail erosion)
// plus soft internal belly variation for realistic thick-cloud undersides without height-ridge meat folds.
fn lcSampleCloud(pRef: vec3f, h: f32, footRef: f32, fine: bool) -> LcCloudSample {
  let m = lcEvalMacroField(pRef, h, footRef);
  if (!m.valid) {
    return LcCloudSample(0.0, 0.0, 1.0);
  }
  var mass = m.mass;
  var base = m.base;
  let hCol = m.hCol;
  let flow = lc.cloudFlow.xyz;
  var bellyTex = clamp(0.66 + 0.50 * m.billow.a + 0.22 * (m.lift.b - 0.5), 0.44, 1.38);

  let boilHardness = clamp(
    m.convection * 0.50 + m.heroSeed * 0.26 + smoothstep(0.22, 0.65, hCol) * 0.34 - m.calmSheet * 0.52,
    0.0,
    1.0
  );
  // Calm stratiform overcast sheets strongly suppress boiling erosion while active pockets retain full detail.
  let detStr = lc.cloudWeather.w * (1.0 - 0.86 * m.calmSheet);
  if (fine && detStr > 0.001) {
    let lodGrit = clamp(log2(max(1.0, footRef * (96.0 / 345.0) * 0.5)), 0.0, 4.0);
    let gritAmp = detStr * (1.0 - smoothstep(2.6, 4.0, lodGrit));
    if (gritAmp > 0.01) {
      let fold = m.q + vec3f(m.billow.g - 0.48, (0.48 - m.billow.a) * 0.55, (m.billow.r - m.billow.g) * 0.65) * 82.0;
      let grit = lcCloudGrain4((fold.yzx + flow.yzx * 0.09) * (1.0 / 345.0) + vec3f(0.26, 0.205, 0.05), lodGrit);
      let erosion = (grit.a - 0.49) * 0.145 + (grit.r - 0.49) * 0.085 + 0.075 * (grit.g - 0.5);
      // P1-A: Feed multi-scale overhead optical-depth pockets (grit + fray, zero extra fetches!) into bellyTex
      // so broad thick undersides in 01/02 show genuine soft misty skylight filtering instead of flat plastic.
      bellyTex += ((grit.a - 0.49) * 0.56 + (grit.r - 0.49) * 0.28) * gritAmp;

      let lodFray = clamp(log2(max(1.0, footRef * (96.0 / 94.0) * 0.5)), 0.0, 4.0);
      let frayAmp = gritAmp * (1.0 - smoothstep(2.1, 3.6, lodFray));
      var shred = 0.0;
      var frayVec = vec3f(0.0);
      if (frayAmp > 0.01) {
        let gritWarp = vec3f(grit.a - 0.5, grit.g - 0.5, 0.5 - grit.r) * 26.0;
        let fray = lcCloudGrain4((fold.zxy + flow.zxy * 0.19 + gritWarp) * (1.0 / 94.0) + vec3f(0.03, 0.61, 0.205), lodFray);
        shred = ((fray.a - 0.495) * 0.68 + (fray.r - 0.50) * 0.38 + 0.52 * (fray.g - 0.5)) * (frayAmp / max(1e-4, gritAmp));
        frayVec = vec3f(fray.g - 0.5, 0.5 - fray.a, fray.r - fray.g);
        bellyTex += (fray.a - 0.495) * 0.48 * frayAmp;
      }
      bellyTex = clamp(bellyTex, 0.40, 1.52);

      let baseHeightSoft = smoothstep(0.0, 0.28, hCol);
      let bellyCore = smoothstep(0.06, 0.28, mass);
      let curls = (erosion * (0.56 + 0.84 * hCol) + (0.056 + 0.044 * baseHeightSoft) * shred) * gritAmp;
      base += (0.14 * (1.0 - 0.58 * bellyCore) + 0.16 * baseHeightSoft) * curls + (grit.a - 0.49) * 0.028 * gritAmp;
      mass += (0.82 + 0.22 * baseHeightSoft) * curls + (grit.a - 0.49) * 0.095 * bellyCore * (1.0 - baseHeightSoft) * gritAmp;

      if (mass < 0.13 || base < 0.09) {
        let lodFringe = clamp(log2(max(1.0, footRef * (96.0 / 34.0) * 0.45)), 0.0, 4.0);
        let fringeAmp = frayAmp * (1.0 - smoothstep(1.6, 3.2, lodFringe));
        if (fringeAmp > 0.01) {
          let wispCoord = (fold + flow * 0.11 + frayVec * 10.0) * vec3f(1.0 / 42.0, 1.0 / 34.0, 1.0 / 36.0);
          let fringe = lcCloudGrain4(wispCoord, lodFringe);
          let wispGain = mix(1.32, 0.84, boilHardness);
          let fineEdge = ((fringe.a - 0.48) * 0.050 + (fringe.r - 0.48) * 0.020 + (fringe.g - 0.51) * 0.022) * fringeAmp * wispGain;
          mass += fineEdge * 0.54;
          base += 0.22 * (1.0 - 0.45 * bellyCore) * fineEdge;
        }
      }
    }
  }

  let bodyLo = mix(-0.046, -0.016, boilHardness);
  let bodyHi = mix(0.242, 0.146, boilHardness);
  let body = smoothstep(bodyLo, bodyHi, mass);
  let baseRampHi = 0.118 + 0.036 * (1.0 - m.convection);
  let colTopCap = 1.0 - smoothstep(0.88, 1.0, hCol);
  let d = body * smoothstep(-0.042, baseRampHi, base) * colTopCap;
  return LcCloudSample(d, hCol, bellyTex);
}

// P0-A fix: True curved-Earth outer-shell intersection along primaryDir + full [0, 1] partition for ANY nSteps (2..6)
// + zero duplicate initial segment integration.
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

// Energy-conserving 3-octave multi-scattering (Oz Volumes) + local-hCol sky visibility + soft belly mist relief.
fn lcLightPhysicalMultiScatter(
  tau: f32,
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

  // P1-B fix: Soft-shoulder forward phase & tighter thin-edge silver-lining prevent 05 from flattening into a wide R=255 gold stripe.
  var msPhaseSum = 0.0;
  var a = 1.0;
  var b = 1.0;
  var c = 1.0;
  for (var oct = 0; oct < 3; oct++) {
    let hgFwd = lcHgPhase(muViewLight, 0.66 * c);
    let hgBack = lcHgPhase(muViewLight, -0.24 * c);
    let phaseOct = mix(hgBack, hgFwd, 0.70);
    let silver = select(0.0, lcHgPhase(muViewLight, 0.90) * 0.14 * exp(-tau * 0.45), oct == 0);
    msPhaseSum += a * exp(-tau * b) * (phaseOct + silver);
    a *= 0.48;
    b *= 0.34;
    c *= 0.52;
  }
  let facing = max(0.0, muViewLight);
  let powder = 1.0 - 0.24 * exp(-tau * 1.9) * smoothstep(0.14, 0.65, localDensity) * (1.0 - 0.88 * facing * facing);
  let rawBrdf = msPhaseSum * 3.85 * powder;
  let maxBrdf = 2.65 * MZ_INV_PI;
  let scatterBRDF = (rawBrdf * maxBrdf) / (rawBrdf + maxBrdf * 0.82);

  // P1-A & P1-D: Local-column hCol + overhead optical-thickness mist modulation restore natural soft relief inside 01/02 dark bellies.
  let highSunOccl = mix(0.0, 1.0 - exp(-tau * 0.26), smoothstep(0.22, 0.72, muLightUp));
  let crownHeightVis = mix(0.34, 1.08, smoothstep(0.04, 0.82, hCol));
  let selfPocketAo = 1.0 - 0.28 * smoothstep(0.18, 0.82, localDensity) * (1.0 - smoothstep(0.42, 0.90, hCol));
  let valleyAo = 1.0 - 0.22 * highSunOccl * (1.0 - smoothstep(0.62, 0.94, hCol));
  let mistMod = mix(bellyTex, 1.0, smoothstep(0.40, 0.85, hCol));
  let skyVis = crownHeightVis * selfPocketAo * valleyAo * mistMod;

  let rain = lc.cloudWeather.y;
  let sunsetW = select(1.0 - smoothstep(0.02, 0.24, max(0.0, muLightUp)), 0.0, isLunar);
  // Gentler twilight cool tint avoids harsh flat blue-hole cloud valleys in 07 while keeping warm/cool contrast.
  let coolTint = mix(vec3f(0.88, 0.94, 1.10), vec3f(0.98, 0.99, 1.02), smoothstep(0.10, 0.74, hCol));
  var amb = skyIrr * (MZ_INV_PI * 0.88) * skyVis * coolTint * (1.0 - front * 0.10);

  if (!isLunar && lc.moonColor.w > 0.001) {
    let baseVis = exp(-hCol * 2.4) * (1.0 - 0.24 * smoothstep(0.3, 0.9, localDensity));
    amb += gndBounceIrr * lc.groundAlbedo.rgb * (MZ_INV_PI * MZ_INV_PI * 0.95 * lc.moonColor.w) * baseVis;
  }

  let directLuma = mzLuma(directRad);
  let fillColor = mix(directRad, vec3f(directLuma), 0.30 * sunsetW);
  let effDirect = mix(fillColor, directRad, exp(-tau * 0.24));
  var radiance = amb + effDirect * scatterBRDF;
  radiance *= mix(vec3f(1.0), vec3f(0.56, 0.68, 0.84), rain);
  return max(radiance, vec3f(0.0));
}

fn lcCloudShellRange(dir: vec3f, baseAltM: f32, topAltM: f32, maxDistM: f32) -> vec2f {
  let gnd = lcSphereRoots(dir, 0.0);
  let gndLimit = select(maxDistM, min(maxDistM, gnd.x), gnd.x > 0.0);
  let outer = lcSphereRoots(dir, topAltM);
  if (outer.y <= 0.0) {
    return vec2f(0.0, 0.0);
  }
  let inner = lcSphereRoots(dir, baseAltM);
  var startM = max(0.0, outer.x);
  var endM = min(gndLimit, outer.y);
  if (inner.x > startM) {
    endM = min(endM, inner.x);
  } else if (inner.y > startM) {
    startM = inner.y;
  }
  return vec2f(startM, max(startM, endM));
}

// 2-point Gauss-Legendre curved-Earth atmospheric RGB transmittance matching lcAerialTex integration.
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
  let fullPx = min(floor(qPos.xy) * 2.0 + lc.quarterInfo.zw, lc.viewport.xy - vec2f(1.0)) + vec2f(0.5);
  let dir = lcPixelDir(fullPx);
  let baseAltM = lc.cloudGeom.x;
  let depthM = lc.cloudGeom.y;
  let topAltM = baseAltM + depthM;
  let horizScale = max(0.5, lc.cloudGeom.z);
  let camAltM = lc.camForward.w;

  let maxDistM = mix(165000.0, 225000.0, smoothstep(3000.0, 16000.0, camAltM));
  let bounds = lcCloudShellRange(dir, baseAltM, topAltM, maxDistM);
  let spanM = bounds.y - bounds.x;
  if (spanM <= 1.0) {
    return LcMarchOut(vec4f(0.0, 0.0, 0.0, 0.0), -1.0);
  }

  let cycle = floor(lc.localUp.w * 0.25);
  let ign = fract(52.9829189 * fract(dot(fullPx, vec2f(0.06711056, 0.00583715))) + fract(cycle * 0.6180339887));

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
  let baseStepM = clamp(min(spanM / f32(nSteps), depthM * 0.020), 18.0, 32.0);
  var t = bounds.x + baseStepM * (0.05 + 0.90 * ign);
  var prevEmptyT = bounds.x;
  var trans = 1.0;
  let splitDistM = 18000.0;
  var nearL = vec3f(0.0);
  var nearDistSum = 0.0;
  var nearW = 0.0;
  var farL = vec3f(0.0);
  var farDistSum = 0.0;
  var farW = 0.0;
  var inCloud = false;
  var emptyStreak = 0;

  let invDepth = 1.0 / max(1.0, depthM);
  let fadeStart = maxDistM * 0.72;
  let fadeEnd = maxDistM;

  for (var i = 0; i < 196; i++) {
    if (t >= bounds.y || trans < 0.008) {
      break;
    }
    let distFactor = 1.0 + t * (1.0 / 13000.0) + (t * t) * (1.0 / 2.2e9);
    let dtFine = min(baseStepM * distFactor, 380.0);
    var dtRaw = select(min(dtFine * 2.25, 1100.0), dtFine, inCloud);
    var dt = min(dtRaw, bounds.y - t);
    if (dt <= 0.1) {
      break;
    }
    let relPos = dir * t;
    let hAlt = lcHeightAt(relPos);
    let h = (hAlt - baseAltM) * invDepth;
    if (h < 0.0 || h > 1.0) {
      prevEmptyT = t;
      t += dt;
      continue;
    }

    let pRef = lcToRefPos(relPos, h);
    // Include 0.24 * dtFine in sampling footprint so high-frequency edges respect both pixel cone & ray step.
    let footRef = (halfPixel * t + dtFine * 0.24) / horizScale;

    if (!inCloud) {
      let coarseD = lcSampleCloud(pRef, h, footRef * 1.4, false).density;
      if (coarseD > 0.001) {
        inCloud = true;
        emptyStreak = 0;
        let backSpan = t - prevEmptyT;
        if (backSpan > dtFine * 0.35) {
          t = prevEmptyT + dtFine * (0.05 + 0.90 * ign);
          continue;
        }
        // P0-B fix: ALWAYS switch dt to fine step before integrating the first hit!
        dt = min(dtFine, bounds.y - t);
      } else {
        prevEmptyT = t;
        t += dt;
        continue;
      }
    }

    let sample = lcSampleCloud(pRef, h, footRef, true);
    if (sample.density > 0.001) {
      emptyStreak = 0;
      let horizFade = 1.0 - smoothstep(fadeStart, fadeEnd, t);
      let effDensity = sample.density * horizFade;
      // Smooth far-distance optical depth cap (no hard 42 km cliff!).
      let maxStepTau = mix(4.5, 1.45, smoothstep(30000.0, 68000.0, t));
      let stepAlpha = 1.0 - exp(-min(effDensity * dt * absorb, maxStepTau));
      let r0 = lc.planet.x + camAltM;
      let localUpAtP = normalize(lc.localUp.xyz + relPos * (1.0 / r0));
      let muLightUp = dot(localUpAtP, primaryDir);

      // Full [0, 1] sun optical depth coverage at EVERY distance (5 taps beyond 75 km still covers 100% of shell exit!).
      let effLightSteps = select(lightSteps, min(lightSteps, 5), t > 75000.0);
      let tau = lcSunlightOpticalDepth(
        relPos, hAlt, primaryDir, muLightUp,
        baseAltM, topAltM, invDepth, absorb, horizScale,
        effLightSteps, t < 16000.0
      );
      let rad = lcLightPhysicalMultiScatter(
        tau, sample.density, sample.hCol, sample.bellyTex, hAlt, muViewLight, muLightUp, front,
        primaryColor, primaryLux, gndBounceIrr, isLunar
      );
      let w = trans * stepAlpha;
      if (t < splitDistM) {
        nearL += w * rad;
        nearDistSum += w * t;
        nearW += w;
      } else {
        farL += w * rad;
        farDistSum += w * t;
        farW += w;
      }
      trans *= (1.0 - stepAlpha);
    } else {
      emptyStreak += 1;
      if (emptyStreak >= 4) {
        inCloud = false;
        prevEmptyT = t;
      }
    }
    t += dt;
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
