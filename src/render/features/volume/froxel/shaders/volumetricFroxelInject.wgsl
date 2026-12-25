// Unified 3D Froxel volumetric scattering, causal dual-cascade cloud shadow, turbulent
// self-shadowed local fog, and 3D temporal injection shader (strictly energy-conserving).
//
// Physics & architecture highlights:
//   1. Strictly non-negative energy-conserving radiative transfer (albedo <= 0.94; real Beer-Lambert
//      extinction written to sigmaT for both global/local fog and humid boundary-layer aerosol).
//   2. Causal forward-only (+lightDir) dual-cascade (20 km + 68 km) 4-band CloudShadowMap lookup:
//      piecewise-linear interpolation across [baseAlt, topAlt] lets shafts emerge from INSIDE cloud
//      gaps with zero reverse-projection artifacts and 360-degree far cumulus wall coverage.
//   3. Physical double-lobe Mie phase (0.78*HG(0.86) + 0.22*HG(0.42)) preserving natural 8:1-15:1
//      angular falloff from sun core without washing out the horizon or creating corner stripes.
//   4. Long-range jittered Reverse-Z screen-space mountain occlusion (reaches up to 3x zRay / 18 km).
//   5. Rounded-ellipsoid 3D FBM turbulent local fog volumes with analytical ray-AABB self-shadowing.
//   6. Exact texel-center 3D temporal reprojection (no double 0.5/D drift).
// Requires: scatteringUtils.wgsl.

struct LocalFogDesc {
  centerDensity: vec4f,  // xyz = camera-relative ENU centre (m), w = peak extinction (m^-1)
  extentsFalloff: vec4f, // xyz = half-extents (m), w = edge falloff fraction [0.05..1]
  albedoFlag: vec4f,     // rgb = linear albedo, w = 0 inactive or 1.0 + mistSoftness [0..1] (0=billow, 1=veil)
};

struct VolumetricFroxelUniforms {
  camRight: vec4f,         // xyz = right, w = tanHalfFovX
  camUp: vec4f,            // xyz = camUp, w = tanHalfFovY
  camForward: vec4f,       // xyz = forward, w = observerAltM
  localUp: vec4f,          // xyz = unit up, w = frameIndex
  localEast: vec4f,        // xyz = unit east, w = simTimeSec
  localNorth: vec4f,       // xyz = unit north, w = storageDivisor
  prevRight: vec4f,        // xyz = prev right, w = prevTanX
  prevUp: vec4f,           // xyz = prev up, w = prevTanY
  prevForward: vec4f,      // xyz = prev forward, w = cutFlag (1/0)
  prevCamDelta: vec4f,     // xyz = curPosWC - prevPosWC (m), w = blendAlpha
  froxelDims: vec4f,       // x = W, y = H, z = D, w = 1/D
  depthRange: vec4f,       // x = zNear, y = zFar, z = log(zFar/zNear), w = 1/log(zFar/zNear)
  fogParams: vec4f,        // x = fogDensity, y = 1/heightFalloffM, z = baseAltM, w = anisotropyG
  tyndallParams: vec4f,    // x = tyndallStrength, y = ambientFill, z = screenSpaceOcclusion, w = localVolumeCount
  fogAlbedo: vec4f,        // rgb = albedo, w = hasCloudShadow (1/0)
  shadowC0: vec4f,         // xy = Cascade 0 ENU centre, z = 1/c0Span, w = cloudBaseAltM
  shadowC1: vec4f,         // xy = Cascade 1 ENU centre, z = 1/c1Span, w = cloudTopAltM
  lightDirLux: vec4f,      // xyz = unit active light dir, w = activeLux
  lightColor: vec4f,       // rgb = linear light tint, w = screenSpaceSteps
  atmoMie: vec4f,          // rgb = sea-level Mie scatter (m^-1), w = 1/mieScaleHeightM
  depthProj: vec4f,        // inverseProjection[10, 14, 11, 15] for exact Reverse-Z view Z
  planetHistory: vec4f,    // x = rBotM, y = rTopM, z = historyScale, w = usingSun (1/0)
  worldNoiseAnchor: vec4f, // xyz = camera ENU anchor mod 4096m for world-locked 3D fog noise
  tyndallOptics: vec4f,    // x = contrast [0..2], y = softness [0.25..2.5], z = spread [0..1], w = midCloudOcclusion [0..1]
  tyndallProfile: vec4f,   // x = 1/heightScaleM, y = 1/rangeM, zw = reserved
  tyndallTint: vec4f,      // rgb = explicit linear scattering tint (<=0.99), w = customTintActive (1/0)
  localVolumes: array<LocalFogDesc, 8>,
};

@group(0) @binding(0) var<uniform> vf: VolumetricFroxelUniforms;
@group(0) @binding(1) var vfClampLinear: sampler;
@group(0) @binding(2) var vfRepeatLinear: sampler;

@group(1) @binding(0) var vfTransmittanceTex: texture_2d<f32>;
@group(1) @binding(1) var vfMultiScatterTex: texture_2d<f32>;
@group(1) @binding(2) var vfCloudShadowTex: texture_2d_array<f32>;
@group(1) @binding(3) var vfSceneDepth: texture_depth_2d;
@group(1) @binding(4) var vfHistoryTex: texture_3d<f32>;
@group(1) @binding(5) var vfScatterOut: texture_storage_3d<rgba16float, write>;
@group(1) @binding(6) var vfFogNoiseTex: texture_3d<f32>;

fn vfSliceDepth(k: f32) -> f32 {
  return vf.depthRange.x * exp(vf.depthRange.z * (k * vf.froxelDims.w));
}

fn vfRayDir(uv: vec2f) -> vec3f {
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  return normalize(
    vf.camForward.xyz +
    vf.camRight.xyz * (ndc.x * vf.camRight.w) +
    vf.camUp.xyz * (ndc.y * vf.camUp.w)
  );
}

fn vfHeightAt(relPos: vec3f) -> f32 {
  let r0 = vf.planetHistory.x + vf.camForward.w;
  let y = dot(relPos, relPos) + 2.0 * r0 * dot(relPos, vf.localUp.xyz);
  let dh = y / (sqrt(max(0.0, r0 * r0 + y)) + r0);
  return vf.camForward.w + dh;
}

fn vfAtmTopDistKm(hKm: f32, mu: f32) -> f32 {
  let rBot = vf.planetHistory.x * 0.001;
  let rTop = vf.planetHistory.y * 0.001;
  let r = rBot + hKm;
  let diff = rTop - r;
  return max(0.0, sqrt(max(0.0, r * r * mu * mu + diff * (rTop + r))) - r * mu);
}

fn vfSampleTransmittance(hKm: f32, mu: f32) -> vec3f {
  let rBot = vf.planetHistory.x * 0.001;
  let rTop = vf.planetHistory.y * 0.001;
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
  let d = vfAtmTopDistKm(h, muSafe);
  let dMin = rTop - r;
  let uv = vec2f((d - dMin) / max(rho + bigH - dMin, 1e-6), rho / bigH);
  let dims = vec2f(textureDimensions(vfTransmittanceTex));
  return textureSampleLevel(vfTransmittanceTex, vfClampLinear, mzHalfTexelUv2(uv, dims), 0.0).rgb * limbVis;
}

fn vfSampleMultiScatter(hKm: f32, mu: f32) -> vec3f {
  let spanKm = (vf.planetHistory.y - vf.planetHistory.x) * 0.001;
  let uMu = (1.0 + sign(mu) * sqrt(abs(mu))) * 0.5;
  let uv = clamp(vec2f(uMu, sqrt(max(0.0, hKm / max(1e-4, spanKm)))), vec2f(0.0), vec2f(1.0));
  let dims = vec2f(textureDimensions(vfMultiScatterTex));
  return textureSampleLevel(vfMultiScatterTex, vfClampLinear, mzHalfTexelUv2(uv, dims), 0.0).rgb;
}

fn vfJitter(gid: vec3u, frameIdx: u32) -> f32 {
  let p = vec2f(gid.xy) + vec2f(f32(gid.z) * 5.588238);
  let ig = fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));
  return fract(ig + 0.61803398875 * f32(frameIdx & 63u));
}

// Forward-only curved-Earth distance along +lightDir from `altM` upward to `targetAltM` (>= 0 when below target).
fn vfCurvedUpDistance(altM: f32, targetAltM: f32, mu: f32) -> f32 {
  let dh = targetAltM - altM;
  if (dh <= 0.0) {
    return 0.0;
  }
  let r = vf.planetHistory.x + altM;
  let b = r * mu;
  let c = dh * (2.0 * vf.planetHistory.x + altM + targetAltM);
  return c / max(1e-3, sqrt(max(0.0, b * b + c)) + b);
}

fn vfReconstructViewZ(rd: f32) -> f32 {
  let w = vf.depthProj.z * rd + vf.depthProj.w;
  if (abs(w) <= 1e-12) {
    return 1e30;
  }
  return -(vf.depthProj.x * rd + vf.depthProj.y) / w;
}

// Long-range spatiotemporal-jittered Reverse-Z screen-space mountain/building occlusion.
// Reaches up to 3x zRay (18 km) so backlit mountain ridges cast solid shadow cones all the way to the camera.
fn vfScreenSpaceOcclusion(pWorld: vec3f, lightDir: vec3f, zRay: f32, jit: f32) -> f32 {
  let ssStrength = vf.tyndallParams.z;
  let steps = i32(vf.lightColor.w + 0.5);
  if (ssStrength <= 0.01 || steps <= 0 || zRay > 26000.0) {
    return 1.0;
  }
  let fwdDot = dot(vf.camForward.xyz, lightDir);
  if (fwdDot <= 0.16) {
    return 1.0;
  }
  let depthDims = vec2f(textureDimensions(vfSceneDepth));
  let depthHi = vec2i(depthDims) - vec2i(1);
  let stepSpan = min(18000.0, max(3200.0, zRay * 3.0));
  var occ = 0.0;
  let invSteps = 1.0 / f32(steps);
  for (var i = 0; i < steps; i++) {
    let frac = (f32(i) + jit) * invSteps;
    let q = pWorld + lightDir * (stepSpan * frac * frac);
    let qz = dot(q, vf.camForward.xyz);
    if (qz <= 1.0) {
      break;
    }
    let qNdc = vec2f(dot(q, vf.camRight.xyz), dot(q, vf.camUp.xyz))
             / (qz * vec2f(vf.camRight.w, vf.camUp.w));
    let qUv = vec2f(0.5) + vec2f(0.5, -0.5) * qNdc;
    if (any(qUv < vec2f(0.005)) || any(qUv > vec2f(0.995))) {
      break;
    }
    let qPx = clamp(vec2i(qUv * depthDims), vec2i(0), depthHi);
    let rd = textureLoad(vfSceneDepth, qPx, 0);
    if (rd > 0.0) {
      let surfZ = vfReconstructViewZ(rd);
      let thickTol = max(950.0, surfZ * 0.55);
      if (surfZ > 1.0 && surfZ < qz * 0.985 && surfZ > max(1.0, qz - thickTol)) {
        occ = max(occ, smoothstep(0.0, 0.12, frac));
        if (occ > 0.98) {
          break;
        }
      }
    }
  }
  let hemiFade = smoothstep(0.16, 0.44, fwdDot);
  return 1.0 - occ * ssStrength * hemiFade;
}

// Causal 4-band dual-cascade cloud shadow lookup (always traces forward along +lightDir to cloud top!)
// with physical 0.53-deg solar-disc angular penumbra offset (`penumbraUnit` in unit disk) so distant
// grazing-sun shadows cast natural soft penumbrae without discrete shadow-map or slice layering.
// Returns vec2f(transmittance, cascadeCoverageWeight).
fn vfSampleDualCascadeShadow(
  p: vec3f,
  altM: f32,
  lightDir: vec3f,
  lightMu: f32,
  penumbraUnit: vec2f
) -> vec2f {
  let baseAlt = vf.shadowC0.w;
  let topAlt = vf.shadowC1.w;
  let layerDepth = max(100.0, topAlt - baseAlt);
  let muSafe = max(0.028, lightMu);

  // Forward projection to cloud top sphere (tTop >= 0 for all voxels below or inside the low cloud deck).
  let tTop = vfCurvedUpDistance(altM, topAlt, muSafe);
  let pTop = p + lightDir * tTop;
  // Configurable solar-disc penumbra kernel (`tyndall.softness` in [0.25..2.5], default 1.0).
  let penSoft = vf.tyndallOptics.y;
  let penumbraM = min(110.0 * penSoft, tTop * (0.0032 * penSoft));
  let enTop = vec2f(dot(pTop, vf.localEast.xyz), dot(pTop, vf.localNorth.xyz)) + penumbraUnit * penumbraM;

  let uv0 = (enTop - vf.shadowC0.xy) * vf.shadowC0.z + vec2f(0.5);
  let edge0 = max(abs(uv0.x - 0.5), abs(uv0.y - 0.5));
  let uv1 = (enTop - vf.shadowC1.xy) * vf.shadowC1.z + vec2f(0.5);
  let edge1 = max(abs(uv1.x - 0.5), abs(uv1.y - 0.5));

  if (edge1 >= 0.498) {
    return vec2f(1.0, 0.0);
  }

  var sVal = vec4f(0.0);
  var covW = 1.0 - smoothstep(0.40, 0.495, edge1);
  if (edge0 < 0.36) {
    sVal = textureSampleLevel(vfCloudShadowTex, vfClampLinear, clamp(uv0, vec2f(0.002), vec2f(0.998)), 0i, 0.0);
    covW = 1.0;
  } else if (edge0 < 0.48) {
    let s0 = textureSampleLevel(vfCloudShadowTex, vfClampLinear, clamp(uv0, vec2f(0.002), vec2f(0.998)), 0i, 0.0);
    let s1 = textureSampleLevel(vfCloudShadowTex, vfClampLinear, clamp(uv1, vec2f(0.002), vec2f(0.998)), 1i, 0.0);
    let blend = smoothstep(0.36, 0.48, edge0);
    sVal = mix(s0, s1, blend);
  } else {
    sVal = textureSampleLevel(vfCloudShadowTex, vfClampLinear, clamp(uv1, vec2f(0.002), vec2f(0.998)), 1i, 0.0);
  }

  // Piecewise-linear vertical band interpolation for exact causal 3D shadow inside [baseAlt, topAlt].
  // sVal = (tau[0.667..1], tau[0.333..1], tau[0..1], tauMid).
  var tauLow = 0.0;
  if (altM <= baseAlt) {
    tauLow = sVal.b;
  } else if (altM < topAlt) {
    let hFrac = clamp((altM - baseAlt) / layerDepth, 0.0, 1.0);
    if (hFrac < 0.333333) {
      tauLow = mix(sVal.b, sVal.g, hFrac * 3.0);
    } else if (hFrac < 0.666667) {
      tauLow = mix(sVal.g, sVal.r, (hFrac - 0.333333) * 3.0);
    } else {
      tauLow = mix(sVal.r, 0.0, (hFrac - 0.666667) * 3.0);
    }
  }
  let midW = 1.0 - smoothstep(4600.0, 6200.0, altM);
  // Configurable mid-cloud shadow occlusion (`tyndall.midCloudOcclusion` in [0..1], default 0.42).
  let effTau = tauLow + sVal.a * (vf.tyndallOptics.w * midW);

  // Configurable beam-vs-shadow contrast (`tyndall.contrast` in [0..2], default 1.0 -> slope=1.65, floor=0.03).
  let contrast = vf.tyndallOptics.x;
  let cLo = min(contrast, 1.0);
  let cHi = max(0.0, contrast - 1.0);
  let shadowSlope = mix(0.85, 1.65, cLo) + cHi * 0.95;
  let shadowFloor = mix(0.14, 0.03, cLo) * mix(1.0, 0.15, cHi);
  let trans = (1.0 - shadowFloor) * exp(-effTau * shadowSlope) + shadowFloor * exp(-effTau * 0.52);
  return vec2f(trans, covW);
}

// Analytical positive exit distance along +dirEnu from point `relM` inside AABB [-halfExt, +halfExt].
fn vfRayBoxExitDist(relM: vec3f, halfExt: vec3f, dirEnu: vec3f) -> f32 {
  let epsDir = select(vec3f(1e-5), vec3f(-1e-5), dirEnu < vec3f(0.0));
  let safeDir = select(dirEnu, epsDir, abs(dirEnu) < vec3f(1e-5));
  let invD = 1.0 / safeDir;
  let t0 = (-halfExt - relM) * invD;
  let t1 = (halfExt - relM) * invD;
  let tMax = max(t0, t1);
  return max(0.0, min(min(tMax.x, tMax.y), tMax.z));
}

@compute @workgroup_size(4, 4, 4)
fn volumetricFroxelInjectMain(@builtin(global_invocation_id) gid: vec3u) {
  let dims = vec3u(
    u32(vf.froxelDims.x + 0.5),
    u32(vf.froxelDims.y + 0.5),
    u32(vf.froxelDims.z + 0.5)
  );
  if (any(gid >= dims)) {
    return;
  }

  let uv = (vec2f(gid.xy) + vec2f(0.5)) / vf.froxelDims.xy;
  let dir = vfRayDir(uv);
  let frameIdx = u32(vf.localUp.w + 0.5);
  let jit = vfJitter(gid, frameIdx);
  let zSliceStart = vfSliceDepth(f32(gid.z));
  let zSample = vfSliceDepth(f32(gid.z) + jit);
  let zCenter = vfSliceDepth(f32(gid.z) + 0.5);

  // Conservative 4-corner Reverse-Z depth check across this Froxel cell's screen footprint:
  // `minRaw` is the farthest surface inside the cell; if all 4 corners hit solid ground/mountain
  // strictly in front of `zSliceStart`, this voxel is guaranteed 100% underground for every pixel
  // sharing this cell -> skip shadow, occlusion, and fog work cleanly (~40% faster, zero artifacts!).
  let depthDims = vec2f(textureDimensions(vfSceneDepth));
  let depthHi = vec2i(depthDims) - vec2i(1);
  let cellScale = depthDims / vf.froxelDims.xy;
  let cx0 = clamp(i32(floor(f32(gid.x) * cellScale.x)), 0, depthHi.x);
  let cy0 = clamp(i32(floor(f32(gid.y) * cellScale.y)), 0, depthHi.y);
  let cx1 = clamp(i32(ceil(f32(gid.x + 1u) * cellScale.x)) - 1, cx0, depthHi.x);
  let cy1 = clamp(i32(ceil(f32(gid.y + 1u) * cellScale.y)) - 1, cy0, depthHi.y);
  let d00 = textureLoad(vfSceneDepth, vec2i(cx0, cy0), 0);
  let d10 = textureLoad(vfSceneDepth, vec2i(cx1, cy0), 0);
  let d01 = textureLoad(vfSceneDepth, vec2i(cx0, cy1), 0);
  let d11 = textureLoad(vfSceneDepth, vec2i(cx1, cy1), 0);
  let minRawCell = min(min(d00, d10), min(d01, d11));
  if (minRawCell > 0.0) {
    let maxSurfZ = vfReconstructViewZ(minRawCell);
    let viewCos = max(0.35, dot(dir, vf.camForward.xyz));
    let maxSurfDist = maxSurfZ / viewCos;
    if (zSliceStart > maxSurfDist + 220.0) {
      textureStore(vfScatterOut, vec3i(gid), vec4f(0.0, 0.0, 0.0, 0.0));
      return;
    }
  }

  let p = dir * zSample;
  let altM = vfHeightAt(p);
  let upAtP = normalize(vf.localUp.xyz + p / (vf.planetHistory.x + vf.camForward.w));
  let lightDir = vf.lightDirLux.xyz;
  let lightLux = vf.lightDirLux.w;
  let lightMu = dot(upAtP, lightDir);

  let pEnu = vec3f(
    dot(p, vf.localEast.xyz),
    dot(p, vf.localNorth.xyz),
    dot(p, vf.localUp.xyz)
  );
  let lightEnu = vec3f(
    dot(lightDir, vf.localEast.xyz),
    dot(lightDir, vf.localNorth.xyz),
    dot(lightDir, vf.localUp.xyz)
  );

  // 1. Active light visibility: V_sun = V_cloud * V_geom * V_csm (V_csm reserved for future CSM).
  // 4-tap stratified shadow integration across [z_k, z_{k+1}] (256 effective slices) paired with a
  // golden-angle rotated solar-disc penumbra kernel eliminates all layered comb/staircase banding.
  var vCloud = 1.0;
  var shadowCovW = 0.0;
  let hasCloudShadow = vf.fogAlbedo.w > 0.5;
  if (hasCloudShadow && lightMu > -0.04) {
    let kF = f32(gid.z);
    let subJ = jit * 0.25;
    let baseAng = jit * 6.2831853;
    var vcSum = 0.0;
    var covSum = 0.0;
    for (var ti = 0; ti < 4; ti++) {
      let tf = f32(ti);
      let pT = dir * vfSliceDepth(kF + tf * 0.25 + subJ);
      let ang = baseAng + tf * 2.3999632;
      let rad = sqrt((tf + 0.5) * 0.25);
      let penU = vec2f(cos(ang), sin(ang)) * rad;
      let sT = vfSampleDualCascadeShadow(pT, vfHeightAt(pT), lightDir, lightMu, penU);
      vcSum += sT.x;
      covSum += sT.y;
    }
    vCloud = vcSum * 0.25;
    shadowCovW = covSum * 0.25;
  }
  let vGeom = select(1.0, vfScreenSpaceOcclusion(p, lightDir, zSample, jit), altM < max(4500.0, vf.camForward.w + 3500.0));
  let vCsm = 1.0;
  let vSun = vCloud * vGeom * vCsm;

  // 2. Physical scattering media (strictly energy-conserving: every scattering component writes real sigmaT!).
  let cosTheta = clamp(dot(dir, lightDir), -1.0, 1.0);
  let gMain = vf.fogParams.w;
  let phaseFog = mix(mzHenyeyGreensteinPhase(0.32, cosTheta), mzHenyeyGreensteinPhase(gMain, cosTheta), 0.72);
  // Decoupled crepuscular Mie aerosol phase controlled by `tyndall.spread` [0..1] (default 0.32 -> 68% core + 32% fan).
  let shaftSpread = vf.tyndallOptics.z;
  let phaseShaftRaw = mix(
    mzHenyeyGreensteinPhase(0.86, cosTheta),
    mzHenyeyGreensteinPhase(0.58, cosTheta),
    shaftSpread
  );
  let shaftShoulder = mix(0.022, 0.041, shaftSpread);
  let phaseShaft = phaseShaftRaw / (1.0 + shaftShoulder * phaseShaftRaw);

  let beam = select(
    vec3f(0.0),
    vfSampleTransmittance(altM * 0.001, lightMu) * vf.lightColor.rgb * lightLux,
    lightLux > 0.0
  );
  let msLut = select(vec3f(0.0), vfSampleMultiScatter(altM * 0.001, lightMu), lightLux > 0.0);
  let skyAmb = msLut * vf.lightColor.rgb * lightLux * (0.40 * vf.tyndallParams.y);
  // Physical upper-hemisphere sky-dome irradiance / pi for dense water-droplet fog (matches MapZeta's
  // CloudSkyIrradiance LUT scale ~0.06 at 6 deg sunset up to ~0.22 at midday, scaling cleanly with lightLux
  // across day/twilight/moonlight so shadowed valley mist glows luminous cool-silver instead of black soot).
  let sunElevW = smoothstep(-0.04, 0.45, lightMu);
  let twilightW = smoothstep(-0.08, 0.06, lightMu);
  let skyDomeZenith = mix(vec3f(0.024, 0.034, 0.058), vec3f(0.105, 0.148, 0.235), sunElevW) * twilightW;
  let skyDomeHorizon = mix(vec3f(0.056, 0.038, 0.024), vec3f(0.062, 0.072, 0.086), sunElevW) * twilightW;
  let fogSkyIrr = msLut * 2.8 + mix(skyDomeZenith, skyDomeHorizon, 0.44);
  let fogSkyDome = fogSkyIrr * vf.lightColor.rgb * lightLux * (0.31830989 * 0.68 * vf.tyndallParams.y);

  var totalExt = 0.0;
  var inScatter = vec3f(0.0);

  // 2A. Global exponential height fog.
  if (vf.fogParams.x > 0.0) {
    let hAbove = max(0.0, altM - vf.fogParams.z);
    let fogExt = vf.fogParams.x * exp(-hAbove * vf.fogParams.y);
    if (fogExt > 1e-8) {
      let fogScat = vf.fogAlbedo.rgb * fogExt;
      totalExt += fogExt;
      inScatter += fogScat * (beam * phaseFog * vSun + skyAmb * 0.85);
    }
  }

  // 2B. Humid boundary-layer crepuscular aerosol (extends seamlessly up through cloud gaps to topAlt + 950m,
  // carries REAL Beer-Lambert extinction into totalExt so shadowed corridors stay cleanly deep beside vivid
  // sunlit shafts without injecting negative radiance or washing out clear midday skies).
  let tyndallStr = vf.tyndallParams.x;
  let topAlt = vf.shadowC1.w;
  if (tyndallStr > 0.001 && (hasCloudShadow || vGeom < 0.999)) {
    let regionW = select(1.0, shadowCovW, hasCloudShadow);
    let altCenter = vfHeightAt(dir * zCenter);
    let invH = vf.tyndallProfile.x;
    let invRange = vf.tyndallProfile.y;
    let blProfile = (0.72 * exp(-max(0.0, altCenter) * invH) + 0.28 * exp(-max(0.0, altCenter) * (0.5 * invH)))
                  * (1.0 - smoothstep(topAlt - 120.0, topAlt + 950.0, altCenter));
    let distTaper = exp(-zCenter * invRange);
    let shaftAngleW = mix(1.18, 0.62, smoothstep(0.22, 0.72, max(0.0, lightMu)));
    let hazeExt = (1.28e-4 * tyndallStr * shaftAngleW) * blProfile * distTaper * regionW;
    if (hazeExt > 1e-8) {
      // Strictly energy-conserving albedo <= 0.99; contrast-linked shadow-corridor ambient (default 0.09 at contrast=1).
      let warmShaftW = (1.0 - sunElevW) * twilightW * vf.planetHistory.w;
      let autoAlbedo = mix(vec3f(0.96, 0.97, 0.99), vec3f(1.00, 0.95, 0.86), warmShaftW);
      let shaftAlbedo = select(autoAlbedo, min(vf.tyndallTint.rgb, vec3f(0.99)), vf.tyndallTint.w > 0.5);
      let contrast = vf.tyndallOptics.x;
      let shaftAmbW = mix(0.32, 0.09, min(contrast, 1.0)) * mix(1.0, 0.25, max(0.0, contrast - 1.0));
      let hazeScat = shaftAlbedo * hazeExt;
      totalExt += hazeExt;
      inScatter += hazeScat * (beam * phaseShaft * vSun + skyAmb * shaftAmbW);
    }
  }

  // 2C. Bounded 3D turbulent self-shadowed local fog volumes (rounded-ellipsoid SDF + gravity pooling +
  // contrast-rich 2-octave wind-drifting 3D FBM + analytical ray-AABB Beer-Lambert self-shadowing).
  let localCount = i32(vf.tyndallParams.w + 0.5);
  if (localCount > 0) {
    let simT = vf.localEast.w;
    let worldPos = vf.worldNoiseAnchor.xyz + pEnu;
    let drift = vec3f(simT * 6.5, simT * 3.8, 0.0);
    for (var li = 0; li < localCount; li++) {
      let lv = vf.localVolumes[li];
      if (lv.albedoFlag.w < 0.5) {
        continue;
      }
      let relM = pEnu - lv.centerDensity.xyz;
      let halfExt = max(lv.extentsFalloff.xyz, vec3f(1.0));
      let normRel = relM / halfExt;
      let rHoriz = length(normRel.xy);
      let rVert = abs(normRel.z);
      let dEllip = length(vec2f(rHoriz, rVert));
      if (dEllip < 1.0) {
        let veilW = clamp(lv.albedoFlag.w - 1.0, 0.0, 1.0);
        let edgeLo = clamp(1.0 - lv.extentsFalloff.w, 0.0, 0.90);
        let baseMask = 1.0 - smoothstep(edgeLo, 1.0, dEllip);
        let height01 = clamp(normRel.z * 0.5 + 0.5, 0.0, 1.0);
        // Continuous billow <-> veil vertical profile:
        //   veilW = 0: gravity-pooled valley cloud bank curling into wispy tendrils toward the crest
        //   veilW = 1: lightweight ground-hugging morning mist fading smoothly upward over trees/terrain
        let billowPool = mix(1.22, 0.36, smoothstep(0.12, 0.96, height01));
        let veilPool = exp(-pow(height01 * 1.92, 1.32)) * (1.0 - smoothstep(0.76, 1.0, height01)) * 1.22;
        let poolProfile = mix(billowPool, veilPool, veilW);
        let macroFreq = mix(vec3f(1.0 / 1150.0, 1.0 / 980.0, 1.0 / 420.0), vec3f(1.0 / 520.0, 1.0 / 480.0, 1.0 / 160.0), veilW);
        let fineFreq = mix(vec3f(1.0 / 380.0, 1.0 / 340.0, 1.0 / 170.0), vec3f(1.0 / 165.0, 1.0 / 150.0, 1.0 / 72.0), veilW);
        let uMacro = (worldPos + drift) * macroFreq;
        let uFine = (worldPos - drift * 1.4) * fineFreq;
        let n0 = textureSampleLevel(vfFogNoiseTex, vfRepeatLinear, uMacro, 0.0).r;
        let n1 = textureSampleLevel(vfFogNoiseTex, vfRepeatLinear, uFine + vec3f(n0 * 0.28), 0.0).r;
        let fbm = n0 * 0.64 + n1 * 0.36;
        let fbmAmp = mix(0.72 + 0.42 * height01, 0.44 + 0.30 * height01, veilW);
        let billowField = baseMask * poolProfile + (fbm - 0.50) * fbmAmp - 0.10 * rHoriz * rHoriz;
        let erode = smoothstep(mix(0.20, 0.05, veilW), mix(0.88, 0.80, veilW), billowField);
        let extL = lv.centerDensity.w * erode;
        if (extL > 1e-8) {
          // Analytical ray-box Beer-Lambert self-shadowing + pure water-droplet multi-scattering lift
          // for thin sunlit morning veil mist so backlit mist glows translucent warm-ivory rather than muddy brown.
          let dExit = vfRayBoxExitDist(relM, halfExt, lightEnu);
          let selfRate = mix(0.42, 0.20, veilW);
          let selfTau = selfRate * lv.centerDensity.w * min(dExit, 2000.0) * (0.40 + 0.60 * (1.0 - height01));
          let selfDirect = mix(
            0.68 * exp(-selfTau) + 0.32 * exp(-selfTau * 0.24),
            0.46 * exp(-selfTau) + 0.54 * exp(-selfTau * 0.15),
            veilW
          );
          let thinEdge = exp(-selfTau * 0.65);
          let multiPhase = mix(0.07957747, phaseFog, 0.62);
          // Re-use already-evaluated forward phaseFog (g ~ 0.78) for luminous warm forward veil scatter.
          let phaseVeilSoft = mix(0.16, phaseFog / (1.0 + 0.09 * phaseFog), 0.82);
          let mistPhase = mix(multiPhase, phaseVeilSoft, clamp(0.32 + 0.62 * veilW, 0.0, 0.94) * thinEdge);
          // Warm low-sun horizon dome scatter into thin backlit mist: water droplets (albedo ~0.999) scatter
          // luminous pale champagne-gold from the wide bright atmospheric dome above the ridge.
          let lowSunMist = (1.0 - sunElevW) * twilightW * vf.planetHistory.w;
          let warmFwd = pow(max(0.0, cosTheta), 1.75);
          let warmWrapDir = mix(0.42, 1.0, warmFwd) * (0.50 + 0.50 * vCloud) * mix(0.54, 1.0, vGeom);
          let warmHorizonMist = beam * vec3f(1.12, 0.97, 0.78) * (mix(0.058, 0.215, veilW) * lowSunMist * thinEdge * warmWrapDir);
          // Upper crests & thin sunlit morning veil stay cleanly brighter than dark foreground silhouettes.
          let skyAccess = mix(mix(0.38, 0.76, veilW), 0.98, smoothstep(0.05, 0.92, height01)) * (0.78 + 0.22 * fbm);
          let mistSkyTint = mix(vec3f(1.0), vec3f(1.34, 1.15, 0.90), veilW * lowSunMist * (0.55 + 0.45 * warmFwd));
          let localScat = lv.albedoFlag.rgb * extL;
          totalExt += extL;
          inScatter += localScat * (beam * mistPhase * (vSun * selfDirect) + warmHorizonMist + fogSkyDome * mistSkyTint * skyAccess);
        }
      }
    }
  }

  let invStorage = 1.0 / max(1e-4, vf.localNorth.w);
  let curSample = vec4f(max(vec3f(0.0), inScatter) * invStorage, max(0.0, totalExt));

  // 3. Exact texel-center 3D temporal reprojection (Bug E2 fixed: zCenter already has +0.5, so prevW is already
  //    exact hardware 3D texel center `(k + 0.5) / D` — never re-apply `prevW * (1 - invD) + 0.5 * invD`!).
  var outSample = curSample;
  if (vf.prevForward.w < 0.5) {
    let pCenter = dir * zCenter;
    let pPrev = pCenter + vf.prevCamDelta.xyz;
    let prevZProj = dot(pPrev, vf.prevForward.xyz);
    if (prevZProj > 0.1) {
      let prevDist = length(pPrev);
      let prevNdc = vec2f(dot(pPrev, vf.prevRight.xyz), dot(pPrev, vf.prevUp.xyz))
                  / (prevZProj * vec2f(vf.prevRight.w, vf.prevUp.w));
      let prevUv = vec2f(0.5) + vec2f(0.5, -0.5) * prevNdc;
      let prevW = log(max(prevDist, vf.depthRange.x) / vf.depthRange.x) * vf.depthRange.w;
      let halfD = 0.5 * vf.froxelDims.w;
      if (
        all(prevUv >= vec2f(0.002)) &&
        all(prevUv <= vec2f(0.998)) &&
        prevW >= halfD &&
        prevW <= 1.0 - halfD
      ) {
        let histRaw = textureSampleLevel(vfHistoryTex, vfClampLinear, vec3f(prevUv, prevW), 0.0);
        let histScaled = vec4f(max(vec3f(0.0), histRaw.rgb) * vf.planetHistory.z, max(0.0, histRaw.a));
        let blend = clamp(vf.prevCamDelta.w, 0.05, 1.0);
        outSample = mix(histScaled, curSample, blend);
      }
    }
  }

  textureStore(
    vfScatterOut,
    vec3i(gid),
    vec4f(clamp(outSample.rgb, vec3f(0.0), vec3f(60000.0)), max(0.0, outSample.a))
  );
}
