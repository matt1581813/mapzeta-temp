// Independent Global Planet Dual-Altitude Orbital Cloud Shell Renderer.
// Renders both the lower boundary-layer liquid deck (~2 km) and upper mid/high ice deck (~5.4..9.4 km)
// from the single authoritative global weather state (`unifiedCloudGlobalWeather.wgsl`), supporting
// seamless orbital-to-ground dives, GFS/HRRR regional nests, and spherical synoptic cyclones/typhoons.
// Requires: scatteringUtils.wgsl, unifiedCloudCommon.wgsl, unifiedCloudAtmoLut.wgsl,
//           unifiedCloudGlobalWeather.wgsl, unifiedCloudWeather.wgsl.

// Constant-frequency isotropic spherical triplanar mesoscale detail (zero extra bindings, zero face seams).
// IMPORTANT: `constTileM` MUST stay spatially constant; passing per-pixel fields (convIndex / iceFrac) into UV scale
// amplifies phase gradients by planetRadius / tileM (~70x) and creates concentric frequency-modulation fingerprint bands.
fn ucGlobalSamplePlaneDetail(uv: vec2f, dLod: f32, fineW: f32, subW: f32) -> f32 {
  let rg0 = ucSampleWeather(uv, dLod).rg;
  var det = rg0.x * 0.62 + rg0.y * 0.38;
  if (fineW > 0.01) {
    let uv1 = mzRotate2(uv, vec2f(0.7986355, 0.6018150)) * 2.37 + vec2f(0.41, 0.23);
    let rg1 = ucSampleWeather(uv1, min(6.4, dLod + 0.85)).rg;
    det = mix(det, rg1.x * 0.58 + rg1.y * 0.42, fineW);
  }
  if (subW > 0.01) {
    // Sub-kilometre cumulus granulation octave (~30 km period -> ~60 m/texel) bridging 160 -> 35 km
    // so magnified 2.5 km NWP texels gain crisp cumulus billow texture before 3D volumetric hand-off.
    let uv2 = mzRotate2(uv, vec2f(-0.5446390, 0.8386706)) * 4.85 + vec2f(0.73, 0.19);
    let subLod = clamp(dLod + 0.35, 0.20, 5.2);
    let rg2 = ucSampleWeather(uv2, subLod).rg;
    det = mix(det, rg2.x * 0.56 + rg2.y * 0.44, subW);
  }
  return det;
}

// Seamless triplanar orbital version of ucSharedGeoMeso (kept strictly inside Composite so ucMarch avoids
// 3-axis inline VGPR/code expansion while staying bit-identical to ucSharedGeoMesoFast on 85%+ of the globe).
fn ucSharedGeoMeso(up: vec3f, footM: f32, viewMu: f32, tileM: f32) -> vec2f {
  let rotCos = cos(uc.globalCloud.w);
  let rotSin = sin(uc.globalCloud.w);
  let uRot = vec3f(up.x * rotCos - up.y * rotSin, up.x * rotSin + up.y * rotCos, up.z);
  let tileScale = uc.planet.x / tileM;
  let angleBias = 0.55 + (1.0 - viewMu) * 1.05;
  let dLod = clamp(log2(max(1.0, (footM * 512.0) / tileM)) + angleBias, 0.35, 6.4);
  let fineW = (1.0 - smoothstep(1400.0, 12000.0, footM)) * 0.34;
  let dW = max(abs(uRot) - vec3f(0.54), vec3f(0.0));
  let dW2 = dW * dW;
  let wRaw = dW2 * dW2;
  let w = wRaw / max(1e-5, wRaw.x + wRaw.y + wRaw.z);
  var acc = 0.0;
  var wTot = 0.0;
  if (w.x > 0.08) {
    acc += w.x * ucSharedMesoSamplePlane(uRot.yz * tileScale, dLod, fineW);
    wTot += w.x;
  }
  if (w.y > 0.08) {
    acc += w.y * ucSharedMesoSamplePlane(uRot.zx * tileScale + vec2f(0.31, 0.57), dLod, fineW);
    wTot += w.y;
  }
  if (w.z > 0.08) {
    acc += w.z * ucSharedMesoSamplePlane(uRot.xy * tileScale + vec2f(0.67, 0.19), dLod, fineW);
    wTot += w.z;
  }
  acc /= max(1e-5, wTot);
  let signedVal = clamp((acc - UC_SHARED_MESO_MEAN) * UC_SHARED_MESO_INV_SPAN, -1.0, 1.0);
  return vec2f(acc, signedVal);
}

fn ucGlobalMesoDetail(up: vec3f, foot: f32, viewMu: f32, constTileM: f32) -> f32 {
  let rotCos = cos(uc.globalCloud.w);
  let rotSin = sin(uc.globalCloud.w);
  let uRot = vec3f(up.x * rotCos - up.y * rotSin, up.x * rotSin + up.y * rotCos, up.z);
  let tileScale = uc.planet.x / constTileM;
  let angleBias = 0.65 + (1.0 - viewMu) * 1.15;
  let dLod = clamp(log2(max(1.0, (foot * 512.0) / constTileM)) + angleBias, 0.25, 6.4);
  let fineW = (1.0 - smoothstep(1200.0, 11000.0, foot)) * 0.34;
  let subW = (1.0 - smoothstep(90.0, 2200.0, foot)) * smoothstep(0.14, 0.42, viewMu) * 0.44;
  let dW = max(abs(uRot) - vec3f(0.32), vec3f(0.0));
  let dW2 = dW * dW;
  let wRaw = dW2 * dW2;
  let wSum = max(1e-5, wRaw.x + wRaw.y + wRaw.z);
  let w = wRaw / wSum;
  var acc = 0.0;
  if (w.x > 0.01) {
    acc += w.x * ucGlobalSamplePlaneDetail(uRot.yz * tileScale, dLod, fineW, subW);
  }
  if (w.y > 0.01) {
    acc += w.y * ucGlobalSamplePlaneDetail(uRot.zx * tileScale + vec2f(0.31, 0.57), dLod, fineW, subW);
  }
  if (w.z > 0.01) {
    acc += w.z * ucGlobalSamplePlaneDetail(uRot.xy * tileScale + vec2f(0.67, 0.19), dLod, fineW, subW);
  }
  return acc;
}

struct UcGlobalWarpEq {
  up: vec3f,
  eq: UcGlobalEqCoord,
  regW: f32,
};

// Lightweight sub-texel tangential domain warp returning both warped unit normal and precomputed equirect+region coords
// so unwarped paths (< 55 km handoff, far orbit, grazing angles) compute atan2/asin/region weight ONLY ONCE!
fn ucGlobalWarpAndEq(up: vec3f, foot: f32, viewMu: f32, ampM: f32) -> UcGlobalWarpEq {
  let hasHydro = ucHasGlobalHydro();
  let baseEq = ucGlobalEqCoord(up);
  // Continuous regional weight [0..1] eliminates discrete pop-in boundaries when mounting/fading regional HRRR nests.
  let regW = clamp(baseEq.reg.z, 0.0, 1.0);
  let texW = f32(textureDimensions(ucGlobalCloudTex, 0).x);
  let coarseGlobalNwp = hasHydro && texW > 2.5 && texW <= 2048.0;
  let coarseW = select(0.0, 1.0 - regW, coarseGlobalNwp);
  let handoffZeroWarp = smoothstep(55000.0, 145000.0, max(0.0, uc.cameraUp.w));
  let regAtten = mix(1.0, 0.20, regW);
  let footMax = mix(22000.0, 56000.0, coarseW);
  let gate = (1.0 - smoothstep(1600.0, footMax, foot)) * smoothstep(0.10, 0.34, viewMu) * handoffZeroWarp * regAtten * (1.0 - smoothstep(180000.0, 360000.0, max(0.0, uc.cameraUp.w)));
  if (gate <= 0.01) {
    return UcGlobalWarpEq(up, baseEq, regW);
  }
  let rotCos = cos(uc.globalCloud.w);
  let rotSin = sin(uc.globalCloud.w);
  let uRot = vec3f(up.x * rotCos - up.y * rotSin, up.x * rotSin + up.y * rotCos, up.z);
  let dT = max(abs(uRot) - vec3f(0.32), vec3f(0.0));
  let dT2 = dT * dT;
  let wRaw = dT2 * dT2;
  let wTri = wRaw / max(1e-5, wRaw.x + wRaw.y + wRaw.z);
  var wRg = vec2f(0.0);
  var wTriSum = 0.0;
  if (wTri.x > 0.08) {
    wRg += wTri.x * ucSampleWeather(uRot.yz * 18.0, 2.2).rg;
    wTriSum += wTri.x;
  }
  if (wTri.y > 0.08) {
    wRg += wTri.y * ucSampleWeather(uRot.zx * 18.0 + vec2f(0.39, 0.21), 2.2).rg;
    wTriSum += wTri.y;
  }
  if (wTri.z > 0.08) {
    wRg += wTri.z * ucSampleWeather(uRot.xy * 18.0 + vec2f(0.17, 0.43), 2.2).rg;
    wTriSum += wTri.z;
  }
  wRg /= max(1e-5, wTriSum);
  // Subtract measured per-channel means of local_weather.png (R=0.2783, G=0.1599) so global warp is zero-mean.
  wRg -= vec2f(0.2783, 0.1599);
  let refA = select(vec3f(0.0, 0.0, 1.0), vec3f(1.0, 0.0, 0.0), abs(up.z) > 0.92);
  let t1 = normalize(cross(refA, up));
  let t2 = cross(up, t1);
  var offset = t1 * wRg.x + t2 * wRg.y;
  let handoffAlign = smoothstep(32000.0, 125000.0, max(0.0, uc.cameraUp.w));
  let highOrbCalm = 1.0 - smoothstep(650000.0, 1800000.0, max(0.0, uc.cameraUp.w)) * 0.72;
  var effAmp = ampM * mix(1.0, mix(0.65, 1.35 * highOrbCalm, handoffAlign), coarseW);
  if (hasHydro && !ucHasSynopticCyclone() && abs(up.z) < 0.96) {
    let hydro = ucSampleGlobalHydro(up, 1.0);
    let east = normalize(vec3f(-up.y, up.x, 0.0));
    let north = cross(up, east);
    let wind = east * (hydro.b * 2.0 - 1.0) + north * (hydro.a * 2.0 - 1.0);
    let spd = length(wind);
    if (spd > 0.04) {
      let speedW = smoothstep(0.04, 0.42, spd);
      let wAxis = wind / spd;
      let wPerp = cross(up, wAxis);
      offset = wAxis * (dot(offset, wAxis) * mix(1.0, 1.85, speedW)) +
        wPerp * (dot(offset, wPerp) * mix(1.0, 0.60, speedW));
      effAmp *= mix(1.0, 1.25, speedW);
    }
  }
  let ang = (effAmp * gate) / uc.planet.x;
  let warpedUp = normalize(up + offset * (ang * 2.0));
  return UcGlobalWarpEq(warpedUp, ucGlobalEqCoord(warpedUp), regW);
}

// Altitude-aware orbital shell lighting shared by the 2.0 km liquid deck and 8.6 km mid/high ice deck so terminator
// glow naturally lags upward (low decks enter cool slate dusk while upper cirrus shields stay warm rose-gold).
fn ucShadeGlobalShellLayer(
  up: vec3f,
  viewMu: f32,
  hKm: f32,
  camH: f32,
  albedo: vec3f,
  alpha: f32,
  reliefSh: f32,
  upperCastT: f32,
  isUpperIce: bool,
  skyL: vec3f
) -> vec3f {
  let rBotKm = max(1.0, uc.planet.x * 0.001);
  let dipMu = -sqrt(max(0.0, (2.0 * hKm) / rBotKm));
  var cloudL = vec3f(0.0);
  if (uc.sunDirLux.w > 0.0) {
    let muS = dot(up, uc.sunDirLux.xyz);
    let muAboveHoriz = muS - dipMu;
    let sunVis = smoothstep(-0.014, 0.088, muAboveHoriz);
    let lowSunBal = mix(0.45, 1.0, smoothstep(-0.015, 0.075, muS));
    let tSun = ucSampleTransmittance(hKm, max(muS, dipMu + 0.002));
    let skyIrr = ucSampleSkyIrradiance(hKm, muS);
    let twiCenter = select(0.016, 0.004, isUpperIce);
    let twiWidth = select(0.044, 0.052, isUpperIce);
    let twiBand = exp(-pow((muAboveHoriz - twiCenter) / twiWidth, 2.0)) * smoothstep(-0.042, 0.004, muAboveHoriz);
    let twiTint = select(vec3f(0.014, 0.0048, 0.0020), vec3f(0.020, 0.0064, 0.0026), isUpperIce);
    let directGain = select(1.30, 1.38, isUpperIce);
    let ambientShadow = mix(0.76, 1.0, upperCastT);
    let skyTwScale = mix(0.46, 1.0, smoothstep(-0.04, 0.14, muS));
    let coolDuskFill = select(vec3f(0.0006, 0.0009, 0.0017), vec3f(0.0004, 0.0007, 0.0013), isUpperIce) *
      smoothstep(-0.095, -0.015, muAboveHoriz) * (1.0 - sunVis);
    let sunTerm = tSun * max(0.0, muAboveHoriz) * sunVis * lowSunBal * reliefSh * upperCastT * directGain +
      skyIrr * (select(0.92, 0.98, isUpperIce) * ambientShadow * skyTwScale) +
      twiTint * twiBand * mix(0.45, 1.0, upperCastT) +
      coolDuskFill;
    cloudL += (albedo * UC_INV_PI) * sunTerm * uc.sunColor.rgb * uc.sunDirLux.w;
  }
  if (uc.moonDirLux.w > 0.0) {
    let muM = dot(up, uc.moonDirLux.xyz);
    let moonTerm = ucSampleTransmittance(hKm, muM) * max(0.0, muM - dipMu) * upperCastT +
      ucSampleSkyIrradiance(hKm, muM) * 0.85;
    cloudL += (vec3f(0.68, 0.75, 0.88) * UC_INV_PI) * moonTerm * uc.moonColor.rgb * uc.moonDirLux.w;
  }
  let atmSpanM = uc.planet.y - uc.planet.x;
  let tShellTop = ucSampleTransmittance(hKm, viewMu);
  var tView = tShellTop;
  if (camH < atmSpanM) {
    tView = min(vec3f(1.0), tShellTop / max(vec3f(0.08), ucSampleTransmittance(camH * 0.001, viewMu)));
  }
  let upperAirFrac = mix(select(0.84, 0.64, isUpperIce), select(0.36, 0.24, isUpperIce), smoothstep(0.04, 0.56, viewMu));
  let limbHazeFloor = select(0.11, 0.06, isUpperIce) * smoothstep(0.92, 0.22, viewMu);
  let aboveInScat = skyL * upperAirFrac * clamp((1.0 - mzLuma(tView)) * select(1.92, 1.48, isUpperIce) + limbHazeFloor, 0.0, 0.88);
  return max(vec3f(0.0), (cloudL * tView + aboveInScat) * alpha);
}

// Per-layer native (un-weighted) orbital cloud shells + horizon far-extension weights for strict same-medium handoff.
struct UcGlobalPlanetLayers {
  lowRgb: vec3f,
  lowA: f32,
  lowFarW: f32,
  highRgb: vec3f,
  highA: f32,
  highFarW: f32,
};

fn ucEmptyGlobalPlanetLayers() -> UcGlobalPlanetLayers {
  return UcGlobalPlanetLayers(vec3f(0.0), 0.0, 0.0, vec3f(0.0), 0.0, 0.0);
}

// Dual-altitude stratified orbital cloud shells backed by the authoritative global weather system.
fn ucEvalGlobalPlanetCloud(
  dir: vec3f,
  hitsGround: bool,
  groundT: f32,
  skyL: vec3f,
  lowEnabled: bool,
  highEnabled: bool,
  needLowOrb: bool,
  needHighOrb: bool
) -> UcGlobalPlanetLayers {
  let camH = max(0.0, uc.cameraUp.w);
  if (
    uc.groundAlbedo.w < 0.5 ||
    uc.globalCloud.x < 0.5 ||
    uc.globalCloud.y <= 0.01 ||
    (!lowEnabled && !highEnabled) ||
    (!needLowOrb && !needHighOrb) ||
    camH < 14000.0
  ) {
    return ucEmptyGlobalPlanetLayers();
  }
  let lowCov = select(0.0, clamp(select(uc.cloudShape.x, uc.cloudExtra.z, uc.cloudExtra.z >= 0.0), 0.0, 1.0), lowEnabled && needLowOrb);
  var midCovUser = 0.0;
  var highCovUser = 0.0;
  var shellDen = 0.0;
  if (highEnabled && needHighOrb) {
    let sMid = uc.shells[0];
    if (ucShellIsActive(sMid)) {
      midCovUser = clamp(sMid.geom.y, 0.0, 1.0);
      shellDen = max(shellDen, sMid.geom.z);
    }
    let sHi = uc.shells[1];
    if (ucShellIsActive(sHi)) {
      highCovUser = clamp(sHi.geom.y, 0.0, 1.0);
      shellDen = max(shellDen, sHi.geom.z);
    }
  }
  let upperCovUser = max(midCovUser, highCovUser);
  if (lowCov <= 0.002 && upperCovUser <= 0.002) {
    return ucEmptyGlobalPlanetLayers();
  }
  let distGateL = smoothstep(14000.0, 28000.0, camH);
  let distGateH = smoothstep(16000.0, 32000.0, camH);
  let hasSun = uc.sunDirLux.w > 0.0;
  let sDir = uc.sunDirLux.xyz;
  let isLowOrb = uc.phase.z > 2.5 && uc.marchA.x < 56.0;

  var lowRgb = vec3f(0.0);
  var lowA = 0.0;
  var lowFarW = 0.0;
  var highRgb = vec3f(0.0);
  var highA = 0.0;
  var highFarW = 0.0;

  // 1) Lower boundary-layer liquid deck (representative visible altitude aligned with 3D shell.x..shell.y)
  let hNomLowM = mix(uc.shell.x, uc.shell.y, 0.56);
  let hHighNominalM = 8600.0;
  if (lowCov > 0.002) {
    let rootsInit = ucSphereRoots(dir, hNomLowM);
    var hitL = select(rootsInit.y, rootsInit.x, camH > hNomLowM && rootsInit.x > 0.0);
    if (hitL > 0.0 && (!hitsGround || hitL < groundT)) {
      lowFarW = smoothstep(105000.0, 185000.0, hitL) * distGateL;
      let lowVolAltW = ucLowOrbitalFade();
      if (lowVolAltW < 0.998 || lowFarW > 0.002) {
        var hLowM = hNomLowM;
        var pL = dir * hitL;
        var upL = ucUnitUpAt(pL);
        var viewMuL = abs(dot(upL, dir));
        var footL = (hitL * uc.mapScale.w) / max(0.18, viewMuL);
        var gLodL = ucGlobalSatelliteLod(footL * 0.88);
        var rSatLodL = ucGlobalRegionSatLod(footL * 0.88);
        var warpL = ucGlobalWarpAndEq(upL, footL, viewMuL, 6200.0);
        var upLW = warpL.up;
        var eqLW = warpL.eq;
        var pairL = ucSampleGlobalRawPairAtCoordMinLod(eqLW, gLodL, rSatLodL);
        var hydroL = pairL.hydro;
        var hwL = pairL.hydroWeight;
        var hasHydroL = hwL > 0.001;
        var stL = pairL.state;
        if (hasHydroL) {
          stL = mix(pairL.state, ucApplyGlobalHydroArea(pairL.state, hydroL), hwL);
        }
        if (camH < 180000.0 && viewMuL < 0.96) {
          let initCovL = ucGlobalMapLayerCov(stL.r, lowCov);
          let hRepM = ucLowColumnVisibleHeightM(initCovL, stL.a, hydroL.g);
          if (abs(hRepM - hNomLowM) > 65.0) {
            let rootsRep = ucSphereRoots(dir, hRepM);
            let hitRep = select(rootsRep.y, rootsRep.x, camH > hRepM && rootsRep.x > 0.0);
            if (hitRep > 0.0 && (!hitsGround || hitRep < groundT)) {
              hLowM = hRepM;
              hitL = hitRep;
              lowFarW = smoothstep(105000.0, 185000.0, hitL) * distGateL;
              pL = dir * hitL;
              upL = ucUnitUpAt(pL);
              viewMuL = abs(dot(upL, dir));
              footL = (hitL * uc.mapScale.w) / max(0.18, viewMuL);
              gLodL = ucGlobalSatelliteLod(footL * 0.88);
              rSatLodL = ucGlobalRegionSatLod(footL * 0.88);
              warpL = ucGlobalWarpAndEq(upL, footL, viewMuL, 6200.0);
              upLW = warpL.up;
              eqLW = warpL.eq;
              pairL = ucSampleGlobalRawPairAtCoordMinLod(eqLW, gLodL, rSatLodL);
              hydroL = pairL.hydro;
              hwL = pairL.hydroWeight;
              hasHydroL = hwL > 0.001;
              stL = pairL.state;
              if (hasHydroL) {
                stL = mix(pairL.state, ucApplyGlobalHydroArea(pairL.state, hydroL), hwL);
              }
            }
          }
        }
        let clRaw = stL.r;
        let clCov = ucGlobalMapLayerCov(clRaw, lowCov);
        if (clCov > 0.015) {
          let hydroOptL = select(vec3f(1.0), mix(vec3f(1.0), ucGlobalHydroOpticalScale(hydroL, stL.a), hwL), hasHydroL);
          let convL = stL.a;
          let regWL = warpL.regW;
          let coarseHydroL = select(0.0, 1.0 - regWL, hasHydroL);
          let detFootMaxL = mix(38000.0, 72000.0, coarseHydroL);
          let detGateL = (1.0 - smoothstep(2200.0, detFootMaxL, footL)) * smoothstep(0.12, 0.40, viewMuL);
          let nearOrbNwp = coarseHydroL * (1.0 - smoothstep(90000.0, 320000.0, camH));
          let nearSubKmL = (1.0 - smoothstep(180.0, 2200.0, footL)) * smoothstep(0.14, 0.42, viewMuL);
          let detWL = detGateL * mix(0.32, 0.46, convL) * mix(mix(1.0, 1.32, nearSubKmL), mix(1.28, 1.56, nearOrbNwp), coarseHydroL);

          var detCellL = UC_SHARED_MESO_MEAN;
          var geoMesoSigned = 0.0;
          var detLC = 0.5;
          let runMesoL = (detWL > 0.005 || camH < 220000.0) && clRaw > 0.015;
          if (runMesoL) {
            let sharedMeso = ucSharedGeoMeso(upL, footL, viewMuL, UC_SHARED_MESO_TILE_L);
            detCellL = sharedMeso.x;
            geoMesoSigned = sharedMeso.y;
            detLC = geoMesoSigned * 0.5 + 0.5;
          }
          let denL = clamp(uc.cloudShape.y, 0.25, 1.8);
          let airL = min(1.0 / sqrt(viewMuL * viewMuL + 0.095), 2.65);
          let lowMoist = hydroL.g + hydroL.r * 0.55;
          let closedDryW = nearOrbNwp * smoothstep(0.68, 0.92, clRaw) * smoothstep(0.048, 0.088, lowMoist) * (1.0 - smoothstep(0.18, 0.34, lowMoist));
          let effOptL = mix(hydroOptL.x, max(hydroOptL.x, 0.82), closedDryW);

          let resolveW = smoothstep(280000.0, 58000.0, camH) * smoothstep(0.10, 0.36, viewMuL);
          let resolvedFracL = ucSharedColumnSheetCov(clCov, geoMesoSigned);
          let edgeSymL = 4.0 * clCov * (1.0 - clCov);
          let farFracL = clamp(clCov + geoMesoSigned * (0.16 * detGateL * edgeSymL), 0.0, 1.0);
          let effFracL = mix(farFracL, resolvedFracL, resolveW);
          let tauCloudL = mix(2.45, 3.65, convL) * denL * airL * effOptL * mix(0.62, 1.0, smoothstep(0.06, 0.72, clCov));
          let cloudOpacL = 1.0 - exp(-tauCloudL);
          let alphaL = clamp(effFracL * cloudOpacL * smoothstep(0.015, 0.075, clCov), 0.0, 1.0);
          if (alphaL > 0.001) {
            if (runMesoL && nearSubKmL > 0.01) {
              let subRaw = ucGlobalMesoDetail(upL, footL, viewMuL, UC_SHARED_MESO_TILE_L);
              let subSigned = clamp((subRaw - UC_SHARED_MESO_MEAN) * UC_SHARED_MESO_INV_SPAN, -1.0, 1.0);
              detLC = clamp(mix(geoMesoSigned, subSigned, nearSubKmL * 0.42) * 0.5 + 0.5, 0.0, 1.0);
              detCellL = mix(detCellL, subRaw, nearSubKmL * 0.35);
            }
            var reliefL = 1.0;
            var upperCastT = 1.0;
            if (hasSun) {
              let muSL = dot(upL, sDir);
              let tanSunL = sDir - upL * muSL;
              let tanLenL = length(tanSunL);
              if (muSL > -0.06 && tanLenL > 1e-4) {
                let sunHoriz = tanSunL / tanLenL;
                let relLodL = max(gLodL + 1.0, 1.2);
                let rRelLodL = rSatLodL + 0.8;
                let stepAng = clamp(footL * 3.8, mix(13000.0, 3200.0, regWL), 42000.0) / uc.planet.x;
                let shUpL = normalize(upLW + sunHoriz * stepAng);
                var hNbr: f32;
                if (camH > 220000.0 && regWL < 0.01) {
                  let stShFast = ucSampleGlobalState(shUpL, relLodL);
                  hNbr = stShFast.r * mix(0.75, 1.25, stShFast.a) + stShFast.a * 0.18;
                } else {
                  let pairShL = ucSampleGlobalRawPairAtCoordMinLod(ucGlobalEqCoord(shUpL), relLodL, rRelLodL);
                  var stSh = pairShL.state;
                  if (pairShL.hydroWeight > 0.001) {
                    stSh = mix(pairShL.state, ucApplyGlobalHydroArea(pairShL.state, pairShL.hydro), pairShL.hydroWeight);
                  }
                  hNbr = stSh.r * mix(mix(0.75, 1.25, stSh.a), mix(0.22, 1.48, pairShL.hydro.g + pairShL.hydro.r * 0.45), pairShL.hydroWeight) + stSh.a * 0.18;
                }
                let hCur = stL.r * mix(mix(0.75, 1.25, stL.a), mix(0.22, 1.48, hydroL.g + hydroL.r * 0.45), hwL) + stL.a * 0.18;
                let rGain = mix(2.35, 0.92, smoothstep(0.05, 0.58, max(0.0, muSL)));
                let slopeH = hNbr - hCur;
                reliefL = clamp(1.0 - max(0.0, slopeH) * rGain + max(0.0, -slopeH) * (rGain * 0.28), 0.42, 1.12);
                if (!isLowOrb && detWL > 0.02 && camH < 220000.0) {
                  let mesoMinStep = mix(8500.0, 550.0, nearSubKmL);
                  let mesoStepAng = clamp(max(footL * 3.2, mesoMinStep), 550.0, 16000.0) / uc.planet.x;
                  let detLSun = ucSharedGeoMeso(normalize(upL + sunHoriz * mesoStepAng), footL, viewMuL, UC_SHARED_MESO_TILE_L).x;
                  let slopeL = (detLSun - detCellL) * mix(1.45, 2.25, nearSubKmL);
                  let topReliefGain = mix(1.05, 0.56, smoothstep(0.05, 0.60, max(0.0, muSL))) * mix(1.0, 1.38, nearSubKmL);
                  reliefL *= clamp(1.0 - slopeL * detWL * topReliefGain, mix(0.80, 0.68, nearSubKmL), mix(1.14, 1.16, nearSubKmL));
                }
                if (upperCovUser > 0.005 && muSL > -0.015 && camH < 1500000.0) {
                  let dCast = min((hHighNominalM - hLowM) / max(0.085, muSL), 96000.0);
                  let eqCast = ucGlobalEqCoord(ucUnitUpAt(pL + sDir * dCast));
                  let pairCast = ucSampleGlobalRawPairAtCoord(eqCast, max(gLodL, 0.8));
                  var stCast = pairCast.state;
                  var castOpt = vec3f(1.0);
                  if (pairCast.hydroWeight > 0.001) {
                    stCast = mix(pairCast.state, ucApplyGlobalHydroArea(pairCast.state, pairCast.hydro), pairCast.hydroWeight);
                    castOpt = mix(vec3f(1.0), ucGlobalHydroOpticalScale(pairCast.hydro, stCast.a), pairCast.hydroWeight);
                  }
                  let castCovM = ucGlobalMapLayerCov(stCast.g, midCovUser);
                  let castCovH = ucGlobalMapLayerCov(stCast.b, highCovUser);
                  let tauCast = (castCovM * 1.42 * castOpt.y + castCovH * 0.96 * castOpt.z) * clamp(shellDen, 0.4, 1.6);
                  upperCastT = mix(0.28, 1.0, exp(-tauCast * 1.18));
                }
              }
            }
            var lowBaseTint = mix(vec3f(0.84, 0.86, 0.90), vec3f(0.95, 0.96, 0.98), convL);
            if (hasHydroL) {
              let stratRain = smoothstep(0.08, 0.42, hydroL.r) * (1.0 - smoothstep(0.55, 0.90, convL) * 0.72);
              let convTower = smoothstep(0.44, 0.86, hydroL.g) * smoothstep(0.22, 0.68, hydroL.r);
              lowBaseTint = mix(lowBaseTint, vec3f(0.78, 0.82, 0.89), stratRain * 0.52);
              lowBaseTint = mix(lowBaseTint, vec3f(0.99, 1.00, 1.02), convTower * 0.42);
            }
            let topCrestL = mix(1.0, mix(mix(0.92, 0.86, nearSubKmL), mix(1.05, 1.08, nearSubKmL), detLC), detGateL * smoothstep(0.22, 0.78, clCov));
            let albedoL = lowBaseTint * mix(0.82, 1.0, smoothstep(0.12, 0.76, clCov)) * topCrestL;
            lowRgb = ucShadeGlobalShellLayer(upL, viewMuL, hLowM * 0.001, camH, albedoL, alphaL, reliefL, upperCastT, false, skyL);
            lowA = alphaL;
          }
        }
      }
    }
  }

  // 2) Upper stratified mid/high ice deck (effective representative altitude 5.4..9.4 km + zero-mean mesoscale detail)
  if (upperCovUser > 0.002) {
    let rootsH = ucSphereRoots(dir, hHighNominalM);
    var hitH = select(rootsH.y, rootsH.x, camH > hHighNominalM && rootsH.x > 0.0);
    if (hitH > 0.0 && (!hitsGround || hitH < groundT)) {
      highFarW = smoothstep(112000.0, 215000.0, hitH) * distGateH;
      let highVolAltW = ucHighOrbitalFade();
      if (highVolAltW < 0.998 || highFarW > 0.002) {
        var pH = dir * hitH;
        var upH = ucUnitUpAt(pH);
        var viewMuH = abs(dot(upH, dir));
        var footH = (hitH * uc.mapScale.w) / max(0.18, viewMuH);
        var gLodH = ucGlobalSatelliteLod(footH * 0.88);
        var rSatLodH = ucGlobalRegionSatLod(footH * 0.88);
        var warpH = ucGlobalWarpAndEq(upH, footH, viewMuH, 7000.0);
        var upHW = warpH.up;
        var eqHW = warpH.eq;
        var pairH = ucSampleGlobalRawPairAtCoordMinLod(eqHW, gLodH, rSatLodH);
        var hwH = pairH.hydroWeight;
        var hasHydroH = hwH > 0.001;
        var stH = pairH.state;
        if (hasHydroH) {
          stH = mix(pairH.state, ucApplyGlobalHydroArea(pairH.state, pairH.hydro), hwH);
        }
        var cmIn = select(0.0, stH.g, midCovUser > 0.002);
        var chIn = select(0.0, stH.b, highCovUser > 0.002);
        if (cmIn > 0.012 || chIn > 0.012) {
          var iceFrac = chIn / max(1e-4, cmIn + chIn);
          var hEffM = mix(5400.0, 9400.0, iceFrac);
          if (camH < 180000.0 && viewMuH < 0.96 && abs(hEffM - hHighNominalM) > 350.0) {
            let rootsHRep = ucSphereRoots(dir, hEffM);
            let hitHRep = select(rootsHRep.y, rootsHRep.x, camH > hEffM && rootsHRep.x > 0.0);
            if (hitHRep > 0.0 && (!hitsGround || hitHRep < groundT)) {
              hitH = hitHRep;
              highFarW = smoothstep(112000.0, 215000.0, hitH) * distGateH;
              pH = dir * hitH;
              upH = ucUnitUpAt(pH);
              viewMuH = abs(dot(upH, dir));
              footH = (hitH * uc.mapScale.w) / max(0.18, viewMuH);
              gLodH = ucGlobalSatelliteLod(footH * 0.88);
              rSatLodH = ucGlobalRegionSatLod(footH * 0.88);
              warpH = ucGlobalWarpAndEq(upH, footH, viewMuH, 7000.0);
              upHW = warpH.up;
              eqHW = warpH.eq;
              pairH = ucSampleGlobalRawPairAtCoordMinLod(eqHW, gLodH, rSatLodH);
              hwH = pairH.hydroWeight;
              hasHydroH = hwH > 0.001;
              stH = pairH.state;
              if (hasHydroH) {
                stH = mix(pairH.state, ucApplyGlobalHydroArea(pairH.state, pairH.hydro), hwH);
              }
              cmIn = select(0.0, stH.g, midCovUser > 0.002);
              chIn = select(0.0, stH.b, highCovUser > 0.002);
              iceFrac = chIn / max(1e-4, cmIn + chIn);
              hEffM = mix(5400.0, 9400.0, iceFrac);
            }
          }
          if (cmIn > 0.012 || chIn > 0.012) {
            let hydroOptH = select(vec3f(1.0), mix(vec3f(1.0), ucGlobalHydroOpticalScale(pairH.hydro, stH.a), hwH), hasHydroH);
            var cmMod = cmIn;
            var chMod = chIn;
            const MESO_TILE_H: f32 = 196000.0;
            let regWH = warpH.regW;
            let coarseHydroH = select(0.0, 1.0 - regWH, hasHydroH);
            let detFootMaxH = mix(40000.0, 76000.0, coarseHydroH);
            let detGateH = (1.0 - smoothstep(2200.0, detFootMaxH, footH)) * smoothstep(0.12, 0.40, viewMuH);
            let detWH = detGateH * mix(0.28, 0.36, coarseHydroH);
            var detFineH = UC_SHARED_MESO_MEAN;
            var detHC = 0.5;
            if (detWH > 0.005) {
              let mesoH = ucSharedGeoMeso(upH, footH, viewMuH, MESO_TILE_H);
              detFineH = mesoH.x;
              let signedH = mesoH.y;
              detHC = signedH * 0.5 + 0.5;
              let delta = signedH * (0.5 * detWH);
              cmMod = clamp(cmMod + delta * (4.0 * cmMod * (1.0 - cmMod)) * 0.65, 0.0, 1.0);
              chMod = clamp(chMod + delta * (4.0 * chMod * (1.0 - chMod)) * 0.85, 0.0, 1.0);
            }
            let cmCov = ucGlobalMapLayerCov(cmMod, midCovUser);
            let chCov = ucGlobalMapLayerCov(chMod, highCovUser);
            let denH = clamp(shellDen, 0.30, 1.8);
            let airH = min(1.0 / sqrt(viewMuH * viewMuH + 0.08), 2.80);
            let nearOrbH = coarseHydroH * (1.0 - smoothstep(90000.0, 320000.0, camH));
            let upperTexMod = mix(1.0, mix(0.76, 1.20, detHC), detGateH * mix(0.30, 0.75, nearOrbH) * coarseHydroH);
            let upperThinBase = mix(0.68, 0.80, iceFrac);
            let upperThinScale = mix(1.0, mix(upperThinBase, 0.96, smoothstep(0.18, 0.58, pairH.hydro.g + pairH.hydro.r * 0.45)), nearOrbH);
            let tauM = pow(cmCov, 1.22) * smoothstep(0.025, 0.18, cmCov) * 2.20 * hydroOptH.y;
            let tauI = mix(chCov * 0.36, pow(chCov, 1.26) * 1.44, smoothstep(0.10, 0.62, chCov)) * hydroOptH.z;
            let tauH = (tauM + tauI) * denH * airH * upperThinScale * upperTexMod;
            let covPeak = max(cmCov, chCov);
            let alphaH = clamp((1.0 - exp(-tauH)) * smoothstep(0.006, 0.055, covPeak), 0.0, 1.0);
            if (alphaH > 0.001) {
              var reliefH = 1.0;
              if (hasSun) {
                let muSH = dot(upH, sDir);
                let tanSunH = sDir - upH * muSH;
                let tanLenH = length(tanSunH);
                if (muSH > -0.08 && tanLenH > 1e-4) {
                  let sunHorizH = tanSunH / tanLenH;
                  let relLodH = max(gLodH + 1.0, 1.2);
                  let rRelLodH = rSatLodH + 0.8;
                  let stepAng = clamp(footH * 4.0, mix(14000.0, 4200.0, regWH), 46000.0) / uc.planet.x;
                  let shUpH = normalize(upHW + sunHorizH * stepAng);
                  var stSh: vec4f;
                  if (camH > 220000.0 && regWH < 0.01) {
                    stSh = ucSampleGlobalState(shUpH, relLodH);
                  } else {
                    let pairShH = ucSampleGlobalRawPairAtCoordMinLod(ucGlobalEqCoord(shUpH), relLodH, rRelLodH);
                    stSh = pairShH.state;
                    if (pairShH.hydroWeight > 0.001) {
                      stSh = mix(pairShH.state, ucApplyGlobalHydroArea(pairShH.state, pairShH.hydro), pairShH.hydroWeight);
                    }
                  }
                  let hCur = stH.g * 0.68 + stH.b;
                  let hNbr = stSh.g * 0.68 + stSh.b;
                  let rGain = mix(1.65, 0.50, smoothstep(0.04, 0.52, max(0.0, muSH)));
                  reliefH = clamp(1.0 - max(0.0, hNbr - hCur) * rGain, 0.54, 1.0);
                  if (!isLowOrb && detWH > 0.02 && camH < 220000.0) {
                    let mesoStepAngH = clamp(max(footH * 3.4, 10500.0), 5000.0, 19000.0) / uc.planet.x;
                    let detHSun = ucSharedGeoMeso(normalize(upH + sunHorizH * mesoStepAngH), footH, viewMuH, MESO_TILE_H).x;
                    let slopeH = (detHSun - detFineH) * 0.92;
                    let topRelGainH = mix(0.68, 0.26, smoothstep(0.04, 0.58, max(0.0, muSH)));
                    reliefH *= clamp(1.0 - slopeH * detWH * topRelGainH, 0.88, 1.08);
                  }
                }
              }
              let hEffKm = hEffM * 0.001;
              let upperTint = mix(vec3f(0.88, 0.90, 0.93), vec3f(0.96, 0.97, 0.99), iceFrac);
              let topCrestH = mix(1.0, mix(0.94, 1.05, detHC), detGateH * smoothstep(0.20, 0.78, covPeak));
              let albedoH = upperTint * mix(0.82, 1.0, smoothstep(0.12, 0.76, covPeak)) * topCrestH;
              highRgb = ucShadeGlobalShellLayer(upH, viewMuH, hEffKm, camH, albedoH, alphaH, reliefH, 1.0, true, skyL);
              highA = alphaH;
            }
          }
        }
      }
    }
  }
  return UcGlobalPlanetLayers(lowRgb, lowA, lowFarW, highRgb, highA, highFarW);
}
