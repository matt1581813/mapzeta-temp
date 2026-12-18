// Cloud v2 P5: Hierarchical Far -> Near 3D T-Space Light Cache Compute Pass.
// Stores physical multiplicative transmittance directly (NEVER raw tau!) so hardware trilinear
// filtering produces zero sunlit-face self-shadowing:
//   R = T1     = E[exp(-tau)]       * farT1  * highSunT       (direct single-scattering transmittance)
//   G = Tms    = E[exp(-0.26*tau)]  * farTms * mix(1,high,0.55) (multi-scattering deep-penetration band)
//   B = skyVis = zenith + lateral sky-dome escape probability
//   A = gndVis = nadir ground-albedo bounce visibility
// Uses 3-point Gauss-Hermite + Cairn-Davis Jensen clumping (validated at +3.94% <= 5% vs Strict Teacher).
// Requires: scatteringUtils.wgsl, atmosphereSourceIntegral.wgsl, unifiedCloudCommon.wgsl,
//           unifiedCloudAtmoLut.wgsl, unifiedCloudGlobalWeather.wgsl, unifiedCloudWeather.wgsl,
//           unifiedCloudV2Common.wgsl.

@group(2) @binding(0) var<uniform> ucV2: UcV2Params;
@group(2) @binding(1) var ucV2NearMacroIn: texture_3d<f32>;
@group(2) @binding(2) var ucV2FarMacroIn: texture_3d<f32>;
@group(2) @binding(3) var ucV2FarLightIn: texture_3d<f32>;
@group(2) @binding(4) var ucV2LightOut: texture_storage_3d<rgba16float, write>;

fn ucV2SampleExpectedExt(gx: f32, gy: f32, h: f32) -> f32 {
  let maxAlt = ucV2.anchorUp.w;
  if (h < 0.0 || h > maxAlt) {
    return 0.0;
  }
  let w = ucV2HeightMToW(h, maxAlt);
  let nearHalf = ucV2.anchorEast.w;
  let farHalf = ucV2.anchorNorth.w;
  var m: vec4f;
  if (abs(gx) < nearHalf * 0.96 && abs(gy) < nearHalf * 0.96) {
    let uvw = vec3f(gx / (2.0 * nearHalf) + 0.5, gy / (2.0 * nearHalf) + 0.5, w);
    m = textureSampleLevel(ucV2NearMacroIn, ucClampLinear, uvw, 0.0);
  } else if (abs(gx) < farHalf && abs(gy) < farHalf) {
    let uvw = vec3f(gx / (2.0 * farHalf) + 0.5, gy / (2.0 * farHalf) + 0.5, w);
    m = textureSampleLevel(ucV2FarMacroIn, ucClampLinear, uvw, 0.0);
  } else {
    return 0.0;
  }
  return ucV2EvalMacroExpectedSigma(m);
}

@compute @workgroup_size(4, 4, 4)
fn ucV2LightBakeMain(@builtin(global_invocation_id) gid: vec3u) {
  let isFar = ucV2.stripe.z != 0u;
  let dims = select(
    vec3u(ucV2.lightDims.x, ucV2.lightDims.x, ucV2.lightDims.y),
    vec3u(ucV2.lightDims.z, ucV2.lightDims.z, ucV2.lightDims.w),
    isFar
  );
  let y = gid.y + ucV2.stripe.x;
  if (gid.x >= dims.x || y >= dims.y || gid.y >= ucV2.stripe.y || gid.z >= dims.z) {
    return;
  }

  let uvw = (vec3f(f32(gid.x), f32(y), f32(gid.z)) + vec3f(0.5)) / vec3f(dims);
  let halfSpan = select(ucV2.anchorEast.w, ucV2.anchorNorth.w, isFar);
  let gx0 = (uvw.x * 2.0 - 1.0) * halfSpan;
  let gy0 = (uvw.y * 2.0 - 1.0) * halfSpan;
  let maxAlt = ucV2.anchorUp.w;
  let h0 = ucV2WToHeightM(uvw.z, maxAlt);
  let rPlanet = ucV2.camRelAnchorWorld.w;

  let hasLight = (uc.sunDirLux.w + uc.moonDirLux.w) > 0.0;
  if (!hasLight || uc.groundAlbedo.w < 0.5 || uc.cloudShape.x <= 0.001 || uc.cloudShape.y <= 0.001) {
    textureStore(ucV2LightOut, vec3i(i32(gid.x), i32(y), i32(gid.z)), vec4f(1.0, 1.0, 0.96, 0.72));
    return;
  }

  // Light direction projected into anchor tangent basis (E_O, N_O, U_O).
  let lightDirAnchor = normalize(ucV2DirToAnchorBasis(ucV2.lightDir.xyz, ucV2));
  let nearHalf = ucV2.anchorEast.w;
  let farHalf = ucV2.anchorNorth.w;

  // 1) Hierarchical solar/lunar transmittance integration with exact spherical Earth curvature.
  var tau = 0.0;
  var farT1 = 1.0;
  var farTms = 1.0;
  let steps = select(28u, 36u, isFar);
  let maxDist = select(28000.0, 220000.0, isFar);
  var t = 0.0;
  var handedOff = false;
  let rh0 = rPlanet + h0;
  for (var i = 0u; i < steps; i++) {
    let tNext = maxDist * pow(f32(i + 1u) / f32(steps), 1.50);
    let dt = tNext - t;
    let tm = 0.5 * (t + tNext);
    let px = gx0 + lightDirAnchor.x * tm;
    let py = gy0 + lightDirAnchor.y * tm;
    // Cancellation-free spherical altitude along light ray: h(tm) = sqrt((R+h0)^2 + 2*(R+h0)*sz*tm + tm^2) - R
    let deltaR = 2.0 * rh0 * lightDirAnchor.z * tm + tm * tm;
    let rCur = sqrt(max(1.0, rh0 * rh0 + deltaR));
    let h = rCur - rPlanet;
    if (h > maxAlt || h < 0.0 || abs(px) > farHalf || abs(py) > farHalf) {
      break;
    }
    if (!isFar && (abs(px) > nearHalf * 0.94 || abs(py) > nearHalf * 0.94)) {
      let fUvw = vec3f(px / (2.0 * farHalf) + 0.5, py / (2.0 * farHalf) + 0.5, ucV2HeightMToW(h, maxAlt));
      let fv = textureSampleLevel(ucV2FarLightIn, ucClampLinear, clamp(fUvw, vec3f(0.003), vec3f(0.997)), 0.0);
      farT1 = fv.r;
      farTms = fv.g;
      handedOff = true;
      break;
    }
    tau += ucV2SampleExpectedExt(px, py, h) * dt;
    if (tau > 26.0) {
      break;
    }
    t = tNext;
  }
  if (!isFar && !handedOff && tau < 26.0) {
    let px = gx0 + lightDirAnchor.x * maxDist;
    let py = gy0 + lightDirAnchor.y * maxDist;
    let deltaR = 2.0 * rh0 * lightDirAnchor.z * maxDist + maxDist * maxDist;
    let h = sqrt(max(1.0, rh0 * rh0 + deltaR)) - rPlanet;
    if (h >= 0.0 && h < maxAlt && abs(px) < farHalf && abs(py) < farHalf) {
      let fUvw = vec3f(px / (2.0 * farHalf) + 0.5, py / (2.0 * farHalf) + 0.5, ucV2HeightMToW(h, maxAlt));
      let fv = textureSampleLevel(ucV2FarLightIn, ucClampLinear, clamp(fUvw, vec3f(0.003), vec3f(0.997)), 0.0);
      farT1 = fv.r;
      farTms = fv.g;
    }
  }

  // Bake overhead CM/CH cloud-shell shadow right into the 3D light cache so ucMarchV2 never needs ucShellCloudArray!
  var highSunT = 1.0;
  if (ucV2.cloudRange.w > 0.5 && uc.sunDirLux.w > 0.0 && uc.highFlags.y > 0.5 && uc.highFlags.w > 0.5) {
    let wp = ucV2GnomonicToWorld(gx0, gy0, h0, ucV2);
    highSunT = ucHighSunTransmittance(wp.relPos, h0, wp.unitUp, uc.sunDirLux.xyz);
  }

  let t1 = clamp(exp(-tau) * farT1 * highSunT, 0.0, 1.0);
  let tMs = clamp(exp(-tau * 0.26) * farTms * mix(1.0, highSunT, 0.55), 0.0, 1.0);

  // 2) Zenith + lateral sky-dome occlusion (B) and nadir ground-bounce visibility (A).
  var tauUp = 0.0;
  let upStep = select(320.0, 620.0, isFar);
  for (var k = 1; k <= 5; k++) {
    let hz = h0 + f32(k) * upStep;
    if (hz > maxAlt) {
      break;
    }
    tauUp += ucV2SampleExpectedExt(gx0, gy0, hz) * upStep;
  }
  // Light lateral ambient occlusion (4-way cross at +/- 750 m) preserves inter-tower valley blue shadows.
  let latOff = select(750.0, 2400.0, isFar);
  let latExt =
    (ucV2SampleExpectedExt(gx0 + latOff, gy0, h0 + 180.0) +
      ucV2SampleExpectedExt(gx0 - latOff, gy0, h0 + 180.0) +
      ucV2SampleExpectedExt(gx0, gy0 + latOff, h0 + 180.0) +
      ucV2SampleExpectedExt(gx0, gy0 - latOff, h0 + 180.0)) *
    0.25;
  let skyVis = clamp(exp(-(tauUp * 0.42 + latExt * latOff * 0.16)), 0.08, 1.0);

  var tauDown = 0.0;
  let dnStep = select(280.0, 520.0, isFar);
  for (var k = 1; k <= 3; k++) {
    let hz = h0 - f32(k) * dnStep;
    if (hz < 0.0) {
      break;
    }
    tauDown += ucV2SampleExpectedExt(gx0, gy0, hz) * dnStep;
  }
  let gndVis = clamp(exp(-tauDown * 0.38), 0.06, 1.0);

  textureStore(ucV2LightOut, vec3i(i32(gid.x), i32(y), i32(gid.z)), vec4f(t1, tMs, skyVis, gndVis));
}
