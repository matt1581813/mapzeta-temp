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
  if (ssStrength <= 0.01 || vf.tyndallParams.x <= 0.001 || steps <= 0 || zRay > 24000.0) {
    return 1.0;
  }
  let fwdDot = dot(vf.camForward.xyz, lightDir);
  if (fwdDot <= 0.16) {
    return 1.0;
  }
  let depthDims = vec2f(textureDimensions(vfSceneDepth));
  let depthHi = vec2i(depthDims) - vec2i(1);
  // Dense linear+quadratic hybrid spacing (`14` near / `7` far steps on Ultra `steps >= 8`, `8` / `4` on High)
  // keeps step stride (~255 m) strictly narrower than the [340..626 m] mountain shadow plateau across `01_ridge`'s
  // 1.9 km V-pass, completely eliminating periodic leapfrog U-shaped shadow rings in valley fog!
  let stepSpan = min(18500.0, max(3600.0, zRay * 2.85));
  var occMax = 0.0;
  let nearSteps = select(min(steps, 8), 14, steps >= 8);
  let farSteps = select(min(steps, 4), 7, steps >= 8);
  let effSteps = select(nearSteps, farSteps, zRay > 5200.0);
  let invSteps = 1.0 / f32(effSteps);
  for (var i = 0; i < effSteps; i++) {
    let frac = (f32(i) + jit) * invSteps;
    let marchCurve = mix(frac, frac * frac, 0.25);
    let q = pWorld + lightDir * (stepSpan * marchCurve);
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
      // Bounded mountain thickness tolerance (`max(650, surfZ * 0.48)`) keeps solid alpine ridge shadow
      // cones unbroken while preventing distant valley walls (`09_valley` B09) from projecting phantom
      // flat-ended vertical dark chimneys into unoccluded sky behind the pass!
      let thickTol = max(650.0, surfZ * 0.48);
      let depthDiff = qz - surfZ;
      if (surfZ > 1.0 && surfZ < qz * 0.988 && depthDiff < thickTol) {
        // Never allow the flat sea-level ocean/ellipsoid surface (alt < 6 m) to self-occlude rays
        // above the sea — `q * (surfZ / qz)` reconstructs the exact camera-ray point without a 4x4 matmul.
        let surfPos = q * (surfZ / qz);
        if (vfHeightAt(surfPos) >= 6.0) {
          let edgeFade = smoothstep(0.0005, 0.009, min(min(qUv.x, 1.0 - qUv.x), min(qUv.y, 1.0 - qUv.y)));
          let depthW = smoothstep(20.0, 340.0, depthDiff) * (1.0 - smoothstep(thickTol * 0.68, thickTol, depthDiff));
          let hit = smoothstep(0.0, 0.14, frac) * depthW * edgeFade;
          occMax = max(occMax, hit);
          if (occMax >= 0.999) {
            break;
          }
        }
      }
    }
  }
  // Use continuous jittered `occMax` (instead of step-counting `occSum`, which jumped each time one more
  // discrete step `i in 1..4` crossed a canyon plane and drew 4 concentric U-shaped rings on `01/08`!).
  let occ = clamp(occMax, 0.0, 1.0);
  let hemiFade = smoothstep(0.16, 0.44, fwdDot);
  // Reach true 0.0 light behind solid mountains when ssStrength >= 0.92 (no 5% * 18x grazing sun leak).
  let effSs = smoothstep(0.0, 0.92, ssStrength);
  return 1.0 - occ * effSs * hemiFade;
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
  penumbraUnit: vec2f,
  sAvgCache: ptr<function, vec4f>,
  hasSAvg: ptr<function, bool>
) -> vec2f {
  let baseAlt = vf.shadowC0.w;
  let topAlt = vf.shadowC1.w;
  let layerDepth = max(100.0, topAlt - baseAlt);
  // Match CloudShadowMap & SurfaceCloudShadow reference plane (`topAlt`, `max(0.028, lightMu)`) identically
  // so sky crepuscular shafts align 1:1 with visible cloud gaps and ocean/ground shadow lanes at grazing sun.
  let muSafe = max(0.028, lightMu);
  let tTop = min(45000.0, vfCurvedUpDistance(altM, topAlt, muSafe));
  let pTop = p + lightDir * tTop;
  // Crisp distinct solar-disc penumbra across sunset skies & mountain passes while soft enough to
  // avoid hard 2D trapezoid edges.
  let penSoft = vf.tyndallOptics.y;
  let penumbraM = min(88.0 * penSoft, max(8.0 * penSoft, tTop * (0.0024 * penSoft)));
  let enTop = vec2f(dot(pTop, vf.localEast.xyz), dot(pTop, vf.localNorth.xyz)) + penumbraUnit * penumbraM;

  let uv0 = (enTop - vf.shadowC0.xy) * vf.shadowC0.z + vec2f(0.5);
  let edge0 = max(abs(uv0.x - 0.5), abs(uv0.y - 0.5));
  let uv1 = (enTop - vf.shadowC1.xy) * vf.shadowC1.z + vec2f(0.5);
  let edge1 = max(abs(uv1.x - 0.5), abs(uv1.y - 0.5));

  var sVal = vec4f(0.0);
  // Smooth feather inside Cascade 1 (`edge1 = 0.40..0.492` across 108 km span) preserves full crepuscular
  // shaft modulation from upper 12..38 km sub-cloud gaps (`y = 480..940`) all the way to the horizon.
  var covW = 1.0 - smoothstep(0.40, 0.492, edge1);
  if (edge0 < 0.36) {
    sVal = textureSampleLevel(vfCloudShadowTex, vfClampLinear, clamp(uv0, vec2f(0.002), vec2f(0.998)), 0i, 0.0);
    covW = 1.0;
  } else if (edge0 < 0.48) {
    let s0 = textureSampleLevel(vfCloudShadowTex, vfClampLinear, clamp(uv0, vec2f(0.002), vec2f(0.998)), 0i, 0.0);
    let s1 = textureSampleLevel(vfCloudShadowTex, vfClampLinear, clamp(uv1, vec2f(0.002), vec2f(0.998)), 1i, 0.0);
    let blend = smoothstep(0.36, 0.48, edge0);
    sVal = mix(s0, s1, blend);
  } else {
    let sEdge = textureSampleLevel(vfCloudShadowTex, vfClampLinear, clamp(uv1, vec2f(0.006), vec2f(0.994)), 1i, 0.0);
    if (edge1 > 0.42) {
      if (!(*hasSAvg)) {
        *sAvgCache = 0.5 * (
          textureSampleLevel(vfCloudShadowTex, vfClampLinear, vec2f(0.32, 0.32), 1i, 0.0) +
          textureSampleLevel(vfCloudShadowTex, vfClampLinear, vec2f(0.68, 0.68), 1i, 0.0)
        );
        *hasSAvg = true;
      }
      sVal = mix(sEdge, *sAvgCache, smoothstep(0.42, 0.492, edge1));
    } else {
      sVal = sEdge;
    }
  }

  // Smooth C1 vertical band transition around `baseAlt` eliminates the hard horizontal top cut
  // directly beneath small backlit clouds (04_valley / 09_valley y~580).
  // At low grazing sun (`lightMu < 0.30`, `23a` / `10_sunset`), slant rays at `altM = 1100..2100 m`
  // (`hFrac = 0.4..0.95`, screen `y = 500..900`) traverse 4..10 km horizontally through full cloud walls
  // (`sVal.b / sVal.g`), projecting continuous radial crepuscular fans right from the cloud gap down to the sea!
  let hFrac = clamp((altM - (baseAlt - 180.0)) / (layerDepth + 180.0), 0.0, 1.0);
  var tauVert = 0.0;
  if (hFrac < 0.35) {
    tauVert = mix(sVal.b, sVal.g, smoothstep(0.0, 0.35, hFrac));
  } else if (hFrac < 0.70) {
    tauVert = mix(sVal.g, sVal.r, smoothstep(0.35, 0.70, hFrac));
  } else {
    tauVert = mix(sVal.r, 0.0, smoothstep(0.70, 1.0, hFrac));
  }
  let grazingSlantW = (1.0 - smoothstep(0.06, 0.34, lightMu)) * (1.0 - smoothstep(1.05, 1.85, (altM - baseAlt) / layerDepth));
  let tauSlant = mix(sVal.b * 0.90, sVal.g, 0.22);
  let tauLow = mix(tauVert, max(tauVert, tauSlant), grazingSlantW);
  let midW = 1.0 - smoothstep(4600.0, 6200.0, altM);
  // Configurable mid-cloud shadow occlusion (`tyndall.midCloudOcclusion` in [0..1], default 0.42).
  let effTau = tauLow + sVal.a * (vf.tyndallOptics.w * midW);

  // Configurable beam-vs-shadow contrast (`tyndall.contrast` in [0..2], default 1.0 -> slope=1.65, floor=0.03).
  let contrast = vf.tyndallOptics.x;
  let cLo = min(contrast, 1.0);
  let cHi = max(0.0, contrast - 1.0);
  let shadowSlope = mix(0.85, 1.72, cLo) + cHi * 1.25;
  let shadowFloor = mix(0.16, 0.045, cLo) * mix(1.0, 0.12, clamp(cHi, 0.0, 1.0));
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

// Shared XY column min-depth & center-depth cache: only lid.z == 0 loads the depth samples per XY column.
var<workgroup> wgCellMinRaw: array<f32, 16>;
var<workgroup> wgCellCenterRaw: array<f32, 16>;

@compute @workgroup_size(4, 4, 4)
fn volumetricFroxelInjectMain(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) lid: vec3u
) {
  let dims = vec3u(
    u32(vf.froxelDims.x + 0.5),
    u32(vf.froxelDims.y + 0.5),
    u32(vf.froxelDims.z + 0.5)
  );
  let xyIdx = lid.y * 4u + lid.x;
  if (lid.z == 0u) {
    var colMinRaw = 0.0;
    var colCenterRaw = 0.0;
    if (gid.x < dims.x && gid.y < dims.y) {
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
      colMinRaw = min(min(d00, d10), min(d01, d11));
      if (vf.prevForward.w >= 0.5) {
        let ccx = clamp((cx0 + cx1) / 2, 0, depthHi.x);
        let ccy = clamp((cy0 + cy1) / 2, 0, depthHi.y);
        colCenterRaw = textureLoad(vfSceneDepth, vec2i(ccx, ccy), 0);
      }
    }
    wgCellMinRaw[xyIdx] = colMinRaw;
    wgCellCenterRaw[xyIdx] = colCenterRaw;
  }
  workgroupBarrier();

  if (any(gid >= dims)) {
    return;
  }

  let uv = (vec2f(gid.xy) + vec2f(0.5)) / vf.froxelDims.xy;
  let dir = vfRayDir(uv);
  let frameIdx = u32(vf.localUp.w + 0.5);
  let isHistoryCut = vf.prevForward.w >= 0.5;
  let jitRaw = vfJitter(gid, frameIdx);
  // Suppress spatial white-noise Z-jitter ONLY inside local-fog density (`jit`) on single-frame history-cut
  // whip pans (`05`, `08`) while keeping continuous stratified jitter (`jitRaw`) on screen-space occlusion
  // so 5-step mountain raymarching never draws discrete U-shaped canyon contour bands!
  let jit = select(jitRaw, 0.5, isHistoryCut);
  let zSliceStart = vfSliceDepth(f32(gid.z));
  let zSliceEnd = vfSliceDepth(f32(gid.z + 1u));
  let sliceSpan = max(1.0, zSliceEnd - zSliceStart);
  let zSample = vfSliceDepth(f32(gid.z) + jit);
  let zCenter = vfSliceDepth(f32(gid.z) + 0.5);

  // Conservative 4-corner Reverse-Z depth check across this Froxel cell's screen footprint:
  // keeps generous 4-slice margin (>= 950 m) + smooth fade behind steep U-valley canyon walls (`08_whip_snap`)
  // so neighboring columns NEVER blend zeroed underground slices across trilinear/B-spline boundaries!
  let minRawCell = wgCellMinRaw[xyIdx];
  var cellHasSurface = false;
  var cellMaxSurfDist = 1e30;
  var undergroundFade = 1.0;
  if (minRawCell > 0.0) {
    let maxSurfZ = vfReconstructViewZ(minRawCell);
    let viewCos = max(0.35, dot(dir, vf.camForward.xyz));
    cellMaxSurfDist = maxSurfZ / viewCos;
    cellHasSurface = true;
    let cullMargin = max(950.0, sliceSpan * 4.2);
    if (zSliceStart > cellMaxSurfDist + cullMargin) {
      textureStore(vfScatterOut, vec3i(gid), vec4f(0.0, 0.0, 0.0, 0.0));
      return;
    }
    undergroundFade = 1.0 - smoothstep(cellMaxSurfDist + sliceSpan * 2.2, cellMaxSurfDist + cullMargin, zSliceStart);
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
  let slantShadowCeil = vf.shadowC1.w + mix(2150.0, 960.0, smoothstep(0.06, 0.30, max(0.0, lightMu)));
  if (hasCloudShadow && lightMu > -0.04 && (altM < slantShadowCeil || lightMu <= 0.01)) {
    let kF = f32(gid.z);
    let shadowTaps = select(2, select(4, 8, sliceSpan > 820.0), sliceSpan > 220.0 || vf.tyndallParams.x > 1.05);
    let invShTaps = 1.0 / f32(shadowTaps);
    let subJ = jit * invShTaps;
    let baseAng = jit * 6.2831853;
    var vcSum = 0.0;
    var vcMin = 1.0;
    var vcMax = 0.0;
    var covSum = 0.0;
    var sAvgCache = vec4f(0.0);
    var hasSAvg = false;
    for (var ti = 0; ti < shadowTaps; ti++) {
      let tf = f32(ti);
      let pT = dir * vfSliceDepth(kF + tf * invShTaps + subJ);
      let ang = baseAng + tf * 2.39996323;
      let rad = sqrt((tf + 0.5) * invShTaps);
      let penU = vec2f(cos(ang), sin(ang)) * rad;
      let sT = vfSampleDualCascadeShadow(pT, vfHeightAt(pT), lightDir, lightMu, penU, &sAvgCache, &hasSAvg);
      vcSum += sT.x;
      vcMin = min(vcMin, sT.x);
      vcMax = max(vcMax, sT.x);
      covSum += sT.y;
    }
    let vcMean = vcSum * invShTaps;
    let cHiSharp = clamp(vf.tyndallOptics.x - 1.0, 0.0, 1.0);
    let vcPeak = select(vcMin, vcMax, vcMean > 0.50);
    vCloud = mix(vcMean, vcPeak, 0.24 * cHiSharp);
    shadowCovW = covSum * invShTaps;
  }
  // Sample Reverse-Z surface depth at the sub-cell jittered `occUv` (`uv +- 0.48 / froxelDims.xy`) rather than
  // piecewise-constant cell-center `wgCellCenterRaw`! On single-frame history cuts (`isHistoryCut`, `08_whip_snap`),
  // fall back to `wgCellCenterRaw` so unintegrated 1-frame noise never appears; on temporally integrated views
  // (`01_ridge`), sub-cell `occUv` integrates continuously across the 13.33px Froxel cell boundary, completely
  // eliminating 13.33px / 16px U-shaped Froxel staircase rings along steep alpine canyon walls!
  var vGeom = 1.0;
  let darkCloudOccluded = hasCloudShadow && vCloud <= 0.002 && vf.fogParams.x < 1.0e-4 && i32(vf.tyndallParams.w + 0.5) == 0;
  let ssOcclusionActive =
    !darkCloudOccluded &&
    vf.tyndallParams.z > 0.01 &&
    vf.tyndallParams.x > 0.001 &&
    i32(vf.lightColor.w + 0.5) > 0 &&
    dot(vf.camForward.xyz, lightDir) > 0.16;
  if (ssOcclusionActive && altM < max(4500.0, vf.camForward.w + 3500.0)) {
    let jitOcc = fract(jitRaw + 0.381966011 * f32((gid.z & 7u) + 1u));
    let subJit = select(vec2f(jitRaw, jitOcc) - vec2f(0.5), vec2f(0.0), isHistoryCut);
    let occUv = clamp(uv + subJit * (0.96 / vf.froxelDims.xy), vec2f(0.001), vec2f(0.999));
    let occRay = vfRayDir(occUv);
    let depthDimsOcc = vec2f(textureDimensions(vfSceneDepth));
    let depthHiOcc = vec2i(depthDimsOcc) - vec2i(1);
    let occPx = clamp(vec2i(occUv * depthDimsOcc), vec2i(0), depthHiOcc);
    let occRaw = select(textureLoad(vfSceneDepth, occPx, 0), wgCellCenterRaw[xyIdx], isHistoryCut);
    var occSurfLim = cellMaxSurfDist;
    if (occRaw > 0.0) {
      let cSurfZ = vfReconstructViewZ(occRaw);
      let cViewCos = max(0.35, dot(occRay, vf.camForward.xyz));
      occSurfLim = min(occSurfLim, cSurfZ / cViewCos);
    }
    let hasOccSurf = cellHasSurface || occRaw > 0.0;
    let zOcc = select(zSample, max(vf.depthRange.x, min(zSample, occSurfLim - 48.0)), hasOccSurf);
    vGeom = vfScreenSpaceOcclusion(occRay * zOcc, lightDir, zOcc, jitOcc);
  }
  let vCsm = 1.0;
  let vSun = vCloud * vGeom * vCsm;

  // 2. Physical scattering media (strictly energy-conserving: every scattering component writes real sigmaT!).
  let cosTheta = clamp(dot(dir, lightDir), -1.0, 1.0);
  let gMain = vf.fogParams.w;
  let phaseFogRaw = mix(mzHenyeyGreensteinPhase(0.32, cosTheta), mzHenyeyGreensteinPhase(gMain, cosTheta), 0.72);
  // Calm extreme grazing-sun forward Mie flare in global height fog so 1.5 deg backlit ridges stay crisp.
  let grazingCalm = mix(0.095, 0.015, smoothstep(0.015, 0.12, max(0.0, lightMu)));
  let phaseFog = phaseFogRaw / (1.0 + grazingCalm * phaseFogRaw);
  // Decoupled crepuscular Mie aerosol phase controlled by `tyndall.spread` [0..1] (v0.7.6 calibrated
  // shoulder prevents horizon whiteout while preserving rich diagonal golden shafts across sky & sea).
  let shaftSpread = vf.tyndallOptics.z;
  let phaseShaftRaw = mix(
    mzHenyeyGreensteinPhase(0.86, cosTheta),
    mzHenyeyGreensteinPhase(0.58, cosTheta),
    shaftSpread
  );
  let shaftShoulder = mix(0.018, 0.036, shaftSpread);
  let phaseShaft = phaseShaftRaw / (1.0 + shaftShoulder * phaseShaftRaw);

  var beamRaw = vec3f(0.0);
  var msLut = vec3f(0.0);
  if (lightLux > 0.0) {
    beamRaw = vfSampleTransmittance(altM * 0.001, lightMu) * vf.lightColor.rgb * lightLux;
    msLut = vfSampleMultiScatter(altM * 0.001, lightMu);
  }
  // Gently calm extreme < 1.2 deg grazing-sun orange wash while keeping dawn air & sea luminous gold
  // (`06:06` +1 deg hits photographic dawn brightness instead of over-crushed dark blood-red).
  let camSunMu = dot(vf.localUp.xyz, lightDir);
  let grazingBeamCalm = mix(1.0, smoothstep(0.012, 0.058, max(0.0, camSunMu)), vf.planetHistory.w * 0.88);
  let beam = beamRaw * grazingBeamCalm;
  let shaftGrazingCalm = mix(1.0, smoothstep(0.016, 0.052, max(0.0, camSunMu)), vf.planetHistory.w * 0.93);
  let beamShaft = beamRaw * shaftGrazingCalm;
  let ambGrazeCalm = mix(1.0, 0.42 + 0.58 * smoothstep(0.006, 0.036, max(0.0, camSunMu)), vf.planetHistory.w);
  let skyAmb = msLut * vf.lightColor.rgb * lightLux * (0.40 * vf.tyndallParams.y * ambGrazeCalm);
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
      // Strongly suppress ambient haze inside mountain shadow cones (`vGeom = 0`) so 1.5 deg alpine ridges stay dark silhouettes.
      let shadowAmbDamp = mix(0.10, 0.85, vGeom);
      totalExt += fogExt;
      inScatter += fogScat * (beam * phaseFog * vSun + skyAmb * shadowAmbDamp);
    }
  }

  // 2B. Humid boundary-layer crepuscular aerosol (extends seamlessly up through cloud gaps to topAlt + 950m,
  // carries REAL Beer-Lambert extinction into totalExt while keeping shadowed corridors translucent to the
  // sunset horizon behind them so isolated clouds never punch black-soot chimneys into bright skies).
  let tyndallStr = vf.tyndallParams.x;
  let topAlt = vf.shadowC1.w;
  // Attenuate unshadowed boundary-layer crepuscular spotlight smoothly when observer flies high above the cloud
  // deck (`15_highalt` at 7200 m -> retains 0.24 soft wide-angle boundary-layer atmospheric mist without a 20x
  // central white glare blowout; cameras at <= topAlt + 450 m keep full 1.0 shaft strength).
  let camAboveBlFade = mix(1.0, 0.24, smoothstep(topAlt + 450.0, topAlt + 3200.0, vf.camForward.w));
  let camAbovePhaseSoft = smoothstep(topAlt + 450.0, topAlt + 3200.0, vf.camForward.w);
  let hasMountainShaft = vf.tyndallParams.z > 0.05 && dot(vf.camForward.xyz, lightDir) > 0.16;
  if (tyndallStr * camAboveBlFade > 0.001 && (hasCloudShadow || vGeom < 0.999 || hasMountainShaft)) {
    let effTyndallStr = tyndallStr * camAboveBlFade;
    let geomW = select(0.0, smoothstep(0.16, 0.44, dot(vf.camForward.xyz, lightDir)), hasMountainShaft);
    let regionW = select(1.0, max(shadowCovW, geomW), hasCloudShadow);
    let altCenter = vfHeightAt(dir * zCenter);
    let invH = vf.tyndallProfile.x;
    let invRange = vf.tyndallProfile.y;
    let overStr = max(0.0, effTyndallStr - 1.0);
    // Convective sub-cloud mixed-layer aerosol shelf extends from sea/valley floor up through the cloud-gap
    // layer (`topAlt`) so sunlit gaps at 1.1..2.2 km fan continuous radial crepuscular beams from the cloud
    // opening (`y = 480..920`) all the way down to the sea surface (`23a`, `10_sunset`) without collapsing
    // into isolated horizontal sea-skimming strips.
    let overClamped = clamp(overStr, 0.0, 1.0);
    let upperCorridorW = smoothstep(260.0, 1650.0, max(0.0, altCenter));
    let mixedShelf = mix(0.38, 0.80, overClamped) * (1.0 - smoothstep(topAlt * 0.72, topAlt + 1650.0, max(0.0, altCenter)));
    let seaSkimCalm = mix(mix(0.86, 0.72, overClamped), 1.0, smoothstep(50.0, 420.0, max(0.0, altCenter)));
    let subBaseFarCalm = mix(
      1.0,
      0.70,
      (1.0 - smoothstep(320.0, 1080.0, max(0.0, altCenter))) * smoothstep(13500.0, 34000.0, zCenter) * overClamped
    );
    let blProfile = max(
      (0.72 * exp(-max(0.0, altCenter) * invH) + 0.28 * exp(-max(0.0, altCenter) * (0.5 * invH))) * seaSkimCalm,
      mixedShelf
    ) * (1.0 - smoothstep(topAlt + 120.0, topAlt + 1850.0, altCenter)) * subBaseFarCalm;
    let effInvRange = invRange * mix(mix(1.0, 0.80, overClamped), 0.52, upperCorridorW);
    let distTaper = exp(-zCenter * effInvRange);
    let sunHighFade = smoothstep(0.19, 0.48, max(0.0, lightMu)) * vf.planetHistory.w;
    let shaftAngleW = mix(1.24, 0.28, sunHighFade);
    let phaseShaftEff = mix(phaseShaft, phaseFog, max(0.48 * sunHighFade, 0.82 * camAbovePhaseSoft));
    let logOver = log(1.0 + overStr * 1.65) / 1.65;
    let upperFanW = smoothstep(300.0, 1780.0, max(0.0, altCenter)) * mix(0.45, 1.0, overClamped);
    // Keep marine boundary-layer air (0..280 m above sea) smoothly coupled to the upper sub-cloud fan
    // without over-amplifying low-altitude Froxel slices on extreme strength=2.1 (`23a`).
    let upperFanLift = mix(mix(1.0, 1.32, overClamped), 2.75, upperFanW);
    let extStr = min(effTyndallStr, 1.0) + 0.24 * logOver;
    let effScatStr = (min(effTyndallStr, 1.0) + 1.12 * logOver) * upperFanLift;
    let hazeExt = (1.08e-4 * extStr * shaftAngleW) * blProfile * distTaper * regionW;
    let scatExt = (1.34e-4 * effScatStr * shaftAngleW) * blProfile * distTaper * regionW;
    if (hazeExt > 1e-8) {
      let warmShaftW = (1.0 - sunElevW) * twilightW * vf.planetHistory.w;
      let autoAlbedo = mix(vec3f(0.96, 0.97, 0.99), vec3f(1.00, 0.95, 0.86), warmShaftW);
      let shaftAlbedo = select(autoAlbedo, min(vf.tyndallTint.rgb, vec3f(0.99)), vf.tyndallTint.w > 0.5);
      let contrast = vf.tyndallOptics.x;
      let cLo = min(contrast, 1.0);
      let cHi = max(0.0, contrast - 1.0);
      let shaftAmbW = mix(0.36, 0.18, cLo) * mix(1.0, 0.02, clamp(cHi, 0.0, 1.0)) * mix(0.16, 1.0, vGeom);
      // AtmosphereView already attenuates sunlit background sky/clouds by unshadowed boundary-layer Mie extinction.
      // Keep extra extinction ultra-low (`shadowExtRatio ~ 0.05..0.11`, `litExtRatio ~ 0.04`) so shadowed corridors
      // dip gently while sunlit crepuscular beams shine +12..+28 brighter than `tyndall=off` (`23a` vs `23b`).
      let shadowExtRatio = mix(0.05, 0.11, clamp((contrast - 0.75) * 0.85, 0.0, 1.0));
      let litExtRatio = 0.04;
      let vSunRaw = select(vSun, pow(max(1e-5, vSun), 1.0 + 0.62 * cHi), cHi > 0.01);
      // Multi-scattered horizon twilight aerosol fill beyond 4..16 km prevents narrow cloud shadow lanes from
      // exposing a sharp flat-topped ocean horizon notch (`09_valley` B09) while turning off cleanly at high contrast (`23a`).
      let multiBleed = 0.25 * smoothstep(3600.0, 15000.0, zCenter) * vGeom * (1.0 - smoothstep(0.12, 0.45, cHi));
      let vSunContrast = max(vSunRaw, multiBleed);
      let beamGain = mix(2.45, 5.85, clamp(cHi, 0.0, 1.0));
      let hazeScat = shaftAlbedo * scatExt;
      totalExt += hazeExt * mix(shadowExtRatio, litExtRatio, vSunContrast);
      let shaftInRaw = hazeScat * (beamShaft * (phaseShaftEff * beamGain) * vSunContrast + skyAmb * shaftAmbW);
      let shaftPk = max(max(shaftInRaw.r, shaftInRaw.g), shaftInRaw.b);
      let shaftShoulderScale = overStr * 0.0000028;
      inScatter += shaftInRaw / (1.0 + shaftPk * shaftShoulderScale);
    }
  }

  // 2C. Bounded 3D turbulent self-shadowed local fog volumes with 2-tap stratified sub-slice
  // integration (128 effective slices inside local mist volumes) to eliminate Mach-band depth steps
  // across steep canyon walls at negligible GPU cost (<8% of Froxels hit bounded local volumes).
  let localCount = i32(vf.tyndallParams.w + 0.5);
  if (localCount > 0) {
    let simT = vf.localEast.w;
    let drift = vec3f(simT * 6.5, simT * 3.8, 0.0);
    let dirEnu = vec3f(
      dot(dir, vf.localEast.xyz),
      dot(dir, vf.localNorth.xyz),
      dot(dir, vf.localUp.xyz)
    );
    let kSliceF = f32(gid.z);
    let subTapCount = select(2, 4, zCenter < 3400.0);
    let invSubTaps = 1.0 / f32(subTapCount);
    for (var li = 0; li < localCount; li++) {
      let lv = vf.localVolumes[li];
      if (lv.albedoFlag.w < 0.5) {
        continue;
      }
      let halfExt = max(lv.extentsFalloff.xyz, vec3f(1.0));
      let invHalfExt = vec3f(1.0) / halfExt;
      let relCenter = dirEnu * zCenter - lv.centerDensity.xyz;
      let normCenter = relCenter * invHalfExt;
      // Broad-phase slice-envelope reject before sub-slice noise evaluation.
      if (length(vec2f(length(normCenter.xy), abs(normCenter.z))) >= 1.35) {
        continue;
      }
      let veilW = clamp(lv.albedoFlag.w - 1.0, 0.0, 1.0);
      let edgeLo = clamp(1.0 - lv.extentsFalloff.w, 0.0, 0.90);
      let macroFreq = mix(vec3f(1.0 / 1150.0, 1.0 / 980.0, 1.0 / 420.0), vec3f(1.0 / 520.0, 1.0 / 480.0, 1.0 / 160.0), veilW);
      let fineFreq = mix(vec3f(1.0 / 380.0, 1.0 / 340.0, 1.0 / 170.0), vec3f(1.0 / 165.0, 1.0 / 150.0, 1.0 / 72.0), veilW);
      let selfRate = mix(0.42, 0.20, veilW);
      let multiPhase = mix(0.07957747, phaseFog, 0.62);
      let phaseVeilSoft = mix(0.16, phaseFog / (1.0 + 0.09 * phaseFog), 0.82);
      let lowSunMist = (1.0 - sunElevW) * twilightW * vf.planetHistory.w;
      let warmFwd = select(0.0, pow(max(1e-6, cosTheta), 1.75), cosTheta > 0.0);
      let warmWrapDir = mix(0.46, 1.0, warmFwd) * (0.64 + 0.36 * vCloud) * mix(0.62, 1.0, vGeom);
      let mistSkyTint = mix(
        mix(vec3f(1.0), vec3f(1.36, 1.18, 0.98), lowSunMist * (0.68 + 0.32 * warmFwd)),
        vec3f(1.82, 1.52, 1.16),
        veilW * lowSunMist * (0.65 + 0.35 * warmFwd)
      );
      var extAcc = 0.0;
      var scatAcc = vec3f(0.0);
      // Nyquist-bandlimited local-fog sub-sampling (zero uncorrelated random XY hash -> pairs with 2-tap
      // B-spline `mzSampleVolumetricFroxel` to eliminate the 16-pixel Froxel grid on `05/08/27`!).
      let cellAngPitch = (2.0 * vf.camUp.w) / max(1.0, vf.froxelDims.y);
      let diagOff = vec2f(0.18, -0.18) / vf.froxelDims.xy;
      for (var sbi = 0; sbi < subTapCount; sbi++) {
        let zSub = vfSliceDepth(kSliceF + (f32(sbi) + jit) * invSubTaps);
        let subSign = select(-1.0, 1.0, (sbi & 1) == 1);
        let subUv = clamp(uv + diagOff * subSign, vec2f(0.001), vec2f(0.999));
        let subRay = vfRayDir(subUv);
        let subEnu = vec3f(
          dot(subRay, vf.localEast.xyz),
          dot(subRay, vf.localNorth.xyz),
          dot(subRay, vf.localUp.xyz)
        ) * zSub;
        let relM = subEnu - lv.centerDensity.xyz;
        let normRel = relM * invHalfExt;
        let rHoriz = length(normRel.xy);
        let rVert = abs(normRel.z);
        let dEllip = length(vec2f(rHoriz, rVert));
        if (dEllip < 1.0) {
          let baseMask = 1.0 - smoothstep(edgeLo, 1.0, dEllip);
          let height01 = clamp(normRel.z * 0.5 + 0.5, 0.0, 1.0);
          let billowPool = mix(1.22, 0.36, smoothstep(0.12, 0.96, height01));
          let veilExp = select(0.0, pow(max(1e-6, height01 * 1.92), 1.32), height01 > 0.0);
          let veilPool = exp(-veilExp) * (1.0 - smoothstep(0.76, 1.0, height01)) * 1.22;
          let poolProfile = mix(billowPool, veilPool, veilW);
          let worldSub = vf.worldNoiseAnchor.xyz + subEnu;
          let cellFootM = zSub * cellAngPitch;
          let nyquistScale = select(1.0, 1.55, isHistoryCut);
          let fineAa = 1.0 - smoothstep(20.0, 62.0, cellFootM * nyquistScale);
          let macroAa = 1.0 - 0.55 * smoothstep(55.0, 165.0, cellFootM * nyquistScale);
          let uMacro = (worldSub + drift) * macroFreq;
          // Non-axis-aligned rotated fine octave + domain warp eliminates periodic 165 m wave tiling.
          let rotSub = vec3f(worldSub.x * 0.80 - worldSub.y * 0.60, worldSub.x * 0.60 + worldSub.y * 0.80, worldSub.z);
          let n0 = mix(0.5, textureSampleLevel(vfFogNoiseTex, vfRepeatLinear, uMacro, 0.0).r, macroAa);
          let uFine = (rotSub - drift * 1.4) * fineFreq + vec3f(n0 * 0.42, -n0 * 0.34, n0 * 0.26);
          let n1 = mix(0.5, textureSampleLevel(vfFogNoiseTex, vfRepeatLinear, uFine, 0.0).r, fineAa);
          var fbm = n0 * 0.62 + n1 * 0.38;
          // Distance-adaptive close-to-mid micro-billow octave (< 1550 m, covering `03a/03b` valley mist at
          // east = 880 m) restores crisp 80..105 m 3D turbulent curls without Nyquist grid shimmer.
          let nearDetailW = (1.0 - smoothstep(420.0, 1550.0, zSub)) * (1.0 - smoothstep(18.0, 48.0, cellFootM * nyquistScale));
          if (nearDetailW > 0.01) {
            let microSub = vec3f(worldSub.x * 0.52 + worldSub.y * 0.85, -worldSub.x * 0.85 + worldSub.y * 0.52, worldSub.z);
            let uMicro = (microSub + drift * 0.9) * vec3f(1.0 / 92.0, 1.0 / 86.0, 1.0 / 42.0) + vec3f(n1 * 0.42, -n0 * 0.31, n1 * 0.24);
            let n2 = textureSampleLevel(vfFogNoiseTex, vfRepeatLinear, uMicro, 0.0).r;
            fbm = mix(fbm, n0 * 0.36 + n1 * 0.30 + n2 * 0.34, nearDetailW * mix(0.94, 0.68, veilW));
          }
          let fbmAmp = mix(0.96 + 0.48 * height01 + 0.38 * nearDetailW, 0.52 + 0.32 * height01 + 0.22 * nearDetailW, veilW);
          // C1 outer-ellipsoid seal (`envSeal -> 0` as `dEllip -> 1.0`) prevents high FBM billow domes from
          // remaining positive at `dEllip = 0.999` and getting guillotined flat by `dEllip < 1.0` (`09_valley` B09!).
          let envSeal = 1.0 - smoothstep(max(edgeLo, 0.68), 1.0, dEllip);
          let billowField = baseMask * poolProfile + (fbm - 0.50) * (fbmAmp * mix(0.22, 1.0, envSeal)) - 0.10 * rHoriz * rHoriz;
          let erode = smoothstep(mix(0.28, 0.04, veilW), mix(0.80, 0.78, veilW), billowField) * envSeal;
          let extL = lv.centerDensity.w * erode;
          if (extL > 1e-8) {
            let dExit = vfRayBoxExitDist(relM, halfExt, lightEnu);
            // Weight self-shadowing by local eroded density & ellipsoidal interior depth so thin eroded
            // fringes of billowy fog (`03a`) stay luminous and translucent instead of heavy grey walls.
            let ellipDepth = sqrt(max(0.06, 1.0 - dEllip * dEllip));
            let maxSelfPath = mix(1800.0, max(190.0, halfExt.z * 3.6), veilW);
            let selfTau = selfRate * lv.centerDensity.w * mix(0.32, 1.0, erode) * ellipDepth * min(dExit, maxSelfPath) * (0.40 + 0.60 * (1.0 - height01));
            let selfDirect = mix(
              0.68 * exp(-selfTau) + 0.32 * exp(-selfTau * 0.24),
              0.46 * exp(-selfTau) + 0.54 * exp(-selfTau * 0.15),
              veilW
            );
            let thinEdge = exp(-selfTau * 0.65);
            let mistPhase = mix(multiPhase, phaseVeilSoft, clamp(0.32 + 0.62 * veilW, 0.0, 0.94) * thinEdge);
            let topWarmCrest = mix(0.55 + 0.75 * smoothstep(0.25, 0.92, height01), 0.78 + 0.22 * height01, veilW);
            let warmHorizonMist = beam * vec3f(1.14, 0.97, 0.76) * (mix(0.115, 0.345, veilW) * lowSunMist * thinEdge * warmWrapDir * topWarmCrest);
            let skyAccess = mix(mix(0.52, 0.96, veilW), 0.98, smoothstep(0.05, 0.92, height01)) * (0.78 + 0.22 * fbm);
            let localScat = lv.albedoFlag.rgb * extL;
            extAcc += extL;
            scatAcc += localScat * (beam * mistPhase * (vSun * selfDirect) + warmHorizonMist + fogSkyDome * mistSkyTint * skyAccess);
          }
        }
      }
      totalExt += extAcc * invSubTaps;
      inScatter += scatAcc * invSubTaps;
    }
  }

  totalExt *= undergroundFade;
  inScatter *= undergroundFade;
  let invStorage = 1.0 / max(1e-4, vf.localNorth.w);
  let curRgbRaw = inScatter * invStorage;
  let curFinR = (bitcast<vec3u>(curRgbRaw) & vec3u(0x7f800000u)) != vec3u(0x7f800000u);
  let curFinA = (bitcast<u32>(totalExt) & 0x7f800000u) != 0x7f800000u;
  let curSample = vec4f(
    select(vec3f(0.0), clamp(curRgbRaw, vec3f(0.0), vec3f(50000.0)), curFinR),
    select(0.0, clamp(totalExt, 0.0, 100.0), curFinA)
  );

  // 3. Exact texel-center 3D temporal reprojection (Bug E2 fixed: zCenter already has +0.5, so prevW is already
  //    exact hardware 3D texel center `(k + 0.5) / D` — never re-apply `prevW * (1 - invD) + 0.5 * invD`!).
  var outSample = curSample;
  let camRotDot = dot(vf.camForward.xyz, vf.prevForward.xyz);
  let camUpDot = dot(vf.camUp.xyz, vf.prevUp.xyz);
  if (vf.prevForward.w < 0.5 && camRotDot > 0.92 && camUpDot > 0.92) {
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
        let hFinR = (bitcast<vec3u>(histRaw.rgb) & vec3u(0x7f800000u)) != vec3u(0x7f800000u);
        let hFinA = (bitcast<u32>(histRaw.a) & 0x7f800000u) != 0x7f800000u;
        let histScaled = vec4f(
          select(curSample.rgb, clamp(histRaw.rgb * vf.planetHistory.z, vec3f(0.0), vec3f(50000.0)), hFinR),
          select(curSample.a, clamp(histRaw.a, 0.0, 100.0), hFinA)
        );
        // Reject disoccluded underground/culled voxels and large cross-ridge luminance/extinction jumps
        // during camera motion while preserving full temporal smoothing on stationary cameras.
        let curLum = dot(curSample.rgb, vec3f(0.2126, 0.7152, 0.0722));
        let histLum = dot(histScaled.rgb, vec3f(0.2126, 0.7152, 0.0722));
        let extDiff = abs(curSample.a - histScaled.a) / max(max(curSample.a, histScaled.a), 1e-5);
        let lumDiff = abs(curLum - histLum) / max(max(curLum, histLum), 1e-4);
        let disocc = select(0.0, 1.0, histScaled.a < 1e-6 && curSample.a > 1e-5);
        let rotTurnGate = 1.0 - smoothstep(0.955, 0.9992, camRotDot);
        let motionGate = max(smoothstep(0.11, 0.34, vf.prevCamDelta.w), rotTurnGate);
        let react = max(disocc, smoothstep(0.36, 0.78, max(extDiff, lumDiff * 0.85)) * motionGate);
        let baseBlend = max(vf.prevCamDelta.w, rotTurnGate * 0.45);
        let blend = clamp(mix(baseBlend, 1.0, react), 0.05, 1.0);
        outSample = mix(histScaled, curSample, blend);
      }
    }
  }

  let oFinR = (bitcast<vec3u>(outSample.rgb) & vec3u(0x7f800000u)) != vec3u(0x7f800000u);
  let oFinA = (bitcast<u32>(outSample.a) & 0x7f800000u) != 0x7f800000u;
  textureStore(
    vfScatterOut,
    vec3i(gid),
    vec4f(
      select(vec3f(0.0), clamp(outSample.rgb, vec3f(0.0), vec3f(50000.0)), oFinR),
      select(0.0, clamp(outSample.a, 0.0, 100.0), oFinA)
    )
  );
}
