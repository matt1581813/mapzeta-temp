// Shared cloud march utilities consumed by both runtime (`cloudMarchCore.wgsl`)
// and reference / CloudLab (`cloudMarchReference.wgsl`) integrators.

fn lcPathTransmittanceRgb(dir: vec3f, distM: f32) -> vec3f {
  let dKm = distM * 0.001;
  let h0 = max(0.0, lcHeightAt(dir * (distM * 0.211324865)) * 0.001);
  let h1 = max(0.0, lcHeightAt(dir * (distM * 0.788675135)) * 0.001);
  let avgExt = (lcAtmExtinction(lcAtmDensity(h0)) + lcAtmExtinction(lcAtmDensity(h1))) * 0.5;
  return exp(-avgExt * dKm);
}

// Bound the altitude over the portion of the ray inside this weather cell.
// Uses the published front generation's frozen world anchor and grid origin so
// time-sliced cache updates never mis-cull clouds across grid snap boundaries.
fn lcEmptyCellStep(p: vec3f, dir: vec3f, velocity: vec2f, remLen: f32) -> f32 {
  let en = lcHorizontal(p) + lcActiveFieldShift();
  var pitch = lcNearPitch();
  var grid = lcActiveNearOrigin() + en / pitch;
  var layer = 0;
  if (any(grid < vec2f(0.0)) || any(grid >= vec2f(lcGridSize))) {
    pitch = lcFarPitch();
    grid = lcActiveFarOrigin() + en / pitch;
    layer = 1;
    if (any(grid < vec2f(0.0)) || any(grid >= vec2f(lcGridSize))) {
      if (lcTier == 0u || lc.cloudWeather.x >= 0.53) {
        return 0.0;
      }
      pitch = lcSuperFarPitch();
      grid = lcActiveSuperFarOrigin() + en / pitch;
      layer = 2;
      if (any(grid < vec2f(0.0)) || any(grid >= vec2f(lcGridSize))) {
        return 0.0;
      }
    }
  }
  let bounds = textureLoad(lcColumnsAtlas, vec2i(grid), layer, 0).yz * lc.cloudGeom.y;
  let h = lcHeightAt(p) - lc.cloudGeom.x;
  if (h >= bounds.x && h <= bounds.y) {
    return 0.0;
  }
  let rate = velocity / pitch;
  let edge = select(fract(grid), vec2f(1.0) - fract(grid), rate > vec2f(0.0));
  let exitM = edge / max(abs(rate), vec2f(1e-10));
  let run = min(remLen, min(exitM.x, exitM.y));
  if (bounds.x > bounds.y) {
    return run;
  }
  let up = normalize(lc.localUp.xyz + p / (lc.planet.x + lc.camForward.w));
  let slope = dot(up, dir);
  if (h < bounds.x) {
    return min(run, (bounds.x - h) / max(1e-7, slope + 0.5 * run / lc.planet.x));
  }
  return min(run, (h - bounds.y) / max(1e-7, -slope));
}

// Minimal-VGPR multi-cell 2D DDA empty-space skipper (collapses up to 8 consecutive empty
// Near/Far/SuperFar cells per step on runtime tiers; single-cell step on reference tier).
fn lcEmptyRun(pStart: vec3f, dir: vec3f, velocity: vec2f, lengthM: f32) -> f32 {
  if (lcTier == 0u) {
    return lcEmptyCellStep(pStart, dir, velocity, lengthM);
  }
  var curT = 0.0;
  for (var iter = 0; iter < 8; iter++) {
    let remLen = lengthM - curT;
    if (remLen <= 0.0) {
      break;
    }
    let run = lcEmptyCellStep(pStart + dir * curT, dir, velocity, remLen);
    if (run <= 0.0) {
      break;
    }
    if (run >= remLen) {
      return lengthM;
    }
    curT = min(lengthM, curT + run + 0.25);
  }
  return select(0.0, max(0.0, curT - 0.25), curT > 0.0);
}

fn lcDualHg(mu: f32, scale: f32) -> f32 {
  return mix(mzHenyeyGreensteinPhase(-0.29 * scale, mu),
             mzHenyeyGreensteinPhase(0.79 * scale, mu), 0.76);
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

struct LcIrradiance {
  // RGB are the incident coefficients for solar orders 2, 3 and 4.
  solar: vec3f,
  diffuse: vec2f,
  medium: vec4f,
  below: f32,
};

fn lcBlendIrradiance(a: LcIrradiance, b: LcIrradiance, w: f32) -> LcIrradiance {
  return LcIrradiance(mix(a.solar, b.solar, w), mix(a.diffuse, b.diffuse, w),
                      mix(a.medium, b.medium, w), mix(a.below, b.below, w));
}

fn lcAerialBucketCore(bucket: vec4f, moment: f32, dir: vec3f, uv: vec2f, skipHaze: bool) -> vec3f {
  if (bucket.a <= 0.0) {
    return vec3f(0.0);
  }
  let t = moment / bucket.a;
  let air = lcSampleAerialPerspective(uv, dir, t);
  var haze = lcDayAir(air.inScatter, dot(dir, lc.localUp.xyz));
  if (lcTier > 0u && lc.cloudWeather.y > 0.01) {
    let rainHazeW = clamp(lc.cloudWeather.y * 1.8, 0.0, 1.0);
    haze = mix(haze, vec3f(mzLuma(haze)) * vec3f(0.96, 0.98, 1.01), 0.82 * rainHazeW);
    // Heavy overcast storm canopies shadow the distant sub-cloud air column (12..180 km), preventing
    // clear-sky aerial LUT in-scatter from turning the distant storm horizon into a glowing white strip.
    let stormCanopy = smoothstep(0.06, 0.35, lc.cloudWeather.y) * smoothstep(0.60, 0.85, lc.cloudWeather.x);
    haze *= mix(1.0, 0.40, stormCanopy * smoothstep(10000.0, 48000.0, t));
  }
  if (lcTier > 0u && lc.sunDirLux.w > 0.0) {
    let sunMu = dot(lc.localUp.xyz, lc.sunDirLux.xyz);
    if (sunMu < 0.014 && sunMu > -0.095) {
      let twiHazeW = smoothstep(-0.090, -0.020, sunMu) * (1.0 - smoothstep(-0.004, 0.014, sunMu));
      let hazeL = mzLuma(haze);
      haze = mix(haze, vec3f(hazeL) * vec3f(0.76, 0.88, 1.18), twiHazeW * 0.72);
      let distW = smoothstep(8000.0, 42000.0, t);
      let cosS = max(0.0, dot(dir, lc.sunDirLux.xyz));
      let rObs = lc.planet.x + max(0.0, lc.camForward.w);
      let horizMu = -sqrt(max(0.0, max(0.0, lc.camForward.w) * (2.0 * lc.planet.x + max(0.0, lc.camForward.w)))) / rObs;
      let aboveH = dot(dir, lc.localUp.xyz) - horizMu;
      // Luminous warm golden-apricot twilight horizon airglow in front of distant twilight clouds so
      // -1.8 deg civil twilight grades naturally from brightest warm horizon upward into deep indigo sky.
      let horizBand = smoothstep(-0.003, 0.006, aboveH) * (1.0 - smoothstep(0.014, 0.088, aboveH));
      let azGlow = pow(max(1e-5, cosS * 0.5 + 0.5), 2.6);
      let twiHorizonWarm = vec3f(1.38, 0.84, 0.42) * (0.0088 * twiHazeW * distW * horizBand * azGlow);
      let twiUpperIndigo = mix(vec3f(0.20, 0.46, 1.12), vec3f(0.38, 0.58, 1.06), smoothstep(0.35, 0.95, cosS)) * (0.0028 * twiHazeW * distW);
      haze += lc.sunColor.rgb * lc.sunDirLux.w * (twiHorizonWarm + twiUpperIndigo);
    }
  }
  let cloud = bucket.rgb * lcPathTransmittanceRgb(dir, t);
  return select(cloud + haze * bucket.a, cloud, skipHaze);
}

fn lcFootprintCore(pixelM: f32, nominal: f32, filterScale: f32) -> f32 {
  // Decouple step-size aliasing weight in the hero/mid zone (<14 km) where temporal AA resolves sub-step
  // 3D cauliflower carving, while strengthening Nyquist spatial anti-aliasing beyond 14..55 km (`1.32 -> 1.76`)
  // so distant horizon cumulus & sunset cloud decks never shimmer during camera pans.
  let stepWeight = select(0.36, mix(0.04, 0.36, smoothstep(14.0, 38.0, pixelM)), lcTier > 0u);
  let foot = sqrt(pixelM * pixelM + stepWeight * nominal * nominal) / lc.cloudGeom.z;
  let farAa = select(1.32, mix(1.32, 1.76, smoothstep(18.0, 58.0, pixelM)), lcTier > 0u);
  return foot * mix(1.0, farAa * filterScale, smoothstep(2.4, 12.0, foot));
}
