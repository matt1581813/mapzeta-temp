// Unified single-layer density field (9091d04 visual motherbase + lossless modern engineering upgrades):
//   - Macro layout: real local_weather.png (broad cumulus fleets, connected decks, clear blue lanes)
//   - Dimensional profile: flat realistic condensation base (LCL), horizontal cumulus aspect ratio (~2.5:1),
//     bold attached hanging underside bolsters on maritime overcast/stratocumulus decks, and smoothly domed
//     crowns so 3D Worley always sculpts billowing turrets across tops and flanks.
//   - Multi-3D-texture cauliflower sculpting (normalized dynamic ranges, silky volumetric edges, zero sand grain):
//       shape.bin (128^3 R8 Perlin-Worley) + weather_noise_64.rgba8 (64^3 RGBA8 Worley FBM)
//       + 64^3 baked detail volume (ucDetailTex) + turbulence.png (local ENU base wisps)
//   - M2 Towering Hero VDB Cumulus Congestus (Nubis^3 architecture):
//       2x2 atlas of 128x128x96 RG8 (256x256x96 = 12.0 MB, real fluid VDB hero clouds):
//       R = crisp fluid density, G = 18-direction pre-baked hemispherical internal AO,
//       full 3-tap L1 intra-tower sun shadow (120 / 390 / 1120 m), and close-up procedural cauliflower carving.

struct UcDensityEval {
  sigma: f32,
  dimProfile: f32,
  heightFrac: f32,
  macroCov: f32,
  cloudType: f32,
  vdbAo: f32,
  vdbSunTau: f32,
  vdbWeight: f32,
  baseRelief: f32,
  inHeroBounds: u32,
};

struct UcVdbHeroSample {
  density: f32,
  ao: f32,
  densScale: f32,
  detailType: f32,
  vz: f32,
  sunTau: f32,
  presence: f32,
  inBounds: u32,
};

// Single-layer world-locked, non-repeating 1-CELL Nubis^3 NVDF lookup (supports 4x4 16-tile RGBA8 NVDF & legacy 2x2 RG8).
// Shares exact spawnCap, halfSpan, jitterSpan, deckGate, and heroBounds with ucHeroUpperSkip & ucHeroEnvelopeActiveWithCtx.
fn ucSampleVdbLayer(
  f: UcHeroFace,
  h: f32,
  surfDist: f32,
  distM: f32,
  targetCov: f32,
  vdbW: f32,
  lightDir: vec3f,
  n: vec3f,
  withSunShadow: bool,
  gCtx: UcGlobalLowCtx,
  layerId: u32
) -> UcVdbHeroSample {
  let empty = UcVdbHeroSample(0.0, 1.0, 1.0, 0.85, 0.0, 0.0, 0.0, 0u);
  let isL1 = layerId == 1u;
  if (isL1 && surfDist >= 62000.0) {
    return empty;
  }
  let invCell = uc.vdbCellFrac.w;
  let p0 = f.frac2 + f.delta2 * invCell;
  // Exact Gaussian-integer matrix M2 = [[2, -1], [1, 2]] (26.565 deg orthogonal rotation, sqrt(5) scale -> ~3.40 km cells,
  // 100% Float64-locked modulo 1024 with ZERO camera-motion swimming!).
  let p = select(p0, vec2f(2.0 * p0.x - p0.y, p0.x + 2.0 * p0.y), isL1);
  let cell = floor(p);
  let b0 = vec2i(f.baseId2);
  let baseInt = select(b0, vec2i(2 * b0.x - b0.y, b0.x + 2 * b0.y), isL1);
  let cid = (baseInt + vec2i(cell)) & vec2i(1023);
  let saltFace = select(f.faceId, f.faceId ^ 19u, isL1);
  let hA = ucHashCell2(cid, saltFace);
  if (hA.w > ucHeroCellSpawnCapLayer(cid, layerId, targetCov)) {
    return empty;
  }
  let hB = ucHashCell2(cid + vec2i(317, 613), saltFace ^ 7u);
  let isNvdf16 = ucHasNubis16Atlas();
  let halfSpan = ucHeroHalfSpanLayer(hB.x, layerId);
  let jitterSpan = max(0.014, 0.985 - 2.0 * halfSpan);
  let center = cell + vec2f(0.5) + (hA.xy - vec2f(0.5)) * jitterSpan;
  let diff = p - center;
  let maxR = halfSpan * 0.97;
  if (dot(diff, diff) >= maxR * maxR) {
    return empty;
  }

  let tIdx = ucHeroSelectTileLayer(hA.w, hB.z, layerId);
  let weatherConvW = ucHeroConvectiveGate(tIdx, gCtx);
  if (weatherConvW <= 0.004) {
    return empty;
  }
  let hBounds = ucHeroBoundsLayerM(tIdx, hB.x, hB.z, hB.w, vdbW, invCell, surfDist, layerId);
  let heroBase = hBounds.x;
  let heroTop = hBounds.y;
  let heroH = max(500.0, heroTop - heroBase);
  let vz = (h - heroBase) / heroH;
  if (vz <= 0.008 || vz >= 0.992) {
    return empty;
  }

  let yaw = hA.z * 6.2831853;
  let cy = cos(yaw);
  let sy = sin(yaw);
  let invSpan = 0.5 / halfSpan;
  let flipped = hB.y > 0.5;
  var lu = (diff.x * cy - diff.y * sy) * invSpan;
  let lv = (diff.x * sy + diff.y * cy) * invSpan;
  if (flipped) {
    lu = -lu;
  }
  // Gentle altitude wind-shear lean (kept strictly inside the 6-voxel zero padding of 16-tile NVDFs -> 0.0% box slicing!).
  let shearShift = pow(max(0.0, vz - 0.16), 1.35) * select(0.085, 0.028, isNvdf16);
  let luS = lu - shearShift;
  let lvS = lv - shearShift * 0.45;
  if (abs(luS) >= 0.485 || abs(lvS) >= 0.485) {
    return UcVdbHeroSample(0.0, 1.0, 1.0, 0.85, vz, 0.0, 0.0, 1u);
  }

  let centerP0 = select(center, vec2f(2.0 * center.x + center.y, -center.x + 2.0 * center.y) * 0.2, isL1);
  let centerDelta2 = (centerP0 - f.frac2) / invCell;
  let cellDeck = ucSampleFaceDeckAt(centerDelta2, f.faceAxis);
  let deckGate = ucHeroDeckGateLayer(cellDeck, targetCov, layerId);
  if (deckGate <= 0.004) {
    return empty;
  }

  // Real fluid NVDF tiles already bake natural flared bases; avoid radial stretching near the tile edge!
  let flareAmt = select(select(0.18, 0.0, isNvdf16), 0.0, isL1);
  let baseFlare = 1.0 - flareAmt * pow(1.0 - smoothstep(0.0, 0.34, vz), 1.55);
  let uMod = clamp(luS * baseFlare, -0.495, 0.495);
  let vMod = clamp(lvS * baseFlare, -0.495, 0.495);

  let atlasDims = max(vec3f(1.0), vec3f(textureDimensions(ucVdbAtlasTex, 0)));
  let atlasPad = vec3f(1.0, 1.0, 0.5) / atlasDims;
  let padU = atlasPad.x * select(2.0, 4.0, isNvdf16);
  let padV = atlasPad.y * select(2.0, 4.0, isNvdf16);
  let padW = atlasPad.z;
  let invGrid = select(0.5, 0.25, isNvdf16);
  let tCol = f32(select(tIdx & 1u, tIdx & 3u, isNvdf16));
  let tRow = f32(select(tIdx >> 1u, tIdx >> 2u, isNvdf16));
  let uLoc = clamp(uMod + 0.5, padU, 1.0 - padU);
  let vLoc = clamp(vMod + 0.5, padV, 1.0 - padV);
  let wLoc = clamp(vz, padW, 1.0 - padW);
  let uvw = vec3f((tCol + uLoc) * invGrid, (tRow + vLoc) * invGrid, wLoc);
  let rgba = textureSampleLevel(ucVdbAtlasTex, ucClampLinear, uvw, 0.0);

  let distFade = 1.0 - smoothstep(select(58000.0, 38000.0, isL1), select(90000.0, 62000.0, isL1), surfDist);
  let pres = smoothstep(0.0, 0.25, vdbW) * distFade * f.domW * deckGate * weatherConvW;
  let rawD = rgba.r;
  if (rawD <= 0.004 || pres <= 0.002) {
    return UcVdbHeroSample(0.0, 1.0, 1.0, 0.85, vz, 0.0, 0.0, 1u);
  }
  let aoVal = clamp(rgba.g, 0.06, 1.0);
  let densScale = select(1.0, clamp(rgba.b, select(0.28, 0.38, isL1), 1.0), isNvdf16);
  let detType = select(0.85, clamp(rgba.a, 0.05, 1.0), isNvdf16);

  var sunTau = 0.0;
  if (withSunShadow && rawD > 0.020 && distM < select(72000.0, 48000.0, isL1)) {
    let l2 = select(f.light2, vec2f(2.0 * f.light2.x - f.light2.y, f.light2.x + 2.0 * f.light2.y), isL1);
    var sdu = (l2.x * cy - l2.y * sy) * invCell * invSpan;
    let sdv = (l2.x * sy + l2.y * cy) * invCell * invSpan;
    if (flipped) {
      sdu = -sdu;
    }
    let stepUvw = vec3f(sdu, sdv, dot(lightDir, n) / heroH);
    let baseLoc = vec3f(uLoc, vLoc, wLoc);
    // 4-tap deep internal shadow on Layer-0 citadels (up to 3.5 km optical path) + 3-tap on Layer-1 companions:
    // gives backlit Burning Shores cloud cores genuine heavy dark slate-purple opacity while rims stay blazing bright!
    let tapN = select(4u, 3u, isL1);
    var acc = 0.0;
    for (var k = 0u; k < tapN; k++) {
      let sDist = select(
        select(select(select(110.0, 340.0, k == 1u), 960.0, k == 2u), 2150.0, k == 3u),
        select(select(85.0, 270.0, k == 1u), 740.0, k == 2u),
        isL1
      );
      let sWidth = select(
        select(select(select(160.0, 380.0, k == 1u), 880.0, k == 2u), 1450.0, k == 3u),
        select(select(140.0, 340.0, k == 1u), 720.0, k == 2u),
        isL1
      );
      let qLoc = baseLoc + stepUvw * sDist;
      if (qLoc.x > padU && qLoc.x < 1.0 - padU &&
          qLoc.y > padV && qLoc.y < 1.0 - padV &&
          qLoc.z > padW && qLoc.z < 1.0 - padW) {
        let qUvw = vec3f((tCol + qLoc.x) * invGrid, (tRow + qLoc.y) * invGrid, qLoc.z);
        let qRgba = textureSampleLevel(ucVdbAtlasTex, ucClampLinear, qUvw, 0.0);
        let qd = select(
          mzRemap(qRgba.r, 0.04, 0.86),
          pow(clamp(qRgba.r * mix(0.52, 1.0, qRgba.b), 0.0, 1.0), 0.70),
          isNvdf16
        );
        acc += qd * sWidth;
      } else {
        break;
      }
    }
    sunTau = acc * pres * UC_PEAK_SIGMA_BASE * uc.cloudShape.y * 1.92;
  }

  return UcVdbHeroSample(rawD, aoVal, densScale, detType, vz, sunTau, pres, 1u);
}

// Multi-layer Nubis^3 voxel cloudscape sampler: combines Layer 0 (colossal citadels & baroque boulders)
// with Layer 1 (26.565-deg rotated staggered mid/low 3D cumuli & floating bridges) with 0 texture reads outside hulls.
fn ucSampleVdbHero(
  surfDelta: vec3f,
  n: vec3f,
  h: f32,
  distM: f32,
  lightDir: vec3f,
  withSunShadow: bool,
  gCtx: UcGlobalLowCtx
) -> UcVdbHeroSample {
  let empty = UcVdbHeroSample(0.0, 1.0, 1.0, 0.85, 0.0, 0.0, 0.0, 0u);
  let vdbW = ucEffectiveVdbWeight();
  if (vdbW <= 0.001 || distM >= 104000.0 || h < uc.shell.x - 100.0 || h > ucCloudTopAlt()) {
    return empty;
  }
  let targetCov = gCtx.macroA.x;
  if (targetCov <= 0.04) {
    return empty;
  }
  let f = ucResolveHeroFace(surfDelta, n, lightDir);
  if (f.domW <= 0.002) {
    return empty;
  }
  let surfDist = length(surfDelta);
  let s0 = ucSampleVdbLayer(f, h, surfDist, distM, targetCov, vdbW, lightDir, n, withSunShadow, gCtx, 0u);
  if (!ucHasNubis16Atlas() || surfDist >= 62000.0) {
    return s0;
  }
  let s1 = ucSampleVdbLayer(f, h, surfDist, distM, targetCov, vdbW, lightDir, n, withSunShadow, gCtx, 1u);
  let inB = s0.inBounds | s1.inBounds;
  let d0 = s0.density * s0.presence;
  let d1 = s1.density * s1.presence;
  if (d0 <= 0.001 && d1 <= 0.001) {
    return UcVdbHeroSample(0.0, 1.0, 1.0, 0.85, max(s0.vz, s1.vz), 0.0, 0.0, inB);
  }
  if (d1 <= 0.001) {
    return UcVdbHeroSample(s0.density, s0.ao, s0.densScale, s0.detailType, s0.vz, s0.sunTau, s0.presence, inB);
  }
  if (d0 <= 0.001) {
    return UcVdbHeroSample(s1.density, s1.ao, s1.densScale, s1.detailType, s1.vz, s1.sunTau, s1.presence, inB);
  }
  // Smooth organic Nubis^3 "frankencloud" fusion when a Layer-1 cloud overlaps a Layer-0 citadel!
  let w1 = clamp(d1 / max(1e-4, d0 + d1), 0.0, 1.0);
  let mergedP = clamp(mzSmoothMax(s0.density, s1.density, 0.12), 0.0, 1.0);
  let mergedAo = min(s0.ao, s1.ao) * 0.65 + mix(s0.ao, s1.ao, w1) * 0.35;
  return UcVdbHeroSample(
    mergedP,
    clamp(mergedAo, 0.06, 1.0),
    mix(s0.densScale, s1.densScale, w1),
    mix(s0.detailType, s1.detailType, w1),
    mix(s0.vz, s1.vz, w1),
    s0.sunTau + s1.sunTau,
    max(s0.presence, s1.presence),
    inB
  );
}

fn ucEvalTierProfile(
  h: f32,
  layerBase: f32,
  thickness: f32,
  cov: f32,
  cType: f32,
  solidCore: f32,
  isHumilis: bool
) -> vec2f {
  if (cov <= 0.002 || thickness <= 80.0 || h <= layerBase || h >= layerBase + thickness) {
    return vec2f(0.0, 0.0);
  }
  let hf = (h - layerBase) / thickness;
  // Horizon Forbidden West (Nubis^3) soft dimensional profile:
  //   - Flat LCL base (0..8%) and broad rounded shoulders (topStart 0.48..0.64)
  //   - Peak capped gently at 0.88 (NOT a hard 0.96 2.5D egg shell!) so full-range 3D Perlin-Worley carves
  //     deep 3D spherical overhangs, waist indentations, and multi-tiered cauliflower domes right through the shell!
  let stratMask = smoothstep(0.14, 0.46, solidCore);
  // Broad flat-ish LCL base with bulging mid-body shoulders (NOT a cone and NOT a rigid vertical slab!).
  // Strong 3D curl-warped Perlin-Worley carves deep overhanging turrets, pinched waists & floating side puffs inside this dome.
  let baseRamp = smoothstep(0.0, mix(0.11, 0.08, stratMask), hf);
  let convTopStart = mix(0.28, 0.44, cType);
  let topStart = mix(convTopStart, 0.54, stratMask);
  let uTop = clamp((hf - topStart) / max(0.22, 1.0 - topStart), 0.0, 1.0);
  let topCurve = sqrt(max(0.0, 1.0 - uTop * uTop));
  let vertEnv = baseRamp * topCurve;
  let covDrive = mzRemap(cov, (1.0 - vertEnv) * mix(0.78, 0.78, stratMask), 1.02);
  let humilisTrim = select(1.0, 1.0 - 0.06 * smoothstep(0.62, 0.98, hf), isHumilis);
  let dimProfile = clamp(covDrive * vertEnv * humilisTrim, 0.0, 0.92);
  return vec2f(dimProfile, hf);
}

// Conservative lower base-offset floor per specialized cloud regime
// (accounts for 9091d04 large-deck hanging underside bolsters so coarse skip never clips bolster bottoms).
fn ucBaseFloorOffsetM() -> f32 {
  if (uc.shell.y - uc.shell.x < 380.0) {
    return -180.0;
  }
  if (UC_DRIVEN_DECK) {
    return -140.0;
  }
  if (UC_HUMILIS_ONLY) {
    return -120.0;
  }
  return -180.0;
}

// Multi-tier analytic dimensional profile (zero 3D texture reads; drives conservative coarse skip).
fn ucDimensionalProfile(h: f32, weather: UcMacroWeather) -> vec4f {
  if (weather.coverage <= 0.002 && weather.subCov <= 0.002) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let regime = select(i32(uc.lowRegime.x + 0.5), 0, UC_HUMILIS_ONLY);
  let solidCore = select(uc.lowRegime.z, 0.0, UC_HUMILIS_ONLY);
  let hasLowerBolster = !UC_HUMILIS_ONLY && (uc.lowRegime.w < 0.0);
  let fullSpan = max(350.0, uc.shell.y - uc.shell.x);
  let base0 = clamp(uc.shell.x + weather.baseOffsetM, uc.shell.x - 180.0, uc.shell.y - 380.0);
  let avail0 = max(340.0, uc.shell.y - base0);
  let deckHeightW = select(smoothstep(0.08, 0.42, solidCore), 0.0, UC_HUMILIS_ONLY);
  let convMinFrac = select(mix(0.18, mix(0.28, 0.36, solidCore), deckHeightW), 0.18, regime == 2);
  let minHeightFrac = select(convMinFrac, 0.24, UC_HUMILIS_ONLY);
  let scSpan = 0.44 + 0.32 * smoothstep(0.18, 0.92, weather.cloudType) + 0.18 * smoothstep(0.26, 0.94, weather.coverage);
  let convMaxSpan = select(0.94, 0.98, regime == 2);
  let maxSpan0 = select(select(select(select(convMaxSpan, scSpan, regime == 3), 0.78, regime == 4), 0.94, regime == 5), 0.90, UC_HUMILIS_ONLY);
  let covHeightLo = select(
    select(
      mix(0.12, mix(0.32, 0.44, solidCore), deckHeightW),
      0.50,
      regime == 3
    ),
    0.22,
    UC_HUMILIS_ONLY
  );
  let covSpanHi = select(select(0.86, 0.84, regime == 3), 0.78, UC_HUMILIS_ONLY);
  let covScaleRaw = smoothstep(0.08, covSpanHi, weather.coverage);
  let covScale = mix(covScaleRaw, covScaleRaw * covScaleRaw, select(0.45, 0.0, regime >= 3 || UC_HUMILIS_ONLY));
  let typeRiseRaw = smoothstep(0.06, 0.90, weather.cloudType);
  let typeRise = mix(typeRiseRaw, typeRiseRaw * typeRiseRaw, select(0.35, 0.0, regime >= 3 || UC_HUMILIS_ONLY));
  let heightScale0 = mix(minHeightFrac, maxSpan0, typeRise) *
    mix(covHeightLo, 1.0, covScale);
  let minThick0 = select(mix(240.0, 290.0, deckHeightW), 240.0, UC_HUMILIS_ONLY);
  let thick0 = max(minThick0, avail0 * heightScale0);
  let p0 = ucEvalTierProfile(h, base0, thick0, weather.coverage, weather.cloudType, solidCore, UC_HUMILIS_ONLY || regime == 0);
  var p1 = vec2f(0.0, 0.0);
  if (weather.subCov > 0.004) {
    let base1 = clamp(uc.shell.x + weather.subBaseOffsetM, uc.shell.x - 120.0, uc.shell.y - 340.0);
    let minAttachTop = base0 + max(420.0, thick0 * 0.45);
    let bolsterThick = max(minAttachTop - base1, fullSpan * mix(0.48, 0.68, weather.subCov));
    let upperShelfThick = min(740.0, fullSpan * 0.46) * mix(0.72, 1.0, weather.subCov);
    let desiredThick1 = select(upperShelfThick, bolsterThick, hasLowerBolster);
    let thick1 = max(280.0, min(uc.shell.y - base1, desiredThick1));
    let subSolid = select(solidCore * 0.55, solidCore * 0.85, hasLowerBolster);
    let subType = select(0.42, clamp(0.38 + weather.subCov * 0.42, 0.0, 0.92), hasLowerBolster);
    p1 = ucEvalTierProfile(h, base1, thick1, weather.subCov, subType, subSolid, UC_HUMILIS_ONLY || regime == 0);
  }
  let minP = min(p0.x, p1.x);
  let outProf = clamp(select(max(p0.x, p1.x), mzSmoothMax(p0.x, p1.x, 0.14), weather.subCov > 0.004 && minP > 0.0), 0.0, 0.96);
  let subWeight = select(0.0, smoothstep(-0.08, 0.08, p1.x - p0.x), weather.subCov > 0.004);
  let sumP = p0.x + p1.x;
  let outHf = select(
    mix(p0.y, p1.y, subWeight),
    (p0.x * p0.y + p1.x * p1.y) / max(1e-4, sumP),
    minP > 0.001
  );
  let overlapDamp = 1.0 - smoothstep(0.04, 0.30, minP);
  return vec4f(outProf, outHf, subWeight, overlapDamp);
}

// Exact conservative 2D cell + hero bounding cylinder DDA step per layer for upper air above uc.shell.y.
struct UcHeroSkip {
  stepM: f32,
  insideHero: u32,
};

fn ucHeroUpperSkipLayer(
  f: UcHeroFace,
  dir2Base: vec2f,
  localMu: f32,
  h: f32,
  surfDist: f32,
  maxSkipM: f32,
  minAdvanceM: f32,
  targetCov: f32,
  vdbW: f32,
  gCtx: UcGlobalLowCtx,
  layerId: u32
) -> UcHeroSkip {
  let isL1 = layerId == 1u;
  if (isL1 && surfDist >= 62000.0) {
    return UcHeroSkip(maxSkipM, 0u);
  }
  let invCell = uc.vdbCellFrac.w;
  let p0 = f.frac2 + f.delta2 * invCell;
  let p = select(p0, vec2f(2.0 * p0.x - p0.y, p0.x + 2.0 * p0.y), isL1);
  let dir2 = select(dir2Base, vec2f(2.0 * dir2Base.x - dir2Base.y, dir2Base.x + 2.0 * dir2Base.y), isL1);
  let cell = floor(p);
  let tx = select(1e9, (cell.x + select(0.0, 1.0, dir2.x > 0.0) - p.x) / dir2.x, abs(dir2.x) > 1e-10);
  let ty = select(1e9, (cell.y + select(0.0, 1.0, dir2.y > 0.0) - p.y) / dir2.y, abs(dir2.y) > 1e-10);
  let seamCap = select(select(5200.0, 2600.0, isL1), 900.0, f.domW < 0.99);
  let cellExit = min(maxSkipM, min(max(minAdvanceM, min(tx, ty) + 20.0), seamCap));

  if (f.domW <= 0.002) {
    return UcHeroSkip(cellExit, 0u);
  }
  let b0 = vec2i(f.baseId2);
  let baseInt = select(b0, vec2i(2 * b0.x - b0.y, b0.x + 2 * b0.y), isL1);
  let cid = (baseInt + vec2i(cell)) & vec2i(1023);
  let saltFace = select(f.faceId, f.faceId ^ 19u, isL1);
  let hA = ucHashCell2(cid, saltFace);
  if (hA.w > ucHeroCellSpawnCapLayer(cid, layerId, targetCov)) {
    return UcHeroSkip(cellExit, 0u);
  }
  let hB = ucHashCell2(cid + vec2i(317, 613), saltFace ^ 7u);
  let halfSpan = ucHeroHalfSpanLayer(hB.x, layerId);
  let jitterSpan = max(0.014, 0.985 - 2.0 * halfSpan);
  let center = cell + vec2f(0.5) + (hA.xy - vec2f(0.5)) * jitterSpan;
  let diff = p - center;
  let padR = halfSpan * 0.97 + 0.016;
  let a = dot(dir2, dir2);
  let b = dot(diff, dir2);
  let c = dot(diff, diff) - padR * padR;

  var sEnter = 0.0;
  var sExit = cellExit;
  if (c > 0.0) {
    if (b >= 0.0 || a <= 1e-18) {
      return UcHeroSkip(cellExit, 0u);
    }
    let disc = b * b - a * c;
    if (disc <= 0.0) {
      return UcHeroSkip(cellExit, 0u);
    }
    let sq = sqrt(disc);
    sEnter = (-b - sq) / a;
    sExit = (-b + sq) / a;
    if (sEnter >= cellExit) {
      return UcHeroSkip(cellExit, 0u);
    }
  } else if (a > 1e-18) {
    let sq = sqrt(max(0.0, b * b - a * c));
    sExit = (-b + sq) / a;
  }

  let tIdx = ucHeroSelectTileLayer(hA.w, hB.z, layerId);
  if (ucHeroConvectiveGate(tIdx, gCtx) <= 0.004) {
    return UcHeroSkip(cellExit, 0u);
  }
  let centerP0 = select(center, vec2f(2.0 * center.x + center.y, -center.x + 2.0 * center.y) * 0.2, isL1);
  let centerDelta2 = (centerP0 - f.frac2) / invCell;
  let cellDeck = ucSampleFaceDeckAt(centerDelta2, f.faceAxis);
  if (ucHeroDeckGateLayer(cellDeck, targetCov, layerId) <= 0.004) {
    return UcHeroSkip(cellExit, 0u);
  }
  let hBounds = ucHeroBoundsLayerM(tIdx, hB.x, hB.z, hB.w, vdbW, invCell, surfDist, layerId);
  let heroBase = hBounds.x;
  let heroTop = hBounds.y;
  // Provably close the [-0.002, 0.0) grazing-horizon dead gap:
  // on Earth (R = 6.371e6 m), a ray with localMu >= -0.002 drops at most (0.002^2 * R / 2) = 12.74 m before curving up,
  // so h >= heroTop + 20.0 stays strictly >= heroTop + 7.26 m and can NEVER intersect the bounding cylinder!
  if (h >= heroTop + 20.0 && localMu >= -0.002) {
    return UcHeroSkip(cellExit, 0u);
  }
  if (h <= heroBase - 20.0 && localMu <= -0.02) {
    return UcHeroSkip(cellExit, 0u);
  }
  if (h >= heroTop + 20.0 && localMu < -0.002) {
    let dropM = (h - heroTop) / (-localMu);
    let waitM = max(sEnter, dropM);
    if (waitM >= minAdvanceM) {
      return UcHeroSkip(min(maxSkipM, min(cellExit, waitM)), 0u);
    }
  }
  if (sEnter >= minAdvanceM) {
    return UcHeroSkip(min(maxSkipM, sEnter), 0u);
  }
  return UcHeroSkip(min(maxSkipM, max(minAdvanceM, sExit + 20.0)), 1u);
}

fn ucHeroUpperSkip(
  relPos: vec3f,
  dir: vec3f,
  h: f32,
  dh: f32,
  distM: f32,
  maxSkipM: f32,
  minAdvanceM: f32,
  gCtx: UcGlobalLowCtx
) -> UcHeroSkip {
  if (maxSkipM <= 0.0) {
    return UcHeroSkip(0.0, 0u);
  }
  let vdbW = ucEffectiveVdbWeight();
  let targetCov = gCtx.macroA.x;
  if (vdbW <= 0.001 || targetCov <= 0.04 || distM >= 104000.0) {
    return UcHeroSkip(maxSkipM, 0u);
  }
  let n = ucUnitUpAt(relPos);
  let surfDelta = ucSurfaceDelta(relPos, dh);
  let f = ucResolveHeroFace(surfDelta, n, vec3f(0.0, 1.0, 0.0));
  let localMu = dot(dir, n);
  let scale = uc.planet.x / max(1.0, uc.planet.x + h);
  let tangentDir = (dir - n * localMu) * scale;
  let invCell = uc.vdbCellFrac.w;
  var dir2: vec2f;
  if (f.faceAxis == 0u) {
    dir2 = tangentDir.yz * invCell;
  } else if (f.faceAxis == 1u) {
    dir2 = tangentDir.zx * invCell;
  } else {
    dir2 = tangentDir.xy * invCell;
  }
  let surfDist = length(surfDelta);
  let sk0 = ucHeroUpperSkipLayer(f, dir2, localMu, h, surfDist, maxSkipM, minAdvanceM, targetCov, vdbW, gCtx, 0u);
  if (!ucHasNubis16Atlas() || surfDist >= 62000.0) {
    return sk0;
  }
  let sk1 = ucHeroUpperSkipLayer(f, dir2, localMu, h, surfDist, maxSkipM, minAdvanceM, targetCov, vdbW, gCtx, 1u);
  if ((sk0.insideHero | sk1.insideHero) != 0u) {
    return UcHeroSkip(min(sk0.stepM, sk1.stepM), 1u);
  }
  return UcHeroSkip(min(sk0.stepM, sk1.stepM), 0u);
}

// Height-normalized position and distance/altitude gate for evaporative sub-cloud pannus (scud) wisps.
fn ucPannusBandGate(h: f32, distM: f32) -> vec2f {
  if (!ucHasGlobalHydro() || uc.globalCloud.z < 0.5 || uc.cameraUp.w > 11500.0 || distM > 14500.0) {
    return vec2f(0.0);
  }
  let bandBot = max(60.0, uc.shell.x - 420.0);
  let bandTop = uc.shell.x + 20.0;
  if (h < bandBot || h > bandTop) {
    return vec2f(0.0);
  }
  let zNorm = (h - bandBot) / max(120.0, bandTop - bandBot);
  let elevSin = (h - uc.cameraUp.w) / max(100.0, distM);
  let horizGate = select(1.0, smoothstep(0.08, 0.21, elevSin), uc.cameraUp.w < bandBot);
  let distGate = (1.0 - smoothstep(5000.0, 14500.0, distM)) *
    (1.0 - smoothstep(4500.0, 11500.0, uc.cameraUp.w)) *
    horizGate;
  return vec2f(zNorm, distGate);
}

// Dominant-face world-anchored 2D weather lookup at exact integer frequency (zero wrap jump on Float64 phases).
fn ucSamplePannusWeather(surfDelta: vec3f, n: vec3f, freqInt: f32) -> vec2f {
  let an = abs(n);
  let d = surfDelta * (freqInt / max(1.0, uc.shell.z));
  var uv: vec2f;
  if (an.x >= an.y && an.x >= an.z) {
    uv = uc.weatherRotX.xy * freqInt + mzRotate2(d.yz, vec2f(0.92387953, 0.38268343));
  } else if (an.y >= an.x && an.y >= an.z) {
    uv = uc.weatherRotY.xy * freqInt + mzRotate2(d.zx, vec2f(0.70710678, -0.70710678));
  } else {
    uv = uc.weatherRotZ.xy * freqInt + mzRotate2(d.xy, vec2f(0.38268343, 0.92387953));
  }
  return ucSampleWeather(uv, 0.6).rg;
}

fn ucEvaluatePannusEnvelope(surfDelta: vec3f, n: vec3f, h: f32, distM: f32, pState: vec3f) -> f32 {
  if (!UC_ENABLE_GLOBAL_DRIVE || !UC_ENABLE_PANNUS || pState.x <= 0.01) {
    return 0.0;
  }
  let gate = ucPannusBandGate(h, distM);
  if (gate.y <= 0.005) {
    return 0.0;
  }
  let w2 = ucSamplePannusWeather(surfDelta, n, 2.0);
  if (w2.r * 0.68 + w2.g * 0.32 <= 0.44) {
    return 0.0;
  }
  return pState.x * gate.y * smoothstep(0.0, 0.08, gate.x) * 0.16;
}

// World-anchored soft, wispy evaporative fractostratus (pannus/scud) beneath precipitating nimbostratus bases.
fn ucEvaluatePannus(
  surfDelta: vec3f,
  relPos: vec3f,
  n: vec3f,
  h: f32,
  distM: f32,
  footprintM: f32,
  detailMode: u32,
  peakBase: f32,
  pState: vec3f
) -> vec2f {
  if (!UC_ENABLE_GLOBAL_DRIVE || !UC_ENABLE_PANNUS || pState.x <= 0.01) {
    return vec2f(0.0);
  }
  let gate = ucPannusBandGate(h, distM);
  if (gate.y <= 0.005) {
    return vec2f(0.0);
  }
  let zNorm = gate.x;
  let distGate = gate.y;
  let rawWind = uc.localEast.xyz * pState.y + uc.localNorth.xyz * pState.z;
  let windVec = rawWind / max(1e-4, length(rawWind));
  let shearShift = -windVec * ((zNorm - 0.5) * 32.0);
  let w2 = ucSamplePannusWeather(surfDelta + shearShift, n, 2.0);
  let islandRaw = w2.r * 0.68 + w2.g * 0.32;
  let thresh = mix(0.62, 0.48, pState.x);
  let island = smoothstep(thresh, 0.90, islandRaw);
  if (island <= 0.002) {
    return vec2f(0.0);
  }

  let centerZ = mix(0.42, 0.58, smoothstep(0.25, 0.75, w2.g));
  let halfSpan = mix(0.22, 0.34, pState.x) * mix(0.78, 1.12, island);
  let dz = zNorm - centerZ;
  let botFade = smoothstep(-halfSpan, -halfSpan * 0.05, dz) * smoothstep(0.0, 0.18, zNorm);
  let topFade = 1.0 - smoothstep(halfSpan * 0.05, halfSpan * 1.15, dz);
  let vertEnv = botFade * topFade;
  if (vertEnv <= 0.004) {
    return vec2f(0.0);
  }

  var pDen = island * vertEnv;
  if (detailMode != 4u) {
    let windProj = dot(relPos, windVec);
    let stretchedPos = relPos - windVec * (windProj * 0.42) + shearShift;
    let pShapeLod = clamp(0.45 + (footprintM - 16.0) * 0.015, 0.45, 1.6);
    let s0 = mzRemap(
      textureSampleLevel(ucShapeTex, ucRepeatLinear, uc.shapePhase.xyz + stretchedPos * (uc.shapePhase.w * 0.62), pShapeLod).r,
      0.46,
      0.92
    );
    pDen *= mix(0.28, 1.0, smoothstep(0.12, 0.84, s0));
  }
  if (pDen <= 0.001) {
    return vec2f(0.0);
  }
  let softWisps = pow(clamp(pDen, 0.0, 1.0), 1.32);
  let sigma = softWisps * (0.21 * peakBase) * pState.x * distGate;
  let relief = mix(0.46, 0.68, smoothstep(0.05, 0.80, softWisps) * (1.0 - max(0.0, dz / max(0.05, halfSpan)) * 0.22));
  return vec2f(sigma, relief);
}

// Continuous cloudscape invariant: NEVER wipe out the weather-driven cloud field to replace it with a pile of VDB boxes!
// Any optional VDB hero towers blend organically into the continuous sky instead of carving an empty checkerboard.
fn ucProcNearCanyonScale(_surfDist: f32, _orbHandoff: f32, _stormSoft: f32) -> f32 {
  return 1.0;
}

// Fast shallow-only envelope (used when hero bounding cylinders are already guarded by ucHeroUpperSkip DDA).
fn ucEvaluateShallowEnvelope(relPos: vec3f, h: f32, dh: f32, footprintM: f32, distM: f32, gCtx: UcGlobalLowCtx) -> f32 {
  if (h < uc.shell.x - ucSubCloudPadM() - 20.0 || h > uc.shell.y) {
    return 0.0;
  }
  let n = ucUnitUpAt(relPos);
  let surfDelta = ucSurfaceDelta(relPos, dh);
  let pannusEnv = ucEvaluatePannusEnvelope(surfDelta, n, h, distM, gCtx.fx.xyz);
  if (pannusEnv > 0.0005 || h <= uc.shell.x + ucBaseFloorOffsetM()) {
    return pannusEnv;
  }
  let globalActiveE = uc.globalCloud.x > 0.5 && uc.globalCloud.y > 0.01;
  let orbHandoffE = select(select(0.0, smoothstep(10000.0, 38000.0, max(0.0, uc.cameraUp.w)), globalActiveE), 0.0, UC_LOW_ALT_MARCH);
  let procCanyonScaleE = ucProcNearCanyonScale(length(surfDelta), orbHandoffE, gCtx.hydroMod.w);
  var dimProf = 0.0;
  if (procCanyonScaleE > 0.002) {
    var weather: UcMacroWeather;
    if (UC_LOW_TIER) {
      weather = ucSampleShadowWeather(surfDelta, n, footprintM, gCtx);
    } else {
      weather = ucSampleMacroWeatherWithCtx(surfDelta, n, footprintM, distM, gCtx);
      if (weather.coverage > 0.001) {
        weather.coverage = min(1.0, weather.coverage + 0.024);
      }
      if (weather.subCov > 0.001) {
        weather.subCov = min(1.0, weather.subCov + 0.024);
      }
    }
    dimProf = ucDimensionalProfile(h, weather).x;
  }
  let outEnv = max(dimProf, pannusEnv);
  if (UC_LOW_TIER && pannusEnv <= 0.0005) {
    let lowSkipFloor = max(0.0005, uc.cloudShape.z * 0.055 + uc.cloudShape.w * 0.035);
    if (outEnv <= lowSkipFloor) {
      return 0.0;
    }
  }
  return outEnv;
}

fn ucEvaluateMacroEnvelope(relPos: vec3f, h: f32, dh: f32, footprintM: f32, distM: f32) -> vec4f {
  if (h < uc.shell.x - ucSubCloudPadM() - 20.0 || h > ucCloudTopAlt()) {
    return vec4f(0.0);
  }
  let n = ucUnitUpAt(relPos);
  let surfDelta = ucSurfaceDelta(relPos, dh);
  let gCtx = ucFetchGlobalLowCtx(n);
  let pannusEnv = ucEvaluatePannusEnvelope(surfDelta, n, h, distM, gCtx.fx.xyz);
  if (h < uc.shell.x - 240.0) {
    return select(vec4f(0.0), vec4f(pannusEnv, 0.0, 0.85, 0.5), pannusEnv > 0.0005);
  }
  if (h > uc.shell.y) {
    let heroEnv = ucHeroEnvelopeActiveWithCtx(surfDelta, n, h, distM, gCtx);
    let heroSkip = select(0.0, max(heroEnv, 0.02), heroEnv > 0.0);
    return vec4f(heroSkip, 0.85, heroEnv * 0.75, 1.0);
  }
  let weather = ucSampleMacroWeatherWithCtx(surfDelta, n, footprintM, distM, gCtx);
  let prof = ucDimensionalProfile(h, weather);
  let effCov = max(weather.coverage, weather.subCov);
  if (max(prof.x, pannusEnv) > 0.0005) {
    return vec4f(max(prof.x, pannusEnv), prof.y, max(effCov, select(0.0, 0.85, pannusEnv > 0.0005)), weather.cloudType);
  }
  let heroEnv = ucHeroEnvelopeActiveWithCtx(surfDelta, n, h, distM, gCtx);
  let heroSkip = select(0.0, max(heroEnv, 0.02), heroEnv > 0.0);
  return vec4f(heroSkip, prof.y, max(effCov, heroEnv * 0.65), max(weather.cloudType, heroEnv));
}

struct UcPrimaryDensity {
  eval: UcDensityEval,
  weather: UcMacroWeather,
  hasWeather: bool,
};

// detailMode:
//   0 = fast coarse shape only (far shadow probes & distant horizon)
//   1 = fine procedural detail only (near shadow tap 0 — zero VDB cell loop overhead)
//   2 = realtime primary ray: soaring VDB hero + full 4-layer 3D detail
//   3 = Teacher physical MC: soaring VDB hero (without analytic shadow probes) + fine detail
//   4 = fast conservative in-bank empty-skip probe: coarse shape + 1-tap VDB density
//   5 = deep interior shading step (T < 0.44): skips invisible interior shape1 + ucDetailTex while preserving exact relief & AO
fn ucLowWarpOffset(wn: vec3f, curlAmp: f32) -> vec3f {
  let wisp = uc.lowPolarPhase.w;
  let lo = min(wisp * 2.0, 1.0);
  let hi = max(wisp * 2.0 - 1.0, 0.0);
  let wg = mix(mix(0.42, 0.52, lo), 0.65, hi);
  let wb = mix(mix(0.35, 0.62, lo), 1.00, hi);
  return vec3f(wn.x - 0.5, (wn.y - 0.5) * wg, (wn.z - 0.5) * wb) * (2.0 * curlAmp);
}

fn ucLowDetailWarpPos(relPos: vec3f, warped: vec3f) -> vec3f {
  let detScale = mix(0.30, 1.0, min(uc.lowPolarPhase.w * 2.0, 1.0));
  return mix(relPos, warped, detScale);
}

// World-locked tropospheric vertical wind-shear displacement (shared identically by primary & shadow rays!):
// leans mid/upper cumulus crowns smoothly downwind (220..360 m) for natural Horizon Forbidden West overhangs & asymmetry.
fn ucLowWindShearOffset(hf: f32, deckPillowW: f32) -> vec3f {
  let shearRamp = pow(max(0.0, hf - 0.14), 1.35);
  if (shearRamp <= 1e-4) {
    return vec3f(0.0);
  }
  let windDir = uc.localEast.xyz * uc.sunOpticsB.z - uc.localNorth.xyz * uc.sunOpticsB.w;
  let shearAmpM = mix(460.0, 145.0, deckPillowW);
  return -windDir * (shearRamp * shearAmpM);
}

fn ucEvaluateDensityCore(
  relPos: vec3f,
  h: f32,
  dh: f32,
  footprintM: f32,
  distM: f32,
  detailMode: u32,
  weatherIn: UcMacroWeather,
  hasWeatherIn: bool,
  checkVdb: bool,
  withVdbShadow: bool,
  convSupp: f32,
  gCtx: UcGlobalLowCtx
) -> UcPrimaryDensity {
  let emptyW = UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
  let emptyE = UcDensityEval(0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.5, 0u);
  let topAlt = ucCloudTopAlt();
  if (h < uc.shell.x - ucSubCloudPadM() - 20.0 || h > topAlt || uc.cloudShape.y <= 0.0) {
    return UcPrimaryDensity(emptyE, emptyW, false);
  }
  let n = ucUnitUpAt(relPos);
  let surfDelta = ucSurfaceDelta(relPos, dh);
  let aboveShallow = UC_ENABLE_VDB && h > uc.shell.y;

  // Evaluate multi-layer Nubis^3 NVDF voxel cloudscape ONLY when enabled & inside/near an active bounding cylinder.
  var heroRes = UcVdbHeroSample(0.0, 1.0, 1.0, 0.85, 0.0, 0.0, 0.0, 0u);
  if (UC_ENABLE_VDB && checkVdb && detailMode >= 2u && ucEffectiveVdbWeight() > 0.001) {
    let activeLight = select(uc.moonDirLux.xyz, uc.sunDirLux.xyz, uc.sunDirLux.w > 0.0);
    let hasLight = (uc.sunDirLux.w + uc.moonDirLux.w) > 0.0;
    heroRes = ucSampleVdbHero(surfDelta, n, h, distM, activeLight, withVdbShadow && detailMode == 2u && hasLight && distM < 72000.0, gCtx);
  }

  let hasHero = UC_ENABLE_VDB && heroRes.density > 0.004 && heroRes.presence > 0.002;
  let solidHeroCore = hasHero && heroRes.density * heroRes.presence >= 0.72;

  // Above the shallow procedural ceiling OR deep inside an opaque VDB hero core, skip triplanar macroWeather & shape0.
  var weather = emptyW;
  var weatherValid = false;
  var dimProfile = 0.0;
  var hf = heroRes.vz;
  var subWeight = 0.0;
  var overlapDamp = 1.0;
  let primaryFloorOffset = select(ucBaseFloorOffsetM(), -180.0, UC_ENABLE_PANNUS);
  if (h > uc.shell.x + primaryFloorOffset && !aboveShallow && !solidHeroCore) {
    if (hasWeatherIn) {
      weather = weatherIn;
    } else if (UC_LOW_TIER) {
      weather = ucSampleShadowWeather(surfDelta, n, footprintM, gCtx);
    } else {
      weather = ucSampleMacroWeatherWithCtx(surfDelta, n, footprintM, distM, gCtx);
    }
    weatherValid = true;
    let prof = ucDimensionalProfile(h, weather);
    dimProfile = prof.x;
    hf = prof.y;
    subWeight = prof.z;
    overlapDamp = prof.w;
  }

  let deckPillowW = smoothstep(0.08, 0.42, uc.lowRegime.z);
  let hasShallow = dimProfile > 0.002;
  let peakBase = UC_PEAK_SIGMA_BASE * uc.cloudShape.y;
  var pannus = vec2f(0.0);
  if (UC_ENABLE_GLOBAL_DRIVE && UC_ENABLE_PANNUS && !aboveShallow && !solidHeroCore && h <= uc.shell.x + 25.0 && !(hasShallow && dimProfile > 0.50)) {
    let pDetMode = select(detailMode, 0u, hasShallow && h > uc.shell.x - 120.0);
    pannus = ucEvaluatePannus(surfDelta, relPos, n, h, distM, footprintM, pDetMode, peakBase, gCtx.fx.xyz);
  }
  let hasPannus = pannus.x > 1e-6;
  if (!hasHero && !hasShallow && !hasPannus) {
    return UcPrimaryDensity(
      UcDensityEval(0.0, 0.0, hf, weather.coverage, weather.cloudType, 1.0, 0.0, 0.0, 0.65, heroRes.inBounds),
      weather,
      weatherValid
    );
  }

  let farSoftEnd = max(155000.0, uc.cameraUp.w * 2.60);
  let farSoft = mix(1.0, 0.48, smoothstep(45000.0, farSoftEnd, length(surfDelta)));
  // Cohesive style dial on the same Nubis^3 volumetric field: 0 = classic creamy 9091d04, 1 = extra sculpted cauliflower.
  let sculptBoost = clamp(uc.shapeStyleCtrl.x, 0.0, 1.0);

  // Shared Worley noise (used by shallow procedural clouds AND close-up sub-voxel carving on hero VDB rims).
  var wn = vec4f(0.5);
  var warped = relPos;
  let globalActive = uc.globalCloud.x > 0.5 && uc.globalCloud.y > 0.01;
  let camH = max(0.0, uc.cameraUp.w);
  let orbHandoff = select(select(0.0, smoothstep(10000.0, 38000.0, camH), globalActive), 0.0, UC_LOW_ALT_MARCH);
  let orbDetailMask = select(
    select(select(1.0, 1.0 - smoothstep(8000.0, 22000.0, camH), globalActive), 1.0, UC_LOW_ALT_MARCH),
    0.0,
    UC_HIGH_ALT_MARCH
  );
  let wantFineDetail = !UC_LOW_TIER && !UC_HIGH_ALT_MARCH && detailMode > 0u && detailMode < 4u;
  let detailFade = select(
    (1.0 - smoothstep(uc.marchB.w * 0.18, uc.marchB.w * 0.72, footprintM)) * orbDetailMask,
    0.0,
    UC_HIGH_ALT_MARCH
  );
  let isLowTierVol = UC_LOW_TIER || uc.marchB.w < 16.0;
  let heroNeedsDetail = UC_ENABLE_VDB && hasHero && wantFineDetail && footprintM < 46.0;
  let lowFarLod = clamp((footprintM - 34.0) * 0.007, 0.0, 0.85);
  let lowTierLodBias = select(0.0, 0.55, UC_LOW_TIER);
  let shapeLod0 = mix(min(1.35, lowFarLod + lowTierLodBias), clamp(log2(max(1.0, footprintM / 15.0)) + lowTierLodBias, 0.0, 2.40), orbHandoff);
  let shapeLod1 = mix(lowFarLod, clamp(log2(max(1.0, footprintM / 8.5)), 0.0, 2.60), orbHandoff);
  let curlLod = mix(lowFarLod, clamp(log2(max(1.0, footprintM / 20.0)), 0.0, 2.00), orbHandoff);
  let shearOff = select(vec3f(0.0), ucLowWindShearOffset(hf, deckPillowW) * (1.0 - orbHandoff * 0.75), hasShallow);
  let shearedPos = relPos + shearOff;
  warped = shearedPos;
  if ((!UC_LOW_TIER && hasShallow && !isLowTierVol && footprintM < 150.0) || heroNeedsDetail) {
    let worleyCoord = uc.curlPhase.xyz + shearedPos * uc.curlPhase.w;
    wn = textureSampleLevel(ucCurlTex, ucRepeatLinear, worleyCoord, max(curlLod, 0.35));
    // Strong silky 3D macro domain warp on convective clouds (bases grounded, mid/upper crowns curl & overhang ±260..340 m)
    // breaks rigid 2.5D vertical/conical extrusions into true sculptural 3D cumulus massifs!
    let heightCurl = mix(0.45, 1.25, smoothstep(0.06, 0.56, hf));
    let baseCalm = mix(heightCurl, mix(0.30, 0.78, smoothstep(0.18, 0.70, hf)), deckPillowW);
    let curlAmp = uc.cloudDetail.x * mix(1.90, 1.0, deckPillowW) * baseCalm * (1.0 - smoothstep(58.0, 148.0, footprintM)) * (1.0 - orbHandoff * 0.35);
    warped = shearedPos + ucLowWarpOffset(wn.rgb, curlAmp);
  }

  // --- 1) Shallow connected Nubis^3 procedural cloud deck (9091d04 motherbase) ---
  var procSigma = 0.0;
  var procRelief = 0.5;
  var procMargin = -0.35;
  var detFbmCached = -1.0;
  if (hasShallow && heroRes.density * heroRes.presence < 0.72) {
    let convSuppW = smoothstep(0.0, 0.06, convSupp);
    let effHf = select(hf, hf / max(0.34, 1.0 - convSupp * 0.62), convSupp > 1e-4);
    if (effHf < 1.0) {
      let suppTopFade = mix(1.0, 1.0 - smoothstep(0.56, 1.0, effHf), convSuppW);
      let sCoord0 = uc.shapePhase.xyz + warped * uc.shapePhase.w;
      // Calibrated to shape.bin measured distribution (p10=0.694, p50=0.804, p90=0.890 -> full [0..1] 3D Worley dynamic range!):
      // unlocks deep 3D spherical overhangs, waist indentations & multi-tiered cauliflower domes instead of 2.5D wax hills!
      let shape0 = mzRemap(textureSampleLevel(ucShapeTex, ucRepeatLinear, sCoord0, shapeLod0).r, 0.61, 0.90);
      // True 3D silhouette authority: strong smooth Perlin-Worley cauliflower globes cut deep waists & overhangs
      let shapeDome = smoothstep(0.04, 0.96, shape0);
      let macroLobe = select(clamp(shapeDome * 0.78 + wn.r * 0.22, 0.0, 1.0), clamp(shapeDome * 0.78 + 0.110, 0.0, 1.0), isLowTierVol);
      var billowMacro = select(clamp(shapeDome * 0.72 + wn.r * 0.20 + wn.g * 0.08, 0.0, 1.0), clamp(shapeDome * 0.72 + 0.140, 0.0, 1.0), isLowTierVol);

      let activeCov = mix(weather.coverage, weather.subCov, subWeight);
      let subSolidScale = mix(1.0, select(0.55, 0.85, uc.lowRegime.w < 0.0), subWeight);
      let solidCore = uc.lowRegime.z * subSolidScale;

      // Only closed stratiform decks (deckPillowW -> 1) carve soft underside vaults;
      // convective cumulus (deckPillowW -> 0) keep a crisp, flat, richly sculpted LCL base (ZERO smooth grey rubber bowls!).
      let stormSoft = gCtx.hydroMod.w;
      let convCalm = select(1.0, 1.0 - smoothstep(0.28, 0.72, gCtx.macroA.z), gCtx.macroA.z >= 0.0);
      let stratDeckMask = smoothstep(0.52, 0.90, activeCov) * convCalm * (1.0 - stormSoft);
      let lobe01 = smoothstep(0.22, 0.78, macroLobe);
      let pillow = 1.0 - (1.0 - lobe01) * (1.0 - lobe01);
      let deckVault = mix(0.20, 0.30, clamp(solidCore * 1.4, 0.0, 1.0)) * (1.0 - stormSoft) * max(stratDeckMask, smoothstep(0.28, 0.82, activeCov) * (1.0 - stormSoft) * 0.78);
      let baseVaultDepth = mix(0.088, deckVault, deckPillowW) * overlapDamp;
      let localBaseHf = (1.0 - pillow) * baseVaultDepth;
      let hfLocal = clamp((hf - localBaseHf) / max(0.35, 1.0 - localBaseHf), 0.0, 1.0);
      let underMask = smoothstep(0.0, mix(0.10, 0.22, deckPillowW * (1.0 - stormSoft)), hfLocal);
      // Strictly gate underside smoothing by deckPillowW so convective cumulus undersides stay crisp & wispy (never rubbery)!
      let underZone = (1.0 - smoothstep(0.0, mix(0.18, 0.34, deckPillowW), hfLocal)) * mix(0.06, 0.94, deckPillowW);
      let sculptedProfile = dimProfile * underMask * suppTopFade;

      // Nubis^3 Billowy vs Wispy physical partitioning:
      //   - billowZone: sunlit convective mid/upper bodies -> bold, tight, marble-crisp inverted-Worley cauliflower domes
      //   - wispZone: LCL base skirts, outer fractus margins & high thin rims -> silky curl-advected vapor wisps!
      let billowZone =
        smoothstep(0.12, 0.44, hfLocal) *
        (1.0 - smoothstep(0.84, 0.99, hf)) *
        smoothstep(0.10, 0.38, sculptedProfile) *
        (1.0 - deckPillowW * 0.55) *
        (1.0 - stormSoft) *
        (1.0 - orbHandoff);

      let convSculptW = select(
        (1.0 - deckPillowW) * (1.0 - stormSoft) * (1.0 - orbHandoff),
        0.0,
        UC_DRIVEN_DECK || UC_HIGH_ALT_MARCH
      );
      let isLowTierField = UC_LOW_TIER || uc.marchB.w < 16.0;
      let midWeight = select(
        1.0 - smoothstep(48.0, 230.0, footprintM),
        0.0,
        isLowTierField || detailMode >= 4u || (detailMode == 0u && footprintM >= 26.0)
      ) * mix(1.0, mix(0.92, 0.62, deckPillowW), underZone) * (1.0 - orbHandoff * 0.22);
      let knuckleMix = mix(0.46, 0.36, deckPillowW) * mix(1.0, 1.14, sculptBoost);
      var knuckleVal = billowMacro;
      if (!UC_LOW_TIER && midWeight > 0.01) {
        let sPerm = vec3f(
          warped.x * 0.80 - warped.z * 0.60,
          warped.x * 0.36 + warped.y * 0.80 + warped.z * 0.48,
          warped.x * 0.48 - warped.y * 0.60 + warped.z * 0.64
        );
        let sCoord1 = uc.shape2Phase.xyz + sPerm * uc.shape2Phase.w;
        let shape1 = mzRemap(textureSampleLevel(ucShapeTex, ucRepeatLinear, sCoord1, shapeLod1).r, 0.61, 0.90);
        let knuckle = shape1 * 0.68 + wn.g * 0.22 + wn.b * 0.10;
        knuckleVal = knuckle;
        billowMacro = mix(billowMacro, billowMacro * (1.0 - knuckleMix) + knuckle * knuckleMix, midWeight);
      } else if (!UC_LOW_TIER && detailMode == 4u && !isLowTierField && footprintM < 230.0) {
        let skipMidW = (1.0 - smoothstep(48.0, 230.0, footprintM)) * mix(1.0, 0.36, underZone) * (1.0 - orbHandoff * 0.22);
        billowMacro = min(1.0, billowMacro + (1.0 - billowMacro) * (knuckleMix * skipMidW));
      }

      // Support continuous stratiform cores while rounding convex cauliflower lobes cleanly on convective crowns.
      let interiorCore = solidCore *
        smoothstep(0.68, 0.94, activeCov) *
        convCalm *
        smoothstep(0.32, 0.52, hf) *
        (1.0 - smoothstep(0.64, 0.86, hf));
      let flankCarve = mix(1.0, mix(1.04, 1.0, smoothstep(0.70, 0.94, activeCov)), deckPillowW * (1.0 - stormSoft));
      let crownPeak = mix(1.16, 1.08, deckPillowW) * mix(1.0, 1.06, sculptBoost);
      let crownCarve = mix(1.0, crownPeak, smoothstep(0.52, 0.94, effHf));
      let underSoftCarve = mix(1.0, mix(0.92, 0.72, deckPillowW), underZone) * mix(1.0, 0.48, stormSoft * underZone);
      let rawCarveSoft = select(select(0.0, smoothstep(16000.0, 44000.0, camH), globalActive), 0.0, UC_LOW_ALT_MARCH);
      let orbCarveSoft = rawCarveSoft * gCtx.macroA.w;
      let shapeAmt = clamp(
        uc.cloudShape.z * flankCarve * crownCarve * underSoftCarve * mix(1.0, 0.44, interiorCore) * mix(1.0, 0.92, orbCarveSoft),
        0.0,
        1.08
      );
      let suppCarveLift = convSupp * mix(0.34, 0.20, smoothstep(0.35, 0.85, billowMacro));
      // Subtle bulbous Worley dome rounding (keeps convex cauliflower balls full and crisp without puffing valleys).
      let billowBulge =
        smoothstep(0.56, 0.92, billowMacro) *
        mix(0.036, 0.056, sculptBoost) *
        billowZone *
        smoothstep(0.12, 0.36, sculptedProfile);
      // Full-authority 3D billowing carve (0.78 on convective domes -> lush sweeping rounded massifs + organic overhangs, zero sparse shredding!).
      let carveDepth = mix(0.72, 0.74, deckPillowW);
      let carveFloor = (1.0 - billowMacro) * shapeAmt * carveDepth + suppCarveLift;
      let protrudeGain = mix(0.044, 0.062, max(convSculptW, sculptBoost * 0.5));
      let skipProtrudePad = select(
        0.0,
        protrudeGain * uc.lowDetailCtrl.x * uc.cloudShape.w * (1.0 - smoothstep(5.0, 20.0, footprintM)) * orbDetailMask * (1.0 - orbHandoff),
        !UC_LOW_TIER && !UC_HIGH_ALT_MARCH && detailMode == 4u && uc.lowDetailCtrl.x > 0.001 && footprintM < 20.0 && sculptedProfile > 0.05
      );
      let baseSculpted = sculptedProfile + billowBulge;
      var pDen = mzRemap(baseSculpted + skipProtrudePad, carveFloor, 1.0);
      procMargin = clamp((baseSculpted + skipProtrudePad - carveFloor) / max(0.08, 1.0 - carveFloor), -1.0, 1.0);

      // Dual-mode Nubis^3 velvety Alligator (Billowy) vs Curly-Alligator (Wispy) detail carving:
      let detTopCap = mix(0.90, 0.95, sculptBoost);
      let useNubisN = ucHasNubisNoise();
      let underFlat = (1.0 - smoothstep(0.02, 0.28, hfLocal)) * (1.0 - deckPillowW);
      if (
        !UC_LOW_TIER &&
        !UC_HIGH_ALT_MARCH &&
        wantFineDetail &&
        uc.cloudShape.w > 0.001 &&
        pDen < detTopCap &&
        (pDen > 0.001 || (!useNubisN && detailFade > 0.01 && uc.lowDetailCtrl.x > 0.001 && footprintM < 20.0 && sculptedProfile > 0.05 && baseSculpted > carveFloor - protrudeGain * uc.lowDetailCtrl.x))
      ) {
        let edgeLo = clamp(mix(0.36, 0.48, underZone) + convSupp * 0.14, 0.34, 0.70);
        if (useNubisN) {
          // Crisp yet silky Nubis^3 Alligator/Curly-Alligator detail (exact 337.5 m Float64 4x harmonic of curlPhase):
          // natural angular mip keeps overhead undersides tactile and wispy (avoiding blurry flat grey slabs!).
          let detPos = ucLowDetailWarpPos(shearedPos, warped);
          let nCoord = fract(uc.curlPhase.xyz * 4.0) + detPos * (uc.curlPhase.w * 4.0);
          let nLod = clamp(log2(max(1.0, footprintM / 3.8)) + 0.18, 0.18, 2.95);
          let n4 = textureSampleLevel(ucDetailTex, ucRepeatLinear, nCoord, nLod);
          let wispyN = mix(n4.r, n4.g, pDen);
          let billowGrad = pow(max(pDen, 1e-4), 0.25);
          let billowAmp = mix(0.32, 0.50, deckPillowW);
          let billowyN = mix(n4.b * billowAmp, n4.a * billowAmp, billowGrad);
          let wispToBillow = clamp(max(billowZone * 1.10, deckPillowW * 0.84) - convSupp * 0.55, 0.0, 1.0);
          // On flat overhead convective bases (hf < 0.28), lift wispy Curly-Alligator contrast so bases read crisp & fibrous.
          let baseWispBoost = mix(wispyN * 0.84, max(wispyN * 1.35, billowyN * 0.78), underFlat * 0.72);
          let compN = mix(baseWispBoost, billowyN, wispToBillow);
          let effEdgeBand = max(underFlat * 0.36, 1.0 - smoothstep(edgeLo, detTopCap, pDen));
          let underCutScale = mix(0.92, 0.68, deckPillowW);
          let cut = compN * uc.cloudShape.w * orbDetailMask * effEdgeBand * mix(0.92, underCutScale, underZone) * uc.lowDetailCtrl.y;
          let pDenPre = pDen;
          pDen = mzRemap(pDenPre, cut, 1.0);
          procMargin = clamp((pDenPre - cut) / max(0.08, 1.0 - cut), -1.0, 1.0);
          let billowRelief = clamp(1.0 - (n4.b * 0.52 + n4.a * 0.48) * 1.45 + 0.28, 0.0, 1.0);
          let baseReliefTex = clamp(1.0 - (n4.r * 0.55 + n4.g * 0.45) * 1.85 + 0.24, 0.0, 1.0);
          detFbmCached = mix(billowRelief, mix(billowRelief, baseReliefTex, 0.55), underFlat);
        } else {
          let protrudeBand =
            protrudeGain *
            uc.lowDetailCtrl.x *
            uc.cloudShape.w *
            (1.0 - smoothstep(4.0, 14.0, footprintM)) *
            orbDetailMask *
            (1.0 - orbHandoff) *
            (1.0 - underZone * 0.88) *
            (1.0 - deckPillowW * 0.55) *
            (1.0 - gCtx.hydroMod.w * 0.85) *
            smoothstep(0.08, 0.28, sculptedProfile);
          if (pDen > 0.001 || baseSculpted > carveFloor - protrudeBand) {
            var detFbm = 0.50;
            var detPairY = 0.50;
            if (detailFade > 0.01) {
              let detPos = ucLowDetailWarpPos(shearedPos, warped);
              let dCoord0 = uc.detailPhase.xyz + detPos * uc.detailPhase.w;
              let detPair = ucSampleDetailPair(dCoord0, footprintM, 0.0);
              let rawDet = detPair.x * 0.78 + wn.b * 0.22;
              detFbm = mix(0.50, rawDet, detailFade);
              detPairY = mix(0.50, detPair.y, detailFade);
              detFbmCached = detFbm;
            }
            var effDen = pDen;
            if (protrudeBand > 1e-4) {
              let puffDome = smoothstep(0.52, 0.88, detFbm * 0.52 + detPairY * 0.48);
              effDen = mzRemap(baseSculpted + puffDome * protrudeBand, carveFloor, 1.0);
            }
            if (effDen > 0.001) {
              let effEdgeBand = 1.0 - smoothstep(edgeLo, detTopCap, effDen);
              let wispMod = mix(
                pow(clamp(1.0 - detFbm, 0.0, 1.0), 1.62),
                pow(clamp(detFbm, 0.0, 1.0), 2.10),
                0.24
              );
              let billowMod = pow(clamp(1.0 - detFbm, 0.0, 1.0), 1.24);
              let wispToBillow = clamp(billowZone * 1.15 - convSupp * 0.55, 0.0, 1.0);
              let modifier = mix(wispMod, billowMod, wispToBillow);
              let detBaseGain = mix(0.76, 0.58, deckPillowW) * mix(1.0, 1.12, sculptBoost) * uc.lowDetailCtrl.y * (1.0 + convSupp * 0.45);
              let cutWeight = orbDetailMask;
              let cut = modifier * uc.cloudShape.w * cutWeight * effEdgeBand * (detBaseGain * mix(1.0, 0.28, underZone));
              pDen = mzRemap(effDen, cut, 1.0);
              procMargin = clamp((effDen - cut) / max(0.08, 1.0 - cut), -1.0, 1.0);
            } else {
              pDen = 0.0;
            }
          }
        }
      } else if (
        UC_LOW_TIER &&
        !UC_HIGH_ALT_MARCH &&
        uc.cloudShape.w > 0.001 &&
        pDen > 0.001 &&
        pDen < detTopCap
      ) {
        let edgeLo = clamp(mix(0.36, 0.48, underZone) + convSupp * 0.14, 0.34, 0.70);
        let effEdgeBand = 1.0 - smoothstep(edgeLo, detTopCap, pDen);
        let wispToBillow = clamp(billowZone * 1.15 - convSupp * 0.55, 0.0, 1.0);
        let modifier = mix(0.315, 0.423, wispToBillow);
        let detBaseGain = mix(0.76, 0.58, deckPillowW) * mix(1.0, 1.12, sculptBoost) * uc.lowDetailCtrl.y * (1.0 + convSupp * 0.45);
        let cut = modifier * uc.cloudShape.w * orbDetailMask * effEdgeBand * (detBaseGain * mix(1.0, 0.28, underZone));
        let pDenPre = pDen;
        pDen = mzRemap(pDenPre, cut, 1.0);
        procMargin = clamp((pDenPre - cut) / max(0.08, 1.0 - cut), -1.0, 1.0);
      }

      if (pDen > 0.001) {
        // Nubis^3 density ramp contrast:
        //   - Billowy sunlit cauliflower domes ramp crisply (rampHi ~ 0.30..0.38 -> dense sculpted white marble edges!)
        //   - Wispy cloud bases & trailing outer fractus ramp softly (rampHi ~ 0.62..0.74 -> silky feathered vapor!)
        let solidBody = smoothstep(0.16, 0.62, activeCov) * smoothstep(0.06, 0.32, hfLocal);
        let wispyRamp = mix(0.76, 0.62, solidBody * farSoft);
        let billowRamp = mix(0.58, 0.46, solidBody * farSoft);
        let baseRampHi = mix(wispyRamp, billowRamp, billowZone) * mix(1.0, 0.92, sculptBoost);
        let cw = uc.lowDetailCtrl.w;
        let rampCrisp = select(mix(1.26, 1.0, cw), mix(1.0, 0.68, clamp((cw - 1.0) * 1.333333, 0.0, 1.0)), cw > 1.0);
        let crispWeight = (1.0 - orbHandoff) * (1.0 - gCtx.hydroMod.w * 0.70);
        let rampHi = clamp(mix(baseRampHi, 0.72, orbHandoff * (1.0 - solidBody * 0.35)) * mix(1.0, rampCrisp, crispWeight), 0.24, 0.96);
        let crisp = mzRemap(pDen, 0.0, rampHi);
        // Peak remains strictly 1.22 so 1.22 * 1.24 = 1.5128 < 1.60 Teacher majorant stays exact.
        let heightDensity = mix(0.42, 1.22, smoothstep(0.0, 0.32, hfLocal)) * (1.0 - 0.14 * smoothstep(0.82, 1.0, hf));
        let suppSigmaScale = 1.0 - convSupp * 0.32;
        let procCanyonRecede = ucProcNearCanyonScale(length(surfDelta), orbHandoff, gCtx.hydroMod.w);
        procSigma = pow(crisp, mix(1.12, 1.08, orbHandoff)) * heightDensity * weather.densityBias * farSoft * suppSigmaScale * procCanyonRecede * peakBase;
        if (detailMode != 4u) {
          let fineTerm = select(wn.g * 0.65 + wn.b * 0.35, detFbmCached, detFbmCached >= 0.0);
          let lobeRelief = macroLobe * 0.44 + knuckleVal * 0.34 + fineTerm * 0.22;
          procRelief = clamp(mix(lobeRelief, macroLobe, underZone * 0.36), 0.0, 1.0);
        }
      }
    }
  }

  // --- 2) Multi-Layer 3D Nubis^3 Voxel Cloudscape (exact Guerrilla VoxelCloudSampler.cg Alligator/Curly-Alligator up-rez!) ---
  var heroSigma = 0.0;
  var heroMargin = -0.35;
  var heroMesoRelief = 0.5;
  var heroBumpSunTau = 0.0;
  if (UC_ENABLE_VDB && hasHero) {
    if (ucHasNubis16Atlas() && ucHasNubisNoise()) {
      // Exact Andrew Schneider / Guerrilla Games Nubis^3 VoxelCloudSampler.cg density evaluation:
      //   - True 1,270 m baroque Alligator macro period (300-450 m velvety spherical cumulus domes, ZERO bald balloons!)
      //   - Angular footprint mip (stays crisp across 50 m .. 25 km without collapsing to flat constant!)
      //   - Subtle close-up second octave + folded HHF (< 220 m) for dreamy tactile fly-throughs
      //   - Razor-crisp velvety baroque silhouette via pow(rho * Sp, mix(0.38, 0.56, Sp)) — ZERO sandpaper!
      let P = clamp(heroRes.density, 0.0, 1.0);
      let farBillowSafe = smoothstep(6000.0, 18000.0, distM);
      let dType = mix(mix(0.42, 1.0, heroRes.detailType), 1.0, farBillowSafe);
      let dScale = heroRes.densScale;
      var upDen = P;
      if (detailMode != 4u && P > 0.004) {
        // When optional VDB towers are enabled, use crisp 225 m (6x exact integer harmonic) Nubis^3 Alligator erosion
        // instead of 1,350 m dough-dimple tiling, and keep wispy edges intact!
        let macroMip = clamp(log2(max(1.0, footprintM / 6.0)) + 0.35, 0.35, 2.6);
        let nCoord = fract(uc.curlPhase.xyz * 6.0) + relPos * (uc.curlPhase.w * 6.0);
        let n4 = textureSampleLevel(ucDetailTex, ucRepeatLinear, nCoord, macroMip);
        let wispyNoise = mix(n4.r, n4.g, P);
        let billowGrad = pow(max(P, 1e-4), 0.25);
        var billowyNoise = mix(n4.b * 0.48, n4.a * 0.48, billowGrad);
        var noiseComp = mix(wispyNoise * 0.95, billowyNoise, dType);
        // Subtle velvety 450 m (exact 3x integer harmonic) close-up octave (< 3.6 km) — 100% Float64-locked!
        if (footprintM < 18.0 && distM < 3600.0) {
          let fineMip = clamp(log2(max(1.0, footprintM / 5.5)) + 0.38, 0.38, 2.3);
          let fCoord = fract(uc.curlPhase.xyz * 3.0) + relPos * (uc.curlPhase.w * 3.0);
          let f4 = textureSampleLevel(ucDetailTex, ucRepeatLinear, fCoord, fineMip);
          let fW = mix(f4.r, f4.g, P) * 0.80;
          let fB = mix(f4.b * 0.32, f4.a * 0.32, billowGrad);
          let fineComp = mix(fW, fB, dType);
          let fineW = (1.0 - smoothstep(6.0, 18.0, footprintM)) * 0.24;
          noiseComp = mix(noiseComp, fineComp, fineW);
          billowyNoise = mix(billowyNoise, fB, fineW);
          // Subtle folded ultra-near detail (< 220 m) — exact Guerrilla 0.90..1.0 silky blend.
          if (distM < 220.0) {
            let fG = abs(abs(f4.g * 2.0 - 1.0) * 2.0 - 1.0);
            let fA = abs(abs(f4.a * 2.0 - 1.0) * 2.0 - 1.0);
            let hhfW = 1.0 - (fG * fG) * (fG * fG);
            let hhfB = fA * fA;
            let hhf = clamp(mix(hhfW, hhfB, dType), 0.0, 1.0);
            let nearBlend = mix(0.90, 1.0, smoothstep(45.0, 220.0, distM));
            noiseComp = mix(hhf, noiseComp, nearBlend);
          }
        }
        // ValueErosion(P, noiseComp)
        let effNoise = noiseComp * mix(0.80, 1.12, uc.cloudShape.w);
        heroMargin = clamp((P - effNoise) / max(0.06, 1.0 - effNoise), -1.0, 1.0);
        upDen = clamp((P - effNoise) / max(0.06, 1.0 - effNoise), 0.0, 1.0);
        heroMesoRelief = clamp(1.0 - billowyNoise * 2.55, 0.0, 1.0);
        if (upDen > 0.001) {
          heroBumpSunTau = max(0.0, billowyNoise - 0.09) * 1.95 * (1.0 - smoothstep(22000.0, 56000.0, distM)) * heroRes.presence;
        }
      } else {
        heroMargin = clamp((P - 0.06) / 0.94, -1.0, 1.0);
      }
      if (upDen > 0.001) {
        // Match Guerrilla's physical wispy-skirt falloff (no doughy pow(upDen, 0.38) skin inflation!).
        let sPow = pow(clamp(dScale, 0.0, 1.0), 2.2);
        var sharpD = pow(max(0.0, upDen * sPow), mix(0.72, 0.95, max(0.01, sPow)));
        sharpD *= mix(0.28, 1.0, smoothstep(10.0, 130.0, distM));
        let hVert = mix(0.68, 1.22, smoothstep(0.0, 0.24, heroRes.vz)) * (1.0 - 0.08 * smoothstep(0.88, 1.0, heroRes.vz));
        heroSigma = sharpD * hVert * 1.18 * farSoft * peakBase * heroRes.presence;
      }
    } else {
      var hDen = clamp(mzRemap(heroRes.density, 0.06, 0.90), 0.0, 0.95);
      heroMargin = clamp((heroRes.density - 0.06) / 0.84, -1.0, 1.0);
      if (hDen > 0.001 && heroNeedsDetail) {
        let mesoEdge = 1.0 - smoothstep(0.60, 0.94, hDen) * 0.45;
        let edgeBand = 1.0 - smoothstep(0.26, 0.84, hDen);
        let hSculptFade = 1.0 - smoothstep(18.0, 46.0, footprintM);
        let hMesoW = hSculptFade * mesoEdge;
        var hShape = 0.5;
        var hBillow = 0.5;
        if (hMesoW > 0.01) {
          let hsCoord = uc.shape2Phase.xyz + warped * uc.shape2Phase.w;
          hShape = mzRemap(textureSampleLevel(ucShapeTex, ucRepeatLinear, hsCoord, shapeLod1).r, 0.48, 0.92);
          hBillow = mix(0.50, clamp(hShape * 0.66 + wn.g * 0.22 + wn.b * 0.12, 0.0, 1.0), hMesoW);
          heroMesoRelief = hBillow;
        }
        let billowPop = smoothstep(0.52, 0.90, hBillow) * 0.044 * hMesoW * smoothstep(0.08, 0.34, hDen);
        let billowCarve = (1.0 - hBillow) * 0.38 * hMesoW;
        heroMargin = clamp((min(0.95, hDen + billowPop) - billowCarve) / max(0.08, 1.0 - billowCarve), -1.0, 1.0);
        hDen = mzRemap(min(0.95, hDen + billowPop), billowCarve, 1.0);

        let hDetailFade = (1.0 - smoothstep(10.0, 36.0, footprintM)) * orbDetailMask;
        var hDetFbm = -1.0;
        if (hDen > 0.001 && hDetailFade > 0.01 && uc.cloudShape.w > 0.001 && edgeBand > 0.01) {
          hDetFbm = detFbmCached;
          if (hDetFbm < 0.0) {
            let vdbDetPos = ucLowDetailWarpPos(relPos, warped);
            let hDetCoord = uc.detailPhase.xyz + vdbDetPos * uc.detailPhase.w;
            let hDetPair = ucSampleDetailPair(hDetCoord, footprintM, 0.0);
            hDetFbm = mix(0.50, hDetPair.x * 0.76 + wn.b * 0.24, hDetailFade);
            detFbmCached = hDetFbm;
          }
          let billowMod = pow(clamp(1.0 - hDetFbm, 0.0, 1.0), 1.28);
          let fineCut = billowMod * uc.cloudShape.w * hDetailFade * (0.48 * mix(1.0, 1.12, sculptBoost) * uc.lowDetailCtrl.y) * edgeBand;
          heroMargin = clamp((hDen - fineCut) / max(0.08, 1.0 - fineCut), -1.0, 1.0);
          hDen = mzRemap(hDen, fineCut, 1.0);
          heroMesoRelief = mix(heroMesoRelief, hDetFbm, 0.44 * hDetailFade);
        }
        if (hDen > 0.001 && hMesoW > 0.06) {
          heroBumpSunTau = max(0.0, 0.56 - hBillow) * 1.15 * hMesoW * heroRes.presence;
        }
      }

      if (hDen > 0.001) {
        let heroRampHi = mix(0.60, 0.44, smoothstep(0.06, 0.42, heroRes.vz) * farSoft);
        let hCrisp = mzRemap(hDen, 0.0, heroRampHi);
        let hVert = mix(0.64, 1.24, smoothstep(0.0, 0.28, heroRes.vz)) * (1.0 - 0.10 * smoothstep(0.88, 1.0, heroRes.vz));
        heroSigma = pow(hCrisp, 0.96) * hVert * 1.18 * farSoft * peakBase * heroRes.presence;
      }
    }
  }

  if (hasPannus) {
    let pannusW = pannus.x / max(1e-5, procSigma + pannus.x);
    procSigma = min(1.48 * peakBase, max(procSigma, pannus.x) + min(procSigma, pannus.x) * 0.25);
    procRelief = mix(procRelief, pannus.y, pannusW);
    hf = mix(hf, 0.0, pannusW);
    weather.coverage = max(weather.coverage, select(0.0, 0.92, !weatherValid));
    dimProfile = max(dimProfile, clamp(pannus.x / max(1e-5, 0.62 * peakBase), 0.0, 0.72));
  }

  var totalSigma = max(procSigma, heroSigma);
  let outMargin = select(procMargin, max(procMargin, heroMargin), UC_ENABLE_VDB && hasHero);
  if (totalSigma <= 1e-6) {
    let emptyMargin01 = clamp(1.0 + min(0.0, outMargin), 0.0, 1.0);
    return UcPrimaryDensity(
      UcDensityEval(0.0, max(dimProfile, select(0.0, 0.5, hasHero)), hf, weather.coverage, weather.cloudType, 1.0, 0.0, 0.0, emptyMargin01, heroRes.inBounds),
      weather,
      weatherValid
    );
  }

  if (detailMode == 4u) {
    let outDimSkip = max(dimProfile, clamp(heroRes.density * heroRes.presence * 1.1, 0.0, 0.94));
    return UcPrimaryDensity(
      UcDensityEval(totalSigma, outDimSkip, hf, weather.coverage, weather.cloudType, 1.0, 0.0, 0.0, 0.5, heroRes.inBounds),
      weather,
      weatherValid
    );
  }

  let heroDominance = select(
    0.0,
    select(
      clamp(heroSigma / max(1e-5, procSigma + heroSigma * 1.35), 0.0, 1.0),
      1.0,
      aboveShallow || procSigma <= 1e-5
    ),
    UC_ENABLE_VDB
  );
  let procHf = select(hf, min(1.0, hf / max(0.34, 1.0 - convSupp * 0.62)), convSupp > 1e-4);
  let outHf = mix(mix(hf, procHf, 0.35), heroRes.vz, heroDominance);
  let outDim = max(dimProfile, clamp(heroRes.density * heroRes.presence * 1.1, 0.0, 0.94));
  let outCov = max(weather.coverage, heroDominance * 0.72);
  let outType = max(weather.cloudType, heroDominance);
  let outAo = mix(1.0, heroRes.ao, heroDominance);
  let outSunTau = (heroRes.sunTau + heroBumpSunTau) * heroDominance;
  let heroFine = select(heroMesoRelief, mix(heroMesoRelief, detFbmCached, 0.50), detFbmCached >= 0.0);
  let heroRelief = clamp(heroRes.ao * 0.42 + heroFine * 0.58, 0.0, 1.0);
  var outRelief = mix(procRelief, heroRelief, heroDominance);
  if (!UC_HIGH_ALT_MARCH && detailMode == 2u && uc.cameraUp.w >= uc.shell.x - 160.0 && uc.cameraUp.w <= uc.shell.y + 80.0 && distM < 260.0) {
    let fogW = (1.0 - smoothstep(120.0, 260.0, distM)) * smoothstep(12.0, 48.0, distM);
    let fogN = textureSampleLevel(ucDetailTex, ucRepeatLinear, (uc.detailPhase.xyz + relPos * uc.detailPhase.w) * 2.0, 0.50).rgb;
    let fogBillow = smoothstep(0.24, 0.78, fogN.r * 0.56 + fogN.g * 0.26 + fogN.b * 0.18);
    totalSigma *= mix(1.0, mix(0.66, 1.34, fogBillow), fogW);
    outRelief = mix(outRelief, fogBillow, fogW * 0.42);
  }
  return UcPrimaryDensity(
    UcDensityEval(totalSigma, outDim, outHf, outCov, outType, outAo, outSunTau, heroDominance, outRelief, heroRes.inBounds),
    weather,
    weatherValid
  );
}

// Single-fetch 64^3 detail sampler calibrated to baked detail volume dynamic range (mip-clamped >= 0.38 for silky close-up flythroughs).
fn ucSampleDetailPair(dCoord0: vec3f, footprintM: f32, _microFade: f32) -> vec2f {
  let detLod = clamp(log2(max(1.0, footprintM * 0.44)) + 0.62, 0.58, 2.75);
  let d4 = textureSampleLevel(ucDetailTex, ucRepeatLinear, dCoord0, detLod);
  return vec2f(mzRemap(d4.r, 0.44, 0.90), d4.g);
}

// Primary ray density + cached macro weather pass-through.
fn ucEvaluatePrimaryDensity(
  relPos: vec3f,
  h: f32,
  dh: f32,
  footprintM: f32,
  distM: f32,
  detailMode: u32,
  weatherIn: UcMacroWeather,
  hasWeatherIn: bool,
  checkVdb: bool,
  withVdbShadow: bool,
  convSupp: f32,
  gCtx: UcGlobalLowCtx
) -> UcPrimaryDensity {
  return ucEvaluateDensityCore(relPos, h, dh, footprintM, distM, detailMode, weatherIn, hasWeatherIn, checkVdb, withVdbShadow, convSupp, gCtx);
}

fn ucConvectiveSuppression(highSunTrans: f32) -> f32 {
  if (UC_DRIVEN_DECK || !UC_ENABLE_HIGH) {
    return 0.0;
  }
  return smoothstep(0.78, 0.42, highSunTrans) * uc.lowPolarPhase.z;
}

// Dedicated single-path ultra-lean procedural extinction probe for shadow-cone taps & vertical skyVis.
// Maintains exact vault, crownCarve, and detail parity with ucEvaluateDensityCore.
fn ucEvaluateShadowSigma(
  relPos: vec3f,
  h: f32,
  dh: f32,
  footprintM: f32,
  useFine: bool,
  sampleCurl: bool,
  sample3d: bool,
  weatherIn: UcMacroWeather,
  hasWeatherIn: bool,
  convSupp: f32,
  gCtx: UcGlobalLowCtx
) -> f32 {
  if (h <= uc.shell.x + ucBaseFloorOffsetM() || h > uc.shell.y || uc.cloudShape.y <= 0.0) {
    return 0.0;
  }
  var weather = weatherIn;
  if (!hasWeatherIn) {
    let n = ucUnitUpAt(relPos);
    let surfDelta = ucSurfaceDelta(relPos, dh);
    weather = ucSampleShadowWeather(surfDelta, n, footprintM, gCtx);
  }
  let prof = ucDimensionalProfile(h, weather);
  let dimProfile = prof.x;
  if (dimProfile <= 0.002) {
    return 0.0;
  }
  let hf = prof.y;
  let convSuppWS = smoothstep(0.0, 0.06, convSupp);
  let effHf = select(hf, hf / max(0.34, 1.0 - convSupp * 0.62), convSupp > 1e-4);
  if (effHf >= 1.0) {
    return 0.0;
  }
  let suppTopFade = mix(1.0, 1.0 - smoothstep(0.56, 1.0, effHf), convSuppWS);
  let subWeight = prof.z;
  let overlapDamp = prof.w;
  let activeCov = mix(weather.coverage, weather.subCov, subWeight);
  let subSolidScale = mix(1.0, select(0.55, 0.85, uc.lowRegime.w < 0.0), subWeight);
  let solidCore = uc.lowRegime.z * subSolidScale;
  let deckPillowW = smoothstep(0.08, 0.42, uc.lowRegime.z);
  let globalActiveS = uc.globalCloud.x > 0.5 && uc.globalCloud.y > 0.01;
  let camHS = max(0.0, uc.cameraUp.w);
  let orbHandoffS = select(select(0.0, smoothstep(10000.0, 38000.0, camHS), globalActiveS), 0.0, UC_LOW_ALT_MARCH);
  let sculptBoostS = clamp(uc.shapeStyleCtrl.x, 0.0, 1.0);

  let stormSoftS = gCtx.hydroMod.w;
  let convCalmS = select(1.0, 1.0 - smoothstep(0.28, 0.72, gCtx.macroA.z), gCtx.macroA.z >= 0.0);
  let stratDeckMaskS = smoothstep(0.52, 0.90, activeCov) * convCalmS * (1.0 - stormSoftS);

  var wn = vec4f(0.5);
  let shearOffS = ucLowWindShearOffset(hf, deckPillowW) * (1.0 - orbHandoffS * 0.75);
  let shearedPosS = relPos + shearOffS;
  var warped = shearedPosS;
  var macroLobe = 0.52;
  var billowMacro = 0.52;
  var hfLocal = hf;
  var underZone = 0.0;
  var sculptedProfile = dimProfile * suppTopFade;
  if (sample3d) {
    if (!UC_LOW_TIER && sampleCurl) {
      let worleyCoord = uc.curlPhase.xyz + shearedPosS * uc.curlPhase.w;
      let curlLodS = mix(clamp((footprintM - 28.0) * 0.008, 0.0, 0.85), clamp(log2(max(1.0, footprintM / 20.0)), 0.0, 2.00), orbHandoffS);
      wn = textureSampleLevel(ucCurlTex, ucRepeatLinear, worleyCoord, max(curlLodS, 0.35));
      let heightCurlS = mix(0.45, 1.25, smoothstep(0.06, 0.56, hf));
      let baseCalm = mix(heightCurlS, mix(0.30, 0.78, smoothstep(0.18, 0.70, hf)), deckPillowW);
      let curlAmp = uc.cloudDetail.x * mix(1.90, 1.0, deckPillowW) * baseCalm * (1.0 - smoothstep(65.0, 240.0, footprintM)) * (1.0 - orbHandoffS * 0.35);
      warped = shearedPosS + ucLowWarpOffset(wn.rgb, curlAmp);
    }
    let sCoord0 = uc.shapePhase.xyz + warped * uc.shapePhase.w;
    let lowShLod = clamp((footprintM - 28.0) * 0.008, 0.0, 0.85);
    let shLod = select(
      select(1.0, 1.85, UC_HIGH_ALT_MARCH || (!UC_LOW_ALT_MARCH && camHS > 14000.0)),
      mix(lowShLod, clamp(log2(max(1.0, footprintM / 15.0)), 0.0, 2.40), orbHandoffS),
      !UC_LOW_TIER && sampleCurl
    );
    let shape0 = mzRemap(textureSampleLevel(ucShapeTex, ucRepeatLinear, sCoord0, shLod).r, 0.61, 0.90);
    let shapeDomeS = smoothstep(0.04, 0.96, shape0);
    macroLobe = select(clamp(shapeDomeS * 0.78 + wn.r * 0.22, 0.0, 1.0), clamp(shapeDomeS * 0.78 + 0.110, 0.0, 1.0), UC_LOW_TIER);
    billowMacro = select(clamp(shapeDomeS * 0.72 + wn.r * 0.20 + wn.g * 0.08, 0.0, 1.0), clamp(shapeDomeS * 0.72 + 0.140, 0.0, 1.0), UC_LOW_TIER);
    let lobe01 = smoothstep(0.22, 0.78, macroLobe);
    let pillow = 1.0 - (1.0 - lobe01) * (1.0 - lobe01);
    let deckVault = mix(0.20, 0.30, clamp(solidCore * 1.4, 0.0, 1.0)) * (1.0 - stormSoftS) * max(stratDeckMaskS, smoothstep(0.28, 0.82, activeCov) * (1.0 - stormSoftS) * 0.78);
    let baseVaultDepth = mix(0.088, deckVault, deckPillowW) * overlapDamp;
    let localBaseHf = (1.0 - pillow) * baseVaultDepth;
    hfLocal = clamp((hf - localBaseHf) / max(0.35, 1.0 - localBaseHf), 0.0, 1.0);
    underZone = (1.0 - smoothstep(0.0, mix(0.18, 0.34, deckPillowW), hfLocal)) * mix(0.06, 0.94, deckPillowW);
    sculptedProfile = dimProfile * smoothstep(0.0, mix(0.10, 0.22, deckPillowW * (1.0 - stormSoftS)), hfLocal) * suppTopFade;
  }

  let billowZoneS =
    smoothstep(0.12, 0.44, hfLocal) *
    (1.0 - smoothstep(0.84, 0.99, hf)) *
    smoothstep(0.10, 0.38, sculptedProfile) *
    (1.0 - deckPillowW * 0.55) *
    (1.0 - stormSoftS) *
    (1.0 - orbHandoffS);
  let interiorCore = solidCore *
    smoothstep(0.68, 0.94, activeCov) *
    convCalmS *
    smoothstep(0.32, 0.52, hf) *
    (1.0 - smoothstep(0.64, 0.86, hf));
  let flankCarve = mix(1.0, mix(1.04, 1.0, smoothstep(0.70, 0.94, activeCov)), deckPillowW * (1.0 - stormSoftS));
  let crownPeak = mix(1.16, 1.08, deckPillowW) * mix(1.0, 1.06, sculptBoostS);
  let crownCarve = mix(1.0, crownPeak, smoothstep(0.52, 0.94, effHf));
  let underSoftCarve = mix(1.0, mix(0.92, 0.72, deckPillowW), underZone) * mix(1.0, 0.48, stormSoftS * underZone);
  let rawCarveSoftS = select(select(0.0, smoothstep(16000.0, 44000.0, camHS), globalActiveS), 0.0, UC_LOW_ALT_MARCH);
  let orbCarveSoftS = rawCarveSoftS * gCtx.macroA.w;
  let shapeAmt = clamp(
    uc.cloudShape.z * flankCarve * crownCarve * underSoftCarve * mix(1.0, 0.44, interiorCore) * mix(1.0, 0.92, orbCarveSoftS),
    0.0,
    1.08
  );
  let suppCarveLift = convSupp * mix(0.34, 0.20, smoothstep(0.35, 0.85, billowMacro));
  let billowBulgeS =
    smoothstep(0.56, 0.92, billowMacro) *
    mix(0.036, 0.056, sculptBoostS) *
    billowZoneS *
    smoothstep(0.12, 0.36, sculptedProfile);
  let carveDepthS = mix(0.72, 0.74, deckPillowW);
  let carveFloor = (1.0 - billowMacro) * shapeAmt * carveDepthS + suppCarveLift;
  var pDen = mzRemap(sculptedProfile + billowBulgeS, carveFloor, 1.0);
  if (pDen <= 0.001) {
    return 0.0;
  }

  let detTopCapS = mix(0.90, 0.95, sculptBoostS);
  if (UC_ENABLE_FINE_SHADOW && !UC_LOW_TIER && sample3d && useFine && uc.cloudShape.w > 0.001 && pDen < detTopCapS) {
    let detailFade = 1.0 - smoothstep(uc.marchB.w * 0.18, uc.marchB.w * 0.72, footprintM);
    let edgeLo = clamp(mix(0.36, 0.48, underZone) + convSupp * 0.14, 0.34, 0.70);
    let edgeBand = 1.0 - smoothstep(edgeLo, detTopCapS, pDen);
    if (detailFade > 0.01 && edgeBand > 0.01) {
      let detPos = ucLowDetailWarpPos(shearedPosS, warped);
      if (ucHasNubisNoise()) {
        let underFlatS = (1.0 - smoothstep(0.02, 0.28, hfLocal)) * (1.0 - deckPillowW);
        let nCoord = fract(uc.curlPhase.xyz * 4.0) + detPos * (uc.curlPhase.w * 4.0);
        let nLod = clamp(log2(max(1.0, footprintM / 3.8)) + 0.18, 0.18, 2.95);
        let n4 = textureSampleLevel(ucDetailTex, ucRepeatLinear, nCoord, nLod);
        let wispyN = mix(n4.r, n4.g, pDen);
        let billowAmpS = mix(0.32, 0.50, deckPillowW);
        let billowyN = mix(n4.b * billowAmpS, n4.a * billowAmpS, pow(max(pDen, 1e-4), 0.25));
        let wispToBillow = clamp(max(billowZoneS * 1.10, deckPillowW * 0.84) - convSupp * 0.55, 0.0, 1.0);
        let baseWispBoostS = mix(wispyN * 0.84, max(wispyN * 1.35, billowyN * 0.78), underFlatS * 0.72);
        let effEdgeBandS = max(underFlatS * 0.36, edgeBand);
        let underCutScaleS = mix(0.92, 0.68, deckPillowW);
        let cut = mix(baseWispBoostS, billowyN, wispToBillow) * uc.cloudShape.w * detailFade * effEdgeBandS * mix(0.92, underCutScaleS, underZone) * uc.lowDetailCtrl.y;
        pDen = mzRemap(pDen, cut, 1.0);
      } else {
        let dCoord0 = uc.detailPhase.xyz + detPos * uc.detailPhase.w;
        let detLod = clamp(log2(max(1.0, footprintM * 0.44)) + 0.38, 0.38, 2.6);
        let det0 = mzRemap(textureSampleLevel(ucDetailTex, ucRepeatLinear, dCoord0, detLod).r, 0.44, 0.90);
        let detFbm = det0 * 0.78 + wn.b * 0.22;
        let wispMod = mix(
          pow(clamp(1.0 - detFbm, 0.0, 1.0), 1.62),
          pow(clamp(detFbm, 0.0, 1.0), 2.10),
          0.24
        );
        let billowMod = pow(clamp(1.0 - detFbm, 0.0, 1.0), 1.24);
        let wispToBillow = clamp(billowZoneS * 1.15 - convSupp * 0.55, 0.0, 1.0);
        let modifier = mix(wispMod, billowMod, wispToBillow);
        let detBaseGain = mix(0.76, 0.58, deckPillowW) * mix(1.0, 1.12, sculptBoostS) * uc.lowDetailCtrl.y * (1.0 + convSupp * 0.45);
        let cut = modifier * uc.cloudShape.w * detailFade * edgeBand * (detBaseGain * mix(1.0, 0.28, underZone));
        pDen = mzRemap(pDen, cut, 1.0);
      }
      if (pDen <= 0.001) {
        return 0.0;
      }
    }
  } else if (UC_LOW_TIER && !UC_HIGH_ALT_MARCH && sample3d && uc.cloudShape.w > 0.001 && pDen < detTopCapS) {
    let edgeLo = clamp(mix(0.36, 0.48, underZone) + convSupp * 0.14, 0.34, 0.70);
    let edgeBand = 1.0 - smoothstep(edgeLo, detTopCapS, pDen);
    let wispToBillow = clamp(billowZoneS * 1.15 - convSupp * 0.55, 0.0, 1.0);
    let modifier = mix(0.315, 0.423, wispToBillow);
    let detBaseGain = mix(0.76, 0.58, deckPillowW) * mix(1.0, 1.12, sculptBoostS) * uc.lowDetailCtrl.y * (1.0 + convSupp * 0.45);
    let cut = modifier * uc.cloudShape.w * edgeBand * (detBaseGain * mix(1.0, 0.28, underZone));
    pDen = mzRemap(pDen, cut, 1.0);
    if (pDen <= 0.001) {
      return 0.0;
    }
  }

  let farSoftEnd = max(155000.0, uc.cameraUp.w * 2.60);
  let surfDistS = length(ucSurfaceDelta(relPos, dh));
  let farSoft = mix(1.0, 0.48, smoothstep(45000.0, farSoftEnd, surfDistS));
  let solidBody = smoothstep(0.16, 0.62, activeCov) * smoothstep(0.06, 0.32, hfLocal);
  let wispyRampS = mix(0.76, 0.62, solidBody * farSoft);
  let billowRampS = mix(0.58, 0.46, solidBody * farSoft);
  let rampHi = mix(wispyRampS, billowRampS, billowZoneS) * mix(1.0, 0.92, sculptBoostS);
  let crisp = mzRemap(pDen, 0.0, rampHi);
  let heightDensity = mix(0.42, 1.22, smoothstep(0.0, 0.32, hfLocal)) * (1.0 - 0.14 * smoothstep(0.82, 1.0, hf));
  let suppSigmaScale = 1.0 - convSupp * 0.32;
  let procCanyonRecedeS = ucProcNearCanyonScale(surfDistS, orbHandoffS, stormSoftS);
  return pow(crisp, mix(1.12, 1.08, orbHandoffS)) * heightDensity * weather.densityBias * farSoft * suppSigmaScale * procCanyonRecedeS * (UC_PEAK_SIGMA_BASE * uc.cloudShape.y);
}

fn ucEvaluateDensity(
  relPos: vec3f,
  h: f32,
  dh: f32,
  footprintM: f32,
  distM: f32,
  detailMode: u32
) -> UcDensityEval {
  let emptyW = UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
  let gCtx = ucFetchGlobalLowCtx(ucUnitUpAt(relPos));
  return ucEvaluateDensityCore(relPos, h, dh, footprintM, distM, detailMode, emptyW, false, true, detailMode == 2u, 0.0, gCtx).eval;
}
