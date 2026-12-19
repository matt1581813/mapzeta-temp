// Core uniform layout, group-0 bindings, pipeline specialization switch, and
// precision-safe spherical geometry shared across all unified-cloud shaders.
// Requires: scatteringUtils.wgsl.

const UC_PI: f32 = MZ_PI;
const UC_INV_PI: f32 = MZ_INV_PI;
const UC_INV_4PI: f32 = MZ_INV_4PI;
const UC_PEAK_SIGMA_BASE: f32 = 0.055;

// Pipeline specialization constants:
//   - UC_ENABLE_VDB: set false when vdbBlendWeight == 0 to strip hero VDB DDA / atlas / shadow code.
//   - UC_ENABLE_HIGH / UC_ENABLE_HIGH_NEAR_SLAB: allow cold start to compile only active shell features
//     while warming up the generic full pipeline asynchronously.
override UC_ENABLE_VDB: bool = true;
override UC_ENABLE_HIGH: bool = true;
override UC_ENABLE_HIGH_NEAR_SLAB: bool = true;
override UC_ENABLE_SUN: bool = true;
override UC_ENABLE_LUNAR: bool = true;
override UC_ENABLE_GLOBAL_DRIVE: bool = true;
override UC_ENABLE_PANNUS: bool = true;
override UC_LOW_TIER: bool = false;
override UC_ENABLE_FINE_SHADOW: bool = true;
override UC_DRIVEN_DECK: bool = false;
override UC_LOW_ALT_MARCH: bool = false;
override UC_HUMILIS_ONLY: bool = false;
override UC_HIGH_ALT_MARCH: bool = false;
override UC_ENABLE_ORBITAL_COMPOSITE: bool = true;
override UC_ORBIT_ONLY_COMPOSITE: bool = false;

const UC_SHELL_COUNT: u32 = 2u;
const UC_SHELL_KERNEL_NONE: i32 = 0;
const UC_SHELL_KERNEL_SYNOPTIC_MIXED: i32 = 1;
const UC_SHELL_KERNEL_VOLUME_BANK: i32 = 2;
const UC_SHELL_KERNEL_BACKLIT_WAVE: i32 = 3;
const UC_SHELL_KERNEL_ICE_VEIL: i32 = 4;
const UC_SHELL_KERNEL_FEATHERED_PLUMES: i32 = 5;

const UC_SHELL_FLAG_VOLUME_MARCH: u32 = 1u;
const UC_SHELL_FLAG_ICE_PHASE: u32 = 2u;
const UC_SHELL_FLAG_ROT45: u32 = 4u;
const UC_SHELL_FLAG_BANK_FLOOR: u32 = 8u;
const UC_SHELL_FLAG_FAR_WEATHER_BREAK: u32 = 16u;
const UC_SHELL_FLAG_READY: u32 = 32u;

// Data-driven descriptor for one stratified curved-shell cloud layer (20 x vec4f = 320 bytes).
// Matches `packCloudShellUniform` in `packCloudShellUniforms.ts` 1:1.
struct UcCloudShell {
  // geom: altitudeM, coverage [0..1], densityScale, kernelId
  geom: vec4f,
  // scale: invPeriodM, macroInvPeriodM, flagBits, texSlot (0=mid, 1=high)
  scale: vec4f,
  // phaseMerc: uFrac, vFrac, obsSecLat, curlAmpScale
  phaseMerc: vec4f,
  // macroMerc: macroUFrac, macroVFrac, gridNx, gridNy
  macroMerc: vec4f,
  // polarPhase: polarUFrac, polarVFrac, macroPolarUFrac, macroPolarVFrac
  polarPhase: vec4f,
  // optics: tauScaleA, tauScaleB, tauScaleC, layerGain
  optics: vec4f,
  // vertical: sigmaM, shearMetres, minJetCurlM, channelIndex (0..3)
  vertical: vec4f,
  // macroCtrl: macroSeed, bankFloorCut, softMu, maxAirMass
  macroCtrl: vec4f,
  // veilCtrl: veilTauCut, veilTauScale, grazingDamp, haloStrength
  veilCtrl: vec4f,
  // phaseFn: g1, g2, blend, shadowWeight
  phaseFn: vec4f,
  // ms: msContrib, msOcc, msEcc, albedo
  ms: vec4f,
  // morph: shapeErosion, detailErosion, curlStrengthM, powderStrength
  morph: vec4f,
  // lightGain: msGain, skyGain, gndGain, duskChromaWeight
  lightGain: vec4f,
  // sunGain: directGainNight, directGainDay, reliefShadeLo, reliefShadeHi
  sunGain: vec4f,
  // sunDusk: rgb, reliefTauMax (w)
  sunDusk: vec4f,
  // sunDay: rgb, selfOccRate (w)
  sunDay: vec4f,
  // skyDusk: rgb, skyVisFloor (w)
  skyDusk: vec4f,
  // skyDay: rgb, bounceVis (w)
  skyDay: vec4f,
  // moonCtrl: moonGain, moonSkyGain, globalBandIndex (1=mid, 2=high), pad
  moonCtrl: vec4f,
  // reserved: xy = (cosYaw, sinYaw) world-locked Ekman wind-shear UV basis; zw reserved for Phase-B climate forcing.
  reserved: vec4f,
};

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
  //   high.w = paramMorphActive (1 when sliders/light morph continuously),
  //   low.w = motionLevel (0=still, 1=wind-drift only, 2=camera/param active motion).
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
  // Pre-mapped close-up low-cloud crispness multipliers from detailCrispness in [0, 1] (identity 1,1,1,1 at 0.5):
  //   x = outward lobe protrusion scale, y = 2x harmonic micro-lobe mix, z = sunlit micro-relief & sky coupling, w = CAS micro-contrast.
  lowDetailCtrl: vec4f,
  // Exact Float64-split world-locked VDB hero cell coordinates (xyz=frac [0,1), w=1/cellMetres).
  vdbCellFrac: vec4f,
  // Exact integer cell origin modulo 1024 (xyz) and atlas ready flag (w: 1 when loaded).
  vdbCellOrigin: vec4f,
  // Layer toggles & curved-shell summary: lowCloudEnabled, anyShellActive, activeShellCount, anyShellReady.
  highFlags: vec4f,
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
  //   sunOpticsB = (hazeBias, warmth, cosLowYaw, sinLowYaw)
  sunOpticsA: vec4f,
  sunOpticsB: vec4f,
  // Lunar optics & style controls:
  //   moonOpticsA = (angularScale, phaseDeg (<0 auto), detailContrast, coronaScale)
  //   moonOpticsB = (coronaIntensity, regionVisibility [0..1], tintWarmth, hasGlobalWeatherLayer1)
  moonOpticsA: vec4f,
  moonOpticsB: vec4f,
  // Phase-B global cloud map controls: (readyAndEnabled, globalBlend, climateDrive, lonOffsetRad).
  globalCloud: vec4f,
  // Low-cloud polar macro phase (xy = rotated ECEF x/y frac), daytime convective suppression strength (z), curl wispiness [0, 1] (w).
  lowPolarPhase: vec4f,
  // Extensible stratified curved-shell cloud layers: slot 0 = mid (CM), slot 1 = high (CH).
  shells: array<UcCloudShell, 2>,
  // Optional active high-resolution nested weather region (slices 2/3 of ucGlobalCloudTex, zero extra bindings):
  //   globalRegionBounds = (westRad, southRad, invLonSpanRad, invLatSpanRad)
  //   globalRegionMeta   = (hasRegionL0, hasRegionL1, featherU, featherV)
  globalRegionBounds: vec4f,
  globalRegionMeta: vec4f,
  // Optional active global synoptic cyclone / circulation overlay (zero extra bindings, shared across
  // orbital planet shells, mid/high curved shells, and local 3D volumetric clouds):
  //   synopticA = (centerLonRad, centerLatRad, eyeRadiusRad, outerRadiusRad)
  //   synopticB = (intensity [0..1], spinSign [+1 NH CCW / -1 SH CW], phaseRad, eyewallWidthRad)
  //   synopticC = (spiralArms, spiralTightness, outflowScale, ambientBlend)
  //   synopticD = (centerDirX, centerDirY, centerDirZ, activeFlag)
  synopticA: vec4f,
  synopticB: vec4f,
  synopticC: vec4f,
  synopticD: vec4f,
  // World-grid-snapped 3D Cloud Light-Field Froxel (zero camera-motion swimming):
  //   lightGridOrigin = (centerOffsetU, centerOffsetV, activeWeight [0..1], primaryIsSun [1=sun, 0=moon])
  //   lightGridAxisX  = (lockedWorldTangentEast.xyz, invSpanX)
  //   lightGridAxisY  = (lockedWorldTangentNorth.xyz, invSpanY)
  //   lightGridMeta   = (gridBaseAltM, invHeightSpanM, cellSizeM, fadeStartNorm)
  lightGridOrigin: vec4f,
  lightGridAxisX: vec4f,
  lightGridAxisY: vec4f,
  lightGridMeta: vec4f,
  // Native dual-style signed-field shaping & 58-deg non-periodic cluster weather phases:
  //   shapeStyleCtrl  = (sculptWeight [0=natural tailfin+gonchar, 1=sculpted cloud-lab],
  //                      sheetMix [0=cumulus, 1=stratiform], invClusterWp, 0)
  //   weatherClusterXY = (clusterPhaseX.xy, clusterPhaseY.xy)  // Float64-wrapped 58-deg phases for X/Y faces
  //   weatherClusterZ  = (clusterPhaseZ.xy, rotBScale = 0.61803399, clusterScale = 1.42)
  //   shapeWindShear   = (windDirMapped.xyz, shearMetres)      // Camera-invariant world wind shear
  shapeStyleCtrl: vec4f,
  weatherClusterXY: vec4f,
  weatherClusterZ: vec4f,
  shapeWindShear: vec4f,
};

struct UcPhaseLut {
  entries: array<vec4f, 513>,
};

@group(0) @binding(0) var<uniform> uc: UnifiedCloudUniforms;
@group(0) @binding(1) var ucRepeatLinear: sampler;
@group(0) @binding(2) var ucClampLinear: sampler;
@group(0) @binding(3) var<uniform> ucPhaseLut: UcPhaseLut;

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
fn ucHasNubis16Atlas() -> bool {
  return (u32(uc.shapeStyleCtrl.w + 0.5) & 1u) != 0u;
}

fn ucHasNubisNoise() -> bool {
  return (u32(uc.shapeStyleCtrl.w + 0.5) & 2u) != 0u;
}

fn ucHeroExtraTopM() -> f32 {
  if (!UC_ENABLE_VDB || uc.vdbCellOrigin.w < 0.5 || uc.cloudExtra.y <= 0.001) {
    return 0.0;
  }
  return 1650.0 * uc.cloudExtra.y;
}

fn ucCloudTopAlt() -> f32 {
  return uc.shell.y + ucHeroExtraTopM();
}

// Lower ray-shell margin below uc.shell.x: extend only when Layer 1 global hydrology drives sub-cloud pannus/scud
// beneath lowered nimbostratus bases, leaving single-map and analytic ray start offsets bit-identical.
fn ucSubCloudPadM() -> f32 {
  let hasHydroDrive = UC_ENABLE_PANNUS && uc.globalCloud.x > 0.5 && uc.globalCloud.z > 0.5 &&
    (uc.moonOpticsB.w > 0.5 || uc.globalRegionMeta.y > 0.5);
  return select(240.0, 480.0, hasHydroDrive);
}

// Compute ray interval [tEnter, tExit] through single cloud shell [baseAlt - tierMargin, topAlt + heroExtra], clipped to ground.
fn ucShellInterval(dir: vec3f) -> vec2f {
  let h0 = uc.cameraUp.w;
  let baseH = max(50.0, uc.shell.x - ucSubCloudPadM());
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
