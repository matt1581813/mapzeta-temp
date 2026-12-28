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
  // 2-tap diagonal quadratic B-spline filter (`+-0.25 / dims.xy`) + tiny sub-froxel IGRN phase offset
  // eliminates piecewise-bilinear C0 derivative kinks at `x%16 == 8, y%16 == 8` (`05/08/27` 16px grid!).
  let wTex = clamp(wNorm - 0.5 * invD, 0.5 * invD, 1.0 - 0.5 * invD);
  let fDims = vec2f(textureDimensions(froxelTex).xy);
  let invFrox = vec2f(1.0) / max(fDims, vec2f(1.0));
  let pxApprox = floor(uv * fDims * 16.0);
  let igrn = fract(52.9829189 * fract(dot(pxApprox, vec2f(0.06711056, 0.00583715)))) - 0.5;
  let bOff = (vec2f(0.25, 0.25) + vec2f(igrn * 0.14, -igrn * 0.14)) * invFrox;
  let uvA = clamp(uv - bOff, vec2f(0.001), vec2f(0.999));
  let uvB = clamp(uv + bOff, vec2f(0.001), vec2f(0.999));
  let raw = 0.5 * (
    textureSampleLevel(froxelTex, froxelSampler, vec3f(uvA, wTex), 0.0) +
    textureSampleLevel(froxelTex, froxelSampler, vec3f(uvB, wTex), 0.0)
  );
  let fRgb = (bitcast<vec3u>(raw.rgb) & vec3u(0x7f800000u)) != vec3u(0x7f800000u);
  let fA = (bitcast<u32>(raw.a) & 0x7f800000u) != 0x7f800000u;
  let safeRgb = select(vec3f(0.0), max(vec3f(0.0), raw.rgb), fRgb);
  let safeRawA = select(1.0, clamp(raw.a, 0.0, 1.0), fA);

  // Smooth linear ramp inside the very first slice [0 .. z_1].
  let z1 = zNear * exp(params.depthRange.z * invD);
  let firstRamp = clamp(distM / max(z1, 0.1), 0.0, 1.0);
  let ramp = select(1.0, firstRamp, wNorm < invD);
  let trans = mix(1.0, safeRawA, ramp);
  return vec4f(safeRgb * ramp, trans);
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
  // Extend ocean/surface cloud-shadow lanes out to 26..56 km (still feathering cleanly inside
  // Cascade 1's `edge1 in [0.36, 0.495]` span) so sunset diagonal crepuscular beams anchor onto
  // matching sunlit vs cloud-shadowed ocean corridors all the way to the sea horizon (`23a`, Act 1).
  let surfDistFade = 1.0 - smoothstep(26000.0, 56000.0, length(pWorld));
  if (surfDistFade <= 0.0) {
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
  if (lightMu <= -0.01) {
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
  if (edge1 >= 0.495) {
    return 1.0;
  }
  var covW = 1.0 - smoothstep(0.36, 0.495, edge1);
  if (edge0 < 0.36) {
    covW = 1.0;
  }
  let shadowMixW = covW * surfDistFade * smoothstep(-0.01, 0.08, lightMu);
  if (shadowMixW <= 0.0) {
    return 1.0;
  }

  // Soft 4-tap solar-penumbra kernel with C1 Cascade-0 -> Cascade-1 transition across `edge0 in [0.34, 0.46]`
  // eliminates ruler-sharp 2D trapezoid shadow seams while preserving high-contrast ocean light lanes.
  let penM = min(280.0, max(70.0, tTop * 0.011));
  let pOff0 = vec2f(penM * 0.707, penM * 0.707);
  let pOff1 = vec2f(-penM * 0.707, penM * 0.707);
  let c1Mix = smoothstep(0.39, 0.45, edge0);
  var sVal = vec4f(0.0);
  if (c1Mix < 0.999) {
    let du0 = pOff0 * params.shadowC0.z;
    let du1 = pOff1 * params.shadowC0.z;
    let s0A = textureSampleLevel(cloudShadowTex, froxelSampler, clamp(uv0 + du0, vec2f(0.002), vec2f(0.998)), 0, 0.0);
    let s0B = textureSampleLevel(cloudShadowTex, froxelSampler, clamp(uv0 - du0, vec2f(0.002), vec2f(0.998)), 0, 0.0);
    let s0C = textureSampleLevel(cloudShadowTex, froxelSampler, clamp(uv0 + du1, vec2f(0.002), vec2f(0.998)), 0, 0.0);
    let s0D = textureSampleLevel(cloudShadowTex, froxelSampler, clamp(uv0 - du1, vec2f(0.002), vec2f(0.998)), 0, 0.0);
    sVal = (s0A + s0B + s0C + s0D) * 0.25;
  }
  if (c1Mix > 0.001) {
    let du0 = pOff0 * params.shadowC1.z;
    let du1 = pOff1 * params.shadowC1.z;
    let s1A = textureSampleLevel(cloudShadowTex, froxelSampler, clamp(uv1 + du0, vec2f(0.002), vec2f(0.998)), 1, 0.0);
    let s1B = textureSampleLevel(cloudShadowTex, froxelSampler, clamp(uv1 - du0, vec2f(0.002), vec2f(0.998)), 1, 0.0);
    let s1C = textureSampleLevel(cloudShadowTex, froxelSampler, clamp(uv1 + du1, vec2f(0.002), vec2f(0.998)), 1, 0.0);
    let s1D = textureSampleLevel(cloudShadowTex, froxelSampler, clamp(uv1 - du1, vec2f(0.002), vec2f(0.998)), 1, 0.0);
    let sVal1 = (s1A + s1B + s1C + s1D) * 0.25;
    sVal = select(mix(sVal, sVal1, c1Mix), sVal1, c1Mix >= 0.999);
  }

  let effTau = sVal.b + sVal.a;
  let trans = 0.88 * exp(-effTau * 1.45) + 0.12 * exp(-effTau * 0.40);
  // Preserve vivid sunset crepuscular ocean shadow lanes (`0.24`) while lifting bright sunny midday
  // ocean/ground cloud shadows (`0.46`) to match physical blue-sky-dome diffuse ambient illumination.
  let shadowFloor = mix(0.24, 0.58, smoothstep(0.18, 0.58, lightMu));
  let shadowFactor = shadowFloor + (1.0 - shadowFloor) * trans;
  return mix(1.0, shadowFactor, shadowMixW);
}
