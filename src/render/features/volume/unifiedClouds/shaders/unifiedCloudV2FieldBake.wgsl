// Cloud v2 P2 (2D Physical Column Summary) & P3 (Near/Far 3D Signed Metric Macro Field) Compute Passes.
// Bridges the battle-tested v1 macro weather, global satellite/MZWX state, 128^3 shape sculpting,
// Hero VDB towering cumulus stamping, and 18 km synoptic typhoon eyewall extension into dual-generation
// world-locked shell-aligned Gnomonic rgba16float volumes (0..19,968 m).
// Requires: scatteringUtils.wgsl, atmosphereSourceIntegral.wgsl, unifiedCloudCommon.wgsl,
//           unifiedCloudAtmoLut.wgsl, unifiedCloudGlobalWeather.wgsl, unifiedCloudWeather.wgsl,
//           unifiedCloudField.wgsl, unifiedCloudV2Common.wgsl.

@group(2) @binding(0) var<uniform> ucV2: UcV2Params;
@group(2) @binding(1) var ucV2ColumnOut: texture_storage_2d<rgba16float, write>;
@group(2) @binding(2) var ucV2FieldOut: texture_storage_3d<rgba16float, write>;

// P2: 256x256 Near-domain 2D physical column summary for crisp sub-voxel LCL flat cloud bases
// and fast column altitude pruning: R = baseAltM, G = topAltM, B = macroCoverage, A = lclSharpness.
@compute @workgroup_size(8, 8, 1)
fn ucV2ColumnBakeMain(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(ucV2ColumnOut);
  if (gid.x >= dims.x || gid.y >= dims.y) {
    return;
  }
  let uv = (vec2f(gid.xy) + vec2f(0.5)) / vec2f(dims);
  let halfSpan = ucV2.anchorEast.w;
  let gx = (uv.x * 2.0 - 1.0) * halfSpan;
  let gy = (uv.y * 2.0 - 1.0) * halfSpan;
  let refAlt = clamp(uc.shell.x, 200.0, ucV2.anchorUp.w);
  let wp = ucV2GnomonicToWorld(gx, gy, refAlt, ucV2);
  let surfDelta = ucSurfaceDelta(wp.relPos, wp.dh);
  let gCtx = ucFetchGlobalLowCtx(wp.unitUp);
  let weather = ucSampleMacroWeatherWithCtx(surfDelta, wp.unitUp, 120.0, length(wp.relPos), gCtx);

  let baseAlt = clamp(uc.shell.x + weather.baseOffsetM, uc.shell.x - 180.0, uc.shell.y - 340.0);
  let avail = max(340.0, uc.shell.y - baseAlt);
  let topAlt = min(ucV2.anchorUp.w, baseAlt + avail * mix(0.45, 1.0, weather.cloudType) + 1650.0 * ucV2.cloudRange.z);
  let lclSharp = select(0.75, 0.35, uc.lowRegime.z > 0.35);
  textureStore(ucV2ColumnOut, vec2i(gid.xy), vec4f(baseAlt, topAlt, weather.coverage, lclSharp));
}

// Synoptic tropical cyclone 18 km tilted stadium eyewall + authoritative clear eye (beta_1 = 1)
// extending cleanly above the shallow deck ceiling into the 0..19,968 m 3D metric field.
struct UcV2TyphoonContrib {
  clearEye: bool,
  env: f32,
  peakSigma: f32,
  heightFrac: f32,
};

fn ucV2EvalSynopticEyewall(unitUp: vec3f, h: f32) -> UcV2TyphoonContrib {
  if (uc.synopticD.w <= 0.5) {
    return UcV2TyphoonContrib(false, 0.0, 0.0, 0.0);
  }
  let centerUp = uc.synopticA.xyz;
  let cosAng = clamp(dot(unitUp, centerUp), -1.0, 1.0);
  let arcM = acos(cosAng) * ucV2.camRelAnchorWorld.w;
  let eyeR = max(6000.0, uc.synopticB.x);
  let outerR = max(eyeR * 3.0, uc.synopticB.y);
  if (arcM > outerR * 1.15 || h < 350.0 || h > 18800.0) {
    return UcV2TyphoonContrib(false, 0.0, 0.0, 0.0);
  }
  let intensity = clamp(uc.synopticA.w, 0.0, 1.0);
  // Stadium effect: eyewall tilts outward by ~0.42x height above 2 km.
  let tiltM = max(0.0, h - 2000.0) * 0.42;
  let innerWallR = eyeR + tiltM;
  // Authoritative clear eye core: guarantees 24 km eye stays strictly clear (alpha = 0.00000).
  if (arcM < innerWallR * 0.88 && h > 500.0) {
    return UcV2TyphoonContrib(true, 0.0, 0.0, 0.0);
  }
  let wallThickness = max(14000.0, eyeR * 1.45);
  let wallPeakR = innerWallR + wallThickness * 0.42;
  let radialEnv = 1.0 - smoothstep(0.0, wallThickness * 0.85, abs(arcM - wallPeakR));
  let vertWall = smoothstep(550.0, 1400.0, h) * (1.0 - smoothstep(14500.0, 17800.0, h));
  let wallEnv = clamp(radialEnv * vertWall * intensity * 1.15, 0.0, 0.96);

  // High-altitude outflow cirrus anvil spreading radially at 12.5..17.6 km.
  let anvilRadial = smoothstep(innerWallR * 0.92, innerWallR * 1.15, arcM) * (1.0 - smoothstep(outerR * 0.45, outerR, arcM));
  let anvilVert = smoothstep(12200.0, 13800.0, h) * (1.0 - smoothstep(16200.0, 18200.0, h));
  let anvilEnv = clamp(anvilRadial * anvilVert * intensity * 0.88, 0.0, 0.90);

  let bestEnv = max(wallEnv, anvilEnv);
  if (bestEnv <= 0.004) {
    return UcV2TyphoonContrib(false, 0.0, 0.0, 0.0);
  }
  let isAnvil = anvilEnv > wallEnv;
  let peakSig = select(UC_PEAK_SIGMA_BASE * uc.cloudShape.y * 1.08, UC_PEAK_SIGMA_BASE * uc.cloudShape.y * 0.36, isAnvil);
  let hf = select(clamp((h - 550.0) / 17250.0, 0.0, 1.0), clamp((h - 12200.0) / 6000.0, 0.0, 1.0), isAnvil);
  return UcV2TyphoonContrib(false, bestEnv, peakSig, hf);
}

// P3: Near (160x160x88, 41 km) or Far (160x160x64, 320 km) 3D Bandwidth-Matched Authoritative Macro Field bake.
// Output rgba16float:
//   R = smoothMacroEnv [0..0.96]  (Nyquist-matched smooth dimensional profile + typhoon eyewall; zero polygonal voxel edges!)
//   G = peakSigma      (m^-1)     (physical extinction ceiling incorporating densityBias & farSoft)
//   B = heroDensity    [0..1]     (pre-sculpted Hero VDB towering cumulus congestus density, preserved intact!)
//   A = heightFrac     [0..1]     (normalized in-cloud vertical fraction driving LCL calm bases & crown relief)
@compute @workgroup_size(4, 4, 4)
fn ucV2FieldBakeMain(@builtin(global_invocation_id) gid: vec3u) {
  let isFar = ucV2.stripe.z != 0u;
  let dims = select(
    vec3u(ucV2.gridDims.x, ucV2.gridDims.x, ucV2.gridDims.y),
    vec3u(ucV2.gridDims.z, ucV2.gridDims.z, ucV2.gridDims.w),
    isFar
  );
  let y = gid.y + ucV2.stripe.x;
  if (gid.x >= dims.x || y >= dims.y || gid.y >= ucV2.stripe.y || gid.z >= dims.z) {
    return;
  }

  let uvw = (vec3f(f32(gid.x), f32(y), f32(gid.z)) + vec3f(0.5)) / vec3f(dims);
  let halfSpan = select(ucV2.anchorEast.w, ucV2.anchorNorth.w, isFar);
  let gx = (uvw.x * 2.0 - 1.0) * halfSpan;
  let gy = (uvw.y * 2.0 - 1.0) * halfSpan;
  let h = ucV2WToHeightM(uvw.z, ucV2.anchorUp.w);

  // Fast global altitude cutoff when no synoptic cyclone extends into upper troposphere.
  let maxRelevantAlt = max(ucV2.cloudRange.y, select(ucCloudTopAlt() + 260.0, 18800.0, uc.synopticD.w > 0.5));
  let minRelevantAlt = min(ucV2.cloudRange.x, max(0.0, uc.shell.x - 240.0));
  if (uc.groundAlbedo.w < 0.5 || uc.cloudShape.x <= 0.001 || uc.cloudShape.y <= 0.001 || h < minRelevantAlt || h > maxRelevantAlt) {
    textureStore(ucV2FieldOut, vec3i(i32(gid.x), i32(y), i32(gid.z)), vec4f(0.0, 0.0, 0.0, 0.0));
    return;
  }

  let wp = ucV2GnomonicToWorld(gx, gy, h, ucV2);
  let typhoon = ucV2EvalSynopticEyewall(wp.unitUp, h);
  if (typhoon.clearEye) {
    textureStore(ucV2FieldOut, vec3i(i32(gid.x), i32(y), i32(gid.z)), vec4f(0.0, 0.0, 0.0, 0.0));
    return;
  }

  let peakBase = max(1e-4, UC_PEAK_SIGMA_BASE * uc.cloudShape.y);
  var macroEnv = 0.0;
  var peakSig = 0.0;
  var heroDen = 0.0;
  var heightFrac = 0.0;

  let topAlt = ucCloudTopAlt();
  if (h >= uc.shell.x - 220.0 && h <= topAlt + 60.0) {
    let gCtx = ucFetchGlobalLowCtx(wp.unitUp);
    let surfDelta = ucSurfaceDelta(wp.relPos, wp.dh);
    let surfDist = length(surfDelta);
    let farSoftEnd = max(155000.0, uc.cameraUp.w * 2.60);
    let farSoft = mix(1.0, 0.52, smoothstep(45000.0, farSoftEnd, surfDist));

    // 1) Bandwidth-matched smooth low-frequency macro cloud-sea envelope (zero Nyquist aliasing!).
    if (h <= uc.shell.y + 40.0) {
      let voxelM = (2.0 * halfSpan) / f32(dims.x);
      let weather = ucSampleMacroWeatherWithCtx(surfDelta, wp.unitUp, voxelM * 0.45, surfDist, gCtx);
      let prof = ucDimensionalProfile(h, weather);
      if (prof.x > 0.002) {
        macroEnv = prof.x;
        heightFrac = clamp(prof.y, 0.0, 1.0);
        peakSig = peakBase * weather.densityBias * farSoft;
      }
    }

    // 2) Towering M2 Hero VDB Cumulus Congestus: preserve exact 3D fluid tower silhouettes in channel B
    // with subtle height-progressive upper-level wind shear lean (breaks rigid vertical cylinder/stacked-ball feel!).
    // In Far domain (2 km voxels), use compact 5-tap center-weighted box anti-aliasing (NEVER max-dilation).
    if (uc.cloudExtra.y > 0.001 && uc.vdbCellOrigin.w > 0.5 && surfDist < 86000.0 && h >= uc.shell.x - 80.0 && h <= topAlt) {
      let activeLight = select(uc.moonDirLux.xyz, uc.sunDirLux.xyz, uc.sunDirLux.w > 0.0);
      // Gentle physical wind-shear tilt: base stays anchored in parent cloud deck while mid/upper turrets lean
      // smoothly ~160..240 m downwind along the world-locked anchor tangent plane without pinching narrow VDB necks.
      let hAboveBase = max(0.0, h - uc.shell.x);
      let shearM = pow(clamp(hAboveBase / 3000.0, 0.0, 1.35), 1.45) * 210.0;
      let shearGx = -shearM * 0.80;
      let shearGy = -shearM * 0.60;
      var bestHeroD = 0.0;
      var bestHeroVz = 0.0;
      if (!isFar) {
        let wpHero = ucV2GnomonicToWorld(gx + shearGx, gy + shearGy, h, ucV2);
        let sdHero = ucSurfaceDelta(wpHero.relPos, wpHero.dh);
        let hr = ucSampleVdbHero(sdHero, wpHero.unitUp, h, length(sdHero), activeLight, false, gCtx);
        bestHeroD = hr.density * hr.presence;
        bestHeroVz = hr.vz;
      } else {
        let wpHeroC = ucV2GnomonicToWorld(gx + shearGx, gy + shearGy, h, ucV2);
        let sdHeroC = ucSurfaceDelta(wpHeroC.relPos, wpHeroC.dh);
        let hrC = ucSampleVdbHero(sdHeroC, wpHeroC.unitUp, h, length(sdHeroC), activeLight, false, gCtx);
        var sumD = hrC.density * hrC.presence * 2.0;
        var vzSum = hrC.vz * (hrC.density * hrC.presence * 2.0);
        let subOff = (halfSpan / f32(dims.x)) * 0.28;
        for (var sy = 0; sy < 2; sy++) {
          let oy = select(-subOff, subOff, sy == 1);
          for (var sx = 0; sx < 2; sx++) {
            let ox = select(-subOff, subOff, sx == 1);
            let wpSub = ucV2GnomonicToWorld(gx + shearGx + ox, gy + shearGy + oy, h, ucV2);
            let sdSub = ucSurfaceDelta(wpSub.relPos, wpSub.dh);
            let hr = ucSampleVdbHero(sdSub, wpSub.unitUp, h, length(sdSub), activeLight, false, gCtx);
            let hd = hr.density * hr.presence;
            sumD += hd;
            vzSum += hr.vz * hd;
          }
        }
        bestHeroD = sumD * (1.0 / 6.0);
        bestHeroVz = select(hrC.vz, vzSum / max(1e-5, sumD), sumD > 1e-5);
      }
      if (bestHeroD > 0.004) {
        heroDen = clamp(bestHeroD, 0.0, 1.0);
        let heroPeak = peakBase * farSoft;
        peakSig = max(peakSig, heroPeak);
        if (macroEnv <= 0.002 || heroDen > macroEnv) {
          heightFrac = clamp(bestHeroVz, 0.0, 1.0);
        }
      }
    }
  }

  // 3) Merge 18 km synoptic typhoon eyewall & outflow anvil smoothly above/around shallow deck.
  if (typhoon.env > macroEnv && typhoon.peakSigma > 0.0) {
    macroEnv = typhoon.env;
    peakSig = max(peakSig, typhoon.peakSigma);
    heightFrac = typhoon.heightFrac;
  }

  textureStore(ucV2FieldOut, vec3i(i32(gid.x), i32(y), i32(gid.z)), vec4f(macroEnv, peakSig, heroDen, heightFrac));
}
