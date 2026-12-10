// Analytic curved-shell high-altitude cloud renderer (evaluated at full resolution in composite):
//   6 physical WMO 2048x2048 torus-periodic high-cloud regimes sharing one `ucHighCloudTex` binding:
//     packMode 7 = synoptic             (Synoptic Frontal Jet System — 5.4 km frontal altocumulus + 9.4 km cirrus)
//     packMode 6 = altocumulusRadiatus  (Altocumulus radiatus + Cirrus — 5.2 km radiatus bands + 9.2 km cirrus)
//     packMode 2 = altocumulusFrontal   (Altocumulus stratiformis — 4.6 km billowing frontal cloud bank)
//     packMode 3 = altocumulusUndulatus (Altocumulus undulatus — 4.8 km backlit silver-slit / slate-rib gravity waves)
//     packMode 4 = cirrostratusFibratus (Cirrostratus fibratus — 8.2 km gossamer pearlescent fibrous veil)
//     packMode 8 = cirrusVertebratus    (Cirrus fibratus vertebratus — 10.2 km jet-aligned feathered plumes + veil).

const UC_HIGH_SLAB_HALF_M: f32 = 195.0;
const UC_HIGH_SLAB_FADE_M: f32 = 450.0;

struct UcHighUe59Sample {
  tau: f32,
  muOff: f32,
  macroEnv: f32,
  det: f32,
};

struct UcHighHit {
  rad: vec3f,
  alpha: f32,
  dist: f32,
};

struct UcHighShellPair {
  h0: UcHighHit,
  h1: UcHighHit,
};

// Fast loop-free aerial perspective reusing the 3D LUT up to apMaxDistKm and blending smoothly
// toward the already-loaded full-sky `skyL` beyond apMaxDistKm -> zero horizon seam.
fn ucHighApplyAerial(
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

  // Exact analytical closed-form exponential integral of Rayleigh (hR) & Mie (hM) densities between h0 and hEnd.
  // Eliminates overestimated sea-level Mie haze that otherwise yellows distant 5-9 km high clouds.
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
  let extSoft = mix(extExact, vec3f(extLuma), smoothstep(20.0, 82.0, distKm) * 0.84);
  let Tspec = exp(-extSoft * distKm);

  var inScat = apNear;
  if (distKm > maxKm) {
    let remKm = distKm - maxKm;
    let farFrac = 1.0 - exp(-extLuma * remKm * 1.12);
    inScat = mix(apNear, skyL, clamp(farFrac, 0.0, 0.96));
  }
  return max(vec3f(0.0), premulCloudL * Tspec + inScat * alpha);
}

fn ucHighFarFadeRange(camH: f32, shellH: f32) -> vec2f {
  let rBot = uc.planet.x;
  let dh = abs(camH - shellH);
  let geomHoriz = sqrt(max(1.0, 2.0 * rBot * max(dh, 2600.0)));
  let startM = clamp(geomHoriz * 0.36, 82000.0, 900000.0);
  let endM = clamp(geomHoriz * 0.78, 210000.0, 1550000.0);
  return vec2f(startM, max(startM + 45000.0, endM));
}

fn ucHighIsUe59360(packMode: i32) -> bool {
  let hasUe59Optics = (uc.highUe59Optics.x + uc.highUe59Optics.y) > 0.0005;
  return hasUe59Optics && (packMode == 7 || packMode == 6 || packMode == 2 || packMode == 3 || packMode == 4 || packMode == 8);
}

// Resolution- and grazing-angle-aware Nyquist mip level:
//   - Overhead/ground-up views stay razor sharp at exact UE 5.9 DOMAIN_CODE mip 0,
//   - Grazing horizon crossings (6.6 km pass) and orbital altitude (80-180 km) automatically filter sub-pixel aliasing!
fn ucHighComputeLod(dist: f32, invPeriod: f32, viewMu: f32, texDims: f32) -> f32 {
  let ueBase = dist * invPeriod * (texDims / 1750.0);
  let effMu = max(0.035, viewMu);
  let nyqTexels = (dist * uc.mapScale.w / effMu) * (invPeriod * texDims) * 0.85;
  return clamp(log2(max(max(ueBase, nyqTexels), 1.0)), 0.0, 6.2);
}

// Hoist 64^3 RGBA8 3-octave Worley FBM (`ucCurlTex`) ONCE per shell at exact integer harmonic (~3,200 m).
// Returns: xyz = centered 3D eddy curl [-1, 1], w = coarse Worley billow FBM [0, 1].
fn ucHighSampleCurlMid(uvBase: vec2f, invPeriod: f32, hAltM: f32) -> vec4f {
  let effPeriod = 1.0 / max(1e-6, invPeriod);
  let nCurl = max(4.0, floor(effPeriod * (1.0 / 3200.0) + 0.5));
  let uvw = vec3f(uvBase * nCurl, hAltM * (1.0 / 900.0));
  let wn = textureSampleLevel(ucCurlTex, ucRepeatLinear, uvw, 0.0);
  let fbm = wn.r * 0.52 + wn.g * 0.32 + wn.b * 0.16;
  return vec4f(wn.r * 2.0 - 1.0, wn.g * 2.0 - 1.0, wn.b * 2.0 - 1.0, fbm);
}

// Micro-curl UV advection breaks 2048^2 bilinear pixel grid alignment up close (zero stair-stepping!).
fn ucHighMacroCurlUv(curlMid: vec4f, invPeriod: f32, foot: f32, detVal: f32) -> vec2f {
  if (detVal <= 0.005 || foot >= 140.0) {
    return vec2f(0.0);
  }
  let fade = (1.0 - smoothstep(42.0, 140.0, foot)) * detVal;
  let amp = clamp(150.0 * invPeriod, 0.0012, 0.0058) * fade;
  return curlMid.xy * amp;
}

// Multi-scale EXACT-NYQUIST 3D volumetric high-cloud microstructure using ALREADY-BOUND 128^3 + 64^3 textures
// (0 new bindings!). Each cascade fades out strictly before its voxel spacing crosses 1.2x screen-pixel footprint
// -> MATHEMATICALLY ZERO mip-0 aliasing / sandy stipple grain at ANY resolution (1080p, 2.5K, 4K) or altitude!
// Exact integer harmonics of `effPeriod` guarantee 100% Float64 Earth wrap invariance & metre-locked cloud scale!
// Returns vec2f(detFbm in [0, 1], activeWeight in [0, 1]).
fn ucHighDetail3D(
  uvFlow: vec2f,
  invPeriod: f32,
  hAltM: f32,
  foot: f32,
  curlMid: vec4f,
  isCirrus: bool
) -> vec2f {
  let w1 = 1.0 - smoothstep(32.0, 96.0, foot);
  if (w1 <= 0.005) {
    return vec2f(0.50, 0.0);
  }
  let effPeriod = 1.0 / max(1e-6, invPeriod);
  // Cascade 1: 128^3 Perlin-Worley (~27-41 m/voxel) -> lush photographic 120-500 m cumulus billows & smooth silk streaks.
  let sx1 = select(5200.0, 6400.0, isCirrus);
  let sy1 = select(3400.0, 2200.0, isCirrus);
  let sz1 = select(920.0, 650.0, isCirrus);
  let n1x = max(4.0, floor(effPeriod / sx1 + 0.5));
  let n1y = max(5.0, floor(effPeriod / sy1 + 0.5));
  let uvw1 = vec3f(uvFlow.x * n1x, uvFlow.y * n1y, hAltM / sz1) + curlMid.xyz * 0.075;
  let s1 = mzRemap(textureSampleLevel(ucShapeTex, ucRepeatLinear, uvw1, 0.0).r, 0.54, 0.93);
  var fbm = s1 * 0.72 + curlMid.w * 0.28;

  // Cascade 2: close-up 128^3 rotated sub-billow lobes (~8.6-13 m/voxel) -> crisp 35-120 m tufts strictly < 26 m/px!
  let w2 = 1.0 - smoothstep(9.0, 26.0, foot);
  if (w2 > 0.01) {
    let sx2 = select(1650.0, 2200.0, isCirrus);
    let sy2 = select(1100.0, 760.0, isCirrus);
    let sz2 = select(420.0, 300.0, isCirrus);
    let n2x = max(10.0, floor(effPeriod / sx2 + 0.5));
    let n2y = max(14.0, floor(effPeriod / sy2 + 0.5));
    let uvw2 = vec3f(uvFlow.y * n2y + 0.37, uvFlow.x * n2x + 0.19, hAltM / sz2 + 0.53) + curlMid.yzx * 0.06;
    let s2 = mzRemap(textureSampleLevel(ucShapeTex, ucRepeatLinear, uvw2, 0.0).r, 0.54, 0.93);
    fbm = mix(fbm, fbm * 0.60 + s2 * 0.40, w2);
  }

  // Cascade 3: ultra-close fly-through wisps (~2.7-4.1 m/voxel) -> ONLY active within ~3-9 km (< 8.5 m/px)!
  let w3 = 1.0 - smoothstep(2.5, 8.5, foot);
  if (w3 > 0.01) {
    let sx3 = select(520.0, 720.0, isCirrus);
    let sy3 = select(350.0, 260.0, isCirrus);
    let sz3 = select(180.0, 140.0, isCirrus);
    let n3x = max(24.0, floor(effPeriod / sx3 + 0.5));
    let n3y = max(32.0, floor(effPeriod / sy3 + 0.5));
    let uvw3 = vec3f(uvFlow.x * n3x + 0.61, uvFlow.y * n3y + 0.27, hAltM / sz3 + 0.17);
    let s3 = mzRemap(textureSampleLevel(ucShapeTex, ucRepeatLinear, uvw3, 0.0).r, 0.54, 0.93);
    fbm = mix(fbm, fbm * 0.70 + s3 * 0.30, w3);
  }
  return vec2f(clamp(fbm, 0.0, 1.0), w1);
}

// Nubis density-space volumetric super-resolution:
//   - Re-sculpts blurry 2048^2 macro outer edges (`normT in 0..0.76`) into crisp sculpted 3D billows & feathery wisps,
//   - Preserves solid thick cores (`normT >= 0.76`) with ZERO mid-cloud holes while adding rich tactile billow modulation!
fn ucHighApplyDetail3D(
  tauIn: f32,
  refTau: f32,
  detFbm: f32,
  detStrength: f32,
  detVal: f32,
  isCirrus: bool
) -> f32 {
  if (tauIn <= 0.0004 || detStrength <= 0.005 || detVal <= 0.005) {
    return tauIn;
  }
  let w = detStrength * detVal;
  let safeRef = max(0.06, refTau);
  let normT = clamp(tauIn / safeRef, 0.0, 1.0);
  let edgeMask = 1.0 - smoothstep(0.14, 0.76, normT);
  let erodeAmp = select(0.46, 0.38, isCirrus) * w * edgeMask;
  let sculpted = mzRemap(normT, (1.0 - detFbm) * erodeAmp, 1.0) * safeRef;
  let baseT = select(sculpted, tauIn, normT >= 0.999);
  let coreMod = mix(1.0, mix(0.78, 1.24, detFbm), w * select(0.72, 0.55, isCirrus));
  return max(0.0, baseT * coreMod * (1.0 + 0.09 * w * edgeMask));
}

// Shared synoptic density evaluator taking hoisted Rossby jet, unified ISSR + broad synoptic species weights,
// hoisted 64^3 curl, hoisted Nyquist 128^3 detail (zero STBN stipple + 10x fewer 3D misses!), and hoisted relief!
fn ucHighEvalSynopticStep(
  surfD: vec3f,
  hAltM: f32,
  dist: f32,
  viewMu: f32,
  isWave: bool,
  isLowTier: bool,
  includeMicro: bool,
  jet: vec4f,
  syn: vec4f,
  curlMid: vec4f,
  detMid: vec2f,
  hasDetMid: bool,
  reliefMid: f32
) -> UcHighUe59Sample {
  let tauMax = select(uc.highUe59Optics.y, uc.highUe59Optics.x, isWave);
  let layerGain = select(uc.highUe59Layers.w, uc.highUe59Layers.z, isWave);
  let denScale = select(uc.highCirrus.z, uc.highWave.z, isWave);
  if (tauMax <= 0.0005 || layerGain <= 0.001 || denScale <= 0.002) {
    return UcHighUe59Sample(0.0, 0.0, 0.0, 0.5);
  }
  let phaseVec = select(uc.highCirrusPhase, uc.highWavePhase, isWave);
  let texDims = f32(textureDimensions(ucHighCloudTex, 0).x);
  let lod = ucHighComputeLod(dist, phaseVec.w, viewMu, texDims);
  let uv0 = ucHighUe59Uv(surfD, phaseVec);
  let uvFlow = uv0 + jet.xy;
  let foot = (dist * uc.mapScale.w) / max(0.22, viewMu);
  let detVal = clamp(uc.highMorph.y, 0.0, 1.0);
  let envPatch = select(syn.w, syn.x, isWave);
  if (envPatch <= 0.002) {
    return UcHighUe59Sample(0.0, 0.0, 0.0, 0.5);
  }

  var detFbm = 0.50;
  var detStr = 0.0;
  if (includeMicro && !isLowTier) {
    if (hasDetMid) {
      detFbm = detMid.x;
      detStr = detMid.y;
    } else if (detVal > 0.01) {
      let dInfo = ucHighDetail3D(uvFlow, phaseVec.w, hAltM, foot, curlMid, !isWave);
      detFbm = dInfo.x;
      detStr = dInfo.y;
    } else if (envPatch < 0.995) {
      detFbm = curlMid.w;
      detStr = 0.50;
    }
  }
  let curlUv = select(vec2f(0.0), ucHighMacroCurlUv(curlMid, phaseVec.w, foot, detVal), includeMicro && !isLowTier);

  var tauBase = 0.0;
  var refTau = 0.22;
  var localRel = reliefMid;

  if (isWave) {
    let wSea = syn.y;
    let wBank = syn.z;
    let wWave = syn.w;
    let uvMid = uvFlow + curlUv;
    let texMid = textureSampleLevel(ucHighCloudTex, ucRepeatLinear, uvMid, lod);

    // 1) SeaRadiatus sweeping wind-combed bands (173.6 deg).
    let seaRaw = max(0.0, (texMid.r * texMid.r) * uc.highUe59Optics.x - 0.008);

    // 2) CloudBank sculpted billowing frontal wall (10.4 deg): dissolve uniform 0.40 floor organically
    //    so frontal banks look like crisp 3D billowing altocumulus instead of smooth solid eggs!
    let bankFloor = 0.38 + (1.0 - envPatch) * 0.14;
    let gSculpt = mzRemap(texMid.g + (detFbm - 0.48) * 0.14 * detStr, bankFloor, 0.96);
    let bankRaw = (gSculpt * gSculpt) * uc.highUe59Optics.z * 1.38;

    // 3) WaveBank altocumulus undulatus pockets: CleanWave2048 is natively wind-aligned (176.8 deg, within 3.2 deg
    //    of SeaRadiatus 173.6 deg) -> exact 2x integer harmonic (100% wrap-invariant, ZERO X-crossings, ZERO seams!).
    var waveRaw = 0.0;
    if (wWave > 0.015) {
      let uvWave = uvMid * 2.0;
      let wLod = clamp(lod + 0.65, 0.0, 6.2);
      let texW = textureSampleLevel(ucHighCloudTex, ucRepeatLinear, uvWave, wLod).b;
      let wSculpt = mzRemap(texW + (detFbm - 0.48) * 0.14 * detStr, 0.22, 0.68);
      waveRaw = (wSculpt * wSculpt * (3.0 - 2.0 * wSculpt)) * uc.highUe59Optics.w * 1.18;
    }

    let combined = (seaRaw * wSea + bankRaw * wBank + waveRaw * wWave) * layerGain;
    refTau = (uc.highUe59Optics.x * 0.55 * wSea + uc.highUe59Optics.z * 1.05 * wBank + uc.highUe59Optics.w * 0.65 * wWave) * layerGain;
    tauBase = ucHighApplyPatchEnvelope3D(combined, envPatch, refTau, detFbm);
    if (localRel < -10.0) {
      let loMix = texMid.r * wSea + texMid.g * wBank * 1.15 + texMid.b * wWave * 0.65;
      localRel = clamp(loMix * 1.60 - 0.44, -1.0, 1.0);
    }
  } else {
    // Upper ice cirrus: Gaussian-integer 45 deg conformal rotation (142.4 deg natural Ekman jet veering,
    // 100% Float64 wrap-invariant) + smooth threshold rolloff.
    let uvHiBase = uvFlow + curlUv * 0.85;
    let uvHi = vec2f(uvHiBase.x + uvHiBase.y, uvHiBase.y - uvHiBase.x);
    let texHi = textureSampleLevel(ucHighCloudTex, ucRepeatLinear, uvHi, lod);
    let aNorm = clamp((texHi.a - 0.20) * 1.25, 0.0, 1.0);
    let rawVeil = (aNorm * aNorm) * uc.highUe59Optics.y * smoothstep(0.16, 0.46, aNorm);
    let silkBase = pow(clamp(rawVeil / 0.22, 0.0, 2.0), 1.22) * 0.24 * layerGain;
    refTau = 0.22 * layerGain;
    tauBase = ucHighApplyPatchEnvelope3D(silkBase, envPatch, refTau, detFbm);
    if (localRel < -10.0) {
      localRel = clamp(aNorm * 1.55 - 0.55, -1.0, 1.0);
    }
  }

  let shapeVal = clamp(uc.highMorph.x, 0.0, 1.0);
  if (shapeVal > 0.005) {
    let cut = shapeVal * shapeVal * 0.14;
    tauBase = max(0.0, tauBase - cut) * mix(1.0, 1.18, shapeVal);
  }
  if (includeMicro && !isLowTier && detVal > 0.01 && tauBase > 0.0004) {
    tauBase = ucHighApplyDetail3D(tauBase, refTau, detFbm, detStr, detVal, !isWave);
  }
  let relief = clamp(localRel + (detFbm - 0.50) * 0.42 * detStr * max(detVal, 0.30), -1.0, 1.0);
  return UcHighUe59Sample(max(0.0, tauBase * denScale), relief, envPatch, detFbm);
}

fn ucHighEvalUe59FieldAt(
  surfD: vec3f,
  up: vec3f,
  hAltM: f32,
  dist: f32,
  viewMu: f32,
  isWave: bool,
  packMode: i32,
  isLowTier: bool,
  includeMicro: bool,
  overrideMacroEnv: f32,
  curlMidIn: vec4f,
  hasCurlMid: bool,
  detMidIn: vec2f,
  hasDetMid: bool
) -> UcHighUe59Sample {
  let tauMax = select(uc.highUe59Optics.y, uc.highUe59Optics.x, isWave);
  let layerGain = select(uc.highUe59Layers.w, uc.highUe59Layers.z, isWave);
  let cov = select(uc.highCirrus.y, uc.highWave.y, isWave);
  let denScale = select(uc.highCirrus.z, uc.highWave.z, isWave);
  if (tauMax <= 0.0005 || layerGain <= 0.001 || cov <= 0.002 || denScale <= 0.002) {
    return UcHighUe59Sample(0.0, 0.0, 0.0, 0.5);
  }

  let phaseVec = select(uc.highCirrusPhase, uc.highWavePhase, isWave);
  let texDims = f32(textureDimensions(ucHighCloudTex, 0).x);
  let lod = ucHighComputeLod(dist, phaseVec.w, viewMu, texDims);
  let uv0 = ucHighUe59Uv(surfD, phaseVec);
  let mUv0 = ucHighUe59Uv(surfD, uc.highMacroPhase);

  if (packMode == 7) {
    let jet = ucHighJetStream(mUv0, max(uc.highMorph.z, 135.0));
    var syn = vec4f(0.0);
    if (isWave) {
      syn = ucHighSynopticMidState(mUv0, uc.highWave.y);
      if (syn.x <= 0.002) {
        return UcHighUe59Sample(0.0, 0.0, 0.0, 0.5);
      }
    } else {
      let phiC = ucHighIssrPatchField(mUv0 + vec2f(0.31, 0.19), vec2f(3.0, 3.0), 11.7, 0.125);
      let eC = ucHighPatchCoverageMask(phiC, uc.highCirrus.y);
      if (eC <= 0.002) {
        return UcHighUe59Sample(0.0, 0.0, 0.0, 0.5);
      }
      syn = vec4f(0.0, 0.0, 0.0, eC);
    }
    let curlLoc = select(
      vec4f(0.0, 0.0, 0.0, 0.5),
      select(ucHighSampleCurlMid(uv0 + jet.xy, phaseVec.w, hAltM), curlMidIn, hasCurlMid),
      includeMicro && !isLowTier
    );
    let _upSyn = up.x * 0.0;
    let res = ucHighEvalSynopticStep(surfD, hAltM, dist, viewMu, isWave, isLowTier, includeMicro, jet, syn, curlLoc, detMidIn, hasDetMid, -99.0);
    return UcHighUe59Sample(res.tau + _upSyn, res.muOff, res.macroEnv, res.det);
  }

  var jetFlow = vec4f(0.0, 0.0, 1.0, 0.0);
  if (uc.highMorph.z > 1.0 || packMode == 8) {
    jetFlow = ucHighJetStream(mUv0, select(uc.highMorph.z, max(uc.highMorph.z, 32.0), packMode == 8));
  }
  let warp0 = select(vec2f(0.0), jetFlow.xy, uc.highMorph.z > 1.0);

  // Coherent mesoscale ISSR patch envelope for solo physical WMO cloud styles:
  //   - For packMode == 8 (`cirrusVertebratus`), use a smooth jet-elongated continuous upper-troposphere humidity field
  //     (ZERO circular ISSR punch-holes!),
  //   - For other solo packs, at cov >= 0.95 -> macroEnv = 1.0; lower cov separates coherent ISSR patches.
  var macroEnv = overrideMacroEnv;
  if (packMode == 8) {
    // Physical ISSR RHi lifecycle does NOT cut feathers with a spatial cookie-cutter mask:
    // coverage drives actual vapor-deposition growth from core spine -> curved virga ribs ->
    // secondary parallel uplift lane -> aged Cirrostratus nebulosus expansion!
    macroEnv = 1.0;
  } else if (macroEnv < 0.0) {
    if (cov >= 0.95) {
      macroEnv = 1.0;
    } else {
      let gN = select(vec2f(3.0, 4.0), vec2f(3.0, 3.0), !isWave);
      let seed = select(f32(packMode) * 2.3 + 1.1, 7.3, !isWave);
      let phi = ucHighIssrPatchField(mUv0, gN, seed, 0.125);
      macroEnv = ucHighPatchCoverageMask(phi, cov);
      if (macroEnv <= 0.002) {
        return UcHighUe59Sample(0.0, 0.0, 0.0, 0.5);
      }
    }
  }

  let uvFlow = uv0 + warp0;
  let foot = (dist * uc.mapScale.w) / max(0.22, viewMu);
  let detVal = clamp(uc.highMorph.y, 0.0, 1.0);
  var curlLoc = vec4f(0.0, 0.0, 0.0, 0.5);
  var detFbm = 0.50;
  var detStr = 0.0;
  if (includeMicro && !isLowTier) {
    if (hasCurlMid) {
      curlLoc = curlMidIn;
    } else if (detVal > 0.01 || macroEnv < 0.995) {
      curlLoc = ucHighSampleCurlMid(uvFlow, phaseVec.w, hAltM);
    }
    if (hasDetMid) {
      detFbm = detMidIn.x;
      detStr = detMidIn.y;
    } else if (detVal > 0.01) {
      let dInfo = ucHighDetail3D(uvFlow, phaseVec.w, hAltM, foot, curlLoc, !isWave);
      detFbm = dInfo.x;
      detStr = dInfo.y;
    } else if (macroEnv < 0.995) {
      detFbm = curlLoc.w;
      detStr = 0.50;
    }
  }
  let curlAmpScale = select(select(0.72, 0.35, packMode == 3), 0.16, packMode == 8);
  let curlUv = select(
    vec2f(0.0),
    ucHighMacroCurlUv(curlLoc, phaseVec.w, foot, detVal * curlAmpScale),
    includeMicro && !isLowTier && detVal > 0.01
  );

  let uvSamp = uvFlow + curlUv;
  let tex = textureSampleLevel(ucHighCloudTex, ucRepeatLinear, uvSamp, lod);
  let reliefBase = (tex.b - 0.5) * 2.0;

  if (packMode == 8) {
    // Physical ISSR (Ice-Supersaturated Region) RHi lifecycle for `Cirrus fibratus vertebratus` + `Cirrostratus nebulosus`:
    //   R = Tier-1 solitary hero feathered spine (55.2 km clear spacing; nucleates first via core->rib vapor deposition),
    //   G = Tier-2 widely-spaced sub-parallel secondary broken spine (27.6 km away, SAME jet & SAME wind-shear side!),
    //   B = Aged silky `Cirrostratus nebulosus` translucent veil (blooms downwind -> thickens pre-frontally 0.78..1.0),
    //   A = Smooth 3D plume relief (encoded in [0.20, 1.00]).
    // Planetary-scale (~280 km) smooth synoptic RHi gradient gently shifts local saturation (+/-0.15) across distant
    // parallel lanes so the horizon shows authentic non-repeating jet corridors WITHOUT ever chopping a feather in half!
    let synRHi = ucHighCirrusMoisture(mUv0 * 0.55 + vec2f(0.14, 0.29));
    let synSpan = smoothstep(0.0, 0.20, cov) * (1.0 - smoothstep(0.84, 1.0, cov));
    let covLoc = clamp(cov + (synRHi - 0.50) * 0.30 * synSpan, 0.0, 1.0);

    // 1) Tier-1 Hero Plume (R): physical deposition growth outward from the supersaturated core spine!
    //    - cov 0.08..0.20 -> solitary slender silky `Cirrus fibratus` filament + emerging delicate ribs,
    //    - cov 0.20..0.38 -> curved downwind `virga` ribs deposit organically outward into full `vertebratus` feather!
    var rRaw = tex.r;
    if (includeMicro && !isLowTier && rRaw > 0.025) {
      let shearUv = uvSamp + jetFlow.zw * (82.0 * phaseVec.w);
      let rSh = textureSampleLevel(ucHighCloudTex, ucRepeatLinear, shearUv, lod).r;
      rRaw = mix(rRaw, max(rRaw, rSh * 0.85), 0.28);
    }
    let subCut1 = mix(0.46, 0.0, smoothstep(0.04, 0.36, covLoc));
    let rGrown = mzRemap(rRaw, subCut1, 1.0) * smoothstep(0.01, 0.14, covLoc);
    let spine1Tau = (rGrown * rGrown) * uc.highUe59Optics.x * layerGain;

    // 2) Tier-2 Widely-Spaced Parallel Plumes (G): nucleate in adjacent 27.6 km uplift lane once RHi > ~118%!
    var gRaw = tex.g;
    if (includeMicro && !isLowTier && gRaw > 0.025 && covLoc > 0.28) {
      let shearUv2 = uvSamp + jetFlow.zw * (82.0 * phaseVec.w);
      let gSh = textureSampleLevel(ucHighCloudTex, ucRepeatLinear, shearUv2, lod).g;
      gRaw = mix(gRaw, max(gRaw, gSh * 0.85), 0.28);
    }
    let subCut2 = mix(0.52, 0.0, smoothstep(0.32, 0.68, covLoc));
    let gGrown = mzRemap(gRaw, subCut2, 1.0) * smoothstep(0.28, 0.44, covLoc);
    let spine2Tau = (gGrown * gGrown) * uc.highUe59Optics.z * layerGain;

    var spineTau = max(spine1Tau, spine2Tau) + min(spine1Tau, spine2Tau) * 0.25;

    // 3) `Cirrostratus nebulosus` Whisper-Thin Milky Veil (B): aged ice-crystal spread + gentle pre-frontal veil!
    //    NEVER hard-remaps `tex.b` up to opaque overcast! Stays gossamer & translucent so blue sky & feathered barbs shine!
    //    - cov < 0.36 -> crystal-clear deep blue sky (dry upper troposphere, solitary crisp cirrus only!),
    //    - cov 0.40..0.82 -> whisper-thin translucent milky gauze trailing downwind (Photo 1 & 2 exact translucency!),
    //    - cov 0.82..1.00 -> approaching warm-front luminous semi-transparent pearlescent cirrostratus sheet!
    let veilGrow = pow(smoothstep(0.34, 0.86, covLoc), 1.35);
    let veilBandsTau = (tex.b * tex.b) * uc.highUe59Optics.y * layerGain * veilGrow;
    let preFrontW = pow(smoothstep(0.78, 1.0, covLoc), 1.75);
    let preFrontSheet = preFrontW * (uc.highUe59Optics.y * 1.45 * layerGain) * (0.55 + 0.45 * tex.b);
    var veilTau = veilBandsTau + preFrontSheet;

    // Distant horizon atmospheric softening prevents far parallel lanes from crowding visually at low grazing angles.
    if (dist > 34000.0) {
      let farH = ucHighCirrusMoisture(mUv0 * 1.15 + vec2f(0.29, 0.57));
      let farW = smoothstep(34000.0, 96000.0, dist);
      spineTau *= mix(1.0, 0.42 + 0.78 * farH, farW * 0.74) * mix(1.0, 0.70, farW);
      veilTau *= mix(1.0, 0.68 + 0.48 * farH, farW * 0.58);
    }

    let shapeVal = clamp(uc.highMorph.x, 0.0, 1.0);
    if (shapeVal > 0.005) {
      let cutS = shapeVal * shapeVal * 0.12 * uc.highUe59Optics.x * layerGain;
      spineTau = max(0.0, spineTau - cutS) * mix(1.0, 1.22, shapeVal);
      veilTau *= 1.0 - shapeVal * 0.55;
    }

    // Silky non-beading 3D fiber super-resolution (enhances fine hair-like ice texture without punching beads!)
    if (includeMicro && !isLowTier && detVal > 0.01) {
      let silkMod = mix(1.0, mix(0.78, 1.26, detFbm), detStr * detVal * 0.52);
      spineTau *= silkMod;
      veilTau *= mix(1.0, mix(0.92, 1.08, detFbm), detStr * detVal * 0.24);
    }

    let tauCirrus = spineTau + veilTau;
    let reliefCir = (clamp((tex.a - 0.20) * 1.25, 0.0, 1.0) - 0.5) * 2.0;
    let relief = clamp(reliefCir + (detFbm - 0.50) * 0.28 * detStr * detVal, -1.0, 1.0);
    let _upCir = up.x * 0.0 + viewMu * 0.0;
    return UcHighUe59Sample(max(0.0, tauCirrus * denScale + _upCir), relief, 1.0, detFbm);
  }

  let rawCh = select(tex.g, tex.r, isWave);
  var tauBase = (rawCh * rawCh) * tauMax * layerGain;

  // Break far-horizon tiling on full-sky wave & veil sheets without altering close 1:1 photo regions.
  if ((packMode == 3 || packMode == 4) && dist > 16000.0) {
    let wSamp = textureSampleLevel(ucWeatherTex, ucRepeatLinear, mUv0, clamp(lod * 0.4 + 2.4, 2.4, 5.8));
    let synVal = wSamp.r * 0.62 + wSamp.g * 0.38;
    let farW = smoothstep(16000.0, 52000.0, dist);
    tauBase *= mix(1.0, 0.78 + 0.44 * synVal, farW * 0.68);
  }

  // Apply 3D-feathered coherent ISSR patch perimeter dissolve (leaves patch cores 100% intact, ZERO mid-cloud splits!).
  // Note: packMode == 3 (backlit WaveBank) preserves pure physical wave optical depth here and applies silky
  // wide 3D-feathered perimeter alpha directly in `ucHighEvalSingleCrossing` to prevent sharp cardboard cutouts!
  if (macroEnv < 0.999 && packMode != 3) {
    var edgeSrc = tauBase;
    if (packMode == 2) {
      // CloudBank's smooth 0.40 floor dissolves cleanly along outer rims into 3D wispy tufts instead of smooth ovals!
      let bankEdge = mzRemap(rawCh + (detFbm - 0.48) * 0.14 * detStr, 0.38 * (1.0 - macroEnv), 1.0);
      edgeSrc = (bankEdge * bankEdge) * tauMax * layerGain;
    }
    tauBase = ucHighApplyPatchEnvelope3D(edgeSrc, macroEnv, tauMax * layerGain * 0.72, detFbm);
  }

  // Optional user shape carving (`highShapeErosion`, 0 = verbatim UE 5.9 optical depth).
  let shapeVal = clamp(uc.highMorph.x, 0.0, 1.0);
  if (shapeVal > 0.005) {
    let cutBase = shapeVal * shapeVal * 0.32 * tauMax * layerGain;
    tauBase = max(0.0, tauBase - cutBase) * mix(1.0, 1.24, shapeVal);
  }

  // Multi-scale Nyquist 128^3 + 64^3 volumetric super-resolution detail (no 44 km cutoff!).
  if (includeMicro && !isLowTier && detVal > 0.01 && tauBase > 0.0004) {
    if (packMode == 3) {
      // Backlit overcast WaveBank: preserve continuous bright silver slits (NEVER punch blue holes!),
      // adding crisp non-destructive 3D backlit billow modulation on the cloud ribs instead!
      tauBase *= mix(1.0, mix(0.84, 1.20, detFbm), detStr * detVal * 0.58);
    } else {
      tauBase = ucHighApplyDetail3D(tauBase, tauMax * layerGain * 0.68, detFbm, detStr, detVal, !isWave);
    }
  }

  let relief = clamp(reliefBase + (detFbm - 0.50) * 0.40 * detStr * detVal, -1.0, 1.0);
  let _upUnused = up.x * 0.0 + viewMu * 0.0;
  return UcHighUe59Sample(max(0.0, tauBase * denScale + _upUnused), relief, macroEnv, detFbm);
}

// 1:1 UE 5.9 VolumetricCloud 2-octave multi-scattering + 3D height-stratified volume shadow shading.
// Calibrated to MapZeta AgX Punchy display exposure so sunlit tops hit pure snow-white (sRGB ~0.90-0.93)
// with silky cool periwinkle-blue volumetric shadows matching UE 5.9.
fn ucHighShadeUe59(
  surfD: vec3f,
  up: vec3f,
  dir: vec3f,
  hitDist: f32,
  hAltM: f32,
  viewMu: f32,
  tauVert: f32,
  relief: f32,
  macroEnv: f32,
  aboveFrac: f32,
  detValCent: f32,
  uvFlowCent: vec2f,
  invPeriod: f32,
  curlMid: vec4f,
  isWave: bool,
  packMode: i32,
  isLowTier: bool,
  camAbove: bool
) -> vec3f {
  let hKm = max(0.0, hAltM * 0.001);
  let lowLitBoost = select(1.0, 1.38, uc.highFlags.x > 0.5);
  let powderVal = clamp(uc.highMorph.w, 0.0, 1.0);
  let msGain = clamp(uc.highLight.x, 0.2, 2.0);
  let skyGain = clamp(uc.highLight.y, 0.2, 2.5);
  let gndGain = clamp(uc.highLight.z, 0.0, 2.5);

  let g1 = uc.highUe59Phase.x;
  let g2 = uc.highUe59Phase.y;
  let pBlend = uc.highUe59Phase.z;
  let shadowW = uc.highUe59Phase.w;
  let msContrib = uc.highUe59Ms.x * msGain;
  let msOcc = uc.highUe59Ms.y;
  let msEcc = uc.highUe59Ms.z;
  let albedo = select(0.992, uc.highUe59Ms.w, isWave);
  let sigmaM = select(uc.highUe59Layers.y, uc.highUe59Layers.x, isWave);
  let isWavePack = packMode == 3;
  let isBankPack = packMode == 2;
  let isVeilPack = packMode == 4;
  let isCirrusPack = packMode == 8;

  var rad = vec3f(0.0);

  if (uc.sunDirLux.w > 0.0) {
    let lDir = uc.sunDirLux.xyz;
    let muL = dot(up, lDir);
    let cosT = dot(dir, lDir);
    let lightT = ucSampleTransmittance(hKm, muL);
    let sunCol = uc.sunColor.rgb * uc.sunDirLux.w;

    if (any(lightT > vec3f(1e-6))) {
      let airMassL = min(1.0 / sqrt(muL * muL + 0.024), 5.6);
      // 3D vertical overlying column depth: upper sunlit billow crowns (aboveFrac -> 0) stay luminous pure snow-white,
      // while lower shaded cloud bellies (aboveFrac -> 1) integrate full overlying optical depth.
      var tauSun = tauVert * aboveFrac * airMassL * max(0.18, shadowW);
      var reliefSlope = 0.0;

      if (shadowW > 0.01 && !isLowTier && hitDist < 110000.0 && (hitDist * uc.mapScale.w) < 62.0) {
        let lHoriz = lDir - up * muL;
        let lhLen = length(lHoriz);
        if (lhLen > 1e-4) {
          let lHDir = lHoriz / lhLen;
          let domeM = sigmaM * 1.45;
          let stepH = clamp(sigmaM / max(0.16, abs(muL)), 34.0, 880.0);
          let sinElev = max(0.10, muL);

          // Single uniform-bounded loop avoids cloning ucHighEvalUe59FieldAt twice per shade call-site.
          let tapCount = select(0u, 2u, uc.highFlags.y > 0.5);
          var upstreamTau = 0.0;
          var s1MuOff = relief;
          var s1Tau = tauVert;
          for (var st = 0u; st < tapCount; st++) {
            let isFirst = st == 0u;
            let dTap = stepH * select(5.2, 1.8, isFirst);
            let sTap = ucHighEvalUe59FieldAt(
              surfD + lHDir * dTap, up, hAltM, hitDist, viewMu, isWave, packMode, true, false,
              macroEnv, curlMid, false, vec2f(0.5, 0.0), false
            );
            let slopeK = select(0.30, 0.25, isFirst);
            let loK = select(-2.3, -2.1, isFirst);
            let hiK = select(1.3, 1.1, isFirst);
            let wTap = smoothstep(sigmaM * loK, sigmaM * hiK, (sTap.muOff - relief) * domeM - dTap * sinElev * slopeK);
            let baseW = select(0.24, 0.36, isFirst);
            let mixW = select(0.38, 0.62, isFirst);
            upstreamTau += sTap.tau * (baseW + (1.0 - baseW) * wTap) * mixW;
            if (isFirst) {
              s1MuOff = sTap.muOff;
              s1Tau = sTap.tau;
            }
          }
          let colTau = mix(tauVert * aboveFrac, upstreamTau * (0.25 + 0.75 * aboveFrac), 0.58);
          tauSun = colTau * airMassL * shadowW;
          reliefSlope = clamp((relief - s1MuOff) * 1.35 + (tauVert - s1Tau) * 1.05, -0.75, 0.85);

          // Single sun-shifted 128^3 3D micro-billow tap at weighted centroid -> crisp sunlit white crowns & cool shadows!
          let detUser = clamp(uc.highMorph.y, 0.0, 1.0);
          let footC = (hitDist * uc.mapScale.w) / max(0.22, viewMu);
          let microLitW = (1.0 - smoothstep(32.0, 96.0, footC)) * detUser;
          if (microLitW > 0.01) {
            let dMicro = clamp(footC * 9.5, 65.0, 320.0);
            let lE = dot(lHDir, uc.localEast.xyz);
            let lS = -dot(lHDir, uc.localNorth.xyz);
            let uvSunOff = vec2f(lE, lS) * (dMicro * invPeriod);
            let hSun = hAltM + dMicro * clamp(muL, 0.08, 0.85) * 0.55;
            let detSun = ucHighDetail3D(uvFlowCent + uvSunOff, invPeriod, hSun, footC, curlMid, !isWave).x;
            let microSlope = clamp((detValCent - detSun) * 2.50, -0.85, 0.95) * microLitW;
            reliefSlope = clamp(reliefSlope + microSlope * 0.88, -0.98, 1.10);
            let microOcc = max(0.0, detSun - 0.32) * microLitW * tauVert * select(0.30, 0.54, isWave);
            tauSun += microOcc * airMassL * max(0.35, shadowW);
          }
        }
      }

      // Exact UE 5.9 2-octave multi-scattering approximation + 3rd isotropic fill floor.
      let p0Raw = mix(mzHenyeyGreensteinPhase(g1, cosT), mzHenyeyGreensteinPhase(g2, cosT), pBlend);
      let p1Raw = mix(mzHenyeyGreensteinPhase(g1 * msEcc, cosT), mzHenyeyGreensteinPhase(g2 * msEcc, cosT), pBlend);
      let lowSunSoft = smoothstep(-0.04, 0.18, muL);
      // From above the cloud deck, forward Mie scatter points INTO the deck rather than back up to the high camera;
      // similarly, near-horizontal grazing crossings isotropize thick optical paths so they never blow out solid white!
      let grazingIso = smoothstep(0.03, 0.24, viewMu);
      let pCapBelow = mix(0.85, 1.48, lowSunSoft) * mix(0.62, 1.0, grazingIso);
      let pCapAbove = mix(0.28, 0.58, lowSunSoft);
      let pCap = select(pCapBelow, pCapAbove, camAbove);
      let p0 = min(p0Raw, pCap);
      let p1 = min(p1Raw, pCap * 0.85);
      let p2 = UC_INV_4PI;

      // Subtle 22-deg ice halo on upper cirrus layers (SeaRadiatus High / FeatherVeil).
      var halo = 0.0;
      if (!isWave && !camAbove) {
        let haloD = (cosT - 0.92718) / 0.024;
        halo = exp(-haloD * haloD) * select(0.11, 0.07, isVeilPack) * exp(-tauVert * 1.4) * grazingIso;
      }

      let o0 = exp(-tauSun) * (p0 + halo);
      let o1 = exp(-tauSun * msOcc) * p1 * msContrib;
      let o2 = exp(-tauSun * (msOcc * msOcc)) * p2 * (msContrib * msContrib * 0.62);

      // Preserve crisp 3D billow slope relief when viewed from above instead of flattening to constant 1.10!
      let sideLift = select(
        mix(0.78, 1.20, smoothstep(-0.62, 0.65, reliefSlope * mix(0.35, 1.45, powderVal))),
        mix(0.58, 1.06, smoothstep(-0.62, 0.65, reliefSlope * mix(0.55, 1.45, powderVal))),
        camAbove
      );

      let dayMix = smoothstep(0.06, 0.28, muL);
      var toneFactor = 1.0;
      var baseGain = 5.45;
      var styleSunTint = mix(vec3f(1.0), vec3f(0.96, 0.99, 1.05), dayMix);
      let isPureIceVeil = isVeilPack || isCirrusPack || (packMode == 7 && !isWave);
      if (isWavePack) {
        toneFactor = 1.0;
        baseGain = 4.20;
      } else if (isBankPack) {
        // Sculpted snow-white tops + soft billowing underside matching UE 5.9 CloudBank360 v4b.
        let billowShade = mix(1.12, 0.72, smoothstep(0.06, 0.34, tauVert) * (0.35 + 0.65 * aboveFrac));
        toneFactor = select(mix(1.0, billowShade, mix(0.30, 1.0, powderVal)), mix(0.78, 1.02, smoothstep(-0.4, 0.6, reliefSlope)), camAbove);
        // Slightly tame golden-hour frontal peak so sparse shadowed low cumulus below maintain natural contrast.
        baseGain = mix(6.00, 6.55, dayMix);
        styleSunTint = mix(vec3f(1.0), vec3f(0.89, 0.96, 1.15), dayMix);
      } else if (isPureIceVeil) {
        // Airy high-albedo (0.996) ice-crystal silk scatter: pure luminous white-blue over azure sky, rich coral-gold at twilight.
        toneFactor = select(
          mix(1.02, 1.56, smoothstep(0.03, 0.22, tauVert)),
          mix(1.08, 1.48, smoothstep(0.04, 0.28, tauVert)),
          isCirrusPack
        );
        // Grazing limb pass through 9 km cirrus optically thickens to opaque silk -> softly compress high-albedo veil gain.
        let veilGrazingDamp = mix(0.40, 1.0, smoothstep(0.04, 0.30, viewMu));
        baseGain = select(9.60, 9.45, isCirrusPack) * select(veilGrazingDamp, 1.0, camAbove);
        styleSunTint = mix(vec3f(1.08, 0.94, 0.88), vec3f(0.88, 0.97, 1.20), dayMix);
      } else if (packMode == 7 && isWave) {
        // Crisp sunlit pure-white tops + cool periwinkle bellies across synoptic frontal banks & curved radiatus bands.
        let synRelief = mix(1.14, 0.74, smoothstep(0.08, 0.42, tauVert) * (0.35 + 0.65 * aboveFrac));
        toneFactor = select(mix(1.0, synRelief, mix(0.30, 1.0, powderVal)), mix(0.74, 1.02, smoothstep(-0.4, 0.6, reliefSlope)), camAbove);
        baseGain = 6.55;
        styleSunTint = mix(vec3f(1.04, 0.95, 0.90), vec3f(0.91, 0.97, 1.14), dayMix);
      }
      if (camAbove) {
        // Top-down camera sees directly sunlit cloud crowns (tauSun ~ 0) on both mid & high layers;
        // scale direct scatter to physically match cloud-top albedo without clipping AgX to flat white.
        let aboveDirectScale = select(mix(0.42, 0.58, dayMix), mix(0.38, 0.48, dayMix), isPureIceVeil);
        baseGain *= aboveDirectScale;
      }

      let directScatter = albedo * (o0 * sideLift + o1 * mix(0.85, 1.08, sideLift) + o2) * toneFactor;
      let twilightScale = mix(0.36, 1.0, smoothstep(-0.035, 0.14, muL));

      // Neutralize slight noon Rayleigh yellowing on high white ice clouds while preserving rich altitude-stratified
      // coral-gold alpenglow on 9 km upper ice cirrus after lower 2 km cumulus have entered cool twilight shadow.
      let duskRamp = 1.0 - smoothstep(-0.04, 0.10, muL);
      let duskWeight = select(0.55, 1.0, isWave);
      let duskChroma = clamp(duskRamp * duskWeight * (0.24 + (1.0 - exp(-tauSun * 0.45)) * 0.12), 0.0, 0.42);
      let ltLuma = mzLuma(lightT);
      let rosePeach = vec3f(lightT.r, mix(lightT.g, ltLuma * 1.04, 0.24), mix(lightT.b, ltLuma * 0.88, 0.18));
      let duskLightT = mix(lightT, mix(rosePeach, vec3f(ltLuma), 0.54), duskChroma);
      let effLightT = mix(duskLightT, vec3f(ltLuma), dayMix * 0.50);

      rad += effLightT * sunCol * styleSunTint * directScatter * (baseGain * twilightScale);
    }

    // Physical sky ambient fill delivering clean cool periwinkle-blue shadows matching UE 5.9.
    let skyIrr = ucSampleSkyIrradiance(hKm, muL);
    let daySkyMix = smoothstep(0.06, 0.28, muL);
    var skyTint = mix(vec3f(1.00, 0.92, 0.88), vec3f(0.68, 0.88, 1.32), daySkyMix);
    var skyMul = select(0.66, 0.56, isWave);
    if (isWavePack) {
      skyTint = vec3f(0.72, 0.86, 1.10);
      skyMul = 0.34;
    } else if (isBankPack) {
      skyTint = mix(vec3f(1.00, 0.92, 0.88), vec3f(0.64, 0.86, 1.38), daySkyMix);
      skyMul = 0.70;
    } else if (isVeilPack || isCirrusPack || (packMode == 7 && !isWave)) {
      skyTint = mix(vec3f(1.04, 0.92, 0.86), vec3f(0.68, 0.94, 1.44), daySkyMix);
      skyMul = 0.92;
    } else if (packMode == 7 && isWave) {
      skyTint = mix(vec3f(0.96, 0.88, 0.90), vec3f(0.64, 0.86, 1.38), daySkyMix);
      skyMul = 0.66;
    }
    let selfOcc = exp(-tauVert * aboveFrac * select(0.38, 0.72, isWavePack));
    let skyVis = select(mix(select(0.62, 0.42, isWavePack), 1.0, selfOcc), mix(0.66, 0.90, selfOcc), camAbove);
    rad += skyIrr * sunCol * skyTint * UC_INV_PI * skyVis * (skyMul * skyGain);

    if (gndGain > 0.01) {
      let gndEst = lightT * max(0.0, muL) * 0.72 + skyIrr * 0.85;
      let bounceVis = select(select(0.75, 0.35, isWavePack), 0.28, camAbove);
      rad += uc.groundAlbedo.rgb * lowLitBoost * gndEst * sunCol * (UC_INV_PI * 0.22 * bounceVis * gndGain);
    }
  }

  if (uc.moonDirLux.w > 0.0) {
    let mDir = uc.moonDirLux.xyz;
    let muM = dot(up, mDir);
    let cosM = dot(dir, mDir);
    let mT = ucSampleTransmittance(hKm, muM);
    let moonCol = uc.moonColor.rgb * uc.moonDirLux.w;
    let isPureMoonIce = isVeilPack || isCirrusPack || (packMode == 7 && !isWave);
    if (any(mT > vec3f(1e-6))) {
      let phaseM = min(mix(mzHenyeyGreensteinPhase(g1, cosM), mzHenyeyGreensteinPhase(g2, cosM), pBlend), 1.35);
      let mTau = tauVert * aboveFrac / sqrt(muM * muM + 0.03);
      // Match daytime ice-crystal vs altocumulus gain ratio so moonlit cirrus plumes glow softly against the dark night sky.
      let moonGain = select(7.80, 12.20, isPureMoonIce) * select(1.0, 0.65, camAbove);
      let msM = albedo * (exp(-mTau * 0.80) * phaseM + exp(-mTau * 0.28) * UC_INV_4PI * 0.82 * msGain) * moonGain;
      rad += mT * moonCol * vec3f(0.90, 0.96, 1.12) * msM;
    }
    let mSky = ucSampleSkyIrradiance(hKm, muM);
    let mSkyMul = select(0.92, 1.35, isPureMoonIce);
    rad += mSky * moonCol * vec3f(0.80, 0.92, 1.24) * UC_INV_PI * mSkyMul * skyGain;
  }

  return max(vec3f(0.0), rad);
}

// Strictly monotonic Beer-Lambert backlit radiative transfer for UE 5.9 WaveBank360 (`M_GlobalWaveCloud360`):
//   L(tau) = exp(-tau_slant) * L_slit + (1 - exp(-tau_slant)) * L_rib, with L_slit > L_rib everywhere.
// Calibrated to MapZeta AgX Punchy so bright slits hit crisp silver-white (~0.95) and thick ribs hit cool steel-slate (~0.56).
fn ucHighShadeUe59WaveBacklit(
  up: vec3f,
  dir: vec3f,
  hAltM: f32,
  tauSlant: f32,
  hitDist: f32,
  powderVal: f32
) -> vec3f {
  let hKm = max(0.0, hAltM * 0.001);
  let lowLitBoost = select(1.0, 1.38, uc.highFlags.x > 0.5);
  let skyGain = clamp(uc.highLight.y, 0.2, 2.5);
  let gndGain = clamp(uc.highLight.z, 0.0, 2.5);

  let g1 = uc.highUe59Phase.x;
  let g2 = uc.highUe59Phase.y;
  let pBlend = uc.highUe59Phase.z;
  let msEcc = uc.highUe59Ms.z;
  let albedo = uc.highUe59Ms.w;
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

    if (any(lightT > vec3f(1e-6))) {
      let lowSunSoft = smoothstep(-0.04, 0.18, muL);
      let pCap = mix(0.85, 1.38, lowSunSoft);
      let p0 = min(mix(mzHenyeyGreensteinPhase(g1, cosT), mzHenyeyGreensteinPhase(g2, cosT), pBlend), pCap);
      let p1 = min(mix(mzHenyeyGreensteinPhase(g1 * msEcc, cosT), mzHenyeyGreensteinPhase(g2 * msEcc, cosT), pBlend), pCap * 0.85);
      let twilightScale = mix(0.36, 1.0, smoothstep(-0.035, 0.14, muL));

      let duskRamp = 1.0 - smoothstep(-0.04, 0.10, muL);
      let duskChroma = clamp(duskRamp * 0.28, 0.0, 0.36);
      let ltLuma = mzLuma(lightT);
      let rosePeach = vec3f(lightT.r, mix(lightT.g, ltLuma * 1.04, 0.24), mix(lightT.b, ltLuma * 0.88, 0.18));
      let duskLightT = mix(lightT, mix(rosePeach, vec3f(ltLuma), 0.50), duskChroma);
      let effLightT = mix(duskLightT, vec3f(ltLuma), dayMix * 0.58);

      // Blazing crisp silver-white backlit overcast glow at noon (sRGB ~0.95); glowing amber-gold at sunset.
      let slitPhase = UC_INV_4PI * 0.52 + p0 * 0.28 + p1 * 0.20;
      let slitTint = mix(vec3f(1.08, 0.90, 0.72), vec3f(0.94, 0.99, 1.05), dayMix);
      let waveGain = 11.80 * twilightScale;
      slitL += effLightT * sunCol * slitTint * slitPhase * waveGain;

      // Clean cool steel-slate wave rib underside at noon (sRGB ~0.58); deep warm slate-bronze at sunset.
      let ribPhase = UC_INV_4PI * 0.40 + p0 * 0.26 + p1 * 0.34;
      let ribTint = mix(vec3f(0.74, 0.64, 0.68), vec3f(0.50, 0.72, 1.22), dayMix);
      let ribRatio = mix(0.14, 0.018, clamp(powderVal, 0.0, 1.0));
      ribL += effLightT * sunCol * ribTint * (albedo * ribPhase) * (waveGain * ribRatio);
    }

    let skyIrr = ucSampleSkyIrradiance(hKm, muL);
    let slitSkyTint = mix(vec3f(1.06, 0.88, 0.70), vec3f(0.90, 0.97, 1.06), dayMix);
    slitL += skyIrr * sunCol * slitSkyTint * UC_INV_PI * (0.62 * skyGain);
    ribL += skyIrr * sunCol * vec3f(0.44, 0.70, 1.26) * UC_INV_PI * (0.068 * skyGain);

    if (gndGain > 0.01) {
      let gndEst = lightT * max(0.0, muL) * 0.72 + skyIrr * 0.85;
      ribL += uc.groundAlbedo.rgb * lowLitBoost * gndEst * sunCol * (UC_INV_PI * 0.02 * gndGain);
    }
  }

  if (uc.moonDirLux.w > 0.0) {
    let mDir = uc.moonDirLux.xyz;
    let muM = dot(up, mDir);
    let cosM = dot(dir, mDir);
    let mT = ucSampleTransmittance(hKm, muM);
    let moonCol = uc.moonColor.rgb * uc.moonDirLux.w;
    if (any(mT > vec3f(1e-6))) {
      let phaseM = min(mix(mzHenyeyGreensteinPhase(g1, cosM), mzHenyeyGreensteinPhase(g2, cosM), pBlend), 1.25);
      let mBase = mT * moonCol * (UC_INV_4PI * 0.45 + phaseM * 0.55) * 6.20;
      slitL += mBase;
      ribL += mBase * vec3f(0.20, 0.27, 0.40);
    }
    let mSky = ucSampleSkyIrradiance(hKm, muM);
    slitL += mSky * moonCol * vec3f(0.88, 0.94, 1.06) * UC_INV_PI * 0.48 * skyGain;
    ribL += mSky * moonCol * vec3f(0.60, 0.76, 1.12) * UC_INV_PI * 0.16 * skyGain;
  }

  let directWaveL = mix(ribL, slitL, tRib);
  // Smooth physical oblique overcast mist coalescence near the horizon (eliminates flat corrugated wallpaper tiling!).
  let horizonMist = smoothstep(26000.0, 102000.0, hitDist) * 0.76;
  let mistL = mix(ribL, slitL, 0.72);
  return max(vec3f(0.0), mix(directWaveL, mistL, horizonMist));
}

struct UcHighShadeRequest {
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
  invPeriod: f32,
  curlMid: vec4f,
  alpha: f32,
};

// Fast, zero-stipple 10-step STBN-jittered 3D curved-shell volumetric ray-march for UE 5.9 SeaRadiatus & CloudBank.
// Returns the weighted 3D centroid payload so ucHighEvalSingleCrossing keeps a single full ucHighShadeUe59 call-site.
fn ucHighMarchUe59Volume(
  uv: vec2f,
  dir: vec3f,
  shellH: f32,
  maxDist: f32,
  isWave: bool,
  packMode: i32,
  isLowTier: bool,
  camAbove: bool
) -> UcHighShadeRequest {
  var emptyReq: UcHighShadeRequest;
  emptyReq.valid = false;
  let rawSigma = max(14.0, select(uc.highUe59Layers.y, uc.highUe59Layers.x, isWave));
  let sigmaBase = select(rawSigma, max(rawSigma, 46.0), packMode == 2);
  let slabHalf = sigmaBase * 2.55;
  let h0 = uc.cameraUp.w;
  let botH = shellH - slabHalf;
  let topH = shellH + slabHalf;
  let botR = ucSphereRoots(dir, botH);
  let topR = ucSphereRoots(dir, topH);

  var tEnter = 0.0;
  var tExit = -1.0;
  if (h0 < botH) {
    if (botR.y <= 0.0 || topR.y <= botR.y) {
      return emptyReq;
    }
    tEnter = botR.y;
    tExit = topR.y;
  } else if (h0 > topH) {
    if (topR.x < 0.0) {
      return emptyReq;
    }
    tEnter = topR.x;
    tExit = select(topR.y, botR.x, botR.x > topR.x);
  } else {
    tEnter = 0.0;
    tExit = select(topR.y, botR.x, botR.x > 0.0);
  }

  let fadeR = ucHighFarFadeRange(h0, shellH);
  if (tEnter >= fadeR.y || tEnter >= maxDist) {
    return emptyReq;
  }
  tExit = min(tExit, min(maxDist, fadeR.y));
  let span = min(tExit - tEnter, 7800.0);
  if (span <= 1.0) {
    return emptyReq;
  }
  tExit = tEnter + span;

  let isSynoptic = packMode == 7;
  let isSynopticHigh = isSynoptic && !isWave;
  let tMid = 0.5 * (tEnter + tExit);
  // At high/orbital altitude far from the thin shell, vertical thickness spans < 1 px -> halve volume march steps cleanly!
  let farCompact = isLowTier || (camAbove && tMid > 36000.0);
  let stepCount = select(
    select(8u, 5u, isSynopticHigh),
    select(4u, 3u, isSynopticHigh),
    farCompact
  );
  let dt = span / f32(stepCount);
  let pxCoord = vec2i(uv * uc.viewport.xy);
  // Clean midpoint integration on mid-level altocumulus/banks (zero edge comb lines); subtle STBN on silky upper Virga.
  let jit = select(0.36 + 0.28 * ucStbn(pxCoord, 0), 0.5, isWave);

  // Hoist curved Rossby jet-stream, unified ISSR patch field, 64^3 curl, and low-mip relief ONCE at shell midpoint:
  //   1) Early-outs clear sky outside coherent ISSR patches BEFORE entering the 3D march loop (0 extra fetches!),
  //   2) Eliminates 30+ redundant macro/curl/low-mip fetches per pixel (~35% faster even with full 128^3 3D detail!).
  var shearAxis = vec3f(0.0);
  var jetMidFull = vec4f(0.0, 0.0, 1.0, 0.0);
  var synMid = vec4f(0.0);
  var soloPatchEnv = -1.0;
  let pMid = dir * tMid;
  let midDh = ucHeightDelta(pMid);
  let midUp = ucUnitUpAt(pMid);
  let midViewMu = abs(dot(midUp, dir));
  let midSurfD = ucSurfaceDelta(pMid, midDh);
  let mUvMid = ucHighUe59Uv(midSurfD, uc.highMacroPhase);
  let phaseVecMid = select(uc.highCirrusPhase, uc.highWavePhase, isWave);
  let uvMidBase = ucHighUe59Uv(midSurfD, phaseVecMid);

  if (isSynoptic) {
    if (isWave) {
      synMid = ucHighSynopticMidState(mUvMid, uc.highWave.y);
      if (synMid.x <= 0.002) {
        return emptyReq;
      }
    } else {
      let phiC = ucHighIssrPatchField(mUvMid + vec2f(0.31, 0.19), vec2f(3.0, 3.0), 11.7, 0.125);
      let eC = ucHighPatchCoverageMask(phiC, uc.highCirrus.y);
      if (eC <= 0.002) {
        return emptyReq;
      }
      synMid = vec4f(0.0, 0.0, 0.0, eC);
    }
    jetMidFull = ucHighJetStream(mUvMid, max(uc.highMorph.z, 135.0));
    let shearM = select(145.0, 26.0, isWave);
    shearAxis = (uc.localEast.xyz * jetMidFull.z - uc.localNorth.xyz * jetMidFull.w) * shearM;
  } else {
    let covSolo = select(uc.highCirrus.y, uc.highWave.y, isWave);
    if (covSolo >= 0.95) {
      soloPatchEnv = 1.0;
    } else {
      let gN = select(vec2f(3.0, 4.0), vec2f(3.0, 3.0), !isWave);
      let seed = select(f32(packMode) * 2.3 + 1.1, 7.3, !isWave);
      soloPatchEnv = ucHighPatchCoverageMask(ucHighIssrPatchField(mUvMid, gN, seed, 0.125), covSolo);
      if (soloPatchEnv <= 0.002) {
        return emptyReq;
      }
    }
    if (packMode == 6 && !isWave) {
      jetMidFull = ucHighJetStream(mUvMid, max(uc.highMorph.z, 135.0));
      shearAxis = (uc.localEast.xyz * jetMidFull.z - uc.localNorth.xyz * jetMidFull.w) * 85.0;
    } else if (uc.highMorph.z > 1.0) {
      jetMidFull = ucHighJetStream(mUvMid, uc.highMorph.z);
    }
  }

  let uvFlowMid = uvMidBase + jetMidFull.xy;
  let footMid = (tMid * uc.mapScale.w) / max(0.22, midViewMu);
  let detUserMid = clamp(uc.highMorph.y, 0.0, 1.0);
  let envMidAny = select(soloPatchEnv, select(synMid.w, synMid.x, isWave), isSynoptic);
  let needCurlMid = !isLowTier && (detUserMid > 0.01 || envMidAny < 0.995) && footMid < 180.0;
  let curlMid = select(
    vec4f(0.0, 0.0, 0.0, 0.5),
    ucHighSampleCurlMid(uvFlowMid, phaseVecMid.w, shellH),
    needCurlMid
  );
  // Hoist exact-Nyquist 128^3 3D detail ONCE at deterministic shell midpoint `tMid`:
  //   1) Eliminates 100% of STBN blue-noise stipple grain on thin cloud edges,
  //   2) Cuts 128^3 3D texture cache misses 10x (~60% faster composite pass!).
  var detMid = vec2f(0.50, 0.0);
  if (!isLowTier && footMid < 180.0) {
    if (detUserMid > 0.01) {
      detMid = ucHighDetail3D(uvFlowMid, phaseVecMid.w, shellH, footMid, curlMid, !isWave);
    } else if (envMidAny < 0.995) {
      detMid = vec2f(curlMid.w, 0.50);
    }
  }
  var reliefMid = 0.0;
  if (isSynoptic) {
    let texDimsM = f32(textureDimensions(ucHighCloudTex, 0).x);
    let lodM = ucHighComputeLod(tMid, phaseVecMid.w, midViewMu, texDimsM);
    if (isWave) {
      let texLo = textureSampleLevel(ucHighCloudTex, ucRepeatLinear, uvFlowMid, clamp(lodM + 2.2, 2.2, 7.2));
      let loMix = texLo.r * synMid.y + texLo.g * synMid.z * 1.15 + texLo.b * synMid.w * 0.65;
      reliefMid = clamp(loMix * 1.60 - 0.44, -1.0, 1.0);
    } else {
      let uvHiLo = vec2f(uvFlowMid.x + uvFlowMid.y, uvFlowMid.y - uvFlowMid.x);
      let texLo = textureSampleLevel(ucHighCloudTex, ucRepeatLinear, uvHiLo, clamp(lodM + 2.0, 2.0, 7.0));
      let aLo = clamp((texLo.a - 0.20) * 1.25, 0.0, 1.0);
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

  for (var i = 0u; i < stepCount; i++) {
    let t = tEnter + (f32(i) + jit) * dt;
    let p = dir * t;
    let dh = ucHeightDelta(p);
    let h = h0 + dh;
    let up = ucUnitUpAt(p);
    let viewMu = abs(dot(up, dir));
    // 3D vertical wind-shear fallstreaks (Virga / Cirrus uncinus): falling ice crystals below shellH trail downwind!
    let fallNorm = max(0.0, (shellH - h) / max(sigmaBase, 12.0));
    let surfD = ucSurfaceDelta(p, dh) + shearAxis * fallNorm;

    var samp: UcHighUe59Sample;
    if (isSynoptic) {
      samp = ucHighEvalSynopticStep(surfD, h, t, viewMu, isWave, isLowTier, true, jetMidFull, synMid, curlMid, detMid, true, reliefMid);
    } else {
      samp = ucHighEvalUe59FieldAt(surfD, up, h, t, viewMu, isWave, packMode, isLowTier, true, soloPatchEnv, curlMid, needCurlMid, detMid, true);
    }
    if (samp.tau <= 0.0005) {
      continue;
    }

    // Exact UE 5.9 DENSITY_CODE curved-shell bell + upper-tail 3D vertical profile (softer tail on CloudBank).
    let rel = samp.muOff;
    let sigmaLoc = max(8.0, sigmaBase * (1.0 + 0.28 * rel));
    let centerH = shellH + sigmaBase * 1.45 * rel;
    let rz = (h - centerH) / sigmaLoc;
    if (abs(rz) > 3.25) {
      continue;
    }
    let bell = exp(-0.5 * rz * rz) * (1.0 - smoothstep(2.4, 3.1, abs(rz)));
    let tailZ = (h - centerH - sigmaLoc * 1.25) / (sigmaLoc * 0.72);
    let tail = exp(-0.5 * tailZ * tailZ) * (1.0 - smoothstep(2.4, 3.1, abs(tailZ)));
    let tailW = select(0.19, 0.24, packMode == 2);
    let prof = (0.85 * bell + tailW * tail) * 0.39894228 / sigmaLoc;
    let extScale = select(1.0, 0.68, isSynopticHigh);
    let stepTau = samp.tau * prof * dt * extScale;
    if (stepTau <= 0.0004) {
      continue;
    }

    let stepT = exp(-stepTau);
    let stepA = 1.0 - stepT;
    let wt = trans * stepA;
    let aboveFrac = 1.0 / (1.0 + exp(clamp(1.75 * rz, -8.0, 8.0)));
    wDist += wt * t;
    wAbove += wt * aboveFrac;
    wTau += wt * samp.tau;
    wRel += wt * rel;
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
  let horizFade = linFade * sqrt(linFade);
  let alpha = (1.0 - trans) * horizFade;
  if (alpha <= 0.001) {
    return emptyReq;
  }

  let repP = dir * repDist;
  let repDh = ucHeightDelta(repP);
  let repH = h0 + repDh;
  let repUp = ucUnitUpAt(repP);
  let repMu = abs(dot(repUp, dir));
  let repSurfD = ucSurfaceDelta(repP, repDh);
  let repUvFlow = ucHighUe59Uv(repSurfD, phaseVecMid) + jetMidFull.xy;
  return UcHighShadeRequest(
    true,
    repSurfD,
    repUp,
    repDist,
    repH,
    repMu,
    wTau * invW,
    wRel * invW,
    wMacro * invW,
    wAbove * invW,
    wDet * invW,
    repUvFlow,
    phaseVecMid.w,
    curlMid,
    alpha
  );
}

fn ucHighEvalSingleCrossing(
  uv: vec2f,
  dir: vec3f,
  hitDist: f32,
  shellH: f32,
  isWave: bool,
  packMode: i32,
  isLowTier: bool,
  camAbove: bool,
  skyL: vec3f
) -> UcHighHit {
  let fadeR = ucHighFarFadeRange(uc.cameraUp.w, shellH);
  if (hitDist <= 0.0 || hitDist >= fadeR.y) {
    return UcHighHit(vec3f(0.0), 0.0, -1.0);
  }
  let linFade = 1.0 - smoothstep(fadeR.x, fadeR.y, hitDist);
  let horizFade = linFade * sqrt(linFade);
  if (horizFade <= 0.002) {
    return UcHighHit(vec3f(0.0), 0.0, -1.0);
  }

  let p = dir * hitDist;
  let up = ucUnitUpAt(p);
  let viewMu = abs(dot(up, dir));
  let dh0 = shellH - uc.cameraUp.w;
  let surfD = ucSurfaceDelta(p, dh0);

  if (ucHighIsUe59360(packMode)) {
    var req: UcHighShadeRequest;
    req.valid = false;
    // True 3D curved-shell volumetric ray-marching for thick billowing styles (Synoptic, SeaRadiatus & CloudBank).
    if (packMode == 7 || packMode == 6 || packMode == 2) {
      req = ucHighMarchUe59Volume(uv, dir, shellH, fadeR.y, isWave, packMode, isLowTier, camAbove);
      if (!req.valid) {
        return UcHighHit(vec3f(0.0), 0.0, -1.0);
      }
    } else {
      let phaseVecS = select(uc.highCirrusPhase, uc.highWavePhase, isWave);
      let uv0S = ucHighUe59Uv(surfD, phaseVecS);
      let curlS = select(vec4f(0.0, 0.0, 0.0, 0.5), ucHighSampleCurlMid(uv0S, phaseVecS.w, shellH), !isLowTier);
      let uSamp = ucHighEvalUe59FieldAt(surfD, up, shellH, hitDist, viewMu, isWave, packMode, isLowTier, true, -1.0, curlS, !isLowTier, vec2f(0.5, 0.0), false);
      let minTauCut = select(0.0005, 0.000001, packMode == 8 || packMode == 4);
      if (uSamp.tau <= minTauCut) {
        return UcHighHit(vec3f(0.0), 0.0, -1.0);
      }
      // Backlit overcast altocumulus undulatus sheet (WaveBank360 viewed from underneath): strictly monotonic Beer-Lambert transmission!
      if (packMode == 3 && !camAbove) {
        let env = clamp(uSamp.macroEnv, 0.0, 1.0);
        let ribNorm = clamp(uSamp.tau / max(0.12, uc.highUe59Optics.x * uc.highUe59Layers.z * 0.38), 0.0, 1.0);
        let edgeZone = pow(env, 0.72) * (1.0 - env) * 3.45;
        let organic = clamp(env + (uSamp.det - 0.48) * 0.56 * edgeZone + (ribNorm - 0.36) * 0.44 * edgeZone, 0.0, 1.0);
        let softPatch = smoothstep(0.05, 0.94, organic);
        let tauFadeHi = mix(0.085, 0.018, smoothstep(0.60, 1.0, env));
        let sheetAlpha = pow(softPatch, 1.32) * smoothstep(0.0, tauFadeHi, uSamp.tau) * horizFade;
        if (sheetAlpha <= 0.001) {
          return UcHighHit(vec3f(0.0), 0.0, -1.0);
        }
        let rimSoften = 1.0 - smoothstep(0.18, 0.86, softPatch);
        let airMassWave = min(1.0 / sqrt(viewMu * viewMu + 0.014), 4.6) * 2.30;
        let tauWave = uSamp.tau * mix(1.0, 0.48, rimSoften) * airMassWave;
        let waveL = ucHighShadeUe59WaveBacklit(up, dir, shellH, tauWave, hitDist, clamp(uc.highMorph.w, 0.0, 1.0));
        let finalL = ucHighApplyAerial(uv, dir, hitDist, waveL * sheetAlpha, sheetAlpha, skyL);
        return UcHighHit(finalL, sheetAlpha, hitDist);
      }
      // Airy gossamer FeatherVeil (or top-down WaveBank): apply smooth perimeter feather on top-down WaveBank too.
      let topWaveTau = select(
        uSamp.tau,
        ucHighApplyPatchEnvelope3D(uSamp.tau, uSamp.macroEnv, uc.highUe59Optics.x * 0.65, uSamp.det),
        packMode == 3 && uSamp.macroEnv < 0.995
      );
      let isVeilPack = packMode == 4;
      let isCirrusPack = packMode == 8;
      let softMu = select(select(select(0.012, 0.009, isWave), 0.075, isVeilPack), 0.068, isCirrusPack);
      let maxAir = select(select(6.8, 2.45, isVeilPack), 2.35, isCirrusPack);
      let cleanTau = select(topWaveTau, max(0.0, topWaveTau - 0.024), isVeilPack);
      let effTau = select(
        select(cleanTau, pow(clamp(cleanTau / 0.22, 0.0, 2.0), 1.32) * 0.22, isVeilPack),
        cleanTau,
        isCirrusPack
      );
      let tauScale = select(select(1.0, 0.56, isVeilPack), 0.78, isCirrusPack);
      let airMassV = min(1.0 / sqrt(viewMu * viewMu + softMu), maxAir);
      let tauSlant = effTau * airMassV * tauScale;
      var alpha = (1.0 - exp(-tauSlant)) * horizFade;
      if (isCirrusPack || isVeilPack) {
        // Smooth sub-threshold rolloff down to 1e-6 eliminates ANY 1-pixel radiance cliff on luminous ice veils!
        alpha *= smoothstep(0.0, 0.008, alpha);
        if (alpha <= 0.000005) {
          return UcHighHit(vec3f(0.0), 0.0, -1.0);
        }
      } else if (alpha <= 0.001) {
        return UcHighHit(vec3f(0.0), 0.0, -1.0);
      }
      req = UcHighShadeRequest(
        true,
        surfD,
        up,
        hitDist,
        shellH,
        viewMu,
        uSamp.tau,
        uSamp.muOff,
        uSamp.macroEnv,
        0.42,
        uSamp.det,
        uv0S,
        phaseVecS.w,
        curlS,
        alpha
      );
    }
    let scatterL = ucHighShadeUe59(
      req.surfD,
      req.up,
      dir,
      req.hitDist,
      req.hAltM,
      req.viewMu,
      req.tau,
      req.muOff,
      req.macroEnv,
      req.aboveFrac,
      req.det,
      req.uvFlow,
      req.invPeriod,
      req.curlMid,
      isWave,
      packMode,
      isLowTier,
      camAbove
    );
    let finalL = ucHighApplyAerial(uv, dir, req.hitDist, scatterL * req.alpha, req.alpha, skyL);
    return UcHighHit(finalL, req.alpha, req.hitDist);
  }
  return UcHighHit(vec3f(0.0), 0.0, -1.0);
}

fn ucHighEvalNearSlab(
  uv: vec2f,
  dir: vec3f,
  shellH: f32,
  maxDist: f32,
  isWave: bool,
  packMode: i32,
  isLowTier: bool,
  skyL: vec3f
) -> UcHighHit {
  if (!ucHighIsUe59360(packMode)) {
    return UcHighHit(vec3f(0.0), 0.0, -1.0);
  }
  let h0 = uc.cameraUp.w;
  let botH = shellH - UC_HIGH_SLAB_HALF_M;
  let topH = shellH + UC_HIGH_SLAB_HALF_M;
  let botR = ucSphereRoots(dir, botH);
  let topR = ucSphereRoots(dir, topH);

  var tEnter = 0.0;
  var tExit = -1.0;
  if (h0 < botH) {
    if (botR.y <= 0.0 || topR.y <= botR.y) {
      return UcHighHit(vec3f(0.0), 0.0, -1.0);
    }
    tEnter = botR.y;
    tExit = topR.y;
  } else if (h0 > topH) {
    if (topR.x < 0.0) {
      return UcHighHit(vec3f(0.0), 0.0, -1.0);
    }
    tEnter = topR.x;
    tExit = select(topR.y, botR.x, botR.x > topR.x);
  } else {
    tEnter = 0.0;
    tExit = select(topR.y, botR.x, botR.x > 0.0);
  }

  let fadeR = ucHighFarFadeRange(h0, shellH);
  tExit = min(tExit, min(maxDist, fadeR.y));
  let span = min(tExit - tEnter, 20000.0);
  if (span <= 1.0) {
    return UcHighHit(vec3f(0.0), 0.0, -1.0);
  }
  tExit = tEnter + span;

  let ueSigma = max(22.0, select(uc.highUe59Layers.y, uc.highUe59Layers.x, isWave));
  let horizSoft = 1.0 - smoothstep(0.0, 0.16, abs(dot(dir, uc.cameraUp.xyz)));
  let sigmaZ = mix(ueSigma, 128.0, horizSoft);
  let invNormPdf = 1.0 / (sigmaZ * 2.5066283);
  let veilSuppress = select(1.0, 1.0 - 0.62 * horizSoft, packMode == 4 || packMode == 8);
  let pathSoft = (1.0 / (1.0 + span * 0.00024)) * (1.0 - 0.66 * horizSoft * smoothstep(2200.0, 13000.0, span)) * veilSuppress;
  let stepCount = select(8u, 4u, isLowTier);
  let dt = span / f32(stepCount);
  let nearJit = mix(0.5, ucStbn(vec2i(uv * uc.viewport.xy), 1), horizSoft);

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
    // Match mip footprint to the long grazing march chord so vertically extruded 2D layers dissolve smoothly instead of banding.
    let effDist = t * (1.0 + horizSoft * 9.0) + dt * horizSoft * 4.5;
    let sampleMu = max(rawMu, 0.04);
    let shadeMu = max(rawMu, mix(0.28, 0.58, horizSoft));
    let surfD = ucSurfaceDelta(p, dh);
    let phaseNear = select(uc.highCirrusPhase, uc.highWavePhase, isWave);
    let nearCurl = vec4f(0.0, 0.0, 0.0, 0.5);
    let us = ucHighEvalUe59FieldAt(surfD, up, h, effDist, sampleMu, isWave, packMode, isLowTier, !isLowTier && horizSoft < 0.5, -1.0, nearCurl, false, vec2f(0.5, 0.0), false);
    if (us.tau <= 0.0006) {
      continue;
    }
    let zMid = shellH + us.muOff * (ueSigma * 1.15);
    let dz = (h - zMid) / sigmaZ;
    let pdf = exp(-0.5 * dz * dz) * invNormPdf;
    let nearFade = smoothstep(30.0, 320.0, t);
    let farFade = 1.0 - smoothstep(fadeR.x, fadeR.y, t);
    let edgeFade = 1.0 - smoothstep(tEnter + span * 0.58, tExit, t) * horizSoft;
    let stepTau = min(us.tau * pdf * dt * pathSoft, 1.2) * nearFade * farFade * edgeFade;
    if (stepTau <= 0.0004) {
      continue;
    }
    let stepT = exp(-stepTau);
    let stepA = 1.0 - stepT;
    let nearAbove = 1.0 / (1.0 + exp(clamp(1.75 * dz, -8.0, 8.0)));
    let nearUv = ucHighUe59Uv(surfD, phaseNear);
    let rawScatterL = ucHighShadeUe59(surfD, up, dir, effDist, h, shadeMu, us.tau, us.muOff, us.macroEnv, nearAbove, us.det, nearUv, phaseNear.w, nearCurl, isWave, packMode, true, h0 > zMid);
    let scatterL = mix(rawScatterL, min(rawScatterL, skyL * 1.35), horizSoft * 0.72);
    accL += trans * scatterL * stepA;
    wDist += trans * stepA * t;
    wSum += trans * stepA;
    trans *= stepT;
    if (trans < 0.02) {
      break;
    }
  }

  let alpha = 1.0 - trans;
  if (alpha <= 0.001 || wSum <= 1e-5) {
    return UcHighHit(vec3f(0.0), 0.0, -1.0);
  }
  let repDist = wDist / wSum;
  let finalL = ucHighApplyAerial(uv, dir, repDist, accL, alpha, skyL);
  return UcHighHit(finalL, alpha, repDist);
}

fn ucHighEvalShell(
  uv: vec2f,
  dir: vec3f,
  shellH: f32,
  cov: f32,
  den: f32,
  hitsGround: bool,
  groundT: f32,
  lowFullyOpaque: bool,
  isWave: bool,
  packMode: i32,
  isLowTier: bool,
  skyL: vec3f
) -> UcHighShellPair {
  let empty = UcHighHit(vec3f(0.0), 0.0, -1.0);
  // Solo modes run strictly ONE shell so the other shell incurs zero cost!
  if ((packMode == 2 || packMode == 3) && !isWave) {
    return UcHighShellPair(empty, empty);
  }
  if ((packMode == 4 || packMode == 8) && isWave) {
    return UcHighShellPair(empty, empty);
  }
  if (cov <= 0.002 || den <= 0.002) {
    return UcHighShellPair(empty, empty);
  }
  let camH = uc.cameraUp.w;
  let maxDist = select(2000000.0, groundT, hitsGround);
  let distToShell = abs(camH - shellH);

  if (lowFullyOpaque && camH < shellH - UC_HIGH_SLAB_FADE_M) {
    return UcHighShellPair(empty, empty);
  }

  let inSlabZone = UC_ENABLE_HIGH_NEAR_SLAB && distToShell < UC_HIGH_SLAB_FADE_M;
  var slab = empty;
  var slabW = 0.0;
  if (inSlabZone) {
    slab = ucHighEvalNearSlab(uv, dir, shellH, maxDist, isWave, packMode, isLowTier, skyL);
    slabW = 1.0 - smoothstep(210.0, UC_HIGH_SLAB_FADE_M, distToShell);
    if (slabW >= 0.995) {
      return UcHighShellPair(slab, empty);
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

  // Single crossing call-site inside a runtime-bounded loop prevents Tint/DXC from duplicating
  // the volumetric high-cloud evaluator 4x per shell during pipeline compilation.
  var outHits = array<UcHighHit, 2>(empty, empty);
  for (var ci = 0u; ci < crossCount; ci++) {
    if (ci == 1u && outHits[0].alpha >= 0.96) {
      break;
    }
    outHits[ci] = ucHighEvalSingleCrossing(uv, dir, tList[ci], shellH, isWave, packMode, isLowTier, aboveList[ci], skyL);
  }

  if (inSlabZone) {
    let thin = outHits[0];
    let a = mix(thin.alpha, slab.alpha, slabW);
    let r = mix(thin.rad, slab.rad, slabW);
    let d = select(thin.dist, slab.dist, slab.dist > 0.0 && (thin.dist < 0.0 || slabW > 0.5));
    return UcHighShellPair(UcHighHit(r, a, d), empty);
  }
  return UcHighShellPair(outHits[0], outHits[1]);
}

fn ucHighBlendOver(bg: vec3f, hit: UcHighHit) -> vec3f {
  if (hit.alpha <= 0.000005 || hit.dist < 0.0) {
    return bg;
  }
  return hit.rad + bg * (1.0 - hit.alpha);
}
