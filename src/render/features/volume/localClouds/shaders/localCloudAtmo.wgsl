// Shared uniform block, standardEarth 6,360 km curved-Earth ray geometry, and MapZeta native
// Hillaire 2020 atmosphere LUT producers & samplers (skyView + aerialPerspective + T/MS/SkyIrr).
// Requires: scatteringUtils.wgsl, atmosphereSourceIntegral.wgsl.

struct LocalCloudUniforms {
  // Camera & basis (observer-relative mapped sphere frame, metres)
  camRight: vec4f,         // xyz = right, w = tanHalfFovX
  camUp: vec4f,            // xyz = camUp, w = tanHalfFovY
  camForward: vec4f,       // xyz = forward, w = observerAltM
  localUp: vec4f,          // xyz = unit up at observer, w = frameIndex
  localEast: vec4f,        // xyz = unit East at observer, w = simTimeSec
  localNorth: vec4f,        // xyz = unit North at observer, w = goldenRimStrength [0..2]
  viewport: vec4f,         // xy = full res, zw = 1 / full res
  rayInfo: vec4f,         // horizon cosine, tangent m, pixel pitch, previous/current HDR scale

  // Reprojection uses the previous view basis plus camera translation and wind advection.
  prevRight: vec4f,        // xyz = prev right, w = prevTanHalfFovX
  prevUp: vec4f,           // xyz = prev camUp, w = prevTanHalfFovY
  prevForward: vec4f,      // xyz = prev forward, w = temporalResetFlag (1 = cut)

  // Planet & atmosphere medium (exact MapZeta Hillaire parameters)
  planet: vec4f,           // x = rBotM, y = rTopM, z = rayleighH_m, w = mieH_m
  rayleigh: vec4f,         // rgb = scatter (km^-1), w = mieG
  mieScatter: vec4f,       // rgb = scatter (km^-1), w = apMaxDistKm
  mieExtinction: vec4f,    // rgb = extinction (km^-1), w = lutRadScale
  ozoneExtinction: vec4f,  // rgb = absorption (km^-1), w = exposureGain
  ozoneProfile: vec4f,     // x = lowerKm, y = peakKm, z = upperKm, w = exposureBiasScale

  // Celestial lighting (physical lux)
  sunDirLux: vec4f,        // xyz = unit dir to sun, w = sunLux
  sunColor: vec4f,         // rgb = linear solar tint, w = sunAngularRadiusRad
  moonDirLux: vec4f,       // xyz = unit dir to moon, w = moonLux
  moonColor: vec4f,        // rgb = linear lunar tint, w = groundBounceGain
  groundAlbedo: vec4f,     // rgb = linear ground albedo, w = integer weatherSeed

  // AllWeatherJS local cloud parameters
  cloudGeom: vec4f,        // x = baseAltM, y = layerDepthM, z = horizScale, w = extinctionScale
  cloudWeather: vec4f,     // x = coverage, y = rainfall, z = snowfall, w = detailStrength
  cloudFlow: vec4f,        // xyz = advected flow offset in AllWeather reference metres, w = marchSteps
  cloudAnchor: vec4f,      // xy = signed east/north anchor in reference metres, z = lightSteps, w = windSpeed
  prevCloudMotion: vec4f,  // xyz = cloud-parcel world-metre offset from current to previous frame (cam + wind), w = goldenRimWidth [0..2]
  organization: vec4f,    // byte 432: front strength, bearing (rad), convection, stratiform bias
};

@group(0) @binding(0) var<uniform> lc: LocalCloudUniforms;
@group(0) @binding(1) var lcRepeatLinear: sampler;
@group(0) @binding(2) var lcClampLinear: sampler;

@group(1) @binding(0) var lcTransmittanceTex: texture_2d<f32>;
@group(1) @binding(1) var lcAtmoSmallLutArray: texture_2d_array<f32>;
@group(1) @binding(2) var lcSkyViewTex: texture_2d<f32>;
@group(1) @binding(3) var lcAerialTex: texture_3d<f32>;
@group(1) @binding(4) var lcCloudNoiseTex: texture_3d<f32>;
@group(1) @binding(5) var lcWeatherMapTex: texture_2d<f32>;
@group(1) @binding(6) var lcDetailNoiseTex: texture_3d<f32>;
@group(1) @binding(7) var lcCurlNoiseTex: texture_2d<f32>;
@group(1) @binding(8) var lcBlueNoiseTex: texture_2d<f32>;
@group(1) @binding(9) var lcColumns: texture_2d<f32>;
@group(1) @binding(10) var lcLighting: texture_3d<f32>;
@group(1) @binding(11) var lcColumnsFar: texture_2d<f32>;
@group(1) @binding(12) var lcLightingFar: texture_3d<f32>;

fn lcPixelDir(fullPx: vec2f) -> vec3f {
  let ndc = vec2f(
    (fullPx.x * lc.viewport.z) * 2.0 - 1.0,
    1.0 - (fullPx.y * lc.viewport.w) * 2.0
  );
  return normalize(
    lc.camForward.xyz +
    lc.camRight.xyz * (ndc.x * lc.camRight.w) +
    lc.camUp.xyz * (ndc.y * lc.camUp.w)
  );
}

// Numerically stable curved-Earth altitude above rBot at observer-relative offset `relPos` (metres).
fn lcHeightAt(relPos: vec3f) -> f32 {
  let r0 = lc.planet.x + lc.camForward.w;
  let y = dot(relPos, relPos) + 2.0 * r0 * dot(relPos, lc.localUp.xyz);
  let dh = y / (sqrt(max(0.0, r0 * r0 + y)) + r0);
  return lc.camForward.w + dh;
}

// Numerically stable sphere intersection roots `(near, far)` in metres for shell at altitude `altM`.
fn lcSphereRoots(dir: vec3f, altM: f32) -> vec2f {
  let r0 = lc.planet.x + lc.camForward.w;
  let rShell = lc.planet.x + altM;
  let b = r0 * dot(lc.localUp.xyz, dir);
  let c = (lc.camForward.w - altM) * (r0 + rShell);
  let disc = b * b - c;
  if (disc < 0.0) {
    return vec2f(-1.0, -1.0);
  }
  let sq = sqrt(disc);
  // Recover the root near the camera without subtracting two large distances.
  let q = -b - select(-sq, sq, b >= 0.0);
  if (q == 0.0) {
    return vec2f(0.0);
  }
  return vec2f(min(q, c / q), max(q, c / q));
}

// Both arcs can be visible across the inner sphere. Only the first ground
// intersection clips the ray. Distances are in metres relative to the camera.
struct LcViewRay {
  ground: f32,
  sky: f32,
  limit: f32,
  s0: vec2f,
  s1: vec2f,
};

fn lcViewRay(dir: vec3f) -> LcViewRay {
  var ray: LcViewRay;
  ray.ground = lcSphereRoots(dir, 0.0).x;
  let mu = dot(dir, lc.localUp.xyz);
  let halfWidth = 0.72 * lc.rayInfo.z * dot(dir, lc.camForward.xyz);
  ray.sky = smoothstep(-halfWidth, halfWidth, mu - lc.rayInfo.x);
  ray.limit = mix(165000.0, 225000.0, smoothstep(3000.0, 16000.0, lc.camForward.w));
  let outer = lcSphereRoots(dir, lc.cloudGeom.x + lc.cloudGeom.y);
  let start = max(outer.x, 0.0);
  let end = min(outer.y, select(ray.limit, min(ray.limit, ray.ground), ray.ground > 0.0));
  if (end <= start) {
    return ray;
  }
  let inner = lcSphereRoots(dir, lc.cloudGeom.x);
  if (inner.y <= start || inner.x >= end) {
    ray.s0 = vec2f(start, end);
  } else if (inner.x <= start) {
    if (inner.y < end) {
      ray.s0 = vec2f(inner.y, end);
    }
  } else {
    ray.s0 = vec2f(start, inner.x);
    if (inner.y < end) {
      ray.s1 = vec2f(inner.y, end);
    }
  }
  return ray;
}

// Grazing paths need less chromatic correction in thin air and below the midday sun.
fn lcDayAir(rgb: vec3f, mu: f32) -> vec3f {
  let highSun = smoothstep(0.55, 0.84, dot(lc.sunDirLux.xyz, lc.localUp.xyz));
  let grazing = 1.0 - smoothstep(0.003, 0.069, abs(mu - lc.rayInfo.x));
  let warm = smoothstep(0.97, 1.14, rgb.r / max(rgb.b, 0.0001));
  let haze = exp(-lc.camForward.w / lc.planet.w);
  let mist = mix(vec3f(0.992, 1.0, 1.012), vec3f(0.969, 1.006, 1.036), haze);
  let amount = highSun * grazing * warm * (0.66 + 0.21 * haze);
  return mix(rgb, mist * (mzLuma(rgb) / mzLuma(mist)), amount);
}

fn lcAtmTopDistKm(hKm: f32, mu: f32) -> f32 {
  let rBot = lc.planet.x * 0.001;
  let rTop = lc.planet.y * 0.001;
  let r = rBot + hKm;
  let diff = rTop - r;
  return max(0.0, sqrt(max(0.0, r * r * mu * mu + diff * (rTop + r))) - r * mu);
}

fn lcSampleTransmittance(hKm: f32, mu: f32) -> vec3f {
  let rBot = lc.planet.x * 0.001;
  let rTop = lc.planet.y * 0.001;
  let h = max(0.0, hKm);
  let r = rBot + h;
  let horizon = -sqrt(max(0.0, h * (2.0 * rBot + h))) / r;
  let limbVis = smoothstep(horizon - 0.0038, horizon + 0.0055, mu);
  if (limbVis <= 0.0) {
    return vec3f(0.0);
  }
  let muSafe = max(mu, horizon + 0.0004);
  let bigH = sqrt((rTop - rBot) * (rTop + rBot));
  let rho = sqrt(max(0.0, h * (2.0 * rBot + h)));
  let d = lcAtmTopDistKm(h, muSafe);
  let dMin = rTop - r;
  let uv = vec2f((d - dMin) / max(rho + bigH - dMin, 1e-6), rho / bigH);
  let dims = vec2f(textureDimensions(lcTransmittanceTex));
  return textureSampleLevel(lcTransmittanceTex, lcClampLinear, mzHalfTexelUv2(uv, dims), 0.0).rgb * limbVis;
}

fn lcSampleMultiScatter(hKm: f32, mu: f32) -> vec3f {
  let spanKm = (lc.planet.y - lc.planet.x) * 0.001;
  let uv = vec2f(
    (1.0 + sign(mu) * sqrt(abs(mu))) * 0.5,
    sqrt(max(0.0, hKm / max(1e-4, spanKm)))
  );
  let dims = vec2f(textureDimensions(lcAtmoSmallLutArray));
  return textureSampleLevel(lcAtmoSmallLutArray, lcClampLinear, mzHalfTexelUv2(uv, dims), 0i, 0.0).rgb;
}

fn lcSampleSkyIrradiance(hKm: f32, mu: f32) -> vec3f {
  let spanKm = (lc.planet.y - lc.planet.x) * 0.001;
  let uv = vec2f(
    mu * 0.5 + 0.5,
    sqrt(max(0.0, hKm / max(1e-4, spanKm)))
  );
  let dims = vec2f(textureDimensions(lcAtmoSmallLutArray));
  let insetUv = vec2f(
    (0.5 + clamp(uv.x, 0.0, 1.0) * (dims.x - 1.0)) / dims.x,
    (0.5 + clamp(uv.y, 0.0, 1.0) * 15.0) / dims.y
  );
  return textureSampleLevel(lcAtmoSmallLutArray, lcClampLinear, insetUv, 1i, 0.0).rgb;
}

fn lcSampleSkyView(dir: vec3f) -> vec4f {
  let horizon = lc.rayInfo.x;
  let mu = clamp(dot(dir, lc.localUp.xyz), -1.0, 1.0);
  let ex = dot(dir, lc.localEast.xyz);
  let ny = dot(dir, lc.localNorth.xyz);
  var phi = atan2(ny, ex);
  if (phi < 0.0) {
    phi += 2.0 * MZ_PI;
  }
  let dims = vec2f(textureDimensions(lcSkyViewTex));
  let halfH = dims.y * 0.5;
  var vPx: f32;
  if (mu >= horizon) {
    let t = sqrt(clamp((mu - horizon) / max(1e-6, 1.0 - horizon), 0.0, 1.0));
    vPx = halfH + t * (dims.y - 1.0 - halfH) + 0.5;
  } else {
    let t = sqrt(clamp((horizon - mu) / max(1e-6, 1.0 + horizon), 0.0, 1.0));
    vPx = (halfH - 1.0) * (1.0 - t) + 0.5;
  }
  let uWrap = fract(phi / (2.0 * MZ_PI));
  let vInset = clamp(vPx / dims.y, 0.5 / dims.y, 1.0 - 0.5 / dims.y);
  let tex = textureSampleLevel(lcSkyViewTex, lcRepeatLinear, vec2f(uWrap, vInset), 0.0);
  return vec4f(lcDayAir(tex.rgb * lc.mieExtinction.w, mu), tex.a);
}

fn lcAtmDensity(hKm: f32) -> vec3f {
  let spanKm = (lc.planet.y - lc.planet.x) * 0.001;
  if (hKm < -0.001 || hKm > spanKm) {
    return vec3f(0.0);
  }
  let h = max(0.0, hKm);
  let oz = max(0.0, min(
    (h - lc.ozoneProfile.x) / max(1e-4, lc.ozoneProfile.y - lc.ozoneProfile.x),
    (lc.ozoneProfile.z - h) / max(1e-4, lc.ozoneProfile.z - lc.ozoneProfile.y)
  ));
  return vec3f(
    exp(-h / (lc.planet.z * 0.001)),
    exp(-h / (lc.planet.w * 0.001)),
    oz
  );
}

fn lcAtmExtinction(d: vec3f) -> vec3f {
  return lc.rayleigh.rgb * d.x + lc.mieExtinction.rgb * d.y + lc.ozoneExtinction.rgb * d.z;
}

struct LcAirSegment {
  inScatter: vec3f,
  transmittance: f32,
};

fn lcSampleAerialPerspective(screenUv: vec2f, distMetres: f32) -> LcAirSegment {
  let distKm = max(0.0, distMetres * 0.001);
  if (distKm <= 1e-4) {
    return LcAirSegment(vec3f(0.0), 1.0);
  }
  let maxKm = lc.mieScatter.w;
  let dims = vec3f(textureDimensions(lcAerialTex));
  let clampedKm = min(distKm, maxKm);
  let zNorm = sqrt(clamp(clampedKm / maxKm, 0.0, 1.0));
  let uvw = mzHalfTexelUv3(vec3f(clamp(screenUv, vec2f(0.0), vec2f(1.0)), zNorm), dims);
  let ap = textureSampleLevel(lcAerialTex, lcClampLinear, uvw, 0.0);
  return LcAirSegment(max(vec3f(0.0), ap.rgb * lc.mieExtinction.w), clamp(ap.a, 0.0, 1.0));
}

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
const LC_GRID = 256.0;
const LC_PITCH = 13000.0 / LC_GRID;
const LC_FAR_PITCH = 84000.0 / LC_GRID;

fn lcGridOrigin(pitch: f32) -> vec2f {
  let anchor = (lc.cloudAnchor.xy + lc.cloudFlow.xz) * lc.cloudGeom.z;
  return vec2f(0.5 * (LC_GRID - 1.0)) + fract(anchor / pitch + vec2f(0.5));
}

fn lcHorizontal(rel: vec3f) -> vec2f {
  return vec2f(dot(rel, lc.localEast.xyz), dot(rel, lc.localNorth.xyz));
}

fn lcGridUv(en: vec2f, pitch: f32) -> vec2f {
  return (lcGridOrigin(pitch) + en / pitch) / LC_GRID;
}

// Fade before the last filter footprint, including the moving grid's half-cell snap.
fn lcFieldWeights(en: vec2f) -> vec2f {
  let r = max(abs(en.x), abs(en.y));
  return vec2f(1.0) - smoothstep(vec2f(5000.0, 39500.0), vec2f(6430.0, 41600.0), vec2f(r));
}

fn lcReadColumn(en: vec2f, nearW: f32) -> vec4f {
  var value = vec4f(0.0);
  if (nearW < 1.0) {
    value = textureSampleLevel(lcColumnsFar, lcClampLinear, lcGridUv(en, LC_FAR_PITCH), 0.0);
  }
  if (nearW > 0.0) {
    let close = textureSampleLevel(lcColumns, lcClampLinear, lcGridUv(en, LC_PITCH), 0.0);
    value = mix(value, close, nearW);
  }
  return value;
}

fn lcReadLight(en: vec2f, h: f32, nearW: f32) -> vec4f {
  var value = vec4f(0.0);
  if (nearW < 1.0) {
    let uv = lcGridUv(en, LC_FAR_PITCH);
    value = textureSampleLevel(lcLightingFar, lcClampLinear, vec3f(uv, h), 0.0);
  }
  if (nearW > 0.0) {
    let uv = lcGridUv(en, LC_PITCH);
    let close = textureSampleLevel(lcLighting, lcClampLinear, vec3f(uv, h), 0.0);
    value = mix(value, close, nearW);
  }
  return value;
}

// Packed order volumes use the same XY grids. Never filter across the Z seam.
const LC_NEAR_COUNT = 32;
const LC_FAR_COUNT = 24;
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

fn lcAtlasUv(en: vec2f, h: f32, farGrid: bool) -> vec3f {
  let pitch = select(LC_PITCH, LC_FAR_PITCH, farGrid);
  let n = f32(select(LC_NEAR_COUNT, LC_FAR_COUNT, farGrid));
  let first = select(0.0, f32(LC_NEAR_COUNT), farGrid);
  let z = first + clamp(h * n, 0.5, n - 0.5);
  return vec3f(lcGridUv(en, pitch), z / f32(LC_NEAR_COUNT + LC_FAR_COUNT));
}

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
  let climate = textureSampleLevel(lcWeatherMapTex, lcRepeatLinear, lcWeatherUV(colBase), 0.0);
  if (h <= lcFloorH(climate.b) || h >= lcRoofH(climate.g)) {
    return LcMacroField();
  }
  return lcLayerAt(advected, h, footRef, climate, lcGrowthAt(colBase, climate));
}

fn lcGrowthAt(colBase: vec3f, climate: vec4f) -> LcGrowth {
  let deck = lc.organization.w;
  let overcastW = deck * deck;
  let weather = climate.r;
  let cloudType = climate.g;
  let roofH = lcRoofH(cloudType);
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
  let lift = lcCloudGrain4(vec3f(liftXz.x * (1.0 / 5620.0), colBase.y * (1.0 / 4480.0), liftXz.y * (1.0 / 6180.0)) + vec3f(0.23, 0.36, 0.83), 0.0);
  let cellWarp = baseWarp + (lift.rb - vec2f(0.5)) * 340.0;
  let cellXz = vec2f(cellWarp.x * 0.6018150 + cellWarp.y * 0.7986355, -cellWarp.x * 0.7986355 + cellWarp.y * 0.6018150);
  let cell = lcCloudGrain4(vec3f(cellXz.y * (1.0 / 7940.0), colBase.y * 0.000096, cellXz.x * (1.0 / 6890.0)) + vec3f(0.14, 0.81, 0.24), 0.0);

  // Multi-scale WMO low-cloud morph hierarchy: mixes flat wispy humilis, medium mediocris, and towering multi-peak congestus.
  let liftMix = smoothstep(0.24, 0.76, cell.g * 0.48 + cell.b * 0.24 + cloudType * 0.34 + 0.18 * (cell.r - 0.43));
  let convection = clamp(liftMix * (0.52 + lc.organization.z) - 0.14 * deck, 0.0, 1.0);
  let towerPrimary = smoothstep(0.24, 0.84, weather * 0.28 + cell.b * 0.32 + cloudType * 0.28 + lift.b * 0.12);
  let towerSecondary = smoothstep(0.34, 0.82, cell.r * 0.48 + lift.g * 0.34 + cloudType * 0.18);
  let towerMix = max(towerPrimary, towerSecondary * 0.74);
  let deepLayerMask = smoothstep(1500.0, 2900.0, lc.cloudGeom.y);
  let minTop = mix(0.56, 0.28, deepLayerMask);
  let growth = pow(max(1e-5, towerMix), 1.0 + 0.42 * deepLayerMask);
  let tower = mix(minTop, 0.99, growth) + (lc.organization.z - 0.55) * (growth - 0.32) * 0.42;
  let localTop = min(roofH, mix(tower, 0.68 + 0.16 * growth, overcastW));

  let normal = vec2f(sin(lc.organization.y), cos(lc.organization.y));
  let phase = dot(colBase.xz, normal) / 26000.0 + 0.20 + (lift.b - 0.5) * 0.24 + (cloudType - 0.5) * 0.14;
  let band = 0.5 + 0.5 * sin(phase * 6.2831853);
  let synopticBias = mix(-0.38, 0.23, smoothstep(0.26, 0.72, band)) * lc.organization.x;
  return LcGrowth(lift, cell, macroWave * 0.25 + regimeShift * 0.15, convection, localTop, synopticBias);
}

fn lcLayerAt(advected: vec3f, h: f32, footRef: f32, climate: vec4f, growth: LcGrowth) -> LcMacroField {
  var out: LcMacroField;
  let floorH = lcFloorH(climate.b);
  let localTop = growth.localTop;
  if (h >= localTop) {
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

  let clusterShear = vec3f(
    -130.0 + 95.0 * (cell.b - 0.5),
    12.0 + 18.0 * (heroSeed - 0.3),
    65.0 + 90.0 * (lift.b - 0.5)
  );
  let liftHeight = hCol * hCol * (0.58 + 0.76 * convection);
  var q = advected + clusterShear * liftHeight;
  q += 91.0 * vec3f(lift.g - 0.45, 0.38 * (lift.r - 0.53), 0.52 - lift.g);
  q += vec3f(growth.shift.x, 32.0 * (cell.g - 0.48), growth.shift.y);

  let lodBillow = clamp(log2(max(1.0, footRef * (128.0 / 1370.0))), 0.0, 5.0);
  let roll = lcCloudGrain4(lcBillowUv(q.zxy * 0.71) + vec3f(0.22, 0.61, 0.37), lodBillow);
  q += (roll.gar - vec3f(0.49)) * vec3f(64.0, 41.0, -58.0);
  let billow = lcCloudGrain4(lcBillowUv(q), lodBillow);

  // One lifting surface per advected column. Keep the vertical coordinate of
  // the relief probes fixed so a rising parcel crosses the same LCL only once.
  let depth = lc.cloudGeom.y;
  let widthM = min(0.27 * depth, 142.0 + 0.018 * depth);
  let amplitudeM = min(0.115 * depth, 158.0) * (1.0 - 0.84 * overcastW);
  var aboveM = (h - floorH) * depth;
  if (aboveM < widthM + amplitudeM) {
    let xz = advected.xz + growth.shift + (lift.rg - vec2f(0.5)) * 115.0;
    let sheet = vec3f(xz.x, LC_REF_BASE + LC_FIELD_BIAS.y, xz.y);
    let lobe = lcCloudGrain4(lcBillowUv(sheet), lodBillow);
    let curl = sheet.zxy + (lobe.gar - vec3f(0.5)) * 48.0;
    let bud = lcDetailGrain4(curl / 238.0, log2(max(1.0, footRef * (64.0 / 238.0))));
    let liftDeficit = 0.42 + 0.72 * (0.5 - climate.b) + 0.38 * (0.48 - weather)
                    + 0.80 * (0.47 - lobe.r) + 0.42 * (0.49 - lobe.a)
                    + lc.cloudWeather.w * (0.96 * (0.48 - bud.r) + 0.26 * (0.50 - bud.b));
    aboveM -= amplitudeM * saturate(liftDeficit);
  }
  out.condensation = smoothstep(0.0, widthM, aboveM);
  let base = 0.60 * out.condensation - 0.06;

  let towering =
    (0.29 - 0.094 * heat - 0.185 * convection) * hCol * hCol +
    (0.34 - 0.125 * convection - 0.06 * heroSeed) * hCol * hCol * hCol;
  let lclRoll = (1.0 - smoothstep(0.0, 0.14, hCol)) * (0.14 - 0.06 * deck);
  var mass =
    rising +
    (billow.r - 0.46) * ((0.255 + 0.44 * hCol) * (1.0 - 0.72 * calmSheet)) +
    0.185 * (billow.g - 0.5) * (1.0 - 0.74 * calmSheet) +
    0.060 * (billow.a - 0.49) * (1.0 - 0.60 * calmSheet) -
    0.168 - towering +
    head * hCol * 0.37 -
    lclRoll;

  let shoulder = smoothstep(0.03, 0.24, hCol) * (1.0 - smoothstep(0.25, 0.60, hCol));
  mass += shoulder * (0.026 + 0.075 * (billow.r - 0.49)) * (1.0 - deck);
  mass += 0.433 * (cloud - 0.32) + (0.022 + 0.071 * deck) * (water - 0.5);

  let cap = clamp(2.44 * hCol - 0.51, 0.0, 1.0);
  mass += cap * (0.178 * (convection - 0.46) + 0.107 * (lift.g - 0.41) + 0.088 * (billow.b - 0.5)) * (1.0 - 0.55 * calmSheet);
  mass += heroSeed * (0.045 + 0.125 * smoothstep(0.18, 0.72, hCol));
  mass -= (1.0 - heroSeed) * (1.0 - deck) * (0.048 + 0.048 * deepLayerMask);

  // Keep cloud mass strictly meteorological and independent of instantaneous sun elevation (P1-2).
  let calm = 1.0 - smoothstep(0.318, 0.587, cloud);
  mass -= calm * 0.068;

  var stratus =
    0.115 - 0.46 * abs(hCol - 0.30) +
    (0.18 - 0.14 * calmSheet) * (billow.r - 0.465) +
    0.34 * (weather - 0.5) +
    0.28 * (lift.b - 0.5) +
    synopticBias * 0.55;
  stratus += deck * (water - 0.5) * 0.136;
  mass = lcSmax(mass, stratus - 0.305 * (1.0 - deck), 0.105);
  mass -= 0.98 * (1.0 - smoothstep(0.0, 0.31, cloud));

  let humilisBand = smoothstep(0.04, 0.15, hCol) * (1.0 - smoothstep(0.18, 0.36, hCol));
  let humilisCell = smoothstep(0.62, 0.88, billow.r * 0.58 + billow.a * 0.42) * smoothstep(0.24, 0.66, weather);
  let humilisW = humilisBand * humilisCell * (1.0 - deck * 0.75) * smoothstep(0.20, 0.44, cloud);
  if (humilisW > 0.02) {
    mass = lcSmax(mass, mix(-0.18, 0.11, humilisW), 0.05);
  }

  // Varied asymmetric upper-crown taper above hCol = 0.54 (breaks smooth round mushroom domes).
  let crownU = clamp((hCol - 0.54) * (1.0 / 0.46), 0.0, 1.0);
  if (crownU > 0.0) {
    let crownRelief = 0.30 * (billow.r - 0.46) + 0.24 * (billow.a - 0.49) + 0.16 * (convection - 0.50);
    let crownCurv = mix(1.28, 0.84, heroSeed * 0.60 + convection * 0.40);
    let crownDrop = crownU * crownU * crownCurv - crownU * crownRelief;
    mass -= max(0.0, crownDrop);
  }

  out.valid = mass > -0.18;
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
  let spread = 0.062 * deck + 0.052 * smoothstep(3.0, 42.0, foot);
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
