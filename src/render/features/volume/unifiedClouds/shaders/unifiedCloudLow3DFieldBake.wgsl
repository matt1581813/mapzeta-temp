@group(1) @binding(0) var<uniform> lc: Low3DParams;
@group(1) @binding(1) var ucLow3dEnvTex: texture_2d_array<f32>;
@group(1) @binding(2) var<storage, read> ucLow3dPlumeCounts: array<u32>;
@group(1) @binding(3) var<storage, read> ucLow3dPlumes: array<Low3DPlume>;
@group(1) @binding(4) var ucLow3dFieldOut: texture_storage_3d<rgba8unorm, write>;

fn lcLobe(p: vec3f, offset: vec2f, z: f32, width: f32, height: f32, amp: f32) -> vec4f {
  return lcThermalKernel(p, vec3f(offset, z), 1.0 / vec3f(width, width, height), amp);
}

fn lcWarp(p: vec3f) -> vec3f {
  let a = p / 1550.0;
  let b = p / 580.0;
  let c = p / 250.0;
  let curlLarge = vec3f(lcGrad3(a), lcGrad3(a.yzx + 9.1), lcGrad3(a.zxy - 7.4));
  let curlMid = vec3f(lcGrad3(b + 2.3), lcGrad3(b.zxy - 3.7), lcGrad3(b.yzx + 4.5));
  let curlFine = vec3f(lcGrad3(c - 4.2), lcGrad3(c.yzx + 6.1), lcGrad3(c.zxy - 1.9));
  return vec3f(1.0, 1.0, 0.58) * (310.0 * curlLarge + 130.0 * curlMid + 46.0 * curlFine);
}

// High-contrast C1 multi-scale convective billow field baked directly into macro Q(p):
// Carves asymmetric 200-900 m cumulus turrets & sunlit valleys so cloud ridges never look like smooth uniform arches!
fn lcMacroBillowVal(p: vec3f) -> f32 {
  let g0 = lcGrad3(p / 920.0);
  let g1 = lcGrad3(p / 420.0 + vec3f(4.7, -3.1, 2.9));
  let g2 = lcGrad3(p / 195.0 + vec3f(-6.3, 5.2, -1.8));
  // Full-contrast smooth convex domes (mean ~ 0, std ~ 0.55) with ZERO sharp V-creases!
  let b0 = ((1.0 - sqrt(g0 * g0 + 0.05)) - 0.53) * 2.5;
  let b1 = ((1.0 - sqrt(g1 * g1 + 0.05)) - 0.53) * 2.5;
  let b2 = ((1.0 - sqrt(g2 * g2 + 0.05)) - 0.53) * 2.5;
  return 0.48 * b0 + 0.34 * b1 + 0.18 * b2;
}

fn lcMacroBillow(p: vec3f) -> vec4f {
  let val = lcMacroBillowVal(p);
  let eps = 44.0;
  let vx = lcMacroBillowVal(p + vec3f(eps, 0.0, 0.0));
  let vy = lcMacroBillowVal(p + vec3f(0.0, eps, 0.0));
  let vz = lcMacroBillowVal(p + vec3f(0.0, 0.0, eps));
  return vec4f(val, (vec3f(vx, vy, vz) - vec3f(val)) / eps);
}

// Continuous dual-mode 3D volumetric macro baker for `fluid` (`macroId == 1u`, rebuilt per Carbon audit):
//   - Stratiform / Closed-cell mode: smooth marine Stratocumulus convex pillows & continuous StratusOvercast
//   - Convective Thermal-Tower mode: flat LCL pedestal + mid-level entrainment pinch + upper buoyant cap overhang
//     + quadratic h^2 wind shear + exact C1-matched derivative at hfRaw = 1.0 + non-zero halo sigmaCap (P0-4)!
fn lcBakeFluidField(lvl: u32, ij: vec2i, dst: vec3i, env: vec4f, am: vec3f, h: f32, band: f32) {
  let cov = env.x;
  let lclM = env.y;
  let topM = env.z;
  let tower = env.w;
  let spread = lc.meteoA.z;
  let stratW = smoothstep(0.56, 0.86, spread);
  // Continuous baseline sigma written even in the halo so trilinear interpolation NEVER clips protruding domes (Carbon P0-4).
  let defaultSigma = clamp(lc.optics.x * 0.72, 0.004, 0.030);

  // Load 4 logical-clamped cardinal neighbours in EnvTex to prevent toroidal edge wrap, guard steep-wall halo early-exit,
  // and normalize vertical pseudo-distance by 2D Euclidean topM slope so sidewall |grad d| <= 1 (Carbon R2 Blocker #1).
  let lvlI = i32(lvl);
  let ixP = min(ij.x + 1, 255);
  let ixM = max(ij.x - 1, 0);
  let iyP = min(ij.y + 1, 255);
  let iyM = max(ij.y - 1, 0);
  let envXp = textureLoad(ucLow3dEnvTex, lcRing(lvl, vec2i(ixP, ij.y)), lvlI, 0);
  let envXm = textureLoad(ucLow3dEnvTex, lcRing(lvl, vec2i(ixM, ij.y)), lvlI, 0);
  let envYp = textureLoad(ucLow3dEnvTex, lcRing(lvl, vec2i(ij.x, iyP)), lvlI, 0);
  let envYm = textureLoad(ucLow3dEnvTex, lcRing(lvl, vec2i(ij.x, iyM)), lvlI, 0);
  let reachCov = max(cov, max(max(envXp.x, envXm.x), max(envYp.x, envYm.x)));
  let reachTop = max(topM, max(max(envXp.z, envXm.z), max(envYp.z, envYm.z)));
  let reachLcl = min(lclM, min(min(envXp.y, envXm.y), min(envYp.y, envYm.y)));

  if (reachCov <= 0.012 || lc.anchorUp.w <= 0.0 || h < reachLcl - 220.0 || h > reachTop + 320.0) {
    let outsideD = select(reachTop - h, h - reachLcl, h < 0.5 * (reachLcl + reachTop));
    let dOut = clamp(min(-162.0, outsideD), -band, band);
    let inCloudSlab = h >= reachLcl - 220.0 && h <= max(reachTop, lclM + lc.meteoA.y) + 260.0;
    let sigOut = select(0.0, defaultSigma, lc.anchorUp.w > 0.0 && (inCloudSlab || dOut > -185.0));
    textureStore(ucLow3dFieldOut, dst, vec4f(lcEncodeSignedD(dOut, band), lcEncodeSigma(sigOut), 0.0, 0.0));
    return;
  }

  let voxelXY = lcLevelGeom(lvl).y;
  if (cov <= 0.012) {
    // 1-voxel outer skirt column directly touching a cloud wall:
    // write true Euclidean outside distance (<= -45 m -> zero ghost blobs at cov==0) with continuous defaultSigma!
    let horizOut = voxelXY * mix(0.95, 0.40, clamp(reachCov, 0.0, 1.0));
    let vertOut = max(0.0, max(reachLcl - h, h - reachTop));
    let dOut = clamp(-max(45.0, length(vec2f(horizOut, vertOut))), -band, -24.0);
    textureStore(ucLow3dFieldOut, dst, vec4f(lcEncodeSignedD(dOut, band), lcEncodeSigma(defaultSigma), 0.0, 0.0));
    return;
  }

  let depthM = max(180.0, topM - lclM);
  let hfRaw = (h - lclM) / depthM;
  let hf = clamp(hfRaw, 0.0, 1.0);
  let wind = lc.windShear.xy;

  // Quadratic h^2 wind-shear lean (AllWeatherJS #2 + Carbon Pit B):
  // Zero slope at LCL keeps cloud bases rock-solid while towering upper crowns lean & overhang dynamically downwind!
  let shearXY = wind * (lc.windShear.z * hf * hf * depthM * (0.75 + 0.85 * tower * (1.0 - stratW)));
  let pBase = vec3f(am.xy - shearXY, h);
  let warpGate = smoothstep(0.06, 0.42, hf);
  let scaleRegime = clamp(lc.meteoA.y, 350.0, 3400.0);
  let warpScale = mix(1100.0, 2400.0, smoothstep(450.0, 2600.0, scaleRegime));
  let warpAmp = mix(115.0, 290.0, smoothstep(450.0, 2600.0, scaleRegime)) * mix(1.0, 0.52, stratW);
  let w3 = vec3f(
    lcGrad3(pBase / warpScale),
    lcGrad3(pBase / warpScale + vec3f(7.3, -4.1, 2.9)),
    lcGrad3(pBase / warpScale + vec3f(-5.8, 6.2, -3.7))
  ) * (warpAmp * warpGate);
  let p3 = pBase + vec3f(w3.x, w3.y, w3.z * 0.55);

  // Regime-scaled continuous 3D Perlin-Worley continuum (tight 600-1800 m convective domes, broader stratiform swells!)
  let scale0 = mix(
    mix(640.0, 1850.0, smoothstep(420.0, 2800.0, scaleRegime)),
    1550.0,
    stratW
  );
  let w0 = lcDomeWorley3(p3 / scale0, lc.bakeMeta.z ^ 0x3111u);
  let w1 = lcDomeWorley3(p3 / (scale0 * 0.48) + vec3f(3.7, -2.9, 5.1), lc.bakeMeta.z ^ 0x7333u);
  let pPerlin = clamp(
    0.50 + 0.56 * (
      0.62 * lcGrad3(p3 / (scale0 * 0.85)) +
      0.38 * lcGrad3(p3 / (scale0 * 0.44) + vec3f(-4.2, 3.1, -1.7))
    ),
    0.0, 1.0
  );
  let worley = w0 * 0.62 + w1 * 0.38;
  let lowBound = (1.0 - worley) * 0.64;
  let perlinWorley = clamp((pPerlin - lowBound) / max(0.08, 1.0 - lowBound), 0.0, 1.0);
  let shape3d = clamp(mix(perlinWorley, worley, 0.46), 0.0, 1.0);

  // Dual-mode vertical buoyancy profile (broad rounded cauliflower crowns — ZERO pointy meringue cones!):
  //   - Stratiform: flat LCL deck + smooth rounded marine cloud swells
  //   - Convective tower: solid LCL pedestal + subtle mid-level entrainment pinch (hf ~ 0.34)
  //     + full-bodied upper buoyant crown expansion (hf ~ 0.64) + broad rounded dome cap (topStart = 0.48)!
  let baseRamp = smoothstep(0.0, mix(0.11, 0.07, stratW), hf);
  let topStart = mix(0.36, 0.54, stratW);
  let invTopSpan = 1.0 / max(0.24, 1.0 - topStart);
  let uTop = clamp((hf - topStart) * invTopSpan, 0.0, 1.0);
  let topCurve = 1.0 - uTop * uTop;
  // Gate tower overhangs strictly to deep Congestus (> 1350 m) and 3D buoyancy clefts/cores to avoid 360-deg lathe necks!
  let towerMode = (1.0 - stratW) * smoothstep(0.28, 0.76, tower) * smoothstep(1350.0, 2100.0, depthM);
  let zPinch = (hf - 0.34) / 0.13;
  let zCap = (hf - 0.64) / 0.16;
  let entPinch = -0.11 * towerMode * (1.0 - shape3d) * exp(-zPinch * zPinch);
  let capBulge = 0.20 * towerMode * smoothstep(0.35, 0.85, shape3d) * exp(-zCap * zCap) * smoothstep(0.96, 0.74, hf);
  let vertEnv = clamp(baseRamp * topCurve + entPinch + capBulge, 0.0, 1.08);

  let loRemap = (1.0 - clamp(vertEnv, 0.0, 1.0)) * mix(0.50, 0.44, stratW);
  let covDrive = clamp((cov - loRemap) / max(0.08, 1.02 - loRemap), 0.0, 1.0);
  let dimProf = clamp(covDrive * vertEnv, 0.0, mix(0.94, 0.96, stratW));

  // Balanced 3D macro cumulus carving (carves broad rounded domes & sunlit valleys cleanly!)
  let erodeStr = mix(0.58, 0.36, stratW) * mix(0.54, 1.02, smoothstep(0.06, 0.54, hf));
  // Exact C1-matched slope above hfRaw = 1.0 eliminates 2nd-derivative Z-slice contour kink at cloud tops (Carbon P0-2)!
  let topSlope = 2.0 * invTopSpan * max(0.35, covDrive);
  let overPen = max(0.0, hfRaw - 1.0) * topSlope + max(0.0, -hfRaw) * 2.4;
  let signedPot = dimProf - (1.0 - shape3d) * erodeStr - overPen;

  let spanXY = vec2f(f32(max(1, ixP - ixM)), f32(max(1, iyP - iyM))) * voxelXY;
  let gTop = vec2f(envXp.z - envXm.z, envYp.z - envYm.z) / spanXY;
  let euclidSlope = sqrt(1.0 + 0.85 * dot(gTop, gTop));
  let metricScale = clamp(depthM * 0.52, 200.0, 760.0);
  let baseUndul = 20.0 * lcGrad2(am.xy / 1250.0 + vec2f(-2.1, 4.3));
  // V3' Dynamic LCL Cloud-Belly Physics:
  //   - Strong buoyant updraft cores (`tower * shape3d > 0.36`) lift LCL by +28 m (dark concave intake belly)
  //   - Cool moist perimeter outflow bands droop by -35 m into ragged Pannus skirts (safely inside lcWinLo = lcl - 300 m!)
  let convBaseW = (1.0 - stratW) * smoothstep(480.0, 1450.0, depthM);
  let intakeLift = 28.0 * convBaseW * smoothstep(0.36, 0.78, tower * shape3d);
  let skirtBand = smoothstep(0.05, 0.30, cov) * (1.0 - smoothstep(0.34, 0.74, cov));
  let pannusNoise = smoothstep(0.24, 0.78, 0.50 + 0.65 * lcGrad2(am.xy / 480.0 + vec2f(5.1, -3.4)));
  let pannusDrop = -35.0 * convBaseW * skirtBand * pannusNoise;
  let dVol = clamp((signedPot * metricScale) / euclidSlope, -band, band);
  let dBase = h - (lclM + baseUndul + intakeLift + pannusDrop);
  let dFinal = lcSmin(dVol, dBase, mix(26.0, 42.0, convBaseW * skirtBand));

  let sigmaCap = clamp(
    lc.optics.x * mix(0.76, 1.08, tower) * (0.46 + 0.54 * smoothstep(0.0, 0.48, hf)),
    0.004, 0.030
  );
  let billowW = mix(0.82, 0.34, stratW) * smoothstep(0.05, 0.50, hf);
  textureStore(ucLow3dFieldOut, dst, vec4f(lcEncodeSignedD(dFinal, band), lcEncodeSigma(sigmaCap), hf, billowW));
}

@compute @workgroup_size(4, 4, 4)
fn ucLow3dFieldBakeMain(@builtin(global_invocation_id) id: vec3u) {
  let lvl = lc.bakeCtrl.x;
  let zr = lcLevelCell(lvl).zw;
  if (id.y >= lc.bakeCtrl.z || id.z >= u32(zr.y)) { return; }
  let ij = id.xy + vec2u(0u, lc.bakeCtrl.y);
  let dst = vec3i(lcRing(lvl, vec2i(ij)), zr.x + i32(id.z));
  let env = textureLoad(ucLow3dEnvTex, dst.xy, i32(lvl), 0);
  let xy = lcGridXY(lvl, vec2i(ij));
  let h = lcWinLo() + f32(id.z) / f32(zr.y - 1) * lcWinSpan();
  let band = lcBand(lvl);
  let am = vec3f(xy + lc.airmassShift.xy, h);
  if (lcMacroModel() == 1u) {
    lcBakeFluidField(lvl, vec2i(ij), dst, env, am, h, band);
    return;
  }
  let tileIdx = lvl * 1024u + (ij.y >> 3u) * 32u + (ij.x >> 3u);
  let count = ucLow3dPlumeCounts[tileIdx];
  var wet = vec4f(0.0);
  var props = vec3f(0.0);
  var effLclM = env.y;
  var strongest = 0.0;
  var warp = vec3f(0.0);
  // Apply smooth organic domain warp everywhere above the base (for BOTH plumes and continuous cloud banks!).
  if (h > env.y - 80.0 && (count > 0u || lc.meteoA.w > 0.001)) {
    warp = lcWarp(am) * smoothstep(-40.0, 220.0, h - env.y);
  }
  let wind = lc.windShear.xy;
  let side = vec2f(-wind.y, wind.x);
  for (var k = 0u; k < count; k++) {
    let plume = ucLow3dPlumes[tileIdx * 16u + k];
    let r = plume.baseRadius.w;
    let height = plume.heightLidShear.x;
    let base = plume.baseRadius.z;
    let dz = h - base;
    let delta = xy - plume.baseRadius.xy;
    let drift = plume.heightLidShear.zw * height;
    if (dz < -0.25 * height || dz > 1.32 * height || length(delta) > 1.42 * r + length(drift)) {
      continue;
    }
    let a = lcHash4u(plume.seed, 2u);
    let b = lcHash4u(plume.seed, 3u);
    let ragged = (plume.metaPack & 65536u) != 0u;
    var floorM = base;
    if (ragged) {
      floorM += 52.0 * lcGrad3(am / 300.0);
    }
    // Keep domain warp strictly smaller than lobe radius on small plumes so lobes NEVER tear apart into floating blobs!
    let p = vec3f(delta, h - floorM) + warp * min(0.85, r / 780.0);
    let spread = f32((plume.metaPack >> 8u) & 255u) / 255.0 *
      smoothstep(0.65, 1.0, height / max(100.0, plume.heightLidShear.y - base));
    let clsId = plume.metaPack & 255u;

    // Continuous physical thermal-plume morphology (ZERO detached floating balls, TRUE small/medium/large differentiation!):
    //   - towerW = 0 (shallow Humilis <= 550 m): broad low single-deck pillows on LCL, NO gumdrop double crown!
    //   - towerW = 1, deepW = 0 (Mediocris 850-1450 m): wide grounded deck + 2 staggered asymmetric rolling upper heads!
    //   - deepW = 1 (Congestus 2100-3500 m): heavy stepped pedestal + multi-tiered climbing convective tower complex + flanking line!
    let towerW = smoothstep(480.0, 1100.0, height);
    let deepW = smoothstep(1450.0, 2350.0, height);
    let baseHCap = max(195.0, height * mix(0.68, 0.42, deepW));
    var w = vec4f(0.0);

    // 1) Broad grounded LCL pedestal (3 overlapping base lobes solidly anchored on condensation level)
    for (var sIdx = 0u; sIdx < 3u; sIdx++) {
      let hs = lcHash4u(plume.seed, 10u + sIdx);
      let sAng = 6.2831853 * (a.x + (f32(sIdx) + 0.30 * hs.x) / 3.0);
      let sOff = vec2f(cos(sAng), sin(sAng)) * (r * (0.30 + 0.24 * hs.y));
      let sRad = r * (0.58 + 0.22 * hs.z + 0.16 * spread);
      let sVert = min(baseHCap, max(155.0, height * mix(0.56, 0.30, deepW) * (0.86 + 0.28 * hs.w)));
      let sZ = 0.26 * sVert + 0.08 * height * hs.x;
      w += lcLobe(p, sOff + drift * (sZ / max(100.0, height)), sZ, sRad, sVert, 1.55);
    }

    // 2) Core body / lower-mid convective trunk (broad asymmetric main mass)
    let mainRad = r * (0.56 + 0.18 * a.y + 0.10 * spread);
    let mainVert = min(height * mix(0.68, 0.44, deepW), max(175.0, height * (0.46 + 0.10 * a.z)));
    let mainZ = clamp(mix(0.42, 0.38, deepW) * height, 0.26 * mainVert, height - 0.32 * mainVert);
    let mainOff = drift * (mainZ / max(100.0, height)) + side * (r * (a.w - 0.5) * 0.26);
    w += lcLobe(p, mainOff, mainZ, mainRad, mainVert, 1.85);

    // 3) Asymmetric multi-generation upper thermal heads (active only on Mediocris / Congestus: towerW > 0!)
    if (towerW > 0.02) {
      let crownAxis = normalize(wind * (0.45 + 0.40 * b.x) + side * (b.z - 0.5) * 1.1);
      // Primary active rising thermal head
      let c1Z = clamp(mix(0.68, 0.72, deepW) * height, mainZ + 0.12 * height, height - 0.22 * height);
      let c1Rad = r * (0.36 + 0.14 * b.x) * mix(1.0, 0.88, deepW);
      let c1Vert = max(160.0, height * (0.34 + 0.10 * b.y) * mix(0.90, 0.82, deepW));
      let c1Off = drift * (c1Z / max(100.0, height)) + crownAxis * (r * 0.18);
      w += lcLobe(p, c1Off, c1Z, c1Rad, c1Vert, 1.72 * towerW);

      // Secondary staggered companion thermal head (breaks symmetric single-gumdrop dome into alpine cloud ridge!)
      let c2Z = clamp(mix(0.56, 0.62, deepW) * height, mainZ + 0.08 * height, c1Z - 0.04 * height);
      let c2Rad = r * (0.34 + 0.14 * b.w);
      let c2Vert = max(145.0, height * (0.28 + 0.10 * a.z));
      let c2Off = drift * (c2Z / max(100.0, height)) - crownAxis * (r * (0.24 + 0.12 * b.y));
      w += lcLobe(p, c2Off, c2Z, c2Rad, c2Vert, 1.58 * towerW);

      // Deep Congestus upper broad terraced dome (wide enough to stay grounded — NEVER a skinny thumb or pinched neck!)
      if (deepW > 0.05) {
        let topZ = clamp(0.80 * height, c1Z + 0.07 * height, height - 0.18 * height);
        let topRad = r * (0.34 + 0.12 * b.y);
        let topVert = max(175.0, height * (0.28 + 0.08 * a.y));
        let topOff = drift * (topZ / max(100.0, height)) + crownAxis * (r * 0.10) + side * (r * (a.z - 0.5) * 0.14);
        w += lcLobe(p, topOff, topZ, topRad, topVert, 1.65 * deepW);
      }
    }

    // 4) Grounded stepped flanking-line shoulders (tight radialFrac <= 0.52 anchored directly into the body -> 0 floating balls!)
    let nShoulders = select(2u, 4u, clsId != 0u);
    for (var j = 0u; j < nShoulders; j++) {
      let t = lcHash4u(plume.seed, 4u + j);
      let ang = 6.2831853 * (t.y + f32(j) / f32(nShoulders));
      let dir2 = vec2f(cos(ang), sin(ang));
      let zt = mix(0.24, mix(0.46, 0.66, towerW), (f32(j) + 0.20 + 0.55 * t.x) / f32(nShoulders));
      // Monotonically inward-tapering radial bound guarantees every shoulder overlaps the main core solidly!
      let radialFrac = mix(0.52, 0.20, zt) * (0.68 + 0.32 * t.z);
      let center = drift * zt + dir2 * (r * radialFrac);
      let tRad = r * (0.30 + 0.18 * t.w) * mix(1.06, 0.68, zt);
      let tVert = min(height * 0.38, max(135.0, height * (0.24 + 0.12 * t.x)));
      w += lcLobe(p, center, zt * height, tRad, tVert, 1.48);
    }
    if (w.x <= 0.0) { continue; }
    wet += w;
    let hf = clamp((h - floorM) / height, 0.0, 1.0);
    props += w.x * vec3f(plume.extScale, hf, plume.billowBias * smoothstep(0.05, 0.55, hf));
    if (w.x > strongest) {
      strongest = w.x;
      effLclM = floorM;
    }
  }

  // Continuous mesoscale cloud-bank foundation (`Q_bank`):
  // In 'physical' mode, `slabWeight` is 0 for Humilis & ~0.02-0.06 for Mediocris/Congestus (pure convective clusters!),
  // and active only for Stratocumulus/Overcast; in 'cinematic' mode, provides lush sweeping connected cloud decks.
  let depth = max(240.0, env.z - env.y);
  let am2 = am.xy + warp.xy * 0.85;
  let bankWave =
    0.52 * lcGrad2(am2 / 5800.0 + vec2f(1.9, -2.7)) +
    0.30 * lcGrad2(am2 / 2200.0 + vec2f(-4.1, 3.3)) +
    0.18 * lcGrad2(am2 / 920.0 + vec2f(6.2, 1.4));
  let dryBreak = 1.0 - smoothstep(0.20, 0.56, env.w);
  let moistThresh = mix(0.82, 0.18, clamp(lc.anchorUp.w, 0.0, 1.0));
  let moistMask = smoothstep(moistThresh, moistThresh + 0.28, env.x + 0.24 * bankWave) * dryBreak;
  let swell01 = clamp(0.50 + 0.60 * bankWave, 0.0, 1.0);
  let bankThick = clamp(depth * mix(0.36, 0.66, lc.meteoA.z), 250.0, 820.0) * (0.48 + 0.66 * swell01);
  // Scaled cleanly above the 0.288 condensation threshold so 'cinematic' visibly weaves sweeping cloud-bank decks
  // while 'physical' (slabWeight = 0 for convective cumulus) keeps 100% pure multi-thermal clusters!
  let bankAmp = lc.meteoA.w * moistMask * mix(1.15, 2.05, swell01);
  var slab = vec4f(0.0);
  if (bankAmp > 0.001) {
    slab = lcLobe(
      vec3f(0.0, 0.0, h),
      vec2f(0.0),
      env.y + 0.34 * bankThick,
      1.0,
      0.66 * bankThick,
      bankAmp
    );
  }
  let weight = wet.x + slab.x;
  if (weight == 0.0 || lc.anchorUp.w <= 0.0) {
    textureStore(ucLow3dFieldOut, dst, vec4f(lcEncodeSignedD(min(-162.0, h - env.y), band), 0, 0, 0));
    return;
  }
  let bankHf = clamp((h - env.y) / max(120.0, bankThick), 0.0, 1.0);
  let bankBillow = mix(0.72, 0.38, lc.meteoA.z) * smoothstep(0.05, 0.55, bankHf);
  props = (props + slab.x * vec3f(mix(0.76, 0.96, swell01), bankHf, bankBillow)) / weight;
  if (slab.x > strongest) { effLclM = env.y; }
  // Subtle organic LCL base undulation (+/-32 m): stays level across the horizon while giving undersides natural depth.
  let baseUndul = 22.0 * lcGrad2(am.xy / 1250.0 + vec2f(-2.1, 4.3)) + 12.0 * lcGrad2(am.xy / 440.0 + vec2f(3.7, -1.9));
  let localBaseM = effLclM + baseUndul;
  let totalWet = wet.x + slab.x * 1.10;
  let clear = exp(-totalWet);
  let billowGate = smoothstep(24.0, 180.0, h - localBaseM) * smoothstep(0.05, 0.34, totalWet);
  let billow3 = lcMacroBillow(am + warp * 0.45);
  // Keep macro coarse surface clean & organic (never pinching off detached spheres in midair!).
  let billowAmp = mix(0.22, 0.34, smoothstep(0.18, 0.72, props.y)) * billowGate;
  let q = 1.0 - clear - 0.25 + billowAmp * billow3.x;
  let gradQ = clear * (wet.yzw + slab.yzw * 1.10) + billowAmp * billow3.yzw;
  let dPlume = clamp(q / max(length(gradQ), 1.0 / 320.0), -band, band);
  // Keep the LCL cut linear in metres through the interpolation footprint.
  let dFinal = min(dPlume, h - localBaseM);
  let sigmaCap = clamp(lc.optics.x * props.x * (0.46 + 0.54 * smoothstep(0.0, 0.50, props.y)), 0.004, 0.030);
  textureStore(ucLow3dFieldOut, dst, vec4f(lcEncodeSignedD(dFinal, band), lcEncodeSigma(sigmaCap), props.yz));
}
