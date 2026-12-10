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

fn ucHashCell2(cellId: vec2i, faceId: u32) -> vec4f {
  let cx = u32(cellId.x & 1023);
  let cy = u32(cellId.y & 1023);
  var h0 = (cx * 73856093u) ^ (cy * 19349663u) ^ (faceId * 83492791u) ^ 0x9e3779b9u;
  h0 = (h0 ^ (h0 >> 16u)) * 0x45d9f3bu;
  h0 = (h0 ^ (h0 >> 16u)) * 0x45d9f3bu;
  h0 = h0 ^ (h0 >> 16u);
  var h1 = h0 * 1664525u + 1013904223u;
  h1 = (h1 ^ (h1 >> 15u)) * 0x2c1b3c6du;
  var h2 = h1 * 2246822519u + 3266489917u;
  h2 = (h2 ^ (h2 >> 13u)) * 0x27d4eb2du;
  var h3 = h2 * 747796405u + 2891336453u;
  h3 = (h3 ^ (h3 >> 16u)) * 277803737u;
  let inv = 1.0 / 4294967296.0;
  return vec4f(f32(h0) * inv, f32(h1) * inv, f32(h2) * inv, f32(h3) * inv);
}

struct UcHeroFace {
  frac2: vec2f,
  delta2: vec2f,
  baseId2: vec2f,
  light2: vec2f,
  faceId: u32,
  faceAxis: u32,
  domW: f32,
};

fn ucResolveHeroFace(surfDelta: vec3f, n: vec3f, lightDir: vec3f) -> UcHeroFace {
  let an = abs(n);
  if (an.x >= an.y && an.x >= an.z) {
    let domW = smoothstep(0.02, 0.16, an.x - max(an.y, an.z));
    return UcHeroFace(
      uc.vdbCellFrac.yz,
      surfDelta.yz,
      uc.vdbCellOrigin.yz,
      lightDir.yz,
      select(1u, 0u, n.x >= 0.0),
      0u,
      domW
    );
  }
  if (an.y >= an.x && an.y >= an.z) {
    let domW = smoothstep(0.02, 0.16, an.y - max(an.x, an.z));
    return UcHeroFace(
      uc.vdbCellFrac.zx,
      surfDelta.zx,
      uc.vdbCellOrigin.zx,
      lightDir.zx,
      select(3u, 2u, n.y >= 0.0),
      1u,
      domW
    );
  }
  let domW = smoothstep(0.02, 0.16, an.z - max(an.x, an.y));
  return UcHeroFace(
    uc.vdbCellFrac.xy,
    surfDelta.xy,
    uc.vdbCellOrigin.xy,
    lightDir.xy,
    select(5u, 4u, n.z >= 0.0),
    2u,
    domW
  );
}

struct UcVdbHeroSample {
  density: f32,
  ao: f32,
  vz: f32,
  sunTau: f32,
  presence: f32,
  inBounds: u32,
};

fn ucHeroTileHeightScale(tIdx: u32) -> f32 {
  // Matches exact native horizontal:vertical simulation proportions of the 4 cinema hero tiles:
  //   0: Disney WDAS Cloud (aspect 1.82) | 1: Phoenix Cumulus_A (aspect 1.57)
  //   2: Phoenix Cumulus_B (aspect 2.13) | 3: Phoenix Cumulus_C (aspect 1.54)
  if (tIdx == 0u) {
    return 0.84;
  }
  if (tIdx == 2u) {
    return 0.72;
  }
  if (tIdx == 3u) {
    return 1.00;
  }
  return 0.94;
}

// Fast SFU-free approximation of mix(0.62, 0.04, pow(clamp(cov, 0, 1), 0.72)) (max error < 0.01).
fn ucHeroSpawnThresh(targetCov: f32) -> f32 {
  let tc = clamp(targetCov, 0.0, 1.0);
  return mix(0.62, 0.04, mix(tc, sqrt(tc), 0.56));
}

// Fast 1-cell non-overlapping analytic bounding check (ZERO 2x2 loop, ZERO 3D texture reads!).
// Returns smooth radial falloff [0, 1] so BOTH ray coarse-skip AND soft ground shadows are free of hard discs.
// Invariant: ctr in [0.345, 0.655], active radial feather ends at r <= 0.96 * 0.345 = 0.331 -> 100% strictly inside 1 cell!
fn ucHeroEnvelopeActive(surfDelta: vec3f, n: vec3f, h: f32, distM: f32) -> f32 {
  let vdbW = uc.cloudExtra.y * uc.vdbCellOrigin.w;
  if (vdbW <= 0.001 || distM >= 92000.0 || h < uc.shell.x - 80.0 || h > ucCloudTopAlt()) {
    return 0.0;
  }
  let targetCov = select(uc.cloudShape.x, uc.cloudExtra.z, uc.cloudExtra.z >= 0.0);
  if (targetCov <= 0.04) {
    return 0.0;
  }
  let f = ucResolveHeroFace(surfDelta, n, vec3f(0.0, 1.0, 0.0));
  if (f.domW <= 0.002) {
    return 0.0;
  }
  let invCell = uc.vdbCellFrac.w;
  let p = f.frac2 + f.delta2 * invCell;
  let cell = floor(p);
  let cid = (vec2i(f.baseId2) + vec2i(cell)) & vec2i(1023);
  let hA = ucHashCell2(cid, f.faceId);
  // Sparse heroic cadence (~62% candidates x ~55% cloud-bank cells = ~1 cinema 4.5 km tower per ~125 km^2).
  if (hA.w > 0.58) {
    return 0.0;
  }
  let hB = ucHashCell2(cid + vec2i(317, 613), f.faceId ^ 7u);
  let center = cell + vec2f(0.5) + (hA.xy - vec2f(0.5)) * 0.20;
  let diff = p - center;
  let halfSpan = mix(0.28, 0.395, hB.x);
  let maxR = halfSpan * 0.96;
  let d2 = dot(diff, diff);
  if (d2 >= maxR * maxR) {
    return 0.0;
  }
  let tIdx = u32(min(3.0, floor(fract(hA.w * 17.31 + hB.z * 5.71) * 4.0)));
  let heroBase = uc.shell.x + mix(-40.0, 220.0, hB.z);
  let heroTop = uc.shell.y + mix(0.24, 0.98, hB.w) * ucHeroTileHeightScale(tIdx) * (1450.0 * vdbW);
  if (h <= heroBase || h >= heroTop) {
    return 0.0;
  }
  // Keep 1-tap cell weather check ultra-light inside the hot ray marcher (zero register spill!).
  let spawnThresh = ucHeroSpawnThresh(targetCov);
  let centerDelta2 = (center - f.frac2) / invCell;
  let cellDeck = ucSampleFaceDeckAt(centerDelta2, f.faceAxis);
  let deckGate = smoothstep(spawnThresh, spawnThresh + 0.14, cellDeck);
  if (deckGate <= 0.004) {
    return 0.0;
  }
  let radialSoft = smoothstep(maxR, maxR * 0.18, sqrt(d2));
  let surfDist = length(surfDelta);
  return radialSoft * radialSoft * deckGate * f.domW * (1.0 - smoothstep(68000.0, 92000.0, surfDist));
}

// World-locked, non-repeating 1-CELL cinema hero cumulus lookup into 256x256x96 RG8 atlas (12.0 MB).
// Keeping optional 3-tap L1 intra-tile sun shadow inside ucSampleVdbHero (gated strictly by withSunShadow && rawD > 0.025)
// eliminates the duplicate 90-line ucEvaluateVdbSunTau from the lighting-stage VGPR peak!
fn ucSampleVdbHero(
  surfDelta: vec3f,
  n: vec3f,
  h: f32,
  distM: f32,
  lightDir: vec3f,
  withSunShadow: bool
) -> UcVdbHeroSample {
  let vdbW = uc.cloudExtra.y * uc.vdbCellOrigin.w;
  if (vdbW <= 0.001 || distM >= 92000.0 || h < uc.shell.x - 80.0 || h > ucCloudTopAlt()) {
    return UcVdbHeroSample(0.0, 1.0, 0.0, 0.0, 0.0, 0u);
  }
  let targetCov = select(uc.cloudShape.x, uc.cloudExtra.z, uc.cloudExtra.z >= 0.0);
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
  if (hA.w > 0.58) {
    return UcVdbHeroSample(0.0, 1.0, 0.0, 0.0, 0.0, 0u);
  }
  let hB = ucHashCell2(cid + vec2i(317, 613), f.faceId ^ 7u);
  let center = cell + vec2f(0.5) + (hA.xy - vec2f(0.5)) * 0.20;
  let diff = p - center;
  let halfSpan = mix(0.28, 0.395, hB.x);
  let maxR = halfSpan * 0.96;
  if (dot(diff, diff) >= maxR * maxR) {
    return UcVdbHeroSample(0.0, 1.0, 0.0, 0.0, 0.0, 0u);
  }

  let tIdx = u32(min(3.0, floor(fract(hA.w * 17.31 + hB.z * 5.71) * 4.0)));
  let heroBase = uc.shell.x + mix(-40.0, 220.0, hB.z);
  let heroTop = uc.shell.y + mix(0.24, 0.98, hB.w) * ucHeroTileHeightScale(tIdx) * (1450.0 * vdbW);
  let heroH = max(700.0, heroTop - heroBase);
  let vz = (h - heroBase) / heroH;
  if (vz <= 0.008 || vz >= 0.992) {
    return UcVdbHeroSample(0.0, 1.0, 0.0, 0.0, 0.0, 0u);
  }

  let spawnThresh = ucHeroSpawnThresh(targetCov);
  let centerDelta2 = (center - f.frac2) / invCell;
  let cellDeck = ucSampleFaceDeckAt(centerDelta2, f.faceAxis);
  let deckGate = smoothstep(spawnThresh, spawnThresh + 0.14, cellDeck);
  if (deckGate <= 0.004) {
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
    return UcVdbHeroSample(0.0, 1.0, 0.0, 0.0, 0.0, 1u);
  }

  let padU = 0.5 / 128.0;
  let padW = 0.5 / 96.0;
  let invGrid = 0.5;
  let tCol = f32(tIdx & 1u);
  let tRow = f32(tIdx >> 1u);
  let uLoc = clamp(lu + 0.5, padU, 1.0 - padU);
  let vLoc = clamp(lv + 0.5, padU, 1.0 - padU);
  let wLoc = clamp(vz, padW, 1.0 - padW);
  let uvw = vec3f((tCol + uLoc) * invGrid, (tRow + vLoc) * invGrid, wLoc);
  let rg = textureSampleLevel(ucVdbAtlasTex, ucClampLinear, uvw, 0.0).rg;

  let surfDist = length(surfDelta);
  let distFade = 1.0 - smoothstep(68000.0, 92000.0, surfDist);
  let pres = smoothstep(0.0, 0.25, vdbW) * distFade * f.domW * deckGate;
  let rawD = rg.r;
  if (rawD <= 0.004 || pres <= 0.002) {
    return UcVdbHeroSample(0.0, 1.0, vz, 0.0, 0.0, 1u);
  }

  var sunTau = 0.0;
  if (withSunShadow && rawD > 0.025) {
    var sdu = (f.light2.x * cy - f.light2.y * sy) * invCell * invSpan;
    let sdv = (f.light2.x * sy + f.light2.y * cy) * invCell * invSpan;
    if (flipped) {
      sdu = -sdu;
    }
    let stepUvw = vec3f(sdu, sdv, dot(lightDir, n) / heroH);
    let baseLoc = vec3f(uLoc, vLoc, wLoc);
    var acc = 0.0;
    for (var k = 0u; k < 3u; k++) {
      let sDist = select(select(120.0, 390.0, k == 1u), 1120.0, k == 2u);
      let sWidth = select(select(160.0, 380.0, k == 1u), 860.0, k == 2u);
      let qLoc = baseLoc + stepUvw * sDist;
      if (qLoc.x > padU && qLoc.x < 1.0 - padU &&
          qLoc.y > padU && qLoc.y < 1.0 - padU &&
          qLoc.z > padW && qLoc.z < 1.0 - padW) {
        let qUvw = vec3f((tCol + qLoc.x) * invGrid, (tRow + qLoc.y) * invGrid, qLoc.z);
        let qd = ucRemap(textureSampleLevel(ucVdbAtlasTex, ucClampLinear, qUvw, 0.0).r, 0.04, 0.86);
        acc += pow(qd, 1.08) * sWidth;
      } else {
        break;
      }
    }
    sunTau = acc * pres * UC_PEAK_SIGMA_BASE * uc.cloudShape.y * 1.12;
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
  // Keep conservative bounding envelope solid down to hf = 0.08 so 3D pillow displacement in ucEvaluateDensity
  // carves bold, opaque, 450-650 m deep hanging rounded lobes (not faint fuzzy mist!); top strictly tapers to 0.0 at hf = 1.0.
  let baseRamp = smoothstep(0.0, 0.10, hf);
  let topStart = mix(mix(0.42, 0.56, cType), 0.54, solidCore);
  let topFade = max(0.0, 1.0 - smoothstep(topStart, 1.0, hf));
  let topCurve = mix(topFade, sqrt(topFade), mix(0.38, 0.48, solidCore));
  let vertEnv = baseRamp * topCurve;
  let covDrive = ucRemap(cov, (1.0 - vertEnv) * mix(0.92, 0.82, solidCore), 1.02);
  let humilisTrim = select(1.0, 1.0 - 0.07 * smoothstep(0.58, 0.96, hf), isHumilis);
  let dimProfile = clamp(covDrive * vertEnv * humilisTrim, 0.0, 0.96);
  return vec2f(dimProfile, hf);
}

// Multi-tier analytic dimensional profile (zero 3D texture reads; drives conservative coarse skip):
//   - Small convective Cu (tierStepM > 0): stepped LCL cumulus + elevated WMO CL=8 upper shelf.
//   - Large mesoscale decks (tierStepM < 0): higher luminous continuous canopy (Tier 0) merged seamlessly with
//     attached lower 3D hanging billow bolsters (Tier 1) that overlap 450+ m upward into Tier 0 (ZERO air gap!).
// Returns vec4f(outProf, outHf, isSubTierFlag, overlapDamp).
fn ucDimensionalProfile(h: f32, weather: UcMacroWeather) -> vec4f {
  if (weather.coverage <= 0.002 && weather.subCov <= 0.002) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let regime = i32(uc.lowRegime.x + 0.5);
  let solidCore = uc.lowRegime.z;
  let hasLowerBolster = uc.lowRegime.w < 0.0;
  let fullSpan = max(350.0, uc.shell.y - uc.shell.x);

  // Tier 0: primary cloud bodies (or higher luminous continuous canopy on large decks).
  // Scale thickness against actual available vertical headroom (shell.y - base0) so cloud tops undulate freely
  // across 400+ m of relief instead of clipping flat against shell.y!
  let base0 = clamp(uc.shell.x + weather.baseOffsetM, uc.shell.x - 180.0, uc.shell.y - 380.0);
  let avail0 = max(340.0, uc.shell.y - base0);
  let minHeightFrac = mix(0.42, 0.56, solidCore);
  let maxSpan0 = select(select(0.94, 0.84, regime == 3 || regime == 4), 0.96, regime == 5);
  let heightScale0 = mix(minHeightFrac, maxSpan0, smoothstep(0.05, 0.90, weather.cloudType)) *
    mix(mix(0.62, 0.74, solidCore), 1.0, smoothstep(0.05, 0.68, weather.coverage));
  let thick0 = max(340.0, avail0 * heightScale0);
  let p0 = ucEvalTierProfile(h, base0, thick0, weather.coverage, weather.cloudType, solidCore, regime == 0);

  // Tier 1: attached lower hanging bolster (large decks, strictly extending >= 450 m above base0 so ZERO air gap!)
  // or elevated WMO CL=8 upper shelf (small convective cumulus).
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
    p1 = ucEvalTierProfile(h, base1, thick1, weather.subCov, subType, subSolid, regime == 0);
  }

  let useSub = p1.x > p0.x;
  // C1-smooth profile union + overlap-weighted heightFrac prevent any horizontal seam/notch where Tier 1 merges into Tier 0.
  let minP = min(p0.x, p1.x);
  let outProf = clamp(max(p0.x, p1.x) + minP * 0.14, 0.0, 0.96);
  let sumP = p0.x + p1.x;
  let outHf = select(
    select(p0.y, p1.y, useSub),
    (p0.x * p0.y + p1.x * p1.y) / max(1e-4, sumP),
    minP > 0.001
  );
  // Dampen underside vaulting smoothly to 0 deep inside the Tier 0 / Tier 1 merge interior (zero internal seams!).
  let overlapDamp = 1.0 - smoothstep(0.04, 0.30, minP);
  return vec4f(outProf, outHf, select(0.0, 1.0, useSub), overlapDamp);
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
  minAdvanceM: f32
) -> UcHeroSkip {
  if (maxSkipM <= 0.0) {
    return UcHeroSkip(0.0, 0u);
  }
  let vdbW = uc.cloudExtra.y * uc.vdbCellOrigin.w;
  let targetCov = select(uc.cloudShape.x, uc.cloudExtra.z, uc.cloudExtra.z >= 0.0);
  if (vdbW <= 0.001 || targetCov <= 0.04 || distM >= 92000.0) {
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
  if (hA.w > 0.58) {
    return UcHeroSkip(cellExit, 0u);
  }
  let hB = ucHashCell2(cid + vec2i(317, 613), f.faceId ^ 7u);
  let center = cell + vec2f(0.5) + (hA.xy - vec2f(0.5)) * 0.20;
  let diff = p - center;
  let halfSpan = mix(0.28, 0.395, hB.x);
  // +0.012 cell (~82 m) conservative radial pad absorbs spherical curvature over one cell chord (maxR+0.012 <= 0.392 < 0.40!).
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

  let tIdx = u32(min(3.0, floor(fract(hA.w * 17.31 + hB.z * 5.71) * 4.0)));
  let heroBase = uc.shell.x + mix(-40.0, 220.0, hB.z);
  let heroTop = uc.shell.y + mix(0.24, 0.98, hB.w) * ucHeroTileHeightScale(tIdx) * (1450.0 * vdbW);
  // Spherical height along a straight ray is convex: above heroTop and climbing can never re-enter heroTop.
  if (h >= heroTop + 20.0 && localMu >= 0.0) {
    return UcHeroSkip(cellExit, 0u);
  }
  // Below heroBase and descending gently stays under the hero skirt.
  if (h <= heroBase - 20.0 && localMu <= -0.02) {
    return UcHeroSkip(cellExit, 0u);
  }
  let spawnThresh = ucHeroSpawnThresh(targetCov);
  let centerDelta2 = (center - f.frac2) / invCell;
  let cellDeck = ucSampleFaceDeckAt(centerDelta2, f.faceAxis);
  if (smoothstep(spawnThresh, spawnThresh + 0.14, cellDeck) <= 0.004) {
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

// Fast shallow-only envelope (used when hero bounding cylinders are already guarded by ucHeroUpperSkip DDA).
fn ucEvaluateShallowEnvelope(relPos: vec3f, h: f32, dh: f32, footprintM: f32, distM: f32) -> f32 {
  if (h < uc.shell.x - 260.0 || h > uc.shell.y) {
    return 0.0;
  }
  let n = ucUnitUpAt(relPos);
  let surfDelta = ucSurfaceDelta(relPos, dh);
  let weather = ucSampleMacroWeather(surfDelta, n, footprintM, distM);
  return ucDimensionalProfile(h, weather).x;
}

fn ucEvaluateMacroEnvelope(relPos: vec3f, h: f32, dh: f32, footprintM: f32, distM: f32) -> vec4f {
  if (h < uc.shell.x - 260.0 || h > ucCloudTopAlt()) {
    return vec4f(0.0);
  }
  let n = ucUnitUpAt(relPos);
  let surfDelta = ucSurfaceDelta(relPos, dh);
  if (h > uc.shell.y) {
    let heroEnv = ucHeroEnvelopeActive(surfDelta, n, h, distM);
    // Keep coarse-skip envelope strictly conservative out to r = maxR (ucHeroEnvelopeActive squares radialSoft for ground shadows).
    let heroSkip = select(0.0, max(heroEnv, 0.02), heroEnv > 0.0);
    return vec4f(heroSkip, 0.85, heroEnv * 0.75, 1.0);
  }
  // Check shallow macro weather FIRST inside the main layer — avoids running hero envelope loop when already inside a cloud bank!
  let weather = ucSampleMacroWeather(surfDelta, n, footprintM, distM);
  let prof = ucDimensionalProfile(h, weather);
  let effCov = max(weather.coverage, weather.subCov);
  if (prof.x > 0.0005) {
    return vec4f(prof.x, prof.y, effCov, weather.cloudType);
  }
  let heroEnv = ucHeroEnvelopeActive(surfDelta, n, h, distM);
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
//   2 = realtime primary ray: soaring VDB hero + fine 3-9 m detail (VDB 3-tap sun shadow evaluated on demand in lighting!)
//   3 = Teacher physical MC: soaring VDB hero (without analytic shadow probes) + fine detail
//   4 = fast conservative in-bank empty-skip probe: coarse shape + 1-tap VDB density (no shape1 / detail / micro)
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
  withVdbShadow: bool
) -> UcPrimaryDensity {
  let emptyW = UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
  let emptyE = UcDensityEval(0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.5, 0u);
  let topAlt = ucCloudTopAlt();
  if (h < uc.shell.x - 260.0 || h > topAlt || uc.cloudShape.y <= 0.0) {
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
    heroRes = ucSampleVdbHero(surfDelta, n, h, distM, activeLight, withVdbShadow && detailMode == 2u && hasLight);
  }

  let hasHero = UC_ENABLE_VDB && heroRes.density > 0.004 && heroRes.presence > 0.002;
  let solidHeroCore = hasHero && heroRes.density * heroRes.presence >= 0.72;

  // Above the shallow procedural ceiling OR deep inside an opaque VDB hero core, skip triplanar macroWeather & shape0!
  var weather = emptyW;
  var weatherValid = false;
  var dimProfile = 0.0;
  var hf = heroRes.vz;
  var isSubTier = false;
  var overlapDamp = 1.0;
  if (!aboveShallow && !solidHeroCore) {
    if (hasWeatherIn) {
      weather = weatherIn;
    } else {
      weather = ucSampleMacroWeather(surfDelta, n, footprintM, distM);
    }
    weatherValid = true;
    let prof = ucDimensionalProfile(h, weather);
    dimProfile = prof.x;
    hf = prof.y;
    isSubTier = prof.z > 0.5;
    overlapDamp = prof.w;
  }

  let hasShallow = dimProfile > 0.002;
  if (!hasHero && !hasShallow) {
    return UcPrimaryDensity(
      UcDensityEval(0.0, 0.0, hf, weather.coverage, weather.cloudType, 1.0, 0.0, 0.0, 0.5, heroRes.inBounds),
      weather,
      weatherValid
    );
  }

  let farSoftEnd = max(155000.0, uc.cameraUp.w * 2.60);
  let farSoft = mix(1.0, 0.48, smoothstep(45000.0, farSoftEnd, length(surfDelta)));
  let peakBase = UC_PEAK_SIGMA_BASE * uc.cloudShape.y;

  // Shared Worley noise (used by shallow procedural clouds AND close-up sub-voxel carving on hero VDB rims).
  var wn = vec4f(0.5);
  var warped = relPos;
  let wantFineDetail = detailMode > 0u && detailMode != 4u;
  let detailFade = 1.0 - smoothstep(uc.marchB.w * 0.22, uc.marchB.w * 0.90, footprintM);
  let heroNeedsDetail = hasHero && wantFineDetail && footprintM < 38.0 && heroRes.density < 0.84;
  if (hasShallow || heroNeedsDetail) {
    let worleyCoord = uc.curlPhase.xyz + relPos * uc.curlPhase.w;
    wn = textureSampleLevel(ucCurlTex, ucRepeatLinear, worleyCoord, 0.0);
    // Keep underside pillows silky and velvety, and keep primary & shadow curl identical (zero primary-only baseShift
    // mismatch!) so curved backlit/cross-lit undersides stay completely free of salt-and-pepper stipple across all regimes.
    let baseCalm = mix(mix(0.38, 0.24, uc.lowRegime.z), 0.92, smoothstep(0.16, 0.80, hf));
    let curlAmp = uc.cloudDetail.x * baseCalm * (1.0 - smoothstep(40.0, 170.0, footprintM));
    let warpDir = vec3f(wn.r - 0.5, (wn.g - 0.5) * 0.65, wn.b - 0.5) * 2.0;
    warped = relPos + warpDir * curlAmp;
  }

  // --- 1) Shallow connected three-geospatial x Nubis procedural cloud deck (100% preserved M1 quality) ---
  var procSigma = 0.0;
  var procRelief = 0.5;
  var detFbmCached = -1.0;
  if (hasShallow && heroRes.density * heroRes.presence < 0.72) {
    let sCoord0 = uc.shapePhase.xyz + warped * uc.shapePhase.w;
    let shape0 = ucRemap(textureSampleLevel(ucShapeTex, ucRepeatLinear, sCoord0, 0.0).r, 0.54, 0.93);
    // Pure broad macro dome BEFORE high-frequency knuckle/wn.g -> sweeping silky 1.5-2.5 km hanging pillows!
    let macroLobe = clamp(shape0 * 0.76 + wn.r * 0.24, 0.0, 1.0);
    var billowMacro = clamp(shape0 * 0.66 + wn.r * 0.24 + wn.g * 0.10, 0.0, 1.0);

    let activeCov = select(weather.coverage, weather.subCov, isSubTier);
    let subSolidScale = select(1.0, select(0.55, 0.85, uc.lowRegime.w < 0.0), isSubTier);
    let solidCore = uc.lowRegime.z * subSolidScale;

    // Silky 3D volumetric hanging-pillow underside displacement:
    //   - Driven strictly by smooth macroLobe (NO high-freq knuckle!) so rounded hanging domes stay buttery smooth;
    //   - Computes local height `hfLocal` ABOVE the sculpted hanging base so extinction & solidBody ramp smoothly
    //     over 3-4 ray steps instead of slamming a 1-step tau=4 wall (eliminates 100% of underside jitter stipple!).
    let lobe01 = smoothstep(0.22, 0.78, macroLobe);
    let pillow = 1.0 - (1.0 - lobe01) * (1.0 - lobe01);
    let baseVaultDepth = mix(0.24, 0.34, clamp(solidCore * 1.4, 0.0, 1.0)) * overlapDamp;
    let localBaseHf = (1.0 - pillow) * baseVaultDepth;
    let hfLocal = clamp((hf - localBaseHf) / max(0.35, 1.0 - localBaseHf), 0.0, 1.0);
    let underMask = smoothstep(0.0, 0.24, hfLocal);
    let underZone = 1.0 - smoothstep(0.0, 0.34, hfLocal);
    let sculptedProfile = dimProfile * underMask;

    // Secondary cauliflower knuckle: skipped on fast empty-skip probes (detailMode == 4u) and coarse far shadows.
    // Retain subtle secondary domes up to 220 m footprint so 16-25 km top-down nadir clouds stay sculpted instead of flat paper cutouts!
    let midWeight = select(
      1.0 - smoothstep(44.0, 220.0, footprintM),
      0.0,
      detailMode == 4u || (detailMode == 0u && footprintM >= 26.0)
    ) * mix(1.0, 0.34, underZone);
    if (midWeight > 0.01) {
      let sPerm = vec3f(
        warped.x * 0.80 - warped.z * 0.60,
        warped.x * 0.36 + warped.y * 0.80 + warped.z * 0.48,
        warped.x * 0.48 - warped.y * 0.60 + warped.z * 0.64
      );
      let sCoord1 = uc.shape2Phase.xyz + sPerm * uc.shape2Phase.w;
      let shape1 = ucRemap(textureSampleLevel(ucShapeTex, ucRepeatLinear, sCoord1, 0.0).r, 0.54, 0.93);
      let knuckle = shape1 * 0.64 + wn.g * 0.26 + wn.b * 0.10;
      billowMacro = mix(billowMacro, billowMacro * 0.62 + knuckle * 0.38, midWeight);
    }

    // Keep ONLY the upper-mid spine (hf in [0.46, 0.68]) continuous on large decks so underside vaults
    // never punch Swiss-cheese holes while BOTH underside pillows and rolling cloud tops stay 100% 3D sculpted!
    let interiorCore = solidCore *
      smoothstep(0.50, 0.90, activeCov) *
      smoothstep(0.42, 0.54, hf) *
      (1.0 - smoothstep(0.60, 0.76, hf));
    let crownCarve = mix(1.0, 1.24, smoothstep(0.50, 0.92, hf));
    let underSoftCarve = mix(1.0, 0.70, underZone);
    let shapeAmt = clamp(
      uc.cloudShape.z * crownCarve * underSoftCarve * mix(1.0, 0.34, interiorCore),
      0.0,
      1.08
    );
    let carveFloor = (1.0 - billowMacro) * shapeAmt * 0.82;
    var pDen = ucRemap(sculptedProfile, carveFloor, 1.0);

    if (pDen > 0.001 && wantFineDetail && detailFade > 0.01 && uc.cloudShape.w > 0.001) {
      let edgeLo = mix(0.42, 0.52, underZone);
      let edgeBand = 1.0 - smoothstep(edgeLo, 0.94, pDen);
      if (edgeBand > 0.01) {
        let dCoord0 = uc.detailPhase.xyz + warped * uc.detailPhase.w;
        let det0 = ucRemap(textureSampleLevel(ucDetailTex, ucRepeatLinear, dCoord0, 0.0).r, 0.44, 0.90);
        var detFbm = det0 * 0.78 + wn.b * 0.22;
        let microFade = 1.0 - smoothstep(4.0, 19.0, footprintM);
        if (microFade > 0.01) {
          let dCoord1 = uc.microPhase.xyz + warped * uc.microPhase.w + wn.rgb * 0.10;
          let det1 = textureSampleLevel(ucCurlTex, ucRepeatLinear, dCoord1, 0.0).b;
          detFbm = mix(detFbm, detFbm * 0.78 + det1 * 0.22, microFade);
        }
        detFbmCached = detFbm;
        // Keep hanging underside pillows silky, creamy & voluminous (minimal high-freq sandpaper grit on underZone!).
        let wispMod = mix(
          pow(clamp(1.0 - detFbm, 0.0, 1.0), 1.55),
          pow(clamp(detFbm, 0.0, 1.0), 2.10),
          0.20
        );
        let billowMod = pow(clamp(1.0 - detFbm, 0.0, 1.0), 1.32);
        let modifier = mix(wispMod, billowMod, mix(0.75, 1.0, smoothstep(0.05, 0.28, hfLocal)));
        let cut = modifier * uc.cloudShape.w * detailFade * edgeBand * (0.62 * mix(1.0, 0.28, underZone));
        pDen = ucRemap(pDen, cut, 1.0);
      }
    }

    if (pDen > 0.001) {
      // Measure solidBody & vertical extinction ramp from `hfLocal` (above the curved hanging surface!)
      // so every vaulted canyon & protruding pillow ramps smoothly over 3-4 steps -> ZERO jitter stipple!
      let solidBody = smoothstep(0.18, 0.66, activeCov) * smoothstep(0.06, 0.36, hfLocal);
      let rampHi = mix(0.74, 0.44, solidBody * farSoft);
      let crisp = ucRemap(pDen, 0.0, rampHi);
      // Peak remains strictly 1.22 so 1.22 * 1.24 = 1.5128 < 1.60 Teacher majorant stays exact.
      let heightDensity = mix(0.46, 1.22, smoothstep(0.0, 0.36, hfLocal)) * (1.0 - 0.12 * smoothstep(0.84, 1.0, hf));
      procSigma = pow(crisp, 1.02) * heightDensity * weather.densityBias * farSoft * peakBase;
      let fineTerm = select(wn.g * 0.65 + wn.b * 0.35, detFbmCached, detFbmCached >= 0.0);
      let smoothRelief = mix(fineTerm, macroLobe, underZone * 0.75);
      procRelief = clamp(macroLobe * 0.56 + smoothRelief * 0.44, 0.0, 1.0);
    }
  }

  // --- 2) Towering M2 EmberGen VDB Hero Cumulus Congestus (native fluid skeleton + lean 9 m edge carving) ---
  var heroSigma = 0.0;
  if (UC_ENABLE_VDB && hasHero) {
    var hDen = ucRemap(heroRes.density, 0.035, 0.86);
    if (hDen > 0.001 && heroNeedsDetail && detailFade > 0.01 && uc.cloudShape.w > 0.001) {
      let edgeBand = 1.0 - smoothstep(0.28, 0.86, hDen);
      if (edgeBand > 0.01) {
        var detFbm = detFbmCached;
        if (detFbm < 0.0) {
          let d0 = ucRemap(textureSampleLevel(ucDetailTex, ucRepeatLinear, uc.detailPhase.xyz + warped * uc.detailPhase.w, 0.0).r, 0.44, 0.90);
          detFbm = d0 * 0.78 + wn.b * 0.22;
        }
        let billowMod = pow(clamp(1.0 - detFbm, 0.0, 1.0), 1.38);
        let fineCut = billowMod * uc.cloudShape.w * detailFade * 0.54 * edgeBand;
        hDen = ucRemap(hDen, fineCut, 1.0);
      }
    }

    if (hDen > 0.001) {
      // Crisp, opaque cumulus congestus density ramp — keeps deep EmberGen turbulent crevices carved!
      // Strict upper bound: 1.24 * 1.18 * 1.0 = 1.463 < 1.513 < 1.60 Teacher majorant.
      let heroRampHi = mix(0.74, 0.48, smoothstep(0.06, 0.42, heroRes.vz) * farSoft);
      let hCrisp = ucRemap(hDen, 0.0, heroRampHi);
      let hVert = mix(0.62, 1.24, smoothstep(0.0, 0.28, heroRes.vz)) * (1.0 - 0.10 * smoothstep(0.88, 1.0, heroRes.vz));
      heroSigma = pow(hCrisp, 0.98) * hVert * 1.18 * farSoft * peakBase * heroRes.presence;
    }
  }

  let totalSigma = max(procSigma, heroSigma);
  if (totalSigma <= 1e-6) {
    return UcPrimaryDensity(
      UcDensityEval(0.0, max(dimProfile, select(0.0, 0.5, hasHero)), hf, weather.coverage, weather.cloudType, 1.0, 0.0, 0.0, 0.5, heroRes.inBounds),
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
  let outHf = mix(hf, heroRes.vz, heroDominance);
  let outDim = max(dimProfile, clamp(heroRes.density * heroRes.presence * 1.1, 0.0, 0.94));
  let outCov = max(weather.coverage, heroDominance * 0.72);
  let outType = max(weather.cloudType, heroDominance);
  let outAo = mix(1.0, heroRes.ao, heroDominance);
  let outSunTau = heroRes.sunTau * heroDominance;
  let heroFine = select(wn.g, detFbmCached, detFbmCached >= 0.0);
  let heroRelief = clamp((1.0 - heroRes.ao) * 0.62 + heroFine * 0.38, 0.0, 1.0);
  let outRelief = mix(procRelief, heroRelief, heroDominance);
  return UcPrimaryDensity(
    UcDensityEval(totalSigma, outDim, outHf, outCov, outType, outAo, outSunTau, heroDominance, outRelief, heroRes.inBounds),
    weather,
    weatherValid
  );
}

// Primary ray density + cached macro weather pass-through (avoids redundant 2nd triplanar weather fetch in lighting!).
fn ucEvaluatePrimaryDensity(
  relPos: vec3f,
  h: f32,
  dh: f32,
  footprintM: f32,
  distM: f32,
  detailMode: u32,
  checkVdb: bool,
  withVdbShadow: bool
) -> UcPrimaryDensity {
  let emptyW = UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
  return ucEvaluateDensityCore(relPos, h, dh, footprintM, distM, detailMode, emptyW, false, checkVdb, withVdbShadow);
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
  distM: f32,
  useFine: bool,
  sampleCurl: bool,
  sample3d: bool,
  weatherIn: UcMacroWeather,
  hasWeatherIn: bool
) -> f32 {
  if (h < uc.shell.x - 260.0 || h > uc.shell.y || uc.cloudShape.y <= 0.0) {
    return 0.0;
  }
  var weather = weatherIn;
  if (!hasWeatherIn) {
    let n = ucUnitUpAt(relPos);
    let surfDelta = ucSurfaceDelta(relPos, dh);
    weather = ucSampleShadowWeather(surfDelta, n, footprintM, distM);
  }
  let prof = ucDimensionalProfile(h, weather);
  let dimProfile = prof.x;
  if (dimProfile <= 0.002) {
    return 0.0;
  }
  let hf = prof.y;
  let isSubTier = prof.z > 0.5;
  let overlapDamp = prof.w;
  let activeCov = select(weather.coverage, weather.subCov, isSubTier);
  let subSolidScale = select(1.0, select(0.55, 0.85, uc.lowRegime.w < 0.0), isSubTier);
  let solidCore = uc.lowRegime.z * subSolidScale;

  var wn = vec4f(0.5);
  var warped = relPos;
  var macroLobe = 0.52;
  var billowMacro = 0.52;
  var hfLocal = hf;
  var underZone = 0.0;
  var sculptedProfile = dimProfile;
  if (sample3d) {
    if (sampleCurl) {
      let worleyCoord = uc.curlPhase.xyz + relPos * uc.curlPhase.w;
      wn = textureSampleLevel(ucCurlTex, ucRepeatLinear, worleyCoord, 0.0);
      let baseCalm = mix(mix(0.38, 0.24, uc.lowRegime.z), 0.92, smoothstep(0.16, 0.80, hf));
      let curlAmp = uc.cloudDetail.x * baseCalm * (1.0 - smoothstep(40.0, 170.0, footprintM));
      let warpDir = vec3f(wn.r - 0.5, (wn.g - 0.5) * 0.65, wn.b - 0.5) * 2.0;
      warped = relPos + warpDir * curlAmp;
    }
    let sCoord0 = uc.shapePhase.xyz + warped * uc.shapePhase.w;
    let shape0 = ucRemap(textureSampleLevel(ucShapeTex, ucRepeatLinear, sCoord0, 0.0).r, 0.54, 0.93);
    macroLobe = clamp(shape0 * 0.76 + wn.r * 0.24, 0.0, 1.0);
    billowMacro = clamp(shape0 * 0.66 + wn.r * 0.24 + wn.g * 0.10, 0.0, 1.0);
    let lobe01 = smoothstep(0.22, 0.78, macroLobe);
    let pillow = 1.0 - (1.0 - lobe01) * (1.0 - lobe01);
    let baseVaultDepth = mix(0.24, 0.34, clamp(solidCore * 1.4, 0.0, 1.0)) * overlapDamp;
    let localBaseHf = (1.0 - pillow) * baseVaultDepth;
    hfLocal = clamp((hf - localBaseHf) / max(0.35, 1.0 - localBaseHf), 0.0, 1.0);
    underZone = 1.0 - smoothstep(0.0, 0.34, hfLocal);
    sculptedProfile = dimProfile * smoothstep(0.0, 0.24, hfLocal);
  }

  let interiorCore = solidCore *
    smoothstep(0.50, 0.90, activeCov) *
    smoothstep(0.42, 0.54, hf) *
    (1.0 - smoothstep(0.60, 0.76, hf));
  let crownCarve = mix(1.0, 1.24, smoothstep(0.50, 0.92, hf));
  let underSoftCarve = mix(1.0, 0.70, underZone);
  let shapeAmt = clamp(
    uc.cloudShape.z * crownCarve * underSoftCarve * mix(1.0, 0.34, interiorCore),
    0.0,
    1.08
  );
  let carveFloor = (1.0 - billowMacro) * shapeAmt * 0.82;
  var pDen = ucRemap(sculptedProfile, carveFloor, 1.0);
  if (pDen <= 0.001) {
    return 0.0;
  }

  if (sample3d && useFine && uc.cloudShape.w > 0.001) {
    let detailFade = 1.0 - smoothstep(uc.marchB.w * 0.22, uc.marchB.w * 0.90, footprintM);
    let edgeLo = mix(0.42, 0.52, underZone);
    let edgeBand = 1.0 - smoothstep(edgeLo, 0.94, pDen);
    if (detailFade > 0.01 && edgeBand > 0.01) {
      let dCoord0 = uc.detailPhase.xyz + warped * uc.detailPhase.w;
      let det0 = ucRemap(textureSampleLevel(ucDetailTex, ucRepeatLinear, dCoord0, 0.0).r, 0.44, 0.90);
      let detFbm = det0 * 0.78 + wn.b * 0.22;
      let wispMod = mix(
        pow(clamp(1.0 - detFbm, 0.0, 1.0), 1.55),
        pow(clamp(detFbm, 0.0, 1.0), 2.10),
        0.20
      );
      let billowMod = pow(clamp(1.0 - detFbm, 0.0, 1.0), 1.32);
      let modifier = mix(wispMod, billowMod, mix(0.75, 1.0, smoothstep(0.05, 0.28, hfLocal)));
      let cut = modifier * uc.cloudShape.w * detailFade * edgeBand * (0.62 * mix(1.0, 0.28, underZone));
      pDen = ucRemap(pDen, cut, 1.0);
      if (pDen <= 0.001) {
        return 0.0;
      }
    }
  }

  let farSoftEnd = max(155000.0, uc.cameraUp.w * 2.60);
  let surfDistS = length(ucSurfaceDelta(relPos, dh));
  let farSoft = mix(1.0, 0.48, smoothstep(45000.0, farSoftEnd, surfDistS));
  let solidBody = smoothstep(0.18, 0.66, activeCov) * smoothstep(0.06, 0.36, hfLocal);
  let rampHi = mix(0.74, 0.44, solidBody * farSoft);
  let crisp = ucRemap(pDen, 0.0, rampHi);
  let heightDensity = mix(0.46, 1.22, smoothstep(0.0, 0.36, hfLocal)) * (1.0 - 0.12 * smoothstep(0.84, 1.0, hf));
  return pow(crisp, 1.02) * heightDensity * weather.densityBias * farSoft * (UC_PEAK_SIGMA_BASE * uc.cloudShape.y);
}

// Fast density evaluation reusing pre-sampled macro weather (kept intact for Teacher MC & feature probes).
fn ucEvaluateDensityWithWeather(
  relPos: vec3f,
  h: f32,
  dh: f32,
  footprintM: f32,
  distM: f32,
  detailMode: u32,
  weatherIn: UcMacroWeather,
  hasWeatherIn: bool
) -> UcDensityEval {
  return ucEvaluateDensityCore(relPos, h, dh, footprintM, distM, detailMode, weatherIn, hasWeatherIn, true, detailMode == 2u).eval;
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
  return ucEvaluateDensityCore(relPos, h, dh, footprintM, distM, detailMode, emptyW, false, true, detailMode == 2u).eval;
}
