// Unified data-driven stratified curved-shell cloud renderer (mid-level CM + high-level CH).
// Every layer is described solely by `UcCloudShell` (`uc.shells[i]`) and dispatched across five reusable kernels:
//   1 = synopticMixed   (3-channel frontal altocumulus mix: R=radiatus, G=bank, B=wave)
//   2 = volumeBank      (single-channel 3D curved-shell billowing deck/radiatus bands)
//   3 = backlitWave     (single-channel backlit Beer-Lambert silver-slit gravity wave sheet)
//   4 = iceVeil         (single-channel silky ice-crystal cirrus / cirrostratus veil)
//   5 = featheredPlumes (3-channel RHi deposition feathered cirrus plumes + nebulosus veil)
// Adding new WMO shell species requires only a catalog entry in `CloudShellCatalog.ts`.

const UC_SHELL_SLAB_HALF_M: f32 = 850.0;
const UC_SHELL_SLAB_FADE_M: f32 = 1250.0;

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

struct UcShellShadeResult {
  direct: vec3f,
  ambient: vec3f,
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
  litDirScale: f32,
  litAmbScale: f32,
};

// Physical volumetric half-thickness (metres) per WMO mid/high cloud family:
//   - CH cirrusJet / featheredPlumes : +-1050 m (2.10 km band: generating head + sheared virga fallstreaks + sub-layer)
//   - CH cirrusVertebratus / Cs      : +-920 m  (1.84 km band: undulating primary ice filaments + offset duplicatus veil)
//   - CM altocumulusUndulatus (wave) : +-580 m  (1.16 km band: undulating gravity-wave deck + subtle upper sub-layer)
//   - CM synopticMid / Ac / frontal  : +-780..960 m (1.56..1.92 km band: thick asymmetric cumulus-top deck + duplicatus)
// Analytical unit-integral vertical cloud CDFs/PDFs on u in [0, 1] (zero pow, zero texture fetches):
// Evaluating (F(uHi) - F(uLo)) / dhStep across each ray step [h0Step, h1Step] guarantees EXACT telescoping mass
// conservation (sum == 1.0 regardless of stepCount or bankAltOff) so steep rays can NEVER miss a thin cloud core
// between step midpoints, while converging analytically to exact PDF(uMid) / spanZ on horizontal lateral rays.
fn ucCdfIce(u: f32) -> f32 {
  let u2 = u * u;
  return u2 * u * (4.0 - 3.0 * u);
}

fn ucPdfIce(u: f32) -> f32 {
  return 12.0 * u * u * (1.0 - u);
}

fn ucCdfMid(u: f32) -> f32 {
  let u2 = u * u;
  return u2 * (4.5 - 5.0 * u + 1.5 * u2);
}

fn ucPdfMid(u: f32) -> f32 {
  return 3.0 * u * (1.0 - u) * (3.0 - 2.0 * u);
}

fn ucCdfSub(u: f32) -> f32 {
  return u * u * (3.0 - 2.0 * u);
}

fn ucPdfSub(u: f32) -> f32 {
  return 6.0 * u * (1.0 - u);
}

fn ucShellBandHalfThickM(shell: UcCloudShell) -> f32 {
  let isIce = ucShellHasFlag(shell, UC_SHELL_FLAG_ICE_PHASE);
  let kernel = i32(shell.geom.w + 0.5);
  if (isIce) {
    return select(920.0, 1050.0, kernel == UC_SHELL_KERNEL_FEATHERED_PLUMES);
  }
  if (kernel == UC_SHELL_KERNEL_BACKLIT_WAVE) {
    return 680.0;
  }
  return clamp(max(820.0, shell.vertical.x * 14.0), 820.0, 960.0);
}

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

fn ucShellPixelStride(isLowTier: bool) -> f32 {
  if (uc.phase.z <= 1.5) {
    return 1.0;
  }
  if (isLowTier) {
    return 5.0;
  }
  if (uc.marchA.x < 76.0) {
    return 4.0;
  }
  return 3.0;
}

fn ucShellComputeLod(dist: f32, invPeriod: f32, viewMu: f32, texDims: f32, aaScale: f32) -> f32 {
  let baseLod = dist * invPeriod * (texDims / 1750.0);
  let effMu = max(0.022, viewMu);
  let nyqTexels = (dist * uc.mapScale.w * aaScale / effMu) * (invPeriod * texDims);
  return clamp(log2(max(max(baseLod, nyqTexels), 1.0)), 0.0, 8.0);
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
  let rg = ucSampleWeather(mUv * 3.85 + vec2f(0.19, 0.43), 2.4).rg;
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

  // Third sub-octave (520 m) is sub-Nyquist at reduced-res real-time skyShell (stride 3..5); reserve for 1x1 Reference!
  let w3 = select(0.0, 1.0 - smoothstep(2.5, 8.5, foot), uc.phase.z <= 1.5);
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
  // Smoothly attenuate 8-bit 1..3/255 satellite quantization noise so sub-pixel bilinear contours
  // never snap into hard 90-degree rectilinear cutouts at 35..50 km orbital transition altitudes.
  let covFade = smoothstep(0.002, 0.045, cov);
  var tau = tauIn * mix(select(0.68, 0.72, isIce), 1.28, optFrac) * covFade;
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
  let isWaveKernel = kernel == UC_SHELL_KERNEL_BACKLIT_WAVE;
  // Match true reduced-res skyShell pixel angular footprint (Low=5, Med=4, High=3, Ref=1) so distant grazing
  // horizon cloud bands satisfy Shannon-Nyquist pre-filtering with zero sub-pixel shimmer!
  let pxStride = ucShellPixelStride(isLowTier);
  let aaScale = select(0.95, 1.35, isWaveKernel) * pxStride;
  let rawLod = ucShellComputeLod(dist, effInvP, viewMu, texDims, aaScale);
  let grazingAaBias = (1.0 - smoothstep(0.03, 0.16, viewMu)) * smoothstep(22000.0, 68000.0, dist) * 0.85;
  let waveAaBias = select(0.0, smoothstep(1.8, 4.0, rawLod) * 0.72, isWaveKernel);
  let lod = min(8.0, rawLod + waveAaBias + grazingAaBias);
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
  let foot = (dist * uc.mapScale.w * select(1.0, 1.35, isWaveKernel) * pxStride) / max(select(0.08, 0.045, isWaveKernel), viewMu);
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
      let wLod = min(8.0, lod + 1.15);
      let texW = ucShellSampleTex(texSlot, uvSamp * 2.0, uvSampP * 2.0, poleW, wLod).b;
      // Smoothly relax steep wave contrast under severe horizon foreshortening (high LOD) to stop bright pixel scintillation.
      let farSoftW = smoothstep(3.6, 6.2, wLod);
      let wLo = mix(0.22, 0.14, farSoftW);
      let wHi = mix(0.68, 0.84, farSoftW);
      let wSculpt = mzRemap(texW + (detFbm - 0.48) * 0.14 * detStr * (1.0 - farSoftW), wLo, wHi);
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
    let wSamp = ucSampleWeather(mUv, clamp(lod * 0.4 + 2.4, 2.4, 5.8));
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
// Splits direct sunlight vs sky/ground ambient so the thick volumetric band applies real top-lit vs underside-shaded
// 3D depth modulation at zero extra texture-fetch cost.
fn ucShellShadeSplit(
  shell: UcCloudShell,
  req: UcShellShadeRequest,
  dir: vec3f,
  isLowTier: bool,
  camAbove: bool,
  crossT: vec2f
) -> UcShellShadeResult {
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
  var radDirect = vec3f(0.0);
  var radAmbient = vec3f(0.0);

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

      let shadowFootFade = (1.0 - smoothstep(82000.0, 110000.0, req.hitDist)) * (1.0 - smoothstep(42.0, 62.0, req.hitDist * uc.mapScale.w));
      if (shadowW > 0.01 && !isLowTier && shadowFootFade > 0.005) {
        let lHoriz = lDir - req.up * muL;
        let lhLen = length(lHoriz);
        if (lhLen > 1e-4) {
          let lHDir = lHoriz / lhLen;
          let domeM = sigmaM * 1.45;
          let stepH = clamp(sigmaM / max(0.16, abs(muL)), 34.0, 880.0);
          let sinElev = max(0.10, muL);
          let isMedOrFarTop = uc.phase.z > 2.5 || uc.marchA.x < 76.0 || (camAbove && req.hitDist > 18000.0) || (isIce && req.tau < 0.35);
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
          tauSun = mix(tauSun, colTau * airMassL * shadowW, shadowFootFade);
          reliefSlope = clamp((req.muOff - s1MuOff) * 1.35 + (req.tau - s1Tau) * 1.05, -0.75, 0.85) * shadowFootFade;

          let detUser = clamp(shell.morph.y, 0.0, 1.0);
          let footC = (req.hitDist * uc.mapScale.w * select(2.0, 4.0, isLowTier)) / max(0.08, req.viewMu);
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
      radDirect += effLightT * sunCol * styleSunTint * directScatter * (baseGain * twilightScale * aboveSunT * limbLowT);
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
    radAmbient += skyIrr * sunCol * skyTint * UC_INV_PI * skyVis * shell.moonCtrl.w * skyGain * skyTwScale * belowSkyScale;
    if (gndGain > 0.01) {
      let lowerAlbedo = ucShellLowerAlbedo(req.hAltM, req.up);
      let gndSunVis = max(0.0, muL) * aboveSunT * limbLowT;
      let gndEst = lightT * gndSunVis * 0.62 + skyIrr * 0.68;
      let bounceVis = select(shell.skyDay.w, 0.22, camAbove);
      radAmbient += lowerAlbedo * gndEst * sunCol * (UC_INV_PI * 0.20 * bounceVis * gndGain * skyTwScale * belowSkyScale);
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
      radDirect += mT * moonCol * vec3f(0.88, 0.95, 1.12) * msM * aboveMoonT;
    }
    let mSky = ucSampleSkyIrradiance(hKm, muM);
    radAmbient += mSky * moonCol * vec3f(0.80, 0.92, 1.20) * UC_INV_PI * shell.moonCtrl.y * skyGain;
  }
  return UcShellShadeResult(max(vec3f(0.0), radDirect), max(vec3f(0.0), radAmbient));
}

fn ucShellShade(
  shell: UcCloudShell,
  req: UcShellShadeRequest,
  dir: vec3f,
  isLowTier: bool,
  camAbove: bool,
  crossT: vec2f
) -> vec3f {
  let sp = ucShellShadeSplit(shell, req, dir, isLowTier, camAbove, crossT);
  return max(vec3f(0.0), sp.direct * req.litDirScale + sp.ambient * req.litAmbScale);
}

fn ucShellShadeBacklitWave(
  shell: UcCloudShell,
  up: vec3f,
  dir: vec3f,
  hAltM: f32,
  tauSlant: f32,
  hitDist: f32,
  viewMu: f32,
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
  // Pre-average bright slits and dark ribs once grazing foreshortening pushes wave spacing toward the half-res Nyquist limit.
  let grazingSubPx = smoothstep(14000.0, 46000.0, hitDist) * (1.0 - smoothstep(0.10, 0.34, viewMu));
  let horizonMist = max(smoothstep(26000.0, 102000.0, hitDist) * 0.76, grazingSubPx * 0.84);
  return max(vec3f(0.0), mix(directWaveL, mix(ribL, slitL, 0.64), horizonMist));
}

// Multi-sublayer thick volumetric curved-band integrator (shared by ALL mid CM and high CH cloud families):
//   - Physical band thickness: 1.56-1.92 km (CM), 1.16 km (CM wave), 1.84-2.10 km (CH cirrus + virga fallstreaks).
//   - Compact-support sculpted cloud profiles (flat base + 3D domed crown for CM; generating head + sheared virga for CH)
//     prevent long lateral chords from saturating Gaussian tails into flat paper curtains.
//   - Dual stratified sub-layers (~640 m CM / ~760 m CH vertical stagger + world-locked mesoscale deck undulation) create
//     authentic multi-layered lateral depth with visible clear-sky corridors between decks.
//   - Lean GPU budget: 3-4 steps on steep views, 6-7 deterministic noise-free steps on lateral/in-band views, 2 steps orbital.
fn ucShellMarchVolumeSegment(
  shell: UcCloudShell,
  uv: vec2f,
  dir: vec3f,
  segEnter: f32,
  segExit: f32,
  fadeEnd: f32,
  isLowTier: bool,
  camAbove: bool
) -> UcShellShadeRequest {
  var emptyReq: UcShellShadeRequest;
  emptyReq.valid = false;
  let shellH = shell.geom.x;
  let halfThick = ucShellBandHalfThickM(shell);
  let h0 = uc.cameraUp.w;
  let isIce = ucShellHasFlag(shell, UC_SHELL_FLAG_ICE_PHASE);
  let kernel = i32(shell.geom.w + 0.5);
  let isWaveKernel = kernel == UC_SHELL_KERNEL_BACKLIT_WAVE;
  let tEnter = max(0.0, segEnter);
  let maxSpan = select(select(36000.0, 24000.0, isWaveKernel), 46000.0, isIce);
  let tExit = min(min(segExit, fadeEnd), tEnter + maxSpan);
  let span = tExit - tEnter;
  if (span <= 1.0) {
    return emptyReq;
  }

  let tMid = 0.5 * (tEnter + tExit);
  let pMid = dir * tMid;
  let midDh = ucHeightDelta(pMid);
  let midUp = ucUnitUpAt(pMid);
  let midViewMu = abs(dot(midUp, dir));
  let midPoleW = ucPolarBlend(midUp);
  let midSurfD = ucSurfaceDelta(pMid, midDh);
  let mUvMid = ucShellEffectiveMacroUv(midSurfD, shell, midPoleW);
  let gMid = ucShellGlobalFetch(midUp, shell.geom.y, isIce);
  let globalDriven = uc.globalCloud.x > 0.5 && uc.globalCloud.z > 0.5;
  let highOrbView = h0 > 22000.0;
  let perStepGlobal = globalDriven && !highOrbView && span > 2600.0;
  let covMidEval = select(gMid.x, max(gMid.x, 0.35), perStepGlobal);

  // Lean 1-to-2-point same-source macro patch split (ZERO 3rd 3x3 lattice fetch!):
  //   - span <= 11 km (all upward/steep/nadir sky): strictly 1 macro fetch at tMid (zero extra GPU cost!).
  //   - span > 11 km (thin lateral horizon band only): smoothly splits outward into [tA, tB], skipping the far
  //     endpoint whenever near endpoint macroA.x is already saturated (>= 0.85) so opaque near banks pay only 1 fetch.
  let splitFrac = select(
    0.0,
    smoothstep(14000.0, 28000.0, span) * 0.28,
    !globalDriven && !highOrbView && kernel != UC_SHELL_KERNEL_FEATHERED_PLUMES && gMid.x > 0.002
  );
  var macroA: vec4f;
  var macroB: vec4f;
  if (splitFrac > 0.005) {
    let tA = tMid - splitFrac * span;
    let pA = dir * tA;
    let upA = ucUnitUpAt(pA);
    let surfA = ucSurfaceDelta(pA, ucHeightDelta(pA));
    let mUvA = ucShellEffectiveMacroUv(surfA, shell, ucPolarBlend(upA));
    macroA = ucShellEvalMacroState(shell, mUvA, upA, length(surfA), tA, gMid.x);
    if (macroA.x < 0.92) {
      let tB = tMid + splitFrac * span;
      let pB = dir * tB;
      let upB = ucUnitUpAt(pB);
      let surfB = ucSurfaceDelta(pB, ucHeightDelta(pB));
      let mUvB = ucShellEffectiveMacroUv(surfB, shell, ucPolarBlend(upB));
      let macroBRaw = ucShellEvalMacroState(shell, mUvB, upB, length(surfB), tB, gMid.x);
      macroB = mix(macroBRaw, macroA, smoothstep(0.76, 0.92, macroA.x));
    } else {
      macroB = macroA;
    }
  } else {
    macroA = ucShellEvalMacroState(shell, mUvMid, midUp, length(midSurfD), tMid, covMidEval);
    macroB = macroA;
  }
  let maxMacroEnv = max(macroA.x, macroB.x);
  if (!perStepGlobal && (gMid.x <= 0.002 || maxMacroEnv <= 0.002)) {
    return emptyReq;
  }

  // Keep valid synopticMid species weights (wSea, wBank, wWave) whenever EITHER chord endpoint lies in cloud,
  // preventing ucHighSynopticMidState's empty-point vec4f(0) early-out from hard-clipping adjacent cloud banks.
  var synWeights = macroA.yzw;
  if (kernel == UC_SHELL_KERNEL_SYNOPTIC_MIXED) {
    let wA = select(0.0, macroA.x, macroA.x > 0.002);
    let wB = select(0.0, macroB.x, macroB.x > 0.002);
    let wTot = wA + wB;
    if (wTot > 1e-4) {
      synWeights = (macroA.yzw * wA + macroB.yzw * wB) / wTot;
    } else {
      synWeights = vec3f(0.45, 0.35, 0.20);
    }
  }
  let macroRep = vec4f(maxMacroEnv, synWeights.x, synWeights.y, synWeights.z);
  let jetMid = ucShellEvalJet(shell, mUvMid);

  // Screen-uniform step count: exact analytical CDF integration makes 4 (CM) / 3 (CH) non-in-band steps
  // 100% mass-conserving (zero blind gaps, zero elevation arcs, ultra-lean GPU cost), while in-band lateral
  // flythrough uses 6 (CM) / 5 (CH) steps for rich multi-deck depth across 36-46 km chords.
  let shellPxStride = ucShellPixelStride(isLowTier);
  let lateralW = 1.0 - smoothstep(0.14, 0.48, midViewMu);
  let inBandW = 1.0 - smoothstep(1000.0, 2600.0, abs(h0 - shellH));
  // Gate inBandMuFloor strictly to near-field cloud traversal (< 18 km)! Distant horizon chords (> 20 km) MUST use true
  // foreshortening viewMu so horizon bands receive full Nyquist mip pre-filtering instead of aliasing by 3+ mip levels!
  let nearInBandW = inBandW * (1.0 - smoothstep(5000.0, 18000.0, tMid));
  let inBandMuFloor = mix(select(0.032, 0.025, isWaveKernel), 0.22, nearInBandW);
  let shape3DFoot = (tMid * uc.mapScale.w * shellPxStride) / max(midViewMu, mix(0.035, 0.20, nearInBandW));
  let shape3DW = smoothstep(0.04, 0.38, lateralW) * (1.0 - smoothstep(75.0, 185.0, shape3DFoot));
  let insideBand = abs(h0 - shellH) <= halfThick + 180.0;
  // Low=48, Medium=68 (stride=2), High=84 (stride=2); previously `phase.z > 2.5` was always false for Medium!
  let isMediumTier = !isLowTier && uc.marchA.x < 76.0;
  let farCompact = isLowTier || isMediumTier || highOrbView;
  let highBaseSteps = select(select(3u, 2u, isIce && !globalDriven), select(5u, 4u, isIce), insideBand);
  let compactSteps = select(2u, select(3u, 2u, isIce), !highOrbView && insideBand);
  let stepCount = select(
    select(select(highBaseSteps, compactSteps, farCompact), 2u, highOrbView),
    2u,
    isLowTier
  );

  // Smooth C1 front-weighted distribution & step-size estimate; keep micro shear continuous (fades smoothly via detDistFade).
  let chordPow = select(1.0, mix(1.0, 1.38, smoothstep(5000.0, 26000.0, span) * lateralW), !highOrbView);
  let smoothStepEst = span / f32(stepCount);
  let allowMicroStep = !highOrbView && !isLowTier;
  let dupFamilyAmp = select(
    select(0.88, 0.56, isWaveKernel),
    select(0.72, 0.58, kernel == UC_SHELL_KERNEL_FEATHERED_PLUMES),
    isIce
  );

  // World-space shear & orthogonal duplicatus sub-layer horizontal offset (strictly world-locked).
  let jetEast = uc.localEast.xyz * jetMid.z - uc.localNorth.xyz * jetMid.w;
  let jetOrtho = uc.localEast.xyz * jetMid.w + uc.localNorth.xyz * jetMid.z;
  let effPeriod = 1.0 / max(1e-6, shell.scale.x);
  let dupShiftM = effPeriod * select(0.29, 0.34, isIce);
  let dupShiftVec = jetOrtho * dupShiftM + jetEast * (dupShiftM * 0.42);
  let fallShearPerM = select(0.24, 1.42, isIce);

  let phaseVecMid = ucShellMercPhase(shell);
  let uvMid = ucShellMercUv(midSurfD, shell) + jetMid.xy;
  let uvMidP = ucShellPolarUv(midSurfD, shell) + jetMid.xy;
  let uvDetailMid = select(uvMid, uvMidP, midPoleW > 0.5);
  let footMid = (tMid * uc.mapScale.w * select(1.0, 1.35, isWaveKernel) * shellPxStride) / max(select(0.08, 0.045, isWaveKernel), midViewMu);
  let detUserMid = clamp(shell.morph.y, 0.0, 1.0);
  let detDistFade = 1.0 - smoothstep(105.0, 195.0, footMid);
  var farNoise = 0.50;
  if (maxMacroEnv < 0.995 || detDistFade < 0.999) {
    farNoise = ucShellFarEdgeNoise(mUvMid);
  }
  let needCurl = !isLowTier && !highOrbView && detDistFade > 0.005 && (detUserMid > 0.01 || maxMacroEnv < 0.995);
  var curlMid = vec4f(0.0, 0.0, 0.0, farNoise);
  if (needCurl) {
    curlMid = ucShellSampleCurlMid(uvDetailMid, shell.scale.x, shellH);
  }
  var detMid = vec2f(farNoise, 0.0);
  if (needCurl) {
    if (detUserMid > 0.01) {
      let d3 = ucShellDetail3D(uvDetailMid, shell.scale.x, shellH, footMid, curlMid, isIce);
      detMid = vec2f(mix(farNoise, d3.x, detDistFade), d3.y * detDistFade);
    } else if (maxMacroEnv < 0.995) {
      detMid = vec2f(mix(farNoise, curlMid.w, detDistFade), 0.50 * detDistFade);
    }
  }

  var reliefMid = -99.0;
  let rot45 = ucShellHasFlag(shell, UC_SHELL_FLAG_ROT45);
  let useSilk = kernel == UC_SHELL_KERNEL_ICE_VEIL && shell.macroCtrl.y > 0.01;
  if (kernel == UC_SHELL_KERNEL_SYNOPTIC_MIXED || useSilk) {
    let texDimsM = ucShellTexDimsX(shell.scale.w);
    let lodM = ucShellComputeLod(tMid, ucHighEffectiveInvPeriod(phaseVecMid, midPoleW), max(midViewMu, inBandMuFloor), texDimsM, select(0.95, 1.35, isWaveKernel) * shellPxStride);
    let loTex = ucShellSampleTex(shell.scale.w, ucShellMaybeRot45(uvMid, rot45), ucShellMaybeRot45(uvMidP, rot45), midPoleW, clamp(lodM + 2.1, 2.0, 7.2));
    if (kernel == UC_SHELL_KERNEL_SYNOPTIC_MIXED) {
      let loMix = loTex.r * synWeights.x + loTex.g * synWeights.y * 1.15 + loTex.b * synWeights.z * 0.65;
      reliefMid = clamp(loMix * 1.60 - 0.44, -1.0, 1.0);
    } else {
      let aLo = clamp((ucShellPickChannel(loTex, shell.vertical.w) - shell.macroCtrl.y) * 1.25, 0.0, 1.0);
      reliefMid = clamp(aLo * 1.55 - 0.55, -1.0, 1.0);
    }
  }

  // Decouple long lateral chord extinction from steep vertical integral:
  // steep views integrate vertical tau exactly (scale = 1.0), while long 16-46 km grazing chords damp thin-rim
  // accumulation so cloud silhouettes stay rounded, stratified, and soft instead of saturating into opaque white walls.
  let longChordT = smoothstep(3200.0, 18000.0, span);
  let horizExtScale = mix(
    1.0,
    select(select(0.28, 0.16, isWaveKernel), 0.22, isIce),
    lateralW * longChordT
  );
  let extBase = select(1.0, shell.veilCtrl.y, isIce) * horizExtScale;
  // Skip secondary duplicatus sub-layer on Low tier (cuts per-step shell fetches nearly in half at zero visible loss on 1/4-res!).
  let allowSubLayer = !highOrbView && !isLowTier;
  let allowShape3D = !isIce && !farCompact && shape3DW > 0.005;
  let invSteps = 1.0 / f32(stepCount);

  var trans = 1.0;
  var wDist = 0.0;
  var wAbove = 0.0;
  var wTau = 0.0;
  var wRel = 0.0;
  var wMacro = 0.0;
  var wDet = 0.0;
  var wLitDir = 0.0;
  var wLitAmb = 0.0;
  var wCov = 0.0;
  var wHydro = 0.0;
  var wSum = 0.0;
  var colTauAcc = 0.0;
  var hStepPrev = h0 + ucHeightDelta(dir * tEnter);

  for (var i = 0u; i < stepCount; i++) {
    let u0 = f32(i) * invSteps;
    let u1 = f32(i + 1u) * invSteps;
    let t0 = tEnter + span * pow(u0, chordPow);
    let t1 = tEnter + span * pow(u1, chordPow);
    let dt = max(1.0, t1 - t0);
    let t = t0 + 0.5 * dt;
    let p = dir * t;
    let dh = ucHeightDelta(p);
    let h = h0 + dh;
    let hStep0 = hStepPrev;
    let hStep1 = h0 + ucHeightDelta(dir * t1);
    hStepPrev = hStep1;
    let hLo = min(hStep0, hStep1);
    let hHi = max(hStep0, hStep1);
    let dhSpan = hHi - hLo;
    let up = ucUnitUpAt(p);
    let viewMu = abs(dot(up, dir));
    let surfBase = ucSurfaceDelta(p, dh);
    let poleW = ucPolarBlend(up);
    let mUvStep = ucShellEffectiveMacroUv(surfBase, shell, poleW);
    // Smooth step-Nyquist effective distance decoupled from integer stepCount switches (zero elevation-arc LOD jump!).
    // Keep true foreshortening viewMu when viewing distant cloud decks from far below/above to eliminate horizon shimmering.
    let effLodDist = max(t, smoothStepEst * 1.45);
    let effLodMu = max(viewMu, inBandMuFloor);

    var covStep = gMid.x;
    var hydroStep = gMid.y;
    var macroStep = vec4f(macroA.x, synWeights.x, synWeights.y, synWeights.z);
    if (perStepGlobal) {
      let gS = ucShellGlobalFetch(up, shell.geom.y, isIce);
      covStep = gS.x;
      hydroStep = gS.y;
      if (covStep <= 0.002) {
        continue;
      }
      // Global weather texture already localizes cloud regions per step -> reuse hoisted macroA instead of
      // re-running the 9-cell ISSR Voronoi lattice every step (saves ~1.4 ms on global-driven lateral views!).
      let covGate = smoothstep(0.002, 0.075, covStep);
      let driveFill = smoothstep(0.34, 0.76, covStep);
      let gEnv = mix(max(macroA.x, smoothstep(0.04, 0.42, covStep)), 1.0, driveFill) * covGate;
      if (gEnv <= 0.002) {
        continue;
      }
      macroStep = vec4f(gEnv, synWeights.x, synWeights.y, synWeights.z);
    } else if (splitFrac > 0.005) {
      // Zero-fetch linear interpolation between hoisted same-source chord endpoints [tA, tB].
      let uChord = clamp((t - tEnter) / span, 0.0, 1.0);
      let mixT = clamp((uChord - (0.5 - splitFrac)) / max(0.01, 2.0 * splitFrac), 0.0, 1.0);
      let envInterp = mix(macroA.x, macroB.x, mixT);
      if (envInterp <= 0.002) {
        continue;
      }
      macroStep.x = envInterp;
    }

    // Strictly world-locked analytic mesoscale deck undulation & duplicatus presence, band-limited on distant
    // horizon bands (t > 24 km) so sub-pixel vertical oscillation (+/-160 m across 1-2 skyShell rows) never flickers!
    let farUndulKeep = 1.0 - smoothstep(24000.0, 68000.0, t);
    let wA = sin(mUvStep.x * 12.5663706 + mUvStep.y * 6.2831853 + 0.7);
    let wB = cos(mUvStep.x * 6.2831853 - mUvStep.y * 18.8495559 + 2.1);
    let bankAltOff = (wA * 0.60 + wB * 0.40) * select(select(160.0, 95.0, isWaveKernel), 195.0, isIce) * farUndulKeep;
    let dupSig = 0.5 + 0.5 * sin(mUvStep.x * 25.1327412 + mUvStep.y * 18.8495559 - 1.35);
    let dupRaw = select(0.0, mix(0.45, smoothstep(0.16, 0.78, dupSig), farUndulKeep) * dupFamilyAmp, allowSubLayer);
    let dupPresence = dupRaw * smoothstep(0.002, 0.14, dupRaw);

    // Vertically staggered multi-deck geometry with genuine clear-sky separation when viewed laterally:
    //   - CM: primary sculpted deck at shellH - 250 m + upper duplicatus deck at shellH + 340 m (~590 m separation)
    //   - CM wave: primary at shellH - 120 m + subtle upper wave deck at shellH + 225 m (stays well inside +-680 m!)
    //   - CH: upper generating head + sheared virga at shellH + 300 m + lower duplicatus cirrus at shellH - 460 m (~760 m separation)
    let hMain0 = shellH + select(select(-250.0, -120.0, isWaveKernel), 300.0, isIce) + bankAltOff;
    let hSub0 = shellH + select(select(340.0, 225.0, isWaveKernel), -460.0, isIce) - bankAltOff * 0.42;

    // Exact interval overlap test against [hLo, hHi] (guaranteed never to skip any cloud core between steps!).
    let nearMain = select(
      (hHi > hMain0 - 240.0) && (hLo < hMain0 + 510.0),
      (hHi > hMain0 - 680.0) && (hLo < hMain0 + 340.0),
      isIce
    );
    let nearSub = dupPresence > 0.0005 && (hHi > hSub0 - select(select(190.0, 140.0, isWaveKernel), 240.0, isIce)) && (hLo < hSub0 + select(select(295.0, 190.0, isWaveKernel), 260.0, isIce));
    if (!nearMain && !nearSub) {
      continue;
    }

    // 3D Perlin-Worley side/crown volumetric sculpting for lateral CM decks only (0 cost on steep views & CH ice!).
    var cmShape3D = 0.58;
    if (allowShape3D) {
      let s3Lod = clamp(log2(max(1.0, smoothStepEst * 0.0075)), 0.0, 2.6);
      let s3Coord = uc.shapePhase.xyz + p * (uc.shapePhase.w * 0.58) + vec3f(0.17, 0.31, 0.0);
      cmShape3D = mzRemap(textureSampleLevel(ucShapeTex, ucRepeatLinear, s3Coord, s3Lod).r, 0.46, 0.90);
    }

    var stepTau = 0.0;
    var stepRel = 0.0;
    var stepDet = 0.5;
    var stepMacro = macroStep.x;
    var stepLocalZ = 0.5;
    var stepSampleTau = 0.0;

    if (nearMain) {
      let fallM = max(0.0, hMain0 - h);
      let surfMain = surfBase + jetEast * (fallM * fallShearPerM);
      let samp = ucShellEvalDensity(
        shell, surfMain, up, h, effLodDist, effLodMu, isLowTier, allowMicroStep, true,
        jetMid, macroStep, curlMid, needCurl, detMid, true, reliefMid, covStep, hydroStep
      );
      var tauEff = samp.tau;
      if (isWaveKernel) {
        if (macroStep.x < 0.995) {
          tauEff = ucHighApplyPatchEnvelope3D(tauEff, macroStep.x, shell.optics.x * shell.optics.w * 0.65, samp.det);
        }
        // Soft-cap wave peak tau on grazing lateral views so dense Beer-Lambert crests stay cloud-soft instead of flat white slabs.
        tauEff = mix(tauEff, min(tauEff, 1.15), lateralW * longChordT);
      }
      if (tauEff > 0.0004) {
        let thickFill = smoothstep(0.02, 0.54, tauEff);
        var prof = 0.0;
        var localZ = 0.5;
        if (isIce) {
          // Exact analytical CDF integration over [hLo, hHi]: generating head on top (u=0.67) + sheared downward virga.
          let botHalf = mix(220.0, 560.0, thickFill);
          let topHalf = mix(105.0, 235.0, thickFill);
          let spanZ = max(100.0, botHalf + topHalf);
          let hBot = hMain0 + samp.muOff * 85.0 - botHalf;
          let duRaw = dhSpan / spanZ;
          if (duRaw > 1e-4) {
            let uLo = clamp((hLo - hBot) / spanZ, 0.0, 1.0);
            let uHi = clamp((hHi - hBot) / spanZ, 0.0, 1.0);
            if (uHi > uLo) {
              prof = (ucCdfIce(uHi) - ucCdfIce(uLo)) / dhSpan;
              localZ = 0.5 * (uLo + uHi);
            }
          } else {
            let uMid = (h - hBot) / spanZ;
            if (uMid > 0.0 && uMid < 1.0) {
              prof = ucPdfIce(uMid) / spanZ;
              localZ = uMid;
            }
          }
        } else {
          // Exact analytical CDF integration for CM: flat condensation base + billowing 3D domed crown.
          let botHalf = mix(select(72.0, 48.0, isWaveKernel), select(145.0, 92.0, isWaveKernel), thickFill);
          let domeAmp = 0.86 + 0.30 * max(0.0, samp.muOff);
          let shapeCrown = mix(1.0, mix(0.66, 1.36, cmShape3D), shape3DW);
          let topHalf = mix(select(110.0, 68.0, isWaveKernel), select(275.0, 150.0, isWaveKernel), thickFill) * domeAmp * shapeCrown;
          let spanZ = max(90.0, botHalf + topHalf);
          let hBot = hMain0 + samp.muOff * 60.0 - botHalf;
          let duRaw = dhSpan / spanZ;
          var avgPdf = 0.0;
          if (duRaw > 1e-4) {
            let uLo = clamp((hLo - hBot) / spanZ, 0.0, 1.0);
            let uHi = clamp((hHi - hBot) / spanZ, 0.0, 1.0);
            if (uHi > uLo) {
              avgPdf = (ucCdfMid(uHi) - ucCdfMid(uLo)) / duRaw;
              localZ = 0.5 * (uLo + uHi);
            }
          } else {
            let uMid = (h - hBot) / spanZ;
            if (uMid > 0.0 && uMid < 1.0) {
              avgPdf = ucPdfMid(uMid);
              localZ = uMid;
            }
          }
          if (avgPdf > 1e-6) {
            if (allowShape3D) {
              // Carve 3D side/crown billow lobes strictly on lateral views (zero impact on steep upward/nadir mass!).
              let rimNorm = clamp(avgPdf * 0.62, 0.0, 1.0);
              avgPdf = max(0.0, avgPdf - (1.0 - cmShape3D) * 0.58 * shape3DW * (1.0 - rimNorm * 0.55));
            }
            prof = avgPdf / spanZ;
          }
        }
        if (prof > 1e-7) {
          let mainShare = mix(1.0, 0.76, dupPresence);
          let tM = tauEff * mainShare * prof * dt * extBase;
          stepTau += tM;
          stepSampleTau += tauEff * mainShare;
          stepRel = samp.muOff;
          stepDet = samp.det;
          stepMacro = samp.macroEnv;
          stepLocalZ = localZ;
        }
      }
    }

    if (nearSub) {
      let fallSub = max(0.0, hSub0 - h);
      let surfSub = surfBase + dupShiftVec + jetEast * (fallSub * fallShearPerM * 0.65);
      // Fast duplicatus sub-layer lookup (reuses hoisted jet/curl, skips high-cost micro octave).
      let sampS = ucShellEvalDensity(
        shell, surfSub, up, h, effLodDist, effLodMu, true, false, true,
        jetMid, macroStep, curlMid, false, vec2f(0.5, 0.0), false, -99.0, covStep, hydroStep
      );
      var tauSubEff = sampS.tau;
      if (isWaveKernel) {
        if (macroStep.x < 0.995) {
          tauSubEff = ucHighApplyPatchEnvelope3D(tauSubEff, macroStep.x, shell.optics.x * shell.optics.w * 0.65, 0.5);
        }
        tauSubEff = mix(tauSubEff, min(tauSubEff, 0.95), lateralW * longChordT);
      }
      if (tauSubEff > 0.0005) {
        let thickSub = smoothstep(0.02, 0.50, tauSubEff);
        let botS = mix(select(55.0, 38.0, isWaveKernel), select(112.0, 72.0, isWaveKernel), thickSub) * select(1.0, 1.55, isIce);
        let topS = mix(select(85.0, 56.0, isWaveKernel), select(185.0, 112.0, isWaveKernel), thickSub) * select(mix(1.0, mix(0.74, 1.28, cmShape3D), shape3DW), 1.05, isIce);
        let spanS = max(80.0, botS + topS);
        let hBotS = hSub0 + sampS.muOff * 50.0 - botS;
        let duRawS = dhSpan / spanS;
        var avgPdfS = 0.0;
        var localZs = 0.5;
        if (duRawS > 1e-4) {
          let uLoS = clamp((hLo - hBotS) / spanS, 0.0, 1.0);
          let uHiS = clamp((hHi - hBotS) / spanS, 0.0, 1.0);
          if (uHiS > uLoS) {
            avgPdfS = (ucCdfSub(uHiS) - ucCdfSub(uLoS)) / duRawS;
            localZs = 0.5 * (uLoS + uHiS);
          }
        } else {
          let uMidS = (h - hBotS) / spanS;
          if (uMidS > 0.0 && uMidS < 1.0) {
            avgPdfS = ucPdfSub(uMidS);
            localZs = uMidS;
          }
        }
        if (avgPdfS > 1e-6) {
          if (allowShape3D) {
            let rimNormS = clamp(avgPdfS * 0.65, 0.0, 1.0);
            avgPdfS = max(0.0, avgPdfS - (1.0 - cmShape3D) * 0.45 * shape3DW * (1.0 - rimNormS * 0.55));
          }
          let profS = avgPdfS / spanS;
          let subShare = select(0.68, 0.52, isIce) * dupPresence;
          let tS = tauSubEff * subShare * profS * dt * extBase;
          if (tS > 1e-6) {
            let subZ = clamp(localZs + select(0.18, -0.14, isIce), 0.0, 1.0);
            let totalT = stepTau + tS;
            let sw = tS / max(1e-6, totalT);
            stepRel = mix(stepRel, sampS.muOff, sw);
            stepLocalZ = mix(stepLocalZ, subZ, sw);
            stepSampleTau += tauSubEff * subShare;
            stepTau = totalT;
          }
        }
      }
    }

    // Smooth near-camera immersion fade + far-chord taper; apply bandEdgeFade only on lateral chords so steep
    // telescoping CDF integrals stay 100% mass-conserving even across peak bankAltOff undulations!
    let nearFade = select(1.0, smoothstep(select(90.0, 260.0, isWaveKernel), select(720.0, 1450.0, isWaveKernel), t), insideBand);
    let chordEndFade = 1.0 - smoothstep(maxSpan * 0.68, maxSpan, t - tEnter);
    let bandEdgeFade = mix(1.0, 1.0 - smoothstep(halfThick * 0.74, halfThick, abs(h - shellH)), lateralW);
    stepTau *= nearFade * chordEndFade * bandEdgeFade;
    if (stepTau <= 0.0003) {
      continue;
    }

    let stepT = exp(-stepTau);
    let wt = trans * (1.0 - stepT);
    // Volumetric top-to-bottom 3D shading weights (zero extra texture fetches):
    // sunlit bright crowns & upper duplicatus sub-layers vs cool-shaded undersides and deep cloud interiors.
    let relBandH = clamp((h - (shellH - halfThick)) / max(200.0, 2.0 * halfThick), 0.0, 1.0);
    let litHeight = mix(stepLocalZ, relBandH, 0.30);
    let crownLit = clamp(litHeight + stepRel * 0.16, 0.0, 1.0);
    let selfAtten = exp(-colTauAcc * select(0.58, 0.22, isIce));
    let dirScaleStep = mix(select(0.32, 0.72, isIce), select(1.28, 1.14, isIce), smoothstep(0.06, 0.86, crownLit)) * mix(select(0.62, 0.80, isIce), 1.0, selfAtten);
    let ambScaleStep = mix(select(0.76, 0.86, isIce), select(1.12, 1.08, isIce), smoothstep(0.08, 0.85, crownLit));
    let aboveStep = clamp(1.0 - litHeight, 0.06, 0.94);

    wDist += wt * t;
    wAbove += wt * aboveStep;
    wTau += wt * stepSampleTau;
    wRel += wt * stepRel;
    wMacro += wt * stepMacro;
    wDet += wt * stepDet;
    wLitDir += wt * dirScaleStep;
    wLitAmb += wt * ambScaleStep;
    wCov += wt * covStep;
    wHydro += wt * hydroStep;
    wSum += wt;
    colTauAcc += stepTau;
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
  let fadeR = ucShellFarFadeRange(h0, shellH);
  let linFade = 1.0 - smoothstep(fadeR.x, fadeR.y, repDist);
  var alpha = (1.0 - trans) * linFade * sqrt(linFade);
  if (isIce) {
    alpha *= smoothstep(0.0, 0.008, alpha);
    if (alpha <= 0.000005) {
      return emptyReq;
    }
  } else if (alpha <= 0.001) {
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
  // Release full top-to-bottom 3D light/shadow sculpting on lateral views while keeping steep ground/nadir exposure calibrated.
  let litReliefW = smoothstep(0.06, 0.72, lateralW);
  let outLitDir = mix(1.0, wLitDir * invW, litReliefW);
  let outLitAmb = mix(1.0, wLitAmb * invW, litReliefW);
  return UcShellShadeRequest(
    true, repSurfD, repUp, repDist, h0 + repDh, abs(dot(repUp, dir)),
    wTau * invW, wRel * invW, wMacro * invW, wAbove * invW, wDet * invW, repUv, curlMid, alpha,
    wCov * invW, wHydro * invW, macroRep, jetMid, outLitDir, outLitAmb
  );
}

fn ucShellEvalBandSegment(
  shell: UcCloudShell,
  uv: vec2f,
  dir: vec3f,
  segEnter: f32,
  segExit: f32,
  isLowTier: bool,
  camAbove: bool,
  skyL: vec3f
) -> UcShellHit {
  let empty = UcShellHit(vec3f(0.0), 0.0, -1.0);
  let orbFade = ucHighOrbitalFade();
  let shellH = shell.geom.x;
  let fadeR = ucShellFarFadeRange(uc.cameraUp.w, shellH);
  if (orbFade <= 0.002 || segExit <= segEnter || segEnter >= fadeR.y) {
    return empty;
  }
  let isIce = ucShellHasFlag(shell, UC_SHELL_FLAG_ICE_PHASE);
  let kernel = i32(shell.geom.w + 0.5);

  // Preserve classic high-elevation backlit silver-slit wave shading for `altocumulusUndulatus` when looking steeply up,
  // smoothly cross-fading into the thick 1.16 km volumetric wave band across viewMu in [0.16, 0.40] (zero hard seam!).
  var backlitHit = empty;
  var backlitW = 0.0;
  if (kernel == UC_SHELL_KERNEL_BACKLIT_WAVE && !camAbove) {
    let midT = 0.5 * (segEnter + min(segExit, fadeR.y));
    let pMid = dir * midT;
    let upMid = ucUnitUpAt(pMid);
    let muMid = abs(dot(upMid, dir));
    let insideWave = abs(uc.cameraUp.w - shellH) <= ucShellBandHalfThickM(shell) + 180.0;
    backlitW = select(smoothstep(0.14, 0.30, muMid), 0.0, insideWave);
    if (backlitW > 0.005) {
      let rootsC = ucSphereRoots(dir, shellH);
      let hitDist = rootsC.y;
      if (hitDist > 0.0 && hitDist < fadeR.y) {
        let linFade = 1.0 - smoothstep(fadeR.x, fadeR.y, hitDist);
        let horizFade = linFade * sqrt(linFade);
        if (horizFade > 0.002) {
          let p = dir * hitDist;
          let up = ucUnitUpAt(p);
          let viewMu = abs(dot(up, dir));
          let surfD = ucSurfaceDelta(p, shellH - uc.cameraUp.w);
          let poleW = ucPolarBlend(up);
          let uvRef = select(ucShellMercUv(surfD, shell), ucShellPolarUv(surfD, shell), poleW > 0.5);
          let gS = ucShellGlobalFetch(up, shell.geom.y, false);
          if (gS.x > 0.002) {
            let mUvS = ucShellEffectiveMacroUv(surfD, shell, poleW);
            let macroS = ucShellEvalMacroState(shell, mUvS, up, length(surfD), hitDist, gS.x);
            if (macroS.x > 0.002) {
              let jetS = ucShellEvalJet(shell, mUvS);
              var curlS = vec4f(0.0, 0.0, 0.0, 0.5);
              if (!isLowTier) {
                curlS = ucShellSampleCurlMid(uvRef + jetS.xy, shell.scale.x, shellH);
              }
              let uSamp = ucShellEvalDensity(
                shell, surfD, up, shellH, hitDist, viewMu, isLowTier, true, true, jetS, macroS, curlS, !isLowTier, vec2f(0.5, 0.0), false, -99.0, gS.x, gS.y
              );
              if (uSamp.tau > 0.0005) {
                let env = clamp(uSamp.macroEnv, 0.0, 1.0);
                let ribNorm = clamp(uSamp.tau / max(0.12, shell.optics.x * shell.optics.w * 0.38), 0.0, 1.0);
                let edgeZone = pow(env, 0.72) * (1.0 - env) * 3.45;
                let softPatch = smoothstep(0.05, 0.94, clamp(env + (uSamp.det - 0.48) * 0.56 * edgeZone + (ribNorm - 0.36) * 0.44 * edgeZone, 0.0, 1.0));
                let tauFadeHi = mix(0.085, 0.018, smoothstep(0.60, 1.0, env));
                let sheetAlpha = pow(softPatch, 1.32) * smoothstep(0.0, tauFadeHi, uSamp.tau) * horizFade;
                if (sheetAlpha > 0.001) {
                  let rimSoften = 1.0 - smoothstep(0.18, 0.86, softPatch);
                  let tauWave = uSamp.tau * mix(1.0, 0.48, rimSoften) * min(1.0 / sqrt(viewMu * viewMu + 0.014), 4.6) * 2.30;
                  var waveCrossT = vec2f(1.0);
                  if (!isLowTier) {
                    waveCrossT = ucShellCrossLayerTrans(p, shellH, up, false);
                  }
                  let waveL = ucShellShadeBacklitWave(shell, up, dir, shellH, tauWave, hitDist, viewMu, waveCrossT);
                  backlitHit = UcShellHit(ucShellApplyAerial(uv, dir, hitDist, waveL * sheetAlpha, sheetAlpha, skyL), sheetAlpha, hitDist);
                }
              }
            }
          }
        }
      }
      if (backlitW >= 0.995) {
        return backlitHit;
      }
    }
  }

  let req = ucShellMarchVolumeSegment(shell, uv, dir, segEnter, segExit, fadeR.y, isLowTier, camAbove);
  var volHit = empty;
  if (req.valid) {
    var crossT = vec2f(1.0);
    if (!isLowTier) {
      crossT = ucShellCrossLayerTrans(dir * req.hitDist, req.hAltM, req.up, isIce);
    }
    let scatterL = ucShellShade(shell, req, dir, isLowTier, camAbove, crossT);
    volHit = UcShellHit(ucShellApplyAerial(uv, dir, req.hitDist, scatterL * req.alpha, req.alpha, skyL), req.alpha, req.hitDist);
  }
  if (backlitW > 0.005) {
    let blendDist = select(volHit.dist, backlitHit.dist, backlitHit.dist > 0.0 && (volHit.dist < 0.0 || backlitW > 0.5));
    return UcShellHit(mix(volHit.rad, backlitHit.rad, backlitW), mix(volHit.alpha, backlitHit.alpha, backlitW), blendDist);
  }
  return volHit;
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
  let halfThick = ucShellBandHalfThickM(shell);
  let botH = max(400.0, shellH - halfThick);
  let topH = shellH + halfThick;
  let camH = uc.cameraUp.w;
  let maxDist = select(2000000.0, groundT, hitsGround);
  if (lowFullyOpaque && camH < botH) {
    return UcShellPair(empty, empty);
  }

  // Exact bounding-shell spherical interval intersection [botH, topH]:
  // captures grazing cloud crowns above shellH as well as multi-km lateral chords and seamless in-band flythrough!
  let botR = ucSphereRoots(dir, botH);
  let topR = ucSphereRoots(dir, topH);
  var seg0 = vec2f(-1.0, -1.0);
  var seg1 = vec2f(-1.0, -1.0);
  var above0 = false;
  var above1 = false;
  var segCount = 0u;

  if (camH < botH) {
    if (botR.y > 0.0 && topR.y > botR.y && botR.y < maxDist) {
      seg0 = vec2f(botR.y, min(topR.y, maxDist));
      above0 = false;
      segCount = 1u;
    }
  } else if (camH <= topH) {
    let hitsBot = botR.x > 0.0;
    let firstExit = select(topR.y, botR.x, hitsBot);
    if (firstExit > 1.0) {
      seg0 = vec2f(0.0, min(firstExit, maxDist));
      above0 = camH > shellH;
      segCount = 1u;
    }
    if (hitsBot && !hitsGround && !lowFullyOpaque && botR.y > botR.x + 120.0 && topR.y > botR.y && botR.y < maxDist) {
      seg1 = vec2f(botR.y, min(topR.y, maxDist));
      above1 = false;
      segCount = 2u;
    }
  } else {
    if (topR.x > 0.0 && topR.x < maxDist) {
      let hitsBot = botR.x > topR.x;
      let firstExit = select(topR.y, botR.x, hitsBot);
      if (firstExit > topR.x + 1.0) {
        seg0 = vec2f(topR.x, min(firstExit, maxDist));
        above0 = true;
        segCount = 1u;
      }
      if (hitsBot && !hitsGround && !lowFullyOpaque && camH <= 22000.0 && botR.y > botR.x + 120.0 && topR.y > botR.y && botR.y < maxDist) {
        seg1 = vec2f(botR.y, min(topR.y, maxDist));
        above1 = false;
        segCount = 2u;
      }
    }
  }

  var out0 = empty;
  var out1 = empty;
  if (segCount >= 1u) {
    out0 = ucShellEvalBandSegment(shell, uv, dir, seg0.x, seg0.y, isLowTier, above0, skyL);
  }
  if (segCount >= 2u && out0.alpha < 0.96) {
    out1 = ucShellEvalBandSegment(shell, uv, dir, seg1.x, seg1.y, isLowTier, above1, skyL);
  }
  return UcShellPair(out0, out1);
}

fn ucShellBlendOver(bg: vec3f, hit: UcShellHit) -> vec3f {
  if (hit.alpha <= 0.000005 || hit.dist < 0.0) {
    return bg;
  }
  return hit.rad + bg * (1.0 - hit.alpha);
}
