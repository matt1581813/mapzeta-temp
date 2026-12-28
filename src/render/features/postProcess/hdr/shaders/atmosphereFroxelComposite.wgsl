// Volumetric Froxel surface cloud shadow, curved-Earth ocean chord correction,
// submerged valley-fog depth diffusion, and grazing sea-horizon mirror reflection.
// Linked with `volumetricFroxelSample.wgsl` and the atmosphere HDR composite template
// when `volumetricFroxel` bindings are active on `@group(3)`.

@group(3) @binding(0) var<uniform> vfSampleParams: VolumetricFroxelSampleParams;
@group(3) @binding(1) var vfIntegratedTex: texture_3d<f32>;
@group(3) @binding(2) var vfLinearSampler: sampler;
@group(3) @binding(3) var vfCloudShadowTex: texture_2d_array<f32>;

fn atm_sampleVolumetricSurfaceShadow(validSurface: bool, surfPosW: vec3f) -> f32 {
  if (validSurface && vfSampleParams.shadowC0.w > 0.5) {
    return mzSampleSurfaceCloudShadow(vfCloudShadowTex, vfLinearSampler, vfSampleParams, surfPosW);
  }
  return 1.0;
}

fn atm_applyVolumetricFroxel(
  combinedIn: vec3f,
  uv: vec2f,
  xy: vec2i,
  pixelXy: vec2f,
  validSurface: bool,
  surfPosW: vec3f,
  surfDistM: f32,
  viewRayIn: AtmosphereRay,
  hasViewRayIn: bool
) -> vec3f {
  var combined = combinedIn;
  var viewRay = viewRayIn;
  var hasViewRay = hasViewRayIn;
  var vfDist = select(vfSampleParams.depthRange.y, surfDistM, validSurface);
  if (validSurface && surfDistM > 6500.0 && uv.y > 0.40) {
    let surfScaledEllip = surfPosW * atmosphere.mapScale.xyz;
    let surfAltEllip = atm_height(atmosphere.observer.xyz, atmosphere.observer.w, surfScaledEllip);
    let ellipOceanW = 1.0 - smoothstep(0.0025, 0.010, abs(surfAltEllip));
    if (ellipOceanW > 0.01) {
      if (!hasViewRay) {
        viewRay = atm_pixelRay(uv);
        hasViewRay = true;
      }
      let vfSegO = atm_segment(viewRay);
      let trueEllipM = select(vfSampleParams.depthRange.y, max(surfDistM, vfSegO.end * 1000.0), vfSegO.ground);
      // Replace polygonized GlobeSurface triangle-chord surfDistM (~16 km near horizon) with exact curved
      // WGS84 sphere ray distance (59.7 km -> depthRange.y at horizon tangent) so crepuscular Tyndall shafts
      // (23a, Video Act 1) transition continuously across the geometric sea horizon (y ~ 1078) with zero cliff!
      vfDist = min(mix(vfDist, trueEllipM, ellipOceanW * smoothstep(6500.0, 14000.0, surfDistM)), vfSampleParams.depthRange.y);
    }
  }
  if (!validSurface && uv.y > 0.42) {
    if (!hasViewRay) {
      viewRay = atm_pixelRay(uv);
    }
    let vfRay = viewRay;
    if (dot(vfRay.origin, vfRay.direction) < 0.0) {
      let vfSeg = atm_segment(vfRay);
      if (vfSeg.ground) {
        let ellipDistM = max(0.0, vfSeg.end * 1000.0);
        vfDist = min(vfDist, ellipDistM);
        if (vfSampleParams.shadowC0.w > 0.5) {
          let pEllipW = vfRay.direction * ellipDistM;
          let ellipSh = mzSampleSurfaceCloudShadow(vfCloudShadowTex, vfLinearSampler, vfSampleParams, pEllipW);
          combined *= ellipSh;
        }
      }
    }
  }
  if (validSurface && surfDistM > 60.0) {
    let vfIgn = fract(52.9829189 * fract(dot(pixelXy, vec2f(0.06711056, 0.00583715))));
    let vfZScale = exp((vfIgn - 0.5) * (0.36 * vfSampleParams.depthRange.z * vfSampleParams.scaleCtrl.w));
    vfDist = min(vfDist * vfZScale, vfSampleParams.depthRange.y);
  }
  var vf = mzSampleVolumetricFroxel(vfIntegratedTex, vfLinearSampler, vfSampleParams, uv, vfDist);
  // Optical forward-scattering depth diffusion across submerged terrain-over-terrain valley ridges (01_ridge,
  // 27_storm, 05/08, 06_moonlight): dissolves 1-px polygonal foothill depth cliffs inside dense valley fog
  // while ignoring rd == 0 sky taps so outer mountain silhouettes stay 100% unblurred.
  if (validSurface && surfDistM > 90.0 && surfDistM < 12000.0 && vf.a < 0.965) {
    let dHiF = vec2i(textureDimensions(sceneDepth)) - vec2i(1);
    let offsF = array<vec2i, 4>(vec2i(5, 2), vec2i(-5, -2), vec2i(-3, 7), vec2i(3, -7));
    var distAcc = vfDist;
    var distCnt = 1.0;
    for (var ti = 0; ti < 4; ti++) {
      let qF = clamp(xy + offsF[ti], vec2i(0), dHiF);
      let rdF = textureLoad(sceneDepth, qF, 0);
      if (rdF > 0.0) {
        let recF = MZ_reconstructSceneDepth(pixelXy + vec2f(offsF[ti]), rdF, atmosphere.viewport, atmosphere.inverseProjection, true);
        if (recF.valid) {
          let dNeighbor = clamp(length(recF.positionEC), surfDistM * 0.52, surfDistM * 1.72);
          distAcc += dNeighbor;
          distCnt += 1.0;
        }
      }
    }
    if (distCnt > 1.5) {
      let fogDiffW = smoothstep(0.035, 0.26, 1.0 - vf.a) * (1.0 - smoothstep(4800.0, 11500.0, surfDistM));
      let vfSmoothD = min(mix(vfDist, distAcc / distCnt, fogDiffW * 0.88), vfSampleParams.depthRange.y);
      vf = mzSampleVolumetricFroxel(vfIntegratedTex, vfLinearSampler, vfSampleParams, uv, vfSmoothD);
    }
  }
  let vfExposed = vf.rgb * vfSampleParams.scaleCtrl.x * atmosphere.displayOptions.w;
  combined = max(combined * vf.a + vfExposed, vec3f(0.0));
  // Grazing sea-horizon Fresnel reflection & atmospheric shaft continuity for crepuscular Tyndall rays
  // (23a & Video Act 1): at grazing incidence (depF in [0..0.048], ~87.3..90 deg), water Schlick Fresnel
  // reflects the modulated crepuscular sky shafts just above the horizon, eliminating the 4.74x horizontal
  // cutoff across y = 1073 while remaining a strict no-op when tyndall=off (vfHorizExp ~= vfExposed).
  if (atmosphere.displayOptions.y > 0.5 && uv.y > 0.42) {
    var isOceanLip = false;
    var lipDir = vec3f(0.0);
    if (validSurface) {
      let surfScaledF = surfPosW * atmosphere.mapScale.xyz;
      let surfAltF = atm_height(atmosphere.observer.xyz, atmosphere.observer.w, surfScaledF);
      if (abs(surfAltF) < 0.010) {
        isOceanLip = true;
        lipDir = surfScaledF / max(length(surfScaledF), 1.0e-6);
      }
    } else {
      if (!hasViewRay) {
        viewRay = atm_pixelRay(uv);
        hasViewRay = true;
      }
      if (dot(viewRay.origin, viewRay.direction) < 0.0 && atm_segment(viewRay).ground) {
        isOceanLip = true;
        lipDir = viewRay.direction;
      }
    }
    if (isOceanLip) {
      let rObsF = atmosphere.radii.x + atmosphere.observer.w;
      let horizF = -sqrt(max(0.0, atmosphere.observer.w * (2.0 * atmosphere.radii.x + atmosphere.observer.w))) / rObsF;
      let depF = max(0.0, horizF - dot(lipDir, atmosphere.localUp.xyz));
      if (depF < 0.105) {
        // Physical water-plane mirror reflection of crepuscular sky shafts across the sea horizon:
        // a grazing ray depressed by depF below the horizon reflects upward to +depF above the horizon
        // at the same azimuth (uv.x), broadened horizontally by wind-ruffled wave roughness (blurX),
        // with smooth exponential Fresnel attenuation (zero hard bottom edge!).
        let tanHalfFovY = max(0.10, abs(atmosphere.inverseProjection[1][1]));
        let horizDyUv = depF * (0.5 / tanHalfFovY);
        let reflUvYF = clamp(uv.y - horizDyUv * 1.95 - 0.003, 0.002, 0.998);
        let blurX = 0.006 + depF * 0.42;
        let vfHoriz = 0.25 * (
          mzSampleVolumetricFroxel(vfIntegratedTex, vfLinearSampler, vfSampleParams, vec2f(clamp(uv.x - blurX, 0.002, 0.998), reflUvYF), vfSampleParams.depthRange.y) +
          mzSampleVolumetricFroxel(vfIntegratedTex, vfLinearSampler, vfSampleParams, vec2f(clamp(uv.x + blurX, 0.002, 0.998), reflUvYF), vfSampleParams.depthRange.y) +
          mzSampleVolumetricFroxel(vfIntegratedTex, vfLinearSampler, vfSampleParams, vec2f(clamp(uv.x - blurX * 0.45, 0.002, 0.998), reflUvYF), vfSampleParams.depthRange.y) +
          mzSampleVolumetricFroxel(vfIntegratedTex, vfLinearSampler, vfSampleParams, vec2f(clamp(uv.x + blurX * 0.45, 0.002, 0.998), reflUvYF), vfSampleParams.depthRange.y)
        );
        let vfHorizExp = max(vfHoriz.rgb * vfSampleParams.scaleCtrl.x * atmosphere.displayOptions.w, vec3f(0.0));
        let seaShaftW = 0.22 * exp(-depF * 48.0) * (1.0 - smoothstep(0.075, 0.105, depF));
        combined += max(vec3f(0.0), (vfHorizExp - vfExposed) * seaShaftW);
      }
    }
  }
  return combined;
}
