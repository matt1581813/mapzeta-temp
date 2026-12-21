// One low shell. The MRT stores premultiplied linear HDR / lutRadScale and metres.
struct LcMarchOut {
  @location(0) color: vec4f,
  @location(1) distM: f32,
};

// Lab pipeline specializations. Default frames attach no diagnostic buffers.
override lcProbe: u32 = 0u;
override lcSubsteps: u32 = 1u;
override lcSkip: bool = true;
override lcPattern: u32 = 0u;
override lcFilterScale: f32 = 1.0;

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
fn lcEmptyRun(p: vec3f, dir: vec3f, velocity: vec2f, lengthM: f32) -> f32 {
  let en = lcHorizontal(p) + lcActiveFieldShift();
  let nearPitch = lcNearPitch();
  var rate = velocity / nearPitch;
  var grid = lcActiveNearOrigin() + en / nearPitch;
  var bounds: vec2f;
  if (all(grid >= vec2f(0.0)) && all(grid < vec2f(lcGridSize))) {
    bounds = textureLoad(lcColumnsAtlas, vec2i(grid), 0, 0).yz;
  } else {
    let farPitch = lcFarPitch();
    grid = lcActiveFarOrigin() + en / farPitch;
    if (any(grid < vec2f(0.0)) || any(grid >= vec2f(lcGridSize))) {
      return 0.0;
    }
    rate = velocity / farPitch;
    bounds = textureLoad(lcColumnsAtlas, vec2i(grid), 1, 0).yz;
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

// Conservative 3D empty-space skipping strictly inside the near cascade (±6.5 km, ~101 m cells)
// via the 3x3x3 dilated occupancy envelope packed in gen.source.g.
// Far cascade (656-875 m single-center cells) is excluded so small distant cumulus puffs never pop.
fn lcEmptyRun3D(pStart: vec3f, dir: vec3f, velocity: vec2f, maxLenM: f32) -> f32 {
  if (lcTier == 0u || maxLenM <= 8.0) {
    return 0.0;
  }
  let shift = lcActiveFieldShift();
  let pitch = lcNearPitch();
  let origin = lcActiveNearOrigin();
  let gLim = lcGridSize - 1.5;
  let rCam = lc.planet.x + lc.camForward.w;
  let invDepth = 1.0 / lc.cloudGeom.y;
  let zCellM = lc.cloudGeom.y / f32(lcNearCount);
  let rate = velocity / pitch;
  var run = 0.0;

  for (var iter = 0; iter < 20; iter++) {
    let p = pStart + dir * run;
    let h = (lcHeightAt(p) - lc.cloudGeom.x) * invDepth;
    if (h <= 0.0 || h >= 1.0) {
      break;
    }
    let en = lcHorizontal(p) + shift;
    let grid = origin + en / pitch;
    if (any(grid < vec2f(1.5)) || any(grid >= vec2f(gLim))) {
      break;
    }
    let zf = h * f32(lcNearCount);
    let iz = clamp(i32(floor(zf)), 0, lcNearCount - 1);
    let occ = textureLoad(lcSource, vec3i(vec2i(grid), iz), 0).g;
    if (occ > 0.0) {
      break;
    }
    let edge = select(fract(grid), vec2f(1.0) - fract(grid), rate > vec2f(0.0));
    let exitXY = edge / max(abs(rate), vec2f(1e-7));
    let slope = dot(lc.localUp.xyz, dir) + dot(p, dir) / rCam;
    let zFrac = fract(zf);
    let zEdge = select(zFrac, 1.0 - zFrac, slope > 0.0);
    let exitZ = (zEdge * zCellM) / max(abs(slope), 1e-4);
    let stepM = min(min(exitXY.x, exitXY.y), exitZ) + 1.0;
    let nextRun = min(maxLenM, run + stepM);
    if (nextRun <= run + 0.5) {
      break;
    }
    run = nextRun;
    if (run >= maxLenM) {
      break;
    }
  }
  return run;
}

fn lcJitter(pixel: vec2u) -> vec2f {
  let block = pixel >> vec2u(6u);
  let seed = (block.x * 73u + block.y * 151u + 97u) * 2654435761u;
  let shift = vec2u(seed >> 18u, (seed ^ (seed >> 11u)) >> 7u);
  let addr = (pixel + shift) & vec2u(63u);
  let blue = textureLoad(lcBlueNoiseTex, vec2i(addr), 0).ra;
  if (lcTier > 0u) {
    // Advance R2 rotation once per 4-frame 2x2 Bayer cycle so all 4 subpixels in every 2x2 block
    // preserve exact spatial blue-noise anti-correlation while converging cleanly across cycles.
    let cycleIdx = (u32(lc.localUp.w) >> 2u) & 63u;
    return fract(blue + vec2f(0.754877666, 0.569840291) * f32(cycleIdx));
  }
  // Reference mode retains exact fixed sequence.
  return fract(blue + vec2f(0.37, 0.61) * f32(lcPattern));
}

// X is extinction density. YZ are the lifting fraction and uncarved density
// for the diagnostic quadrature. Footprints use reference metres.
fn lcDensity(p: vec3f, foot: f32) -> vec3f {
  let h = (lcHeightAt(p) - lc.cloudGeom.x) / lc.cloudGeom.y;
  let m = lcEvalMacroField(lcToRefPos(p, h), h, foot);
  if (!m.valid) {
    return vec3f(0.0);
  }
  let tower = smoothstep(0.13, 0.58, m.hCol) * (1.0 - m.calmSheet);
  let edge = 1.0 - smoothstep(0.14, 0.46, min(m.mass, m.base));
  let support = smoothstep(-0.17, -0.025, m.mass);
  let amount = lc.cloudWeather.w * support * edge * (1.0 - 0.68 * m.calmSheet)
             * (1.0 - smoothstep(10.0, 46.0, foot));
  var mass = m.mass;
  if (amount > 0.0) {
    let flow = lc.cloudFlow.xyz;
    let curlUv = (m.q.xz + flow.xz * 0.04) / 1590.0 + m.hCol * vec2f(0.12, -0.09);
    let curl = textureSampleLevel(lcCurlNoiseTex, lcRepeatLinear, curlUv,
                                  log2(max(1.0, foot * (128.0 / 1590.0)))) * 2.0 - vec4f(1.0);
    let q = m.q + vec3f(curl.x, 0.32 * curl.z, curl.y) * mix(37.0, 19.0, tower)
          + (m.billow.gar - vec3f(0.49)) * vec3f(54.0, -37.0, 48.0);
    let mid = lcDetailGrain4((q.yzx + flow.yzx * 0.06) / 386.0 + vec3f(0.18, 0.27, 0.09),
                             log2(max(1.0, foot * (78.0 / 386.0))));
    // Rounded Worley maxima build lobes. Their saddles cut narrower seams.
    let bud = mid.r - 0.48;
    var carve = mix(0.16, 0.31, tower) * bud + 0.074 * (mid.g - 0.54)
              + 0.065 * (mid.b - 0.48) - 0.032 * tower * (1.0 - smoothstep(0.20, 0.45, mid.r));
    // Only the shoulders of coherent parent lobes carry subsidiary clefts.
    let parent = smoothstep(0.35, 0.67, m.billow.r) * (1.0 - m.calmSheet);
    let fold = parent * smoothstep(0.21, 0.55, m.hCol) * (1.0 - smoothstep(4.0, 17.0, foot));
    carve += fold * (0.078 * bud - 0.058 * (1.0 - smoothstep(0.20, 0.50, mid.r)));
    let fine = 1.0 - smoothstep(2.8, 11.5, foot);
    if (fine > 0.0) {
      let nested = q.zxy + (mid.gbr - vec3f(0.5)) * vec3f(23.0, -17.0, 28.0);
      let small = lcDetailGrain4((nested + flow.zxy * 0.13) / 137.0 + vec3f(0.07, 0.53, 0.31),
                                 log2(max(1.0, foot * (72.0 / 137.0))));
      carve += fine * (0.072 + 0.050 * tower) * (small.r - 0.48);
      let rim = (1.0 - smoothstep(0.02, 0.16, min(mass, m.base))) * (1.0 - smoothstep(1.1, 4.2, foot));
      if (rim > 0.0) {
        let wisp = lcDetailGrain4((q + flow * 0.16 + (small.rgb - vec3f(0.5)) * 9.0)
                                  / vec3f(54.0, 46.0, 61.0), log2(max(1.0, foot * 1.30)));
        carve += rim * (0.034 * (wisp.g - 0.54) + 0.019 * (wisp.b - 0.48));
      }
    }
    mass += amount * carve * (0.69 + 0.61 * tower);
  }
  var body = 0.0;
  if (lcProbe == 5u) { body = lcBody(m, m.mass, foot); }
  return vec3f(lcBody(m, mass, foot), m.condensation, body);
}

// Tier-specialized procedural density evaluator taking an already-evaluated LcMacroField.
// Preserves lush procedural cauliflower billows across High, Medium, and Low without bald domes.
fn lcCarveDensityFast(m: LcMacroField, foot: f32, trans: f32) -> f32 {
  if (!m.valid || m.mass <= -0.17) {
    return 0.0;
  }
  let midFootMax = select(28.0, select(20.0, 15.0, lcTier == 3u), lcTier >= 2u);
  let midTransMin = select(0.10, select(0.17, 0.25, lcTier == 3u), lcTier >= 2u);
  if (foot >= midFootMax || trans <= midTransMin || lc.cloudWeather.w <= 0.001) {
    return lcBody(m, m.mass, foot);
  }
  let tower = smoothstep(0.13, 0.58, m.hCol) * (1.0 - m.calmSheet);
  let edge = 1.0 - smoothstep(0.14, 0.46, min(m.mass, m.base));
  let support = smoothstep(-0.17, -0.025, m.mass);
  let amount = lc.cloudWeather.w * support * edge * (1.0 - 0.68 * m.calmSheet)
             * (1.0 - smoothstep(select(10.0, 6.5, lcTier == 3u), midFootMax, foot));
  var mass = m.mass;
  if (amount > 0.0) {
    let flow = lc.cloudFlow.xyz;
    var q = m.q + (m.billow.gar - vec3f(0.49)) * vec3f(54.0, -37.0, 48.0);
    if (lcTier < 3u) {
      let curlFootMax = select(17.0, 11.0, lcTier == 2u);
      if (foot < curlFootMax) {
        let curlUv = (m.q.xz + flow.xz * 0.04) / 1590.0 + m.hCol * vec2f(0.12, -0.09);
        let curl = textureSampleLevel(lcCurlNoiseTex, lcRepeatLinear, curlUv,
                                      log2(max(1.0, foot * (128.0 / 1590.0)))) * 2.0 - vec4f(1.0);
        q += vec3f(curl.x, 0.32 * curl.z, curl.y) * mix(37.0, 19.0, tower);
      }
    }
    let mid = lcDetailGrain4((q.yzx + flow.yzx * 0.06) / 386.0 + vec3f(0.18, 0.27, 0.09),
                             log2(max(1.0, foot * (78.0 / 386.0))));
    let bud = mid.r - 0.48;
    var carve = mix(0.16, 0.31, tower) * bud + 0.074 * (mid.g - 0.54)
              + 0.065 * (mid.b - 0.48) - 0.032 * tower * (1.0 - smoothstep(0.20, 0.45, mid.r));
    let parent = smoothstep(0.35, 0.67, m.billow.r) * (1.0 - m.calmSheet);
    let fold = parent * smoothstep(0.21, 0.55, m.hCol) * (1.0 - smoothstep(4.0, 17.0, foot));
    carve += fold * (0.078 * bud - 0.058 * (1.0 - smoothstep(0.20, 0.50, mid.r)));
    if (lcTier < 3u) {
      let smallFootMax = select(8.6, 4.6, lcTier == 2u);
      let smallTransMin = select(0.20, 0.30, lcTier == 2u);
      let fine = 1.0 - smoothstep(2.6, smallFootMax, foot);
      if (fine > 0.0 && trans > smallTransMin) {
        let nested = q.zxy + (mid.gbr - vec3f(0.5)) * vec3f(23.0, -17.0, 28.0);
        let small = lcDetailGrain4((nested + flow.zxy * 0.13) / 137.0 + vec3f(0.07, 0.53, 0.31),
                                   log2(max(1.0, foot * (72.0 / 137.0))));
        carve += fine * (0.072 + 0.050 * tower) * (small.r - 0.48);
      }
    }
    mass += amount * carve * (0.69 + 0.61 * tower);
  }
  return lcBody(m, mass, foot);
}

// Lightweight 1-tap mid-billow shadow density for High's single near-field solar sample.
// Smoothly fades to macro density by foot = 14 m so the transition into cached tau is C1-continuous.
fn lcSolarMidDensity(p: vec3f, foot: f32) -> f32 {
  let h = (lcHeightAt(p) - lc.cloudGeom.x) / lc.cloudGeom.y;
  let m = lcEvalMacroField(lcToRefPos(p, h), h, foot);
  if (!m.valid || m.mass <= -0.17) {
    return 0.0;
  }
  if (foot >= 14.0 || lc.cloudWeather.w <= 0.001) {
    return lcBody(m, m.mass, foot);
  }
  let tower = smoothstep(0.13, 0.58, m.hCol) * (1.0 - m.calmSheet);
  let edge = 1.0 - smoothstep(0.14, 0.46, min(m.mass, m.base));
  let support = smoothstep(-0.17, -0.025, m.mass);
  let amount = lc.cloudWeather.w * support * edge * (1.0 - 0.68 * m.calmSheet)
             * (1.0 - smoothstep(6.0, 14.0, foot));
  var mass = m.mass;
  if (amount > 0.0) {
    let flow = lc.cloudFlow.xyz;
    let q = m.q + (m.billow.gar - vec3f(0.49)) * vec3f(54.0, -37.0, 48.0);
    let mid = lcDetailGrain4((q.yzx + flow.yzx * 0.06) / 386.0 + vec3f(0.18, 0.27, 0.09),
                             log2(max(1.0, foot * (78.0 / 386.0))));
    let bud = mid.r - 0.48;
    let carve = mix(0.16, 0.31, tower) * bud + 0.074 * (mid.g - 0.54)
              + 0.065 * (mid.b - 0.48) - 0.032 * tower * (1.0 - smoothstep(0.20, 0.45, mid.r));
    mass += amount * carve * (0.69 + 0.61 * tower);
  }
  return lcBody(m, mass, foot);
}

fn lcDensityFast(p: vec3f, foot: f32, trans: f32) -> f32 {
  let h = (lcHeightAt(p) - lc.cloudGeom.x) / lc.cloudGeom.y;
  let m = lcEvalMacroField(lcToRefPos(p, h), h, foot);
  return lcCarveDensityFast(m, foot, trans);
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

fn lcMacroAt(p: vec3f, foot: f32) -> f32 {
  let h = (lcHeightAt(p) - lc.cloudGeom.x) / lc.cloudGeom.y;
  return lcMacroDensityOnly(p, h, foot);
}

// Trace the first optical interval with the moving detailed medium. Use the
// cumulative cache only at the far endpoint, never again at the start.
// X is the complete optical depth, Y the resolved first interval alone.
fn lcSolarPath(p: vec3f, sun: vec3f, rho: f32, foot: f32, reach: f32, sigma: f32) -> vec2f {
  let first = min(43.0, reach);
  let r = lcDensity(p + sun * (first * 0.6666667), foot).x;
  var mass = first * (0.25 * rho + 0.75 * r);
  let firstTau = sigma * mass;
  if (first >= reach) { return vec2f(firstTau); }
  let end = min(reach, 146.0);
  mass += (end - first) * lcMacroAt(p + sun * (0.5 * (first + end)), max(foot, 5.0));
  if (end >= reach) { return vec2f(sigma * mass, firstTau); }
  let q = p + sun * end;
  let en = lcHorizontal(q);
  let w = lcSampleFieldWeights(en);
  var tail = 0.0;
  if (w.y < 1.0) {
    let edges = array<f32, 6>(353.0, 744.0, 1530.0, 3280.0, 7630.0, 18400.0);
    var start = end;
    for (var i = 0; i < 6; i++) {
      let stop = min(reach, edges[i]);
      let ds = stop - start;
      let scale = max(foot, min(144.0, 0.34 * ds) / lc.cloudGeom.z);
      tail += sigma * ds * lcMacroAt(p + sun * (0.5 * (start + stop)), scale);
      start = stop;
      if (stop >= reach) { break; }
    }
  }
  if (w.y > 0.0) {
    let h = (lcHeightAt(q) - lc.cloudGeom.x) / lc.cloudGeom.y;
    if (h > 0.0 && h < 1.0) { tail = mix(tail, lcSampleReadLight(en, h, w.x).r, w.y); }
  }
  return vec2f(sigma * mass + tail, firstTau);
}

struct LcIrradiance {
  // RGB are the incident coefficients for solar orders 2, 3 and 4.
  solar: vec3f,
  diffuse: vec2f,
  medium: vec4f,
  below: f32,
};

fn lcCachedIrradiance(en: vec2f, h: f32, farGrid: bool) -> LcIrradiance {
  let uv = lcSampleAtlasUv(en, h, farGrid);
  let current = textureSampleLevel(lcSource, lcClampLinear, uv, 0.0);
  let sums = textureSampleLevel(lcOrders, lcClampLinear, uv, 0.0);
  let nearW = select(1.0, 0.0, farGrid);
  let medium = lcSampleReadLight(en, h, nearW);
  let below = max(0.0, lcSampleReadColumn(en, nearW).x - medium.y);
  return LcIrradiance(vec3f(sums.gr, current.r), sums.ba, medium, below);
}

fn lcBlendIrradiance(a: LcIrradiance, b: LcIrradiance, w: f32) -> LcIrradiance {
  return LcIrradiance(mix(a.solar, b.solar, w), mix(a.diffuse, b.diffuse, w),
                      mix(a.medium, b.medium, w), mix(a.below, b.below, w));
}

fn lcIrradiance(p: vec3f, h: f32, up: vec3f, rho: f32, tau: f32, sigma: f32) -> LcIrradiance {
  let en = lcHorizontal(p);
  let w = lcSampleFieldWeights(en);
  var field: LcIrradiance;
  if (w.y < 1.0) {
    // Beyond 41.6 km close the angular mean locally with the two actual
    // half-column optical depths. Every extra collision costs another capture.
    let span = vec2f(1.0 - h, h) * lc.cloudGeom.y;
    let foot = 0.44 * lcFarPitch() / lc.cloudGeom.z;
    let r = vec2f(lcMacroAt(p + up * (0.5 * span.x), foot),
                  lcMacroAt(p - up * (0.5 * span.y), foot));
    let optical = sigma * span * (vec2f(0.25 * rho) + 0.75 * r);
    let open = exp(-optical);
    let capture = lcAlbedo() * (1.0 - 0.5 * (open.x + open.y));
    let second = capture * exp(-tau);
    let third = capture * second;
    field.solar = vec3f(second, third, capture * third);
    field.diffuse = 0.5 * (open * (1.0 + capture * (1.0 + capture * (1.0 + capture)))
                         + lcBoundaryTail(optical, open));
    field.medium = vec4f(tau, optical.x, open.x, rho);
    field.below = optical.y;
  }
  if (w.y > 0.0 && w.x < 1.0) {
    field = lcBlendIrradiance(field, lcCachedIrradiance(en, h, true), w.y);
  }
  if (w.x > 0.0) {
    field = lcBlendIrradiance(field, lcCachedIrradiance(en, h, false), w.x);
  }
  return field;
}

// Unit-beam radiance. Split the residual between transmission through the
// lobe and reflection from droplets behind the illuminated face.
fn lcSolarTail(field: LcIrradiance, path: vec2f, beamT: f32, incidence: f32,
               flank: vec2f, backing: f32, resolved: f32, baseMix: f32,
               sunElev: f32) -> f32 {
  let column = field.medium.y + field.below;
  let weight = lcTailWeight(vec2f(beamT, exp(-min(2.0 * column, backing))));
  let depth = mix(vec2f(path.x, field.medium.y), vec2f(field.medium.x, column), baseMix);
  let through = vec2f(1.0) / (vec2f(1.0) + LC_DIFFUSION_K * depth);
  // Under a deep column use diffuse escape for the two flanks. Keep real sky gaps open.
  let shortOpen = exp(-path.y) * flank.x * flank.y;
  let flankOpen = mix(shortOpen, through.y * through.y, baseMix);
  let aperture = mix(flankOpen, 1.0, field.medium.z);
  // At grazing sunset angles (low sunElev), solar rays traverse long oblique paths and cannot
  // flood deep shadowed cloud undersides/valleys with warm orange light; let cool sky light
  // own deep twilight shadows while keeping full Eddington slab transmission at high noon.
  let obliqueTransGate = mix(smoothstep(0.05, 0.42, sunElev), 1.0, smoothstep(0.08, 0.45, beamT));
  let transmitted = mix(through.x, through.y, 0.44) * aperture * obliqueTransGate;
  // Cosine-weighted hemispheric mean path in the slab is twice its normal depth.
  let returnDepth = 2.0 * field.below + backing;
  let reflected = 1.0 - 1.0 / (1.0 + LC_DIFFUSION_K * returnDepth);
  let skin = 1.85 * LC_DIFFUSION_K * depth.x;
  let face = 1.0 / (1.0 + skin * skin);
  let reflectBoost = mix(1.24, 1.00, smoothstep(0.18, 0.56, sunElev))
                   + 0.16 * smoothstep(0.66, 0.84, sunElev);
  let budget = vec2f(transmitted, reflected * reflectBoost) * (incidence * MZ_INV_PI);
  let missing = weight * max(budget - vec2f(resolved), vec2f(0.0));
  return mix(missing.x, missing.y, face);
}

fn lcRadiance(p: vec3f, rho: f32, foot: f32, view: vec3f, sun: vec3f,
              phases: vec4f, sigma: f32) -> vec3f {
  let alt = lcHeightAt(p);
  let h = (alt - lc.cloudGeom.x) / lc.cloudGeom.y;
  let up = normalize(lc.localUp.xyz + p / (lc.planet.x + lc.camForward.w));
  let mu = dot(up, sun);
  let path = lcSolarPath(p, sun, rho, foot, min(18400.0, lcRoofDistance(alt, mu)), sigma);
  let tau = path.x;
  let field = lcIrradiance(p, h, up, rho, tau, sigma);
  // view points from parcel toward camera (-rayDir), so -dot(view, up) > 0 when looking
  // upward at cloud bases (01/02/03/05) while keeping downward aerial views (08/09) crisp.
  let overburden = min(tau, min(field.medium.x, field.medium.y));
  let baseMix = 0.78 * smoothstep(-0.04, 0.22, -dot(view, lc.localUp.xyz))
              * (1.0 - smoothstep(0.22, 0.48, h))
              * smoothstep(1.8, 5.5, overburden);
  let shortWeight = 1.0 - baseMix;
  let flat = sun - up * mu;
  let axis = select(mzBasisRight(up), flat / max(length(flat), 1e-5), length(flat) > 1e-5);
  let side = cross(up, axis);

  // Replace just the unresolved portion of the boundary path. The two probes
  // follow low sky and the opposing, descending flank of the neighbouring lobe.
  let low = axis * 0.99015 + up * 0.14;
  let down = -0.72 * axis + 0.48 * side - 0.50 * up;
  let lengthM = min(78.0, 1.42 / sigma);
  let offset = 0.58 * lengthM;
  let tapFoot = max(foot, 3.0);
  let local = vec2f(lcMacroAt(p + low * offset, tapFoot), lcMacroAt(p + down * offset, tapFoot));
  let unresolved = sigma * lengthM * (vec2f(0.32 * rho) + 0.68 * local - vec2f(field.medium.a));
  let corrected = field.diffuse * exp(-shortWeight * clamp(unresolved, vec2f(-0.42), vec2f(0.95)));
  let boundary = corrected / max(1.0, corrected.x + corrected.y);

  // Use the optical openings for the angular distribution only. A cosine
  // hemisphere and each HG phase integrate to unity. Order one stays HG.
  let vertical = exp(-vec2f(field.medium.y, field.below));
  let lateral = exp(-sigma * lengthM * (vec2f(0.32 * rho) + 0.68 * local));
  let escape = up * (vertical.x - vertical.y) + axis * ((lateral.x - lateral.y) * shortWeight)
             + sun * (exp(-tau) - exp(-field.medium.x)) * (0.55 * shortWeight);
  let strength = length(escape);
  let cosine = max(0.0, dot(view, escape)) / max(0.0001, strength);
  let mixW = smoothstep(0.035, 0.48, strength) * vec3f(0.58, 0.79, 0.90);
  let phase = mix(phases.yzw, vec3f(cosine * MZ_INV_PI), mixW);
  let beamT = exp(-tau);
  let fold = (1.0 - beamT) * exp(-0.55 * tau) * (1.0 - smoothstep(0.48, 0.95, dot(view, sun)));
  let flux = select(lc.moonColor.rgb * lc.moonDirLux.w, lc.sunColor.rgb * lc.sunDirLux.w, lc.sunDirLux.w > 0.0);
  let beam = lcSampleTransmittance(alt * 0.001, mu) * flux;
  // A large footprint cannot resolve a narrow escape cone. Broaden only the
  // angular distribution of orders 2..4, keeping its solid-angle integral.
  let broad = smoothstep(18.0, 64.0, foot * lc.cloudGeom.z)
            * smoothstep(0.5, 3.0, field.medium.y + field.below);
  let isotropic = dot(field.solar, vec3f(MZ_INV_4PI));
  let lowOrders = mix(dot(field.solar, phase), isotropic, 0.72 * broad);
  let direct = phases.x * beamT * (1.0 - 0.12 * fold);
  // Curved 3D cumulus turrets catch low sunset sun on their vertical flanks far more
  // strongly than a flat horizontal slab (mu), preventing warm-sun starvation into grey mud.
  let lowSun = 1.0 - smoothstep(0.10, 0.44, mu);
  let flankIncidence = mix(0.24, 0.56, smoothstep(0.14, 0.72, h)) * lowSun * (1.0 - 0.72 * baseMix);
  let tilt = (lateral.x - exp(-sigma * lengthM * rho)) * (1.0 - broad) * shortWeight;
  let incidence = saturate(max(mu, flankIncidence) + (1.0 - mu * mu) * 1.15 * tilt);
  // Keep the 400 m flank length while blending toward the column's mean extinction.
  let backing = mix(2.0 * 400.0 * sigma * (0.5 * (rho + local.y)),
                    (2.0 * 400.0 / lc.cloudGeom.y) * (field.medium.y + field.below), baseMix);
  let tail = lcSolarTail(field, path, beamT, incidence, lateral, backing, direct + lowOrders, baseMix, mu);
  // Parameterized backlit golden-lining rim: localNorth.w = strength [0..2], prevCloudMotion.w = width [0..2].
  // view = -rayDir, so dot(-view, sun) > 0 when looking toward the low sun behind clouds.
  // strength = 0 reduces strictly to pure physical scattering; (1, 1) is the stylized default.
  let rimStrength = clamp(lc.localNorth.w, 0.0, 2.0);
  let rimWidth = clamp(lc.prevCloudMotion.w, 0.0, 2.0);
  var goldenRim = vec3f(0.0);
  if (rimStrength > 0.0001) {
    let cosBacklit = max(0.0, dot(-view, sun));
    let cosFront = max(0.0, dot(view, sun) + 0.25);
    let wLo = min(rimWidth, 1.0);
    let wHi = max(0.0, rimWidth - 1.0);
    let pWide = mix(8.5, 3.3, wLo) / mix(1.0, 1.50, wHi);
    let pMid = mix(18.0, 8.5, wLo) / mix(1.0, 1.42, wHi);
    let shoulderTau = mix(0.50, 0.24, wLo) * mix(1.0, 0.65, wHi);
    let rimLobe = (0.54 * min(rimWidth, 1.35)) * pow(cosBacklit, pWide)
                + 0.95 * pow(cosBacklit, pMid)
                + 1.40 * pow(cosBacklit, 20.0)
                + (0.14 * min(rimWidth, 1.35)) * pow(cosFront, 2.6);
    let sharpEdge = exp(-0.48 * tau) * (1.0 - exp(-3.1 * tau));
    let wideShoulder = exp(-shoulderTau * tau) * (1.0 - exp(-1.35 * tau));
    let rimBand = mix(0.70, 0.95, wLo) * sharpEdge + (0.58 * rimWidth) * wideShoulder;
    let goldenSun = (1.0 - smoothstep(0.12, 0.48, mu)) * smoothstep(0.01, 0.08, mu);
    let rimDistFade = smoothstep(120.0, 520.0, length(p));
    let goldenRimTint = vec3f(1.56, 0.76, 0.21);
    goldenRim = beam * goldenRimTint * (goldenSun * rimDistFade * rimLobe * rimBand * (0.86 * rimStrength));
  }
  // Gently calm mid-low morning forward glare (~25掳-42掳) so morning sunlit flanks stay velvety.
  let morningCalm = 1.0 - 0.14 * smoothstep(0.32, 0.56, mu) * (1.0 - smoothstep(0.66, 0.80, mu));
  let single = beam * direct * morningCalm + goldenRim;
  // At low sun, deep shadowed cloud valleys keep cool skylight dominance instead of
  // muddy orange+blue cancellation from over-diffuse low-order solar spill.
  let shadowClean = mix(smoothstep(0.04, 0.38, mu), 1.0, smoothstep(0.03, 0.35, beamT));
  let multiple = beam * (lowOrders * mix(0.58, 1.0, shadowClean) + tail) * morningCalm;
  // Preserve clean, airy cool sky ambient in shadows without overwhelming sunlit faces.
  let rawSkyIrr = lcSampleSkyIrradiance(alt * 0.001, mu);
  let skyScale = mix(0.86, 0.78, smoothstep(0.45, 0.85, mu)) * morningCalm;
  let sky = rawSkyIrr * flux * (boundary.x * MZ_INV_PI * skyScale);

  let ground = p - alt * up;
  let z = lc.cloudGeom.x + 0.02 * lc.cloudGeom.y;
  let b = lc.planet.x * max(mu, 0.0);
  let c = z * (2.0 * lc.planet.x + z);
  let toBase = c / (sqrt(b * b + c) + b);
  let en = lcHorizontal(ground + sun * toBase);
  let weights = lcSampleFieldWeights(en);
  var shade = tau;
  if (weights.y > 0.0) {
    shade = mix(tau, lcSampleReadLight(en, 0.02, weights.x).x, weights.y);
  }
  // Diffuse irradiance returned by the ground never enters the direct glint path.
  let groundT = exp(-shade);
  let groundTail = lcBoundaryTail(vec2f(shade), vec2f(groundT)).x;
  let groundE = lcSampleSkyIrradiance(0.0, mu)
              + lcSampleTransmittance(0.0, mu) * (max(mu, 0.0) * (groundT + groundTail));
  let air = exp(-lcAtmExtinction(lcAtmDensity(alt * 0.0005)) * (alt * 0.001));
  let bounce = lc.groundAlbedo.rgb * groundE * flux * air * (boundary.y * lc.moonColor.w * MZ_INV_PI);
  var source = single + multiple + sky + bounce;
  if (lcProbe == 1u) { source = single; }
  if (lcProbe == 2u) { source = multiple; }
  if (lcProbe == 3u) { source = sky; }
  if (lcProbe == 4u) { source = bounce; }
  return source * lcAlbedo();
}

// Ultra-compact per-ray hoisted golden-rim constants (4 floats vs 16, minimizing live register pressure).
// Atmospheric transmittance & sky irradiance LUTs stay 100% altitude- and curvature-exact inside lcRadianceFast.
struct LcRayLightEnv {
  rimScale: f32,
  shoulderTau: f32,
  rimSharpW: f32,
  rimWideW: f32,
};

fn lcBuildRayLightEnv(dir: vec3f, sun: vec3f) -> LcRayLightEnv {
  let rimStrength = clamp(lc.localNorth.w, 0.0, 2.0);
  let rimWidth = clamp(lc.prevCloudMotion.w, 0.0, 2.0);
  var rimScale = 0.0;
  var shoulderTau = 0.50;
  var rimSharpW = 0.70;
  var rimWideW = 0.58;
  if (rimStrength > 0.0001) {
    let cosBacklit = max(0.0, dot(dir, sun));
    let cosFront = max(0.0, dot(-dir, sun) + 0.25);
    let wLo = min(rimWidth, 1.0);
    let wHi = max(0.0, rimWidth - 1.0);
    let pWide = mix(8.5, 3.3, wLo) / mix(1.0, 1.50, wHi);
    let pMid = mix(18.0, 8.5, wLo) / mix(1.0, 1.42, wHi);
    shoulderTau = mix(0.50, 0.24, wLo) * mix(1.0, 0.65, wHi);
    let rimLobe = (0.54 * min(rimWidth, 1.35)) * pow(cosBacklit, pWide)
                + 0.95 * pow(cosBacklit, pMid)
                + 1.40 * pow(cosBacklit, 20.0)
                + (0.14 * min(rimWidth, 1.35)) * pow(cosFront, 2.6);
    rimScale = rimLobe * (0.86 * rimStrength);
    rimSharpW = mix(0.70, 0.95, wLo);
    rimWideW = 0.58 * rimWidth;
  }
  return LcRayLightEnv(rimScale, shoulderTau, rimSharpW, rimWideW);
}

// Fast cached-base / local-delta radiance evaluator for high/medium/low tiers:
// - Reads CloudFieldCache irradiance ONCE and reuses field.medium.x directly for mid/far/deep solar tau
// - Uses 1 local near-field solar delta tap only on close visible cloud surfaces
// - Uses 2-tap horizon solar + analytic slab irradiance beyond 42 km instead of 8x lcMacroAt
// - Uses hoisted per-ray atmosphere LUTs within 20 km (exact curved-Earth LUTs beyond 20 km)
fn lcRadianceFast(
  p: vec3f,
  rho: f32,
  foot: f32,
  view: vec3f,
  sun: vec3f,
  phases: vec4f,
  sigma: f32,
  trans: f32,
  distM: f32,
  env: LcRayLightEnv
) -> vec3f {
  let alt = lcHeightAt(p);
  let h = clamp((alt - lc.cloudGeom.x) / lc.cloudGeom.y, 0.0, 1.0);
  let up = normalize(lc.localUp.xyz + p / (lc.planet.x + lc.camForward.w));
  let mu = dot(up, sun);
  let reach = min(18400.0, lcRoofDistance(alt, mu));

  let en = lcHorizontal(p);
  let w = lcSampleFieldWeights(en);

  // 1. Solar optical depth (cached-base + near-field local delta; 2-tap beyond 42 km).
  var path = vec2f(0.0);
  var field: LcIrradiance;
  var hasCachedField = false;

  if (w.y > 0.0) {
    if (lcTier >= 3u) {
      field = lcCachedIrradiance(en, h, w.x < 0.5);
    } else if (w.x <= 0.06 || w.x >= 0.94) {
      field = lcCachedIrradiance(en, h, w.x < 0.5);
    } else {
      field = lcBlendIrradiance(
        lcCachedIrradiance(en, h, true),
        lcCachedIrradiance(en, h, false),
        w.x
      );
    }
    hasCachedField = true;
  }

  // Scale-invariant footprint gate (zero extra live register pressure):
  // High uses lightweight 1-tap lcSolarMidDensity for crisp hero cauliflower shadows;
  // Medium/Low use fast lcMacroAt (zero detail texture VGPR overhead in lcRadianceFast).
  let solarDetailCut = select(14.0, select(10.5, 5.5, lcTier == 3u), lcTier >= 2u);
  if (w.y >= 0.999) {
    let first = min(43.0, reach);
    if (foot < solarDetailCut && trans > 0.10) {
      var r: f32;
      if (lcTier == 1u) {
        r = lcSolarMidDensity(p + sun * (first * 0.6666667), max(foot, 3.0));
      } else {
        r = lcMacroAt(p + sun * (first * 0.6666667), max(foot, 3.5));
      }
      let firstTau = sigma * first * (0.25 * rho + 0.75 * r);
      if (first >= reach) {
        path = vec2f(firstTau);
      } else {
        let q = p + sun * first;
        let qEn = lcHorizontal(q);
        let qH = (lcHeightAt(q) - lc.cloudGeom.x) / lc.cloudGeom.y;
        var tail = 0.0;
        if (qH > 0.0 && qH < 1.0) {
          let qw = lcSampleFieldWeights(qEn);
          if (qw.y > 0.5) {
            tail = lcSampleReadLight(qEn, qH, qw.x).r;
          } else {
            tail = field.medium.x;
          }
        }
        path = vec2f(firstTau + tail, firstTau);
      }
    } else {
      // Pure smooth cached optical depth (no coarse voxel-density subtraction -> zero 135m grid lines on Low/Med domes!).
      let firstTau = sigma * first * rho;
      path = vec2f(max(firstTau, field.medium.x), firstTau);
    }
  } else {
    // Beyond 42 km (or outer blend rim): branch-free 2-tap wide-footprint mip-filtered solar path
    // (zero trans-threshold snap, zero dynamic vector indexing, <=3 inlined macro expansions -> zero VGPR spill).
    let invScale = 1.0 / max(0.5, lc.cloudGeom.z);
    let t0 = min(reach, 320.0);
    let r0 = lcMacroAt(p + sun * (0.55 * t0), max(foot, 90.0 * invScale));
    let firstTau = sigma * min(43.0, reach) * (0.35 * rho + 0.65 * r0);
    var farTau = sigma * t0 * (0.25 * rho + 0.75 * r0);
    if (t0 < reach) {
      let t1 = min(reach, 2200.0);
      let r1 = lcMacroAt(p + sun * (0.5 * (t0 + t1)), max(foot, 190.0 * invScale));
      farTau += sigma * (t1 - t0) * r1;
      if (t1 < reach) {
        farTau += sigma * min(reach - t1, 9000.0) * (0.44 * r1);
      }
    }
    if (hasCachedField) {
      let cacheTau = max(0.0, field.medium.x + sigma * 36.0 * (rho - field.medium.a));
      path = vec2f(mix(farTau, cacheTau, w.y), firstTau);
    } else {
      path = vec2f(farTau, firstTau);
    }
  }

  let tau = path.x;

  // 2. Analytic irradiance closure beyond 42 km (zero extra zenith macro taps).
  if (w.y < 1.0) {
    let span = vec2f(1.0 - h, h) * lc.cloudGeom.y;
    let rTop = rho * 0.68;
    let rBot = mix(rho, rTop, 0.35);
    let optical = sigma * span * (vec2f(0.25 * rho) + 0.75 * vec2f(rTop, rBot));
    let open = exp(-optical);
    let capture = lcAlbedo() * (1.0 - 0.5 * (open.x + open.y));
    let second = capture * exp(-tau);
    let third = capture * second;
    let outerField = LcIrradiance(
      vec3f(second, third, capture * third),
      0.5 * (open * (1.0 + capture * (1.0 + capture * (1.0 + capture))) + lcBoundaryTail(optical, open)),
      vec4f(tau, optical.x, open.x, rho),
      optical.y
    );
    if (hasCachedField) {
      field = lcBlendIrradiance(outerField, field, w.y);
    } else {
      field = outerField;
    }
  }

  let overburden = min(tau, min(field.medium.x, field.medium.y));
  let baseMix = 0.78 * smoothstep(-0.04, 0.22, -dot(view, lc.localUp.xyz))
              * (1.0 - smoothstep(0.22, 0.48, h))
              * smoothstep(1.8, 5.5, overburden);
  let shortWeight = 1.0 - baseMix;
  let flat = sun - up * mu;
  let axis = select(mzBasisRight(up), flat / max(length(flat), 1e-5), length(flat) > 1e-5);

  let lengthM = min(78.0, 1.42 / sigma);
  let local = vec2f(mix(field.medium.a, rho, 0.35), field.medium.a);
  let unresolved = sigma * lengthM * (vec2f(0.32 * rho) + 0.68 * local - vec2f(field.medium.a));
  let corrected = field.diffuse * exp(-shortWeight * clamp(unresolved, vec2f(-0.42), vec2f(0.95)));
  let boundary = corrected / max(1.0, corrected.x + corrected.y);

  let vertical = exp(-vec2f(field.medium.y, field.below));
  let lateral = exp(-sigma * lengthM * (vec2f(0.32 * rho) + 0.68 * local));
  let escape = up * (vertical.x - vertical.y) + axis * ((lateral.x - lateral.y) * shortWeight)
             + sun * (exp(-tau) - exp(-field.medium.x)) * (0.55 * shortWeight);
  let strength = length(escape);
  let cosine = max(0.0, dot(view, escape)) / max(0.0001, strength);
  let mixW = smoothstep(0.035, 0.48, strength) * vec3f(0.58, 0.79, 0.90);
  let phase = mix(phases.yzw, vec3f(cosine * MZ_INV_PI), mixW);
  let beamT = exp(-tau);
  let fold = (1.0 - beamT) * exp(-0.55 * tau) * (1.0 - smoothstep(0.48, 0.95, dot(view, sun)));

  // Exact altitude- and curvature-dependent transmittance & sky irradiance LUTs (tiny 2D LUTs in L1 cache;
  // preserves exact low-sun sunset vertical gradient across 1..2.3 km cloud layers while freeing 12 live registers).
  let flux = select(lc.moonColor.rgb * lc.moonDirLux.w, lc.sunColor.rgb * lc.sunDirLux.w, lc.sunDirLux.w > 0.0);
  let beam = lcSampleTransmittance(alt * 0.001, mu) * flux;
  let skyFlux = lcSampleSkyIrradiance(alt * 0.001, mu) * flux;

  let broad = smoothstep(18.0, 64.0, foot * lc.cloudGeom.z)
            * smoothstep(0.5, 3.0, field.medium.y + field.below);
  let isotropic = dot(field.solar, vec3f(MZ_INV_4PI));
  let lowOrders = mix(dot(field.solar, phase), isotropic, 0.72 * broad);
  let direct = phases.x * beamT * (1.0 - 0.12 * fold);
  let lowSun = 1.0 - smoothstep(0.10, 0.44, mu);
  let flankIncidence = mix(0.24, 0.56, smoothstep(0.14, 0.72, h)) * lowSun * (1.0 - 0.72 * baseMix);
  let tilt = (lateral.x - exp(-sigma * lengthM * rho)) * (1.0 - broad) * shortWeight;
  let incidence = saturate(max(mu, flankIncidence) + (1.0 - mu * mu) * 1.15 * tilt);
  let backing = mix(2.0 * 400.0 * sigma * (0.5 * (rho + local.y)),
                    (2.0 * 400.0 / lc.cloudGeom.y) * (field.medium.y + field.below), baseMix);
  let tail = lcSolarTail(field, path, beamT, incidence, lateral, backing, direct + lowOrders, baseMix, mu);

  var goldenRim = vec3f(0.0);
  if (env.rimScale > 0.0001) {
    let sharpEdge = exp(-0.48 * tau) * (1.0 - exp(-3.1 * tau));
    let wideShoulder = exp(-env.shoulderTau * tau) * (1.0 - exp(-1.35 * tau));
    // Smoothly pre-filter both sharpEdge and wideShoulder beyond 18..68 km so distant backlit horizon
    // clouds never amplify optical-depth variations into HDR strobe fireflies while keeping <18 km 100% intact.
    let farRimFilter = 1.0 - smoothstep(18000.0, 52000.0, distM);
    let wideRimFilter = 1.0 - smoothstep(24000.0, 68000.0, distM);
    let rimBand = (env.rimSharpW * mix(0.20, 1.0, farRimFilter)) * sharpEdge
                + (env.rimWideW * mix(0.32, 1.0, wideRimFilter)) * wideShoulder;
    let goldenSun = (1.0 - smoothstep(0.12, 0.48, mu)) * smoothstep(0.01, 0.08, mu);
    let rimDistFade = smoothstep(120.0, 520.0, distM) * mix(0.38, 1.0, wideRimFilter);
    goldenRim = beam * vec3f(1.56, 0.76, 0.21) * (goldenSun * rimDistFade * env.rimScale * rimBand);
  }

  let morningCalm = 1.0 - 0.14 * smoothstep(0.32, 0.56, mu) * (1.0 - smoothstep(0.66, 0.80, mu));
  let single = beam * direct * morningCalm + goldenRim;
  let shadowClean = mix(smoothstep(0.04, 0.38, mu), 1.0, smoothstep(0.03, 0.35, beamT));
  let multiple = beam * (lowOrders * mix(0.58, 1.0, shadowClean) + tail) * morningCalm;
  let skyScale = mix(0.86, 0.78, smoothstep(0.45, 0.85, mu)) * morningCalm;
  let sky = skyFlux * (boundary.x * MZ_INV_PI * skyScale);

  // Ground bounce uses exact surface LUTs on High (and visible Med), and fast beam/sky proxy on Low / deep Med.
  let shade = mix(tau, field.medium.x, w.y);
  let groundT = exp(-shade);
  let groundTail = lcBoundaryTail(vec2f(shade), vec2f(groundT)).x;
  var bounce: vec3f;
  if (lcTier == 3u || (lcTier == 2u && trans < 0.45) || (lcTier == 1u && trans < 0.25)) {
    let groundFlux = skyFlux * 0.68 + beam * (max(mu, 0.0) * (groundT + groundTail) * 0.74);
    bounce = lc.groundAlbedo.rgb * groundFlux * (boundary.y * lc.moonColor.w * MZ_INV_PI);
  } else {
    let groundFlux = (lcSampleSkyIrradiance(0.0, mu)
                    + lcSampleTransmittance(0.0, mu) * (max(mu, 0.0) * (groundT + groundTail))) * flux;
    let air = exp(-lcAtmExtinction(lcAtmDensity(alt * 0.0005)) * (alt * 0.001));
    bounce = lc.groundAlbedo.rgb * groundFlux * air * (boundary.y * lc.moonColor.w * MZ_INV_PI);
  }
  return (single + multiple + sky + bounce) * lcAlbedo();
}

fn lcAerialBucket(bucket: vec4f, moment: f32, dir: vec3f, uv: vec2f) -> vec3f {
  if (bucket.a <= 0.0) {
    return vec3f(0.0);
  }
  let t = moment / bucket.a;
  let air = lcSampleAerialPerspective(uv, t);
  let haze = lcDayAir(air.inScatter, dot(dir, lc.localUp.xyz));
  let cloud = bucket.rgb * lcPathTransmittanceRgb(dir, t);
  return select(cloud + haze * bucket.a, cloud, lcProbe >= 1u && lcProbe <= 4u);
}

fn lcFootprint(pixelM: f32, nominal: f32) -> f32 {
  let foot = sqrt(pixelM * pixelM + 0.36 * nominal * nominal) / lc.cloudGeom.z;
  return foot * mix(1.0, 1.32 * lcFilterScale, smoothstep(2.0, 11.0, foot));
}

