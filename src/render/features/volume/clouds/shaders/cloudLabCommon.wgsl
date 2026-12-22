// Shared uniform block, standardEarth 6,360 km curved-Earth ray geometry, and MapZeta native
// Hillaire 2020 atmosphere LUT producers & samplers (skyView + aerialPerspective + T/MS/SkyIrr).
// Requires: scatteringUtils.wgsl, atmosphereSourceIntegral.wgsl.

struct LocalCloudUniforms {
  // Camera & basis (observer-relative mapped sphere frame, metres)
  camRight: vec4f,         // xyz = right, w = tanHalfFovX
  camUp: vec4f,            // xyz = camUp, w = tanHalfFovY
  camForward: vec4f,       // xyz = forward, w = observerAltM
  localUp: vec4f,          // xyz = unit up at observer, w = frameIndex
  localEast: vec4f,        // xyz = unit East at observer, w = simTimeSec
  localNorth: vec4f,        // xyz = unit North at observer, w = goldenRimStrength [0..2]
  viewport: vec4f,         // xy = full res, zw = 1 / full res
  rayInfo: vec4f,         // horizon cosine, tangent m, pixel pitch, previous/current HDR scale

  // Reprojection uses the previous view basis plus camera translation and wind advection.
  prevRight: vec4f,        // xyz = prev right, w = prevTanHalfFovX
  prevUp: vec4f,           // xyz = prev camUp, w = prevTanHalfFovY
  prevForward: vec4f,      // xyz = prev forward, w = temporalResetFlag (1 = cut)

  // Planet & atmosphere medium (exact MapZeta Hillaire parameters)
  planet: vec4f,           // x = rBotM, y = rTopM, z = rayleighH_m, w = mieH_m
  rayleigh: vec4f,         // rgb = scatter (km^-1), w = mieG
  mieScatter: vec4f,       // rgb = scatter (km^-1), w = apMaxDistKm
  mieExtinction: vec4f,    // rgb = extinction (km^-1), w = lutRadScale
  ozoneExtinction: vec4f,  // rgb = absorption (km^-1), w = exposureGain
  ozoneProfile: vec4f,     // x = lowerKm, y = peakKm, z = upperKm, w = exposureBiasScale

  // Celestial lighting (physical lux)
  sunDirLux: vec4f,        // xyz = unit dir to sun, w = sunLux
  sunColor: vec4f,         // rgb = linear solar tint, w = sunAngularRadiusRad
  moonDirLux: vec4f,       // xyz = unit dir to moon, w = moonLux
  moonColor: vec4f,        // rgb = linear lunar tint, w = groundBounceGain
  groundAlbedo: vec4f,     // rgb = linear ground albedo, w = integer weatherSeed

  // AllWeatherJS local cloud parameters
  cloudGeom: vec4f,        // x = baseAltM, y = layerDepthM, z = horizScale, w = extinctionScale
  cloudWeather: vec4f,     // x = coverage, y = rainfall, z = snowfall, w = detailStrength
  cloudFlow: vec4f,        // xyz = advected flow offset in AllWeather reference metres, w = marchSteps
  cloudAnchor: vec4f,      // xy = signed east/north anchor in reference metres, z = lightSteps, w = windSpeed
  prevCloudMotion: vec4f,  // xyz = cloud-parcel world-metre offset from current to previous frame (cam + wind), w = goldenRimWidth [0..2]
  organization: vec4f,    // byte 432: front strength, bearing (rad), convection, stratiform bias
};

@group(0) @binding(0) var<uniform> lc: LocalCloudUniforms;
@group(0) @binding(1) var lcRepeatLinear: sampler;
@group(0) @binding(2) var lcClampLinear: sampler;

@group(1) @binding(0) var lcTransmittanceTex: texture_2d<f32>;
@group(1) @binding(1) var lcAtmoSmallLutArray: texture_2d_array<f32>;
@group(1) @binding(2) var lcSkyViewTex: texture_2d<f32>;
@group(1) @binding(3) var lcAerialTex: texture_3d<f32>;
@group(1) @binding(4) var lcCloudNoiseTex: texture_3d<f32>;
@group(1) @binding(5) var lcWeatherMapTex: texture_2d<f32>;
@group(1) @binding(6) var lcDetailNoiseTex: texture_3d<f32>;
@group(1) @binding(7) var lcCurlNoiseTex: texture_2d<f32>;
@group(1) @binding(8) var lcBlueNoiseTex: texture_2d<f32>;
@group(1) @binding(9) var lcColumnsAtlas: texture_2d_array<f32>;
@group(1) @binding(10) var lcLightingAtlas: texture_3d<f32>;

fn lcSampleGrowthLift(uv: vec2f, lod: f32) -> vec4f {
  return textureSampleLevel(lcCloudNoiseTex, lcRepeatLinear, vec3f(uv.x, 36.0 * (1.0 / 4480.0) + 0.36, uv.y), lod);
}
fn lcSampleGrowthCell(uv: vec2f, lod: f32) -> vec4f {
  return textureSampleLevel(lcCloudNoiseTex, lcRepeatLinear, vec3f(uv.x, 36.0 * 0.000096 + 0.81, uv.y), lod);
}

fn lcSampleBaseLobe(uv: vec2f, lod: f32) -> vec4f {
  return textureSampleLevel(lcCloudNoiseTex, lcRepeatLinear, vec3f(uv.x, 36.0 * (1.0 / 1320.0) + 0.132, uv.y), lod);
}

fn lcActiveFieldShift() -> vec2f { return vec2f(0.0); }
fn lcActiveNearOrigin() -> vec2f { return lcGridOrigin(lcNearPitch()); }
fn lcActiveFarOrigin() -> vec2f { return lcGridOrigin(lcFarPitch()); }
fn lcActiveNearFade() -> vec2f { return vec2f(5000.0, 6500.0 - lcNearPitch()); }
fn lcActiveFarFade() -> vec2f { return vec2f(39500.0, 42000.0 - lcFarPitch()); }

fn lcPixelDir(fullPx: vec2f) -> vec3f {
  let ndc = vec2f(
    (fullPx.x * lc.viewport.z) * 2.0 - 1.0,
    1.0 - (fullPx.y * lc.viewport.w) * 2.0
  );
  return normalize(
    lc.camForward.xyz +
    lc.camRight.xyz * (ndc.x * lc.camRight.w) +
    lc.camUp.xyz * (ndc.y * lc.camUp.w)
  );
}

// Numerically stable curved-Earth altitude above rBot at observer-relative offset `relPos` (metres).
fn lcHeightAt(relPos: vec3f) -> f32 {
  let r0 = lc.planet.x + lc.camForward.w;
  let y = dot(relPos, relPos) + 2.0 * r0 * dot(relPos, lc.localUp.xyz);
  let dh = y / (sqrt(max(0.0, r0 * r0 + y)) + r0);
  return lc.camForward.w + dh;
}

// Numerically stable sphere intersection roots `(near, far)` in metres for shell at altitude `altM`.
fn lcSphereRoots(dir: vec3f, altM: f32) -> vec2f {
  let r0 = lc.planet.x + lc.camForward.w;
  let rShell = lc.planet.x + altM;
  let b = r0 * dot(lc.localUp.xyz, dir);
  let c = (lc.camForward.w - altM) * (r0 + rShell);
  let disc = b * b - c;
  if (disc < 0.0) {
    return vec2f(-1.0, -1.0);
  }
  let sq = sqrt(disc);
  // Recover the root near the camera without subtracting two large distances.
  let q = -b - select(-sq, sq, b >= 0.0);
  if (q == 0.0) {
    return vec2f(0.0);
  }
  return vec2f(min(q, c / q), max(q, c / q));
}

// Both arcs can be visible across the inner sphere. Only the first ground
// intersection clips the ray. Distances are in metres relative to the camera.
struct LcViewRay {
  ground: f32,
  sky: f32,
  limit: f32,
  s0: vec2f,
  s1: vec2f,
};

fn lcViewRay(dir: vec3f) -> LcViewRay {
  var ray: LcViewRay;
  ray.ground = lcSphereRoots(dir, 0.0).x;
  let mu = dot(dir, lc.localUp.xyz);
  let halfWidth = 0.72 * lc.rayInfo.z * dot(dir, lc.camForward.xyz);
  ray.sky = smoothstep(-halfWidth, halfWidth, mu - lc.rayInfo.x);
  ray.limit = mix(165000.0, 225000.0, smoothstep(3000.0, 16000.0, lc.camForward.w));
  let outer = lcSphereRoots(dir, lc.cloudGeom.x + lc.cloudGeom.y);
  let start = max(outer.x, 0.0);
  let end = min(outer.y, select(ray.limit, min(ray.limit, ray.ground), ray.ground > 0.0));
  if (end <= start) {
    return ray;
  }
  let inner = lcSphereRoots(dir, lc.cloudGeom.x);
  if (inner.y <= start || inner.x >= end) {
    ray.s0 = vec2f(start, end);
  } else if (inner.x <= start) {
    if (inner.y < end) {
      ray.s0 = vec2f(inner.y, end);
    }
  } else {
    ray.s0 = vec2f(start, inner.x);
    if (inner.y < end) {
      ray.s1 = vec2f(inner.y, end);
    }
  }
  return ray;
}

// Grazing paths need less chromatic correction in thin air and below the midday sun.
fn lcDayAir(rgb: vec3f, mu: f32) -> vec3f {
  let highSun = smoothstep(0.55, 0.84, dot(lc.sunDirLux.xyz, lc.localUp.xyz));
  let grazing = 1.0 - smoothstep(0.003, 0.069, abs(mu - lc.rayInfo.x));
  let warm = smoothstep(0.97, 1.14, rgb.r / max(rgb.b, 0.0001));
  let haze = exp(-lc.camForward.w / lc.planet.w);
  let mist = mix(vec3f(0.992, 1.0, 1.012), vec3f(0.969, 1.006, 1.036), haze);
  let amount = highSun * grazing * warm * (0.66 + 0.21 * haze);
  return mix(rgb, mist * (mzLuma(rgb) / mzLuma(mist)), amount);
}

fn lcAtmTopDistKm(hKm: f32, mu: f32) -> f32 {
  let rBot = lc.planet.x * 0.001;
  let rTop = lc.planet.y * 0.001;
  let r = rBot + hKm;
  let diff = rTop - r;
  return max(0.0, sqrt(max(0.0, r * r * mu * mu + diff * (rTop + r))) - r * mu);
}

fn lcSampleTransmittance(hKm: f32, mu: f32) -> vec3f {
  let rBot = lc.planet.x * 0.001;
  let rTop = lc.planet.y * 0.001;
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
  let d = lcAtmTopDistKm(h, muSafe);
  let dMin = rTop - r;
  let uv = vec2f((d - dMin) / max(rho + bigH - dMin, 1e-6), rho / bigH);
  let dims = vec2f(textureDimensions(lcTransmittanceTex));
  return textureSampleLevel(lcTransmittanceTex, lcClampLinear, mzHalfTexelUv2(uv, dims), 0.0).rgb * limbVis;
}

fn lcSampleMultiScatter(hKm: f32, mu: f32) -> vec3f {
  let spanKm = (lc.planet.y - lc.planet.x) * 0.001;
  let uv = vec2f(
    (1.0 + sign(mu) * sqrt(abs(mu))) * 0.5,
    sqrt(max(0.0, hKm / max(1e-4, spanKm)))
  );
  let dims = vec2f(textureDimensions(lcAtmoSmallLutArray));
  return textureSampleLevel(lcAtmoSmallLutArray, lcClampLinear, mzHalfTexelUv2(uv, dims), 0i, 0.0).rgb;
}

fn lcSampleSkyIrradiance(hKm: f32, mu: f32) -> vec3f {
  let spanKm = (lc.planet.y - lc.planet.x) * 0.001;
  let uv = vec2f(
    mu * 0.5 + 0.5,
    sqrt(max(0.0, hKm / max(1e-4, spanKm)))
  );
  let dims = vec2f(textureDimensions(lcAtmoSmallLutArray));
  let insetUv = vec2f(
    (0.5 + clamp(uv.x, 0.0, 1.0) * (dims.x - 1.0)) / dims.x,
    (0.5 + clamp(uv.y, 0.0, 1.0) * 15.0) / dims.y
  );
  return textureSampleLevel(lcAtmoSmallLutArray, lcClampLinear, insetUv, 1i, 0.0).rgb;
}

fn lcSampleSkyView(dir: vec3f) -> vec4f {
  let horizon = lc.rayInfo.x;
  let mu = clamp(dot(dir, lc.localUp.xyz), -1.0, 1.0);
  let ex = dot(dir, lc.localEast.xyz);
  let ny = dot(dir, lc.localNorth.xyz);
  var phi = atan2(ny, ex);
  if (phi < 0.0) {
    phi += 2.0 * MZ_PI;
  }
  let dims = vec2f(textureDimensions(lcSkyViewTex));
  let halfH = dims.y * 0.5;
  var vPx: f32;
  if (mu >= horizon) {
    let t = sqrt(clamp((mu - horizon) / max(1e-6, 1.0 - horizon), 0.0, 1.0));
    vPx = halfH + t * (dims.y - 1.0 - halfH) + 0.5;
  } else {
    let t = sqrt(clamp((horizon - mu) / max(1e-6, 1.0 + horizon), 0.0, 1.0));
    vPx = (halfH - 1.0) * (1.0 - t) + 0.5;
  }
  let uWrap = fract(phi / (2.0 * MZ_PI));
  let vInset = clamp(vPx / dims.y, 0.5 / dims.y, 1.0 - 0.5 / dims.y);
  let tex = textureSampleLevel(lcSkyViewTex, lcRepeatLinear, vec2f(uWrap, vInset), 0.0);
  return vec4f(lcDayAir(tex.rgb * lc.mieExtinction.w, mu), tex.a);
}

fn lcAtmDensity(hKm: f32) -> vec3f {
  let spanKm = (lc.planet.y - lc.planet.x) * 0.001;
  if (hKm < -0.001 || hKm > spanKm) {
    return vec3f(0.0);
  }
  let h = max(0.0, hKm);
  let oz = max(0.0, min(
    (h - lc.ozoneProfile.x) / max(1e-4, lc.ozoneProfile.y - lc.ozoneProfile.x),
    (lc.ozoneProfile.z - h) / max(1e-4, lc.ozoneProfile.z - lc.ozoneProfile.y)
  ));
  return vec3f(
    exp(-h / (lc.planet.z * 0.001)),
    exp(-h / (lc.planet.w * 0.001)),
    oz
  );
}

fn lcAtmExtinction(d: vec3f) -> vec3f {
  return lc.rayleigh.rgb * d.x + lc.mieExtinction.rgb * d.y + lc.ozoneExtinction.rgb * d.z;
}

struct LcAirSegment {
  inScatter: vec3f,
  transmittance: f32,
};

fn lcSampleAerialPerspective(screenUv: vec2f, _rayDir: vec3f, distMetres: f32) -> LcAirSegment {
  let distKm = max(0.0, distMetres * 0.001);
  if (distKm <= 1e-4) {
    return LcAirSegment(vec3f(0.0), 1.0);
  }
  let maxKm = lc.mieScatter.w;
  let dims = vec3f(textureDimensions(lcAerialTex));
  let clampedKm = min(distKm, maxKm);
  let zNorm = sqrt(clamp(clampedKm / maxKm, 0.0, 1.0));
  let uvw = mzHalfTexelUv3(vec3f(clamp(screenUv, vec2f(0.0), vec2f(1.0)), zNorm), dims);
  let ap = textureSampleLevel(lcAerialTex, lcClampLinear, uvw, 0.0);
  return LcAirSegment(max(vec3f(0.0), ap.rgb * lc.mieExtinction.w), clamp(ap.a, 0.0, 1.0));
}

