// Unified Cloud v2 Ray Marcher (<= 6 static pipeline variants, 9 core sampled textures / 10 with scene depth):
//   - Shell-aligned Gnomonic 0..19,968 m Near/Far 3D signed metric macro field
//   - Exact Gnomonic brick-plane DDA conservative empty-space skipping (strictly 0 false skips)
//   - Lateral-pixel-footprint-only Mip 0 cauliflower carving from single-slot 64^3 Detail + div-free Curl
//   - Non-overlapping 2/3-tap near-field shadow + multiplicative T-space Far->Near light cache handoff
//   - Reverse-Z opaque depth hard truncation + 4-step horizon tail
// Requires: scatteringUtils.wgsl, atmosphereSourceIntegral.wgsl, unifiedCloudCommon.wgsl,
//           unifiedCloudV2Common.wgsl, and unifiedCloudV2MarchDepthStub.wgsl or unifiedCloudV2MarchSceneDepth.wgsl.

override UC_V2_LOW_TIER: bool = false;
override UC_V2_ENABLE_LUNAR: bool = false;

// Group 1: Cloud v2 core sampled textures (EXACTLY 8) + 2 read-only storage buffers + 1 UBO.
@group(1) @binding(0) var<uniform> ucV2: UcV2Params;
@group(1) @binding(1) var<storage, read> ucV2Bricks: array<vec2u>;
@group(1) @binding(2) var<storage, read> ucV2StbnBuf: array<u32>;
@group(1) @binding(3) var ucV2NearMacroTex: texture_3d<f32>;
@group(1) @binding(4) var ucV2FarMacroTex: texture_3d<f32>;
@group(1) @binding(5) var ucV2ColumnTex: texture_2d<f32>;
@group(1) @binding(6) var ucV2NearLightTex: texture_3d<f32>;
@group(1) @binding(7) var ucV2FarLightTex: texture_3d<f32>;
@group(1) @binding(8) var ucV2DetailCurlTex: texture_3d<f32>;
@group(1) @binding(9) var ucV2TransmittanceTex: texture_2d<f32>;
@group(1) @binding(10) var ucV2AtmoSmallLutArray: texture_2d_array<f32>;

// Group 2: Aerial perspective LUT (slot 9) + optional Reverse-Z scene depth (slot 10 when scene-integrated).
@group(2) @binding(0) var ucV2AerialTex: texture_3d<f32>;

struct UcV2MarchOut {
  @location(0) color: vec4f,
  @location(1) front: f32,
};

fn ucV2Stbn(pixel: vec2i, sliceIdx: i32) -> f32 {
  let x = u32(pixel.x & 127);
  let y = u32(pixel.y & 127);
  let z = u32(sliceIdx & 63);
  let byteIdx = (z << 14u) | (y << 7u) | x;
  let word = ucV2StbnBuf[byteIdx >> 2u];
  let shift = (byteIdx & 3u) << 3u;
  return f32((word >> shift) & 255u) * (1.0 / 255.0);
}

fn ucV2AtmTopDistKm(hKm: f32, mu: f32) -> f32 {
  let rBot = uc.planet.x * 0.001;
  let rTop = uc.planet.y * 0.001;
  let r = rBot + hKm;
  let diff = rTop - r;
  return max(0.0, sqrt(max(0.0, r * r * mu * mu + diff * (rTop + r))) - r * mu);
}

fn ucV2SampleTransmittance(hKm: f32, mu: f32) -> vec3f {
  let rBot = uc.planet.x * 0.001;
  let rTop = uc.planet.y * 0.001;
  let h = max(0.0, hKm);
  let r = rBot + h;
  let horizon = -sqrt(max(0.0, h * (2.0 * rBot + h))) / r;
  let limbVis = smoothstep(horizon - 0.0038, horizon + 0.0055, mu);
  if (limbVis <= 0.0) {
    return vec3f(0.0);
  }
  let muSafe = max(mu, horizon + 0.0004);
  let bigH = sqrt((rTop - rBot) * (rTop + rBot));
  let rho = sqrt(max(0.0, h * (2.0 * rBot + h)));
  let d = ucV2AtmTopDistKm(h, muSafe);
  let dMin = rTop - r;
  let uv = vec2f((d - dMin) / max(rho + bigH - dMin, 1e-6), rho / bigH);
  let dims = vec2f(textureDimensions(ucV2TransmittanceTex));
  return textureSampleLevel(ucV2TransmittanceTex, ucClampLinear, mzHalfTexelUv2(uv, dims), 0.0).rgb * limbVis;
}

fn ucV2SampleSkyIrradiance(hKm: f32, mu: f32) -> vec3f {
  let spanKm = (uc.planet.y - uc.planet.x) * 0.001;
  let uv = vec2f(mu * 0.5 + 0.5, sqrt(max(0.0, hKm / max(1e-4, spanKm))));
  let dims = vec2f(textureDimensions(ucV2AtmoSmallLutArray));
  let insetUv = vec2f(
    (0.5 + clamp(uv.x, 0.0, 1.0) * (dims.x - 1.0)) / dims.x,
    (0.5 + clamp(uv.y, 0.0, 1.0) * 15.0) / dims.y
  );
  return textureSampleLevel(ucV2AtmoSmallLutArray, ucClampLinear, insetUv, 1i, 0.0).rgb;
}

fn ucV2SampleAerialPerspective(screenUv: vec2f, distMetres: f32) -> vec4f {
  let distKm = max(0.0, distMetres * 0.001);
  if (distKm <= 1e-4) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let maxKm = uc.mieScatter.w;
  let dims = vec3f(textureDimensions(ucV2AerialTex));
  let clampedKm = min(distKm, maxKm);
  let zNorm = sqrt(clamp(clampedKm / maxKm, 0.0, 1.0));
  let uvw = mzHalfTexelUv3(vec3f(clamp(screenUv, vec2f(0.0), vec2f(1.0)), zNorm), dims);
  let ap = textureSampleLevel(ucV2AerialTex, ucClampLinear, uvw, 0.0);
  return vec4f(ap.rgb * uc.mieExtinction.w, clamp(ap.a, 0.0, 1.0));
}

// Unified real-time & Strict Teacher phase function: HG(0.92) + Draine(0.55567, 21.9955) + HG(-0.34),
// paired with Group-0 precomputed 4-order `ucPhaseLut` (zero extra texture slots!).
fn ucV2CloudPhase(cosT: f32, iceFrac: f32) -> f32 {
  let gFwd = mix(0.92, 0.94, iceFrac);
  let hgFwd = mzHenyeyGreensteinPhase(gFwd, cosT);
  let draine = mzDrainePhase(cosT, 0.55567, 21.9955);
  let basePhase = mix(hgFwd, draine, 0.52);
  let backLobe = mzHenyeyGreensteinPhase(-0.34, cosT);
  return mix(basePhase, backLobe, 0.18);
}

// Smooth circular Near (41 km) -> Far (320 km) 3D macro field lookup + radial Far perimeter feather.
// Eliminates L-infinity square corner seams at 32 km orbital altitude and hard 160 km circular cliffs.
fn ucV2SampleMacroField(gn: vec3f) -> vec4f {
  let maxAlt = ucV2.anchorUp.w;
  if (gn.z < 0.0 || gn.z > maxAlt) {
    return vec4f(0.0, 0.0, 0.0, 0.0);
  }
  let nearHalf = ucV2.anchorEast.w;
  let farHalf = ucV2.anchorNorth.w;
  let rad = length(gn.xy);
  if (rad >= farHalf) {
    return vec4f(0.0, 0.0, 0.0, 0.0);
  }
  let w = ucV2HeightMToW(gn.z, maxAlt);
  let nearFrac = rad / nearHalf;
  if (nearFrac <= 0.56) {
    let nUvw = vec3f(gn.x / (2.0 * nearHalf) + 0.5, gn.y / (2.0 * nearHalf) + 0.5, w);
    return textureSampleLevel(ucV2NearMacroTex, ucClampLinear, nUvw, 0.0);
  }
  let fUvw = vec3f(gn.x / (2.0 * farHalf) + 0.5, gn.y / (2.0 * farHalf) + 0.5, w);
  var farVal = textureSampleLevel(ucV2FarMacroTex, ucClampLinear, fUvw, 0.0);
  let farEdge = 1.0 - smoothstep(farHalf * 0.84, farHalf * 0.995, rad);
  farVal.y *= farEdge;
  if (nearFrac >= 0.95) {
    return farVal;
  }
  let nUvw = vec3f(gn.x / (2.0 * nearHalf) + 0.5, gn.y / (2.0 * nearHalf) + 0.5, w);
  let nearVal = textureSampleLevel(ucV2NearMacroTex, ucClampLinear, nUvw, 0.0);
  let blend = smoothstep(0.56, 0.95, nearFrac);
  return mix(nearVal, farVal, blend);
}

// Smooth circular Near -> Far T-space light cache lookup: R=T1, G=Tms, B=skyVis, A=gndVis.
fn ucV2SampleLightCache(gn: vec3f) -> vec4f {
  let maxAlt = ucV2.anchorUp.w;
  if (gn.z >= maxAlt) {
    return vec4f(1.0, 1.0, 1.0, 0.85);
  }
  let nearHalf = ucV2.anchorEast.w;
  let farHalf = ucV2.anchorNorth.w;
  let rad = length(gn.xy);
  if (rad >= farHalf) {
    return vec4f(1.0, 1.0, 0.96, 0.72);
  }
  let w = ucV2HeightMToW(max(0.0, gn.z), maxAlt);
  let nearFrac = rad / nearHalf;
  if (nearFrac <= 0.58) {
    let nUvw = clamp(vec3f(gn.x / (2.0 * nearHalf) + 0.5, gn.y / (2.0 * nearHalf) + 0.5, w), vec3f(0.003), vec3f(0.997));
    return textureSampleLevel(ucV2NearLightTex, ucClampLinear, nUvw, 0.0);
  }
  let fUvw = clamp(vec3f(gn.x / (2.0 * farHalf) + 0.5, gn.y / (2.0 * farHalf) + 0.5, w), vec3f(0.003), vec3f(0.997));
  let farVal = textureSampleLevel(ucV2FarLightTex, ucClampLinear, fUvw, 0.0);
  if (nearFrac >= 0.94) {
    return farVal;
  }
  let nUvw = clamp(vec3f(gn.x / (2.0 * nearHalf) + 0.5, gn.y / (2.0 * nearHalf) + 0.5, w), vec3f(0.003), vec3f(0.997));
  let nearVal = textureSampleLevel(ucV2NearLightTex, ucClampLinear, nUvw, 0.0);
  return mix(nearVal, farVal, smoothstep(0.58, 0.94, nearFrac));
}

struct UcV2MediumEval {
  sigma: f32,
  iceFrac: f32,
  heightFrac: f32,
  relief: f32,
  heroWeight: f32,
  macroEnv: f32,
};

// World-locked two-octave Nubis sculpting from single-slot 64^3 Detail + div-free Curl (`ucV2DetailCurlTex`):
//   - Octave 1 (Meso billows, exact Float64-locked `uc.shapePhase`, 1600 m period): carves rolling cumulus seas & bays
//     across the full 320 km Near+Far domain with ZERO polygonal voxel outlines and ZERO camera-motion drift!
//   - Octave 2 (Fine cauliflower, exact Float64-locked `uc.detailPhase`, 230 m period -> 3.59 m/texel at Mip 0):
//     strictly lateral-pixel-footprint Mip 0 (decoupled from ray step dt) with edge-weighted Nubis carving.
//   - Hero VDB (channel B): skips coarse meso erosion to preserve towering 3D congestus silhouettes, adding only close-up
//     fine cauliflower carving on rims!
// `detailLevel`: 0 = meso only (fast shadow tap1 / horizon tail), 1 = meso + rotated knuckle (deep interior),
//                2 = full 3-octave (meso + rotated knuckle + crisp fine cauliflower florets & near puffs on visible skin!).
fn ucV2EvalDetailedSigmaFromMacro(m: vec4f, gn: vec3f, relPos: vec3f, distM: f32, detailLevel: u32) -> UcV2MediumEval {
  let macroEnv = max(0.0, m.x);
  let peakSig = m.y;
  let heroDen = max(0.0, m.z);
  let hf = clamp(m.w, 0.0, 1.0);
  let iceFrac = smoothstep(6500.0, 10500.0, gn.z);
  if (peakSig <= 1e-6 || (macroEnv <= 0.002 && heroDen <= 0.004)) {
    return UcV2MediumEval(0.0, iceFrac, hf, 0.5, 0.0, 0.0);
  }

  // Lateral pixel footprint ONLY (completely decoupled from march step dt -> locks Mip 0 cleanly across 3..15 km!).
  let footPerp = max(1.0, distM * max(1e-5, uc.mapScale.w));
  let wantMid = !UC_V2_LOW_TIER && detailLevel >= 1u;
  let wantFine = !UC_V2_LOW_TIER && detailLevel >= 2u;

  // Octave 1: World-locked Meso billow (`uc.shapePhase` = 1600 m period -> 25 m/texel at Mip 0).
  let mesoLod = clamp(log2(max(1.0, footPerp / 25.0)) + select(0.0, 0.45, UC_V2_LOW_TIER), 0.0, 3.0);
  let mesoUvw = uc.shapePhase.xyz + relPos * uc.shapePhase.w;
  let dcMeso = textureSampleLevel(ucV2DetailCurlTex, ucRepeatLinear, mesoUvw, mesoLod);
  let curlVec = (dcMeso.gba - vec3f(0.5)) * 2.0;
  let baseCalm = mix(0.55, 0.94, smoothstep(0.10, 0.65, hf));
  let curlAmpM = select(
    uc.cloudDetail.x * baseCalm * (1.0 - smoothstep(60.0, 180.0, footPerp)) * 0.72,
    0.0,
    !wantMid
  );
  let warpedPos = relPos + curlVec * curlAmpM;

  // Sub-voxel sculpted LCL base mask strictly inside circular Near domain at low altitudes (< 10 km):
  // modulated softly by meso billow height so looking up from 450 m shows organic stratocumulus rolls, not a flat slab!
  var lclMask = 1.0;
  let nearHalf = ucV2.anchorEast.w;
  let gnRad2 = dot(gn.xy, gn.xy);
  if (detailLevel >= 1u && uc.cameraUp.w < 10000.0 && gnRad2 < (nearHalf * 0.92) * (nearHalf * 0.92) && gn.z < uc.shell.x + 360.0) {
    let colUv = vec2f(gn.x / (2.0 * nearHalf) + 0.5, gn.y / (2.0 * nearHalf) + 0.5);
    let col = textureSampleLevel(ucV2ColumnTex, ucClampLinear, colUv, 0.0);
    let softSpan = mix(135.0, 62.0, clamp(col.a, 0.0, 1.0));
    let baseUndul = (dcMeso.r - 0.50) * 185.0;
    let rawLcl = smoothstep(col.x + baseUndul - softSpan, col.x + baseUndul + softSpan * 0.55, gn.z);
    let lclEdgeW = 1.0 - smoothstep((nearHalf * 0.72) * (nearHalf * 0.72), (nearHalf * 0.92) * (nearHalf * 0.92), gnRad2);
    lclMask = mix(1.0, rawLcl, lclEdgeW * (1.0 - smoothstep(5500.0, 10000.0, uc.cameraUp.w)));
  }

  // --- 1) Shallow connected cumulus sea & 18 km synoptic typhoon eyewall ---
  var procSigma = 0.0;
  var procRelief = dcMeso.r;
  let sculptedProfile = macroEnv * lclMask;
  if (sculptedProfile > 0.002 && heroDen < 0.74) {
    let underZone = 1.0 - smoothstep(0.0, 0.28, hf);
    var billowMacro = dcMeso.r;
    var knuckleVal = dcMeso.r;

    // Octave 2: Rotated Secondary Knuckle (`uc.shape2Phase` = 640 m period -> Nyquist-matched <= 88 m footprint!).
    let midWeight = select(
      (1.0 - smoothstep(28.0, 88.0, footPerp)) * mix(1.0, 0.82, underZone),
      0.0,
      !wantMid
    );
    if (midWeight > 0.01) {
      let sPerm = vec3f(
        warpedPos.x * 0.80 - warpedPos.z * 0.60,
        warpedPos.x * 0.36 + warpedPos.y * 0.80 + warpedPos.z * 0.48,
        warpedPos.x * 0.48 - warpedPos.y * 0.60 + warpedPos.z * 0.64
      );
      let knLod = clamp(log2(max(1.0, footPerp / 10.0)), 0.0, 3.0);
      let knUvw = uc.shape2Phase.xyz + sPerm * uc.shape2Phase.w;
      knuckleVal = textureSampleLevel(ucV2DetailCurlTex, ucRepeatLinear, knUvw, knLod).r;
      billowMacro = mix(billowMacro, billowMacro * 0.54 + knuckleVal * 0.46, midWeight);
    } else if (UC_V2_LOW_TIER) {
      // Match High/Medium 2-octave variance so single-octave high-tail peaks never sprout phantom bay debris on Low tier!
      billowMacro = mix(0.52, dcMeso.r, 0.72);
    }

    let crownCarve = mix(0.88, 1.12, smoothstep(0.22, 0.90, hf));
    let shapeAmt = clamp(
      uc.cloudShape.z * crownCarve * mix(1.0, 0.90, underZone),
      0.0,
      1.14
    );
    let seaSwell =
      smoothstep(0.44, 0.90, billowMacro) *
      0.10 *
      smoothstep(0.16, 0.50, hf) *
      (1.0 - smoothstep(0.82, 0.99, hf)) *
      smoothstep(0.05, 0.22, sculptedProfile);
    // Natural stratocumulus underside cellular modulation breaks uniform concrete ceiling under overcast/ground450!
    let underCellBreak = (billowMacro - 0.52) * 0.24 * underZone * smoothstep(0.18, 0.65, sculptedProfile);
    let carveFloor = (1.0 - billowMacro) * shapeAmt * 0.76;
    let baseSculpted = clamp(sculptedProfile + seaSwell + underCellBreak, 0.0, 1.0);
    var pDen = mzRemap(baseSculpted, carveFloor, 1.0);
    procRelief = clamp(dcMeso.r * 0.42 + knuckleVal * 0.58, 0.0, 1.0);

    // Octave 3: Crisp cauliflower floret carving + close-up outward protruding puffs (`uc.detailPhase` = 230 m -> 3.59 m/texel Mip 0).
    let detTopCap = 0.95;
    let protrudeBand = select(
      0.0,
      0.062 * uc.lowDetailCtrl.x * uc.cloudShape.w * (1.0 - smoothstep(5.0, 22.0, footPerp)) * (1.0 - underZone * 0.65) * smoothstep(0.08, 0.28, sculptedProfile),
      wantFine && footPerp < 22.0
    );
    let needUnderFine = underZone > 0.05 && uc.cameraUp.w < uc.shell.x + 200.0;
    if (
      wantFine &&
      uc.cloudShape.w > 0.001 &&
      footPerp < 56.0 &&
      (pDen < detTopCap || needUnderFine) &&
      (pDen > 0.001 || (protrudeBand > 1e-4 && baseSculpted > carveFloor - protrudeBand))
    ) {
      let solidDetailGate = smoothstep(0.08, 0.28, sculptedProfile);
      let detailFade = (1.0 - smoothstep(16.0, 56.0, footPerp)) * mix(0.25, 1.0, solidDetailGate);
      if (detailFade > 0.01) {
        let detLod = clamp(log2(max(1.0, footPerp / 3.59375)), 0.0, 3.0);
        let fineUvw = uc.detailPhase.xyz + warpedPos * uc.detailPhase.w;
        let dcFine = textureSampleLevel(ucV2DetailCurlTex, ucRepeatLinear, fineUvw, detLod);
        let fineLobe = mix(0.50, dcFine.r, detailFade);
        // Inject 230 m cellular roll texture into underside relief so 450 m upward views see rich stratocumulus billows.
        procRelief = mix(procRelief, procRelief * 0.50 + fineLobe * 0.50, underZone * detailFade * 0.85);
        if (protrudeBand > 1e-4) {
          let puffDome = smoothstep(0.46, 0.88, fineLobe);
          pDen = mzRemap(baseSculpted + puffDome * protrudeBand, carveFloor, 1.0);
        }
        if (pDen > 0.001) {
          let edgeLo = mix(0.22, 0.36, underZone);
          let edgeBand = mix(0.38, 1.0, 1.0 - smoothstep(edgeLo, detTopCap, pDen));
          let billowMod = pow(clamp(1.0 - fineLobe, 0.0, 1.0), 1.18);
          let cut =
            billowMod *
            uc.cloudShape.w *
            detailFade *
            edgeBand *
            (0.62 * uc.lowDetailCtrl.y * mix(1.0, 0.56, underZone));
          pDen = mzRemap(pDen, cut, 1.0);
          procRelief = clamp(dcMeso.r * 0.24 + knuckleVal * 0.34 + fineLobe * 0.42, 0.0, 1.0);
        }
      }
    } else if (UC_V2_LOW_TIER && uc.cloudShape.w > 0.001 && footPerp < 56.0 && pDen > 0.001 && pDen < detTopCap) {
      let detailFade = 1.0 - smoothstep(16.0, 56.0, footPerp);
      let edgeLo = mix(0.22, 0.36, underZone);
      let edgeBand = mix(0.38, 1.0, 1.0 - smoothstep(edgeLo, detTopCap, pDen));
      let cut =
        0.44135 *
        uc.cloudShape.w *
        detailFade *
        edgeBand *
        (0.62 * uc.lowDetailCtrl.y * mix(1.0, 0.56, underZone));
      pDen = mzRemap(pDen, cut, 1.0);
    }

    // Smooth gentle pinprick cleanup (no harsh hard-cut rim chopping that creates sharp aliased 4-8 px dots).
    let pinFloor = mix(0.016, 0.048, smoothstep(4.0, 24.0, footPerp));
    if (pDen > pinFloor) {
      // Match v1 crisp skin optical thickness (`lowDetailCtrl.w` crispness) while cleanly trimming sub-pixel 1-px
      // pinprick remnants (`pinFloor`) in mid/far open-ocean bays during rapid pan/yaw!
      let cw = uc.lowDetailCtrl.w;
      let rampCrisp = select(mix(1.22, 1.0, cw), mix(1.0, 0.68, clamp((cw - 1.0) * 1.333333, 0.0, 1.0)), cw > 1.0);
      let baseRampHi = mix(0.56, 0.40, smoothstep(0.06, 0.42, hf) * smoothstep(0.18, 0.64, macroEnv));
      let rampHi = clamp(baseRampHi * rampCrisp, 0.24, 0.72);
      let crisp = mzRemap(pDen, pinFloor, rampHi);
      let heightDensity = mix(0.54, 1.24, smoothstep(0.0, 0.32, hf)) * (1.0 - 0.10 * smoothstep(0.86, 1.0, hf));
      procSigma = crisp * heightDensity * peakSig;
    }
  }

  // --- 2) Towering Hero VDB Cumulus Congestus (wind-sheared silhouette + 3-octave cauliflower crown carving!) ---
  var heroSigma = 0.0;
  var heroRelief = dcMeso.r;
  if (heroDen > 0.004) {
    var hDen = clamp(mzRemap(heroDen, 0.045, 0.88), 0.0, 0.96);
    let farHeroW = smoothstep(18000.0, 32000.0, distM);
    if (farHeroW > 0.01 && hDen > 0.001) {
      let farCut = (1.0 - dcMeso.r) * 0.24 * farHeroW * (1.0 - smoothstep(0.28, 0.78, hDen));
      hDen = mzRemap(hDen, farCut, 1.0);
    }
    var hKnuckle = dcMeso.r;
    if (wantMid && hDen > 0.001 && footPerp < 135.0) {
      // Secondary 640 m rotated knuckle carving breaks smooth mushroom tops & horizontal stacked-ball creases
      // while protecting solid tower necks/cores (zero pinhole punch-through or floating wisps).
      let hMidFade = 1.0 - smoothstep(42.0, 135.0, footPerp);
      let sPermH = vec3f(
        warpedPos.x * 0.80 - warpedPos.z * 0.60,
        warpedPos.x * 0.36 + warpedPos.y * 0.80 + warpedPos.z * 0.48,
        warpedPos.x * 0.48 - warpedPos.y * 0.60 + warpedPos.z * 0.64
      );
      let hKnLod = clamp(log2(max(1.0, footPerp / 10.0)), 0.0, 3.0);
      hKnuckle = textureSampleLevel(ucV2DetailCurlTex, ucRepeatLinear, uc.shape2Phase.xyz + sPermH * uc.shape2Phase.w, hKnLod).r;
      let crownLiftW = mix(0.62, 1.08, smoothstep(0.28, 0.90, hf));
      let hEdge = mix(0.14, 1.0, 1.0 - smoothstep(0.24, 0.76, hDen));
      let knPop = smoothstep(0.50, 0.90, hKnuckle) * 0.064 * hMidFade * crownLiftW * smoothstep(0.10, 0.38, hDen);
      let knCut = (1.0 - hKnuckle) * 0.28 * hMidFade * crownLiftW * hEdge;
      hDen = mzRemap(min(0.96, hDen + knPop), knCut, 1.0);
      heroRelief = clamp(dcMeso.r * 0.38 + hKnuckle * 0.62, 0.0, 1.0);
    }
    if (wantFine && hDen > 0.001 && footPerp < 110.0) {
      // Crisp 230 m cauliflower florets & protruding crown tufts matching the surrounding cloud sea out to 15+ km!
      let hDetailFade = 1.0 - smoothstep(26.0, 110.0, footPerp);
      let edgeBand = mix(0.20, 1.0, 1.0 - smoothstep(0.20, 0.76, hDen));
      if (hDetailFade > 0.01 && edgeBand > 0.01) {
        let detLod = clamp(log2(max(1.0, footPerp / 3.59375)), 0.0, 3.0);
        let fineUvw = uc.detailPhase.xyz + warpedPos * uc.detailPhase.w;
        let dcFine = textureSampleLevel(ucV2DetailCurlTex, ucRepeatLinear, fineUvw, detLod);
        let fineLobe = mix(0.50, dcFine.r, hDetailFade);
        let crownPuff = smoothstep(0.48, 0.90, fineLobe) * 0.044 * hDetailFade * smoothstep(0.18, 0.72, hf);
        let billowMod = pow(clamp(1.0 - fineLobe, 0.0, 1.0), 1.22);
        let fineCut = billowMod * uc.cloudShape.w * hDetailFade * (0.48 * uc.lowDetailCtrl.y) * edgeBand;
        hDen = mzRemap(min(0.96, hDen + crownPuff), fineCut, 1.0);
        heroRelief = clamp(dcMeso.r * 0.22 + hKnuckle * 0.34 + fineLobe * 0.44, 0.0, 1.0);
      }
    }
    let heroFloor = mix(0.022, 0.036, smoothstep(8.0, 35.0, footPerp));
    if (hDen > heroFloor) {
      let heroRampHi = mix(0.52, 0.36, smoothstep(0.06, 0.42, hf));
      let hCrisp = mzRemap(hDen, heroFloor, heroRampHi);
      let hVert = mix(0.64, 1.24, smoothstep(0.0, 0.28, hf)) * (1.0 - 0.10 * smoothstep(0.88, 1.0, hf));
      heroSigma = hCrisp * hVert * 1.18 * peakSig;
    }
  }

  let totalSigma = max(procSigma, heroSigma);
  let heroW = select(0.0, clamp(heroSigma / max(1e-5, procSigma + heroSigma * 1.35), 0.0, 1.0), heroSigma > 1e-6);
  let outRelief = mix(procRelief, heroRelief, heroW);
  return UcV2MediumEval(totalSigma, iceFrac, hf, outRelief, heroW, max(macroEnv, heroDen));
}

fn ucV2EvalDetailedSigma(gn: vec3f, relPos: vec3f, distM: f32, detailLevel: u32) -> UcV2MediumEval {
  let m = ucV2SampleMacroField(gn);
  return ucV2EvalDetailedSigmaFromMacro(m, gn, relPos, distM, detailLevel);
}

// Conservative Brick occupancy lookup with dual-tier guard across the Near->Far [0.70, 0.98] transition band.
struct UcV2BrickHit {
  occupied: bool,
  xLo: f32,
  xHi: f32,
  yLo: f32,
  yHi: f32,
  hLo: f32,
  hHi: f32,
};

fn ucV2QueryBrick(gn: vec3f) -> UcV2BrickHit {
  let maxAlt = ucV2.anchorUp.w;
  let nearHalf = ucV2.anchorEast.w;
  let farHalf = ucV2.anchorNorth.w;
  let w = ucV2HeightMToW(clamp(gn.z, 0.0, maxAlt), maxAlt);
  let absMax = max(abs(gn.x), abs(gn.y));
  let nearFrac = absMax / nearHalf;

  // Far brick index (used both in pure-Far AND as dual guard in Near->Far [0.70, 0.98] transition band).
  let fux = clamp(gn.x / (2.0 * farHalf) + 0.5, 0.0, 0.99999);
  let fuy = clamp(gn.y / (2.0 * farHalf) + 0.5, 0.0, 0.99999);
  let fbx = min(UC_V2_FAR_BX - 1u, u32(fux * f32(UC_V2_FAR_BX)));
  let fby = min(UC_V2_FAR_BY - 1u, u32(fuy * f32(UC_V2_FAR_BY)));
  let fbz = min(UC_V2_FAR_BZ - 1u, u32(clamp(w, 0.0, 0.99999) * f32(UC_V2_FAR_BZ)));
  let farOcc = ucV2Bricks[UC_V2_NEAR_BRICK_COUNT + (fbz * UC_V2_FAR_BY + fby) * UC_V2_FAR_BX + fbx].x != 0u;

  if (nearFrac < 0.998) {
    let nux = clamp(gn.x / (2.0 * nearHalf) + 0.5, 0.0, 0.99999);
    let nuy = clamp(gn.y / (2.0 * nearHalf) + 0.5, 0.0, 0.99999);
    let nbx = min(UC_V2_NEAR_BX - 1u, u32(nux * f32(UC_V2_NEAR_BX)));
    let nby = min(UC_V2_NEAR_BY - 1u, u32(nuy * f32(UC_V2_NEAR_BY)));
    let nbz = min(UC_V2_NEAR_BZ - 1u, u32(clamp(w, 0.0, 0.99999) * f32(UC_V2_NEAR_BZ)));
    let nearOcc = ucV2Bricks[(nbz * UC_V2_NEAR_BY + nby) * UC_V2_NEAR_BX + nbx].x != 0u;
    // Across the circular Near->Far [0.55, 1.0] transition, require BOTH Near and Far bricks empty before skipping.
    let occ = select(nearOcc, nearOcc || farOcc, length(gn.xy) >= nearHalf * 0.54);
    let cellM = (2.0 * nearHalf) / f32(UC_V2_NEAR_BX);
    let xLo = -nearHalf + f32(nbx) * cellM;
    let yLo = -nearHalf + f32(nby) * cellM;
    let hLo = ucV2WToHeightM(f32(nbz) / f32(UC_V2_NEAR_BZ), maxAlt);
    let hHi = ucV2WToHeightM(f32(nbz + 1u) / f32(UC_V2_NEAR_BZ), maxAlt);
    return UcV2BrickHit(occ, xLo, xLo + cellM, yLo, yLo + cellM, hLo, hHi);
  }

  let fCellM = (2.0 * farHalf) / f32(UC_V2_FAR_BX);
  let xLo = -farHalf + f32(fbx) * fCellM;
  let yLo = -farHalf + f32(fby) * fCellM;
  let hLo = ucV2WToHeightM(f32(fbz) / f32(UC_V2_FAR_BZ), maxAlt);
  let hHi = ucV2WToHeightM(f32(fbz + 1u) / f32(UC_V2_FAR_BZ), maxAlt);
  return UcV2BrickHit(farOcc, xLo, xLo + fCellM, yLo, yLo + fCellM, hLo, hHi);
}

// Non-overlapping two-segment light transmittance + v1-calibrated 4-order + deep subsurface multi-scattering:
//   V(P, l) = T_detail(P -> P + d_c * l) * V_cache(P + d_c * l)
// where d_c >= 1.45 * nearLightCellM eliminates sunlit-face self-shadowing artifacts.
fn ucV2EvalLighting(
  gn: vec3f,
  relPos: vec3f,
  distM: f32,
  med: UcV2MediumEval,
  rayDir: vec3f,
  shadowSeed: f32,
  curT: f32
) -> vec3f {
  let useSun = !UC_V2_ENABLE_LUNAR && uc.sunDirLux.w > 0.0;
  let hasMoon = UC_V2_ENABLE_LUNAR && uc.moonDirLux.w > 0.0;
  let isLunar = !useSun && hasMoon;
  let lightDir = select(uc.moonDirLux.xyz, uc.sunDirLux.xyz, !isLunar);
  let lightColor = select(uc.moonColor.rgb, uc.sunColor.rgb, !isLunar);
  let lightLux = select(uc.moonDirLux.w, uc.sunDirLux.w, !isLunar);
  let lightRad = lightColor * lightLux;
  let hasLight = (useSun || hasMoon) && lightLux > 0.0;

  let wpUp = normalize(ucV2.anchorUp.xyz + (ucV2.anchorEast.xyz * gn.x + ucV2.anchorNorth.xyz * gn.y) / ucV2.camRelAnchorWorld.w);
  let hKm = max(0.0, gn.z * 0.001);
  let muLight = dot(wpUp, lightDir);
  let footPerp = max(1.0, distM * max(1e-5, uc.mapScale.w));

  let dc = max(240.0, ucV2.camGnomonic.w * 1.45);
  let baseTaps = select(u32(ucV2.lightMeta.x + 0.5), 1u, UC_V2_LOW_TIER);
  // Keep full 2/3-tap cauliflower skin lighting on visible outer surfaces (curT > 0.44 && footPerp < 20 m && non-negligible sigma),
  // while collapsing deep-interior & far-field near shadows to 1 lean tap (deep cores are dominated by lc.g multi-scatter!).
  let nearTaps = select(1u, baseTaps, curT > 0.44 && footPerp < 20.0 && med.sigma > 0.0008);
  let skinDetLvl = select(1u, 2u, curT > 0.48 && footPerp < 20.0);
  let cosLight = select(-1.0, dot(rayDir, lightDir), hasLight);
  let closeBacklit = (1.0 - smoothstep(1200.0, 5200.0, distM)) * smoothstep(0.52, 0.88, cosLight);
  var tauNear = 0.0;
  if (hasLight) {
    // Calm near-shadow tap jitter on close backlit crowns so high-g forward phase never amplifies blue-noise frost!
    let jitAmp = mix(0.24, 0.05, closeBacklit);
    let jitter = (1.0 - 0.5 * jitAmp) + jitAmp * shadowSeed;
    let highSunTight = mix(1.0, 0.70, smoothstep(0.30, 0.85, muLight));
    let d0 = select(
      select(dc * 0.14, clamp(dc * 0.095 * highSunTight, 18.0, 34.0), nearTaps == 2u),
      dc * 0.48,
      nearTaps == 1u
    ) * jitter;
    let q0 = relPos + lightDir * d0;
    let q0Gn = ucV2WorldRelToGnomonic(q0, ucV2);
    let fastSingle = nearTaps == 1u && (UC_V2_LOW_TIER || footPerp >= 20.0 || curT <= 0.30);
    var s0 = 0.0;
    if (fastSingle) {
      let qm0 = ucV2SampleMacroField(q0Gn);
      s0 = max(qm0.x, qm0.z) * qm0.y * 0.68;
    } else {
      // Single call site for ucV2EvalDetailedSigma inside lighting (eliminates 3x huge inline duplication -> boosts SM occupancy!).
      let tap0Lvl = select(skinDetLvl, 0u, nearTaps == 1u);
      s0 = ucV2EvalDetailedSigma(q0Gn, q0, distM + d0, tap0Lvl).sigma;
    }
    if (nearTaps == 1u) {
      tauNear = (0.35 * med.sigma + 0.65 * s0) * dc;
    } else {
      let d1 = select(dc * 0.46, clamp(dc * 0.44 * highSunTight, 82.0, 150.0), nearTaps == 2u) * jitter;
      let qm1 = ucV2SampleMacroField(ucV2WorldRelToGnomonic(relPos + lightDir * d1, ucV2));
      let s1 = max(qm1.x, qm1.z) * qm1.y * 0.72;
      if (nearTaps == 2u) {
        tauNear = (s0 * 0.40 + s1 * 0.60) * dc;
      } else {
        let d2 = dc * 0.84 * jitter;
        let qm2 = ucV2SampleMacroField(ucV2WorldRelToGnomonic(relPos + lightDir * d2, ucV2));
        let s2 = max(qm2.x, qm2.z) * qm2.y * 0.72;
        tauNear = (s0 * 0.28 + s1 * 0.36 + s2 * 0.36) * dc;
      }
    }
  }

  // Strictly non-overlapping cache lookup at P + d_c * lightDir!
  let cachePos = relPos + lightDir * dc;
  let cacheGn = ucV2WorldRelToGnomonic(cachePos, ucV2);
  let lc = ucV2SampleLightCache(cacheGn);
  let t1 = clamp(exp(-tauNear) * lc.r, 0.0, 1.0);
  let tMs = clamp(exp(-tauNear * 0.26) * lc.g, 0.0, 1.0);
  let tauEff = -log(max(1e-4, t1));
  let sunOpen = pow(max(1e-4, tMs), 0.54);

  let atmT = ucV2SampleTransmittance(hKm, muLight);
  var scatter = vec3f(0.0);
  if (hasLight) {
    var directRad = lightRad * atmT;
    if (UC_V2_ENABLE_LUNAR && isLunar) {
      let lumaDir = mzLuma(directRad);
      let lowMoonDir = 1.0 - smoothstep(0.06, 0.34, max(0.0, muLight));
      let coolLunarDir = mix(vec3f(0.84, 0.93, 1.15), vec3f(0.76, 0.89, 1.18), lowMoonDir);
      directRad = mix(directRad, vec3f(lumaDir) * coolLunarDir, 0.78) * mix(1.0, 1.48, lowMoonDir);
    }
    let cosT = dot(rayDir, lightDir);
    let msGain = clamp(uc.cloudDetail.z, 0.55, 1.42);
    let uLut = clamp(cosT * 0.5 + 0.5, 0.0, 1.0) * 512.0;
    let i0 = min(u32(uLut), 511u);
    let p14 = mix(ucPhaseLut.entries[i0], ucPhaseLut.entries[i0 + 1u], uLut - f32(i0));

    let a = 0.68 * clamp(msGain, 0.55, 1.38);
    let a2 = a * a;
    let t1Safe = max(1e-5, t1);
    let tMsSafe = max(1e-5, tMs);

    // 4-order decoupled liquid-droplet scattering driven purely by T-space (t1, tMs): zero self-shadowing!
    let rawLow = t1 * ucV2CloudPhase(cosT, med.iceFrac) + a * pow(t1Safe, 0.44) * p14.x;
    // Soft-shoulder close backlit forward scatter so foreground crowns retain sculpted cauliflower relief instead of butter-white clip.
    let solarEdgeCap = mix(2.15, mix(3.35, 2.55, closeBacklit), smoothstep(0.90, 0.996, cosT) * pow(t1Safe, 0.62));
    var lowScat = min(rawLow, solarEdgeCap);

    let midHighOrders =
      a2 * pow(tMsSafe, 0.745) * p14.y +
      (a2 * a) * pow(tMsSafe, 0.328) * p14.z +
      (a2 * a2) * pow(tMsSafe, 0.144) * p14.w;
    let sunlitCheek = pow(tMsSafe, 0.77);
    let baseFace = mix(0.46, 1.0, pow(max(0.0, muLight), 0.34));
    let sunLitFace = mix(baseFace, 1.0, sunlitCheek * 0.80);
    let crownLift = mix(mix(0.66, 1.22, sunlitCheek), 1.26, smoothstep(0.08, 0.78, med.heightFrac));
    let fwdSub = 1.0 + mix(0.42, 0.22, closeBacklit) * pow(max(0.0, cosT * 0.5 + 0.5), 2.2) * pow(tMsSafe, 0.54);
    let highSunCalm = mix(1.0, 0.76, smoothstep(0.32, 0.82, max(0.0, muLight)));
    let highOrderDiffuse = 0.27 * highSunCalm * msGain * sunLitFace * crownLift * fwdSub * pow(tMsSafe, 0.60);
    let deepSlab = 0.052 * highSunCalm * msGain * (1.0 / (1.0 + 0.085 * tauEff));
    var highScat = (midHighOrders + highOrderDiffuse + deepSlab) * mix(1.0, 0.84, closeBacklit * (1.0 - sunlitCheek * 0.55));

    // Schneider Beer-Powder applied primarily to low-order scatter (18% to high-order keeps crowns bright white!).
    let powderRaw = 1.0 - uc.cloudDetail.y * exp(-tauNear * 1.45 - med.sigma * 14.0);
    let fwdRelease = smoothstep(0.14, 0.82, cosT);
    let powder = mix(powderRaw, 1.0, fwdRelease);
    let powderW = smoothstep(0.008, 0.036, med.sigma);
    lowScat *= mix(1.0, powder, powderW);
    highScat *= mix(1.0, mix(1.0, powder, 0.18), powderW);

    // Sculpted sunlit cauliflower lobe & inter-turret valley relief:
    // flips smoothly to transmission-aligned shading on upward underside views (thick cloud bellies darker, thin gaps brighter!).
    let viewUpDir = clamp(dot(rayDir, wpUp), 0.0, 1.0);
    let underFlip = viewUpDir * (1.0 - smoothstep(0.04, 0.45, med.heightFrac));
    let lobeMask = max(smoothstep(0.06, 0.40, med.heightFrac), underFlip * 0.92) * (1.0 - smoothstep(38.0, 145.0, footPerp));
    let lobeAmp = mix(mix(0.31, 0.37, med.heroWeight), 0.42, underFlip) * uc.lowDetailCtrl.z;
    let lobeSignal = mix(med.relief, 1.0 - med.relief, underFlip);
    let lobeShade = mix(1.0 - lobeAmp, 1.0 + lobeAmp * 0.90, smoothstep(0.16, 0.84, lobeSignal));
    lowScat *= mix(1.0, lobeShade, lobeMask * (0.72 + 0.28 * sunOpen));
    highScat *= mix(1.0, mix(1.0, lobeShade, mix(0.70, 0.88, underFlip)), lobeMask);

    // Top-down & oblique crown volumetric dome contrast (carves deep velvety troughs between rolling cumulus swells!).
    let viewDown = clamp(-dot(rayDir, wpUp), 0.0, 1.0);
    let crownDepthMask = smoothstep(0.06, 0.52, viewDown) * smoothstep(0.12, 0.48, med.heightFrac);
    if (crownDepthMask > 0.005) {
      let crownH = smoothstep(0.16, 0.88, med.heightFrac);
      let domeShape = clamp(med.relief * 0.58 + crownH * 0.28 + smoothstep(0.14, 0.84, med.macroEnv) * 0.14, 0.0, 1.0);
      let domeContrast = mix(0.34, 1.14, smoothstep(0.18, 0.80, domeShape));
      let noonTopDamp = mix(1.0, 0.84, smoothstep(0.35, 0.82, muLight) * smoothstep(0.32, 0.85, viewDown));
      let topMod = mix(1.0, domeContrast * noonTopDamp, crownDepthMask * (1.0 - med.heroWeight * 0.35));
      lowScat *= topMod;
      highScat *= mix(1.0, topMod, 0.72);
    }

    // Golden-hour peach-amber subsurface warmth + crisp forward silver lining.
    let lowSunW = select(1.0 - smoothstep(0.05, 0.30, max(0.0, muLight)), 0.0, isLunar);
    let lowSun = select(
      smoothstep(-0.015, 0.05, muLight) * (1.0 - smoothstep(0.14, 0.38, muLight)),
      0.0,
      isLunar
    );
    let directLuma = mzLuma(directRad);
    let warmSubTint = mix(vec3f(1.0), vec3f(1.08, 0.94, 0.80), lowSunW * 0.65);
    let fillColor = mix(directRad, vec3f(directLuma), lowSunW * 0.22) * warmSubTint;
    let directFrac = pow(tMsSafe, 0.92);
    let highColor = mix(fillColor, directRad, directFrac * 0.45);
    let rimLobe = pow(max(0.0, cosT * 0.5 + 0.5), 2.2);
    let silverEdge = exp(-tauNear * 0.72) * (1.0 - pow(t1Safe, 1.65)) * pow(max(0.0, cosT), 3.0) * (0.30 + 0.38 * lowSun) * mix(1.0, 0.86, closeBacklit);
    let rimGlow = lowSun * directFrac * (1.0 - exp(-tauNear * 1.8)) * rimLobe * mix(0.38, 0.28, closeBacklit);
    scatter += directRad * (lowScat + silverEdge) + highColor * (highScat + rimGlow);
  }

  // Sky-dome diffuse illumination (calibrated 1:1 to v1 skyAmbientScale, underside billow lift & cool blue shadow cavities).
  let skyUnit = ucV2SampleSkyIrradiance(hKm, muLight);
  var skyIrr = skyUnit * lightRad;
  let baseZone = 1.0 - smoothstep(0.04, 0.48, med.heightFrac);
  let twilight = select(0.0, smoothstep(-0.08, 0.08, muLight) * (1.0 - smoothstep(0.08, 0.28, muLight)), !isLunar);
  let duskWrap = select(0.0, smoothstep(0.06, -0.04, muLight) * smoothstep(-0.14, -0.05, muLight), !isLunar);
  let lowMoon = select(0.0, 1.0 - smoothstep(0.06, 0.34, max(0.0, muLight)), isLunar);
  let skyVis = mix(0.46, 1.06, lc.b);
  let densityRatio = clamp(med.sigma / max(1e-4, UC_PEAK_SIGMA_BASE * max(0.05, uc.cloudShape.y)), 0.0, 1.25);
  let puffOpen = clamp(1.0 - (densityRatio * 0.42 + med.relief * 0.58), 0.0, 1.0);
  let viewUpSky = clamp(dot(rayDir, wpUp), 0.0, 1.0);
  let underViewW = viewUpSky * baseZone;
  // Sculpted stratocumulus underside cell contrast (aligns cavityAo with transmission so thick cloud bellies stay moody & thin gaps glow!).
  let underRangeLo = mix(0.80, 0.44, viewUpSky);
  let underRangeHi = mix(1.30, 1.62, viewUpSky);
  let underSculpt = mix(1.0, mix(underRangeLo, underRangeHi, smoothstep(0.14, 0.82, puffOpen)), baseZone * (1.0 - med.heroWeight * 0.45));
  let heightAo = mix(0.66, 1.0, smoothstep(0.02, 0.62, med.heightFrac));
  let cavitySignal = mix(med.relief, 1.0 - med.relief, underViewW);
  let cavityAo = mix(0.68, 1.0, 1.0 - med.macroEnv * 0.38 * (1.0 - med.heightFrac)) *
    mix(0.66, 1.16, smoothstep(0.16, 0.84, cavitySignal));
  var skyFactor = heightAo * cavityAo * skyVis * underSculpt;

  let viewDownSky = clamp(-dot(rayDir, wpUp), 0.0, 1.0);
  if (viewDownSky > 0.08 && med.heightFrac > 0.14) {
    let topSkyDome = clamp(med.relief * 0.60 + med.heightFrac * 0.24 + smoothstep(0.14, 0.84, med.macroEnv) * 0.16, 0.0, 1.0);
    skyFactor *= mix(1.0, mix(0.54, 1.06, smoothstep(0.18, 0.80, topSkyDome)), smoothstep(0.08, 0.68, viewDownSky) * smoothstep(0.14, 0.52, med.heightFrac));
  }
  let highDay = select(0.0, smoothstep(0.14, 0.52, muLight), !isLunar);
  let sunSkyMask = highDay * smoothstep(0.08, 0.45, med.heightFrac);
  skyFactor *= mix(1.0, mix(0.82, 1.16, sunOpen), sunSkyMask);

  if (isLunar) {
    let rawLuma = mzLuma(skyIrr);
    let lunarLuma = max(rawLuma, lightLux * (0.055 + 0.245 * lowMoon));
    let coolNightSky = mix(vec3f(0.82, 0.92, 1.18), vec3f(0.72, 0.86, 1.18), lowMoon);
    skyIrr = mix(skyIrr, vec3f(lunarLuma) * coolNightSky, mix(0.58, 0.82, lowMoon));
    skyFactor = max(skyFactor, mix(0.48, 0.84, lowMoon) * mix(baseZone, 1.0, lowMoon * 0.76) * underSculpt);
  } else {
    if (twilight > 0.001) {
      skyFactor = max(skyFactor, twilight * 0.44 * baseZone * cavityAo * underSculpt);
    }
    if (duskWrap > 0.001) {
      let duskLuma = mzLuma(skyIrr);
      skyIrr = mix(skyIrr, vec3f(duskLuma) * vec3f(0.76, 0.92, 1.24), duskWrap * 0.64);
      let duskSculpt = mix(0.48, 1.32, clamp(med.heightFrac * 0.52 + med.relief * 0.48, 0.0, 1.0));
      skyFactor *= mix(1.0, duskSculpt, duskWrap * 0.85);
    }
  }
  var cavityTint = mix(vec3f(1.0), vec3f(0.74, 0.87, 1.24), highDay * (1.0 - min(1.0, skyFactor)) * 0.82);
  cavityTint = mix(cavityTint, vec3f(0.82, 0.88, 1.18), twilight * (1.0 - min(1.0, skyFactor)) * 0.62);
  if (isLunar) {
    cavityTint = mix(cavityTint, vec3f(0.72, 0.88, 1.32), (1.0 - min(1.0, skyFactor * 0.85)) * 0.68);
  }
  let skyAmbientScale = mix(0.60, 1.08, twilight);
  scatter += skyIrr * (UC_INV_PI * skyAmbientScale * uc.cloudDetail.w) * skyFactor * cavityTint;

  // Earth ground-albedo warm bounce illuminating thick cloud undersides (reuses atmT & skyUnit).
  if (!UC_V2_LOW_TIER && hasLight && uc.cloudExtra.x > 0.001) {
    let gndIrr = (atmT * 0.94 * max(0.0, muLight) * 0.72 + skyUnit * 0.96) * lightRad;
    let gLuma = mzLuma(uc.groundAlbedo.rgb);
    let softAlbedo = select(
      mix(uc.groundAlbedo.rgb, vec3f(gLuma), 0.72),
      vec3f(gLuma) * vec3f(0.74, 0.88, 1.16),
      isLunar
    );
    scatter += gndIrr * softAlbedo * (UC_INV_PI * UC_INV_PI * 1.48 * uc.cloudExtra.x) * lc.a;
  }

  return scatter * 0.996;
}

@fragment fn ucV2MarchFragmentMain(@builtin(position) lowPos: vec4f) -> UcV2MarchOut {
  let orbFade = select(1.0, 1.0 - smoothstep(28000.0, 64000.0, max(0.0, uc.cameraUp.w)), uc.globalCloud.x >= 0.5 && uc.globalCloud.y > 0.01);
  let orbSkipLow = orbFade <= 0.002;
  if (uc.groundAlbedo.w < 0.5 || uc.cloudShape.x <= 0.001 || uc.cloudShape.y <= 0.001 || orbSkipLow) {
    return UcV2MarchOut(vec4f(0.0), -1.0);
  }

  let fullPixelInit = min(floor(lowPos.xy) * uc.phase.z + uc.phase.xy, uc.viewport.xy - vec2f(1.0)) + vec2f(0.5);
  let screenUv = fullPixelInit / max(vec2f(1.0), uc.viewport.xy);
  let rayDir = ucPixelRay(fullPixelInit).dirMapped;

  let rPlanet = ucV2.camRelAnchorWorld.w;
  let maxAlt = ucV2.anchorUp.w;
  let camAnchor = ucV2DirToAnchorBasis(ucV2.camRelAnchorWorld.xyz, ucV2);
  let rdAnchor = ucV2DirToAnchorBasis(rayDir, ucV2);

  // Intersect full 0..19,968 m atmosphere cloud shell using numerically stable Citardauq roots.
  let topRoots = ucV2SphereShellRoots(camAnchor, rdAnchor, rPlanet, maxAlt);
  if (topRoots.y <= 0.0) {
    return UcV2MarchOut(vec4f(0.0), -1.0);
  }
  var tStart = max(0.0, topRoots.x);
  var tEnd = min(topRoots.y, ucV2.anchorNorth.w * 1.42);

  // Clip against spherical Earth ground AND Reverse-Z opaque scene depth (zero mountain/skyscraper bleed!).
  let gndRoots = ucV2SphereShellRoots(camAnchor, rdAnchor, rPlanet, 0.0);
  if (gndRoots.x > 0.0) {
    tEnd = min(tEnd, gndRoots.x);
  }
  let opaqueDistM = ucV2OpaqueDepthDistance(fullPixelInit);
  tEnd = min(tEnd, opaqueDistM);
  // If below active cloud floor and looking up, jump directly to minActiveAltM!
  let minActiveAlt = max(0.0, ucV2.cloudRange.x);
  let maxActiveAlt = min(maxAlt, max(ucV2.cloudRange.y, select(uc.shell.y + 1800.0, 18800.0, uc.synopticD.w > 0.5)));
  if (uc.cameraUp.w < minActiveAlt) {
    let floorRoots = ucV2SphereShellRoots(camAnchor, rdAnchor, rPlanet, minActiveAlt);
    if (floorRoots.y > 0.0) {
      tStart = max(tStart, floorRoots.y);
    }
  } else if (uc.cameraUp.w > maxActiveAlt) {
    let ceilRoots = ucV2SphereShellRoots(camAnchor, rdAnchor, rPlanet, maxActiveAlt);
    if (ceilRoots.y <= 0.0) {
      return UcV2MarchOut(vec4f(0.0), -1.0);
    }
    tStart = max(tStart, max(0.0, ceilRoots.x));
    tEnd = min(tEnd, ceilRoots.y);
  }

  if (tEnd <= tStart + 1.0) {
    return UcV2MarchOut(vec4f(0.0), -1.0);
  }

  // Per-pixel STBN R1/R2 golden-ratio QMC sequence (zero-texture storage buffer read).
  let sweepF = uc.phase.w;
  let stbn0 = ucV2Stbn(vec2i(fullPixelInit), 0);
  let stbn1 = ucV2Stbn(vec2i(fullPixelInit), 1);
  let rawJit = fract(stbn0 + sweepF * 0.61803399);
  let sunAlign = select(-1.0, dot(rayDir, uc.sunDirLux.xyz), !UC_V2_ENABLE_LUNAR && uc.sunDirLux.w > 0.0);
  let moonAlign = select(-1.0, dot(rayDir, uc.moonDirLux.xyz), UC_V2_ENABLE_LUNAR && uc.moonDirLux.w > 0.0);
  let calmBacklitJit = smoothstep(0.70, 0.94, sunAlign) * select(1.0, 0.0, UC_V2_LOW_TIER);
  let jitter = select(mix(rawJit, mix(0.22, 0.78, rawJit), calmBacklitJit), mix(0.25, 0.75, rawJit), UC_V2_LOW_TIER);
  let shadowSeed = fract(stbn1 + sweepF * 0.32471796);
  let stopT = mix(0.028, 1e-5, smoothstep(0.9996, 0.99993, max(sunAlign, moonAlign)));

  let maxCloudSteps = u32(ucV2.marchCtrl.x);
  let minStep = ucV2.marchCtrl.y;
  let maxStep = ucV2.marchCtrl.z;

  var rayT = tStart;
  var prevEmptyT = tStart;
  var T = 1.0;
  var L = vec3f(0.0);
  var frontWeighted = 0.0;
  var frontWeightSum = 0.0;
  var inCloud = false;
  var emptyStreak = 0u;
  var cloudSteps = 0u;
  var totalIters = 0u;
  let inCloudBandCam = uc.cameraUp.w < uc.shell.y + 260.0;
  // Generous outer iteration cap lets cheap brick skips & 1-fetch macro-empty strides traverse the full 160 km
  // horizon without EVER starving cloud integration steps or dropping Hero VDB towers into coarse horizon tail!
  let maxIters = maxCloudSteps + 220u;

  for (var iter = 0u; iter < maxIters; iter++) {
    let dynStopT = mix(stopT, max(stopT, 0.056), smoothstep(38000.0, 115000.0, rayT));
    if (rayT >= tEnd || T <= dynStopT || cloudSteps >= maxCloudSteps) {
      break;
    }
    totalIters = iter + 1u;
    let relPos = rayDir * rayT;
    let gn = ucV2WorldRelToGnomonic(relPos, ucV2);

    // Exit cleanly along the circular 320 km Far boundary or top altitude.
    if (dot(gn.xy, gn.xy) >= ucV2.anchorNorth.w * ucV2.anchorNorth.w * 0.996 || gn.z > maxAlt + 200.0) {
      break;
    }

    // Level 1: Exact Gnomonic Brick-Plane DDA conservative empty-space skip (0 macro fetches, 0 cloudSteps!).
    let brick = ucV2QueryBrick(gn);
    if (!brick.occupied) {
      let tExit = ucV2ExactBrickExitDist(
        camAnchor,
        rdAnchor,
        rayT,
        rPlanet,
        brick.xLo,
        brick.xHi,
        brick.yLo,
        brick.yHi,
        brick.hLo,
        brick.hHi
      );
      rayT = max(rayT + 4.0, tExit + 4.0);
      prevEmptyT = rayT;
      inCloud = false;
      emptyStreak = 0u;
      continue;
    }

    // Level 2: Inside an occupied brick, stride fast through clear air (single 3D macro fetch, ZERO detail/lighting!)
    // until hitting actual macro cloud envelope or Hero VDB tower — then bisect back cleanly into fine march!
    if (!inCloud) {
      let inFarDom = dot(gn.xy, gn.xy) >= (ucV2.anchorEast.w * 0.92) * (ucV2.anchorEast.w * 0.92);
      var baseEmptyDt = select(
        clamp(175.0 + rayT * 0.014, 175.0, 380.0),
        clamp(360.0 + rayT * 0.018, 360.0, 980.0),
        inFarDom
      );
      if (inCloudBandCam && rayT < 420.0) {
        baseEmptyDt = min(baseEmptyDt, max(28.0, rayT * 0.35));
      }
      let emptyDt = min(tEnd - rayT, select(baseEmptyDt, baseEmptyDt * 1.12, UC_V2_LOW_TIER));
      let probeT = min(tEnd, rayT + emptyDt * select(mix(0.25, 0.85, jitter), mix(0.38, 0.72, jitter), UC_V2_LOW_TIER));
      let pPos = rayDir * probeT;
      let pGn = ucV2WorldRelToGnomonic(pPos, ucV2);
      let pm = ucV2SampleMacroField(pGn);
      if (pm.y > 1e-6 && (pm.x > 0.002 || pm.z > 0.004)) {
        // 2-step bisection back to crisp cloud boundary so entering from fast stride never skips or bands!
        var loT = prevEmptyT;
        var hiT = probeT;
        for (var bi = 0u; bi < 2u; bi++) {
          let midT = 0.5 * (loT + hiT);
          let mPos = rayDir * midT;
          let mVal = ucV2SampleMacroField(ucV2WorldRelToGnomonic(mPos, ucV2));
          if (mVal.y > 1e-6 && (mVal.x > 0.002 || mVal.z > 0.004)) {
            hiT = midT;
          } else {
            loT = midT;
          }
        }
        rayT = loT;
        inCloud = true;
        emptyStreak = 0u;
        continue;
      }
      prevEmptyT = probeT;
      rayT += emptyDt;
      continue;
    }

    // Level 3: Fine volumetric integration inside active macro envelope / Hero VDB tower!
    // Accelerate grazing far-horizon step growth beyond 22 km (eliminates 1-px horizon max-step red band),
    // while refining close-up visible outer skins (< 3.8 km) to eliminate backlit blue-noise grain.
    let distScale = 1.0 + rayT * 0.000062 + max(0.0, rayT - 22000.0) * 0.000145;
    let nearSkinRefine = select(
      1.0,
      mix(0.46, 1.0, smoothstep(700.0, 3800.0, rayT)),
      !UC_V2_LOW_TIER && rayT < 3800.0 && T > 0.36
    );
    let deepBoost = mix(1.0, 2.65, smoothstep(0.48, 0.06, T));
    let allowEmptyBoost = (T <= 0.50) || (rayT >= 22000.0) || inCloudBandCam;
    let rawEmptyBoost = select(1.0, 1.0 + max(0.0, min(f32(emptyStreak) - 1.0, 3.0)) * 0.36, allowEmptyBoost);
    let erodedEmptyBoost = select(rawEmptyBoost, min(rawEmptyBoost, 1.35), T > 0.72 && rayT < 6000.0);
    var dt = min(
      tEnd - rayT,
      clamp(
        minStep * distScale * nearSkinRefine * deepBoost * erodedEmptyBoost,
        minStep * 0.44,
        maxStep * max(deepBoost, erodedEmptyBoost)
      )
    );
    if (inCloudBandCam && rayT < 340.0 && emptyStreak == 0u) {
      dt = min(dt, max(16.0, minStep * mix(0.34, 1.0, smoothstep(20.0, 340.0, rayT))));
    }
    let sampleT = rayT + dt * jitter;
    let sPos = rayDir * sampleT;
    let sGn = ucV2WorldRelToGnomonic(sPos, ucV2);
    let mSample = ucV2SampleMacroField(sGn);

    if (mSample.y <= 1e-6 || (mSample.x <= 0.002 && mSample.z <= 0.004)) {
      prevEmptyT = sampleT;
      emptyStreak += 1u;
      if (emptyStreak >= 2u) {
        inCloud = false;
      }
      rayT += dt;
      continue;
    }

    // Refine thin translucent wisps (e.g. bay edges & overhead fragmented cumulus undersides) to prevent coarse-step sparkle!
    if (!UC_V2_LOW_TIER && T > 0.50 && mSample.x < 0.34 && mSample.z < 0.05 && rayT < 14000.0) {
      dt = min(dt, minStep * 0.72 * distScale);
    }

    let primDetLvl = select(select(0u, 1u, T > 0.18), 2u, T > 0.46);
    let med = ucV2EvalDetailedSigmaFromMacro(mSample, sGn, sPos, sampleT, primDetLvl);
    var sigma = med.sigma;
    if (inCloudBandCam && sampleT < 34.0) {
      let nearCamFade = smoothstep(1.5, 34.0, sampleT);
      sigma *= nearCamFade;
    }

    if (sigma > 1e-5) {
      emptyStreak = 0u;
      let lit = ucV2EvalLighting(sGn, sPos, sampleT, med, rayDir, shadowSeed, T);
      let stepT = exp(-sigma * dt);
      // Energy-conserving analytical Beer-Lambert segment integral: L += T * S * (1 - exp(-sigma * dt))
      let wHit = T * (1.0 - stepT);
      L += wHit * lit;
      frontWeighted += sampleT * wHit;
      frontWeightSum += wHit;
      T *= stepT;
      if (!inCloudBandCam || rayT >= 340.0 || (iter & 1u) == 0u) {
        cloudSteps += 1u;
      }
    } else {
      emptyStreak += 1u;
      if ((emptyStreak & 3u) == 0u) {
        cloudSteps += 1u;
      }
    }

    rayT += dt;
  }

  // Zero-cost full-screen uniform audit branch for Step Cost heatmap (uc.shells[0].reserved.z == 3.0).
  if (uc.shells[0].reserved.z > 2.5) {
    let stepRatio = clamp(f32(cloudSteps) / max(1.0, f32(maxCloudSteps)), 0.0, 1.0);
    let iterRatio = clamp(f32(totalIters) / max(1.0, f32(maxIters)), 0.0, 1.0);
    let costNorm = pow(clamp(stepRatio * 1.15 + iterRatio * 0.28, 0.0, 1.0), 0.72);
    var hmCol = vec3f(0.03, 0.06, 0.22);
    if (costNorm < 0.25) {
      hmCol = mix(vec3f(0.03, 0.07, 0.24), vec3f(0.0, 0.58, 0.92), costNorm * 4.0);
    } else if (costNorm < 0.50) {
      hmCol = mix(vec3f(0.0, 0.58, 0.92), vec3f(0.10, 0.86, 0.36), (costNorm - 0.25) * 4.0);
    } else if (costNorm < 0.75) {
      hmCol = mix(vec3f(0.10, 0.86, 0.36), vec3f(0.98, 0.86, 0.08), (costNorm - 0.50) * 4.0);
    } else {
      hmCol = mix(vec3f(0.98, 0.86, 0.08), vec3f(0.96, 0.12, 0.06), (costNorm - 0.75) * 4.0);
    }
    let normScale = max(1e-6, uc.mieExtinction.w * uc.ozoneExtinction.w);
    let outFrontCost = select(tStart, frontWeighted / max(1e-6, frontWeightSum), frontWeightSum > 1e-6);
    return UcV2MarchOut(vec4f(hmCol / normScale, 1.0), max(10.0, outFrontCost));
  }

  // Horizon tail closure (lean macro-field evaluation avoids duplicating ucV2EvalDetailedSigma & ucV2EvalLighting VGPRs!).
  if (T > stopT && rayT < tEnd - 120.0) {
    let rem = tEnd - rayT;
    let tailDt = rem * 0.25;
    let isLunarTail = UC_V2_ENABLE_LUNAR && uc.sunDirLux.w <= 0.0 && uc.moonDirLux.w > 0.0;
    let lDirT = select(uc.sunDirLux.xyz, uc.moonDirLux.xyz, isLunarTail);
    let lRadT = select(uc.sunColor.rgb * uc.sunDirLux.w, uc.moonColor.rgb * uc.moonDirLux.w, isLunarTail);
    for (var k = 0u; k < 4u; k++) {
      if (T <= stopT) {
        break;
      }
      let tMid = rayT + (f32(k) + 0.5) * tailDt;
      let tPos = rayDir * tMid;
      let tGn = ucV2WorldRelToGnomonic(tPos, ucV2);
      if (max(abs(tGn.x), abs(tGn.y)) >= ucV2.anchorNorth.w * 0.998) {
        break;
      }
      let tm = ucV2SampleMacroField(tGn);
      // Use erosion-consistent Gauss-Hermite expected extinction & underside shade so horizon tail blends seamlessly.
      let tSig = ucV2EvalMacroExpectedSigma(tm);
      if (tSig > 1e-5) {
        let lcT = ucV2SampleLightCache(tGn);
        let hKmT = max(0.0, tGn.z * 0.001);
        let muLT = dot(ucV2.anchorUp.xyz, lDirT);
        let atmTT = ucV2SampleTransmittance(hKmT, muLT);
        let dirTT = select(
          atmTT,
          mix(atmTT, vec3f(mzLuma(atmTT)) * vec3f(0.82, 0.92, 1.14), 0.60),
          isLunarTail
        );
        let baseShadeT = mix(0.55, 1.0, smoothstep(0.05, 0.55, tm.w));
        let litT = lRadT * (dirTT * (0.20 * lcT.g + 0.07 * lcT.r) * baseShadeT + ucV2SampleSkyIrradiance(hKmT, muLT) * (UC_INV_PI * 0.58 * uc.cloudDetail.w * lcT.b));
        let stepT = exp(-tSig * tailDt);
        let wHit = T * (1.0 - stepT);
        L += wHit * litT;
        frontWeighted += tMid * wHit;
        frontWeightSum += wHit;
        T *= stepT;
      }
    }
  }

  let rawOpacity = clamp(1.0 - T, 0.0, 1.0);
  if (rawOpacity <= 1e-4) {
    return UcV2MarchOut(vec4f(0.0), -1.0);
  }
  let frontM = select(tStart, frontWeighted / max(1e-6, frontWeightSum), frontWeightSum > 1e-6);
  let hitStop = T <= stopT;
  if (hitStop && T > 1e-6) {
    L /= max(1e-4, rawOpacity);
  }
  let closedT = select(max(0.0, (T - stopT) / max(1e-4, 1.0 - stopT)), 0.0, hitStop);
  let opacity = clamp(1.0 - closedT, 0.0, 1.0);

  // Apply standard 3D aerial perspective haze at cloud centroid distance (with night Rayleigh desaturation).
  let air = ucV2SampleAerialPerspective(screenUv, frontM);
  let isMoonOnly = UC_V2_ENABLE_LUNAR && uc.sunDirLux.w <= 0.0 && uc.moonDirLux.w > 0.0;
  let nightDesat = select(0.0, smoothstep(35000.0, 130000.0, frontM) * 0.78, isMoonOnly);
  let airT = mix(vec3f(air.a), vec3f(air.a), nightDesat);
  let effAirRgb = mix(air.rgb, vec3f(mzLuma(air.rgb)), nightDesat * 0.72);
  let finalL = L * airT + effAirRgb * opacity;
  let scaledL = finalL / max(1e-6, uc.mieExtinction.w);
  return UcV2MarchOut(vec4f(max(vec3f(0.0), scaledL), opacity), frontM);
}
