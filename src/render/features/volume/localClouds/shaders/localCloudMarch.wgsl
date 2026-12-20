// One low shell. The MRT stores premultiplied linear HDR / lutRadScale and metres.
struct LcMarchOut {
  @location(0) color: vec4f,
  @location(1) distM: f32,
};

fn lcPathTransmittanceRgb(dir: vec3f, distM: f32) -> vec3f {
  let dKm = distM * 0.001;
  let h0 = max(0.0, lcHeightAt(dir * (distM * 0.211324865)) * 0.001);
  let h1 = max(0.0, lcHeightAt(dir * (distM * 0.788675135)) * 0.001);
  let avgExt = (lcAtmExtinction(lcAtmDensity(h0)) + lcAtmExtinction(lcAtmDensity(h1))) * 0.5;
  return exp(-avgExt * dKm);
}

// Bound the altitude over the portion of the ray inside this weather cell.
// Radial height is convex, with second derivative at most 1 / planet radius.
fn lcEmptyRun(p: vec3f, dir: vec3f, velocity: vec2f, lengthM: f32) -> f32 {
  let en = lcHorizontal(p);
  var rate = velocity / LC_PITCH;
  var grid = lcGridOrigin(LC_PITCH) + en / LC_PITCH;
  var bounds: vec2f;
  if (all(grid >= vec2f(0.0)) && all(grid < vec2f(LC_GRID))) {
    bounds = textureLoad(lcColumns, vec2i(grid), 0).yz;
  } else {
    grid = lcGridOrigin(LC_FAR_PITCH) + en / LC_FAR_PITCH;
    if (any(grid < vec2f(0.0)) || any(grid >= vec2f(LC_GRID))) {
      return 0.0;
    }
    rate = velocity / LC_FAR_PITCH;
    bounds = textureLoad(lcColumnsFar, vec2i(grid), 0).yz;
  }
  bounds *= lc.cloudGeom.y;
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
  let cycle = lc.localUp.w;
  return fract(blue + fract(cycle * vec2f(0.754877666, 0.569840291)));
}

// The camera and the first three solar intervals evaluate the same moving volume.
// Footprint is in reference metres. Fade the finest octaves before undersampling.
fn lcDensity(p: vec3f, foot: f32) -> f32 {
  let h = (lcHeightAt(p) - lc.cloudGeom.x) / lc.cloudGeom.y;
  let m = lcEvalMacroField(lcToRefPos(p, h), h, foot);
  if (!m.valid) {
    return 0.0;
  }
  let tower = smoothstep(0.13, 0.58, m.hCol) * (1.0 - m.calmSheet);
  let hard = saturate(0.48 * m.convection + 0.24 * m.heroSeed + 0.16 * m.cloudType
                    + 0.42 * tower - 0.48 * m.calmSheet);
  let edge = 1.0 - smoothstep(0.14, 0.46, min(m.mass, m.base));
  let support = smoothstep(-0.17, -0.025, m.mass);
  let amount = lc.cloudWeather.w * support * edge * (1.0 - 0.68 * m.calmSheet)
             * (1.0 - smoothstep(32.0, 98.0, foot));
  var mass = m.mass;
  var base = m.base;
  if (amount > 0.0) {
    let flow = lc.cloudFlow.xyz;
    let curl = lcCurlSample((m.q.xz + flow.xz * 0.04) / 1590.0 + m.hCol * vec2f(0.12, -0.09));
    let q = m.q + vec3f(curl.x, 0.32 * curl.z, curl.y) * mix(37.0, 19.0, tower)
          + (m.billow.gar - vec3f(0.49)) * vec3f(54.0, -37.0, 48.0);
    let mid = lcDetailGrain4((q.yzx + flow.yzx * 0.06) / 386.0 + vec3f(0.18, 0.27, 0.09),
                             log2(max(1.0, foot * (48.0 / 386.0))));
    // Rounded Worley maxima build lobes. Their saddles cut narrower seams.
    let bud = mid.r - 0.48;
    var carve = mix(0.16, 0.31, tower) * bud + 0.074 * (mid.g - 0.54)
              + 0.065 * (mid.b - 0.48) - 0.032 * tower * (1.0 - smoothstep(0.20, 0.45, mid.r));
    let fine = 1.0 - smoothstep(7.0, 23.0, foot);
    if (fine > 0.0) {
      let nested = q.zxy + (mid.gbr - vec3f(0.5)) * vec3f(23.0, -17.0, 28.0);
      let small = lcDetailGrain4((nested + flow.zxy * 0.13) / 137.0 + vec3f(0.07, 0.53, 0.31),
                                 log2(max(1.0, foot * (46.0 / 137.0))));
      carve += fine * (0.072 + 0.050 * tower) * (small.r - 0.48);
      let rim = (1.0 - smoothstep(0.02, 0.16, min(mass, base))) * (1.0 - smoothstep(2.0, 7.0, foot));
      if (rim > 0.0) {
        let wisp = lcDetailGrain4((q + flow * 0.16 + (small.rgb - vec3f(0.5)) * 9.0)
                                  / vec3f(54.0, 46.0, 61.0), log2(max(1.0, foot * 0.82)));
        carve += rim * (0.034 * (wisp.g - 0.54) + 0.019 * (wisp.b - 0.48));
      }
    }
    mass += amount * carve * (0.69 + 0.61 * tower);
    base += amount * (0.21 * carve + 0.050 * (mid.r - 0.48));
  }
  let crisp = hard * (1.0 - 0.62 * smoothstep(12.0, 65.0, foot));
  let body = smoothstep(mix(-0.046, -0.014, crisp), mix(0.225, 0.103, crisp), mass);
  return body * smoothstep(-0.042, 0.15 - 0.042 * m.convection, base)
       * (1.0 - smoothstep(0.88, 1.0, m.hCol)) * m.condensation;
}

// Density and sun optical depth. Outside the cascades evaluate the macro volume
// at the actual probe. The local solar path then supplies the incident field.
fn lcMedium(p: vec3f, fallbackTau: f32) -> vec2f {
  let h = (lcHeightAt(p) - lc.cloudGeom.x) / lc.cloudGeom.y;
  if (h <= 0.0 || h >= 1.0) {
    return vec2f(0.0);
  }
  let en = lcHorizontal(p);
  let w = lcFieldWeights(en);
  var v = vec2f(0.0);
  if (w.y < 1.0) {
    v = vec2f(lcMacroDensityOnly(p, h, 0.44 * LC_FAR_PITCH / lc.cloudGeom.z), fallbackTau);
  }
  if (w.y > 0.0) {
    v = mix(v, lcReadLight(en, h, w.x).ar, w.y);
  }
  return v;
}

// Stable positive root from a point inside the outer sphere.
fn lcRoofDistance(alt: f32, mu: f32) -> f32 {
  let top = lc.cloudGeom.x + lc.cloudGeom.y;
  let b = (lc.planet.x + alt) * mu;
  let c = (top - alt) * (2.0 * lc.planet.x + top + alt);
  let root = sqrt(b * b + c);
  if (b > 0.0) {
    return c / (root + b);
  }
  return root - b;
}

fn lcSunTau(p: vec3f, sun: vec3f, reach: f32, foot: f32, rho: f32, extinction: f32) -> f32 {
  let edges = array<f32, 8>(36.0, 114.0, 246.0, 594.0, 1340.0, 3060.0, 7620.0, 18400.0);
  var start = 0.0;
  var mass = 0.0;
  for (var i = 0; i < 8; i++) {
    let end = min(reach, edges[i]);
    let ds = end - start;
    let t = start + ds * select(0.5, 0.6666667, i == 0);
    let q = p + sun * t;
    var r: f32;
    if (i < 3) {
      r = lcDensity(q, foot);
      if (i == 0) {
        r = 0.25 * rho + 0.75 * r;
      }
    } else {
      r = lcMedium(q, 0.0).x;
    }
    mass += ds * r;
    start = end;
    if (end >= reach) {
      break;
    }
  }
  return mass * extinction;
}

// Effective optical lengths for successive scattering orders. The in-scattering
// approximation transports sunlight between 3D samples along each incident ray.
const LC_ATT = vec4f(1.0, 0.42, 0.1764, 0.074088);
const LC_ENERGY = vec4f(0.38, 0.28, 0.20, 0.14);

fn lcDualHg(mu: f32, scale: f32) -> f32 {
  return mix(mzHenyeyGreensteinPhase(-0.29 * scale, mu),
             mzHenyeyGreensteinPhase(0.79 * scale, mu), 0.76);
}

// x: hemispherical source visibility. yzw: second through fourth order solar
// transport. A segment replaces only the fraction of incident energy it intercepts.
fn lcCone(p: vec3f, dir: vec3f, reach: f32, rho: f32, extinction: f32,
          sunTau: f32, beamT: vec3f) -> vec4f {
  let edges = vec3f(min(96.0, reach * 0.19), min(510.0 + 0.10 * reach, reach * 0.56), reach);
  var tr = vec4f(1.0);
  var incoming = vec3f(0.0);
  var start = 0.0;
  for (var i = 0; i < 3; i++) {
    let end = edges[i];
    let ds = end - start;
    let t = start + ds * select(0.5, 0.6666667, i == 0);
    let v = lcMedium(p + dir * t, sunTau);
    let r = select(v.x, 0.25 * rho + 0.75 * v.x, i == 0);
    let after = tr * exp(-LC_ATT * (r * ds * extinction));
    incoming += (tr.yzw - after.yzw) * exp(-LC_ATT.xyz * v.y);
    tr = after;
    start = end;
  }
  return vec4f(dot(tr, LC_ENERGY), incoming + tr.yzw * beamT);
}

fn lcRadiance(p: vec3f, rho: f32, foot: f32, view: vec3f, sun: vec3f,
              phases: vec4f, extinction: f32) -> vec3f {
  let alt = lcHeightAt(p);
  let up = normalize(lc.localUp.xyz + p / (lc.planet.x + lc.camForward.w));
  let mu = dot(up, sun);
  let tau = lcSunTau(p, sun, lcRoofDistance(alt, mu), foot, rho, extinction);
  let beamT = exp(-tau * LC_ATT);
  let flat = sun - up * mu;
  let span = length(flat);
  // At the zenith there is no preferred solar azimuth.
  let axis = select(mzBasisRight(up), flat / max(span, 1e-5), span > 1e-5);
  let side = cross(up, axis);
  let zenith = lc.cloudGeom.x + lc.cloudGeom.y - alt;
  let low = alt - lc.cloudGeom.x;
  let above = lcCone(p, up, zenith, rho, extinction, tau, beamT.yzw);
  let below = lcCone(p, -up, low, rho, extinction, tau, beamT.yzw);
  let tilt = 0.30;
  let reach = lcRoofDistance(alt, tilt);
  let horizontal = sqrt(1.0 - tilt * tilt);
  var lateral = vec4f(0.0);
  var openings = vec3f(0.0);
  for (var k = 0; k < 4; k++) {
    let tangent = select(axis, side, k >= 2) * select(1.0, -1.0, (k & 1) == 1);
    let d = up * tilt + tangent * horizontal;
    let path = lcCone(p, d, reach, rho, extinction, tau, beamT.yzw);
    lateral += path * 0.25;
    openings += tangent * path.x;
  }
  let sky = above * 0.32 + lateral * 0.68;
  let scattered = 0.5 * lateral.yzw + 0.25 * (above.yzw + below.yzw);
  let incident = vec4f(beamT.x, mix(beamT.yzw, scattered, vec3f(0.32, 0.52, 0.68)));

  // Redistribute higher orders toward open solid angles. Both the HG lobes
  // and the cosine exit lobe integrate to one. Powder only attenuates the rim.
  let escape = up * (above.x - below.x) + openings * horizontal;
  let strength = length(escape);
  let cosine = max(0.0, dot(view, escape)) / max(0.0001, strength);
  let blend = smoothstep(0.06, 0.46, strength) * vec4f(0.0, 0.52, 0.75, 0.83);
  let phase = mix(phases, vec4f(cosine * MZ_INV_PI), blend);
  let powder = 1.0 - 0.17 * exp(-2.0 * tau) * (1.0 - smoothstep(0.55, 0.98, dot(-view, sun)));
  let direct = dot(LC_ENERGY * incident, phase) * powder;
  let flux = select(lc.moonColor.rgb * lc.moonDirLux.w, lc.sunColor.rgb * lc.sunDirLux.w, lc.sunDirLux.w > 0.0);
  let beam = lcSampleTransmittance(alt * 0.001, mu) * flux;
  let ambient = lcSampleSkyIrradiance(alt * 0.001, mu) * flux;

  // Evaluate irradiance at the surface below this point. The cache supplies
  // the upward solar path at the cloud base above the illuminated surface.
  let ground = p - alt * up;
  let z = lc.cloudGeom.x + 0.02 * lc.cloudGeom.y;
  let b = lc.planet.x * max(mu, 0.0);
  let c = z * (2.0 * lc.planet.x + z);
  let toBase = c / (sqrt(b * b + c) + b);
  let shade = lcMedium(ground + sun * toBase, tau).y;
  let groundE = lcSampleSkyIrradiance(0.0, mu)
              + lcSampleTransmittance(0.0, mu) * (max(mu, 0.0) * exp(-shade));
  let air = exp(-lcAtmExtinction(lcAtmDensity(alt * 0.0005)) * (alt * 0.001));
  let bounce = lc.groundAlbedo.rgb * groundE * flux * air * (below.x * lc.moonColor.w);
  let diffuse = (ambient * sky.x + bounce) * MZ_INV_PI;
  return (beam * direct + diffuse) * mix(vec3f(0.997), vec3f(0.58, 0.70, 0.84), lc.cloudWeather.y);
}

fn lcAerialBucket(bucket: vec4f, moment: f32, dir: vec3f, uv: vec2f) -> vec3f {
  if (bucket.a <= 0.0) {
    return vec3f(0.0);
  }
  let t = moment / bucket.a;
  let air = lcSampleAerialPerspective(uv, t);
  let haze = lcDayAir(air.inScatter, dot(dir, lc.localUp.xyz));
  return bucket.rgb * lcPathTransmittanceRgb(dir, t) + haze * bucket.a;
}

@fragment
fn lcMarchFragmentMain(@builtin(position) pos: vec4f) -> LcMarchOut {
  let dir = lcPixelDir(pos.xy);
  let ray = lcViewRay(dir);
  let clear = LcMarchOut(vec4f(0.0), -1.0);
  if (ray.s0.y <= ray.s0.x || lc.cloudWeather.x <= 0.005) {
    return clear;
  }
  let sun = normalize(select(lc.moonDirLux.xyz, lc.sunDirLux.xyz, lc.sunDirLux.w > 0.0));
  let mu = clamp(dot(dir, sun), -1.0, 1.0);
  let phases = vec4f(lcDualHg(mu, 1.0), lcDualHg(mu, 0.51), lcDualHg(mu, 0.26), lcDualHg(mu, 0.13));
  let extinction = lcCloudExtinctionCoeff();
  let random = lcJitter(vec2u(pos.xy));
  let velocity = lcHorizontal(dir);
  let vertical = abs(dot(dir, lc.localUp.xyz)) + ray.limit / lc.planet.x;
  let cap = 0.055 * lc.cloudGeom.y / vertical;
  let quality = sqrt(84.0 / lc.cloudFlow.w);
  let pixelPitch = lc.rayInfo.z * dot(dir, lc.camForward.xyz);
  var trans = 1.0;
  var front = vec4f(0.0);
  var back = vec4f(0.0);
  var moments = vec2f(0.0);
  var arcs = vec2f(0.0);
  var distances = vec2f(0.0);

  for (var arc = 0; arc < 2; arc++) {
    let seg = select(ray.s0, ray.s1, arc == 1);
    // A blocked centre has no far arc. Start its coverage continuously on the sky side.
    let coverage = select(1.0, ray.sky * smoothstep(0.5, 0.93, ray.sky), seg.x > lc.rayInfo.y);
    var t = seg.x;
    var emptyUntil = t;
    var index = 0;
    // Each interval advances by the same amount whether culled or integrated.
    // Bound the projected height step and clip the last pair to each shell arc.
    while (t < seg.y && trans > 0.0015) {
      let local = mix(4.0, 11.0, smoothstep(0.0, 1650.0, t));
      let entry = smoothstep(350.0, 1800.0, seg.x) * (1.0 - smoothstep(0.0, 480.0, t - seg.x));
      let spacing = (local + 0.0015 * t + 0.0035 * max(0.0, t - 9500.0)) * quality * (1.0 - 0.42 * entry);
      let end = min(seg.y, t + 2.0 * min(cap, spacing));
      if (emptyUntil <= t) {
        emptyUntil = t + lcEmptyRun(dir * t, dir, velocity, seg.y - t);
      }
      index++;
      if (end <= emptyUntil) {
        t = end;
        continue;
      }
      let ds = (end - t) * 0.5;
      let jitter = (fract(random.x + random.y * f32(index)) - 0.5)
                 * 0.054 * smoothstep(1600.0, 4400.0, t);
      for (var j = 0; j < 2; j++) {
        let s = t + ds * select(0.5 + jitter, 1.5 - jitter, j == 1);
        let p = dir * s;
        let foot = (pixelPitch * s + 0.22 * ds) / lc.cloudGeom.z;
        let rho = lcDensity(p, foot);
        if (rho <= 0.0) {
          continue;
        }
        let fade = smoothstep(0.0, 13.0, s) * (1.0 - smoothstep(0.76 * ray.limit, ray.limit, s));
        let after = trans * exp(-extinction * rho * ds * fade);
        let weight = (trans - after) * coverage;
        let light = lcRadiance(p, rho, foot, -dir, sun, phases, extinction);
        let split = smoothstep(14000.0, 22000.0, s);
        let value = vec4f(light, 1.0) * weight;
        front += value * (1.0 - split);
        back += value * split;
        moments += vec2f(1.0 - split, split) * (weight * s);
        arcs[arc] += weight;
        distances[arc] += weight * s;
        trans = after;
        if (trans <= 0.0015) {
          break;
        }
      }
      t = end;
    }
  }
  let raw = front.a + back.a;
  if (raw <= 0.0001) {
    return clear;
  }
  let uv = pos.xy * lc.viewport.zw;
  let rgb = lcAerialBucket(front, moments.x, dir, uv) + lcAerialBucket(back, moments.y, dir, uv);
  let alpha = min(1.0, raw);
  // Use the stronger connected arc for motion. A global mean can land below the cloud base.
  let layer = select(0, 1, arcs.y > arcs.x);
  let seg = select(ray.s0, ray.s1, layer == 1);
  let d = clamp(distances[layer] / arcs[layer], seg.x, seg.y);
  return LcMarchOut(vec4f(rgb * (alpha / (raw * lc.mieExtinction.w)), alpha), d);
}
