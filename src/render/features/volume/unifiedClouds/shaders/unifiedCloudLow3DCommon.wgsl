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

const LC_CASCADE_BLEND_START: f32 = 0.85;
const LC_CASCADE_SAFE_MAX: f32 = 0.985;

fn lcWinLo() -> f32 {
  return select(0.0, lc.reserved.z, lc.reserved.w > lc.reserved.z + 100.0);
}

fn lcWinHi() -> f32 {
  return select(lc.anchorNorth.w, lc.reserved.w, lc.reserved.w > lc.reserved.z + 100.0);
}

fn lcWinSpan() -> f32 {
  return max(100.0, lcWinHi() - lcWinLo());
}

// Tightened per-level signed-distance band (> 150 m brick halo) cuts 8-bit quantization step 2x-4x on L1..L3 (Carbon P0-2).
fn lcBand(lvl: u32) -> f32 {
  let cap = select(512.0, select(384.0, select(256.0, 192.0, lvl == 0u), lvl == 1u), lvl == 2u);
  return min(lcLevelGeom(lvl).z, cap);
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

// Exact ground-clipped two-interval shell intersections (Carbon P1-3 + Solar-System #3):
// Returns vec4f(seg0Start, seg0End, seg1Start, seg1End) so rays clipping below hMin without hitting Earth
// preserve the far-horizon cloud re-entry interval instead of popping away when crossing hMin!
fn lcShellIntervals(rayDir: vec3f, hMin: f32, hMax: f32) -> vec4f {
  let top = ucSphereRoots(rayDir, hMax);
  if (top.y <= 0.0) { return vec4f(0.0); }
  let gnd = ucSphereRoots(rayDir, 0.0);
  let obsH = lc.camRelAnchor.w;
  let gndEnd = select(
    select(1e30, gnd.x, gnd.x >= 0.0),
    select(0.0, 1e30, dot(rayDir, uc.cameraUp.xyz) > 0.0),
    obsH < 0.0
  );
  let outerStart = max(0.0, top.x);
  let outerEnd = min(top.y, gndEnd);
  if (outerEnd <= outerStart) { return vec4f(0.0); }
  if (hMin <= 0.0) { return vec4f(outerStart, outerEnd, 0.0, 0.0); }
  let bot = ucSphereRoots(rayDir, hMin);
  if (bot.y <= outerStart || bot.x >= outerEnd) {
    return vec4f(outerStart, outerEnd, 0.0, 0.0);
  }
  let gapStart = max(outerStart, bot.x);
  let gapEnd = min(outerEnd, bot.y);
  return vec4f(outerStart, gapStart, gapEnd, outerEnd);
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

// Z endpoints lie on texel centres mapped tightly across the dynamic active cloud window [lcWinLo, lcWinHi] (Carbon P0-2).
fn lcStackZ(zr: vec2i, h: f32) -> f32 {
  let u = clamp((h - lcWinLo()) / lcWinSpan(), 0.0, 1.0);
  return f32(zr.x) + u * f32(zr.y - 1) + 0.5;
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
    if (lcSpanRatio(i, xy) < LC_CASCADE_SAFE_MAX) { return i; }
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

// Smooth organic 2D convex dome field (pure rounded 1 - r^2 pillows, ZERO polygonal d2-d1 cobblestone cracks!).
fn lcSmoothPillows2(p: vec2f, salt: u32) -> f32 {
  let base = vec2i(floor(p));
  let f = fract(p);
  var minSq = 9.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let cid = base + vec2i(dx, dy);
      let h = lcHash4u(lcSeed(cid, salt), 0u);
      let diff = vec2f(f32(dx), f32(dy)) + (0.12 + 0.76 * h.xy) - f;
      minSq = min(minSq, dot(diff, diff));
    }
  }
  return clamp(1.0 - minSq * 1.05, 0.0, 1.0);
}

// Model 1 (`fluid` — dual-mode continuous synoptic & convective weather field):
//   - Stratiform branch: organic undulating marine Stratocumulus billows (zero polygonal cracks!) + curved ocean bays,
//     vs unbroken StratusOvercast veiled sky deck when dryStrength == 0.
//   - Convective branch: broad rounded-dome Congestus massifs (2.5-5 km wide plateaus/towers, ZERO pointy cones!),
//     broken maritime Mediocris clusters (1.5-4 km), and separated fair-weather Humilis puffs (0.8-1.8 km, ZERO Swiss-cheese webs).
// Output: vec4f(coverage01, lclM, topAltM, tower01).
fn lcWeatherFluid(amPos: vec2f) -> vec4f {
  let wind = lc.windShear.xy;
  let crossW = vec2f(-wind.y, wind.x);
  let p0 = amPos + vec2f(-9000.0, 13000.0);
  // Stage 1: Synoptic flow mask (~52 km atmospheric front & convergence curvature)
  let m = vec2f(
    lcGrad2(p0 / 52000.0 + vec2f(3.1, -5.7)),
    lcGrad2(p0 / 52000.0 + vec2f(-8.4, 2.3))
  );
  let pBody = p0 + m * 9200.0;
  // Stage 2: Mesoscale bay & convective line warp (~15 km)
  let b = vec2f(
    lcGrad2(pBody / 15000.0 + vec2f(-4.3, 8.9)),
    lcGrad2(pBody / 15000.0 + vec2f(9.7, -6.1))
  );
  let pWisp = pBody + b * 2300.0;
  let uv = vec2f(dot(pBody, wind), dot(pBody, crossW));

  let spread = lc.meteoA.z;
  let dryStr = lc.windShear.w;
  let cineW = step(0.5, lc.reserved.x);
  let stratW = smoothstep(0.56, 0.86, spread);
  // StratusOvercast: spread == 1.0 & dryStrength == 0; Stratocumulus: spread ~ 0.88 & dryStrength > 0.
  let overcastW = smoothstep(0.92, 0.99, spread) * (1.0 - smoothstep(0.02, 0.16, dryStr));
  let scW = stratW * (1.0 - overcastW);
  let shallowW = (1.0 - smoothstep(560.0, 1020.0, lc.meteoA.y)) * (1.0 - stratW);
  let deepW = smoothstep(1450.0, 2050.0, lc.meteoA.y) * (1.0 - stratW);
  let medW = clamp(1.0 - stratW - shallowW - deepW, 0.0, 1.0);

  let synoptic = clamp(0.50 + 0.56 * (0.54 * lcGrad2(p0 / 48000.0) + 0.46 * lcGrad2(pBody / 21000.0)), 0.0, 1.0);
  let dryBreak = mix(1.0, smoothstep(0.18, 0.68, synoptic), clamp(dryStr * 1.15 + 0.15 * (1.0 - overcastW), 0.0, 1.0));

  // 1) Overcast uniform sheet (Stratus nebulosus: gentle long-wave undulation, zero clear bays)
  let ovSheet = clamp(
    0.64 + 0.30 * (0.62 * lcGrad2(pBody / 16000.0 + vec2f(1.4, -2.8)) + 0.38 * lcGrad2(pWisp / 6400.0 + vec2f(-3.1, 4.2))),
    0.0, 1.0
  );
  // 2) Organic marine Stratocumulus: fluid-warped undulating billows + rounded pillows (ZERO cobblestone tile cracks!)
  let scMacro = clamp(
    0.50 + 0.56 * (0.54 * lcGrad2(pBody / 14500.0 + vec2f(2.1, -3.4)) + 0.46 * lcGrad2(pWisp / 5600.0 + vec2f(-5.3, 1.9))),
    0.0, 1.0
  );
  let scSwell = clamp(
    0.50 + 0.62 * (0.58 * lcGrad2(pWisp / 2800.0 + vec2f(3.7, -1.9)) + 0.42 * lcGrad2(pWisp / 1450.0 + vec2f(-2.6, 5.1))),
    0.0, 1.0
  );
  let scPillows = 0.65 * lcSmoothPillows2(pWisp / 2600.0 + vec2f(1.7, -3.2), lc.bakeMeta.z ^ 0x51a7u) +
    0.35 * scSwell;
  let scField = clamp(scMacro * (0.76 + 0.28 * scSwell) + 0.14 * (scPillows - 0.45), 0.0, 1.0);

  // 3) Congestus: sweeping synoptic convergence belts hosting bold 2.5-5 km rounded cumulus massifs + clean wide valleys
  let conBelt = clamp(
    0.50 + 0.62 * (0.54 * lcGrad2(pBody / 14000.0 + vec2f(2.1, -3.4)) + 0.46 * lcGrad2(pWisp / 5800.0 + vec2f(-5.3, 1.9))),
    0.0, 1.0
  );
  let conMassif = clamp(
    0.50 + 0.68 * (0.60 * lcGrad2(pWisp / 3400.0 + vec2f(-3.6, 5.1)) + 0.40 * lcGrad2(pWisp / 1850.0 + vec2f(4.8, -2.9))),
    0.0, 1.0
  );
  let conField = clamp(0.48 * conBelt + 0.56 * conMassif, 0.0, 1.0);

  // 4) Mediocris: broken cumulus clusters & curved bands (1.8-4.5 km) with clean sky channels
  let medField = clamp(
    0.50 + 0.68 * (
      0.38 * lcGrad2(pWisp / 4800.0 + vec2f(-3.8, 5.2)) +
      0.38 * lcGrad2(pWisp / 2350.0 + vec2f(6.1, -2.7)) +
      0.24 * lcGrad2(pWisp / 1250.0 + vec2f(-1.9, -4.8))
    ),
    0.0, 1.0
  );

  // 5) Humilis: cleanly separated fair-weather cotton puffs (0.8-1.8 km solid domes, ZERO Swiss-cheese webs!)
  let humBelt = clamp(0.50 + 0.58 * lcGrad2(pBody / 12000.0 + vec2f(1.8, -4.3)), 0.0, 1.0);
  let humDomes = 0.60 * lcSmoothPillows2(pWisp / 1850.0 + vec2f(2.9, -6.1), lc.bakeMeta.z ^ 0x2d49u) +
    0.40 * clamp(0.50 + 0.64 * lcGrad2(pWisp / 1400.0 + vec2f(-6.4, 3.1)), 0.0, 1.0);
  let humField = clamp(humDomes * (0.42 + 0.72 * humBelt), 0.0, 1.0);

  let cluster =
    overcastW * ovSheet +
    scW * scField +
    deepW * conField +
    medW * medField +
    shallowW * humField;
  let streets = lc.meteoB.w * 0.34 * lcGrad2(uv / vec2f(14000.0, 2200.0));
  let synWeight = overcastW * 0.24 + scW * 0.26 + deepW * 0.14 + medW * 0.10 + shallowW * 0.06;
  let dryGain = mix(0.20, 0.44, scW) + overcastW * 0.56;
  let rawCov = cluster * (dryGain + (1.0 - dryGain) * dryBreak) + synWeight * synoptic + streets;
  let baseCov = clamp(lc.anchorUp.w, 0.0, 1.0);
  let thresh = mix(
    mix(0.84, 0.22, baseCov),
    mix(0.54, 0.06, baseCov),
    overcastW
  );
  let cov = clamp((rawCov - thresh) / mix(0.35, 0.42, stratW), 0.0, 1.0);

  // Broad rounded-dome convective massif height field (L = 4400 / 2200 m + plateau S-curve -> ZERO pointy meringue cones!)
  let turretRaw = clamp(
    0.50 + 0.68 * (
      0.52 * lcGrad2(pWisp / 4400.0 + vec2f(-7.2, 4.1)) +
      0.34 * lcGrad2(pWisp / 2200.0 + vec2f(3.8, -5.9)) +
      0.14 * lcGrad2(pWisp / 1200.0 + vec2f(-2.4, 7.3))
    ),
    0.0, 1.0
  );
  let tower = smoothstep(0.18, 0.78, turretRaw);
  let lcl = lc.meteoA.x + 38.0 * lcGrad2Fbm(pBody / 22000.0, 2);

  // Broad dome + central turret overshoot: softer foothill taper avoids cliff walls; pow tail avoids flat mesa tops!
  let edgeTaper = smoothstep(0.0, mix(0.42, 0.20, cineW), cov);
  let heightSignal = clamp(mix(0.62, 0.70, deepW) * tower + mix(0.32, 0.24, deepW) * cov + 0.06 * dryBreak, 0.0, 1.0);
  let domePlateau = 0.76 * smoothstep(0.12, 0.76, heightSignal) + 0.24 * pow(max(1e-4, heightSignal), 2.2);
  let minFrac = mix(0.10, 0.26, cineW);
  let convFrac = mix(minFrac, 1.0, domePlateau) * edgeTaper;
  let stratFrac = mix(0.76 + 0.24 * scPillows, 0.88 + 0.12 * ovSheet, overcastW);
  let topAlt = lcl + lc.meteoA.y * mix(convFrac, stratFrac, stratW);
  return vec4f(cov, lcl, topAlt, mix(tower, scPillows, scW));
}

// Dispatch active macro weather model (0 = plume thermal clusters, 1 = fluid synoptic frontal & maritime cloud banks).
fn lcWeather(amPos: vec2f) -> vec4f {
  if (lcMacroModel() == 1u) { return lcWeatherFluid(amPos); }
  return lcWeatherPlume(amPos);
}
