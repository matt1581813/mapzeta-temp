// Shared macro weather, analytic hero-VDB ground/skip envelope, and high-altitude ISSR
// patch & shadow-coupling interface shared by low-cloud march/teacher and scene composite.
// Requires: scatteringUtils.wgsl, unifiedCloudCommon.wgsl, unifiedCloudAtmoLut.wgsl.

struct UcMacroWeather {
  coverage: f32,
  cloudType: f32,
  densityBias: f32,
  baseOffsetM: f32,
  subCov: f32,
  subBaseOffsetM: f32,
};

// Cheap scalar deck signal evaluated at a single 2D dominant-face position (used at hero VDB cell centers
// so each towering cumulus congestus spawns WHOLE inside cloud banks and is NEVER sliced by a coastline).
fn ucSampleFaceDeckAt(delta2: vec2f, faceAxis: u32) -> f32 {
  let d = delta2 / uc.shell.z;
  var uv: vec2f;
  if (faceAxis == 0u) {
    uv = uc.weatherRotX.xy + mzRotate2(d, vec2f(0.92387953, 0.38268343));
  } else if (faceAxis == 1u) {
    uv = uc.weatherRotY.xy + mzRotate2(d, vec2f(0.70710678, -0.70710678));
  } else {
    uv = uc.weatherRotZ.xy + mzRotate2(d, vec2f(0.38268343, 0.92387953));
  }
  let rg = textureSampleLevel(ucWeatherTex, ucRepeatLinear, uv, 3.2).rg;
  return clamp(rg.x * 0.78 + rg.y * 0.42, 0.0, 1.0);
}

// Smooth blend weight transitioning from conformal Mercator (|lat| <= 45 deg) to isometric ECEF (x, y) polar caps
// (|lat| >= 58 deg) so physical cloud wavelengths stay within 1.0x..1.41x worldwide without polar compression.
fn ucPolarBlend(unitN: vec3f) -> f32 {
  return smoothstep(0.707, 0.848, abs(unitN.z));
}

fn ucHighPolarUv(surfD: vec3f, polarXY: vec2f, invPeriod: f32) -> vec2f {
  return polarXY + surfD.xy * invPeriod;
}

fn ucHighEffectiveInvPeriod(phaseVec: vec4f, poleW: f32) -> f32 {
  return phaseVec.w * mix(phaseVec.z, 1.0, poleW);
}

fn ucShellHasFlag(shell: UcCloudShell, bit: u32) -> bool {
  return (u32(shell.scale.z + 0.5) & bit) != 0u;
}

fn ucShellIsActive(shell: UcCloudShell) -> bool {
  return ucShellHasFlag(shell, UC_SHELL_FLAG_READY) &&
    i32(shell.geom.w + 0.5) != UC_SHELL_KERNEL_NONE &&
    shell.geom.y > 0.002 &&
    shell.geom.z > 0.002 &&
    shell.optics.w > 0.001;
}

fn ucShellPickChannel(tex: vec4f, chIdx: f32) -> f32 {
  let c = i32(chIdx + 0.5);
  return select(select(select(tex.r, tex.g, c == 1), tex.b, c == 2), tex.a, c >= 3);
}

fn ucShellTexDimsX(texSlot: f32) -> f32 {
  if (texSlot < 0.5) {
    return f32(textureDimensions(ucMidCloudTex, 0).x);
  }
  return f32(textureDimensions(ucHighCloudTex, 0).x);
}

fn ucShellSampleSlot(texSlot: f32, uv: vec2f, lod: f32) -> vec4f {
  if (texSlot < 0.5) {
    return textureSampleLevel(ucMidCloudTex, ucRepeatLinear, uv, lod);
  }
  return textureSampleLevel(ucHighCloudTex, ucRepeatLinear, uv, lod);
}

fn ucShellSampleTex(texSlot: f32, uvMerc: vec2f, uvPolar: vec2f, poleW: f32, lod: f32) -> vec4f {
  if (poleW <= 0.001) {
    return ucShellSampleSlot(texSlot, uvMerc, lod);
  }
  if (poleW >= 0.999) {
    return ucShellSampleSlot(texSlot, uvPolar, lod);
  }
  return mix(ucShellSampleSlot(texSlot, uvMerc, lod), ucShellSampleSlot(texSlot, uvPolar, lod), poleW);
}

fn ucShellMercPhase(shell: UcCloudShell) -> vec4f {
  return vec4f(shell.phaseMerc.xyz, shell.scale.x);
}

fn ucShellMacroMercPhase(shell: UcCloudShell) -> vec4f {
  return vec4f(shell.macroMerc.xy, shell.phaseMerc.z, shell.scale.y);
}

fn ucShellMercUv(surfD: vec3f, shell: UcCloudShell) -> vec2f {
  let dE = dot(surfD, uc.localEast.xyz);
  let dS = -dot(surfD, uc.localNorth.xyz);
  let locScale = shell.phaseMerc.z * clamp(1.0 - 0.5 * uc.localNorth.w * dS, 0.72, 1.38);
  return shell.phaseMerc.xy + mzRotate2(vec2f(dE, dS), shell.reserved.xy) * (locScale * shell.scale.x);
}

fn ucShellPolarUv(surfD: vec3f, shell: UcCloudShell) -> vec2f {
  return shell.polarPhase.xy + mzRotate2(surfD.xy, shell.reserved.xy) * shell.scale.x;
}

fn ucShellEffectiveMacroUv(surfD: vec3f, shell: UcCloudShell, poleW: f32) -> vec2f {
  if (poleW > 0.5) {
    return ucHighPolarUv(surfD, shell.polarPhase.zw, shell.scale.y);
  }
  return ucHighUe59Uv(surfD, ucShellMacroMercPhase(shell));
}

// Seamless 2:1 equirectangular dynamic 2..4-layer global weather state array lookup (docs/globalCloudStateContract.md):
//   Slice 0 (Global L0): R = clCov (low), G = cmCov (mid), B = chCov (high ice), A = convIndex (stratiform 0 .. convective 1).
//   Slice 1 (Global L1, uc.moonOpticsB.w > 0.5): R = precipNorm (log1p), G = lwpNorm (sqrt), B = windUNorm, A = windVNorm.
//   Slice 2 (Region L0, uc.globalRegionMeta.x > 0.5): high-res nested coverage overlay blended across featherU/V.
//   Slice 3 (Region L1, uc.globalRegionMeta.y > 0.5): high-res nested hydrology/wind overlay blended across featherU/V.
struct UcGlobalSample {
  state: vec4f,
  hydro: vec4f,
  hydroWeight: f32,
};

fn ucHasGlobalHydro() -> bool {
  return uc.globalCloud.x > 0.5 && (uc.moonOpticsB.w > 0.5 || uc.globalRegionMeta.y > 0.5);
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
};

fn ucGlobalEqCoord(unitN: vec3f) -> UcGlobalEqCoord {
  let lat = ucGlobalGeodeticLat(unitN);
  let vBase = 0.5 - lat * UC_INV_PI;
  let rawLon = atan2(unitN.y, unitN.x) + uc.globalCloud.w;
  let u = fract(rawLon * (0.5 * UC_INV_PI) + 0.5);
  let reg = ucGlobalRegionUvWeightFromLonLat(rawLon, lat);
  return UcGlobalEqCoord(u, vBase, reg);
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
  if (!fullReg) {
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
  return UcGlobalSample(rawState, hydro, hydroW);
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

// Sample optional Layer 1 hydrology/wind slice (including active region slice 3); zero extra fetch when absent.
fn ucSampleGlobalHydro(unitN: vec3f, baseLod: f32) -> vec4f {
  if (!ucHasGlobalHydro()) {
    return vec4f(0.0, 0.5, 0.5, 0.5);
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
// driven by physical LWP optical depth tau rather than sqrt-encoded lwpN. Peak densityScale caps near 1.20 so
// storm undersides stay softly volumetric inside the 1.24 Teacher majorant envelope while deep-column darkening
// comes physically from overhead storm optical depth and shadowed ambient/aerial attenuation.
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
  var mw = mwIn;
  mw.densityBias *= hydroMod.x;
  mw.cloudType *= hydroMod.y;
  mw.subCov *= hydroMod.z;
  let storm = hydroMod.w;
  if (storm > 0.001) {
    // Precipitating nimbostratus bases are leveled by evaporative cooling/downdrafts; drive bolster fade and
    // base leveling directly from macro-smooth `storm` (never high-frequency `mw.coverage`) so coverage contours
    // do not create 350 m vertical base cliffs or curled hanging shells overhead.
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
    // Above 14 km keep storm-core cloud-top rise gradual instead of stamping a 1.2 km vertical cliff along effCov ~0.84.
    let effClose = mix(deckClose, deckClose * 0.45, highAltSmooth);
    mw.coverage = mix(mw.coverage, mix(0.80, 1.0, smoothstep(0.38, 0.96, mw.coverage)), effClose);
    mw.cloudType = mix(mw.cloudType, mix(0.96, 0.78, highAltSmooth), effClose);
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
// Anchored around neutral userCov = 0.58 while scaling saturated cores (rawCov -> 1) down smoothly below 0.58
// and gently expanding thin decks above 0.58, keeping clear-sky zeros strictly clear.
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

// Scale fixed local climate-drive mip offsets down on coarse NWP grids (<= 2048 px, ~28 km/texel)
// so localized convective anvils and isolated ~30 km low decks stay aligned with the lod-0 orbital shells.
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
  if (uc.globalCloud.x < 0.5 || uc.globalCloud.z < 0.5 || userCov <= 0.001) {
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
// Consolidates ~20 redundant atan2/asin + texture_2d_array fetches per step into a single fetch site inside march.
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
  // Below 9 km altitude `dryScale` (macroA.w) is identically 1.0 (only engages above 10 km hand-off),
  // so repurpose p0.w to store the 8-bit quantization residual of targetCov (~1/64,770 precision).
  // Eliminates 1/255 staircase banding across high-gradient regional storm boundaries at zero VGPR/fetch cost.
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

// Attenuate high-altitude low-cloud flattening on dry-thin NWP decks (lwpN ~ 0.08..0.28)
// so 28-44 km views match translucent orbital shells and broken 12 km decks instead of slabbing over.
fn ucGlobalDryHandoffScale(unitN: vec3f) -> f32 {
  if (!ucHasGlobalHydro() || uc.globalCloud.z < 0.5) {
    return 1.0;
  }
  let hydro = ucSampleGlobalHydro(unitN, ucGlobalLocalDriveLod(1.5));
  let moisture = clamp(hydro.g, 0.0, 1.0) + clamp(hydro.r, 0.0, 1.0) * 0.55;
  return mix(0.24, 1.0, smoothstep(0.08, 0.28, moisture));
}

// Fast single-axis zero-mean world-locked spherical mesoscale field (0.5..3 km cumulus cluster scale):
// shared identically by 3D globalClimateDrive volumetric decks (zero 3-axis inline VGPR bloat in ucMarch)
// and matching the dominant face of 2D orbital ucSharedGeoMeso across 85%+ of the globe (0.54 seam threshold).
const UC_SHARED_MESO_TILE_L: f32 = 148000.0;
const UC_SHARED_MESO_MEAN: f32 = 0.229;
const UC_SHARED_MESO_INV_SPAN: f32 = 4.6;

fn ucSharedMesoSamplePlane(uv: vec2f, dLod: f32, fineW: f32) -> f32 {
  let rg0 = textureSampleLevel(ucWeatherTex, ucRepeatLinear, uv, dLod).rg;
  var det = rg0.x * 0.62 + rg0.y * 0.38;
  if (fineW > 0.01) {
    let uv1 = mzRotate2(uv, vec2f(0.7986355, 0.6018150)) * 2.37 + vec2f(0.41, 0.23);
    let rg1 = textureSampleLevel(ucWeatherTex, ucRepeatLinear, uv1, min(6.4, dLod + 0.85)).rg;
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
  let au = abs(uRot);
  var uv: vec2f;
  if (au.x >= au.y && au.x >= au.z) {
    uv = uRot.yz * tileScale;
  } else if (au.y >= au.x && au.y >= au.z) {
    uv = uRot.zx * tileScale + vec2f(0.31, 0.57);
  } else {
    uv = uRot.xy * tileScale + vec2f(0.67, 0.19);
  }
  let rawVal = ucSharedMesoSamplePlane(uv, dLod, fineW);
  return clamp((rawVal - UC_SHARED_MESO_MEAN) * UC_SHARED_MESO_INV_SPAN, -1.0, 1.0);
}

// Shared probability-conserving column cover fraction evaluated identically by 2D orbital and 3D volumetric clouds:
//   - Soft broad ramp [0.26..0.82] with 0.40 mesoscale amplitude preserves organic wispy cloud margins and dome
//     tapering (no hard-edged foam islands) while culling near-zero sub-carveFloor fluff before 3D stepping.
//   - Thick overcast/storm cores (effCov >= 0.84) smoothly close to 1.0 with zero blue pinholes.
fn ucSharedColumnSheetCov(effCov: f32, geoMesoSigned: f32) -> f32 {
  if (effCov >= 0.96) {
    return 1.0;
  }
  let edgeBreak = smoothstep(0.02, 0.16, effCov) * (1.0 - smoothstep(0.72, 0.90, effCov));
  let fieldVal = effCov + 0.40 * geoMesoSigned * edgeBreak;
  let rawCov = smoothstep(0.26, 0.82, fieldVal);
  return mix(rawCov, 1.0, smoothstep(0.74, 0.90, effCov));
}

// Shared representative visible extinction altitude for the low cloud column (matches 3D shell.x..shell.y profile
// so oblique orbital intersections at 45 km / -50 deg align with 3D cloud silhouettes within ~2 px).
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

// Single-fetch dominant-face synoptic warp (~5.9x weather period) with variance contrast restored across low mips.
fn ucSampleSynopticWarp(surfD: vec3f, n: vec3f) -> vec2f {
  let an = abs(n);
  let invP = 0.17 / max(1.0, uc.shell.z);
  var uv: vec2f;
  if (an.x >= an.y && an.x >= an.z) {
    uv = uc.weatherRotX.zw * 0.395 + mzRotate2(surfD.yz * invP, vec2f(0.848, 0.530));
  } else if (an.y >= an.x && an.y >= an.z) {
    uv = uc.weatherRotY.zw * 0.395 + mzRotate2(surfD.zx * invP, vec2f(-0.530, 0.848));
  } else {
    uv = uc.weatherRotZ.zw * 0.395 + mzRotate2(surfD.xy * invP, vec2f(0.731, -0.682));
  }
  let raw = textureSampleLevel(ucWeatherTex, ucRepeatLinear, uv, 2.6).rg;
  return clamp((raw - vec2f(0.28)) * 2.35, vec2f(0.0), vec2f(1.0));
}

fn ucEvalLowLattice(mUv: vec2f, synRg: vec2f) -> vec2f {
  let warpAmt = uc.lowWaveC.w;
  let aperiodicScale = select(0.74, 0.28, warpAmt < 0.05);
  let aperiodicOff = (synRg - vec2f(0.5)) * aperiodicScale;
  let baseUv = mUv + aperiodicOff;
  let wx = baseUv.x + warpAmt * (mzSmoothWave(baseUv.y + 0.08) - 0.5);
  let wy = baseUv.y + warpAmt * (mzSmoothWave(baseUv.x + 0.34) - 0.5);
  let w = vec2f(wx, wy);
  let w2 = mzSmoothWave(dot(uc.lowWaveB.xy, w) + 0.37);
  let meander = select(0.0, 0.24 * (w2 - 0.5) + 0.26 * (synRg.x - 0.5), warpAmt < 0.05);
  let w0 = mzSmoothWave(dot(uc.lowWaveA.xy, w) + uc.lowWaveB.z + meander);
  let w1 = mzSmoothWave(dot(uc.lowWaveA.zw, w) + uc.lowWaveB.w);
  let linPot = abs(uc.lowWaveC.x) * w0 + abs(uc.lowWaveC.y) * w1 + uc.lowWaveC.z * w2;
  let slabPot = (w0 * w1 * 0.26 + w2 * 0.18 + mzSmoothWave(wx - wy + 0.61 + synRg.y * 0.65) * 0.14) + synRg.x * 0.30 + synRg.y * 0.12;
  let streetEnvelope = smoothstep(0.12, 0.84, synRg.x * 0.68 + synRg.y * 0.32);
  let streetPot = w0 * (0.46 + 0.20 * w1 + 0.12 * w2) * mix(0.36, 1.28, streetEnvelope) + (synRg.y - 0.45) * 0.22;
  let pot = select(select(linPot, slabPot, uc.lowWaveC.x < 0.0), streetPot, uc.lowWaveC.y < 0.0);
  return vec2f(clamp(pot, 0.0, 1.0), clamp(mix(w2, synRg.y, 0.38), 0.0, 1.0));
}

// Singularity-free, aperiodic spherical mesoscale potential: isometric polar caps eliminate sec(lat) compression,
// synoptic warp breaks low-altitude tiling, and global 4K satellite cloud probability dominates from stratosphere to orbit
// (bypassed entirely in the near low-altitude hot path to avoid per-step atan2/asin cost).
fn ucLowMercUv(surfD: vec3f, phaseVec: vec4f) -> vec2f {
  let dE = dot(surfD, uc.localEast.xyz);
  let dS = -dot(surfD, uc.localNorth.xyz);
  let locScale = phaseVec.z * clamp(1.0 - 0.5 * uc.localNorth.w * dS, 0.72, 1.38);
  return phaseVec.xy + mzRotate2(vec2f(dE, dS), uc.sunOpticsB.zw) * (locScale * phaseVec.w);
}

fn ucLowPolarUv(surfD: vec3f, polarXY: vec2f, invPeriod: f32) -> vec2f {
  return polarXY + mzRotate2(surfD.xy, uc.sunOpticsB.zw) * invPeriod;
}

fn ucLowMacroPotential(surfD: vec3f, n: vec3f, clRaw: f32, dryScale: f32) -> vec2f {
  let poleW = ucPolarBlend(n);
  let synRg = ucSampleSynopticWarp(surfD, n);
  var latPot: vec2f;
  if (poleW <= 0.001) {
    latPot = ucEvalLowLattice(ucLowMercUv(surfD, uc.lowMacroPhase), synRg);
  } else if (poleW >= 0.999) {
    latPot = ucEvalLowLattice(ucLowPolarUv(surfD, uc.lowPolarPhase.xy, uc.lowMacroPhase.w), synRg);
  } else {
    let pMerc = ucEvalLowLattice(ucLowMercUv(surfD, uc.lowMacroPhase), synRg);
    let pPole = ucEvalLowLattice(ucLowPolarUv(surfD, uc.lowPolarPhase.xy, uc.lowMacroPhase.w), synRg);
    latPot = mix(pMerc, pPole, poleW);
  }
  // When globalClimateDrive is enabled, real satellite/NWP effCov already owns the 20-60 km macro distribution.
  // Keep the 60 km random procedural wave latPot centered at ALL altitudes (0 m -> 64 km) BEFORE any orbW early-out
  // so descending through 72 -> 29 -> 16 -> 4 km NEVER unleashes a synthetic 30 km clear-sky trough.
  if (uc.globalCloud.x > 0.5 && uc.globalCloud.z > 0.5) {
    let centeredPot = 0.50 + (latPot.x - 0.50) * 0.28;
    return vec2f(centeredPot, mix(latPot.y, clRaw, 0.45));
  }
  if (uc.globalCloud.x < 0.5 || uc.globalCloud.y <= 0.005) {
    return latPot;
  }
  let surfDist = length(surfD);
  let orbW = ucGlobalOrbitalMacroWeight(surfDist);
  if (orbW <= 0.001) {
    return latPot;
  }
  let isStreet = uc.lowWaveC.y < 0.0;
  let satDetail = mix(synRg.x * 0.65 + synRg.y * 0.35, latPot.x, select(0.18, 0.32, isStreet));
  let userLowCov = select(uc.cloudShape.x, uc.cloudExtra.z, uc.cloudExtra.z >= 0.0);
  let satPot = ucGlobalMapLayerCov(clRaw, userLowCov);
  let orbPot = clamp(satPot * 0.86 + satDetail * 0.18 - 0.02, 0.0, 1.0);
  return vec2f(mix(latPot.x, orbPot, orbW), mix(latPot.y, clRaw, orbW * 0.5));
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
  macroRaw: vec2f,
  globalConv: f32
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

  if (!UC_HUMILIS_ONLY && (UC_DRIVEN_DECK || isLargeDeck)) {
    var sheetCov = 1.0;
    if (effCov < 0.96) {
      let globalDriven = UC_DRIVEN_DECK || (uc.globalCloud.x > 0.5 && uc.globalCloud.z > 0.5);
      if (globalDriven) {
        // Shared probability-conserving column cover locked to ucSharedGeoMeso (passed via macroPot.x in [-1, 1]):
        // 3D cloud patches and ocean bays match 2D orbital silhouettes 1:1 in both area fraction and geographic phase,
        // while thick overcast/storm interiors (effCov >= 0.86) close solidly to 1.0 with zero blue pinholes.
        let geoMesoSigned = macroPot.x * 2.0 - 1.0;
        sheetCov = ucSharedColumnSheetCov(effCov, geoMesoSigned);
      } else {
        let organicPot = macroPot.x + (deckSignal - 0.45) * ruffleSpan;
        let rawSheet = smoothstep(crit, crit + rampW, organicPot);
        // Blend smoothly to solid overcast across [0.84, 0.96] so spatially varying global maps never stamp a step seam at 0.96.
        sheetCov = mix(rawSheet, 1.0, smoothstep(0.84, 0.96, effCov));
      }
      if (sheetCov <= 0.001) {
        return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
      }
    }
    let interiorFloor = select(select(0.56, 0.50, regime == 4), 0.62, regime == 5);
    let broadSc = clamp(macroPot.x * 0.50 + macroPot.y * 0.30 + macroMod * 0.20, 0.0, 1.0);
    let waveDriver = select(
      mix(deckSignal, macroPot.y, 0.38),
      mix(broadSc, deckSignal, 0.32),
      regime == 3
    );
    let innerWave = mix(interiorFloor, 1.0, smoothstep(0.08, 0.84, waveDriver));
    let cov = sheetCov * innerWave;
    // Decouple stratocumulus cloud top height (cloudType) from fine-scale local_weather dots (deckSignal)
    // so broad low-frequency mesoscale waves shape wide horizontal rolls instead of narrow isolated spires.
    let scType = clamp(0.40 + broadSc * 0.32 + deckSignal * 0.08, 0.0, 1.0);
    var cloudType = select(
      select(
        scType,
        clamp(0.42 + towerSignal * 0.38 + deckSignal * 0.22, 0.0, 1.0),
        regime == 4
      ),
      clamp(0.32 + macroPot.y * 0.34 + macroMod * 0.28, 0.0, 1.0),
      regime == 5
    );
    // Thin perlucidus zones drop to 0.66 densityBias so upper canopy glows luminous silvery-white,
    // while dense cores reach 1.16 for crisp 3D volume contrast (strictly <= 1.24 Teacher majorant).
    var densityBias = select(
      mix(0.66, 1.16, smoothstep(0.10, 0.86, select(mix(deckSignal, macroPot.y, 0.36), mix(broadSc, deckSignal, 0.36), regime == 3))),
      mix(0.68, 1.12, smoothstep(0.12, 0.86, mix(macroPot.y, deckSignal, 0.45))),
      regime == 5
    );
    if (globalConv >= 0.0) {
      let convMix = select(0.62, 0.42, regime == 3);
      cloudType = mix(cloudType, mix(cloudType * 0.68, clamp(cloudType * 1.24 + 0.14, 0.0, 1.0), globalConv), convMix);
      densityBias = clamp(densityBias * mix(0.84, 1.18, globalConv), 0.64, 1.24);
    }
    // Physically continuous large-deck underside (Stratocumulus / Radiatus / Stratus opacus):
    //   - Broad mesoscale LCL undulation breaks ruler-flat floating horizontal shadow shelves while keeping
    //     bolsters gentle and low-frequency (storm leveling in ucApplyGlobalHydroToMacro still flattens rain decks).
    let deckConvCalm = select(1.0, 1.0 - smoothstep(0.24, 0.64, globalConv), globalConv >= 0.0);
    let deckContinuity = smoothstep(0.72, 0.96, sheetCov) * deckConvCalm;
    let canopyLiftM = min(abs(tierStepM), 90.0) * deckContinuity;
    let lclBroad = macroMod * 0.55 + macroPot.y * 0.45;
    let scBaseWave = (lclBroad - 0.50) * 165.0;
    let mainBaseM = select(
      canopyLiftM + (lclTerrace - 0.48) * 110.0 - (deckSignal - 0.48) * (72.0 * mix(0.35, 1.0, deckContinuity)),
      canopyLiftM + scBaseWave * 0.72 + (lclTerrace - 0.48) * 55.0 - (broadSc - 0.50) * 48.0,
      regime == 3
    );
    let bolsterSig = select(
      clamp(macroPot.y * 0.54 + raw.x * 0.46, 0.0, 1.0),
      clamp(macroPot.y * 0.52 + macroRaw.x * 0.48, 0.0, 1.0),
      regime == 5
    );
    let bolsterLo = select(0.40, 0.42, regime == 5);
    let subGate = smoothstep(bolsterLo, bolsterLo + 0.44, bolsterSig) * deckContinuity;
    let subBaseM = (1.0 - smoothstep(bolsterLo, 0.88, bolsterSig)) * (canopyLiftM * 0.55) +
      (lclTerrace - 0.50) * 75.0 - 10.0;
    return UcMacroWeather(cov, cloudType, densityBias, mainBaseM, subGate * 0.55, subBaseM);
  }

  // Small convective cumulus regimes (0=humilis, 1=mediocris, 2=congestus):
  // Combine 4 existing spatial octaves (0 extra fetches) for natural power-law cumulus sizing:
  // moist broad patches merge into wide hero pads, mid bands form distinct medium cumulus,
  // and drier fringes trigger only on sharp raw.y peaks as small detached fractus wisps.
  let broadEnv = clamp(macroRaw.x * 0.56 + macroPot.x * 0.44, 0.0, 1.0);
  let broadPatch = smoothstep(0.24, 0.76, broadEnv);
  let smallCell = raw.x * 0.52 + raw.y * 0.48;
  let strayWisp = pow(clamp(raw.y * 0.72 + macroRaw.y * 0.28, 0.0, 1.0), 1.45) * 0.38;
  // Gently lift the dry-fringe floor and soften clustering only at low coverage (< 0.42) so sparse skies
  // do not empty out to a single puff when looking across a broadPatch trough, while mid/high coverage stays untouched.
  let lowCovLift = 1.0 - smoothstep(0.18, 0.42, effCov);
  let multiScaleDeck = clamp(
    mix(
      smallCell * 0.80 + strayWisp + 0.055 + lowCovLift * 0.21,
      0.42 + raw.x * 0.50 + raw.y * 0.24 + (macroRaw.x - 0.42) * 0.46,
      broadPatch
    ),
    0.0,
    1.0
  );
  let isHumilis = UC_HUMILIS_ONLY || (regime == 0);
  let clusterCenter = select(select(0.49, 0.56, regime == 2), 0.49, UC_HUMILIS_ONLY);
  let clusterBias = select(select(select(0.33, 0.38, regime == 1), 0.46, regime == 2), 0.33, UC_HUMILIS_ONLY) * (1.0 - lowCovLift * 0.36);
  let clusteredDeck = clamp(multiScaleDeck + (macroPot.x - clusterCenter) * clusterBias, 0.0, 1.0);
  let effConvCov = select(
    effCov,
    mix(effCov * 0.78, effCov, smoothstep(0.82, 1.0, effCov)),
    isHumilis
  );
  let filterW = select(0.46, 0.38, isHumilis);
  let convCurve = mix(effConvCov, sqrt(effConvCov), 0.24);
  let threshold = 1.0 - mix(0.0, 0.94, convCurve);
  let cov = mzRemap(mix(clusteredDeck, 1.0, filterW), threshold, threshold + filterW);

  let rawType = clamp(smoothstep(0.06, 0.78, towerSignal) * mix(0.48, 1.14, effConvCov), 0.0, 1.0);
  let humilisType = clamp(pow(rawType, 1.15) * 0.58 * mix(0.42, 1.24, broadPatch) + 0.04, 0.04, 0.68);
  var cloudType = select(
    select(rawType * mix(0.68, 1.16, broadPatch), clamp(rawType * 1.18 + macroPot.x * 0.22, 0.0, 1.0), regime == 2),
    humilisType,
    isHumilis
  );
  var densityBias = mix(0.74, 1.24, smoothstep(0.14, 0.82, max(clusteredDeck, towerSignal)));
  if (UC_ENABLE_GLOBAL_DRIVE && globalConv >= 0.0) {
    cloudType = mix(cloudType, mix(cloudType * 0.62, clamp(cloudType * 1.32 + 0.16, 0.0, 1.0), globalConv), 0.62);
    densityBias = clamp(densityBias * mix(0.84, 1.18, globalConv), 0.64, 1.24);
  }
  // Physically staggered LCL base: fair-weather Cu humilis share a noticeably steadier mixed-layer LCL plane,
  // while taller mediocris/congestus retain deeper moist-core base drops.
  let baseSpread = select(320.0, 155.0, isHumilis);
  let baseSizeDrop = select(sizeDropM, sizeDropM * 0.52, isHumilis);
  let thinLiftM = select(140.0, 82.0, isHumilis);
  let mainBaseM = (lclTerrace - 0.38) * baseSpread + baseSizeDrop + (1.0 - smoothstep(0.15, 0.70, cov)) * thinLiftM;
  // Secondary higher-altitude detrained puffs / WMO CL=8 upper shelf biased near larger convective clusters
  // so small isolated humilis do not sprout floating equal-sized satellite beads.
  let subSig = clamp(macroRaw.y * 0.58 + macroRaw.x * 0.42 + (macroPot.y - 0.48) * 0.26, 0.0, 1.0);
  let subThresh = 1.0 - mix(0.0, 0.72, mix(effConvCov, sqrt(effConvCov), 0.16));
  let subClusterMask = mix(0.32, 1.0, broadPatch);
  let subCov = mzRemap(subSig, subThresh, subThresh + 0.32) * select(0.76, 0.38, isHumilis) * subClusterMask;
  let subBaseM = tierStepM + (macroPot.y - 0.45) * 180.0;
  return UcMacroWeather(cov, cloudType, densityBias, mainBaseM, subCov, subBaseM);
}

// Horizontal ground-arc & altitude horizon fade:
//   - Broken low-altitude decks roll off across 75-205 km; closed overcast decks push to 160-340 km near the ground;
//   - When the global 4K state map is active, hand off smoothly across 32-72 km altitude (matching orbital shell altInL)
//     and tighten stratospheric horizontal arc distance to avoid triple-layer overlap cost above 74 km.
fn ucLowHorizonFade(surfDelta: vec3f, targetCov: f32) -> f32 {
  let surfDist = length(surfDelta);
  let camH = max(0.0, uc.cameraUp.w);
  let globalReady = uc.globalCloud.x > 0.5 && uc.globalCloud.y > 0.01;
  let overcastClose = smoothstep(0.76, 0.94, targetCov);
  let lowStart = mix(75000.0, 160000.0, overcastClose);
  let lowEnd = mix(205000.0, 340000.0, overcastClose);
  let highBoost = smoothstep(8000.0, select(60000.0, 48000.0, globalReady), camH);
  let hiStart = select(max(165000.0, camH * 1.90), max(82000.0, camH * 1.40), globalReady);
  let hiEnd = select(max(440000.0, camH * 4.40), max(168000.0, camH * 2.50), globalReady);
  let startM = mix(lowStart, hiStart, highBoost);
  let endM = mix(lowEnd, hiEnd, highBoost);
  // Altitude cross-fade is applied purely to premultiplied radiance/alpha via ucLowOrbitalFade() in composite
  // so descending through 66..30 km dissolves smoothly in place without shrinking horizontal cloud footprints.
  return 1.0 - smoothstep(startM, endM, surfDist);
}

// Shared large-deck threshold gate; gently widens the feather band above 10 km when global hand-off is enabled
// so stratospheric top-down clouds dissolve softly into the orbital shell instead of stamping crisp coastline cutouts.
fn ucLargeDeckGateParams(effCov: f32, regime: i32, orbDryScale: f32) -> vec3f {
  let cNorm = clamp(effCov / 0.96, 0.0, 1.0);
  let cCurve = mix(cNorm, sqrt(cNorm), 0.16);
  let critLo = select(select(0.76, 0.78, regime == 4), 0.84, regime == 5);
  var crit = mix(critLo, -0.06, cCurve);
  var rampW = select(select(0.38, 0.42, regime == 4), 0.24, regime == 5);
  var ruffleSpan = select(select(0.20, 0.40, regime == 4), 0.20, regime == 5);
  if (uc.globalCloud.x > 0.5 && uc.globalCloud.y > 0.01) {
    let camAlt = max(0.0, uc.cameraUp.w);
    let orbSoft = smoothstep(10000.0, 34000.0, camAlt) * orbDryScale;
    let handoffSoft = smoothstep(22000.0, 52000.0, camAlt);
    rampW += 0.36 * orbSoft + 0.24 * handoffSoft;
    crit -= 0.08 * orbSoft + 0.04 * handoffSoft;
    ruffleSpan *= mix(1.0, 0.68, orbSoft) * mix(1.0, 0.52, handoffSoft);
  }
  return vec3f(crit, rampW, ruffleSpan);
}

fn ucSampleMacroWeatherWithCtx(
  surfDelta: vec3f,
  n: vec3f,
  footprintM: f32,
  distM: f32,
  gCtx: UcGlobalLowCtx
) -> UcMacroWeather {
  let targetCov = gCtx.macroA.x;
  let horizonFade = ucLowHorizonFade(surfDelta, targetCov);
  let effCov = clamp(targetCov * horizonFade, 0.0, 1.0);
  if (effCov <= 0.002) {
    return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
  }
  let _unusedDist = distM * 0.0;

  let regime = select(i32(uc.lowRegime.x + 0.5), 0, UC_HUMILIS_ONLY);
  let isLargeDeck = !UC_HUMILIS_ONLY && (UC_DRIVEN_DECK || (regime >= 3));
  let globalDriven = !UC_HUMILIS_ONLY && (UC_DRIVEN_DECK || (uc.globalCloud.x > 0.5 && uc.globalCloud.z > 0.5));
  var macroPot: vec2f;
  var crit = 0.0;
  var rampW = 0.28;
  var ruffleSpan = 0.28;
  if (!UC_HUMILIS_ONLY && (UC_DRIVEN_DECK || (isLargeDeck && globalDriven))) {
    // Provable early cull BEFORE triplanar/lattice fetches (Optimization A):
    // Since geoMesoSigned <= 1.0, if effCov + 0.40 * edgeBreak <= 0.26, ucSharedColumnSheetCov is identically 0!
    if (effCov < 0.26) {
      let edgeBreakMax = smoothstep(0.02, 0.16, effCov);
      if (effCov + 0.40 * edgeBreakMax <= 0.262) {
        return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
      }
    }
    let geoSigned = ucSharedGeoMesoFast(n, footprintM, UC_SHARED_MESO_TILE_L);
    if (effCov < 0.90 && ucSharedColumnSheetCov(effCov, geoSigned) <= 0.018) {
      return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
    }
    let geo01 = geoSigned * 0.5 + 0.5;
    macroPot = vec2f(geo01, mix(geo01, gCtx.macroA.y, 0.45));
  } else {
    macroPot = ucLowMacroPotential(surfDelta, n, gCtx.macroA.y, gCtx.macroA.w);
    // Conservative clear-sky early-out for large mesoscale decks BEFORE touching triplanar weather textures!
    if (!UC_HUMILIS_ONLY && isLargeDeck && effCov < 0.96) {
      let gate = ucLargeDeckGateParams(effCov, regime, gCtx.macroA.w);
      crit = gate.x;
      rampW = gate.y;
      ruffleSpan = gate.z;
      if (effCov <= 0.84 && macroPot.x + 0.56 * ruffleSpan <= crit) {
        return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
      }
    }
  }

  let period = uc.shell.z;
  let invPeriod = 1.0 / period;
  let dScaled = surfDelta * invPeriod;
  let dMacro = dScaled * 0.43;
  let texDims = f32(textureDimensions(ucWeatherTex, 0).x);
  let orbLodBias = select(
    0.0,
    smoothstep(10000.0, 42000.0, max(0.0, uc.cameraUp.w)) * 1.15,
    !UC_LOW_ALT_MARCH && uc.globalCloud.x > 0.5 && uc.globalCloud.y > 0.01
  );
  let lod = clamp(log2(max(1.25, footprintM * texDims * invPeriod * 1.15)) + orbLodBias, 0.25, 6.0);
  let macroLod = clamp(lod + 1.8, 1.8, 7.0);
  var raw = vec2f(0.0);
  var macroRaw = vec2f(0.0);
  if (!UC_HUMILIS_ONLY && (UC_DRIVEN_DECK || (isLargeDeck && globalDriven))) {
    // Lean dominant-face detail lookup for global-driven decks (ucSharedGeoMeso already owns seamless macro boundaries):
    // cuts per-step texture reads from 15 down to 2..4 (zero turbulence warp, zero 3-axis triplanar loop),
    // and at high altitude (> 14 km) derives smooth wave signals directly from macroPot with 0 extra fetches!
    if (UC_HIGH_ALT_MARCH || (!UC_LOW_ALT_MARCH && uc.cameraUp.w > 14000.0)) {
      let gp = macroPot.x;
      raw = vec2f(gp * 0.55, gp * 0.36);
      macroRaw = vec2f(gp * 0.58, macroPot.y * 0.48);
    } else {
      let an = abs(n);
      var u: vec2f;
      var u2: vec2f;
      if (an.x >= an.y && an.x >= an.z) {
        u = uc.weatherRotX.xy + mzRotate2(dScaled.yz, vec2f(0.92387953, 0.38268343));
        u2 = uc.weatherRotX.zw + mzRotate2(dMacro.yz, vec2f(0.8, -0.6));
      } else if (an.y >= an.x && an.y >= an.z) {
        u = uc.weatherRotY.xy + mzRotate2(dScaled.zx, vec2f(0.70710678, -0.70710678));
        u2 = uc.weatherRotY.zw + mzRotate2(dMacro.zx, vec2f(-0.6, 0.8));
      } else {
        u = uc.weatherRotZ.xy + mzRotate2(dScaled.xy, vec2f(0.38268343, 0.92387953));
        u2 = uc.weatherRotZ.zw + mzRotate2(dMacro.xy, vec2f(0.6, 0.8));
      }
      raw = textureSampleLevel(ucWeatherTex, ucRepeatLinear, u, lod).rg;
      macroRaw = textureSampleLevel(ucWeatherTex, ucRepeatLinear, u2, macroLod).rg;
    }
  } else {
    let w = mzTriplanarWeights(n);
    let warpUvBase = uc.warpPhase.xyz + surfDelta * uc.warpPhase.w;
    if (w.x > 0.0) {
      let ws = (textureSampleLevel(ucTurbulenceTex, ucRepeatLinear, warpUvBase.yz, 4.0).rg * 2.0 - 1.0) * 0.008;
      let u = uc.weatherRotX.xy + mzRotate2(dScaled.yz, vec2f(0.92387953, 0.38268343)) + ws;
      let u2 = uc.weatherRotX.zw + mzRotate2(dMacro.yz, vec2f(0.8, -0.6));
      raw += w.x * textureSampleLevel(ucWeatherTex, ucRepeatLinear, u, lod).rg;
      macroRaw += w.x * textureSampleLevel(ucWeatherTex, ucRepeatLinear, u2, macroLod).rg;
    }
    if (w.y > 0.0) {
      let ws = (textureSampleLevel(ucTurbulenceTex, ucRepeatLinear, warpUvBase.zx, 4.0).rg * 2.0 - 1.0) * 0.008;
      let u = uc.weatherRotY.xy + mzRotate2(dScaled.zx, vec2f(0.70710678, -0.70710678)) + ws;
      let u2 = uc.weatherRotY.zw + mzRotate2(dMacro.zx, vec2f(-0.6, 0.8));
      raw += w.y * textureSampleLevel(ucWeatherTex, ucRepeatLinear, u, lod).rg;
      macroRaw += w.y * textureSampleLevel(ucWeatherTex, ucRepeatLinear, u2, macroLod).rg;
    }
    if (w.z > 0.0) {
      let ws = (textureSampleLevel(ucTurbulenceTex, ucRepeatLinear, warpUvBase.xy, 4.0).rg * 2.0 - 1.0) * 0.008;
      let u = uc.weatherRotZ.xy + mzRotate2(dScaled.xy, vec2f(0.38268343, 0.92387953)) + ws;
      let u2 = uc.weatherRotZ.zw + mzRotate2(dMacro.xy, vec2f(0.6, 0.8));
      raw += w.z * textureSampleLevel(ucWeatherTex, ucRepeatLinear, u, lod).rg;
      macroRaw += w.z * textureSampleLevel(ucWeatherTex, ucRepeatLinear, u2, macroLod).rg;
    }
  }
  let mw = ucBuildMacroWeather(effCov, regime, isLargeDeck, crit, rampW, ruffleSpan, macroPot, raw, macroRaw, gCtx.macroA.z);
  return ucApplyGlobalHydroToMacro(mw, gCtx.hydroMod);
}

fn ucSampleMacroWeather(surfDelta: vec3f, n: vec3f, footprintM: f32, distM: f32) -> UcMacroWeather {
  return ucSampleMacroWeatherWithCtx(surfDelta, n, footprintM, distM, ucFetchGlobalLowCtx(n));
}

// Lean 2-fetch dominant-face macro weather for far shadow-cone taps (155..2150 m):
// reuses the ray-cached UcGlobalLowCtx and skips turbulence warp + 3-axis triplanar branching -> 2 L1-friendly fetches!
fn ucSampleShadowWeather(
  surfDelta: vec3f,
  n: vec3f,
  footprintM: f32,
  gCtx: UcGlobalLowCtx
) -> UcMacroWeather {
  let targetCov = gCtx.macroA.x;
  let horizonFade = ucLowHorizonFade(surfDelta, targetCov);
  let effCov = clamp(targetCov * horizonFade, 0.0, 1.0);
  if (effCov <= 0.002) {
    return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
  }
  let regime = select(i32(uc.lowRegime.x + 0.5), 0, UC_HUMILIS_ONLY);
  let isLargeDeck = !UC_HUMILIS_ONLY && (UC_DRIVEN_DECK || (regime >= 3));
  let globalDriven = !UC_HUMILIS_ONLY && (UC_DRIVEN_DECK || (uc.globalCloud.x > 0.5 && uc.globalCloud.z > 0.5));
  var macroPot: vec2f;
  var crit = 0.0;
  var rampW = 0.28;
  var ruffleSpan = 0.28;
  if (!UC_HUMILIS_ONLY && (UC_DRIVEN_DECK || (isLargeDeck && globalDriven))) {
    if (effCov < 0.26) {
      let edgeBreakMax = smoothstep(0.02, 0.16, effCov);
      if (effCov + 0.40 * edgeBreakMax <= 0.262) {
        return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
      }
    }
    let geoSigned = ucSharedGeoMesoFast(n, footprintM, UC_SHARED_MESO_TILE_L);
    if (effCov < 0.90 && ucSharedColumnSheetCov(effCov, geoSigned) <= 0.018) {
      return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
    }
    let geo01 = geoSigned * 0.5 + 0.5;
    macroPot = vec2f(geo01, mix(geo01, gCtx.macroA.y, 0.45));
  } else {
    macroPot = ucLowMacroPotential(surfDelta, n, gCtx.macroA.y, gCtx.macroA.w);
    if (!UC_HUMILIS_ONLY && isLargeDeck && effCov < 0.96) {
      let gate = ucLargeDeckGateParams(effCov, regime, gCtx.macroA.w);
      crit = gate.x;
      rampW = gate.y;
      ruffleSpan = gate.z;
      if (effCov <= 0.84 && macroPot.x + 0.56 * ruffleSpan <= crit) {
        return UcMacroWeather(0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
      }
    }
  }
  let invPeriod = 1.0 / uc.shell.z;
  let dScaled = surfDelta * invPeriod;
  let dMacro = dScaled * 0.43;
  let texDimsS = f32(textureDimensions(ucWeatherTex, 0).x);
  let orbLodBias = select(
    0.0,
    smoothstep(10000.0, 42000.0, max(0.0, uc.cameraUp.w)) * 1.15,
    !UC_LOW_ALT_MARCH && uc.globalCloud.x > 0.5 && uc.globalCloud.y > 0.01
  );
  let lod = clamp(log2(max(1.25, footprintM * texDimsS * invPeriod * 1.15)) + orbLodBias, 1.0, 6.0);
  let macroLod = clamp(lod + 1.8, 2.8, 7.0);
  let an = abs(n);
  var u: vec2f;
  var u2: vec2f;
  if (an.x >= an.y && an.x >= an.z) {
    u = uc.weatherRotX.xy + mzRotate2(dScaled.yz, vec2f(0.92387953, 0.38268343));
    u2 = uc.weatherRotX.zw + mzRotate2(dMacro.yz, vec2f(0.8, -0.6));
  } else if (an.y >= an.x && an.y >= an.z) {
    u = uc.weatherRotY.xy + mzRotate2(dScaled.zx, vec2f(0.70710678, -0.70710678));
    u2 = uc.weatherRotY.zw + mzRotate2(dMacro.zx, vec2f(-0.6, 0.8));
  } else {
    u = uc.weatherRotZ.xy + mzRotate2(dScaled.xy, vec2f(0.38268343, 0.92387953));
    u2 = uc.weatherRotZ.zw + mzRotate2(dMacro.xy, vec2f(0.6, 0.8));
  }
  let raw = textureSampleLevel(ucWeatherTex, ucRepeatLinear, u, lod).rg;
  let macroRaw = textureSampleLevel(ucWeatherTex, ucRepeatLinear, u2, macroLod).rg;
  let mwS = ucBuildMacroWeather(effCov, regime, isLargeDeck, crit, rampW, ruffleSpan, macroPot, raw, macroRaw, gCtx.macroA.z);
  return ucApplyGlobalHydroToMacro(mwS, gCtx.hydroMod);
}

// --- Analytic hero-VDB cell lookup shared by volume field marching and composite ground shadows ---

fn ucHashCell2(cellId: vec2i, faceId: u32) -> vec4f {
  let cx = u32(cellId.x & 1023);
  let cy = u32(cellId.y & 1023);
  var h0 = (cx * 73856093u) ^ (cy * 19349663u) ^ (faceId * 83492791u) ^ 0x9e3779b9u;
  h0 = (h0 ^ (h0 >> 16u)) * 0x45d9f3bu;
  h0 = (h0 ^ (h0 >> 16u)) * 0x45d9f3bu;
  h0 = h0 ^ (h0 >> 16u);
  var h1 = h0 * 1664525u + 1013904223u;
  h1 = (h1 ^ (h1 >> 15u)) * 0x2c1b3c6du;
  var h2 = h1 * 2246822519u + 3266489917u;
  h2 = (h2 ^ (h2 >> 13u)) * 0x27d4eb2du;
  var h3 = h2 * 747796405u + 2891336453u;
  h3 = (h3 ^ (h3 >> 16u)) * 277803737u;
  let inv = 1.0 / 4294967296.0;
  return vec4f(f32(h0) * inv, f32(h1) * inv, f32(h2) * inv, f32(h3) * inv);
}

struct UcHeroFace {
  frac2: vec2f,
  delta2: vec2f,
  baseId2: vec2f,
  light2: vec2f,
  faceId: u32,
  faceAxis: u32,
  domW: f32,
};

fn ucResolveHeroFace(surfDelta: vec3f, n: vec3f, lightDir: vec3f) -> UcHeroFace {
  let an = abs(n);
  if (an.x >= an.y && an.x >= an.z) {
    let domW = smoothstep(0.02, 0.16, an.x - max(an.y, an.z));
    return UcHeroFace(
      uc.vdbCellFrac.yz,
      surfDelta.yz,
      uc.vdbCellOrigin.yz,
      lightDir.yz,
      select(1u, 0u, n.x >= 0.0),
      0u,
      domW
    );
  }
  if (an.y >= an.x && an.y >= an.z) {
    let domW = smoothstep(0.02, 0.16, an.y - max(an.x, an.z));
    return UcHeroFace(
      uc.vdbCellFrac.zx,
      surfDelta.zx,
      uc.vdbCellOrigin.zx,
      lightDir.zx,
      select(3u, 2u, n.y >= 0.0),
      1u,
      domW
    );
  }
  let domW = smoothstep(0.02, 0.16, an.z - max(an.x, an.y));
  return UcHeroFace(
    uc.vdbCellFrac.xy,
    surfDelta.xy,
    uc.vdbCellOrigin.xy,
    lightDir.xy,
    select(5u, 4u, n.z >= 0.0),
    2u,
    domW
  );
}

fn ucHeroTileHeightScale(tIdx: u32) -> f32 {
  // Strictly <= 1.0 so heroTop <= ucCloudTopAlt() (uc.shell.y + 1450 * vdbW) across all 4 procedural & VDB hero tiles:
  //   0: Classic Cumulus (0.80)        | 1: Towering Cumulus Congestus (0.95)
  //   2: Anvil Cumulonimbus (1.00)     | 3: Twin-Tower Cumulus (0.86)
  if (tIdx == 0u) {
    return 0.80;
  }
  if (tIdx == 1u) {
    return 0.95;
  }
  if (tIdx == 2u) {
    return 1.00;
  }
  return 0.86;
}

// Per-cell deterministic tile selector (constant within each cell so no hero tower ever splits across weather isolines).
// In analytic cumulusMediocris mode, restrict to moderate Cumulus / Twin-Tower (tiles 0 & 3);
// in cumulusCongestus or globalClimateDrive, expose all 4 archetypes and let ucHeroConvectiveGate filter by convIndex.
fn ucHeroSelectTile(hA_w: f32, hB_z: f32) -> u32 {
  let r = fract(hA_w * 17.31 + hB_z * 5.71);
  let globalDriven = UC_ENABLE_GLOBAL_DRIVE && uc.globalCloud.x > 0.5 && uc.globalCloud.z > 0.5;
  if (!globalDriven) {
    let regime = i32(uc.lowRegime.x + 0.5);
    if (regime == 1) {
      return select(0u, 3u, r >= 0.50);
    }
  }
  return u32(min(3.0, floor(r * 4.0)));
}

// Real-weather convective archetype gate in [0, 1] (zero extra texture fetches, reuses ray-cached UcGlobalLowCtx):
//   - Tiles 0 & 3 (Classic / Twin-Tower Cumulus) appear in moderate convection (convIndex >= 0.16)
//   - Tile 1 (Towering Congestus) emerges in active convection (convIndex >= 0.34)
//   - Tile 2 (Anvil Cumulonimbus) rises only inside deep convective storm cores (convIndex >= 0.52)
// Returns 1.0 identically in analytic mode.
fn ucHeroConvectiveGate(tIdx: u32, gCtx: UcGlobalLowCtx) -> f32 {
  if (!UC_ENABLE_GLOBAL_DRIVE || uc.globalCloud.x < 0.5 || uc.globalCloud.z < 0.5) {
    return 1.0;
  }
  let covW = smoothstep(0.14, 0.42, gCtx.macroA.x);
  if (covW <= 0.004) {
    return 0.0;
  }
  let conv = max(0.0, gCtx.macroA.z);
  let lo = select(select(0.16, 0.34, tIdx == 1u), 0.52, tIdx == 2u);
  let hi = select(select(0.44, 0.64, tIdx == 1u), 0.80, tIdx == 2u);
  return covW * smoothstep(lo, hi, conv);
}

// Fast SFU-free approximation of mix(0.62, 0.04, pow(clamp(cov, 0, 1), 0.72)) (max error < 0.01).
fn ucHeroSpawnThresh(targetCov: f32) -> f32 {
  let tc = clamp(targetCov, 0.0, 1.0);
  return mix(0.62, 0.04, mix(tc, sqrt(tc), 0.56));
}

// Fast 1-cell non-overlapping analytic bounding check (ZERO 2x2 loop, ZERO 3D texture reads!).
// Returns smooth radial falloff [0, 1] so BOTH ray coarse-skip AND soft ground shadows are free of hard discs.
fn ucHeroEnvelopeActiveWithCtx(surfDelta: vec3f, n: vec3f, h: f32, distM: f32, gCtx: UcGlobalLowCtx) -> f32 {
  let vdbW = uc.cloudExtra.y * uc.vdbCellOrigin.w;
  if (vdbW <= 0.001 || distM >= 92000.0 || h < uc.shell.x - 80.0 || h > ucCloudTopAlt()) {
    return 0.0;
  }
  let targetCov = gCtx.macroA.x;
  if (targetCov <= 0.04) {
    return 0.0;
  }
  let f = ucResolveHeroFace(surfDelta, n, vec3f(0.0, 1.0, 0.0));
  if (f.domW <= 0.002) {
    return 0.0;
  }
  let invCell = uc.vdbCellFrac.w;
  let p = f.frac2 + f.delta2 * invCell;
  let cell = floor(p);
  let cid = (vec2i(f.baseId2) + vec2i(cell)) & vec2i(1023);
  let hA = ucHashCell2(cid, f.faceId);
  if (hA.w > 0.58) {
    return 0.0;
  }
  let hB = ucHashCell2(cid + vec2i(317, 613), f.faceId ^ 7u);
  let center = cell + vec2f(0.5) + (hA.xy - vec2f(0.5)) * 0.20;
  let diff = p - center;
  let halfSpan = mix(0.28, 0.395, hB.x);
  let maxR = halfSpan * 0.96;
  let d2 = dot(diff, diff);
  if (d2 >= maxR * maxR) {
    return 0.0;
  }
  let tIdx = ucHeroSelectTile(hA.w, hB.z);
  let weatherConvW = ucHeroConvectiveGate(tIdx, gCtx);
  if (weatherConvW <= 0.004) {
    return 0.0;
  }
  let heroBase = uc.shell.x + mix(-40.0, 220.0, hB.z);
  let heroTop = uc.shell.y + mix(0.24, 0.98, hB.w) * ucHeroTileHeightScale(tIdx) * (1450.0 * vdbW);
  if (h <= heroBase || h >= heroTop) {
    return 0.0;
  }
  let spawnThresh = ucHeroSpawnThresh(targetCov);
  let centerDelta2 = (center - f.frac2) / invCell;
  let cellDeck = ucSampleFaceDeckAt(centerDelta2, f.faceAxis);
  let deckGate = smoothstep(spawnThresh, spawnThresh + 0.14, cellDeck);
  if (deckGate <= 0.004) {
    return 0.0;
  }
  let radialSoft = smoothstep(maxR, maxR * 0.18, sqrt(d2));
  let surfDist = length(surfDelta);
  return radialSoft * radialSoft * deckGate * weatherConvW * f.domW * (1.0 - smoothstep(68000.0, 92000.0, surfDist));
}

fn ucHeroEnvelopeActive(surfDelta: vec3f, n: vec3f, h: f32, distM: f32) -> f32 {
  var gCtx = ucDefaultGlobalLowCtx();
  if (UC_ENABLE_GLOBAL_DRIVE && uc.globalCloud.x > 0.5 && uc.globalCloud.z > 0.5) {
    gCtx = ucFetchGlobalLowCtx(n);
  }
  return ucHeroEnvelopeActiveWithCtx(surfDelta, n, h, distM, gCtx);
}

// --- High-altitude conformal Mercator UV, Rossby flow, ISSR patch field & shadow transmittance ---

// Exact world-locked conformal Mercator UV (+East -> U, +South -> V, matching UE 5.9 +X/+Y 1:1).
fn ucHighUe59Uv(surfD: vec3f, phaseVec: vec4f) -> vec2f {
  let dE = dot(surfD, uc.localEast.xyz);
  let dS = -dot(surfD, uc.localNorth.xyz);
  let locScale = phaseVec.z * clamp(1.0 - 0.5 * uc.localNorth.w * dS, 0.72, 1.38);
  return phaseVec.xy + vec2f(dE, dS) * (locScale * phaseVec.w);
}

// Strictly divergence-free (C-infinity analytic periodic streamfunction) curved Rossby jet-stream flow.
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

// Two-octave diffeomorphic wind-flow warp for organic ISSR cloud-patch silhouettes.
fn ucHighIssrWarp(mUv: vec2f, seed: f32, amp: f32) -> vec2f {
  let off = vec2f(seed * 0.13, seed * 0.29);
  let w0 = textureSampleLevel(ucTurbulenceTex, ucRepeatLinear, mUv * 1.15 + off, 3.8).rg - vec2f(0.5);
  let w1 = textureSampleLevel(ucTurbulenceTex, ucRepeatLinear, mUv * 3.25 - off * 1.7, 3.2).rg - vec2f(0.5);
  return (w0 * 1.18 + w1 * 0.24) * amp;
}

// Monotonic mesoscale Ice Supersaturated Region (ISSR) coherent patch potential in [0, 1].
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
        let k = min(0.14, min(phi, hill) * 1.5);
        phi = select(max(phi, hill), mzSmoothMax(phi, hill, k), k > 1e-4);
      }
    }
  }
  return clamp(phi, 0.0, 1.0);
}

// Convert smooth ISSR patch potential `phi` + user coverage `cov` into an intact-patch envelope in [0, 1].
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
  let mask = smoothstep(crit, crit + edgeW, phi);
  return mix(mask, 1.0, smoothstep(0.84, 0.95, cov));
}

// High-resolution 3D-feathered perimeter dissolve strictly along the outer margin of a coherent ISSR patch.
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

// Unified coherent mid-layer synoptic ISSR patch envelope + broad synoptic frontal species weights.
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

// Fast 2x2 nearest-cell ISSR shadow envelope for low-cloud & ground sunlight coupling.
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

// C-infinity analytic planetary-scale Rossby ISSR moisture ribbon for upper-troposphere cirrus (`packMode == 8`).
fn ucHighCirrusMoisture(mUv: vec2f) -> f32 {
  let a = mUv * 6.28318530718;
  let w1 = 0.5 + 0.5 * sin(a.x * 2.0 + a.y * 2.0 + 0.5 + 0.65 * sin(a.x * 2.0 - a.y * 3.0 + 1.1));
  let w2 = 0.5 + 0.5 * cos(a.x * 3.0 - a.y * 2.0 + 2.3 + 0.50 * sin(a.y * 3.0 + 0.4));
  let w3 = 0.5 + 0.5 * sin(a.x * 1.0 - a.y * 2.0 - 1.2);
  return clamp(w1 * 0.50 + w2 * 0.32 + w3 * 0.18, 0.0, 1.0);
}

// Ultra-fast mip-4.0 overlying curved-shell sunlight transmittance aggregated across all active shells (CM + CH).
fn ucHighSunTransmittance(relPos: vec3f, hM: f32, up: vec3f, lightDir: vec3f) -> f32 {
  if (uc.highFlags.y < 0.5 || uc.highFlags.w < 0.5) {
    return 1.0;
  }
  let muL = dot(up, lightDir);
  let sunGate = smoothstep(-0.025, 0.055, muL);
  if (sunGate <= 0.002) {
    return 1.0;
  }
  let orbFade = ucHighOrbitalFade();
  if (orbFade <= 0.002) {
    return 1.0;
  }
  var totalTau = 0.0;
  for (var sh = 0u; sh < UC_SHELL_COUNT; sh++) {
    let shell = uc.shells[sh];
    if (!ucShellIsActive(shell)) {
      continue;
    }
    let hShell = shell.geom.x;
    if (hM >= hShell - 120.0) {
      continue;
    }
    let dtSun = min((hShell - hM) / max(0.16, muL), 65000.0);
    let pSh = relPos + lightDir * dtSun;
    let shUp = ucUnitUpAt(pSh);
    let shPoleW = ucPolarBlend(shUp);
    let shSurfD = ucSurfaceDelta(pSh, hShell - uc.cameraUp.w);
    let uv0 = ucShellMercUv(shSurfD, shell);
    let uv0P = ucShellPolarUv(shSurfD, shell);
    let rot45 = ucShellHasFlag(shell, UC_SHELL_FLAG_ROT45);
    let sUv = select(uv0, vec2f(uv0.x + uv0.y, uv0.y - uv0.x), rot45);
    let sUvP = select(uv0P, vec2f(uv0P.x + uv0P.y, uv0P.y - uv0P.x), rot45);
    let tex = ucShellSampleTex(shell.scale.w, sUv, sUvP, shPoleW, 4.0);
    let mUv = ucShellEffectiveMacroUv(shSurfD, shell, shPoleW);
    let isIce = ucShellHasFlag(shell, UC_SHELL_FLAG_ICE_PHASE);
    let gSh = ucShellGlobalFetch(shUp, shell.geom.y, isIce);
    let effCov = gSh.x;
    let kernel = i32(shell.geom.w + 0.5);
    let gain = shell.geom.z * shell.optics.w;

    var layerTau = 0.0;
    if (kernel == UC_SHELL_KERNEL_SYNOPTIC_MIXED) {
      let envMid = ucHighShadowPatchEnv(mUv, shell.macroMerc.zw, shell.macroCtrl.x, effCov);
      let seaT = (tex.r * tex.r) * shell.optics.x * 0.48;
      let bankT = (tex.g * tex.g) * shell.optics.y * 0.78;
      let waveT = max(0.0, (tex.b * tex.b) * shell.optics.z - 0.045) * 0.28;
      var asBaseT = 0.0;
      if (uc.globalCloud.x > 0.5 && uc.globalCloud.z > 0.5 && effCov > 0.42) {
        let hydroNorm = mix(0.28, 1.42, clamp(gSh.y, 0.0, 1.48) / 1.48);
        asBaseT = pow(smoothstep(0.42, 0.94, effCov), 1.30) * 0.62 * hydroNorm;
      }
      layerTau = (seaT + bankT + waveT + asBaseT) * envMid * gain;
    } else if (kernel == UC_SHELL_KERNEL_FEATHERED_PLUMES) {
      let synRHi = ucHighCirrusMoisture(mUv * 0.55 + vec2f(0.14, 0.29));
      let synSpan = smoothstep(0.0, 0.20, effCov) * (1.0 - smoothstep(0.84, 1.0, effCov));
      let covLoc = clamp(effCov + (synRHi - 0.50) * 0.30 * synSpan, 0.0, 1.0);
      let rG = mzRemap(tex.r, mix(0.46, 0.0, smoothstep(0.04, 0.36, covLoc)), 1.0) * smoothstep(0.01, 0.14, covLoc);
      let gG = mzRemap(tex.g, mix(0.52, 0.0, smoothstep(0.32, 0.68, covLoc)), 1.0) * smoothstep(0.28, 0.44, covLoc);
      let veilGrow = pow(smoothstep(0.34, 0.86, covLoc), 1.35);
      let spineT = (rG * rG) * shell.optics.x + (gG * gG) * shell.optics.y;
      let veilT = (tex.b * tex.b) * shell.optics.z * veilGrow + pow(smoothstep(0.78, 1.0, covLoc), 1.75) * shell.optics.z * 1.1;
      layerTau = (spineT * 0.62 + veilT * 0.42) * gain * 0.48;
    } else if (kernel == UC_SHELL_KERNEL_ICE_VEIL) {
      let env = ucHighShadowPatchEnv(mUv, shell.macroMerc.zw, shell.macroCtrl.x, effCov);
      let chVal = ucShellPickChannel(tex, shell.vertical.w);
      let cut = select(0.022, 0.0, shell.macroCtrl.y > 0.01);
      let normCh = select(chVal, clamp((chVal - shell.macroCtrl.y) * 1.25, 0.0, 1.0), shell.macroCtrl.y > 0.01);
      layerTau = max(0.0, (normCh * normCh) * shell.optics.x - cut) * env * gain * 0.45;
    } else {
      let env = ucHighShadowPatchEnv(mUv, shell.macroMerc.zw, shell.macroCtrl.x, effCov);
      let chVal = ucShellPickChannel(tex, shell.vertical.w);
      layerTau = (chVal * chVal) * shell.optics.x * env * gain;
    }

    let orbShHighW = ucGlobalOrbitalMacroWeight(length(shSurfD));
    if (orbShHighW > 0.005 && uc.globalCloud.z < 0.5) {
      let stShH = ucSampleGlobalState(shUp, 2.2);
      let satShH = smoothstep(0.05, 0.52, select(stShH.g, stShH.b, isIce));
      layerTau *= mix(1.0, satShH, orbShHighW);
    }
    totalTau += layerTau;
  }
  totalTau *= orbFade;
  let airSun = min(1.0 / sqrt(muL * muL + 0.05), 3.8);
  let rawT = clamp(exp(-totalTau * airSun * 1.18), 0.30, 1.0);
  return mix(1.0, rawT, sunGate);
}

// Ultra-light 1-tap macro low-cloud coverage helper shared by march overcast occlusion and curved-shell coupling
// (1 weather texture fetch + analytic macro wave, ZERO triplanar loop / turbulence / 3D textures).
fn ucFarDeckCoverage(qFar: vec3f, dhFar: f32, gCtx: UcGlobalLowCtx) -> f32 {
  let n = ucUnitUpAt(qFar);
  let targetCov = gCtx.macroA.x;
  let surfD = ucSurfaceDelta(qFar, dhFar);
  let effCov = clamp(targetCov * ucLowHorizonFade(surfD, targetCov), 0.0, 1.0);
  if (effCov <= 0.04) {
    return 0.0;
  }
  let an = abs(n);
  var faceAxis = 2u;
  var delta2 = surfD.xy;
  if (an.x >= an.y && an.x >= an.z) {
    faceAxis = 0u;
    delta2 = surfD.yz;
  } else if (an.y >= an.x && an.y >= an.z) {
    faceAxis = 1u;
    delta2 = surfD.zx;
  }
  let deck = ucSampleFaceDeckAt(delta2, faceAxis);
  let regime = select(i32(uc.lowRegime.x + 0.5), 0, UC_HUMILIS_ONLY);
  if (!UC_HUMILIS_ONLY && (UC_DRIVEN_DECK || regime >= 3)) {
    let closedCov = mix(0.62, 1.0, deck);
    if (effCov >= 0.96) {
      return closedCov;
    }
    // Defer ucLowMacroPotential (weather texture fetch + lattice) until strictly needed (effCov < 0.96).
    let macroPot = ucLowMacroPotential(surfD, n, gCtx.macroA.y, gCtx.macroA.w).x;
    let cNorm = clamp(effCov / 0.96, 0.0, 1.0);
    let cCurve = mix(cNorm, sqrt(cNorm), 0.16);
    let critLo = select(select(0.76, 0.78, regime == 4), 0.84, regime == 5);
    let crit = mix(critLo, -0.06, cCurve);
    let rampW = select(select(0.28, 0.42, regime == 4), 0.24, regime == 5);
    let ruffleSpan = select(select(0.30, 0.40, regime == 4), 0.20, regime == 5);
    let rawFar = smoothstep(crit, crit + rampW, macroPot + (deck - 0.45) * ruffleSpan);
    return mix(rawFar, closedCov, smoothstep(0.84, 0.96, effCov));
  }
  let macroPot = ucLowMacroPotential(surfD, n, gCtx.macroA.y, gCtx.macroA.w).x;
  let clustered = clamp(deck + (macroPot - 0.50) * 0.30, 0.0, 1.0);
  let convCurve = mix(effCov, sqrt(effCov), 0.24);
  let thresh = 1.0 - mix(0.0, 0.94, convCurve);
  return mzRemap(mix(clustered, 1.0, 0.44), thresh, thresh + 0.44);
}

// Ultra-lean single-layer transmittance through upper ice shell `uc.shells[1]` (CH -> CM coupling).
// Avoids inlining the multi-shell kernel loop + 2x2 Voronoi shadow field into composite fragment registers (1 texture tap).
fn ucUpperIceShellTransmittance(relPos: vec3f, hM: f32, up: vec3f, lightDir: vec3f) -> f32 {
  let shell = uc.shells[1];
  if (!ucShellIsActive(shell)) {
    return 1.0;
  }
  let hShell = shell.geom.x;
  let muL = dot(up, lightDir);
  let sunGate = smoothstep(-0.025, 0.055, muL);
  if (hM >= hShell - 120.0 || sunGate <= 0.002) {
    return 1.0;
  }
  let dtSun = min((hShell - hM) / max(0.16, muL), 65000.0);
  let pSh = relPos + lightDir * dtSun;
  let shUp = ucUnitUpAt(pSh);
  let shPoleW = ucPolarBlend(shUp);
  let shSurfD = ucSurfaceDelta(pSh, hShell - uc.cameraUp.w);
  let uv0 = ucShellMercUv(shSurfD, shell);
  let uv0P = ucShellPolarUv(shSurfD, shell);
  let rot45 = ucShellHasFlag(shell, UC_SHELL_FLAG_ROT45);
  let tex = ucShellSampleTex(
    shell.scale.w,
    select(uv0, vec2f(uv0.x + uv0.y, uv0.y - uv0.x), rot45),
    select(uv0P, vec2f(uv0P.x + uv0P.y, uv0P.y - uv0P.x), rot45),
    shPoleW,
    4.2
  );
  let chVal = ucShellPickChannel(tex, shell.vertical.w);
  let effCov = ucShellTargetCoverage(shUp, shell.geom.y, true);
  let tau = (chVal * chVal) * shell.optics.x * shell.geom.z * shell.optics.w * effCov * 0.46;
  let airSun = min(1.0 / sqrt(muL * muL + 0.05), 3.8);
  return mix(1.0, clamp(exp(-tau * airSun * 1.18), 0.34, 1.0), sunGate * ucHighOrbitalFade());
}

// Lean spherical-limb grazing transmittance through the distant low-cloud shell (CL -> CM/CH twilight shadow).
// Single face-projected weather fetch (no macro harmonic table inline), strictly skipped whenever muL >= -0.006.
fn ucLowLimbSunTransmittance(relPos: vec3f, hAltM: f32, muL: f32, lDir: vec3f) -> f32 {
  let targetCov = select(uc.cloudShape.x, uc.cloudExtra.z, uc.cloudExtra.z >= 0.0);
  if (uc.highFlags.x < 0.5 || muL >= -0.006 || targetCov <= 0.05 || hAltM <= uc.shell.y + 150.0) {
    return 1.0;
  }
  let rBot = uc.planet.x;
  let rCloud = rBot + hAltM;
  let bPerp2 = rCloud * rCloud * max(0.0, 1.0 - muL * muL);
  let rLowTop = rBot + uc.shell.y;
  if (bPerp2 >= rLowTop * rLowTop) {
    return 1.0;
  }
  let rLowMid = rBot + mix(uc.shell.x, uc.shell.y, 0.62);
  let hitR2 = max(bPerp2, rLowMid * rLowMid);
  let dLow = min(max(0.0, -rCloud * muL - sqrt(max(0.0, hitR2 - bPerp2))), 260000.0);
  let qLow = relPos + lDir * dLow;
  let n = ucUnitUpAt(qLow);
  let surfD = ucSurfaceDelta(qLow, ucHeightDelta(qLow));
  let an = abs(n);
  let useX = an.x >= an.y && an.x >= an.z;
  let useY = !useX && an.y >= an.z;
  let faceAxis = select(select(2u, 1u, useY), 0u, useX);
  let delta2 = select(select(surfD.xy, surfD.zx, useY), surfD.yz, useX);
  let covLow = clamp(ucSampleFaceDeckAt(delta2, faceAxis) * targetCov * 1.45, 0.0, 1.0);
  let penDepth = smoothstep(0.0, 900.0, rLowTop - sqrt(bPerp2));
  let occ = smoothstep(0.18, 0.84, covLow) * penDepth * smoothstep(-0.006, -0.022, muL);
  return mix(1.0, 0.42, occ);
}
