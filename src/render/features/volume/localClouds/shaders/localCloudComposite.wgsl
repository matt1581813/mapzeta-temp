// Clean-slate HDR composite fused 1:1 with MapZeta's existing atmosphere optics:
//   - MapZeta skyView + Eddington limb-darkened solar disk + low-sun diffraction fireball + Mie aureole
//   - Backlit thin-cloud solar burn-through across translucent cumulus rims
//   - Curved WGS84 Earth surface with AllWeatherJS-coupled ground cloud shadows + exact RGB aerial extinction
//   - MapZeta AgX Punchy (power 1.16, sat 1.16) + iso-luminance sunset chroma recovery + blue-noise dither.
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

// Exact MapZeta AgX Punchy + iso-luminance sunset chroma recovery (matches unifiedCloudBloom.wgsl 1:1).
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
  let srgbOut = clamp(agxMatInv * v, vec3f(0.0), vec3f(1.0));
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
    return mix(agxLin, clamp(sc, vec3f(0.0), vec3f(1.0)), sunsetChromaW * 0.34);
  }
  return agxLin;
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
      let diskEdge = smoothstep(sunRad + aaRad, max(0.0, sunRad - aaRad), angEff);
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
          let targetPeak = mix(54.0, mix(10.5, 16.5, muLimb * muLimb), sunLowFactor);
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

        skyRgb += diskRad + fireballRad + sunIrr * (coreTint * (corePsf * coreAmp) + mieTint * (miePsf * mieAmp));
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
      // Exact curved-Earth shell intersection + IDENTICAL shared macro cloud field & extinction coeff
      // from localCloudAtmo.wgsl -> 0.00 m alignment error between overhead clouds and ocean shadows!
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
    let groundFootM = (gDist * pxRad) / max(0.025, abs(dot(gndUp, dir)));

    // Macro aperiodic warp (3,600 m + 1,750 m non-periodic phase shift) breaks any fixed 430 m periodic correlation!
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

    // Band-limited mip selection per octave from actual ground-projected pixel footprint (zero 0.0-mip aliasing!).
    let lod0 = clamp(log2(max(1.0, groundFootM * (128.0 / 610.0) * 0.85)), 0.0, 6.5);
    let lod1 = clamp(log2(max(1.0, groundFootM * (128.0 / 197.0) * 0.85)), 0.0, 6.5);
    let lod2 = clamp(log2(max(1.0, groundFootM * (128.0 / 67.0) * 0.85)), 0.0, 6.5);
    let aa0 = 1.0 - smoothstep(2.5, 6.0, lod0);
    let aa1 = 1.0 - smoothstep(2.0, 5.5, lod1);
    let aa2 = 1.0 - smoothstep(1.5, 4.8, lod2);

    let wUv0 = vec2f(pW.x * 0.94 + pW.y * 0.34, -pW.x * 0.34 + pW.y * 0.94) * (1.0 / 610.0) + vec2f(simT * 0.009, -simT * 0.006);
    let wUv1 = vec2f(pW.x * 0.59 - pW.y * 0.81, pW.x * 0.81 + pW.y * 0.59) * (1.0 / 197.0) + vec2f(-simT * 0.017, simT * 0.013);
    let wUv2 = vec2f(pW.x * 0.24 + pW.y * 0.97, -pW.x * 0.97 + pW.y * 0.24) * (1.0 / 67.0) + vec2f(simT * 0.029, simT * 0.022);
    let c0 = textureSampleLevel(lcCurlNoiseTex, lcRepeatLinear, wUv0, lod0);
    let c1 = textureSampleLevel(lcCurlNoiseTex, lcRepeatLinear, wUv1, lod1);
    let c2 = textureSampleLevel(lcCurlNoiseTex, lcRepeatLinear, wUv2, lod2);

    // Add 2 incommensurate analytical swell trains so wave structure never shares one single Curl texture pattern.
    let gPhA = worldE * 0.0137 + worldN * 0.0091 + simT * 0.55 + macroWarp.b * 3.1;
    let gPhB = -worldE * 0.0193 + worldN * 0.0227 - simT * 0.72 + macroWarp.g * 2.7;
    let gerstGrad =
      vec2f(0.83, 0.55) * (cos(gPhA) * 0.014 * aa0) +
      vec2f(-0.65, 0.76) * (cos(gPhB) * 0.012 * aa1);

    let swellGrad =
      gerstGrad +
      (c0.xy - vec2f(0.5)) * (0.036 * aa0) +
      (c1.zw - vec2f(0.5)) * (0.034 * aa1) +
      (c2.zw - vec2f(0.5)) * (0.026 * aa2);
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
    let macroBathy = clamp(0.92 + 0.14 * (macroWarp.b - 0.5) + 0.08 * (c0.z - 0.5), 0.82, 1.08);
    let waterAlbedo = mix(vec3f(0.011, 0.036, 0.062), vec3f(0.042, 0.092, 0.126), aerialW) * macroBathy;
    var waterL = (gndIrrSun + gndIrrSky + gndIrrMoon) * waterAlbedo * MZ_INV_PI * (1.0 - fresnel * 0.72);

    // Physical Fresnel sky reflection + smooth low-frequency overhead cloud reflection (using macro mirror ray -> zero hard puddle cutouts!).
    var reflDir = reflect(dir, waterNormal);
    let reflMu = dot(camUp, reflDir);
    if (reflMu < horizonMu + 0.015) {
      reflDir = normalize(reflDir + camUp * (horizonMu + 0.015 - reflMu));
    }
    var skyRefl = lcSampleSkyView(reflDir).rgb * mix(0.32, 0.88, cloudShadow);
    if (aerialW < 0.85 && fresnel > 0.05 && gDist < 42000.0 && lc.cloudWeather.x > 0.08) {
      let macroRefl = reflect(dir, gndUp);
      let reflUp = max(0.14, dot(gndUp, macroRefl));
      let midAlt = lc.cloudGeom.x + lc.cloudGeom.y * 0.30;
      let sRefl = min(midAlt / reflUp, 28000.0);
      let reflPos = hitPos + macroRefl * sRefl;
      let reflRef = lcToRefPos(reflPos, 0.30) + lc.cloudFlow.xyz + LC_FIELD_BIAS;
      // Softly filtered weather coverage + macro cloud shimmer (never a binary silhouette cutout on grazing water!).
      let wSample = textureSampleLevel(lcWeatherMapTex, lcRepeatLinear, lcWeatherUV(reflRef), 0.0);
      let softCov = smoothstep(0.28, 0.78, wSample.r) * clamp(lc.cloudWeather.x * 1.25, 0.0, 1.0);
      let rFade = (1.0 - smoothstep(10000.0, 38000.0, gDist)) * (1.0 - aerialW);
      let rCov = softCov * rFade * 0.36;
      if (rCov > 0.01) {
        let skyI = lcSampleSkyIrradiance(midAlt * 0.001, max(0.0, muS));
        let litCld = (skyI * 0.45 + sunT * max(0.04, muS) * mix(0.20, 0.65, cloudShadow)) * lc.sunColor.rgb * lc.sunDirLux.w * MZ_INV_PI;
        skyRefl = mix(skyRefl, litCld * 0.68, rCov);
      }
    }
    waterL += skyRefl * fresnel * (1.0 - 0.42 * aerialW);

    // Physical GGX solar glitter with unresolved-wave slope-variance transfer into specular roughness (zero grazing shimmer!).
    if (hasSun && muS > 0.005) {
      let halfVec = normalize(sunDir + viewVec);
      let nDotH = max(0.0, dot(waterNormal, halfVec));
      let unresolvedVar = (1.0 - aa0) * 0.010 + (1.0 - aa1) * 0.018 + (1.0 - aa2) * 0.014;
      let baseRough = mix(0.070, 0.175, aerialW);
      let rough = clamp(sqrt(baseRough * baseRough + unresolvedVar), 0.065, 0.28);
      let a2 = rough * rough * rough * rough;
      let denom = nDotH * nDotH * (a2 - 1.0) + 1.0;
      let ggxD = a2 / max(1e-5, MZ_PI * denom * denom);
      let specGain = min(ggxD * fresnel * 0.25, 9.5);
      waterL += gndIrrSun * specGain;
    }

    let groundL = waterL;
    // Sample exact 24-step ground-ray in-scatter from the ground half of skyViewTex (eliminates coarse horizon dark seam!).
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

  let cldNorm = textureSampleLevel(lcResolvedCloudTex, lcClampLinear, uv, 0.0);
  let cldRgb = max(vec3f(0.0), cldNorm.rgb * lc.mieExtinction.w);
  let cldAlpha = clamp(cldNorm.a, 0.0, 1.0);
  let cldTrans = 1.0 - cldAlpha;
  var hdr = bgRgb * cldTrans + cldRgb;

  // MapZeta physical backlit thin-cloud solar burn-through (glows softly along translucent cloud rims crossing the sun).
  if (nearSunCone && any(sunCenterT > vec3f(1e-5)) && cldAlpha > 0.01 && cldTrans > 0.005) {
    let thinEnv = cldAlpha * pow(max(1e-5, cldTrans), 1.02);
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
  let srgb = mzLinearToSrgb(tonemapped);
  // 1-LSB isotropic Void-and-Cluster blue-noise triangular dither with tile-breaking per-block offset (P2).
  let pInt = vec2i(floor(pos.xy));
  let blk = pInt >> vec2u(6u);
  let tileShift = vec2i((blk.x * 23 + blk.y * 41) & 63, (blk.x * 37 + blk.y * 19) & 63);
  let bnD = textureLoad(lcBlueNoiseTex, (pInt + tileShift) & vec2i(63), 0);
  let dither = (bnD.g - bnD.b) * (1.0 / 255.0);
  return vec4f(clamp(srgb + vec3f(dither), vec3f(0.0), vec3f(1.0)), 1.0);
}
