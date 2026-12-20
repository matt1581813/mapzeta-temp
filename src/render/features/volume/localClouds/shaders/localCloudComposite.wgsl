// Lab HDR composite for the standardEarth sphere.
// Sky view, solar disc, low-sun aureole and cloud scattering use shared exposure.
// Water shading samples the same cloud field and a filtered reflection footprint.
// Requires: scatteringUtils.wgsl, atmosphereSourceIntegral.wgsl, localCloudAtmo.wgsl.

@group(2) @binding(0) var lcResolvedCloudTex: texture_2d<f32>;

fn lcAgxDefaultContrastApprox(xIn: vec3f) -> vec3f {
  let x = clamp(xIn, vec3f(0.0), vec3f(1.0));
  let x2 = x * x;
  let x4 = x2 * x2;
  return
    15.5 * x4 * x2 -
    40.14 * x4 * x +
    31.96 * x4 -
    6.868 * x2 * x +
    0.4298 * x2 +
    0.1191 * x -
    0.00232;
}

// AgX Punchy with a luminance-dependent warm chroma correction.
fn lcTonemapAgxPunchy(col: vec3f) -> vec3f {
  let agxMat = mat3x3f(
    vec3f(0.842479062253094, 0.0423282422610123, 0.0423756549057051),
    vec3f(0.0784335999999992, 0.878468636469772, 0.0784336),
    vec3f(0.0792237451477643, 0.0791661274605434, 0.879142973793104)
  );
  let agxMatInv = mat3x3f(
    vec3f(1.19687900512017, -0.0528968517574562, -0.0529716355144438),
    vec3f(-0.0980208811401368, 1.15190312990417, -0.0980434501171241),
    vec3f(-0.0990297440797205, -0.0989611768448433, 1.15107367264116)
  );
  var v = agxMat * max(col, vec3f(1e-7));
  v = clamp((log2(v) - (-12.47393)) / (4.026069 - (-12.47393)), vec3f(0.0), vec3f(1.0));
  v = lcAgxDefaultContrastApprox(v);
  let luma = mzLuma(v);
  v = pow(max(v, vec3f(1e-6)), vec3f(1.16));
  v = vec3f(luma) + (v - vec3f(luma)) * 1.16;
  let srgbOut = max(agxMatInv * v, vec3f(0.0));
  let agxLin = pow(max(srgbOut, vec3f(1e-6)), vec3f(2.2));
  let agxY = dot(agxLin, MZ_LUMA_WEIGHTS);

  let cPos = max(col, vec3f(0.0));
  let maxC = max(cPos.r, max(cPos.g, cPos.b));
  let minC = min(cPos.r, min(cPos.g, cPos.b));
  let purity = (maxC - minC) / max(1e-4, maxC);
  let warmDominance = smoothstep(1.28, 2.50, cPos.r / max(0.015, cPos.b));
  let brightGate = smoothstep(0.06, 0.55, maxC);
  let sunsetChromaW = smoothstep(0.26, 0.72, purity) * warmDominance * brightGate;
  if (sunsetChromaW > 0.002 && agxY > 1e-4) {
    let s = cPos / (cPos + vec3f(3.2));
    let sY = max(1e-5, dot(s, MZ_LUMA_WEIGHTS));
    var sc = s * (agxY / sY);
    if (sc.r > 1.0) {
      let exR = (sc.r - 1.0) * MZ_LUMA_WEIGHTS.r;
      sc.r = 1.0;
      let gAdd = min(max(0.0, 1.0 - sc.g), exR / MZ_LUMA_WEIGHTS.g);
      sc.g += gAdd;
      let remY = max(0.0, exR - gAdd * MZ_LUMA_WEIGHTS.g);
      sc.b = clamp(sc.b + remY / MZ_LUMA_WEIGHTS.b, 0.0, 1.0);
    }
    if (sc.g > 1.0) {
      let exG = (sc.g - 1.0) * MZ_LUMA_WEIGHTS.g;
      sc.g = 1.0;
      let rAdd = min(max(0.0, 1.0 - sc.r), exG / MZ_LUMA_WEIGHTS.r);
      sc.r += rAdd;
      let remY = max(0.0, exG - rAdd * MZ_LUMA_WEIGHTS.r);
      sc.b = clamp(sc.b + remY / MZ_LUMA_WEIGHTS.b, 0.0, 1.0);
    }
    let recovery = sunsetChromaW * mix(0.34, 0.12, smoothstep(0.48, 0.92, agxY));
    return mix(agxLin, clamp(sc, vec3f(0.0), vec3f(1.0)), recovery);
  }
  return agxLin;
}

// Integrate two filtered slopes along the long axis. The difference gives
// the between-tap term of the variance, with a band-power estimate below the mip.
fn lcWave(uv: vec2f, delta: vec2f, lod: f32, fine: bool, keep: f32) -> vec3f {
  let a = textureSampleLevel(lcCurlNoiseTex, lcRepeatLinear, uv - delta, lod);
  let b = textureSampleLevel(lcCurlNoiseTex, lcRepeatLinear, uv + delta, lod);
  let left = select(a.xy, a.zw, fine);
  let right = select(b.xy, b.zw, fine);
  let spread = 0.25 * dot(left - right, left - right);
  let variance = spread * keep * keep + 0.12 * (1.0 - keep * keep);
  return vec3f(0.5 * (left + right), variance);
}

@fragment
fn lcCompositeFragmentMain(@location(0) uv: vec2f, @builtin(position) pos: vec4f) -> @location(0) vec4f {
  let dir = lcPixelDir(pos.xy);
  let camUp = lc.localUp.xyz;
  let hCamKm = max(0.0, lc.camForward.w * 0.001);
  let rBotKm = lc.planet.x * 0.001;
  let rCamKm = rBotKm + hCamKm;
  let dirMu = dot(camUp, dir);
  let horizonMu = -sqrt(max(0.0, hCamKm * (2.0 * rBotKm + hCamKm))) / rCamKm;
  let pxRad = lc.viewport.w * lc.camUp.w * 2.0;
  let horizonAa = max(1.5e-4, pxRad * 0.75);
  let skyBlend = smoothstep(-horizonAa, horizonAa, dirMu - horizonMu);
  let gndRoots = lcSphereRoots(dir, 0.0);
  let hitsGround = gndRoots.x > 0.0;

  let expGain = max(1e-6, lc.ozoneExtinction.w * lc.ozoneProfile.w);
  let hasSun = lc.sunDirLux.w > 0.0;
  let sunDir = lc.sunDirLux.xyz;
  let cosS = dot(dir, sunDir);
  let nearSunCone = skyBlend > 0.001 && hasSun && cosS > 0.55;
  let sunConeFade = smoothstep(0.55, 0.78, cosS);

  var sunCenterT = vec3f(0.0);
  var sunLimbAng = 1.57;
  var sunAngOut = 1.57;
  var sunLowFactor = 0.0;
  var boundaryHaze = 0.0;

  var skyRgb = vec3f(0.0);
  if (skyBlend > 0.001) {
    // Force sampling strictly from the sky half of skyViewTex during the 1px horizon AA band.
    let skyDir = select(
      dir,
      normalize(dir + camUp * max(0.0, horizonMu + 2e-5 - dirMu)),
      dirMu < horizonMu + 2e-5
    );
    skyRgb = lcSampleSkyView(skyDir).rgb;
    if (nearSunCone) {
      let sunMu = dot(camUp, sunDir);
      let sunElevDeg = asin(clamp(sunMu, -1.0, 1.0)) * 57.2957795;
      sunLimbAng = acos(clamp(cosS, -1.0, 1.0));
      sunCenterT = lcSampleTransmittance(hCamKm, sunMu);
      let diskT = lcSampleTransmittance(hCamKm, max(dirMu, horizonMu + 2e-5));

      let rawUpProj = camUp - sunDir * sunMu;
      let upProjLen = length(rawUpProj);
      let sunUpAxis = select(vec3f(1.0, 0.0, 0.0), rawUpProj / max(1e-5, upProjLen), upProjLen > 1e-4);
      let deltaVec = dir - sunDir * cosS;
      let dV = dot(deltaVec, sunUpAxis);
      let dH = sqrt(max(0.0, dot(deltaVec, deltaVec) - dV * dV));
      let refractSquash = 1.0 + 0.16 * exp(-max(0.0, sunElevDeg) * 0.45) * exp(-hCamKm * 0.125);
      let angEff = sqrt(dH * dH + (dV * refractSquash) * (dV * refractSquash));
      let sunRad = lc.sunColor.w;
      sunAngOut = max(0.0, angEff - sunRad * 0.85);
      let aaRad = max(0.00045, pxRad * 0.85);
      let diskEdge = 1.0 - smoothstep(max(0.0, sunRad - aaRad), sunRad + aaRad, angEff);
      let rNorm = clamp(angEff / sunRad, 0.0, 1.0);
      let muLimb = sqrt(max(0.0, 1.0 - rNorm * rNorm));
      let limbDark = vec3f(1.0) - vec3f(0.45, 0.62, 0.82) * (1.0 - muLimb);
      let solidAngle = 6.794e-5;
      var diskRad = diskT * limbDark * lc.sunColor.rgb * (lc.sunDirLux.w / solidAngle) * diskEdge;

      if (any(sunCenterT > vec3f(1e-5))) {
        sunLowFactor = (1.0 - smoothstep(1.0, 15.5, sunElevDeg)) * smoothstep(-1.0, 0.25, sunElevDeg);
        let atmoScale = exp(-hCamKm * (1.0 / 5.5));
        let altBoundary = exp(-hCamKm * (1.0 / 2.2));
        let lclMoist = 1.0 - smoothstep(650.0, 1450.0, lc.cloudGeom.x);
        let climateRh = clamp(0.24 + 0.36 * lclMoist + 0.30 * lc.cloudWeather.x, 0.20, 1.0);
        boundaryHaze = altBoundary * climateRh;
        let hazeNorm = clamp(boundaryHaze, 0.0, 1.35);

        if (diskEdge > 0.001) {
          let dExp = diskRad * expGain;
          let dLuma = max(1e-5, mzLuma(dExp));
          let targetPeak = mix(42.0, mix(8.5, 14.0, muLimb * muLimb), sunLowFactor);
          let compLuma = (dLuma * targetPeak) / (dLuma + targetPeak);
          let rawChrom = dExp * (compLuma / dLuma);
          let limbWarm = mix(vec3f(1.18, 0.98, 0.010), vec3f(1.04, 1.06, 0.024), smoothstep(0.15, 0.90, muLimb));
          diskRad = (rawChrom * mix(vec3f(1.0), limbWarm, sunLowFactor)) / expGain;
        }

        let sunIrr = sunCenterT * lc.sunColor.rgb * lc.sunDirLux.w;
        let fbStrength = sunLowFactor * (0.22 + 0.42 * hazeNorm) * atmoScale;
        let fbRad = mix(0.0068, 0.0195, sunLowFactor * (0.40 + 0.60 * min(1.0, hazeNorm))) * mix(0.28, 1.0, atmoScale);
        let fbArg = angEff / max(1e-4, fbRad);
        let fireballLobe = exp(-pow(max(1e-5, fbArg), 2.55));
        let fbWarm = mix(vec3f(1.06, 1.08, 0.014), vec3f(1.42, 0.78, 0.008), smoothstep(0.45, 1.15, fbArg));
        let fireballRad = (mix(vec3f(1.02, 0.96, 0.78), fbWarm, sunLowFactor) * (fireballLobe * 4.6 * fbStrength)) / expGain;

        let coreScale = mix(0.0038, 0.024, sunLowFactor * (0.35 + 0.65 * min(1.0, hazeNorm))) * mix(0.32, 1.0, atmoScale);
        let corePow = mix(2.55, 2.32, sunLowFactor * (0.35 + 0.65 * min(1.0, hazeNorm)));
        let corePsf = 1.0 / pow(1.0 + sunAngOut / max(1e-4, coreScale), corePow);
        let coreAmp = mix(0.28, 4.40, sunLowFactor) * (0.10 + 0.90 * atmoScale) * (0.45 + 0.85 * hazeNorm);
        let coreTint = mix(vec3f(1.0), mix(vec3f(1.22, 1.06, 0.012), vec3f(1.52, 0.48, 0.025), smoothstep(0.008, 0.036, sunAngOut)), sunLowFactor);

        let mieScale = mix(0.048, 0.102, min(1.2, hazeNorm));
        let mieArg = sunLimbAng / max(1e-4, mieScale);
        let miePsf = (1.0 / pow(1.0 + mieArg * mieArg, 1.28)) * sunConeFade;
        let mieAmp = 0.36 * sunLowFactor * (0.32 + 0.68 * hazeNorm) * atmoScale;
        let mieTint = mix(vec3f(1.02, 0.92, 0.82), mix(vec3f(1.52, 0.34, 0.10), vec3f(1.26, 0.24, 0.36), smoothstep(0.020, 0.15, sunLimbAng)), sunLowFactor);

        skyRgb += diskRad + 0.78 * fireballRad + 0.82 * sunIrr * (coreTint * (corePsf * coreAmp) + mieTint * (miePsf * mieAmp));
      } else {
        skyRgb += diskRad;
      }
    }
  }

  var groundRgb = vec3f(0.0);
  if (skyBlend < 0.999) {
    let tangentDistM = sqrt(max(1.0, lc.camForward.w * (2.0 * lc.planet.x + lc.camForward.w)));
    let gDist = select(tangentDistM, gndRoots.x, hitsGround);
    let hitPos = dir * gDist;
    let r0 = lc.planet.x + lc.camForward.w;
    let gndUp = normalize(camUp + hitPos * (1.0 / r0));
    var gndIrrSun = vec3f(0.0);
    var gndIrrSky = vec3f(0.0);
    var cloudShadow = 1.0;
    var sunT = vec3f(0.0);
    var muS = 0.0;
    if (hasSun) {
      muS = dot(gndUp, sunDir);
      sunT = lcSampleTransmittance(0.0, muS);
      let skyI = lcSampleSkyIrradiance(0.0, muS);
      // Three samples of the same field approximate the water shadow.
      let bS = lc.planet.x * max(0.0, muS);
      let baseAlt = lc.cloudGeom.x;
      let depthAlt = lc.cloudGeom.y;
      let topAlt = baseAlt + depthAlt;
      let sBase = sqrt(bS * bS + baseAlt * (2.0 * lc.planet.x + baseAlt)) - bS;
      let sTop = sqrt(bS * bS + topAlt * (2.0 * lc.planet.x + topAlt)) - bS;
      let sSpan = min(max(0.0, sTop - sBase), 24000.0);
      var shTau = 0.0;
      if (muS > 0.02 && lc.cloudWeather.x > 0.05 && gDist < 125000.0 && sSpan > 1.0) {
        let absorb = lcCloudExtinctionCoeff();
        let dsM = sSpan * (1.0 / 3.0);
        let footRef = max(dsM * 0.45, 40.0) / max(0.5, lc.cloudGeom.z);
        for (var k = 0; k < 3; k++) {
          let frac = (f32(k) + 0.5) * (1.0 / 3.0);
          let shPos = hitPos + sunDir * (sBase + sSpan * frac);
          let hShAlt = lcHeightAt(shPos);
          let hSh = (hShAlt - baseAlt) / max(1.0, depthAlt);
          if (hSh >= 0.0 && hSh <= 1.0) {
            shTau += lcMacroDensityOnly(shPos, hSh, footRef) * dsM * absorb;
          }
        }
      }
      let shFade = 1.0 - smoothstep(60000.0, 122000.0, gDist);
      cloudShadow = mix(1.0, exp(-shTau * 0.30), shFade);
      let sunColLux = lc.sunColor.rgb * lc.sunDirLux.w;
      gndIrrSun = sunT * max(0.0, muS) * cloudShadow * sunColLux;
      gndIrrSky = skyI * mix(0.62, 1.0, cloudShadow) * sunColLux;
    }
    var gndIrrMoon = vec3f(0.0);
    if (lc.moonDirLux.w > 0.0) {
      let muM = dot(gndUp, lc.moonDirLux.xyz);
      let moonT = lcSampleTransmittance(0.0, muM);
      let skyI = lcSampleSkyIrradiance(0.0, muM);
      gndIrrMoon = (moonT * max(0.0, muM) + skyI) * lc.moonColor.rgb * lc.moonDirLux.w;
    }

    // P1-3: Band-limited mipmapped ocean surface with huge-scale aperiodic domain warp + analytical Gerstner swells
    // + unresolved-variance roughness transfer + low-frequency overhead cloud reflection!
    let horizScale = max(0.5, lc.cloudGeom.z);
    let worldE = lc.cloudAnchor.x * horizScale + dot(hitPos, lc.localEast.xyz);
    let worldN = lc.cloudAnchor.y * horizScale + dot(hitPos, lc.localNorth.xyz);
    let simT = lc.localEast.w;
    let shortAxis = gDist * pxRad;
    let longAxis = shortAxis / max(0.003, abs(dot(gndUp, dir)));
    let groundFootM = max(shortAxis, longAxis * 0.5);
    let horizontal = vec2f(dot(dir, lc.localEast.xyz), dot(dir, lc.localNorth.xyz));
    let delta = horizontal * (0.25 * longAxis / max(0.001, length(horizontal)));

    // Large scale warp breaks the regular spacing of the curl octaves.
    let macroWarp = textureSampleLevel(
      lcWeatherMapTex,
      lcRepeatLinear,
      vec2f(worldE, worldN) * (1.0 / 9200.0) + vec2f(0.13, 0.37),
      0.0
    );
    let wShift = (macroWarp.rg - vec2f(0.5)) * 185.0 + vec2f(
      sin(worldN * 0.0017 + worldE * 0.0009) * 62.0,
      cos(worldE * 0.0019 - worldN * 0.0008) * 62.0
    );
    let pW = vec2f(worldE, worldN) + wShift;

    // Each tap covers half of the projected major axis.
    let lod0 = clamp(log2(max(1.0, groundFootM * (128.0 / 610.0) * 0.85)), 0.0, 7.0);
    let lod1 = clamp(log2(max(1.0, groundFootM * (128.0 / 197.0) * 0.85)), 0.0, 7.0);
    let lod2 = clamp(log2(max(1.0, groundFootM * (128.0 / 67.0) * 0.85)), 0.0, 7.0);
    let aa0 = 1.0 - smoothstep(2.5, 6.0, lod0);
    let aa1 = 1.0 - smoothstep(2.0, 5.5, lod1);
    let aa2 = 1.0 - smoothstep(1.5, 4.8, lod2);

    let wUv0 = vec2f(pW.x * 0.94 + pW.y * 0.34, -pW.x * 0.34 + pW.y * 0.94) * (1.0 / 610.0) + vec2f(simT * 0.009, -simT * 0.006);
    let wUv1 = vec2f(pW.x * 0.59 - pW.y * 0.81, pW.x * 0.81 + pW.y * 0.59) * (1.0 / 197.0) + vec2f(-simT * 0.017, simT * 0.013);
    let wUv2 = vec2f(pW.x * 0.24 + pW.y * 0.97, -pW.x * 0.97 + pW.y * 0.24) * (1.0 / 67.0) + vec2f(simT * 0.029, simT * 0.022);
    let d0 = vec2f(0.94 * delta.x + 0.34 * delta.y, -0.34 * delta.x + 0.94 * delta.y);
    let d1 = vec2f(0.59 * delta.x - 0.81 * delta.y, 0.81 * delta.x + 0.59 * delta.y);
    let d2 = vec2f(0.24 * delta.x + 0.97 * delta.y, -0.97 * delta.x + 0.24 * delta.y);
    let c0 = lcWave(wUv0, d0 / 610.0, lod0, false, aa0);
    let c1 = lcWave(wUv1, d1 / 197.0, lod1, true, aa1);
    let c2 = lcWave(wUv2, d2 / 67.0, lod2, true, aa2);

    // Add 2 incommensurate analytical swell trains so wave structure never shares one single Curl texture pattern.
    let gPhA = worldE * 0.0137 + worldN * 0.0091 + simT * 0.55 + macroWarp.b * 3.1;
    let gPhB = -worldE * 0.0193 + worldN * 0.0227 - simT * 0.72 + macroWarp.g * 2.7;
    let gerstGrad =
      vec2f(0.83, 0.55) * (cos(gPhA) * 0.014 * aa0) +
      vec2f(-0.65, 0.76) * (cos(gPhB) * 0.012 * aa1);

    let swellGrad =
      gerstGrad +
      (c0.xy - vec2f(0.5)) * (0.036 * aa0) +
      (c1.xy - vec2f(0.5)) * (0.034 * aa1) +
      (c2.xy - vec2f(0.5)) * (0.026 * aa2);
    let aerialW = smoothstep(3200.0, 10500.0, lc.camForward.w);
    let waveAmp = (1.0 - 0.88 * aerialW);
    let waterNormal = normalize(
      gndUp + (lc.localEast.xyz * swellGrad.x + lc.localNorth.xyz * swellGrad.y) * (2.2 * waveAmp)
    );
    let viewVec = -dir;
    let nDotVMacro = max(0.02, dot(gndUp, viewVec));
    let nDotVRipple = max(0.02, dot(waterNormal, viewVec));
    let nDotV = mix(nDotVMacro, nDotVRipple, 0.26);
    let fresnel = 0.02 + 0.98 * pow(max(1e-5, 1.0 - nDotV), 5.0);

    // Deep marine subsurface scatter (rich dark oceanic navy-teal at ground level, crisp sunlit marine shelf at 12 km aerial views).
    let macroBathy = clamp(0.92 + 0.14 * (macroWarp.b - 0.5), 0.82, 1.08);
    let waterAlbedo = mix(vec3f(0.011, 0.036, 0.062), vec3f(0.042, 0.092, 0.126), aerialW) * macroBathy;
    var waterL = (gndIrrSun + gndIrrSky + gndIrrMoon) * waterAlbedo * MZ_INV_PI * (1.0 - fresnel * 0.72);

    // Ripple direction for sky radiance, low-frequency swell mirror for the cloud footprint
    // (avoids high-frequency wave crests swinging reflection travel across sharp cloud edges).
    var reflDir = reflect(dir, waterNormal);
    let reflMu = dot(camUp, reflDir);
    if (reflMu < horizonMu + 0.015) {
      reflDir = normalize(reflDir + camUp * (horizonMu + 0.015 - reflMu));
    }
    var skyRefl = lcSampleSkyView(reflDir).rgb * mix(0.36, 0.90, cloudShadow);
    let reflectW = (1.0 - aerialW) * smoothstep(0.02, 0.14, fresnel);
    if (reflectW > 0.0 && lc.cloudWeather.x > 0.005 && hasSun) {
      let lowSwell = (c0.xy - vec2f(0.5)) * (0.036 * aa0);
      let macroWaterN = normalize(
        gndUp + (lc.localEast.xyz * lowSwell.x + lc.localNorth.xyz * lowSwell.y) * (0.28 * waveAmp)
      );
      let mirror = reflect(dir, macroWaterN);
      let b = lc.planet.x * max(0.035, dot(gndUp, mirror));
      let midAlt = lc.cloudGeom.x + 0.32 * lc.cloudGeom.y;
      let c = midAlt * (2.0 * lc.planet.x + midAlt);
      let travel = c / (sqrt(b * b + c) + b);
      let reflPos = hitPos + mirror * travel;
      let grid = lcGridPos(reflPos);
      let cacheW = lcCacheWeight(grid);
      let uvCloud = grid / LC_GRID;
      var coverSmooth = 0.0;
      var visibility = 0.5;
      if (cacheW > 0.0) {
        let column = textureSampleLevel(lcColumns, lcClampLinear, uvCloud, 0.0);
        let lighting = textureSampleLevel(lcLighting, lcClampLinear, vec3f(uvCloud, column.w), 0.0);
        // Combine column optical depth with the multi-kilometre blurred sky-gap ring to emulate rough-water footprint blur.
        coverSmooth = mix(1.0 - exp(-column.x * 0.22), 1.0 - lighting.z, 0.58);
        visibility = 0.55 * lighting.z + 0.45 / (1.0 + lighting.x * 0.25);
      }
      let fade = 1.0 - smoothstep(18000.0, 68000.0, travel + gDist);
      if (cacheW < 1.0 && fade > 0.0) {
        let blurFoot = max(650.0, (travel * 0.065 + groundFootM) / horizScale);
        let rho = lcMacroDensityOnly(reflPos, 0.32, blurFoot);
        let farTau = rho * lc.cloudGeom.y * lcCloudExtinctionCoeff() * 0.36;
        let farCover = 1.0 - exp(-farTau * 0.24);
        coverSmooth = mix(farCover, coverSmooth, cacheW);
        visibility = mix(1.0 / (1.0 + 0.32 * farTau), visibility, cacheW);
      }
      let skyI = lcSampleSkyIrradiance(midAlt * 0.001, muS);
      let incident = skyI * (0.16 + 0.34 * visibility) + sunT * max(0.0, muS) * visibility * 0.22;
      let reflected = incident * lc.sunColor.rgb * (lc.sunDirLux.w * MZ_INV_PI);
      skyRefl = mix(skyRefl, reflected, 0.48 * reflectW * fade * clamp(coverSmooth, 0.0, 1.0));
    }
    waterL += skyRefl * fresnel * (1.0 - 0.42 * aerialW);

    // GGX alpha squared absorbs the variance lost by the resolved slope field.
    if (hasSun && muS > 0.005) {
      let halfVec = normalize(sunDir + viewVec);
      let nDotH = clamp(dot(waterNormal, halfVec), 0.0, 1.0);
      let lost = dot(vec3f(c0.z, c1.z, c2.z), vec3f(0.001296, 0.001156, 0.000676))
        + 0.000098 * (1.0 - aa0 * aa0) + 0.000072 * (1.0 - aa1 * aa1);
      let alpha = mix(0.032, 0.068, aerialW);
      let a2 = alpha * alpha + 2.42 * waveAmp * waveAmp * lost;
      let denom = nDotH * nDotH * (a2 - 1.0) + 1.0;
      let ggxD = a2 / (MZ_PI * denom * denom);
      let glitter = ggxD * fresnel * 0.25;
      waterL += gndIrrSun * (glitter / (1.0 + glitter / 5.2));
    }

    let groundL = waterL;
    // In-scatter comes from the ground half of the sky-view LUT.
    let gndDir = select(
      dir,
      normalize(dir - camUp * max(0.0, dirMu - (horizonMu - 2e-5))),
      dirMu > horizonMu - 2e-5
    );
    let gndInScatter = lcSampleSkyView(gndDir).rgb;
    let dKm = gDist * 0.001;
    let h0 = max(0.0, lcHeightAt(dir * (gDist * 0.211324865)) * 0.001);
    let h1 = max(0.0, lcHeightAt(dir * (gDist * 0.788675135)) * 0.001);
    let avgExt = (lcAtmExtinction(lcAtmDensity(h0)) + lcAtmExtinction(lcAtmDensity(h1))) * 0.5;
    let gndTransRgb = exp(-avgExt * dKm);
    groundRgb = groundL * gndTransRgb + gndInScatter;
  }

  let bgRgb = mix(groundRgb, skyRgb, skyBlend);

  let cldNorm = textureLoad(lcResolvedCloudTex, vec2i(pos.xy), 0);
  let cldRgb = max(vec3f(0.0), cldNorm.rgb * lc.mieExtinction.w);
  let residual = 1.0 - clamp(cldNorm.a, 0.0, 1.0);
  let cldTrans = residual * smoothstep(0.003, 0.016, residual);
  let cldAlpha = 1.0 - cldTrans;
  var hdr = bgRgb * cldTrans + cldRgb * (cldAlpha / max(0.00001, cldNorm.a));

  // Suppress the additional forward lobe through optically thick paths.
  if (nearSunCone && any(sunCenterT > vec3f(1e-5)) && cldAlpha > 0.0 && cldTrans > 0.30) {
    let thinEnv = cldAlpha * cldTrans * smoothstep(0.30, 0.75, cldTrans);
    let burnScale = mix(0.012, 0.034, sunLowFactor);
    let burnCore = 1.0 / pow(1.0 + sunAngOut / burnScale, 2.30);
    let haloArg = sunLimbAng / mix(0.048, 0.115, sunLowFactor);
    let burnHalo = (1.0 / pow(1.0 + haloArg * haloArg, 1.28)) * sunConeFade;
    let coreTint = mix(vec3f(1.0), mix(vec3f(1.18, 1.10, 0.02), vec3f(1.46, 0.50, 0.03), smoothstep(0.006, 0.034, sunAngOut)), sunLowFactor);
    let haloTint = mix(vec3f(0.98, 1.0, 1.04), vec3f(1.46, 0.34, 0.18), sunLowFactor);
    let sunIrrC = sunCenterT * lc.sunColor.rgb * lc.sunDirLux.w;
    let burnGain = 1.0 + 0.25 * min(1.15, boundaryHaze);
    hdr += sunIrrC * thinEnv * burnGain * (
      coreTint * (burnCore * mix(0.12, 0.38, sunLowFactor)) +
      haloTint * (burnHalo * mix(0.02, 0.08, sunLowFactor))
    );
  }

  let exposed = max(vec3f(0.0), hdr * expGain);
  let tonemapped = lcTonemapAgxPunchy(exposed);
  // Common RGB shoulder leaves room for the positive 1-LSB dither.
  let peak = max(tonemapped.r, max(tonemapped.g, tonemapped.b));
  let excess = max(0.0, peak - 0.80);
  let mapped = min(peak, 0.80) + 0.167 * excess / (0.167 + excess);
  let srgb = mzLinearToSrgb(tonemapped * (mapped / max(peak, 1e-6)));
  // 1-LSB isotropic Void-and-Cluster blue-noise triangular dither with tile-breaking per-block offset (P2).
  let pInt = vec2i(floor(pos.xy));
  let blk = pInt >> vec2u(6u);
  let tileShift = vec2i((blk.x * 23 + blk.y * 41) & 63, (blk.x * 37 + blk.y * 19) & 63);
  let bnD = textureLoad(lcBlueNoiseTex, (pInt + tileShift) & vec2i(63), 0);
  let dither = (bnD.g - bnD.b) * (1.0 / 255.0);
  return vec4f(clamp(srgb + vec3f(dither), vec3f(0.0), vec3f(1.0)), 1.0);
}
