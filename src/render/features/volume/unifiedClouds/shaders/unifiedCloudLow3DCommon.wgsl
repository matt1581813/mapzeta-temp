// Shared low-cloud geometry, deterministic meteorology and profile encoding.
// Group 1 binding 0 is declared by each consuming pass.

struct Low3DPlume {
  baseRadius: vec4f,
  heightLidShear: vec4f,
  seed: u32,
  metaPack: u32,
  extScale: f32,
  billowBias: f32,
};

struct Low3DSkyAmb {
  lZen: vec4f,
  lHorSun: vec4f,
  lHorAnti: vec4f,
  eGnd: vec4f,
};

struct Low3DParams {
  anchorEast: vec4f,
  anchorNorth: vec4f,
  anchorUp: vec4f,
  camRelAnchor: vec4f,
  levelGeom0: vec4f,
  levelGeom1: vec4f,
  levelGeom2: vec4f,
  levelGeom3: vec4f,
  levelCenter0: vec4f,
  levelCenter1: vec4f,
  levelCenter2: vec4f,
  levelCenter3: vec4f,
  levelCell0: vec4i,
  levelCell1: vec4i,
  levelCell2: vec4i,
  levelCell3: vec4i,
  meteoA: vec4f,
  meteoB: vec4f,
  windShear: vec4f,
  optics: vec4f,
  bakeCtrl: vec4u,
  bakeMeta: vec4u,
  airmassShift: vec4f,
  reserved: vec4f,
};

fn lcLevelGeom(lvl: u32) -> vec4f {
  return array(lc.levelGeom0, lc.levelGeom1, lc.levelGeom2, lc.levelGeom3)[lvl];
}

fn lcLevelCenter(lvl: u32) -> vec4f {
  return array(lc.levelCenter0, lc.levelCenter1, lc.levelCenter2, lc.levelCenter3)[lvl];
}

fn lcLevelCell(lvl: u32) -> vec4i {
  return array(lc.levelCell0, lc.levelCell1, lc.levelCell2, lc.levelCell3)[lvl];
}

fn lcLightZRange(lvl: u32) -> vec2i {
  return lcLevelCell(lvl).zw / 2;
}

fn lcBasis(d: vec3f) -> vec3f {
  return vec3f(dot(d, lc.anchorEast.xyz), dot(d, lc.anchorNorth.xyz), dot(d, lc.anchorUp.xyz));
}

// Rationalized altitude avoids subtracting two Earth-scale radii.
fn lcWorldToGnomonic(relPos: vec3f) -> vec3f {
  let p = lcBasis(lc.camRelAnchor.xyz + relPos);
  let r = lc.anchorEast.w;
  let z = r + p.z;
  let h = (2.0 * r * p.z + dot(p, p)) / (sqrt(z * z + dot(p.xy, p.xy)) + r);
  return vec3f(p.xy * (r / max(z, 1.0)), h);
}

fn lcGnomonicToRelPos(gx: f32, gy: f32, h: f32) -> vec3f {
  let r = lc.anchorEast.w;
  let d2 = gx * gx + gy * gy;
  let len = sqrt(r * r + d2);
  let tangent = lc.anchorEast.xyz * gx + lc.anchorNorth.xyz * gy;
  let dn = (tangent - lc.anchorUp.xyz * (d2 / (len + r))) / len;
  return dn * (r + h) + lc.anchorUp.xyz * h - lc.camRelAnchor.xyz;
}

fn lcSphereShellRoots(rayDir: vec3f, hMin: f32, hMax: f32) -> vec2f {
  let top = ucSphereRoots(rayDir, hMax);
  let bot = ucSphereRoots(rayDir, hMin);
  var span = vec2f(max(0.0, top.x), top.y);
  if (lc.camRelAnchor.w < hMin) {
    span.x = bot.y;
  } else if (bot.x >= 0.0) {
    span.y = min(span.y, bot.x);
  }
  return span;
}

fn lcGridXY(lvl: u32, ij: vec2i) -> vec2f {
  return lcLevelCenter(lvl).xy + (vec2f(ij - vec2i(128)) + 0.5) * lcLevelGeom(lvl).y;
}

fn lcRing(lvl: u32, ij: vec2i) -> vec2i {
  return (ij + vec2i(lcLevelCenter(lvl).zw)) & vec2i(255);
}

fn lcIndex(lvl: u32, xy: vec2f) -> vec2f {
  let c = lcLevelCenter(lvl);
  return (xy - c.xy) / lcLevelGeom(lvl).y + 128.0 + c.zw;
}

// Z endpoints lie on texel centres. Only XY may wrap between samples.
fn lcStackZ(zr: vec2i, h: f32) -> f32 {
  return f32(zr.x) + clamp(h / lc.anchorNorth.w, 0.0, 1.0) * f32(zr.y - 1) + 0.5;
}

fn lcFieldUvw(lvl: u32, gx: f32, gy: f32, h: f32) -> vec3f {
  return vec3f(fract(lcIndex(lvl, vec2f(gx, gy)) / 256.0), lcStackZ(lcLevelCell(lvl).zw, h) / 256.0);
}

fn lcLightUvw(lvl: u32, gx: f32, gy: f32, h: f32) -> vec3f {
  return vec3f(fract(lcIndex(lvl, vec2f(gx, gy)) / 256.0), lcStackZ(lcLightZRange(lvl), h) / 128.0);
}

fn lcBrickCoord(lvl: u32, gx: f32, gy: f32, h: f32) -> vec3u {
  let xy = vec2i(floor(lcIndex(lvl, vec2f(gx, gy)))) & vec2i(255);
  return vec3u(vec2u(xy), u32(lcStackZ(lcLevelCell(lvl).zw, h)));
}

fn lcSpanRatio(lvl: u32, xy: vec2f) -> f32 {
  let d = abs(xy - lcLevelCenter(lvl).xy);
  return max(d.x, d.y) / lcLevelGeom(lvl).x;
}

fn lcLevel(xy: vec2f) -> u32 {
  for (var i = 0u; i < 4u; i++) {
    if (lcSpanRatio(i, xy) < 1.0) { return i; }
  }
  return 4u;
}

fn lcPrimaryDir() -> vec3f {
  return select(uc.moonDirLux.xyz, uc.sunDirLux.xyz, lc.optics.w > 0.5);
}

fn lcHashU32(v: u32) -> u32 {
  let a = (v ^ (v >> 16u)) * 0x7feb352du;
  let b = (a ^ (a >> 15u)) * 0x846ca68bu;
  return b ^ (b >> 16u);
}

fn lcSeed(cid: vec2i, salt: u32) -> u32 {
  return lcHashU32(lcHashU32(bitcast<u32>(cid.x) ^ salt) + bitcast<u32>(cid.y) * 0x9e3779b9u);
}

fn lcHash4u(seed: u32, idx: u32) -> vec4f {
  let s = seed + idx * 0x9e3779b9u;
  let v = vec4u(lcHashU32(s), lcHashU32(s + 1u), lcHashU32(s + 2u), lcHashU32(s + 3u));
  return vec4f(v >> vec4u(8u)) / 16777216.0;
}

fn lcHashCell4(cid: vec2i, salt: u32) -> vec4f {
  return lcHash4u(lcSeed(cid, salt), 0u);
}

fn lcRot2(p: vec2f, ang: f32) -> vec2f {
  return mzRotate2(p, vec2f(cos(ang), sin(ang)));
}

fn lcDot2(i: vec2i, d: vec2f) -> f32 {
  let h = lcSeed(i, lc.bakeMeta.z);
  let g = vec2f(vec2u(h, h >> 16u) & vec2u(65535u)) - 32767.5;
  return dot(normalize(g), d);
}

fn lcGrad2(p: vec2f) -> f32 {
  let i = vec2i(floor(p));
  let f = fract(p);
  let w = f * f * (3.0 - 2.0 * f);
  let a = mix(lcDot2(i, f), lcDot2(i + vec2i(1, 0), f - vec2f(1, 0)), w.x);
  let b = mix(lcDot2(i + vec2i(0, 1), f - vec2f(0, 1)), lcDot2(i + vec2i(1), f - 1.0), w.x);
  return 1.6 * mix(a, b, w.y);
}

fn lcGrad2Fbm(p: vec2f, octaves: i32) -> f32 {
  var q = p;
  var v = 0.0;
  var a = 0.67;
  for (var i = 0; i < octaves; i++) {
    v += a * lcGrad2(q);
    q = mzRotate2(q, vec2f(0.8, 0.6)) * 2.07 + vec2f(9.3, -7.1);
    a *= 0.5;
  }
  return v;
}

fn lcDot3(i: vec3i, d: vec3f) -> f32 {
  let h = lcSeed(i.xy, lc.bakeMeta.z ^ (bitcast<u32>(i.z) * 0x85ebca6bu));
  let g = vec3f(vec3u(h, h >> 10u, h >> 20u) & vec3u(1023u)) - 511.5;
  return dot(normalize(g), d);
}

fn lcGrad3(p: vec3f) -> f32 {
  let i = vec3i(floor(p));
  let f = fract(p);
  let w = f * f * (3.0 - 2.0 * f);
  var v = 0.0;
  for (var k = 0; k < 8; k++) {
    let j = vec3i(k & 1, (k >> 1u) & 1, k >> 2u);
    let a = select(1.0 - w, w, j == vec3i(1));
    v += a.x * a.y * a.z * lcDot3(i + j, f - vec3f(j));
  }
  return 1.6 * v;
}

// The last three components differentiate the compact cubic inside its support.
fn lcThermalKernel(p: vec3f, center: vec3f, invRadius: vec3f, amp: f32) -> vec4f {
  let d = (p - center) * invRadius;
  let t = max(0.0, 1.0 - dot(d, d));
  return amp * t * t * vec4f(t, -6.0 * d * invRadius);
}

fn lcSmin(a: f32, b: f32, k: f32) -> f32 {
  return -mzSmoothMax(-a, -b, k);
}

fn lcEncodeSignedD(d: f32, band: f32) -> f32 {
  return clamp(0.5 + d / (2.0 * band), 0.0, 1.0);
}

fn lcDecodeSignedD(v: f32, band: f32) -> f32 {
  return (v - 0.5) * (2.0 * band);
}

fn lcEncodeSigma(v: f32) -> f32 {
  return clamp(v / 0.040, 0.0, 1.0);
}

fn lcDecodeSigma(v: f32) -> f32 {
  return v * 0.040;
}

fn lcMacroModel() -> u32 {
  return u32(lc.reserved.y + 0.5);
}

// Fast 3D convex spherical-dome Worley (1 - r^2, zero sqrt): smooth rounded cumulus billows for continuous 3D fields!
fn lcDomeWorley3(p: vec3f, salt: u32) -> f32 {
  let base = vec3i(floor(p));
  let f = fract(p);
  var minSq = 9.0;
  for (var dz = -1; dz <= 1; dz++) {
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        let cid = base + vec3i(dx, dy, dz);
        let s = lcSeed(cid.xy, salt ^ (bitcast<u32>(cid.z) * 0x85ebca6bu));
        let h = lcHash4u(s, 0u);
        let diff = vec3f(f32(dx), f32(dy), f32(dz)) + (0.10 + 0.80 * h.xyz) - f;
        minSq = min(minSq, dot(diff, diff));
      }
    }
  }
  return clamp(1.0 - minSq * 1.12, 0.0, 1.0);
}

// Model 0 (`plume` — physical convective boundary layer weather: fair-weather & deep convective thermal clusters).
fn lcWeatherPlume(amPos: vec2f) -> vec4f {
  let wind = lc.windShear.xy;
  let crossW = vec2f(-wind.y, wind.x);
  // Gentle 2-stage fluid warp preserves sweeping 25-50 km synoptic cloud continents & wide clean blue straits!
  let w1 = vec2f(
    lcGrad2(amPos / 68000.0 + vec2f(2.7, -4.1)),
    lcGrad2(amPos / 68000.0 + vec2f(-5.3, 6.9))
  );
  let p1 = amPos + w1 * 6200.0;
  let w2 = vec2f(
    lcGrad2(p1 / 24000.0 + vec2f(7.1, 1.8)),
    lcGrad2(p1 / 24000.0 + vec2f(-3.4, -8.2))
  );
  let p2 = p1 + w2 * 2100.0;
  let uv = vec2f(dot(p2, wind), dot(p2, crossW));
  let synoptic = 0.62 * lcGrad2(p1 / 84000.0) + 0.38 * lcGrad2(p2 / 36000.0);
  let cluster = 0.64 * lcGrad2(p2 / 22000.0 + vec2f(1.3, -2.1)) +
    0.36 * lcGrad2(p2 / 9600.0 + vec2f(-3.1, 4.4));
  let streets = lc.meteoB.w * lcGrad2(uv / vec2f(18000.0, 2900.0));
  let dryField = 0.64 * lcGrad2(uv / vec2f(54000.0, 14500.0) + 13.7) - 0.42 * synoptic;
  let dry = lc.windShear.w * smoothstep(0.08, 0.58, dryField);
  let conv = clamp(lc.anchorUp.w + 0.72 * synoptic + 0.38 * cluster + 0.44 * streets, 0.0, 1.0);
  let lcl = lc.meteoA.x + 75.0 * lcGrad2Fbm(p1 / 28000.0, 2);
  let lid = lcl + lc.meteoA.y * (0.86 + 0.28 * lcGrad2Fbm(p2 / 26000.0, 2));
  return vec4f(conv * (1.0 - dry), lcl, lid, dry);
}

// Model 1 (`fluid` — synoptic frontal & maritime cloud-bank weather, Tailfin + Gonchar continuous fluid field):
// 3-stage nested Gonchar fluid climate warp + Tailfin synoptic dry-break, regime-true breakup across
// Humilis / Mediocris / Congestus / Stratocumulus, and independent power-law cloud-top height field.
// Output: vec4f(coverage01, lclM, topAltM, tower01).
fn lcWeatherFluid(amPos: vec2f) -> vec4f {
  let wind = lc.windShear.xy;
  let crossW = vec2f(-wind.y, wind.x);
  let p0 = amPos + vec2f(-9000.0, 13000.0);
  // Stage 1: Synoptic flow mask (~58 km atmospheric front curves)
  let m = vec2f(
    lcGrad2(p0 / 58000.0 + vec2f(3.1, -5.7)),
    lcGrad2(p0 / 58000.0 + vec2f(-8.4, 2.3))
  );
  let pBody = p0 + m * 10000.0;
  // Stage 2: Mesoscale curving bay & cumulus archipelago warp (~19 km)
  let b = vec2f(
    lcGrad2(pBody / 19000.0 + vec2f(-4.3, 8.9)),
    lcGrad2(pBody / 19000.0 + vec2f(9.7, -6.1))
  );
  let pWisp = pBody + b * 2900.0;
  let uv = vec2f(dot(pBody, wind), dot(pBody, crossW));

  let stratW = smoothstep(0.56, 0.86, lc.meteoA.z);
  let shallowW = (1.0 - smoothstep(560.0, 1020.0, lc.meteoA.y)) * (1.0 - stratW);
  let deepW = smoothstep(1450.0, 2050.0, lc.meteoA.y) * (1.0 - stratW);
  let medW = clamp(1.0 - stratW - shallowW - deepW, 0.0, 1.0);

  let synoptic = clamp(0.50 + 0.56 * (0.52 * lcGrad2(p0 / 54000.0) + 0.48 * lcGrad2(pBody / 26000.0)), 0.0, 1.0);
  let dryBreak = smoothstep(0.20, 0.66, synoptic);

  // Regime-true real-weather horizontal organization:
  // - Stratocumulus/Stratus: broad continuous marine cloud sheet with sweeping clear bays
  // - Congestus: frontal cloud belt punctuated by strong mesoscale convective bands & clear troughs
  // - Mediocris: post-frontal broken maritime cumulus chains & islands (distinctly fractured from solid slab!)
  // - Humilis: shallow fair-weather coastal cumulus patches & loose puffs
  let sheetField = clamp(
    0.50 + 0.58 * (
      0.52 * lcGrad2(pBody / 14500.0 + vec2f(2.1, -3.4)) +
      0.32 * lcGrad2(pWisp / 6200.0 + vec2f(-5.3, 1.9)) +
      0.16 * lcGrad2(pWisp / 2800.0 + vec2f(4.7, 6.2))
    ),
    0.0, 1.0
  );
  let islandField = clamp(
    0.50 + 0.68 * (
      0.42 * lcGrad2(pWisp / 6600.0 + vec2f(-3.8, 5.2)) +
      0.38 * lcGrad2(pWisp / 3300.0 + vec2f(6.1, -2.7)) +
      0.20 * lcGrad2(pWisp / 1650.0 + vec2f(-1.9, -4.8))
    ),
    0.0, 1.0
  );
  let puffField = clamp(
    0.50 + 0.72 * (
      0.46 * lcGrad2(pWisp / 3600.0 + vec2f(2.9, -6.1)) +
      0.54 * lcGrad2(pWisp / 1750.0 + vec2f(-6.4, 3.1))
    ),
    0.0, 1.0
  );

  // Frontal convective breakup cuts clear-air straits inside the giant front for Mediocris/Congestus while Stratocumulus stays continuous!
  let cluster =
    stratW * sheetField +
    deepW * (0.58 * sheetField + 0.42 * islandField) +
    medW * (0.34 * sheetField + 0.66 * islandField) +
    shallowW * (0.28 * islandField + 0.72 * puffField);
  let streets = lc.meteoB.w * 0.30 * lcGrad2(uv / vec2f(18000.0, 3100.0));
  let synWeight = stratW * 0.34 + deepW * 0.22 + medW * 0.14 + shallowW * 0.10;
  let dryGain = mix(0.26, 0.38, stratW);
  let rawCov = cluster * (dryGain + (1.0 - dryGain) * dryBreak) + synWeight * synoptic + streets;
  let thresh = mix(0.84, 0.22, clamp(lc.anchorUp.w, 0.0, 1.0));
  let cov = clamp((rawCov - thresh) / mix(0.36, 0.40, stratW), 0.0, 1.0);

  // Convective turret height field: punchy 2.5-6 km Congestus domes rising sharply above lower frontal shelves!
  let towerRaw = clamp(
    0.50 + 0.70 * (
      0.34 * lcGrad2(pBody / 9600.0 + vec2f(-7.2, 4.1)) +
      0.42 * lcGrad2(pWisp / 4200.0 + vec2f(3.8, -5.9)) +
      0.24 * lcGrad2(pWisp / 2100.0 + vec2f(-2.4, 7.3))
    ),
    0.0, 1.0
  );
  let tower = clamp((towerRaw - 0.14) / 0.72, 0.0, 1.0);
  let lcl = lc.meteoA.x + 50.0 * lcGrad2Fbm(pBody / 26000.0, 2);
  // Independent Tailfin height power-law: Congestus punches crisp multi-level convective domes; Mediocris stays mid-rolling; Stratocumulus stays level deck!
  let heightSignal = clamp(mix(0.68, 0.80, deepW) * tower + mix(0.22, 0.14, deepW) * cov + 0.08 * dryBreak, 0.0, 1.0);
  let topFrac = mix(0.24, 1.0, pow(heightSignal, mix(1.45, 1.85, deepW)));
  let topAlt = lcl + lc.meteoA.y * mix(topFrac, 0.84 + 0.16 * tower, stratW);
  return vec4f(cov, lcl, topAlt, tower);
}

// Dispatch active macro weather model (0 = plume thermal clusters, 1 = fluid synoptic frontal & maritime cloud banks).
fn lcWeather(amPos: vec2f) -> vec4f {
  if (lcMacroModel() == 1u) { return lcWeatherFluid(amPos); }
  return lcWeatherPlume(amPos);
}
