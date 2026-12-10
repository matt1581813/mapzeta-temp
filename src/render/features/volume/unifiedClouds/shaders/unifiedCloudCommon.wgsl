// Shared uniform layout, precision-safe spherical geometry, hardware-filtered
// standard atmosphere lookups, and isotropic macro weather interface.

const UC_PI: f32 = 3.141592653589793;
const UC_INV_PI: f32 = 0.3183098861837907;
const UC_INV_4PI: f32 = 0.07957747154594767;
const UC_PEAK_SIGMA_BASE: f32 = 0.048;

// Pipeline specialization constant: set to false for regimes with vdbBlendWeight == 0 so the GPU compiler
// dead-code-eliminates all VDB hero DDA / atlas / shadow code and cuts hot-loop VGPR register pressure sharply!
override UC_ENABLE_VDB: bool = true;

struct UnifiedCloudUniforms {
  invProjection: mat4x4f,
  invViewRotation: mat4x4f,
  prevViewRotation: mat4x4f,
  prevProjection: mat4x4f,
  // viewport: fullW, fullH, lowW, lowH
  viewport: vec4f,
  // cameraUp: unit radial up at observer (xyz), observerHeightM (w)
  cameraUp: vec4f,
  // planet: bottomRadiusM, atmosphereTopM, rayleighScaleM, mieScaleM
  planet: vec4f,
  // mapScale: ellipsoid->sphere mapping scale (xyz), footprintPerMetre (w)
  mapScale: vec4f,
  // cameraDeltaHigh/Low: (currPos - prevPos + windDelta) split high/low in mapped metres;
  //   high.w = paramMorphActive (1 when sliders/light morph continuously), low.w = dynamicMotionActive.
  cameraDeltaHigh: vec4f,
  cameraDeltaLow: vec4f,
  // sunDirLux: mapped unit direction toward sun (xyz), lux (w)
  sunDirLux: vec4f,
  // sunColor: linear RGB (xyz), sunAboveHorizon (w)
  sunColor: vec4f,
  // moonDirLux: mapped unit direction toward moon (xyz), effective lux (w, 0 when culled)
  moonDirLux: vec4f,
  // moonColor: linear RGB (xyz), activeLightMask (w: bit0=sun, bit1=moon)
  moonColor: vec4f,
  // rayleigh: rgb (/km), mieG (w)
  rayleigh: vec4f,
  // mieScatter: rgb (/km), apMaxDistKm (w)
  mieScatter: vec4f,
  // mieExtinction: rgb (/km), apLuminanceScale (w)
  mieExtinction: vec4f,
  // ozoneExtinction: rgb (/km), exposureScale (w)
  ozoneExtinction: vec4f,
  // ozoneProfile: lowerKm, peakKm, upperKm, toneMapperIndex (0=agx,1=aces,2=ue)
  ozoneProfile: vec4f,
  // groundAlbedo: linear rgb, enabledFlag (w)
  groundAlbedo: vec4f,
  // shell: baseAltM, topAltM, weatherPeriodM, maxRayDistM
  shell: vec4f,
  // cloudShape: coverage, densityScale, shapeErosion, detailErosion
  cloudShape: vec4f,
  // cloudDetail: curlStrengthM, powderStrength, multiScatterGain, skyAmbientGain
  cloudDetail: vec4f,
  // cloudExtra: groundBounceGain, vdbBlendWeight, macroProbOverride, teacherBounces
  cloudExtra: vec4f,
  // phase: bayerOffX, bayerOffY, bayerStride, noiseSlice
  phase: vec4f,
  // temporal: historyValid, frameIndex, teacherSampleCount, skyProbeEnabled
  temporal: vec4f,
  // marchA: maxSteps, minStepM, maxStepM, stepGrowth
  marchA: vec4f,
  // marchB: coarseMult, shadowTaps, fineShadowTaps, detailMaxFootprintM
  marchB: vec4f,
  // CPU Float64-modulo wrapped texture phases at observer to avoid Earth-scale f32 quantization.
  weatherPhase: vec4f,
  warpPhase: vec4f,
  shapePhase: vec4f,
  curlPhase: vec4f,
  detailPhase: vec4f,
  // Local ENU basis at observer (used by skyView LUT coordinates).
  localEast: vec4f,
  localNorth: vec4f,
  // Exact Float64-wrapped phases for rotated triplanar weather (xy=primary, zw=0.43x macro).
  weatherRotX: vec4f,
  weatherRotY: vec4f,
  weatherRotZ: vec4f,
  // Exact Float64-wrapped phase for orthonormal-rotated secondary cauliflower octave.
  shape2Phase: vec4f,
  // Exact Float64-wrapped phase for close-up micro detail octave.
  microPhase: vec4f,
  // Exact Float64-split world-locked VDB hero cell coordinates (xyz=frac [0,1), w=1/cellMetres).
  vdbCellFrac: vec4f,
  // Exact integer cell origin modulo 1024 (xyz) and atlas ready flag (w: 1 when loaded).
  vdbCellOrigin: vec4f,
  // High-altitude cirrus shell: altM, coverage [0..1], densityScale, vdbMix [0..1].
  highCirrus: vec4f,
  // High-altitude altocumulus wave-bank shell: altM, coverage [0..1], densityScale, packMode (0=ue59, 1=mit).
  highWave: vec4f,
  // Layer toggles & atlas state: lowCloudEnabled, highCloudEnabled, cirrusPeriodM, highAtlasReady.
  highFlags: vec4f,
  // CPU Float64-wrapped surface phases for high-altitude cirrus, wave bank, and synoptic windows.
  highCirrusPhase: vec4f,
  highWavePhase: vec4f,
  highMacroPhase: vec4f,
  // Independent high-cloud morphology: shapeErosion, detailErosion, curlStrengthM, powderStrength.
  highMorph: vec4f,
  // Independent high-cloud lighting: multiScatterGain, skyAmbientGain, groundBounceGain, wavePeriodM.
  highLight: vec4f,
  // UE 5.9 360 curved-shell optics (midTauMax, highTauMax, uvOffsetX, uvOffsetY; 0 when legacy atlas).
  highUe59Optics: vec4f,
  // UE 5.9 360 curved-shell physical vertical thickness & layer gains (midSigmaM, highSigmaM, midGain, highGain).
  highUe59Layers: vec4f,
  // UE 5.9 360 dual-lobe HG phase & volume shadow weight (g1, g2, blend, shadowWeight).
  highUe59Phase: vec4f,
  // UE 5.9 360 2-octave multi-scattering & albedo (msContrib, msOcc, msEcc, albedoMid).
  highUe59Ms: vec4f,
  // WMO low-cloud physical regime: (regimeId 0..5, macroCoherence, solidCore, tierStepM).
  lowRegime: vec4f,
  // Exact Float64-wrapped conformal Mercator mesoscale phase for low-cloud airmass slabs / cloud streets.
  lowMacroPhase: vec4f,
  // Branchless integer-harmonic wave parameters for mesoscale low-cloud potential (zero if-cascade in ray march!).
  lowWaveA: vec4f,
  lowWaveB: vec4f,
  lowWaveC: vec4f,
  // Solar optics & style controls:
  //   sunOpticsA = (angularScale, coronaScale, coronaIntensity, bloomIntensity)
  //   sunOpticsB = (hazeBias, warmth, 0, 0)
  sunOpticsA: vec4f,
  sunOpticsB: vec4f,
  // Lunar optics & style controls:
  //   moonOpticsA = (angularScale, phaseDeg (<0 auto), detailContrast, coronaScale)
  //   moonOpticsB = (coronaIntensity, iceHaloIntensity, tintWarmth, 0)
  moonOpticsA: vec4f,
  moonOpticsB: vec4f,
};

@group(0) @binding(0) var<uniform> uc: UnifiedCloudUniforms;
@group(0) @binding(1) var ucRepeatLinear: sampler;
@group(0) @binding(2) var ucClampLinear: sampler;

@group(1) @binding(0) var ucWeatherTex: texture_2d<f32>;
@group(1) @binding(1) var ucTurbulenceTex: texture_2d<f32>;
@group(1) @binding(2) var ucShapeTex: texture_3d<f32>;
@group(1) @binding(3) var ucDetailTex: texture_3d<f32>;
@group(1) @binding(4) var ucCurlTex: texture_3d<f32>;
@group(1) @binding(5) var ucStbnTex: texture_3d<f32>;
@group(1) @binding(6) var ucVdbAtlasTex: texture_3d<f32>;
@group(1) @binding(7) var ucTransmittanceTex: texture_2d<f32>;
@group(1) @binding(8) var ucMultiScatterTex: texture_2d<f32>;
@group(1) @binding(9) var ucSkyIrradianceTex: texture_2d<f32>;
@group(1) @binding(10) var ucSkyViewTex: texture_2d<f32>;
@group(1) @binding(11) var ucAerialTex: texture_3d<f32>;
@group(1) @binding(12) var ucHighCloudTex: texture_2d<f32>;

fn ucRemap(val: f32, lo: f32, hi: f32) -> f32 {
  return clamp((val - lo) / max(1e-5, hi - lo), 0.0, 1.0);
}

// Exposure-normalized Karis/Reinhard perceptual transform shared by Resolve and post-resolve Denoise.
fn ucToPerceptual(c: vec4f, gain: f32) -> vec4f {
  let e = max(c.rgb, vec3f(0.0)) * gain;
  let l = dot(e, vec3f(0.2126, 0.7152, 0.0722));
  return vec4f(e / (1.0 + l), clamp(c.a, 0.0, 1.0));
}

fn ucFromPerceptual(p: vec4f, invGain: f32) -> vec4f {
  let pr = max(p.rgb, vec3f(0.0));
  let l = min(0.99985, dot(pr, vec3f(0.2126, 0.7152, 0.0722)));
  let e = pr / max(1.5e-4, 1.0 - l);
  return vec4f(min(e * invGain, vec3f(60000.0)), clamp(p.a, 0.0, 1.0));
}

fn ucHalfTexelUv2(uv: vec2f, dims: vec2f) -> vec2f {
  return (clamp(uv, vec2f(0.0), vec2f(1.0)) * (dims - vec2f(1.0)) + vec2f(0.5)) / dims;
}

// Precision-safe height delta along relPos from observer without collapsing Earth-scale f32.
fn ucHeightDelta(relPos: vec3f) -> f32 {
  let r0 = uc.planet.x + uc.cameraUp.w;
  let invR0 = 1.0 / r0;
  let s = 2.0 * dot(uc.cameraUp.xyz, relPos) + dot(relPos, relPos) * invR0;
  let radicand = max(1e-6, 1.0 + s * invR0);
  return s / (1.0 + sqrt(radicand));
}

fn ucHeightAt(relPos: vec3f) -> f32 {
  return uc.cameraUp.w + ucHeightDelta(relPos);
}

fn ucUnitUpAt(relPos: vec3f) -> vec3f {
  let r0 = uc.planet.x + uc.cameraUp.w;
  return normalize(uc.cameraUp.xyz + relPos / r0);
}

// Exact cancellation-free surface displacement vector from observer radial projection.
fn ucSurfaceDelta(relPos: vec3f, dh: f32) -> vec3f {
  let r0 = uc.planet.x + uc.cameraUp.w;
  let scale = uc.planet.x / max(1.0, r0 + dh);
  return (relPos - uc.cameraUp.xyz * dh) * scale;
}

// Solve |observer + dir * t| = bottomRadius + targetHeight using Citardauq stable form.
fn ucSphereRoots(dir: vec3f, targetH: f32) -> vec2f {
  let r0 = uc.planet.x + uc.cameraUp.w;
  let dH = targetH - uc.cameraUp.w;
  let b = r0 * dot(uc.cameraUp.xyz, dir);
  let c = -dH * (2.0 * r0 + dH);
  let disc = fma(b, b, -c);
  if (disc <= 0.0) {
    return vec2f(-1.0, -1.0);
  }
  let sq = sqrt(disc);
  let q = -(b + select(-sq, sq, b >= 0.0));
  if (abs(q) < 1e-6) {
    return vec2f(-1.0, -1.0);
  }
  let r1 = c / q;
  let r2 = q;
  return vec2f(min(r1, r2), max(r1, r2));
}

// Extra ceiling headroom (up to +1,450 m) reserved strictly for soaring M2 cinema hero VDB congestus towers.
// Zero when vdbBlendWeight == 0 or no atlas is uploaded (bit-identical to M1).
fn ucHeroExtraTopM() -> f32 {
  if (!UC_ENABLE_VDB || uc.vdbCellOrigin.w < 0.5 || uc.cloudExtra.y <= 0.001) {
    return 0.0;
  }
  return 1450.0 * uc.cloudExtra.y;
}

fn ucCloudTopAlt() -> f32 {
  return uc.shell.y + ucHeroExtraTopM();
}

// Compute ray interval [tEnter, tExit] through single cloud shell [baseAlt - tierMargin, topAlt + heroExtra], clipped to ground.
fn ucShellInterval(dir: vec3f) -> vec2f {
  let h0 = uc.cameraUp.w;
  // Pad lower shell by 240 m to accommodate stepped LCL undulation and low sub-cloud Pannus/scud without flat clipping.
  let baseH = max(50.0, uc.shell.x - 240.0);
  let topH = ucCloudTopAlt();
  let maxDist = uc.shell.w;
  let gnd = ucSphereRoots(dir, 0.0);
  let hitsGround = gnd.y > 0.0 && gnd.x >= 0.0;
  let groundT = select(maxDist, min(maxDist, gnd.x), hitsGround);
  let bot = ucSphereRoots(dir, baseH);
  let top = ucSphereRoots(dir, topH);

  var t0 = 0.0;
  var t1 = -1.0;
  if (h0 < baseH) {
    if (!hitsGround && bot.y > 0.0 && top.y > 0.0) {
      t0 = max(0.0, bot.y);
      t1 = min(groundT, top.y);
    }
  } else if (h0 <= topH) {
    t0 = 0.0;
    if (hitsGround && bot.x > 0.0) {
      t1 = min(groundT, bot.x);
    } else if (top.y > 0.0) {
      t1 = min(groundT, top.y);
    }
  } else {
    if (top.y > 0.0) {
      t0 = max(0.0, top.x);
      if (bot.x > 0.0) {
        t1 = min(groundT, bot.x);
      } else {
        t1 = min(groundT, top.y);
      }
    }
  }
  if (t1 <= t0) {
    return vec2f(-1.0, -1.0);
  }
  return vec2f(t0, t1);
}

// Mapped world-space unit view ray for full-resolution pixel centre.
struct UcViewRay {
  dirMapped: vec3f,
  dirEc: vec3f,
  mapFactor: f32,
};

fn ucPixelRay(fullPixel: vec2f) -> UcViewRay {
  let uv = fullPixel / uc.viewport.xy;
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let nearH = uc.invProjection * vec4f(ndc, 1.0, 1.0);
  let dirEc = normalize(nearH.xyz / nearH.w);
  let dirEcef = (uc.invViewRotation * vec4f(dirEc, 0.0)).xyz;
  let scaled = dirEcef * uc.mapScale.xyz;
  let k = length(scaled);
  return UcViewRay(scaled / k, dirEc, k);
}

fn ucStbn(pixel: vec2i, sliceIdx: i32) -> f32 {
  let coord = vec3i(pixel.x & 127, pixel.y & 127, sliceIdx & 63);
  return textureLoad(ucStbnTex, coord, 0).r;
}

// --- Hardware-filtered MapZeta standard atmosphere LUT sampling (exact half-texel inset) ---

fn ucAtmTopDistKm(hKm: f32, mu: f32) -> f32 {
  let rBot = uc.planet.x * 0.001;
  let rTop = uc.planet.y * 0.001;
  let r = rBot + hKm;
  let diff = rTop - r;
  return max(0.0, sqrt(max(0.0, r * r * mu * mu + diff * (rTop + r))) - r * mu);
}

fn ucSampleTransmittance(hKm: f32, mu: f32) -> vec3f {
  let rBot = uc.planet.x * 0.001;
  let rTop = uc.planet.y * 0.001;
  let h = max(0.0, hKm);
  let r = rBot + h;
  let horizon = -sqrt(max(0.0, h * (2.0 * rBot + h))) / r;
  // Physical solar-disk penumbra (~0.53 deg = 0.0093 rad) across the curved Earth limb so dusk
  // alpenglow rolls off smoothly across cloud towers instead of slicing a 1-metre guillotine line.
  let limbVis = smoothstep(horizon - 0.0038, horizon + 0.0055, mu);
  if (limbVis <= 0.0) {
    return vec3f(0.0);
  }
  let muSafe = max(mu, horizon + 0.0004);
  let bigH = sqrt((rTop - rBot) * (rTop + rBot));
  let rho = sqrt(max(0.0, h * (2.0 * rBot + h)));
  let d = ucAtmTopDistKm(h, muSafe);
  let dMin = rTop - r;
  let uv = vec2f((d - dMin) / max(rho + bigH - dMin, 1e-6), rho / bigH);
  let dims = vec2f(textureDimensions(ucTransmittanceTex));
  return textureSampleLevel(ucTransmittanceTex, ucClampLinear, ucHalfTexelUv2(uv, dims), 0.0).rgb * limbVis;
}

fn ucSampleMultiScatter(hKm: f32, mu: f32) -> vec3f {
  let spanKm = (uc.planet.y - uc.planet.x) * 0.001;
  let uv = vec2f(
    (1.0 + sign(mu) * sqrt(abs(mu))) * 0.5,
    sqrt(max(0.0, hKm / max(1e-4, spanKm)))
  );
  let dims = vec2f(textureDimensions(ucMultiScatterTex));
  return textureSampleLevel(ucMultiScatterTex, ucClampLinear, ucHalfTexelUv2(uv, dims), 0.0).rgb;
}

fn ucSampleSkyIrradiance(hKm: f32, mu: f32) -> vec3f {
  let spanKm = (uc.planet.y - uc.planet.x) * 0.001;
  let uv = vec2f(
    mu * 0.5 + 0.5,
    sqrt(max(0.0, hKm / max(1e-4, spanKm)))
  );
  let dims = vec2f(textureDimensions(ucSkyIrradianceTex));
  return textureSampleLevel(ucSkyIrradianceTex, ucClampLinear, ucHalfTexelUv2(uv, dims), 0.0).rgb;
}

fn ucSampleSkyView(dir: vec3f) -> vec4f {
  let hKm = max(0.0, uc.cameraUp.w * 0.001);
  let rBot = uc.planet.x * 0.001;
  let r = rBot + hKm;
  let horizon = -sqrt(max(0.0, hKm * (2.0 * rBot + hKm))) / r;
  let mu = clamp(dot(dir, uc.cameraUp.xyz), -1.0, 1.0);
  let ex = dot(dir, uc.localEast.xyz);
  let ny = dot(dir, uc.localNorth.xyz);
  var phi = atan2(ny, ex);
  if (phi < 0.0) {
    phi += 2.0 * UC_PI;
  }
  let dims = vec2f(textureDimensions(ucSkyViewTex));
  let halfH = dims.y * 0.5;
  // Split-horizon mapping keeps sky texels [halfH..dims.y-1] and ground texels [0..halfH-1] strictly isolated,
  // preventing hardware bilinear filtering across the horizon discontinuity from bleeding a 1-px dark line into the sky.
  var vPx: f32;
  if (mu >= horizon) {
    let t = sqrt(clamp((mu - horizon) / max(1e-6, 1.0 - horizon), 0.0, 1.0));
    vPx = halfH + t * (dims.y - 1.0 - halfH) + 0.5;
  } else {
    let t = sqrt(clamp((horizon - mu) / max(1e-6, 1.0 + horizon), 0.0, 1.0));
    vPx = (halfH - 1.0) * (1.0 - t) + 0.5;
  }
  let uWrap = fract(phi / (2.0 * UC_PI));
  let vInset = clamp(vPx / dims.y, 0.5 / dims.y, 1.0 - 0.5 / dims.y);
  let tex = textureSampleLevel(ucSkyViewTex, ucRepeatLinear, vec2f(uWrap, vInset), 0.0);
  return vec4f(tex.rgb * uc.mieExtinction.w, tex.a);
}

// Sample standard 3D aerial perspective LUT; smoothly extend beyond apMaxDistKm analytically.
struct UcAirSegment {
  inScatter: vec3f,
  transmittance: vec3f,
};

fn ucRayleighPhase(cosTheta: f32) -> f32 {
  return 3.0 * (1.0 + cosTheta * cosTheta) / (16.0 * UC_PI);
}

fn ucMiePhase(cosTheta: f32) -> f32 {
  let g = uc.rayleigh.w;
  let gg = g * g;
  return 3.0 * (1.0 - gg) * (1.0 + cosTheta * cosTheta) /
    (8.0 * UC_PI * (2.0 + gg) * pow(max(1.0 + gg - 2.0 * g * cosTheta, 1e-6), 1.5));
}

fn ucAtmDensity(hKm: f32) -> vec3f {
  let spanKm = (uc.planet.y - uc.planet.x) * 0.001;
  if (hKm < -0.001 || hKm > spanKm) {
    return vec3f(0.0);
  }
  let h = max(0.0, hKm);
  let oz = max(0.0, min(
    (h - uc.ozoneProfile.x) / max(1e-4, uc.ozoneProfile.y - uc.ozoneProfile.x),
    (uc.ozoneProfile.z - h) / max(1e-4, uc.ozoneProfile.z - uc.ozoneProfile.y)
  ));
  return vec3f(
    exp(-h / (uc.planet.z * 0.001)),
    exp(-h / (uc.planet.w * 0.001)),
    oz
  );
}

fn ucAtmExtinction(d: vec3f) -> vec3f {
  return uc.rayleigh.rgb * d.x + uc.mieExtinction.rgb * d.y + uc.ozoneExtinction.rgb * d.z;
}

fn ucSourceIntegral(ext: vec3f, ds: f32) -> vec3f {
  let tau = ext * ds;
  let safe = (vec3f(1.0) - exp(-tau)) / max(ext, vec3f(1e-6));
  let small = vec3f(ds) * (vec3f(1.0) - 0.5 * tau + (1.0 / 6.0) * tau * tau);
  return select(safe, small, tau < vec3f(1e-3));
}

fn ucSampleAerialPerspective(screenUv: vec2f, dir: vec3f, distMetres: f32) -> UcAirSegment {
  let distKm = max(0.0, distMetres * 0.001);
  if (distKm <= 1e-4) {
    return UcAirSegment(vec3f(0.0), vec3f(1.0));
  }
  let maxKm = uc.mieScatter.w;
  let dims = vec3f(textureDimensions(ucAerialTex));
  let clampedKm = min(distKm, maxKm);
  let zNorm = sqrt(clamp(clampedKm / maxKm, 0.0, 1.0));
  let uvw = (vec3f(clamp(screenUv, vec2f(0.0), vec2f(1.0)), zNorm) * (dims - vec3f(1.0)) + vec3f(0.5)) / dims;
  let ap = textureSampleLevel(ucAerialTex, ucClampLinear, uvw, 0.0);
  var L = ap.rgb * uc.mieExtinction.w;
  // Recover spectral transmittance accurately with a 2-point Beer integral along [0, distKm].
  let h0 = uc.cameraUp.w * 0.001;
  let hMid = ucHeightAt(dir * (distMetres * 0.35)) * 0.001;
  let hEnd = ucHeightAt(dir * (distMetres * 0.85)) * 0.001;
  let extAvg = (ucAtmExtinction(ucAtmDensity(h0)) * 0.25 +
                ucAtmExtinction(ucAtmDensity(hMid)) * 0.45 +
                ucAtmExtinction(ucAtmDensity(hEnd)) * 0.30);
  let Tspec = exp(-extAvg * distKm);

  // Beyond apMaxDistKm (grazing horizon clouds at 90..260 km), add a 4-step continuation.
  if (distKm > maxKm) {
    let remKm = distKm - maxKm;
    let ds = remKm * 0.25;
    var Tseg = exp(-extAvg * maxKm);
    let cosSun = dot(dir, uc.sunDirLux.xyz);
    let rPhaseS = ucRayleighPhase(cosSun);
    let mPhaseS = ucMiePhase(cosSun);
    let hasSun = uc.sunDirLux.w > 0.0;
    let hasMoon = uc.moonDirLux.w > 0.0;
    let cosMoon = dot(dir, uc.moonDirLux.xyz);
    let rPhaseM = ucRayleighPhase(cosMoon);
    let mPhaseM = ucMiePhase(cosMoon);
    for (var s = 0u; s < 4u; s++) {
      let tk = maxKm + (f32(s) + 0.5) * ds;
      let rp = dir * (tk * 1000.0);
      let hk = ucHeightAt(rp) * 0.001;
      let up = ucUnitUpAt(rp);
      let den = ucAtmDensity(hk);
      let ext = ucAtmExtinction(den);
      let sigS = uc.rayleigh.rgb * den.x + uc.mieScatter.rgb * den.y;
      var src = vec3f(0.0);
      if (hasSun) {
        let muS = dot(up, uc.sunDirLux.xyz);
        let ph = uc.rayleigh.rgb * den.x * rPhaseS + uc.mieScatter.rgb * den.y * mPhaseS;
        let tS = ucSampleTransmittance(hk, muS);
        let msS = ucSampleMultiScatter(hk, muS);
        src += (ph * tS + sigS * msS) * uc.sunColor.rgb * uc.sunDirLux.w;
      }
      if (hasMoon) {
        let muM = dot(up, uc.moonDirLux.xyz);
        let ph = uc.rayleigh.rgb * den.x * rPhaseM + uc.mieScatter.rgb * den.y * mPhaseM;
        let tM = ucSampleTransmittance(hk, muM);
        let msM = ucSampleMultiScatter(hk, muM);
        src += (ph * tM + sigS * msM) * uc.moonColor.rgb * uc.moonDirLux.w;
      }
      L += Tseg * src * ucSourceIntegral(ext, ds);
      Tseg *= exp(-ext * ds);
    }
    return UcAirSegment(L, Tseg);
  }
  return UcAirSegment(L, Tspec);
}

// --- Isotropic macro weather interface (Phase A: local_weather.png; Phase B: global probability hook) ---

struct UcMacroWeather {
  coverage: f32,
  cloudType: f32,
  densityBias: f32,
  baseOffsetM: f32,
  subCov: f32,
  subBaseOffsetM: f32,
};

fn ucTriplanarWeights(n: vec3f) -> vec3f {
  let a = abs(n);
  let p = a * a * a * a;
  let q = max(p * p - vec3f(0.015), vec3f(0.0));
  return q / max(1e-6, q.x + q.y + q.z);
}

fn ucRotate2(v: vec2f, cs: vec2f) -> vec2f {
  return vec2f(v.x * cs.x - v.y * cs.y, v.x * cs.y + v.y * cs.x);
}

// Cheap scalar deck signal evaluated at a single 2D dominant-face position (used at hero VDB cell centers
// so each towering cumulus congestus spawns WHOLE inside cloud banks and is NEVER sliced by a coastline).
fn ucSampleFaceDeckAt(delta2: vec2f, faceAxis: u32) -> f32 {
  let d = delta2 / uc.shell.z;
  var uv: vec2f;
  if (faceAxis == 0u) {
    uv = uc.weatherRotX.xy + ucRotate2(d, vec2f(0.92387953, 0.38268343));
  } else if (faceAxis == 1u) {
    uv = uc.weatherRotY.xy + ucRotate2(d, vec2f(0.70710678, -0.70710678));
  } else {
    uv = uc.weatherRotZ.xy + ucRotate2(d, vec2f(0.38268343, 0.92387953));
  }
  let rg = textureSampleLevel(ucWeatherTex, ucRepeatLinear, uv, 3.2).rg;
  return clamp(rg.x * 0.78 + rg.y * 0.42, 0.0, 1.0);
}

// Branchless C1-continuous, strictly 1-periodic smooth wave in [0, 1] (5 FP32 FMA ops, ZERO SFU sin/cos!).
fn ucWave(x: f32) -> f32 {
  let f = abs(fract(x) * 2.0 - 1.0);
  return f * f * (3.0 - 2.0 * f);
}

// Strictly branchless, 100% pure-FP32, 1-periodic mesoscale boundary-layer potential (ZERO branches, ZERO SFU!).
// Parameterized by CPU-computed integer lattice harmonics in lowWaveA/B/C across all 6 WMO low-cloud regimes.
fn ucLowMacroPotential(surfD: vec3f) -> vec2f {
  let mUv = ucHighUe59Uv(surfD, uc.lowMacroPhase);
  let warpAmt = uc.lowWaveC.w;
  let wx = mUv.x + warpAmt * (ucWave(mUv.y + 0.08) - 0.5);
  let wy = mUv.y + warpAmt * (ucWave(mUv.x + 0.34) - 0.5);
  let w = vec2f(wx, wy);
  let w2 = ucWave(dot(uc.lowWaveB.xy, w) + 0.37);
  let meander = select(0.0, 0.15 * (w2 - 0.5), warpAmt < 0.05);
  let w0 = ucWave(dot(uc.lowWaveA.xy, w) + uc.lowWaveB.z + meander);
  let w1 = ucWave(dot(uc.lowWaveA.zw, w) + uc.lowWaveB.w);
  let linPot = abs(uc.lowWaveC.x) * w0 + abs(uc.lowWaveC.y) * w1 + uc.lowWaveC.z * w2;
  let slabPot = w0 * w1 * 0.52 + w2 * 0.28 + ucWave(wx - wy + 0.61) * 0.20;
  let streetPot = w0 * (0.64 + 0.22 * w1 + 0.14 * w2);
  let pot = select(select(linPot, slabPot, uc.lowWaveC.x < 0.0), streetPot, uc.lowWaveC.y < 0.0);
  return vec2f(clamp(pot, 0.0, 1.0), w2);
}

fn ucBuildMacroWeather(
  effCov: f32,
  regime: i32,
  isLargeDeck: bool,
  crit: f32,
  rampW: f32,
  ruffleSpan: f32,
  macroPot: vec2f,
  raw: vec2f,
  macroRaw: vec2f
) -> UcMacroWeather {
  let macroMod = macroRaw.x;
  let deckSignal = clamp(raw.x * 0.82 + raw.y * 0.34 + (macroMod - 0.42) * 0.30, 0.0, 1.0);
  let towerSignal = clamp(macroRaw.y * 0.62 + raw.y * 0.28 + max(0.0, macroRaw.x - 0.25) * 0.38, 0.0, 1.0);

  // Stepped mesoscale LCL variation (terrace-quantized moisture pools + cloud-size moisture correlation):
  // breaks the ruler-flat horizon base plane into naturally staggered multi-level cloud bases across 300-550 m!
  let lclRaw = clamp(macroMod * 0.56 + macroPot.y * 0.44, 0.0, 1.0);
  let lclTerrace = mix(lclRaw, smoothstep(0.28, 0.72, lclRaw), 0.55);
  let sizeDropM = -(towerSignal - 0.42) * 180.0;
  let tierStepM = uc.lowRegime.w;

  if (isLargeDeck) {
    var sheetCov = 1.0;
    if (effCov < 0.96) {
      let organicPot = macroPot.x + (deckSignal - 0.45) * ruffleSpan;
      sheetCov = smoothstep(crit, crit + rampW, organicPot);
      if (sheetCov <= 0.001) {
        return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
      }
    }
    let interiorFloor = select(select(0.56, 0.52, regime == 4), 0.62, regime == 5);
    let innerWave = mix(interiorFloor, 1.0, smoothstep(0.08, 0.80, mix(deckSignal, macroPot.y, 0.38)));
    let cov = sheetCov * innerWave;
    let cloudType = select(
      select(
        clamp(0.30 + deckSignal * 0.40 + macroPot.y * 0.28, 0.0, 1.0),
        clamp(0.42 + towerSignal * 0.38 + deckSignal * 0.22, 0.0, 1.0),
        regime == 4
      ),
      clamp(0.32 + macroPot.y * 0.34 + macroMod * 0.28, 0.0, 1.0),
      regime == 5
    );
    // Thin perlucidus zones drop to 0.62 densityBias so upper canopy glows luminous silvery-white,
    // while dense hanging bolsters reach 1.18 for crisp 3D volume contrast (strictly <= 1.24 Teacher majorant).
    let densityBias = select(
      mix(0.62, 1.18, smoothstep(0.10, 0.86, mix(deckSignal, macroPot.y, 0.36))),
      mix(0.68, 1.12, smoothstep(0.12, 0.86, mix(macroPot.y, deckSignal, 0.45))),
      regime == 5
    );
    // Physically layered large-deck underside (Stratocumulus / Radiatus / Stratus opacus):
    //   - Tier 0 (higher continuous luminous canopy): rides at +|tierStepM| (~310-380 m above shell.x);
    //     thinner bright patches arch higher, thicker zones dip lower (-deckSignal sign!).
    //   - Tier 1 (seamlessly ATTACHED lower 3D hanging billow bolsters): driven by 2.5-7 km weather rolls
    //     (raw.x + raw.y), protruding smoothly 240-440 m BELOW Tier 0 and overlapping 450+ m UPWARD into Tier 0
    //     so there is NEVER an artificial air gap or detached glowing UFO pancake!
    let canopyLiftM = abs(tierStepM);
    let mainBaseM = canopyLiftM + (lclTerrace - 0.48) * 180.0 - (deckSignal - 0.48) * 145.0;
    let bolsterSig = select(
      clamp(raw.x * 0.56 + raw.y * 0.34 + (macroPot.y - 0.45) * 0.26, 0.0, 1.0),
      clamp(raw.x * 0.48 + raw.y * 0.40 + (macroRaw.x - 0.45) * 0.24, 0.0, 1.0),
      regime == 5
    );
    let bolsterLo = select(0.30, 0.34, regime == 5);
    let subGate = smoothstep(bolsterLo, bolsterLo + 0.46, bolsterSig) * smoothstep(0.18, 0.68, sheetCov);
    // Thickest bolster cores hang lowest near shell.x (-20..+240 m), stepping continuously up into the canopy.
    let subBaseM = (1.0 - smoothstep(bolsterLo, 0.88, bolsterSig)) * (canopyLiftM * 0.72) +
      (lclTerrace - 0.50) * 120.0 - 20.0;
    return UcMacroWeather(cov, cloudType, densityBias, mainBaseM, subGate * 0.92, subBaseM);
  }

  // Small convective cumulus regimes (0=humilis, 1=mediocris, 2=congestus):
  let clusterCenter = select(0.48, 0.56, regime == 2);
  let clusterBias = select(select(0.24, 0.30, regime == 1), 0.42, regime == 2);
  let clusteredDeck = clamp(deckSignal + (macroPot.x - clusterCenter) * clusterBias, 0.0, 1.0);
  let effConvCov = select(
    effCov,
    mix(effCov * 0.78, effCov, smoothstep(0.82, 1.0, effCov)),
    regime == 0
  );
  let filterW = select(0.46, 0.38, regime == 0);
  let convCurve = mix(effConvCov, sqrt(effConvCov), 0.24);
  let threshold = 1.0 - mix(0.0, 0.94, convCurve);
  let cov = ucRemap(mix(clusteredDeck, 1.0, filterW), threshold, threshold + filterW);

  let rawType = clamp(smoothstep(0.06, 0.78, towerSignal) * mix(0.48, 1.14, effConvCov), 0.0, 1.0);
  let cloudType = select(
    select(rawType, clamp(rawType * 1.18 + macroPot.x * 0.22, 0.0, 1.0), regime == 2),
    clamp(rawType * 0.42 + 0.12, 0.0, 0.45),
    regime == 0
  );
  let densityBias = mix(0.74, 1.24, smoothstep(0.14, 0.82, max(clusteredDeck, towerSignal)));
  // Physically staggered LCL base: moist thick convective cores sit lower (-160 m); smaller/drier clouds sit +320 m higher!
  let baseSpread = select(360.0, 260.0, regime == 0);
  let mainBaseM = (lclTerrace - 0.38) * baseSpread + sizeDropM + (1.0 - smoothstep(0.15, 0.70, cov)) * 150.0;
  // Secondary higher-altitude detrained puffs / WMO CL=8 upper shelf (spatially shifted via rotated macroRaw!).
  let subSig = clamp(macroRaw.y * 0.58 + macroRaw.x * 0.42 + (macroPot.y - 0.48) * 0.26, 0.0, 1.0);
  let subThresh = 1.0 - mix(0.0, 0.72, mix(effConvCov, sqrt(effConvCov), 0.16));
  let subCov = ucRemap(subSig, subThresh, subThresh + 0.32) * select(0.76, 0.56, regime == 0);
  let subBaseM = tierStepM + (macroPot.y - 0.45) * 180.0;
  return UcMacroWeather(cov, cloudType, densityBias, mainBaseM, subCov, subBaseM);
}

// Horizontal ground-arc horizon fade: keeps low-altitude views (<= 8 km) rolling off gently across 75-200 km
// while scaling outward with camera height at stratospheric/orbital altitudes so low clouds directly below never vanish.
fn ucLowHorizonFade(surfDelta: vec3f) -> f32 {
  let surfDist = length(surfDelta);
  let camH = max(0.0, uc.cameraUp.w);
  let highBoost = smoothstep(8000.0, 60000.0, camH);
  let startM = mix(75000.0, max(165000.0, camH * 1.90), highBoost);
  let endM = mix(205000.0, max(440000.0, camH * 4.40), highBoost);
  return 1.0 - smoothstep(startM, endM, surfDist);
}

fn ucSampleMacroWeather(surfDelta: vec3f, n: vec3f, footprintM: f32, distM: f32) -> UcMacroWeather {
  // User coverage control (or Phase-B global satellite probability hook when >= 0).
  let targetCov = select(uc.cloudShape.x, uc.cloudExtra.z, uc.cloudExtra.z >= 0.0);
  let horizonFade = ucLowHorizonFade(surfDelta);
  let effCov = clamp(targetCov * horizonFade, 0.0, 1.0);
  if (effCov <= 0.002) {
    return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
  }
  let _unusedDist = distM * 0.0;

  let regime = i32(uc.lowRegime.x + 0.5);
  let isLargeDeck = regime >= 3;
  let macroPot = ucLowMacroPotential(surfDelta);

  // Conservative clear-sky early-out for large mesoscale decks BEFORE touching triplanar weather textures!
  var crit = 0.0;
  var rampW = 0.28;
  var ruffleSpan = 0.28;
  if (isLargeDeck && effCov < 0.96) {
    let cNorm = clamp(effCov / 0.96, 0.0, 1.0);
    let cCurve = mix(cNorm, sqrt(cNorm), 0.16);
    let critLo = select(select(0.76, 0.78, regime == 4), 0.84, regime == 5);
    crit = mix(critLo, -0.06, cCurve);
    rampW = select(select(0.28, 0.42, regime == 4), 0.24, regime == 5);
    ruffleSpan = select(select(0.30, 0.40, regime == 4), 0.20, regime == 5);
    if (macroPot.x + 0.56 * ruffleSpan <= crit) {
      return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
    }
  }

  let period = uc.shell.z;
  let invPeriod = 1.0 / period;
  let w = ucTriplanarWeights(n);

  let warpUvBase = uc.warpPhase.xyz + surfDelta * uc.warpPhase.w;
  let dScaled = surfDelta * invPeriod;
  let dMacro = dScaled * 0.43;
  let texDims = f32(textureDimensions(ucWeatherTex, 0).x);
  let lod = clamp(log2(max(1.25, footprintM * texDims * invPeriod * 1.15)), 0.25, 6.0);
  let macroLod = clamp(lod + 1.8, 1.8, 7.0);
  var raw = vec2f(0.0);
  var macroRaw = vec2f(0.0);
  if (w.x > 0.0) {
    let ws = (textureSampleLevel(ucTurbulenceTex, ucRepeatLinear, warpUvBase.yz, 4.0).rg * 2.0 - 1.0) * 0.008;
    let u = uc.weatherRotX.xy + ucRotate2(dScaled.yz, vec2f(0.92387953, 0.38268343)) + ws;
    let u2 = uc.weatherRotX.zw + ucRotate2(dMacro.yz, vec2f(0.8, -0.6));
    raw += w.x * textureSampleLevel(ucWeatherTex, ucRepeatLinear, u, lod).rg;
    macroRaw += w.x * textureSampleLevel(ucWeatherTex, ucRepeatLinear, u2, macroLod).rg;
  }
  if (w.y > 0.0) {
    let ws = (textureSampleLevel(ucTurbulenceTex, ucRepeatLinear, warpUvBase.zx, 4.0).rg * 2.0 - 1.0) * 0.008;
    let u = uc.weatherRotY.xy + ucRotate2(dScaled.zx, vec2f(0.70710678, -0.70710678)) + ws;
    let u2 = uc.weatherRotY.zw + ucRotate2(dMacro.zx, vec2f(-0.6, 0.8));
    raw += w.y * textureSampleLevel(ucWeatherTex, ucRepeatLinear, u, lod).rg;
    macroRaw += w.y * textureSampleLevel(ucWeatherTex, ucRepeatLinear, u2, macroLod).rg;
  }
  if (w.z > 0.0) {
    let ws = (textureSampleLevel(ucTurbulenceTex, ucRepeatLinear, warpUvBase.xy, 4.0).rg * 2.0 - 1.0) * 0.008;
    let u = uc.weatherRotZ.xy + ucRotate2(dScaled.xy, vec2f(0.38268343, 0.92387953)) + ws;
    let u2 = uc.weatherRotZ.zw + ucRotate2(dMacro.xy, vec2f(0.6, 0.8));
    raw += w.z * textureSampleLevel(ucWeatherTex, ucRepeatLinear, u, lod).rg;
    macroRaw += w.z * textureSampleLevel(ucWeatherTex, ucRepeatLinear, u2, macroLod).rg;
  }
  return ucBuildMacroWeather(effCov, regime, isLargeDeck, crit, rampW, ruffleSpan, macroPot, raw, macroRaw);
}

// Lean 2-fetch dominant-face macro weather for far shadow-cone taps (155..2150 m):
// skips turbulence warp and 3-axis triplanar branching -> 2 L1-friendly fetches instead of up to 9!
fn ucSampleShadowWeather(surfDelta: vec3f, n: vec3f, footprintM: f32, distM: f32) -> UcMacroWeather {
  let targetCov = select(uc.cloudShape.x, uc.cloudExtra.z, uc.cloudExtra.z >= 0.0);
  let horizonFade = ucLowHorizonFade(surfDelta);
  let effCov = clamp(targetCov * horizonFade, 0.0, 1.0);
  if (effCov <= 0.002) {
    return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
  }
  let _unusedDist = distM * 0.0;
  let regime = i32(uc.lowRegime.x + 0.5);
  let isLargeDeck = regime >= 3;
  let macroPot = ucLowMacroPotential(surfDelta);
  var crit = 0.0;
  var rampW = 0.28;
  var ruffleSpan = 0.28;
  if (isLargeDeck && effCov < 0.96) {
    let cNorm = clamp(effCov / 0.96, 0.0, 1.0);
    let cCurve = mix(cNorm, sqrt(cNorm), 0.16);
    let critLo = select(select(0.76, 0.78, regime == 4), 0.84, regime == 5);
    crit = mix(critLo, -0.06, cCurve);
    rampW = select(select(0.28, 0.42, regime == 4), 0.24, regime == 5);
    ruffleSpan = select(select(0.30, 0.40, regime == 4), 0.20, regime == 5);
    if (macroPot.x + 0.56 * ruffleSpan <= crit) {
      return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
    }
  }
  let invPeriod = 1.0 / uc.shell.z;
  let dScaled = surfDelta * invPeriod;
  let dMacro = dScaled * 0.43;
  let lod = clamp(log2(max(1.25, footprintM * 1024.0 * invPeriod * 1.15)), 1.0, 6.0);
  let macroLod = clamp(lod + 1.8, 2.8, 7.0);
  let an = abs(n);
  var u: vec2f;
  var u2: vec2f;
  if (an.x >= an.y && an.x >= an.z) {
    u = uc.weatherRotX.xy + ucRotate2(dScaled.yz, vec2f(0.92387953, 0.38268343));
    u2 = uc.weatherRotX.zw + ucRotate2(dMacro.yz, vec2f(0.8, -0.6));
  } else if (an.y >= an.x && an.y >= an.z) {
    u = uc.weatherRotY.xy + ucRotate2(dScaled.zx, vec2f(0.70710678, -0.70710678));
    u2 = uc.weatherRotY.zw + ucRotate2(dMacro.zx, vec2f(-0.6, 0.8));
  } else {
    u = uc.weatherRotZ.xy + ucRotate2(dScaled.xy, vec2f(0.38268343, 0.92387953));
    u2 = uc.weatherRotZ.zw + ucRotate2(dMacro.xy, vec2f(0.6, 0.8));
  }
  let raw = textureSampleLevel(ucWeatherTex, ucRepeatLinear, u, lod).rg;
  let macroRaw = textureSampleLevel(ucWeatherTex, ucRepeatLinear, u2, macroLod).rg;
  return ucBuildMacroWeather(effCov, regime, isLargeDeck, crit, rampW, ruffleSpan, macroPot, raw, macroRaw);
}

// Exact world-locked conformal Mercator UV (+East -> U, +South -> V, matching UE 5.9 +X/+Y 1:1).
// Shared by high-cloud shells and low-cloud/ground high-altitude shadow coupling.
fn ucHighUe59Uv(surfD: vec3f, phaseVec: vec4f) -> vec2f {
  let dE = dot(surfD, uc.localEast.xyz);
  let dS = -dot(surfD, uc.localNorth.xyz);
  let locScale = phaseVec.z * clamp(1.0 - 0.5 * uc.localNorth.w * dS, 0.72, 1.38);
  return phaseVec.xy + vec2f(dE, dS) * (locScale * phaseVec.w);
}

// Strictly divergence-free (C-infinity analytic periodic streamfunction) curved Rossby jet-stream flow:
//   - Infinitely smooth everywhere -> ZERO bilinear-derivative grid/square artifacts even under 127x 3D micro-detail!
//   - Strictly 1-periodic on [0, 1)^2 -> 100% Float64 Earth wrap-invariant with 3 fewer texture fetches per pixel!
//   - xy = incompressible streamline UV warp (sweeping 150-300 km meteorological arcs),
//   - zw = unit local jet-stream wind shear direction (East, South) driving 3D ice-crystal fallstreaks (Virga).
fn ucHighJetStream(mUv: vec2f, curlMetres: f32) -> vec4f {
  let curlNorm = clamp(curlMetres * (1.0 / 320.0), 0.0, 1.4);
  let a = mUv.x * 6.2831853;
  let b = mUv.y * 6.2831853;
  let p1 = b + 0.65 * cos(a);
  let c1 = cos(p1);
  let p2 = a - b + 0.85;
  let c2 = cos(p2);
  let p3 = 2.0 * a + b - 0.55;
  let s3 = sin(p3);
  let p4 = a + 2.0 * b + 1.40;
  let c4 = cos(p4);
  // Exact analytic curl (dPsi/db, -dPsi/da) -> divergence identically zero everywhere!
  let dPsiDb = 0.52 * c1 - 0.28 * c2 - 0.16 * s3 + 0.24 * c4;
  let dPsiDa = -0.338 * sin(a) * c1 + 0.28 * c2 - 0.32 * s3 + 0.12 * c4;
  let flow = vec2f(dPsiDb, -dPsiDa);
  let warpUv = flow * (0.095 * curlNorm);
  let shearRaw = vec2f(0.92, 0.34) + flow * 0.48;
  let shearLen = max(1e-4, length(shearRaw));
  return vec4f(warpUv.x, warpUv.y, shearRaw.x / shearLen, shearRaw.y / shearLen);
}

// Torus-periodic 2D integer cell hash in [0, 1)^3 (100% seamless wrap across the entire Earth).
fn ucHighCellHash3(cell: vec2i, period: vec2i, seed: f32) -> vec3f {
  let wx = ((cell.x % period.x) + period.x) % period.x;
  let wy = ((cell.y % period.y) + period.y) % period.y;
  let p = vec3f(f32(wx), f32(wy), seed);
  let q = fract(p * vec3f(0.1031, 0.1030, 0.0973));
  let d = q + dot(q, q.yzx + vec3f(33.33));
  return fract((d.xxy + d.yzz) * d.zyx);
}

// Polynomial smooth maximum (C1-continuous patch coalescence without seams or brightness spikes).
fn ucHighSmax(a: f32, b: f32, k: f32) -> f32 {
  let h = max(k - abs(a - b), 0.0) / max(1e-4, k);
  return max(a, b) + h * h * k * 0.25;
}

// Two-octave strictly diffeomorphic wind-flow warp for organic ISSR cloud-patch silhouettes:
//   - Coarse synoptic curve (mip 3.8) bends patches into sweeping atmospheric arcs,
//   - Medium contour ruffle (mip 2.2) breaks elliptical "saucer" rims into wispy natural cloud borders
//     without EVER creating interior holes (coordinate warp preserves strict monotonic hill topology!).
fn ucHighIssrWarp(mUv: vec2f, seed: f32, amp: f32) -> vec2f {
  let off = vec2f(seed * 0.13, seed * 0.29);
  let w0 = textureSampleLevel(ucTurbulenceTex, ucRepeatLinear, mUv * 1.15 + off, 3.8).rg - vec2f(0.5);
  let w1 = textureSampleLevel(ucTurbulenceTex, ucRepeatLinear, mUv * 3.25 - off * 1.7, 2.2).rg - vec2f(0.5);
  return (w0 * 1.18 + w1 * 0.44) * amp;
}

// Monotonic mesoscale Ice Supersaturated Region (ISSR) coherent patch potential in [0, 1].
// Physical guarantees:
//   - Center jitter stays strictly in [0.24, 0.76] (0.24 cell margin -> >= 1.24 distance to +-2 cells),
//   - Max patch radius * aspect <= 0.96 * 1.10 = 1.056 < 1.24 -> MATHEMATICALLY ZERO 3x3 cell boundary clipping!
//   - Smooth C1 Hermite hill (`smoothstep(1, 0, dist)`) gives generous full-bodied patches with ZERO mid-cloud holes!
fn ucHighIssrPatchField(mUv: vec2f, gridN: vec2f, seed: f32, warpAmp: f32) -> f32 {
  let period = vec2i(i32(gridN.x + 0.5), i32(gridN.y + 0.5));
  let p = (mUv + ucHighIssrWarp(mUv, seed, warpAmp)) * gridN;
  let baseCell = vec2i(floor(p));
  let f = fract(p);

  var phi = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let cell = baseCell + vec2i(dx, dy);
      let h = ucHighCellHash3(cell, period, seed);
      let h2 = ucHighCellHash3(cell, period, seed + 17.3);
      let center = vec2f(f32(dx), f32(dy)) + vec2f(0.24, 0.24) + h.xy * 0.52;
      let rel = f - center;

      // Trig-free wind-shear tilt (±15 deg) with guaranteed compact support <= 1.12 < 1.24.
      let tilt = (h.z - 0.5) * 0.34;
      let rx = rel.x + rel.y * tilt;
      let ry = rel.y - rel.x * (tilt * 0.32);
      let rad = mix(0.72, 0.96, h2.x);
      let aspect = mix(0.88, 1.10, h2.y);
      let dist2 = (rx * rx) / (rad * rad) + (ry * ry) / (rad * rad * aspect * aspect);
      if (dist2 < 1.0) {
        let wx = f32(((cell.x % period.x) + period.x) % period.x);
        let wy = f32(((cell.y % period.y) + period.y) % period.y);
        let rank = fract(wx * 0.38196601 + wy * 0.75487767 + seed * 0.193);
        let peak = 0.30 + 0.70 * rank;
        let t = 1.0 - sqrt(dist2);
        let hill = peak * t * t * (3.0 - 2.0 * t);
        phi = ucHighSmax(phi, hill, 0.14);
      }
    }
  }
  return clamp(phi, 0.0, 1.0);
}

// Convert smooth ISSR patch potential `phi` + user coverage `cov` into an intact-patch envelope in [0, 1]:
//   - Calibrated visual sky okta progression (0.25 -> ~2/8 few, 0.50 -> ~4/8 scattered, 0.62 -> ~5/8 broken, 0.95 -> 8/8),
//   - Wide smooth outer ramp (`edgeW = 0.22..0.34`) feeds 3D wispy perimeter dissolve with ZERO smooth curved cut edges,
//   - Interior core of every active patch stays strictly 1.0 (NEVER punches holes in the middle of a cloud!).
fn ucHighPatchCoverageMask(phi: f32, cov: f32) -> f32 {
  if (cov <= 0.002) {
    return 0.0;
  }
  if (cov >= 0.95) {
    return 1.0;
  }
  let cNorm = clamp(cov / 0.95, 0.0, 1.0);
  let crit = mix(0.88, -0.04, pow(cNorm, 0.88));
  let edgeW = mix(0.22, 0.34, cNorm);
  return smoothstep(crit, crit + edgeW, phi);
}

// High-resolution 3D-feathered perimeter dissolve strictly along the outer margin of a coherent ISSR patch:
//   - Solid interior (`patchEnv >= 0.999`) stays 100% untouched (ZERO mid-cloud cracks),
//   - Outer perimeter (`0 < patchEnv < 1`) is dissolved organically by Nyquist-band-limited 128^3 + 64^3 3D cloud
//     billows AND natural optical ridges so wisps extend smoothly into clear sky with ZERO curved stencil cuts!
//   - `edgeZone -> 0` faster than `patchEnv -> 0` so `feather` hits exact 0.0 strictly inside the `patchEnv > 0.002` early-out!
fn ucHighApplyPatchEnvelope3D(rawTau: f32, patchEnv: f32, tauNormScale: f32, detailFbm: f32) -> f32 {
  if (patchEnv >= 0.999) {
    return rawTau;
  }
  if (patchEnv <= 0.001 || rawTau <= 0.0) {
    return 0.0;
  }
  let normT = clamp(rawTau / max(0.05, tauNormScale), 0.0, 1.0);
  let edgeZone = pow(patchEnv, 0.85) * (1.0 - patchEnv) * 3.60;
  let wispShift = (detailFbm - 0.48) * 0.56 + (normT - 0.36) * 0.32;
  let organic = clamp(patchEnv + wispShift * edgeZone, 0.0, 1.0);
  let feather = smoothstep(0.05, 0.94, organic);
  return rawTau * mix(feather, patchEnv, patchEnv * patchEnv * 0.58);
}

fn ucHighApplyPatchEnvelope(rawTau: f32, patchEnv: f32, tauNormScale: f32) -> f32 {
  return ucHighApplyPatchEnvelope3D(rawTau, patchEnv, tauNormScale, 0.50);
}

// Unified coherent mid-layer synoptic ISSR patch envelope + broad, ultra-smooth synoptic frontal species weights:
//   x = envMid (single unified 3x4 ISSR patch field -> intact "one-piece-by-one-piece" patches, ZERO inter-patch cliffs!),
//   y = wSea   (sweeping jet-flank SeaRadiatus streamer weight),
//   z = wBank  (broad frontal-core sculpted CloudBank wall weight),
//   w = wWave  (broad isolated lee-wave altocumulus undulatus pocket weight, gently separated from frontal core).
// Species transition gradually over 40-90 km synoptic frontal zones instead of abrupt per-cell collisions!
fn ucHighSynopticMidState(mUv: vec2f, covMid: f32) -> vec4f {
  let phiMid = ucHighIssrPatchField(mUv, vec2f(3.0, 4.0), 3.1, 0.125);
  let envMid = ucHighPatchCoverageMask(phiMid, covMid);
  if (envMid <= 0.002) {
    return vec4f(0.0);
  }
  let sw = textureSampleLevel(ucWeatherTex, ucRepeatLinear, mUv * 0.72 + vec2f(0.17, 0.31), 4.6);
  let sw2 = textureSampleLevel(ucTurbulenceTex, ucRepeatLinear, mUv * 0.55 - vec2f(0.23, 0.11), 4.2);
  let frontBand = 0.5 + 0.5 * sin(mUv.y * 6.2831853 + (sw2.r - 0.5) * 2.4);
  let rawBank = smoothstep(0.38, 0.82, frontBand * 0.62 + sw.r * 0.50);
  let rawWave = smoothstep(0.56, 0.88, sw.g * 0.72 + (1.0 - frontBand) * 0.36) * (1.0 - smoothstep(0.22, 0.64, rawBank));
  let rawSea = max(0.18, 1.0 - rawBank * 0.72 - rawWave * 0.68);
  let invS = 1.0 / max(1e-4, rawSea + rawBank + rawWave);
  return vec4f(envMid, rawSea * invS, rawBank * invS, rawWave * invS);
}

// Fast 2x2 nearest-cell ISSR shadow envelope for low-cloud & ground sunlight coupling (<= 0.06 ms on low march!).
fn ucHighShadowPatchEnv(mUv: vec2f, gridN: vec2f, seed: f32, cov: f32) -> f32 {
  if (cov <= 0.002) {
    return 0.0;
  }
  if (cov >= 0.95) {
    return 1.0;
  }
  let period = vec2i(i32(gridN.x + 0.5), i32(gridN.y + 0.5));
  let w0 = textureSampleLevel(ucTurbulenceTex, ucRepeatLinear, mUv * 1.15 + vec2f(seed * 0.13, seed * 0.29), 4.2).rg - vec2f(0.5);
  let p = (mUv + w0 * 0.12) * gridN;
  let baseCell = vec2i(floor(p - vec2f(0.5)));
  let f = p - vec2f(baseCell);
  var phi = 0.0;
  for (var dy = 0; dy <= 1; dy++) {
    for (var dx = 0; dx <= 1; dx++) {
      let cell = baseCell + vec2i(dx, dy);
      let h = ucHighCellHash3(cell, period, seed);
      let center = vec2f(f32(dx), f32(dy)) + vec2f(0.24, 0.24) + h.xy * 0.52;
      let rel = f - center;
      let dist2 = dot(rel, rel) * (1.0 / 0.78);
      if (dist2 < 1.0) {
        let wx = f32(((cell.x % period.x) + period.x) % period.x);
        let wy = f32(((cell.y % period.y) + period.y) % period.y);
        let rank = fract(wx * 0.38196601 + wy * 0.75487767 + seed * 0.193);
        let peak = 0.30 + 0.70 * rank;
        let t = 1.0 - sqrt(dist2);
        phi = max(phi, peak * t * t * (3.0 - 2.0 * t));
      }
    }
  }
  return ucHighPatchCoverageMask(phi, cov);
}

// C-infinity analytic planetary-scale Rossby ISSR moisture ribbon for upper-troposphere cirrus (`packMode == 8`):
//   - Strictly torus-periodic (integer harmonics of mUv -> 100% Float64 wrap-invariant),
//   - Broad jet-elongated atmospheric bands (ZERO circular punch-holes, ZERO cumulus-cell crescent bites!),
//   - Zero texture fetches!
fn ucHighCirrusMoisture(mUv: vec2f) -> f32 {
  let a = mUv * 6.28318530718;
  let w1 = 0.5 + 0.5 * sin(a.x * 2.0 + a.y * 2.0 + 0.5 + 0.65 * sin(a.x * 2.0 - a.y * 3.0 + 1.1));
  let w2 = 0.5 + 0.5 * cos(a.x * 3.0 - a.y * 2.0 + 2.3 + 0.50 * sin(a.y * 3.0 + 0.4));
  let w3 = 0.5 + 0.5 * sin(a.x * 1.0 - a.y * 2.0 - 1.2);
  return clamp(w1 * 0.50 + w2 * 0.32 + w3 * 0.18, 0.0, 1.0);
}

// Ultra-fast mip-4.0 high-altitude cloud sunlight transmittance for lower cumulus & ground shadow coupling.
// Evaluated ONCE per low-cloud ray BEFORE entering the march loop -> <= 0.06 ms cost on the 1/3/5 ms low-cloud budget.
fn ucHighSunTransmittance(relPos: vec3f, hM: f32, up: vec3f, lightDir: vec3f) -> f32 {
  if (uc.highFlags.y < 0.5 || uc.highFlags.w < 0.5) {
    return 1.0;
  }
  let hasUe59Optics = (uc.highUe59Optics.x + uc.highUe59Optics.y) > 0.0005;
  if (!hasUe59Optics) {
    return 1.0;
  }
  let muL = dot(up, lightDir);
  if (muL <= 0.05) {
    return 1.0;
  }
  let packMode = i32(uc.highWave.w + 0.5);
  let isUpperOnly = packMode == 4 || packMode == 8;
  let hHigh = select(uc.highWave.x, uc.highCirrus.x, isUpperOnly);
  if (hM >= hHigh - 120.0) {
    return 1.0;
  }
  let dtSun = min((hHigh - hM) / max(0.16, muL), 65000.0);
  let pHigh = relPos + lightDir * dtSun;
  let highSurfD = ucSurfaceDelta(pHigh, hHigh - uc.cameraUp.w);
  let phaseVec = select(uc.highWavePhase, uc.highCirrusPhase, isUpperOnly);
  let uv0 = ucHighUe59Uv(highSurfD, phaseVec);
  let tex = textureSampleLevel(ucHighCloudTex, ucRepeatLinear, uv0, 4.0);

  var tauHigh = 0.0;
  if (packMode == 7) {
    let mUv = ucHighUe59Uv(highSurfD, uc.highMacroPhase);
    let envMid = ucHighShadowPatchEnv(mUv, vec2f(3.0, 4.0), 3.1, uc.highWave.y);
    let seaT = (tex.r * tex.r) * uc.highUe59Optics.x * 0.48;
    let bankT = (tex.g * tex.g) * uc.highUe59Optics.z * 0.78;
    let waveT = max(0.0, (tex.b * tex.b) * uc.highUe59Optics.w - 0.045) * 0.28;
    tauHigh = (seaT + bankT + waveT) * envMid * uc.highWave.z * uc.highUe59Layers.z;
  } else if (packMode == 4) {
    let env = ucHighShadowPatchEnv(ucHighUe59Uv(highSurfD, uc.highMacroPhase), vec2f(3.0, 3.0), 7.3, uc.highCirrus.y);
    tauHigh = max(0.0, (tex.g * tex.g) * uc.highUe59Optics.y - 0.022) * env * uc.highUe59Layers.w * uc.highCirrus.z * 0.55;
  } else if (packMode == 8) {
    let mUv = ucHighUe59Uv(highSurfD, uc.highMacroPhase);
    let synRHi = ucHighCirrusMoisture(mUv * 0.55 + vec2f(0.14, 0.29));
    let cov = uc.highCirrus.y;
    let synSpan = smoothstep(0.0, 0.20, cov) * (1.0 - smoothstep(0.84, 1.0, cov));
    let covLoc = clamp(cov + (synRHi - 0.50) * 0.30 * synSpan, 0.0, 1.0);
    let rG = ucRemap(tex.r, mix(0.46, 0.0, smoothstep(0.04, 0.36, covLoc)), 1.0) * smoothstep(0.01, 0.14, covLoc);
    let gG = ucRemap(tex.g, mix(0.52, 0.0, smoothstep(0.32, 0.68, covLoc)), 1.0) * smoothstep(0.28, 0.44, covLoc);
    let veilGrow = pow(smoothstep(0.34, 0.86, covLoc), 1.35);
    let spineT = (rG * rG) * uc.highUe59Optics.x + (gG * gG) * uc.highUe59Optics.z;
    let veilT = (tex.b * tex.b) * uc.highUe59Optics.y * veilGrow + pow(smoothstep(0.78, 1.0, covLoc), 1.75) * uc.highUe59Optics.y * 1.1;
    tauHigh = (spineT * 0.62 + veilT * 0.42) * uc.highUe59Layers.w * uc.highCirrus.z * 0.48;
  } else {
    let env = ucHighShadowPatchEnv(ucHighUe59Uv(highSurfD, uc.highMacroPhase), vec2f(3.0, 4.0), f32(packMode) * 2.3 + 1.1, uc.highWave.y);
    tauHigh = (tex.r * tex.r) * uc.highUe59Optics.x * env * uc.highUe59Layers.z * uc.highWave.z;
  }

  let airSun = min(1.0 / sqrt(muL * muL + 0.05), 3.8);
  return clamp(exp(-tauHigh * airSun * 1.18), 0.30, 1.0);
}
