// Independent Global Synoptic Weather Field (Single Source of Truth for Orbital, Mid/High Shells, and Local 3D Clouds).
// Unifies:
//   - Slice 0 (Global L0, equirectangular RGBA8): R=CL, G=CM, B=CH, A=convIndex
//   - Slice 1 (Global L1, hydrology/wind): R=precipNorm, G=lwpNorm, B=windUNorm, A=windVNorm
//   - Slice 2/3 (Nested high-res regional overlay, e.g. 2.5 km HRRR): smoothly feathered over global base
//   - Analytical/Forecast Global Synoptic Cyclone overlay (uc.synopticA..D): chord-exact spherical Haversine geometry
//     driving eye clearing (across CL/CM/CH), deep convective eyewall/CDO, log-spiral rainbands, anticyclonic upper-level
//     cirrus outflow, and physical Holland/Rankine boundary-layer inflow winds with zero box seams.

struct UcMacroWeather {
  coverage: f32,
  cloudType: f32,
  densityBias: f32,
  baseOffsetM: f32,
  subCov: f32,
  subBaseOffsetM: f32,
};

struct UcGlobalSample {
  state: vec4f,
  hydro: vec4f,
  hydroWeight: f32,
};

fn ucHasSynopticCyclone() -> bool {
  return uc.synopticD.w > 0.5 && uc.synopticB.x > 0.001;
}

fn ucHasGlobalHydro() -> bool {
  return (uc.globalCloud.x > 0.5 && (uc.moonOpticsB.w > 0.5 || uc.globalRegionMeta.y > 0.5)) || ucHasSynopticCyclone();
}

// Recover WGS84 geodetic latitude from the ellipsoid->sphere mapped unit radial normal.
// Mapping scales ECEF by (R/a, R/a, R/b), so unitN.z carries reduced latitude; multiplying z by
// (mapScale.z / mapScale.x) = (a / b) restores exact geodetic latitude and prevents a ~9.25 km southward shift.
fn ucGlobalGeodeticLat(unitN: vec3f) -> f32 {
  let zRatio = uc.mapScale.z / max(1e-6, uc.mapScale.x);
  let nGeo = normalize(vec3f(unitN.xy, unitN.z * zRatio));
  return asin(clamp(nGeo.z, -1.0, 1.0));
}

fn ucGlobalEquirectUvLod(unitN: vec3f, baseLod: f32) -> vec3f {
  let dims = vec2f(textureDimensions(ucGlobalCloudTex, 0));
  let maxLod = max(0.0, log2(max(dims.x, dims.y)) - 1.0);
  let lod = clamp(baseLod, 0.0, maxLod);
  let padV = min(0.45, (0.5 * exp2(lod)) / max(1.0, dims.y));
  let lat = ucGlobalGeodeticLat(unitN);
  let v = clamp(0.5 - lat * UC_INV_PI, padV, 1.0 - padV);
  let lon = atan2(unitN.y, unitN.x) + uc.globalCloud.w;
  let u = fract(lon * (0.5 * UC_INV_PI) + 0.5);
  return vec3f(u, v, lod);
}

fn ucGlobalRegionUvWeightFromLonLat(rawLon: f32, lat: f32) -> vec3f {
  if (uc.globalRegionMeta.x < 0.5) {
    return vec3f(0.0);
  }
  let lon = (fract(rawLon * (0.5 * UC_INV_PI) + 0.5) - 0.5) * (2.0 * UC_PI);
  let ru = (lon - uc.globalRegionBounds.x) * uc.globalRegionBounds.z;
  let rv = 1.0 - (lat - uc.globalRegionBounds.y) * uc.globalRegionBounds.w;
  if (ru <= 0.0 || ru >= 1.0 || rv <= 0.0 || rv >= 1.0) {
    return vec3f(0.0);
  }
  let regVis = clamp(uc.moonOpticsB.y, 0.0, 1.0);
  if (regVis <= 1e-4) {
    return vec3f(0.0);
  }
  let fU = uc.globalRegionMeta.z;
  let fV = uc.globalRegionMeta.w;
  let wx = select(1.0, min(smoothstep(0.0, fU, ru), smoothstep(0.0, fU, 1.0 - ru)), fU > 1e-5);
  let wy = select(1.0, min(smoothstep(0.0, fV, rv), smoothstep(0.0, fV, 1.0 - rv)), fV > 1e-5);
  return vec3f(ru, rv, wx * wy * regVis);
}

// Compute nested regional overlay (ru, rv, featherWeight); exits immediately when no region slice is resident.
fn ucGlobalRegionUvWeight(unitN: vec3f) -> vec3f {
  if (uc.globalRegionMeta.x < 0.5) {
    return vec3f(0.0);
  }
  let rawLon = atan2(unitN.y, unitN.x) + uc.globalCloud.w;
  let lat = ucGlobalGeodeticLat(unitN);
  return ucGlobalRegionUvWeightFromLonLat(rawLon, lat);
}

fn ucGlobalRegionLod(baseLod: f32) -> f32 {
  let lonRatio = clamp((2.0 * UC_PI) * uc.globalRegionBounds.z, 1.0, 64.0);
  let latRatio = clamp(UC_PI * uc.globalRegionBounds.w, 1.0, 64.0);
  let zoomShift = log2(max(lonRatio, latRatio));
  let dims = vec2f(textureDimensions(ucGlobalCloudTex, 0));
  let maxLod = max(0.0, log2(max(dims.x, dims.y)) - 1.0);
  return clamp(baseLod - zoomShift, 0.0, maxLod);
}

// Compute footprint-accurate regional mip LOD directly from the region's own texel size,
// adding a trilinear focus-blur offset (3.2 -> 0.0) while regVis ramps 0 -> 1 so mounting high-res nests
// introduces coarse structure first and smoothly resolves fine 2.5 km detail with zero integer mip snaps.
fn ucGlobalRegionSatLod(footprintM: f32) -> f32 {
  if (uc.globalRegionMeta.x < 0.5) {
    return 0.0;
  }
  let dims = vec2f(textureDimensions(ucGlobalCloudTex, 0));
  let maxLod = max(0.0, log2(max(dims.x, dims.y)) - 1.0);
  let latMpt = (uc.planet.x / max(1e-4, uc.globalRegionBounds.w)) / max(1.0, dims.y);
  let midLat = uc.globalRegionBounds.y + 0.5 / max(1e-4, uc.globalRegionBounds.w);
  let lonMpt = (uc.planet.x * max(0.25, cos(midLat)) / max(1e-4, uc.globalRegionBounds.z)) / max(1.0, dims.x);
  let regionMetresPerTexel = 0.5 * (latMpt + lonMpt);
  let nativeLod = max(0.0, log2(max(1.0, footprintM / max(1.0, regionMetresPerTexel))));
  let regVis = clamp(uc.moonOpticsB.y, 0.0, 1.0);
  let focusOffset = (1.0 - regVis) * 3.2;
  return clamp(nativeLod + focusOffset, 0.0, maxLod);
}

// Physical-space blend for encoded Layer 1 hydrology (R = log65(1 + rain_mmh), G = sqrt(LWP / 2.5), BA = wind):
// avoids systematically underestimating LWP (-8%) and precipitation (-63%) across regional mount & feather bands.
fn ucBlendGlobalHydroPhysical(globalH: vec4f, regH: vec4f, w: f32) -> vec4f {
  const LOG2_65: f32 = 6.022367813;
  const INV_LOG2_65: f32 = 0.166047646;
  let rG = exp2(clamp(globalH.r, 0.0, 1.0) * LOG2_65) - 1.0;
  let rR = exp2(clamp(regH.r, 0.0, 1.0) * LOG2_65) - 1.0;
  let rainEnc = log2(1.0 + max(0.0, mix(rG, rR, w))) * INV_LOG2_65;
  let lwpEnc = sqrt(max(0.0, mix(globalH.g * globalH.g, regH.g * regH.g, w)));
  let windBa = mix(globalH.ba, regH.ba, w);
  return vec4f(clamp(rainEnc, 0.0, 1.0), clamp(lwpEnc, 0.0, 1.0), windBa.x, windBa.y);
}

struct UcGlobalEqCoord {
  u: f32,
  vBase: f32,
  reg: vec3f,
  unitN: vec3f,
};

fn ucGlobalEqCoord(unitN: vec3f) -> UcGlobalEqCoord {
  let lat = ucGlobalGeodeticLat(unitN);
  let vBase = 0.5 - lat * UC_INV_PI;
  let rawLon = atan2(unitN.y, unitN.x) + uc.globalCloud.w;
  let u = fract(rawLon * (0.5 * UC_INV_PI) + 0.5);
  let reg = ucGlobalRegionUvWeightFromLonLat(rawLon, lat);
  return UcGlobalEqCoord(u, vBase, reg, unitN);
}

// Smooth spherical-chord synoptic cyclone / typhoon overlay composited directly on the global state & hydrology field.
// Uses chord-exact Haversine distance `2 * asin(0.5 * |n - c|)` to preserve full 24-bit precision inside a 25-40 km eye.
// Features realistic meteorological asymmetry (dominant moisture feeder band + offset secondary spiral bands),
// spiral-aligned streamline turbulence (adaptive LOD to prevent satellite grit), and 3-tier stadium-effect eye flaring.
fn ucApplySynopticCycloneOverlay(unitN: vec3f, baseSample: UcGlobalSample, baseLod: f32) -> UcGlobalSample {
  if (!ucHasSynopticCyclone()) {
    return baseSample;
  }
  let cDir = uc.synopticD.xyz;
  let outerR = max(0.015, uc.synopticA.w);
  let maxReach = outerR * 1.55;
  // Exact chord length -> great-circle angle (zero f32 acos quantization inside small eyes!).
  let chord = length(unitN - cDir);
  if (chord >= maxReach) {
    return baseSample;
  }
  let rRad = 2.0 * asin(clamp(0.5 * chord, 0.0, 1.0));
  if (rRad >= maxReach) {
    return baseSample;
  }

  let intensity = clamp(uc.synopticB.x, 0.0, 1.0);
  let spinSign = uc.synopticB.y; // +1 Northern Hemisphere (CCW), -1 Southern Hemisphere (CW)
  let phaseRad = uc.synopticB.z;
  let eyeR = max(0.0012, uc.synopticA.z);
  let eyewallW = max(0.0015, uc.synopticB.w);
  let arms = max(2.0, uc.synopticC.x);
  let tightness = max(0.8, uc.synopticC.y);
  let outflowScale = clamp(uc.synopticC.z, 0.0, 1.6);
  let ambBlend = clamp(uc.synopticC.w, 0.0, 1.0);

  // Tangent-plane polar coordinates centered at cDir (isotropic across the sphere, zero date-line/pole seams).
  let poleRef = select(vec3f(0.0, 0.0, 1.0), vec3f(1.0, 0.0, 0.0), abs(cDir.z) > 0.94);
  let cEast = normalize(cross(poleRef, cDir));
  let cNorth = cross(cDir, cEast);
  let delta = unitN - cDir * dot(unitN, cDir);
  let tx = dot(delta, cEast);
  let ty = dot(delta, cNorth);
  let theta = atan2(ty, tx);

  // Spiral-aligned streamline coordinates for smooth satellite-authentic cloud streaks (zero sandy grain!).
  let logR = log(max(rRad, eyeR * 0.35) / eyeR);
  let rNorm = rRad / outerR;
  let spiralAngle = theta * spinSign + tightness * 0.92 * logR - phaseRad;
  let streamCoord = vec2f(
    spiralAngle * 0.28 + 0.37,
    logR * 0.42 - theta * spinSign * 0.08 + 0.61
  );
  // Smooth adaptive LOD keeps satellite bands creamy & fibrous instead of noisy grit at 1,300 km.
  let turbLod = clamp(max(2.35, baseLod + 1.45), 2.35, 5.2);
  let flowSample = ucSampleWeather(streamCoord, turbLod).rg;
  let flowNorm = clamp((flowSample.x * 0.65 + flowSample.y * 0.35 - 0.14) * 2.25, 0.0, 1.0);
  let orgSigned = (flowNorm - 0.5) * 2.0;

  // Mild natural mesovortex eye polygon/ellipticity + deep-convective hot-tower scalloping around the eyewall.
  let t2 = 2.0 * theta - phaseRad * 0.65;
  let t3 = 3.0 * theta + phaseRad * 0.42;
  let t5 = 5.0 * theta - phaseRad * 0.90;
  let eyePerturb = 1.0 + 0.075 * sin(t2) + 0.045 * cos(t3) + 0.032 * sin(t5) + orgSigned * 0.065;
  let effEyeLow = eyeR * eyePerturb;
  // Stadium Effect: real tropical cyclone eyes flare outward with altitude (CL -> CM -> CH).
  let effEyeMid = effEyeLow * 1.24;
  let effEyeHigh = effEyeLow * 1.48;

  // 1) Subsidence Eye Clearing across all 3 vertical tiers with stadium-effect vertical flaring.
  let eyeClearL = smoothstep(effEyeLow * 0.58, effEyeLow * 1.46, rRad);
  let eyeClearM = smoothstep(effEyeMid * 0.66, effEyeMid * 1.44, rRad);
  let eyeClearH = smoothstep(effEyeHigh * 0.70, effEyeHigh * 1.48, rRad);
  let eyeSubsidenceL = 1.0 - smoothstep(effEyeLow * 0.72, effEyeLow * 1.68, rRad);
  let eyeSubsidenceM = 1.0 - smoothstep(effEyeMid * 0.72, effEyeMid * 1.72, rRad);
  let eyeSubsidenceH = 1.0 - smoothstep(effEyeHigh * 0.74, effEyeHigh * 1.78, rRad);

  // Sparse broken boundary-layer hub stratocumulus patches inside the eye floor (overhead mid/high sky remains pure blue!).
  let hubPatch = (1.0 - eyeClearL) * smoothstep(0.62, 0.90, flowNorm) * smoothstep(0.12, 0.56, rRad / max(0.001, effEyeLow)) * 0.15 * intensity;

  // 2) Asymmetric Deep-Convective Eyewall (hot-tower azimuthal modulation breaks any flat-wall look) & lush CDO.
  let hotTowerWave = 0.5 + 0.5 * cos(t3 + orgSigned * 1.65) * 0.65 + 0.35 * sin(t5 * 1.4 - orgSigned * 2.1);
  let hotTowerMod = 0.54 + 0.46 * clamp(hotTowerWave, 0.0, 1.0);
  let ewCenter = effEyeLow + eyewallW * (0.62 + 0.16 * orgSigned);
  let ewDist = (rRad - ewCenter) / max(0.001, eyewallW * 0.78);
  let eyewall = exp(-ewDist * ewDist) * eyeClearL;
  let cdoRadius = max(effEyeLow + eyewallW * 2.35, outerR * (0.36 + 0.06 * cos(theta - 0.8 * spinSign)));
  let cdoEdge = rRad + orgSigned * eyewallW * 0.95;
  let cdo = eyeClearL * (1.0 - smoothstep(cdoRadius * 0.52, cdoRadius * 1.38, cdoEdge));
  // Soft inner-eyewall tower relief so close-up 1.8 km views from inside the eye see undulating storm towers instead of a flat wall.
  let innerRimW = eyeClearL * (1.0 - smoothstep(effEyeLow * 1.15, effEyeLow + eyewallW * 1.45, rRad));
  let rimRelief = mix(1.0, 0.58 + 0.42 * hotTowerMod, innerRimW);
  let coreEnv = clamp(max(eyewall * 1.12, cdo * (0.82 + 0.18 * flowNorm)) * rimRelief, 0.0, 1.0);

  // 3) Asymmetric Synoptic Spiral Rainbands (1 broad dominant tropical feeder band + 2 offset secondary bands).
  let asymTheta = theta + 0.42 * sin(theta - 0.55 * spinSign - phaseRad * 0.22) + orgSigned * 0.28;
  let sPrimary = asymTheta * spinSign + tightness * 0.88 * logR - phaseRad;
  let sSecondary = asymTheta * spinSign + tightness * 1.18 * logR - phaseRad * 1.08 + 2.15;
  // Dominant m=1 broad moisture feeder tail + m=2 offset band + gentler m=arms inner spiral striations.
  let feederArm = pow(0.5 + 0.5 * cos(sPrimary), 1.35) * (1.0 - smoothstep(outerR * 0.34, outerR * 1.24, rRad));
  let secondArm = pow(0.5 + 0.5 * cos(2.0 * sSecondary + 0.7), 1.55) * (1.0 - smoothstep(outerR * 0.24, outerR * 1.04, rRad));
  let innerSpiral = pow(0.5 + 0.5 * cos(arms * sPrimary + orgSigned * 0.85), 1.70) * (1.0 - smoothstep(outerR * 0.18, outerR * 0.82, rRad));
  let bandMask = smoothstep(effEyeLow * 0.95, effEyeLow + eyewallW * 0.95, rRad);
  let rainband = clamp((feederArm * 0.64 + secondArm * 0.44 + innerSpiral * 0.34) * bandMask * (0.72 + 0.48 * flowNorm), 0.0, 1.0);
  // Broad soft stratocumulus inflow veil between bands so storm has organic fullness rather than harsh spokes.
  let inflowShield = eyeClearL * (1.0 - smoothstep(outerR * 0.22, outerR * 0.94, rRad)) * (0.24 + 0.42 * flowNorm);

  // 4) Anticyclonic Upper-Level Cirrus Outflow (sweeps smoothly outward at 200 hPa in opposite curvature!).
  let outRadial = smoothstep(effEyeHigh * 0.95, cdoRadius * 0.95, rRad) *
    (1.0 - smoothstep(outerR * 0.56, maxReach * 0.98, rRad));
  var cirrusOutflow = 0.0;
  if (outRadial > 0.005 && outflowScale > 0.005) {
    let outBase = theta * (-spinSign) - 0.85 * logR + phaseRad * 0.32;
    let outStream = ucSampleWeather(
      vec2f(outBase * 0.38 + 0.13, logR * 0.28 + 0.47),
      clamp(turbLod + 0.35, 2.6, 5.5)
    ).rg;
    let outFib = clamp((outStream.x * 0.55 + outStream.y * 0.45 - 0.12) * 2.1, 0.0, 1.0);
    let outPlume = (0.45 + 0.55 * cos(outBase + 0.9 * spinSign)) * 0.55 +
      pow(0.5 + 0.5 * cos(3.0 * outBase + orgSigned * 0.7), 1.45) * 0.45;
    cirrusOutflow = clamp(outPlume * outRadial * outflowScale * (0.52 + 0.68 * outFib), 0.0, 1.0);
  }

  // Synthesize physical 4-channel cloud state (R=CL, G=CM, B=CH, A=convIndex) with per-tier stadium eye clearing.
  let cycCL = clamp(((coreEnv * 0.95 + rainband * 0.86 + inflowShield * 0.54) * eyeClearL + hubPatch) * intensity, 0.0, 0.99);
  let cycCM = clamp((coreEnv * 0.94 + rainband * 0.72 + inflowShield * 0.44) * eyeClearM * intensity, 0.0, 0.98);
  let cycCH = clamp((coreEnv * 0.90 + rainband * 0.46 + cirrusOutflow * 0.88) * eyeClearH * intensity, 0.0, 0.97);
  let cycConv = clamp((eyewall * hotTowerMod * 0.98 + cdo * 0.70 + rainband * 0.76) * eyeClearL * intensity, 0.0, 1.0);

  // Synthesize Layer 1 hydrology & physical tangential + 18-deg boundary-layer inflow wind vector.
  let precipEyeGate = eyeClearL * eyeClearL * smoothstep(effEyeLow * 1.04, effEyeLow + eyewallW * 0.65, rRad);
  let cycPrecip = clamp((eyewall * 0.88 + cdo * 0.46 + rainband * 0.66) * precipEyeGate * intensity, 0.0, 0.96);
  let cycLwp = clamp((eyewall * 0.92 + coreEnv * 0.78 + rainband * 0.62 + inflowShield * 0.28) * eyeClearL * intensity, 0.0, 0.98);
  let rRatio = rRad / max(0.001, ewCenter);
  let windMag = select(pow(rRatio, 1.6), pow(1.0 / max(1.0, rRatio), 0.65), rRatio >= 1.0) *
    (1.0 - smoothstep(outerR * 0.88, maxReach, rRad)) * intensity;
  let rLen = max(1e-6, length(vec2f(tx, ty)));
  let radE = tx / rLen;
  let radN = ty / rLen;
  let tanE = -radN * spinSign;
  let tanN = radE * spinSign;
  let wE = (tanE * 0.951 - radE * 0.309) * windMag * 0.48;
  let wN = (tanN * 0.951 - radN * 0.309) * windMag * 0.48;
  let cycHydro = vec4f(cycPrecip, cycLwp, clamp(0.5 + wE, 0.02, 0.98), clamp(0.5 + wN, 0.02, 0.98));

  // Footprint envelope for smooth outer transition into ambient global GFS / atmospheric circulation.
  let domainEnv = (1.0 - smoothstep(outerR * 0.74, maxReach, rRad)) * intensity;
  let eyeCarveL = eyeSubsidenceL * intensity;
  let eyeCarveM = eyeSubsidenceM * intensity;
  let eyeCarveH = eyeSubsidenceH * intensity;
  let bgCL = baseSample.state.r * ambBlend * (1.0 - eyeCarveL * 0.98);
  let bgCM = baseSample.state.g * ambBlend * (1.0 - eyeCarveM * 0.98);
  let bgCH = baseSample.state.b * ambBlend * (1.0 - eyeCarveH * 0.98);
  let bgConv = baseSample.state.a * ambBlend * (1.0 - eyeCarveL * 0.98);
  let outCL = mix(bgCL, max(bgCL * (1.0 - domainEnv * 0.55), cycCL), clamp(domainEnv * 1.15, 0.0, 1.0)) * mix(1.0, eyeClearL, eyeCarveL) + hubPatch;
  let outCM = mix(bgCM, max(bgCM * (1.0 - domainEnv * 0.55), cycCM), clamp(domainEnv * 1.15, 0.0, 1.0)) * mix(1.0, eyeClearM, eyeCarveM);
  let outCH = mix(bgCH, max(bgCH * (1.0 - domainEnv * 0.32), cycCH), clamp(domainEnv * 1.10, 0.0, 1.0)) * mix(1.0, eyeClearH, eyeCarveH);
  let outConv = mix(bgConv, max(bgConv, cycConv), clamp(domainEnv * 1.15, 0.0, 1.0)) * mix(1.0, eyeClearL, eyeCarveL);
  let outState = vec4f(clamp(outCL, 0.0, 1.0), clamp(outCM, 0.0, 1.0), clamp(outCH, 0.0, 1.0), clamp(outConv, 0.0, 1.0));

  let cycHydroW = clamp(max(domainEnv, eyeCarveL), 0.0, 1.0);
  let baseHydro = select(vec4f(0.0, 0.35, 0.5, 0.5), baseSample.hydro, baseSample.hydroWeight > 0.001);
  let outHydro = mix(baseHydro, cycHydro, cycHydroW);
  let outHydroW = max(baseSample.hydroWeight, cycHydroW);
  return UcGlobalSample(outState, outHydro, outHydroW);
}

// Fetch raw Layer 0 state and Layer 1 hydrology from precomputed equirectangular + regional coordinates (zero atan2/asin).
// Optimization D (single-copy IR): skips the 2 global fetches whenever reg.z >= 0.999 with regional L1 present,
// while sharing a single regional texture fetch block to keep ucMarch static code size & VGPR pressure minimal.
fn ucSampleGlobalRawPairAtCoordMinLod(coord: UcGlobalEqCoord, baseLod: f32, regionMinLod: f32) -> UcGlobalSample {
  let dims = vec2f(textureDimensions(ucGlobalCloudTex, 0));
  let maxLod = max(0.0, log2(max(dims.x, dims.y)) - 1.0);
  let hasRegL1 = uc.globalRegionMeta.y > 0.5;
  let fullReg = coord.reg.z >= 0.999 && hasRegL1;
  let hasGlobalL1 = uc.moonOpticsB.w > 0.5;
  var rawState = vec4f(0.0);
  var hydro = vec4f(0.0, 0.5, 0.5, 0.5);
  var hydroW = 0.0;
  if (!fullReg && dims.x > 1.5) {
    let lod = clamp(baseLod, 0.0, maxLod);
    let padV = min(0.45, (0.5 * exp2(lod)) / max(1.0, dims.y));
    let v = clamp(coord.vBase, padV, 1.0 - padV);
    rawState = textureSampleLevel(ucGlobalCloudTex, ucRepeatLinear, vec2f(coord.u, v), 0i, lod);
    if (hasGlobalL1) {
      hydro = textureSampleLevel(ucGlobalCloudTex, ucRepeatLinear, vec2f(coord.u, v), 1i, lod);
      hydroW = 1.0;
    }
  }
  if (coord.reg.z > 0.001) {
    let rLod = clamp(max(ucGlobalRegionLod(baseLod), regionMinLod), 0.0, maxLod);
    let pad = min(vec2f(0.45), vec2f(0.5 * exp2(rLod)) / max(vec2f(1.0), dims));
    let rUv = clamp(coord.reg.xy, pad, vec2f(1.0) - pad);
    let regState = textureSampleLevel(ucGlobalCloudTex, ucClampLinear, rUv, 2i, rLod);
    rawState = select(mix(rawState, regState, coord.reg.z), regState, fullReg);
    if (hasRegL1) {
      let regHydro = textureSampleLevel(ucGlobalCloudTex, ucClampLinear, rUv, 3i, rLod);
      hydro = select(ucBlendGlobalHydroPhysical(hydro, regHydro, coord.reg.z), regHydro, fullReg || !hasGlobalL1);
      hydroW = select(mix(hydroW, 1.0, coord.reg.z), 1.0, fullReg);
    }
  }
  let baseSample = UcGlobalSample(rawState, hydro, hydroW);
  if (ucHasSynopticCyclone()) {
    return ucApplySynopticCycloneOverlay(coord.unitN, baseSample, baseLod);
  }
  return baseSample;
}

fn ucSampleGlobalRawPairAtCoord(coord: UcGlobalEqCoord, baseLod: f32) -> UcGlobalSample {
  return ucSampleGlobalRawPairAtCoordMinLod(coord, baseLod, 0.0);
}

// Fetch raw (unmodulated) Layer 0 state and Layer 1 hydrology, compositing the active feathered region when inside bounds.
fn ucSampleGlobalRawPair(unitN: vec3f, baseLod: f32) -> UcGlobalSample {
  return ucSampleGlobalRawPairAtCoordMinLod(ucGlobalEqCoord(unitN), baseLod, 0.0);
}

fn ucSampleGlobalRawPairLocalLow(unitN: vec3f, baseLod: f32) -> UcGlobalSample {
  // Fade soft regional boundary mip back to 0 above 12 km so stratospheric hand-off matches orbital shells crisply.
  let nearGroundW = select(1.0 - smoothstep(6000.0, 18000.0, max(0.0, uc.cameraUp.w)), 1.0, UC_LOW_ALT_MARCH);
  return ucSampleGlobalRawPairAtCoordMinLod(ucGlobalEqCoord(unitN), baseLod, 1.15 * nearGroundW);
}

// Sample optional Layer 1 hydrology/wind slice (including active region slice 3 & synoptic cyclone wind); zero extra fetch when absent.
fn ucSampleGlobalHydro(unitN: vec3f, baseLod: f32) -> vec4f {
  if (!ucHasGlobalHydro()) {
    return vec4f(0.0, 0.5, 0.5, 0.5);
  }
  if (ucHasSynopticCyclone()) {
    return ucSampleGlobalRawPair(unitN, baseLod).hydro;
  }
  var hydro = vec4f(0.0, 0.5, 0.5, 0.5);
  if (uc.moonOpticsB.w > 0.5) {
    let uvl = ucGlobalEquirectUvLod(unitN, baseLod);
    hydro = textureSampleLevel(ucGlobalCloudTex, ucRepeatLinear, uvl.xy, 1i, uvl.z);
  }
  let reg = ucGlobalRegionUvWeight(unitN);
  if (reg.z > 0.001 && uc.globalRegionMeta.y > 0.5) {
    let rLod = ucGlobalRegionLod(baseLod);
    let dims = vec2f(textureDimensions(ucGlobalCloudTex, 0));
    let pad = min(vec2f(0.45), vec2f(0.5 * exp2(rLod)) / max(vec2f(1.0), dims));
    let rUv = clamp(reg.xy, pad, vec2f(1.0) - pad);
    let regHydro = textureSampleLevel(ucGlobalCloudTex, ucClampLinear, rUv, 3i, rLod);
    hydro = mix(hydro, regHydro, reg.z);
  }
  return hydro;
}

// Decoupled area fraction vs. optical thickness mapping for NWP diagnostic cloud cover:
//   1) ucApplyGlobalHydroArea strips near-zero-water numerical ghost haze (LWP < ~0.004 kg/m^2) while keeping broad
//      areal extent on real dry-thin stratus/stratocumulus sheets (e.g. LWP = 0.03 kg/m^2, CL = 0.94 -> ~0.68 area).
//   2) ucGlobalHydroOpticalScale scales shell optical depth tau (CL, CM, CH) separately so thin dry overcast renders
//      as luminous translucent veils over deep ocean instead of either solid white slabs or empty clear sky.
fn ucApplyGlobalHydroArea(rawState: vec4f, hydro: vec4f) -> vec4f {
  let precip = clamp(hydro.r, 0.0, 1.0);
  let lwpN = clamp(hydro.g, 0.0, 1.0);
  let lwpKg = lwpN * lwpN * 2.5;
  let conv = clamp(rawState.a, 0.0, 1.0);
  let ghostGate = smoothstep(0.018, 0.062, lwpN + precip * 0.55);
  let tauLow = lwpKg * 140.0 + precip * 18.0;
  let areaLow = mix(0.62, 1.0, pow(tauLow / (tauLow + 1.5), 0.40)) * mix(0.10, 1.0, ghostGate);
  let effCl = rawState.r * areaLow;
  let tauMid = lwpKg * 110.0 + precip * 24.0;
  let areaMid = mix(0.28, 1.0, pow(tauMid / (tauMid + 6.5), 0.58)) * mix(0.12, 1.0, ghostGate);
  let effCm = rawState.g * areaMid;
  let iceSupport = clamp(
    smoothstep(0.18, 0.78, rawState.b) * 0.58 + ghostGate * 0.22 + smoothstep(0.12, 0.72, conv) * 0.42 + precip * 0.50,
    0.56,
    1.0
  );
  let effCh = rawState.b * mix(0.68, 0.98, iceSupport);
  let effConv = clamp(max(conv, precip * 0.72 + smoothstep(0.42, 0.88, lwpN) * 0.25), 0.0, 1.0);
  return vec4f(effCl, effCm, effCh, effConv);
}

// Per-band optical-depth multipliers (low, mid, high ice) derived from Layer 1 LWP and precipitation rate.
// Layer 1 G encodes liquid water path (LWP) without ice water path (IWP), so optH keeps a 0.40 translucent cirrus floor.
fn ucGlobalHydroOpticalScale(hydro: vec4f, conv: f32) -> vec3f {
  let precip = clamp(hydro.r, 0.0, 1.0);
  let lwpN = clamp(hydro.g, 0.0, 1.0);
  let lwpKg = lwpN * lwpN * 2.5;
  let tauLow = lwpKg * 140.0 + precip * 22.0;
  let optL = mix(0.085, 1.54, pow(tauLow / (tauLow + 34.0), 0.90));
  let tauMid = lwpKg * 115.0 + precip * 28.0;
  let optM = mix(0.10, 1.48, pow(tauMid / (tauMid + 32.0), 0.86));
  let anvilMass = clamp(pow(tauMid / (tauMid + 26.0), 0.82) * 0.68 + precip * 0.60 + smoothstep(0.18, 0.80, conv) * 0.34, 0.0, 1.0);
  let optH = mix(0.40, 1.32, anvilMass);
  return vec3f(optL, optM, optH);
}

fn ucComputeStormFactor(state: vec4f, hydro: vec4f, hydroWeight: f32) -> f32 {
  let wetMass = smoothstep(0.32, 0.82, clamp(hydro.g, 0.0, 1.0));
  let rainSignal = smoothstep(0.08, 0.55, clamp(hydro.r, 0.0, 1.0));
  // Include mid-level overcast (CM) so residual low clouds beneath a continuous CM=1.0 altostratus shield stay shadowed.
  let deckCov = max(clamp(state.r, 0.0, 1.0), clamp(state.g, 0.0, 1.0) * 0.88);
  let deckGate = smoothstep(0.58, 0.92, deckCov);
  return clamp(max(rainSignal, wetMass * 0.82) * deckGate * hydroWeight, 0.0, 1.0);
}

// Fallback upper-deck transmittance from global Layer 0 CM + Layer 1 LWP when local high/mid shell packs are absent.
fn ucGlobalMidOvercastTrans(unitN: vec3f) -> f32 {
  if (!ucHasGlobalHydro() || uc.globalCloud.z < 0.5 || uc.highFlags.w > 0.5) {
    return 1.0;
  }
  let pair = ucSampleGlobalRawPair(unitN, ucGlobalLocalDriveLod(1.5));
  if (pair.hydroWeight <= 0.001) {
    return 1.0;
  }
  let cmCov = smoothstep(0.45, 0.92, clamp(pair.state.g, 0.0, 1.0));
  let midWet = smoothstep(0.16, 0.62, clamp(pair.hydro.g, 0.0, 1.0));
  return mix(1.0, 0.22, cmCov * midWet * pair.hydroWeight);
}

// Smooth [0, 1] deep precipitating nimbostratus indicator (strictly 0 without Layer 1 or in dry/fair-weather decks).
fn ucGlobalStormFactor(unitN: vec3f) -> f32 {
  if (!ucHasGlobalHydro() || uc.globalCloud.z < 0.5) {
    return 0.0;
  }
  let pair = ucSampleGlobalRawPair(unitN, ucGlobalLocalDriveLod(1.5));
  if (pair.hydroWeight <= 0.001) {
    return 0.0;
  }
  return ucComputeStormFactor(pair.state, pair.hydro, pair.hydroWeight);
}

// Sub-cloud evaporative pannus/scud driver returning vec3f(strength, windDirE, windDirN).
// Triggered mainly by active precipitation beneath closed cloud decks and aligned to Layer 1 wind shear.
fn ucGlobalPannusState(unitN: vec3f) -> vec3f {
  if (!ucHasGlobalHydro() || uc.globalCloud.z < 0.5) {
    return vec3f(0.0);
  }
  let pair = ucSampleGlobalRawPair(unitN, ucGlobalLocalDriveLod(1.5));
  if (pair.hydroWeight <= 0.001) {
    return vec3f(0.0);
  }
  let rainW = smoothstep(0.10, 0.58, clamp(pair.hydro.r, 0.0, 1.0));
  let wetW = smoothstep(0.48, 0.90, clamp(pair.hydro.g, 0.0, 1.0));
  let deckGate = smoothstep(0.66, 0.94, clamp(pair.state.r, 0.0, 1.0));
  let strength = clamp(max(rainW, wetW * 0.55) * deckGate * pair.hydroWeight, 0.0, 1.0);
  if (strength <= 0.005) {
    return vec3f(0.0);
  }
  let wRaw = pair.hydro.ba * 2.0 - 1.0;
  let wLen = length(wRaw);
  let fallbackLen = max(1e-4, length(uc.sunOpticsB.zw));
  let wDir = select(uc.sunOpticsB.zw / fallbackLen, wRaw / max(1e-4, wLen), wLen > 0.04);
  return vec3f(strength, wDir.x, wDir.y);
}

// Local 3D volumetric low-cloud modulation (densityBias, vertical cloudType, lower bolster subCov, stormFactor)
// driven by physical LWP optical depth tau rather than sqrt-encoded lwpN.
fn ucGlobalHydroLocalMod(unitN: vec3f) -> vec4f {
  if (!ucHasGlobalHydro() || uc.globalCloud.z < 0.5) {
    return vec4f(1.0, 1.0, 1.0, 0.0);
  }
  let pair = ucSampleGlobalRawPair(unitN, ucGlobalLocalDriveLod(1.5));
  if (pair.hydroWeight <= 0.001) {
    return vec4f(1.0, 1.0, 1.0, 0.0);
  }
  let precip = clamp(pair.hydro.r, 0.0, 1.0);
  let lwpN = clamp(pair.hydro.g, 0.0, 1.0);
  let lwpKg = lwpN * lwpN * 2.5;
  let tauLow = lwpKg * 140.0 + precip * 22.0;
  let tauT = tauLow / (tauLow + 30.0);
  let densityScale = mix(0.12, 1.28, pow(tauT, 0.92));
  let heightScale = mix(0.26, 1.0, smoothstep(0.03, 0.32, tauT));
  let subScale = mix(0.30, 1.0, smoothstep(0.05, 0.36, tauT));
  let storm = ucComputeStormFactor(pair.state, pair.hydro, pair.hydroWeight);
  return vec4f(
    mix(1.0, densityScale, pair.hydroWeight),
    mix(1.0, heightScale, pair.hydroWeight),
    mix(1.0, subScale, pair.hydroWeight),
    storm
  );
}

// Apply dry-thin flattening/attenuation and smooth transition into a lowered, closed, softer-base nimbostratus
// sheet when precipitating or very high-LWP overcast is present (shared by primary march and shadow taps).
fn ucApplyGlobalHydroToMacro(mwIn: UcMacroWeather, hydroMod: vec4f) -> UcMacroWeather {
  if (!UC_ENABLE_GLOBAL_DRIVE) {
    return mwIn;
  }
  var mw = mwIn;
  mw.densityBias *= hydroMod.x;
  mw.cloudType *= hydroMod.y;
  mw.subCov *= hydroMod.z;
  let storm = hydroMod.w;
  if (storm > 0.001) {
    mw.subCov *= 1.0 - storm;
    let flatStormBase = -30.0 + clamp(mw.baseOffsetM - 200.0, -140.0, 140.0) * 0.24;
    mw.baseOffsetM = mix(mw.baseOffsetM, flatStormBase, storm);
    mw.subBaseOffsetM = mix(mw.subBaseOffsetM, -30.0, storm);
  }
  let deckClose = storm * smoothstep(0.35, 0.78, mw.coverage);
  if (deckClose > 0.001) {
    let highAltSmooth = select(
      0.0,
      smoothstep(14000.0, 32000.0, max(0.0, uc.cameraUp.w)),
      uc.globalCloud.x > 0.5 && uc.globalCloud.y > 0.01
    );
    let effClose = mix(deckClose, deckClose * 0.45, highAltSmooth);
    mw.coverage = mix(mw.coverage, mix(0.80, 1.0, smoothstep(0.38, 0.96, mw.coverage)), effClose);
    let stormTopType = select(
      mix(0.96, 0.78, highAltSmooth),
      mix(0.68, 0.96, clamp(mw.cloudType, 0.0, 1.0)),
      uc.synopticD.w > 0.5 && highAltSmooth < 0.5
    );
    mw.cloudType = mix(mw.cloudType, stormTopType, effClose);
    mw.densityBias = min(mw.densityBias, mix(mw.densityBias, 1.22, effClose));
  }
  return mw;
}

fn ucSampleGlobalState(unitN: vec3f, baseLod: f32) -> vec4f {
  if (uc.globalCloud.x < 0.5) {
    return vec4f(0.5, 0.28, 0.34, 0.38);
  }
  let pair = ucSampleGlobalRawPair(unitN, baseLod);
  if (pair.hydroWeight > 0.001) {
    return mix(pair.state, ucApplyGlobalHydroArea(pair.state, pair.hydro), pair.hydroWeight);
  }
  return pair.state;
}

// Column-equivalent scalar cloud opacity derived from the 4-channel global state map (kept for legacy scalar call sites).
fn ucSampleGlobalCloud(unitN: vec3f, baseLod: f32) -> f32 {
  let s = ucSampleGlobalState(unitN, baseLod);
  return 1.0 - (1.0 - s.r) * (1.0 - s.g * 0.80) * (1.0 - s.b * 0.66);
}

fn ucGlobalSatelliteLod(footprintM: f32) -> f32 {
  let dimsX = f32(textureDimensions(ucGlobalCloudTex, 0).x);
  let metresPerTexel = (2.0 * UC_PI * uc.planet.x) / max(1.0, dimsX);
  return clamp(log2(max(1.0, footprintM / metresPerTexel)), 0.0, 7.5);
}

// Smooth climatological latitude envelope: humid ITCZ, dry subtropical highs, wet mid-latitude storm tracks, persistent polar stratus.
fn ucZonalClimateBias(unitN: vec3f) -> f32 {
  let absLat = asin(clamp(abs(unitN.z), 0.0, 1.0)) * (180.0 * UC_INV_PI);
  let itcz = 0.14 * exp(-pow(absLat / 10.5, 2.0));
  let subtrop = -0.22 * exp(-pow((absLat - 25.5) / 9.5, 2.0));
  let stormTrack = 0.16 * exp(-pow((absLat - 53.0) / 12.0, 2.0));
  let polarDeck = 0.06 * smoothstep(68.0, 82.0, absLat);
  return itcz + subtrop + stormTrack + polarDeck;
}

// Single shared coverage remap used identically by the orbital dual-altitude shells and local CL/CM/CH layers
// so camera dives from orbit to ground do not inflate/shrink cloud footprints across the hand-off band.
fn ucGlobalMapLayerCov(rawCov: f32, userCov: f32) -> f32 {
  let u = clamp(userCov, 0.0, 1.0);
  let r = clamp(rawCov, 0.0, 1.0);
  if (u <= 0.002 || r <= 0.001) {
    return 0.0;
  }
  let gamma = mix(2.05, 0.50, u);
  let shaped = pow(r, gamma);
  let downScale = mix(0.18, 1.0, smoothstep(0.0, 0.58, u));
  let upBoost = smoothstep(0.58, 1.0, u) * (1.0 - shaped) * 0.42 * smoothstep(0.04, 0.28, r);
  return clamp(shaped * downScale + upBoost, 0.0, 1.0) * smoothstep(0.0, 0.06, u);
}

fn ucGlobalLocalDriveLod(hiResLod: f32) -> f32 {
  let dimsX = f32(textureDimensions(ucGlobalCloudTex, 0).x);
  let fineW = smoothstep(1440.0, 4096.0, dimsX);
  return mix(hiResLod * 0.34, hiResLod, fineW);
}

fn ucLowTargetCoverage(unitN: vec3f) -> f32 {
  let baseCov = select(uc.cloudShape.x, uc.cloudExtra.z, uc.cloudExtra.z >= 0.0);
  if (uc.globalCloud.x < 0.5 || uc.globalCloud.z < 0.5 || uc.cloudExtra.z >= 0.0 || baseCov <= 0.001) {
    return baseCov;
  }
  let pair = ucSampleGlobalRawPairLocalLow(unitN, ucGlobalLocalDriveLod(1.0));
  let st = select(pair.state, mix(pair.state, ucApplyGlobalHydroArea(pair.state, pair.hydro), pair.hydroWeight), pair.hydroWeight > 0.001);
  let mappedCov = ucGlobalMapLayerCov(st.r, baseCov);
  if (pair.hydroWeight > 0.001) {
    let storm = ucComputeStormFactor(pair.state, pair.hydro, pair.hydroWeight);
    let closeW = storm * smoothstep(0.75, 0.96, st.r) * smoothstep(0.18, 0.45, baseCov);
    return mix(mappedCov, max(mappedCov, 0.985), closeW);
  }
  return mappedCov;
}

// Per-family target coverage driven independently by CM (G channel) and CH (B channel) of the 4-channel global state map.
fn ucShellTargetCoverage(unitN: vec3f, userCov: f32, isIce: bool) -> f32 {
  if (uc.globalCloud.x < 0.5 || uc.globalCloud.z < 0.5 || userCov <= 0.001) {
    return userCov;
  }
  let st = ucSampleGlobalState(unitN, ucGlobalLocalDriveLod(1.8));
  return ucGlobalMapLayerCov(select(st.g, st.b, isIce), userCov);
}

// Single-fetch combined CM/CH target coverage (x) and Layer 1 hydrology optical scale (y) at shared LOD 1.8.
fn ucShellGlobalFetch(unitN: vec3f, userCov: f32, isIce: bool) -> vec2f {
  if (!UC_ENABLE_GLOBAL_DRIVE || uc.globalCloud.x < 0.5 || uc.globalCloud.z < 0.5 || userCov <= 0.001) {
    return vec2f(userCov, 1.0);
  }
  let pair = ucSampleGlobalRawPair(unitN, ucGlobalLocalDriveLod(1.8));
  let hw = pair.hydroWeight;
  let hasHydro = hw > 0.001;
  var st = pair.state;
  var hydroOpt = 1.0;
  if (hasHydro) {
    st = mix(pair.state, ucApplyGlobalHydroArea(pair.state, pair.hydro), hw);
    let opt = ucGlobalHydroOpticalScale(pair.hydro, pair.state.a);
    hydroOpt = mix(1.0, select(opt.y, opt.z, isIce), hw);
  }
  let cov = ucGlobalMapLayerCov(select(st.g, st.b, isIce), userCov);
  return vec2f(cov, hydroOpt);
}

// Compact per-ray cached global weather state shared across macro weather, shadow taps, lighting, and pannus.
struct UcGlobalLowCtx {
  // x = targetCov, y = hydro-adjusted st.r, z = globalConv (-1 when climate drive inactive), w = dryHandoffScale
  macroA: vec4f,
  // x = densityScale, y = heightScale, z = subScale, w = stormFactor
  hydroMod: vec4f,
  // x = pannusStrength, y = pannusDirE, z = pannusDirN, w = midOvercastTrans
  fx: vec4f,
};

// 3-u32 packed representation of UcGlobalLowCtx kept live across the march loop (cuts 12 -> 3 live VGPRs).
struct UcGlobalLowPacked {
  p0: u32,
  p1: u32,
  p2: u32,
};

fn ucDefaultGlobalLowCtx() -> UcGlobalLowCtx {
  let baseCov = select(uc.cloudShape.x, uc.cloudExtra.z, uc.cloudExtra.z >= 0.0);
  return UcGlobalLowCtx(
    vec4f(baseCov, 0.5, -1.0, 1.0),
    vec4f(1.0, 1.0, 1.0, 0.0),
    vec4f(0.0, 1.0, 0.0, 1.0)
  );
}

fn ucPackGlobalLowCtx(c: UcGlobalLowCtx) -> UcGlobalLowPacked {
  let convEnc = select(0.0, 0.25 + clamp(c.macroA.z, 0.0, 1.0) * 0.75, c.macroA.z >= 0.0);
  let covClamped = clamp(c.macroA.x, 0.0, 1.0);
  let useCovResidual = uc.cameraUp.w < 9000.0;
  let covQ = round(covClamped * 255.0);
  let covRem = covClamped * 255.0 - covQ;
  let covResEnc = clamp((128.0 + 254.0 * covRem) / 255.0, 0.0, 1.0);
  let wPacked = select(clamp(c.macroA.w, 0.0, 1.0), covResEnc, useCovResidual);
  let p0 = pack4x8unorm(vec4f(
    covClamped,
    clamp(c.macroA.y, 0.0, 1.0),
    convEnc,
    wPacked
  ));
  let p1 = pack4x8unorm(vec4f(
    clamp(c.hydroMod.x * 0.5, 0.0, 1.0),
    clamp(c.hydroMod.y, 0.0, 1.0),
    clamp(c.hydroMod.z, 0.0, 1.0),
    clamp(c.hydroMod.w, 0.0, 1.0)
  ));
  let p2 = pack4x8unorm(vec4f(
    clamp(c.fx.x, 0.0, 1.0),
    clamp(c.fx.y * 0.5 + 0.5, 0.0, 1.0),
    clamp(c.fx.z * 0.5 + 0.5, 0.0, 1.0),
    clamp(c.fx.w, 0.0, 1.0)
  ));
  return UcGlobalLowPacked(p0, p1, p2);
}

fn ucUnpackGlobalLowCtx(pk: UcGlobalLowPacked) -> UcGlobalLowCtx {
  if (!UC_ENABLE_GLOBAL_DRIVE) {
    return ucDefaultGlobalLowCtx();
  }
  let v0 = unpack4x8unorm(pk.p0);
  let v1 = unpack4x8unorm(pk.p1);
  let v2 = unpack4x8unorm(pk.p2);
  let useCovResidual = uc.cameraUp.w < 9000.0;
  let covRes = (v0.w * 255.0 - 128.0) / (254.0 * 255.0);
  let targetCov = select(v0.x, clamp(v0.x + covRes, 0.0, 1.0), useCovResidual);
  let dryScale = select(v0.w, 1.0, useCovResidual);
  let conv = select(-1.0, clamp((v0.z - 0.25) / 0.75, 0.0, 1.0), v0.z > 0.125);
  return UcGlobalLowCtx(
    vec4f(targetCov, v0.y, conv, dryScale),
    vec4f(v1.x * 2.0, v1.y, v1.z, v1.w),
    vec4f(v2.x, v2.y * 2.0 - 1.0, v2.z * 2.0 - 1.0, v2.w)
  );
}

fn ucFetchGlobalLowCtx(unitN: vec3f) -> UcGlobalLowCtx {
  if (!UC_ENABLE_GLOBAL_DRIVE || uc.globalCloud.x < 0.5 || (uc.globalCloud.y <= 0.005 && uc.globalCloud.z < 0.5)) {
    return ucDefaultGlobalLowCtx();
  }
  let baseCov = select(uc.cloudShape.x, uc.cloudExtra.z, uc.cloudExtra.z >= 0.0);
  let driveOn = uc.globalCloud.z > 0.5;
  let pair = ucSampleGlobalRawPairLocalLow(unitN, ucGlobalLocalDriveLod(1.0));
  let hw = pair.hydroWeight;
  let hasHydro = hw > 0.001;
  let st = select(pair.state, mix(pair.state, ucApplyGlobalHydroArea(pair.state, pair.hydro), hw), hasHydro);
  let storm = select(0.0, ucComputeStormFactor(pair.state, pair.hydro, hw), driveOn && hasHydro);
  var targetCov = baseCov;
  if (driveOn && uc.cloudExtra.z < 0.0 && baseCov > 0.001) {
    let mappedCov = ucGlobalMapLayerCov(st.r, baseCov);
    let highAltSmooth = smoothstep(14000.0, 34000.0, max(0.0, uc.cameraUp.w));
    let closeW = storm * smoothstep(0.75, 0.96, st.r) * smoothstep(0.18, 0.45, baseCov) * (1.0 - highAltSmooth * 0.72);
    targetCov = select(mappedCov, mix(mappedCov, max(mappedCov, 0.985), closeW), hasHydro);
  }
  let globalConv = select(-1.0, st.a, driveOn);
  var dryScale = 1.0;
  var hydroMod = vec4f(1.0, 1.0, 1.0, storm);
  var fx = vec4f(0.0, 1.0, 0.0, 1.0);
  if (driveOn && hasHydro) {
    let precip = clamp(pair.hydro.r, 0.0, 1.0);
    let lwpN = clamp(pair.hydro.g, 0.0, 1.0);
    if (uc.cameraUp.w > 10000.0) {
      dryScale = mix(0.24, 1.0, smoothstep(0.08, 0.28, lwpN + precip * 0.55));
    }
    let lwpKg = lwpN * lwpN * 2.5;
    let tauLow = lwpKg * 140.0 + precip * 22.0;
    let tauT = tauLow / (tauLow + 30.0);
    let densityScale = mix(0.12, 1.28, pow(tauT, 0.92));
    let heightScale = mix(0.26, 1.0, smoothstep(0.03, 0.32, tauT));
    let subScale = mix(0.30, 1.0, smoothstep(0.05, 0.36, tauT));
    hydroMod = vec4f(mix(1.0, densityScale, hw), mix(1.0, heightScale, hw), mix(1.0, subScale, hw), storm);
    let rainW = smoothstep(0.10, 0.58, precip);
    let wetW = smoothstep(0.48, 0.90, lwpN);
    let deckGate = smoothstep(0.66, 0.94, clamp(pair.state.r, 0.0, 1.0));
    let pStr = clamp(max(rainW, wetW * 0.55) * deckGate * hw, 0.0, 1.0);
    var wDir = vec2f(1.0, 0.0);
    if (pStr > 0.005) {
      let wRaw = pair.hydro.ba * 2.0 - 1.0;
      let wLen = length(wRaw);
      let fallbackLen = max(1e-4, length(uc.sunOpticsB.zw));
      wDir = select(uc.sunOpticsB.zw / fallbackLen, wRaw / max(1e-4, wLen), wLen > 0.04);
    }
    var midOverT = 1.0;
    if (uc.highFlags.w <= 0.5) {
      let cmCov = smoothstep(0.45, 0.92, clamp(pair.state.g, 0.0, 1.0));
      let midWet = smoothstep(0.16, 0.62, lwpN);
      midOverT = mix(1.0, 0.22, cmCov * midWet * hw);
    }
    fx = vec4f(pStr, wDir.x, wDir.y, midOverT);
  }
  return UcGlobalLowCtx(vec4f(targetCov, st.r, globalConv, dryScale), hydroMod, fx);
}

fn ucGlobalDryHandoffScale(unitN: vec3f) -> f32 {
  if (!ucHasGlobalHydro() || uc.globalCloud.z < 0.5) {
    return 1.0;
  }
  let hydro = ucSampleGlobalHydro(unitN, ucGlobalLocalDriveLod(1.5));
  let moisture = clamp(hydro.g, 0.0, 1.0) + clamp(hydro.r, 0.0, 1.0) * 0.55;
  return mix(0.24, 1.0, smoothstep(0.08, 0.28, moisture));
}

// Fast single-axis zero-mean world-locked spherical mesoscale field (0.5..3 km cumulus cluster scale):
// shared identically by 3D globalClimateDrive volumetric decks and 2D orbital shells.
const UC_SHARED_MESO_TILE_L: f32 = 148000.0;
const UC_SHARED_MESO_MEAN: f32 = 0.229;
const UC_SHARED_MESO_INV_SPAN: f32 = 4.6;

fn ucSharedMesoSamplePlane(uv: vec2f, dLod: f32, fineW: f32) -> f32 {
  let rg0 = ucSampleWeather(uv, dLod).rg;
  var det = rg0.x * 0.62 + rg0.y * 0.38;
  if (fineW > 0.01) {
    let uv1 = mzRotate2(uv, vec2f(0.7986355, 0.6018150)) * 2.37 + vec2f(0.41, 0.23);
    let rg1 = ucSampleWeather(uv1, min(6.4, dLod + 0.85)).rg;
    det = mix(det, rg1.x * 0.58 + rg1.y * 0.42, fineW);
  }
  return det;
}

fn ucSharedGeoMesoFast(up: vec3f, footM: f32, tileM: f32) -> f32 {
  let rotCos = cos(uc.globalCloud.w);
  let rotSin = sin(uc.globalCloud.w);
  let uRot = vec3f(up.x * rotCos - up.y * rotSin, up.x * rotSin + up.y * rotCos, up.z);
  let tileScale = uc.planet.x / tileM;
  let dLod = clamp(log2(max(1.0, (footM * 512.0) / tileM)) + 0.55, 0.35, 6.4);
  let fineW = (1.0 - smoothstep(1400.0, 12000.0, footM)) * 0.34;
  let dW = max(abs(uRot) - vec3f(0.32), vec3f(0.0));
  let dW2 = dW * dW;
  let wRaw = dW2 * dW2;
  let w = wRaw / max(1e-5, wRaw.x + wRaw.y + wRaw.z);
  var rawVal = 0.0;
  if (w.x > 0.01) {
    rawVal += w.x * ucSharedMesoSamplePlane(uRot.yz * tileScale, dLod, fineW);
  }
  if (w.y > 0.01) {
    rawVal += w.y * ucSharedMesoSamplePlane(uRot.zx * tileScale + vec2f(0.31, 0.57), dLod, fineW);
  }
  if (w.z > 0.01) {
    rawVal += w.z * ucSharedMesoSamplePlane(uRot.xy * tileScale + vec2f(0.67, 0.19), dLod, fineW);
  }
  return clamp((rawVal - UC_SHARED_MESO_MEAN) * UC_SHARED_MESO_INV_SPAN, -1.0, 1.0);
}

// Shared probability-conserving column cover fraction evaluated identically by 2D orbital and 3D volumetric clouds.
fn ucSharedColumnSheetCov(effCov: f32, geoMesoSigned: f32) -> f32 {
  if (effCov >= 0.96) {
    return 1.0;
  }
  let edgeBreak = smoothstep(0.02, 0.16, effCov) * (1.0 - smoothstep(0.72, 0.90, effCov));
  let fieldVal = effCov + 0.40 * geoMesoSigned * edgeBreak;
  let rawCov = smoothstep(0.26, 0.82, fieldVal);
  return mix(rawCov, 1.0, smoothstep(0.74, 0.90, effCov));
}

// Shared representative visible extinction altitude for the low cloud column.
fn ucLowColumnVisibleHeightM(clCov: f32, conv: f32, lwpN: f32) -> f32 {
  let baseM = uc.shell.x;
  let spanM = max(400.0, uc.shell.y - baseM);
  let thickFrac = clamp(clCov * 0.55 + conv * 0.25 + lwpN * 0.20, 0.0, 1.0);
  let repFrac = mix(0.36, 0.74, smoothstep(0.08, 0.90, thickFrac));
  return baseM + spanM * repFrac;
}

fn ucGlobalOrbitalMacroWeight(surfDist: f32) -> f32 {
  if (uc.globalCloud.x < 0.5 || uc.globalCloud.y <= 0.01) {
    return 0.0;
  }
  let camH = max(0.0, uc.cameraUp.w);
  let span = max(camH, surfDist * 0.42);
  let orbFull = smoothstep(28000.0, 68000.0, camH);
  return clamp(max(smoothstep(22000.0, 68000.0, span) * uc.globalCloud.y, orbFull), 0.0, 1.0);
}

fn ucLowOrbitalFade() -> f32 {
  if (uc.globalCloud.x < 0.5 || uc.globalCloud.y <= 0.01) {
    return 1.0;
  }
  return 1.0 - smoothstep(28000.0, 64000.0, max(0.0, uc.cameraUp.w));
}

fn ucHighOrbitalFade() -> f32 {
  if (uc.globalCloud.x < 0.5 || uc.globalCloud.y <= 0.01) {
    return 1.0;
  }
  return 1.0 - smoothstep(30000.0, 66000.0, max(0.0, uc.cameraUp.w));
}
