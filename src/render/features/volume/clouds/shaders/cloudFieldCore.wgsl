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
  let rainDens = select(1.0, 1.0 + 1.05 * lc.cloudWeather.y, lcTier > 0u);
  let rawDepthRatio = clamp(lc.cloudGeom.y / LC_REF_DEPTH, 0.5, 3.1);
  // Gently sub-linear depth normalization on High/Ultra (`pow(r, 0.89)`) adds ~12% crisper liquid-droplet
  // skin on thick 1.2-1.5 km cumulus banks without over-darkening overcast decks (Reference stays bit-exact).
  let depthScale = select(rawDepthRatio, pow(rawDepthRatio, 0.89), lcTier > 0u);
  return (0.045 * (1.0 + 0.21 * wetCover) * rainDens * lc.cloudGeom.w) / depthScale;
}

// Unified lifting condensation surface parameters shared by main density (`lcLayerAt`) and solar shadow
// probes (`lcSolarMacroDensity`) so visible near-base cloud lobes align 1:1 with self-shadowing!
fn lcBaseCondensationParams(depth: f32, overcastW: f32, rainStormW: f32) -> vec2f {
  let widthM = select(
    min(0.21 * depth, 104.0 + 0.015 * depth),
    min(0.155 * depth, 70.0 + 0.008 * depth),
    lcTier > 0u
  );
  let baseWaveScale = select(
    1.0 - 0.84 * overcastW,
    mix(1.0 - 0.64 * overcastW, 1.65, rainStormW),
    lcTier > 0u
  );
  let amplitudeM = min(
    select(0.115, mix(0.124, 0.175, rainStormW), lcTier > 0u) * depth,
    select(158.0, mix(166.0, 248.0, rainStormW), lcTier > 0u)
  ) * baseWaveScale;
  return vec2f(widthM, amplitudeM);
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
fn lcSuperFarPitch() -> f32 { return 260000.0 / lcGridSize; }

const LC_MACRO_GRID_SIZE: f32 = 256.0;
const LC_MACRO_SLICE_COUNT: i32 = 32;
fn lcMacroNearPitch() -> f32 { return 20480.0 / LC_MACRO_GRID_SIZE; }
fn lcMacroMidPitch() -> f32 { return 73728.0 / LC_MACRO_GRID_SIZE; }

fn lcMacroGridOrigin(pitch: f32) -> vec2f {
  let anchor = (lc.cloudAnchor.xy + lc.cloudFlow.xz) * lc.cloudGeom.z;
  return vec2f(0.5 * (LC_MACRO_GRID_SIZE - 1.0)) + fract(anchor / pitch + vec2f(0.5));
}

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
  let rainAl = select(0.978, 0.58, lcTier > 0u);
  return mix(0.995, rainAl, lc.cloudWeather.y);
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

fn lcEvalMacroFieldMarch(
  pRef: vec3f,
  h: f32,
  footRef: f32,
  massCutoff: f32,
  needCondensation: bool
) -> LcMacroField {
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
  return lcLayerAtEx(advected, h, footRef, climate, lcGrowthAt(colBase, climate, footRef), massCutoff, needCondensation);
}

fn lcEvalMacroField(pRef: vec3f, h: f32, footRef: f32) -> LcMacroField {
  return lcEvalMacroFieldMarch(pRef, h, footRef, -0.18, true);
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
  let sparseClusterMask = (1.0 - smoothstep(0.48, 0.62, lc.cloudWeather.x)) * (1.0 - 0.65 * overcastW);
  let fairMinTop = mix(mix(0.54, 0.28, deepLayerMask), mix(0.34, 0.24, deepLayerMask), sparseClusterMask);
  let minTop = select(mix(0.56, 0.28, deepLayerMask), fairMinTop, lcTier > 0u);
  let fairGrowthPow = mix(1.0 + 0.42 * deepLayerMask, 1.26 + 0.26 * deepLayerMask, sparseClusterMask);
  let growthPow = select(1.0 + 0.42 * deepLayerMask, fairGrowthPow, lcTier > 0u);
  let growth = select(towerMix, pow(max(1e-5, towerMix), growthPow), lcTier > 0u || deepLayerMask > 0.0);
  let tower = mix(minTop, 0.99, growth) + (lc.organization.z - 0.55) * (growth - 0.32) * 0.42;
  // Pure world-space multi-scale synoptic cluster congregation (camera-position-independent, zero extra
  // texture fetches): strong height/cluster diversity on fair/sparse skies (`cov <= 0.48`) while preserving
  // dense cloud-bank sea billows and valley clearance (`04_cloud_top`, `26_near`).
  var clusterBias = 0.0;
  var clusterTopMul = 1.0;
  if (lcTier > 0u) {
    let clWave = 0.5 + 0.28 * sin(colBase.x * 0.00023 + colBase.z * 0.00017 - 0.35)
                     + 0.22 * sin(colBase.x * 0.00015 - colBase.z * 0.00029 + 0.25);
    let sizeWave = 0.5 + 0.30 * sin(colBase.x * 0.00051 - colBase.z * 0.00037 + 1.4)
                       + 0.20 * cos(colBase.x * 0.00033 + colBase.z * 0.00061 - 0.9);
    let turretWave = 0.5 + 0.32 * sin(colBase.x * 0.00083 + colBase.z * 0.00047 + 0.8)
                         + 0.18 * cos(colBase.x * 0.00041 - colBase.z * 0.00091 - 1.2);
    let cluster = clamp(clWave * 0.52 + weather * 0.30 + sizeWave * 0.18, 0.0, 1.0);
    let topVar = clamp(cluster * 0.55 + turretWave * 0.30 + cell.b * 0.15, 0.0, 1.0);
    let clusterAmp = mix(0.028, 0.115, sparseClusterMask) * (1.0 - 0.55 * overcastW);
    clusterBias = mix(-clusterAmp, clusterAmp, smoothstep(0.14, 0.86, cluster));
    clusterTopMul = mix(
      mix(0.72, 0.56, sparseClusterMask),
      mix(1.12, 1.20, sparseClusterMask),
      smoothstep(0.12, 0.88, topVar)
    );
  }
  let localTop = min(roofH, mix(tower * clusterTopMul, 0.68 + 0.16 * growth, overcastW));

  var synopticBias = clusterBias;
  if (lc.organization.x > 0.0001) {
    let normal = vec2f(sin(lc.organization.y), cos(lc.organization.y));
    let phase = dot(colBase.xz, normal) / 26000.0 + 0.20 + (lift.b - 0.5) * 0.24 + (cloudType - 0.5) * 0.14;
    let band = 0.5 + 0.5 * sin(phase * 6.2831853);
    synopticBias += mix(-0.38, 0.23, smoothstep(0.26, 0.72, band)) * lc.organization.x;
  }
  return LcGrowth(lift, cell, macroWave * 0.25 + regimeShift * 0.15, convection, localTop, synopticBias);
}

fn lcLayerAt(advected: vec3f, h: f32, footRef: f32, climate: vec4f, growth: LcGrowth) -> LcMacroField {
  return lcLayerAtEx(advected, h, footRef, climate, growth, -0.18, true);
}

fn lcLayerAtEx(
  advected: vec3f,
  h: f32,
  footRef: f32,
  climate: vec4f,
  growth: LcGrowth,
  massCutoff: f32,
  needCondensation: bool
) -> LcMacroField {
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
  let calmSheetRaw = overcastW * smoothstep(0.22, 0.66,
    0.72 - (cell.b - 0.5) * 0.90 - (cloudType - 0.45) * 0.60 - (convection - 0.45) * 0.45);
  // Preserve dramatic 3D mammatus/undulatus/scud relief inside heavy overcast & rainstorm ceilings.
  let rainStormW = smoothstep(0.05, 0.45, lc.cloudWeather.y);
  let calmSheet = select(calmSheetRaw, calmSheetRaw * mix(0.42, 0.14, rainStormW), lcTier > 0u);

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
  // On High/Ultra, avoid pinching the cloud base narrower than the upper cap ("mushroom stem" silhouette
  // visible in 26_near_cloud): keep a broad, grounded cumulus condensation base tapering upward into domes.
  let lclRoll = (1.0 - smoothstep(0.0, 0.14, hCol)) * select(0.14 - 0.06 * deck, 0.042 - 0.02 * deck, lcTier > 0u);
  let cumulusBaseSpread = select(
    0.0,
    (1.0 - smoothstep(0.06, 0.38, hCol)) * 0.072 * smoothstep(0.22, 0.62, weather) * (1.0 - overcastW),
    lcTier > 0u
  );
  let headCapScale = select(0.37, mix(0.37, 0.27, smoothstep(0.22, 0.65, hCol)), lcTier > 0u);
  let shoulder = smoothstep(0.03, 0.24, hCol) * (1.0 - smoothstep(0.25, 0.60, hCol));
  let cap = clamp(2.44 * hCol - 0.51, 0.0, 1.0);
  let calm = 1.0 - smoothstep(0.318, 0.587, cloud);
  let cloudCut = 0.98 * (1.0 - smoothstep(0.0, 0.31, cloud));

  // Bit-exact conservative pre-reject before 3D roll/billow texture fetches:
  // billow in [0,1]^4 contributes strictly <= 0.62 to mass and <= 0.11 to stratus.
  let massBase =
    rising - 0.168 - towering + head * hCol * headCapScale - lclRoll + cumulusBaseSpread +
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
  let humilisBand = smoothstep(0.01, 0.10, hCol) * (1.0 - smoothstep(0.30, 0.64, hCol));
  if (humilisBand <= 0.0 || weather <= 0.24 || cloud <= 0.20) {
    let crownStart0 = select(0.54, 0.55, lcTier > 0u);
    let crownU0 = max(0.0, (hCol - crownStart0) / max(0.01, 1.0 - crownStart0));
    let billowMax = (0.31 + 0.24 * hCol) * (1.0 - 0.68 * calmSheet) + 0.065 * (1.0 - deck);
    let minCrown = select(
      max(0.0, crownU0 * (0.84 * crownU0 - 0.365)),
      max(0.0, crownU0 * (0.92 * crownU0 - 0.54)),
      lcTier > 0u
    );
    let upperBound = max(massBase + billowMax, stratusBase + 0.10 - 0.305 * (1.0 - deck)) + 0.027 - cloudCut - minCrown;
    if (upperBound <= massCutoff) {
      out.mass = upperBound;
      return out;
    }
  }

  let clusterShear = vec3f(
    -130.0 + 95.0 * (cell.b - 0.5),
    12.0 + 18.0 * (heroSeed - 0.3),
    65.0 + 90.0 * (lift.b - 0.5)
  );
  let liftHeight = hCol * hCol * (0.58 + 0.76 * convection) * select(1.0, 0.48, lcTier > 0u);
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

  // Heavy overcast & rainstorm ceiling undulatus/mammatus/scud waves break uniform flat storm bottoms
  // into rolling dark storm swells & lighter translucent cloud-shelf pockets without punching clear holes.
  if (lcTier > 0u && (overcastW > 0.15 || rainStormW > 0.02)) {
    let baseStormZone = 1.0 - smoothstep(0.16, 0.68, hCol);
    let stormWaveW = max(overcastW * 0.62, rainStormW * 1.05) * baseStormZone;
    let mammatusPocket = smoothstep(0.52, 0.90, billow.b) * 0.18;
    let scudMod = (billow.r - 0.45) * 0.72 + (billow.g - 0.49) * 0.48 + (billow.a - 0.49) * 0.30 + (water - 0.46) * 0.26 - mammatusPocket;
    mass += stormWaveW * scudMod;
    let stormDeckSeal = rainStormW * smoothstep(0.64, 0.86, cloud)
                      * smoothstep(0.08, 0.30, hCol) * (1.0 - smoothstep(0.72, 0.96, hCol));
    if (stormDeckSeal > 0.01) {
      let sealFloor = mix(-0.04, 0.06 + 0.14 * billow.r, stormDeckSeal);
      mass = lcSmax(mass, sealFloor, 0.08);
    }
  }

  if (humilisBand > 0.0) {
    // Multi-turret fair-weather cumulus puff profile with wind-sheared asymmetry & per-cell horizontal
    // elongation (`28..31` sunny puffs vary in aspect ratio, stepped secondary shoulders, and core gradient).
    let humilisBase = select(0.01, 0.008 + 0.095 * cell.r + 0.060 * lift.b, lcTier > 0u);
    let turretTop = max(humilisBase + 0.16, 0.22 + 0.28 * billow.r + 0.18 * billow.g + 0.12 * cell.b);
    let turretVert = smoothstep(humilisBase, humilisBase + 0.09, hCol) * (1.0 - smoothstep(turretTop * 0.52, turretTop, hCol));
    let anisoRidge = (billow.g - billow.a) * (0.24 * (cell.g - 0.50) + 0.16 * hCol);
    let lobeCluster = billow.r * 0.38 + billow.g * 0.34 + billow.a * 0.28 + anisoRidge - 0.22 * abs(billow.b - 0.51);
    let humilisSupport = select(1.0, smoothstep(-0.34, -0.14, rising + 0.433 * (cloud - 0.32)), lcTier > 0u);
    let humilisCell = smoothstep(0.57, 0.85, lobeCluster) * smoothstep(0.24, 0.66, weather) * humilisSupport;
    let humilisW = turretVert * humilisCell * (1.0 - deck * 0.78) * smoothstep(0.20, 0.44, cloud);
    if (humilisW > 0.02) {
      let flankScallop = 0.068 * (billow.g - 0.48) + 0.050 * (billow.a - 0.49) - 0.036 * abs(billow.b - 0.50);
      let hwClamped = clamp(humilisW, 0.0, 1.0);
      let coreGrad = hwClamped * (0.78 + 0.22 * hwClamped);
      mass = lcSmax(mass, mix(-0.18, 0.125, coreGrad) + flankScallop * turretVert, 0.034);
    }
  }

  // Varied asymmetric upper-crown taper (breaks uniform flat-bottomed rounded cushions while guaranteeing
  // smooth dome closure before `hCol = 1.0` without tabletop clipping on tall cloud-bank crests).
  let crownStart = select(0.54, mix(0.42, 0.54, heroSeed * 0.55 + cell.b * 0.45), lcTier > 0u);
  let crownU = clamp((hCol - crownStart) / max(0.01, 1.0 - crownStart), 0.0, 1.0);
  if (crownU > 0.0) {
    let crownRelief = min(
      0.34,
      0.30 * (billow.r - 0.46) + 0.24 * (billow.a - 0.49) + 0.16 * (convection - 0.50)
    );
    let crownCurv = select(
      mix(1.28, 0.84, heroSeed * 0.60 + convection * 0.40),
      mix(1.48, 0.94, heroSeed * 0.60 + convection * 0.40),
      lcTier > 0u
    );
    let crownDrop = crownU * crownU * crownCurv - crownU * crownRelief;
    mass -= max(0.0, crownDrop);
  }

  if (mass <= massCutoff) {
    out.mass = mass;
    return out;
  }
  if (!needCondensation) {
    out.valid = true;
    out.mass = mass;
    return out;
  }

  // One lifting surface per advected column — evaluated ONLY for valid cloud-support samples (mass > -0.18)!
  let depth = lc.cloudGeom.y;
  let baseParams = lcBaseCondensationParams(depth, overcastW, rainStormW);
  let widthM = baseParams.x;
  let amplitudeM = baseParams.y;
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
      if (footRef < 8.8 && lc.cloudWeather.w > 0.001) {
        let budW = 1.0 - smoothstep(5.0, 8.8, footRef);
        let curl = sheet.zxy + (lobe.gar - vec3f(0.5)) * 48.0;
        let bud = lcDetailGrain4(curl / 238.0, log2(max(1.0, footRef * (64.0 / 238.0))));
        // Forbid upward LCL pinhole spikes (`<= 0.005`) while keeping gentle close basal scud (`>= -0.12`).
        budTerm = clamp(lc.cloudWeather.w * budW * (0.46 * (0.48 - bud.r) + 0.15 * (0.50 - bud.b)), -0.12, 0.005);
      }
    } else if (lcTier == 2u) {
      // Zero-extra-fetch High-tier 2D-only condensation-edge sculpting from already-sampled `lobe.gba`:
      // strictly height-independent (`d(aboveM)/dh = depth > 0`) so oblique upward rays never slice
      // the cloud base into non-monotonic horizontal zebra stripes or detached floating gap dots!
      let baseW = 1.0 - smoothstep(14.0, 48.0, footRef);
      let baseAct = max(lc.cloudWeather.w * (1.0 - 0.32 * overcastW), rainStormW * 0.92);
      let ridgePocket = abs(lobe.a - 0.50) * 0.24;
      budTerm = baseAct * baseW * (0.42 * (0.50 - lobe.b) + 0.34 * (0.50 - lobe.g) - ridgePocket);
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
  let tower = smoothstep(select(0.13, 0.06, lcTier > 0u), select(0.58, 0.46, lcTier > 0u), m.hCol) * (1.0 - m.calmSheet);
  let rainSharp = select(0.0, smoothstep(0.05, 0.42, lc.cloudWeather.y), lcTier > 0u);
  let hard = max(
    saturate(0.48 * m.convection + 0.24 * m.heroSeed + 0.16 * m.cloudType
             + 0.42 * tower - 0.48 * m.calmSheet),
    0.44 * rainSharp
  );
  let deck = lc.organization.w * lc.organization.w * smoothstep(0.32, 0.61, m.hCol);
  // Foreshortened horizon vertical footprint anti-aliasing (`foot > 26 m` -> 22..140 km): prevents <100 m
  // thin horizontal cloud shelves from popping across 110..220 m single-pixel vertical rows during pitch/yaw pans.
  let farAaSpread = select(0.0, 0.092 * smoothstep(26.0, 145.0, foot), lcTier > 0u);
  // Soft close-range (< 900 m, `foot < 4.2 m`) entrainment zone prevents close in-cloud walls (`13b`, Act 5)
  // and sub-base overhangs (`26_near`, Act 2) from hardening into opaque 2-px plaster silhouettes while
  // preserving full `nearFirm = 1.0` cauliflower crispness on 1.2..6 km cumulus towers (`28..31_sunny`).
  let nearWispSpread = select(0.0, 0.042 * (1.0 - smoothstep(0.5, 4.2, foot)), lcTier > 0u);
  let basalMistSpread = select(
    0.0,
    0.056 * (1.0 - smoothstep(0.12, 0.76, m.condensation)) * (1.0 - smoothstep(1.2, 6.8, foot)),
    lcTier > 0u
  );
  // Gentle translucent vapor fringe on fair-weather cumulus outer perimeters (`28_sunny`, `31_sunny`)
  // prevents isolated detached white cutout crumbs while keeping dense cauliflower domes crisp.
  let fairEdgeMist = select(
    0.0,
    0.009 * (1.0 - smoothstep(0.32, 0.58, lc.cloudWeather.x)) * (1.0 - smoothstep(-0.02, 0.06, mass)) * (1.0 - smoothstep(4.0, 22.0, foot)),
    lcTier > 0u
  );
  let nearSpreadCoeff = select(0.052, mix(0.016, 0.044, smoothstep(14.0, 34.0, foot)), lcTier > 0u);
  let spread = (0.062 * deck + nearWispSpread + basalMistSpread + fairEdgeMist + nearSpreadCoeff * smoothstep(3.0, 42.0, foot) + farAaSpread) * (1.0 - 0.44 * rainSharp);
  let nearFirm = select(0.0, smoothstep(1.4, 4.5, foot) * (1.0 - smoothstep(5.5, 17.0, foot)), lcTier > 0u);
  let hiLo = mix(0.225, 0.195, nearFirm);
  let hiHi = mix(0.103, 0.090, nearFirm);
  let body = smoothstep(mix(-0.046, -0.014, hard) - spread,
                        mix(hiLo, hiHi, hard) + spread, mass);
  let softOnset = select(1.0, smoothstep(0.0, 0.22, body), lcTier > 0u);
  return body * softOnset * (1.0 - smoothstep(0.88 - 0.13 * deck, 1.0, m.hCol)) * m.condensation;
}

// Smooth unclamped 4-channel signed macro field evaluator for the 256x256x64 3D field cache:
//   .r = signed macroMass (C0 continuous across floor/top without hard step cliffs),
//   .g = basal condensation in [0, 1] (base = 0.60 * g - 0.06),
//   .b = hCol = h / localTop in [0, 1.6] (linear in h),
//   .a = thermoProfile = hardBase - 0.60 * calmSheet (linearly interpolable).
fn lcEvalMacroVoxelBake(
  colBase: vec3f,
  h: f32,
  footRef: f32,
  climate: vec4f,
  growth: LcGrowth
) -> vec4f {
  let floorH = lcFloorH(climate.b);
  let roofH = lcRoofH(climate.g);
  let localTop = max(0.08, min(roofH, growth.localTop));
  let hCol = clamp(h / localTop, 0.0, 1.6);
  let deck = lc.organization.w;
  let overcastW = deck * deck;
  let rainStormW = smoothstep(0.05, 0.45, lc.cloudWeather.y);
  let calmSheetRaw = overcastW * smoothstep(0.22, 0.66,
    0.72 - (growth.cell.b - 0.5) * 0.90 - (climate.g - 0.45) * 0.60 - (growth.convection - 0.45) * 0.45);
  let calmSheet = calmSheetRaw * mix(0.42, 0.14, rainStormW);
  let rising =
    (growth.lift.g - 0.5) * 0.74 +
    (climate.r - 0.5) * 0.78 +
    0.14 * (growth.lift.r - 0.46) +
    0.32 * (growth.cell.g - 0.493) +
    0.12 * (growth.cell.r - 0.473) +
    0.15 * (growth.cell.b - 0.49) +
    0.10 * (climate.g - 0.5) +
    growth.synopticBias;
  let heroSeed = smoothstep(0.40, 0.84, climate.r * 0.34 + growth.cell.b * 0.34 + climate.g * 0.18 + growth.lift.b * 0.14 + growth.synopticBias * 0.35);
  let hardBase = clamp(0.48 * growth.convection + 0.24 * heroSeed + 0.16 * climate.g, 0.0, 1.0);
  let thermoProfile = hardBase - 0.60 * calmSheet;

  if (h <= floorH - 0.045 || h >= localTop + 0.065) {
    let outDist = max(floorH - h, h - localTop);
    return vec4f(clamp(-0.20 - 1.8 * outDist, -1.2, -0.20), 0.0, hCol, thermoProfile);
  }

  let hc = min(hCol, 1.0);
  let lift = growth.lift;
  let cell = growth.cell;
  let convection = growth.convection;
  let synopticBias = growth.synopticBias;
  let cloud = lc.cloudWeather.x;
  let snowfall = lc.cloudWeather.z;
  let weather = climate.r;
  let cloudType = climate.g;
  let water = lcRainCell(climate.a);
  let deepLayerMask = smoothstep(1500.0, 2900.0, lc.cloudGeom.y);
  let heat = 1.0 - 0.55 * snowfall;
  let head = heat * (0.156 + 1.424 * max(0.0, rising) + 0.16 * convection + 0.34 * heroSeed);
  let towering =
    (0.29 - 0.094 * heat - 0.185 * convection) * hc * hc +
    (0.34 - 0.125 * convection - 0.06 * heroSeed) * hc * hc * hc;
  let lclRoll = (1.0 - smoothstep(0.0, 0.14, hc)) * (0.042 - 0.02 * deck);
  let cumulusBaseSpread = (1.0 - smoothstep(0.06, 0.38, hc)) * 0.072 * smoothstep(0.22, 0.62, weather) * (1.0 - overcastW);
  let headCapScale = mix(0.37, 0.27, smoothstep(0.22, 0.65, hc));
  let shoulder = smoothstep(0.03, 0.24, hc) * (1.0 - smoothstep(0.25, 0.60, hc));
  let cap = clamp(2.44 * hc - 0.51, 0.0, 1.0);
  let calm = 1.0 - smoothstep(0.318, 0.587, cloud);
  let cloudCut = 0.98 * (1.0 - smoothstep(0.0, 0.31, cloud));

  let massBase =
    rising - 0.168 - towering + head * hc * headCapScale - lclRoll + cumulusBaseSpread +
    0.433 * (cloud - 0.32) + (0.022 + 0.071 * deck) * (water - 0.5) +
    cap * (0.178 * (convection - 0.46) + 0.107 * (lift.g - 0.41)) * (1.0 - 0.55 * calmSheet) +
    heroSeed * (0.045 + 0.125 * smoothstep(0.18, 0.72, hc)) -
    (1.0 - heroSeed) * (1.0 - deck) * (0.048 + 0.048 * deepLayerMask) -
    calm * 0.068;
  let stratusBase =
    0.115 - 0.46 * abs(hc - 0.30) +
    0.34 * (weather - 0.5) +
    0.28 * (lift.b - 0.5) +
    synopticBias * 0.55 +
    deck * (water - 0.5) * 0.136;
  let humilisBand = smoothstep(0.01, 0.10, hc) * (1.0 - smoothstep(0.30, 0.64, hc));
  if (humilisBand <= 0.0 || weather <= 0.24 || cloud <= 0.20) {
    let crownU0 = max(0.0, (hc - 0.55) * (1.0 / 0.45));
    let billowMax = (0.31 + 0.24 * hc) * (1.0 - 0.68 * calmSheet) + 0.065 * (1.0 - deck);
    let minCrown = max(0.0, crownU0 * (0.92 * crownU0 - 0.54));
    let stormWaveMax = select(0.0, max(overcastW * 0.62, rainStormW * 1.05) * (1.0 - smoothstep(0.16, 0.68, hc)) * 0.96, overcastW > 0.15 || rainStormW > 0.02);
    let upperBound = max(massBase + billowMax, stratusBase + 0.10 - 0.305 * (1.0 - deck)) + 0.027 + stormWaveMax - cloudCut - minCrown;
    if (upperBound <= -0.24) {
      return vec4f(clamp(upperBound, -1.2, -0.24), 0.0, hCol, thermoProfile);
    }
  }

  let advected = vec3f(colBase.x, LC_REF_BASE + LC_FIELD_BIAS.y + h * lc.cloudGeom.y / lc.cloudGeom.z, colBase.z);
  let clusterShear = vec3f(
    -130.0 + 95.0 * (cell.b - 0.5),
    12.0 + 18.0 * (heroSeed - 0.3),
    65.0 + 90.0 * (lift.b - 0.5)
  );
  let liftHeight = hc * hc * (0.58 + 0.76 * convection) * 0.48;
  var q = advected + clusterShear * liftHeight;
  q += 91.0 * vec3f(lift.g - 0.45, 0.38 * (lift.r - 0.53), 0.52 - lift.g);
  q += vec3f(growth.shift.x, 32.0 * (cell.g - 0.48), growth.shift.y);

  let lodBillow = clamp(log2(max(1.0, footRef)) - 3.420066, 0.0, 5.0);
  if (footRef < 24.0) {
    let rollW = 1.0 - smoothstep(24.0 * 0.62, 24.0, footRef);
    let roll = lcCloudGrain4(lcBillowUv(q.zxy * 0.71) + vec3f(0.22, 0.61, 0.37), lodBillow);
    q += (roll.gar - vec3f(0.49)) * (vec3f(64.0, 41.0, -58.0) * rollW);
  }
  let billow = lcCloudGrain4(lcBillowUv(q), lodBillow);

  var mass =
    massBase +
    (billow.r - 0.46) * ((0.255 + 0.44 * hc) * (1.0 - 0.72 * calmSheet)) +
    0.185 * (billow.g - 0.5) * (1.0 - 0.74 * calmSheet) +
    0.060 * (billow.a - 0.49) * (1.0 - 0.60 * calmSheet) +
    shoulder * (0.026 + 0.075 * (billow.r - 0.49)) * (1.0 - deck) +
    cap * (0.088 * (billow.b - 0.5)) * (1.0 - 0.55 * calmSheet);
  let stratus = stratusBase + (0.18 - 0.14 * calmSheet) * (billow.r - 0.465);
  mass = lcSmax(mass, stratus - 0.305 * (1.0 - deck), 0.105) - cloudCut;

  if (overcastW > 0.15 || rainStormW > 0.02) {
    let baseStormZone = 1.0 - smoothstep(0.16, 0.68, hc);
    let stormWaveW = max(overcastW * 0.62, rainStormW * 1.05) * baseStormZone;
    let mammatusPocket = smoothstep(0.52, 0.90, billow.b) * 0.18;
    let scudMod = (billow.r - 0.45) * 0.72 + (billow.g - 0.49) * 0.48 + (billow.a - 0.49) * 0.30 + (water - 0.46) * 0.26 - mammatusPocket;
    mass += stormWaveW * scudMod;
    let stormDeckSeal = rainStormW * smoothstep(0.64, 0.86, cloud)
                      * smoothstep(0.08, 0.30, hc) * (1.0 - smoothstep(0.72, 0.96, hc));
    if (stormDeckSeal > 0.01) {
      let sealFloor = mix(-0.04, 0.06 + 0.14 * billow.r, stormDeckSeal);
      mass = lcSmax(mass, sealFloor, 0.08);
    }
  }

  if (humilisBand > 0.0) {
    let humilisBase = 0.008 + 0.095 * cell.r + 0.060 * lift.b;
    let turretTop = max(humilisBase + 0.16, 0.22 + 0.28 * billow.r + 0.18 * billow.g + 0.12 * cell.b);
    let turretVert = smoothstep(humilisBase, humilisBase + 0.09, hc) * (1.0 - smoothstep(turretTop * 0.52, turretTop, hc));
    let anisoRidge = (billow.g - billow.a) * (0.24 * (cell.g - 0.50) + 0.16 * hc);
    let lobeCluster = billow.r * 0.38 + billow.g * 0.34 + billow.a * 0.28 + anisoRidge - 0.22 * abs(billow.b - 0.51);
    let humilisSupport = smoothstep(-0.34, -0.14, rising + 0.433 * (cloud - 0.32));
    let humilisCell = smoothstep(0.57, 0.85, lobeCluster) * smoothstep(0.24, 0.66, weather) * humilisSupport;
    let humilisW = turretVert * humilisCell * (1.0 - deck * 0.78) * smoothstep(0.20, 0.44, cloud);
    if (humilisW > 0.02) {
      let flankScallop = 0.068 * (billow.g - 0.48) + 0.050 * (billow.a - 0.49) - 0.036 * abs(billow.b - 0.50);
      let hwClamped = clamp(humilisW, 0.0, 1.0);
      let coreGrad = hwClamped * (0.78 + 0.22 * hwClamped);
      mass = lcSmax(mass, mix(-0.18, 0.125, coreGrad) + flankScallop * turretVert, 0.034);
    }
  }

  let crownStart = mix(0.42, 0.54, heroSeed * 0.55 + cell.b * 0.45);
  let crownU = clamp((hc - crownStart) / max(0.01, 1.0 - crownStart), 0.0, 1.0);
  if (crownU > 0.0) {
    let crownRelief = min(
      0.34,
      0.30 * (billow.r - 0.46) + 0.24 * (billow.a - 0.49) + 0.16 * (convection - 0.50)
    );
    let crownCurv = mix(1.48, 0.94, heroSeed * 0.60 + convection * 0.40);
    mass -= max(0.0, crownU * crownU * crownCurv - crownU * crownRelief);
  }
  // Continuous C1 negative falloff above localTop and below floorH prevents step cliffs under trilinear interpolation.
  if (hCol > 1.0) {
    mass -= (hCol - 1.0) * 1.45;
  }
  if (h < floorH) {
    mass -= (floorH - h) * 1.65;
  }

  let depth = lc.cloudGeom.y;
  let baseParams = lcBaseCondensationParams(depth, overcastW, rainStormW);
  let widthM = baseParams.x;
  let amplitudeM = baseParams.y;
  var aboveM = (h - floorH) * depth;
  if (aboveM < widthM + amplitudeM) {
    let xz = advected.xz + growth.shift + (lift.rg - vec2f(0.5)) * 115.0;
    let sheet = vec3f(xz.x, LC_REF_BASE + LC_FIELD_BIAS.y, xz.y);
    let lobe = lcSampleBaseLobe(lcBillowUv(sheet).xz, lodBillow);
    let liftDeficit = 0.42 + 0.72 * (0.5 - climate.b) + 0.38 * (0.48 - weather)
                    + 0.80 * (0.47 - lobe.r) + 0.42 * (0.49 - lobe.a);
    aboveM -= amplitudeM * saturate(liftDeficit);
  }
  // Allow slight conservative upward margin (+0.08 * widthM) for close-range 238 m basal scud refinement.
  let condensation = smoothstep(-0.08 * widthM, widthM, aboveM);
  return vec4f(clamp(mass, -1.2, 1.2), condensation, hCol, thermoProfile);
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
  let deck = lc.organization.w;
  let overcastW = deck * deck;
  let rainStormW = smoothstep(0.05, 0.45, lc.cloudWeather.y);
  let weather = climate.r;
  let depth = lc.cloudGeom.y;
  let baseParams = lcBaseCondensationParams(depth, overcastW, rainStormW);
  let widthM = baseParams.x;
  let amplitudeM = baseParams.y;
  let aboveBaseM = (h - floorH) * depth;
  let baseLiftDeficit = 0.42 + 0.72 * (0.5 - climate.b) + 0.38 * (0.48 - weather);
  // Exact height-monotonic basal condensation hoisted BEFORE `lcGrowthAt` & 3D billow fetches!
  if (aboveBaseM <= 0.0) {
    return 0.0;
  }
  var aboveM = aboveBaseM;
  if (aboveM < widthM + amplitudeM) {
    aboveM -= amplitudeM * saturate(baseLiftDeficit);
  }
  let condensation = smoothstep(0.0, widthM, aboveM);
  if (condensation <= 0.0) {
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
  let cloudType = climate.g;
  let water = lcRainCell(climate.a);
  let deepLayerMask = smoothstep(1500.0, 2900.0, lc.cloudGeom.y);
  let calmSheetRaw = overcastW * smoothstep(0.22, 0.66,
    0.72 - (cell.b - 0.5) * 0.90 - (cloudType - 0.45) * 0.60 - (convection - 0.45) * 0.45);
  // Preserve dramatic 3D mammatus/undulatus/scud relief inside heavy overcast & rainstorm ceilings.
  let calmSheet = select(calmSheetRaw, calmSheetRaw * mix(0.42, 0.14, rainStormW), lcTier > 0u);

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
  let lclRoll = (1.0 - smoothstep(0.0, 0.14, hCol)) * select(0.14 - 0.06 * deck, 0.042 - 0.02 * deck, lcTier > 0u);
  let cumulusBaseSpread = select(
    0.0,
    (1.0 - smoothstep(0.06, 0.38, hCol)) * 0.072 * smoothstep(0.22, 0.62, weather) * (1.0 - overcastW),
    lcTier > 0u
  );
  let headCapScale = select(0.37, mix(0.37, 0.27, smoothstep(0.22, 0.65, hCol)), lcTier > 0u);
  let shoulder = smoothstep(0.03, 0.24, hCol) * (1.0 - smoothstep(0.25, 0.60, hCol));
  let cap = clamp(2.44 * hCol - 0.51, 0.0, 1.0);
  let calm = 1.0 - smoothstep(0.318, 0.587, cloud);
  let cloudCut = 0.98 * (1.0 - smoothstep(0.0, 0.31, cloud));

  let massBase =
    rising - 0.168 - towering + head * hCol * headCapScale - lclRoll + cumulusBaseSpread +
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
  let humilisBand = smoothstep(0.01, 0.10, hCol) * (1.0 - smoothstep(0.30, 0.64, hCol));
  if (humilisBand <= 0.0 || weather <= 0.24 || cloud <= 0.20) {
    let crownStart0 = select(0.54, 0.55, lcTier > 0u);
    let crownU0 = max(0.0, (hCol - crownStart0) / max(0.01, 1.0 - crownStart0));
    let billowMax = (0.31 + 0.24 * hCol) * (1.0 - 0.68 * calmSheet) + 0.065 * (1.0 - deck);
    let minCrown = select(
      max(0.0, crownU0 * (0.84 * crownU0 - 0.365)),
      max(0.0, crownU0 * (0.92 * crownU0 - 0.54)),
      lcTier > 0u
    );
    if (max(massBase + billowMax, stratusBase + 0.10 - 0.305 * (1.0 - deck)) + 0.027 - cloudCut - minCrown <= -0.18) {
      return 0.0;
    }
  }

  let clusterShear = vec3f(
    -130.0 + 95.0 * (cell.b - 0.5),
    12.0 + 18.0 * (heroSeed - 0.3),
    65.0 + 90.0 * (lift.b - 0.5)
  );
  let liftHeight = hCol * hCol * (0.58 + 0.76 * convection) * select(1.0, 0.48, lcTier > 0u);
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

  // Heavy overcast & rainstorm ceiling undulatus/mammatus/scud waves break uniform flat storm bottoms
  // into rolling dark storm swells & lighter translucent cloud-shelf pockets without punching clear holes.
  if (lcTier > 0u && (overcastW > 0.15 || rainStormW > 0.02)) {
    let baseStormZone = 1.0 - smoothstep(0.16, 0.68, hCol);
    let stormWaveW = max(overcastW * 0.62, rainStormW * 1.05) * baseStormZone;
    let mammatusPocket = smoothstep(0.52, 0.90, billow.b) * 0.18;
    let scudMod = (billow.r - 0.45) * 0.72 + (billow.g - 0.49) * 0.48 + (billow.a - 0.49) * 0.30 + (water - 0.46) * 0.26 - mammatusPocket;
    mass += stormWaveW * scudMod;
    let stormDeckSeal = rainStormW * smoothstep(0.64, 0.86, cloud)
                      * smoothstep(0.08, 0.30, hCol) * (1.0 - smoothstep(0.72, 0.96, hCol));
    if (stormDeckSeal > 0.01) {
      let sealFloor = mix(-0.04, 0.06 + 0.14 * billow.r, stormDeckSeal);
      mass = lcSmax(mass, sealFloor, 0.08);
    }
  }

  if (humilisBand > 0.0) {
    // Multi-turret fair-weather cumulus puff profile with wind-sheared asymmetry & per-cell horizontal
    // elongation (`28..31` sunny puffs vary in aspect ratio, stepped secondary shoulders, and core gradient).
    let humilisBase = select(0.01, 0.008 + 0.095 * cell.r + 0.060 * lift.b, lcTier > 0u);
    let turretTop = max(humilisBase + 0.16, 0.22 + 0.28 * billow.r + 0.18 * billow.g + 0.12 * cell.b);
    let turretVert = smoothstep(humilisBase, humilisBase + 0.09, hCol) * (1.0 - smoothstep(turretTop * 0.52, turretTop, hCol));
    let anisoRidge = (billow.g - billow.a) * (0.24 * (cell.g - 0.50) + 0.16 * hCol);
    let lobeCluster = billow.r * 0.38 + billow.g * 0.34 + billow.a * 0.28 + anisoRidge - 0.22 * abs(billow.b - 0.51);
    let humilisSupport = select(1.0, smoothstep(-0.34, -0.14, rising + 0.433 * (cloud - 0.32)), lcTier > 0u);
    let humilisCell = smoothstep(0.57, 0.85, lobeCluster) * smoothstep(0.24, 0.66, weather) * humilisSupport;
    let humilisW = turretVert * humilisCell * (1.0 - deck * 0.78) * smoothstep(0.20, 0.44, cloud);
    if (humilisW > 0.02) {
      let flankScallop = 0.068 * (billow.g - 0.48) + 0.050 * (billow.a - 0.49) - 0.036 * abs(billow.b - 0.50);
      let hwClamped = clamp(humilisW, 0.0, 1.0);
      let coreGrad = hwClamped * (0.78 + 0.22 * hwClamped);
      mass = lcSmax(mass, mix(-0.18, 0.125, coreGrad) + flankScallop * turretVert, 0.034);
    }
  }

  let crownStart = select(0.54, mix(0.42, 0.54, heroSeed * 0.55 + cell.b * 0.45), lcTier > 0u);
  let crownU = clamp((hCol - crownStart) / max(0.01, 1.0 - crownStart), 0.0, 1.0);
  if (crownU > 0.0) {
    let crownRelief = min(
      0.34,
      0.30 * (billow.r - 0.46) + 0.24 * (billow.a - 0.49) + 0.16 * (convection - 0.50)
    );
    let crownCurv = select(
      mix(1.28, 0.84, heroSeed * 0.60 + convection * 0.40),
      mix(1.48, 0.94, heroSeed * 0.60 + convection * 0.40),
      lcTier > 0u
    );
    mass -= max(0.0, crownU * crownU * crownCurv - crownU * crownRelief);
  }
  if (mass <= -0.18) {
    return 0.0;
  }

  let tower = smoothstep(select(0.13, 0.06, lcTier > 0u), select(0.58, 0.46, lcTier > 0u), hCol) * (1.0 - calmSheet);
  let rainSharp = select(0.0, smoothstep(0.05, 0.42, lc.cloudWeather.y), lcTier > 0u);
  let hard = max(
    saturate(0.48 * convection + 0.24 * heroSeed + 0.16 * cloudType
             + 0.42 * tower - 0.48 * calmSheet),
    0.44 * rainSharp
  );
  let deckTop = overcastW * smoothstep(0.32, 0.61, hCol);
  let foot = 10.7 * exp2(lodBillow);
  let farAaSpread = select(0.0, 0.092 * smoothstep(26.0, 145.0, foot), lcTier > 0u);
  let nearSpreadCoeff = select(0.052, mix(0.016, 0.044, smoothstep(14.0, 34.0, foot)), lcTier > 0u);
  let spread = (0.062 * deckTop + nearSpreadCoeff * smoothstep(3.0, 42.0, foot) + farAaSpread) * (1.0 - 0.44 * rainSharp);
  let nearFirm = select(0.0, smoothstep(1.4, 4.5, foot) * (1.0 - smoothstep(5.5, 17.0, foot)), lcTier > 0u);
  let hiLo = mix(0.225, 0.195, nearFirm);
  let hiHi = mix(0.103, 0.090, nearFirm);
  let body = smoothstep(mix(-0.046, -0.014, hard) - spread,
                        mix(hiLo, hiHi, hard) + spread, mass);
  let softOnset = select(1.0, smoothstep(0.0, 0.22, body), lcTier > 0u);
  return body * softOnset * (1.0 - smoothstep(0.88 - 0.13 * deckTop, 1.0, hCol)) * condensation;
}
