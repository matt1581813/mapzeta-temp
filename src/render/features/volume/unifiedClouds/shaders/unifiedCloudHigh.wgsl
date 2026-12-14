// Unified data-driven stratified curved-shell cloud renderer (mid-level CM + high-level CH).
// Every layer is described solely by `UcCloudShell` (`uc.shells[i]`) and dispatched across five reusable kernels:
//   1 = synopticMixed   (3-channel frontal altocumulus mix: R=radiatus, G=bank, B=wave)
//   2 = volumeBank      (single-channel 3D curved-shell billowing deck/radiatus bands)
//   3 = backlitWave     (single-channel backlit Beer-Lambert silver-slit gravity wave sheet)
//   4 = iceVeil         (single-channel silky ice-crystal cirrus / cirrostratus veil)
//   5 = featheredPlumes (3-channel RHi deposition feathered cirrus plumes + nebulosus veil)
// Adding new WMO shell species requires only a catalog entry in `CloudShellCatalog.ts`.

const UC_SHELL_SLAB_HALF_M: f32 = 195.0;
const UC_SHELL_SLAB_FADE_M: f32 = 450.0;

struct UcShellSample {
  tau: f32,
  muOff: f32,
  macroEnv: f32,
  det: f32,
};

struct UcShellHit {
  rad: vec3f,
  alpha: f32,
  dist: f32,
};

struct UcShellPair {
  h0: UcShellHit,
  h1: UcShellHit,
};

struct UcShellShadeRequest {
  valid: bool,
  surfD: vec3f,
  up: vec3f,
  hitDist: f32,
  hAltM: f32,
  viewMu: f32,
  tau: f32,
  muOff: f32,
  macroEnv: f32,
  aboveFrac: f32,
  det: f32,
  uvFlow: vec2f,
  curlMid: vec4f,
  alpha: f32,
  cov: f32,
  hydroOpt: f32,
  macroState: vec4f,
  jet: vec4f,
};

fn ucShellApplyAerial(
  uv: vec2f,
  dir: vec3f,
  hitDist: f32,
  premulCloudL: vec3f,
  alpha: f32,
  skyL: vec3f
) -> vec3f {
  let distKm = max(0.0, hitDist * 0.001);
  if (distKm <= 0.02) {
    return premulCloudL;
  }
  let maxKm = uc.mieScatter.w;
  let dims = vec3f(textureDimensions(ucAerialTex));
  let clampedKm = min(distKm, maxKm);
  let zNorm = sqrt(clamp(clampedKm / maxKm, 0.0, 1.0));
  let uvw = mzHalfTexelUv3(vec3f(clamp(uv, vec2f(0.0), vec2f(1.0)), zNorm), dims);
  let apNear = textureSampleLevel(ucAerialTex, ucClampLinear, uvw, 0.0).rgb * uc.mieExtinction.w;

  let h0 = max(0.0, uc.cameraUp.w * 0.001);
  let hEnd = max(0.0, ucHeightAt(dir * hitDist) * 0.001);
  let dh = hEnd - h0;
  let hR = max(0.1, uc.planet.z * 0.001);
  let hM = max(0.1, uc.planet.w * 0.001);
  let rhoR = select(exp(-h0 / hR), (hR / dh) * (exp(-h0 / hR) - exp(-hEnd / hR)), abs(dh) > 0.05);
  let rhoM = select(exp(-h0 / hM), (hM / dh) * (exp(-h0 / hM) - exp(-hEnd / hM)), abs(dh) > 0.05);
  let hMid = 0.5 * (h0 + hEnd);
  let ozMid = ucAtmDensity(hMid).z;
  let extExact = uc.rayleigh.rgb * rhoR + uc.mieExtinction.rgb * rhoM + uc.ozoneExtinction.rgb * ozMid;
  let extLuma = mzLuma(extExact);
  let extSoft = mix(extExact, vec3f(extLuma), smoothstep(20.0, 82.0, distKm) * 0.48);
  let specT = exp(-extSoft * distKm);

  var inScat = apNear;
  if (distKm > maxKm) {
    let remKm = distKm - maxKm;
    let farFrac = 1.0 - exp(-extLuma * remKm * 1.12);
    inScat = mix(apNear, skyL, clamp(farFrac, 0.0, 0.96));
  }
  return max(vec3f(0.0), premulCloudL * specT + inScat * alpha);
}

fn ucShellFarFadeRange(camH: f32, shellH: f32) -> vec2f {
  let rBot = uc.planet.x;
  let dh = abs(camH - shellH);
  let geomHoriz = sqrt(max(1.0, 2.0 * rBot * max(dh, 2600.0)));
  let startM = clamp(geomHoriz * 0.36, 82000.0, 900000.0);
  let endM = clamp(geomHoriz * 0.78, 210000.0, 1550000.0);
  return vec2f(startM, max(startM + 45000.0, endM));
}

fn ucShellComputeLod(dist: f32, invPeriod: f32, viewMu: f32, texDims: f32) -> f32 {
  let baseLod = dist * invPeriod * (texDims / 1750.0);
  let effMu = max(0.035, viewMu);
  let nyqTexels = (dist * uc.mapScale.w / effMu) * (invPeriod * texDims) * 0.85;
  return clamp(log2(max(max(baseLod, nyqTexels), 1.0)), 0.0, 6.2);
}

fn ucShellSampleCurlMid(uvBase: vec2f, invPeriod: f32, hAltM: f32) -> vec4f {
  let effPeriod = 1.0 / max(1e-6, invPeriod);
  let nCurl = max(4.0, floor(effPeriod * (1.0 / 3200.0) + 0.5));
  let uvw = vec3f(uvBase * nCurl, hAltM * (1.0 / 900.0));
  let wn = textureSampleLevel(ucCurlTex, ucRepeatLinear, uvw, 0.0);
  let fbm = wn.r * 0.52 + wn.g * 0.32 + wn.b * 0.16;
  return vec4f(wn.r * 2.0 - 1.0, wn.g * 2.0 - 1.0, wn.b * 2.0 - 1.0, fbm);
}

fn ucShellMacroCurlUv(curlMid: vec4f, invPeriod: f32, foot: f32, detVal: f32) -> vec2f {
  if (detVal <= 0.005 || foot >= 140.0) {
    return vec2f(0.0);
  }
  let fade = (1.0 - smoothstep(42.0, 140.0, foot)) * detVal;
  let amp = clamp(150.0 * invPeriod, 0.0012, 0.0058) * fade;
  return curlMid.xy * amp;
}

// Smooth coarse perimeter noise fallback used beyond the 3D detail cutoff so distant patch edges never step hard.
fn ucShellFarEdgeNoise(mUv: vec2f) -> f32 {
  let rg = textureSampleLevel(ucWeatherTex, ucRepeatLinear, mUv * 3.85 + vec2f(0.19, 0.43), 2.4).rg;
  return clamp(rg.x * 0.65 + rg.y * 0.35, 0.0, 1.0);
}

fn ucShellDetail3D(
  uvFlow: vec2f,
  invPeriod: f32,
  hAltM: f32,
  foot: f32,
  curlMid: vec4f,
  isIce: bool
) -> vec2f {
  let w1 = 1.0 - smoothstep(32.0, 96.0, foot);
  if (w1 <= 0.005) {
    return vec2f(curlMid.w, 0.0);
  }
  let effPeriod = 1.0 / max(1e-6, invPeriod);
  let sx1 = select(5200.0, 6400.0, isIce);
  let sy1 = select(3400.0, 2200.0, isIce);
  let sz1 = select(920.0, 650.0, isIce);
  let n1x = max(4.0, floor(effPeriod / sx1 + 0.5));
  let n1y = max(5.0, floor(effPeriod / sy1 + 0.5));
  // Weight curlMid (weather_noise_64 R/G/B) inversely by channel gradient RMS to keep shell detail advection fold-free.
  let uvw1 = vec3f(uvFlow.x * n1x, uvFlow.y * n1y, hAltM / sz1) + curlMid.xyz * vec3f(0.042, 0.026, 0.020);
  let s1 = mzRemap(textureSampleLevel(ucShapeTex, ucRepeatLinear, uvw1, 0.0).r, 0.54, 0.93);
  var fbm = s1 * 0.72 + curlMid.w * 0.28;

  let w2 = 1.0 - smoothstep(9.0, 26.0, foot);
  if (w2 > 0.01) {
    let sx2 = select(1650.0, 2200.0, isIce);
    let sy2 = select(1100.0, 760.0, isIce);
    let sz2 = select(420.0, 300.0, isIce);
    let n2x = max(10.0, floor(effPeriod / sx2 + 0.5));
    let n2y = max(14.0, floor(effPeriod / sy2 + 0.5));
    let uvw2 = vec3f(uvFlow.y * n2y + 0.37, uvFlow.x * n2x + 0.19, hAltM / sz2 + 0.53) + curlMid.yzx * vec3f(0.036, 0.024, 0.042);
    let s2 = mzRemap(textureSampleLevel(ucShapeTex, ucRepeatLinear, uvw2, 0.0).r, 0.54, 0.93);
    fbm = mix(fbm, fbm * 0.60 + s2 * 0.40, w2);
  }

  let w3 = 1.0 - smoothstep(2.5, 8.5, foot);
  if (w3 > 0.01) {
    let sx3 = select(520.0, 720.0, isIce);
    let sy3 = select(350.0, 260.0, isIce);
    let sz3 = select(180.0, 140.0, isIce);
    let n3x = max(24.0, floor(effPeriod / sx3 + 0.5));
    let n3y = max(32.0, floor(effPeriod / sy3 + 0.5));
    let uvw3 = vec3f(uvFlow.x * n3x + 0.61, uvFlow.y * n3y + 0.27, hAltM / sz3 + 0.17);
    let s3 = mzRemap(textureSampleLevel(ucShapeTex, ucRepeatLinear, uvw3, 0.0).r, 0.54, 0.93);
    fbm = mix(fbm, fbm * 0.70 + s3 * 0.30, w3);
  }
  return vec2f(clamp(mix(curlMid.w, fbm, w1), 0.0, 1.0), w1);
}

fn ucShellApplyDetail3D(
  tauIn: f32,
  normRef: f32,
  detFbm: f32,
  detStrength: f32,
  detVal: f32,
  isIce: bool
) -> f32 {
  if (tauIn <= 0.0004 || detStrength <= 0.005 || detVal <= 0.005) {
    return tauIn;
  }
  let w = detStrength * detVal;
  let safeRef = max(0.06, normRef);
  let normT = clamp(tauIn / safeRef, 0.0, 1.0);
  let edgeMask = 1.0 - smoothstep(0.14, 0.76, normT);
  let erodeAmp = select(0.46, 0.38, isIce) * w * edgeMask;
  let sculpted = mzRemap(normT, (1.0 - detFbm) * erodeAmp, 1.0) * safeRef;
  let baseT = select(sculpted, tauIn, normT >= 0.999);
  let coreMod = mix(1.0, mix(0.78, 1.24, detFbm), w * select(0.72, 0.55, isIce));
  return max(0.0, baseT * coreMod * (1.0 + 0.09 * w * edgeMask));
}

fn ucShellMaybeRot45(uv: vec2f, rot45: bool) -> vec2f {
  return select(uv, vec2f(uv.x + uv.y, uv.y - uv.x), rot45);
}

fn ucShellEvalMacroState(
  shell: UcCloudShell,
  mUv: vec2f,
  up: vec3f,
  surfDist: f32,
  dist: f32,
  cov: f32
) -> vec4f {
  let kernel = i32(shell.geom.w + 0.5);
  let isIce = ucShellHasFlag(shell, UC_SHELL_FLAG_ICE_PHASE);
  let orbW = ucGlobalOrbitalMacroWeight(surfDist);
  // Avoid double-thresholding CM/CH fringe decks when globalClimateDrive already drives `cov` from the G/B state channels.
  var satEnv = 1.0;
  if (orbW > 0.005 && uc.globalCloud.z < 0.5) {
    let stOrb = ucSampleGlobalState(up, ucGlobalSatelliteLod(max(dist * uc.mapScale.w, 3200.0)));
    satEnv = smoothstep(0.05, 0.52, select(stOrb.g, stOrb.b, isIce));
  }
  let orbScale = mix(1.0, satEnv, orbW);
  if (kernel == UC_SHELL_KERNEL_SYNOPTIC_MIXED) {
    var syn = ucHighSynopticMidState(mUv, cov);
    syn.x *= orbScale;
    return syn;
  }
  if (kernel == UC_SHELL_KERNEL_FEATHERED_PLUMES) {
    return vec4f(orbScale, 0.0, 0.0, 0.0);
  }
  var env = 1.0;
  if (cov < 0.95) {
    let phi = ucHighIssrPatchField(mUv, shell.macroMerc.zw, shell.macroCtrl.x, 0.125);
    env = ucHighPatchCoverageMask(phi, cov);
    // Avoid punching ~77 km synthetic clear holes through high-coverage NWP sheets already localized by the global map.
    if (uc.globalCloud.x > 0.5 && uc.globalCloud.z > 0.5) {
      let driveFill = smoothstep(0.45, 0.88, cov) * mix(0.45, 0.84, smoothstep(8000.0, 28000.0, max(0.0, uc.cameraUp.w)));
      env = mix(env, 1.0, driveFill);
    }
  }
  return vec4f(env * orbScale, 0.0, 0.0, 0.0);
}

fn ucShellEvalJet(shell: UcCloudShell, mUv: vec2f) -> vec4f {
  let minCurl = shell.vertical.z;
  if (minCurl > 0.5 || shell.morph.z > 1.0) {
    return ucHighJetStream(mUv, max(shell.morph.z, minCurl));
  }
  return vec4f(0.0, 0.0, 1.0, 0.0);
}

// Bridge sparse ground-tuned CM/CH atlas optical depth to orbital stratiform fronts (altostratus / cirrostratus)
// strictly under globalClimateDrive while leaving low-coverage broken decks and standalone presets untouched.
fn ucShellApplyGlobalOvercast(
  tauIn: f32,
  cov: f32,
  macroEnv: f32,
  texDeck: f32,
  viewMu: f32,
  globalHydroOpt: f32,
  isIce: bool,
  allowSheetBase: bool
) -> f32 {
  if (uc.globalCloud.x < 0.5 || uc.globalCloud.z < 0.5) {
    return tauIn;
  }
  let optRef = select(1.48, 1.32, isIce);
  let optFrac = clamp(globalHydroOpt / optRef, 0.0, 1.0);
  var tau = tauIn * mix(select(0.68, 0.72, isIce), 1.28, optFrac);
  if (!allowSheetBase || macroEnv <= 0.002) {
    return tau;
  }
  let covLo = select(0.42, 0.48, isIce);
  let covHi = select(0.94, 0.96, isIce);
  let sheetCov = smoothstep(covLo, covHi, cov);
  if (sheetCov <= 0.002) {
    return tau;
  }
  let hydroScale = mix(select(0.28, 0.24, isIce), select(1.42, 1.32, isIce), optFrac);
  let texMod = mix(select(0.58, 0.62, isIce), select(1.36, 1.24, isIce), smoothstep(0.24, 0.78, texDeck));
  let angleLift = mix(select(0.28, 0.30, isIce), select(1.04, 0.96, isIce), smoothstep(0.25, 0.88, viewMu));
  let basePeak = select(1.02, 0.58, isIce);
  tau += pow(sheetCov, 1.30) * basePeak * hydroScale * texMod * angleLift * macroEnv;
  return tau;
}

fn ucShellEvalDensity(
  shell: UcCloudShell,
  surfD: vec3f,
  up: vec3f,
  hAltM: f32,
  dist: f32,
  viewMu: f32,
  isLowTier: bool,
  includeMicro: bool,
  hasHoisted: bool,
  jetIn: vec4f,
  macroStateIn: vec4f,
  curlIn: vec4f,
  hasCurl: bool,
  detIn: vec2f,
  hasDet: bool,
  reliefOverride: f32,
  covIn: f32,
  hydroOptIn: f32
) -> UcShellSample {
  let kernel = i32(shell.geom.w + 0.5);
  let denScale = shell.geom.z;
  let layerGain = shell.optics.w;
  if (kernel == UC_SHELL_KERNEL_NONE || layerGain <= 0.001 || denScale <= 0.002) {
    return UcShellSample(0.0, 0.0, 0.0, 0.5);
  }
  let isIce = ucShellHasFlag(shell, UC_SHELL_FLAG_ICE_PHASE);
  var cov = covIn;
  var globalHydroOpt = hydroOptIn;
  if (covIn < 0.0) {
    let gf = ucShellGlobalFetch(up, shell.geom.y, isIce);
    cov = gf.x;
    globalHydroOpt = gf.y;
  }
  if (cov <= 0.002) {
    return UcShellSample(0.0, 0.0, 0.0, 0.5);
  }

  let phaseVec = ucShellMercPhase(shell);
  let poleW = ucPolarBlend(up);
  let invPeriod = shell.scale.x;
  let effInvP = ucHighEffectiveInvPeriod(phaseVec, poleW);
  let texSlot = shell.scale.w;
  let texDims = ucShellTexDimsX(texSlot);
  let lod = ucShellComputeLod(dist, effInvP, viewMu, texDims);
  let uv0 = ucShellMercUv(surfD, shell);
  let uv0P = ucShellPolarUv(surfD, shell);
  let mUv = ucShellEffectiveMacroUv(surfD, shell, poleW);

  var macroState = macroStateIn;
  if (!hasHoisted) {
    macroState = ucShellEvalMacroState(shell, mUv, up, length(surfD), dist, cov);
  }
  let macroEnv = macroState.x;
  if (macroEnv <= 0.002) {
    return UcShellSample(0.0, 0.0, 0.0, 0.5);
  }
  var jet = jetIn;
  if (!hasHoisted) {
    jet = ucShellEvalJet(shell, mUv);
  }
  let uvFlow = uv0 + jet.xy;
  let uvFlowP = uv0P + jet.xy;
  let uvDetail = select(uvFlow, uvFlowP, poleW > 0.5);
  let foot = (dist * uc.mapScale.w) / max(0.22, viewMu);
  let detVal = clamp(shell.morph.y, 0.0, 1.0);

  var curlLoc = curlIn;
  if (includeMicro && !isLowTier && !hasCurl && (detVal > 0.01 || macroEnv < 0.995) && foot < 195.0) {
    curlLoc = ucShellSampleCurlMid(uvDetail, invPeriod, hAltM);
  }
  var detFbm = select(0.50, curlLoc.w, hasCurl || foot < 195.0);
  var detStr = 0.0;
  if (hasDet) {
    detFbm = detIn.x;
    detStr = detIn.y;
  } else if (includeMicro && !isLowTier && detVal > 0.01 && foot < 195.0) {
    let dInfo = ucShellDetail3D(uvDetail, invPeriod, hAltM, foot, curlLoc, isIce);
    detFbm = dInfo.x;
    detStr = dInfo.y;
  } else if (macroEnv < 0.995) {
    detFbm = ucShellFarEdgeNoise(mUv);
  }

  let curlUv = select(
    vec2f(0.0),
    ucShellMacroCurlUv(curlLoc, invPeriod, foot, detVal * shell.phaseMerc.w),
    includeMicro && !isLowTier && detVal > 0.01
  );
  let uvSamp = uvFlow + curlUv;
  let uvSampP = uvFlowP + curlUv;
  let rot45 = ucShellHasFlag(shell, UC_SHELL_FLAG_ROT45);
  let tex = ucShellSampleTex(texSlot, ucShellMaybeRot45(uvSamp, rot45), ucShellMaybeRot45(uvSampP, rot45), poleW, lod);
  let shapeVal = clamp(shell.morph.x, 0.0, 1.0);

  if (kernel == UC_SHELL_KERNEL_SYNOPTIC_MIXED) {
    let wSea = macroState.y;
    let wBank = macroState.z;
    let wWave = macroState.w;
    let seaRaw = max(0.0, (tex.r * tex.r) * shell.optics.x - 0.008);
    let bankFloor = shell.macroCtrl.y + (1.0 - macroEnv) * 0.14;
    let gSculpt = mzRemap(tex.g + (detFbm - 0.48) * 0.14 * detStr, bankFloor, 0.96);
    let bankRaw = (gSculpt * gSculpt) * shell.optics.y * 1.38;
    var waveRaw = 0.0;
    if (wWave > 0.0005) {
      let wLod = clamp(lod + 0.65, 0.0, 6.2);
      let texW = ucShellSampleTex(texSlot, uvSamp * 2.0, uvSampP * 2.0, poleW, wLod).b;
      let wSculpt = mzRemap(texW + (detFbm - 0.48) * 0.14 * detStr, 0.22, 0.68);
      let wFade = smoothstep(0.0005, 0.08, wWave);
      waveRaw = (wSculpt * wSculpt * (3.0 - 2.0 * wSculpt)) * shell.optics.z * 1.18 * wFade;
    }
    let combined = (seaRaw * wSea + bankRaw * wBank + waveRaw * wWave) * layerGain;
    let normRef = (shell.optics.x * 0.55 * wSea + shell.optics.y * 1.05 * wBank + shell.optics.z * 0.65 * wWave) * layerGain;
    var tauOut = ucHighApplyPatchEnvelope3D(combined, macroEnv, normRef, detFbm);
    if (shapeVal > 0.005) {
      let cutS = shapeVal * shapeVal * 0.30 * normRef;
      tauOut = max(0.0, tauOut - cutS) * mix(1.0, 1.24, shapeVal);
    }
    if (includeMicro && !isLowTier && detVal > 0.01 && tauOut > 0.0004) {
      tauOut = ucShellApplyDetail3D(tauOut, normRef * 0.92, detFbm, detStr, detVal, false);
    }
    var localRel = reliefOverride;
    if (localRel < -10.0) {
      let loMix = tex.r * wSea + tex.g * wBank * 1.15 + tex.b * wWave * 0.65;
      localRel = clamp(loMix * 1.60 - 0.44, -1.0, 1.0);
    }
    let rel = clamp(localRel + (detFbm - 0.50) * 0.36 * detStr * detVal, -1.0, 1.0);
    let texDeck = clamp(tex.g * 0.50 + tex.b * 0.30 + tex.r * 0.20 + (detFbm - 0.50) * 0.26 * detStr, 0.0, 1.0);
    let tauFinal = ucShellApplyGlobalOvercast(tauOut, cov, macroEnv, texDeck, viewMu, globalHydroOpt, false, true);
    return UcShellSample(max(0.0, tauFinal * denScale), rel, macroEnv, detFbm);
  }

  if (kernel == UC_SHELL_KERNEL_FEATHERED_PLUMES) {
    let synRHi = ucHighCirrusMoisture(mUv * 0.55 + vec2f(0.14, 0.29));
    let synSpan = smoothstep(0.0, 0.20, cov) * (1.0 - smoothstep(0.84, 1.0, cov));
    let covLoc = clamp(cov + (synRHi - 0.50) * 0.30 * synSpan, 0.0, 1.0);
    let shearOff = jet.zw * (82.0 * invPeriod);
    var rRaw = tex.r;
    var gRaw = tex.g;
    let needRSh = includeMicro && !isLowTier && rRaw > 0.025;
    let needGSh = includeMicro && !isLowTier && gRaw > 0.025 && covLoc > 0.28;
    if (needRSh || needGSh) {
      let shTex = ucShellSampleTex(texSlot, uvSamp + shearOff, uvSampP + shearOff, poleW, lod);
      if (needRSh) {
        rRaw = mix(rRaw, max(rRaw, shTex.r * 0.85), 0.28);
      }
      if (needGSh) {
        gRaw = mix(gRaw, max(gRaw, shTex.g * 0.85), 0.28);
      }
    }
    let rGrown = mzRemap(rRaw, mix(0.46, 0.0, smoothstep(0.04, 0.36, covLoc)), 1.0) * smoothstep(0.01, 0.14, covLoc);
    let spine1Tau = (rGrown * rGrown) * shell.optics.x * layerGain;
    let gGrown = mzRemap(gRaw, mix(0.52, 0.0, smoothstep(0.32, 0.68, covLoc)), 1.0) * smoothstep(0.28, 0.44, covLoc);
    let spine2Tau = (gGrown * gGrown) * shell.optics.y * layerGain;
    var spineTau = max(spine1Tau, spine2Tau) + min(spine1Tau, spine2Tau) * 0.25;

    let veilGrow = pow(smoothstep(0.34, 0.86, covLoc), 1.35);
    let preFrontW = pow(smoothstep(0.78, 1.0, covLoc), 1.75);
    var veilTau = (tex.b * tex.b) * shell.optics.z * layerGain * veilGrow +
      preFrontW * (shell.optics.z * 1.45 * layerGain) * (0.55 + 0.45 * tex.b);
    if (dist > 34000.0) {
      let farH = ucHighCirrusMoisture(mUv * 1.15 + vec2f(0.29, 0.57));
      let farW = smoothstep(34000.0, 96000.0, dist);
      spineTau *= mix(1.0, 0.42 + 0.78 * farH, farW * 0.74) * mix(1.0, 0.70, farW);
      veilTau *= mix(1.0, 0.68 + 0.48 * farH, farW * 0.58);
    }
    if (shapeVal > 0.005) {
      let cutS = shapeVal * shapeVal * 0.12 * shell.optics.x * layerGain;
      spineTau = max(0.0, spineTau - cutS) * mix(1.0, 1.22, shapeVal);
      veilTau *= 1.0 - shapeVal * 0.55;
    }
    if (includeMicro && !isLowTier && detVal > 0.01) {
      spineTau *= mix(1.0, mix(0.78, 1.26, detFbm), detStr * detVal * 0.52);
      veilTau *= mix(1.0, mix(0.92, 1.08, detFbm), detStr * detVal * 0.24);
    }
    let tauCirrus = (spineTau + veilTau) * macroEnv;
    let tauFinal = ucShellApplyGlobalOvercast(tauCirrus, cov, macroEnv, tex.b, viewMu, globalHydroOpt, true, true);
    let reliefCir = (clamp((tex.a - 0.20) * 1.25, 0.0, 1.0) - 0.5) * 2.0;
    let rel = clamp(reliefCir + (detFbm - 0.50) * 0.28 * detStr * detVal, -1.0, 1.0);
    return UcShellSample(max(0.0, tauFinal * denScale), rel, macroEnv, detFbm);
  }

  // Single-channel kernels: `volumeBank`, `backlitWave`, and `iceVeil`.
  let tauMax = shell.optics.x;
  let rawCh = ucShellPickChannel(tex, shell.vertical.w);
  let useSilkCurve = kernel == UC_SHELL_KERNEL_ICE_VEIL && shell.macroCtrl.y > 0.01;
  var tauBase: f32;
  var normRef: f32;
  var baseRel: f32;
  if (useSilkCurve) {
    let aNorm = clamp((rawCh - shell.macroCtrl.y) * 1.25, 0.0, 1.0);
    let rawVeil = (aNorm * aNorm) * tauMax * smoothstep(0.16, 0.46, aNorm);
    tauBase = pow(clamp(rawVeil / 0.22, 0.0, 2.0), 1.22) * 0.24 * layerGain;
    normRef = 0.22 * layerGain;
    baseRel = select(clamp(aNorm * 1.55 - 0.55, -1.0, 1.0), reliefOverride, reliefOverride >= -10.0);
  } else {
    tauBase = (rawCh * rawCh) * tauMax * layerGain;
    normRef = tauMax * layerGain * 0.72;
    baseRel = select((tex.b - 0.5) * 2.0, reliefOverride, reliefOverride >= -10.0);
  }

  if (ucShellHasFlag(shell, UC_SHELL_FLAG_FAR_WEATHER_BREAK) && dist > 16000.0) {
    let wSamp = textureSampleLevel(ucWeatherTex, ucRepeatLinear, mUv, clamp(lod * 0.4 + 2.4, 2.4, 5.8));
    let synVal = wSamp.r * 0.62 + wSamp.g * 0.38;
    let farW = smoothstep(16000.0, 52000.0, dist);
    tauBase *= mix(1.0, 0.78 + 0.44 * synVal, farW * 0.68);
  }

  let isWave = kernel == UC_SHELL_KERNEL_BACKLIT_WAVE;
  if (macroEnv < 0.999 && !isWave) {
    var edgeSrc = tauBase;
    if (ucShellHasFlag(shell, UC_SHELL_FLAG_BANK_FLOOR)) {
      let bankEdge = mzRemap(rawCh + (detFbm - 0.48) * 0.14 * detStr, shell.macroCtrl.y * (1.0 - macroEnv), 1.0);
      edgeSrc = (bankEdge * bankEdge) * tauMax * layerGain;
    }
    tauBase = ucHighApplyPatchEnvelope3D(edgeSrc, macroEnv, normRef, detFbm);
  }

  if (shapeVal > 0.005) {
    let cutBase = shapeVal * shapeVal * 0.32 * tauMax * layerGain;
    tauBase = max(0.0, tauBase - cutBase) * mix(1.0, 1.24, shapeVal);
  }

  if (includeMicro && !isLowTier && detVal > 0.01 && tauBase > 0.0004) {
    if (isWave) {
      tauBase *= mix(1.0, mix(0.84, 1.20, detFbm), detStr * detVal * 0.58);
    } else {
      tauBase = ucShellApplyDetail3D(tauBase, normRef * 0.94, detFbm, detStr, detVal, isIce);
    }
  }
  let rel = clamp(baseRel + (detFbm - 0.50) * 0.40 * detStr * detVal, -1.0, 1.0);
  let tauFinal = ucShellApplyGlobalOvercast(tauBase, cov, macroEnv, rawCh, viewMu, globalHydroOpt, isIce, !isWave);
  return UcShellSample(max(0.0, tauFinal * denScale), rel, macroEnv, detFbm);
}

// Altitude-dependent geometric Earth-horizon twilight envelope producing natural vertical afterglow lag
// (CM at ~4.8 km dips into shadow earlier near -2.2 deg while CH at ~9.4 km still catches soft pink-gold light)
// and preventing low-sun auto-exposure gain boost from clipping upper curved shells to flat yellow-white.
fn ucShellSolarTwilight(hKm: f32, muL: f32) -> f32 {
  let dipMu = -sqrt(max(0.0, 2.0 * hKm / max(1.0, uc.planet.x * 0.001)));
  let geomTw = smoothstep(-0.014, 0.088, muL - dipMu);
  let autoEvBalance = mix(0.20, 1.0, smoothstep(-0.01, 0.24, muL));
  return geomTw * autoEvBalance;
}

// Effective Two-stream 2-pi lower-hemisphere albedo blending terrain reflectance with sunlit low-cloud tops
// (0 extra texture reads; hemisphere-wide bounce seen from 4.6-10.2 km is naturally governed by macroscopic coverage).
fn ucShellLowerAlbedo(hAltM: f32, up: vec3f) -> vec3f {
  let lowCov = clamp(ucLowTargetCoverage(up), 0.0, 1.0);
  let lowWeight = select(0.0, lowCov * 0.78, uc.highFlags.x > 0.5 && hAltM > uc.shell.x);
  return mix(uc.groundAlbedo.rgb, vec3f(0.62, 0.61, 0.60), lowWeight);
}

// Evaluate cross-layer incoming transmittance once at the single shell-crossing call site:
//   x = upper CH ice-shell transmittance onto CM (1.0 for CH), y = distant CL spherical-limb twilight transmittance.
fn ucShellCrossLayerTrans(relP: vec3f, hAltM: f32, up: vec3f, isIce: bool) -> vec2f {
  let useSun = uc.sunDirLux.w > 0.0;
  if (!useSun && uc.moonDirLux.w <= 0.0) {
    return vec2f(1.0);
  }
  let lDir = select(uc.moonDirLux.xyz, uc.sunDirLux.xyz, useSun);
  var aboveT = 1.0;
  if (!isIce && uc.highFlags.z > 1.5) {
    let rawT = ucUpperIceShellTransmittance(relP, hAltM, up, lDir);
    aboveT = select(mix(1.0, rawT, 0.72), rawT, useSun);
  }
  var limbT = 1.0;
  if (useSun) {
    limbT = ucLowLimbSunTransmittance(relP, hAltM, dot(up, lDir), lDir);
  }
  return vec2f(aboveT, limbT);
}

// Unified 2-octave multi-scattering + height-stratified volume shadow shading parameterized purely by `UcCloudShell`.
fn ucShellShade(
  shell: UcCloudShell,
  req: UcShellShadeRequest,
  dir: vec3f,
  isLowTier: bool,
  camAbove: bool,
  crossT: vec2f
) -> vec3f {
  let hKm = max(0.0, req.hAltM * 0.001);
  let isIce = ucShellHasFlag(shell, UC_SHELL_FLAG_ICE_PHASE);
  let aboveSunT = select(1.0, crossT.x, uc.sunDirLux.w > 0.0);
  let limbLowT = crossT.y;
  let powderVal = clamp(shell.morph.w, 0.0, 1.0);
  let msGain = clamp(shell.lightGain.x, 0.2, 2.0);
  let skyGain = clamp(shell.lightGain.y, 0.2, 2.5);
  let gndGain = clamp(shell.lightGain.z, 0.0, 2.5);
  let invPeriod = shell.scale.x;

  let g1 = shell.phaseFn.x;
  let g2 = shell.phaseFn.y;
  let pBlend = shell.phaseFn.z;
  let shadowW = shell.phaseFn.w;
  let msContrib = shell.ms.x * msGain;
  let msOcc = shell.ms.y;
  let msEcc = shell.ms.z;
  let albedo = shell.ms.w;
  let sigmaM = shell.vertical.x;
  var rad = vec3f(0.0);

  if (uc.sunDirLux.w > 0.0) {
    let lDir = uc.sunDirLux.xyz;
    let muL = dot(req.up, lDir);
    let cosT = dot(dir, lDir);
    let lightT = ucSampleTransmittance(hKm, muL);
    let sunCol = uc.sunColor.rgb * uc.sunDirLux.w;
    // Closed daytime mid/high overcast decks driven by globalClimateDrive reach high slant optical depth;
    // taper the ground-tuned sparse-atlas gains smoothly by slantTau (keeping golden-hour muL <= 0.20,
    // above-cloud nadir views, sparse cirrus wisps, and standalone presets untouched).
    let slantTau = req.tau / max(0.18, req.viewMu);
    let dayOvercastW = smoothstep(0.12, 0.76, slantTau) * smoothstep(0.20, 0.46, muL);
    // Also restrain thick solid overcast decks near low sun (el ~ 5-15 deg, where dayMix is already climbing
    // under lower exposure) while leaving thin or broken golden-hour streaks untouched and keeping muL monotonic.
    let duskTauLo = select(0.42, 0.14, isIce);
    let duskTauHi = select(1.22, 0.68, isIce);
    let duskOvercastW = smoothstep(duskTauLo, duskTauHi, slantTau) * smoothstep(0.05, 0.16, muL) * 0.95;
    let belowOvercastW = select(
      0.0,
      max(dayOvercastW, duskOvercastW),
      !camAbove && uc.globalCloud.x > 0.5 && uc.globalCloud.z > 0.5
    );
    let thicknessShade = smoothstep(0.12, 0.85, req.tau);

    if (any(lightT > vec3f(1e-6))) {
      let airMassL = min(1.0 / sqrt(muL * muL + 0.024), 5.6);
      var tauSun = req.tau * req.aboveFrac * airMassL * max(0.18, shadowW);
      var reliefSlope = 0.0;

      if (shadowW > 0.01 && !isLowTier && req.hitDist < 110000.0 && (req.hitDist * uc.mapScale.w) < 62.0) {
        let lHoriz = lDir - req.up * muL;
        let lhLen = length(lHoriz);
        if (lhLen > 1e-4) {
          let lHDir = lHoriz / lhLen;
          let domeM = sigmaM * 1.45;
          let stepH = clamp(sigmaM / max(0.16, abs(muL)), 34.0, 880.0);
          let sinElev = max(0.10, muL);
          let isMedOrFarTop = uc.phase.z > 2.5 || (camAbove && req.hitDist > 18000.0);
          let tapCount = select(0u, select(2u, 1u, isMedOrFarTop), uc.highFlags.y > 0.5);
          var upstreamTau = 0.0;
          var s1MuOff = req.muOff;
          var s1Tau = req.tau;
          for (var st = 0u; st < tapCount; st++) {
            let isFirst = st == 0u;
            let dTap = stepH * select(5.2, 1.8, isFirst);
            let sTap = ucShellEvalDensity(
              shell, req.surfD + lHDir * dTap, req.up, req.hAltM, req.hitDist, req.viewMu,
              true, false, true, req.jet, req.macroState, req.curlMid, false, vec2f(0.5, 0.0), false, -99.0, req.cov, req.hydroOpt
            );
            let slopeK = select(0.30, 0.25, isFirst);
            let loK = select(-2.3, -2.1, isFirst);
            let hiK = select(1.3, 1.1, isFirst);
            let wTap = smoothstep(sigmaM * loK, sigmaM * hiK, (sTap.muOff - req.muOff) * domeM - dTap * sinElev * slopeK);
            let baseW = select(0.24, 0.36, isFirst);
            let mixW = select(0.38, 0.62, isFirst);
            upstreamTau += sTap.tau * (baseW + (1.0 - baseW) * wTap) * mixW;
            if (isFirst) {
              s1MuOff = sTap.muOff;
              s1Tau = sTap.tau;
            }
          }
          let colTau = mix(req.tau * req.aboveFrac, upstreamTau * (0.25 + 0.75 * req.aboveFrac), 0.58);
          tauSun = colTau * airMassL * shadowW;
          reliefSlope = clamp((req.muOff - s1MuOff) * 1.35 + (req.tau - s1Tau) * 1.05, -0.75, 0.85);

          let detUser = clamp(shell.morph.y, 0.0, 1.0);
          let footC = (req.hitDist * uc.mapScale.w) / max(0.22, req.viewMu);
          let microLitW = select((1.0 - smoothstep(32.0, 96.0, footC)) * detUser, 0.0, isMedOrFarTop);
          if (microLitW > 0.01) {
            let dMicro = clamp(footC * 9.5, 65.0, 320.0);
            let lE = dot(lHDir, uc.localEast.xyz);
            let lS = -dot(lHDir, uc.localNorth.xyz);
            let uvSunOff = vec2f(lE, lS) * (dMicro * invPeriod);
            let hSun = req.hAltM + dMicro * clamp(muL, 0.08, 0.85) * 0.55;
            // Clamp shadow micro-detail footprint to >= 28 m so the directional relief tap executes 1 octave (not 3).
            let detSun = ucShellDetail3D(req.uvFlow + uvSunOff, invPeriod, hSun, max(footC, 28.0), req.curlMid, isIce).x;
            let microSlope = clamp((req.det - detSun) * 2.50, -0.85, 0.95) * microLitW;
            reliefSlope = clamp(reliefSlope + microSlope * 0.88, -0.98, 1.10);
            let microOcc = max(0.0, detSun - 0.32) * microLitW * req.tau * select(0.54, 0.30, isIce);
            tauSun += microOcc * airMassL * max(0.35, shadowW);
          }
        }
      }

      let p0Raw = mix(mzHenyeyGreensteinPhase(g1, cosT), mzHenyeyGreensteinPhase(g2, cosT), pBlend);
      let p1Raw = mix(mzHenyeyGreensteinPhase(g1 * msEcc, cosT), mzHenyeyGreensteinPhase(g2 * msEcc, cosT), pBlend);
      let lowSunSoft = smoothstep(-0.04, 0.18, muL);
      let grazingIso = smoothstep(0.03, 0.24, req.viewMu);
      let pCap = select(mix(0.85, 1.48, lowSunSoft) * mix(0.62, 1.0, grazingIso), mix(0.28, 0.58, lowSunSoft), camAbove);
      let p0 = min(p0Raw, pCap);
      let p1 = min(p1Raw, pCap * 0.85);
      let p2 = UC_INV_4PI;

      var halo = 0.0;
      if (shell.veilCtrl.w > 0.001 && !camAbove) {
        let haloD = (cosT - 0.92718) / 0.024;
        halo = exp(-haloD * haloD) * shell.veilCtrl.w * exp(-req.tau * 1.4) * grazingIso;
      }

      let o0 = exp(-tauSun) * (p0 + halo);
      let o1 = exp(-tauSun * msOcc) * p1 * msContrib;
      let o2 = exp(-tauSun * (msOcc * msOcc)) * p2 * (msContrib * msContrib * 0.62);
      let sideLift = select(
        mix(0.78, 1.20, smoothstep(-0.62, 0.65, reliefSlope * mix(0.35, 1.45, powderVal))),
        mix(0.58, 1.06, smoothstep(-0.62, 0.65, reliefSlope * mix(0.55, 1.45, powderVal))),
        camAbove
      );

      let dayMix = smoothstep(0.06, 0.28, muL);
      let tauRamp = smoothstep(0.04, max(0.08, shell.sunDusk.w), req.tau);
      let rawRelief = mix(shell.sunGain.z, shell.sunGain.w, tauRamp * select(0.35 + 0.65 * req.aboveFrac, 1.0, isIce));
      let rawBelowTone = select(mix(1.0, rawRelief, mix(0.30, 1.0, powderVal)), rawRelief, isIce);
      let belowTone = select(
        rawBelowTone,
        mix(rawBelowTone, mix(1.02, 0.76, thicknessShade), belowOvercastW),
        isIce
      );
      let hasMidBillow = !isIce && abs(shell.sunGain.z - shell.sunGain.w) > 0.01;
      let aboveTone = select(belowTone, mix(0.76, 1.02, smoothstep(-0.4, 0.6, reliefSlope)), hasMidBillow);
      let toneFactor = select(belowTone, aboveTone, camAbove);

      let veilGrazingDamp = mix(shell.veilCtrl.z, 1.0, smoothstep(0.04, 0.30, req.viewMu));
      var baseGain = mix(shell.sunGain.x, shell.sunGain.y, dayMix) * select(veilGrazingDamp, 1.0, camAbove);
      if (camAbove) {
        baseGain *= select(mix(0.42, 0.58, dayMix), mix(0.38, 0.48, dayMix), isIce);
        if (uc.globalCloud.x > 0.5 && uc.globalCloud.z > 0.5) {
          let nadirAlign = smoothstep(0.28, 0.82, req.viewMu) * smoothstep(9000.0, 22000.0, uc.cameraUp.w);
          baseGain *= mix(1.0, select(1.32, 1.18, isIce), nadirAlign);
        }
      } else if (belowOvercastW > 0.001) {
        let reliefBreak = clamp(0.92 + reliefSlope * 0.28 - thicknessShade * 0.32, 0.48, 1.22);
        let fwdIsoDamp = mix(1.0, 0.26, smoothstep(-0.10, 0.72, cosT) * smoothstep(0.18, 0.65, req.tau));
        baseGain *= mix(1.0, select(0.28, 0.15, isIce) * reliefBreak * fwdIsoDamp, belowOvercastW);
      }
      let styleSunTint = mix(shell.sunDusk.xyz, shell.sunDay.xyz, dayMix);
      let directScatter = albedo * (o0 * sideLift + o1 * mix(0.85, 1.08, sideLift) + o2) * toneFactor;
      let twilightScale = ucShellSolarTwilight(hKm, muL);
      let duskRamp = 1.0 - smoothstep(-0.04, 0.14, muL);
      let duskChroma = clamp(duskRamp * shell.lightGain.w * (0.20 + (1.0 - exp(-tauSun * 0.45)) * 0.10), 0.0, 0.34);
      let ltLuma = mzLuma(lightT);
      let rosePeach = vec3f(lightT.r, mix(lightT.g, ltLuma * 0.96, 0.22), mix(lightT.b, ltLuma * 0.86, 0.20));
      let duskLightT = mix(lightT, mix(rosePeach, vec3f(ltLuma), 0.28), duskChroma);
      let effLightT = mix(duskLightT, vec3f(ltLuma), dayMix * 0.24);
      rad += effLightT * sunCol * styleSunTint * directScatter * (baseGain * twilightScale * aboveSunT * limbLowT);
    }

    let skyIrrRaw = ucSampleSkyIrradiance(hKm, muL);
    let upperOver = clamp((1.0 - aboveSunT) / 0.70, 0.0, 1.0);
    let skyIrr = mix(skyIrrRaw, vec3f(mzLuma(skyIrrRaw)), upperOver * 0.55) * (1.0 + upperOver * 0.26);
    let daySkyMix = smoothstep(0.06, 0.28, muL);
    let skyTint = mix(shell.skyDusk.xyz, shell.skyDay.xyz, daySkyMix);
    let selfOcc = exp(-req.tau * req.aboveFrac * shell.sunDay.w);
    let skyVis = select(mix(shell.skyDusk.w, 1.0, selfOcc), mix(0.66, 0.90, selfOcc), camAbove);
    let belowSkyScale = mix(1.0, select(0.38, 0.34, isIce) * mix(1.0, 0.72, thicknessShade), belowOvercastW);
    let skyTwScale = mix(0.46, 1.0, smoothstep(-0.04, 0.14, muL));
    rad += skyIrr * sunCol * skyTint * UC_INV_PI * skyVis * shell.moonCtrl.w * skyGain * skyTwScale * belowSkyScale;
    if (gndGain > 0.01) {
      let lowerAlbedo = ucShellLowerAlbedo(req.hAltM, req.up);
      let gndSunVis = max(0.0, muL) * aboveSunT * limbLowT;
      let gndEst = lightT * gndSunVis * 0.62 + skyIrr * 0.68;
      let bounceVis = select(shell.skyDay.w, 0.22, camAbove);
      rad += lowerAlbedo * gndEst * sunCol * (UC_INV_PI * 0.20 * bounceVis * gndGain * skyTwScale * belowSkyScale);
    }
  }

  if (UC_ENABLE_LUNAR && uc.moonDirLux.w > 0.0) {
    let mDir = uc.moonDirLux.xyz;
    let muM = dot(req.up, mDir);
    let cosM = dot(dir, mDir);
    let mT = ucSampleTransmittance(hKm, muM);
    let moonCol = uc.moonColor.rgb * uc.moonDirLux.w;
    let aboveMoonT = select(crossT.x, 1.0, uc.sunDirLux.w > 0.0);
    if (any(mT > vec3f(1e-6))) {
      let phaseM = min(mix(mzHenyeyGreensteinPhase(g1, cosM), mzHenyeyGreensteinPhase(g2, cosM), pBlend), 1.35);
      let mTau = req.tau * req.aboveFrac / sqrt(muM * muM + 0.03);
      let moonGain = shell.moonCtrl.x * select(1.0, 0.65, camAbove);
      let msM = albedo * (exp(-mTau * 0.80) * phaseM + exp(-mTau * 0.28) * UC_INV_4PI * 0.82 * msGain) * moonGain;
      rad += mT * moonCol * vec3f(0.88, 0.95, 1.12) * msM * aboveMoonT;
    }
    let mSky = ucSampleSkyIrradiance(hKm, muM);
    rad += mSky * moonCol * vec3f(0.80, 0.92, 1.20) * UC_INV_PI * shell.moonCtrl.y * skyGain;
  }
  return max(vec3f(0.0), rad);
}

fn ucShellShadeBacklitWave(
  shell: UcCloudShell,
  up: vec3f,
  dir: vec3f,
  hAltM: f32,
  tauSlant: f32,
  hitDist: f32,
  crossT: vec2f
) -> vec3f {
  let hKm = max(0.0, hAltM * 0.001);
  let skyGain = clamp(shell.lightGain.y, 0.2, 2.5);
  let gndGain = clamp(shell.lightGain.z, 0.0, 2.5);
  let powderVal = clamp(shell.morph.w, 0.0, 1.0);
  let g1 = shell.phaseFn.x;
  let g2 = shell.phaseFn.y;
  let pBlend = shell.phaseFn.z;
  let msEcc = shell.ms.z;
  let albedo = shell.ms.w;
  let tRib = exp(-tauSlant);

  var slitL = vec3f(0.0);
  var ribL = vec3f(0.0);
  if (uc.sunDirLux.w > 0.0) {
    let lDir = uc.sunDirLux.xyz;
    let muL = dot(up, lDir);
    let cosT = dot(dir, lDir);
    let lightT = ucSampleTransmittance(hKm, muL);
    let sunCol = uc.sunColor.rgb * uc.sunDirLux.w;
    let dayMix = smoothstep(0.06, 0.28, muL);
    let aboveSunT = crossT.x;
    let limbLowT = crossT.y;
    if (any(lightT > vec3f(1e-6))) {
      let lowSunSoft = smoothstep(-0.04, 0.18, muL);
      let pCap = mix(0.85, 1.38, lowSunSoft);
      let p0 = min(mix(mzHenyeyGreensteinPhase(g1, cosT), mzHenyeyGreensteinPhase(g2, cosT), pBlend), pCap);
      let p1 = min(mix(mzHenyeyGreensteinPhase(g1 * msEcc, cosT), mzHenyeyGreensteinPhase(g2 * msEcc, cosT), pBlend), pCap * 0.85);
      let twilightScale = ucShellSolarTwilight(hKm, muL);
      let duskChroma = clamp((1.0 - smoothstep(-0.04, 0.14, muL)) * 0.24, 0.0, 0.30);
      let ltLuma = mzLuma(lightT);
      let rosePeach = vec3f(lightT.r, mix(lightT.g, ltLuma * 0.96, 0.22), mix(lightT.b, ltLuma * 0.86, 0.20));
      let duskLightT = mix(lightT, mix(rosePeach, vec3f(ltLuma), 0.28), duskChroma);
      let effLightT = mix(duskLightT, vec3f(ltLuma), dayMix * 0.28);
      let slitPhase = UC_INV_4PI * 0.52 + p0 * 0.28 + p1 * 0.20;
      let slitTint = mix(vec3f(1.04, 0.93, 0.80), vec3f(0.96, 0.99, 1.04), dayMix);
      let waveGain = 9.20 * twilightScale * aboveSunT * limbLowT;
      slitL += effLightT * sunCol * slitTint * slitPhase * waveGain;
      let ribPhase = UC_INV_4PI * 0.40 + p0 * 0.26 + p1 * 0.34;
      let ribTint = mix(vec3f(0.80, 0.72, 0.74), vec3f(0.66, 0.82, 1.12), dayMix);
      let ribRatio = mix(0.14, 0.022, powderVal);
      ribL += effLightT * sunCol * ribTint * (albedo * ribPhase) * (waveGain * ribRatio);
    }
    let skyIrrRaw = ucSampleSkyIrradiance(hKm, muL);
    let upperOver = clamp((1.0 - aboveSunT) / 0.70, 0.0, 1.0);
    let skyIrr = mix(skyIrrRaw, vec3f(mzLuma(skyIrrRaw)), upperOver * 0.55) * (1.0 + upperOver * 0.24);
    let skyTwScale = mix(0.46, 1.0, smoothstep(-0.04, 0.14, muL));
    let slitSkyTint = mix(vec3f(1.03, 0.92, 0.80), vec3f(0.94, 0.98, 1.04), dayMix);
    slitL += skyIrr * sunCol * slitSkyTint * UC_INV_PI * (0.58 * skyGain * skyTwScale);
    ribL += skyIrr * sunCol * vec3f(0.64, 0.80, 1.12) * UC_INV_PI * (0.078 * skyGain * skyTwScale);
    if (gndGain > 0.01) {
      let lowerAlbedo = ucShellLowerAlbedo(hAltM, up);
      let gndEst = lightT * max(0.0, muL) * aboveSunT * limbLowT * 0.62 + skyIrr * 0.68;
      ribL += lowerAlbedo * gndEst * sunCol * (UC_INV_PI * 0.045 * gndGain * skyTwScale);
    }
  }
  if (UC_ENABLE_LUNAR && uc.moonDirLux.w > 0.0) {
    let mDir = uc.moonDirLux.xyz;
    let muM = dot(up, mDir);
    let cosM = dot(dir, mDir);
    let mT = ucSampleTransmittance(hKm, muM);
    let moonCol = uc.moonColor.rgb * uc.moonDirLux.w;
    let aboveMoonT = select(crossT.x, 1.0, uc.sunDirLux.w > 0.0);
    if (any(mT > vec3f(1e-6))) {
      let phaseM = min(mix(mzHenyeyGreensteinPhase(g1, cosM), mzHenyeyGreensteinPhase(g2, cosM), pBlend), 1.25);
      let mBase = mT * moonCol * (UC_INV_4PI * 0.45 + phaseM * 0.55) * 4.90 * aboveMoonT;
      slitL += mBase;
      ribL += mBase * vec3f(0.22, 0.29, 0.42);
    }
    let mSky = ucSampleSkyIrradiance(hKm, muM);
    slitL += mSky * moonCol * vec3f(0.88, 0.94, 1.06) * UC_INV_PI * 0.44 * skyGain;
    ribL += mSky * moonCol * vec3f(0.62, 0.78, 1.10) * UC_INV_PI * 0.16 * skyGain;
  }
  let directWaveL = mix(ribL, slitL, tRib);
  let horizonMist = smoothstep(26000.0, 102000.0, hitDist) * 0.76;
  return max(vec3f(0.0), mix(directWaveL, mix(ribL, slitL, 0.72), horizonMist));
}

fn ucShellMarchVolume(
  shell: UcCloudShell,
  uv: vec2f,
  dir: vec3f,
  maxDist: f32,
  isLowTier: bool,
  camAbove: bool
) -> UcShellShadeRequest {
  var emptyReq: UcShellShadeRequest;
  emptyReq.valid = false;
  let shellH = shell.geom.x;
  let rawSigma = max(14.0, shell.vertical.x);
  let sigmaBase = rawSigma * 1.08;
  let halfThick = max(120.0, sigmaBase * 4.25);
  let h0 = uc.cameraUp.w;
  let botR = ucSphereRoots(dir, shellH - halfThick);
  let topR = ucSphereRoots(dir, shellH + halfThick);
  var tEnter = 0.0;
  var tExit = -1.0;
  if (h0 < shellH - halfThick) {
    if (botR.y <= 0.0 || topR.y <= botR.y) {
      return emptyReq;
    }
    tEnter = botR.y;
    tExit = topR.y;
  } else if (h0 > shellH + halfThick) {
    if (topR.x < 0.0) {
      return emptyReq;
    }
    tEnter = topR.x;
    tExit = select(topR.y, botR.x, botR.x > topR.x);
  } else {
    tEnter = 0.0;
    tExit = select(topR.y, botR.x, botR.x > 0.0);
  }
  let fadeR = ucShellFarFadeRange(h0, shellH);
  if (tEnter >= fadeR.y || tEnter >= maxDist) {
    return emptyReq;
  }
  tExit = min(tExit, min(maxDist, fadeR.y));
  let span = min(tExit - tEnter, 7800.0);
  if (span <= 1.0) {
    return emptyReq;
  }
  tExit = tEnter + span;

  let isIce = ucShellHasFlag(shell, UC_SHELL_FLAG_ICE_PHASE);
  let kernel = i32(shell.geom.w + 0.5);
  let tMid = 0.5 * (tEnter + tExit);
  let isMediumTier = uc.phase.z > 2.5 && uc.marchA.x >= 70.0;
  let farCompact = isLowTier || isMediumTier || (camAbove && tMid > 18000.0);
  let stepCount = select(
    select(select(5u, 3u, isIce), select(4u, 3u, isIce), farCompact),
    select(3u, 2u, isIce),
    isLowTier
  );
  let dt = span / f32(stepCount);
  let pxCoord = vec2i(uv * uc.viewport.xy);
  let jit = select(0.5, 0.36 + 0.28 * ucStbn(pxCoord, 0), isIce);

  let pMid = dir * tMid;
  let midDh = ucHeightDelta(pMid);
  let midUp = ucUnitUpAt(pMid);
  let midViewMu = abs(dot(midUp, dir));
  let midPoleW = ucPolarBlend(midUp);
  let midSurfD = ucSurfaceDelta(pMid, midDh);
  let mUvMid = ucShellEffectiveMacroUv(midSurfD, shell, midPoleW);
  let gMid = ucShellGlobalFetch(midUp, shell.geom.y, isIce);
  let covMid = gMid.x;
  if (covMid <= 0.002) {
    return emptyReq;
  }
  let hydroOptMid = gMid.y;
  let macroMid = ucShellEvalMacroState(shell, mUvMid, midUp, length(midSurfD), tMid, covMid);
  if (macroMid.x <= 0.002) {
    return emptyReq;
  }
  let jetMid = ucShellEvalJet(shell, mUvMid);
  let shearAxis = (uc.localEast.xyz * jetMid.z - uc.localNorth.xyz * jetMid.w) * shell.vertical.y;
  let phaseVecMid = ucShellMercPhase(shell);
  let uvMid = ucShellMercUv(midSurfD, shell) + jetMid.xy;
  let uvMidP = ucShellPolarUv(midSurfD, shell) + jetMid.xy;
  let uvDetailMid = select(uvMid, uvMidP, midPoleW > 0.5);
  let footMid = (tMid * uc.mapScale.w) / max(0.22, midViewMu);
  let detUserMid = clamp(shell.morph.y, 0.0, 1.0);
  let detDistFade = 1.0 - smoothstep(105.0, 195.0, footMid);
  var farNoise = 0.50;
  if (macroMid.x < 0.995 || detDistFade < 0.999) {
    farNoise = ucShellFarEdgeNoise(mUvMid);
  }
  let needCurl = !isLowTier && detDistFade > 0.005 && (detUserMid > 0.01 || macroMid.x < 0.995);
  var curlMid = vec4f(0.0, 0.0, 0.0, farNoise);
  if (needCurl) {
    curlMid = ucShellSampleCurlMid(uvDetailMid, shell.scale.x, shellH);
  }
  var detMid = vec2f(farNoise, 0.0);
  if (needCurl) {
    if (detUserMid > 0.01) {
      let d3 = ucShellDetail3D(uvDetailMid, shell.scale.x, shellH, footMid, curlMid, isIce);
      detMid = vec2f(mix(farNoise, d3.x, detDistFade), d3.y * detDistFade);
    } else if (macroMid.x < 0.995) {
      detMid = vec2f(mix(farNoise, curlMid.w, detDistFade), 0.50 * detDistFade);
    }
  }

  var reliefMid = -99.0;
  let rot45 = ucShellHasFlag(shell, UC_SHELL_FLAG_ROT45);
  let useSilk = kernel == UC_SHELL_KERNEL_ICE_VEIL && shell.macroCtrl.y > 0.01;
  if (kernel == UC_SHELL_KERNEL_SYNOPTIC_MIXED || useSilk) {
    let texDimsM = ucShellTexDimsX(shell.scale.w);
    let lodM = ucShellComputeLod(tMid, ucHighEffectiveInvPeriod(phaseVecMid, midPoleW), midViewMu, texDimsM);
    let loTex = ucShellSampleTex(shell.scale.w, ucShellMaybeRot45(uvMid, rot45), ucShellMaybeRot45(uvMidP, rot45), midPoleW, clamp(lodM + 2.1, 2.0, 7.2));
    if (kernel == UC_SHELL_KERNEL_SYNOPTIC_MIXED) {
      let loMix = loTex.r * macroMid.y + loTex.g * macroMid.z * 1.15 + loTex.b * macroMid.w * 0.65;
      reliefMid = clamp(loMix * 1.60 - 0.44, -1.0, 1.0);
    } else {
      let aLo = clamp((ucShellPickChannel(loTex, shell.vertical.w) - shell.macroCtrl.y) * 1.25, 0.0, 1.0);
      reliefMid = clamp(aLo * 1.55 - 0.55, -1.0, 1.0);
    }
  }

  var trans = 1.0;
  var wDist = 0.0;
  var wAbove = 0.0;
  var wTau = 0.0;
  var wRel = 0.0;
  var wMacro = 0.0;
  var wDet = 0.0;
  var wSum = 0.0;
  let tailW = select(0.19, 0.24, ucShellHasFlag(shell, UC_SHELL_FLAG_BANK_FLOOR));
  let extScale = select(1.0, 0.68, isIce);

  for (var i = 0u; i < stepCount; i++) {
    let t = tEnter + (f32(i) + jit) * dt;
    let p = dir * t;
    let dh = ucHeightDelta(p);
    let h = h0 + dh;
    let up = ucUnitUpAt(p);
    let viewMu = abs(dot(up, dir));
    let fallNorm = max(0.0, (shellH - h) / max(sigmaBase, 12.0));
    let surfD = ucSurfaceDelta(p, dh) + shearAxis * fallNorm;
    let samp = ucShellEvalDensity(
      shell, surfD, up, h, t, viewMu, isLowTier, true, true, jetMid, macroMid, curlMid, needCurl, detMid, true, reliefMid, covMid, hydroOptMid
    );
    if (samp.tau <= 0.0005) {
      continue;
    }
    let sigmaLoc = max(8.0, sigmaBase * (1.0 + 0.28 * samp.muOff));
    let centerH = shellH + sigmaBase * 1.45 * samp.muOff;
    let rz = (h - centerH) / sigmaLoc;
    if (abs(rz) > 3.25) {
      continue;
    }
    let bell = exp(-0.5 * rz * rz) * (1.0 - smoothstep(2.4, 3.1, abs(rz)));
    let tailZ = (h - centerH - sigmaLoc * 1.25) / (sigmaLoc * 0.72);
    let tail = exp(-0.5 * tailZ * tailZ) * (1.0 - smoothstep(2.4, 3.1, abs(tailZ)));
    let prof = (0.85 * bell + tailW * tail) * 0.39894228 / sigmaLoc;
    let stepTau = samp.tau * prof * dt * extScale;
    if (stepTau <= 0.0004) {
      continue;
    }
    let stepT = exp(-stepTau);
    let wt = trans * (1.0 - stepT);
    wDist += wt * t;
    wAbove += wt / (1.0 + exp(clamp(1.75 * rz, -8.0, 8.0)));
    wTau += wt * samp.tau;
    wRel += wt * samp.muOff;
    wMacro += wt * samp.macroEnv;
    wDet += wt * samp.det;
    wSum += wt;
    trans *= stepT;
    if (trans < 0.015) {
      break;
    }
  }
  if (wSum <= 1e-5) {
    return emptyReq;
  }
  let invW = 1.0 / wSum;
  let repDist = wDist * invW;
  let linFade = 1.0 - smoothstep(fadeR.x, fadeR.y, repDist);
  let alpha = (1.0 - trans) * linFade * sqrt(linFade) * ucHighOrbitalFade();
  if (alpha <= 0.001) {
    return emptyReq;
  }
  let repP = dir * repDist;
  let repDh = ucHeightDelta(repP);
  let repUp = ucUnitUpAt(repP);
  let repSurfD = ucSurfaceDelta(repP, repDh);
  let repUv = select(
    ucShellMercUv(repSurfD, shell),
    ucShellPolarUv(repSurfD, shell),
    ucPolarBlend(repUp) > 0.5
  ) + jetMid.xy;
  return UcShellShadeRequest(
    true, repSurfD, repUp, repDist, h0 + repDh, abs(dot(repUp, dir)),
    wTau * invW, wRel * invW, wMacro * invW, wAbove * invW, wDet * invW, repUv, curlMid, alpha, covMid, hydroOptMid,
    macroMid, jetMid
  );
}

fn ucShellEvalSingleCrossing(
  shell: UcCloudShell,
  uv: vec2f,
  dir: vec3f,
  hitDist: f32,
  isLowTier: bool,
  camAbove: bool,
  skyL: vec3f
) -> UcShellHit {
  let empty = UcShellHit(vec3f(0.0), 0.0, -1.0);
  let orbFade = ucHighOrbitalFade();
  let shellH = shell.geom.x;
  let fadeR = ucShellFarFadeRange(uc.cameraUp.w, shellH);
  if (orbFade <= 0.002 || hitDist <= 0.0 || hitDist >= fadeR.y) {
    return empty;
  }
  let linFade = 1.0 - smoothstep(fadeR.x, fadeR.y, hitDist);
  let horizFade = linFade * sqrt(linFade) * orbFade;
  if (horizFade <= 0.002) {
    return empty;
  }
  let isIce = ucShellHasFlag(shell, UC_SHELL_FLAG_ICE_PHASE);
  let kernel = i32(shell.geom.w + 0.5);

  var req: UcShellShadeRequest;
  req.valid = false;
  if (ucShellHasFlag(shell, UC_SHELL_FLAG_VOLUME_MARCH)) {
    req = ucShellMarchVolume(shell, uv, dir, fadeR.y, isLowTier, camAbove);
    if (!req.valid) {
      return empty;
    }
  } else {
    let p = dir * hitDist;
    let up = ucUnitUpAt(p);
    let viewMu = abs(dot(up, dir));
    let surfD = ucSurfaceDelta(p, shellH - uc.cameraUp.w);
    let poleW = ucPolarBlend(up);
    let uvRef = select(
      ucShellMercUv(surfD, shell),
      ucShellPolarUv(surfD, shell),
      poleW > 0.5
    );
    let gS = ucShellGlobalFetch(up, shell.geom.y, isIce);
    if (gS.x <= 0.002) {
      return empty;
    }
    let mUvS = ucShellEffectiveMacroUv(surfD, shell, poleW);
    let macroS = ucShellEvalMacroState(shell, mUvS, up, length(surfD), hitDist, gS.x);
    if (macroS.x <= 0.002) {
      return empty;
    }
    let jetS = ucShellEvalJet(shell, mUvS);
    var curlS = vec4f(0.0, 0.0, 0.0, 0.5);
    if (!isLowTier) {
      curlS = ucShellSampleCurlMid(uvRef + jetS.xy, shell.scale.x, shellH);
    }
    let uSamp = ucShellEvalDensity(
      shell, surfD, up, shellH, hitDist, viewMu, isLowTier, true, true, jetS, macroS, curlS, !isLowTier, vec2f(0.5, 0.0), false, -99.0, gS.x, gS.y
    );
    let minCut = select(0.0005, 0.000001, isIce);
    if (uSamp.tau <= minCut) {
      return empty;
    }
    let isWave = kernel == UC_SHELL_KERNEL_BACKLIT_WAVE;
    if (isWave && !camAbove) {
      let env = clamp(uSamp.macroEnv, 0.0, 1.0);
      let ribNorm = clamp(uSamp.tau / max(0.12, shell.optics.x * shell.optics.w * 0.38), 0.0, 1.0);
      let edgeZone = pow(env, 0.72) * (1.0 - env) * 3.45;
      let softPatch = smoothstep(0.05, 0.94, clamp(env + (uSamp.det - 0.48) * 0.56 * edgeZone + (ribNorm - 0.36) * 0.44 * edgeZone, 0.0, 1.0));
      let tauFadeHi = mix(0.085, 0.018, smoothstep(0.60, 1.0, env));
      let sheetAlpha = pow(softPatch, 1.32) * smoothstep(0.0, tauFadeHi, uSamp.tau) * horizFade;
      if (sheetAlpha <= 0.001) {
        return empty;
      }
      let rimSoften = 1.0 - smoothstep(0.18, 0.86, softPatch);
      let tauWave = uSamp.tau * mix(1.0, 0.48, rimSoften) * min(1.0 / sqrt(viewMu * viewMu + 0.014), 4.6) * 2.30;
      var waveCrossT = vec2f(1.0);
      if (!isLowTier) {
        waveCrossT = ucShellCrossLayerTrans(p, shellH, up, false);
      }
      let waveL = ucShellShadeBacklitWave(shell, up, dir, shellH, tauWave, hitDist, waveCrossT);
      return UcShellHit(ucShellApplyAerial(uv, dir, hitDist, waveL * sheetAlpha, sheetAlpha, skyL), sheetAlpha, hitDist);
    }
    let topTau = select(
      uSamp.tau,
      ucHighApplyPatchEnvelope3D(uSamp.tau, uSamp.macroEnv, shell.optics.x * 0.65, uSamp.det),
      isWave && uSamp.macroEnv < 0.995
    );
    let cleanTau = max(0.0, topTau - shell.veilCtrl.x);
    let effTau = select(cleanTau, pow(clamp(cleanTau / 0.22, 0.0, 2.0), 1.32) * 0.22, shell.veilCtrl.x > 0.001);
    let airMassV = min(1.0 / sqrt(viewMu * viewMu + shell.macroCtrl.z), shell.macroCtrl.w);
    var alpha = (1.0 - exp(-effTau * airMassV * shell.veilCtrl.y)) * horizFade;
    if (isIce) {
      alpha *= smoothstep(0.0, 0.008, alpha);
      if (alpha <= 0.000005) {
        return empty;
      }
    } else if (alpha <= 0.001) {
      return empty;
    }
    req = UcShellShadeRequest(
      true, surfD, up, hitDist, shellH, viewMu, uSamp.tau, uSamp.muOff, uSamp.macroEnv, 0.42, uSamp.det, uvRef + jetS.xy, curlS, alpha, gS.x, gS.y,
      macroS, jetS
    );
  }
  var crossT = vec2f(1.0);
  if (!isLowTier) {
    crossT = ucShellCrossLayerTrans(dir * req.hitDist, req.hAltM, req.up, isIce);
  }
  let scatterL = ucShellShade(shell, req, dir, isLowTier, camAbove, crossT);
  return UcShellHit(ucShellApplyAerial(uv, dir, req.hitDist, scatterL * req.alpha, req.alpha, skyL), req.alpha, req.hitDist);
}

fn ucShellEvalNearSlab(
  shell: UcCloudShell,
  uv: vec2f,
  dir: vec3f,
  maxDist: f32,
  isLowTier: bool,
  skyL: vec3f
) -> UcShellHit {
  let empty = UcShellHit(vec3f(0.0), 0.0, -1.0);
  let shellH = shell.geom.x;
  let h0 = uc.cameraUp.w;
  let botR = ucSphereRoots(dir, shellH - UC_SHELL_SLAB_HALF_M);
  let topR = ucSphereRoots(dir, shellH + UC_SHELL_SLAB_HALF_M);
  var tEnter = 0.0;
  var tExit = -1.0;
  if (h0 < shellH - UC_SHELL_SLAB_HALF_M) {
    if (botR.y <= 0.0 || topR.y <= botR.y) {
      return empty;
    }
    tEnter = botR.y;
    tExit = topR.y;
  } else if (h0 > shellH + UC_SHELL_SLAB_HALF_M) {
    if (topR.x < 0.0) {
      return empty;
    }
    tEnter = topR.x;
    tExit = select(topR.y, botR.x, botR.x > topR.x);
  } else {
    tEnter = 0.0;
    tExit = select(topR.y, botR.x, botR.x > 0.0);
  }
  let fadeR = ucShellFarFadeRange(h0, shellH);
  tExit = min(tExit, min(maxDist, fadeR.y));
  let span = min(tExit - tEnter, 20000.0);
  if (span <= 1.0) {
    return empty;
  }
  tExit = tEnter + span;

  let isIce = ucShellHasFlag(shell, UC_SHELL_FLAG_ICE_PHASE);
  let ueSigma = max(22.0, shell.vertical.x);
  let horizSoft = 1.0 - smoothstep(0.0, 0.16, abs(dot(dir, uc.cameraUp.xyz)));
  let sigmaZ = mix(ueSigma, 128.0, horizSoft);
  let invNormPdf = 1.0 / (sigmaZ * 2.5066283);
  let veilSuppress = select(1.0, 1.0 - 0.62 * horizSoft, isIce);
  let pathSoft = (1.0 / (1.0 + span * 0.00024)) * (1.0 - 0.66 * horizSoft * smoothstep(2200.0, 13000.0, span)) * veilSuppress;
  let stepCount = select(8u, 4u, isLowTier);
  let dt = span / f32(stepCount);
  let nearJit = mix(0.5, ucStbn(vec2i(uv * uc.viewport.xy), 1), horizSoft);
  let zeroCurl = vec4f(0.0, 0.0, 0.0, 0.5);
  let midUpNear = ucUnitUpAt(dir * (0.5 * (tEnter + tExit)));
  let gNear = ucShellGlobalFetch(midUpNear, shell.geom.y, isIce);
  if (gNear.x <= 0.002) {
    return empty;
  }

  var accL = vec3f(0.0);
  var trans = 1.0;
  var wDist = 0.0;
  var wSum = 0.0;
  for (var i = 0u; i < stepCount; i++) {
    let t = tEnter + (f32(i) + nearJit) * dt;
    let p = dir * t;
    let dh = ucHeightDelta(p);
    let h = h0 + dh;
    let up = ucUnitUpAt(p);
    let rawMu = abs(dot(up, dir));
    let effDist = t * (1.0 + horizSoft * 9.0) + dt * horizSoft * 4.5;
    let surfD = ucSurfaceDelta(p, dh);
    let us = ucShellEvalDensity(
      shell, surfD, up, h, effDist, max(rawMu, 0.04), isLowTier, !isLowTier && horizSoft < 0.5,
      false, vec4f(0.0), vec4f(0.0), zeroCurl, false, vec2f(0.5, 0.0), false, -99.0, gNear.x, gNear.y
    );
    if (us.tau <= 0.0006) {
      continue;
    }
    let zMid = shellH + us.muOff * (ueSigma * 1.15);
    let dz = (h - zMid) / sigmaZ;
    let pdf = exp(-0.5 * dz * dz) * invNormPdf;
    let stepTau = min(us.tau * pdf * dt * pathSoft, 1.2) *
      smoothstep(30.0, 320.0, t) *
      (1.0 - smoothstep(fadeR.x, fadeR.y, t)) *
      (1.0 - smoothstep(tEnter + span * 0.58, tExit, t) * horizSoft);
    if (stepTau <= 0.0004) {
      continue;
    }
    let stepT = exp(-stepTau);
    let stepA = 1.0 - stepT;
    let nearAbove = 1.0 / (1.0 + exp(clamp(1.75 * dz, -8.0, 8.0)));
    let nearUv = select(
      ucShellMercUv(surfD, shell),
      ucShellPolarUv(surfD, shell),
      ucPolarBlend(up) > 0.5
    );
    let nearReq = UcShellShadeRequest(
      true, surfD, up, effDist, h, max(rawMu, mix(0.28, 0.58, horizSoft)),
      us.tau, us.muOff, us.macroEnv, nearAbove, us.det, nearUv, zeroCurl, stepA, gNear.x, gNear.y,
      vec4f(us.macroEnv, 0.0, 0.0, 0.0), vec4f(0.0, 0.0, 1.0, 0.0)
    );
    let rawL = ucShellShade(shell, nearReq, dir, true, h0 > zMid, vec2f(1.0));
    accL += trans * mix(rawL, min(rawL, skyL * 1.35), horizSoft * 0.72) * stepA;
    wDist += trans * stepA * t;
    wSum += trans * stepA;
    trans *= stepT;
    if (trans < 0.02) {
      break;
    }
  }
  let alpha = 1.0 - trans;
  if (alpha <= 0.001 || wSum <= 1e-5) {
    return empty;
  }
  return UcShellHit(ucShellApplyAerial(uv, dir, wDist / wSum, accL, alpha, skyL), alpha, wDist / wSum);
}

fn ucShellEval(
  shell: UcCloudShell,
  uv: vec2f,
  dir: vec3f,
  hitsGround: bool,
  groundT: f32,
  lowFullyOpaque: bool,
  isLowTier: bool,
  skyL: vec3f
) -> UcShellPair {
  let empty = UcShellHit(vec3f(0.0), 0.0, -1.0);
  if (!ucShellIsActive(shell)) {
    return UcShellPair(empty, empty);
  }
  let shellH = shell.geom.x;
  let camH = uc.cameraUp.w;
  let maxDist = select(2000000.0, groundT, hitsGround);
  let distToShell = abs(camH - shellH);
  if (lowFullyOpaque && camH < shellH - UC_SHELL_SLAB_FADE_M) {
    return UcShellPair(empty, empty);
  }
  let inSlabZone = UC_ENABLE_HIGH_NEAR_SLAB && distToShell < UC_SHELL_SLAB_FADE_M;
  var slab = empty;
  var slabW = 0.0;
  if (inSlabZone) {
    slab = ucShellEvalNearSlab(shell, uv, dir, maxDist, isLowTier, skyL);
    slabW = 1.0 - smoothstep(210.0, UC_SHELL_SLAB_FADE_M, distToShell);
    if (slabW >= 0.995) {
      return UcShellPair(slab, empty);
    }
  }

  let roots = ucSphereRoots(dir, shellH);
  var tList = array<f32, 2>(-1.0, -1.0);
  var aboveList = array<bool, 2>(false, false);
  var crossCount = 0u;
  if (inSlabZone) {
    let tSingle = select(roots.y, roots.x, camH > shellH);
    if (tSingle > 0.0 && tSingle < maxDist) {
      tList[0] = tSingle;
      aboveList[0] = camH > shellH;
      crossCount = 1u;
    }
  } else if (camH < shellH) {
    if (roots.y > 0.0 && roots.y < maxDist) {
      tList[0] = roots.y;
      aboveList[0] = false;
      crossCount = 1u;
    }
  } else {
    if (roots.x > 0.0 && roots.x < maxDist) {
      tList[0] = roots.x;
      aboveList[0] = true;
      crossCount = 1u;
    }
    if (!hitsGround && !lowFullyOpaque && roots.y > roots.x + 100.0 && roots.y < maxDist) {
      tList[crossCount] = roots.y;
      aboveList[crossCount] = false;
      crossCount += 1u;
    }
  }

  var outHits = array<UcShellHit, 2>(empty, empty);
  for (var ci = 0u; ci < crossCount; ci++) {
    if (ci == 1u && outHits[0].alpha >= 0.96) {
      break;
    }
    outHits[ci] = ucShellEvalSingleCrossing(shell, uv, dir, tList[ci], isLowTier, aboveList[ci], skyL);
  }
  if (inSlabZone) {
    let thin = outHits[0];
    let d = select(thin.dist, slab.dist, slab.dist > 0.0 && (thin.dist < 0.0 || slabW > 0.5));
    return UcShellPair(UcShellHit(mix(thin.rad, slab.rad, slabW), mix(thin.alpha, slab.alpha, slabW), d), empty);
  }
  return UcShellPair(outHits[0], outHits[1]);
}

fn ucShellBlendOver(bg: vec3f, hit: UcShellHit) -> vec3f {
  if (hit.alpha <= 0.000005 || hit.dist < 0.0) {
    return bg;
  }
  return hit.rad + bg * (1.0 - hit.alpha);
}
