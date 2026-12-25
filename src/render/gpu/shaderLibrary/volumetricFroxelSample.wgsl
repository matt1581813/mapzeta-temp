// Shared 3D Froxel volumetric fog & crepuscular-ray trilinear lookup + 1-tap dual-cascade
// surface/ocean cloud shadow helper.
// Consumed by AtmosphereComposite (at sceneDepth), CloudHighShellPass (at cloudDist),
// and CloudSilhouetteOverride (at full-res clipped Partial cloud depth).

struct VolumetricFroxelSampleParams {
  depthRange: vec4f,  // x = zNear, y = zFar, z = log(zFar / zNear), w = 1 / log(zFar / zNear)
  scaleCtrl: vec4f,   // x = storageDivisor / 65536.0, y = storageDivisor, z = activeFlag (1/0), w = invDepthSlices
  shadowC0: vec4f,    // xy = Cascade 0 ENU centre, z = 1 / nearSpanM, w = hasCloudShadow (1/0)
  shadowC1: vec4f,    // xy = Cascade 1 ENU centre, z = 1 / farSpanM, w = cloudTopAltM
  lightDirAlt: vec4f, // xyz = unit active light dir, w = observerAltM
  localEast: vec4f,   // xyz = unit east, w = rBotM
  localNorth: vec4f,  // xyz = unit north, w = cloudBaseAltM
};

fn mzSampleVolumetricFroxel(
  froxelTex: texture_3d<f32>,
  froxelSampler: sampler,
  params: VolumetricFroxelSampleParams,
  uv: vec2f,
  distM: f32
) -> vec4f {
  if (params.scaleCtrl.z < 0.5 || distM <= 0.1) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let zNear = params.depthRange.x;
  let zFar = params.depthRange.y;
  let invLogRatio = params.depthRange.w;
  let invD = params.scaleCtrl.w;
  let dClamped = clamp(distM, zNear, zFar);
  let wNorm = clamp(log(dClamped / zNear) * invLogRatio, 0.0, 1.0);

  // Exact back-face alignment (fixes Bug E1 wall overshoot): slice k stores cumulative integral up
  // to z_{k+1} (wNorm = (k+1)/D) at hardware texel center (k+0.5)/D -> wTex = wNorm - 0.5 * invD.
  let wTex = clamp(wNorm - 0.5 * invD, 0.5 * invD, 1.0 - 0.5 * invD);
  let uvClamped = clamp(uv, vec2f(0.001), vec2f(0.999));
  let raw = textureSampleLevel(froxelTex, froxelSampler, vec3f(uvClamped, wTex), 0.0);

  // Smooth linear ramp inside the very first slice [0 .. z_1].
  let z1 = zNear * exp(params.depthRange.z * invD);
  let firstRamp = clamp(distM / max(z1, 0.1), 0.0, 1.0);
  let ramp = select(1.0, firstRamp, wNorm < invD);
  let trans = mix(1.0, clamp(raw.a, 0.0, 1.0), ramp);
  return vec4f(max(vec3f(0.0), raw.rgb) * ramp, trans);
}

// 1-tap dual-cascade surface/ocean cloud shadow modulation so crepuscular shafts visually anchor
// onto sunlit ground/sea patches surrounded by cloud shadow bands.
fn mzSampleSurfaceCloudShadow(
  cloudShadowTex: texture_2d_array<f32>,
  froxelSampler: sampler,
  params: VolumetricFroxelSampleParams,
  pWorld: vec3f
) -> f32 {
  if (params.scaleCtrl.z < 0.5 || params.shadowC0.w < 0.5) {
    return 1.0;
  }
  let east = params.localEast.xyz;
  let north = params.localNorth.xyz;
  let up = normalize(cross(east, north));
  let rBot = params.localEast.w;
  let obsAlt = params.lightDirAlt.w;
  let r0 = rBot + obsAlt;
  let y = dot(pWorld, pWorld) + 2.0 * r0 * dot(pWorld, up);
  let altM = obsAlt + y / (sqrt(max(0.0, r0 * r0 + y)) + r0);

  let topAlt = params.shadowC1.w;
  if (altM >= topAlt) {
    return 1.0;
  }
  let lightDir = params.lightDirAlt.xyz;
  let upAtP = normalize(up + pWorld / max(1.0, r0));
  let lightMu = dot(upAtP, lightDir);
  if (lightMu <= -0.02) {
    return 1.0;
  }
  let muSafe = max(0.028, lightMu);
  let dh = topAlt - altM;
  let rP = rBot + altM;
  let b = rP * muSafe;
  let c = dh * (2.0 * rBot + altM + topAlt);
  let tTop = c / max(1e-3, sqrt(max(0.0, b * b + c)) + b);
  let pTop = pWorld + lightDir * tTop;
  let enTop = vec2f(dot(pTop, east), dot(pTop, north));

  let uv0 = (enTop - params.shadowC0.xy) * params.shadowC0.z + vec2f(0.5);
  let edge0 = max(abs(uv0.x - 0.5), abs(uv0.y - 0.5));
  let uv1 = (enTop - params.shadowC1.xy) * params.shadowC1.z + vec2f(0.5);
  let edge1 = max(abs(uv1.x - 0.5), abs(uv1.y - 0.5));
  if (edge1 >= 0.498) {
    return 1.0;
  }

  var sVal = vec4f(0.0);
  var covW = 1.0 - smoothstep(0.40, 0.495, edge1);
  if (edge0 < 0.36) {
    sVal = textureSampleLevel(cloudShadowTex, froxelSampler, clamp(uv0, vec2f(0.002), vec2f(0.998)), 0i, 0.0);
    covW = 1.0;
  } else if (edge0 < 0.48) {
    let s0 = textureSampleLevel(cloudShadowTex, froxelSampler, clamp(uv0, vec2f(0.002), vec2f(0.998)), 0i, 0.0);
    let s1 = textureSampleLevel(cloudShadowTex, froxelSampler, clamp(uv1, vec2f(0.002), vec2f(0.998)), 1i, 0.0);
    sVal = mix(s0, s1, smoothstep(0.36, 0.48, edge0));
  } else {
    sVal = textureSampleLevel(cloudShadowTex, froxelSampler, clamp(uv1, vec2f(0.002), vec2f(0.998)), 1i, 0.0);
  }

  let effTau = sVal.b + sVal.a;
  let trans = 0.85 * exp(-effTau * 1.15) + 0.15 * exp(-effTau * 0.35);
  // Modulate ground/ocean direct reflectance while preserving ambient sky bounce (~32% floor).
  let shadowFactor = 0.32 + 0.68 * trans;
  return mix(1.0, shadowFactor, covW * smoothstep(-0.01, 0.08, lightMu));
}
