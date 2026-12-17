// Unified single-layer density field:
//   - Macro layout: three-geospatial local_weather.png (broad cumulus fleets, connected decks, clear blue lanes)
//   - Dimensional profile: flat realistic condensation base (LCL), horizontal cumulus aspect ratio (~2.5:1),
//     smoothly capped below 1.0 on the crown so 3D Worley ALWAYS sculpts real billowing turrets across the top
//     and sides (never extruded flat-topped blocks or pointy snow spires!)
//   - Multi-3D-texture cauliflower sculpting (normalized dynamic ranges, silky volumetric edges, zero sand grain):
//       shape.bin (128^3 R8 Perlin-Worley) + weather_noise_64.rgba8 (64^3 RGBA8 Worley FBM)
//       + shape_detail.bin (32^3 R8 Worley) + turbulence.png (local ENU base wisps)
//   - M2 Towering Hero VDB Cumulus Congestus (Nubis^3 architecture):
//       2x2 atlas of 128x128x96 RG8 (256x256x96 = 12.0 MB, CC0 JangaFX-CloudPack cloud_02/03/05/09):
//       R = crisp fluid density, G = 18-direction pre-baked hemispherical internal AO.
//       Spawned WHOLE at jittered cell centers inside real weather cloud banks (never sliced in half!),
//       soaring cleanly above the shallow deck ceiling up to +1,950 m, NEVER gated by ray-step effFootprint
//       (visible 0..88 km across horizon!), and finished up close with 3-9 m procedural cauliflower carving!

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
  vz: f32,
  sunTau: f32,
  presence: f32,
  inBounds: u32,
};

// World-locked, non-repeating 1-CELL cinema hero cumulus lookup into 2x2 3D hero atlas (procedural 256x256x64 RGBA8 or VDB 256x256x96 RG8).
// Keeping optional 3-tap L1 intra-tile sun shadow inside ucSampleVdbHero (gated strictly by withSunShadow && rawD > 0.025)
// eliminates the duplicate 90-line ucEvaluateVdbSunTau from the lighting-stage VGPR peak!
fn ucSampleVdbHero(
  surfDelta: vec3f,
  n: vec3f,
  h: f32,
  distM: f32,
  lightDir: vec3f,
  withSunShadow: bool,
  gCtx: UcGlobalLowCtx
) -> UcVdbHeroSample {
  let vdbW = uc.cloudExtra.y * uc.vdbCellOrigin.w;
  if (vdbW <= 0.001 || distM >= 86000.0 || h < uc.shell.x - 80.0 || h > ucCloudTopAlt()) {
    return UcVdbHeroSample(0.0, 1.0, 0.0, 0.0, 0.0, 0u);
  }
  let targetCov = gCtx.macroA.x;
  if (targetCov <= 0.04) {
    return UcVdbHeroSample(0.0, 1.0, 0.0, 0.0, 0.0, 0u);
  }
  let f = ucResolveHeroFace(surfDelta, n, lightDir);
  if (f.domW <= 0.002) {
    return UcVdbHeroSample(0.0, 1.0, 0.0, 0.0, 0.0, 0u);
  }

  let invCell = uc.vdbCellFrac.w;
  let p = f.frac2 + f.delta2 * invCell;
  let cell = floor(p);
  let cid = (vec2i(f.baseId2) + vec2i(cell)) & vec2i(1023);
  let hA = ucHashCell2(cid, f.faceId);
  if (hA.w > 0.44) {
    return UcVdbHeroSample(0.0, 1.0, 0.0, 0.0, 0.0, 0u);
  }
  let hB = ucHashCell2(cid + vec2i(317, 613), f.faceId ^ 7u);
  let halfSpan = mix(0.29, 0.41, hB.x);
  // Organic in-cell jitter strictly inside [0, 1] breaks grid-aligned spacing while preserving zero cross-cell seams.
  let jitterSpan = max(0.12, 0.92 - 2.0 * halfSpan);
  let center = cell + vec2f(0.5) + (hA.xy - vec2f(0.5)) * jitterSpan;
  let diff = p - center;
  let maxR = halfSpan * 0.96;
  if (dot(diff, diff) >= maxR * maxR) {
    return UcVdbHeroSample(0.0, 1.0, 0.0, 0.0, 0.0, 0u);
  }

  let tIdx = ucHeroSelectTile(hA.w, hB.z);
  let weatherConvW = ucHeroConvectiveGate(tIdx, gCtx);
  if (weatherConvW <= 0.004) {
    return UcVdbHeroSample(0.0, 1.0, 0.0, 0.0, 0.0, 0u);
  }
  // Exact zero-texture altitude & rotated-box bounds checks BEFORE calling ucSampleFaceDeckAt!
  let heroBase = uc.shell.x + mix(-40.0, 220.0, hB.z);
  let heroTopMax = uc.shell.y + 1.12 * ucHeroTileHeightScale(tIdx) * (1450.0 * vdbW);
  if (h <= heroBase + 6.0 || h >= heroTopMax) {
    return UcVdbHeroSample(0.0, 1.0, 0.0, 0.0, 0.0, 0u);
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
  if (abs(lu) >= 0.485 || abs(lv) >= 0.485) {
    return UcVdbHeroSample(0.0, 1.0, 0.0, 0.0, 0.0, 0u);
  }
  let spawnThresh = ucHeroSpawnThresh(targetCov);
  let centerDelta2 = (center - f.frac2) / invCell;
  let cellDeck = ucSampleFaceDeckAt(centerDelta2, f.faceAxis);
  // Anchor towering cumulus inside mature parent cloud ridges with natural power-law peak height hierarchy.
  let deckGate = smoothstep(spawnThresh + 0.12, spawnThresh + 0.24, cellDeck);
  if (deckGate < 0.25) {
    return UcVdbHeroSample(0.0, 1.0, 0.0, 0.0, 0.0, 0u);
  }
  let surfDist = length(surfDelta);
  let bankMaturity = smoothstep(spawnThresh + 0.12, min(0.95, spawnThresh + 0.42), cellDeck);
  let hPower = pow(clamp(hB.w * bankMaturity, 0.0, 1.0), 1.45);
  let heroTop = uc.shell.y + mix(0.06, 1.12, hPower) * ucHeroTileHeightScale(tIdx) * (1450.0 * vdbW);
  let heroH = max(700.0, heroTop - heroBase);
  let vz = (h - heroBase) / heroH;
  if (vz <= 0.008 || vz >= 0.992) {
    return UcVdbHeroSample(0.0, 1.0, 0.0, 0.0, 0.0, 0u);
  }

  let atlasPad = vec3f(1.0, 1.0, 0.5) / max(vec3f(1.0), vec3f(textureDimensions(ucVdbAtlasTex, 0)));
  let padU = atlasPad.x;
  let padV = atlasPad.y;
  let padW = atlasPad.z;
  let invGrid = 0.5;
  let tCol = f32(tIdx & 1u);
  let tRow = f32(tIdx >> 1u);
  let uLoc = clamp(lu + 0.5, padU, 1.0 - padU);
  let vLoc = clamp(lv + 0.5, padV, 1.0 - padV);
  let wLoc = clamp(vz, padW, 1.0 - padW);
  let uvw = vec3f((tCol + uLoc) * invGrid, (tRow + vLoc) * invGrid, wLoc);
  let rg = textureSampleLevel(ucVdbAtlasTex, ucClampLinear, uvw, 0.0).rg;

  let distFade = 1.0 - smoothstep(72000.0, 86000.0, surfDist);
  let solidGate = smoothstep(0.20, 0.55, deckGate);
  let pres = smoothstep(0.0, 0.25, vdbW) * distFade * f.domW * solidGate * weatherConvW;
  let rawD = rg.r;
  if (rawD <= 0.004 || pres <= 0.002) {
    return UcVdbHeroSample(0.0, 1.0, vz, 0.0, 0.0, 1u);
  }

  var sunTau = 0.0;
  if (withSunShadow && rawD > 0.025 && distM < 44000.0) {
    var sdu = (f.light2.x * cy - f.light2.y * sy) * invCell * invSpan;
    let sdv = (f.light2.x * sy + f.light2.y * cy) * invCell * invSpan;
    if (flipped) {
      sdu = -sdu;
    }
    let stepUvw = vec3f(sdu, sdv, dot(lightDir, n) / heroH);
    // Lean 1-tap intra-tower directional shadow (220 m) paired with World-Locked Froxel macro occlusion & 18-dir baked AO.
    let qLoc = vec3f(uLoc, vLoc, wLoc) + stepUvw * 220.0;
    if (qLoc.x > padU && qLoc.x < 1.0 - padU &&
        qLoc.y > padV && qLoc.y < 1.0 - padV &&
        qLoc.z > padW && qLoc.z < 1.0 - padW) {
      let qUvw = vec3f((tCol + qLoc.x) * invGrid, (tRow + qLoc.y) * invGrid, qLoc.z);
      let qd = mzRemap(textureSampleLevel(ucVdbAtlasTex, ucClampLinear, qUvw, 0.0).r, 0.04, 0.86);
      sunTau = pow(qd, 1.08) * 520.0 * pres * UC_PEAK_SIGMA_BASE * uc.cloudShape.y * 1.12;
    }
  }

  return UcVdbHeroSample(rawD, clamp(rg.g, 0.08, 1.0), vz, sunTau, pres, 1u);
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
  // Sculpted billowing cumulus shoulders: flat LCL condensation base and full domed crown
  // rising cleanly without flattening thick cloud seas into tabletop sheets or pinching into cones.
  let baseRamp = smoothstep(0.0, 0.10, hf);
  let topStart = mix(mix(0.46, 0.60, cType), 0.46, solidCore);
  let topFade = max(0.0, 1.0 - smoothstep(topStart, 1.0, hf));
  let topCurve = mix(topFade, sqrt(topFade), mix(0.56, 0.50, solidCore));
  let vertEnv = baseRamp * topCurve;
  let covDrive = mzRemap(cov, (1.0 - vertEnv) * mix(0.86, 0.82, solidCore), 1.02);
  let humilisTrim = select(1.0, 1.0 - 0.03 * smoothstep(0.68, 0.98, hf), isHumilis);
  let dimProfile = clamp(covDrive * vertEnv * humilisTrim, 0.0, 0.96);
  return vec2f(dimProfile, hf);
}

// Mathematically proven conservative lower base-offset floor per specialized cloud regime
// (regime 3 >= -85.8 m, regime 4/5 >= -90.24 m -> -96 m; humilis >= -113.19 m -> -120 m; generic -180 m).
fn ucBaseFloorOffsetM() -> f32 {
  if (uc.shell.y - uc.shell.x < 380.0) {
    return -180.0;
  }
  if (UC_DRIVEN_DECK) {
    return -96.0;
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
  let convMinFrac = select(mix(0.24, mix(0.28, 0.36, solidCore), deckHeightW), 0.24, regime == 2);
  let minHeightFrac = select(convMinFrac, 0.28, UC_HUMILIS_ONLY);
  let scSpan = 0.44 + 0.32 * smoothstep(0.18, 0.92, weather.cloudType) + 0.18 * smoothstep(0.26, 0.94, weather.coverage);
  let convMaxSpan = select(0.92, 0.95, regime == 2);
  let maxSpan0 = select(select(select(select(convMaxSpan, scSpan, regime == 3), 0.78, regime == 4), 0.94, regime == 5), 0.92, UC_HUMILIS_ONLY);
  let covHeightLo = select(
    select(
      mix(0.28, mix(0.34, 0.46, solidCore), deckHeightW),
      0.50,
      regime == 3
    ),
    0.36,
    UC_HUMILIS_ONLY
  );
  let covSpanHi = select(select(0.74, 0.84, regime == 3), 0.74, UC_HUMILIS_ONLY);
  let heightScale0 = mix(minHeightFrac, maxSpan0, smoothstep(0.05, 0.90, weather.cloudType)) *
    mix(covHeightLo, 1.0, smoothstep(0.08, covSpanHi, weather.coverage));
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

// Exact conservative 2D cell + hero bounding cylinder DDA step for upper air above uc.shell.y.
// Eliminates BOTH step starvation on grazing horizon rays (jumps up to 5.2 km across empty cells in 1 iteration)
// AND blind upper-sky leaps that previously skipped over narrow VDB side wings / punched speckled holes.
struct UcHeroSkip {
  stepM: f32,
  insideHero: u32,
};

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
  let vdbW = uc.cloudExtra.y * uc.vdbCellOrigin.w;
  let targetCov = gCtx.macroA.x;
  if (vdbW <= 0.001 || targetCov <= 0.04 || distM >= 86000.0) {
    return UcHeroSkip(maxSkipM, 0u);
  }
  let n = ucUnitUpAt(relPos);
  let surfDelta = ucSurfaceDelta(relPos, dh);
  let f = ucResolveHeroFace(surfDelta, n, vec3f(0.0, 1.0, 0.0));

  // Local tangent velocity of surfDelta per metre along ray dir (exact on sphere at current sample).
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

  let p = f.frac2 + f.delta2 * invCell;
  let cell = floor(p);
  let tx = select(1e9, (cell.x + select(0.0, 1.0, dir2.x > 0.0) - p.x) / dir2.x, abs(dir2.x) > 1e-10);
  let ty = select(1e9, (cell.y + select(0.0, 1.0, dir2.y > 0.0) - p.y) / dir2.y, abs(dir2.y) > 1e-10);
  // Cap per-step jump to 5.2 km (or 900 m near cube-face seams) so spherical linearization stays within < 2 m.
  let seamCap = select(5200.0, 900.0, f.domW < 0.99);
  let cellExit = min(maxSkipM, min(max(minAdvanceM, min(tx, ty) + 20.0), seamCap));

  if (f.domW <= 0.002) {
    return UcHeroSkip(cellExit, 0u);
  }
  let cid = (vec2i(f.baseId2) + vec2i(cell)) & vec2i(1023);
  let hA = ucHashCell2(cid, f.faceId);
  if (hA.w > 0.44) {
    return UcHeroSkip(cellExit, 0u);
  }
  let hB = ucHashCell2(cid + vec2i(317, 613), f.faceId ^ 7u);
  let halfSpan = mix(0.29, 0.41, hB.x);
  let jitterSpan = max(0.12, 0.92 - 2.0 * halfSpan);
  let center = cell + vec2f(0.5) + (hA.xy - vec2f(0.5)) * jitterSpan;
  let diff = p - center;
  // +0.012 cell (~82 m) conservative radial pad absorbs spherical curvature over one cell chord (maxR+0.012 <= 0.406!).
  let padR = halfSpan * 0.96 + 0.012;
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

  let tIdx = ucHeroSelectTile(hA.w, hB.z);
  if (ucHeroConvectiveGate(tIdx, gCtx) <= 0.004) {
    return UcHeroSkip(cellExit, 0u);
  }
  let spawnThresh = ucHeroSpawnThresh(targetCov);
  let centerDelta2 = (center - f.frac2) / invCell;
  let cellDeck = ucSampleFaceDeckAt(centerDelta2, f.faceAxis);
  if (smoothstep(spawnThresh + 0.12, spawnThresh + 0.24, cellDeck) < 0.25) {
    return UcHeroSkip(cellExit, 0u);
  }
  let bankMaturity = smoothstep(spawnThresh + 0.12, min(0.95, spawnThresh + 0.42), cellDeck);
  let hPower = pow(clamp(hB.w * bankMaturity, 0.0, 1.0), 1.45);
  let heroBase = uc.shell.x + mix(-40.0, 220.0, hB.z);
  let heroTop = uc.shell.y + mix(0.06, 1.12, hPower) * ucHeroTileHeightScale(tIdx) * (1450.0 * vdbW);
  // Spherical height along a straight ray is convex: above heroTop and climbing can never re-enter heroTop.
  if (h >= heroTop + 20.0 && localMu >= 0.0) {
    return UcHeroSkip(cellExit, 0u);
  }
  // Below heroBase and descending gently stays under the hero skirt.
  if (h <= heroBase - 20.0 && localMu <= -0.02) {
    return UcHeroSkip(cellExit, 0u);
  }

  // If moving downward strictly above heroTop, jump conservatively to heroTop plane first (zero overshoot on sphere).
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
  return textureSampleLevel(ucWeatherTex, ucRepeatLinear, uv, 0.6).rg;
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

// World-anchored soft, wispy evaporative fractostratus (pannus/scud) beneath precipitating nimbostratus bases:
// uses a broad 2x low-frequency macro envelope, gently varying condensation band (no folded thin shells),
// and multiplicative low-frequency 3D Perlin-Worley softness (no hard knife-edge erosion or curl distortion).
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

  // Gentle condensation height undulation (~60 m) and generous vertical thickness (100-150 m)
  // so rays step smoothly through volumetric mist instead of slicing folded 2D sheets.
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
    // Broad, softly wind-elongated 3D shape modulation (multiplicative, zero hard cutout cliffs).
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

// Fast shallow-only envelope (used when hero bounding cylinders are already guarded by ucHeroUpperSkip DDA).
// Uses dominant-face 2-fetch macro weather with a small conservative coverage pad so coarse skipping never clips cloud rims,
// while eliminating two full 3-axis triplanar+turbulence inline trees from ucMarchFragmentMain.
fn ucEvaluateShallowEnvelope(relPos: vec3f, h: f32, dh: f32, footprintM: f32, distM: f32, gCtx: UcGlobalLowCtx) -> f32 {
  if (h < uc.shell.x - ucSubCloudPadM() - 20.0 || h > uc.shell.y) {
    return 0.0;
  }
  let n = ucUnitUpAt(relPos);
  let surfDelta = ucSurfaceDelta(relPos, dh);
  let pannusEnv = ucEvaluatePannusEnvelope(surfDelta, n, h, distM, gCtx.fx.xyz);
  // Early-out before main weather evaluation when sub-cloud pannus already exceeds the sole 0.0005 envelope threshold.
  if (pannusEnv > 0.0005 || h <= uc.shell.x + ucBaseFloorOffsetM()) {
    return pannusEnv;
  }
  // Low tier uses the same 2-fetch dominant-face weather as ucEvaluateDensityCore (cuts 9->2 fetches)
  // and skips proven sub-erosion coastal haze before entering fine march or touching 3D shape textures.
  var weather: UcMacroWeather;
  if (UC_LOW_TIER) {
    weather = ucSampleShadowWeather(surfDelta, n, footprintM, gCtx);
  } else {
    // Use the exact same turbulence-warped macro weather as ucEvaluateDensityCore (plus conservative pad)
    // so coarse-skip NEVER slices off turbulence-displaced cumulus rims or creates binary jitter cliffs!
    weather = ucSampleMacroWeatherWithCtx(surfDelta, n, footprintM, distM, gCtx);
    if (weather.coverage > 0.001) {
      weather.coverage = min(1.0, weather.coverage + 0.024);
    }
    if (weather.subCov > 0.001) {
      weather.subCov = min(1.0, weather.subCov + 0.024);
    }
  }
  let dimProf = ucDimensionalProfile(h, weather).x;
  if (UC_LOW_TIER && pannusEnv <= 0.0005) {
    // Mathematically conservative floor when UC_LOW_TIER matches High's mean/variance (billowMacro <= 0.831):
    // dimProfile below this threshold is guaranteed to be carved to zero by carveFloor + analytic detail cut.
    let lowSkipFloor = max(0.0005, uc.cloudShape.z * 0.055 + uc.cloudShape.w * 0.035);
    if (dimProf <= lowSkipFloor) {
      return 0.0;
    }
  }
  return max(dimProf, pannusEnv);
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
    // Keep coarse-skip envelope strictly conservative out to r = maxR (ucHeroEnvelopeActive squares radialSoft for ground shadows).
    let heroSkip = select(0.0, max(heroEnv, 0.02), heroEnv > 0.0);
    return vec4f(heroSkip, 0.85, heroEnv * 0.75, 1.0);
  }
  // Check shallow macro weather FIRST inside the main layer — avoids running hero envelope loop when already inside a cloud bank!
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
//   1 = fine procedural detail only (near shadow tap 0 — zero VDB cell loop overhead!)
//   2 = realtime primary ray: soaring VDB hero + full 4-layer 3D detail
//   3 = Teacher physical MC: soaring VDB hero (without analytic shadow probes) + fine detail
//   4 = fast conservative in-bank empty-skip probe: coarse shape + 1-tap VDB density (no shape1 / detail / micro)
//   5 = deep interior shading step (T < 0.44): skips invisible interior shape1 + ucDetailTex while preserving exact relief & AO
// Maps normalized low-cloud curlWispiness in [0, 1] (validated on CPU into lowPolarPhase.w) from isotropic fold-free
// advection (0.0 -> G=0.42, B=0.35, 0.30x detail) through balanced soft wisps (0.5 -> G=0.52, B=0.62, 1.0x detail)
// to stylized high-contrast streaking (1.0 -> G=0.65, B=1.00, 1.0x detail). Shared identically by primary and shadow paths.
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

  // Evaluate sparse towering M2 hero VDB congestus ONLY when enabled & inside/near an active hero bounding cylinder.
  var heroRes = UcVdbHeroSample(0.0, 1.0, 0.0, 0.0, 0.0, 0u);
  if (UC_ENABLE_VDB && checkVdb && detailMode >= 2u && uc.cloudExtra.y > 0.001 && uc.vdbCellOrigin.w > 0.5) {
    let activeLight = select(uc.moonDirLux.xyz, uc.sunDirLux.xyz, uc.sunDirLux.w > 0.0);
    let hasLight = (uc.sunDirLux.w + uc.moonDirLux.w) > 0.0;
    heroRes = ucSampleVdbHero(surfDelta, n, h, distM, activeLight, withVdbShadow && detailMode == 2u && hasLight && distM < 46000.0, gCtx);
  }

  let hasHero = UC_ENABLE_VDB && heroRes.density > 0.004 && heroRes.presence > 0.002;
  let solidHeroCore = hasHero && heroRes.density * heroRes.presence >= 0.72;

  // Above the shallow procedural ceiling OR deep inside an opaque VDB hero core, skip triplanar macroWeather & shape0!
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
  // Crisp low-altitude mip progression: keeps sunlit billowing lobes tight and creamy out to 25+ km
  // while smoothly pre-filtering distant horizons without wooly cotton fuzz.
  let lowFarLod = clamp((footprintM - 26.0) * 0.0085, 0.0, 0.95);
  let lowTierLodBias = select(0.0, 0.55, UC_LOW_TIER);
  let shapeLod0 = mix(min(1.55, lowFarLod + lowTierLodBias), clamp(log2(max(1.0, footprintM / 15.0)) + lowTierLodBias, 0.0, 2.40), orbHandoff);
  let shapeLod1 = mix(lowFarLod, clamp(log2(max(1.0, footprintM / 8.5)), 0.0, 2.60), orbHandoff);
  let curlLod = mix(lowFarLod, clamp(log2(max(1.0, footprintM / 20.0)), 0.0, 2.00), orbHandoff);
  if ((!UC_LOW_TIER && hasShallow && !isLowTierVol && footprintM < 150.0) || heroNeedsDetail) {
    let worleyCoord = uc.curlPhase.xyz + relPos * uc.curlPhase.w;
    wn = textureSampleLevel(ucCurlTex, ucRepeatLinear, worleyCoord, curlLod);
    // Keep hanging underside pillows silky on large stratiform decks (deckPillowW = 1),
    // while keeping primary & shadow curl attenuation identical across altitude.
    let baseCalm = mix(mix(0.60, 0.34, deckPillowW), 0.94, smoothstep(0.14, 0.74, hf));
    let curlAmp = uc.cloudDetail.x * baseCalm * (1.0 - smoothstep(55.0, 148.0, footprintM)) * (1.0 - orbHandoff * 0.35);
    warped = relPos + ucLowWarpOffset(wn.rgb, curlAmp);
  }

  // --- 1) Shallow connected three-geospatial x Nubis procedural cloud deck (100% preserved M1 quality) ---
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
      let shape0 = mzRemap(textureSampleLevel(ucShapeTex, ucRepeatLinear, sCoord0, shapeLod0).r, 0.54, 0.93);
      // Pure broad macro dome BEFORE high-frequency knuckle/wn.g -> sweeping silky 1.5-2.5 km hanging pillows!
      // When UC_LOW_TIER skips ucCurlTex (mean wn.rg ~= 0.50 while shape0 mean = 0.660) and shape1, match the
      // exact 1st/2nd moments of High/Medium (0.76*shape0 + 0.122 and 0.66*shape0 + 0.171) so low-coverage ocean
      // bays never sprout phantom high-tail shape0 cloud debris!
      let macroLobe = select(clamp(shape0 * 0.76 + wn.r * 0.24, 0.0, 1.0), clamp(shape0 * 0.76 + 0.122, 0.0, 1.0), isLowTierVol);
      var billowMacro = select(clamp(shape0 * 0.66 + wn.r * 0.24 + wn.g * 0.10, 0.0, 1.0), clamp(shape0 * 0.66 + 0.171, 0.0, 1.0), isLowTierVol);

      let activeCov = mix(weather.coverage, weather.subCov, subWeight);
      let subSolidScale = mix(1.0, select(0.55, 0.85, uc.lowRegime.w < 0.0), subWeight);
      let solidCore = uc.lowRegime.z * subSolidScale;

      // Gentle LCL condensation-base undulation (6-12%): keeps overhead stratiform decks billowing smoothly
      // without carving wispy vertical stalactite legs under a floating dark shelf when viewed from the side.
      let stormSoft = gCtx.hydroMod.w;
      let convCalm = select(1.0, 1.0 - smoothstep(0.28, 0.72, gCtx.macroA.z), gCtx.macroA.z >= 0.0);
      let stratDeckMask = smoothstep(0.60, 0.92, activeCov) * convCalm * (1.0 - stormSoft);
      let lobe01 = smoothstep(0.22, 0.78, macroLobe);
      let pillow = 1.0 - (1.0 - lobe01) * (1.0 - lobe01);
      let deckVault = mix(0.06, mix(0.09, 0.12, clamp(solidCore * 1.4, 0.0, 1.0)), max(stratDeckMask, smoothstep(0.35, 0.85, activeCov) * (1.0 - stormSoft) * 0.55));
      let baseVaultDepth = mix(0.05, deckVault, deckPillowW) * overlapDamp;
      let localBaseHf = (1.0 - pillow) * baseVaultDepth;
      let hfLocal = clamp((hf - localBaseHf) / max(0.35, 1.0 - localBaseHf), 0.0, 1.0);
      let underMask = smoothstep(0.0, mix(0.14, 0.16, deckPillowW * stratDeckMask), hfLocal);
      let underZone = (1.0 - smoothstep(0.0, mix(0.22, 0.28, deckPillowW), hfLocal)) * mix(0.26, 0.85, deckPillowW);
      let sculptedProfile = dimProfile * underMask * suppTopFade;

      // Secondary cauliflower knuckle: controlled primarily by resolvable footprint ratio (no double orbHandoff kill
      // that previously crushed 250 m billows to 1.5% across 15..55 km and collapsed tops into a flat sandpaper carpet).
      let convSculptW = select(
        (1.0 - deckPillowW) * (1.0 - stormSoft) * (1.0 - orbHandoff),
        0.0,
        UC_DRIVEN_DECK || UC_HIGH_ALT_MARCH
      );
      let isLowTierField = UC_LOW_TIER || uc.marchB.w < 16.0;
      let midWeight = select(
        1.0 - smoothstep(34.0, 115.0, footprintM),
        0.0,
        isLowTierField || detailMode >= 4u || (detailMode == 0u && footprintM >= 26.0)
      ) * mix(1.0, 0.55, underZone) * (1.0 - orbHandoff * 0.28);
      if (!UC_LOW_TIER && midWeight > 0.01) {
        let sPerm = vec3f(
          warped.x * 0.80 - warped.z * 0.60,
          warped.x * 0.36 + warped.y * 0.80 + warped.z * 0.48,
          warped.x * 0.48 - warped.y * 0.60 + warped.z * 0.64
        );
        // Clean world-locked secondary billow octave (no cascaded domain fold distortion -> creamy gonchar/tailfin domes).
        let sCoord1 = uc.shape2Phase.xyz + sPerm * uc.shape2Phase.w;
        let shape1 = mzRemap(textureSampleLevel(ucShapeTex, ucRepeatLinear, sCoord1, shapeLod1).r, 0.54, 0.93);
        let knuckle = shape1 * 0.66 + wn.g * 0.24 + wn.b * 0.10;
        let knuckleMix = mix(0.44, 0.38, deckPillowW);
        billowMacro = mix(billowMacro, billowMacro * (1.0 - knuckleMix) + knuckle * knuckleMix, midWeight);
      } else if (!UC_LOW_TIER && detailMode == 4u && !isLowTierField && footprintM < 115.0) {
        let skipMidW = (1.0 - smoothstep(34.0, 115.0, footprintM)) * mix(1.0, 0.55, underZone) * (1.0 - orbHandoff * 0.28);
        let knuckleMix = mix(0.44, 0.38, deckPillowW);
        billowMacro = min(1.0, billowMacro + (1.0 - billowMacro) * (knuckleMix * skipMidW));
      }

      // Support continuous broad stratiform sheet interiors while keeping gentle side/crown carving on
      // stratocumulus rolls (avoiding 1.46x combined side*crown erosion that sharpened domes into pointy cones).
      let interiorCore = solidCore *
        smoothstep(0.76, 0.96, activeCov) *
        convCalm *
        smoothstep(0.24, 0.50, hf) *
        (1.0 - smoothstep(0.66, 0.90, hf));
      let flankCarve = mix(1.0, mix(1.04, 1.0, smoothstep(0.70, 0.94, activeCov)), deckPillowW * (1.0 - stormSoft));
      let crownPeak = mix(1.07, 1.02, deckPillowW);
      let crownCarve = mix(1.0, crownPeak, smoothstep(0.48, 0.94, effHf));
      let underSoftCarve = mix(1.0, 0.78, underZone) * mix(1.0, 0.46, stormSoft * underZone);
      let rawCarveSoft = select(select(0.0, smoothstep(16000.0, 44000.0, camH), globalActive), 0.0, UC_LOW_ALT_MARCH);
      let orbCarveSoft = rawCarveSoft * gCtx.macroA.w;
      let shapeAmt = clamp(
        uc.cloudShape.z * flankCarve * crownCarve * underSoftCarve * mix(1.0, 0.62, interiorCore) * mix(1.0, 0.92, orbCarveSoft),
        0.0,
        1.08
      );
      // Daytime convective suppression beneath thick CM/CH shade raises the macro carve floor outer-first so puffs
      // shred into flat irregular Cu fractus rather than fading into smooth translucent spheres post-shaping.
      let suppCarveLift = convSupp * mix(0.34, 0.20, smoothstep(0.35, 0.85, billowMacro));
      // Sweeping macro-dome billow lift: builds rolling 1.5-3 km cloud-sea swells & proud convective crowns
      // while keeping valleys deep and LCL cloud bases flat (zero extra texture reads!).
      let seaSwellPop =
        smoothstep(0.42, 0.90, macroLobe) *
        mix(0.095, 0.068, deckPillowW) *
        (1.0 - stormSoft) *
        (1.0 - orbHandoff) *
        smoothstep(0.18, 0.52, hfLocal) *
        (1.0 - smoothstep(0.78, 0.98, hf)) *
        smoothstep(0.04, 0.20, sculptedProfile);
      let crownPop =
        seaSwellPop +
        smoothstep(0.54, 0.90, billowMacro) *
        0.036 *
        convSculptW *
        smoothstep(0.22, 0.56, hfLocal) *
        (1.0 - smoothstep(0.78, 0.98, hf)) *
        smoothstep(0.04, 0.22, sculptedProfile);
      let carveFloor = (1.0 - billowMacro) * shapeAmt * 0.80 + suppCarveLift;
      let protrudeGain = mix(0.044, 0.058, convSculptW);
      // Conservative margin pad on inFastSkip probes so outward rim protrusion cannot be skipped blindly.
      let skipProtrudePad = select(
        0.0,
        protrudeGain * uc.lowDetailCtrl.x * uc.cloudShape.w * (1.0 - smoothstep(5.0, 20.0, footprintM)) * orbDetailMask * (1.0 - orbHandoff),
        !UC_LOW_TIER && !UC_HIGH_ALT_MARCH && detailMode == 4u && uc.lowDetailCtrl.x > 0.001 && footprintM < 20.0 && sculptedProfile > 0.05
      );
      let baseSculpted = sculptedProfile + crownPop;
      var pDen = mzRemap(baseSculpted + skipProtrudePad, carveFloor, 1.0);
      procMargin = clamp((baseSculpted + skipProtrudePad - carveFloor) / max(0.08, 1.0 - carveFloor), -1.0, 1.0);

      // Clean gonchar/tailfin rim-only single-octave detail (strictly detTopCap = 0.74 so solid sunlit crowns stay
      // silky creamy billowing domes instead of speckled sandpaper, with mean-preserving distance attenuation):
      let detTopCap = 0.74;
      if (
        !UC_LOW_TIER &&
        !UC_HIGH_ALT_MARCH &&
        wantFineDetail &&
        uc.cloudShape.w > 0.001 &&
        pDen < detTopCap &&
        (pDen > 0.001 || (detailFade > 0.01 && uc.lowDetailCtrl.x > 0.001 && footprintM < 20.0 && sculptedProfile > 0.05 && baseSculpted > carveFloor - protrudeGain * uc.lowDetailCtrl.x))
      ) {
        let edgeLo = clamp(mix(0.32, 0.44, underZone) + convSupp * 0.14, 0.30, 0.62);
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
            let detPos = ucLowDetailWarpPos(relPos, warped);
            let dCoord0 = uc.detailPhase.xyz + detPos * uc.detailPhase.w;
            let detPair = ucSampleDetailPair(dCoord0, footprintM, 0.0);
            let rawDet = detPair.x * 0.76 + wn.b * 0.24;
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
              pow(clamp(1.0 - detFbm, 0.0, 1.0), 1.50),
              pow(clamp(detFbm, 0.0, 1.0), 2.00),
              0.20
            );
            let billowMod = pow(clamp(1.0 - detFbm, 0.0, 1.0), 1.32);
            let wispBias = mix(mix(0.75, 1.0, smoothstep(0.05, 0.28, hfLocal)), 0.55, convSupp * 0.65);
            let modifier = mix(wispMod, billowMod, wispBias);
            let detBaseGain = mix(0.46, 0.38, deckPillowW) * uc.lowDetailCtrl.y * (1.0 + convSupp * 0.22);
            let cutWeight = orbDetailMask;
            let cut = modifier * uc.cloudShape.w * cutWeight * effEdgeBand * (detBaseGain * mix(1.0, 0.28, underZone));
            pDen = mzRemap(effDen, cut, 1.0);
            procMargin = clamp((effDen - cut) / max(0.08, 1.0 - cut), -1.0, 1.0);
          } else {
            pDen = 0.0;
          }
        }
      } else if (
        UC_LOW_TIER &&
        !UC_HIGH_ALT_MARCH &&
        uc.cloudShape.w > 0.001 &&
        pDen > 0.001 &&
        pDen < detTopCap
      ) {
        // Zero-fetch analytic mean detail erosion (detFbm = 0.50) matching High/Medium's baseline rim cut
        // (applied in both fine march and inFastSkip probes so low tier culls sub-threshold bay fragments cleanly).
        let edgeLo = clamp(mix(0.32, 0.44, underZone) + convSupp * 0.14, 0.30, 0.62);
        let effEdgeBand = 1.0 - smoothstep(edgeLo, detTopCap, pDen);
        let wispBias = mix(mix(0.75, 1.0, smoothstep(0.05, 0.28, hfLocal)), 0.55, convSupp * 0.65);
        let modifier = mix(0.3328427, 0.4005349, wispBias);
        let detBaseGain = mix(0.46, 0.38, deckPillowW) * uc.lowDetailCtrl.y * (1.0 + convSupp * 0.22);
        let cut = modifier * uc.cloudShape.w * orbDetailMask * effEdgeBand * (detBaseGain * mix(1.0, 0.28, underZone));
        let pDenPre = pDen;
        pDen = mzRemap(pDenPre, cut, 1.0);
        procMargin = clamp((pDenPre - cut) / max(0.08, 1.0 - cut), -1.0, 1.0);
      }

      if (pDen > 0.001) {
        // Measure solidBody & vertical extinction ramp from `hfLocal` (above the curved hanging surface!)
        // briskly across the LCL base so lower faces carry solid cloud volume instead of a wispy curtain under an overhang.
        let solidBody = smoothstep(0.18, 0.66, activeCov) * smoothstep(0.06, 0.34, hfLocal);
        let baseRampHi = mix(mix(0.62, 0.70, deckPillowW), 0.46, solidBody * farSoft);
        let cw = uc.lowDetailCtrl.w;
        let rampCrisp = select(mix(1.26, 1.0, cw), mix(1.0, 0.68, clamp((cw - 1.0) * 1.333333, 0.0, 1.0)), cw > 1.0);
        let crispWeight = (1.0 - orbHandoff) * (1.0 - gCtx.hydroMod.w * 0.70);
        let rampHi = clamp(mix(baseRampHi, 0.96, orbHandoff * (1.0 - solidBody * 0.30)) * mix(1.0, rampCrisp, crispWeight), 0.24, 0.96);
        let crisp = mzRemap(pDen, 0.0, rampHi);
        // Peak remains strictly 1.22 so 1.22 * 1.24 = 1.5128 < 1.60 Teacher majorant stays exact.
        let heightDensity = mix(0.48, 1.22, smoothstep(0.0, 0.34, hfLocal)) * (1.0 - 0.12 * smoothstep(0.84, 1.0, hf));
        let suppSigmaScale = 1.0 - convSupp * 0.32;
        procSigma = pow(crisp, mix(1.02, 1.16, orbHandoff)) * heightDensity * weather.densityBias * farSoft * suppSigmaScale * peakBase;
        if (detailMode != 4u) {
          let fineTerm = select(wn.g * 0.65 + wn.b * 0.35, detFbmCached, detFbmCached >= 0.0);
          let smoothRelief = mix(fineTerm, macroLobe, underZone * 0.75);
          procRelief = clamp(macroLobe * 0.56 + smoothRelief * 0.44, 0.0, 1.0);
        }
      }
    }
  }

  // --- 2) Towering M2 Hero Cumulus Congestus / Anvil Cb (clean fluid VDB skeleton + sculpted creamy cauliflower) ---
  var heroSigma = 0.0;
  var heroMargin = -0.35;
  var heroMesoRelief = 0.5;
  var heroBumpSunTau = 0.0;
  if (UC_ENABLE_VDB && hasHero) {
    // Trim VDB box-perimeter trace haze cleanly (>= 0.06) so towering cumulus always read as solid sculpted liquid volumes.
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
      // Sculpted convective turrets + smooth crevices that fade strictly to zero by footprintM = 72 m
      // (eliminates the old 44 m / ~3 km boolean silhouette pop on approaching Hero towers!).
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
        let fineCut = billowMod * uc.cloudShape.w * hDetailFade * (0.44 * uc.lowDetailCtrl.y) * edgeBand;
        heroMargin = clamp((hDen - fineCut) / max(0.08, 1.0 - fineCut), -1.0, 1.0);
        hDen = mzRemap(hDen, fineCut, 1.0);
        heroMesoRelief = mix(heroMesoRelief, hDetFbm, 0.44 * hDetailFade);
      }
      // Zero-extra-fetch cauliflower turret crevice shadow from already-sampled hBillow + pre-baked 18-dir VDB AO
      // (eliminates an extra 3D ucShapeTex sample & loop VGPRs inside the hero VDB path).
      if (hDen > 0.001 && hMesoW > 0.06) {
        heroBumpSunTau = max(0.0, 0.56 - hBillow) * 1.15 * hMesoW * heroRes.presence;
      }
    }

    if (hDen > 0.001) {
      let heroRampHi = mix(0.62, 0.46, smoothstep(0.06, 0.42, heroRes.vz) * farSoft);
      let hCrisp = mzRemap(hDen, 0.0, heroRampHi);
      let hVert = mix(0.64, 1.24, smoothstep(0.0, 0.28, heroRes.vz)) * (1.0 - 0.10 * smoothstep(0.88, 1.0, heroRes.vz));
      heroSigma = pow(hCrisp, 0.96) * hVert * 1.18 * farSoft * peakBase * heroRes.presence;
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
    // Pack empty-sample signedMargin [-1..0] into unused baseRelief [0..1] (zero extra struct fields / VGPRs!).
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

  // Smooth union weight so towering heroes use their own vertical heightFrac, 18-dir baked AO, and L1 directional shadow,
  // while the surrounding shallow cloud sea remains 100% crisp M1 untouched!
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
  // Mean-preserving near-camera volumetric vapor modulation (~115 m period inside near-field Nyquist limit):
  // avoids 14.6x density swings (0.12..1.75) that previously caused feathery white blotches during cloud-top entry (f431).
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

// Single-fetch 64^3 detail sampler (creamy cauliflower lobes: skips mip-0 sub-voxel sand grain).
fn ucSampleDetailPair(dCoord0: vec3f, footprintM: f32, _microFade: f32) -> vec2f {
  let detLod = clamp(log2(max(1.0, footprintM * 0.44)) + 0.45, 0.45, 2.6);
  let d4 = textureSampleLevel(ucDetailTex, ucRepeatLinear, dCoord0, detLod);
  return vec2f(mzRemap(d4.r, 0.44, 0.90), d4.g);
}

// Primary ray density + cached macro weather pass-through (avoids redundant 2nd triplanar weather fetch in lighting!).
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
  // Trigger radiative convective suppression only under genuinely thick overlying cloud shade (< 0.78)
  // rather than shredding sunlit cumulus domes into porous grain beneath a faint 10% cirrus veil.
  return smoothstep(0.78, 0.42, highSunTrans) * uc.lowPolarPhase.z;
}

// Dedicated single-path ultra-lean procedural extinction probe for shadow-cone taps & vertical skyVis:
//   - sampleCurl=true, sample3d=true (near taps 0-1 at 22/62 m): full 3D Worley curl + shape0 (+ optional fine detail)
//   - sampleCurl=false, sample3d=true (mid-far taps 2-4 & skyVis at 155..920 m): skips 4-ch RGBA8 ucCurlTex -> single 1-ch R8 shape0
//   - sample3d=false (widest tap 5 at 2150 m, width 1.3 km): pure 2D macro expectation -> ZERO 3D reads, ZERO extra function clone!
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

  let stormSoftS = gCtx.hydroMod.w;
  let convCalmS = select(1.0, 1.0 - smoothstep(0.28, 0.72, gCtx.macroA.z), gCtx.macroA.z >= 0.0);
  let stratDeckMaskS = smoothstep(0.60, 0.92, activeCov) * convCalmS * (1.0 - stormSoftS);

  var wn = vec4f(0.5);
  var warped = relPos;
  var macroLobe = 0.52;
  var billowMacro = 0.52;
  var hfLocal = hf;
  var underZone = 0.0;
  var sculptedProfile = dimProfile * suppTopFade;
  if (sample3d) {
    if (!UC_LOW_TIER && sampleCurl) {
      let worleyCoord = uc.curlPhase.xyz + relPos * uc.curlPhase.w;
      let curlLodS = mix(clamp((footprintM - 28.0) * 0.008, 0.0, 0.85), clamp(log2(max(1.0, footprintM / 20.0)), 0.0, 2.00), orbHandoffS);
      wn = textureSampleLevel(ucCurlTex, ucRepeatLinear, worleyCoord, curlLodS);
      let baseCalm = mix(mix(0.60, 0.34, deckPillowW), 0.94, smoothstep(0.14, 0.74, hf));
      let curlAmp = uc.cloudDetail.x * baseCalm * (1.0 - smoothstep(65.0, 240.0, footprintM)) * (1.0 - orbHandoffS * 0.35);
      warped = relPos + ucLowWarpOffset(wn.rgb, curlAmp);
    }
    let sCoord0 = uc.shapePhase.xyz + warped * uc.shapePhase.w;
    let lowShLod = clamp((footprintM - 28.0) * 0.008, 0.0, 0.85);
    let shLod = select(
      select(1.0, 1.85, UC_HIGH_ALT_MARCH || (!UC_LOW_ALT_MARCH && camHS > 14000.0)),
      mix(lowShLod, clamp(log2(max(1.0, footprintM / 15.0)), 0.0, 2.40), orbHandoffS),
      !UC_LOW_TIER && sampleCurl
    );
    let shape0 = mzRemap(textureSampleLevel(ucShapeTex, ucRepeatLinear, sCoord0, shLod).r, 0.54, 0.93);
    macroLobe = select(clamp(shape0 * 0.76 + wn.r * 0.24, 0.0, 1.0), clamp(shape0 * 0.76 + 0.122, 0.0, 1.0), UC_LOW_TIER);
    billowMacro = select(clamp(shape0 * 0.66 + wn.r * 0.24 + wn.g * 0.10, 0.0, 1.0), clamp(shape0 * 0.66 + 0.171, 0.0, 1.0), UC_LOW_TIER);
    let lobe01 = smoothstep(0.22, 0.78, macroLobe);
    let pillow = 1.0 - (1.0 - lobe01) * (1.0 - lobe01);
    let deckVault = mix(0.06, mix(0.09, 0.12, clamp(solidCore * 1.4, 0.0, 1.0)), max(stratDeckMaskS, smoothstep(0.35, 0.85, activeCov) * (1.0 - stormSoftS) * 0.55));
    let baseVaultDepth = mix(0.05, deckVault, deckPillowW) * overlapDamp;
    let localBaseHf = (1.0 - pillow) * baseVaultDepth;
    hfLocal = clamp((hf - localBaseHf) / max(0.35, 1.0 - localBaseHf), 0.0, 1.0);
    underZone = (1.0 - smoothstep(0.0, mix(0.22, 0.28, deckPillowW), hfLocal)) * mix(0.26, 0.85, deckPillowW);
    sculptedProfile = dimProfile * smoothstep(0.0, mix(0.14, 0.16, deckPillowW * stratDeckMaskS), hfLocal) * suppTopFade;
  }

  let interiorCore = solidCore *
    smoothstep(0.76, 0.96, activeCov) *
    convCalmS *
    smoothstep(0.24, 0.50, hf) *
    (1.0 - smoothstep(0.66, 0.90, hf));
  let flankCarve = mix(1.0, mix(1.04, 1.0, smoothstep(0.70, 0.94, activeCov)), deckPillowW * (1.0 - stormSoftS));
  let crownPeak = mix(1.07, 1.02, deckPillowW);
  let crownCarve = mix(1.0, crownPeak, smoothstep(0.48, 0.94, effHf));
  let underSoftCarve = mix(1.0, 0.78, underZone) * mix(1.0, 0.46, stormSoftS * underZone);
  let rawCarveSoftS = select(select(0.0, smoothstep(16000.0, 44000.0, camHS), globalActiveS), 0.0, UC_LOW_ALT_MARCH);
  let orbCarveSoftS = rawCarveSoftS * gCtx.macroA.w;
  let shapeAmt = clamp(
    uc.cloudShape.z * flankCarve * crownCarve * underSoftCarve * mix(1.0, 0.62, interiorCore) * mix(1.0, 0.92, orbCarveSoftS),
    0.0,
    1.08
  );
  let suppCarveLift = convSupp * mix(0.34, 0.20, smoothstep(0.35, 0.85, billowMacro));
  let convSculptWS = select(
    (1.0 - deckPillowW) * (1.0 - stormSoftS) * (1.0 - orbHandoffS),
    0.0,
    UC_DRIVEN_DECK || UC_HIGH_ALT_MARCH
  );
  let seaSwellPopS =
    smoothstep(0.42, 0.90, macroLobe) *
    mix(0.095, 0.068, deckPillowW) *
    (1.0 - stormSoftS) *
    (1.0 - orbHandoffS) *
    smoothstep(0.18, 0.52, hfLocal) *
    (1.0 - smoothstep(0.78, 0.98, hf)) *
    smoothstep(0.04, 0.20, sculptedProfile);
  let crownPopS =
    seaSwellPopS +
    smoothstep(0.54, 0.90, billowMacro) *
    0.036 *
    convSculptWS *
    smoothstep(0.22, 0.56, hfLocal) *
    (1.0 - smoothstep(0.78, 0.98, hf)) *
    smoothstep(0.04, 0.22, sculptedProfile);
  let carveFloor = (1.0 - billowMacro) * shapeAmt * 0.80 + suppCarveLift;
  var pDen = mzRemap(sculptedProfile + crownPopS, carveFloor, 1.0);
  if (pDen <= 0.001) {
    return 0.0;
  }

  if (UC_ENABLE_FINE_SHADOW && !UC_LOW_TIER && sample3d && useFine && uc.cloudShape.w > 0.001 && pDen < 0.78) {
    let detailFade = 1.0 - smoothstep(uc.marchB.w * 0.18, uc.marchB.w * 0.72, footprintM);
    let edgeLo = clamp(mix(0.38, 0.48, underZone) + convSupp * 0.14, 0.34, 0.66);
    let edgeBand = 1.0 - smoothstep(edgeLo, 0.78, pDen);
    if (detailFade > 0.01 && edgeBand > 0.01) {
      let detPos = ucLowDetailWarpPos(relPos, warped);
      let dCoord0 = uc.detailPhase.xyz + detPos * uc.detailPhase.w;
      let detLod = clamp(log2(max(1.0, footprintM * 0.42)), 0.0, 2.8);
      let det0 = mzRemap(textureSampleLevel(ucDetailTex, ucRepeatLinear, dCoord0, detLod).r, 0.44, 0.90);
      let detFbm = det0 * 0.78 + wn.b * 0.22;
      let wispMod = mix(
        pow(clamp(1.0 - detFbm, 0.0, 1.0), 1.55),
        pow(clamp(detFbm, 0.0, 1.0), 2.10),
        0.20
      );
      let billowMod = pow(clamp(1.0 - detFbm, 0.0, 1.0), 1.32);
      let wispBias = mix(mix(0.75, 1.0, smoothstep(0.05, 0.28, hfLocal)), 0.18, convSupp * 0.78);
      let modifier = mix(wispMod, billowMod, wispBias);
      let detBaseGain = mix(0.78, 0.62, deckPillowW) * (1.0 + convSupp * 0.88);
      let cut = modifier * uc.cloudShape.w * detailFade * edgeBand * (detBaseGain * mix(1.0, 0.28, underZone));
      pDen = mzRemap(pDen, cut, 1.0);
      if (pDen <= 0.001) {
        return 0.0;
      }
    }
  } else if (UC_LOW_TIER && !UC_HIGH_ALT_MARCH && sample3d && uc.cloudShape.w > 0.001 && pDen < 0.74) {
    let edgeLo = clamp(mix(0.32, 0.44, underZone) + convSupp * 0.14, 0.30, 0.62);
    let edgeBand = 1.0 - smoothstep(edgeLo, 0.74, pDen);
    let wispBias = mix(mix(0.75, 1.0, smoothstep(0.05, 0.28, hfLocal)), 0.55, convSupp * 0.65);
    let modifier = mix(0.3328427, 0.4005349, wispBias);
    let detBaseGain = mix(0.46, 0.38, deckPillowW) * uc.lowDetailCtrl.y * (1.0 + convSupp * 0.22);
    let cut = modifier * uc.cloudShape.w * edgeBand * (detBaseGain * mix(1.0, 0.28, underZone));
    pDen = mzRemap(pDen, cut, 1.0);
    if (pDen <= 0.001) {
      return 0.0;
    }
  }

  let farSoftEnd = max(155000.0, uc.cameraUp.w * 2.60);
  let surfDistS = length(ucSurfaceDelta(relPos, dh));
  let farSoft = mix(1.0, 0.48, smoothstep(45000.0, farSoftEnd, surfDistS));
  let solidBody = smoothstep(0.18, 0.66, activeCov) * smoothstep(0.06, 0.34, hfLocal);
  let rampHi = mix(mix(0.62, 0.70, deckPillowW), 0.46, solidBody * farSoft);
  let crisp = mzRemap(pDen, 0.0, rampHi);
  let heightDensity = mix(0.48, 1.22, smoothstep(0.0, 0.34, hfLocal)) * (1.0 - 0.12 * smoothstep(0.84, 1.0, hf));
  let suppSigmaScale = 1.0 - convSupp * 0.32;
  return pow(crisp, mix(1.02, 1.16, orbHandoffS)) * heightDensity * weather.densityBias * farSoft * suppSigmaScale * (UC_PEAK_SIGMA_BASE * uc.cloudShape.y);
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
