// Main-scene volumetric cloud uniform block, curved-Earth ray geometry, and native MapZeta
// AtmosphereMedium transmittance + sky-irradiance samplers (zero duplicate atmosphere LUTs).
// Requires: scatteringUtils.wgsl.

struct LocalCloudUniforms {
  camRight: vec4f,         // xyz = right, w = tanHalfFovX
  camUp: vec4f,            // xyz = camUp, w = tanHalfFovY
  camForward: vec4f,       // xyz = forward, w = observerAltM
  localUp: vec4f,          // xyz = unit up at observer, w = frameIndex
  localEast: vec4f,        // xyz = unit East at observer, w = simTimeSec
  localNorth: vec4f,       // xyz = unit North at observer, w = goldenRimStrength [0..2]
  viewport: vec4f,         // xy = full res, zw = 1 / full res
  rayInfo: vec4f,          // horizon cosine, tangent m, pixel pitch, previous/current scale (= 1.0)

  prevRight: vec4f,        // xyz = prev right, w = prevTanHalfFovX
  prevUp: vec4f,           // xyz = prev camUp, w = prevTanHalfFovY
  prevForward: vec4f,      // xyz = prev forward, w = temporalResetFlag (1 = cut)

  planet: vec4f,           // x = rBotM, y = rTopM, z = rayleighH_m, w = mieH_m
  rayleigh: vec4f,         // rgb = scatter (km^-1), w = mieG
  mieScatter: vec4f,       // rgb = scatter (km^-1), w = apMaxDistKm
  mieExtinction: vec4f,    // rgb = extinction (km^-1), w = radianceStorageDivisor (65536.0)
  ozoneExtinction: vec4f,  // rgb = absorption (km^-1), w = zOffset (field cache)
  ozoneProfile: vec4f,     // x = lowerKm, y = peakKm, z = upperKm, w = historyTrustCap (1.0 steady, 0.35 transient)

  sunDirLux: vec4f,        // xyz = unit dir to sun, w = sunLux
  sunColor: vec4f,         // rgb = linear solar tint, w = sunAngularRadiusRad
  moonDirLux: vec4f,       // xyz = unit dir to moon, w = moonLux
  moonColor: vec4f,        // rgb = linear lunar tint, w = groundBounceGain
  groundAlbedo: vec4f,     // rgb = linear ground albedo, w = integer weatherSeed

  cloudGeom: vec4f,        // x = baseAltM, y = layerDepthM, z = horizScale, w = extinctionScale
  cloudWeather: vec4f,     // x = coverage, y = rainfall, z = snowfall, w = detailStrength
  cloudFlow: vec4f,        // xyz = advected flow offset in reference metres, w = marchSteps
  cloudAnchor: vec4f,      // xy = signed east/north anchor in reference metres, z = lightSteps, w = windSpeed
  prevCloudMotion: vec4f,  // xyz = cloud-parcel world-metre offset from current to previous frame, w = goldenRimWidth [0..2]
  organization: vec4f,     // front strength, bearing (rad), convection, stratiform bias
};

struct CloudSceneUniforms {
  rasterInverseProjection: mat4x4f,
  inverseViewRotation: mat4x4f,
  jitterFlags: vec4f,      // xy = jitterUv, z = orthographic (1/0), w = hasHorizon (1/0)
  extra: vec4f,            // x = softDepthFadeM, y = internalW, z = internalH, w = decoupled (1/0)
  fieldShift: vec4f,       // xy = (currentWorldAnchor - frontWorldAnchor) m, zw = nearFadeStart/End (m)
  fieldFarBounds: vec4f,   // xy = farFadeStart/End (m), zw = frontNearOrigin (grid texels)
  fieldFarOrigin: vec4f,   // xy = frontFarOrigin (grid texels), zw = outputW, outputH
  highShellBounds: vec4f,     // x = minActiveShellBotM, y = maxActiveShellTopM, z = highActiveFlag (1/0), w = lowLayerEnabled (1/0)
  fieldSuperFarOrigin: vec4f, // xy = frontSuperFarOrigin (grid texels, +-130 km), z = macroNearEnd (m), w = macroMidEnd (m)
  fieldMacroOrigin: vec4f,    // xy = frontMacroNearOrigin (256 grid), zw = frontMacroMidOrigin (256 grid)
};

// Per-frame pre-sampled deck atmosphere biquadratic LUT (0 arrays / 0 dynamic indexing -> pure constant broadcast).
struct LcDeckAtmoLut {
  beamBot0: vec4f,     // rgb = beam(h=0, muCBot),       w = horizBot
  beamBot1: vec4f,     // rgb = dBeam/dMu(h=0),          w = horizMid
  beamBot2: vec4f,     // rgb = 0.5*d2Beam/dMu2(h=0),    w = horizTop
  beamMid0: vec4f,     // rgb = beam(h=0.5, muCMid),     w = camSunMu
  beamMid1: vec4f,     // rgb = dBeam/dMu(h=0.5),        w = muCBot
  beamMid2: vec4f,     // rgb = 0.5*d2Beam/dMu2(h=0.5),  w = muCMid
  beamTop0: vec4f,     // rgb = beam(h=1, muCTop),       w = muCTop
  beamTop1: vec4f,     // rgb = dBeam/dMu(h=1),          w = muCSky
  beamTop2: vec4f,     // rgb = 0.5*d2Beam/dMu2(h=1),    w = 0
  skyBot0: vec4f,      // rgb = skyFlux(h=0, muCSky)
  skyBot1: vec4f,      // rgb = dSkyFlux/dMu(h=0)
  skyTop0: vec4f,      // rgb = skyFlux(h=1, muCSky)
  skyTop1: vec4f,      // rgb = dSkyFlux/dMu(h=1)
  groundAirBot: vec4f, // rgb = groundAir(h=0)
  groundAirTop: vec4f, // rgb = groundAir(h=1)
};

@group(0) @binding(0) var<uniform> lc: LocalCloudUniforms;
@group(0) @binding(1) var lcRepeatLinear: sampler;
@group(0) @binding(2) var lcClampLinear: sampler;
@group(0) @binding(3) var<uniform> lcScene: CloudSceneUniforms;

@group(1) @binding(0) var lcTransmittanceTex: texture_2d<f32>;
@group(1) @binding(1) var lcSkyIrradianceTex: texture_2d<f32>;
@group(1) @binding(4) var lcCloudNoiseTex: texture_3d<f32>;
@group(1) @binding(5) var lcWeatherMapTex: texture_2d<f32>;
@group(1) @binding(6) var lcDetailNoiseTex: texture_3d<f32>;
@group(1) @binding(7) var lcCurlNoiseTex: texture_2d<f32>;
@group(1) @binding(8) var lcBlueNoiseTex: texture_2d<f32>;
@group(1) @binding(9) var lcColumnsAtlas: texture_2d_array<f32>;
@group(1) @binding(10) var lcLightingAtlas: texture_3d<f32>;
@group(1) @binding(11) var lcGrowthSlicesTex: texture_2d_array<f32>;

fn lcSampleGrowthLift(uv: vec2f, lod: f32) -> vec4f {
  return textureSampleLevel(lcGrowthSlicesTex, lcRepeatLinear, uv, 0, lod);
}
fn lcSampleGrowthCell(uv: vec2f, lod: f32) -> vec4f {
  return textureSampleLevel(lcGrowthSlicesTex, lcRepeatLinear, uv, 1, lod);
}

fn lcSampleBaseLobe(uv: vec2f, lod: f32) -> vec4f {
  return textureSampleLevel(lcGrowthSlicesTex, lcRepeatLinear, uv, 2, lod);
}

fn lcActiveFieldShift() -> vec2f { return lcScene.fieldShift.xy; }
fn lcActiveNearOrigin() -> vec2f { return lcScene.fieldFarBounds.zw; }
fn lcActiveFarOrigin() -> vec2f { return lcScene.fieldFarOrigin.xy; }
fn lcActiveSuperFarOrigin() -> vec2f { return lcScene.fieldSuperFarOrigin.xy; }
fn lcActiveMacroBounds() -> vec2f { return lcScene.fieldSuperFarOrigin.zw; }
fn lcActiveMacroNearOrigin() -> vec2f { return lcScene.fieldMacroOrigin.xy; }
fn lcActiveMacroMidOrigin() -> vec2f { return lcScene.fieldMacroOrigin.zw; }
fn lcActiveNearFade() -> vec2f { return lcScene.fieldShift.zw; }
fn lcActiveFarFade() -> vec2f { return lcScene.fieldFarBounds.xy; }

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

fn lcHeightAt(relPos: vec3f) -> f32 {
  let r0 = lc.planet.x + lc.camForward.w;
  let y = dot(relPos, relPos) + 2.0 * r0 * dot(relPos, lc.localUp.xyz);
  let dh = y / (sqrt(max(0.0, r0 * r0 + y)) + r0);
  return lc.camForward.w + dh;
}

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
  let q = -b - select(-sq, sq, b >= 0.0);
  if (q == 0.0) {
    return vec2f(0.0);
  }
  return vec2f(min(q, c / q), max(q, c / q));
}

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
  // Extend horizon reach cleanly past the curved-Earth tangent distance to the cloud base (~172 km at 300 m)
  // so distant cloud decks meet the sea horizon without a 6 px bald sky slit while keeping step budget lean.
  ray.limit = mix(188000.0, 238000.0, smoothstep(3000.0, 16000.0, lc.camForward.w));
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

// Main pipeline matches MapZeta AtmosphereComposite sky chromaticity verbatim (no standalone tint shift).
fn lcDayAir(rgb: vec3f, _mu: f32) -> vec3f {
  return rgb;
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

fn lcSampleSkyIrradiance(hKm: f32, mu: f32) -> vec3f {
  let spanKm = (lc.planet.y - lc.planet.x) * 0.001;
  let uv = vec2f(
    mu * 0.5 + 0.5,
    sqrt(max(0.0, hKm / max(1e-4, spanKm)))
  );
  let dims = vec2f(textureDimensions(lcSkyIrradianceTex));
  return textureSampleLevel(lcSkyIrradianceTex, lcClampLinear, mzHalfTexelUv2(uv, dims), 0.0).rgb;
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

// M3 4-state internal march metadata packed in `completeTex.b` (rgba8unorm):
//   0.00 -> Unsampled (Queue 1 skipped Bayer pixel; reconstructed by 4-state temporal resolve)
//   0.33 -> SampledEmpty (Queue 0 culled or marched clear sky)
//   0.67 -> SampledCloud (marched cloud pixel with valid radiance & distM > 0)
//   1.00 -> SceneClipped (marched pixel clipped by opaque Reverse-Z geometry)
const LC_STATE_UNSAMPLED: f32 = 0.0;
const LC_STATE_SAMPLED_EMPTY: f32 = 0.33333334;
const LC_STATE_SAMPLED_CLOUD: f32 = 0.66666669;
const LC_STATE_SCENE_CLIPPED: f32 = 1.0;

fn lcBayerOffset(frameIdx: u32) -> vec2u {
  let phase = frameIdx & 3u;
  // 2x2 Bayer cycle: (0,0) -> (1,1) -> (1,0) -> (0,1)
  let x = select(0u, 1u, phase == 1u || phase == 2u);
  let y = select(0u, 1u, phase == 1u || phase == 3u);
  return vec2u(x, y);
}

fn lcEncodeCutDist(distM: f32) -> f32 {
  return clamp(log2(1.0 + max(0.0, distM)) * (1.0 / 18.0), 0.0, 1.0);
}
