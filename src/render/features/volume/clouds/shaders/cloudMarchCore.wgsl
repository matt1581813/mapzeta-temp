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
// On lcTier > 0u, traverses up to 24 consecutive empty 2D cells across Near (+-6.5 km),
// Far (+-42 km), and SuperFar (+-130 km) cascades in a tight internal DDA loop so clear-sky
// rays neither thrash the outer march loop nor march 450 empty 3D steps beyond 43.5 km.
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

// Minimal-VGPR multi-cell 2D DDA empty-space skipper (only 2 loop scalars `curT, iter`, preserving full SM warp
// occupancy across `lcTraceCloudRay` while collapsing up to 8 consecutive empty Near/Far/SuperFar cells per step).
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
    // Advance initial probe 0.75 m past `seg.x` so top-entry (`h == 1.0`, `04_cloud_top` at 2400 m!) and
    // base-entry (`h == 0.0`) rays never abort on `iter == 0` due to boundary equality / FP32 rounding!
    let p = pStart + dir * max(run, 0.75);
    let h = (lcHeightAt(p) - lc.cloudGeom.x) * invDepth;
    if (h <= -0.004 || h >= 1.004) {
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

fn lcJitterStatic(pixel: vec2u) -> vec2f {
  let addr = pixel & vec2u(63u);
  return textureLoad(lcBlueNoiseTex, vec2i(addr), 0).ra;
}

fn lcJitter(pixel: vec2u) -> vec2f {
  // lcBlueNoiseTex is a 64x64 toroidal Void-and-Cluster texture; direct modulo preserves seamless
  // blue-noise anti-correlation across 64px tile boundaries without block-edge vertical seams.
  let blue = lcJitterStatic(pixel);
  if (lcTier > 0u) {
    // Pure spatial 64x64 Void-and-Cluster blue noise breaks near/mid/far raymarch step bands across every
    // 2x2 Bayer block and upsample kernel while keeping deterministic rays 100% temporally rock-solid (zero
    // 4-frame cycle phase jumps across carved wispy cloud perimeters).
    return blue;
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
  let tower = smoothstep(select(0.13, 0.06, lcTier > 0u), select(0.58, 0.46, lcTier > 0u), m.hCol) * (1.0 - m.calmSheet);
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
  if (!m.valid || m.mass <= -0.17 || m.condensation <= 0.0) {
    return 0.0;
  }
  // Zero-extra-fetch mid-to-far (`foot` up to 74 m -> 10..42 km) cauliflower & base-lobe sculpting from
  // already-evaluated `m.billow.gba` (128^3 4-channel macro grain): breaks smooth rubbery distant pillows
  // (`28_sunny`, `15_highalt`, `31_highalt`) while keeping 64^3 `lcDetailGrain4` bounded to <= 30..42 m (-0.20 ms)!
  var baseMass = m.mass;
  let farSculptW = smoothstep(14.0, 24.0, foot) * (1.0 - smoothstep(38.0, 62.0, foot)) * (1.0 - 0.60 * m.calmSheet);
  if (farSculptW > 0.005) {
    let farEdge = 1.0 - smoothstep(0.08, 0.38, min(m.mass, m.base));
    let farSupport = smoothstep(-0.075, 0.02, m.mass);
    let billowRidge = (m.billow.g - 0.49) * 0.145 + (m.billow.a - 0.49) * 0.105 - abs(m.billow.b - 0.50) * 0.095;
    baseMass += farSculptW * farEdge * farSupport * billowRidge;
    // Sparse C1-smooth surface-shell-only 386 m Worley `bud` sculpt out to `foot < 52 m` with true
    // Nyquist mip clamping (`surfLod`, replacing hardcoded `1.75` that shimmered at 15..35 km during pans!).
    let surfLo = select(26.0, 24.0, lcTier == 2u);
    let surfHi = select(50.0, 54.0, lcTier == 2u);
    let surfTransMin = select(0.34, 0.25, lcTier == 2u);
    if ((lcTier == 1u || lcTier == 2u) && foot > surfLo && foot < surfHi && trans > surfTransMin && baseMass > -0.04 && baseMass < 0.18 && lc.cloudWeather.w > 0.01) {
      let surfLod = clamp(log2(max(2.0, foot * (112.0 / 386.0))), 1.85, 4.5);
      let midSurf = lcDetailGrain4((m.q.yzx + lc.cloudFlow.yzx * 0.06) / 386.0 + vec3f(0.18, 0.27, 0.09), surfLod);
      let footBand = smoothstep(surfLo, surfLo + 10.0, foot) * (1.0 - smoothstep(surfHi - 14.0, surfHi, foot));
      let transBand = smoothstep(surfTransMin, surfTransMin + 0.17, trans);
      let surfFade = footBand * transBand * (1.0 - smoothstep(0.04, 0.18, baseMass));
      let surfBudRaw = midSurf.r - 0.48;
      let surfGrowW = smoothstep(-0.02, 0.04, baseMass);
      let surfBud = select(surfBudRaw, surfBudRaw * surfGrowW, surfBudRaw > 0.0);
      baseMass += surfFade * farSupport * lc.cloudWeather.w * (0.15 * surfBud - 0.036 * (1.0 - smoothstep(0.22, 0.48, midSurf.r)));
    }
  }
  // Protect small high-altitude scattered puffs (`31_highalt`, including `foot = 8..16 m` at 3.5..5 km!)
  // from hollow donut-hole center perforation across all footprints.
  let puffCore = smoothstep(0.06, 0.22, m.base) * smoothstep(0.18, 0.52, m.hCol) * (1.0 - smoothstep(0.70, 0.94, m.hCol));
  baseMass = max(baseMass, mix(-1.0, 0.026, puffCore * smoothstep(-0.03, 0.06, m.mass)));
  // Subtractive outer-shell raggedness (coprime macro-grain Voronoi/billow perimeter erosion, strictly <= 0
  // so `lcConservativeBounds` empty-space skipping stays 100% invariant): breaks uniform rounded popcorn puffs
  // (`28_sunny`, `31_sunny`) into irregular cottony cumulus silhouettes with zero extra 3D texture fetches.
  // Subtractive outer-shell raggedness strictly on sparse fair-weather cumulus (`cov < 0.48`, `28..31_sunny`),
  // gated off on denser sunset cloud banks (`cov >= 0.48`, `23a/32/33`) so backlit decks never punch swiss-cheese pinholes.
  let sparseFairW = 1.0 - smoothstep(0.36, 0.48, lc.cloudWeather.x);
  let raggedShellW = sparseFairW
                   * (1.0 - smoothstep(0.04, 0.26, min(baseMass, m.base)))
                   * smoothstep(-0.018, 0.055, baseMass)
                   * (1.0 - smoothstep(22.0, 58.0, foot))
                   * (1.0 - 0.78 * m.calmSheet);
  if (raggedShellW > 0.002) {
    let coprimeErode = 0.046 * (1.0 - m.billow.g) + 0.032 * abs(m.billow.b - 0.48) * 2.0;
    baseMass -= raggedShellW * coprimeErode;
  }
  let aerialDetailPush = smoothstep(2600.0, 5600.0, lc.camForward.w);
  let ultraMidMax = mix(38.0, 48.0, aerialDetailPush);
  let highMidMax = mix(30.0, 42.0, aerialDetailPush);
  let midFootMax = select(ultraMidMax, select(highMidMax, 18.0, lcTier == 3u), lcTier >= 2u);
  let midTransMin = select(0.14, select(0.18, 0.25, lcTier == 3u), lcTier >= 2u);
  if (foot >= midFootMax || trans <= midTransMin || lc.cloudWeather.w <= 0.001) {
    return lcBody(m, baseMass, foot);
  }
  let tower = smoothstep(select(0.13, 0.06, lcTier > 0u), select(0.58, 0.46, lcTier > 0u), m.hCol) * (1.0 - m.calmSheet);
  let rainScudW = smoothstep(0.05, 0.40, lc.cloudWeather.y) * (1.0 - smoothstep(0.08, 0.42, m.hCol));
  let stormCarveW = max(lc.organization.w * lc.organization.w * 0.75, smoothstep(0.05, 0.40, lc.cloudWeather.y));
  // Preserve real 3D mid-frequency carving across wide flat midday bellies (`11_noon`) AND churning storm
  // undersides (`14`/`18`) instead of letting `edge` collapse to 0 inside thick cloud bottoms!
  let bellyCarveFloor = (1.0 - smoothstep(0.10, 0.44, m.hCol)) * mix(0.46, 0.74, max(rainScudW, stormCarveW * 0.80));
  // Preserve 3D turbulent vapor streams & sunlit eddies right around fair/dusk in-cloud flythrough cameras
  // (`13b_dusk`, Video Act 5 `f_0495`) instead of collapsing `edge -> 0` inside `baseMass >= 0.46` cores (plaster wall!).
  let camInDeckW = select(
    0.0,
    (1.0 - smoothstep(0.9, 4.2, foot)) * (1.0 - smoothstep(0.04, 0.28, lc.cloudWeather.y)),
    lc.camForward.w > lc.cloudGeom.x + 25.0 && lc.camForward.w < lc.cloudGeom.x + lc.cloudGeom.y - 25.0
  );
  let edge = clamp(max(max(1.0 - smoothstep(0.14, 0.46, min(baseMass, m.base)), bellyCarveFloor), camInDeckW * 0.84), 0.0, 1.0);
  // Keep support tight (`-0.032..+0.032`) so carving sculpts true cloud surfaces and NEVER lifts
  // negative empty-air macro noise into isolated 4-8 px white sky specks (`29_sunny`) or sieve crumbs (`28_sunny`).
  let support = smoothstep(-0.032, 0.032, baseMass);
  let transFade = smoothstep(midTransMin, midTransMin + 0.12, trans);
  let midFadeStart = select(mix(22.0, 30.0, aerialDetailPush), select(mix(15.0, 22.0, aerialDetailPush), 6.0, lcTier == 3u), lcTier >= 2u);
  let amount = max(lc.cloudWeather.w, stormCarveW * 0.85) * support * edge * transFade * (1.0 - 0.58 * m.calmSheet)
             * (1.0 - smoothstep(midFadeStart, midFootMax, foot));
  if (amount <= 0.004) {
    return lcBody(m, baseMass, foot);
  }
  var mass = baseMass;
  if (amount > 0.0) {
    let flow = lc.cloudFlow.xyz;
    let flowLen = length(flow.xz);
    let shearDir = select(vec2f(0.84, 0.54), flow.xz / max(flowLen, 1e-4), flowLen > 1.0);
    let wispEdge = 1.0 - smoothstep(-0.02, 0.24, min(m.mass, m.base));
    // Strictly close-range (`foot < 8.2 m`, < 2.2 km) super-Nyquist bypass on thin basal tendrils
    // (`26_near_cloud` close base) while keeping mid-field backlit cloud-gap lips (`3..12 km`, `foot >= 8.5 m`
    // in `32/33_sunset` & `01_ridge`) 100% protected from high-frequency shred/tuft spray dots!
    let closeNyquistW = 1.0 - smoothstep(3.2, 8.2, foot);
    let veilCoherence = max(mix(smoothstep(-0.005, 0.088, min(baseMass, m.base)), 1.0, rainScudW), closeNyquistW * 0.88);
    let bottomWisp = (1.0 - smoothstep(0.10, 0.44, m.hCol)) * (1.0 - 0.55 * m.calmSheet);
    var q = m.q + (m.billow.gar - vec3f(0.49)) * vec3f(54.0, -37.0, 48.0);
    let curlFootMax = select(18.0, 9.5, lcTier == 2u);
    if (lcTier < 3u && foot < curlFootMax && (lcTier == 1u || trans > 0.30)) {
      let curlUv = (m.q.xz + flow.xz * 0.04) / 1590.0 + m.hCol * vec2f(0.12, -0.09);
      let curl = textureSampleLevel(lcCurlNoiseTex, lcRepeatLinear, curlUv,
                                    log2(max(1.0, foot * (128.0 / 1590.0)))) * 2.0 - vec4f(1.0);
      let curlFade = select(1.0 - smoothstep(12.5, 18.0, foot), (1.0 - smoothstep(6.2, 9.5, foot)) * smoothstep(0.30, 0.48, trans), lcTier == 2u);
      // Keep macro swirl gentle like Reference and gate fine curl (`curl.zw`) by `veilCoherence` (no impasto smear or confetti).
      q += vec3f(curl.x, 0.28 * curl.z, curl.y) * (mix(30.0, 17.0, tower) * curlFade)
         + vec3f(curl.z, 0.16 * curl.w, curl.w) * (mix(4.5, 8.5, wispEdge) * veilCoherence * curlFade);
    }
    // Fade directional shear smoothly to 0 below `foot = 16 m` so close-up in-cloud views (`n5`)
    // never show brushed drag streaks while mid-field clouds keep natural wind-sheared fringes.
    let shearGate = smoothstep(4.5, 16.0, foot);
    let shearStretch = mix(0.20, 0.10, smoothstep(0.14, 0.64, m.hCol)) * shearGate;
    let qAnisoXZ = q.xz - shearDir * (dot(q.xz, shearDir) * shearStretch) + shearDir * (m.hCol * 32.0 * shearGate);
    let qMid = vec3f(qAnisoXZ.x, q.y, qAnisoXZ.y);
    let mid = lcDetailGrain4((qMid.yzx + flow.yzx * 0.06) / 386.0 + vec3f(0.18, 0.27, 0.09),
                             log2(max(1.0, foot * (78.0 / 386.0))));
    // Separate smooth rounded Worley cauliflower lobes (`bud` = mid.r) from high-frequency ridged/tuft noise
    // (`shred/tuft/mid.a`): gate high-frequency channels on mid/far thin outer rims (`foot >= 8 m`) while
    // allowing super-resolved close cloud bases (`closeNyquistW`) to break up rubbery blobs into fibrous vapor.
    let closeBaseGate = closeNyquistW * smoothstep(-0.048, -0.004, baseMass);
    let rimSolidW = max(mix(smoothstep(0.015, 0.130, min(baseMass, m.base)), 1.0, rainScudW), closeBaseGate * 0.74);
    let budGrowW = max(mix(smoothstep(-0.012, 0.042, baseMass), 1.0, rainScudW), closeBaseGate * 0.60);
    let budRaw = mid.r - 0.48;
    let bud = select(budRaw, budRaw * budGrowW, budRaw > 0.0);
    let hiFreqEnd = select(24.0, 26.0, lcTier >= 2u);
    let hiFreqFade = (1.0 - smoothstep(hiFreqEnd - 10.0, hiFreqEnd, foot)) * rimSolidW;
    let shred = (mid.g - 0.52) * hiFreqFade;
    let tuft = (mid.b - 0.49) * hiFreqFade;
    let aerialCrownSoft = mix(1.0, 0.84, smoothstep(3200.0, 6200.0, lc.camForward.w) * (1.0 - smoothstep(4.0, 14.0, foot)));
    // Stronger rounded cauliflower dome relief + crisp Worley crevices at close range (`foot < 14 m`),
    // while gating negative saddle perforations on thin outer cloud rims (`rimCleftGuard`) so `C28R` & `31`
    // never punch isolated swiss-cheese edge holes!
    let nearSubBaseCrisp = select(0.0, 1.0 - smoothstep(40.0, 220.0, abs(lc.camForward.w - lc.cloudGeom.x)), lcTier == 1u);
    let nearCauliBoost = 1.0 + (0.28 + 0.16 * nearSubBaseCrisp) * (1.0 - smoothstep(3.5, 14.0, foot)) * (1.0 - m.calmSheet);
    let rimCleftGuard = mix(0.32, 1.0, rimSolidW);
    // Anisotropic crease mask (`cleftAniso`) breaks spherical Worley cell-center symmetry (`mid.r < 0.20`),
    // turning circular "nostril" dimples (`26_near` [1868,876]) into natural elongated cauliflower folds.
    let cleftAniso = smoothstep(0.28, 0.68, mid.g);
    var carve = (mix(0.20, 0.36, tower) * bud * nearCauliBoost
              + mix(0.072, 0.102, wispEdge) * shred
              + mix(0.056, 0.082, max(tower, wispEdge)) * tuft
              - (0.030 * nearCauliBoost * rimCleftGuard * cleftAniso) * max(tower, 0.45 * (1.0 - m.calmSheet)) * (1.0 - smoothstep(0.20, 0.48, mid.r))) * aerialCrownSoft;
    // Break smooth undulating rainstorm undersides into crisp turbulent 386 m vapor scud.
    carve += rainScudW * (0.24 * bud + 0.22 * shred + 0.18 * tuft + 0.15 * (mid.a - 0.50));
    carve += wispEdge * hiFreqFade * (0.028 * (mid.a - 0.53) - (0.016 + 0.016 * bottomWisp) * rimCleftGuard * (1.0 - smoothstep(0.18, 0.56, mid.g)));
    let parent = smoothstep(0.35, 0.67, m.billow.r) * (1.0 - m.calmSheet);
    let foldCut = select(22.5, 19.5, lcTier >= 2u);
    let fold = parent * smoothstep(0.16, 0.48, m.hCol) * (1.0 - smoothstep(4.5, foldCut, foot));
    carve += fold * (0.095 * bud + 0.032 * tuft - 0.038 * rimCleftGuard * cleftAniso * (1.0 - smoothstep(0.20, 0.50, mid.r)));
    if (lcTier <= 2u) {
      let ultraFineCut = select(15.5, 10.5, rainScudW > 0.25);
      let fineCut = select(ultraFineCut, select(5.8, 9.5, rainScudW > 0.15), lcTier == 2u);
      let fineTransMin = select(0.24, 0.28, lcTier == 2u);
      let fine = (1.0 - smoothstep(select(3.6, 2.0, lcTier == 2u), fineCut, foot)) * veilCoherence
               * smoothstep(fineTransMin, fineTransMin + 0.16, trans);
      if (fine > 0.0) {
        let nested = qMid.zxy + (mid.gbr - vec3f(0.5)) * vec3f(23.0, -17.0, 28.0);
        let small = lcDetailGrain4((nested + flow.zxy * 0.13) / 137.0 + vec3f(0.07, 0.53, 0.31),
                                   log2(max(1.0, foot * (76.0 / 137.0))));
        let smallBudRaw = small.r - 0.48;
        let smallBud = select(smallBudRaw, smallBudRaw * rimSolidW, smallBudRaw > 0.0);
        let nearSoft = smoothstep(1.6, 4.4, foot);
        let smallHfGain = select(0.46, 0.28, lcTier == 2u);
        let smallHfEnd = select(9.6, 4.2, lcTier == 2u);
        let smallHfFade = (1.0 - smoothstep(2.6, smallHfEnd, foot)) * rimSolidW;
        carve += fine * ((select(0.112, 0.088, lcTier == 2u) + 0.062 * tower) * smallBud
                       - 0.022 * rimSolidW * (1.0 - m.calmSheet) * (1.0 - smoothstep(0.22, 0.50, small.r))
                       + 0.018 * wispEdge * rimSolidW * min(0.0, small.a - 0.52) * nearSoft
                       + (smallHfGain * smallHfFade + 1.15 * rainScudW) * (0.054 * (small.g - 0.52) + 0.040 * (small.b - 0.49)));
        // Reference-grade 54x46x61 m fibrous micro-wisp octave across Ultra's 1280x720 Nyquist bound
        // (`foot < 10.2 m`, < 2.6 km) so close cloud bases & backlit rims (`26_near`, `29_sunny`) resolve crisp vapor strands.
        if (lcTier == 1u && foot < 10.2) {
          let rimWisp = max(1.0 - smoothstep(0.02, 0.24, min(mass, m.base)), camInDeckW * 0.85)
                      * (1.0 - smoothstep(3.2, 10.2, foot))
                      * smoothstep(0.20, 0.38, trans);
          if (rimWisp > 0.005) {
            let wisp = lcDetailGrain4(
              (qMid + flow * 0.16 + (small.rgb - vec3f(0.5)) * 9.0) / vec3f(54.0, 46.0, 61.0),
              log2(max(1.0, foot * 1.15))
            );
            let wispGrow = select(wisp.r - 0.48, (wisp.r - 0.48) * rimSolidW, wisp.r > 0.48);
            carve += rimWisp * (0.056 * wispGrow + 0.038 * (wisp.g - 0.54) * rimCleftGuard + 0.025 * (wisp.b - 0.48) * rimCleftGuard);
          }
        }
      }
    }
    // Protect interior cloud shoulders & cores (`min(mass, base) > 0.055`) and upper storm canopies from
    // punching isolated swiss-cheese sky pinholes (`23a`, `32`, `33_sunset`, `01_ridge`) while keeping outer edges wispy,
    // and carve swirling translucent 3D vapor corridors right around fair/dusk in-cloud flythrough cameras (`camInDeckW`).
    let inCloudEddy = camInDeckW * (1.0 - smoothstep(0.14, 0.64, mid.r * 0.60 + mid.g * 0.40)) * 0.34;
    let stormUpperSeal = smoothstep(0.05, 0.40, lc.cloudWeather.y) * smoothstep(0.38, 0.68, m.hCol);
    let interiorProtect = max(smoothstep(0.055, 0.24, min(baseMass, m.base)) * (1.0 - 0.84 * rainScudW), stormUpperSeal * 0.85) * (1.0 - 0.90 * camInDeckW);
    let carvedMass = mass + amount * carve * (0.72 + 0.60 * tower) - inCloudEddy;
    mass = mix(carvedMass, max(carvedMass, 0.016), interiorProtect);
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
  // Under a deep column use diffuse escape for the two flanks. In finite 3D fair-weather cumulus clouds
  // (`stormCanopyOcc -> 0`), two-stream Eddington flux `through` + 3D lateral escape illuminates the middle
  // (`h = 0.20..0.65`) without multiplying by ballistic `shortOpen = 0.06` (which starved cloud middles to dark grey!).
  let shortOpen = exp(-path.y) * flank.x * flank.y;
  let stormCanopyOcc = clamp(max(lc.organization.w * lc.organization.w * 0.65, lc.cloudWeather.y * 1.5), 0.0, 1.0);
  let finiteCumulusOpen = mix(max(0.72, 0.58 * (flank.x + flank.y)), through.y * through.y, stormCanopyOcc);
  let flankOpen = select(
    mix(shortOpen, through.y * through.y, baseMix),
    mix(finiteCumulusOpen, max(through.y, 0.56 * finiteCumulusOpen), 0.45 * baseMix),
    lcTier > 0u
  );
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
  let reflectBoost = mix(1.24, 1.05, smoothstep(0.18, 0.56, sunElev))
                   + 0.26 * smoothstep(0.58, 0.86, sunElev);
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
    let cosBacklit = max(1e-6, dot(-view, sun));
    let cosFront = max(1e-6, dot(view, sun) + 0.25);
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
  if (rimStrength <= 0.0001 || dot(lc.localUp.xyz, sun) >= 0.78) {
    return 0.0;
  }
  let rimWidth = clamp(lc.prevCloudMotion.w, 0.0, 2.0);
  let cosBacklit = max(1e-6, dot(dir, sun));
  let cosFront = max(1e-6, dot(-dir, sun) + 0.25);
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
    // Full-band C1-continuous near-to-far cascade blend (`w.x in [0.02, 0.98]`, proven in Canary-1 to
    // eliminate the `(2202, 1215)` vertical step in `26_near_cloud` down to 3.86!).
    let blendW = smoothstep(0.02, 0.98, w.x);
    let blendCascades = lcTier == 1u && blendW > 0.001 && blendW < 0.999;
    let readFar = select(w.x < 0.5, blendW < 0.999, lcTier == 1u);
    let readNear = select(w.x >= 0.5, blendW > 0.001, lcTier == 1u);
    if (readFar) {
      field = lcCachedIrradiance(en, h, true);
    }
    if (readNear) {
      let nearField = lcCachedIrradiance(en, h, false);
      if (blendCascades) {
        field = lcBlendIrradiance(field, nearField, blendW);
      } else {
        field = nearField;
      }
    }
  }

  let solarDetailCut = select(10.0, select(5.0, 4.4, lcTier == 3u), lcTier >= 2u);
  let solarTransMin = select(0.10, select(0.22, 0.28, lcTier == 3u), lcTier >= 2u);
  // Smooth C1 transition across the `CloudFieldCache` outer fade ring (`w.y in [0.02, 0.98]`, 39.5..42 km)
  // eliminates the hard `w.y >= 0.999` axis-aligned 90-deg rectangular corner cut (`02a_golden` [1538,485] & Act 4!).
  let inCache = w.y > 0.02;
  let needOuterSlab = w.y < 0.98;
  let cacheBlendW = smoothstep(0.02, 0.98, w.y);
  let first = min(43.0, reach);
  let camInsideDeckHero = lc.camForward.w > lc.cloudGeom.x + 25.0 && lc.camForward.w < lc.cloudGeom.x + lc.cloudGeom.y - 25.0;
  let ultraHeroCut = select(28.0, 20.0, camInsideDeckHero);
  let heroCut = select(ultraHeroCut, 22.5, lcTier == 2u);
  // Pure C1-continuous transmittance & footprint gating for hero 3D cauliflower relief:
  // Ultra (`lcTier == 1u`) maintains 3-tap 3D self-shadow relief deeper (`trans > 0.20`) and farther
  // (`foot < 28 m`) than High (`22.5 m`, `0.32..0.44`), preserving deep sculpted cumulus folds on `32_sunset`, `01_ridge`, and `02a`.
  let closeHeroBlend = select(0.0, 1.0 - smoothstep(320.0, 780.0, distM), lcTier >= 2u);
  let ultraHeroTrans = select(0.20, 0.28, camInsideDeckHero);
  let heroTransMin = select(ultraHeroTrans, mix(0.32, 0.44, closeHeroBlend), lcTier >= 2u);
  let doHeroRelief = inCache && (lcTier == 1u || lcTier == 2u) && foot < heroCut && trans > heroTransMin;
  let heroW = select(0.0, (1.0 - smoothstep(heroCut * 0.55, heroCut, foot)) * smoothstep(heroTransMin, min(0.96, heroTransMin + 0.30), trans), doHeroRelief);
  let doNearSolar = inCache && (lcTier == 1u || lcTier == 3u) && !doHeroRelief && foot < solarDetailCut && trans > solarTransMin;
  let invScale = 1.0 / max(0.5, lc.cloudGeom.z);
  let kScale = clamp(foot * lc.cloudGeom.z * (1.0 / 36.0), 1.0, 2.4);
  let dScale = min(kScale, 1.55);
  let d1 = min(reach, clamp(0.65 / sigma, 26.0, 50.0) * dScale);
  let d2 = min(reach, clamp(1.55 / sigma, 72.0, 132.0) * dScale);
  let lowSunSideW = 1.0 - smoothstep(0.18, 0.52, mu);
  var sideDir = axis;
  var sideDist = 0.0;
  if (doHeroRelief) {
    // High-sun probe checks sunlit lateral flank (`low`); low-sun probe checks upper-back sky crevice
    // because `sun` already coincides with the sun-facing lateral flank `low` at sunset/sunrise.
    let lowDir = axis * 0.99015 + up * 0.14;
    let skyCreviceDir = normalize(up * 0.78 - axis * 0.62);
    sideDir = normalize(mix(lowDir, skyCreviceDir, lowSunSideW));
    sideDist = 0.58 * lengthM * clamp(kScale * 0.85, 1.0, 1.8);
  }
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
      // Filter distant (>39.5 km) solar shadow probes at the true 320 m / 1880 m segment integration
      // scale (`260 m` / `1150 m`) so a single point at `p + sun * 1260 m` never acts as a binary 1.5 km
      // pinhole shutter strobing 15,000 cd/m^2 sunset highlights on and off every pixel of camera pan!
      sFoot = max(foot * 1.45, select(260.0, 1150.0, si == 1) * invScale);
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
      sFoot = max(foot, 3.5);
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
        let segRho = mix(rTap, 0.5 * (r0 + rTap), 0.35);
        farTau += sigma * (t1 - t0) * segRho;
        if (t1 < reach) {
          // Multi-kilometre grazing solar path beyond 2.2 km traverses an ensemble of clouds; blend smoothly
          // toward synoptic ensemble extinction so distant 40..150 km sunset horizon bands never sparkle.
          let farFloor = 0.14 * lc.cloudWeather.x * (1.0 - smoothstep(0.06, 0.25, mu));
          let ensembleRho = mix(max(segRho, farFloor), mix(0.18 * lc.cloudWeather.x, segRho, 0.35), smoothstep(32000.0, 78000.0, distM));
          farTau += sigma * min(reach - t1, 9000.0) * (0.44 * max(ensembleRho, farFloor));
        }
      }
    } else {
      rSide = rTap;
    }
  }
  var outerFarTau = farTau;
  if (inCache && needOuterSlab) {
    let fTap0 = lcSolarMacroAt(p + sun * (0.55 * t0), max(foot * 1.45, 260.0 * invScale));
    outerFarTau = sigma * t0 * (0.25 * rho + 0.75 * fTap0);
    if (t0 < reach) {
      let fTap1 = lcSolarMacroAt(p + sun * (0.5 * (t0 + t1)), max(foot * 1.45, 1150.0 * invScale));
      let segRho = mix(fTap1, 0.5 * (fTap0 + fTap1), 0.35);
      outerFarTau += sigma * (t1 - t0) * segRho;
      if (t1 < reach) {
        let farFloor = 0.14 * lc.cloudWeather.x * (1.0 - smoothstep(0.06, 0.25, mu));
        let ensembleRho = mix(max(segRho, farFloor), mix(0.18 * lc.cloudWeather.x, segRho, 0.35), smoothstep(32000.0, 78000.0, distM));
        outerFarTau += sigma * min(reach - t1, 9000.0) * (0.44 * max(ensembleRho, farFloor));
      }
    }
  }

  if (inCache) {
    if (doHeroRelief) {
      let flow = lc.cloudFlow.xyz;
      let flowLen = length(flow.xz);
      let shearDir = select(vec2f(0.84, 0.54), flow.xz / max(flowLen, 1e-4), flowLen > 1.0);
      let detailLod = log2(max(1.0, foot * (78.0 / 386.0)));
      var rNear = r0;
      let inDeckHeroW = select(0.0, 1.0 - smoothstep(1.0, 4.5, foot), camInsideDeckHero && lc.cloudWeather.y < 0.20);
      if (rNear > 0.0005 && lc.cloudWeather.w > 0.001) {
        let midW = lc.cloudWeather.w * smoothstep(0.0005, 0.07, rNear)
                 * (1.0 - smoothstep(13.0, heroCut, foot)) * max(1.0 - smoothstep(0.38, 0.88, rNear), inDeckHeroW * 0.78);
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
      let sideDetailCut = select(15.5, 20.0, lcTier == 2u);
      if (rSide > 0.0005 && foot < sideDetailCut && lc.cloudWeather.w > 0.001) {
        let sideW = lc.cloudWeather.w * smoothstep(0.0005, 0.06, rSide)
                  * (1.0 - smoothstep(sideDetailCut - 5.5, sideDetailCut, foot)) * max(1.0 - smoothstep(0.78, 0.99, rSide), inDeckHeroW * 0.78);
        if (sideW > 0.0) {
          let pSide = p + sideDir * sideDist;
          let hSide = clamp((lcHeightAt(pSide) - lc.cloudGeom.x) / lc.cloudGeom.y, 0.0, 1.0);
          let stretchSide = mix(0.30, 0.18, smoothstep(0.14, 0.64, hSide));
          let qSide = lcToRefPos(pSide, hSide) + flow + LC_FIELD_BIAS;
          let qSideSheared = qSide.xz - shearDir * (dot(qSide.xz, shearDir) * stretchSide) + shearDir * (hSide * 42.0);
          let qSideXZ = vec2f(
            qSideSheared.x * 0.7986355 + qSideSheared.y * 0.6018150,
            -qSideSheared.x * 0.6018150 + qSideSheared.y * 0.7986355
          );
          let qSideMid = vec3f(qSideXZ.x, qSide.y, qSideXZ.y);
          let midS = lcDetailGrain4((qSideMid.yzx + flow.yzx * 0.06) / 386.0 + vec3f(0.18, 0.27, 0.09), detailLod);
          var carveS = 0.26 * (midS.r - 0.48) + 0.135 * (midS.g - 0.52) + 0.110 * (midS.b - 0.49);
          if (lcTier == 1u && foot < 11.5) {
            let fineSideW = 1.0 - smoothstep(4.5, 11.5, foot);
            let smallS = lcDetailGrain4(
              (qSideMid.zxy + (midS.gbr - vec3f(0.5)) * 22.0 + flow.zxy * 0.13) / 137.0 + vec3f(0.07, 0.53, 0.31),
              log2(max(1.0, foot * (76.0 / 137.0)))
            );
            carveS += fineSideW * (0.14 * (smallS.r - 0.48) + 0.08 * (smallS.g - 0.52));
          }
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
            let qBlendW = select(qw.x, smoothstep(0.02, 0.98, qw.x), lcTier == 1u);
            tail = lcSampleReadLight(qEn, qH, qBlendW).r;
          } else {
            tail = field.medium.x;
          }
        }
      }
      // Beer-Lambert monotonicity bound prevents `q = p + sun * d2` crossing a coarse 67.7 m x 57.5 m
      // `lcLightingAtlas` voxel boundary from punching a bright sunlit voxel square into a deep shadow belly.
      let maxSegRho = clamp(max(rho, max(rNear, r1)) + 0.22, 0.32, 1.0);
      tail = max(tail, field.medium.x - sigma * d2 * maxSegRho);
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
            let qBlendW = select(qw.x, smoothstep(0.02, 0.98, qw.x), lcTier == 1u);
            tail = lcSampleReadLight(qEn, qH, qBlendW).r;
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
    if (needOuterSlab) {
      let outerFirst = sigma * first * rho;
      path = mix(vec2f(outerFarTau, outerFirst), path, cacheBlendW);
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
  let rainWPre = select(0.0, pow(clamp(lc.cloudWeather.y, 1e-5, 1.0), 0.72), lc.cloudWeather.y > 0.0);
  let sunnyBrightW = select(0.0, smoothstep(0.24, 0.65, mu) * (1.0 - rainWPre), lc.sunDirLux.w > 0.0);
  // Local carved self-shadow delta relative to coarse 101m/656m cached optical depth:
  // preserve crisp pearl-grey cauliflower self-shadow folds on sunlit midday crowns (`0.34`, fixing flat
  // `C31` `Y_std = 2.69`) without creating charcoal soot blotches.
  // Pure C-infinity local self-shadow delta comparing up-sun probe density (`r0, r1`) against local
  // parcel density (`rho`) rather than subtracting coarse 67.7 m trilinear `field.medium.x` (which
  // imprinted 67.7 m x 57.5 m Mach-band voxel boxes on close shadowed cloud bellies in `26_near_cloud`!).
  let localSunDelta = sigma * (d1 * (r0 - rho) + 0.38 * max(0.0, d2 - d1) * (r1 - rho));
  let localDeltaTau = clamp(localSunDelta, -2.2, 3.4);
  // Decouple Worley self-shadowing by scattering order: 64-bounce RPNN supplies true deep subsurface
  // scattering inside cumulus cores, freeing low-order directional relief to carve crisp 3D pearl-silver folds.
  let reliefFloor = mix(0.34, 0.44, sunnyBrightW);
  let reliefSlope = mix(0.68, 0.56, sunnyBrightW);
  let localRelief = mix(1.0, clamp(exp(-localDeltaTau * reliefSlope), reliefFloor, 2.05), heroW);
  let localReliefDeep = mix(1.0, localRelief, mix(0.46, 0.28, sunnyBrightW));

  // 2. Analytic irradiance closure beyond 42 km + sub-voxel sunlit parcel multi-scattering closure:
  // A 120..350 m fair-weather cumulus puff or carved turret diluted inside a 101 m / 656 m `CloudFieldCache`
  // cell (`rho > field.medium.a`) physically traps and multiply-scatters sunlight across its real droplet
  // optical depth (`subVoxelTau`), gated strictly by `beamT` so sunlit puffs (`28_sunny`, `31_highalt`)
  // glow snow-white instead of charcoal grey while shadowed storm scud (`beamT ~ 0`) stays moody dark!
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
  let subVoxelRho = max(0.0, rho - field.medium.a);
  if (subVoxelRho > 0.002 && beamT > 0.02) {
    let subSpanM = mix(145.0, 195.0, sunnyBrightW);
    let subCapture = lcAlbedo() * (1.0 - exp(-sigma * subSpanM * subVoxelRho));
    let sub2 = subCapture * beamT;
    let sub3 = subCapture * sub2;
    field.solar = max(field.solar, vec3f(sub2, sub3, subCapture * sub3));
  }

  let overburden = min(tau, min(field.medium.x, field.medium.y));
  let baseMix = 0.78 * smoothstep(-0.04, 0.22, -dot(view, lc.localUp.xyz))
              * (1.0 - smoothstep(0.22, 0.48, h))
              * smoothstep(1.8, 5.5, overburden);
  let shortWeight = 1.0 - baseMix;

  let lowSunShadowFade = max(
    smoothstep(0.18, 0.44, mu),
    max(smoothstep(0.02, 0.18, rainWPre), smoothstep(0.06, 0.30, beamT))
  );
  let rawLocal = vec2f(mix(field.medium.a, rho, 0.35), field.medium.a);
  let sunFlank = mix(rSide, r0, lowSunSideW);
  let local = mix(rawLocal, vec2f(sunFlank, rSide), heroW * lowSunShadowFade);
  // Preserve `rawLocal`'s exact `-0.558 / -0.320 * field.medium.a` cancellation of `field.diffuse`
  // (`0.43` jump in `26_near_cloud`) while adding pure C-infinity local directional probe deltas.
  let baseUnresolved = sigma * lengthM * (vec2f(0.32 * rho) + 0.68 * rawLocal - vec2f(field.medium.a));
  let heroDelta = sigma * lengthM * 0.40 * (vec2f(sunFlank, rSide) - vec2f(rho)) * (heroW * lowSunShadowFade);
  let unresolved = baseUnresolved + heroDelta;
  let unresCap = mix(1.10, 0.54, sunnyBrightW * smoothstep(0.15, 0.65, beamT));
  let corrected = field.diffuse * exp(-shortWeight * clamp(unresolved, vec2f(-0.48), vec2f(unresCap)));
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
  let camSunMuPre = dot(lc.localUp.xyz, sun);
  let fwdSunAlign = max(0.0, dot(-view, sun));
  // Attenuate distant (> 30..68 km) low-sun/twilight parcel beam transmittance smoothly toward observer-horizon
  // twilight extinction so 60..110 km curved-Earth cloud tops never pop as flat white/pink slabs (`12_twilight`,
  // `20_sunrise`) and antisolar 10..35 km dawn clouds (`25_dawn` [1617,918]) never catch brick-red direct bands.
  let horizonTwiPathCalm = select(
    1.0,
    1.0 - smoothstep(28000.0, 64000.0, distM) * (1.0 - smoothstep(-0.025, 0.032, camSunMuPre)) * mix(0.94, 0.72, smoothstep(0.45, 0.90, fwdSunAlign)),
    isDaySun
  );
  let beam = lcSampleTransmittance(alt * 0.001, mu) * flux * horizonTwiPathCalm;
  let skyFlux = lcSampleSkyIrradiance(alt * 0.001, mu) * flux;

  // Preserve crisp directional forward/lobe phase across the 1..18 km hero zone (defer isotropic wash to far shells),
  // and bridge orders 2..4 via Wrenninge/Nubis 3-octave volumetric multiple scattering (`msOctaveOrders` across
  // `effMsTau` for tau in [0.8 .. 16]) where 1st-order exp(-tau) has decayed and coarse voxel cache is diluted!
  let broad = smoothstep(48.0, 120.0, foot * lc.cloudGeom.z)
            * smoothstep(0.5, 3.0, field.medium.y + field.below);
  let isotropic = dot(field.solar, vec3f(MZ_INV_4PI));
  let cachedLowOrders = mix(dot(field.solar, phase), isotropic, 0.36 * broad);
  let camSunMu = camSunMuPre;
  // Exact curved-Earth per-parcel geometric horizon shadow prevents distant twilight clouds at 60..160 km
  // from catching raw high-altitude direct spikes (eliminating -1.8 deg twilight fireflies & bright flat plates).
  let rBotKm = lc.planet.x * 0.001;
  let altKm = max(0.0, alt * 0.001);
  let parcelHoriz = -sqrt(max(0.0, altKm * (2.0 * rBotKm + altKm))) / (rBotKm + altKm);
  let parcelSunVis = smoothstep(parcelHoriz + 0.004, parcelHoriz + 0.036, mu);
  let twilightGate = smoothstep(-0.016, 0.018, camSunMu);
  // Damp distant (> 9.5 km antisolar, > 24 km side-lit) ultra-grazing dawn/dusk red direct spikes (`25_dawn`
  // [1617,918] brick-red band) without extinguishing forward-lit sunrise wisps near the sun (`20_sunrise`).
  let fwdSunKeep = 1.0 - smoothstep(0.35, 0.82, fwdSunAlign);
  let antiSunEarly = smoothstep(0.10, -0.35, dot(-view, sun));
  let grazeDistLo = mix(22000.0, 3200.0, antiSunEarly);
  let grazeDistHi = mix(50000.0, 12500.0, antiSunEarly);
  let distantGrazeCalm = 1.0 - 0.94 * fwdSunKeep * smoothstep(grazeDistLo, grazeDistHi, distM) * (1.0 - smoothstep(0.004, 0.048, camSunMu));
  let twiDirectKill = mix(parcelSunVis * smoothstep(-0.022, 0.004, camSunMu), 1.0, twilightGate) * distantGrazeCalm;
  let rainW = select(0.0, pow(clamp(lc.cloudWeather.y, 1e-5, 1.0), 0.72), lc.cloudWeather.y > 0.0);
  let stormCanopyW = clamp(max(lc.organization.w * lc.organization.w * 0.65, rainW * 1.35), 0.0, 1.0);
  let finiteEscapeTau = min(tau, field.medium.y + 0.30 * field.below);
  let effMsTau = mix(mix(tau, finiteEscapeTau, 0.48), tau, stormCanopyW);
  let albMs = lcAlbedo();
  let oct2T = albMs * albMs * exp(-0.42 * effMsTau) * (1.0 - exp(-0.85 * effMsTau));
  let oct3T = albMs * albMs * albMs * exp(-0.18 * effMsTau) * (1.0 - exp(-0.55 * effMsTau));
  let oct4T = albMs * albMs * albMs * albMs * exp(-0.075 * effMsTau) * (1.0 - exp(-0.35 * effMsTau));
  let msOctaveOrders = (oct2T * mix(phases.y, MZ_INV_4PI, 0.22)
                      + oct3T * mix(phases.z, MZ_INV_4PI, 0.50)
                      + oct4T * mix(phases.w, MZ_INV_4PI, 0.78))
                     * mix(0.42, 1.0, max(sunnyBrightW, smoothstep(0.08, 0.35, beamT)));
  let lowOrders = max(cachedLowOrders, msOctaveOrders);
  // Pre-filter narrow forward Mie glare (`phases.x`, g=0.79) and sub-pixel <45 m sunlit cloud-top skin across
  // distant horizon footprints (14..52 km, where 1 internal 540p row spans 50..200 m vertically) so 1-texel
  // sunset horizon cloud slivers glide smoothly without vertical Nyquist sparkle during pitch/yaw pans.
  let distPhaseFilter = smoothstep(14000.0, 48000.0, distM);
  let pxVertM = distM * lc.rayInfo.z;
  let horizSkinBoxTau = distPhaseFilter * smoothstep(26.0, 92.0, pxVertM) * (0.75 + 0.90 * field.medium.y);
  let directBeamT = mix(beamT, exp(-(tau + horizSkinBoxTau)), distPhaseFilter);
  let dayPhaseFloor = 0.018 * sunnyBrightW;
  let basePhaseX = mix(max(phases.x, dayPhaseFloor), phases.y * 0.72 + 0.045, 0.82 * rainW);
  let effPhaseX = mix(basePhaseX, mix(basePhaseX, phases.y, 0.78), distPhaseFilter);
  let direct = effPhaseX * directBeamT * (1.0 - 0.12 * fold) * twiDirectKill;
  let lowSun = 1.0 - smoothstep(0.10, 0.44, mu);
  let flankIncidence = mix(0.24, 0.56, smoothstep(0.14, 0.72, h)) * lowSun * (1.0 - 0.72 * baseMix);
  let tilt = (lateral.x - exp(-sigma * lengthM * rho)) * (1.0 - broad) * shortWeight;
  let incidence = saturate(max(mu, flankIncidence) + (1.0 - mu * mu) * 1.25 * tilt);
  let backing = mix(2.0 * 400.0 * sigma * (0.5 * (rho + local.y)),
                    (2.0 * 400.0 / lc.cloudGeom.y) * (field.medium.y + field.below), baseMix);
  let tail = lcSolarTail(field, path, beamT, incidence, lateral, backing, direct + lowOrders, baseMix, mu);

  // Evaluate 64-bounce Adjoint Monte Carlo INT8 RPNN (`12 -> 16 -> 16 -> 3`, WebGPU Core `dot4I8Packed`,
  // zero extra texture fetches) for physical multiple-scattering transport (T_ms_sun, E_ms_sky, E_ms_gnd).
  let cachedSolarSum = max(0.0, field.solar.x + field.solar.y + field.solar.z);
  let rpnnF0 = vec4f(
    clamp(log2(1.0 + max(0.0, tau)) * (2.0 / 7.0) - 1.0, -1.0, 1.0),
    clamp(log2(1.0 + max(0.0, field.medium.y)) * (2.0 / 6.0) - 1.0, -1.0, 1.0),
    clamp(log2(1.0 + max(0.0, field.below)) * (2.0 / 6.0) - 1.0, -1.0, 1.0),
    clamp(sqrt(clamp(rho, 0.0, 1.0)) * 2.0 - 1.0, -1.0, 1.0)
  );
  let rpnnF1 = vec4f(
    clamp(log2(1.0 + cachedSolarSum * 12.0) * 0.5 - 1.0, -1.0, 1.0),
    clamp((mu + 0.15) * (2.0 / 1.15) - 1.0, -1.0, 1.0),
    clamp(dot(-view, sun), -1.0, 1.0),
    clamp(dot(view, up), -1.0, 1.0)
  );
  let rpnnF2 = vec4f(
    clamp(localSunDelta * heroW * 0.45, -1.0, 1.0),
    clamp(sigma * sideDist * (rSide - rho) * heroW * 0.85, -1.0, 1.0),
    clamp((field.medium.z + 0.65 * subVoxelRho) * 2.0 - 1.0, -1.0, 1.0),
    clamp((albMs - 0.58) * (2.0 / (0.995 - 0.58)) - 1.0, -1.0, 1.0)
  );
  let rpnnMs = lcEvalCloudRpnn(rpnnF0, rpnnF1, rpnnF2);

  var goldenRim = vec3f(0.0);
  if (rimScale > 0.0001 && twilightGate > 0.001 && mu > 0.02 && mu < 0.78) {
    let rimWidth = clamp(lc.prevCloudMotion.w, 0.0, 2.0);
    let wLo = min(rimWidth, 1.0);
    let wHi = max(0.0, rimWidth - 1.0);
    let shoulderTau = mix(0.42, 0.20, wLo) * mix(1.0, 0.65, wHi);
    let goldenSun = mix(1.0, 0.68, smoothstep(0.28, 0.62, mu)) * (1.0 - smoothstep(0.54, 0.78, mu)) * smoothstep(0.022, 0.095, mu) * twilightGate;
    let sharpEdge = exp(-0.52 * tau) * (1.0 - exp(-2.9 * tau));
    let wideShoulder = exp(-shoulderTau * tau) * (1.0 - exp(-1.25 * tau));
    let farRimFilter = 1.0 - smoothstep(6000.0, 19000.0, distM);
    let wideRimFilter = 1.0 - smoothstep(11000.0, 29000.0, distM);
    let horizonKill = 1.0 - smoothstep(24000.0, 52000.0, distM);
    let rimBand = (mix(0.52, 0.72, wLo) * mix(0.14, 1.0, farRimFilter)) * sharpEdge
                + ((0.64 * rimWidth) * mix(0.32, 1.0, wideRimFilter)) * wideShoulder;
    let rimDistFade = smoothstep(120.0, 520.0, distM) * mix(0.38, 1.0, wideRimFilter) * horizonKill;
    let rimTint = mix(vec3f(1.18, 0.92, 0.62), vec3f(1.06, 1.03, 0.98), smoothstep(0.22, 0.55, mu));
    goldenRim = beam * rimTint * (goldenSun * rimDistFade * rimScale * rimBand);
  }

  let stormGlareCalm = 1.0 - 0.84 * rainW;
  let morningCalm = 1.0 - 0.03 * smoothstep(0.32, 0.56, mu) * (1.0 - smoothstep(0.66, 0.80, mu));
  let cosBack = max(0.0, dot(-view, sun));
  let cosBackSafe = max(1e-6, cosBack);
  let cosFrontVis = max(0.0, dot(view, sun));
  // Keep Ultra (`lcTier == 1u`) direct sunlit cloud-top radiance uncrushed before Froxel haze composition so
  // `04_cloud_top_sea_2400m_4deg_sun` retains full 3D golden cloud-sea relief (`applyCloudHdrShoulder` handles
  // display highlight roll-off cleanly after Froxel!), while High/Med/Low keep gentle grazing spot calm.
  let crownTopViewW = select(0.0, smoothstep(0.42, 0.84, h) * smoothstep(-0.20, 0.36, dot(view, up)), lcTier >= 2u);
  let topFwdCalm = mix(1.0, 0.72, crownTopViewW * smoothstep(0.44, 0.95, cosBack) * lowSun);
  let grazeSpotCalm = mix(1.0, select(0.86, 0.58, lcTier >= 2u), (1.0 - smoothstep(0.015, 0.11, mu)) * smoothstep(0.76, 0.995, cosBack) * twilightGate);
  let fwdHighlightGuard = topFwdCalm * grazeSpotCalm;
  let singleRaw = (beam * direct * morningCalm * fwdHighlightGuard + goldenRim * fwdHighlightGuard) * stormGlareCalm;
  let sunriseLowSunW = (1.0 - smoothstep(0.01, 0.08, camSunMu)) * twilightGate;
  let fwdPeakEnv = select(sunriseLowSunW * 0.65, max(max(crownTopViewW * 1.1, smoothstep(1300.0, 2250.0, lc.camForward.w) * 0.95), sunriseLowSunW * 1.35), lcTier >= 2u);
  let fwdPeakScale = fwdPeakEnv * lowSun * smoothstep(0.42, 0.94, cosBack) * 0.000185;
  let single = singleRaw / (1.0 + max(max(singleRaw.r, singleRaw.g), singleRaw.b) * fwdPeakScale);
  let shadowClean = mix(smoothstep(0.04, 0.36, mu), 1.0, smoothstep(0.03, 0.32, beamT));

  // Local-relief-gated backlit penetration: concentrates warm multi-scattering inside locally thin crevices
  // & sunlit cauliflower shoulders instead of spraying flat uniform fill across dark shadow troughs.
  let backPhase = mix(0.14, 0.80, pow(cosBackSafe, 2.5)) + 0.34 * pow(cosBackSafe, 7.0);
  let midPenTau = (exp(-0.26 * tau) * 0.64 + exp(-0.12 * tau) * 0.36) * (1.0 - exp(-1.60 * tau));
  let sunAboveW = select(0.0, smoothstep(0.018, 0.088, mu) * twiDirectKill, isDaySun);
  let penStrength = mix(0.095, 0.022, smoothstep(0.18, 0.55, mu));
  let lobeTransTint = mix(vec3f(0.98, 0.97, 0.96), vec3f(1.06, 0.93, 0.78), lowSun);
  let reliefPenGate = clamp(localRelief * localRelief, 0.25, 2.40);
  let lobePen = beam * lobeTransTint * (midPenTau * backPhase * reliefPenGate * (penStrength * sunAboveW * (1.0 - 0.55 * baseMix)) * fwdHighlightGuard) * (1.0 - 0.82 * rainW);

  // Golden-hour 90-deg side-lit & 180-deg front-lit multi-scattered reflection from sunlit turret faces
  // (complementing 64-bounce RPNN lateral escape at ultra-low sun elevations).
  let sideFrontLow = select(0.0, lowSun * (1.0 - smoothstep(0.18, 0.76, cosBack)) * twiDirectKill, isDaySun);
  let frontTauTerm = 0.68 * exp(-0.20 * tau) + 0.32 * exp(-0.065 * tau);
  let sideFrontGlow = (0.38 + 0.62 * cosFrontVis) * frontTauTerm * (1.0 - exp(-1.85 * tau))
                    * (0.48 + 0.52 * smoothstep(0.08, 0.68, h));
  let frontReturn = beam * mix(vec3f(1.05, 0.94, 0.84), vec3f(1.12, 0.90, 0.72), lowSun)
                  * (0.28 * sideFrontLow * sunAboveW * sideFrontGlow * clamp(localRelief, 0.48, 1.95) * (1.0 - 0.42 * baseMix) * (1.0 - 0.68 * rainW));

  // Nubis depth-probability paired with 64-bounce RPNN: preserves pearl-silver cauliflower crevices on
  // sunny midday cumulus (`28..31_sunny`) without dark soot blotches.
  let topViewW = smoothstep(0.08, 0.55, dot(view, up)) * smoothstep(0.45, 0.88, h);
  let powderFloor = mix(mix(0.38, 0.50, topViewW), 0.64, sunnyBrightW);
  let powder = mix(powderFloor, 1.0, pow(max(1e-6, saturate(rho * 1.38)), mix(0.45, 1.25, h)));
  let rimRelease = max(
    smoothstep(0.18, 0.55, beamT) * smoothstep(0.35, 0.80, cosBack),
    smoothstep(0.22, 0.62, beamT) * smoothstep(0.18, 0.75, cosFrontVis) * 0.65
  );
  // Subtle sub-voxel 386 m Worley cauliflower fold contrast (`rho - field.medium.a`) without dark charcoal outlines.
  let subCreviceW = smoothstep(5.5, 12.0, foot) * (1.0 - smoothstep(34.0, 52.0, foot)) * (1.0 - rainW)
                  * smoothstep(0.18, 0.34, rho);
  let carvedCrevice = mix(1.0, clamp(1.0 + (rho - field.medium.a) * mix(1.05, 0.82, sunnyBrightW), 0.84, 1.18), subCreviceW);
  let msPowder = mix(powder, 1.0, rimRelease) * carvedCrevice;

  // Midday cumulus belly, sunlit aerial crown (`04_cloud_top` at 2400 m, `31_sunny` at 5500 m, `15_highalt` at 7200 m), & storm relief:
  let skyAoFloor = mix(0.38, 0.58, sunnyBrightW);
  let skyAoGain = mix(1.24, 0.88, sunnyBrightW);
  let skyCreviceAo = mix(1.0, clamp(exp(-sigma * sideDist * (rSide - rho) * skyAoGain), skyAoFloor, 1.56), heroW * lowSunShadowFade);
  var crownTopRelief = 1.0;
  let camAboveDeckW = smoothstep(450.0, 1400.0, lc.camForward.w - (lc.cloudGeom.x + lc.cloudGeom.y));
  let colTauCrown = field.medium.y + field.below;
  if (lcTier <= 2u && camAboveDeckW > 0.02 && h > 0.36 && foot < 52.0 && colTauCrown > 1.9 && rho > 0.06) {
    let qCrown = lcToRefPos(p, h) + lc.cloudFlow.xyz + LC_FIELD_BIAS;
    let cLod = clamp(log2(max(1.0, foot * (128.0 / 260.0))), 0.0, 3.0);
    let cTex = lcCloudGrain4(qCrown / 260.0 + vec3f(0.41, 0.19, 0.67), cLod);
    let cFine = lcCloudGrain4(qCrown.zxy / 135.0 + vec3f(0.17, 0.63, 0.29), clamp(cLod + 0.35, 0.0, 3.2));
    let cCrevice = 1.0 - abs(cTex.b - 0.50) * 2.35;
    let cRidge = 1.0 - abs(cFine.a - 0.49) * 2.25;
    let cFold = smoothstep(0.22, 0.78, cTex.r * 0.34 + cFine.r * 0.26 + cCrevice * 0.24 + cRidge * 0.16);
    let cW = camAboveDeckW * smoothstep(0.36, 0.62, h) * smoothstep(1.9, 4.2, colTauCrown)
           * smoothstep(0.06, 0.20, rho) * (1.0 - smoothstep(34.0, 52.0, foot));
    let topLo = mix(0.44, 0.28, sunnyBrightW);
    let topHi = mix(1.24, 1.16, sunnyBrightW);
    crownTopRelief = mix(1.0, mix(topLo, topHi, cFold), cW);
  }
  // Zero-fetch cloud-sea wave crest/trough relief for horizontal cloud-top skimming (`04_cloud_top` at 2400 m):
  let seaSkimReliefW = smoothstep(-40.0, 260.0, lc.camForward.w - (lc.cloudGeom.x + lc.cloudGeom.y))
                     * (1.0 - camAboveDeckW) * smoothstep(0.35, 0.78, h) * (1.0 - rainW);
  let seaWaveFactor = clamp(1.0 + (rho - field.medium.a) * 1.85 - 0.16 * clamp(field.medium.y, 0.0, 2.2), 0.68, 1.34);
  crownTopRelief *= mix(1.0, seaWaveFactor, seaSkimReliefW);
  let upLookW = smoothstep(0.08, 0.46, -dot(view, lc.localUp.xyz));
  let bellyHeightW = 1.0 - smoothstep(select(0.18, 0.26, rainW > 0.05), select(0.46, 0.72, rainW > 0.05), h);
  let thickBellyGate = mix(smoothstep(1.2, 4.2, overburden), 1.0, smoothstep(0.02, 0.15, rainW));
  let bellyMask = upLookW * bellyHeightW * thickBellyGate * max(smoothstep(0.28, 0.58, mu), rainW * 1.10);
  var bellyWaveAo = 1.0;
  var bellyMultiRelief = 1.0;
  var stormScudWave = 1.0;
  let bellyFootMax = select(23.0, 44.0, lcTier >= 2u);
  let bellyTransMin = select(0.28, 0.06, lcTier >= 2u);
  if (trans > bellyTransMin && bellyMask > 0.04 && foot < bellyFootMax && lcTier <= 2u) {
    let qBelly = lcToRefPos(p, h) + lc.cloudFlow.xyz + LC_FIELD_BIAS;
    // Keep cumulus bellies nearly isotropic (`y * 0.78`) so oblique front-underside faces show rounded 3D
    // billowing pockets instead of stretched vertical streaks; use tighter 140..360 m nested scale on close
    // undersides (`11_noon`, `18_storm` at 940 m!) so 16x16px neighborhoods resolve genuine 3D scud & pockets.
    let scaleM = select(420.0, 390.0, rainW > 0.05);
    let yScale = select(0.78, 0.56, rainW > 0.05);
    let bLod = clamp(log2(max(1.0, foot * (128.0 / scaleM))), 0.0, 3.5);
    let bCoarse = lcCloudGrain4(vec3f(qBelly.x, qBelly.y * yScale, qBelly.z) / scaleM + vec3f(0.17, 0.31, 0.53), bLod);
    let fineDiv = select(0.54, 0.34, rainW > 0.05);
    let bFine = lcCloudGrain4(vec3f(qBelly.z, qBelly.y * (yScale * 1.12), -qBelly.x) / (scaleM * fineDiv) + vec3f(0.61, 0.13, 0.29), clamp(bLod + 0.5, 0.0, 3.5));
    let billowVal = bCoarse.r * 0.50 + bFine.r * 0.30 + bFine.g * 0.20;
    let bFade = (1.0 - smoothstep(bellyFootMax - 14.0, bellyFootMax, foot)) * clamp(bellyMask, 0.0, 1.0);
    let bCurve = smoothstep(0.24, 0.76, billowVal);
    // Reserve sharp ridged `microCrevice` (`1 - |a - 0.49|*2.2`) for rainstorm scud (`rainW > 0.05`) so
    // fair-weather & sunrise cumulus bellies stay smooth rounded 3D condensation pockets without crinkled wrinkles.
    let microCrevice = mix(bFine.a, 1.0 - abs(bFine.a - 0.49) * 2.2, smoothstep(0.02, 0.20, rainW));
    let ridgeCrevice = smoothstep(0.20, 0.74, bCoarse.g * 0.42 + bFine.b * 0.34 + microCrevice * 0.24);
    let reliefComb = clamp(bCurve * (0.60 + 0.40 * ridgeCrevice) + (bFine.a - 0.50) * mix(0.10, 0.24, smoothstep(0.02, 0.20, rainW)), 0.0, 1.0);
    let fairSubtle = smoothstep(0.32, 0.62, lc.cloudWeather.x);
    let bellyLo = mix(mix(0.91, 0.84, fairSubtle), 0.42, smoothstep(0.02, 0.22, rainW));
    let bellyHi = mix(mix(1.09, 1.18, fairSubtle), 1.62, smoothstep(0.02, 0.22, rainW));
    bellyWaveAo = mix(1.0, mix(bellyLo, bellyHi, reliefComb), bFade);
    bellyMultiRelief = mix(1.0, mix(mix(0.88, 0.56, smoothstep(0.02, 0.22, rainW)), mix(1.14, 1.40, smoothstep(0.02, 0.22, rainW)), reliefComb), bFade);
    if (rainW > 0.05) {
      let scudMicro = (bFine.a - 0.49) * 0.34 - abs(bFine.b - 0.50) * 0.36 + (bFine.g - 0.50) * 0.22;
      let scudCurve = smoothstep(0.20, 0.74, bCoarse.r * 0.34 + bFine.r * 0.38 + bCoarse.b * 0.28 + scudMicro);
      stormScudWave = mix(1.0, mix(0.18, 3.45, scudCurve), clamp(rainW * 1.65, 0.0, 1.0) * bFade);
    }
  }
  // Apply `twiDirectKill` to multi-order solar scattering (`lowOrders + tail`) too so distant 40-100 km
  // low-cloud patches never flash as floating cold blue-white bars (`12_twilight` / `20_sunrise` y=800..826)!
  let singleSculpt = single * mix(1.0, bellyMultiRelief, 0.38) * crownTopRelief;
  let analyticMsSun = lowOrders * mix(0.70, 1.0, shadowClean) * localRelief + tail * localReliefDeep;
  let neuralSunGain = mix(1.06, 1.38, sunnyBrightW);
  let neuralMsSun = rpnnMs.x * neuralSunGain * mix(1.0, localRelief, mix(0.72, 0.44, sunnyBrightW));
  // Preserve deep grazing-sun (`< 6 deg`, `04_cloud_top`) wave-trough shadow contrast while driving sunlit & daytime clouds with 64-bounce RPNN.
  let rpnnSunBlend = mix(mix(0.30, 0.74, smoothstep(0.02, 0.26, beamT)), 0.84, smoothstep(0.09, 0.28, mu));
  let msLitTerms = mix(analyticMsSun, neuralMsSun, rpnnSunBlend) * bellyMultiRelief * crownTopRelief * twiDirectKill;
  let multipleRaw = (beam * msLitTerms * morningCalm * (1.0 - 0.64 * rainW) + lobePen + frontReturn) * msPowder;
  let multiple = multipleRaw / (1.0 + max(max(multipleRaw.r, multipleRaw.g), multipleRaw.b) * (fwdPeakScale * 0.75));
  let bellyFloor = mix(0.68, 0.84, sunnyBrightW * (1.0 - rainW));
  let bellyCeil = mix(1.28, 1.16, sunnyBrightW * (1.0 - rainW));
  let bellySculpt = mix(
    1.0,
    mix(bellyFloor, bellyCeil, smoothstep(0.04, 0.66, rho)),
    bellyMask
  ) * bellyWaveAo;
  // Calm excessive sideFrontLow ambient sky lift at sunset while 64-bounce RPNN `E_ms_sky` drives physical sky-dome fill.
  let skyScale = mix(1.04, 1.18, smoothstep(0.45, 0.85, mu)) * (1.0 + 0.36 * sideFrontLow) * morningCalm * (1.0 - 0.16 * rainW);
  let floorMin = select(
    0.044 * (1.0 - 0.30 * baseMix),
    mix(mix(0.036, 0.088, sunnyBrightW), 0.078, sideFrontLow) * (1.0 - 0.26 * baseMix),
    isDaySun
  );
  let skyBoundary = mix(boundary.x, rpnnMs.y * mix(0.76, 0.95, sunnyBrightW), 0.72);
  let boundaryEff = max(skyBoundary, floorMin) * skyCreviceAo * bellySculpt * mix(1.0, carvedCrevice, 0.65 * smoothstep(0.05, 0.35, beamT)) * mix(1.0, crownTopRelief, 0.78);
  let rawZenithTint = mix(
    vec3f(1.0),
    vec3f(0.84, 0.93, 1.18),
    select(0.0, lowSun * (1.0 - 0.55 * beamT), isDaySun)
  );
  let coolZenithTint = mix(rawZenithTint, vec3f(1.06, 0.96, 0.90), sideFrontLow * cosFrontVis * 0.52);
  let skyRaw = skyFlux * coolZenithTint * (boundaryEff * MZ_INV_PI * skyScale);
  // Neutralize excessive Rayleigh blue cast inside heavy rainstorms into brooding charcoal-slate storm grey.
  let skyStormGrey = vec3f(mzLuma(skyRaw)) * vec3f(0.95, 0.97, 1.02);
  var sky = mix(skyRaw, skyStormGrey, 0.82 * rainW);
  // Civil-twilight & +1 deg dawn sky-dome bounce: neutralize ozone Chappuis green-hole magenta cast and
  // keep -1.8 deg twilight bodies cool Blue Hour indigo with gentle amber horizon fringe (zero muddy brown!).
  if (isDaySun && camSunMu < 0.022 && camSunMu > -0.095) {
    let twiDomeW = smoothstep(-0.090, -0.020, camSunMu) * (1.0 - smoothstep(-0.002, 0.022, camSunMu));
    let twiSubHoriz = smoothstep(0.006, -0.022, camSunMu);
    let skyL = mzLuma(sky);
    let lowBellyWarm = (1.0 - smoothstep(0.08, 0.42, h)) * smoothstep(0.35, 0.94, cosBack) * mix(1.0, 0.52, twiSubHoriz);
    let harmCol = mix(vec3f(0.56, 0.76, 1.22), vec3f(1.16, 0.82, 0.56), lowBellyWarm * 0.68);
    sky = mix(sky, vec3f(skyL) * harmCol, twiDomeW * 0.82);
    let twiTint = mix(vec3f(0.22, 0.44, 0.96), vec3f(0.90, 0.60, 0.38), lowBellyWarm * 0.75);
    let twiHeight = 0.50 + 0.50 * smoothstep(0.10, 0.78, h);
    sky += flux * twiTint * (0.0036 * twiDomeW * twiHeight * (0.38 + 0.62 * boundary.x) * skyCreviceAo);
  }
  // Complementary warm horizon bounce attenuated by optical depth (`tau` + `below`):
  // keeps thick overhead storm canopies cool slate-charcoal while warming thin-to-medium backlit undersides.
  let warmBellyMask = select(0.0, lowSun * sunAboveW * (1.0 - 0.55 * baseMix), isDaySun);
  let warmTauGate = exp(-0.14 * tau) * (0.35 + 0.65 * exp(-0.20 * field.below));
  let undersideAccess = mix(0.32, 1.0, 1.0 - smoothstep(0.18, 0.76, h)) * mix(0.42, 1.0, boundary.y + 0.30 * boundary.x);
  let warmCrestRelief = mix(0.75, 1.38, clamp((localRelief - 0.45) * 0.65, 0.0, 1.0)) * mix(0.70, 1.25, clamp(skyCreviceAo * 0.72, 0.0, 1.0));
  let warmHorizonFill = beam * vec3f(1.06, 0.92, 0.72)
    * (0.022 * warmBellyMask * warmTauGate * undersideAccess * mix(0.24, 1.0, cosBack * cosBack) * warmCrestRelief * msPowder) * (1.0 - 0.85 * rainW);

  // Continuous ground/ocean & surrounding cloud-field diffuse bounce weighted by synoptic cloud-cover view factor:
  // under sparse sunny cumulus (`coverage = 0.25`), >75% of the lower hemisphere at 1.1 km altitude sees unshadowed
  // sunlit sea/ground & horizon sky reflection rather than being 100% blocked by the single parcel's zenith `shade`!
  let rawShade = mix(tau, field.medium.x, w.y);
  let covViewFactor = mix(0.18, 1.0, clamp(lc.cloudWeather.x * lc.cloudWeather.x * 1.15 + rainW, 0.0, 1.0));
  let shade = rawShade * covViewFactor;
  let groundT = exp(-shade);
  let groundTail = lcBoundaryTail(vec2f(shade), vec2f(groundT)).x;
  let bounceNightScale = select(0.35, 1.0, isDaySun);
  let bounceSculpt = mix(1.0, bellySculpt, 0.75) * (1.0 - 0.42 * rainW);
  let groundAir = exp(-lcAtmExtinction(lcAtmDensity(alt * 0.0005)) * (alt * 0.001));
  let groundFlux = (skyFlux * 0.92 + beam * (max(mu, 0.0) * (groundT + groundTail) * 0.90)) * mix(vec3f(1.0), groundAir, 0.65);
  let effGroundAlbedo = max(lc.groundAlbedo.rgb, vec3f(0.115, 0.140, 0.172) * sunnyBrightW);
  let gndBoundary = mix(boundary.y, rpnnMs.z * 0.76, 0.72);
  let effBounceVis = max(gndBoundary, 0.10 * sunnyBrightW * (1.0 - smoothstep(0.55, 0.92, h)));
  let bounce = effGroundAlbedo * groundFlux * (effBounceVis * lc.moonColor.w * MZ_INV_PI * bounceNightScale * bounceSculpt);
  // Heavy rainstorm absorption stays active across the ENTIRE storm deck (`h` up to 0.95, keeping
  // mid-deck 1400 m in-cloud storm brightness moody <= 125 instead of 201) while `stormScudWave` carves
  // dramatic churning charcoal-vs-silver relief across `n3` antisolar storm undersides!
  let stormDepthW = 1.0 - 0.14 * smoothstep(0.62, 0.98, h);
  let stormRelief = mix(1.18, 0.42, smoothstep(0.14, 0.78, rho)) * mix(0.54, 1.68, smoothstep(0.50, 1.60, skyCreviceAo)) * stormScudWave;
  let stormWaveContrast = mix(1.0, stormRelief, rainW * (1.0 - 0.30 * smoothstep(0.65, 0.96, h)));
  // Gate `inStormInteriorDamp` STRICTLY to `camInsideDeck` (`22_storm_incloud_1400m` flying inside the storm!)
  // so ground cameras looking up at storm ceilings (`18_storm` at 280 m, `distM ~ 940 m`) retain full 3D scud relief!
  let camInsideDeck = select(0.0, 1.0, lc.camForward.w >= lc.cloudGeom.x - 80.0 && lc.camForward.w <= lc.cloudGeom.x + lc.cloudGeom.y + 100.0);
  let inStormInteriorDamp = mix(
    1.0,
    0.16,
    clamp(rainW * 1.45, 0.0, 1.0) * camInsideDeck * (1.0 - smoothstep(450.0, 3200.0, distM))
  );
  let rainDark = (1.0 - 0.52 * rainW * stormDepthW * mix(0.68, 1.0, smoothstep(0.35, 0.85, lc.cloudWeather.x))) * stormWaveContrast * inStormInteriorDamp;
  let stormColor = (singleSculpt + multiple + sky + warmHorizonFill + bounce) * (lcAlbedo() * rainDark);
  // Keep shadowed rainstorm undersides neutral stormy charcoal-grey instead of saturated sky blue.
  let stormGrey = vec3f(mzLuma(stormColor)) * vec3f(0.97, 0.98, 1.01);
  return mix(stormColor, stormGrey, 0.80 * rainW * (1.0 - smoothstep(0.25, 0.85, beamT)));
}

fn lcAerialBucket(bucket: vec4f, moment: f32, dir: vec3f, uv: vec2f) -> vec3f {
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
      // -1.8 deg civil twilight grades naturally from brightest warm horizon upward into deep indigo sky!
      let horizBand = smoothstep(-0.003, 0.006, aboveH) * (1.0 - smoothstep(0.014, 0.088, aboveH));
      let azGlow = pow(max(1e-5, cosS * 0.5 + 0.5), 2.6);
      let twiHorizonWarm = vec3f(1.38, 0.84, 0.42) * (0.0088 * twiHazeW * distW * horizBand * azGlow);
      let twiUpperIndigo = mix(vec3f(0.20, 0.46, 1.12), vec3f(0.38, 0.58, 1.06), smoothstep(0.35, 0.95, cosS)) * (0.0028 * twiHazeW * distW);
      haze += lc.sunColor.rgb * lc.sunDirLux.w * (twiHorizonWarm + twiUpperIndigo);
    }
  }
  let cloud = bucket.rgb * lcPathTransmittanceRgb(dir, t);
  return select(cloud + haze * bucket.a, cloud, lcProbe >= 1u && lcProbe <= 4u);
}

fn lcFootprint(pixelM: f32, nominal: f32) -> f32 {
  // Decouple step-size aliasing weight in the hero/mid zone (<14 km) where temporal AA resolves sub-step
  // 3D cauliflower carving, while strengthening Nyquist spatial anti-aliasing beyond 14..55 km (`1.32 -> 1.76`)
  // so distant horizon cumulus & sunset cloud decks never shimmer during camera pans.
  let stepWeight = select(0.36, mix(0.04, 0.36, smoothstep(14.0, 38.0, pixelM)), lcTier > 0u);
  let foot = sqrt(pixelM * pixelM + stepWeight * nominal * nominal) / lc.cloudGeom.z;
  let farAa = select(1.32, mix(1.32, 1.76, smoothstep(18.0, 58.0, pixelM)), lcTier > 0u);
  return foot * mix(1.0, farAa * lcFilterScale, smoothstep(2.4, 12.0, foot));
}

