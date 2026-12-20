// RG stores the near slices, BA the far slices. Each pair is
// density and zenith optical depth from the slice centre to the cloud top.
const LC_NEAR_COUNT = 32;
const LC_FAR_COUNT = 24;
@group(1) @binding(13) var lcProfile: texture_3d<f32>;
@group(2) @binding(0) var lcColumnOut: texture_storage_2d<rgba16float, write>;
@group(2) @binding(1) var lcProfileOut: texture_storage_3d<rgba16float, write>;
@group(2) @binding(2) var lcLightOut: texture_storage_3d<rgba16float, write>;
@group(2) @binding(3) var lcColumnFarOut: texture_storage_2d<rgba16float, write>;
@group(2) @binding(4) var lcLightFarOut: texture_storage_3d<rgba16float, write>;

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

fn lcProfileColumn(cell: vec2i, pitch: f32) -> LcProfileColumn {
  let pitchRef = pitch / lc.cloudGeom.z;
  let en = (vec2f(cell) + vec2f(0.5) - lcGridOrigin(pitch)) * pitchRef;
  let xz = lc.cloudAnchor.xy + en + lc.cloudFlow.xz + LC_FIELD_BIAS.xz;
  let base = vec3f(xz.x, LC_REF_BASE + LC_FIELD_BIAS.y, xz.y);
  let uv = lcWeatherUV(base);
  let climate = textureSampleLevel(lcWeatherMapTex, lcRepeatLinear, uv, 0.0);
  return LcProfileColumn(base, climate, lcGrowthAt(base, climate), lcBounds(uv, pitchRef), pitchRef * 0.44);
}

fn lcSlice(c: LcProfileColumn, h: f32) -> f32 {
  let p = c.base + vec3f(0.0, h * lc.cloudGeom.y / lc.cloudGeom.z, 0.0);
  return lcMacroDensity(lcLayerAt(p, h, c.foot, c.climate, c.growth));
}

@compute @workgroup_size(8, 8)
fn lcBuildColumns(@builtin(global_invocation_id) id: vec3u) {
  let cell = vec2i(id.xy);
  let a = lcProfileColumn(cell, LC_PITCH);
  let b = lcProfileColumn(cell, LC_FAR_PITCH);
  let counts = vec2f(f32(LC_NEAR_COUNT), f32(LC_FAR_COUNT));
  let scale = vec2f(lcCloudExtinctionCoeff() * lc.cloudGeom.y) / counts;
  var tau = vec2f(0.0);
  var moment = vec2f(0.0);
  for (var k = LC_NEAR_COUNT - 1; k >= 0; k--) {
    let h = vec2f(f32(k) + 0.5) / counts;
    var rho = vec2f(lcSlice(a, h.x), 0.0);
    if (k < LC_FAR_COUNT) {
      rho.y = lcSlice(b, h.y);
    }
    let stepTau = rho * scale;
    let above = tau + 0.5 * stepTau;
    textureStore(lcProfileOut, vec3i(cell, k), vec4f(rho.x, above.x, rho.y, above.y));
    tau += stepTau;
    moment += h * stepTau;
  }
  let centre = moment / max(tau, vec2f(0.0001));
  textureStore(lcColumnOut, cell, vec4f(tau.x, a.bounds, centre.x));
  textureStore(lcColumnFarOut, cell, vec4f(tau.y, b.bounds, centre.y));
}

fn lcGap(en: vec2f) -> f32 {
  let w = lcFieldWeights(en);
  let tau = lcReadColumn(en, w.x).x;
  let openSky = 0.68 / (1.0 + 0.43 * tau) + 0.32 / (1.0 + 0.065 * tau);
  return mix(1.0 - lc.cloudWeather.x, openSky, w.y);
}

fn lcSkyRing(en: vec2f, delta: vec2f) -> f32 {
  let side = vec2f(-delta.y, delta.x);
  return 0.25 * (lcGap(en + delta) + lcGap(en - delta) + lcGap(en + side) + lcGap(en - side));
}

fn lcProfileDensity(en: vec2f, h: f32) -> f32 {
  let nearW = lcFieldWeights(en).x;
  var rho = 0.0;
  if (nearW < 1.0) {
    // Clamp to the last populated BA centre before converting to the shared texture coordinate.
    let n = f32(LC_FAR_COUNT);
    let z = clamp(n * h, 0.5, n - 0.5) / f32(LC_NEAR_COUNT);
    rho = textureSampleLevel(lcProfile, lcClampLinear, vec3f(lcGridUv(en, LC_FAR_PITCH), z), 0.0).b;
  }
  if (nearW > 0.0) {
    let uv = vec3f(lcGridUv(en, LC_PITCH), h);
    rho = mix(rho, textureSampleLevel(lcProfile, lcClampLinear, uv, 0.0).r, nearW);
  }
  return rho;
}

@compute @workgroup_size(8, 8)
fn lcBuildLighting(@builtin(global_invocation_id) id: vec3u) {
  let cell = vec2i(id.xy);
  let distant = id.z == 1u;
  let pitch = select(LC_PITCH, LC_FAR_PITCH, distant);
  let en = (vec2f(cell) + vec2f(0.5) - lcGridOrigin(pitch)) * pitch;
  let sun = select(lc.moonDirLux.xyz, lc.sunDirLux.xyz, lc.sunDirLux.w > 0.0);
  let travel = lcHorizontal(sun);
  let slope = dot(sun, lc.localUp.xyz) + dot(en, travel) / lc.planet.x;
  let shoulder = lcGap(en + travel * 1450.0) - lcGap(en - travel * 1450.0);
  let gaps = 0.42 * lcSkyRing(en, vec2f(600.0, 0.0))
           + 0.34 * lcSkyRing(en, vec2f(1556.0, 1556.0))
           + 0.24 * lcSkyRing(en, vec2f(4920.0, -2460.0));
  let count = select(LC_NEAR_COUNT, LC_FAR_COUNT, distant);
  let taps = i32(lc.cloudAnchor.z) * 2;
  let depth = lc.cloudGeom.y;
  let absorb = lcCloudExtinctionCoeff();
  for (var k = 0; k < count; k++) {
    let h = (f32(k) + 0.5) / f32(count);
    let profile = textureLoad(lcProfile, vec3i(cell, k), 0);
    let here = select(profile.rg, profile.ba, distant);
    let reach = min(16000.0, (1.0 - h) * depth / max(0.03, slope));
    var tau = 0.0;
    var start = 0.0;
    for (var j = 1; j <= taps; j++) {
      let u = f32(j) / f32(taps);
      let end = reach * u * u;
      let t = 0.5 * (start + end);
      let z = h + t * (slope + 0.5 * t / lc.planet.x) / depth;
      if (z < 0.0 || z > 1.0) {
        break;
      }
      tau += lcProfileDensity(en + travel * t, z) * (end - start);
      start = end;
    }
    let overhead = 1.0 / (1.0 + 0.18 * here.y);
    let side = saturate(gaps + 0.24 * (gaps - overhead) + 0.16 * shoulder);
    let value = vec4f(tau * absorb, here.y, side, here.x);
    if (distant) {
      textureStore(lcLightFarOut, vec3i(cell, k), value);
    } else {
      textureStore(lcLightOut, vec3i(cell, k), value);
    }
  }
}
