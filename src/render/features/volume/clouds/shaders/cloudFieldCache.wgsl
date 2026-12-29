// RG stores the near slices, BA the far slices. Each pair is
// density and zenith optical depth from the slice centre to the cloud top.
@group(1) @binding(12) var lcMacroMip0In: texture_3d<f32>;
@group(1) @binding(13) var lcProfile: texture_3d<f32>;
@group(2) @binding(0) var lcColumnOut: texture_storage_2d_array<rgba16float, write>;
@group(2) @binding(1) var lcProfileOut: texture_storage_3d<rgba16float, write>;
@group(2) @binding(2) var lcLightOut: texture_storage_3d<rgba16float, write>;
@group(2) @binding(3) var lcMacroOut: texture_storage_3d<rgba16float, write>;
@group(2) @binding(5) var lcSourceOut: texture_storage_3d<rgba16float, write>;
@group(2) @binding(6) var lcOrdersOut: texture_storage_3d<rgba16float, write>;
@group(2) @binding(7) var lcMacroMip1Out: texture_storage_3d<rgba16float, write>;
@group(2) @binding(8) var lcMacroMip2Out: texture_storage_3d<rgba16float, write>;
@group(2) @binding(9) var lcMacroMip3Out: texture_storage_3d<rgba16float, write>;

struct LcProfileColumn {
  base: vec3f,
  climate: vec4f,
  growth: LcGrowth,
  bounds: vec2f,
  foot: f32,
};

fn lcMax4(v: vec4f) -> f32 {
  return max(max(v.x, v.y), max(v.z, v.w));
}

// Bound every weather bilinear patch touching this square, including wrap.
// The base plane is independent of h. B lowers the floor and G raises the roof.
// The padding covers texel-boundary roundoff and rounding to the half-float column.
fn lcBounds(uv: vec2f, pitchRef: f32) -> vec2f {
  let centre = fract(uv) * 512.0 - vec2f(0.5);
  let radius = vec2f(0.5 * pitchRef * (512.0 / LC_CELL_PERIOD) + 0.0625);
  let first = vec2i(floor(centre - radius));
  let last = vec2i(floor(centre + radius)) + vec2i(1);
  var peak = vec2f(0.0);
  for (var y = first.y; y <= last.y; y += 2) {
    for (var x = first.x; x <= last.x; x += 2) {
      let corner = (vec2f(f32(x), f32(y)) + vec2f(1.0)) / 512.0;
      let g = textureGather(1, lcWeatherMapTex, lcRepeatLinear, corner);
      let b = textureGather(2, lcWeatherMapTex, lcRepeatLinear, corner);
      peak = max(peak, vec2f(lcMax4(g), lcMax4(b)));
    }
  }
  // Both top terms increase with growth on [0,1]. Evaluate at growth=1.
  let towerMax = 0.99 + (lc.organization.z - 0.55) * 0.68 * 0.42;
  let topMax = mix(towerMax, 0.84, lc.organization.w * lc.organization.w);
  return vec2f(lcFloorH(peak.y) - 0.002, min(lcRoofH(peak.x), topMax) + 0.003);
}

// Conservative column vertical bounds for lcTier > 0u using exact weather patch maxima,
// 5-point growth envelope with curvature pad, and interval-arithmetic upperBound sweep.
// Returns vec2f(1.0, 0.0) when the entire column is guaranteed clear sky across all h in [0, 1].
fn lcConservativeBounds(base: vec3f, uv: vec2f, pitchRef: f32, centerGrowth: LcGrowth) -> vec2f {
  let centre = fract(uv) * 512.0 - vec2f(0.5);
  let radius = vec2f(0.5 * pitchRef * (512.0 / LC_CELL_PERIOD) + 0.0625);
  let first = vec2i(floor(centre - radius));
  let last = vec2i(floor(centre + radius)) + vec2i(1);
  var peakR = 0.0;
  var peakG = 0.0;
  var peakB = 0.0;
  var peakA = 0.0;
  for (var y = first.y; y <= last.y; y += 2) {
    for (var x = first.x; x <= last.x; x += 2) {
      let corner = (vec2f(f32(x), f32(y)) + vec2f(1.0)) / 512.0;
      peakR = max(peakR, lcMax4(textureGather(0, lcWeatherMapTex, lcRepeatLinear, corner)));
      peakG = max(peakG, lcMax4(textureGather(1, lcWeatherMapTex, lcRepeatLinear, corner)));
      peakB = max(peakB, lcMax4(textureGather(2, lcWeatherMapTex, lcRepeatLinear, corner)));
      peakA = max(peakA, lcMax4(textureGather(3, lcWeatherMapTex, lcRepeatLinear, corner)));
    }
  }
  let peakClimate = vec4f(peakR, peakG, peakB, peakA);
  let isSuperFar = pitchRef > 600.0;
  let halfSpan = select(0.55, 0.52, isSuperFar) * pitchRef;
  let g00 = lcGrowthAt(base + vec3f(-halfSpan, 0.0, -halfSpan), peakClimate, 0.0);
  let g10 = lcGrowthAt(base + vec3f(halfSpan, 0.0, -halfSpan), peakClimate, 0.0);
  let g01 = lcGrowthAt(base + vec3f(-halfSpan, 0.0, halfSpan), peakClimate, 0.0);
  let g11 = lcGrowthAt(base + vec3f(halfSpan, 0.0, halfSpan), peakClimate, 0.0);

  let pad = select(select(0.040, 0.070, pitchRef > 120.0), 0.086, isSuperFar);
  var maxLift = max(centerGrowth.lift, max(max(g00.lift, g10.lift), max(g01.lift, g11.lift)));
  var maxCell = max(centerGrowth.cell, max(max(g00.cell, g10.cell), max(g01.cell, g11.cell)));
  var maxSyn = max(centerGrowth.synopticBias, max(max(g00.synopticBias, g10.synopticBias), max(g01.synopticBias, g11.synopticBias)));
  var minTopRaw = min(centerGrowth.localTop, min(min(g00.localTop, g10.localTop), min(g01.localTop, g11.localTop)));
  if (isSuperFar) {
    // 9-point 3x3 envelope for 1.35 km SuperFar cells keeps max distance to nearest sample <= 352 m (<= 0.06 growth period,
    // true Lipschitz deviation <= 0.028 -> pad = 0.086 is >3x conservative while preserving clear gaps at coverage <= 0.65).
    let gm0 = lcGrowthAt(base + vec3f(-halfSpan, 0.0, 0.0), peakClimate, 0.0);
    let gm1 = lcGrowthAt(base + vec3f(halfSpan, 0.0, 0.0), peakClimate, 0.0);
    let gm2 = lcGrowthAt(base + vec3f(0.0, 0.0, -halfSpan), peakClimate, 0.0);
    let gm3 = lcGrowthAt(base + vec3f(0.0, 0.0, halfSpan), peakClimate, 0.0);
    maxLift = max(maxLift, max(max(gm0.lift, gm1.lift), max(gm2.lift, gm3.lift)));
    maxCell = max(maxCell, max(max(gm0.cell, gm1.cell), max(gm2.cell, gm3.cell)));
    maxSyn = max(maxSyn, max(max(gm0.synopticBias, gm1.synopticBias), max(gm2.synopticBias, gm3.synopticBias)));
    minTopRaw = min(minTopRaw, min(min(gm0.localTop, gm1.localTop), min(gm2.localTop, gm3.localTop)));
  }
  let pLift = min(vec4f(1.0), maxLift + vec4f(pad));
  let pCell = min(vec4f(1.0), maxCell + vec4f(pad));
  let synExtra = select(select(0.0, 0.025, lcTier > 0u), 0.034, isSuperFar);
  let pSyn = maxSyn + pad * 0.55 * lc.organization.x + synExtra;
  let minLocalTop = max(0.20, minTopRaw - pad * 0.6);

  let cloud = lc.cloudWeather.x;
  let deck = lc.organization.w;
  let overcastW = deck * deck;
  let rainStormW = smoothstep(0.05, 0.45, lc.cloudWeather.y);
  let weather = peakR;
  let cloudType = peakG;
  let water = lcRainCell(peakA);
  let roofH = lcRoofH(cloudType);
  let liftMix = smoothstep(0.24, 0.76, pCell.g * 0.48 + pCell.b * 0.24 + cloudType * 0.34 + 0.18 * (pCell.r - 0.43));
  let pConv = clamp(liftMix * (0.52 + lc.organization.z) - 0.14 * deck, 0.0, 1.0);
  let towerP = smoothstep(0.24, 0.84, weather * 0.28 + pCell.b * 0.32 + cloudType * 0.28 + pLift.b * 0.12);
  let towerS = smoothstep(0.34, 0.82, pCell.r * 0.48 + pLift.g * 0.34 + cloudType * 0.18);
  let towerMix = max(towerP, towerS * 0.74);
  let deepLayerMask = smoothstep(1500.0, 2900.0, lc.cloudGeom.y);
  let sparseClusterMask = (1.0 - smoothstep(0.48, 0.62, lc.cloudWeather.x)) * (1.0 - 0.65 * overcastW);
  let fairMinTop = mix(mix(0.54, 0.28, deepLayerMask), mix(0.34, 0.24, deepLayerMask), sparseClusterMask);
  let minTop = select(mix(0.56, 0.28, deepLayerMask), fairMinTop, lcTier > 0u);
  let fairGrowthPow = mix(1.0 + 0.42 * deepLayerMask, 1.26 + 0.26 * deepLayerMask, sparseClusterMask);
  let growthPow = select(towerMix, pow(max(1e-5, towerMix), select(1.0 + 0.42 * deepLayerMask, fairGrowthPow, lcTier > 0u)), lcTier > 0u || deepLayerMask > 0.0);
  let tower = mix(minTop, 0.99, growthPow) + (lc.organization.z - 0.55) * (growthPow - 0.32) * 0.42;
  let maxClusterTopMul = select(1.0, mix(1.12, 1.20, sparseClusterMask), lcTier > 0u);
  let pLocalTop = min(roofH, mix(tower * maxClusterTopMul, 0.68 + 0.16 * growthPow, overcastW));

  let floorH = lcFloorH(peakB) - 0.002;
  let ceilH = min(roofH, pLocalTop + 0.015) + 0.003;
  if (ceilH <= floorH) {
    return vec2f(1.0, 0.0);
  }

  // Exact monotone upper-bound quantities across the cell (matches lcLayerAt on every lcTier).
  let minCalmSheetRaw = overcastW * smoothstep(0.22, 0.66,
    0.72 - (pCell.b - 0.5) * 0.90 - (cloudType - 0.45) * 0.60 - (pConv - 0.45) * 0.45);
  let minCalmSheet = select(minCalmSheetRaw, minCalmSheetRaw * mix(0.42, 0.14, rainStormW), lcTier > 0u);
  let rising =
    (pLift.g - 0.5) * 0.74 +
    (weather - 0.5) * 0.78 +
    0.14 * (pLift.r - 0.46) +
    0.32 * (pCell.g - 0.493) +
    0.12 * (pCell.r - 0.473) +
    0.15 * (pCell.b - 0.49) +
    0.10 * (cloudType - 0.5) +
    pSyn;
  let heat = 1.0 - 0.55 * lc.cloudWeather.z;
  let heroSeed = smoothstep(0.40, 0.84, weather * 0.34 + pCell.b * 0.34 + cloudType * 0.18 + pLift.b * 0.14 + pSyn * 0.35);
  let head = heat * (0.156 + 1.424 * max(0.0, rising) + 0.16 * pConv + 0.34 * heroSeed);
  let towA = 0.29 - 0.094 * heat - 0.185 * pConv;
  let towB = 0.34 - 0.125 * pConv - 0.06 * heroSeed;
  let capCoeff = (0.178 * (pConv - 0.46) + 0.107 * (pLift.g - 0.41)) * (1.0 - 0.55 * minCalmSheet);
  let calm = 1.0 - smoothstep(0.318, 0.587, cloud);
  let cloudCut = 0.98 * (1.0 - smoothstep(0.0, 0.31, cloud));
  let massConst =
    rising - 0.168 + 0.433 * (cloud - 0.32) + (0.022 + 0.071 * deck) * (water - 0.5) -
    (1.0 - heroSeed) * (1.0 - deck) * (0.048 + 0.048 * deepLayerMask) -
    calm * 0.068;
  let stratusConst =
    0.115 + 0.34 * (weather - 0.5) + 0.28 * (pLift.b - 0.5) + pSyn * 0.55 + deck * (water - 0.5) * 0.136;
  let humilisScale = smoothstep(0.24, 0.66, weather) * (1.0 - deck * 0.75) * smoothstep(0.20, 0.44, cloud);

  var minH = 1.0;
  var maxH = 0.0;
  let invTopHi = 1.0 / max(0.05, pLocalTop);
  let invTopLo = 1.0 / minLocalTop;
  let bandStep = (ceilH - floorH) * (1.0 / 16.0);
  for (var s = 0; s < 16; s++) {
    let hLo = floorH + f32(s) * bandStep;
    let hHi = hLo + bandStep;
    let hcLo = clamp(hLo * invTopHi, 0.0, 1.0);
    let hcHi = clamp(hHi * invTopLo, 0.0, 1.0);
    let humBandMax = smoothstep(0.01, 0.10, hcHi) * (1.0 - smoothstep(0.30, 0.64, hcLo));
    var bandLive = humBandMax * humilisScale > 0.02;
    if (!bandLive) {
      let minTow = towA * hcLo * hcLo + towB * hcLo * hcLo * hcLo;
      let minLclRoll = (1.0 - smoothstep(0.0, 0.14, hcHi)) * select(0.14 - 0.06 * deck, 0.042 - 0.02 * deck, lcTier > 0u);
      let maxBaseSpread = select(
        0.0,
        (1.0 - smoothstep(0.06, 0.38, hcLo)) * 0.072 * smoothstep(0.22, 0.62, weather) * (1.0 - overcastW),
        lcTier > 0u
      );
      let capH = select(hcLo, hcHi, capCoeff >= 0.0);
      let capTerm = clamp(2.44 * capH - 0.51, 0.0, 1.0) * capCoeff;
      let massHi =
        massConst - minTow + head * hcHi * 0.37 - minLclRoll + maxBaseSpread + capTerm +
        heroSeed * (0.045 + 0.125 * smoothstep(0.18, 0.72, hcHi));
      let minDist30 = select(0.0, min(abs(hcLo - 0.30), abs(hcHi - 0.30)), hcLo > 0.30 || hcHi < 0.30);
      let stratusHi = stratusConst - 0.46 * minDist30;
      let billowMax = (0.31 + 0.24 * hcHi) * (1.0 - 0.68 * minCalmSheet) + 0.065 * (1.0 - deck);
      let stormWaveMax = select(
        0.0,
        max(overcastW * 0.62, rainStormW * 1.05) * (1.0 - smoothstep(0.16, 0.68, hcLo)) * 0.96,
        lcTier > 0u && (overcastW > 0.15 || rainStormW > 0.02)
      );
      let crownStart0 = select(0.54, 0.55, lcTier > 0u);
      let crownU0 = max(0.0, (hcLo - crownStart0) / max(0.01, 1.0 - crownStart0));
      let minCrown = select(
        max(0.0, crownU0 * (0.84 * crownU0 - 0.365)),
        max(0.0, crownU0 * (0.92 * crownU0 - 0.54)),
        lcTier > 0u
      );
      let ub = max(massHi + billowMax, stratusHi + 0.10 - 0.305 * (1.0 - deck)) + 0.027 + stormWaveMax - cloudCut - minCrown;
      bandLive = ub > -0.18;
    }
    if (bandLive) {
      minH = min(minH, hLo);
      maxH = max(maxH, hHi);
    }
  }
  if (minH > maxH) {
    return vec2f(1.0, 0.0);
  }
  return vec2f(max(floorH, minH - 0.003), min(ceilH, maxH + 0.003));
}

fn lcProfileColumn(cell: vec2i, pitch: f32) -> LcProfileColumn {
  let pitchRef = pitch / lc.cloudGeom.z;
  let en = (vec2f(cell) + vec2f(0.5) - lcGridOrigin(pitch)) * pitchRef;
  let xz = lc.cloudAnchor.xy + en + lc.cloudFlow.xz + LC_FIELD_BIAS.xz;
  let base = vec3f(xz.x, LC_REF_BASE + LC_FIELD_BIAS.y, xz.y);
  let uv = lcWeatherUV(base);
  let climate = textureSampleLevel(lcWeatherMapTex, lcRepeatLinear, uv, 0.0);
  let growth = lcGrowthAt(base, climate, 0.0);
  let bounds = select(lcBounds(uv, pitchRef), lcConservativeBounds(base, uv, pitchRef, growth), lcTier > 0u);
  return LcProfileColumn(base, climate, growth, bounds, pitchRef * 0.44);
}

fn lcSlice(c: LcProfileColumn, h: f32) -> f32 {
  let p = c.base + vec3f(0.0, h * lc.cloudGeom.y / lc.cloudGeom.z, 0.0);
  let m = lcLayerAt(p, h, c.foot, c.climate, c.growth);
  return lcMacroDensity(m);
}

@compute @workgroup_size(8, 8)
fn lcBuildColumns(@builtin(global_invocation_id) rawId: vec3u) {
  let yOffset = u32(max(0.0, lc.ozoneExtinction.w) + 0.5);
  let cell = vec2i(i32(rawId.x), i32(rawId.y + yOffset));
  if (cell.x >= i32(lcGridSize) || cell.y >= i32(lcGridSize)) {
    return;
  }
  let a = lcProfileColumn(cell, lcNearPitch());
  let b = lcProfileColumn(cell, lcFarPitch());
  let counts = vec2f(f32(lcNearCount), f32(lcFarCount));
  let scale = vec2f(lcCloudExtinctionCoeff() * lc.cloudGeom.y) / counts;
  var tau = vec2f(0.0);
  var moment = vec2f(0.0);
  for (var k = lcNearCount - 1; k >= 0; k--) {
    let h = vec2f(f32(k) + 0.5) / counts;
    var rho = vec2f(lcSlice(a, h.x), 0.0);
    if (k < lcFarCount) {
      rho.y = lcSlice(b, h.y);
    }
    let stepTau = rho * scale;
    let above = tau + 0.5 * stepTau;
    textureStore(lcProfileOut, vec3i(cell, k), vec4f(rho.x, above.x, rho.y, above.y));
    tau += stepTau;
    moment += h * stepTau;
  }
  let centre = moment / max(tau, vec2f(0.0001));
  textureStore(lcColumnOut, cell, 0, vec4f(tau.x, a.bounds, centre.x));
  textureStore(lcColumnOut, cell, 1, vec4f(tau.y, b.bounds, centre.y));
  if (lcTier > 0u) {
    let c = lcProfileColumn(cell, lcSuperFarPitch());
    textureStore(lcColumnOut, cell, 2, vec4f(0.0, c.bounds, 0.5));
  }
}

fn lcProfileDensity(en: vec2f, h: f32) -> f32 {
  let w = lcFieldWeights(en);
  var rho = 0.0;
  if (w.y < 1.0) {
    // en is in world metres and h already includes the curvature of this probe.
    let xz = lc.cloudAnchor.xy + en / lc.cloudGeom.z;
    let refPos = vec3f(xz.x, LC_REF_BASE + h * lc.cloudGeom.y / lc.cloudGeom.z, xz.y);
    rho = lcMacroDensity(lcEvalMacroField(refPos, h, 0.44 * lcFarPitch() / lc.cloudGeom.z));
  }
  if (w.y > 0.0 && w.x < 1.0) {
    let n = f32(lcFarCount);
    let z = clamp(n * h, 0.5, n - 0.5) / f32(lcNearCount);
    let uv = vec3f(lcGridUv(en, lcFarPitch()), z);
    rho = mix(rho, textureSampleLevel(lcProfile, lcClampLinear, uv, 0.0).b, w.y);
  }
  if (w.x > 0.0) {
    let uv = vec3f(lcGridUv(en, lcNearPitch()), h);
    rho = mix(rho, textureSampleLevel(lcProfile, lcClampLinear, uv, 0.0).r, w.x);
  }
  return rho;
}

// Local ENU ordinates in antipodal pairs. The shallow pair sees lateral gaps,
// the oblique pair sees adjacent lobes and the lower hemisphere sees ground.
fn lcOrdinate(i: i32) -> vec3f {
  let axes = array<vec3f, 5>(
    vec3f(0.0, 0.0, 1.0), vec3f(0.99015, 0.0, 0.1400),
    vec3f(-0.99015, 0.0, 0.1400), vec3f(0.0, 0.84167, 0.5400),
    vec3f(0.0, -0.84167, 0.5400));
  return axes[i % 5] * select(1.0, -1.0, i >= 5);
}

fn lcCellPosition(id: vec3u) -> vec3f {
  let farGrid = i32(id.z) >= lcNearCount;
  let pitch = select(lcNearPitch(), lcFarPitch(), farGrid);
  let k = i32(id.z) - select(0, lcNearCount, farGrid);
  let count = select(lcNearCount, lcFarCount, farGrid);
  let en = (vec2f(id.xy) + vec2f(0.5) - lcGridOrigin(pitch)) * pitch;
  return vec3f(en, (f32(k) + 0.5) / f32(count));
}

fn lcBoundaryTau(p: vec3f, d: vec3f, rho: f32, sigma: f32) -> f32 {
  let depth = lc.cloudGeom.y;
  let reach = min(5200.0, depth * (select(0.0, 1.0, d.z > 0.0) - p.z) / d.z);
  let edges = array<f32, 5>(65.0, 186.0, 480.0, 1350.0, 5200.0);
  var mass = 0.0;
  var start = 0.0;
  for (var j = 0; j < 5; j++) {
    let end = min(reach, edges[j]);
    let t = mix(start, end, select(0.5, 0.6666667, j == 0));
    let v = lcProfileDensity(p.xy + t * d.xy, p.z + t * d.z / depth);
    mass += (end - start) * select(v, 0.25 * rho + 0.75 * v, j == 0);
    start = end;
    if (end >= reach) { break; }
  }
  return sigma * mass;
}

@compute @workgroup_size(8, 8)
fn lcBuildLighting(@builtin(global_invocation_id) rawId: vec3u) {
  let zOffset = u32(max(0.0, lc.ozoneExtinction.w) + 0.5);
  let id = vec3u(rawId.xy, rawId.z + zOffset);
  if (i32(id.z) >= lcNearCount + lcFarCount) {
    return;
  }
  let p = lcCellPosition(id);
  let farGrid = i32(id.z) >= lcNearCount;
  let cell = vec3i(id) - vec3i(0, 0, select(0, lcNearCount, farGrid));
  let profile = textureLoad(lcProfile, cell, 0);
  let here = select(profile.rg, profile.ba, farGrid);
  let sun = normalize(select(lc.moonDirLux.xyz, lc.sunDirLux.xyz, lc.sunDirLux.w > 0.0));
  let travel = lcHorizontal(sun);
  let slope = dot(sun, lc.localUp.xyz) + dot(p.xy, travel) / lc.planet.x;
  let depth = lc.cloudGeom.y;
  let sigma = lcCloudExtinctionCoeff();
  let reach = min(18400.0, (1.0 - p.z) * depth / max(0.01, slope));
  let taps = i32(lc.cloudAnchor.z) * 2;
  var tau = 0.0;
  var start = 0.0;
  for (var j = 1; j <= taps; j++) {
    let u = f32(j) / f32(taps);
    let end = reach * u * u;
    let t = 0.5 * (start + end);
    let z = p.z + t * (slope + 0.5 * t * dot(travel, travel) / lc.planet.x) / depth;
    if (z <= 0.0 || z >= 1.0) { break; }
    tau += sigma * lcProfileDensity(p.xy + travel * t, z) * (end - start);
    start = end;
  }

  let total = textureLoad(lcColumnsAtlas, cell.xy, select(0, 1, farGrid), 0).x;
  let vertical = vec2f(here.y, max(0.0, total - here.y));
  var open = exp(-vertical);
  var tail = vec2f(0.0);
  if (lcTier == 0u) {
    tail = lcBoundaryTail(vertical, open);
    for (var i = 1; i < 5; i++) {
      let d = lcOrdinate(i);
      let optical = vec2f(lcBoundaryTau(p, d, here.x, sigma), lcBoundaryTau(p, -d, here.x, sigma));
      let directT = exp(-optical);
      open += directT;
      tail += lcBoundaryTail(optical, directT);
    }
  } else {
    // Runtime tiers (RPNN v2) only consume upper-hemisphere openness `open.x` (`medium.z`);
    // lower-hemisphere boundary optical depth and diffuse closure `tail` are never read.
    for (var i = 1; i < 5; i++) {
      let d = lcOrdinate(i);
      open.x += exp(-lcBoundaryTau(p, d, here.x, sigma));
    }
  }
  let value = vec4f(tau, here.y, open.x * 0.2, here.x);
  textureStore(lcLightOut, vec3i(id), value);

  // Unit direct beam and (reference-only) two hemispheres of unit boundary radiance.
  let ambient = select(vec2f(0.0), 0.1 * open, lcTier == 0u);
  textureStore(lcSourceOut, vec3i(id), vec4f(exp(-tau), ambient, here.x));
  // Seed only the sum. Feeding the closure into lcSource would scatter it three more times.
  textureStore(
    lcOrdersOut,
    vec3i(id),
    vec4f(0.0, 0.0, select(vec2f(0.0), ambient + 0.1 * tail, lcTier == 0u))
  );
}

fn lcIncident(en: vec2f, h: f32) -> vec4f {
  let w = lcFieldWeights(en);
  var v = vec4f(0.0);
  if (w.x < 1.0 && w.y > 0.0) {
    v = textureSampleLevel(lcSource, lcClampLinear, lcAtlasUv(en, h, true), 0.0) * w.y;
  }
  if (w.x > 0.0) {
    let close = textureSampleLevel(lcSource, lcClampLinear, lcAtlasUv(en, h, false), 0.0);
    v = mix(v, close, w.x);
  }
  return v;
}

// Each dispatch advances only the previous collision source. The accumulator
// is never fed back into the transport, including for sky and ground.
// On runtime tiers (`lcTier > 0u`), diffuse channels (`.gb`) are unused by RPNN v2 so we
// accumulate scalar solar scattering only and pack `(O3, O2, O4, 0)` directly into `lcOrdersOut`
// so `lcCachedIrradiance` retrieves exact `vec3f(O2, O3, O4)` from a single `lcOrders` fetch.
@compute @workgroup_size(8, 8)
fn lcScatter(@builtin(global_invocation_id) rawId: vec3u) {
  let zOffset = u32(max(0.0, lc.ozoneExtinction.w) + 0.5);
  let id = vec3u(rawId.xy, rawId.z + zOffset);
  if (i32(id.z) >= lcNearCount + lcFarCount) {
    return;
  }
  let p = lcCellPosition(id);
  let centre = textureLoad(lcSource, vec3i(id), 0);
  let sums = textureLoad(lcOrders, vec3i(id), 0);
  let depth = lc.cloudGeom.y;
  let sigma = lcCloudExtinctionCoeff();
  let edges = vec3f(53.0, 176.0, 535.0);
  if (lcTier > 0u) {
    var incomingSolar = 0.0;
    for (var i = 0; i < 10; i++) {
      let d = lcOrdinate(i);
      let reach = depth * (select(0.0, 1.0, d.z > 0.0) - p.z) / d.z;
      var tr = 1.0;
      var start = 0.0;
      for (var j = 0; j < 3; j++) {
        let end = min(reach, edges[j]);
        let t = mix(start, end, select(0.5, 0.6666667, j == 0));
        var v = lcIncident(p.xy + t * d.xy, p.z + t * d.z / depth);
        if (j == 0) { v = mix(centre, v, 0.75); }
        let after = tr * exp(-sigma * (end - start) * v.a);
        incomingSolar += (tr - after) * v.r;
        tr = after;
        start = end;
        if (end >= reach) { break; }
      }
    }
    let nextSolar = incomingSolar * (lcAlbedo() * 0.1);
    textureStore(lcSourceOut, vec3i(id), vec4f(nextSolar, 0.0, 0.0, centre.a));
    textureStore(lcOrdersOut, vec3i(id), vec4f(centre.r, sums.r, nextSolar, 0.0));
    return;
  }
  var incoming = vec3f(0.0);
  for (var i = 0; i < 10; i++) {
    let d = lcOrdinate(i);
    let reach = depth * (select(0.0, 1.0, d.z > 0.0) - p.z) / d.z;
    var tr = 1.0;
    var start = 0.0;
    for (var j = 0; j < 3; j++) {
      let end = min(reach, edges[j]);
      let t = mix(start, end, select(0.5, 0.6666667, j == 0));
      var v = lcIncident(p.xy + t * d.xy, p.z + t * d.z / depth);
      if (j == 0) { v = mix(centre, v, 0.75); }
      let after = tr * exp(-sigma * (end - start) * v.a);
      incoming += (tr - after) * v.rgb;
      tr = after;
      start = end;
      if (end >= reach) { break; }
    }
  }
  let next = incoming * (lcAlbedo() * 0.1);
  textureStore(lcSourceOut, vec3i(id), vec4f(next.r, next.g, next.b, centre.a));
  // Dispatch three holds solar orders 3,2 and boundary orders 1..4 plus the tail.
  textureStore(lcOrdersOut, vec3i(id), vec4f(centre.r, sums.r, sums.ba + next.gb));
}

// Column-coherent time-sliced 3D signed macro scalar field builder (256x256x64 Mip 0:
// z = 0..31 Near +-8.192 km @ 64 m; z = 32..63 Mid +-20.48 km @ 160 m).
// Evaluates 2D weather + convective column growth ONCE per (x, y) column instead of 32 times!
fn lcBakeMacroColumn(cell: vec2i, pitch: f32, zBase: i32) {
  let pitchRef = pitch / lc.cloudGeom.z;
  let en = (vec2f(cell) + vec2f(0.5) - lcMacroGridOrigin(pitch)) * pitchRef;
  let xz = lc.cloudAnchor.xy + en + lc.cloudFlow.xz + LC_FIELD_BIAS.xz;
  let colBase = vec3f(xz.x, LC_REF_BASE + LC_FIELD_BIAS.y, xz.y);
  let footRef = pitchRef * 0.42;
  let log2Foot = log2(max(1.0, footRef));
  let weatherLod = clamp(log2Foot - 6.678072, 0.0, 4.0);
  let climate = textureSampleLevel(lcWeatherMapTex, lcRepeatLinear, lcWeatherUV(colBase), weatherLod);
  let growth = lcGrowthAt(colBase, climate, footRef);
  let invSlices = 1.0 / f32(LC_MACRO_SLICE_COUNT);
  for (var k = 0; k < LC_MACRO_SLICE_COUNT; k++) {
    let h = (f32(k) + 0.5) * invSlices;
    let vox = lcEvalMacroVoxelBake(colBase, h, footRef, climate, growth);
    textureStore(lcMacroOut, vec3i(cell, zBase + k), vox);
  }
}

@compute @workgroup_size(8, 8)
fn lcBuildMacroVolume(@builtin(global_invocation_id) rawId: vec3u) {
  let yOffset = u32(max(0.0, lc.ozoneExtinction.w) + 0.5);
  let cell = vec2i(i32(rawId.x), i32(rawId.y + yOffset));
  if (cell.x >= i32(LC_MACRO_GRID_SIZE) || cell.y >= i32(LC_MACRO_GRID_SIZE)) {
    return;
  }
  lcBakeMacroColumn(cell, lcMacroNearPitch(), 0);
  lcBakeMacroColumn(cell, lcMacroMidPitch(), LC_MACRO_SLICE_COUNT);
}

var<workgroup> wgMacroMip1: array<vec2f, 64>;
var<workgroup> wgMacroMip2: array<vec2f, 8>;

// Single-dispatch 3-level hierarchical 3D Max-Mass Pyramid builder (Mip 1: 128x128x32,
// Mip 2: 64x64x16, Mip 3: 32x32x8). Mip 1 bounds the exact 4x4x4 trilinear convex hull
// `[2*gid - 1 .. 2*gid + 2]^3` clamped inside Near (z=0..31) or Mid (z=32..63) so 3D DDA
// empty-space skipping is 100% conservative for trilinear Mip-0 lookups with zero cascade bleed!
@compute @workgroup_size(4, 4, 4)
fn lcBuildMacroPyramid(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(workgroup_id) wgId: vec3u
) {
  let midGrid = gid.z >= 16u;
  let zMin = select(0, 32, midGrid);
  let zMax = select(31, 63, midGrid);
  let base0 = vec3i(gid) * 2;
  var maxMass = -1.2;
  var maxCond = 0.0;
  for (var dz = -1; dz <= 2; dz++) {
    let iz = clamp(base0.z + dz, zMin, zMax);
    for (var dy = -1; dy <= 2; dy++) {
      let iy = clamp(base0.y + dy, 0, 255);
      for (var dx = -1; dx <= 2; dx++) {
        let ix = clamp(base0.x + dx, 0, 255);
        let s = textureLoad(lcMacroMip0In, vec3i(ix, iy, iz), 0).rg;
        maxMass = max(maxMass, s.x);
        maxCond = max(maxCond, s.y);
      }
    }
  }
  let v1 = vec2f(maxMass, maxCond);
  textureStore(lcMacroMip1Out, vec3i(gid), vec4f(v1, 0.0, 0.0));
  let flat1 = lid.x + lid.y * 4u + lid.z * 16u;
  wgMacroMip1[flat1] = v1;
  workgroupBarrier();

  if (all(lid < vec3u(2u))) {
    var m2 = vec2f(-1.2, 0.0);
    for (var dz = 0u; dz < 2u; dz++) {
      for (var dy = 0u; dy < 2u; dy++) {
        for (var dx = 0u; dx < 2u; dx++) {
          let idx1 = (lid.x * 2u + dx) + (lid.y * 2u + dy) * 4u + (lid.z * 2u + dz) * 16u;
          m2 = max(m2, wgMacroMip1[idx1]);
        }
      }
    }
    let gid2 = wgId * 2u + lid;
    textureStore(lcMacroMip2Out, vec3i(gid2), vec4f(m2, 0.0, 0.0));
    let flat2 = lid.x + lid.y * 2u + lid.z * 4u;
    wgMacroMip2[flat2] = m2;
  }
  workgroupBarrier();

  if (flat1 == 0u) {
    var m3 = vec2f(-1.2, 0.0);
    for (var i = 0u; i < 8u; i++) {
      m3 = max(m3, wgMacroMip2[i]);
    }
    textureStore(lcMacroMip3Out, vec3i(wgId), vec4f(m3, 0.0, 0.0));
  }
}

// Runtime-tier (Ultra/High/Med/Low) single-dispatch 3-level Macro Pyramid builder.
// Packs zero-VRAM empty-cell proof metadata into Mip 1's unused `.a` channel (`rgba16float`):
//   - `.rg`: exact 4x4x4 trilinear convex-hull `(maxMass, maxCond)` (identical to `lcBuildMacroPyramid`)
//   - `.a`:  exact 8-bit (`0..255`, exact in fp16) local trilinear empty-cell proof mask where bit
//            `cx + 2*cy + 4*cz` is 1 iff all 8 Mip-0 corners of trilinear cell `base0 + (cx, cy, cz)`
//            satisfy `mass < -0.196` (enabling zero-loss whole-group empty-air skipping).
@compute @workgroup_size(4, 4, 4)
fn lcBuildMacroPyramidRuntime(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(workgroup_id) wgId: vec3u
) {
  let midGrid = gid.z >= 16u;
  let zMin = select(0, 32, midGrid);
  let zMax = select(31, 63, midGrid);
  let base0 = vec3i(gid) * 2;
  var maxMass = -1.2;
  var maxCond = 0.0;
  var emptyMask = 255u;
  for (var dz = -1; dz <= 2; dz++) {
    let iz = clamp(base0.z + dz, zMin, zMax);
    let bz = select(select(0x0Fu, 0xFFu, dz == 1), 0xF0u, dz == 2);
    for (var dy = -1; dy <= 2; dy++) {
      let iy = clamp(base0.y + dy, 0, 255);
      let by = select(select(0x33u, 0xFFu, dy == 1), 0xCCu, dy == 2);
      for (var dx = -1; dx <= 2; dx++) {
        let ix = clamp(base0.x + dx, 0, 255);
        let s = textureLoad(lcMacroMip0In, vec3i(ix, iy, iz), 0).rg;
        maxMass = max(maxMass, s.x);
        maxCond = max(maxCond, s.y);
        if (dx >= 0 && dy >= 0 && dz >= 0 && s.x >= -0.196) {
          let bx = select(select(0x55u, 0xFFu, dx == 1), 0xAAu, dx == 2);
          emptyMask &= ~(bx & by & bz);
        }
      }
    }
  }
  let v1 = vec2f(maxMass, maxCond);
  textureStore(lcMacroMip1Out, vec3i(gid), vec4f(v1, 0.0, f32(emptyMask)));
  let flat1 = lid.x + lid.y * 4u + lid.z * 16u;
  wgMacroMip1[flat1] = v1;
  workgroupBarrier();

  if (all(lid < vec3u(2u))) {
    var childBits = 0u;
    var m2 = vec2f(-1.2, 0.0);
    for (var dz = 0u; dz < 2u; dz++) {
      for (var dy = 0u; dy < 2u; dy++) {
        for (var dx = 0u; dx < 2u; dx++) {
          let idx1 = (lid.x * 2u + dx) + (lid.y * 2u + dy) * 4u + (lid.z * 2u + dz) * 16u;
          let child = wgMacroMip1[idx1];
          m2 = max(m2, child);
          let bitIndex = dx + 2u * dy + 4u * dz;
          if (child.x <= -0.172 || child.y <= 0.0002) {
            childBits |= 1u << bitIndex;
          }
        }
      }
    }
    let gid2 = wgId * 2u + lid;
    textureStore(lcMacroMip2Out, vec3i(gid2), vec4f(m2, f32(childBits), 0.0));
    let flat2 = lid.x + lid.y * 2u + lid.z * 4u;
    wgMacroMip2[flat2] = m2;
  }
  workgroupBarrier();

  if (flat1 == 0u) {
    var childBits = 0u;
    var m3 = vec2f(-1.2, 0.0);
    for (var i = 0u; i < 8u; i++) {
      let child = wgMacroMip2[i];
      m3 = max(m3, child);
      if (child.x <= -0.172 || child.y <= 0.0002) {
        childBits |= 1u << i;
      }
    }
    textureStore(lcMacroMip3Out, vec3i(wgId), vec4f(m3, f32(childBits), 0.0));
  }
}
