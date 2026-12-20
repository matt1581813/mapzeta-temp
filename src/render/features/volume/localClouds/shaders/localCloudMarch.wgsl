// One low shell. Two diagonal phases cover the pixel lattice over successive frames.
struct LcMarchOut {
  @location(0) color: vec4f,
  @location(1) distM: f32,
};

struct LcShellSegs {
  s0: vec2f,
  s1: vec2f,
};

fn lcCloudShellSegments(dir: vec3f, baseAltM: f32, topAltM: f32, maxDistM: f32) -> LcShellSegs {
  let gnd = lcSphereRoots(dir, 0.0);
  let gndLimit = select(maxDistM, min(maxDistM, gnd.x), gnd.x > 0.0);
  let outer = lcSphereRoots(dir, topAltM);
  if (outer.y <= 0.0) {
    return LcShellSegs(vec2f(0.0), vec2f(0.0));
  }
  let tOuter0 = max(0.0, outer.x);
  let tOuter1 = min(gndLimit, outer.y);
  if (tOuter1 <= tOuter0) {
    return LcShellSegs(vec2f(0.0), vec2f(0.0));
  }
  let inner = lcSphereRoots(dir, baseAltM);
  if (inner.y <= tOuter0 || inner.x >= tOuter1) {
    return LcShellSegs(vec2f(tOuter0, tOuter1), vec2f(0.0));
  }
  if (inner.x <= tOuter0) {
    return LcShellSegs(vec2f(min(tOuter1, inner.y), tOuter1), vec2f(0.0));
  }
  let seg0 = vec2f(tOuter0, min(tOuter1, inner.x));
  let seg1 = select(vec2f(0.0), vec2f(inner.y, tOuter1), inner.y < tOuter1);
  return LcShellSegs(seg0, seg1);
}

fn lcPathTransmittanceRgb(dir: vec3f, distM: f32) -> vec3f {
  let dKm = distM * 0.001;
  let h0 = max(0.0, lcHeightAt(dir * (distM * 0.211324865)) * 0.001);
  let h1 = max(0.0, lcHeightAt(dir * (distM * 0.788675135)) * 0.001);
  let avgExt = (lcAtmExtinction(lcAtmDensity(h0)) + lcAtmExtinction(lcAtmDensity(h1))) * 0.5;
  return exp(-avgExt * dKm);
}

// Integrate in metres. Allocate intervals in log distance, with a linear tail
// matched in value and derivative to keep distant intervals bounded.
fn lcWork(t: f32) -> f32 {
  return log2(1.0 + min(t, 24000.0) / 160.0) + max(0.0, t - 24000.0) * (1.44269504 / 24160.0);
}

fn lcRange(work: f32) -> f32 {
  let knee = log2(151.0);
  return 160.0 * (exp2(min(work, knee)) - 1.0) + max(0.0, work - knee) * (24160.0 / 1.44269504);
}

// Bound the altitude over the portion of the ray inside this weather cell.
// Radial height is convex, with second derivative at most 1 / planet radius.
fn lcEmptyRun(p: vec3f, dir: vec3f, grid: vec2f, rate: vec2f, lengthM: f32) -> f32 {
  if (any(grid < vec2f(0.0)) || any(grid >= vec2f(LC_GRID))) {
    return 0.0;
  }
  let bounds = textureLoad(lcColumns, vec2i(grid), 0).yz * lc.cloudGeom.y;
  let h = lcHeightAt(p) - lc.cloudGeom.x;
  if (h >= bounds.x && h <= bounds.y) {
    return 0.0;
  }
  let edge = select(fract(grid), vec2f(1.0) - fract(grid), rate > vec2f(0.0));
  let exitM = edge / max(abs(rate), vec2f(1e-10));
  let run = min(lengthM, min(exitM.x, exitM.y));
  let up = normalize(lc.localUp.xyz + p / (lc.planet.x + lc.camForward.w));
  let slope = dot(up, dir);
  if (h < bounds.x) {
    return min(run, (bounds.x - h) / max(1e-7, slope + 0.5 * run / lc.planet.x));
  }
  return min(run, (h - bounds.y) / max(1e-7, -slope));
}

fn lcJitter(pixel: vec2u) -> vec2f {
  let block = pixel >> vec2u(6u);
  let seed = (block.x * 73u + block.y * 151u + 97u) * 2654435761u;
  let shift = vec2u(seed >> 18u, (seed ^ (seed >> 11u)) >> 7u);
  let addr = (pixel + shift) & vec2u(63u);
  let blue = textureLoad(lcBlueNoiseTex, vec2i(addr), 0).ra;
  let cycle = floor(lc.localUp.w * 0.5);
  return fract(blue + fract(cycle * vec2f(0.754877666, 0.569840291)));
}

fn lcDensity(m: LcMacroField, foot: f32, detail: f32) -> f32 {
  if (!m.valid) {
    return 0.0;
  }
  let closeW = 1.0 - smoothstep(10.0, 26.0, foot);
  let towerW = smoothstep(0.16, 0.56, m.hCol) * (1.0 - m.calmSheet);
  let towerClose = closeW * towerW;
  let hard = saturate(0.42 * m.convection + 0.24 * m.cloudType + 0.22 * m.heroSeed
                    + 0.34 * smoothstep(0.20, 0.62, m.hCol) - 0.54 * m.calmSheet);
  let edge = 1.0 - smoothstep(0.16, mix(0.46, 0.54, towerClose), min(m.mass, m.base));
  let strength = detail * edge * (1.0 - 0.84 * m.calmSheet);
  var mass = m.mass;
  var base = m.base;
  let lod = log2(max(1.0, foot * (32.0 / 315.0)));
  let amount = strength * (1.0 - smoothstep(2.6, 4.0, lod));
  if (amount > 0.001) {
    let flow = lc.cloudFlow.xyz;
    let curl = lcCurlSample((m.q.xz + flow.xz * 0.045) / 1380.0 + vec2f(0.14, -0.11) * m.hCol);
    let tower = smoothstep(0.05, 0.52, m.hCol);
    let warp = vec3f(curl.x, curl.z * 0.38, curl.y) * mix(72.0, 44.0, tower);
    let q = m.q + warp + (m.billow.gar - vec3f(0.48)) * vec3f(55.0, -32.0, 45.0);
    let mid = lcDetailGrain4((q.yzx + flow.yzx * 0.08) / 315.0 + vec3f(0.18, 0.27, 0.09), lod);
    var carve = mix(dot(mid.ga - vec2f(0.49), vec2f(0.14, 0.115)),
                    dot(mid.rg - vec2f(0.49), vec2f(0.20, 0.105)), tower * (0.5 + 0.5 * hard));
    let fineLod = log2(max(1.0, foot / 3.0));
    let fine = 1.0 - smoothstep(1.85, 3.45, fineLod);
    if (fine > 0.001) {
      let wisp = lcDetailGrain4((q.zxy + flow.zxy * 0.18 + vec3f(curl.z, mid.b - 0.5, curl.w) * 28.0)
                                / 96.0 + vec3f(0.07, 0.53, 0.31), fineLod);
      let lobeBoost = 1.0 + 0.24 * towerClose;
      carve += dot(wisp.gba - vec3f(0.49), vec3f(0.048, 0.035, 0.024)) * fine * lobeBoost;
      let rim = (1.0 - smoothstep(0.04, 0.16, min(mass, base))) * (1.0 - smoothstep(2.0, 6.2, foot));
      if (rim > 0.001) {
        let fringe = lcDetailGrain4((q + flow * 0.11 + (wisp.rgb - vec3f(0.5)) * 14.0)
                                     / vec3f(48.0, 40.0, 42.0), log2(max(1.0, foot * 0.66)));
        carve += dot(fringe.gba - vec3f(0.49), vec3f(0.024, 0.013, 0.010)) * rim * lobeBoost;
      }
    }
    mass += amount * carve * (0.62 + m.hCol * 0.92);
    base += amount * (0.22 * carve + 0.052 * (mid.g - 0.49));
  }
  let crisp = saturate(hard * (0.78 + 0.22 * closeW) + 0.18 * towerClose);
  let body = smoothstep(mix(-0.046, -0.013, crisp), mix(0.242, 0.122, crisp), mass);
  return body * smoothstep(-0.042, 0.154 - 0.036 * m.convection, base)
       * (1.0 - smoothstep(0.88, 1.0, m.hCol)) * m.condensation;
}

fn lcHgPhase(cosTheta: f32, g: f32) -> f32 {
  let g2 = g * g;
  let denom = max(1e-3, 1.0 + g2 - 2.0 * g * cosTheta);
  return (1.0 - g2) / (4.0 * MZ_PI * denom * sqrt(denom));
}

fn lcLobes(mu: f32, scale: f32) -> f32 {
  return mix(lcHgPhase(mu, -0.24 * scale), lcHgPhase(mu, 0.66 * scale), 0.70);
}

// The coarse volume carries long paths. A local directional derivative of the
// same displaced billow supplies relief at scales below one weather texel.
fn lcRadiance(p: vec3f, h: f32, m: LcMacroField, rho: f32, dir: vec3f,
              phases: vec4f, silver: f32, trans: f32, t: f32, absorb: f32) -> vec3f {
  let grid = lcGridPos(p);
  let cover = lcCacheWeight(grid);
  let up = normalize(lc.localUp.xyz + p / (lc.planet.x + lc.camForward.w));
  let mu = dot(dir, up);
  let depth = lc.cloudGeom.y;
  let remain = max(0.0, m.localTop - h) * depth;
  let quality = smoothstep(0.035, 0.32, trans) * (1.0 - smoothstep(16000.0, 38000.0, t));
  var light = vec4f(0.0);
  if (cover < 1.0) {
    let reach = min(8200.0, remain / max(0.06, mu));
    var tau = rho * min(reach, 180.0) * absorb;
    if (quality > 0.001) {
      let probe = p + dir * (reach * 0.38);
      let probeH = (lcHeightAt(probe) - lc.cloudGeom.x) / depth;
      let d = lcMacroDensityOnly(probe, probeH, max(36.0, reach * 0.25) / lc.cloudGeom.z);
      tau = mix(tau, (0.23 * rho + 0.77 * d) * reach * absorb, quality);
    }
    let topTau = rho * remain * absorb * 0.64;
    light = vec4f(tau, topTau, 1.0 / (1.0 + topTau * 0.24), rho);
  }
  if (cover > 0.0) {
    let cached = textureSampleLevel(lcLighting, lcClampLinear, vec3f(grid / LC_GRID, h), 0.0);
    light = mix(light, cached, cover);
  }
  let belly = 1.0 - smoothstep(0.25, 0.82, m.hCol);
  var relief = 0.0;
  var lobeShadow = 0.0;
  let crownClose = smoothstep(0.18, 0.56, m.hCol) * (1.0 - m.calmSheet)
                 * (1.0 - smoothstep(4200.0, 12000.0, t)) * smoothstep(0.05, 0.28, trans);
  if (quality > 0.001) {
    let sunEnu = vec3f(dot(dir, lc.localEast.xyz), mu, dot(dir, lc.localNorth.xyz));
    let enu = vec3f(sunEnu.x, mu + 0.42, sunEnu.z);
    let next = lcCloudGrain4(lcBillowUv(m.q + enu * 92.0), 0.7);
    relief = dot(m.billow.ra - next.ra, vec2f(1.42, 0.78)) * quality;
    // Add smooth mesoscale (~440 m) undulatus/stratocumulus roll relief on close/mid thick cloud undersides
    // so solid overcast decks show true 3D under-deck billows without high-frequency surface grit.
    let bellyClose = belly * (1.0 - smoothstep(10000.0, 22000.0, t)) * smoothstep(0.02, 0.22, trans);
    if (bellyClose > 0.03) {
      let rollUv = (m.q + lc.cloudFlow.xyz * 0.05) / 440.0 + vec3f(0.31, 0.17, 0.63);
      let rollA = lcDetailGrain4(rollUv, 0.96);
      let rollB = lcDetailGrain4(rollUv + enu * (76.0 / 440.0), 0.96);
      let rollGrad = dot(rollA.rg - rollB.rg, vec2f(1.30, 0.74)) + (rollA.r - 0.5) * 0.44;
      relief += rollGrad * bellyClose * 0.94;
    }
    // Sub-texel cauliflower-lobe sun-facing self-shadowing & crease AO on close/mid convective crowns.
    if (crownClose > 0.04) {
      let lobeLod = clamp(log2(max(1.0, t * 0.00055)), 0.45, 1.65);
      let lobeUv = (m.q + lc.cloudFlow.xyz * 0.08) / 230.0 + vec3f(0.18, 0.27, 0.09);
      let lobeHere = lcDetailGrain4(lobeUv, lobeLod);
      let lobeSun = lcDetailGrain4(lobeUv + sunEnu * (48.0 / 230.0), lobeLod);
      lobeShadow = dot(lobeSun.rg - lobeHere.rg, vec2f(1.52, 0.88)) * crownClose;
    }
  }
  let correction = (rho - light.a) * min(115.0, remain) * absorb;
  let tau = max(0.0, light.x + correction - relief * 1.75 + lobeShadow * 2.65);
  let zenith = max(0.0, light.y + correction - relief * 1.15 * belly + max(0.0, lobeShadow) * 0.95);
  let phase = dot(phases, exp(-tau * vec4f(1.0, 0.36, 0.1296, 0.046656)))
            + silver * exp(-1.45 * tau);
  let direct = 3.35 * phase / (0.86 + 4.1 * phase);
  let side = light.z * (0.55 + 0.45 / (1.0 + 0.18 * tau));
  let diffuse = 0.48 * exp(-0.24 * zenith) + 0.32 / (1.0 + 0.12 * zenith)
              + 0.20 / (1.0 + 0.032 * zenith);
  let gradient = clamp(1.0 + 1.15 * relief - 0.22 * (rho - light.a), 0.38, 1.76);
  let creaseAo = clamp(1.0 - 0.26 * lobeShadow, 0.72, 1.16);
  let sky = (diffuse * (1.05 - 0.46 * belly) + side * (0.14 + 0.60 * belly))
          * mix(creaseAo, gradient, belly);
  let sun = lc.sunDirLux.w > 0.0;
  let flux = select(lc.moonColor.rgb * lc.moonDirLux.w, lc.sunColor.rgb * lc.sunDirLux.w, sun);
  let km = (lc.cloudGeom.x + h * depth) * 0.001;
  let beam = lcSampleTransmittance(km, mu) * flux;
  let ambient = lcSampleSkyIrradiance(km, mu) * flux;
  let bounce = lc.groundAlbedo.rgb * (beam * max(0.0, mu) + ambient)
             * (lc.moonColor.w * MZ_INV_PI * (0.14 + 0.72 * side) * belly);
  let cooled = mix(beam, vec3f(mzLuma(beam)), 0.40 * belly * (1.0 - exp(-0.22 * tau)));
  let skyColor = ambient * sky * mix(vec3f(1.0), vec3f(0.86, 0.95, 1.12), belly);
  return (cooled * direct + (skyColor + bounce) * MZ_INV_PI)
       * mix(vec3f(1.0), vec3f(0.56, 0.68, 0.84), lc.cloudWeather.y);
}

fn lcAerialBucket(bucket: vec4f, moment: f32, dir: vec3f, uv: vec2f) -> vec3f {
  if (bucket.a <= 0.0) {
    return vec3f(0.0);
  }
  let t = moment / bucket.a;
  let air = lcSampleAerialPerspective(uv, t);
  return bucket.rgb * lcPathTransmittanceRgb(dir, t) + air.inScatter * bucket.a;
}

@fragment
fn lcMarchFragmentMain(@builtin(position) pos: vec4f) -> LcMarchOut {
  let q = vec2u(pos.xy);
  let phase = (q.y + u32(lc.halfInfo.z)) & 1u;
  let pixel = min(vec2u(2u * q.x + phase, q.y), vec2u(lc.viewport.xy) - vec2u(1u));
  let full = vec2f(pixel) + vec2f(0.5);
  let dir = lcPixelDir(full);
  let base = lc.cloudGeom.x;
  let depth = lc.cloudGeom.y;
  let limit = mix(165000.0, 225000.0, smoothstep(3000.0, 16000.0, lc.camForward.w));
  let shell = lcCloudShellSegments(dir, base, base + depth, limit);
  let clear = LcMarchOut(vec4f(0.0), -1.0);
  if (shell.s0.x >= shell.s0.y || lc.cloudWeather.x <= 0.005) {
    return clear;
  }
  let random = lcJitter(pixel);
  let sun = select(lc.moonDirLux.xyz, lc.sunDirLux.xyz, lc.sunDirLux.w > 0.0);
  let mu = dot(dir, sun);
  let phases = vec4f(lcLobes(mu, 1.0), 0.47 * lcLobes(mu, 0.5),
                     0.2209 * lcLobes(mu, 0.25), 0.103823 * lcLobes(mu, 0.125));
  let silver = 0.105 * lcHgPhase(mu, 0.90);
  let absorb = lcCloudExtinctionCoeff();
  let angular = 2.0 * lc.camUp.w * lc.viewport.w;
  let origin = lcGridOrigin();
  let rate = vec2f(dot(dir, lc.localEast.xyz), dot(dir, lc.localNorth.xyz)) / (lc.cloudGeom.z * LC_PITCH);
  let normalStep = clamp(1.55 * depth / lc.cloudFlow.w, 12.0, 34.0);
  let verticalCap = 0.14 * depth / max(0.02, abs(dot(dir, lc.localUp.xyz)) + limit / lc.planet.x);
  var t = shell.s0.x;
  var end = shell.s0.y;
  var hasTail = shell.s1.y > shell.s1.x;
  let tailWork = lcWork(shell.s1.y) - lcWork(shell.s1.x);
  var trans = 1.0;
  var nearBucket = vec4f(0.0);
  var farBucket = vec4f(0.0);
  var moments = vec2f(0.0);
  const INTERVALS = 192;
  for (var i = 0; i < INTERVALS; i++) {
    if (t >= end) {
      if (!hasTail) {
        break;
      }
      t = shell.s1.x;
      end = shell.s1.y;
      hasTail = false;
    }
    // Reserve the rounding interval for the other segment. Refinement uses up to
    // four quadrature nodes inside this interval and never rewinds the frontier.
    let available = INTERVALS - i - select(0, 1, hasTail);
    let remaining = lcWork(end) - lcWork(t) + select(0.0, tailWork, hasTail);
    let budgetEnd = lcRange(lcWork(t) + remaining / f32(max(1, available)));
    let regular = mix(9.0, normalStep, smoothstep(0.0, 1300.0, t)) + 0.004 * t;
    var next = min(end, max(t + min(regular, verticalCap), budgetEnd));
    if (available <= 1) {
      next = end;
    }
    let skip = lcEmptyRun(dir * t, dir, origin + rate * t, rate, end - t);
    if (skip >= next - t) {
      t = max(next, min(end, t + skip));
      continue;
    }
    let dt = next - t;
    let near = 1.0 - smoothstep(1000.0, 2400.0, t);
    let entry = smoothstep(0.50, 0.94, trans);
    let spacing = mix(36.0, 5.5, near) + t * 0.006;
    let demand = dt / spacing * mix(0.65, 1.0, entry);
    let steep = smoothstep(0.50, 0.95, dt * absorb) * entry;
    let nodes = i32(clamp(ceil(max(demand, 1.0 + steep)), 1.0, 4.0));
    let ds = dt / f32(nodes);
    let jitter = (fract(random.x + random.y * f32(i)) - 0.5) * 0.54 * (1.0 - near);
    for (var k = 0; k < nodes; k++) {
      let offset = select(jitter, -jitter, (k & 1) == 1);
      let s = t + (f32(k) + 0.5 + offset) * ds;
      let p = dir * s;
      let h = (lcHeightAt(p) - base) / depth;
      let foot = (angular * s + 0.32 * ds) / lc.cloudGeom.z;
      let m = lcEvalMacroField(lcToRefPos(p, h), h, foot);
      let detail = lc.cloudWeather.w * smoothstep(0.025, 0.19, trans);
      let rho = lcDensity(m, foot, detail) * (1.0 - smoothstep(0.72 * limit, limit, s));
      if (rho <= 0.00001) {
        continue;
      }
      let nextTrans = trans * exp(-rho * ds * absorb);
      let w = trans - nextTrans;
      let light = lcRadiance(p, h, m, rho, sun, phases, silver, trans, s, absorb);
      let split = smoothstep(14000.0, 22000.0, s);
      let value = vec4f(light, 1.0) * w;
      nearBucket += value * (1.0 - split);
      farBucket += value * split;
      moments += vec2f(1.0 - split, split) * (w * s);
      trans = nextTrans;
      if (trans <= 0.003) {
        break;
      }
    }
    t = next;
    if (trans <= 0.003) {
      break;
    }
  }

  let raw = nearBucket.a + farBucket.a;
  if (raw <= 0.0001) {
    return clear;
  }
  let alpha = 1.0 - trans * smoothstep(0.003, 0.025, trans);
  let uv = full * lc.viewport.zw;
  let color = lcAerialBucket(nearBucket, moments.x, dir, uv) + lcAerialBucket(farBucket, moments.y, dir, uv);
  let d = select(moments.y / max(0.00001, farBucket.a), moments.x / max(0.00001, nearBucket.a),
                 nearBucket.a > 0.15 * raw);
  return LcMarchOut(vec4f(color * (alpha / (raw * lc.mieExtinction.w)), alpha), d);
}
