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
  // lcBlueNoiseTex is a 64x64 toroidal Void-and-Cluster texture; direct modulo preserves seamless
  // blue-noise anti-correlation across 64px tile boundaries without block-edge vertical seams.
  let addr = pixel & vec2u(63u);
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
  let midFootMax = select(24.0, select(22.0, 12.0, lcTier == 3u), lcTier >= 2u);
  let midTransMin = select(0.10, select(0.16, 0.25, lcTier == 3u), lcTier >= 2u);
  if (foot >= midFootMax || trans <= midTransMin || lc.cloudWeather.w <= 0.001) {
    return lcBody(m, m.mass, foot);
  }
  let tower = smoothstep(0.13, 0.58, m.hCol) * (1.0 - m.calmSheet);
  let edge = 1.0 - smoothstep(0.14, 0.46, min(m.mass, m.base));
  let support = smoothstep(-0.135, -0.025, m.mass);
  let transFade = smoothstep(midTransMin, midTransMin + 0.12, trans);
  let amount = lc.cloudWeather.w * support * edge * transFade * (1.0 - 0.68 * m.calmSheet)
             * (1.0 - smoothstep(select(10.0, select(13.0, 6.5, lcTier == 3u), lcTier >= 2u), midFootMax, foot));
  var mass = m.mass;
  if (amount > 0.0) {
    let flow = lc.cloudFlow.xyz;
    let flowLen = length(flow.xz);
    let shearDir = select(vec2f(0.84, 0.54), flow.xz / max(flowLen, 1e-4), flowLen > 1.0);
    let wispEdge = 1.0 - smoothstep(-0.02, 0.24, min(m.mass, m.base));
    let bottomWisp = (1.0 - smoothstep(0.10, 0.44, m.hCol)) * (1.0 - 0.55 * m.calmSheet);
    var q = m.q + (m.billow.gar - vec3f(0.49)) * vec3f(54.0, -37.0, 48.0);
    let curlFootMax = select(13.5, 9.5, lcTier == 2u);
    if (lcTier < 3u && foot < curlFootMax && (lcTier == 1u || trans > 0.30)) {
      let curlUv = (m.q.xz + flow.xz * 0.04) / 1590.0 + m.hCol * vec2f(0.12, -0.09);
      let curl = textureSampleLevel(lcCurlNoiseTex, lcRepeatLinear, curlUv,
                                    log2(max(1.0, foot * (128.0 / 1590.0)))) * 2.0 - vec4f(1.0);
      let curlFade = select(1.0, (1.0 - smoothstep(6.2, 9.5, foot)) * smoothstep(0.30, 0.48, trans), lcTier == 2u);
      // Combine macro swirl (`curl.xy`) with already-baked high-frequency fringe curl (`curl.zw`, periods 12/24).
      q += vec3f(curl.x, 0.28 * curl.z, curl.y) * (mix(37.0, 19.0, tower) * curlFade)
         + vec3f(curl.z, 0.16 * curl.w, curl.w) * (mix(12.0, 24.0, wispEdge) * curlFade);
    }
    // Zero-fetch asymmetric wind-sheared detail coordinates: stronger streaking on frayed undersides,
    // proud compact cauliflower turrets on upper crowns (breaks symmetric capsule/pillow silhouettes).
    let shearStretch = mix(0.30, 0.18, smoothstep(0.14, 0.64, m.hCol));
    let qAnisoXZ = q.xz - shearDir * (dot(q.xz, shearDir) * shearStretch) + shearDir * (m.hCol * 42.0);
    let qMid = vec3f(qAnisoXZ.x, q.y, qAnisoXZ.y);
    let mid = lcDetailGrain4((qMid.yzx + flow.yzx * 0.06) / 386.0 + vec3f(0.18, 0.27, 0.09),
                             log2(max(1.0, foot * (78.0 / 386.0))));
    let bud = mid.r - 0.48;    // 4/8/16 cauliflower Worley
    let shred = mid.g - 0.52;  // 6/12/24 ridged turbulent vapor shredder
    let tuft = mid.b - 0.49;   // 10/20 fine boiling micro-tufts
    var carve = mix(0.18, 0.32, tower) * bud
              + mix(0.115, 0.168, wispEdge) * shred
              + mix(0.092, 0.142, max(tower, wispEdge)) * tuft
              - 0.040 * tower * (1.0 - smoothstep(0.20, 0.45, mid.r));
    // Net-eroding asymmetric edge & bottom fraying using pre-baked Nubis detail FBM (`mid.a`) and ridged `mid.g`.
    carve += wispEdge * (0.054 * (mid.a - 0.53) - (0.032 + 0.030 * bottomWisp) * (1.0 - smoothstep(0.18, 0.56, mid.g)));
    let parent = smoothstep(0.35, 0.67, m.billow.r) * (1.0 - m.calmSheet);
    let foldCut = select(15.5, 19.5, lcTier == 1u || lcTier == 2u);
    let fold = parent * smoothstep(0.21, 0.55, m.hCol) * (1.0 - smoothstep(4.5, foldCut, foot));
    carve += fold * (0.088 * bud + 0.036 * tuft - 0.064 * (1.0 - smoothstep(0.20, 0.50, mid.r)));
    if (lcTier == 1u) {
      let fine = 1.0 - smoothstep(2.6, 6.5, foot);
      if (fine > 0.0 && trans > 0.20) {
        let nested = qMid.zxy + (mid.gbr - vec3f(0.5)) * vec3f(23.0, -17.0, 28.0);
        let small = lcDetailGrain4((nested + flow.zxy * 0.13) / 137.0 + vec3f(0.07, 0.53, 0.31),
                                   log2(max(1.0, foot * (72.0 / 137.0))));
        carve += fine * ((0.072 + 0.050 * tower) * (small.r - 0.48) + 0.034 * wispEdge * (small.a - 0.52));
      }
    }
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

fn lcSolarMacroAt(p: vec3f, foot: f32) -> f32 {
  let h = (lcHeightAt(p) - lc.cloudGeom.x) / lc.cloudGeom.y;
  return lcSolarMacroDensity(p, h, foot);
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
  // At grazing sunset angles, preserve mid-depth Eddington multi-scattering (tau ~ 2..10) so backlit
  // cumulus bodies display continuous warm ivory -> champagne -> warm taupe -> cool slate layers,
  // while keeping deep storm bottoms (depth.x > 14) naturally cool and dark.
  let lowSunBase = select(
    smoothstep(0.05, 0.42, sunElev),
    max(smoothstep(0.03, 0.36, sunElev), 0.64 * exp(-0.12 * depth.x) * smoothstep(-0.01, 0.06, sunElev)),
    lcTier > 0u
  );
  let obliqueTransGate = mix(lowSunBase, 1.0, smoothstep(0.06, 0.40, beamT));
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
  let isDaySun = lc.sunDirLux.w > 0.0;
  let flux = select(lc.moonColor.rgb * vec3f(0.88, 0.95, 1.12) * lc.moonDirLux.w, lc.sunColor.rgb * lc.sunDirLux.w, isDaySun);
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
    goldenRim = beam * goldenRimTint * (goldenSun * rimDistFade * rimLobe * rimBand * (0.68 * rimStrength));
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
  let bounceNightScale = select(0.35, 1.0, isDaySun);
  let bounce = lc.groundAlbedo.rgb * groundE * flux * air * (boundary.y * lc.moonColor.w * MZ_INV_PI * bounceNightScale);
  var source = single + multiple + sky + bounce;
  if (lcProbe == 1u) { source = single; }
  if (lcProbe == 2u) { source = multiple; }
  if (lcProbe == 3u) { source = sky; }
  if (lcProbe == 4u) { source = bounce; }
  return source * lcAlbedo();
}

// Single-scalar per-ray golden-rim lobe factor (1 float vs 4-float struct, freeing 3 loop-carried VGPRs).
// Uniform-only width parameters (shoulderTau, rimSharpW, rimWideW) are derived inside the low-sun branch.
fn lcBuildRayRimScale(dir: vec3f, sun: vec3f) -> f32 {
  let rimStrength = clamp(lc.localNorth.w, 0.0, 2.0);
  if (rimStrength <= 0.0001 || dot(lc.localUp.xyz, sun) >= 0.55) {
    return 0.0;
  }
  let rimWidth = clamp(lc.prevCloudMotion.w, 0.0, 2.0);
  let cosBacklit = max(0.0, dot(dir, sun));
  let cosFront = max(0.0, dot(-dir, sun) + 0.25);
  let wLo = min(rimWidth, 1.0);
  let wHi = max(0.0, rimWidth - 1.0);
  let pWide = mix(8.5, 3.3, wLo) / mix(1.0, 1.50, wHi);
  let pMid = mix(18.0, 8.5, wLo) / mix(1.0, 1.42, wHi);
  let rimLobe = (0.54 * min(rimWidth, 1.35)) * pow(cosBacklit, pWide)
              + 0.95 * pow(cosBacklit, pMid)
              + 1.40 * pow(cosBacklit, 20.0)
              + (0.14 * min(rimWidth, 1.35)) * pow(cosFront, 2.6);
  return rimLobe * (0.68 * rimStrength);
}

// Fast cached-base / local-delta radiance evaluator for high/medium/low tiers:
// - Reads CloudFieldCache irradiance ONCE and reuses field.medium.x directly for mid/far/deep solar tau
// - Uses 1 local near-field solar delta tap only on close visible cloud surfaces
// - Uses 2-tap horizon solar + analytic slab irradiance beyond 42 km via unified scalar lcSolarMacroAt
// - Uses exact curved-Earth atmosphere LUTs with zero extra live VGPRs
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
  rimScale: f32,
  litGroups: u32
) -> vec3f {
  let alt = lcHeightAt(p);
  let h = clamp((alt - lc.cloudGeom.x) / lc.cloudGeom.y, 0.0, 1.0);
  let up = normalize(lc.localUp.xyz + p / (lc.planet.x + lc.camForward.w));
  let mu = dot(up, sun);
  let reach = min(18400.0, lcRoofDistance(alt, mu));
  let flat = sun - up * mu;
  let axis = select(mzBasisRight(up), flat / max(length(flat), 1e-5), length(flat) > 1e-5);
  let lengthM = min(78.0, 1.42 / sigma);

  let en = lcHorizontal(p);
  let w = lcSampleFieldWeights(en);

  // 1. Solar optical depth + visible first-2-groups 3D cauliflower local self-shadowing & lateral probe.
  // Single lcSolarMacroAt call site across all regimes keeps VGPR pressure minimal and occupancy high.
  var path = vec2f(0.0);
  var field: LcIrradiance;

  if (w.y > 0.0) {
    let blendCascades = lcTier == 1u && w.x > 0.06 && w.x < 0.94;
    let readFar = w.x < 0.5 || blendCascades;
    let readNear = w.x >= 0.5 || blendCascades;
    if (readFar) {
      field = lcCachedIrradiance(en, h, true);
    }
    if (readNear) {
      let nearField = lcCachedIrradiance(en, h, false);
      if (blendCascades) {
        field = lcBlendIrradiance(field, nearField, w.x);
      } else {
        field = nearField;
      }
    }
  }

  let solarDetailCut = select(10.0, select(5.0, 4.4, lcTier == 3u), lcTier >= 2u);
  let solarTransMin = select(0.10, select(0.22, 0.28, lcTier == 3u), lcTier >= 2u);
  let inCache = w.y >= 0.999;
  let first = min(43.0, reach);
  let heroCut = select(23.0, 21.0, lcTier == 2u);
  let doHeroRelief = inCache && (lcTier == 1u || lcTier == 2u) && litGroups < 2u && foot < heroCut && trans > 0.24;
  let heroW = select(0.0, (1.0 - smoothstep(heroCut * 0.68, heroCut, foot)) * smoothstep(0.24, 0.42, trans), doHeroRelief);
  let doNearSolar = inCache && !doHeroRelief && foot < solarDetailCut && trans > solarTransMin;
  let invScale = 1.0 / max(0.5, lc.cloudGeom.z);
  let kScale = clamp(foot * lc.cloudGeom.z * (1.0 / 36.0), 1.0, 2.4);
  let d1 = min(reach, clamp(0.65 / sigma, 28.0, 58.0) * kScale);
  let d2 = min(reach, clamp(1.85 / sigma, 84.0, 165.0) * kScale);
  // High-sun probe checks sunlit lateral flank (`low`); low-sun probe checks upper-back sky crevice
  // because `sun` already coincides with the sun-facing lateral flank `low` at sunset/sunrise.
  let lowDir = axis * 0.99015 + up * 0.14;
  let skyCreviceDir = normalize(up * 0.78 - axis * 0.62);
  let lowSunSideW = 1.0 - smoothstep(0.18, 0.52, mu);
  let sideDir = normalize(mix(lowDir, skyCreviceDir, lowSunSideW));
  let sideDist = 0.58 * lengthM * clamp(kScale * 0.85, 1.0, 1.8);
  let t0 = min(reach, 320.0);
  let t1 = min(reach, 2200.0);
  let tapCount = select(
    select(1, 2, t0 < reach),
    select(select(0, 1, doNearSolar), 3, doHeroRelief),
    inCache
  );
  var r0 = 0.0;
  var r1 = 0.0;
  var rSide = 0.0;
  var farTau = 0.0;

  for (var si = 0; si < tapCount; si++) {
    var probeVec: vec3f;
    var sFoot: f32;
    if (!inCache) {
      let sDist = select(0.55 * t0, 0.5 * (t0 + t1), si == 1);
      probeVec = sun * sDist;
      sFoot = max(foot, select(90.0, 190.0, si == 1) * invScale);
    } else if (doHeroRelief) {
      if (si == 0) {
        probeVec = sun * (d1 * 0.72);
        sFoot = max(foot, 3.5);
      } else if (si == 1) {
        probeVec = sun * (0.5 * (d1 + d2));
        sFoot = max(foot, 7.5);
      } else {
        probeVec = sideDir * sideDist;
        sFoot = max(foot, 4.0);
      }
    } else {
      probeVec = sun * (first * 0.6666667);
      sFoot = select(max(foot, 3.5), max(foot, 18.5), lcTier == 1u);
    }
    let rTap = lcSolarMacroAt(p + probeVec, sFoot);
    if (si == 0) {
      r0 = rTap;
      if (!inCache) {
        farTau = sigma * t0 * (0.25 * rho + 0.75 * rTap);
      }
    } else if (si == 1) {
      if (inCache) {
        r1 = rTap;
      } else {
        farTau += sigma * (t1 - t0) * rTap;
        if (t1 < reach) {
          farTau += sigma * min(reach - t1, 9000.0) * (0.44 * rTap);
        }
      }
    } else {
      rSide = rTap;
    }
  }

  if (inCache) {
    if (doHeroRelief) {
      let flow = lc.cloudFlow.xyz;
      let flowLen = length(flow.xz);
      let shearDir = select(vec2f(0.84, 0.54), flow.xz / max(flowLen, 1e-4), flowLen > 1.0);
      let detailLod = log2(max(1.0, foot * (78.0 / 386.0)));
      var rNear = r0;
      if (rNear > 0.0005 && lc.cloudWeather.w > 0.001) {
        let midW = lc.cloudWeather.w * smoothstep(0.0005, 0.07, rNear)
                 * (1.0 - smoothstep(13.0, heroCut, foot)) * (1.0 - smoothstep(0.38, 0.88, rNear));
        if (midW > 0.0) {
          let pSun = p + sun * (d1 * 0.72);
          let hSun = clamp((lcHeightAt(pSun) - lc.cloudGeom.x) / lc.cloudGeom.y, 0.0, 1.0);
          let stretchSun = mix(0.30, 0.18, smoothstep(0.14, 0.64, hSun));
          let qSun = lcToRefPos(pSun, hSun) + flow + LC_FIELD_BIAS;
          let qSunXZ = qSun.xz - shearDir * (dot(qSun.xz, shearDir) * stretchSun) + shearDir * (hSun * 42.0);
          let qSunMid = vec3f(qSunXZ.x, qSun.y, qSunXZ.y);
          let mid = lcDetailGrain4((qSunMid.yzx + flow.yzx * 0.06) / 386.0 + vec3f(0.18, 0.27, 0.09), detailLod);
          let carve = 0.27 * (mid.r - 0.48) + 0.135 * (mid.g - 0.52) + 0.115 * (mid.b - 0.49);
          rNear = clamp(rNear + midW * carve * 1.48, 0.0, 1.0);
        }
      }
      r0 = rNear;
      // Carved upper-sky / lateral crevice probe so deep shadow bellies (tau > 8, where sky ambient dominates)
      // resolve crisp 3D cauliflower skylight AO instead of falling back to smooth macro voxels.
      if (rSide > 0.0005 && foot < 17.0 && lc.cloudWeather.w > 0.001) {
        let sideW = lc.cloudWeather.w * smoothstep(0.0005, 0.06, rSide)
                  * (1.0 - smoothstep(11.0, 17.0, foot)) * (1.0 - smoothstep(0.42, 0.90, rSide));
        if (sideW > 0.0) {
          let pSide = p + sideDir * sideDist;
          let hSide = clamp((lcHeightAt(pSide) - lc.cloudGeom.x) / lc.cloudGeom.y, 0.0, 1.0);
          let stretchSide = mix(0.30, 0.18, smoothstep(0.14, 0.64, hSide));
          let qSide = lcToRefPos(pSide, hSide) + flow + LC_FIELD_BIAS;
          let qSideXZ = qSide.xz - shearDir * (dot(qSide.xz, shearDir) * stretchSide) + shearDir * (hSide * 42.0);
          let qSideMid = vec3f(qSideXZ.x, qSide.y, qSideXZ.y);
          let midS = lcDetailGrain4((qSideMid.yzx + flow.yzx * 0.06) / 386.0 + vec3f(0.18, 0.27, 0.09), detailLod);
          let carveS = 0.26 * (midS.r - 0.48) + 0.135 * (midS.g - 0.52) + 0.110 * (midS.b - 0.49);
          rSide = clamp(rSide + sideW * carveS * 1.42, 0.0, 1.0);
        }
      }
      let firstTau = sigma * d1 * (0.28 * rho + 0.72 * rNear);
      let seg2Tau = sigma * max(0.0, d2 - d1) * (0.35 * rNear + 0.65 * r1);
      var tail = 0.0;
      if (d2 < reach) {
        let q = p + sun * d2;
        let qEn = lcHorizontal(q);
        let qH = (lcHeightAt(q) - lc.cloudGeom.x) / lc.cloudGeom.y;
        if (qH > 0.0 && qH < 1.0) {
          let qw = lcSampleFieldWeights(qEn);
          if (qw.y > 0.5) {
            tail = lcSampleReadLight(qEn, qH, qw.x).r;
          } else {
            tail = field.medium.x;
          }
        }
      }
      let heroPath = vec2f(firstTau + seg2Tau + tail, firstTau);
      let cachedFirst = sigma * first * rho;
      let cachedPath = vec2f(max(cachedFirst, field.medium.x), cachedFirst);
      path = mix(cachedPath, heroPath, heroW);
    } else if (doNearSolar) {
      var r = r0;
      if (lcTier == 1u && r > 0.0005 && lc.cloudWeather.w > 0.001) {
        let midW = lc.cloudWeather.w * smoothstep(0.0005, 0.08, r)
                 * (1.0 - smoothstep(4.5, 9.5, foot)) * (1.0 - smoothstep(0.32, 0.78, r));
        if (midW > 0.0) {
          let pSun = p + sun * (first * 0.6666667);
          let hSun = (lcHeightAt(pSun) - lc.cloudGeom.x) / lc.cloudGeom.y;
          let advSun = lcToRefPos(pSun, hSun) + lc.cloudFlow.xyz * 1.06 + LC_FIELD_BIAS;
          let mid = lcDetailGrain4(advSun.yzx / 386.0 + vec3f(0.18, 0.27, 0.09),
                                   log2(max(1.0, foot * (78.0 / 386.0))));
          let carve = 0.25 * (mid.r - 0.48) + 0.074 * (mid.g - 0.54) + 0.065 * (mid.b - 0.48);
          r = clamp(r + midW * carve * 1.35, 0.0, 1.0);
        }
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
        let nearPath = vec2f(firstTau + tail, firstTau);
        let cachedFirst = sigma * first * rho;
        let cachedPath = vec2f(max(cachedFirst, field.medium.x), cachedFirst);
        let nearSolarW = (1.0 - smoothstep(solarDetailCut * 0.72, solarDetailCut, foot))
                       * smoothstep(solarTransMin, solarTransMin + 0.14, trans);
        path = mix(cachedPath, nearPath, nearSolarW);
      }
    } else {
      // Pure smooth cached optical depth (no coarse voxel-density subtraction -> zero 135m grid lines on Low/Med domes!).
      let firstTau = sigma * first * rho;
      path = vec2f(max(firstTau, field.medium.x), firstTau);
    }
  } else {
    let firstTau = sigma * first * (0.35 * rho + 0.65 * r0);
    if (w.y > 0.0) {
      let cacheTau = max(0.0, field.medium.x + sigma * 36.0 * (rho - field.medium.a));
      path = vec2f(mix(farTau, cacheTau, w.y), firstTau);
    } else {
      path = vec2f(farTau, firstTau);
    }
  }

  let tau = path.x;
  let beamT = exp(-tau);
  // Local carved self-shadow delta relative to coarse 101m/656m cached optical depth:
  // negative on protruding sunlit cauliflower crests/crevices, positive inside occluded pockets.
  let localDeltaTau = clamp(tau - field.medium.x, -2.6, 3.2);
  let localRelief = mix(1.0, clamp(exp(-localDeltaTau * 0.46), 0.34, 2.35), heroW);

  // 2. Analytic irradiance closure beyond 42 km (in-place mix avoids a second 10-float LcIrradiance struct).
  if (w.y < 1.0) {
    let span = vec2f(1.0 - h, h) * lc.cloudGeom.y;
    let rTop = rho * 0.68;
    let rBot = mix(rho, rTop, 0.35);
    let optical = sigma * span * (vec2f(0.25 * rho) + 0.75 * vec2f(rTop, rBot));
    let open = exp(-optical);
    let capture = lcAlbedo() * (1.0 - 0.5 * (open.x + open.y));
    let second = capture * beamT;
    let third = capture * second;
    let outerDiffuse = 0.5 * (open * (1.0 + capture * (1.0 + capture * (1.0 + capture))) + lcBoundaryTail(optical, open));
    field.solar = mix(vec3f(second, third, capture * third), field.solar, w.y);
    field.diffuse = mix(outerDiffuse, field.diffuse, w.y);
    field.medium = mix(vec4f(tau, optical.x, open.x, rho), field.medium, w.y);
    field.below = mix(optical.y, field.below, w.y);
  }

  let overburden = min(tau, min(field.medium.x, field.medium.y));
  let baseMix = 0.78 * smoothstep(-0.04, 0.22, -dot(view, lc.localUp.xyz))
              * (1.0 - smoothstep(0.22, 0.48, h))
              * smoothstep(1.8, 5.5, overburden);
  let shortWeight = 1.0 - baseMix;

  let rawLocal = vec2f(mix(field.medium.a, rho, 0.35), field.medium.a);
  let sunFlank = mix(rSide, r0, lowSunSideW);
  let local = mix(rawLocal, vec2f(sunFlank, rSide), heroW);
  let unresolved = sigma * lengthM * (vec2f(0.32 * rho) + 0.68 * local - vec2f(field.medium.a));
  let corrected = field.diffuse * exp(-shortWeight * clamp(unresolved, vec2f(-0.55), vec2f(1.10)));
  let boundary = corrected / max(1.0, corrected.x + corrected.y);

  let vertical = exp(-vec2f(field.medium.y, field.below));
  let lateral = exp(-sigma * lengthM * (vec2f(0.32 * rho) + 0.68 * local));
  let escape = up * (vertical.x - vertical.y) + axis * ((lateral.x - lateral.y) * shortWeight)
             + sun * (beamT - exp(-field.medium.x)) * (0.55 * shortWeight);
  let strength = length(escape);
  let cosine = max(0.0, dot(view, escape)) / max(0.0001, strength);
  let mixW = smoothstep(0.035, 0.48, strength) * vec3f(0.58, 0.79, 0.90);
  let phase = mix(phases.yzw, vec3f(cosine * MZ_INV_PI), mixW);
  let fold = (1.0 - beamT) * exp(-0.55 * tau) * (1.0 - smoothstep(0.48, 0.95, dot(view, sun)));

  // Exact altitude- and curvature-dependent transmittance & sky irradiance LUTs (tiny 2D LUTs in L1 cache;
  // preserves exact low-sun sunset vertical gradient across 1..2.3 km cloud layers while freeing 12 live registers).
  let isDaySun = lc.sunDirLux.w > 0.0;
  let flux = select(lc.moonColor.rgb * vec3f(0.88, 0.95, 1.12) * lc.moonDirLux.w, lc.sunColor.rgb * lc.sunDirLux.w, isDaySun);
  let beam = lcSampleTransmittance(alt * 0.001, mu) * flux;
  let skyFlux = lcSampleSkyIrradiance(alt * 0.001, mu) * flux;

  // Preserve crisp directional forward/lobe phase across the 1..18 km hero zone (defer isotropic wash to far shells).
  let broad = smoothstep(48.0, 120.0, foot * lc.cloudGeom.z)
            * smoothstep(0.5, 3.0, field.medium.y + field.below);
  let isotropic = dot(field.solar, vec3f(MZ_INV_4PI));
  let lowOrders = mix(dot(field.solar, phase), isotropic, 0.36 * broad);
  let direct = phases.x * beamT * (1.0 - 0.12 * fold);
  let lowSun = 1.0 - smoothstep(0.10, 0.44, mu);
  let flankIncidence = mix(0.24, 0.56, smoothstep(0.14, 0.72, h)) * lowSun * (1.0 - 0.72 * baseMix);
  let tilt = (lateral.x - exp(-sigma * lengthM * rho)) * (1.0 - broad) * shortWeight;
  let incidence = saturate(max(mu, flankIncidence) + (1.0 - mu * mu) * 1.25 * tilt);
  let backing = mix(2.0 * 400.0 * sigma * (0.5 * (rho + local.y)),
                    (2.0 * 400.0 / lc.cloudGeom.y) * (field.medium.y + field.below), baseMix);
  let tail = lcSolarTail(field, path, beamT, incidence, lateral, backing, direct + lowOrders, baseMix, mu);

  var goldenRim = vec3f(0.0);
  if (rimScale > 0.0001 && mu > 0.01 && mu < 0.48) {
    let rimWidth = clamp(lc.prevCloudMotion.w, 0.0, 2.0);
    let wLo = min(rimWidth, 1.0);
    let wHi = max(0.0, rimWidth - 1.0);
    let shoulderTau = mix(0.42, 0.20, wLo) * mix(1.0, 0.65, wHi);
    let goldenSun = (1.0 - smoothstep(0.12, 0.48, mu)) * smoothstep(0.01, 0.08, mu);
    let sharpEdge = exp(-0.52 * tau) * (1.0 - exp(-2.9 * tau));
    let wideShoulder = exp(-shoulderTau * tau) * (1.0 - exp(-1.25 * tau));
    // Smoothly pre-filter both sharpEdge and wideShoulder beyond 18..68 km so distant backlit horizon
    // clouds never amplify optical-depth variations into HDR strobe fireflies while keeping <18 km 100% intact.
    let farRimFilter = 1.0 - smoothstep(18000.0, 52000.0, distM);
    let wideRimFilter = 1.0 - smoothstep(24000.0, 68000.0, distM);
    let rimBand = (mix(0.52, 0.72, wLo) * mix(0.20, 1.0, farRimFilter)) * sharpEdge
                + ((0.64 * rimWidth) * mix(0.32, 1.0, wideRimFilter)) * wideShoulder;
    let rimDistFade = smoothstep(120.0, 520.0, distM) * mix(0.38, 1.0, wideRimFilter);
    // Natural warm sunlit ivory-champagne tint (lets `beam` Rayleigh transmittance drive sunset hue without neon orange outlining).
    goldenRim = beam * vec3f(1.18, 0.92, 0.62) * (goldenSun * rimDistFade * rimScale * rimBand);
  }

  let morningCalm = 1.0 - 0.14 * smoothstep(0.32, 0.56, mu) * (1.0 - smoothstep(0.66, 0.80, mu));
  let single = beam * direct * morningCalm + goldenRim;
  let shadowClean = mix(smoothstep(0.04, 0.36, mu), 1.0, smoothstep(0.03, 0.32, beamT));

  // Local-relief-gated backlit penetration: concentrates warm multi-scattering inside locally thin crevices
  // & sunlit cauliflower shoulders instead of spraying flat uniform fill across dark shadow troughs.
  let cosBack = max(0.0, dot(-view, sun));
  let backPhase = mix(0.14, 0.80, pow(cosBack, 2.5)) + 0.34 * pow(cosBack, 7.0);
  let midPenTau = (exp(-0.26 * tau) * 0.64 + exp(-0.12 * tau) * 0.36) * (1.0 - exp(-1.60 * tau));
  let sunAboveW = select(0.0, smoothstep(0.005, 0.075, mu), isDaySun);
  let penStrength = mix(0.16, 0.04, smoothstep(0.18, 0.55, mu));
  let lobeTransTint = mix(vec3f(0.98, 0.97, 0.96), vec3f(1.06, 0.93, 0.78), lowSun);
  let reliefPenGate = clamp(localRelief * localRelief, 0.25, 2.40);
  let lobePen = beam * lobeTransTint * (midPenTau * backPhase * reliefPenGate * (penStrength * sunAboveW * (1.0 - 0.55 * baseMix)));

  // Nubis depth-probability (zero extra fetches): carves micro-tonal relief between dense sculpted crests
  // and recessed crevices while releasing smoothly on luminous backlit silver-lining rims.
  let powder = mix(0.32, 1.0, pow(saturate(rho * 2.4), mix(0.42, 1.25, h)));
  let rimRelease = smoothstep(0.18, 0.55, beamT) * smoothstep(0.35, 0.80, cosBack);
  let msPowder = mix(powder, 1.0, rimRelease);

  let multiple = (beam * ((lowOrders * mix(0.70, 1.0, shadowClean) + tail) * localRelief) * morningCalm + lobePen) * msPowder;
  // Deep-shadow carved skylight AO (`creviceAo`) + golden-hour warm/cool two-tone shadow separation:
  //   - Open upper/side cauliflower crevices catch pure cool atmospheric zenith blue (`sky`)
  //   - Sun-facing lower undersides & protruding backlit swells catch warm golden horizon scatter (`warmHorizonFill`)
  let skyCreviceAo = mix(1.0, clamp(exp(-sigma * sideDist * (rSide - field.medium.a) * 0.86), 0.42, 1.60), heroW);
  let skyScale = mix(1.08, 0.82, smoothstep(0.45, 0.85, mu)) * morningCalm;
  let floorMin = select(0.0, 0.035 * (1.0 - 0.50 * baseMix), isDaySun);
  let boundaryEff = max(boundary.x, floorMin) * skyCreviceAo;
  let coolZenithTint = mix(
    vec3f(1.0),
    vec3f(0.86, 0.94, 1.15),
    select(0.0, lowSun * (1.0 - 0.55 * beamT), isDaySun)
  );
  let sky = skyFlux * coolZenithTint * (boundaryEff * MZ_INV_PI * skyScale);
  // Complementary warm horizon bounce attenuated by optical depth (`tau` + `below`):
  // keeps thick overhead storm canopies cool slate-charcoal while warming thin-to-medium backlit undersides.
  let warmBellyMask = select(0.0, lowSun * sunAboveW * (1.0 - 0.55 * baseMix), isDaySun);
  let warmTauGate = exp(-0.14 * tau) * (0.35 + 0.65 * exp(-0.20 * field.below));
  let undersideAccess = mix(0.32, 1.0, 1.0 - smoothstep(0.18, 0.76, h)) * mix(0.42, 1.0, boundary.y + 0.30 * boundary.x);
  let warmCrestRelief = mix(0.75, 1.38, clamp((localRelief - 0.45) * 0.65, 0.0, 1.0)) * mix(0.70, 1.25, clamp(skyCreviceAo * 0.72, 0.0, 1.0));
  let warmHorizonFill = beam * vec3f(1.06, 0.92, 0.72)
    * (0.022 * warmBellyMask * warmTauGate * undersideAccess * mix(0.24, 1.0, pow(cosBack, 2.0)) * warmCrestRelief * msPowder);

  // Ground bounce uses exact surface LUTs on Ultra (visible front) and fast beam/sky proxy on High/Med/Low.
  let shade = mix(tau, field.medium.x, w.y);
  let groundT = exp(-shade);
  let groundTail = lcBoundaryTail(vec2f(shade), vec2f(groundT)).x;
  let bounceNightScale = select(0.35, 1.0, isDaySun);
  var bounce: vec3f;
  if (lcTier >= 2u || (lcTier == 1u && trans < 0.50)) {
    let groundFlux = skyFlux * 0.78 + beam * (max(mu, 0.0) * (groundT + groundTail) * 0.80);
    bounce = lc.groundAlbedo.rgb * groundFlux * (boundary.y * lc.moonColor.w * MZ_INV_PI * bounceNightScale);
  } else {
    let groundFlux = (lcSampleSkyIrradiance(0.0, mu)
                    + lcSampleTransmittance(0.0, mu) * (max(mu, 0.0) * (groundT + groundTail))) * flux;
    let air = exp(-lcAtmExtinction(lcAtmDensity(alt * 0.0005)) * (alt * 0.001));
    bounce = lc.groundAlbedo.rgb * groundFlux * air * (boundary.y * lc.moonColor.w * MZ_INV_PI * bounceNightScale);
  }
  return (single + multiple + sky + warmHorizonFill + bounce) * lcAlbedo();
}

fn lcAerialBucket(bucket: vec4f, moment: f32, dir: vec3f, uv: vec2f) -> vec3f {
  if (bucket.a <= 0.0) {
    return vec3f(0.0);
  }
  let t = moment / bucket.a;
  let air = lcSampleAerialPerspective(uv, dir, t);
  let haze = lcDayAir(air.inScatter, dot(dir, lc.localUp.xyz));
  let cloud = bucket.rgb * lcPathTransmittanceRgb(dir, t);
  return select(cloud + haze * bucket.a, cloud, lcProbe >= 1u && lcProbe <= 4u);
}

fn lcFootprint(pixelM: f32, nominal: f32) -> f32 {
  // Decouple step-size aliasing weight in the hero/mid zone (<14 km) where blue-noise + TAA resolve
  // sub-step 3D cauliflower carving, while preserving full 0.36 Nyquist horizon filtering beyond 18 km.
  let stepWeight = select(0.36, mix(0.04, 0.36, smoothstep(14.0, 38.0, pixelM)), lcTier > 0u);
  let foot = sqrt(pixelM * pixelM + stepWeight * nominal * nominal) / lc.cloudGeom.z;
  return foot * mix(1.0, 1.32 * lcFilterScale, smoothstep(2.0, 11.0, foot));
}

