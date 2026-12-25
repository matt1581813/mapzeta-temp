// The column cache, view rays and water shadows share the same advected field.

const LC_REF_DEPTH: f32 = 478.0;
const LC_REF_BASE: f32 = 307.0;
const LC_CELL_PERIOD: f32 = 52428.8;
const LC_WEATHER_SLOPE: vec2f = vec2f(0.48, -0.41);
const LC_WEATHER_SHIFT: vec2f = vec2f(0.247, 0.685);
const LC_FIELD_BIAS: vec3f = vec3f(-152.0, -271.0, 44.0);
const LC_RAIN_EDGE: f32 = 0.348;
const LC_RAIN_CORE: f32 = 0.611;

struct LcMacroField {
  valid: bool,
  mass: f32,
  base: f32,
  hCol: f32,
  localTop: f32,
  convection: f32,
  heroSeed: f32,
  calmSheet: f32,
  cloudType: f32,
  billow: vec4f,
  billowLod: f32,
  q: vec3f,
  condensation: f32,
};

fn lcCloudGrain4(uv: vec3f, lod: f32) -> vec4f {
  return textureSampleLevel(lcCloudNoiseTex, lcRepeatLinear, uv, lod);
}

fn lcDetailGrain4(uv: vec3f, lod: f32) -> vec4f {
  return textureSampleLevel(lcDetailNoiseTex, lcRepeatLinear, uv, lod);
}

fn lcCurlSample(uv: vec2f) -> vec4f {
  return textureSampleLevel(lcCurlNoiseTex, lcRepeatLinear, uv, 0.0) * 2.0 - vec4f(1.0);
}

fn lcWeatherUV(pRef: vec3f) -> vec2f {
  return (pRef.xz + LC_WEATHER_SLOPE * pRef.y) / LC_CELL_PERIOD + LC_WEATHER_SHIFT;
}

fn lcRainCell(alpha: f32) -> f32 {
  return smoothstep(LC_RAIN_EDGE, LC_RAIN_CORE, alpha);
}

fn lcSmax(a: f32, b: f32, k: f32) -> f32 {
  let h = clamp(0.5 + 0.5 * (b - a) / max(1e-4, k), 0.0, 1.0);
  return mix(a, b, h) + k * h * (1.0 - h);
}

fn lcCloudExtinctionCoeff() -> f32 {
  let wetCover = smoothstep(0.43, 0.93, lc.cloudWeather.x);
  let depthScale = clamp(lc.cloudGeom.y / LC_REF_DEPTH, 0.5, 3.1);
  return (0.045 * (1.0 + 0.21 * wetCover) * lc.cloudGeom.w) / depthScale;
}

fn lcToRefPos(relPos: vec3f, h: f32) -> vec3f {
  let invScale = 1.0 / max(0.5, lc.cloudGeom.z);
  let eastRef = lc.cloudAnchor.x + dot(relPos, lc.localEast.xyz) * invScale;
  let northRef = lc.cloudAnchor.y + dot(relPos, lc.localNorth.xyz) * invScale;
  let altRef = LC_REF_BASE + (h * lc.cloudGeom.y) * invScale;
  return vec3f(eastRef, altRef, northRef);
}

// Physical pitches stay fixed when the reference-space weather scale changes.
// Snapping in advected world metres holds texel centres on the moving cloud field.
override lcGridSize: f32 = 256.0;
override lcNearCount: i32 = 32;
override lcFarCount: i32 = 24;
// Quality tier specialization: 0 = reference (bit-exact v0.7.0), 1 = high, 2 = medium, 3 = low.
override lcTier: u32 = 0u;

fn lcNearPitch() -> f32 { return 13000.0 / lcGridSize; }
fn lcFarPitch() -> f32 { return 84000.0 / lcGridSize; }

fn lcGridOrigin(pitch: f32) -> vec2f {
  let anchor = (lc.cloudAnchor.xy + lc.cloudFlow.xz) * lc.cloudGeom.z;
  return vec2f(0.5 * (lcGridSize - 1.0)) + fract(anchor / pitch + vec2f(0.5));
}

fn lcHorizontal(rel: vec3f) -> vec2f {
  return vec2f(dot(rel, lc.localEast.xyz), dot(rel, lc.localNorth.xyz));
}

fn lcGridUvAt(en: vec2f, pitch: f32, origin: vec2f) -> vec2f {
  return (origin + en / pitch) / lcGridSize;
}

fn lcGridUv(en: vec2f, pitch: f32) -> vec2f {
  return lcGridUvAt(en, pitch, lcGridOrigin(pitch));
}

// Fade before the last filter footprint, including the moving grid's half-cell snap.
// Used inside CloudFieldCache compute build shaders (zero drift from own frozen snapshot).
fn lcFieldWeights(en: vec2f) -> vec2f {
  let r = max(abs(en.x), abs(en.y));
  let nearEnd = 6500.0 - lcNearPitch();
  let farEnd = 42000.0 - lcFarPitch();
  return vec2f(1.0) - smoothstep(vec2f(5000.0, 39500.0), vec2f(nearEnd, farEnd), vec2f(r));
}

// Snapshot-addressed cascade weights for CloudSceneMarch reading a published front generation.
fn lcSampleFieldWeights(en: vec2f) -> vec2f {
  let shifted = en + lcActiveFieldShift();
  let r = max(abs(shifted.x), abs(shifted.y));
  let nf = lcActiveNearFade();
  let ff = lcActiveFarFade();
  return vec2f(1.0) - smoothstep(vec2f(nf.x, ff.x), vec2f(nf.y, ff.y), vec2f(r));
}

fn lcAtlasUvAt(en: vec2f, h: f32, farGrid: bool, origin: vec2f) -> vec3f {
  let pitch = select(lcNearPitch(), lcFarPitch(), farGrid);
  let n = f32(select(lcNearCount, lcFarCount, farGrid));
  let first = select(0.0, f32(lcNearCount), farGrid);
  let z = first + clamp(h * n, 0.5, n - 0.5);
  return vec3f(lcGridUvAt(en, pitch, origin), z / f32(lcNearCount + lcFarCount));
}

fn lcAtlasUv(en: vec2f, h: f32, farGrid: bool) -> vec3f {
  let pitch = select(lcNearPitch(), lcFarPitch(), farGrid);
  return lcAtlasUvAt(en, h, farGrid, lcGridOrigin(pitch));
}

fn lcSampleAtlasUv(en: vec2f, h: f32, farGrid: bool) -> vec3f {
  let shifted = en + lcActiveFieldShift();
  let origin = select(lcActiveNearOrigin(), lcActiveFarOrigin(), farGrid);
  return lcAtlasUvAt(shifted, h, farGrid, origin);
}

fn lcSampleReadColumn(en: vec2f, nearW: f32) -> vec4f {
  let shifted = en + lcActiveFieldShift();
  var value = vec4f(0.0);
  if (nearW < 1.0) {
    let uv = lcGridUvAt(shifted, lcFarPitch(), lcActiveFarOrigin());
    value = textureSampleLevel(lcColumnsAtlas, lcClampLinear, uv, 1, 0.0);
  }
  if (nearW > 0.0) {
    let uv = lcGridUvAt(shifted, lcNearPitch(), lcActiveNearOrigin());
    let close = textureSampleLevel(lcColumnsAtlas, lcClampLinear, uv, 0, 0.0);
    value = mix(value, close, nearW);
  }
  return value;
}

fn lcSampleReadLight(en: vec2f, h: f32, nearW: f32) -> vec4f {
  var value = vec4f(0.0);
  if (nearW < 1.0) {
    value = textureSampleLevel(lcLightingAtlas, lcClampLinear, lcSampleAtlasUv(en, h, true), 0.0);
  }
  if (nearW > 0.0) {
    let close = textureSampleLevel(lcLightingAtlas, lcClampLinear, lcSampleAtlasUv(en, h, false), 0.0);
    value = mix(value, close, nearW);
  }
  return value;
}

fn lcAlbedo() -> f32 {
  return mix(0.995, 0.978, lc.cloudWeather.y);
}

// Conservative two-stream transport for the unresolved droplet orders (g = 0.85).
const LC_DIFFUSION_K: f32 = 0.75 * (1.0 - 0.85);

// The view integral supplies the last collision and its albedo. Four previous
// captures give an O(tau^4) source without subtracting nearly equal series.
fn lcTailWeight(directT: vec2f) -> vec2f {
  let capture = lcAlbedo() * (vec2f(1.0) - sqrt(directT));
  let pair = capture * capture;
  return pair * pair;
}

fn lcBoundaryTail(optical: vec2f, directT: vec2f) -> vec2f {
  return lcTailWeight(directT) / (vec2f(1.0) + LC_DIFFUSION_K * optical);
}

@group(1) @binding(14) var lcSource: texture_3d<f32>;
@group(1) @binding(15) var lcOrders: texture_3d<f32>;

// Lower bound for the weather-cell envelope. Relief can only raise this floor.
fn lcFloorH(b: f32) -> f32 {
  return 0.28 * (0.095 - 0.09 * b);
}

fn lcRoofH(g: f32) -> f32 {
  return mix(0.62, 1.0, smoothstep(0.02, 0.65, g + 0.16 * lc.organization.z));
}

fn lcBillowUv(q: vec3f) -> vec3f {
  let rx = q.x * 0.7986355 + q.z * 0.6018150;
  let rz = -q.x * 0.6018150 + q.z * 0.7986355;
  return vec3f(rx * (1.0 / 1460.0), q.y * (1.0 / 1320.0), rz * (1.0 / 1610.0)) + vec3f(0.74, 0.132, 0.57);
}

// Lift, cell, synoptic phase and top are constant along one column. The cache
// computes these once per column, while view samples retain exact horizontal positions.
struct LcGrowth {
  lift: vec4f,
  cell: vec4f,
  shift: vec2f,
  convection: f32,
  localTop: f32,
  synopticBias: f32,
};

fn lcEvalMacroField(pRef: vec3f, h: f32, footRef: f32) -> LcMacroField {
  let advected = pRef + lc.cloudFlow.xyz + LC_FIELD_BIAS;
  let colBase = vec3f(advected.x, LC_REF_BASE + LC_FIELD_BIAS.y, advected.z);
  let log2Foot = log2(max(1.0, footRef));
  let weatherLod = select(0.0, clamp(log2Foot - 6.678072, 0.0, 4.0), lcTier > 0u);
  let climate = textureSampleLevel(lcWeatherMapTex, lcRepeatLinear, lcWeatherUV(colBase), weatherLod);
  if (h <= lcFloorH(climate.b)) {
    var empty: LcMacroField;
    empty.mass = -0.25;
    return empty;
  }
  let roofH = lcRoofH(climate.g);
  if (h >= roofH) {
    var empty: LcMacroField;
    empty.mass = select(-0.28, -1.0, h >= roofH + 0.06);
    return empty;
  }
  return lcLayerAt(advected, h, footRef, climate, lcGrowthAt(colBase, climate, footRef));
}

fn lcGrowthAt(colBase: vec3f, climate: vec4f, footRef: f32) -> LcGrowth {
  let deck = lc.organization.w;
  let overcastW = deck * deck;
  let weather = climate.r;
  let cloudType = climate.g;
  let roofH = lcRoofH(cloudType);
  let growthLod = select(0.0, clamp(log2(max(1.0, footRef)) - 5.593354, 0.0, 4.0), lcTier > 0u);
  // Long non-aligned waves and a constant phase offset leave the warp gradient independent of the seed.
  let macroWave = vec2f(
    sin(colBase.x * 0.000113 + colBase.z * 0.000079 + 0.7) * 520.0 + cos(colBase.z * 0.000157 - 0.4) * 380.0,
    cos(colBase.x * 0.000089 - colBase.z * 0.000127 + 1.9) * 520.0 + sin(colBase.x * 0.000149 + 1.1) * 380.0
  );
  // An odd stride permutes a 256 x 256 phase lattice. Preset seeds preserve the original offsets.
  let index = (u32(lc.groundAlbedo.w) * 40503u) & 65535u;
  let axes = vec2f(f32(index & 255u), f32(index >> 8u)) / 100.0;
  let regimeShift = axes.x * vec2f(7430.0, 5290.0) + axes.y * vec2f(-11850.0, 8670.0);
  let baseWarp = colBase.xz + macroWave + regimeShift;
  let liftXz = vec2f(baseWarp.x * 0.8746197 - baseWarp.y * 0.4848096, baseWarp.x * 0.4848096 + baseWarp.y * 0.8746197);
  let lift = lcSampleGrowthLift(vec2f(liftXz.x * (1.0 / 5620.0) + 0.23, liftXz.y * (1.0 / 6180.0) + 0.83), growthLod);
  let cellWarp = baseWarp + (lift.rb - vec2f(0.5)) * 340.0;
  let cellXz = vec2f(cellWarp.x * 0.6018150 + cellWarp.y * 0.7986355, -cellWarp.x * 0.7986355 + cellWarp.y * 0.6018150);
  let cell = lcSampleGrowthCell(vec2f(cellXz.y * (1.0 / 7940.0) + 0.14, cellXz.x * (1.0 / 6890.0) + 0.24), growthLod);

  // Multi-scale WMO low-cloud morph hierarchy: mixes flat wispy humilis, medium mediocris, and towering multi-peak congestus.
  let liftMix = smoothstep(0.24, 0.76, cell.g * 0.48 + cell.b * 0.24 + cloudType * 0.34 + 0.18 * (cell.r - 0.43));
  let convection = clamp(liftMix * (0.52 + lc.organization.z) - 0.14 * deck, 0.0, 1.0);
  let towerPrimary = smoothstep(0.24, 0.84, weather * 0.28 + cell.b * 0.32 + cloudType * 0.28 + lift.b * 0.12);
  let towerSecondary = smoothstep(0.34, 0.82, cell.r * 0.48 + lift.g * 0.34 + cloudType * 0.18);
  let towerMix = max(towerPrimary, towerSecondary * 0.74);
  let deepLayerMask = smoothstep(1500.0, 2900.0, lc.cloudGeom.y);
  let minTop = mix(0.56, 0.28, deepLayerMask);
  let growth = select(towerMix, pow(max(1e-5, towerMix), 1.0 + 0.42 * deepLayerMask), deepLayerMask > 0.0);
  let tower = mix(minTop, 0.99, growth) + (lc.organization.z - 0.55) * (growth - 0.32) * 0.42;
  let localTop = min(roofH, mix(tower, 0.68 + 0.16 * growth, overcastW));

  var synopticBias = 0.0;
  if (lc.organization.x > 0.0001) {
    let normal = vec2f(sin(lc.organization.y), cos(lc.organization.y));
    let phase = dot(colBase.xz, normal) / 26000.0 + 0.20 + (lift.b - 0.5) * 0.24 + (cloudType - 0.5) * 0.14;
    let band = 0.5 + 0.5 * sin(phase * 6.2831853);
    synopticBias = mix(-0.38, 0.23, smoothstep(0.26, 0.72, band)) * lc.organization.x;
  }
  return LcGrowth(lift, cell, macroWave * 0.25 + regimeShift * 0.15, convection, localTop, synopticBias);
}

fn lcLayerAt(advected: vec3f, h: f32, footRef: f32, climate: vec4f, growth: LcGrowth) -> LcMacroField {
  var out: LcMacroField;
  let floorH = lcFloorH(climate.b);
  let localTop = growth.localTop;
  if (h >= localTop) {
    out.mass = -0.28;
    return out;
  }
  let hCol = h / localTop;
  let lift = growth.lift;
  let cell = growth.cell;
  let convection = growth.convection;
  let synopticBias = growth.synopticBias;
  let cloud = lc.cloudWeather.x;
  let snowfall = lc.cloudWeather.z;
  let deck = lc.organization.w;
  let overcastW = deck * deck;
  let weather = climate.r;
  let cloudType = climate.g;
  let water = lcRainCell(climate.a);
  let deepLayerMask = smoothstep(1500.0, 2900.0, lc.cloudGeom.y);
  let calmSheet = overcastW * smoothstep(0.22, 0.66,
    0.72 - (cell.b - 0.5) * 0.90 - (cloudType - 0.45) * 0.60 - (convection - 0.45) * 0.45);

  let rising =
    (lift.g - 0.5) * 0.74 +
    (weather - 0.5) * 0.78 +
    0.14 * (lift.r - 0.46) +
    0.32 * (cell.g - 0.493) +
    0.12 * (cell.r - 0.473) +
    0.15 * (cell.b - 0.49) +
    0.10 * (cloudType - 0.5) +
    synopticBias;
  let heat = 1.0 - 0.55 * snowfall;
  let heroSeed = smoothstep(0.40, 0.84, weather * 0.34 + cell.b * 0.34 + cloudType * 0.18 + lift.b * 0.14 + synopticBias * 0.35);
  let head = heat * (0.156 + 1.424 * max(0.0, rising) + 0.16 * convection + 0.34 * heroSeed);

  let towering =
    (0.29 - 0.094 * heat - 0.185 * convection) * hCol * hCol +
    (0.34 - 0.125 * convection - 0.06 * heroSeed) * hCol * hCol * hCol;
  let lclRoll = (1.0 - smoothstep(0.0, 0.14, hCol)) * (0.14 - 0.06 * deck);
  let shoulder = smoothstep(0.03, 0.24, hCol) * (1.0 - smoothstep(0.25, 0.60, hCol));
  let cap = clamp(2.44 * hCol - 0.51, 0.0, 1.0);
  let calm = 1.0 - smoothstep(0.318, 0.587, cloud);
  let cloudCut = 0.98 * (1.0 - smoothstep(0.0, 0.31, cloud));

  // Bit-exact conservative pre-reject before 3D roll/billow texture fetches:
  // billow in [0,1]^4 contributes strictly <= 0.62 to mass and <= 0.11 to stratus.
  let massBase =
    rising - 0.168 - towering + head * hCol * 0.37 - lclRoll +
    0.433 * (cloud - 0.32) + (0.022 + 0.071 * deck) * (water - 0.5) +
    cap * (0.178 * (convection - 0.46) + 0.107 * (lift.g - 0.41)) * (1.0 - 0.55 * calmSheet) +
    heroSeed * (0.045 + 0.125 * smoothstep(0.18, 0.72, hCol)) -
    (1.0 - heroSeed) * (1.0 - deck) * (0.048 + 0.048 * deepLayerMask) -
    calm * 0.068;
  let stratusBase =
    0.115 - 0.46 * abs(hCol - 0.30) +
    0.34 * (weather - 0.5) +
    0.28 * (lift.b - 0.5) +
    synopticBias * 0.55 +
    deck * (water - 0.5) * 0.136;
  let humilisBand = smoothstep(0.04, 0.15, hCol) * (1.0 - smoothstep(0.18, 0.36, hCol));
  if (humilisBand <= 0.0 || weather <= 0.24 || cloud <= 0.20) {
    let crownU0 = max(0.0, (hCol - 0.54) * (1.0 / 0.46));
    let billowMax = (0.31 + 0.24 * hCol) * (1.0 - 0.68 * calmSheet) + 0.065 * (1.0 - deck);
    let minCrown = max(0.0, crownU0 * (0.84 * crownU0 - 0.365));
    let upperBound = max(massBase + billowMax, stratusBase + 0.10 - 0.305 * (1.0 - deck)) + 0.027 - cloudCut - minCrown;
    if (upperBound <= -0.18) {
      out.mass = upperBound;
      return out;
    }
  }

  let clusterShear = vec3f(
    -130.0 + 95.0 * (cell.b - 0.5),
    12.0 + 18.0 * (heroSeed - 0.3),
    65.0 + 90.0 * (lift.b - 0.5)
  );
  let liftHeight = hCol * hCol * (0.58 + 0.76 * convection);
  var q = advected + clusterShear * liftHeight;
  q += 91.0 * vec3f(lift.g - 0.45, 0.38 * (lift.r - 0.53), 0.52 - lift.g);
  q += vec3f(growth.shift.x, 32.0 * (cell.g - 0.48), growth.shift.y);

  let lodBillow = clamp(log2(max(1.0, footRef)) - 3.420066, 0.0, 5.0);
  if (lcTier == 0u) {
    let roll = lcCloudGrain4(lcBillowUv(q.zxy * 0.71) + vec3f(0.22, 0.61, 0.37), lodBillow);
    q += (roll.gar - vec3f(0.49)) * vec3f(64.0, 41.0, -58.0);
  } else {
    let rollCut = select(24.0, select(20.0, 12.0, lcTier == 3u), lcTier >= 2u);
    if (footRef < rollCut) {
      let rollW = 1.0 - smoothstep(rollCut * 0.62, rollCut, footRef);
      let roll = lcCloudGrain4(lcBillowUv(q.zxy * 0.71) + vec3f(0.22, 0.61, 0.37), lodBillow);
      q += (roll.gar - vec3f(0.49)) * (vec3f(64.0, 41.0, -58.0) * rollW);
    }
  }
  let billow = lcCloudGrain4(lcBillowUv(q), lodBillow);

  var mass =
    massBase +
    (billow.r - 0.46) * ((0.255 + 0.44 * hCol) * (1.0 - 0.72 * calmSheet)) +
    0.185 * (billow.g - 0.5) * (1.0 - 0.74 * calmSheet) +
    0.060 * (billow.a - 0.49) * (1.0 - 0.60 * calmSheet) +
    shoulder * (0.026 + 0.075 * (billow.r - 0.49)) * (1.0 - deck) +
    cap * (0.088 * (billow.b - 0.5)) * (1.0 - 0.55 * calmSheet);

  let stratus = stratusBase + (0.18 - 0.14 * calmSheet) * (billow.r - 0.465);
  mass = lcSmax(mass, stratus - 0.305 * (1.0 - deck), 0.105) - cloudCut;

  if (humilisBand > 0.0) {
    let humilisCell = smoothstep(0.62, 0.88, billow.r * 0.58 + billow.a * 0.42) * smoothstep(0.24, 0.66, weather);
    let humilisW = humilisBand * humilisCell * (1.0 - deck * 0.75) * smoothstep(0.20, 0.44, cloud);
    if (humilisW > 0.02) {
      mass = lcSmax(mass, mix(-0.18, 0.11, humilisW), 0.05);
    }
  }

  // Varied asymmetric upper-crown taper above hCol = 0.54 (breaks smooth round mushroom domes).
  let crownU = clamp((hCol - 0.54) * (1.0 / 0.46), 0.0, 1.0);
  if (crownU > 0.0) {
    let crownRelief = 0.30 * (billow.r - 0.46) + 0.24 * (billow.a - 0.49) + 0.16 * (convection - 0.50);
    let crownCurv = mix(1.28, 0.84, heroSeed * 0.60 + convection * 0.40);
    let crownDrop = crownU * crownU * crownCurv - crownU * crownRelief;
    mass -= max(0.0, crownDrop);
  }

  if (mass <= -0.18) {
    out.mass = mass;
    return out;
  }

  // One lifting surface per advected column — evaluated ONLY for valid cloud-support samples (mass > -0.18)!
  let depth = lc.cloudGeom.y;
  let widthM = min(0.27 * depth, 142.0 + 0.018 * depth);
  let amplitudeM = min(0.115 * depth, 158.0) * (1.0 - 0.84 * overcastW);
  var aboveM = (h - floorH) * depth;
  if (aboveM < widthM + amplitudeM) {
    let xz = advected.xz + growth.shift + (lift.rg - vec2f(0.5)) * 115.0;
    let sheet = vec3f(xz.x, LC_REF_BASE + LC_FIELD_BIAS.y, xz.y);
    let lobeUv = lcBillowUv(sheet);
    var lobe: vec4f;
    if (lcTier == 0u) {
      lobe = lcCloudGrain4(lobeUv, lodBillow);
    } else {
      lobe = lcSampleBaseLobe(lobeUv.xz, lodBillow);
    }
    var budTerm = 0.0;
    if (lcTier == 0u) {
      let curl = sheet.zxy + (lobe.gar - vec3f(0.5)) * 48.0;
      let bud = lcDetailGrain4(curl / 238.0, log2(max(1.0, footRef * (64.0 / 238.0))));
      budTerm = lc.cloudWeather.w * (0.96 * (0.48 - bud.r) + 0.26 * (0.50 - bud.b));
    } else if (lcTier == 1u) {
      if (footRef < 12.0 && lc.cloudWeather.w > 0.001) {
        let budW = 1.0 - smoothstep(12.0 * 0.62, 12.0, footRef);
        let curl = sheet.zxy + (lobe.gar - vec3f(0.5)) * 48.0;
        let bud = lcDetailGrain4(curl / 238.0, log2(max(1.0, footRef * (64.0 / 238.0))));
        budTerm = lc.cloudWeather.w * budW * (0.96 * (0.48 - bud.r) + 0.26 * (0.50 - bud.b));
      }
    }
    let liftDeficit = 0.42 + 0.72 * (0.5 - climate.b) + 0.38 * (0.48 - weather)
                    + 0.80 * (0.47 - lobe.r) + 0.42 * (0.49 - lobe.a)
                    + budTerm;
    aboveM -= amplitudeM * saturate(liftDeficit);
  }
  out.condensation = smoothstep(0.0, widthM, aboveM);
  let base = 0.60 * out.condensation - 0.06;

  out.valid = true;
  out.mass = mass;
  out.base = base;
  out.hCol = hCol;
  out.localTop = localTop;
  out.convection = convection;
  out.heroSeed = heroSeed;
  out.calmSheet = calmSheet;
  out.cloudType = cloudType;
  out.billow = billow;
  out.billowLod = lodBillow;
  out.q = q;
  return out;
}

fn lcMacroDensityOnly(relPos: vec3f, h: f32, footRef: f32) -> f32 {
  return lcMacroDensity(lcEvalMacroField(lcToRefPos(relPos, h), h, footRef));
}

// The body is a filtered liquid-water fraction. Broaden the entrainment zone
// of a sheet at its upper surface independently of the basal lifting profile.
fn lcBody(m: LcMacroField, mass: f32, foot: f32) -> f32 {
  let tower = smoothstep(0.13, 0.58, m.hCol) * (1.0 - m.calmSheet);
  let hard = saturate(0.48 * m.convection + 0.24 * m.heroSeed + 0.16 * m.cloudType
                    + 0.42 * tower - 0.48 * m.calmSheet);
  let deck = lc.organization.w * lc.organization.w * smoothstep(0.32, 0.61, m.hCol);
  let farAaSpread = select(0.0, 0.055 * smoothstep(42.0, 220.0, foot), lcTier > 0u);
  let nearSpreadCoeff = select(0.052, mix(0.026, 0.052, smoothstep(14.0, 32.0, foot)), lcTier > 0u);
  let spread = 0.062 * deck + nearSpreadCoeff * smoothstep(3.0, 42.0, foot) + farAaSpread;
  let body = smoothstep(mix(-0.046, -0.014, hard) - spread,
                        mix(0.225, 0.103, hard) + spread, mass);
  return body * (1.0 - smoothstep(0.88 - 0.13 * deck, 1.0, m.hCol)) * m.condensation;
}

fn lcMacroDensity(m: LcMacroField) -> f32 {
  if (!m.valid) {
    return 0.0;
  }
  return lcBody(m, m.mass, 10.7 * exp2(m.billowLod));
}

// Lean scalar macro density for solar shadow probes in lcRadianceFast (lcTier > 0u).
// Avoids constructing the 17-float LcMacroField struct and skips roll warp + baseLobe/bud fetches.
fn lcSolarMacroDensity(relPos: vec3f, h: f32, footRef: f32) -> f32 {
  let advected = lcToRefPos(relPos, h) + lc.cloudFlow.xyz + LC_FIELD_BIAS;
  let colBase = vec3f(advected.x, LC_REF_BASE + LC_FIELD_BIAS.y, advected.z);
  let log2Foot = log2(max(1.0, footRef));
  let weatherLod = clamp(log2Foot - 6.678072, 0.0, 4.0);
  let climate = textureSampleLevel(lcWeatherMapTex, lcRepeatLinear, lcWeatherUV(colBase), weatherLod);
  let floorH = lcFloorH(climate.b);
  if (h <= floorH || h >= lcRoofH(climate.g)) {
    return 0.0;
  }
  let growth = lcGrowthAt(colBase, climate, footRef);
  let localTop = growth.localTop;
  if (h >= localTop) {
    return 0.0;
  }
  let hCol = h / localTop;
  let lift = growth.lift;
  let cell = growth.cell;
  let convection = growth.convection;
  let synopticBias = growth.synopticBias;
  let cloud = lc.cloudWeather.x;
  let deck = lc.organization.w;
  let overcastW = deck * deck;
  let weather = climate.r;
  let cloudType = climate.g;
  let water = lcRainCell(climate.a);
  let deepLayerMask = smoothstep(1500.0, 2900.0, lc.cloudGeom.y);
  let calmSheet = overcastW * smoothstep(0.22, 0.66,
    0.72 - (cell.b - 0.5) * 0.90 - (cloudType - 0.45) * 0.60 - (convection - 0.45) * 0.45);

  let rising =
    (lift.g - 0.5) * 0.74 +
    (weather - 0.5) * 0.78 +
    0.14 * (lift.r - 0.46) +
    0.32 * (cell.g - 0.493) +
    0.12 * (cell.r - 0.473) +
    0.15 * (cell.b - 0.49) +
    0.10 * (cloudType - 0.5) +
    synopticBias;
  let heat = 1.0 - 0.55 * lc.cloudWeather.z;
  let heroSeed = smoothstep(0.40, 0.84, weather * 0.34 + cell.b * 0.34 + cloudType * 0.18 + lift.b * 0.14 + synopticBias * 0.35);
  let head = heat * (0.156 + 1.424 * max(0.0, rising) + 0.16 * convection + 0.34 * heroSeed);
  let towering =
    (0.29 - 0.094 * heat - 0.185 * convection) * hCol * hCol +
    (0.34 - 0.125 * convection - 0.06 * heroSeed) * hCol * hCol * hCol;
  let lclRoll = (1.0 - smoothstep(0.0, 0.14, hCol)) * (0.14 - 0.06 * deck);
  let shoulder = smoothstep(0.03, 0.24, hCol) * (1.0 - smoothstep(0.25, 0.60, hCol));
  let cap = clamp(2.44 * hCol - 0.51, 0.0, 1.0);
  let calm = 1.0 - smoothstep(0.318, 0.587, cloud);
  let cloudCut = 0.98 * (1.0 - smoothstep(0.0, 0.31, cloud));

  let massBase =
    rising - 0.168 - towering + head * hCol * 0.37 - lclRoll +
    0.433 * (cloud - 0.32) + (0.022 + 0.071 * deck) * (water - 0.5) +
    cap * (0.178 * (convection - 0.46) + 0.107 * (lift.g - 0.41)) * (1.0 - 0.55 * calmSheet) +
    heroSeed * (0.045 + 0.125 * smoothstep(0.18, 0.72, hCol)) -
    (1.0 - heroSeed) * (1.0 - deck) * (0.048 + 0.048 * deepLayerMask) -
    calm * 0.068;
  let stratusBase =
    0.115 - 0.46 * abs(hCol - 0.30) +
    0.34 * (weather - 0.5) +
    0.28 * (lift.b - 0.5) +
    synopticBias * 0.55 +
    deck * (water - 0.5) * 0.136;
  let humilisBand = smoothstep(0.04, 0.15, hCol) * (1.0 - smoothstep(0.18, 0.36, hCol));
  if (humilisBand <= 0.0 || weather <= 0.24 || cloud <= 0.20) {
    let crownU0 = max(0.0, (hCol - 0.54) * (1.0 / 0.46));
    let billowMax = (0.31 + 0.24 * hCol) * (1.0 - 0.68 * calmSheet) + 0.065 * (1.0 - deck);
    let minCrown = max(0.0, crownU0 * (0.84 * crownU0 - 0.365));
    if (max(massBase + billowMax, stratusBase + 0.10 - 0.305 * (1.0 - deck)) + 0.027 - cloudCut - minCrown <= -0.18) {
      return 0.0;
    }
  }

  let clusterShear = vec3f(
    -130.0 + 95.0 * (cell.b - 0.5),
    12.0 + 18.0 * (heroSeed - 0.3),
    65.0 + 90.0 * (lift.b - 0.5)
  );
  let liftHeight = hCol * hCol * (0.58 + 0.76 * convection);
  var q = advected + clusterShear * liftHeight;
  q += 91.0 * vec3f(lift.g - 0.45, 0.38 * (lift.r - 0.53), 0.52 - lift.g);
  q += vec3f(growth.shift.x, 32.0 * (cell.g - 0.48), growth.shift.y);

  let lodBillow = clamp(log2Foot - 3.420066, 0.0, 5.0);
  let billow = lcCloudGrain4(lcBillowUv(q), lodBillow);

  var mass =
    massBase +
    (billow.r - 0.46) * ((0.255 + 0.44 * hCol) * (1.0 - 0.72 * calmSheet)) +
    0.185 * (billow.g - 0.5) * (1.0 - 0.74 * calmSheet) +
    0.060 * (billow.a - 0.49) * (1.0 - 0.60 * calmSheet) +
    shoulder * (0.026 + 0.075 * (billow.r - 0.49)) * (1.0 - deck) +
    cap * (0.088 * (billow.b - 0.5)) * (1.0 - 0.55 * calmSheet);

  let stratus = stratusBase + (0.18 - 0.14 * calmSheet) * (billow.r - 0.465);
  mass = lcSmax(mass, stratus - 0.305 * (1.0 - deck), 0.105) - cloudCut;

  if (humilisBand > 0.0) {
    let humilisCell = smoothstep(0.62, 0.88, billow.r * 0.58 + billow.a * 0.42) * smoothstep(0.24, 0.66, weather);
    let humilisW = humilisBand * humilisCell * (1.0 - deck * 0.75) * smoothstep(0.20, 0.44, cloud);
    if (humilisW > 0.02) {
      mass = lcSmax(mass, mix(-0.18, 0.11, humilisW), 0.05);
    }
  }

  let crownU = clamp((hCol - 0.54) * (1.0 / 0.46), 0.0, 1.0);
  if (crownU > 0.0) {
    let crownRelief = 0.30 * (billow.r - 0.46) + 0.24 * (billow.a - 0.49) + 0.16 * (convection - 0.50);
    let crownCurv = mix(1.28, 0.84, heroSeed * 0.60 + convection * 0.40);
    mass -= max(0.0, crownU * crownU * crownCurv - crownU * crownRelief);
  }
  if (mass <= -0.18) {
    return 0.0;
  }

  let depth = lc.cloudGeom.y;
  let widthM = min(0.27 * depth, 142.0 + 0.018 * depth);
  let amplitudeM = min(0.115 * depth, 158.0) * (1.0 - 0.84 * overcastW);
  var aboveM = (h - floorH) * depth;
  if (aboveM < widthM + amplitudeM) {
    let liftDeficit = 0.42 + 0.72 * (0.5 - climate.b) + 0.38 * (0.48 - weather);
    aboveM -= amplitudeM * saturate(liftDeficit);
  }
  let condensation = smoothstep(0.0, widthM, aboveM);

  let tower = smoothstep(0.13, 0.58, hCol) * (1.0 - calmSheet);
  let hard = saturate(0.48 * convection + 0.24 * heroSeed + 0.16 * cloudType
                    + 0.42 * tower - 0.48 * calmSheet);
  let deckTop = overcastW * smoothstep(0.32, 0.61, hCol);
  let foot = 10.7 * exp2(lodBillow);
  let spread = 0.062 * deckTop + 0.052 * smoothstep(3.0, 42.0, foot) + 0.055 * smoothstep(42.0, 220.0, foot);
  let body = smoothstep(mix(-0.046, -0.014, hard) - spread,
                        mix(0.225, 0.103, hard) + spread, mass);
  return body * (1.0 - smoothstep(0.88 - 0.13 * deckTop, 1.0, hCol)) * condensation;
}
