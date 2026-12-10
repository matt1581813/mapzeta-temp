// Scene HDR composite pass (outputs exposure-scaled linear HDR to rgba16float for physical optical Bloom & presentation):
//   - Standard atmosphere skyView + physically coupled solar/lunar disks & humid Mie aureole
//   - Curved WGS84 Earth surface with subtle topographic variation, live cloud ground shadow & sub-pixel horizon AA
//   - Distance-sorted high-altitude analytic cloud shells + premultiplied lower volumetric clouds + thin-cloud solar burn-through.

@group(2) @binding(0) var ucCloudLayerTex: texture_2d<f32>;
@group(2) @binding(1) var ucCloudFrontTex: texture_2d<f32>;
@group(2) @binding(2) var ucCloudMetaTex: texture_2d<f32>;

// Non-feedback, depth- & alpha-aware perceptual cross-bilateral outer-rim denoiser.
// Never mutates temporal history (zero blur accumulation across frames), strictly bypasses
// unbiased Teacher MC (uc.localEast.w > 0.5) and 1x1 reference (uc.phase.z <= 1.5), early-outs
// on clear sky & converged solid cloud interiors so crisp Nubis cauliflower relief stays intact.
fn ucLoadDenoisedCloud(px: vec2i) -> vec4f {
  let c0 = textureLoad(ucCloudLayerTex, px, 0);
  if (uc.localEast.w > 0.5 || uc.phase.z <= 1.5 || uc.groundAlbedo.w < 0.5) {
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

  let expGain = max(1e-4, uc.mieExtinction.w * uc.ozoneExtinction.w);
  let invExpGain = 1.0 / expGain;
  let c0P = mzToPerceptual(c0, expGain);
  let cLP = mzToPerceptual(cL, expGain);
  let cRP = mzToPerceptual(cR, expGain);
  let cUP = mzToPerceptual(cU, expGain);
  let cDP = mzToPerceptual(cD, expGain);
  let crossMeanP = (cLP + cRP + cUP + cDP) * 0.25;
  let crossDev = length(c0P - crossMeanP);

  let moveUnc = select(0.0, 1.0 - smoothstep(10.0, 32.0, sampleCount), moved);
  // Compare shadow-belly grain in gamma-lifted sqrt space so dark backlit linear ~0.05 clouds (sRGB ~0.26)
  // have matching perceptual sensitivity to bright crowns (Reinhard ucToPerceptual only compresses highlights!).
  let g0 = sqrt(max(c0P.rgb, vec3f(0.0)));
  let gCrossMean = sqrt(max(crossMeanP.rgb, vec3f(0.0)));
  let gammaCrossDev = length(g0 - gCrossMean);
  if (moveUnc < 0.05 && hasDirect && sampleCount >= 24.0 && rimW < 0.015 && crossDev < 0.055) {
    if (gammaCrossDev <= 0.014) {
      return c0;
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
      return c0;
    }
    let microMean = (cLP * wL + cRP * wR + cUP * wU + cDP * wD) / wSum;
    let peakG = max(g0.r, max(g0.g, g0.b));
    let darkGain = mix(0.66, 0.06, smoothstep(0.70, 0.94, peakG));
    let mBlend = smoothstep(0.014, 0.052, gammaCrossDev) * darkGain * smoothstep(1.2, 3.0, wSum);
    var mOut = mzFromPerceptual(mix(c0P, microMean, mBlend), invExpGain);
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
  let rimBlend = rimW * mix(0.46, 0.94, clamp(uncertainty + nearRimLift, 0.0, 1.0));
  let spikeBlend = spike * mix(0.55, 0.92, clamp(lowSpp * 0.62 + rimW * 0.48 + moveUnc * 0.55 + pinholeW * 0.8, 0.0, 1.0));
  // Suppress low-to-medium amplitude backlit shadow-cone sand grain inside solid cloud interiors during low-SPP / motion.
  // Measure Laplacian in gamma-lifted sqrt space (sensitive to dark linear ~0.05 sunset bellies!), gated strictly by
  // bilateral neighbor support `w8` and dark-mid tone taper so bright crisp cauliflower ridges stay razor sharp.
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
  var outCld = mzFromPerceptual(mix(c0P, targetP, blend), invExpGain);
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

// Asymmetric hexagonal ice-crystal 22-deg minimum-deviation dispersion profile (crisp inner edge, gossamer outer wing).
fn ucIceHaloBand(ang: f32, peakAng: f32) -> f32 {
  let d = ang - peakAng;
  let sig = select(0.022, 0.0085, d < 0.0);
  let x = d / sig;
  return exp(-x * x);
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
  let effCov = clamp(max(max(w0.coverage, w0.subCov * 0.72), heroSoft * 0.72), 0.0, 1.0);
  let effType = max(w0.cloudType, heroSoft * 0.85);
  let fade = ucLowHorizonFade(sDelta0);
  let covShadow = smoothstep(0.08, 0.82, effCov) * (0.42 + 0.34 * effType);
  return mix(1.0, 1.0 - covShadow, fade * 0.72);
}

@fragment fn ucCompositeFragmentMain(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let px = vec2i(pos.xy);
  let uv = pos.xy / uc.viewport.xy;
  let ray = ucPixelRay(pos.xy);
  let dir = ray.dirMapped;

  // Load premultiplied lower volumetric cloud layer only when low clouds are active.
  let lowEnabled = uc.groundAlbedo.w > 0.5 && uc.highFlags.x > 0.5;
  let highActive = UC_ENABLE_HIGH && uc.groundAlbedo.w > 0.5 && uc.highFlags.y > 0.5 && uc.highFlags.w > 0.5;
  var cldL = vec3f(0.0);
  var cldA = 0.0;
  var cldFront = -1.0;
  if (lowEnabled) {
    let cld = ucLoadDenoisedCloud(px);
    cldL = cld.rgb * uc.mieExtinction.w;
    cldA = clamp(cld.a, 0.0, 1.0);
    if (cldA > 0.002) {
      cldFront = textureLoad(ucCloudFrontTex, px, 0).r;
    }
  }
  let diskSafety = smoothstep(0.9985, 0.985, cldA);
  let teacherMode = uc.localEast.w > 0.5;

  // Background sky + physically coupled solar/lunar disks & atmospheric aureole.
  let skyTex = ucSampleSkyView(dir);
  var sceneL = skyTex.rgb;

  let gnd = ucSphereRoots(dir, 0.0);
  let hitsGround = gnd.y > 0.0 && gnd.x >= 0.0;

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
  var moonIceHaloL = vec3f(0.0);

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
        let coreScale = mix(0.0024, 0.025, sunLowFactor * (0.35 + 0.65 * min(1.0, hazeNorm))) *
          mix(0.24, 1.0, atmoScale) * coronaScale * mix(1.0, sunAngScale, 0.35);
        let corePow = mix(2.90, 2.32, sunLowFactor * (0.35 + 0.65 * min(1.0, hazeNorm)));
        let corePsf = 1.0 / pow(1.0 + sunAngOut / max(1e-4, coreScale), corePow);
        let coreAmp = mix(0.16, 4.80, sunLowFactor) * (0.06 + 0.94 * atmoScale) * (0.45 + 0.85 * hazeNorm) * coronaInt;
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
    // humid Mie lunar corona, and 22-deg hexagonal ice-crystal cirrus halo!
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

      // 2) Humid forward-diffraction lunar corona (0.5-6 deg) + 22-deg hexagonal ice-crystal cirrus halo!
      if (!teacherMode && moonNightVis > 0.01 && any(moonCenterT > vec3f(1e-5))) {
        let mCoronaScale = max(0.2, uc.moonOpticsA.w);
        let mCoronaInt = max(0.0, uc.moonOpticsB.x);
        let mIceInt = max(0.0, uc.moonOpticsB.y);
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

        // 22-degree hexagonal ice-crystal cirrus halo: delicate gossamer silvery-white ring (90% lunar silver + 10% subtle
        // ice prism warmth/blue, zero muddy brown edge!), strictly modulated later by per-pixel cirrus ice presence!
        if (mIceInt > 0.005 && moonLimbAng > 0.34 && moonLimbAng < 0.48) {
          let haloMono = ucIceHaloBand(moonLimbAng, 0.3845);
          let haloPrism = vec3f(
            ucIceHaloBand(moonLimbAng, 0.3826),
            haloMono,
            ucIceHaloBand(moonLimbAng, 0.3866)
          );
          let haloSpec = mix(vec3f(haloMono) * vec3f(0.96, 0.99, 1.05), haloPrism, 0.12);
          let haloStrength = 0.105 * mIceInt * moonPhaseFlux * moonNightVis * (0.35 + 0.65 * moonAtmoScale) * moonConeFade;
          moonIceHaloL = (haloSpec * coronaColor * haloStrength) / expGainM;
        }
      }
    }
  } else {
    let gDist = gnd.x;
    let gPos = dir * gDist;
    let gUp = ucUnitUpAt(gPos);
    let dhG = ucHeightDelta(gPos);
    let surfD = ucSurfaceDelta(gPos, dhG);
    // World-locked triplanar land variation using exact integer multiples of CPU Float64 weatherPhase (zero sliding/stretch).
    let gw = mzTriplanarWeights(gUp);
    let gBase = uc.weatherPhase.xyz + surfD * uc.weatherPhase.w;
    var landNoise = vec2f(0.0);
    if (gw.x > 0.0) {
      let p0 = textureSampleLevel(ucTurbulenceTex, ucRepeatLinear, gBase.yz * 2.0, 1.0).r;
      let p1 = textureSampleLevel(ucTurbulenceTex, ucRepeatLinear, gBase.yz * 9.0 + vec2f(0.31, 0.67), 1.0).g;
      landNoise += gw.x * vec2f(p0, p1);
    }
    if (gw.y > 0.0) {
      let p0 = textureSampleLevel(ucTurbulenceTex, ucRepeatLinear, gBase.zx * 2.0, 1.0).r;
      let p1 = textureSampleLevel(ucTurbulenceTex, ucRepeatLinear, gBase.zx * 9.0 + vec2f(0.31, 0.67), 1.0).g;
      landNoise += gw.y * vec2f(p0, p1);
    }
    if (gw.z > 0.0) {
      let p0 = textureSampleLevel(ucTurbulenceTex, ucRepeatLinear, gBase.xy * 2.0, 1.0).r;
      let p1 = textureSampleLevel(ucTurbulenceTex, ucRepeatLinear, gBase.xy * 9.0 + vec2f(0.31, 0.67), 1.0).g;
      landNoise += gw.z * vec2f(p0, p1);
    }
    let landMix = clamp(landNoise.x * 0.62 + landNoise.y * 0.38, 0.0, 1.0);
    let landTint = mix(vec3f(0.62, 0.78, 0.56), vec3f(1.18, 1.08, 0.82), landMix);
    let albedo = uc.groundAlbedo.rgb * landTint;

    var gndIrr = vec3f(0.0);
    if (uc.sunDirLux.w > 0.0) {
      let muS = dot(gUp, uc.sunDirLux.xyz);
      let lowSh = ucGroundCloudShadow(gPos, gUp, uc.sunDirLux.xyz, gDist);
      let highSh = mix(1.0, ucHighSunTransmittance(gPos, 0.0, gUp, uc.sunDirLux.xyz), ucLowHorizonFade(surfD));
      let sh = lowSh * highSh;
      gndIrr += (ucSampleTransmittance(0.0, muS) * max(0.0, muS) * sh +
                 ucSampleSkyIrradiance(0.0, muS) * mix(0.68, 1.0, sh)) * uc.sunColor.rgb * uc.sunDirLux.w;
    }
    if (uc.moonDirLux.w > 0.0) {
      let muM = dot(gUp, uc.moonDirLux.xyz);
      gndIrr += (ucSampleTransmittance(0.0, muM) * max(0.0, muM) +
                 ucSampleSkyIrradiance(0.0, muM)) * uc.moonColor.rgb * uc.moonDirLux.w;
    }
    let gndRad = albedo * gndIrr * UC_INV_PI;
    let air = ucSampleAerialPerspective(uv, dir, gDist);
    let gndFinal = gndRad * air.transmittance + air.inScatter;
    // Analytic sub-pixel horizon coverage AA (1.5 px across the curved Earth limb):
    // eliminates the 1-px hard boolean silhouette staircase and low-res 64^2 aerial-LUT dip on the central horizon arc.
    let hCam = max(0.0, uc.cameraUp.w);
    let rCam = uc.planet.x + hCam;
    let horizMu = -sqrt(max(0.0, hCam * (2.0 * uc.planet.x + hCam))) / rCam;
    let horizPx = (horizMu - dot(dir, uc.cameraUp.xyz)) / max(1e-6, uc.mapScale.w);
    let gndCov = smoothstep(0.0, 1.55, horizPx);
    sceneL = mix(skyTex.rgb, gndFinal, gndCov);
  }

  // Composite sky/ground, exact distance-sorted analytic high-altitude cloud shells, and lower volumetric clouds.
  // Smoothly close the final ~1.5 FP16 ULPs below alpha=1.0 (tau >= 7) so a 200x brighter dusk/sunrise
  // horizon sky cannot bleed a razor horizontal line through completely opaque shadowed thunderheads,
  // while leaving all physical translucent cloud edges (cldA <= 0.993) 100% untouched.
  let skyTrans = (1.0 - cldA) * smoothstep(0.9992, 0.993, cldA);
  var hdr: vec3f;
  var highTrans = 1.0;
  var totalCloudTrans = skyTrans;
  if (highActive) {
    let isLowTier = uc.phase.z > 2.5 && uc.marchA.x < 70.0;
    let lowOpaque = lowEnabled && skyTrans <= 0.002;
    let groundT = select(2000000.0, gnd.x, hitsGround);

    var packMode = UC_HIGH_PACK_SPECIALIZE;
    if (UC_HIGH_PACK_SPECIALIZE <= 0) {
      packMode = i32(uc.highWave.w + 0.5);
    }
    // Single uniform-bounded loop keeps Tint/DXC from cloning the full high-cloud evaluator twice.
    let emptyHit = UcHighHit(vec3f(0.0), 0.0, -1.0);
    var hits = array<UcHighHit, 4>(emptyHit, emptyHit, emptyHit, emptyHit);
    let shellCount = select(0u, 2u, uc.highFlags.y > 0.5);
    for (var sh = 0u; sh < shellCount; sh++) {
      let isWave = sh == 0u;
      let pair = ucHighEvalShell(
        uv,
        dir,
        select(uc.highCirrus.x, uc.highWave.x, isWave),
        select(uc.highCirrus.y, uc.highWave.y, isWave),
        select(uc.highCirrus.z, uc.highWave.z, isWave),
        hitsGround,
        groundT,
        lowOpaque,
        isWave,
        packMode,
        isLowTier,
        skyTex.rgb
      );
      hits[sh * 2u] = pair.h0;
      hits[sh * 2u + 1u] = pair.h1;
    }

    // Sort up to 4 shell crossings strictly back-to-front by ray distance.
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
      cldFront,
      select(1.0, 1.0e9, uc.cameraUp.w > ucCloudTopAlt()),
      teacherMode
    );
    let hasLowDepth = lowEnabled && cldA > 0.002 && effLowFront >= 0.0;
    var col = sceneL;
    var lowDone = !lowEnabled || cldA <= 0.0005;
    for (var k = 0u; k < 4u; k++) {
      let h = hits[k];
      if (h.dist < 0.0 || h.alpha <= 0.000005) {
        continue;
      }
      if (!lowDone && hasLowDepth && h.dist < effLowFront) {
        col = cldL + col * skyTrans;
        lowDone = true;
      }
      col = ucHighBlendOver(col, h);
      highTrans *= clamp(1.0 - h.alpha, 0.0, 1.0);
    }
    if (!lowDone) {
      col = cldL + col * skyTrans;
    }
    totalCloudTrans = skyTrans * highTrans;
    hdr = max(vec3f(0.0), col);
  } else {
    hdr = max(vec3f(0.0), cldL + sceneL * skyTrans);
  }

  // Physical forward Mie burn-through & golden/silver lining when translucent low/high cloud veils cross in front of the sun:
  // peaks on thin-to-mid translucent wisps (tau ~ 0.4-1.5) and drops sharply to 0 on both clear sky & opaque cloud cores!
  if (nearSunCone && !teacherMode && any(sunCenterT > vec3f(1e-5))) {
    let totalAlpha = clamp(1.0 - totalCloudTrans, 0.0, 1.0);
    if (totalAlpha > 0.01 && totalCloudTrans > 0.005) {
      let thinEnv = totalAlpha * pow(totalCloudTrans, 1.02);
      let burnScale = mix(0.012, 0.034, sunLowFactor) * max(0.35, uc.sunOpticsA.y);
      let burnCore = 1.0 / pow(1.0 + sunAngOut / burnScale, 2.30);
      let haloArg = sunLimbAng / (mix(0.048, 0.115, sunLowFactor) * mix(0.70, 1.25, clamp(uc.sunOpticsA.y * 0.5, 0.0, 1.0)));
      let burnHalo = (1.0 / pow(1.0 + haloArg * haloArg, 1.28)) * sunConeFade;
      let warmthC = max(0.0, uc.sunOpticsB.y);
      let warmEffC = clamp(sunLowFactor * warmthC, 0.0, 1.0);
      let crimsonC = max(0.0, warmthC - 1.0);
      let coreTint = mix(
        vec3f(1.0),
        mix(vec3f(1.18, 1.10, 0.02), vec3f(1.46, 0.50, 0.03), smoothstep(0.006, 0.034, sunAngOut)) *
          vec3f(1.0 + 0.14 * crimsonC, 1.0 - 0.28 * crimsonC, 1.0),
        warmEffC
      );
      let haloTint = mix(
        vec3f(0.98, 1.0, 1.04),
        vec3f(1.46, 0.34, 0.18) * vec3f(1.0 + 0.18 * crimsonC, 1.0 - 0.30 * crimsonC, 1.0 + 0.20 * crimsonC),
        warmEffC
      );
      let sunIrrC = sunCenterT * uc.sunColor.rgb * uc.sunDirLux.w;
      let burnGain = (1.00 + 0.75 * min(1.35, boundaryHaze)) * mix(0.35, 1.0, clamp(uc.sunOpticsA.z, 0.0, 1.8));
      hdr += sunIrrC * thinEnv * burnGain * (
        coreTint * (burnCore * mix(0.85, 6.80, sunLowFactor)) +
        haloTint * (burnHalo * mix(0.07, 0.68, sunLowFactor))
      );
    }
  }

  if (nearMoonCone && !teacherMode && moonNightVis > 0.01 && any(moonCenterT > vec3f(1e-5))) {
    // 22-degree high-cirrus ice halo ONLY refracts where real high-altitude cirrus ice crystals exist at that pixel!
    // Clear sky holes break the ring naturally, thin cirrus filaments glow like gossamer, and foreground low clouds occlude it.
    let highAlphaM = clamp(1.0 - highTrans, 0.0, 1.0);
    // Physical cirrostratus optical depth is thin (alpha ~ 0.03..0.22): stay strictly 0 in clear sky holes (<0.012),
    // and reveal delicate gossamer 22-deg refraction wherever real cirrus ice filaments cross the ring!
    let pixelIceCloud = smoothstep(0.012, 0.14, highAlphaM) * (0.55 + 0.45 * pow(highTrans, 0.35));
    // Subtle physical Alexander dark-interior effect (< 21.7 deg minimum deviation): ice crystals cannot refract light inside the ring.
    let mIceIntApply = max(0.0, uc.moonOpticsB.y);
    if (mIceIntApply > 0.005 && pixelIceCloud > 0.01 && moonLimbAng < 0.380) {
      let innerDark = 0.09 * smoothstep(0.14, 0.36, moonLimbAng) * smoothstep(0.382, 0.365, moonLimbAng);
      hdr *= 1.0 - innerDark * mIceIntApply * pixelIceCloud * moonNightVis * skyTrans;
    }
    hdr += moonIceHaloL * pixelIceCloud * skyTrans;
    // Physical backlit lunar silver-lining strictly near the forward diffraction cone (prevents uniform outlining of distant clouds).
    let totalAlphaM = clamp(1.0 - totalCloudTrans, 0.0, 1.0);
    let moonBurnGate = smoothstep(0.86, 0.96, cosM);
    if (moonBurnGate > 0.001 && totalAlphaM > 0.01 && totalCloudTrans > 0.005) {
      let thinEnvM = totalAlphaM * pow(totalCloudTrans, 1.02);
      let mBurnScale = 0.028 * max(0.30, uc.moonOpticsA.w) * mix(1.0, max(0.5, uc.moonOpticsA.x), 0.45);
      let mBurnCore = 1.0 / pow(1.0 + moonAngOut / max(1e-4, mBurnScale), 2.75);
      let mHaloArg = moonLimbAng / (0.078 * mix(0.7, 1.25, clamp(uc.moonOpticsA.w * 0.5, 0.0, 1.0)));
      let mBurnHalo = (1.0 / pow(1.0 + mHaloArg * mHaloArg, 1.45)) * moonBurnGate;
      let mNormTM = moonCenterT / max(1e-4, max(moonCenterT.r, max(moonCenterT.g, moonCenterT.b)));
      let mBurnTint = mNormTM * moonTintCol * vec3f(0.92, 0.98, 1.12);
      let expGainMB = max(1e-6, uc.ozoneExtinction.w);
      let mBurnGain = (0.85 + 0.70 * moonBoundaryHaze) * max(0.0, uc.moonOpticsB.x) * moonPhaseFlux * moonNightVis * moonBurnGate;
      hdr += (mBurnTint * thinEnvM * mBurnGain * (mBurnCore * 1.95 + mBurnHalo * 0.18)) / expGainMB;
    }
  }

  // Faint deep-indigo starlight / Van Rhijn airglow floor for moonless polar night or near-new-moon skies (full-screen uniform gate, zero when sunlit or moonlit).
  if (!teacherMode) {
    let sunBelowDeep = select(1.0, smoothstep(-0.18, -0.32, dot(uc.cameraUp.xyz, sunDir)), hasSun);
    let moonBelow = select(1.0, smoothstep(0.02, -0.10, dot(uc.cameraUp.xyz, moonDir)), hasMoon);
    let moonDim = select(1.0, smoothstep(0.018, 0.0015, uc.moonDirLux.w), hasMoon);
    let starlightW = sunBelowDeep * max(moonBelow, moonDim);
    if (starlightW > 0.001) {
      let dirMuN = dot(uc.cameraUp.xyz, dir);
      let airglow = mix(0.0048, 0.0145, exp(-max(0.0, dirMuN) * 4.2));
      let nightSkyLin = vec3f(0.46, 0.64, 1.0) * airglow;
      let nightBaseLin = select(
        nightSkyLin * mix(0.42, 1.0, totalCloudTrans),
        vec3f(0.0005, 0.0007, 0.0011),
        hitsGround
      );
      hdr += (nightBaseLin * starlightW) / max(1e-6, uc.ozoneExtinction.w);
    }
  }

  // Output exposure-scaled linear HDR into rgba16float for physical optical Bloom & final presentation pass.
  let exposed = clamp(hdr * uc.ozoneExtinction.w, vec3f(0.0), vec3f(60000.0));
  return vec4f(exposed, 1.0);
}
