// One low shell. The MRT stores premultiplied linear HDR / lutRadScale and metres.
struct LcMarchOut {
  @location(0) color: vec4f,
  @location(1) distM: f32,
};

@group(1) @binding(12) var lcMacroFieldTex: texture_3d<f32>;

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

// Conservative 3-level hierarchical 3D Max-Mass Pyramid DDA empty-space skipper across Near (+-8.1 km @ 64 m)
// and Mid (+-20.3 km @ 160 m) cascades (`Mip 3 -> Mip 2 -> Mip 1`).
// Every Mip-1 cell bounds the exact 4x4x4 trilinear convex hull of Mip-0 signed `(macroMass, condensation)`,
// with exact curved-Earth convex vertical exit distance so grazing cloud-sea crowns (`04_cloud_top`) never clip.
fn lcEmptyRun3D(pStart: vec3f, dir: vec3f, velocity: vec2f, maxLenM: f32) -> f32 {
  if (lcTier == 0u || maxLenM <= 8.0) {
    return 0.0;
  }
  let shift = lcActiveFieldShift();
  let nearOrigin = lcActiveMacroNearOrigin();
  let midOrigin = lcActiveMacroMidOrigin();
  let macroBounds = lcActiveMacroBounds();
  let nearPitch = lcMacroNearPitch();
  let midPitch = lcMacroMidPitch();
  let maxPyramidR = macroBounds.y - 3400.0;
  let rCam = lc.planet.x + lc.camForward.w;
  let invDepth = 1.0 / lc.cloudGeom.y;
  let zSliceM = lc.cloudGeom.y * (1.0 / 32.0);
  var run = 0.0;

  for (var iter = 0; iter < 24; iter++) {
    let p = pStart + dir * max(run, 0.75);
    let h = (lcHeightAt(p) - lc.cloudGeom.x) * invDepth;
    if (h <= -0.004 || h >= 1.004) {
      break;
    }
    let en = lcHorizontal(p) + shift;
    let r = max(abs(en.x), abs(en.y));
    if (r >= maxPyramidR) {
      break;
    }
    let useMid = r >= macroBounds.x;
    let pitch = select(nearPitch, midPitch, useMid);
    let origin = select(nearOrigin, midOrigin, useMid);
    let grid0 = origin + en / pitch;
    if (any(grid0 < vec2f(2.0)) || any(grid0 >= vec2f(254.0))) {
      break;
    }
    let zf0 = clamp(h * 32.0, 0.001, 31.999);
    let zBase1 = select(0, 16, useMid);

    var cellScale = 0.0;
    let c3 = vec3i(floor(vec3f(grid0, zf0) * 0.125));
    let v3 = textureLoad(lcMacroFieldTex, vec3i(c3.xy, c3.z + (zBase1 >> 2)), 3).rg;
    if (v3.x <= -0.172 || v3.y <= 0.0005) {
      cellScale = 8.0;
    } else {
      let c2 = vec3i(floor(vec3f(grid0, zf0) * 0.25));
      let v2 = textureLoad(lcMacroFieldTex, vec3i(c2.xy, c2.z + (zBase1 >> 1)), 2).rg;
      if (v2.x <= -0.172 || v2.y <= 0.0005) {
        cellScale = 4.0;
      } else {
        let c1 = vec3i(floor(vec3f(grid0, zf0) * 0.5));
        let v1 = textureLoad(lcMacroFieldTex, vec3i(c1.xy, c1.z + zBase1), 1).rg;
        if (v1.x <= -0.172 || v1.y <= 0.0005) {
          cellScale = 2.0;
        }
      }
    }
    if (cellScale <= 0.0) {
      break;
    }

    let invScale = 1.0 / cellScale;
    let cellPitchXY = pitch * cellScale;
    let cellPitchZ = zSliceM * cellScale;
    let gScaled = grid0 * invScale;
    let rateXY = velocity / cellPitchXY;
    let edgeXY = select(fract(gScaled), vec2f(1.0) - fract(gScaled), rateXY > vec2f(0.0));
    let exitXYVec = edgeXY / max(abs(rateXY), vec2f(1e-7));
    let exitXY = min(maxLenM - run, min(exitXYVec.x, exitXYVec.y));

    let slope = dot(lc.localUp.xyz, dir) + dot(p, dir) / rCam;
    let zScaled = zf0 * invScale;
    let zFrac = fract(zScaled);
    let maxUpSlope = max(0.0, slope) + 0.5 * max(exitXY, 1.0) / rCam;
    var exitZ = 1e9;
    if (maxUpSlope > 1e-6) {
      exitZ = min(exitZ, ((1.0 - zFrac) * cellPitchZ) / maxUpSlope);
    }
    if (slope < -1e-6) {
      exitZ = min(exitZ, (zFrac * cellPitchZ) / (-slope));
    }
    let stepM = min(exitXY, exitZ) + 0.75;
    let nextRun = min(maxLenM, run + stepM);
    if (nextRun <= run + 0.35) {
      break;
    }
    run = nextRun;
    if (run >= maxLenM) {
      break;
    }
  }
  return run;
}

fn lcSampleMacroVoxel3D(enShifted: vec2f, h: f32, nearW: f32) -> vec4f {
  let zLocal = clamp(h * 32.0, 0.5, 31.5);
  var vox = vec4f(0.0);
  if (nearW < 1.0) {
    let uvMid = (lcActiveMacroMidOrigin() + enShifted / lcMacroMidPitch()) * (1.0 / 256.0);
    vox = textureSampleLevel(lcMacroFieldTex, lcClampLinear, vec3f(uvMid, (32.0 + zLocal) * (1.0 / 64.0)), 0.0);
  }
  if (nearW > 0.0) {
    let uvNear = (lcActiveMacroNearOrigin() + enShifted / lcMacroNearPitch()) * (1.0 / 256.0);
    let nearVox = textureSampleLevel(lcMacroFieldTex, lcClampLinear, vec3f(uvNear, zLocal * (1.0 / 64.0)), 0.0);
    vox = select(mix(vox, nearVox, nearW), nearVox, nearW >= 1.0);
  }
  return vox;
}

// Fast 3D-cached signed macro field lookup (`lcTier > 0u`) with C1 cascade & outer-boundary transitions.
// Replaces 6 texture fetches + 110 ALU ops per raymarch step with 1 hardware trilinear 3D fetch on empty/probe
// steps and reconstructs full `LcMacroField` + analytic close-range 238 m basal scud ONLY on live cloud steps!
fn lcEvalMacroFieldFast(
  relPos: vec3f,
  pRef: vec3f,
  h: f32,
  footRef: f32,
  massCutoff: f32,
  needCondensation: bool,
  needBillow: bool
) -> LcMacroField {
  if (lcTier == 0u) {
    return lcEvalMacroFieldMarch(pRef, h, footRef, massCutoff, needCondensation);
  }
  if (h <= 0.0 || h >= 1.0) {
    var outEmpty: LcMacroField;
    outEmpty.mass = select(-0.25, -1.0, h >= 1.0);
    return outEmpty;
  }
  let en = lcHorizontal(relPos) + lcActiveFieldShift();
  let r = max(abs(en.x), abs(en.y));
  let mb = lcActiveMacroBounds();
  let outerW = 1.0 - smoothstep(mb.y - 3400.0, mb.y, r);
  if (outerW <= 0.0) {
    return lcEvalMacroFieldMarch(pRef, h, footRef, massCutoff, needCondensation);
  }
  let nearW = 1.0 - smoothstep(mb.x - 1800.0, mb.x, r);
  var vox = lcSampleMacroVoxel3D(en, h, nearW);
  if (outerW < 1.0) {
    let proc = lcEvalMacroFieldMarch(pRef, h, footRef, massCutoff, true);
    let procHCol = select(h, proc.hCol, proc.valid);
    let procHard = clamp(0.48 * proc.convection + 0.24 * proc.heroSeed + 0.16 * proc.cloudType, 0.0, 1.0) - 0.60 * proc.calmSheet;
    let procVox = vec4f(proc.mass, select(0.0, proc.condensation, proc.valid), procHCol, procHard);
    vox = mix(procVox, vox, outerW);
  }
  var out: LcMacroField;
  if (vox.r <= massCutoff || vox.g <= 0.0002) {
    out.mass = vox.r;
    return out;
  }
  out.valid = true;
  out.mass = vox.r;
  if (!needCondensation) {
    return out;
  }
  var cond = clamp(vox.g, 0.0, 1.0);
  let advected = pRef + lc.cloudFlow.xyz + LC_FIELD_BIAS;
  // Continuous 3D world-space 238 m basal scud refinement at close range (`footRef < 8.8`, e.g. `26_near`!),
  // completely free of 64 m voxel grid quantization.
  if (lcTier == 1u && footRef < 8.8 && cond > 0.002 && cond < 0.94 && lc.cloudWeather.w > 0.001) {
    // Gate smoothly at BOTH ends of `cond` (`smoothstep(0.002, 0.20, cond)`) so the `vox.g <= 0.0002`
    // early-out never creates a discontinuous `0 -> 0.19` cutout contour on overhead cloud skirts (`16_zenith`).
    let budW = (1.0 - smoothstep(5.0, 8.8, footRef))
             * smoothstep(0.002, 0.20, cond)
             * (1.0 - smoothstep(0.55, 0.94, cond));
    let bud = lcDetailGrain4(advected.zxy / 238.0, log2(max(1.0, footRef * (64.0 / 238.0))));
    let budDelta = clamp(lc.cloudWeather.w * budW * (0.46 * (0.48 - bud.r) + 0.15 * (0.50 - bud.b)), -0.10, 0.02);
    cond = clamp(cond - budDelta * 1.15, 0.0, 1.0);
  }
  if (cond <= 0.0) {
    out.valid = false;
    out.mass = -0.20;
    return out;
  }
  let overcastW = lc.organization.w * lc.organization.w;
  let thermo = vox.a;
  let calmSheet = clamp((0.28 - thermo) * 1.15, 0.0, 1.0) * overcastW;
  let hardBase = clamp(thermo + 0.60 * calmSheet, 0.0, 1.0);
  let hCol = clamp(vox.b, 0.0, 1.0);
  let lodBillow = clamp(log2(max(1.0, footRef)) - 3.420066, 0.0, 5.0);

  out.condensation = cond;
  out.base = 0.60 * cond - 0.06;
  out.hCol = hCol;
  out.localTop = clamp(h / max(vox.b, 0.05), 0.08, 1.0);
  out.calmSheet = calmSheet;
  // Exact algebraic identity: `0.48 * h + 0.24 * h + 0.16 * (1.75 * h) == 1.0 * hardBase` inside `lcBody`.
  out.convection = hardBase;
  out.heroSeed = hardBase;
  out.cloudType = hardBase * 1.75;
  out.billowLod = lodBillow;
  out.q = advected;
  if (needBillow && footRef < 58.0) {
    out.billow = lcCloudGrain4(lcBillowUv(advected), lodBillow);
  } else {
    out.billow = vec4f(0.5);
  }
  return out;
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
                   * smoothstep(0.004, 0.065, baseMass)
                   * smoothstep(11.5, 20.0, foot)
                   * (1.0 - smoothstep(26.0, 58.0, foot))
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
  // Align carving `support` across the entire `[-0.115, -0.012]` onset of `lcBody` so negative Worley troughs
  // erode all the way through the outer entrainment skin (eliminating the uncarved transparent soap-bubble
  // outer contour arch on `19_noon` and `29_sunny`), while `budGrowW` keeps positive lobe growth strictly
  // inside `baseMass > -0.006` so empty air never spawns detached sky pellets (`16_zenith`).
  let support = smoothstep(-0.115, -0.012, baseMass);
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
    let closeBaseGate = closeNyquistW * smoothstep(-0.008, 0.036, baseMass);
    let rimSolidW = max(mix(smoothstep(0.022, 0.145, min(baseMass, m.base)), 1.0, rainScudW), closeBaseGate * 0.58);
    // Keep positive Worley lobe growth strictly inside real cloud support (`baseMass > 0.008`) at ALL
    // footprints so close overhead zenith skirts (`16_zenith`, `foot < 1 m`) never spawn detached 4-22 px crumbs.
    let budGrowW = mix(smoothstep(0.008, 0.072, baseMass), 1.0, rainScudW);
    let budRaw = mid.r - 0.48;
    let bud = select(budRaw, budRaw * budGrowW, budRaw > 0.0);
    let hiFreqEnd = select(24.0, 26.0, lcTier >= 2u);
    // Buoyant convective cumulus crowns (`hCol > 0.48`, interior `baseMass > 0.05`) form smooth, plump rounded
    // cauliflower caps (`bud`), keeping fibrous `shred/tuft` & `137m` high-frequency grain concentrated on outer wisps & bases.
    let crownPlumpCalm = 1.0 - 0.72 * smoothstep(0.46, 0.82, m.hCol) * smoothstep(0.04, 0.18, baseMass) * (1.0 - rainScudW);
    let hiFreqFade = (1.0 - smoothstep(hiFreqEnd - 10.0, hiFreqEnd, foot)) * rimSolidW * crownPlumpCalm;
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
        let smallHfGain = select(0.46, 0.28, lcTier == 2u) * crownPlumpCalm;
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
  if (lcTier == 0u) {
    return lcSolarMacroDensity(p, h, foot);
  }
  if (h <= 0.0 || h >= 1.0) {
    return 0.0;
  }
  let en = lcHorizontal(p) + lcActiveFieldShift();
  let r = max(abs(en.x), abs(en.y));
  let mb = lcActiveMacroBounds();
  let outerW = 1.0 - smoothstep(mb.y - 3400.0, mb.y, r);
  if (outerW <= 0.0) {
    return lcSolarMacroDensity(p, h, foot);
  }
  let nearW = 1.0 - smoothstep(mb.x - 1800.0, mb.x, r);
  let vox = lcSampleMacroVoxel3D(en, h, nearW);
  var cachedRho = 0.0;
  if (vox.r > -0.18 && vox.g > 0.0005) {
    let cond = clamp(vox.g, 0.0, 1.0);
    let hCol = clamp(vox.b, 0.0, 1.0);
    let overcastW = lc.organization.w * lc.organization.w;
    let rainSharp = smoothstep(0.05, 0.42, lc.cloudWeather.y);
    let calmSheet = clamp((0.28 - vox.a) * 1.15, 0.0, 1.0) * overcastW;
    let hardBase = clamp(vox.a + 0.60 * calmSheet, 0.0, 1.0);
    let tower = smoothstep(0.06, 0.46, hCol) * (1.0 - calmSheet);
    let hard = max(saturate(hardBase + 0.42 * tower - 0.48 * calmSheet), 0.44 * rainSharp);
    let deckTop = overcastW * smoothstep(0.32, 0.61, hCol);
    let farAaSpread = 0.092 * smoothstep(26.0, 145.0, foot);
    let nearSpreadCoeff = mix(0.016, 0.044, smoothstep(14.0, 34.0, foot));
    let spread = (0.062 * deckTop + nearSpreadCoeff * smoothstep(3.0, 42.0, foot) + farAaSpread) * (1.0 - 0.44 * rainSharp);
    let nearFirm = smoothstep(1.4, 4.5, foot) * (1.0 - smoothstep(5.5, 17.0, foot));
    let hiLo = mix(0.225, 0.195, nearFirm);
    let hiHi = mix(0.103, 0.090, nearFirm);
    let body = smoothstep(mix(-0.046, -0.014, hard) - spread, mix(hiLo, hiHi, hard) + spread, vox.r);
    let softOnset = smoothstep(0.0, 0.22, body);
    cachedRho = body * softOnset * (1.0 - smoothstep(0.88 - 0.13 * deckTop, 1.0, hCol)) * cond;
  }
  if (outerW < 1.0) {
    return mix(lcSolarMacroDensity(p, h, foot), cachedRho, outerW);
  }
  return cachedRho;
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

// Single-source-of-truth 16-feature RPNN context shared verbatim by runtime `lcRadianceFast`
// and the offline unbiased Monte Carlo Baker (`run_mc_baker_v2.mjs`) to guarantee zero
// train-inference feature drift across solar probes, orthogonal lateral probes, and cache lookups.
struct LcRpnnContext {
  f0: vec4f,
  f1: vec4f,
  f2: vec4f,
  f3: vec4f,
  tau: f32,
  firstTau: f32,
  field: LcIrradiance,
  w: vec2f,
  alt: f32,
  h: f32,
  up: vec3f,
  mu: f32,
  rainW: f32,
  sunnyBrightW: f32,
};

fn lcEvalRpnnContext(
  p: vec3f,
  rho: f32,
  hColIn: f32,
  foot: f32,
  view: vec3f,
  sun: vec3f,
  sigma: f32,
  trans: f32,
  distM: f32
) -> LcRpnnContext {
  let alt = lcHeightAt(p);
  let h = clamp((alt - lc.cloudGeom.x) / lc.cloudGeom.y, 0.0, 1.0);
  let hCol = clamp(hColIn, 0.0, 1.0);
  let up = normalize(lc.localUp.xyz + p / (lc.planet.x + lc.camForward.w));
  let mu = dot(up, sun);
  let reach = min(18400.0, lcRoofDistance(alt, mu));
  let flat = sun - up * mu;
  let axis = select(mzBasisRight(up), flat / max(length(flat), 1e-5), length(flat) > 1e-5);
  let crossAxis = cross(up, axis);
  let lengthM = min(78.0, 1.42 / sigma);

  let en = lcHorizontal(p);
  let w = lcSampleFieldWeights(en);

  var path = vec2f(0.0);
  var field: LcIrradiance;

  if (w.y > 0.0) {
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
  let inCache = w.y > 0.02;
  let needOuterSlab = w.y < 0.98;
  let cacheBlendW = smoothstep(0.02, 0.98, w.y);
  let first = min(43.0, reach);
  let camInsideDeckHero = lc.camForward.w > lc.cloudGeom.x + 25.0 && lc.camForward.w < lc.cloudGeom.x + lc.cloudGeom.y - 25.0;
  let camAboveHeroW = smoothstep(450.0, 1800.0, lc.camForward.w - (lc.cloudGeom.x + lc.cloudGeom.y));
  let ultraHeroCut = select(mix(28.0, 48.0, camAboveHeroW), 20.0, camInsideDeckHero);
  let heroCut = select(ultraHeroCut, 22.5, lcTier == 2u);
  let closeHeroBlend = select(0.0, 1.0 - smoothstep(320.0, 780.0, distM), lcTier >= 2u);
  let ultraHeroTrans = select(0.20, 0.28, camInsideDeckHero);
  let heroTransMin = select(ultraHeroTrans, mix(0.32, 0.44, closeHeroBlend), lcTier >= 2u);
  let doHeroRelief = inCache && (lcTier == 1u || lcTier == 2u) && foot < heroCut && trans > heroTransMin;
  let heroW = select(0.0, (1.0 - smoothstep(heroCut * 0.55, heroCut, foot)) * smoothstep(heroTransMin, min(0.96, heroTransMin + 0.30), trans), doHeroRelief);
  let doNearSolar = inCache && (lcTier == 1u || lcTier == 3u) && !doHeroRelief && foot < solarDetailCut && trans > solarTransMin;
  let invScale = 1.0 / max(0.5, lc.cloudGeom.z);
  let kScale = clamp(foot * lc.cloudGeom.z * (1.0 / 28.0), 1.0, 2.6);
  let dScale = min(kScale, 1.85);
  let d1 = min(reach, clamp(0.65 / sigma, 26.0, 50.0) * dScale);
  let d2 = min(reach, clamp(1.55 / sigma, 72.0, 132.0) * dScale);
  // Strictly non-degenerate orthogonal lateral + upper-back sky-crevice probe:
  // `crossAxis = cross(up, axis)` lies strictly perpendicular to the `(up, sun)` plane, keeping
  // `|dot(sideDir, sun)| <= 0.58` (>= 55 deg separation, 104.4 deg at 24 deg sun!) at ALL solar elevations.
  var sideDir = axis;
  var sideDist = 0.0;
  if (doHeroRelief) {
    sideDir = normalize(crossAxis * 0.62 + up * 0.58 - axis * 0.53);
    sideDist = clamp(0.78 * lengthM * clamp(kScale * 1.05, 1.0, 2.3), 46.0, 175.0);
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
      let shearGateSun = smoothstep(4.5, 16.0, foot);
      var rNear = r0;
      let inDeckHeroW = select(0.0, 1.0 - smoothstep(1.0, 4.5, foot), camInsideDeckHero && lc.cloudWeather.y < 0.20);
      if (rNear > 0.0005 && lc.cloudWeather.w > 0.001) {
        let midW = lc.cloudWeather.w * smoothstep(0.0005, 0.055, rNear)
                 * (1.0 - smoothstep(16.0, heroCut, foot)) * max(1.0 - smoothstep(0.68, 0.98, rNear), inDeckHeroW * 0.78);
        if (midW > 0.0) {
          let pSun = p + sun * (d1 * 0.72);
          let hSun = clamp((lcHeightAt(pSun) - lc.cloudGeom.x) / lc.cloudGeom.y, 0.0, 1.0);
          let stretchSun = mix(0.20, 0.10, smoothstep(0.14, 0.64, hSun)) * shearGateSun;
          let qSun = lcToRefPos(pSun, hSun) + flow + LC_FIELD_BIAS;
          let qSunXZ = qSun.xz - shearDir * (dot(qSun.xz, shearDir) * stretchSun) + shearDir * (hSun * 32.0 * shearGateSun);
          let qSunMid = vec3f(qSunXZ.x, qSun.y, qSunXZ.y);
          let mid = lcDetailGrain4((qSunMid.yzx + flow.yzx * 0.06) / 386.0 + vec3f(0.18, 0.27, 0.09), detailLod);
          let crownHfCalmSun = 1.0 - 0.72 * smoothstep(0.46, 0.82, hSun) * smoothstep(0.10, 0.35, rNear) * (1.0 - lc.cloudWeather.y);
          let towerSun = smoothstep(0.06, 0.46, hSun);
          let carve = mix(0.24, 0.38, towerSun) * (mid.r - 0.48)
                    + (0.115 * (mid.g - 0.52) + 0.095 * (mid.b - 0.49)) * crownHfCalmSun;
          rNear = clamp(rNear + midW * carve * 1.48, 0.0, 1.0);
        }
      }
      r0 = rNear;
      let sideDetailCut = select(mix(18.0, 30.0, camAboveHeroW), 20.0, lcTier == 2u);
      if (rSide > 0.0005 && foot < sideDetailCut && lc.cloudWeather.w > 0.001) {
        let sideW = lc.cloudWeather.w * smoothstep(0.0005, 0.055, rSide)
                  * (1.0 - smoothstep(sideDetailCut - 6.0, sideDetailCut, foot)) * max(1.0 - smoothstep(0.76, 0.99, rSide), inDeckHeroW * 0.78);
        if (sideW > 0.0) {
          let pSide = p + sideDir * sideDist;
          let hSide = clamp((lcHeightAt(pSide) - lc.cloudGeom.x) / lc.cloudGeom.y, 0.0, 1.0);
          let stretchSide = mix(0.20, 0.10, smoothstep(0.14, 0.64, hSide)) * shearGateSun;
          let qSide = lcToRefPos(pSide, hSide) + flow + LC_FIELD_BIAS;
          let qSideXZ = qSide.xz - shearDir * (dot(qSide.xz, shearDir) * stretchSide) + shearDir * (hSide * 32.0 * shearGateSun);
          let qSideMid = vec3f(qSideXZ.x, qSide.y, qSideXZ.y);
          let midS = lcDetailGrain4((qSideMid.yzx + flow.yzx * 0.06) / 386.0 + vec3f(0.18, 0.27, 0.09), detailLod);
          let crownHfCalmSide = 1.0 - 0.72 * smoothstep(0.46, 0.82, hSide) * smoothstep(0.10, 0.35, rSide) * (1.0 - lc.cloudWeather.y);
          let towerSide = smoothstep(0.06, 0.46, hSide);
          let carveS = mix(0.24, 0.36, towerSide) * (midS.r - 0.48)
                     + (0.110 * (midS.g - 0.52) + 0.090 * (midS.b - 0.49)) * crownHfCalmSide;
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
  let rainW = select(0.0, pow(clamp(lc.cloudWeather.y, 1e-5, 1.0), 0.72), lc.cloudWeather.y > 0.0);
  let sunnyBrightW = select(0.0, smoothstep(0.24, 0.65, mu) * (1.0 - rainW), lc.sunDirLux.w > 0.0);
  let albMs = lcAlbedo();

  if (w.y < 1.0) {
    let span = vec2f(1.0 - h, h) * lc.cloudGeom.y;
    let rTop = rho * 0.68;
    let rBot = mix(rho, rTop, 0.35);
    let optical = sigma * span * (vec2f(0.25 * rho) + 0.75 * vec2f(rTop, rBot));
    let open = exp(-optical);
    let capture = albMs * (1.0 - 0.5 * (open.x + open.y));
    let second = capture * beamT;
    let third = capture * second;
    field.solar = mix(vec3f(second, third, capture * third), field.solar, w.y);
    field.medium = mix(vec4f(tau, optical.x, open.x, rho), field.medium, w.y);
    field.below = mix(optical.y, field.below, w.y);
  }
  let subVoxelRho = max(0.0, rho - field.medium.a);
  if (subVoxelRho > 0.002 && beamT > 0.02) {
    let subSpanM = mix(145.0, 195.0, sunnyBrightW);
    let subCapture = albMs * (1.0 - exp(-sigma * subSpanM * subVoxelRho));
    let sub2 = subCapture * beamT;
    let sub3 = subCapture * sub2;
    field.solar = max(field.solar, vec3f(sub2, sub3, subCapture * sub3));
  }

  let cachedSolarSum = max(0.0, field.solar.x + field.solar.y + field.solar.z);
  let localSunDelta = sigma * (d1 * (r0 - rho) + 0.38 * max(0.0, d2 - d1) * (r1 - rho)) * heroW;
  let localSideDelta = sigma * sideDist * (rSide - rho) * heroW;
  let solarGradDelta = sigma * max(0.0, d2 - d1) * (r1 - r0) * heroW;
  let footOptical = max(0.0, foot * lc.cloudGeom.z * sigma * 4.0);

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
    clamp(localSunDelta * 0.45, -1.0, 1.0),
    clamp(localSideDelta * 0.85, -1.0, 1.0),
    clamp((field.medium.z + 0.65 * subVoxelRho) * 2.0 - 1.0, -1.0, 1.0),
    clamp((albMs - 0.58) * (2.0 / (0.995 - 0.58)) - 1.0, -1.0, 1.0)
  );
  let rpnnF3 = vec4f(
    clamp(hCol * 2.0 - 1.0, -1.0, 1.0),
    clamp((rho - field.medium.a) * 1.4, -1.0, 1.0),
    clamp(solarGradDelta * 1.25, -1.0, 1.0),
    clamp(log2(1.0 + footOptical) * 0.5 - 1.0, -1.0, 1.0)
  );
  return LcRpnnContext(
    rpnnF0, rpnnF1, rpnnF2, rpnnF3,
    tau, path.y, field, w, alt, h, up, mu, rainW, sunnyBrightW
  );
}
// LC_RPNN_CONTEXT_END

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
  hCol: f32,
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
  let ctx = lcEvalRpnnContext(p, rho, hCol, foot, view, sun, sigma, trans, distM);
  let alt = ctx.alt;
  let h = ctx.h;
  let up = ctx.up;
  let mu = ctx.mu;
  let w = ctx.w;
  let field = ctx.field;
  let tau = ctx.tau;
  let beamT = exp(-tau);
  let rainW = ctx.rainW;
  let sunnyBrightW = ctx.sunnyBrightW;

  let fold = (1.0 - beamT) * exp(-0.55 * tau) * (1.0 - smoothstep(0.48, 0.95, dot(view, sun)));

  // Exact altitude- and curvature-dependent transmittance & sky irradiance LUTs (tiny 2D LUTs in L1 cache).
  let isDaySun = lc.sunDirLux.w > 0.0;
  let flux = select(lc.moonColor.rgb * vec3f(0.88, 0.95, 1.12) * lc.moonDirLux.w, lc.sunColor.rgb * lc.sunDirLux.w, isDaySun);
  let camSunMu = dot(lc.localUp.xyz, sun);
  let fwdSunAlign = max(0.0, dot(-view, sun));
  let horizonTwiPathCalm = select(
    1.0,
    1.0 - smoothstep(28000.0, 64000.0, distM) * (1.0 - smoothstep(-0.025, 0.032, camSunMu)) * mix(0.94, 0.72, smoothstep(0.45, 0.90, fwdSunAlign)),
    isDaySun
  );
  let beam = lcSampleTransmittance(alt * 0.001, mu) * flux * horizonTwiPathCalm;
  let skyFlux = lcSampleSkyIrradiance(alt * 0.001, mu) * flux;

  // Curved-Earth per-parcel geometric horizon shadow & grazing twilight guard.
  let rBotKm = lc.planet.x * 0.001;
  let altKm = max(0.0, alt * 0.001);
  let parcelHoriz = -sqrt(max(0.0, altKm * (2.0 * rBotKm + altKm))) / (rBotKm + altKm);
  let parcelSunVis = smoothstep(parcelHoriz + 0.004, parcelHoriz + 0.036, mu);
  let twilightGate = smoothstep(-0.016, 0.018, camSunMu);
  let fwdSunKeep = 1.0 - smoothstep(0.35, 0.82, fwdSunAlign);
  let antiSunEarly = smoothstep(0.10, -0.35, dot(-view, sun));
  let grazeDistLo = mix(22000.0, 3200.0, antiSunEarly);
  let grazeDistHi = mix(50000.0, 12500.0, antiSunEarly);
  let distantGrazeCalm = 1.0 - 0.94 * fwdSunKeep * smoothstep(grazeDistLo, grazeDistHi, distM) * (1.0 - smoothstep(0.004, 0.048, camSunMu));
  let twiDirectKill = mix(parcelSunVis * smoothstep(-0.022, 0.004, camSunMu), 1.0, twilightGate) * distantGrazeCalm;
  let albMs = lcAlbedo();

  // 3. 1st-Order Direct Ballistic Scattering (`N = 1`, exact Beer-Lambert `exp(-tau)` + Dual-HG Mie phase):
  let distPhaseFilter = smoothstep(14000.0, 48000.0, distM);
  let pxVertM = distM * lc.rayInfo.z;
  let horizSkinBoxTau = distPhaseFilter * smoothstep(26.0, 92.0, pxVertM) * (0.75 + 0.90 * field.medium.y);
  let directBeamT = mix(beamT, exp(-(tau + horizSkinBoxTau)), distPhaseFilter);
  let dayPhaseFloor = 0.018 * sunnyBrightW;
  let basePhaseX = mix(max(phases.x, dayPhaseFloor), phases.y * 0.72 + 0.045, 0.82 * rainW);
  let effPhaseX = mix(basePhaseX, mix(basePhaseX, phases.y, 0.78), distPhaseFilter);
  let direct = effPhaseX * directBeamT * (1.0 - 0.12 * fold) * twiDirectKill;
  let lowSun = 1.0 - smoothstep(0.10, 0.44, mu);

  // 4. Pure 128-Bounce Unbiased Ratio-Tracking INT8 RPNN v2 (`16 -> 16 -> 16 -> 3`, WebGPU Core `dot4I8Packed`,
  //    shared single-source features + energy-conserving structured sky+ground escape head `0 <= eSky + eGnd <= 1`):
  let rpnnMs = lcEvalCloudRpnn(ctx.f0, ctx.f1, ctx.f2, ctx.f3);

  // Restrict stylized backlit golden-lining rim strictly to genuine low/golden-hour sun (`mu < 0.34`,
  // < 20 deg sun elevation) so daytime / 24-deg aerial cloud tops (`15_highalt`, `28_sunny`) never
  // overlay artificial rim glow across physical self-shadows.
  var goldenRim = vec3f(0.0);
  if (rimScale > 0.0001 && twilightGate > 0.001 && mu > 0.02 && mu < 0.36) {
    let rimWidth = clamp(lc.prevCloudMotion.w, 0.0, 2.0);
    let wLo = min(rimWidth, 1.0);
    let wHi = max(0.0, rimWidth - 1.0);
    let shoulderTau = mix(0.42, 0.20, wLo) * mix(1.0, 0.65, wHi);
    let goldenSun = (1.0 - smoothstep(0.14, 0.34, mu)) * smoothstep(0.022, 0.095, mu) * twilightGate;
    let sharpEdge = exp(-0.52 * tau) * (1.0 - exp(-2.9 * tau));
    let wideShoulder = exp(-shoulderTau * tau) * (1.0 - exp(-1.25 * tau));
    let farRimFilter = 1.0 - smoothstep(6000.0, 19000.0, distM);
    let wideRimFilter = 1.0 - smoothstep(11000.0, 29000.0, distM);
    let horizonKill = 1.0 - smoothstep(24000.0, 52000.0, distM);
    let rimBand = (mix(0.52, 0.72, wLo) * mix(0.14, 1.0, farRimFilter)) * sharpEdge
                + ((0.64 * rimWidth) * mix(0.32, 1.0, wideRimFilter)) * wideShoulder;
    let rimDistFade = smoothstep(120.0, 520.0, distM) * mix(0.38, 1.0, wideRimFilter) * horizonKill;
    let rimTint = mix(vec3f(1.18, 0.92, 0.62), vec3f(1.06, 1.03, 0.98), smoothstep(0.18, 0.34, mu));
    goldenRim = beam * rimTint * (goldenSun * rimDistFade * rimScale * rimBand);
  }

  let stormGlareCalm = 1.0 - 0.84 * rainW;
  let morningCalm = 1.0 - 0.03 * smoothstep(0.32, 0.56, mu) * (1.0 - smoothstep(0.66, 0.80, mu));
  let cosBack = max(0.0, dot(-view, sun));
  let crownTopViewW = select(0.0, smoothstep(0.38, 0.82, h) * smoothstep(-0.08, 0.36, dot(view, up)), lcTier >= 1u);
  let grazeSunOnly = 1.0 - smoothstep(0.06, 0.24, mu);
  let grazeSpotCalm = mix(1.0, select(0.86, 0.58, lcTier >= 2u), (1.0 - smoothstep(0.015, 0.11, mu)) * smoothstep(0.76, 0.995, cosBack) * twilightGate);
  let singleRaw = (beam * direct * morningCalm * grazeSpotCalm + goldenRim * grazeSpotCalm) * stormGlareCalm;
  let multipleRaw = beam * (rpnnMs.x * twiDirectKill * morningCalm * (1.0 - 0.64 * rainW));
  // Preserve strictly linear physical single/multiple energy ratio across all daytime/aerial views (`mu >= 0.24`):
  // apply a single shared grazing-sunrise highlight guard ONLY at low grazing sun (`mu < 0.24`, e.g. `04_cloud_top` & `20_sunrise`).
  let sunriseLowSunW = (1.0 - smoothstep(0.01, 0.08, camSunMu)) * twilightGate;
  let fwdPeakEnv = select(max(sunriseLowSunW * 0.65, crownTopViewW * 0.75 * grazeSunOnly), max(max(crownTopViewW * 1.1 * grazeSunOnly, smoothstep(1300.0, 2250.0, lc.camForward.w) * 0.95 * grazeSunOnly), sunriseLowSunW * 1.35), lcTier >= 2u);
  let fwdPeakScale = fwdPeakEnv * grazeSunOnly * smoothstep(0.42, 0.94, cosBack) * 0.000185;
  let solarRaw = singleRaw + multipleRaw;
  let solarComp = 1.0 / (1.0 + max(max(solarRaw.r, solarRaw.g), solarRaw.b) * fwdPeakScale);
  let single = singleRaw * solarComp;
  let multiple = multipleRaw * solarComp;

  // Pure RPNN upper-hemisphere sky-dome ambient escape (`rpnnMs.y`):
  let rawZenithTint = mix(
    vec3f(1.0),
    vec3f(0.84, 0.93, 1.18),
    select(0.0, lowSun * (1.0 - 0.55 * beamT), isDaySun)
  );
  let skyRaw = skyFlux * rawZenithTint * (rpnnMs.y * MZ_INV_PI * morningCalm * (1.0 - 0.16 * rainW));
  let skyStormGrey = vec3f(mzLuma(skyRaw)) * vec3f(0.95, 0.97, 1.02);
  var sky = mix(skyRaw, skyStormGrey, 0.82 * rainW);
  if (isDaySun && camSunMu < 0.022 && camSunMu > -0.095) {
    let twiDomeW = smoothstep(-0.090, -0.020, camSunMu) * (1.0 - smoothstep(-0.002, 0.022, camSunMu));
    let twiSubHoriz = smoothstep(0.006, -0.022, camSunMu);
    let skyL = mzLuma(sky);
    let lowBellyWarm = (1.0 - smoothstep(0.08, 0.42, h)) * smoothstep(0.35, 0.94, cosBack) * mix(1.0, 0.52, twiSubHoriz);
    let harmCol = mix(vec3f(0.56, 0.76, 1.22), vec3f(1.16, 0.82, 0.56), lowBellyWarm * 0.68);
    sky = mix(sky, vec3f(skyL) * harmCol, twiDomeW * 0.82);
    let twiTint = mix(vec3f(0.22, 0.44, 0.96), vec3f(0.90, 0.60, 0.38), lowBellyWarm * 0.75);
    let twiHeight = 0.50 + 0.50 * smoothstep(0.10, 0.78, h);
    sky += flux * twiTint * (0.0036 * twiDomeW * twiHeight * (0.38 + 0.62 * rpnnMs.y));
  }

  // Pure RPNN lower-hemisphere ground/ocean diffuse bounce escape (`rpnnMs.z`):
  let rawShade = mix(tau, field.medium.x, w.y);
  let covViewFactor = mix(0.18, 1.0, clamp(lc.cloudWeather.x * lc.cloudWeather.x * 1.15 + rainW, 0.0, 1.0));
  let shade = rawShade * covViewFactor;
  let groundT = exp(-shade);
  let groundTail = lcBoundaryTail(vec2f(shade), vec2f(groundT)).x;
  let bounceNightScale = select(0.35, 1.0, isDaySun);
  let groundAir = exp(-lcAtmExtinction(lcAtmDensity(alt * 0.0005)) * (alt * 0.001));
  let groundFlux = (skyFlux * 0.92 + beam * (max(mu, 0.0) * (groundT + groundTail) * 0.90)) * mix(vec3f(1.0), groundAir, 0.65);
  let effGroundAlbedo = max(lc.groundAlbedo.rgb, vec3f(0.115, 0.140, 0.172) * sunnyBrightW);
  let bounce = effGroundAlbedo * groundFlux * (rpnnMs.z * lc.moonColor.w * MZ_INV_PI * bounceNightScale * (1.0 - 0.42 * rainW));

  // Heavy rainstorm underside scud contrast (active strictly when `rainW > 0.05`, zero effect on fair/sunny/sunset clouds):
  var stormScudWave = 1.0;
  let bellyFootMax = select(23.0, 44.0, lcTier >= 2u);
  let bellyTransMin = select(0.28, 0.06, lcTier >= 2u);
  if (rainW > 0.05 && trans > bellyTransMin && foot < bellyFootMax && lcTier <= 2u) {
    let upLookW = smoothstep(0.08, 0.46, -dot(view, lc.localUp.xyz));
    let bellyHeightW = 1.0 - smoothstep(0.26, 0.72, h);
    let bFade = (1.0 - smoothstep(bellyFootMax - 14.0, bellyFootMax, foot)) * clamp(upLookW * bellyHeightW * rainW * 1.10, 0.0, 1.0);
    if (bFade > 0.04) {
      let qBelly = lcToRefPos(p, h) + lc.cloudFlow.xyz + LC_FIELD_BIAS;
      let bLod = clamp(log2(max(1.0, foot * (128.0 / 390.0))), 0.0, 3.5);
      let bCoarse = lcCloudGrain4(vec3f(qBelly.x, qBelly.y * 0.56, qBelly.z) / 390.0 + vec3f(0.17, 0.31, 0.53), bLod);
      let bFine = lcCloudGrain4(vec3f(qBelly.z, qBelly.y * 0.63, -qBelly.x) / 132.6 + vec3f(0.61, 0.13, 0.29), clamp(bLod + 0.5, 0.0, 3.5));
      let scudMicro = (bFine.a - 0.49) * 0.34 - abs(bFine.b - 0.50) * 0.36 + (bFine.g - 0.50) * 0.22;
      let scudCurve = smoothstep(0.20, 0.74, bCoarse.r * 0.34 + bFine.r * 0.38 + bCoarse.b * 0.28 + scudMicro);
      stormScudWave = mix(1.0, mix(0.18, 3.45, scudCurve), clamp(rainW * 1.65, 0.0, 1.0) * bFade);
    }
  }
  let stormDepthW = 1.0 - 0.14 * smoothstep(0.62, 0.98, h);
  let stormRelief = mix(1.18, 0.42, smoothstep(0.14, 0.78, rho)) * stormScudWave;
  let stormWaveContrast = mix(1.0, stormRelief, rainW * (1.0 - 0.30 * smoothstep(0.65, 0.96, h)));
  let camInsideDeck = select(0.0, 1.0, lc.camForward.w >= lc.cloudGeom.x - 80.0 && lc.camForward.w <= lc.cloudGeom.x + lc.cloudGeom.y + 100.0);
  let inStormInteriorDamp = mix(
    1.0,
    0.16,
    clamp(rainW * 1.45, 0.0, 1.0) * camInsideDeck * (1.0 - smoothstep(450.0, 3200.0, distM))
  );
  let rainDark = (1.0 - 0.52 * rainW * stormDepthW * mix(0.68, 1.0, smoothstep(0.35, 0.85, lc.cloudWeather.x))) * stormWaveContrast * inStormInteriorDamp;
  let stormColor = (single + multiple + sky + bounce) * (albMs * rainDark);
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

